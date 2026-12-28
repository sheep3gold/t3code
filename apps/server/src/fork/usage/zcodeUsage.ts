// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- reads local ZCode SQLite DB read-only and caches per file signature.
/**
 * Read-only local ZCode SQLite token usage for the quota summary route.
 * `tokens.input` already includes `cache.read`, so uncached input subtracts it.
 */
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import type { UsageDay, UsageInstanceUsage } from "@t3tools/contracts/usage";

import { canonicalQuotaModel, dayInZone, shiftDay, type UsageFoldBucket } from "./usageHistory.ts";
import { defaultZcodeHome, isZcodeAcpCommand } from "./zcodeQuota.ts";

const TIME_ZONE = "Asia/Shanghai";
const SUMMARY_DAYS = 7;
const CACHE_TTL_MS = 30_000;

export interface ZcodeUsageRow {
  readonly day: UsageDay;
  readonly model: string;
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly costUsd: number;
  readonly records: number;
  readonly lastUsedAt: string;
}

export interface ZcodeUsageSnapshot {
  readonly rows: readonly ZcodeUsageRow[];
}

interface CacheEntry {
  checkedAtMs: number;
  signature: string;
  snapshot: ZcodeUsageSnapshot;
}

const caches = new Map<string, CacheEntry>();

function defaultZcodeDbPath(homeDirectory: string): string {
  return NodePath.join(defaultZcodeHome(homeDirectory), "cli", "db", "db.sqlite");
}

export function isZcodeUsageInstance(
  instanceId: string,
  commandPath?: string | null | undefined,
): boolean {
  return instanceId === "zcode" || isZcodeAcpCommand(commandPath);
}

function whole(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.trunc(parsed);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeModel(data: Readonly<Record<string, unknown>>): string {
  const raw =
    typeof data.modelId === "string" && data.modelId.trim().length > 0
      ? data.modelId.trim()
      : typeof data.modelID === "string" && data.modelID.trim().length > 0
        ? data.modelID.trim()
        : "glm";
  return canonicalQuotaModel(raw);
}

function parseTimestampMs(data: Readonly<Record<string, unknown>>, fallback: unknown): number {
  if (isRecord(data.time)) {
    const completed = Number(data.time.completed);
    if (Number.isFinite(completed) && completed > 0) return completed;
    const created = Number(data.time.created);
    if (Number.isFinite(created) && created > 0) return created;
  }
  const rowTs = Number(fallback);
  return Number.isFinite(rowTs) && rowTs > 0 ? rowTs : Number.NaN;
}

export interface ParsedZcodeMessageUsage {
  readonly day: UsageDay;
  readonly model: string;
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly costUsd: number;
  readonly lastUsedAt: string;
}

export function parseZcodeAssistantMessage(
  rawData: string,
  timeCreated: unknown,
): ParsedZcodeMessageUsage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawData);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.role !== "assistant") return null;
  const tokens = isRecord(parsed.tokens) ? parsed.tokens : null;
  if (tokens === null) return null;

  const input = whole(tokens.input);
  const output = whole(tokens.output);
  const reasoning = Math.min(output, whole(tokens.reasoning));
  if (input + output <= 0) return null;

  const cache = isRecord(tokens.cache) ? tokens.cache : null;
  const cacheRead = whole(cache?.read);
  const cacheWrite = whole(cache?.write);
  // ZCode includes cache.read inside tokens.input, so subtract to prevent double-counting.
  const cachedInputTokens = Math.min(input, cacheRead);
  const cacheCreationTokens = Math.min(cacheWrite, Math.max(0, input - cachedInputTokens));
  const uncachedInputTokens = Math.max(0, input - cachedInputTokens - cacheCreationTokens);

  const atMs = parseTimestampMs(parsed, timeCreated);
  if (!Number.isFinite(atMs)) return null;

  const cost =
    typeof parsed.cost === "number" && Number.isFinite(parsed.cost) && parsed.cost > 0
      ? parsed.cost
      : 0;

  return {
    day: dayInZone(atMs, TIME_ZONE),
    model: normalizeModel(parsed),
    uncachedInputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens: output,
    reasoningTokens: reasoning,
    costUsd: cost,
    lastUsedAt: new Date(atMs).toISOString(),
  };
}

async function fileSignature(filePath: string): Promise<string> {
  try {
    const stat = await NodeFSP.stat(filePath);
    return stat.isFile() ? `${stat.size}:${stat.mtimeMs}` : "nonfile";
  } catch {
    return "missing";
  }
}

function readZcodeUsageFromDb(dbPath: string): ZcodeUsageSnapshot {
  let db: NodeSqlite.DatabaseSync | undefined;
  try {
    db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare(
        "SELECT time_created, data FROM message WHERE json_extract(data, '$.role') = 'assistant'",
      )
      .all() as ReadonlyArray<{ time_created?: unknown; data?: unknown }>;
    const grouped = new Map<
      string,
      {
        day: UsageDay;
        model: string;
        uncachedInputTokens: number;
        cachedInputTokens: number;
        cacheCreationTokens: number;
        outputTokens: number;
        reasoningTokens: number;
        costUsd: number;
        records: number;
        lastUsedAt: string;
      }
    >();
    for (const row of rows) {
      if (typeof row.data !== "string") continue;
      const parsed = parseZcodeAssistantMessage(row.data, row.time_created);
      if (parsed === null) continue;
      const key = `${parsed.day}\u0000${parsed.model}`;
      const existing = grouped.get(key);
      if (existing === undefined) {
        grouped.set(key, { ...parsed, records: 1 });
        continue;
      }
      existing.uncachedInputTokens += parsed.uncachedInputTokens;
      existing.cachedInputTokens += parsed.cachedInputTokens;
      existing.cacheCreationTokens += parsed.cacheCreationTokens;
      existing.outputTokens += parsed.outputTokens;
      existing.reasoningTokens += parsed.reasoningTokens;
      existing.costUsd += parsed.costUsd;
      existing.records += 1;
      if (parsed.lastUsedAt > existing.lastUsedAt) existing.lastUsedAt = parsed.lastUsedAt;
    }
    return { rows: [...grouped.values()] };
  } catch {
    return { rows: [] };
  } finally {
    db?.close();
  }
}

export async function readZcodeUsage(options?: {
  readonly dbPath?: string;
  readonly zcodeHome?: string;
  readonly nowMs?: number;
}): Promise<ZcodeUsageSnapshot> {
  const dbPath =
    options?.dbPath?.trim() ||
    (options?.zcodeHome?.trim()
      ? NodePath.join(options.zcodeHome.trim(), "cli", "db", "db.sqlite")
      : defaultZcodeDbPath(process.env.HOME?.trim() || NodeOS.homedir()));
  const nowMs = options?.nowMs ?? Date.now();
  const cached = caches.get(dbPath);
  if (cached !== undefined && nowMs - cached.checkedAtMs < CACHE_TTL_MS) {
    return cached.snapshot;
  }
  const [mainSig, walSig] = await Promise.all([
    fileSignature(dbPath),
    fileSignature(`${dbPath}-wal`),
  ]);
  if (mainSig === "missing" || mainSig === "nonfile") {
    const empty: ZcodeUsageSnapshot = { rows: [] };
    caches.set(dbPath, { checkedAtMs: nowMs, signature: `${mainSig}|${walSig}`, snapshot: empty });
    return empty;
  }
  const signature = `${mainSig}|${walSig}`;
  if (cached !== undefined && cached.signature === signature) {
    cached.checkedAtMs = nowMs;
    return cached.snapshot;
  }
  const snapshot = readZcodeUsageFromDb(dbPath);
  caches.set(dbPath, { checkedAtMs: nowMs, signature, snapshot });
  return snapshot;
}

export function clearZcodeUsageCache(): void {
  caches.clear();
}

export function zcodeUsageBuckets(
  snapshot: ZcodeUsageSnapshot,
  sinceDay: UsageDay,
  untilDay: UsageDay,
): UsageFoldBucket[] {
  const buckets: UsageFoldBucket[] = [];
  for (const row of snapshot.rows) {
    if (row.day < sinceDay || row.day > untilDay) continue;
    buckets.push({
      day: row.day,
      provider: "zcode",
      model: row.model,
      totals: {
        uncachedInputTokens: row.uncachedInputTokens,
        cachedInputTokens: row.cachedInputTokens,
        cacheCreationTokens: row.cacheCreationTokens,
        outputTokens: row.outputTokens,
        reasoningTokens: row.reasoningTokens,
      },
      costUsd: row.costUsd,
      lastUsedAt: row.lastUsedAt,
    });
  }
  return buckets;
}

export function foldZcodeInstanceUsage(
  snapshot: ZcodeUsageSnapshot,
  today: UsageDay,
): UsageInstanceUsage | null {
  const since = shiftDay(today, -(SUMMARY_DAYS - 1));
  let week = 0;
  let todayTokens = 0;
  let allTime = 0;
  let costUsd = 0;
  let unpricedRecords = 0;
  const models = new Map<string, { totalTokens: number; costUsd: number }>();

  for (const row of snapshot.rows) {
    const tokens =
      row.uncachedInputTokens + row.cachedInputTokens + row.cacheCreationTokens + row.outputTokens;
    if (tokens <= 0) continue;
    allTime += tokens;
    if (row.day < since || row.day > today) continue;
    week += tokens;
    costUsd += row.costUsd;
    if (row.costUsd <= 0) unpricedRecords += row.records;
    if (row.day === today) todayTokens += tokens;
    const existing = models.get(row.model) ?? { totalTokens: 0, costUsd: 0 };
    existing.totalTokens += tokens;
    existing.costUsd += row.costUsd;
    models.set(row.model, existing);
  }

  if (allTime <= 0) return null;
  return {
    available: true,
    totalTokens: week,
    costUsd,
    unpricedRecords,
    todayTokens,
    allTimeTokens: allTime,
    models: [...models.entries()]
      .map(([model, entry]) => ({ model, totalTokens: entry.totalTokens, costUsd: entry.costUsd }))
      .sort((a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model)),
  };
}
