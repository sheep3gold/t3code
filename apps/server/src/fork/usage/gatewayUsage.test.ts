import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import type { UsageDay, UsageInstanceUsage } from "@t3tools/contracts/usage";

import {
  foldGatewayInstanceUsage,
  gatewayUsageBuckets,
  mergeInstanceUsage,
  parseGatewayL1Line,
  rankingModelForGateway,
  rankingProviderForGateway,
  readGatewayUsage,
} from "./gatewayUsage.ts";

const makeTempDir = () => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-gateway-usage-"));

describe("model-gateway L1 usage", () => {
  it("parses successful request and classifier_call lines and drops skipped rows", () => {
    const ok = parseGatewayL1Line(
      JSON.stringify({
        event: "request",
        status: "success",
        call_id: "call-1",
        provider: "kimi",
        provider_model: "k3",
        prompt_tokens: 163,
        completion_tokens: 1721,
        cost: 0,
        user_agent: "python-httpx/0.29.0",
        caller: null,
        ts: "2026-12-25T09:54:15.679+00:00",
      }),
    );
    assert.deepStrictEqual(ok, {
      callId: "call-1",
      day: "2026-12-25" as UsageDay,
      gatewayProvider: "kimi",
      providerModel: "k3",
      promptTokens: 163,
      completionTokens: 1721,
      costUsd: 0,
      lastUsedAt: "2026-12-25T09:54:15.679Z",
    });

    const classifier = parseGatewayL1Line(
      JSON.stringify({
        event: "classifier_call",
        status: "success",
        served_by: "opencode/qwen4-max",
        prompt_tokens: 100,
        completion_tokens: 10,
        ts: "2026-12-25T01:00:00+00:00",
      }),
    );
    assert.equal(classifier?.gatewayProvider, "opencode");
    assert.equal(classifier?.providerModel, "qwen4-max");

    const fromDeployment = parseGatewayL1Line(
      JSON.stringify({
        event: "request",
        status: "success",
        deployment: "direct.kimi.k3.2-flash",
        prompt_tokens: 50,
        completion_tokens: 5,
        ts: "2026-12-25T01:00:00+00:00",
      }),
    );
    assert.equal(fromDeployment?.gatewayProvider, "kimi");
    assert.equal(fromDeployment?.providerModel, "k3.2-flash");

    assert.isNull(
      parseGatewayL1Line(
        JSON.stringify({
          event: "request",
          status: "failure",
          provider: "kimi",
          provider_model: "k3",
          prompt_tokens: 10,
          completion_tokens: 5,
          ts: "2026-12-25T01:00:00+00:00",
        }),
      ),
    );
    assert.isNull(
      parseGatewayL1Line(
        JSON.stringify({
          event: "quota_block",
          status: "success",
          provider: "kimi",
          provider_model: "k3",
          prompt_tokens: 10,
          completion_tokens: 5,
          ts: "2026-12-25T01:00:00+00:00",
        }),
      ),
    );
    assert.isNull(
      parseGatewayL1Line(
        JSON.stringify({
          event: "request",
          status: "success",
          provider: "kimi",
          provider_model: "k3",
          prompt_tokens: 0,
          completion_tokens: 0,
          ts: "2026-12-25T01:00:00+00:00",
        }),
      ),
    );
    assert.isNull(
      parseGatewayL1Line(
        JSON.stringify({
          event: "request",
          status: "success",
          provider: "mac32",
          provider_model: "gemma-4-26b-a4b-it",
          prompt_tokens: 100,
          completion_tokens: 20,
          ts: "2026-12-25T01:00:00+00:00",
        }),
      ),
    );
    assert.isNull(
      parseGatewayL1Line(
        JSON.stringify({
          event: "request",
          status: "success",
          provider: "glm",
          provider_model: "glm-5.4",
          prompt_tokens: 100,
          completion_tokens: 20,
          user_agent: "claude-cli/2.1.353 (external, t3-code, agent-sdk/0.3.326)",
          caller: "t3code",
          ts: "2026-12-25T01:00:00+00:00",
        }),
      ),
    );
    assert.isNotNull(
      parseGatewayL1Line(
        JSON.stringify({
          event: "request",
          status: "success",
          provider: "glm",
          provider_model: "glm-5.4",
          prompt_tokens: 100,
          completion_tokens: 20,
          user_agent: "claude-cli/2.1.353 (external, sdk-cli)",
          caller: "ai-ops-gateway",
          ts: "2026-12-25T01:00:00+00:00",
        }),
      ),
    );
  });

  it("maps gateway providers and models to ranking names", () => {
    assert.equal(rankingProviderForGateway("kimi"), "kimi");
    assert.equal(rankingModelForGateway("kimi", "k3", "kimi"), "k3");
    assert.equal(rankingProviderForGateway("glm"), "claude");
    assert.equal(rankingModelForGateway("glm", "glm-5.4", "claude"), "glm-5.4");
    assert.equal(rankingProviderForGateway("tianyi"), "claude");
    assert.equal(
      rankingModelForGateway("tianyi", "xing4.1-preview", "claude"),
      "tianyi/xing4.1-preview",
    );
    assert.equal(rankingProviderForGateway("antigravity_yx"), "antigravity");
    assert.equal(
      rankingModelForGateway("antigravity_yx", "gemini-3.5-flash-lite", "antigravity"),
      "gemini-3.5-flash-lite",
    );
  });

  it("uses Asia/Shanghai day boundaries, deduplicates overlapping call_ids, and degrades when missing", async () => {
    const missing = await readGatewayUsage({
      logDir: "/nonexistent/t3-gateway-dir-test",
      nowMs: 1_000,
    });
    assert.deepStrictEqual(missing, { rows: [] });

    const dir = await makeTempDir();
    try {
      const shippedDir = NodePath.join(dir, "shipped");
      await NodeFSP.mkdir(shippedDir, { recursive: true });
      const overlap = JSON.stringify({
        event: "request",
        status: "success",
        call_id: "dup-1",
        provider: "kimi",
        provider_model: "k3",
        prompt_tokens: 100,
        completion_tokens: 50,
        ts: "2026-12-24T17:00:00+00:00",
      });
      const older = JSON.stringify({
        event: "request",
        status: "success",
        call_id: "old-1",
        provider: "kimi",
        provider_model: "k3",
        prompt_tokens: 20,
        completion_tokens: 5,
        ts: "2026-12-10T02:00:00+00:00",
      });
      const nextDay = JSON.stringify({
        event: "request",
        status: "success",
        call_id: "call-2",
        provider: "kimi",
        provider_model: "k3.2-flash",
        prompt_tokens: 10,
        completion_tokens: 5,
        ts: "2026-12-25T05:00:00+00:00",
      });
      await NodeFSP.writeFile(
        NodePath.join(shippedDir, "l1-2026-12-24.jsonl"),
        `${overlap}\n${older}\n`,
      );
      await NodeFSP.writeFile(NodePath.join(dir, "l1-2026-12-24.jsonl"), `${overlap}\n`);
      await NodeFSP.writeFile(NodePath.join(dir, "l1-2026-12-25.jsonl"), `${nextDay}\n`);

      const [snapshot, coalesced] = await Promise.all([
        readGatewayUsage({ logDir: dir, nowMs: 10_000 }),
        readGatewayUsage({ logDir: dir, nowMs: 10_000 }),
      ]);
      assert.strictEqual(snapshot, coalesced);
      const buckets = gatewayUsageBuckets(
        snapshot,
        "2026-12-25" as UsageDay,
        "2026-12-25" as UsageDay,
      );
      assert.deepStrictEqual(buckets, [
        {
          day: "2026-12-25" as UsageDay,
          provider: "kimi",
          model: "k3",
          totals: {
            uncachedInputTokens: 100,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 50,
            reasoningTokens: 0,
          },
          costUsd: 0,
          lastUsedAt: "2026-12-24T17:00:00.000Z",
        },
        {
          day: "2026-12-25" as UsageDay,
          provider: "kimi",
          model: "k3.2-flash",
          totals: {
            uncachedInputTokens: 10,
            cachedInputTokens: 0,
            cacheCreationTokens: 0,
            outputTokens: 5,
            reasoningTokens: 0,
          },
          costUsd: 0,
          lastUsedAt: "2026-12-25T05:00:00.000Z",
        },
      ]);

      const instance = foldGatewayInstanceUsage(snapshot, "kimi_cli", "2026-12-25" as UsageDay);
      assert.deepStrictEqual(instance, {
        available: true,
        totalTokens: 165,
        costUsd: 0,
        unpricedRecords: 2,
        todayTokens: 165,
        allTimeTokens: 190,
        models: [
          { model: "k3", totalTokens: 150, costUsd: 0 },
          { model: "k3.2-flash", totalTokens: 15, costUsd: 0 },
        ],
      });
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });

  it("merges gateway instance usage with existing transcript usage", () => {
    const base: UsageInstanceUsage = {
      available: true,
      totalTokens: 100,
      costUsd: 1.5,
      unpricedRecords: 1,
      todayTokens: 20,
      allTimeTokens: 500,
      models: [
        { model: "glm/glm-5.4", totalTokens: 80, costUsd: 1.5 },
        { model: "k3", totalTokens: 20, costUsd: 0 },
      ],
    };
    const overlay: UsageInstanceUsage = {
      available: true,
      totalTokens: 50,
      costUsd: 0,
      unpricedRecords: 2,
      todayTokens: 50,
      allTimeTokens: 70,
      models: [
        { model: "glm-5.4", totalTokens: 40, costUsd: 0 },
        { model: "k3.2-flash", totalTokens: 10, costUsd: 0 },
      ],
    };
    assert.deepStrictEqual(mergeInstanceUsage({ available: false }, overlay), overlay);
    assert.deepStrictEqual(mergeInstanceUsage(base, null), base);
    assert.deepStrictEqual(mergeInstanceUsage(base, overlay), {
      available: true,
      totalTokens: 150,
      costUsd: 1.5,
      unpricedRecords: 3,
      todayTokens: 70,
      allTimeTokens: 570,
      models: [
        { model: "glm-5.4", totalTokens: 120, costUsd: 1.5 },
        { model: "k3", totalTokens: 20, costUsd: 0 },
        { model: "k3.2-flash", totalTokens: 10, costUsd: 0 },
      ],
    });
    const creditsOf = (merged: UsageInstanceUsage | { readonly available: false }) =>
      "credits" in merged ? merged.credits : undefined;
    assert.deepStrictEqual(
      creditsOf(
        mergeInstanceUsage(base, {
          ...overlay,
          credits: { today: 1, trailing7Days: 2, allTime: 3 },
        }),
      ),
      { today: 1, trailing7Days: 2, allTime: 3 },
    );
    const withBaseCredits = { ...base, credits: { today: 5, trailing7Days: 6, allTime: 7 } };
    assert.deepStrictEqual(creditsOf(mergeInstanceUsage(withBaseCredits, overlay)), {
      today: 5,
      trailing7Days: 6,
      allTime: 7,
    });
  });
});
