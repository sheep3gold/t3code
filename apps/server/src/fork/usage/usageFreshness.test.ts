import { assert, describe, it } from "@effect/vitest";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import * as DateTime from "effect/DateTime";

import { USAGE_LIMITS_MAX_AGE_MS, usageLimitsAreStale } from "./usageFreshness.ts";

const NOW = Date.parse("2026-12-11T05:56:00.000Z");

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const limits = (checkedAt: string): ServerProviderUsageLimits =>
  ({ checkedAt, windows: [] }) as ServerProviderUsageLimits;

describe("usageLimitsAreStale", () => {
  it("treats a snapshot with no timestamp as stale", () => {
    assert.isTrue(usageLimitsAreStale(undefined, NOW));
  });

  it("keeps a snapshot fresh inside the probe cache window", () => {
    assert.isFalse(usageLimitsAreStale(limits(iso(NOW - USAGE_LIMITS_MAX_AGE_MS + 1)), NOW));
  });

  it("ages out a snapshot at the probe cache window", () => {
    assert.isTrue(usageLimitsAreStale(limits(iso(NOW - USAGE_LIMITS_MAX_AGE_MS)), NOW));
    // The reported bug: a probe from the morning must not answer an afternoon read.
    assert.isTrue(usageLimitsAreStale(limits("2026-12-10T22:54:07.237Z"), NOW));
  });

  it("treats an unparsable timestamp as stale", () => {
    assert.isTrue(usageLimitsAreStale(limits("not-a-date"), NOW));
  });
});
