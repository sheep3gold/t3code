import type {
  OrchestrationV2ProviderFailure,
  OrchestrationV2Run,
  OrchestrationV2ServerCommand,
  OrchestrationV2ThreadProjection,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { EventId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { expect, it } from "@effect/vitest";
import { describe } from "vite-plus/test";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../serverSettings.ts";
import {
  type AutoRetryOriginMessage,
  autoCompactCommand,
  autoCompactContinueCommand,
  autoRetryCommand,
  autoRetryOriginMessageId,
  isDelayedAutoRetryFailure,
  isTransientFailure,
  MAX_AUTO_RETRY_ATTEMPTS,
  startFailedRunAutoRetry,
} from "./FailedRunAutoRetry.ts";
import {
  canAutoCompactOverflow,
  failedBeforeAnyOutput,
  holdsQueueForOverflowCompact,
  isContextOverflowFailure,
} from "./FailedRunAutoRetryPolicy.ts";

type Projection = Parameters<typeof autoRetryCommand>[0];

const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 9, 20, 12, minute));

const apiError: OrchestrationV2ProviderFailure = {
  class: "provider_error",
  message: "Claude gave up after repeated API errors.",
  code: "api_error",
  retryable: null,
};

const guidelinesBlock: OrchestrationV2ProviderFailure = {
  class: "provider_error",
  message:
    "Request blocked We are unable to complete this request because it was blocked under the model provider's usage guidelines. Try a less sensitive prompt.",
  code: null,
  retryable: null,
};

function run(
  id: string,
  ordinal: number,
  status: OrchestrationV2Run["status"],
  userMessageId = `message-${id}`,
): OrchestrationV2Run {
  return {
    id,
    threadId: "thread-1",
    ordinal,
    status,
    userMessageId,
    rootNodeId: `node-${id}`,
    requestedAt: at(ordinal),
    startedAt: at(ordinal),
    completedAt: status === "running" || status === "queued" ? null : at(ordinal),
  } as unknown as OrchestrationV2Run;
}

function progressItem(
  failed: OrchestrationV2Run,
  overrides: Partial<OrchestrationV2TurnItem> = {},
): OrchestrationV2TurnItem {
  return {
    id: `tool-${failed.id}`,
    threadId: failed.threadId,
    runId: failed.id,
    nodeId: `tool-node-${failed.id}`,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed",
    title: null,
    startedAt: failed.startedAt,
    completedAt: failed.completedAt,
    updatedAt: failed.completedAt,
    type: "command_execution",
    input: "git status --short",
    ...overrides,
  } as OrchestrationV2TurnItem;
}

function projection(
  runs: ReadonlyArray<OrchestrationV2Run>,
  failure: OrchestrationV2ProviderFailure | null = apiError,
  overrides: { thread?: object; runtimeRequests?: ReadonlyArray<object> } = {},
): Projection {
  const failed = runs.findLast((candidate) => candidate.status === "failed");
  const turnItems =
    failure === null || failed === undefined
      ? []
      : [
          {
            id: `error-${failed.id}`,
            type: "error",
            status: "failed",
            runId: failed.id,
            nodeId: failed.rootNodeId,
            ordinal: 1,
            updatedAt: failed.completedAt,
            failure,
          },
        ];
  return {
    thread: {
      id: "thread-1",
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      ...overrides.thread,
    },
    runs,
    turnItems,
    runtimeRequests: overrides.runtimeRequests ?? [],
  } as unknown as Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "turnItems" | "runtimeRequests"
  >;
}

const imageAttachment = {
  type: "image",
  id: "thread-1-image-1",
  name: "IMG_6590.png",
  mimeType: "image/png",
  sizeBytes: 4_554_175,
} as const;

function userMessage(
  id: string,
  text: string,
  attachments: ReadonlyArray<object> = [],
): AutoRetryOriginMessage & { readonly role: "user" } {
  return { id, role: "user", text, attachments } as unknown as AutoRetryOriginMessage & {
    readonly role: "user";
  };
}

describe("FailedRunAutoRetry", () => {
  it("retries only transient provider and transport failures", () => {
    expect(isTransientFailure(apiError)).toBe(true);
    expect(
      isTransientFailure({ ...apiError, class: "transport_error", code: null, message: "reset" }),
    ).toBe(true);
    expect(isTransientFailure({ ...apiError, class: "unknown", retryable: true })).toBe(true);
    // A provider error without a code is a local guard such as an oversized handoff.
    expect(isTransientFailure({ ...apiError, code: null })).toBe(false);
    expect(isTransientFailure(guidelinesBlock)).toBe(false);
    expect(isDelayedAutoRetryFailure(guidelinesBlock)).toBe(true);
    expect(isDelayedAutoRetryFailure({ ...guidelinesBlock, retryable: false })).toBe(false);
    expect(
      isDelayedAutoRetryFailure({ ...apiError, code: null, message: "Provider turn failed." }),
    ).toBe(false);
    expect(isTransientFailure({ ...apiError, retryable: false })).toBe(false);
    expect(isTransientFailure({ ...apiError, class: "usage_limit", retryable: true })).toBe(false);
    expect(isTransientFailure({ ...apiError, class: "permission_error" })).toBe(false);
    expect(isTransientFailure({ ...apiError, class: "validation_error" })).toBe(false);
    expect(isTransientFailure(null)).toBe(false);
    for (const permanent of [
      { ...apiError, code: "blocking_limit", message: "Claude stopped." },
      { ...apiError, code: "prompt_too_long", message: "Claude stopped." },
      { ...apiError, code: "api_error_400", message: "Bad request." },
      { ...apiError, code: "-32603", message: "MODEL_CONTEXT_EXCEEDED: exceeded window" },
      {
        ...apiError,
        code: "-32603",
        message: "[1308][已达到 5 小时的使用上限。您的限额将在 2026-12-29 04:41:29 重置。]",
      },
    ] satisfies ReadonlyArray<OrchestrationV2ProviderFailure>) {
      expect(isTransientFailure(permanent)).toBe(false);
      expect(isDelayedAutoRetryFailure(permanent)).toBe(false);
    }
  });

  it("compacts a context overflow instead of retrying the same prompt", () => {
    const overflow: OrchestrationV2ProviderFailure = {
      ...apiError,
      code: "prompt_too_long",
      message: "Claude stopped: the prompt exceeds the model's context window.",
      retryable: false,
    };
    expect(isContextOverflowFailure(overflow)).toBe(true);
    expect(
      isContextOverflowFailure({
        ...overflow,
        class: "usage_limit",
        message: "Claude usage limit reached.",
      }),
    ).toBe(false);
    expect(
      isContextOverflowFailure({
        ...apiError,
        code: "compaction_failed",
        message: "automatic compaction failed",
      }),
    ).toBe(false);

    const failed = run("run-2", 2, "failed");
    const snapshot = projection([failed], overflow);
    expect(canAutoCompactOverflow(failed, overflow)).toBe(true);
    expect(autoRetryCommand(snapshot, failed.id)).toBeNull();
    expect(
      autoCompactCommand(snapshot, failed.id, userMessage("message-run-2", "Keep going")),
    ).toMatchObject({
      commandId: "auto-compact:run-2",
      text: "/compact",
      attachments: [],
    });
    expect(
      autoCompactCommand(snapshot, failed.id, userMessage("message-run-2", "/compact")),
    ).toBeNull();
    expect(holdsQueueForOverflowCompact(failed, overflow, snapshot.runs)).toBe(true);

    const compact = run("run-3", 3, "completed", "auto-compact:run-2");
    const afterCompact = projection([failed, compact], overflow);
    expect(
      autoCompactContinueCommand(
        afterCompact,
        compact.id,
        userMessage("message-run-2", "Keep going"),
      ),
    ).toMatchObject({
      commandId: "auto-compact-continue:run-2",
      text: "Keep going",
    });
    expect(holdsQueueForOverflowCompact(compact, null, afterCompact.runs)).toBe(true);

    const continued = run("run-4", 4, "failed", "auto-compact-continue:run-2");
    expect(canAutoCompactOverflow(continued, overflow)).toBe(false);
    expect(
      autoCompactCommand(projection([failed, compact, continued], overflow), continued.id),
    ).toBeNull();
  });

  it("continues the latest failed run with a deterministic first attempt", () => {
    const command = autoRetryCommand(
      projection([run("run-1", 1, "completed"), run("run-2", 2, "failed")]),
      "run-2" as OrchestrationV2Run["id"],
    );
    expect(command).toMatchObject({
      type: "message.dispatch",
      commandId: "auto-retry:1:run-2",
      messageId: "auto-retry:1:run-2",
      threadId: "thread-1",
      dispatchMode: { type: "start_immediately" },
    });
  });

  it("chains attempts to the original run and stops at the cap", () => {
    const second = autoRetryCommand(
      projection([run("run-2", 2, "failed"), run("run-3", 3, "failed", "auto-retry:1:run-2")]),
      "run-3" as OrchestrationV2Run["id"],
    );
    expect(second?.commandId).toBe("auto-retry:2:run-2");
    expect(
      autoRetryCommand(
        projection([run("run-5", 5, "failed", `auto-retry:${MAX_AUTO_RETRY_ATTEMPTS}:run-2`)]),
        "run-5" as OrchestrationV2Run["id"],
      ),
    ).toBeNull();
    expect(
      autoRetryCommand(
        projection([
          run("run-5", 5, "failed", `auto-retry:${MAX_AUTO_RETRY_ATTEMPTS}:run-2`),
          run("run-6", 6, "queued"),
        ]),
        "run-5" as OrchestrationV2Run["id"],
      ),
    ).toBeNull();
  });

  it("leaves the thread alone once something else happened", () => {
    const failed = run("run-2", 2, "failed");
    const id = failed.id;
    // The user already sent a newer message that finished.
    expect(autoRetryCommand(projection([failed, run("run-3", 3, "completed")]), id)).toBeNull();
    // The unfinished turn must recover before either kind of queued follow-up.
    for (const queued of [
      run("run-3", 3, "queued"),
      { ...run("run-3", 3, "queued"), queueHeld: true },
    ]) {
      expect(autoRetryCommand(projection([failed, queued]), id)).toMatchObject({
        type: "message.dispatch",
        commandId: "auto-retry:1:run-2",
        dispatchMode: { type: "start_immediately" },
      });
    }
    expect(autoRetryCommand(projection([failed, run("run-3", 3, "running")]), id)).toBeNull();
    // Waiting on the user, or the thread was archived or settled.
    expect(
      autoRetryCommand(
        projection([failed], apiError, { runtimeRequests: [{ status: "pending" }] }),
        id,
      ),
    ).toBeNull();
    expect(
      autoRetryCommand(projection([failed], apiError, { thread: { archivedAt: at(9) } }), id),
    ).toBeNull();
    expect(
      autoRetryCommand(
        projection([failed], apiError, { thread: { settledOverride: "settled" } }),
        id,
      ),
    ).toBeNull();
    // A usage limit belongs to the usage-limit recovery worker.
    expect(
      autoRetryCommand(projection([failed], { ...apiError, class: "usage_limit" }), id),
    ).toBeNull();
    // A usage-guidelines block is retried, and the same three-try cap applies.
    expect(autoRetryCommand(projection([failed], guidelinesBlock), id)?.commandId).toBe(
      "auto-retry:1:run-2",
    );
    expect(
      autoRetryCommand(
        projection([run("run-5", 5, "failed", "auto-retry:3:run-2")], guidelinesBlock),
        "run-5" as OrchestrationV2Run["id"],
      ),
    ).toBeNull();
  });

  it.effect.each([false, true])("retries immediately with recovered progress=%s", (recovered) =>
    Effect.gen(function* () {
      const dispatched = yield* Deferred.make<OrchestrationV2ServerCommand>();
      const failed = run("run-2", 2, "failed", recovered ? "auto-retry:3:run-1" : "message-run-2");
      const snapshot = projection([failed]);
      const turnItems = [...snapshot.turnItems, ...(recovered ? [progressItem(failed)] : [])];
      const messages = [userMessage("message-run-2", "看看这几张图", [imageAttachment])];
      const event: OrchestrationV2DomainEvent = {
        id: EventId.make("event-failed"),
        threadId: failed.threadId,
        occurredAt: at(2),
        type: "run.updated",
        payload: failed,
      };
      const layer = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          streamDomainEvents: Stream.fromIterable([event]),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadRecords: (_threadId, _records, filter) =>
            Effect.succeed({
              ...snapshot,
              messages: messages.filter(
                (message) =>
                  filter?.messageIds === undefined || filter.messageIds.includes(message.id),
              ),
              turnItems: turnItems.filter(
                (item) =>
                  (filter?.turnItemTypes === undefined ||
                    filter.turnItemTypes.includes(item.type)) &&
                  (filter?.turnItemRunIds === undefined ||
                    filter.turnItemRunIds.includes(item.runId)),
              ),
            } as never),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          dispatch: (command) =>
            Deferred.succeed(dispatched, command).pipe(
              Effect.andThen(Effect.succeed({ sequence: 1, storedEvents: [] })),
            ),
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({ autoRetryFailedThreads: true } as never),
        }),
        // A backoff would leave the retry pending until the clock is advanced.
        TestClock.layer(),
      );
      yield* startFailedRunAutoRetry.pipe(Effect.provide(layer));
      const command = yield* Deferred.await(dispatched);
      expect(command.commandId).toBe("auto-retry:1:run-2");
      // Without any output the original message and its images go out again.
      expect(command).toMatchObject(
        recovered
          ? { attachments: [], text: expect.stringContaining("Continue where you left off") }
          : { attachments: [imageAttachment], text: expect.stringContaining("看看这几张图") },
      );
    }),
  );

  it.effect("dispatches /compact when a run fails because the context window is full", () =>
    Effect.gen(function* () {
      const dispatched = yield* Deferred.make<OrchestrationV2ServerCommand>();
      const overflow: OrchestrationV2ProviderFailure = {
        ...apiError,
        code: "blocking_limit",
        message: "Claude stopped: the prompt exceeds the model's context window. Run /compact.",
        retryable: false,
      };
      const failed = run("run-2", 2, "failed");
      const snapshot = projection([failed], overflow);
      const event: OrchestrationV2DomainEvent = {
        id: EventId.make("event-overflow"),
        threadId: failed.threadId,
        occurredAt: at(2),
        type: "run.updated",
        payload: failed,
      };
      const layer = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          streamDomainEvents: Stream.fromIterable([event]),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadRecords: (_threadId, _records, filter) =>
            Effect.succeed({
              ...snapshot,
              messages: [userMessage("message-run-2", "Keep going")].filter(
                (message) =>
                  filter?.messageIds === undefined || filter.messageIds.includes(message.id),
              ),
            } as never),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          dispatch: (command) =>
            Deferred.succeed(dispatched, command).pipe(
              Effect.andThen(Effect.succeed({ sequence: 1, storedEvents: [] })),
            ),
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({ autoRetryFailedThreads: true } as never),
        }),
        TestClock.layer(),
      );
      yield* startFailedRunAutoRetry.pipe(Effect.provide(layer));
      const command = yield* Deferred.await(dispatched);
      expect(command).toMatchObject({
        commandId: "auto-compact:run-2",
        text: "/compact",
      });
    }),
  );

  it.effect("retries a usage-guidelines block five minutes later, and not before", () =>
    Effect.gen(function* () {
      const dispatched = yield* Deferred.make<OrchestrationV2ServerCommand>();
      const failed = run("run-2", 2, "failed");
      const snapshot = projection([failed], guidelinesBlock);
      const event: OrchestrationV2DomainEvent = {
        id: EventId.make("event-blocked"),
        threadId: failed.threadId,
        occurredAt: at(2),
        type: "run.updated",
        payload: failed,
      };
      const layer = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          streamDomainEvents: Stream.fromIterable([event]),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadRecords: () => Effect.succeed({ ...snapshot, messages: [] } as never),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          dispatch: (command) =>
            Deferred.succeed(dispatched, command).pipe(
              Effect.andThen(Effect.succeed({ sequence: 1, storedEvents: [] })),
            ),
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({ autoRetryFailedThreads: true } as never),
        }),
      );
      // No TestClock.layer() here: the retry must sleep on the clock this test adjusts.
      yield* startFailedRunAutoRetry.pipe(Effect.provide(layer));
      // Let the detached retry reach its sleep before moving the clock.
      yield* TestClock.adjust(0);
      yield* TestClock.adjust("4 minutes");
      expect(yield* Deferred.isDone(dispatched)).toBe(false);
      yield* TestClock.adjust("1 minute");
      const command = yield* Deferred.await(dispatched);
      expect(command).toMatchObject({
        commandId: "auto-retry:1:run-2",
        text: expect.stringContaining("Automatic retry 1/3"),
      });
    }),
  );

  it.effect("drops a delayed retry when the thread moves on during the wait", () =>
    Effect.gen(function* () {
      const dispatched = yield* Deferred.make<OrchestrationV2ServerCommand>();
      const failed = run("run-2", 2, "failed");
      const movedOn = projection([failed, run("run-3", 3, "running")], guidelinesBlock);
      const blocked = projection([failed], guidelinesBlock);
      let reads = 0;
      const event: OrchestrationV2DomainEvent = {
        id: EventId.make("event-blocked"),
        threadId: failed.threadId,
        occurredAt: at(2),
        type: "run.updated",
        payload: failed,
      };
      const layer = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          streamDomainEvents: Stream.fromIterable([event]),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadRecords: (_threadId, _records, filter) => {
            if (filter?.messageIds === undefined) reads += 1;
            return Effect.succeed({
              ...(reads === 1 ? blocked : movedOn),
              messages: [],
            } as never);
          },
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          dispatch: (command) =>
            Deferred.succeed(dispatched, command).pipe(
              Effect.andThen(Effect.succeed({ sequence: 1, storedEvents: [] })),
            ),
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({ autoRetryFailedThreads: true } as never),
        }),
      );
      yield* startFailedRunAutoRetry.pipe(Effect.provide(layer));
      yield* TestClock.adjust(0);
      yield* TestClock.adjust("5 minutes");
      expect(reads).toBe(2);
      expect(yield* Deferred.isDone(dispatched)).toBe(false);
    }),
  );

  it("starts fresh after a completed retry and a new user message", () => {
    const runs = [
      run("run-1", 1, "failed"),
      run("run-2", 2, "completed", "auto-retry:1:run-1"),
      run("run-3", 3, "failed"),
    ];
    const command = autoRetryCommand(projection(runs), "run-3" as OrchestrationV2Run["id"]);
    expect(command?.commandId).toBe("auto-retry:1:run-3");
  });

  it.each([
    "command_execution",
    "file_change",
    "file_search",
    "web_search",
    "dynamic_tool",
  ] as const)("starts a fresh chain after a successful %s even at the retry cap", (type) => {
    const failed = run("run-4", 4, "failed", "auto-retry:3:run-1");
    const snapshot = projection([failed]);
    const recovered = {
      ...snapshot,
      turnItems: [...snapshot.turnItems, progressItem(failed, { type })],
    };
    const command = autoRetryCommand(recovered, failed.id);
    expect(command).toMatchObject({
      commandId: "auto-retry:1:run-4",
      messageId: "auto-retry:1:run-4",
      text: expect.stringContaining("Automatic retry 1/3"),
    });
    expect(autoRetryCommand(recovered, failed.id)).toEqual(command);

    const next = run("run-5", 5, "failed", "auto-retry:1:run-4");
    const nextSnapshot = projection([failed, next]);
    expect(
      autoRetryCommand(
        { ...nextSnapshot, turnItems: [...nextSnapshot.turnItems, ...recovered.turnItems] },
        next.id,
      )?.commandId,
    ).toBe("auto-retry:2:run-4");
  });

  it.each([
    { status: "pending" },
    { status: "running" },
    { status: "failed" },
    { status: "cancelled" },
    { status: "interrupted" },
    { exitCode: 1 },
    { outputIndicatesFailure: true },
    { toolNonExecutionKind: "denied" },
    { type: "dynamic_tool", toolName: "Unsupported ACP update: cursor_update" },
    { type: "dynamic_tool", title: "Action required" },
    { type: "dynamic_tool", title: "Compact context" },
    { type: "assistant_message", text: "Let me try again." },
    { type: "reasoning", text: "Thinking" },
    { type: "user_message" },
    { type: "system_notice" },
    { type: "checkpoint" },
  ] satisfies ReadonlyArray<Partial<OrchestrationV2TurnItem>>)(
    "does not reset for an unsuccessful tool or bookkeeping item: %j",
    (overrides) => {
      const failed = run("run-4", 4, "failed", "auto-retry:3:run-1");
      const snapshot = projection([failed]);
      expect(
        autoRetryCommand(
          {
            ...snapshot,
            turnItems: [...snapshot.turnItems, progressItem(failed, overrides)],
          },
          failed.id,
        ),
      ).toBeNull();
    },
  );

  it("treats synthetic dynamic tools as non-output when checking replay eligibility", () => {
    const failed = run("run-2", 2, "failed");
    for (const overrides of [
      { type: "dynamic_tool", toolName: "Unsupported ACP update: cursor_update" },
      { type: "dynamic_tool", title: "Action required" },
      { type: "dynamic_tool", title: "Compact context" },
      { type: "dynamic_tool", toolNonExecutionKind: "denied" },
    ] satisfies ReadonlyArray<Partial<OrchestrationV2TurnItem>>) {
      expect(failedBeforeAnyOutput(failed, [progressItem(failed, overrides)])).toBe(true);
    }
  });

  it("does not reset for successful work in an earlier run", () => {
    const earlier = run("run-1", 1, "failed");
    const failed = run("run-4", 4, "failed", "auto-retry:3:run-1");
    const snapshot = projection([earlier, failed]);
    expect(
      autoRetryCommand(
        {
          ...snapshot,
          turnItems: [...snapshot.turnItems, progressItem(earlier)],
        },
        failed.id,
      ),
    ).toBeNull();
  });

  it("does not retry permanent errors even after successful work", () => {
    const failed = run("run-4", 4, "failed", "auto-retry:3:run-1");
    const snapshot = projection([failed], { ...apiError, class: "usage_limit" });
    expect(
      autoRetryCommand(
        {
          ...snapshot,
          turnItems: [...snapshot.turnItems, progressItem(failed)],
        },
        failed.id,
      ),
    ).toBeNull();
  });

  it("still caps at 3 consecutive failures when there is no intervening success", () => {
    // Without a success, the chain should still enforce the cap.
    const runs = [
      run("run-1", 1, "failed"),
      run("run-2", 2, "failed", "auto-retry:1:run-1"),
      run("run-3", 3, "failed", "auto-retry:2:run-1"),
      run("run-4", 4, "failed", "auto-retry:3:run-1"),
    ];
    expect(autoRetryCommand(projection(runs), "run-4" as OrchestrationV2Run["id"])).toBeNull();
  });

  it("replays the original message and images when the run failed before any output", () => {
    const failed = run("run-2", 2, "failed");
    const snapshot = projection([run("run-1", 1, "completed"), failed]);
    expect(autoRetryOriginMessageId(snapshot, failed.id)).toBe("message-run-2");
    const command = autoRetryCommand(
      snapshot,
      failed.id,
      userMessage("message-run-2", "帮忙看看这几个可以吗", [imageAttachment]),
    );
    expect(command).toMatchObject({
      commandId: "auto-retry:1:run-2",
      attachments: [imageAttachment],
      text: expect.stringMatching(/^帮忙看看这几个可以吗\n\n\(Automatic retry 1\/3: /),
    });
  });

  it("keeps replaying the first message across a chain of empty failures", () => {
    const runs = [run("run-2", 2, "failed"), run("run-3", 3, "failed", "auto-retry:1:run-2")];
    const snapshot = projection(runs);
    expect(autoRetryOriginMessageId(snapshot, "run-3" as OrchestrationV2Run["id"])).toBe(
      "message-run-2",
    );
    const command = autoRetryCommand(
      snapshot,
      "run-3" as OrchestrationV2Run["id"],
      userMessage("message-run-2", "原始问题", [imageAttachment]),
    );
    expect(command).toMatchObject({
      commandId: "auto-retry:2:run-2",
      attachments: [imageAttachment],
      text: expect.stringContaining("Automatic retry 2/3"),
    });
  });

  it.each([
    { type: "assistant_message", text: "Half an answer" },
    { type: "command_execution" },
    { type: "dynamic_tool", status: "failed" },
  ] satisfies ReadonlyArray<Partial<OrchestrationV2TurnItem>>)(
    "continues instead of replaying once the provider produced output: %j",
    (overrides) => {
      const failed = run("run-2", 2, "failed");
      const snapshot = projection([failed]);
      const withOutput = {
        ...snapshot,
        turnItems: [...snapshot.turnItems, progressItem(failed, overrides)],
      };
      expect(autoRetryOriginMessageId(withOutput, failed.id)).toBeNull();
      expect(
        autoRetryCommand(
          withOutput,
          failed.id,
          userMessage("message-run-2", "q", [imageAttachment]),
        ),
      ).toMatchObject({
        attachments: [],
        text: expect.stringContaining("Continue where you left off"),
      });
    },
  );

  it("replays a native slash command verbatim and ignores an unrelated message", () => {
    const failed = run("run-2", 2, "failed");
    const snapshot = projection([failed]);
    expect(
      autoRetryCommand(snapshot, failed.id, userMessage("message-run-2", "/compact")),
    ).toMatchObject({
      text: "/compact",
    });
    expect(
      autoRetryCommand(
        snapshot,
        failed.id,
        userMessage("message-other", "stale", [imageAttachment]),
      ),
    ).toMatchObject({
      attachments: [],
      text: expect.stringContaining("Continue where you left off"),
    });
  });
});
