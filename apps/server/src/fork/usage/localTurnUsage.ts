/**
 * Token totals T3 already stored on each provider turn.
 *
 * Some subscriptions only publish a percent (Grok Build's billing call is one
 * of them) and then the transcript scan stays at zero. The turn record is
 * enough to count those tokens ourselves. Official rows for the same model
 * win, so a later account export is not added twice.
 * @module fork/usage/localTurnUsage
 */
import type {
  UsageBucket,
  UsageDay,
  UsageInstanceUsage,
  UsageProviderKind,
  UsageTokenTotals,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { totalTokens } from "@t3tools/provider-core/server/usage";

import { canonicalQuotaModel, dayInZone, shiftDay } from "./usageHistory.ts";

const TIME_ZONE = "Asia/Shanghai";
const SUMMARY_DAYS = 7;
const CACHE_MS = 45_000;

const USAGE_PROVIDERS = new Set<string>([
  "claude",
  "codex",
  "grok",
  "cursor",
  "opencode",
  "antigravity",
  "pi",
  "kimi",
  "minimax",
  "kiro",
  "muse",
]);

export interface CountedTurn {
  readonly instanceId: string;
  readonly model: string;
  readonly at: string;
  /** Cursor reports input inclusive of cache; other drivers report it separately. */
  readonly inputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
}

/** Grok Build's weekly bar is the Grok subscription. Gemini and other families are not that quota. */
export function isGrokQuotaModel(model: string): boolean {
  const name = model.slice(model.lastIndexOf("/") + 1).toLowerCase();
  return name === "grok" || name.startsWith("grok-");
}

export function usageProviderForDriver(driver: string | undefined): UsageProviderKind | null {
  if (driver === "claudeAgent") return "claude";
  if (driver !== undefined && USAGE_PROVIDERS.has(driver)) return driver as UsageProviderKind;
  return null;
}

function whole(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.trunc(parsed);
}

export function turnTotals(turn: CountedTurn, inputIncludesCache: boolean): UsageTokenTotals {
  const outputTokens = turn.outputTokens;
  const reasoningTokens = Math.min(outputTokens, turn.reasoningTokens);
  if (!inputIncludesCache) {
    return {
      uncachedInputTokens: turn.inputTokens,
      cachedInputTokens: turn.cachedInputTokens,
      cacheCreationTokens: turn.cacheCreationTokens,
      outputTokens,
      reasoningTokens,
    };
  }
  const cachedInputTokens = Math.min(turn.inputTokens, turn.cachedInputTokens);
  const cacheCreationTokens = Math.min(
    turn.cacheCreationTokens,
    Math.max(0, turn.inputTokens - cachedInputTokens),
  );
  return {
    uncachedInputTokens: Math.max(0, turn.inputTokens - cachedInputTokens - cacheCreationTokens),
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    reasoningTokens,
  };
}

export function usageReportsTokens(
  usage:
    | {
        readonly available?: boolean | undefined;
        readonly totalTokens?: number | undefined;
        readonly todayTokens?: number | undefined;
        readonly allTimeTokens?: number | undefined;
      }
    | null
    | undefined,
): boolean {
  if (usage == null || usage.available === false) return false;
  return (
    (usage.totalTokens ?? 0) > 0 || (usage.todayTokens ?? 0) > 0 || (usage.allTimeTokens ?? 0) > 0
  );
}

/** Card totals for one instance. `totalTokens` is the trailing week, matching the quota page. */
export function foldInstanceUsage(
  turns: readonly CountedTurn[],
  instanceId: string,
  inputIncludesCache: boolean,
  today: UsageDay,
): UsageInstanceUsage | null {
  const since = shiftDay(today, -(SUMMARY_DAYS - 1));
  let week = 0;
  let todayTokens = 0;
  let allTime = 0;
  let unpriced = 0;
  const models = new Map<string, number>();
  for (const turn of turns) {
    if (turn.instanceId !== instanceId) continue;
    const tokens = totalTokens(turnTotals(turn, inputIncludesCache));
    if (tokens <= 0) continue;
    const day = dayInZone(Date.parse(turn.at), TIME_ZONE);
    allTime += tokens;
    if (day < since || day > today) continue;
    week += tokens;
    unpriced += 1;
    const model = canonicalQuotaModel(turn.model);
    models.set(model, (models.get(model) ?? 0) + tokens);
    if (day === today) todayTokens += tokens;
  }
  if (allTime <= 0) return null;
  return {
    available: true,
    totalTokens: week,
    todayTokens,
    allTimeTokens: allTime,
    costUsd: 0,
    unpricedRecords: unpriced,
    models: [...models.entries()]
      .map(([model, totalTokens]) => ({ model, totalTokens, costUsd: 0 }))
      .sort((a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model)),
  };
}

/** Ranking and history buckets for models the official scan did not already report. */
export function uncoveredTurnBuckets(
  turns: readonly CountedTurn[],
  official: readonly UsageBucket[],
  providerByInstance: ReadonlyMap<string, string>,
): UsageBucket[] {
  const covered = new Set(
    official.map((bucket) => `${bucket.provider}\u0000${canonicalQuotaModel(bucket.model)}`),
  );
  const buckets: UsageBucket[] = [];
  for (const turn of turns) {
    const driver = providerByInstance.get(turn.instanceId);
    const provider = usageProviderForDriver(driver);
    if (provider === null) continue;
    const model = canonicalQuotaModel(turn.model);
    if (model.length === 0 || covered.has(`${provider}\u0000${model}`)) continue;
    const atMs = Date.parse(turn.at);
    if (!Number.isFinite(atMs)) continue;
    const totals = turnTotals(turn, driver === "cursor");
    const tokens = totalTokens(totals);
    if (tokens <= 0) continue;
    buckets.push({
      day: dayInZone(atMs, TIME_ZONE),
      provider,
      model,
      totals,
      costUsd: 0,
      cacheSavingsUsd: 0,
      costSource: "unpriced",
      records: 1,
      unpricedRecords: 1,
      unpricedTokens: tokens,
      sessions: 1,
      lastUsedAt: turn.at,
    });
  }
  return buckets;
}

interface TurnUsageRow {
  readonly instance_id: string | null;
  readonly model: string | null;
  readonly at: string | null;
  readonly input_tokens: number | null;
  readonly cached_tokens: number | null;
  readonly cache_write_tokens: number | null;
  readonly output_tokens: number | null;
  readonly reasoning_tokens: number | null;
  readonly local_command: number | boolean | null;
}

function countedTurn(row: TurnUsageRow): CountedTurn | null {
  if (row.local_command === 1 || row.local_command === true) return null;
  const instanceId = row.instance_id?.trim() ?? "";
  const model = row.model?.trim() ?? "";
  const at = row.at?.trim() ?? "";
  if (instanceId.length === 0 || model.length === 0 || Number.isNaN(Date.parse(at))) return null;
  const turn: CountedTurn = {
    instanceId,
    model,
    at,
    inputTokens: whole(row.input_tokens),
    cachedInputTokens: whole(row.cached_tokens),
    cacheCreationTokens: whole(row.cache_write_tokens),
    outputTokens: whole(row.output_tokens),
    reasoningTokens: whole(row.reasoning_tokens),
  };
  if (turn.inputTokens + turn.outputTokens <= 0) return null;
  return turn;
}

let cached: { readonly atMs: number; readonly turns: readonly CountedTurn[] } | null = null;

export const readCountedTurns = Effect.fn("LocalTurnUsage.read")(function* () {
  const nowMs = yield* Clock.currentTimeMillis;
  if (cached !== null && nowMs - cached.atMs < CACHE_MS) return cached.turns;
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<TurnUsageRow>`
    SELECT
      COALESCE(
        NULLIF(threads.provider_instance_id, ''),
        json_extract(threads.payload_json, '$.providerInstanceId')
      ) AS instance_id,
      COALESCE(
        NULLIF(json_extract(turns.payload_json, '$.model'), ''),
        NULLIF(json_extract(turns.payload_json, '$.servedModel'), ''),
        NULLIF(json_extract(turns.payload_json, '$.turnTokenUsage.models[0]'), ''),
        NULLIF(json_extract(threads.payload_json, '$.modelSelection.model'), '')
      ) AS model,
      COALESCE(turns.completed_at, turns.started_at) AS at,
      json_extract(turns.payload_json, '$.turnTokenUsage.inputTokens') AS input_tokens,
      json_extract(turns.payload_json, '$.turnTokenUsage.cachedInputTokens') AS cached_tokens,
      json_extract(turns.payload_json, '$.turnTokenUsage.cacheCreationTokens') AS cache_write_tokens,
      json_extract(turns.payload_json, '$.turnTokenUsage.outputTokens') AS output_tokens,
      json_extract(turns.payload_json, '$.turnTokenUsage.reasoningTokens') AS reasoning_tokens,
      json_extract(turns.payload_json, '$.turnTokenUsage.localCommand') AS local_command
    FROM orchestration_v2_projection_provider_turns AS turns
    JOIN orchestration_v2_projection_threads AS threads
      ON threads.thread_id = turns.thread_id
    WHERE json_type(turns.payload_json, '$.turnTokenUsage') = 'object'
  `.pipe(
    Effect.catch((error) =>
      Effect.logWarning("Local turn usage read failed", { detail: String(error) }).pipe(
        Effect.as([] as ReadonlyArray<TurnUsageRow>),
      ),
    ),
  );
  const turns = rows.flatMap((row) => {
    const turn = countedTurn(row);
    return turn === null ? [] : [turn];
  });
  cached = { atMs: nowMs, turns };
  return turns;
});
