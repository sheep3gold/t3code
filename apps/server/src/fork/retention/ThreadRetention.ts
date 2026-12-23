import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import { resolveAttachmentPathById } from "../../attachmentStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ProcessRunner from "../../processRunner.ts";
import { forkParked } from "../../serverActivation.ts";
const CONFIG_FILE = "thread-retention.json";
const REPORT_FILE = "thread-retention-report.json";
const ARCHIVE_DIR = "thread-archive";
const ARCHIVE_TIMEOUT = Duration.minutes(30);
const DEFAULT_RUN_AT = "23:30";
const STARTUP_REPORT_DELAY = Duration.minutes(10);
const MAX_DELETES_PER_RUN = 500;
const DAY_MS = 24 * 60 * 60 * 1000;

const RetentionConfig = Schema.Struct({
  inactiveDays: Schema.Int,
  mode: Schema.Literals(["report", "delete"]),
  /** Local time of the nightly run, "HH:MM". */
  runAt: Schema.optional(Schema.String),
  /** Run after archiving and before deleting, as argv; deletion needs it to exit 0. */
  archiveCommand: Schema.optional(Schema.Array(Schema.String)),
});
type RetentionConfig = typeof RetentionConfig.Type;
const decodeConfig = Schema.decodeUnknownEffect(Schema.fromJsonString(RetentionConfig));
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

export interface RetentionCandidate {
  readonly threadId: ThreadId;
  readonly projectId: string;
  readonly title: string;
  readonly parentThreadId: string | null;
  /** Side chats and subagents go with their parent's deletion. */
  readonly cascaded: boolean;
  readonly archived: boolean;
  readonly lastActivityAt: string;
}

/**
 * Whole lineage families only: deleting a thread cascades to its side chats and subagents, so a
 * family with any recent activity, active run or schedule keeps every member.
 * thread.updated_at misses some message writes, so messages and runs count as activity too.
 */
export const findRetentionCandidates = Effect.fn("ThreadRetention.findCandidates")(function* (
  cutoff: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly thread_id: string;
    readonly project_id: string;
    readonly title: string;
    readonly parent_thread_id: string | null;
    readonly cascaded: number;
    readonly archived: number;
    readonly last_activity: string;
  }>`
    WITH live AS (
      SELECT t.thread_id, t.project_id, t.title, t.archived_at,
        COALESCE(json_extract(t.payload_json, '$.lineage.rootThreadId'), t.thread_id) AS root_id,
        json_extract(t.payload_json, '$.lineage.parentThreadId') AS parent_thread_id,
        json_extract(t.payload_json, '$.lineage.parentThreadId') IS NOT NULL
          AND (json_extract(t.payload_json, '$.lineage.relationshipToParent') = 'subagent'
            OR json_extract(t.payload_json, '$.lineage.sideChat') = 1) AS cascaded,
        max(t.created_at, t.updated_at) AS touched_at
      FROM orchestration_v2_projection_threads t
      WHERE t.deleted_at IS NULL AND json_valid(t.payload_json)
    ), quiet AS (
      SELECT root_id FROM live GROUP BY root_id HAVING MAX(touched_at) < ${cutoff}
    ), members AS (
      SELECT live.*,
        max(live.touched_at,
          COALESCE((SELECT MAX(m.created_at) FROM orchestration_v2_projection_messages m
            WHERE m.thread_id = live.thread_id), ''),
          COALESCE((SELECT MAX(m.updated_at) FROM orchestration_v2_projection_messages m
            WHERE m.thread_id = live.thread_id), ''),
          COALESCE((SELECT MAX(r.requested_at) FROM orchestration_v2_projection_runs r
            WHERE r.thread_id = live.thread_id), ''),
          COALESCE((SELECT MAX(r.completed_at) FROM orchestration_v2_projection_runs r
            WHERE r.thread_id = live.thread_id), '')
        ) AS last_activity,
        EXISTS (SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.thread_id = live.thread_id
          AND r.status IN ('queued', 'preparing', 'starting', 'running', 'waiting'))
        OR EXISTS (SELECT 1 FROM thread_schedules s
          WHERE s.thread_id = live.thread_id AND s.status <> 'completed')
        OR EXISTS (SELECT 1 FROM scheduled_tasks s WHERE s.thread_id = live.thread_id) AS pinned
      FROM live JOIN quiet USING (root_id)
    ), eligible AS (
      SELECT root_id FROM members GROUP BY root_id
      HAVING MAX(last_activity) < ${cutoff} AND MAX(pinned) = 0
    )
    SELECT thread_id, project_id, title, parent_thread_id, cascaded,
      archived_at IS NOT NULL AS archived, last_activity
    FROM members JOIN eligible USING (root_id)
    ORDER BY last_activity, thread_id
  `;
  return rows.map((row): RetentionCandidate => ({
    threadId: ThreadId.make(row.thread_id),
    projectId: row.project_id,
    title: row.title,
    parentThreadId: row.parent_thread_id,
    cascaded: row.cascaded === 1,
    archived: row.archived === 1,
    lastActivityAt: row.last_activity,
  }));
});

/** Threads whose own delete command removes the rest of the candidates, with what they remove. */
export function deletionGroups(candidates: ReadonlyArray<RetentionCandidate>) {
  const byId = new Map<string, RetentionCandidate>(
    candidates.map((candidate) => [candidate.threadId, candidate]),
  );
  const rootOf = (candidate: RetentionCandidate): RetentionCandidate => {
    const parent =
      candidate.cascaded && candidate.parentThreadId !== null
        ? byId.get(candidate.parentThreadId)
        : undefined;
    return parent === undefined ? candidate : rootOf(parent);
  };
  const groups = new Map<string, { root: RetentionCandidate; members: RetentionCandidate[] }>();
  for (const candidate of candidates) {
    const root = rootOf(candidate);
    const group = groups.get(root.threadId) ?? { root, members: [] };
    group.members.push(candidate);
    groups.set(root.threadId, group);
  }
  return [...groups.values()];
}

export function deletionRoots(candidates: ReadonlyArray<RetentionCandidate>) {
  return deletionGroups(candidates).map((group) => group.root);
}

const parseJson = (text: string): unknown => Option.getOrElse(decodeJson(text), () => text);

/** Writes a readable transcript and the raw projection rows of one thread into `dir`. */
export const writeThreadArchive = Effect.fn("ThreadRetention.writeThreadArchive")(function* (
  threadId: string,
  dir: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const threads = yield* sql<{
    readonly thread_id: string;
    readonly project_id: string;
    readonly title: string;
    readonly created_at: string;
    readonly updated_at: string;
    readonly archived_at: string | null;
    readonly payload_json: string;
  }>`SELECT thread_id, project_id, title, created_at, updated_at, archived_at, payload_json
    FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}`;
  const messages = yield* sql<{
    readonly message_id: string;
    readonly run_id: string | null;
    readonly role: string;
    readonly created_at: string;
    readonly text: string | null;
    readonly payload_json: string;
  }>`SELECT message_id, run_id, role, created_at, json_extract(payload_json, '$.text') AS text,
      payload_json
    FROM orchestration_v2_projection_messages WHERE thread_id = ${threadId}
    ORDER BY created_at, message_id`;
  const runs = yield* sql<{ readonly payload_json: string }>`
    SELECT run_id, ordinal, provider, status, requested_at, completed_at, payload_json
    FROM orchestration_v2_projection_runs WHERE thread_id = ${threadId} ORDER BY ordinal`;
  const turnItems = yield* sql<{ readonly payload_json: string }>`
    SELECT turn_item_id, run_id, parent_item_id, ordinal, type, status, updated_at, payload_json
    FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId}
    ORDER BY ordinal, turn_item_id`;
  const withPayload = <Row extends { readonly payload_json: string }>(row: Row) => {
    const { payload_json, ...rest } = row;
    return { ...rest, payload: parseJson(payload_json) };
  };
  const thread = threads[0];
  const transcript = [
    `# ${thread?.title ?? threadId}`,
    "",
    `- thread: ${threadId}`,
    `- project: ${thread?.project_id ?? ""}`,
    `- created: ${thread?.created_at ?? ""}`,
    `- updated: ${thread?.updated_at ?? ""}`,
    ...messages.flatMap((message) => [
      "",
      `## ${message.role} · ${message.created_at}`,
      "",
      message.text ?? "",
    ]),
    "",
  ].join("\n");
  yield* fs.makeDirectory(dir, { recursive: true });
  yield* fs.writeFileString(path.join(dir, "transcript.md"), transcript);
  yield* fs.writeFileString(
    path.join(dir, "thread.json"),
    `${JSON.stringify(
      {
        thread: thread === undefined ? null : withPayload(thread),
        messages: messages.map(({ text: _text, ...message }) => withPayload(message)),
        runs: runs.map(withPayload),
        turnItems: turnItems.map(withPayload),
      },
      null,
      2,
    )}\n`,
  );
});
/** Milliseconds until the next `runAt` ("HH:MM") in the server's local time. */
export function msUntilNextRun(nowMs: number, runAt: string): number {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(runAt) ?? /^(\d+):(\d+)$/.exec(DEFAULT_RUN_AT);
  const now = DateTime.setZone(DateTime.makeUnsafe(nowMs), DateTime.zoneMakeLocal());
  const today = DateTime.setParts(now, {
    hour: Number(match?.[1]),
    minute: Number(match?.[2]),
    second: 0,
    millisecond: 0,
  });
  const next = DateTime.toEpochMillis(today) > nowMs ? today : DateTime.add(today, { days: 1 });
  return DateTime.toEpochMillis(next) - nowMs;
}

/**
 * Fork: deletes threads with no activity for `inactiveDays`, configured by
 * `<baseDir>/thread-retention.json`; runs nightly at its `runAt` (default 23:30). Without that
 * file nothing runs. In "report" mode, and on the report run after startup, it only writes the
 * candidate list to `<baseDir>/thread-retention-report.json`.
 */ export const startThreadRetention = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const { baseDir, attachmentsDir } = yield* ServerConfig.ServerConfig;
  const configPath = path.join(baseDir, CONFIG_FILE);
  const reportPath = path.join(baseDir, REPORT_FILE);

  const readConfig = Effect.gen(function* () {
    if (!(yield* fs.exists(configPath))) return null;
    const config: RetentionConfig = yield* decodeConfig(yield* fs.readFileString(configPath));
    return config.inactiveDays >= 1 ? config : null;
  });

  /** Exports to `<baseDir>/thread-archive/<date>/`; deletion waits for `archiveCommand` to exit 0. */
  const archive = Effect.fn("ThreadRetention.archive")(
    function* (
      groups: ReturnType<typeof deletionGroups>,
      dir: string,
      command: ReadonlyArray<string> | undefined,
    ) {
      const [executable, ...args] = command ?? [];
      if (executable === undefined) return "archiveCommand is not configured";
      for (const group of groups) {
        for (const member of group.members) {
          const memberDir = path.join(dir, group.root.threadId, member.threadId);
          yield* writeThreadArchive(member.threadId, memberDir).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          );
          const attachmentIds = yield* projections.getThreadAttachmentIds(member.threadId);
          for (const attachmentId of attachmentIds) {
            const source = resolveAttachmentPathById({ attachmentsDir, attachmentId });
            if (source === null) continue;
            yield* fs.makeDirectory(path.join(memberDir, "attachments"), { recursive: true });
            yield* fs.copyFile(source, path.join(memberDir, "attachments", path.basename(source)));
          }
        }
      }
      const output = yield* processRunner.run({
        command: executable,
        args,
        cwd: baseDir,
        timeout: ARCHIVE_TIMEOUT,
      });
      return output.code === 0 && !output.timedOut
        ? null
        : `archive command exited ${output.code ?? "by timeout"}: ${output.stderr.slice(-2000)}`;
    },
    Effect.catchCause((cause) => Effect.succeed(`archive failed: ${Cause.pretty(cause)}`)),
  );

  const run = Effect.fnUntraced(function* (trigger: "startup" | "nightly") {
    const config = yield* readConfig;
    if (config === null) return;
    const nowMs = yield* Clock.currentTimeMillis;
    const now = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    const cutoff = DateTime.formatIso(DateTime.makeUnsafe(nowMs - config.inactiveDays * DAY_MS));
    const candidates = yield* findRetentionCandidates(cutoff).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
    );
    const deleting = trigger === "nightly" && config.mode === "delete";
    const groups = deleting ? deletionGroups(candidates).slice(0, MAX_DELETES_PER_RUN) : [];
    const archiveDir = path.join(baseDir, ARCHIVE_DIR, now.slice(0, 10));
    const archiveError =
      groups.length === 0 ? null : yield* archive(groups, archiveDir, config.archiveCommand);
    const roots = archiveError === null ? groups.map((group) => group.root) : [];
    const failed: Array<{ readonly threadId: string; readonly error: string }> = [];
    for (const candidate of roots) {
      const result = yield* threads
        .dispatch({
          type: "thread.delete",
          commandId: CommandId.make(`thread-retention:${nowMs}:${candidate.threadId}`),
          threadId: candidate.threadId,
        })
        .pipe(Effect.result);
      if (Result.isFailure(result)) {
        failed.push({ threadId: candidate.threadId, error: String(result.failure) });
      }
    }
    const report = {
      generatedAt: now,
      trigger,
      mode: config.mode,
      inactiveDays: config.inactiveDays,
      cutoff,
      archive: groups.length === 0 ? null : { dir: archiveDir, error: archiveError },
      deleted: roots.length - failed.length,
      failed,
      candidates,
    };
    yield* fs.writeFileString(reportPath, `${JSON.stringify(report, null, 2)}\n`);
    yield* Effect.logInfo("thread retention finished", {
      trigger,
      mode: config.mode,
      candidates: candidates.length,
      deleted: report.deleted,
      failed: failed.length,
      archiveError,
    });
  });
  const guarded = (trigger: "startup" | "nightly") =>
    run(trigger).pipe(
      Effect.catchCause((cause) => Effect.logWarning("thread retention failed", { cause })),
    );

  const untilNextRun = Effect.gen(function* () {
    const config = yield* readConfig.pipe(Effect.orElseSucceed(() => null));
    const nowMs = yield* Clock.currentTimeMillis;
    return Duration.millis(msUntilNextRun(nowMs, config?.runAt ?? DEFAULT_RUN_AT));
  });

  yield* forkParked(
    Effect.sleep(STARTUP_REPORT_DELAY).pipe(
      Effect.andThen(guarded("startup")),
      Effect.andThen(
        Effect.forever(
          untilNextRun.pipe(Effect.flatMap(Effect.sleep), Effect.andThen(guarded("nightly"))),
        ),
      ),
    ),
  );
});
