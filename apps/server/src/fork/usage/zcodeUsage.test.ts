import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { assert, describe, it } from "@effect/vitest";
import type { UsageDay } from "@t3tools/contracts/usage";

import {
  clearZcodeUsageCache,
  foldZcodeInstanceUsage,
  isZcodeUsageInstance,
  parseZcodeAssistantMessage,
  readZcodeUsage,
  zcodeUsageBuckets,
} from "./zcodeUsage.ts";

const makeTempDir = () => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-zcode-usage-"));

describe("zcode SQLite usage", () => {
  it("parses assistant token counts without double-counting cached input", () => {
    const parsed = parseZcodeAssistantMessage(
      JSON.stringify({
        role: "assistant",
        modelId: "GLM-5.4",
        time: {
          created: Date.parse("2026-12-28T16:30:00Z"),
          completed: Date.parse("2026-12-28T16:31:00Z"),
        },
        cost: 0,
        tokens: {
          total: 57792,
          input: 56515,
          output: 1277,
          reasoning: 100,
          cache: { read: 55808, write: 0 },
        },
      }),
      0,
    );
    assert.deepStrictEqual(parsed, {
      // 2026-12-28T16:31Z is 2026-12-29 00:31 in Asia/Shanghai.
      day: "2026-12-29" as UsageDay,
      model: "GLM-5.4",
      uncachedInputTokens: 707,
      cachedInputTokens: 55808,
      cacheCreationTokens: 0,
      outputTokens: 1277,
      reasoningTokens: 100,
      costUsd: 0,
      lastUsedAt: "2026-12-28T16:31:00.000Z",
    });

    assert.isNull(parseZcodeAssistantMessage(JSON.stringify({ role: "user" }), 123));
    assert.isNull(parseZcodeAssistantMessage("{invalid", 123));
  });

  it("reads a SQLite db, folds 7d/today/all-time, and degrades cleanly when missing", async () => {
    clearZcodeUsageCache();
    const dir = await makeTempDir();
    try {
      const missing = await readZcodeUsage({ dbPath: NodePath.join(dir, "missing.sqlite") });
      assert.deepStrictEqual(missing.rows, []);

      const dbPath = NodePath.join(dir, "db.sqlite");
      const db = new NodeSqlite.DatabaseSync(dbPath);
      db.exec("CREATE TABLE message (id TEXT PRIMARY KEY, time_created INTEGER, data TEXT)");
      const insert = db.prepare("INSERT INTO message (id, time_created, data) VALUES (?, ?, ?)");
      insert.run(
        "m1",
        Date.parse("2026-12-29T01:00:00+08:00"),
        JSON.stringify({
          role: "assistant",
          modelId: "GLM-5.4",
          time: { completed: Date.parse("2026-12-29T01:00:00+08:00") },
          tokens: { input: 1000, output: 200, reasoning: 0, cache: { read: 600, write: 0 } },
          cost: 0,
        }),
      );
      insert.run(
        "m2",
        Date.parse("2026-12-25T10:00:00+08:00"),
        JSON.stringify({
          role: "assistant",
          modelID: "GLM-5.3-Flash",
          time: { completed: Date.parse("2026-12-25T10:00:00+08:00") },
          tokens: { input: 500, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
          cost: 0.25,
        }),
      );
      insert.run(
        "m3",
        Date.parse("2026-12-01T10:00:00+08:00"),
        JSON.stringify({
          role: "assistant",
          modelId: "GLM-5.4",
          time: { completed: Date.parse("2026-12-01T10:00:00+08:00") },
          tokens: { input: 3000, output: 500, reasoning: 0, cache: { read: 2000, write: 0 } },
          cost: 0,
        }),
      );
      insert.run("u1", Date.parse("2026-12-29T01:00:00+08:00"), JSON.stringify({ role: "user" }));
      db.close();

      const snapshot = await readZcodeUsage({
        dbPath,
        nowMs: Date.parse("2026-12-29T02:00:00+08:00"),
      });
      assert.strictEqual(snapshot.rows.length, 3);

      const folded = foldZcodeInstanceUsage(snapshot, "2026-12-29" as UsageDay);
      assert.isNotNull(folded);
      assert.strictEqual(folded?.todayTokens, 1200);
      assert.strictEqual(folded?.totalTokens, 1800);
      assert.strictEqual(folded?.allTimeTokens, 5300);
      assert.strictEqual(folded?.costUsd, 0.25);
      assert.strictEqual(folded?.unpricedRecords, 1);
      assert.deepStrictEqual(
        folded?.models.map((m) => [m.model, m.totalTokens]),
        [
          ["GLM-5.4", 1200],
          ["GLM-5.3-Flash", 600],
        ],
      );

      const buckets = zcodeUsageBuckets(
        snapshot,
        "2026-12-24" as UsageDay,
        "2026-12-29" as UsageDay,
      );
      assert.strictEqual(buckets.length, 2);
      assert.strictEqual(buckets[0]?.provider, "zcode");
      assert.isTrue(isZcodeUsageInstance("zcode"));
      assert.isTrue(isZcodeUsageInstance("custom_id", "/home/ubuntu/.local/bin/zcode-acp"));
      assert.isFalse(isZcodeUsageInstance("kiro", "/home/ubuntu/.local/bin/kiro-cli"));
    } finally {
      await NodeFSP.rm(dir, { recursive: true, force: true });
    }
  });
});
