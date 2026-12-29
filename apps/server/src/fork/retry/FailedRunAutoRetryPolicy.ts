import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";

export const MAX_AUTO_RETRY_ATTEMPTS = 3;

export const AUTO_RETRY_PROGRESS_ITEM_TYPES = [
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

/** Anything the provider showed the user; its absence means the prompt never landed. */
export const AUTO_RETRY_OUTPUT_ITEM_TYPES = ["assistant_message"] as const satisfies ReadonlyArray<
  OrchestrationV2TurnItem["type"]
>;

const NON_RETRYABLE_FAILURE_CODES: ReadonlySet<string> = new Set([
  "blocking_limit",
  "prompt_too_long",
  "rapid_refill_breaker",
  "compaction_failed",
  "image_error",
  "budget_exhausted",
  "malformed_tool_use_exhausted",
  "structured_output_retry_exhausted",
  "tool_deferred_unavailable",
  "api_error_400",
  "api_error_401",
  "api_error_403",
  "api_error_413",
  "api_error_422",
  "MODEL_CONTEXT_EXCEEDED",
  "context_length_exceeded",
  "model_context_window_exceeded",
]);

const NON_RETRYABLE_FAILURE_MESSAGE =
  /\b(?:MODEL_CONTEXT_EXCEEDED|context_exceeded|context_length_exceeded|model_context_window_exceeded|prompt_too_long)\b|prompt (?:is too long|exceeds the model(?:'s)? context window)|context window (?:limit|exceeded)|automatic compaction failed|\bretryable=false\b|\[1308\]|\[1310\]|已达到[^。.\n]*使用上限|\b(?:usage limit reached|quota exceeded|rate limit reached)\b/iu;

const CONTEXT_OVERFLOW_CODES: ReadonlySet<string> = new Set([
  "blocking_limit",
  "prompt_too_long",
  "MODEL_CONTEXT_EXCEEDED",
  "context_length_exceeded",
  "model_context_window_exceeded",
]);

const CONTEXT_OVERFLOW_MESSAGE =
  /\b(?:MODEL_CONTEXT_EXCEEDED|context_exceeded|context_length_exceeded|model_context_window_exceeded|prompt_too_long)\b|prompt (?:is too long|exceeds the model(?:'s)? context window)|context window (?:limit|exceeded)/iu;

const AUTO_COMPACT_MESSAGE_PREFIX = "auto-compact:";
const AUTO_COMPACT_CONTINUE_PREFIX = "auto-compact-continue:";

export function autoCompactMessageId(failedRunId: string): string {
  return `${AUTO_COMPACT_MESSAGE_PREFIX}${failedRunId}`;
}

export function autoCompactContinueMessageId(failedRunId: string): string {
  return `${AUTO_COMPACT_CONTINUE_PREFIX}${failedRunId}`;
}

export function overflowRunIdFromCompactMessage(userMessageId: string): string | null {
  return userMessageId.startsWith(AUTO_COMPACT_MESSAGE_PREFIX)
    ? userMessageId.slice(AUTO_COMPACT_MESSAGE_PREFIX.length)
    : null;
}

function isPermanentFailure(failure: OrchestrationV2ProviderFailure): boolean {
  return (
    (failure.code !== null && NON_RETRYABLE_FAILURE_CODES.has(failure.code)) ||
    NON_RETRYABLE_FAILURE_MESSAGE.test(failure.message)
  );
}

/** Context overflow can recover by compacting; a compact that already failed cannot. */
export function isContextOverflowFailure(failure: OrchestrationV2ProviderFailure | null): boolean {
  if (failure === null || failure.class === "usage_limit") return false;
  if (failure.code === "compaction_failed" || failure.code === "rapid_refill_breaker") return false;
  if (/\bautomatic compaction failed\b/iu.test(failure.message)) return false;
  return (
    (failure.code !== null && CONTEXT_OVERFLOW_CODES.has(failure.code)) ||
    CONTEXT_OVERFLOW_MESSAGE.test(failure.message)
  );
}

function isSyntheticDynamicTool(item: OrchestrationV2TurnItem): boolean {
  if (item.type !== "dynamic_tool") return false;
  const label = item.toolName ?? item.title ?? "";
  return (
    label.startsWith("Unsupported ACP update:") ||
    label === "Action required" ||
    label === "Compact context"
  );
}

/**
 * True when the run ended without any reply or tool call. Reasoning alone does
 * not count: it streams before a provider persists the turn.
 */
export function failedBeforeAnyOutput(
  run: Pick<OrchestrationV2Run, "id">,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
): boolean {
  return !turnItems.some(
    (item) =>
      item.runId === run.id &&
      item.toolNonExecutionKind === undefined &&
      !isSyntheticDynamicTool(item) &&
      (
        [...AUTO_RETRY_PROGRESS_ITEM_TYPES, ...AUTO_RETRY_OUTPUT_ITEM_TYPES] as ReadonlyArray<
          OrchestrationV2TurnItem["type"]
        >
      ).includes(item.type),
  );
}

/** Only failures that can plausibly succeed on a second try. */
export function isTransientFailure(failure: OrchestrationV2ProviderFailure | null): boolean {
  if (failure === null || failure.retryable === false) return false;
  if (failure.class === "usage_limit") return false;
  if (failure.class === "permission_error" || failure.class === "validation_error") return false;
  if (isPermanentFailure(failure)) return false;
  if (failure.retryable === true) return true;
  if (failure.class === "transport_error") return true;
  // An uncoded provider error is usually a local guard, not an API failure.
  return failure.class === "provider_error" && failure.code !== null;
}

export const AUTO_RETRY_DELAY_MS = 5 * 60 * 1000;

// A proxy mid node-switch returns this same refusal and is ready a few minutes later.
const PROXY_NODE_BLOCK = /request blocked\b[\s\S]{0,500}\busage guidelines\b/i;

/** A usage-guidelines block. Retried on a delay, not with the immediate path. */
export function isDelayedAutoRetryFailure(failure: OrchestrationV2ProviderFailure | null): boolean {
  if (failure === null || failure.retryable === false) return false;
  if (
    failure.class === "usage_limit" ||
    failure.class === "permission_error" ||
    failure.class === "validation_error"
  )
    return false;
  if (isPermanentFailure(failure)) return false;
  return PROXY_NODE_BLOCK.test(failure.message);
}

/** Persisted progress breaks a failure streak, including across server restarts. */
export function retryLineage(
  run: Pick<OrchestrationV2Run, "id" | "userMessageId">,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
): {
  readonly originRunId: string;
  readonly attempt: number;
} {
  const match = /^auto-retry:(\d+):(.+)$/.exec(run.userMessageId);
  // A preamble, reasoning or a checkpoint is not evidence that the retry worked.
  const recovered =
    match !== null &&
    turnItems.some(
      (item) =>
        item.runId === run.id &&
        item.status === "completed" &&
        item.toolNonExecutionKind === undefined &&
        !isSyntheticDynamicTool(item) &&
        AUTO_RETRY_PROGRESS_ITEM_TYPES.some((type) => type === item.type) &&
        (item.type !== "command_execution" ||
          ((item.exitCode === undefined || item.exitCode === 0) &&
            item.outputIndicatesFailure !== true)),
    );
  return match !== null && !recovered
    ? { originRunId: match[2]!, attempt: Number(match[1]) }
    : { originRunId: run.id, attempt: 0 };
}

export function canAutoRetry(
  run: OrchestrationV2Run,
  failure: OrchestrationV2ProviderFailure | null,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
): boolean {
  return (
    run.status === "failed" &&
    (isTransientFailure(failure) || isDelayedAutoRetryFailure(failure)) &&
    retryLineage(run, turnItems).attempt < MAX_AUTO_RETRY_ATTEMPTS
  );
}

export function canAutoCompactOverflow(
  run: OrchestrationV2Run,
  failure: OrchestrationV2ProviderFailure | null,
): boolean {
  if (run.status !== "failed" || !isContextOverflowFailure(failure)) return false;
  // A compact or its continuation already ran for this overflow; compacting again would loop.
  if (
    run.userMessageId.startsWith(AUTO_COMPACT_MESSAGE_PREFIX) ||
    run.userMessageId.startsWith(AUTO_COMPACT_CONTINUE_PREFIX)
  )
    return false;
  return true;
}

/** Keep queued work behind overflow recovery until compact finishes and the turn continues. */
export function holdsQueueForOverflowCompact(
  latestRun: OrchestrationV2Run | null,
  failure: OrchestrationV2ProviderFailure | null,
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "userMessageId">>,
): boolean {
  if (latestRun === null) return false;
  if (canAutoCompactOverflow(latestRun, failure)) return true;
  const overflowRunId = overflowRunIdFromCompactMessage(latestRun.userMessageId);
  if (overflowRunId === null || latestRun.status !== "completed") return false;
  const continueId = autoCompactContinueMessageId(overflowRunId);
  return !runs.some((run) => run.userMessageId === continueId);
}
