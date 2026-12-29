import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Command,
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
  OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import {
  latestExecutedRun,
  latestRootProviderFailure,
} from "@t3tools/shared/orchestrationV2ThreadError";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../../serverActivation.ts";
import * as ServerSettings from "../../serverSettings.ts";
import {
  AUTO_RETRY_DELAY_MS,
  AUTO_RETRY_OUTPUT_ITEM_TYPES,
  AUTO_RETRY_PROGRESS_ITEM_TYPES,
  autoCompactContinueMessageId,
  autoCompactMessageId,
  canAutoCompactOverflow,
  canAutoRetry,
  failedBeforeAnyOutput,
  isDelayedAutoRetryFailure,
  MAX_AUTO_RETRY_ATTEMPTS,
  overflowRunIdFromCompactMessage,
  retryLineage,
} from "./FailedRunAutoRetryPolicy.ts";

export {
  isDelayedAutoRetryFailure,
  isTransientFailure,
  MAX_AUTO_RETRY_ATTEMPTS,
} from "./FailedRunAutoRetryPolicy.ts";

const MESSAGE_PREFIX = "auto-retry";
const ACTIVE_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

export type AutoRetryOriginMessage = Pick<
  OrchestrationV2ConversationMessage,
  "id" | "text" | "attachments" | "context"
>;

/**
 * Fork: a run that failed before any output usually never reached the
 * provider's history (Kiro drops rejected prompts), so resend the message.
 */
function replayText(original: string, attempt: number): string {
  // A native slash command must stay the first token and must not gain prose.
  if (original.trimStart().startsWith("/")) return original;
  const note = `(Automatic retry ${attempt}/${MAX_AUTO_RETRY_ATTEMPTS}: the previous attempt failed before any reply, so the original message is sent again.)`;
  return original.trim().length === 0 ? note : `${original}\n\n${note}`;
}

/** The user message a retry of `runId` would replay, if it needs one. */
export function autoRetryOriginMessageId(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems">,
  runId: OrchestrationV2Run["id"],
): OrchestrationV2Run["userMessageId"] | null {
  const run = projection.runs.find((candidate) => candidate.id === runId);
  if (run === undefined || !failedBeforeAnyOutput(run, projection.turnItems)) return null;
  const { originRunId } = retryLineage(run, projection.turnItems);
  return projection.runs.find((candidate) => candidate.id === originRunId)?.userMessageId ?? null;
}

export function autoRetryCommand(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "turnItems" | "runtimeRequests"
  >,
  runId: OrchestrationV2Run["id"],
  originMessage?: AutoRetryOriginMessage | null,
): OrchestrationV2Command | null {
  const { thread, runs } = projection;
  const run = runs.find((candidate) => candidate.id === runId);
  if (run === undefined || run.status !== "failed") return null;
  if (latestExecutedRun(runs)?.id !== run.id) return null;
  // An in-flight run means the user (or another worker) already moved on.
  if (runs.some((candidate) => ACTIVE_RUN_STATUSES.has(candidate.status))) return null;
  if (
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    thread.settledOverride === "settled" ||
    projection.runtimeRequests.some((request) => request.status === "pending")
  )
    return null;
  if (
    !canAutoRetry(run, latestRootProviderFailure(run, projection.turnItems), projection.turnItems)
  )
    return null;
  const lineage = retryLineage(run, projection.turnItems);
  const attempt = lineage.attempt + 1;
  const identity = `${MESSAGE_PREFIX}:${attempt}:${lineage.originRunId}`;
  const originRun = runs.find((candidate) => candidate.id === lineage.originRunId);
  const replay =
    originMessage !== undefined &&
    originMessage !== null &&
    originRun !== undefined &&
    originMessage.id === originRun.userMessageId &&
    failedBeforeAnyOutput(run, projection.turnItems)
      ? originMessage
      : null;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(identity),
    messageId: MessageId.make(identity),
    threadId: thread.id,
    text:
      replay === null
        ? `Continue where you left off. (Automatic retry ${attempt}/${MAX_AUTO_RETRY_ATTEMPTS} after a transient provider error.)`
        : replayText(replay.text, attempt),
    ...(replay?.context === undefined ? {} : { context: replay.context }),
    attachments: replay === null ? [] : [...replay.attachments],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "server",
  };
}

function recoveryBlocked(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "runtimeRequests">,
  run: OrchestrationV2Run,
): boolean {
  const { thread, runs } = projection;
  if (latestExecutedRun(runs)?.id !== run.id) return true;
  if (runs.some((candidate) => ACTIVE_RUN_STATUSES.has(candidate.status))) return true;
  return (
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    thread.settledOverride === "settled" ||
    projection.runtimeRequests.some((request) => request.status === "pending")
  );
}

/** Compact first; replaying the overflowed prompt would fail the same way. */
export function autoCompactCommand(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "turnItems" | "runtimeRequests"
  >,
  runId: OrchestrationV2Run["id"],
  originMessage?: AutoRetryOriginMessage | null,
): OrchestrationV2Command | null {
  const run = projection.runs.find((candidate) => candidate.id === runId);
  if (run === undefined || run.status !== "failed") return null;
  if (recoveryBlocked(projection, run)) return null;
  if (!canAutoCompactOverflow(run, latestRootProviderFailure(run, projection.turnItems)))
    return null;
  if (originMessage !== undefined && originMessage !== null) {
    if (originMessage.id !== run.userMessageId) return null;
    if (originMessage.text.trim().toLowerCase() === "/compact") return null;
  }
  const identity = autoCompactMessageId(run.id);
  return {
    type: "message.dispatch",
    commandId: CommandId.make(identity),
    messageId: MessageId.make(identity),
    threadId: projection.thread.id,
    text: "/compact",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "server",
  };
}

export function autoCompactContinueCommand(
  projection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "turnItems" | "runtimeRequests"
  >,
  compactRunId: OrchestrationV2Run["id"],
  originMessage?: AutoRetryOriginMessage | null,
): OrchestrationV2Command | null {
  const compactRun = projection.runs.find((candidate) => candidate.id === compactRunId);
  if (compactRun === undefined || compactRun.status !== "completed") return null;
  const overflowRunId = overflowRunIdFromCompactMessage(compactRun.userMessageId);
  if (overflowRunId === null) return null;
  if (recoveryBlocked(projection, compactRun)) return null;
  const overflowRun = projection.runs.find((candidate) => candidate.id === overflowRunId);
  if (overflowRun === undefined) return null;
  const identity = autoCompactContinueMessageId(overflowRunId);
  if (projection.runs.some((candidate) => candidate.userMessageId === identity)) return null;
  const replay =
    originMessage !== undefined &&
    originMessage !== null &&
    originMessage.id === overflowRun.userMessageId &&
    failedBeforeAnyOutput(overflowRun, projection.turnItems)
      ? originMessage
      : null;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(identity),
    messageId: MessageId.make(identity),
    threadId: projection.thread.id,
    text:
      replay === null
        ? "Continue where you left off. (Automatic compact after the context window was exceeded.)"
        : replay.text,
    ...(replay?.context === undefined ? {} : { context: replay.context }),
    attachments: replay === null ? [] : [...replay.attachments],
    dispatchMode: { type: "start_immediately" },
    createdBy: "user",
    creationSource: "server",
  };
}

/**
 * Transient provider errors retry immediately: a wait only lets the user race the retry by hand.
 * A usage-guidelines block waits five minutes, since a proxy switching nodes returns that text
 * and recovers after the switch.
 */
export const startFailedRunAutoRetry = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const settings = yield* ServerSettings.ServerSettingsService;

  const enabled = settings.getSettings.pipe(
    Effect.map((preferences) => preferences.autoRetryFailedThreads),
  );

  const loadOriginMessage = Effect.fnUntraced(function* (
    threadId: ThreadId,
    messageId: OrchestrationV2Run["userMessageId"] | null,
  ) {
    if (messageId === null) return null;
    return (
      (yield* projections.getThreadRecords(threadId, ["messages"], {
        messageIds: [messageId],
      })).messages.find((message) => message.id === messageId && message.role === "user") ?? null
    );
  });

  const evaluate = Effect.fnUntraced(function* (
    threadId: ThreadId,
    runId: OrchestrationV2Run["id"],
  ) {
    const projection = yield* projections.getThreadRecords(
      threadId,
      ["runs", "turnItems", "runtimeRequests"],
      {
        turnItemTypes: [
          "error",
          ...AUTO_RETRY_PROGRESS_ITEM_TYPES,
          ...AUTO_RETRY_OUTPUT_ITEM_TYPES,
        ],
        turnItemRunIds: [runId],
      },
    );
    const run = projection.runs.find((candidate) => candidate.id === runId);
    if (run?.status === "completed") {
      if (overflowRunIdFromCompactMessage(run.userMessageId) === null) return null;
      const overflowRunId = overflowRunIdFromCompactMessage(run.userMessageId);
      const overflowRun =
        overflowRunId === null
          ? undefined
          : projection.runs.find((candidate) => candidate.id === overflowRunId);
      const overflowItems =
        overflowRun === undefined
          ? projection
          : yield* projections.getThreadRecords(
              threadId,
              ["runs", "turnItems", "runtimeRequests"],
              {
                turnItemTypes: [
                  "error",
                  ...AUTO_RETRY_PROGRESS_ITEM_TYPES,
                  ...AUTO_RETRY_OUTPUT_ITEM_TYPES,
                ],
                turnItemRunIds: [runId, overflowRun.id],
              },
            );
      const originMessage = yield* loadOriginMessage(
        threadId,
        overflowRun !== undefined && failedBeforeAnyOutput(overflowRun, overflowItems.turnItems)
          ? overflowRun.userMessageId
          : null,
      );
      const command = autoCompactContinueCommand(overflowItems, runId, originMessage);
      return command === null ? null : { command, wait: false };
    }
    const originMessageId =
      run !== undefined &&
      canAutoCompactOverflow(run, latestRootProviderFailure(run, projection.turnItems))
        ? run.userMessageId
        : autoRetryOriginMessageId(projection, runId);
    const originMessage = yield* loadOriginMessage(threadId, originMessageId);
    const compact = autoCompactCommand(projection, runId, originMessage);
    if (compact !== null) return { command: compact, wait: false };
    const command = autoRetryCommand(projection, runId, originMessage);
    if (command === null) return null;
    const failed = projection.runs.find((candidate) => candidate.id === runId);
    return {
      command,
      wait:
        failed !== undefined &&
        isDelayedAutoRetryFailure(latestRootProviderFailure(failed, projection.turnItems)),
    };
  });

  // A failed run can be re-published (checkpoint, title); keep one retry per run.
  const pending = new Set<string>();

  const retry = Effect.fnUntraced(function* (threadId: ThreadId, run: OrchestrationV2Run) {
    if (!(yield* enabled)) return;
    const decision = yield* evaluate(threadId, run.id);
    if (decision === null) return;
    const command = decision.wait
      ? yield* Effect.sleep(Duration.millis(AUTO_RETRY_DELAY_MS)).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              if (!(yield* enabled)) return null;
              return (yield* evaluate(threadId, run.id))?.command ?? null;
            }),
          ),
        )
      : decision.command;
    if (command === null) return;
    yield* threads.dispatch(command);
    yield* Effect.logInfo(
      command.commandId.startsWith("auto-compact")
        ? "auto-compact dispatched"
        : "auto-retry dispatched",
      {
        threadId,
        failedRunId: run.id,
        commandId: command.commandId,
      },
    );
  });

  yield* forkParked(
    Stream.runForEach(engine.streamDomainEvents, (event) =>
      event.type === "run.updated" &&
      (event.payload.status === "failed" || event.payload.status === "completed") &&
      !pending.has(event.payload.id)
        ? Effect.sync(() => pending.add(event.payload.id)).pipe(
            Effect.andThen(retry(event.threadId, event.payload)),
            Effect.ensuring(Effect.sync(() => pending.delete(event.payload.id))),
            Effect.catchCause((cause) =>
              Effect.logWarning("auto-retry failed", { threadId: event.threadId, cause }),
            ),
            Effect.forkDetach,
            Effect.asVoid,
          )
        : Effect.void,
    ).pipe(Effect.catchCause((cause) => Effect.logWarning("auto-retry stopped", { cause }))),
  );
});
