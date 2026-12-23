import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { runMigrations } from "../../persistence/Migrations.ts";
import { runForkMigrations } from "../persistence/ForkMigrations.ts";
import * as Workflows from "./ThreadWorkflows.ts";

const sqlite = NodeSqliteClient.layer({ filename: ":memory:" });
const testLayer = Layer.mergeAll(sqlite, Workflows.layer.pipe(Layer.provide(sqlite)));
const layer = it.layer(testLayer);

layer("ThreadWorkflowRepository", (it) => {
  it.effect("advances completed steps and retries a failed step with a bounded attempt", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      yield* runForkMigrations();
      const repository = yield* Workflows.ThreadWorkflowRepository;
      const threadId = ThreadId.make("thread-workflow");
      let workflow = yield* repository.create({
        id: "workflow-1",
        threadId,
        name: "Ship",
        steps: [
          { title: "Implement", prompt: "Implement it" },
          { title: "Validate", prompt: "Run tests" },
        ],
        createdAt: "2026-09-26T12:00:00.000Z",
      });
      assert.equal(yield* repository.markRunning(workflow, "2026-09-26T12:01:00.000Z"), true);
      workflow = Option.getOrThrow(
        yield* repository.completeCurrent(
          workflow.id,
          threadId,
          "Implemented",
          "2026-09-26T12:02:00.000Z",
        ),
      );
      assert.equal(workflow.currentStep, 1);
      assert.equal(workflow.steps[0]?.status, "completed");
      assert.equal(yield* repository.markRunning(workflow, "2026-09-26T12:03:00.000Z"), true);
      workflow = Option.getOrThrow(
        yield* repository.failCurrent(
          workflow.id,
          threadId,
          "Tests failed",
          "2026-09-26T12:04:00.000Z",
        ),
      );
      assert.equal(workflow.status, "failed");
      workflow = Option.getOrThrow(
        yield* repository.retryCurrent(workflow.id, threadId, "2026-09-26T12:05:00.000Z", 3),
      );
      assert.equal(workflow.status, "running");
      assert.equal(workflow.steps[1]?.status, "pending");
      assert.equal(workflow.steps[1]?.attempt, 2);
      assert.equal(yield* repository.markRunning(workflow, "2026-09-26T12:06:00.000Z"), true);
      workflow = Option.getOrThrow(
        yield* repository.completeCurrent(
          workflow.id,
          threadId,
          "Validated",
          "2026-09-26T12:07:00.000Z",
        ),
      );
      assert.equal(workflow.status, "completed");
      workflow = Option.getOrThrow(
        yield* repository.restartFrom(workflow.id, threadId, 1, "2026-09-26T12:08:00.000Z"),
      );
      assert.equal(workflow.status, "running");
      assert.equal(workflow.currentStep, 1);
      assert.equal(workflow.steps[0]?.status, "completed");
      assert.equal(workflow.steps[0]?.result, "Implemented");
      assert.equal(workflow.steps[1]?.status, "pending");
      assert.equal(workflow.steps[1]?.attempt, 1);
      assert.equal(workflow.steps[1]?.result, null);
    }),
  );
});

layer("ThreadWorkflowRepository project scope", (it) => {
  it.effect("lists only workflows owned by the requested project", () =>
    Effect.gen(function* () {
      yield* runMigrations();
      yield* runForkMigrations();
      const repository = yield* Workflows.ThreadWorkflowRepository;
      const sql = yield* SqlClient.SqlClient;
      const projectId = ProjectId.make("project-workflow-a");
      const otherProjectId = ProjectId.make("project-workflow-b");
      const threadId = ThreadId.make("thread-workflow-a");
      const otherThreadId = ThreadId.make("thread-workflow-b");
      const now = "2026-09-27T00:00:00.000Z";
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json
        ) VALUES
          (${threadId}, ${projectId}, 'Thread A', 'codex', 'full-access', 'default', ${now}, ${now}, '{}'),
          (${otherThreadId}, ${otherProjectId}, 'Thread B', 'codex', 'full-access', 'default', ${now}, ${now}, '{}')
      `;
      yield* repository.create({
        id: "workflow-a",
        threadId,
        name: "Workflow A",
        steps: [{ title: "A", prompt: "Do A" }],
        createdAt: now,
      });
      yield* repository.create({
        id: "workflow-b",
        threadId: otherThreadId,
        name: "Workflow B",
        steps: [{ title: "B", prompt: "Do B" }],
        createdAt: now,
      });

      const workflows = yield* repository.listProject(projectId);
      assert.deepEqual(
        workflows.map(({ id, threadTitle }) => ({ id, threadTitle })),
        [{ id: "workflow-a", threadTitle: "Thread A" }],
      );
      assert.isTrue(Option.isSome(yield* repository.getForProject("workflow-a", projectId)));
      assert.isTrue(Option.isNone(yield* repository.getForProject("workflow-b", projectId)));
    }),
  );
});

layer("ThreadWorkflowRepository DAG", (it) => {
  it.effect(
    "tracks parallel child threads and unlocks a join after both dependencies complete",
    () =>
      Effect.gen(function* () {
        yield* runMigrations();
        yield* runForkMigrations();
        const repository = yield* Workflows.ThreadWorkflowRepository;
        const owner = ThreadId.make("dag-owner");
        const left = ThreadId.make("dag-left");
        const right = ThreadId.make("dag-right");
        let workflow = yield* repository.create({
          id: "workflow-dag",
          threadId: owner,
          name: "Parallel build",
          steps: [
            { title: "Left", prompt: "Build left", dependsOn: [] },
            { title: "Right", prompt: "Build right", dependsOn: [] },
            { title: "Join", prompt: "Merge both", dependsOn: [0, 1] },
          ],
          createdAt: "2026-09-27T01:00:00.000Z",
        });
        assert.deepEqual(
          workflow.steps.map((step) => step.dependsOn),
          [[], [], [0, 1]],
        );
        assert.isTrue(
          yield* repository.assignStep({
            workflowId: workflow.id,
            stepIndex: 0,
            childThreadId: left,
            worktreePath: "/worktrees/left",
            branch: "t3/workflow-left",
            now: "2026-09-27T01:01:00.000Z",
          }),
        );
        assert.isTrue(
          yield* repository.assignStep({
            workflowId: workflow.id,
            stepIndex: 1,
            childThreadId: right,
            worktreePath: "/worktrees/right",
            branch: "t3/workflow-right",
            now: "2026-09-27T01:01:00.000Z",
          }),
        );
        workflow = Option.getOrThrow(
          yield* repository.completeParticipant(
            workflow.id,
            left,
            "Left done",
            "2026-09-27T01:02:00.000Z",
          ),
        );
        assert.equal(workflow.steps[0]?.status, "completed");
        assert.equal(workflow.steps[1]?.status, "running");
        workflow = Option.getOrThrow(
          yield* repository.completeParticipant(
            workflow.id,
            right,
            "Right done",
            "2026-09-27T01:03:00.000Z",
          ),
        );
        assert.deepEqual(
          workflow.steps.filter((step) => step.status === "pending").map((step) => step.index),
          [2],
        );
        assert.equal(workflow.currentStep, 2);
      }),
  );
});
