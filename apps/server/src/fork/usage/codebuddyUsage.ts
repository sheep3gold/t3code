// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- walks local CodeBuddy session JSONL files and caches them per file signature.
/**
 * Local CodeBuddy (International / WorkBuddy) CLI session JSONL token usage
 * for the quota summary route. Each `rawUsage` record is one model call;
 * `prompt_tokens` already includes cached input.
 * @module fork/usage/codebuddyUsage
 */
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { UsageDay, UsageInstanceUsage } from "@t3tools/contracts/usage";

import { defaultCodebuddyHome, isCodebuddyAcpCommand } from "./codebuddyQuota.ts";
import { canonicalQuotaModel, dayInZone, shiftDay, type UsageFoldBucket } from "./usageHistory.ts";

const TIME_ZONE = "Asia/Shanghai";
const SUMMARY_DAYS = 7;
const CACHE_TTL_MS = 30_000;

export interface CodebuddyUsageRow {
  readonly day: UsageDay;
  readonly model: string;
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly credit: number;
  readonly lastUsedAt: string;
}

export interface CodebuddyUsageSnapshot {
  readonly rows: readonly CodebuddyUsageRow[];
}

interface CachedFile {
  readonly signature: string;
  readonly rows: readonly CodebuddyUsageRow[];
}

interface DirCache {
  checkedAtMs: number;
  readonly byFile: Map<string, CachedFile>;
  snapshot: CodebuddyUsageSnapshot;
}

const caches = new Map<string, DirCache>();
const inFlight = new Map<string, Promise<CodebuddyUsageSnapshot>>();

export function isCodebuddyUsageInstance(
  instanceId: string,
  commandPath?: string | null | undefined,
): boolean {
  return instanceId === "codebuddy" || isCodebuddyAcpCommand(commandPath);
}

const codebuddyProjectsDir = (codebuddyHome: string): string => {
  return NodePath.join(codebuddyHome, "projects");
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function whole(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.trunc(parsed);
}

function finitePositive(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function modelName(providerData: Readonly<Record<string, unknown>>): string {
  for (const key of ["requestModelId", "model"] as const) {
    const value = providerData[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return canonicalQuotaModel(value.trim());
    }
  }
  return "codebuddy";
}

function timestampMs(record: Readonly<Record<string, unknown>>): number {
  const raw = record.timestamp;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === "string") {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return Number.NaN;
}

export interface ParsedCodebuddyRecord {
  readonly day: UsageDay;
  readonly model: string;
  readonly uncachedInputTokens: number;
  readonly cachedInputTokens: number;
  readonly cacheCreationTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly credit: number;
  readonly lastUsedAt: string;
}

/** One JSONL line's `providerData.rawUsage`, or null when the line carries no billed call. */
export function parseCodebuddyUsageLine(line: string): ParsedCodebuddyRecord | null {
  if (!line.includes('"rawUsage"')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const providerData = parsed.providerData;
  if (!isRecord(providerData)) return null;
  const rawUsage = providerData.rawUsage;
  if (!isRecord(rawUsage)) return null;

  const prompt = whole(rawUsage.prompt_tokens);
  const output = whole(rawUsage.completion_tokens);
  if (prompt + output <= 0) return null;

  const promptDetails = isRecord(rawUsage.prompt_tokens_details)
    ? rawUsage.prompt_tokens_details
    : null;
  const usageDetails = isRecord(providerData.usage) ? providerData.usage : null;
  const usageInputDetails = Array.isArray(usageDetails?.inputTokensDetails)
    ? usageDetails.inputTokensDetails[0]
    : undefined;
  // `rawUsage.cached_tokens` and `cache_read_input_tokens` stay 0; the hit count lives in details.
  const cachedRaw =
    whole(promptDetails?.cached_tokens) ||
    (isRecord(usageInputDetails) ? whole(usageInputDetails.cached_tokens) : 0);
  const cachedInputTokens = Math.min(prompt, cachedRaw);
  const cacheCreationTokens = Math.min(
    whole(rawUsage.cache_creation_input_tokens),
    Math.max(0, prompt - cachedInputTokens),
  );
  const uncachedInputTokens = Math.max(0, prompt - cachedInputTokens - cacheCreationTokens);

  const completionDetails = isRecord(rawUsage.completion_tokens_details)
    ? rawUsage.completion_tokens_details
    : null;
  const reasoningRaw =
    whole(completionDetails?.reasoning_tokens) || whole(rawUsage.completion_thinking_tokens);
  const reasoningTokens = Math.min(output, reasoningRaw);

  const atMs = timestampMs(parsed);
  if (!Number.isFinite(atMs)) return null;

  return {
    day: dayInZone(atMs, TIME_ZONE),
    model: modelName(providerData),
    uncachedInputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens: output,
    reasoningTokens,
    credit: finitePositive(rawUsage.credit),
    lastUsedAt: new Date(atMs).toISOString(),
  };
}

function addRow(grouped: Map<string, MutableRow>, parsed: ParsedCodebuddyRecord): void {
  const key = `${parsed.day}\u0000${parsed.model}`;
  const existing = grouped.get(key);
  if (existing === undefined) {
    grouped.set(key, { ...parsed });
    return;
  }
  existing.uncachedInputTokens += parsed.uncachedInputTokens;
  existing.cachedInputTokens += parsed.cachedInputTokens;
  existing.cacheCreationTokens += parsed.cacheCreationTokens;
  existing.outputTokens += parsed.outputTokens;
  existing.reasoningTokens += parsed.reasoningTokens;
  existing.credit += parsed.credit;
  if (parsed.lastUsedAt > existing.lastUsedAt) existing.lastUsedAt = parsed.lastUsedAt;
}

type MutableRow = { -readonly [K in keyof CodebuddyUsageRow]: CodebuddyUsageRow[K] };

async function readSessionFile(filePath: string): Promise<readonly CodebuddyUsageRow[]> {
  let text: string;
  try {
    text = await NodeFSP.readFile(filePath, "utf8");
  } catch {
    return [];
  }
  const grouped = new Map<string, MutableRow>();
  for (const line of text.split("\n")) {
    const parsed = parseCodebuddyUsageLine(line);
    if (parsed !== null) addRow(grouped, parsed);
  }
  return [...grouped.values()];
}

async function listSessionFiles(projectsDir: string): Promise<string[]> {
  let projectDirs: string[];
  try {
    projectDirs = await NodeFSP.readdir(projectsDir);
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const projectDir of projectDirs) {
    const dir = NodePath.join(projectsDir, projectDir);
    let names: string[];
    try {
      names = await NodeFSP.readdir(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      files.push(NodePath.join(dir, name));
    }
  }
  return files;
}

async function scanCodebuddyUsage(
  projectsDir: string,
  nowMs: number,
): Promise<CodebuddyUsageSnapshot> {
  let cache = caches.get(projectsDir);
  if (cache === undefined) {
    cache = { checkedAtMs: Number.NEGATIVE_INFINITY, byFile: new Map(), snapshot: { rows: [] } };
    caches.set(projectsDir, cache);
  }
  const files = await listSessionFiles(projectsDir);
  const seen = new Set(files);
  for (const filePath of cache.byFile.keys()) {
    if (!seen.has(filePath)) cache.byFile.delete(filePath);
  }

  const merged = new Map<string, MutableRow>();
  for (const filePath of files) {
    let signature: string;
    try {
      const stat = await NodeFSP.stat(filePath);
      if (!stat.isFile()) continue;
      signature = `${stat.size}:${stat.mtimeMs}`;
    } catch {
      continue;
    }
    const cached = cache.byFile.get(filePath);
    let rows: readonly CodebuddyUsageRow[];
    if (cached !== undefined && cached.signature === signature) {
      rows = cached.rows;
    } else {
      rows = await readSessionFile(filePath);
      cache.byFile.set(filePath, { signature, rows });
    }
    for (const row of rows) {
      const key = `${row.day}\u0000${row.model}`;
      const existing = merged.get(key);
      if (existing === undefined) {
        merged.set(key, { ...row });
        continue;
      }
      existing.uncachedInputTokens += row.uncachedInputTokens;
      existing.cachedInputTokens += row.cachedInputTokens;
      existing.cacheCreationTokens += row.cacheCreationTokens;
      existing.outputTokens += row.outputTokens;
      existing.reasoningTokens += row.reasoningTokens;
      existing.credit += row.credit;
      if (row.lastUsedAt > existing.lastUsedAt) existing.lastUsedAt = row.lastUsedAt;
    }
  }
  cache.checkedAtMs = nowMs;
  cache.snapshot = { rows: [...merged.values()] };
  return cache.snapshot;
}

export async function readCodebuddyUsage(options?: {
  readonly codebuddyHome?: string;
  readonly projectsDir?: string;
  readonly nowMs?: number;
}): Promise<CodebuddyUsageSnapshot> {
  const projectsDir =
    options?.projectsDir?.trim() ||
    (options?.codebuddyHome?.trim()
      ? codebuddyProjectsDir(options.codebuddyHome.trim())
      : codebuddyProjectsDir(
          process.env.CODEBUDDY_CONFIG_DIR?.trim() ||
            process.env.CODEBUDDY_HOME?.trim() ||
            defaultCodebuddyHome(process.env.HOME?.trim() || NodeOS.homedir()),
        ));
  const nowMs = options?.nowMs ?? Date.now();
  const cached = caches.get(projectsDir);
  if (cached !== undefined && nowMs - cached.checkedAtMs < CACHE_TTL_MS) {
    return cached.snapshot;
  }
  const existing = inFlight.get(projectsDir);
  if (existing !== undefined) return existing;
  const task = scanCodebuddyUsage(projectsDir, nowMs).finally(() => {
    inFlight.delete(projectsDir);
  });
  inFlight.set(projectsDir, task);
  return task;
}

export function clearCodebuddyUsageCache(): void {
  caches.clear();
  inFlight.clear();
}

export function codebuddyUsageBuckets(
  snapshot: CodebuddyUsageSnapshot,
  sinceDay: UsageDay,
  untilDay: UsageDay,
  providerId = "codebuddy",
): UsageFoldBucket[] {
  const buckets: UsageFoldBucket[] = [];
  for (const row of snapshot.rows) {
    if (row.day < sinceDay || row.day > untilDay) continue;
    buckets.push({
      day: row.day,
      provider: providerId,
      model: row.model,
      totals: {
        uncachedInputTokens: row.uncachedInputTokens,
        cachedInputTokens: row.cachedInputTokens,
        cacheCreationTokens: row.cacheCreationTokens,
        outputTokens: row.outputTokens,
        reasoningTokens: row.reasoningTokens,
      },
      costUsd: 0,
      lastUsedAt: row.lastUsedAt,
    });
  }
  return buckets;
}

export function foldCodebuddyInstanceUsage(
  snapshot: CodebuddyUsageSnapshot,
  today: UsageDay,
): UsageInstanceUsage | null {
  const since = shiftDay(today, -(SUMMARY_DAYS - 1));
  let week = 0;
  let todayTokens = 0;
  let allTime = 0;
  let allTimeCredit = 0;
  let weekCredit = 0;
  let todayCredit = 0;
  const models = new Map<string, { totalTokens: number; costUsd: number }>();

  for (const row of snapshot.rows) {
    const tokens =
      row.uncachedInputTokens + row.cachedInputTokens + row.cacheCreationTokens + row.outputTokens;
    if (tokens <= 0) continue;
    allTime += tokens;
    allTimeCredit += row.credit;
    if (row.day >= since && row.day <= today) {
      week += tokens;
      weekCredit += row.credit;
      if (row.day === today) {
        todayTokens += tokens;
        todayCredit += row.credit;
      }
      const existing = models.get(row.model) ?? { totalTokens: 0, costUsd: 0 };
      existing.totalTokens += tokens;
      models.set(row.model, existing);
    }
  }

  if (allTime <= 0) return null;
  const round = (value: number) => Math.round(value * 100) / 100;
  return {
    available: true,
    totalTokens: week,
    costUsd: 0,
    // Billed in the provider's own credits; there is no USD price to be missing.
    unpricedRecords: 0,
    todayTokens,
    allTimeTokens: allTime,
    ...(allTimeCredit > 0
      ? {
          credits: {
            today: round(todayCredit),
            trailing7Days: round(weekCredit),
            allTime: round(allTimeCredit),
          },
        }
      : {}),
    models: [...models.entries()]
      .map(([model, entry]) => ({
        model,
        totalTokens: entry.totalTokens,
        costUsd: entry.costUsd,
      }))
      .sort((a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model)),
  };
}
