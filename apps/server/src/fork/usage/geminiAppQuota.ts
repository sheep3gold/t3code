// @effect-diagnostics nodeBuiltinImport:off - shells out to local fetch-quota script at the Node boundary
import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";

const DEFAULT_REFRESH_TIMEOUT_MS = 20_000;
const WINDOW_KINDS = new Set<ServerProviderUsageWindow["kind"]>([
  "session",
  "weekly",
  "monthly",
  "other",
]);

export function isGeminiAcpCommand(commandPath: string | null | undefined): boolean {
  if (typeof commandPath !== "string") return false;
  const trimmed = commandPath.trim();
  if (trimmed.length === 0) return false;
  const base = trimmed.split(/[\\/]/).pop() ?? "";
  return base === "gemini-acp" || base === "gemini-acp.py";
}

export function defaultGeminiAppQuotaCachePath(homeDirectory: string): string {
  return NodePath.join(homeDirectory, ".local/share/gemini-acp/quota-cache.json");
}

export function defaultGeminiAppQuotaFetchPath(homeDirectory: string): string {
  return NodePath.join(homeDirectory, ".local/share/gemini-acp/fetch-quota.py");
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isValidIsoTimestamp = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0 && Number.isFinite(Date.parse(value));

const parseWindow = (entry: unknown): ServerProviderUsageWindow | null => {
  if (!isRecord(entry)) return null;
  const id = typeof entry.id === "string" ? entry.id.trim() : "";
  const label = typeof entry.label === "string" ? entry.label.trim() : "";
  const kind = entry.kind;
  const usedPercent = entry.usedPercent;
  if (
    id.length === 0 ||
    label.length === 0 ||
    typeof kind !== "string" ||
    !WINDOW_KINDS.has(kind as ServerProviderUsageWindow["kind"]) ||
    typeof usedPercent !== "number" ||
    !Number.isFinite(usedPercent)
  ) {
    return null;
  }

  const normalized: {
    id: string;
    kind: ServerProviderUsageWindow["kind"];
    label: string;
    usedPercent: number;
    resetsAt?: string;
    remaining?: number;
    remainingUnit?: string;
    total?: number;
  } = {
    id,
    kind: kind as ServerProviderUsageWindow["kind"],
    label,
    usedPercent: Math.round(Math.max(0, Math.min(100, usedPercent)) * 10) / 10,
  };

  if (isValidIsoTimestamp(entry.resetsAt)) {
    normalized.resetsAt = entry.resetsAt;
  }
  if (
    typeof entry.remaining === "number" &&
    Number.isFinite(entry.remaining) &&
    entry.remaining >= 0 &&
    typeof entry.remainingUnit === "string" &&
    entry.remainingUnit.trim().length > 0
  ) {
    normalized.remaining = entry.remaining;
    normalized.remainingUnit = entry.remainingUnit.trim();
  }
  if (typeof entry.total === "number" && Number.isFinite(entry.total) && entry.total > 0) {
    normalized.total = entry.total;
  }
  return normalized;
};

export function parseGeminiAppQuotaCache(
  document: unknown,
  fallbackCheckedAt: string,
): ServerProviderUsageLimits | null {
  if (!isRecord(document) || !Array.isArray(document.windows)) return null;
  const windows: ServerProviderUsageWindow[] = [];
  for (const entry of document.windows) {
    const window = parseWindow(entry);
    if (window !== null) windows.push(window);
  }
  if (windows.length === 0) return null;
  const checkedAt = isValidIsoTimestamp(document.checkedAt)
    ? document.checkedAt
    : fallbackCheckedAt;
  return { checkedAt, windows } satisfies ServerProviderUsageLimits;
}

export const refreshGeminiAppQuotaCache = Effect.fn("GeminiAppQuota.refreshGeminiAppQuotaCache")(
  function* (fetchCommandPath: string, timeoutMs = DEFAULT_REFRESH_TIMEOUT_MS) {
    return yield* Effect.promise(
      () =>
        new Promise<{ readonly ok: boolean; readonly detail?: string }>((resolve) => {
          NodeChildProcess.execFile(
            fetchCommandPath,
            [],
            { timeout: timeoutMs },
            (error, stdout, stderr) => {
              if (error === null) {
                resolve({ ok: true });
                return;
              }
              const detail =
                stderr.trim() || stdout.trim() || error.message || "refresh script failed";
              resolve({ ok: false, detail });
            },
          );
        }),
    );
  },
);
