import { assert, describe, it } from "@effect/vitest";

import { foldGemmaUsage, gemmaHistorySlice, parseGemmaHit } from "./gemmaUsage.ts";

describe("gemmaUsage", () => {
  it("parses a log hit and drops a row without a day", () => {
    assert.deepEqual(
      parseGemmaHit({
        day: "2026-12-13",
        model: "gemma-4-26b-a4b-it",
        prompt: "100",
        cached: 40,
        completion: "10",
      }),
      { day: "2026-12-13", model: "gemma-4-26b-a4b-it", prompt: 100, cached: 40, completion: 10 },
    );
    assert.equal(parseGemmaHit({ model: "gemma", prompt: 1 }), null);
  });

  it("splits the trailing week from older days and keeps cache inside input", () => {
    const snapshot = foldGemmaUsage({
      rows: [
        { day: "2026-12-13", model: "gemma", prompt: 100, cached: 40, completion: 10 },
        { day: "2026-12-01", model: "gemma", prompt: 50, cached: 0, completion: 5 },
      ],
      today: "2026-12-13",
      checkedAt: "2026-12-13T14:00:00.000Z",
    });
    assert.equal(snapshot.provider.usage.totalTokens, 110);
    assert.equal(snapshot.provider.usage.todayTokens, 110);
    assert.equal(snapshot.provider.usage.allTimeTokens, 165);
    assert.deepEqual(snapshot.provider.usage.tokens, {
      prompt: 100,
      cached: 40,
      completion: 10,
      todayPrompt: 100,
      todayCached: 40,
      todayCompletion: 10,
      allTimePrompt: 150,
      allTimeCached: 40,
      allTimeCompletion: 15,
    });
    assert.deepEqual(
      snapshot.provider.usage.models.map((row) => [row.model, row.totalTokens]),
      [
        ["输入", 100],
        ["缓存", 40],
        ["输出", 10],
      ],
    );
    assert.equal(snapshot.provider.usageLimits.unavailable.reason, "localModel");
    assert.deepEqual(gemmaHistorySlice(snapshot, "2026-12-01"), {
      totalTokens: 55,
      costUsd: 0,
      promptTokens: 50,
      cachedTokens: 0,
      completionTokens: 5,
    });
    assert.equal(gemmaHistorySlice(snapshot, "2026-12-12"), undefined);
  });
});
