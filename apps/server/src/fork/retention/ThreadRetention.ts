import { CommandId, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../../serverActivation.ts";

const CONFIG_FILE = "thread-retention.json";
const REPORT_FILE = "thread-retention-report.json";
const DEFAULT_RUN_AT = "23:30";
const STARTUP_REPORT_DELAY = Duration.minutes(10);
const MAX_DELETES_PER_RUN = 500;
const DAY_MS = 24 * 60 * 60 * 1000;

const RetentionConfig = Schema.Struct({
  inactiveDays: Schema.Int,
  mode: Schema.Literals(["report", "delete"]),
  /** Local time of the nightly run, "HH:MM". */
  runAt: Schema.optional(Schema.String),
});
type RetentionConfig = typeof RetentionConfig.Type;
const decodeConfig = Schema.decodeUnknownEffect(Schema.fromJsonString(RetentionConfig));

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

/** Threads whose own delete command removes the rest of the candidates. */
export function deletionRoots(candidates: ReadonlyArray<RetentionCandidate>) {
  const ids = new Set<string>(candidates.map((candidate) => candidate.threadId));
  return candidates.filter(
    (candidate) =>
      !candidate.cascaded ||
      candidate.parentThreadId === null ||
      !ids.has(candidate.parentThreadId),
  );
}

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
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const configPath = path.join(baseDir, CONFIG_FILE);
  const reportPath = path.join(baseDir, REPORT_FILE);

  const readConfig = Effect.gen(function* () {
    if (!(yield* fs.exists(configPath))) return null;
    const config: RetentionConfig = yield* decodeConfig(yield* fs.readFileString(configPath));
    return config.inactiveDays >= 1 ? config : null;
  });

  const run = Effect.fnUntraced(function* (trigger: "startup" | "nightly") {
    const config = yield* readConfig;
    if (config === null) return;
    const nowMs = yield* Clock.currentTimeMillis;
    const cutoff = DateTime.formatIso(DateTime.makeUnsafe(nowMs - config.inactiveDays * DAY_MS));
    const candidates = yield* findRetentionCandidates(cutoff).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
    );
    const deleting = trigger === "nightly" && config.mode === "delete";
    const roots = deleting ? deletionRoots(candidates).slice(0, MAX_DELETES_PER_RUN) : [];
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
      generatedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
      trigger,
      mode: config.mode,
      inactiveDays: config.inactiveDays,
      cutoff,
      deleted: deleting ? roots.length - failed.length : 0,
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
