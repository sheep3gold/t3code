// @effect-diagnostics nodeBuiltinImport:off globalDate:off -- builds billing request headers with a stable device fingerprint, mirroring workbuddy2api-hub.
/**
 * CodeBuddy (International / WorkBuddy) ACP command detection and billing
 * request construction for the quota probe.
 * @module fork/usage/codebuddyQuota
 */
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";

export const CODEBUDDY_RESOURCE_HOST = "www.workbuddy.ai";
export const CODEBUDDY_RESOURCE_PATH = "/v2/billing/meter/get-user-resource";
const CODEBUDDY_ORIGIN = "https://www.workbuddy.ai";
const CODEBUDDY_PRODUCT_CODE = "p_tcaca";
const CODEBUDDY_PACKAGE_END = "2036-01-01 00:00:00";
const TIME_ZONE = "Asia/Shanghai";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function isCodebuddyAcpCommand(commandPath: string | null | undefined): boolean {
  if (typeof commandPath !== "string") return false;
  const trimmed = commandPath.trim();
  if (trimmed.length === 0) return false;
  const base = trimmed.split(/[\\/]/).pop() ?? "";
  return (
    base === "codebuddy-acp" ||
    base === "codebuddy-acp-server" ||
    base === "codebuddy-acp.sh" ||
    base === "codebuddy-acp.mjs"
  );
}

export function defaultCodebuddyHome(homeDirectory: string): string {
  return NodePath.join(homeDirectory, ".codebuddy");
}

/** The billing API keys a token to its account through the JWT `sub` claim. */
const parseCodebuddyUid = (token: string): string | null => {
  const parts = token.trim().split(".");
  if (parts.length < 2) return null;
  try {
    const payload: unknown = JSON.parse(Buffer.from(parts[1] ?? "", "base64url").toString("utf8"));
    if (!isRecord(payload)) return null;
    const sub = payload.sub;
    return typeof sub === "string" && sub.trim().length > 0 ? sub.trim() : null;
  } catch {
    return null;
  }
};

/** Stable 36-char device/session id derived from the account uid (workbuddy2api-hub wb_fingerprint). */
const deriveCodebuddyDeviceId = (uid: string | null, salt: string): string => {
  return NodeCrypto.createHash("md5")
    .update(`${salt}:${uid ?? "anonymous"}`, "utf8")
    .digest("hex")
    .slice(0, 36);
};

const codebuddyShanghaiDateTime = (nowMs: number): string => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(nowMs));
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((entry) => entry.type === type)?.value ?? "00";
  return `${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")}:${part("second")}`;
};

/**
 * Billing headers and body for `get-user-resource`. Authorization and Accept
 * are supplied by `getJsonViaProxy`; the billing endpoint rejects the chat
 * identity headers, so these mirror `wb_accounts.headers(purpose="billing")`.
 */
export function buildCodebuddyResourceRequest(
  token: string,
  nowMs: number,
): { readonly headers: Readonly<Record<string, string>>; readonly body: string } {
  const uid = parseCodebuddyUid(token);
  const requestId = `${deriveCodebuddyDeviceId(uid, "req")}-${String(nowMs % 1_000_000).padStart(6, "0")}`;
  const headers: Record<string, string> = {
    "X-Requested-With": "XMLHttpRequest",
    "User-Agent": "WorkBuddy/5.5.2",
    Origin: CODEBUDDY_ORIGIN,
    Referer: `${CODEBUDDY_ORIGIN}/`,
    "X-User-Id": uid ?? "",
    "X-Domain": CODEBUDDY_RESOURCE_HOST,
    "X-CodeBuddy-Request": "1",
    "Accept-Language": "en-US",
    "X-Request-ID": requestId,
    "X-Machine-ID": deriveCodebuddyDeviceId(uid, "machine"),
    "X-Session-ID": deriveCodebuddyDeviceId(uid, "session"),
    "X-No-Enterprise-Id": "1",
  };
  const body = JSON.stringify({
    PageNumber: 1,
    PageSize: 100,
    ProductCode: CODEBUDDY_PRODUCT_CODE,
    Status: [0, 3],
    PackageEndTimeRangeBegin: codebuddyShanghaiDateTime(nowMs),
    PackageEndTimeRangeEnd: CODEBUDDY_PACKAGE_END,
  });
  return { headers, body };
}

const finiteNumber = (value: unknown): number | null => {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
};

/** `DeductionEndTime` is epoch ms; `CycleEndTime` is Shanghai wall time (UTC+8, no DST). */
const codebuddyResetIso = (pack: Readonly<Record<string, unknown>>): string | undefined => {
  const endMs = finiteNumber(pack.DeductionEndTime);
  if (endMs !== null && endMs > 1e11) return new Date(endMs).toISOString();
  if (typeof pack.CycleEndTime === "string") {
    const parsed = Date.parse(`${pack.CycleEndTime.trim().replace(" ", "T")}+08:00`);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return undefined;
};

const resourcesUnavailable = (checkedAt: string, message: string): ServerProviderUsageLimits => ({
  checkedAt,
  windows: [],
  unavailable: { reason: "probeFailed", message: message.slice(0, 200) as never },
});

/**
 * Turns `get-user-resource` packages into one window per pack. Same balance
 * arithmetic as workbuddy2api-hub's `fetch_credits`, preferring the precise
 * decimal fields the API also returns (the integer ones round 10.39 to 10).
 */
export function codebuddyResourcesToLimits(
  document: unknown,
  checkedAt: string,
): ServerProviderUsageLimits {
  if (!isRecord(document)) return resourcesUnavailable(checkedAt, "CodeBuddy 账单接口返回格式无效");
  const code = finiteNumber(document.code);
  if (code !== 0) {
    const msg =
      typeof document.msg === "string" && document.msg.trim().length > 0
        ? `：${document.msg.trim()}`
        : "";
    return resourcesUnavailable(
      checkedAt,
      `CodeBuddy 账单接口返回 code ${String(document.code ?? "未知")}${msg}`,
    );
  }
  const data = isRecord(document.data) ? document.data : null;
  const response = isRecord(data?.Response) ? data.Response : null;
  const payload = isRecord(response?.Data) ? response.Data : null;
  const accounts = payload?.Accounts;
  if (!Array.isArray(accounts)) {
    return resourcesUnavailable(checkedAt, "CodeBuddy 账单接口没有返回资源包");
  }

  const windows: ServerProviderUsageWindow[] = [];
  for (const [index, raw] of accounts.entries()) {
    if (!isRecord(raw)) continue;
    const cycleSize = finiteNumber(raw.CycleCapacitySize) ?? 0;
    let size: number;
    let remaining: number;
    if (cycleSize > 0) {
      const cycleRemain = finiteNumber(raw.CycleCapacityRemain) ?? 0;
      const cycleUsed = finiteNumber(raw.CycleCapacityUsed) ?? 0;
      let used = Math.max(0, cycleSize - cycleRemain);
      let remain = cycleRemain;
      if (cycleUsed > used) {
        used = cycleUsed;
        remain = Math.max(0, cycleSize - used);
      }
      const preciseSize = finiteNumber(raw.CycleCapacitySizePrecise);
      const preciseRemain = finiteNumber(raw.CycleCapacityRemainPrecise);
      if (preciseSize !== null && preciseSize > 0 && preciseRemain !== null) {
        size = preciseSize;
        remaining = preciseRemain;
      } else {
        size = cycleSize;
        remaining = remain;
      }
    } else {
      const capSize = finiteNumber(raw.CapacitySize) ?? 0;
      const capRemain = finiteNumber(raw.CapacityRemain) ?? 0;
      const preciseSize = finiteNumber(raw.CapacitySizePrecise);
      const preciseRemain = finiteNumber(raw.CapacityRemainPrecise);
      if (preciseSize !== null && preciseSize > 0 && preciseRemain !== null) {
        size = preciseSize;
        remaining = preciseRemain;
      } else {
        size = capSize;
        remaining = Math.min(capRemain, capSize);
      }
    }
    if (!(size > 0)) continue;
    remaining = Math.min(size, Math.max(0, remaining));
    const name =
      typeof raw.PackageName === "string" && raw.PackageName.trim().length > 0
        ? raw.PackageName.trim()
        : "CodeBuddy 资源包";
    const resetsAt = codebuddyResetIso(raw);
    windows.push({
      id: `pack_${index}`,
      kind: "other",
      label: name,
      usedPercent:
        Math.round(Math.min(100, Math.max(0, ((size - remaining) / size) * 100)) * 10) / 10,
      remaining: Math.round(remaining * 100) / 100,
      remainingUnit: "积分",
      total: Math.round(size * 100) / 100,
      ...(resetsAt === undefined ? {} : { resetsAt }),
    });
  }
  return windows.length === 0
    ? resourcesUnavailable(checkedAt, "CodeBuddy 没有可用的资源包")
    : { checkedAt, windows };
}
