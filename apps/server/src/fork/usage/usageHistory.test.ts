import { assert, describe, it } from "@effect/vitest";
import type { UsageBucket } from "@t3tools/contracts/usage";

import {
  dayInZone,
  daySpan,
  foldDailyUsage,
  foldModelRanking,
  isDay,
  shiftDay,
} from "./usageHistory.ts";

const bucket = (
  day: string,
  provider: "claude" | "codex" | "opencode",
  tokens: number,
  costUsd: number,
  model = "model-x",
): UsageBucket => ({
  day: day as UsageBucket["day"],
  provider,
  model,
  totals: {
    uncachedInputTokens: tokens,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
  },
  costUsd,
  cacheSavingsUsd: 0,
  costSource: "modelPriced",
  records: 1,
  unpricedRecords: 0,
  sessions: 1,
});

describe("usageHistory", () => {
  it("recognizes day strings only in YYYY-MM-DD form", () => {
    assert.isTrue(isDay("2026-10-04"));
    assert.isFalse(isDay("2026-10-4"));
    assert.isFalse(isDay("10/04/2026"));
    assert.isFalse(isDay(""));
  });

  it("shifts days across month and year boundaries", () => {
    assert.equal(shiftDay("2026-10-04" as UsageBucket["day"], -3), "2026-10-01");
    assert.equal(shiftDay("2026-10-01" as UsageBucket["day"], -1), "2026-09-30");
    assert.equal(shiftDay("2025-01-01" as UsageBucket["day"], -1), "2024-12-31");
  });

  it("formats the experienced day in the reporting zone, not UTC", () => {
    // 2026-10-04 17:00 UTC is already 2026-10-05 in Asia/Shanghai.
    assert.equal(dayInZone(Date.UTC(2026, 9, 4, 17), "Asia/Shanghai"), "2026-10-05");
    assert.equal(dayInZone(Date.UTC(2026, 9, 4, 17), "UTC"), "2026-10-04");
    // An unknown zone degrades to UTC instead of throwing.
    assert.equal(dayInZone(Date.UTC(2026, 9, 4, 17), "Mars/Olympus"), "2026-10-04");
  });

  it("folds buckets per day across providers and zero-fills gaps", () => {
    const days = foldDailyUsage(
      [
        bucket("2026-10-01", "claude", 100, 0.5),
        bucket("2026-10-01", "codex", 23.6, 0.25),
        bucket("2026-10-03", "claude", 10, 0.1),
        bucket("2026-10-05", "claude", 7, 0), // Outside the window: dropped.
      ],
      "2026-10-01" as UsageBucket["day"],
      "2026-10-03" as UsageBucket["day"],
    );

    assert.deepStrictEqual(days, [
      { day: "2026-10-01", totalTokens: 124, costUsd: 0.75 },
      { day: "2026-10-02", totalTokens: 0, costUsd: 0 },
      { day: "2026-10-03", totalTokens: 10, costUsd: 0.1 },
    ]);
  });

  it("returns an empty fold for an inverted window", () => {
    assert.deepStrictEqual(
      foldDailyUsage([], "2026-10-03" as UsageBucket["day"], "2026-10-01" as UsageBucket["day"]),
      [],
    );
  });

  it("folds model ranking per provider+model and keeps the last day and time used", () => {
    const rows = foldModelRanking(
      [
        {
          ...bucket("2026-10-01", "claude", 100, 0, "glm-5"),
          lastUsedAt: "2026-10-01T02:30:00.000Z",
        },
        // A scan that was not asked for times leaves the bucket without one.
        bucket("2026-10-01", "opencode", 100, 0, "glm-5"),
        {
          ...bucket("2026-10-02", "claude", 50, 0.2, "glm-5"),
          lastUsedAt: "2026-10-02T08:00:00.000Z",
        },
        { ...bucket("2026-10-02", "codex", 500, 1), lastUsedAt: "2026-10-02T09:15:00.000Z" },
        {
          ...bucket("2026-10-03", "claude", 999, 9, "glm-5"),
          lastUsedAt: "2026-10-03T00:00:00.000Z",
        }, // Outside the window: dropped.
      ],
      "2026-10-01" as UsageBucket["day"],
      "2026-10-02" as UsageBucket["day"],
    );

    assert.deepStrictEqual(rows, [
      {
        provider: "codex",
        model: "model-x",
        totalTokens: 500,
        costUsd: 1,
        lastDay: "2026-10-02" as UsageBucket["day"],
        lastUsedAt: "2026-10-02T09:15:00.000Z",
      },
      {
        provider: "claude",
        model: "glm-5",
        totalTokens: 150,
        costUsd: 0.2,
        lastDay: "2026-10-02" as UsageBucket["day"],
        lastUsedAt: "2026-10-02T08:00:00.000Z",
      },
      {
        provider: "opencode",
        model: "glm-5",
        totalTokens: 100,
        costUsd: 0,
        lastDay: "2026-10-01" as UsageBucket["day"],
      },
    ]);
  });

  it("folds a repeated vendor prefix into the same quota model", () => {
    const rows = foldModelRanking(
      [
        {
          ...bucket("2026-10-01", "claude", 100, 0, "glm-5.4"),
          lastUsedAt: "2026-10-01T02:00:00.000Z",
        },
        {
          ...bucket("2026-10-01", "claude", 40, 0.1, "glm/glm-5.4"),
          lastUsedAt: "2026-10-01T08:00:00.000Z",
        },
        bucket("2026-10-01", "claude", 10, 0, "opencode/deepseek-v4.1-flash"),
        bucket("2026-10-01", "opencode", 5, 0, "glm-5.4"),
      ],
      "2026-10-01" as UsageBucket["day"],
      "2026-10-01" as UsageBucket["day"],
    );

    assert.deepStrictEqual(rows, [
      {
        provider: "claude",
        model: "glm-5.4",
        totalTokens: 140,
        costUsd: 0.1,
        lastDay: "2026-10-01" as UsageBucket["day"],
        lastUsedAt: "2026-10-01T08:00:00.000Z",
      },
      {
        provider: "claude",
        model: "opencode/deepseek-v4.1-flash",
        totalTokens: 10,
        costUsd: 0,
        lastDay: "2026-10-01" as UsageBucket["day"],
      },
      {
        provider: "opencode",
        model: "glm-5.4",
        totalTokens: 5,
        costUsd: 0,
        lastDay: "2026-10-01" as UsageBucket["day"],
      },
    ]);
  });

  it("counts the inclusive day span and rejects inverted ranking windows", () => {
    assert.equal(
      daySpan("2026-10-01" as UsageBucket["day"], "2026-10-01" as UsageBucket["day"]),
      1,
    );
    assert.equal(
      daySpan("2026-10-01" as UsageBucket["day"], "2026-10-31" as UsageBucket["day"]),
      31,
    );
    assert.equal(
      daySpan("2026-10-03" as UsageBucket["day"], "2026-10-01" as UsageBucket["day"]),
      0,
    );
    assert.deepStrictEqual(
      foldModelRanking([], "2026-10-03" as UsageBucket["day"], "2026-10-01" as UsageBucket["day"]),
      [],
    );
  });
});
