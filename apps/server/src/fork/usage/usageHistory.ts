// @effect-diagnostics globalDate:off
/**
 * Day-window arithmetic and the per-day fold behind the provider usage history
 * payload. Pure, so it is testable without the filesystem, network, or clock.
 */
import type { UsageBucket, UsageDay } from "@t3tools/contracts/usage";

import { totalTokens } from "@t3tools/provider-core/server/usage";

const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function isDay(value: string): value is UsageDay {
  return DAY_PATTERN.test(value);
}

const dayFormatters = new Map<string, Intl.DateTimeFormat>();

/**
 * Formats an instant as the `YYYY-MM-DD` day the user experienced in
 * `timeZone`. `en-CA` yields ISO-ordered parts, which is why it is used here
 * rather than assembling the day from `Date` getters (those are host-local
 * only).
 */
export function dayInZone(timestampMs: number, timeZone: string): UsageDay {
  let format = dayFormatters.get(timeZone);
  if (format === undefined) {
    try {
      format = new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      });
    } catch {
      // An unknown zone should degrade to UTC rather than fail the whole scan.
      format = new Intl.DateTimeFormat("en-CA", {
        timeZone: "UTC",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      });
    }
    dayFormatters.set(timeZone, format);
  }
  return format.format(new Date(timestampMs)) as UsageDay;
}

/** `day + offsetDays`. Day arithmetic runs in UTC so a day never crosses a DST edge. */
export function shiftDay(day: UsageDay, offsetDays: number): UsageDay {
  const [year, month, date] = day.split("-").map(Number);
  if (year === undefined || month === undefined || date === undefined) {
    throw new Error(`shiftDay expects a YYYY-MM-DD day, got '${day}'`);
  }
  const shifted = new Date(Date.UTC(year, month - 1, date) + offsetDays * DAY_MS);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}` as UsageDay;
}

export interface HistoryDay {
  readonly day: UsageDay;
  readonly totalTokens: number;
  readonly costUsd: number;
}

export interface HistoryDayByProvider {
  readonly day: UsageDay;
  readonly byProvider: ReadonlyMap<string, { totalTokens: number; costUsd: number }>;
}

/** Structural bucket accepted by daily/ranking folds, including non-contract providers. */
export interface UsageFoldBucket {
  readonly day: UsageDay;
  readonly provider: string;
  readonly model: string;
  readonly totals: UsageBucket["totals"];
  readonly costUsd: number;
  readonly lastUsedAt?: string | undefined;
}

/**
 * Folds the summary scan's `(day, provider, model)` buckets into one row per
 * calendar day in `[sinceDay, untilDay]`. Days with no records are zero-filled
 * so the chart shows honest gaps instead of compressing quiet days together.
 */
export function foldDailyUsage(
  buckets: readonly UsageFoldBucket[],
  sinceDay: UsageDay,
  untilDay: UsageDay,
): HistoryDay[] {
  if (sinceDay > untilDay) return [];
  const sums = new Map<string, { totalTokens: number; costUsd: number }>();
  for (const bucket of buckets) {
    if (bucket.day < sinceDay || bucket.day > untilDay) continue;
    const sum = sums.get(bucket.day) ?? { totalTokens: 0, costUsd: 0 };
    sum.totalTokens += totalTokens(bucket.totals);
    sum.costUsd += bucket.costUsd;
    sums.set(bucket.day, sum);
  }
  const days: HistoryDay[] = [];
  for (let day = sinceDay; ; day = shiftDay(day, 1)) {
    const sum = sums.get(day);
    days.push({
      day,
      totalTokens: Math.max(0, Math.round(sum?.totalTokens ?? 0)),
      costUsd: sum?.costUsd ?? 0,
    });
    if (day === untilDay) return days;
  }
}

/**
 * Folds the summary scan's `(day, provider, model)` buckets into one row per
 * calendar day in `[sinceDay, untilDay]`, but preserves per-provider breakdown
 * so the chart can show individual provider trends.
 */
export function foldDailyUsageByProvider(
  buckets: readonly UsageFoldBucket[],
  sinceDay: UsageDay,
  untilDay: UsageDay,
): HistoryDayByProvider[] {
  if (sinceDay > untilDay) return [];
  const sums = new Map<string, Map<string, { totalTokens: number; costUsd: number }>>();
  for (const bucket of buckets) {
    if (bucket.day < sinceDay || bucket.day > untilDay) continue;
    let dayMap = sums.get(bucket.day);
    if (!dayMap) {
      dayMap = new Map();
      sums.set(bucket.day, dayMap);
    }
    const providerSum = dayMap.get(bucket.provider) ?? { totalTokens: 0, costUsd: 0 };
    providerSum.totalTokens += totalTokens(bucket.totals);
    providerSum.costUsd += bucket.costUsd;
    dayMap.set(bucket.provider, providerSum);
  }
  const days: HistoryDayByProvider[] = [];
  for (let day = sinceDay; ; day = shiftDay(day, 1)) {
    const dayMap = sums.get(day);
    days.push({
      day,
      byProvider: dayMap ?? new Map(),
    });
    if (day === untilDay) return days;
  }
}

/** Inclusive calendar-day count between two `YYYY-MM-DD` days (0 when inverted). */
export function daySpan(sinceDay: UsageDay, untilDay: UsageDay): number {
  const sinceMs = Date.parse(`${sinceDay}T00:00:00Z`);
  const untilMs = Date.parse(`${untilDay}T00:00:00Z`);
  if (!Number.isFinite(sinceMs) || !Number.isFinite(untilMs) || untilMs < sinceMs) return 0;
  return Math.round((untilMs - sinceMs) / DAY_MS) + 1;
}

/**
 * `glm/glm-5.4` and `glm-5.4` are one GLM plan model: the gateway repeats the
 * vendor in front of a name that already starts with it. Other `vendor/model`
 * ids (opencode/deepseek-v4.1-flash) name a different route and stay distinct.
 */
export function canonicalQuotaModel(model: string): string {
  const slash = model.indexOf("/");
  if (slash <= 0 || slash !== model.lastIndexOf("/")) return model;
  const vendor = model.slice(0, slash);
  const name = model.slice(slash + 1);
  const head = vendor.toLowerCase();
  const body = name.toLowerCase();
  if (body === head || body.startsWith(`${head}-`) || body.startsWith(`${head}.`)) return name;
  return model;
}

export interface ModelRankingRow {
  readonly provider: string;
  readonly model: string;
  readonly totalTokens: number;
  readonly costUsd: number;
  /** Last calendar day inside the window on which this provider+model was used. */
  readonly lastDay: UsageDay;
  /** ISO instant of the newest record folded into the row; absent when the scan did not report times. */
  readonly lastUsedAt?: string;
}

/**
 * Sums the `(day, provider, model)` buckets across `[sinceDay, untilDay]` into
 * one row per provider+model. The model-usage ranking page filters and ranks
 * these rows client-side, so the server returns them already sorted by tokens.
 */
export function foldModelRanking(
  buckets: readonly UsageFoldBucket[],
  sinceDay: UsageDay,
  untilDay: UsageDay,
): ModelRankingRow[] {
  if (sinceDay > untilDay) return [];
  const sums = new Map<
    string,
    {
      provider: string;
      model: string;
      totalTokens: number;
      costUsd: number;
      lastDay: UsageDay;
      lastUsedAt?: string;
    }
  >();
  for (const bucket of buckets) {
    if (bucket.day < sinceDay || bucket.day > untilDay) continue;
    const model = canonicalQuotaModel(bucket.model);
    const key = `${bucket.provider}\u0000${model}`;
    let row = sums.get(key);
    if (row === undefined) {
      row = {
        provider: bucket.provider,
        model,
        totalTokens: 0,
        costUsd: 0,
        lastDay: bucket.day,
      };
      sums.set(key, row);
    }
    row.totalTokens += totalTokens(bucket.totals);
    row.costUsd += bucket.costUsd;
    if (bucket.day > row.lastDay) row.lastDay = bucket.day;
    // ISO instants from one scanner share a format, so the latest one also sorts last.
    if (
      bucket.lastUsedAt !== undefined &&
      (row.lastUsedAt === undefined || bucket.lastUsedAt > row.lastUsedAt)
    ) {
      row.lastUsedAt = bucket.lastUsedAt;
    }
  }
  return [...sums.values()]
    .map(({ lastUsedAt, ...row }) => (lastUsedAt === undefined ? row : { ...row, lastUsedAt }))
    .sort(
      (a, b) =>
        b.totalTokens - a.totalTokens ||
        b.costUsd - a.costUsd ||
        a.provider.localeCompare(b.provider) ||
        a.model.localeCompare(b.model),
    );
}
