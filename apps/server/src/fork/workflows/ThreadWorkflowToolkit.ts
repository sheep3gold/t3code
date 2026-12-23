// @effect-diagnostics optionMatchToFromOption:off -- fork code predates these upstream style rules.
import {
  CommandId,
  MessageId,
  ThreadId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as GitWorkflowService from "../../git/GitWorkflowService.ts";
import * as WorkflowPersistence from "./ThreadWorkflows.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../../mcp/McpToolAccess.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStoreV2 from "../../orchestration-v2/ProjectStore.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../../serverActivation.ts";

const MAX_STEPS = 20;
const MAX_NAME_CHARS = 120;
const MAX_STEP_TITLE_CHARS = 120;
const MAX_STEP_PROMPT_CHARS = 10_000;
const MAX_RESULT_CHARS = 4_000;
const MAX_ATTEMPTS = 3;

const StepInput = Schema.Struct({
  title: TrimmedNonEmptyString,
  prompt: TrimmedNonEmptyString,
  dependsOn: Schema.optional(Schema.Array(Schema.Int)),
});
const StartWorkflowInput = Schema.Struct({
  name: TrimmedNonEmptyString,
  steps: Schema.Array(StepInput),
});
const WorkflowIdInput = Schema.Struct({ workflowId: TrimmedNonEmptyString });
const RestartWorkflowInput = Schema.Struct({
  workflowId: TrimmedNonEmptyString,
  fromStep: Schema.Int,
});
const WorkflowResultInput = Schema.Struct({
  workflowId: TrimmedNonEmptyString,
  result: TrimmedNonEmptyString,
});

const WorkflowStep = Schema.Struct({
  index: Schema.Number,
  title: Schema.String,
  prompt: Schema.String,
  dependsOn: Schema.Array(Schema.Number),
  status: Schema.Literals(["pending", "running", "completed", "failed"]),
  attempt: Schema.Number,
  result: Schema.NullOr(Schema.String),
  childThreadId: Schema.NullOr(Schema.String),
  worktreePath: Schema.NullOr(Schema.String),
  branch: Schema.NullOr(Schema.String),
  startedAt: Schema.NullOr(Schema.String),
  completedAt: Schema.NullOr(Schema.String),
});
const Workflow = Schema.Struct({
  id: Schema.String,
  threadId: Schema.String,
  name: Schema.String,
  status: Schema.Literals(["running", "paused", "completed", "failed", "cancelled"]),
  currentStep: Schema.Number,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  steps: Schema.Array(WorkflowStep),
});

export class WorkflowInputInvalidError extends Schema.TaggedError<WorkflowInputInvalidError>()(
  "WorkflowInputInvalidError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}
export class WorkflowNotFoundError extends Schema.TaggedError<WorkflowNotFoundError>()(
  "WorkflowNotFoundError",
  { workflowId: Schema.String },
) {
  override get message(): string {
    return `Workflow '${this.workflowId}' was not found in this thread.`;
  }
}
export class WorkflowThreadNotFoundError extends Schema.TaggedError<WorkflowThreadNotFoundError>()(
  "WorkflowThreadNotFoundError",
  { threadId: Schema.String },
) {
  override get message(): string {
    return `Thread ${this.threadId} was not found.`;
  }
}
export class WorkflowOperationError extends Schema.TaggedError<WorkflowOperationError>()(
  "WorkflowOperationError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Workflow operation '${this.operation}' failed.`;
  }
}
const WorkflowToolError = Schema.Union([
  OrchestratorMcpFailure,
  WorkflowInputInvalidError,
  WorkflowNotFoundError,
  WorkflowThreadNotFoundError,
  WorkflowOperationError,
]);

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  WorkflowPersistence.ThreadWorkflowRepository,
  ProjectionStore.ProjectionStoreV2,
  ThreadManagementService.ThreadManagementService,
  SecureRandom.SecureRandom,
  Clock.Clock,
];

const StartWorkflowTool = Tool.make("workflow_start", {
  description:
    "Start a persistent sequential workflow in this thread. Each step runs as a separate agent turn and must call workflow_complete_step or workflow_fail_step before finishing. The workflow survives server/provider restarts.",
  parameters: StartWorkflowInput,
  success: Workflow,
  failure: WorkflowToolError,
  dependencies,
})
  .annotate(Tool.Title, "Start workflow")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ListWorkflowsTool = Tool.make("workflow_list", {
  description: "List persistent workflows owned by this thread.",
  success: Schema.Struct({ workflows: Schema.Array(Workflow) }),
  failure: WorkflowToolError,
  dependencies,
})
  .annotate(Tool.Title, "List workflows")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const GetWorkflowTool = Tool.make("workflow_get", {
  description: "Read one workflow with all step attempts and results.",
  parameters: WorkflowIdInput,
  success: Workflow,
  failure: WorkflowToolError,
  dependencies,
})
  .annotate(Tool.Title, "Get workflow")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const CompleteWorkflowStepTool = Tool.make("workflow_complete_step", {
  description:
    "Mark the current running workflow step complete. The runner starts the next step after this turn settles.",
  parameters: WorkflowResultInput,
  success: Workflow,
  failure: WorkflowToolError,
  dependencies,
})
  .annotate(Tool.Title, "Complete workflow step")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const FailWorkflowStepTool = Tool.make("workflow_fail_step", {
  description:
    "Mark the current workflow step failed with a concrete reason. The workflow stops until retried or cancelled.",
  parameters: WorkflowResultInput,
  success: Workflow,
  failure: WorkflowToolError,
  dependencies,
})
  .annotate(Tool.Title, "Fail workflow step")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const PauseWorkflowTool = Tool.make("workflow_pause", {
  description:
    "Pause a workflow while its next step is pending. A running step must finish or fail first.",
  parameters: WorkflowIdInput,
  success: Schema.Struct({ changed: Schema.Boolean }),
  failure: WorkflowToolError,
  dependencies,
})
  .annotate(Tool.Title, "Pause workflow")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const ResumeWorkflowTool = Tool.make("workflow_resume", {
  description: "Resume a paused workflow.",
  parameters: WorkflowIdInput,
  success: Schema.Struct({ changed: Schema.Boolean }),
  failure: WorkflowToolError,
  dependencies,
})
  .annotate(Tool.Title, "Resume workflow")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const RetryWorkflowTool = Tool.make("workflow_retry_step", {
  description: "Retry the current failed or orphaned workflow step, up to three attempts.",
  parameters: WorkflowIdInput,
  success: Workflow,
  failure: WorkflowToolError,
  dependencies,
})
  .annotate(Tool.Title, "Retry workflow step")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const RestartWorkflowTool = Tool.make("workflow_restart_from", {
  description:
    "Restart a workflow from a 1-based step number. Completed prefix steps and their results are reused unchanged; the selected step and every later step are reset and re-executed.",
  parameters: RestartWorkflowInput,
  success: Workflow,
  failure: WorkflowToolError,
  dependencies,
})
  .annotate(Tool.Title, "Restart workflow from step")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const CancelWorkflowTool = Tool.make("workflow_cancel", {
  description:
    "Cancel a running, paused, or failed workflow. Completed step history remains readable.",
  parameters: WorkflowIdInput,
  success: Schema.Struct({ changed: Schema.Boolean }),
  failure: WorkflowToolError,
  dependencies,
})
  .annotate(Tool.Title, "Cancel workflow")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const ThreadWorkflowToolkit = Toolkit.make(
  StartWorkflowTool,
  ListWorkflowsTool,
  GetWorkflowTool,
  CompleteWorkflowStepTool,
  FailWorkflowStepTool,
  PauseWorkflowTool,
  ResumeWorkflowTool,
  RetryWorkflowTool,
  RestartWorkflowTool,
  CancelWorkflowTool,
);

export function readyWorkflowSteps(
  workflow: WorkflowPersistence.ThreadWorkflow,
): ReadonlyArray<WorkflowPersistence.WorkflowStep> {
  return workflow.steps.filter(
    (step) =>
      step.status === "pending" &&
      step.dependsOn.every((dependency) => workflow.steps[dependency]?.status === "completed"),
  );
}

function clip(value: string, limit: number): string {
  return Array.from(value.trim()).slice(0, limit).join("");
}

/** Resolves the calling thread, rejecting archived and deleted threads. */
const callerContext = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threadScope = yield* McpInvocationContext.requireThreadScope(scope, "Thread workflows");
  const threadId = ThreadId.make(threadScope.thread.threadId);
  const shell = yield* (yield* ProjectionStore.ProjectionStoreV2)
    .getThreadShell(threadId)
    .pipe(
      Effect.mapError((cause) => new WorkflowOperationError({ operation: "read-thread", cause })),
    );
  if (shell === null || shell.archivedAt !== null || shell.deletedAt !== null) {
    return yield* new WorkflowThreadNotFoundError({ threadId });
  }
  return { threadId, shell };
});

const opError = (operation: string) =>
  Effect.mapError((cause: unknown) => new WorkflowOperationError({ operation, cause }));
const required = (workflowId: string, value: Option.Option<WorkflowPersistence.ThreadWorkflow>) =>
  Option.match(value, {
    onNone: () => Effect.fail(new WorkflowNotFoundError({ workflowId })),
    onSome: Effect.succeed,
  });

const mutateWorkflow = Effect.fn("ThreadWorkflow.mutate")(function* (
  operation: "pause" | "resume" | "cancel",
  workflowId: string,
) {
  const context = yield* callerContext;
  const repository = yield* WorkflowPersistence.ThreadWorkflowRepository;
  const now = DateTime.formatIso(yield* DateTime.now);
  const changed = yield* (
    operation === "cancel"
      ? repository.cancel(workflowId, context.threadId, now)
      : repository.setPaused(workflowId, context.threadId, operation === "pause", now)
  ).pipe(opError(operation));
  return { changed };
});

export const ThreadWorkflowToolkitHandlersLive = McpToolAccess.toLayer(ThreadWorkflowToolkit, {
  workflow_start: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const context = yield* callerContext;
      const repository = yield* WorkflowPersistence.ThreadWorkflowRepository;
      const random = yield* SecureRandom.SecureRandom;
      if (input.steps.length < 1 || input.steps.length > MAX_STEPS) {
        return yield* new WorkflowInputInvalidError({
          detail: `steps must contain 1-${MAX_STEPS} entries.`,
        });
      }
      const name = clip(input.name, MAX_NAME_CHARS);
      const steps = input.steps.map((step, index) => ({
        title: clip(step.title, MAX_STEP_TITLE_CHARS),
        prompt: clip(step.prompt, MAX_STEP_PROMPT_CHARS),
        dependsOn: [...new Set(step.dependsOn ?? (index === 0 ? [] : [index - 1]))],
      }));
      if (
        !name ||
        steps.some(
          (step, index) =>
            !step.title ||
            !step.prompt ||
            step.dependsOn.some((dependency) => dependency < 0 || dependency >= index),
        )
      ) {
        return yield* new WorkflowInputInvalidError({
          detail: "workflow name, step titles, and prompts must be non-empty.",
        });
      }
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      return yield* repository
        .create({
          id: yield* random.uuidV4(),
          threadId: context.threadId,
          name,
          steps,
          createdAt,
        })
        .pipe(opError("start"));
    }),
  ),
  workflow_list: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const context = yield* callerContext;
      const repository = yield* WorkflowPersistence.ThreadWorkflowRepository;
      return { workflows: yield* repository.list(context.threadId).pipe(opError("list")) };
    }),
  ),
  workflow_get: McpToolAccess.readsAsCaller(({ workflowId }) =>
    Effect.gen(function* () {
      const context = yield* callerContext;
      const repository = yield* WorkflowPersistence.ThreadWorkflowRepository;
      return yield* repository.get(workflowId, context.threadId).pipe(
        opError("get"),
        Effect.flatMap((value) => required(workflowId, value)),
      );
    }),
  ),
  workflow_complete_step: McpToolAccess.actsAsCaller(({ workflowId, result }) =>
    Effect.gen(function* () {
      const context = yield* callerContext;
      const repository = yield* WorkflowPersistence.ThreadWorkflowRepository;
      const now = DateTime.formatIso(yield* DateTime.now);
      const value = yield* repository
        .completeParticipant(workflowId, context.threadId, clip(result, MAX_RESULT_CHARS), now)
        .pipe(opError("complete-step"));
      return yield* required(workflowId, value);
    }),
  ),
  workflow_fail_step: McpToolAccess.actsAsCaller(({ workflowId, result }) =>
    Effect.gen(function* () {
      const context = yield* callerContext;
      const repository = yield* WorkflowPersistence.ThreadWorkflowRepository;
      const now = DateTime.formatIso(yield* DateTime.now);
      const value = yield* repository
        .failParticipant(workflowId, context.threadId, clip(result, MAX_RESULT_CHARS), now)
        .pipe(opError("fail-step"));
      return yield* required(workflowId, value);
    }),
  ),
  workflow_pause: McpToolAccess.actsAsCaller(({ workflowId }) =>
    mutateWorkflow("pause", workflowId),
  ),
  workflow_resume: McpToolAccess.actsAsCaller(({ workflowId }) =>
    mutateWorkflow("resume", workflowId),
  ),
  workflow_cancel: McpToolAccess.actsAsCaller(({ workflowId }) =>
    mutateWorkflow("cancel", workflowId),
  ),
  workflow_retry_step: McpToolAccess.actsAsCaller(({ workflowId }) =>
    Effect.gen(function* () {
      const context = yield* callerContext;
      const repository = yield* WorkflowPersistence.ThreadWorkflowRepository;
      const now = DateTime.formatIso(yield* DateTime.now);
      const value = yield* repository
        .retryCurrent(workflowId, context.threadId, now, MAX_ATTEMPTS)
        .pipe(opError("retry-step"));
      return yield* required(workflowId, value);
    }),
  ),
  workflow_restart_from: McpToolAccess.actsAsCaller(({ workflowId, fromStep }) =>
    Effect.gen(function* () {
      const context = yield* callerContext;
      const repository = yield* WorkflowPersistence.ThreadWorkflowRepository;
      if (fromStep < 1) {
        return yield* new WorkflowInputInvalidError({ detail: "fromStep must be at least 1." });
      }
      const current = yield* repository.get(workflowId, context.threadId).pipe(
        opError("get"),
        Effect.flatMap((value) => required(workflowId, value)),
      );
      if (fromStep > current.steps.length) {
        return yield* new WorkflowInputInvalidError({
          detail: `fromStep must be between 1 and ${current.steps.length}.`,
        });
      }
      if (current.steps.slice(0, fromStep - 1).some((step) => step.status !== "completed")) {
        return yield* new WorkflowInputInvalidError({
          detail: "Every step before fromStep must already be completed.",
        });
      }
      const now = DateTime.formatIso(yield* DateTime.now);
      const restarted = yield* repository
        .restartFrom(workflowId, context.threadId, fromStep - 1, now)
        .pipe(opError("restart-from"));
      return yield* required(workflowId, restarted);
    }),
  ),
});

const runner = Effect.gen(function* () {
  const repository = yield* WorkflowPersistence.ThreadWorkflowRepository;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStoreV2.ProjectStoreV2;
  const threadLaunch = yield* ThreadLaunchService.ThreadLaunchService;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const random = yield* SecureRandom.SecureRandom;

  const sweep = Effect.gen(function* () {
    const nowMs = yield* Clock.currentTimeMillis;
    const now = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    const workflows = yield* repository.listRunnable();
    for (const workflow of workflows) {
      const parentThread = yield* projections.getThreadShell(workflow.threadId);
      if (parentThread === null || parentThread.archivedAt !== null) {
        yield* repository.cancel(workflow.id, workflow.threadId, now);
        continue;
      }
      const project = Option.getOrUndefined(yield* projects.getShell(parentThread.projectId));
      if (!project) {
        yield* repository.cancel(workflow.id, workflow.threadId, now);
        continue;
      }

      const readySteps = readyWorkflowSteps(workflow);
      for (const step of readySteps) {
        let childThreadId = step.childThreadId;
        let worktreePath = step.worktreePath;
        let branch = step.branch;

        if (childThreadId === null || worktreePath === null || branch === null) {
          const branchName = `t3/workflow-${workflow.id.slice(0, 8)}-${step.index + 1}`;
          const worktreeResult = yield* gitWorkflow
            .createWorktree({
              cwd: project.workspaceRoot,
              refName: parentThread.branch ?? "HEAD",
              newRefName: branchName,
              path: null,
            })
            .pipe(Effect.result);
          if (worktreeResult._tag === "Failure") {
            yield* repository.failPendingStep(
              workflow.id,
              step.index,
              "Could not create an isolated worktree for this DAG node.",
              now,
            );
            yield* Effect.logWarning("workflow worktree creation failed", {
              workflowId: workflow.id,
              stepIndex: step.index,
              cause: worktreeResult.failure,
            });
            continue;
          }
          childThreadId = ThreadId.make(yield* random.uuidV4());
          worktreePath = worktreeResult.success.worktree.path;
          branch = worktreeResult.success.worktree.refName;
          const created = yield* threadLaunch
            .launch({
              commandId: CommandId.make(`workflow-thread:${workflow.id}:${step.index}`),
              threadId: childThreadId,
              projectId: parentThread.projectId,
              title: `${workflow.name} · ${step.title}`,
              modelSelection: parentThread.modelSelection,
              runtimeMode: parentThread.runtimeMode,
              interactionMode: parentThread.interactionMode,
              workspaceStrategy: { type: "existing_worktree", worktreePath, branch },
              createdBy: "system",
              creationSource: "server",
            })
            .pipe(Effect.result);
          if (created._tag === "Failure") {
            yield* repository.failPendingStep(
              workflow.id,
              step.index,
              "Could not create an isolated child thread for this DAG node.",
              now,
            );
            yield* Effect.logWarning("workflow child thread creation failed", {
              workflowId: workflow.id,
              stepIndex: step.index,
              cause: created.failure,
            });
            continue;
          }
          const assigned = yield* repository.assignStep({
            workflowId: workflow.id,
            stepIndex: step.index,
            childThreadId,
            worktreePath,
            branch,
            now,
          });
          if (!assigned) continue;
        }
        if (childThreadId === null || worktreePath === null || branch === null) continue;

        const dependencyBranches = step.dependsOn
          .map((dependency) => workflow.steps[dependency]?.branch)
          .filter((value): value is string => value !== null && value !== undefined);
        const dispatchKey = `${workflow.id}:${step.index}:${step.attempt}`;
        const result = yield* threadManagement
          .sendToThread({
            projectId: parentThread.projectId,
            commandId: CommandId.make(`workflow:${dispatchKey}`),
            threadId: childThreadId,
            messageId: MessageId.make(`workflow:${dispatchKey}`),
            text: [
              `[Workflow ${workflow.name}: DAG node ${step.index + 1}/${workflow.steps.length}, attempt ${step.attempt}/${MAX_ATTEMPTS}]`,
              `Step: ${step.title}`,
              dependencyBranches.length > 0
                ? `Dependency branches: ${dependencyBranches.join(", ")}. Merge the dependency branches into this worktree before implementing this node.`
                : "This node has no dependency branches.",
              step.prompt,
              `This node runs in its own thread and worktree (${branch}). Do not modify another node's worktree. If this node changes files, commit those changes on this branch before reporting completion; do not push. Before ending, call workflow_complete_step with workflowId=${workflow.id}, the commit SHA when applicable, and a concise result. If blocked, call workflow_fail_step with the concrete reason.`,
            ].join("\n\n"),
            attachments: [],
            modelSelection: parentThread.modelSelection,
            mode: "queue",
            createdBy: "system",
            creationSource: "server",
          })
          .pipe(Effect.result);
        if (result._tag === "Failure") {
          yield* repository.failParticipant(
            workflow.id,
            childThreadId,
            "The DAG node could not start its agent turn.",
            now,
          );
          yield* Effect.logWarning("workflow DAG node dispatch failed", {
            workflowId: workflow.id,
            stepIndex: step.index,
            cause: result.failure,
          });
          continue;
        }
        yield* Effect.logInfo("workflow DAG node dispatched", {
          workflowId: workflow.id,
          stepIndex: step.index,
          childThreadId,
          branch,
        });
      }
    }
  });

  yield* forkParked(
    sweep.pipe(
      Effect.catchCause((cause) => Effect.logWarning("workflow sweep failed", { cause })),
      Effect.repeat(Schedule.spaced("15 seconds")),
    ),
  );
});

export const startThreadWorkflowRunner = runner;
