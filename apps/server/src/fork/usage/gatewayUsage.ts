// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- reads local model-gateway L1 JSONL archives outside the transcript scanner and caches them per file signature.
/**
 * Direct model-gateway L1 request log usage not covered by local agent
 * transcripts (or OpenObserve Gemma logs).
 * @module fork/usage/gatewayUsage
 */
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { UsageDay, UsageInstanceUsage } from "@t3tools/contracts/usage";

import { canonicalQuotaModel, dayInZone, shiftDay, type UsageFoldBucket } from "./usageHistory.ts";

const DEFAULT_LOG_DIR = "/opt/model-gateway/data/logs";
const TIME_ZONE = "Asia/Shanghai";
const SUMMARY_DAYS = 7;
const CACHE_LIST_MS = 30_000;
const L1_FILE_PATTERN = /^l1-(\d{4}-\d{2}-\d{2})\.jsonl$/;

const GATEWAY_PROVIDER_TO_INSTANCE: Readonly<Record<string, string>> = {
  kimi: "kimi_cli",
  glm: "claude_glm",
  "glm-coding": "claude_glm_coding",
  tianyi: "claude_tianyi",
  minimax: "minimax",
  opencode: "opencode",
  antigravity_yx: "antigravity_yx",
  antigravity: "antigravity",
  antigravity1: "antigravity_2",
  factory: "factory",
  deepseek: "claude_deepseek",
  grok: "grok",
};

const SELF_RANKING_PROVIDERS = new Set(["kimi", "minimax", "opencode", "grok", "codex"]);
const CLAUDE_RANKING_PROVIDERS = new Set(["glm", "glm-coding", "tianyi", "deepseek"]);
const ANTIGRAVITY_RANKING_PROVIDERS = new Set(["antigravity", "antigravity1", "antigravity_yx"]);

export interface GatewayUsageRow {
  readonly day: UsageDay;
  readonly gatewayProvider: string;
  readonly providerModel: string;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly costUsd: number;
  readonly records: number;
  readonly lastUsedAt: string;
}

export interface GatewayUsageSnapshot {
  readonly rows: readonly GatewayUsageRow[];
}

export interface ParsedGatewayL1Record {
  readonly callId: string | null;
  readonly day: UsageDay;
  readonly gatewayProvider: string;
  readonly providerModel: string;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly costUsd: number;
  readonly lastUsedAt: string;
}

interface MutableGatewayRow {
  day: UsageDay;
  gatewayProvider: string;
  providerModel: string;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  records: number;
  lastUsedAt: string;
}

interface FileEntry {
  readonly filePath: string;
  readonly size: number;
  readonly mtimeMs: number;
}

interface DirCache {
  listCheckedAtMs: number;
  snapshot: GatewayUsageSnapshot;
  readonly byDateFile: Map<
    string,
    { readonly signature: string; readonly rows: readonly GatewayUsageRow[] }
  >;
}

const caches = new Map<string, DirCache>();
const inFlight = new Map<string, Promise<GatewayUsageSnapshot>>();

function whole(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.trunc(parsed);
}

function nonEmptyString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function resolveProviderAndModel(
  record: Readonly<Record<string, unknown>>,
): { readonly gatewayProvider: string; readonly providerModel: string } | null {
  const directProvider = nonEmptyString(record.provider);
  const directModel = nonEmptyString(record.provider_model);
  if (directProvider.length > 0 && directModel.length > 0) {
    return { gatewayProvider: directProvider, providerModel: directModel };
  }
  const servedBy = nonEmptyString(record.served_by);
  const slash = servedBy.indexOf("/");
  if (slash > 0 && slash < servedBy.length - 1) {
    return {
      gatewayProvider: servedBy.slice(0, slash).trim(),
      providerModel: servedBy.slice(slash + 1).trim(),
    };
  }
  const deployment = nonEmptyString(record.deployment);
  const firstDot = deployment.indexOf(".");
  const secondDot = firstDot >= 0 ? deployment.indexOf(".", firstDot + 1) : -1;
  if (firstDot > 0 && secondDot > firstDot + 1 && secondDot < deployment.length - 1) {
    return {
      gatewayProvider: deployment.slice(firstDot + 1, secondDot).trim(),
      providerModel: deployment.slice(secondDot + 1).trim(),
    };
  }
  return null;
}

function instanceIdForGatewayProvider(gatewayProvider: string): string | null {
  return GATEWAY_PROVIDER_TO_INSTANCE[gatewayProvider] ?? null;
}

export function rankingProviderForGateway(gatewayProvider: string): string {
  if (SELF_RANKING_PROVIDERS.has(gatewayProvider)) return gatewayProvider;
  if (ANTIGRAVITY_RANKING_PROVIDERS.has(gatewayProvider)) return "antigravity";
  if (CLAUDE_RANKING_PROVIDERS.has(gatewayProvider)) return "claude";
  return gatewayProvider;
}

export function rankingModelForGateway(
  gatewayProvider: string,
  providerModel: string,
  rankingProvider: string,
): string {
  if (rankingProvider === gatewayProvider || gatewayProvider.startsWith("antigravity")) {
    return providerModel;
  }
  return canonicalQuotaModel(`${gatewayProvider}/${providerModel}`);
}

export function parseGatewayL1Line(line: string): ParsedGatewayL1Record | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const record = parsed as Record<string, unknown>;
  if (record.event !== "request" && record.event !== "classifier_call") return null;
  if (record.status !== "success") return null;

  const promptTokens = whole(record.prompt_tokens);
  const completionTokens = whole(record.completion_tokens);
  if (promptTokens + completionTokens <= 0) return null;

  const atMs = typeof record.ts === "string" ? Date.parse(record.ts) : Number.NaN;
  if (!Number.isFinite(atMs)) return null;

  const resolved = resolveProviderAndModel(record);
  if (resolved === null) return null;
  const { gatewayProvider, providerModel } = resolved;
  if (gatewayProvider.length === 0 || providerModel.length === 0) return null;

  // mac-32 Gemma rows come from OpenObserve; t3code's claude-cli runs are already in ~/.claude-auto transcripts.
  if (gatewayProvider === "mac32") return null;
  const userAgent = typeof record.user_agent === "string" ? record.user_agent.toLowerCase() : "";
  if (userAgent.startsWith("claude-cli/") && record.caller === "t3code") return null;

  const cost =
    typeof record.cost === "number" && Number.isFinite(record.cost) && record.cost > 0
      ? record.cost
      : 0;
  const callId = nonEmptyString(record.call_id);

  return {
    callId: callId.length > 0 ? callId : null,
    day: dayInZone(atMs, TIME_ZONE),
    gatewayProvider,
    providerModel,
    promptTokens,
    completionTokens,
    costUsd: cost,
    lastUsedAt: new Date(atMs).toISOString(),
  };
}

function addMutableRow(
  target: Map<string, MutableGatewayRow>,
  entry: {
    readonly day: UsageDay;
    readonly gatewayProvider: string;
    readonly providerModel: string;
    readonly promptTokens: number;
    readonly completionTokens: number;
    readonly costUsd: number;
    readonly records: number;
    readonly lastUsedAt: string;
  },
): void {
  const key = `${entry.day}\u0000${entry.gatewayProvider}\u0000${entry.providerModel}`;
  const existing = target.get(key);
  if (existing === undefined) {
    target.set(key, { ...entry });
    return;
  }
  existing.promptTokens += entry.promptTokens;
  existing.completionTokens += entry.completionTokens;
  existing.costUsd += entry.costUsd;
  existing.records += entry.records;
  if (entry.lastUsedAt > existing.lastUsedAt) existing.lastUsedAt = entry.lastUsedAt;
}

async function listL1FilesInDir(
  dir: string,
): Promise<Array<{ readonly name: string; readonly entry: FileEntry }>> {
  let names: string[];
  try {
    names = await NodeFSP.readdir(dir);
  } catch {
    return [];
  }
  const results: Array<{ readonly name: string; readonly entry: FileEntry }> = [];
  for (const name of names) {
    if (!L1_FILE_PATTERN.test(name)) continue;
    const filePath = NodePath.join(dir, name);
    try {
      const stats = await NodeFSP.stat(filePath);
      if (!stats.isFile()) continue;
      results.push({ name, entry: { filePath, size: stats.size, mtimeMs: stats.mtimeMs } });
    } catch {
      continue;
    }
  }
  return results;
}

async function readDateGroup(files: readonly FileEntry[]): Promise<GatewayUsageRow[]> {
  const seenCallIds = new Set<string>();
  const rows = new Map<string, MutableGatewayRow>();
  for (const file of files) {
    let text: string;
    try {
      text = await NodeFSP.readFile(file.filePath, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n")) {
      if (line.length === 0) continue;
      if (!line.includes('"success"')) continue;
      if (!line.includes('"request"') && !line.includes('"classifier_call"')) continue;
      if (
        line.includes("claude-cli/") &&
        (line.includes('"caller": "t3code"') || line.includes('"caller":"t3code"'))
      ) {
        continue;
      }
      const parsed = parseGatewayL1Line(line);
      if (parsed === null) continue;
      if (parsed.callId !== null) {
        if (seenCallIds.has(parsed.callId)) continue;
        seenCallIds.add(parsed.callId);
      }
      addMutableRow(rows, {
        day: parsed.day,
        gatewayProvider: parsed.gatewayProvider,
        providerModel: parsed.providerModel,
        promptTokens: parsed.promptTokens,
        completionTokens: parsed.completionTokens,
        costUsd: parsed.costUsd,
        records: 1,
        lastUsedAt: parsed.lastUsedAt,
      });
    }
  }
  return [...rows.values()];
}

export async function readGatewayUsage(options?: {
  readonly logDir?: string;
  readonly nowMs?: number;
}): Promise<GatewayUsageSnapshot> {
  const logDir =
    options?.logDir?.trim() || process.env.MODEL_GATEWAY_LOG_DIR?.trim() || DEFAULT_LOG_DIR;
  const nowMs = options?.nowMs ?? Date.now();
  const existing = inFlight.get(logDir);
  if (existing !== undefined) return existing;
  const cached = caches.get(logDir);
  if (cached !== undefined && nowMs - cached.listCheckedAtMs < CACHE_LIST_MS) {
    return cached.snapshot;
  }

  const task = scanGatewayUsage(logDir, nowMs).finally(() => {
    inFlight.delete(logDir);
  });
  inFlight.set(logDir, task);
  return task;
}

async function scanGatewayUsage(logDir: string, nowMs: number): Promise<GatewayUsageSnapshot> {
  let cache = caches.get(logDir);
  if (cache === undefined) {
    cache = {
      listCheckedAtMs: Number.NEGATIVE_INFINITY,
      snapshot: { rows: [] },
      byDateFile: new Map(),
    };
    caches.set(logDir, cache);
  }

  const [active, shipped] = await Promise.all([
    listL1FilesInDir(logDir),
    listL1FilesInDir(NodePath.join(logDir, "shipped")),
  ]);
  const grouped = new Map<string, FileEntry[]>();
  for (const item of [...shipped, ...active]) {
    const group = grouped.get(item.name);
    if (group === undefined) grouped.set(item.name, [item.entry]);
    else group.push(item.entry);
  }

  for (const name of cache.byDateFile.keys()) {
    if (!grouped.has(name)) cache.byDateFile.delete(name);
  }

  const merged = new Map<string, MutableGatewayRow>();
  for (const [name, entries] of grouped) {
    entries.sort((a, b) => a.filePath.localeCompare(b.filePath));
    const signature = entries
      .map((entry) => `${entry.filePath}:${entry.size}:${entry.mtimeMs}`)
      .join("|");
    const cachedEntry = cache.byDateFile.get(name);
    let dateRows: readonly GatewayUsageRow[];
    if (cachedEntry !== undefined && cachedEntry.signature === signature) {
      dateRows = cachedEntry.rows;
    } else {
      dateRows = await readDateGroup(entries);
      cache.byDateFile.set(name, { signature, rows: dateRows });
    }
    for (const row of dateRows) addMutableRow(merged, row);
  }

  cache.listCheckedAtMs = nowMs;
  cache.snapshot = { rows: [...merged.values()] };
  return cache.snapshot;
}

export function gatewayUsageBuckets(
  snapshot: GatewayUsageSnapshot,
  sinceDay: UsageDay,
  untilDay: UsageDay,
): UsageFoldBucket[] {
  const buckets: UsageFoldBucket[] = [];
  for (const row of snapshot.rows) {
    if (row.day < sinceDay || row.day > untilDay) continue;
    const provider = rankingProviderForGateway(row.gatewayProvider);
    const model = rankingModelForGateway(row.gatewayProvider, row.providerModel, provider);
    buckets.push({
      day: row.day,
      provider,
      model,
      totals: {
        uncachedInputTokens: row.promptTokens,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: row.completionTokens,
        reasoningTokens: 0,
      },
      costUsd: row.costUsd,
      lastUsedAt: row.lastUsedAt,
    });
  }
  return buckets;
}

export function foldGatewayInstanceUsage(
  snapshot: GatewayUsageSnapshot,
  instanceId: string,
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
    if (instanceIdForGatewayProvider(row.gatewayProvider) !== instanceId) continue;
    const tokens = row.promptTokens + row.completionTokens;
    if (tokens <= 0) continue;
    allTime += tokens;
    if (row.day < since || row.day > today) continue;
    week += tokens;
    costUsd += row.costUsd;
    if (row.costUsd <= 0) unpricedRecords += row.records;
    if (row.day === today) todayTokens += tokens;
    const provider = rankingProviderForGateway(row.gatewayProvider);
    const modelName = rankingModelForGateway(row.gatewayProvider, row.providerModel, provider);
    const existing = models.get(modelName) ?? { totalTokens: 0, costUsd: 0 };
    existing.totalTokens += tokens;
    existing.costUsd += row.costUsd;
    models.set(modelName, existing);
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

export function mergeInstanceUsage(
  base: UsageInstanceUsage | { readonly available: false },
  overlay: UsageInstanceUsage | null,
): UsageInstanceUsage | { readonly available: false } {
  if (overlay === null) return base;
  if (base.available === false || !("totalTokens" in base)) return overlay;

  const models = new Map<string, { totalTokens: number; costUsd: number }>();
  for (const row of [...base.models, ...overlay.models]) {
    const model = canonicalQuotaModel(row.model);
    const existing = models.get(model) ?? { totalTokens: 0, costUsd: 0 };
    existing.totalTokens += row.totalTokens;
    existing.costUsd += row.costUsd;
    models.set(model, existing);
  }
  const credits = overlay.credits ?? base.credits;

  return {
    available: true,
    totalTokens: base.totalTokens + overlay.totalTokens,
    costUsd: base.costUsd + overlay.costUsd,
    unpricedRecords: base.unpricedRecords + overlay.unpricedRecords,
    todayTokens: (base.todayTokens ?? 0) + (overlay.todayTokens ?? 0),
    allTimeTokens: (base.allTimeTokens ?? 0) + (overlay.allTimeTokens ?? 0),
    ...(credits === undefined ? {} : { credits }),
    models: [...models.entries()]
      .map(([model, entry]) => ({ model, totalTokens: entry.totalTokens, costUsd: entry.costUsd }))
      .sort((a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model)),
  };
}
