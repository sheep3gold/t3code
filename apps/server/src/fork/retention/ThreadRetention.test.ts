import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { runMigrations } from "../../persistence/Migrations.ts";
import { runForkMigrations } from "../persistence/ForkMigrations.ts";
import {
  deletionGroups,
  deletionRoots,
  findRetentionCandidates,
  msUntilNextRun,
  writeThreadArchive,
} from "./ThreadRetention.ts";

const OLD = "2026-01-01T00:00:00.000Z";
const RECENT = "2026-06-01T00:00:00.000Z";
const CUTOFF = "2026-03-01T00:00:00.000Z";

it.layer(Layer.mergeAll(NodeSqliteClient.layer({ filename: ":memory:" }), NodeServices.layer))(
  "ThreadRetention",
  (it) => {
    it.effect("keeps whole families with recent activity or a schedule", () =>
      Effect.gen(function* () {
        yield* runMigrations();
        yield* runForkMigrations();
        const sql = yield* SqlClient.SqlClient;
        const thread = (id: string, lineage: object = {}, archivedAt: string | null = null) =>
          sql`INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, archived_at, payload_json
          ) VALUES (${id}, 'project', ${id}, 'codex', 'full-access', 'default',
            ${OLD}, ${OLD}, ${archivedAt}, ${JSON.stringify({ lineage: { rootThreadId: id, ...lineage } })})`;
        const child = (id: string, parent: string) =>
          thread(id, {
            rootThreadId: parent,
            parentThreadId: parent,
            relationshipToParent: "subagent",
          });

        yield* thread("stale", {}, OLD);
        yield* child("stale-subagent", "stale");
        yield* thread("late-message");
        yield* sql`INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json
        ) VALUES ('message', 'late-message', 'user', 0, ${OLD}, ${RECENT}, '{}')`;
        yield* thread("busy-family");
        yield* child("busy-subagent", "busy-family");
        yield* sql`INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, status, requested_at, completed_at, payload_json
        ) VALUES ('run', 'busy-subagent', 1, 'codex', 'completed', ${OLD}, ${RECENT}, '{}')`;
        yield* thread("scheduled");
        yield* sql`INSERT INTO thread_schedules (
          id, thread_id, prompt, schedule_kind, interval_seconds, next_run_at, status, created_at, updated_at
        ) VALUES ('schedule', 'scheduled', 'p', 'interval', 3600, ${RECENT}, 'paused', ${OLD}, ${OLD}),
          ('done', 'schedule-done', 'p', 'once', NULL, ${OLD}, 'completed', ${OLD}, ${OLD})`;
        yield* thread("schedule-done");
        yield* thread("task");
        yield* sql`INSERT INTO scheduled_tasks (
          task_id, title, prompt, enabled, schedule_json, project_id, thread_id,
          workspace_strategy_json, model_selection_json, runtime_mode, interaction_mode,
          created_by, creation_source, created_at, updated_at, last_run_status, run_count
        ) VALUES ('task', 't', 'p', 0, '{}', 'project', 'task', '{}', '{}', 'full-access',
          'default', 'user', 'user', ${OLD}, ${OLD}, 'never', 0)`;

        const candidates = yield* findRetentionCandidates(CUTOFF);
        assert.deepStrictEqual(
          candidates.map((candidate) => candidate.threadId),
          ["schedule-done", "stale", "stale-subagent"],
        );
        assert.isTrue(candidates.find((candidate) => candidate.threadId === "stale")?.archived);
        assert.deepStrictEqual(
          deletionRoots(candidates).map((candidate) => candidate.threadId),
          ["schedule-done", "stale"],
        );
        assert.deepStrictEqual(
          deletionGroups(candidates).map((group) => group.members.map((member) => member.threadId)),
          [["schedule-done"], ["stale", "stale-subagent"]],
        );

        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();
        yield* writeThreadArchive("late-message", dir);
        yield* sql`UPDATE orchestration_v2_projection_messages
        SET payload_json = '{"text":"hello archive"}' WHERE message_id = 'message'`;
        yield* writeThreadArchive("late-message", dir);
        assert.include(yield* fs.readFileString(`${dir}/transcript.md`), "## user");
        assert.include(yield* fs.readFileString(`${dir}/transcript.md`), "hello archive");
        const archived = JSON.parse(yield* fs.readFileString(`${dir}/thread.json`));
        assert.deepStrictEqual(archived.messages[0].payload, { text: "hello archive" });
      }),
    );
  },
);

it("schedules the next run at the configured local time", () => {
  const local = (hour: number) =>
    DateTime.toEpochMillis(
      DateTime.makeZonedUnsafe(
        { year: 2026, month: 3, day: 10, hour, minute: 0 },
        { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
      ),
    );
  assert.equal(msUntilNextRun(local(23), "23:30"), 30 * 60 * 1000);
  assert.equal(msUntilNextRun(local(3), "04:30"), 90 * 60 * 1000);
  assert.equal(msUntilNextRun(local(5), "04:30"), 23.5 * 60 * 60 * 1000);
  assert.equal(msUntilNextRun(local(23), "bogus"), 30 * 60 * 1000);
});
