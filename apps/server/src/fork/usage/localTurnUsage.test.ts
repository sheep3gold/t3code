import { assert, describe, it } from "@effect/vitest";
import type { UsageBucket, UsageDay } from "@t3tools/contracts/usage";

import {
  foldInstanceUsage,
  isGrokQuotaModel,
  turnTotals,
  uncoveredTurnBuckets,
  usageReportsTokens,
  type CountedTurn,
} from "./localTurnUsage.ts";

const turn = (overrides: Partial<CountedTurn> = {}): CountedTurn => ({
  instanceId: "cursor",
  model: "grok-4.7",
  at: "2026-12-17T07:02:00.000Z",
  inputTokens: 100,
  cachedInputTokens: 40,
  cacheCreationTokens: 10,
  outputTokens: 25,
  reasoningTokens: 5,
  ...overrides,
});

const official = (model: string): UsageBucket => ({
  day: "2026-12-17" as UsageDay,
  provider: "cursor",
  model,
  totals: {
    uncachedInputTokens: 1,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
  },
  costUsd: 0,
  cacheSavingsUsd: 0,
  costSource: "unpriced",
  records: 1,
  unpricedRecords: 1,
  sessions: 1,
});

describe("local turn usage", () => {
  it("does not add cache twice when Cursor's input already includes it", () => {
    const totals = turnTotals(
      turn({ inputTokens: 100, cachedInputTokens: 40, cacheCreationTokens: 10 }),
      true,
    );
    assert.equal(totals.uncachedInputTokens, 50);
    assert.equal(totals.cachedInputTokens, 40);
    assert.equal(totals.cacheCreationTokens, 10);
    assert.equal(
      totals.uncachedInputTokens + totals.cachedInputTokens + totals.cacheCreationTokens,
      100,
    );
  });

  it("fills a card from recorded turns when the official scan has no tokens", () => {
    assert.isFalse(usageReportsTokens({ available: false }));
    assert.isFalse(usageReportsTokens({ available: true, totalTokens: 0, allTimeTokens: 0 }));
    const usage = foldInstanceUsage(
      [
        turn(),
        turn({
          at: "2026-12-10T02:00:00.000Z",
          inputTokens: 10,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 0,
        }),
      ],
      "cursor",
      true,
      "2026-12-17" as UsageDay,
    );
    // 2026-12-17 07:02Z is still that Shanghai day. Input 100 includes cache, plus 25 output.
    assert.equal(usage?.todayTokens, 125);
    assert.equal(usage?.totalTokens, 125);
    // Dec 10 is outside the trailing week, so it counts only in the all-time total.
    assert.equal(usage?.allTimeTokens, 135);
    assert.deepEqual(usage?.models, [{ model: "grok-4.7", totalTokens: 125, costUsd: 0 }]);
  });

  it("does not treat a Gemini model as Grok quota", () => {
    assert.isTrue(isGrokQuotaModel("grok-4.7"));
    assert.isTrue(isGrokQuotaModel("xai/grok-4"));
    assert.isFalse(isGrokQuotaModel("gemini-4-hydrogen-high"));
    const usage = foldInstanceUsage(
      [
        turn(),
        turn({ model: "gemini-4-hydrogen-high", inputTokens: 700, outputTokens: 16 }),
      ].filter((row) => isGrokQuotaModel(row.model)),
      "cursor",
      true,
      "2026-12-17" as UsageDay,
    );
    assert.deepEqual(usage?.models, [{ model: "grok-4.7", totalTokens: 125, costUsd: 0 }]);
  });

  it("leaves a model out of the ranking when the official scan already has it", () => {
    const buckets = uncoveredTurnBuckets(
      [
        turn(),
        turn({
          model: "composer-2.5",
          inputTokens: 8,
          cachedInputTokens: 0,
          cacheCreationTokens: 0,
          outputTokens: 2,
        }),
      ],
      [official("grok-4.7")],
      new Map([["cursor", "cursor"]]),
    );
    assert.deepEqual(
      buckets.map((bucket) => bucket.model),
      ["composer-2.5"],
    );
  });
});
