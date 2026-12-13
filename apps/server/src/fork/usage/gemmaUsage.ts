// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- plain async module the route wraps in Effect.tryPromise; it reads a bootstrap env file and stamps the snapshot with an explicit epoch.
/**
 * Local Gemma token usage for the quota page.
 *
 * The model server reports each request to OpenObserve (`service=llm-service`,
 * `event=llm_request`) instead of a provider transcript. This folds those
 * rows into the same provider card the quota page already renders.
 * Cached tokens are a subset of input, so the card total is input plus output.
 * @module fork/usage/gemmaUsage
 */
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeFSP from "node:fs/promises";

import type { UsageDay } from "@t3tools/contracts";

import { dayInZone, shiftDay } from "./usageHistory.ts";

export const GEMMA_USAGE_PROVIDER_ID = "mac32-gemma";
/** The configured Claude provider that fronts the mac-32 Gemma server. */
export const LOCAL_GEMMA_INSTANCE_ID = "claude_mac32_gemma";
const TIME_ZONE = "Asia/Shanghai";
const HISTORY_DAYS = 180;
const SUMMARY_DAYS = 7;
const CACHE_OK_MS = 45_000;
const CACHE_MISS_MS = 15_000;

export interface GemmaUsageRow {
  readonly day: string;
  readonly model: string;
  readonly prompt: number;
  readonly cached: number;
  readonly completion: number;
}

export interface GemmaTokenWindow {
  readonly prompt: number;
  readonly cached: number;
  readonly completion: number;
}

export interface GemmaProviderUsage {
  readonly available: true;
  readonly totalTokens: number;
  readonly todayTokens: number;
  readonly allTimeTokens: number;
  readonly costUsd: 0;
  readonly unpricedRecords: 0;
  readonly tokens: GemmaTokenWindow & {
    readonly todayPrompt: number;
    readonly todayCached: number;
    readonly todayCompletion: number;
    readonly allTimePrompt: number;
    readonly allTimeCached: number;
    readonly allTimeCompletion: number;
  };
  readonly models: ReadonlyArray<{
    readonly model: string;
    readonly totalTokens: number;
    readonly costUsd: 0;
  }>;
}

export interface GemmaProviderEntry {
  readonly id: typeof GEMMA_USAGE_PROVIDER_ID;
  readonly driver: "本地";
  readonly displayName: "mac-32 本地模型";
  readonly modelCount: number;
  readonly state: "ready";
  readonly usage: GemmaProviderUsage;
  readonly usageLimits: {
    readonly checkedAt: string;
    readonly windows: readonly [];
    readonly unavailable: { readonly reason: "localModel" };
  };
}

export interface GemmaUsageSnapshot {
  readonly provider: GemmaProviderEntry;
  readonly days: ReadonlyArray<GemmaTokenWindow & { readonly day: string }>;
}

export function isLocalGemmaProvider(id: string, displayName: string | undefined): boolean {
  if (id === LOCAL_GEMMA_INSTANCE_ID || id === GEMMA_USAGE_PROVIDER_ID) return true;
  return (displayName ?? "").toLowerCase().includes("gemma");
}

export const gemmaUsageIdentity = {
  id: GEMMA_USAGE_PROVIDER_ID,
  driver: "本地" as const,
  displayName: "mac-32 本地模型" as const,
  modelCount: 1,
  state: "ready" as const,
};

function whole(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.round(parsed);
}

function add(into: GemmaTokenWindow, row: GemmaUsageRow): GemmaTokenWindow {
  return {
    prompt: into.prompt + row.prompt,
    cached: into.cached + row.cached,
    completion: into.completion + row.completion,
  };
}

const emptyWindow = (): GemmaTokenWindow => ({ prompt: 0, cached: 0, completion: 0 });

/** Turns a log search hit into one daily model row. Incomplete hits are dropped. */
export function parseGemmaHit(hit: Readonly<Record<string, unknown>>): GemmaUsageRow | null {
  const day = typeof hit.day === "string" ? hit.day.slice(0, 10) : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const model = typeof hit.model === "string" && hit.model.trim() !== "" ? hit.model.trim() : "gemma";
  return {
    day,
    model,
    prompt: whole(hit.prompt),
    cached: whole(hit.cached),
    completion: whole(hit.completion),
  };
}

/**
 * Folds daily log rows into the quota card. `today` is the Shanghai day the
 * page is reporting. The trailing week is that day and the six before it.
 */
export function foldGemmaUsage(input: {
  readonly rows: readonly GemmaUsageRow[];
  readonly today: string;
  readonly checkedAt: string;
}): GemmaUsageSnapshot {
  const since = shiftDay(input.today as UsageDay, -(SUMMARY_DAYS - 1));
  let week = emptyWindow();
  let today = emptyWindow();
  let allTime = emptyWindow();
  const byDay = new Map<string, GemmaTokenWindow>();
  for (const row of input.rows) {
    allTime = add(allTime, row);
    const daySum = byDay.get(row.day) ?? emptyWindow();
    byDay.set(row.day, add(daySum, row));
    if (row.day > input.today || row.day < since) continue;
    week = add(week, row);
    if (row.day === input.today) today = add(today, row);
  }
  const days = [...byDay.entries()]
    .sort((left, right) => (left[0] < right[0] ? -1 : 1))
    .map(([day, tokens]) => ({ day, ...tokens }));
  const models = [
    { model: "输入", totalTokens: week.prompt, costUsd: 0 as const },
    { model: "缓存", totalTokens: week.cached, costUsd: 0 as const },
    { model: "输出", totalTokens: week.completion, costUsd: 0 as const },
  ];
  return {
    provider: {
      id: GEMMA_USAGE_PROVIDER_ID,
      driver: "本地",
      displayName: "mac-32 本地模型",
      modelCount: 1,
      state: "ready",
      usage: {
        available: true,
        totalTokens: week.prompt + week.completion,
        todayTokens: today.prompt + today.completion,
        allTimeTokens: allTime.prompt + allTime.completion,
        costUsd: 0,
        unpricedRecords: 0,
        tokens: {
          ...week,
          todayPrompt: today.prompt,
          todayCached: today.cached,
          todayCompletion: today.completion,
          allTimePrompt: allTime.prompt,
          allTimeCached: allTime.cached,
          allTimeCompletion: allTime.completion,
        },
        models,
      },
      usageLimits: {
        checkedAt: input.checkedAt,
        windows: [],
        unavailable: { reason: "localModel" },
      },
    },
    days,
  };
}

export function gemmaHistorySlice(
  snapshot: GemmaUsageSnapshot | null,
  day: string,
):
  | {
      totalTokens: number;
      costUsd: 0;
      promptTokens: number;
      cachedTokens: number;
      completionTokens: number;
    }
  | undefined {
  const match = snapshot?.days.find((row) => row.day === day);
  if (match === undefined) return undefined;
  if (match.prompt === 0 && match.cached === 0 && match.completion === 0) return undefined;
  return {
    totalTokens: match.prompt + match.completion,
    costUsd: 0,
    promptTokens: match.prompt,
    cachedTokens: match.cached,
    completionTokens: match.completion,
  };
}

interface O2Config {
  readonly baseUrl: string;
  readonly org: string;
  readonly user: string;
  readonly password: string;
}

function prefixRangeEnd(prefix: string): Buffer {
  const bytes = Buffer.from(prefix);
  for (let index = bytes.length - 1; index >= 0; index -= 1) {
    const byte = bytes[index];
    if (byte === undefined || byte === 0xff) continue;
    const end = Buffer.alloc(index + 1);
    bytes.copy(end, 0, 0, index + 1);
    end[index] = byte + 1;
    return end;
  }
  return Buffer.from([0]);
}

async function readBootstrap(): Promise<Record<string, string>> {
  const home = process.env.T3CODE_HOME?.trim() || NodePath.join(NodeOS.homedir(), ".t3");
  const path = NodePath.join(home, "t3code-etcd-bootstrap.env");
  const values: Record<string, string> = {};
  let text: string;
  try {
    text = await NodeFSP.readFile(path, "utf8");
  } catch {
    return values;
  }
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;
    const index = trimmed.indexOf("=");
    values[trimmed.slice(0, index).trim()] = trimmed
      .slice(index + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
  }
  return values;
}

async function readO2Config(fetchImpl: typeof fetch): Promise<O2Config | null> {
  const bootstrap = await readBootstrap();
  const endpoint = bootstrap.ETCD_ENDPOINT?.replace(/\/+$/, "");
  const user = bootstrap.ETCD_BASIC_USER;
  const password = bootstrap.ETCD_BASIC_PASS;
  if (!endpoint || !user || !password) return null;
  const prefix = "shared/o2/";
  const response = await fetchImpl(`${endpoint}/v3/kv/range`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`,
    },
    body: JSON.stringify({
      key: Buffer.from(prefix).toString("base64"),
      range_end: prefixRangeEnd(prefix).toString("base64"),
    }),
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error(`etcd responded ${response.status}`);
  const payload = (await response.json()) as { kvs?: ReadonlyArray<{ key?: string; value?: string }> };
  const leaves: Record<string, string> = {};
  for (const item of payload.kvs ?? []) {
    if (!item.key || !item.value) continue;
    const key = Buffer.from(item.key, "base64").toString("utf8");
    const leaf = key.startsWith(prefix) ? key.slice(prefix.length) : key;
    leaves[leaf] = Buffer.from(item.value, "base64").toString("utf8").trim();
  }
  const baseUrl = leaves.base_url;
  const account = leaves.user;
  const secret = leaves.password;
  if (!baseUrl || !account || !secret) return null;
  return { baseUrl: baseUrl.replace(/\/+$/, ""), org: leaves.org || "default", user: account, password: secret };
}

const GEMMA_SQL = [
  "select substr(cast(to_timestamp(try_cast(ts as double) + 28800) as varchar), 1, 10) as day,",
  "model,",
  "sum(try_cast(prompt_tokens as bigint)) as prompt,",
  "sum(try_cast(completion_tokens as bigint)) as completion,",
  "sum(try_cast(cached_tokens as bigint)) as cached",
  "from applog",
  "where service = 'llm-service' and event = 'llm_request'",
  "group by day, model",
  "order by day",
].join(" ");

async function queryRows(config: O2Config, fetchImpl: typeof fetch, nowMs: number): Promise<GemmaUsageRow[]> {
  const response = await fetchImpl(`${config.baseUrl}/api/${config.org}/_search`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Basic ${Buffer.from(`${config.user}:${config.password}`).toString("base64")}`,
    },
    body: JSON.stringify({
      query: {
        sql: GEMMA_SQL,
        start_time: (nowMs - HISTORY_DAYS * 24 * 60 * 60 * 1000) * 1000,
        end_time: (nowMs + 60_000) * 1000,
        size: 500,
      },
    }),
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error(`openobserve responded ${response.status}`);
  const payload = (await response.json()) as { hits?: ReadonlyArray<Record<string, unknown>> };
  return (payload.hits ?? []).flatMap((hit) => {
    const row = parseGemmaHit(hit);
    return row === null ? [] : [row];
  });
}

let cached: { readonly at: number; readonly value: GemmaUsageSnapshot | null } | undefined;

/** Reads the log server and caches the card for a short interval. Null when the log is unreachable. */
export async function readGemmaUsage(
  fetchImpl: typeof fetch = fetch,
  nowMs: number = Date.now(),
): Promise<GemmaUsageSnapshot | null> {
  if (cached !== undefined && nowMs - cached.at < (cached.value === null ? CACHE_MISS_MS : CACHE_OK_MS)) {
    return cached.value;
  }
  try {
    const config = await readO2Config(fetchImpl);
    if (config === null) {
      cached = { at: nowMs, value: null };
      return null;
    }
    const rows = await queryRows(config, fetchImpl, nowMs);
    const snapshot = foldGemmaUsage({
      rows,
      today: dayInZone(nowMs, TIME_ZONE),
      checkedAt: new Date(nowMs).toISOString(),
    });
    cached = { at: nowMs, value: snapshot };
    return snapshot;
  } catch {
    cached = { at: nowMs, value: null };
    return null;
  }
}
