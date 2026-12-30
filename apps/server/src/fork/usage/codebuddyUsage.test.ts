import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import type { UsageDay } from "@t3tools/contracts/usage";

import {
  clearCodebuddyUsageCache,
  foldCodebuddyInstanceUsage,
  isCodebuddyUsageInstance,
  parseCodebuddyUsageLine,
  readCodebuddyUsage,
  codebuddyUsageBuckets,
} from "./codebuddyUsage.ts";

const makeTempDir = () => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-codebuddy-usage-"));

const callRecord = (input: {
  at: string;
  requestModelId?: string;
  model?: string;
  prompt: number;
  cached?: number;
  completion: number;
  reasoning?: number;
  credit?: number;
}) =>
  JSON.stringify({
    type: "function_call",
    timestamp: Date.parse(input.at),
    providerData: {
      agent: "codebuddy",
      model: input.model ?? `${input.requestModelId}-free`,
      requestModelId: input.requestModelId,
      usage: { requests: 1, inputTokens: input.prompt, outputTokens: input.completion },
      rawUsage: {
        prompt_tokens: input.prompt,
        completion_tokens: input.completion,
        cached_tokens: 0,
        prompt_tokens_details: { cached_tokens: input.cached ?? 0 },
        completion_tokens_details: { reasoning_tokens: input.reasoning ?? 0 },
        credit: input.credit ?? 0,
      },
    },
  });

describe("codebuddy session usage", () => {
  it("reads cached tokens from details without adding them twice and prefers requestModelId", () => {
    const parsed = parseCodebuddyUsageLine(
      callRecord({
        at: "2026-12-28T16:30:00Z",
        requestModelId: "hy4.1-flash",
        prompt: 1000,
        cached: 800,
        completion: 200,
        reasoning: 50,
      }),
    );
    assert.deepStrictEqual(parsed, {
      // 16:30Z is 00:30 the next day in Asia/Shanghai.
      day: "2026-12-29" as UsageDay,
      model: "hy4.1-flash",
      uncachedInputTokens: 200,
      cachedInputTokens: 800,
      cacheCreationTokens: 0,
      outputTokens: 200,
      reasoningTokens: 50,
      credit: 0,
      lastUsedAt: "2026-12-28T16:30:00.000Z",
    });

    assert.isNull(parseCodebuddyUsageLine(JSON.stringify({ type: "session-meta" })));
    assert.isNull(parseCodebuddyUsageLine("{not json"));
    assert.isNull(
      parseCodebuddyUsageLine(
        JSON.stringify({
          timestamp: 1,
          providerData: { rawUsage: { prompt_tokens: 0, completion_tokens: 0 } },
        }),
      ),
    );
    // No timestamp to attribute the call to a calendar day.
    assert.isNull(
      parseCodebuddyUsageLine(
        JSON.stringify({
          providerData: { rawUsage: { prompt_tokens: 10, completion_tokens: 1 } },
        }),
      ),
    );
  });

  it("reads session files across projects and folds credits, windows, and models", async () => {
    clearCodebuddyUsageCache();
    const dir = await makeTempDir();
    try {
      const projectA = NodePath.join(dir, "projects", "proj-a");
      const projectB = NodePath.join(dir, "projects", "proj-b");
      await NodeFSP.mkdir(projectA, { recursive: true });
      await NodeFSP.mkdir(projectB, { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(projectA, "s1.jsonl"),
        [
          callRecord({
            at: "2026-12-29T02:00:00Z",
            requestModelId: "hy4.1-flash",
            prompt: 1000,
            cached: 800,
            completion: 200,
          }),
          callRecord({
            at: "2026-12-27T04:00:00Z",
            requestModelId: "paid-model",
            model: "paid-model",
            prompt: 5000,
            cached: 1000,
            completion: 300,
            reasoning: 120,
            credit: 2.89,
          }),
          JSON.stringify({ type: "context-usage", timestamp: Date.parse("2026-12-29T02:01:00Z") }),
          "",
        ].join("\n"),
      );
      await NodeFSP.writeFile(
        NodePath.join(projectB, "s2.jsonl"),
        `${callRecord({
          at: "2026-12-20T12:00:00Z",
          requestModelId: "hy4.1-flash",
          prompt: 400,
          completion: 100,
          credit: 4,
        })}\n`,
      );

      const nowMs = Date.parse("2026-12-29T03:00:00Z");
      const snapshot = await readCodebuddyUsage({ codebuddyHome: dir, nowMs });
      const folded = foldCodebuddyInstanceUsage(snapshot, "2026-12-29" as UsageDay);
      assert.isNotNull(folded);
      assert.strictEqual(folded?.totalTokens, 6500);
      assert.strictEqual(folded?.todayTokens, 1200);
      assert.strictEqual(folded?.allTimeTokens, 7000);
      assert.strictEqual(folded?.unpricedRecords, 0);
      assert.deepStrictEqual(folded?.credits, { today: 0, trailing7Days: 2.89, allTime: 6.89 });
      assert.deepStrictEqual(
        folded?.models.map((m) => [m.model, m.totalTokens]),
        [
          ["paid-model", 5300],
          ["hy4.1-flash", 1200],
        ],
      );

      const buckets = codebuddyUsageBuckets(
        snapshot,
        "2026-12-23" as UsageDay,
        "2026-12-29" as UsageDay,
      );
      assert.deepStrictEqual(buckets.map((b) => [b.day, b.provider, b.model]).sort(), [
        ["2026-12-27", "codebuddy", "paid-model"],
        ["2026-12-29", "codebuddy", "hy4.1-flash"],
      ]);

      // A sibling CodeBuddy instance reads its own config dir and tags its
      // buckets with its own instance id, so the two cards never merge.
      const sibling = await makeTempDir();
      try {
        const siblingProjects = NodePath.join(sibling, "projects", "proj-s");
        await NodeFSP.mkdir(siblingProjects, { recursive: true });
        await NodeFSP.writeFile(
          NodePath.join(siblingProjects, "s3.jsonl"),
          `${callRecord({
            at: "2026-12-29T01:00:00Z",
            requestModelId: "hy4.1-flash",
            prompt: 300,
            completion: 100,
          })}\n`,
        );
        const siblingSnapshot = await readCodebuddyUsage({ codebuddyHome: sibling, nowMs });
        assert.strictEqual(
          foldCodebuddyInstanceUsage(siblingSnapshot, "2026-12-29" as UsageDay)?.allTimeTokens,
          400,
        );
        assert.deepStrictEqual(
          codebuddyUsageBuckets(
            siblingSnapshot,
            "2026-12-23" as UsageDay,
            "2026-12-29" as UsageDay,
            "codebuddy_sheep3gold",
          ).map((b) => [b.provider, b.model]),
          [["codebuddy_sheep3gold", "hy4.1-flash"]],
        );
        // Each home keeps its own cache entry: the primary home's snapshot is untouched.
        assert.strictEqual(
          (await readCodebuddyUsage({ codebuddyHome: dir, nowMs })).rows.length,
          3,
        );
      } finally {
        await NodeFSP.rm(sibling, { recursive: true, force: true });
      }

      assert.isTrue(isCodebuddyUsageInstance("codebuddy"));
      assert.isTrue(isCodebuddyUsageInstance("custom", "/home/ubuntu/.local/bin/codebuddy-acp"));
      assert.isFalse(isCodebuddyUsageInstance("kiro", "/usr/bin/kiro-cli"));
      assert.isNull(foldCodebuddyInstanceUsage({ rows: [] }, "2026-12-29" as UsageDay));
    } finally {
      clearCodebuddyUsageCache();
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });
});
