/**
 * Snapshot freshness for quota windows the provider publishes on its own
 * status, used by the fork's `/api/provider-usage-summary` route.
 *
 * @module fork/usage/usageFreshness
 */
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";

/** Matches the fork quota probes' cache window, so both sources age alike. */
export const USAGE_LIMITS_MAX_AGE_MS = 5 * 60 * 1000;

/** A snapshot with no usable timestamp is treated as stale, not fresh. */
export const usageLimitsAreStale = (
  limits: ServerProviderUsageLimits | undefined,
  nowMs: number,
): boolean => {
  const checkedAt = limits?.checkedAt;
  if (checkedAt === undefined) return true;
  const checkedAtMs = Date.parse(checkedAt);
  return !Number.isFinite(checkedAtMs) || nowMs - checkedAtMs >= USAGE_LIMITS_MAX_AGE_MS;
};
