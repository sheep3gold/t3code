// @effect-diagnostics effectFnOpportunity:off preferSchemaTaggedError:off processEnvInEffect:off -- fork code predates these upstream style rules.
/**
 * usageQuotaProbe: per-request, short-cached quota reads for the provider
 * usage summary endpoint, each probe reading state the provider CLIs and
 * hubs already hold locally. Failures degrade to a `probeFailed` row.
 *
 * @module fork/usage/usageQuotaProbe
 */
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerSettings } from "@t3tools/contracts/settings";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";
import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
// @effect-diagnostics nodeBuiltinImport:off - the Antigravity profile hash is a pure sync helper, mirroring upstream's Effect-based resolver.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import { makeFactoryApiKeyResolver } from "./factoryApiKey.ts";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";
import * as AntigravityInstallation from "../../provider/AntigravityInstallation.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  type AntigravityCliRenewalError,
  readAntigravityCliToken,
  renewAntigravityCliToken,
} from "./antigravityCredentials.ts";
import { ensureGrokQuotaCredential } from "./grokCredentials.ts";
import {
  defaultGeminiAppQuotaCachePath,
  defaultGeminiAppQuotaFetchPath,
  isGeminiAcpCommand,
  parseGeminiAppQuotaCache,
  refreshGeminiAppQuotaCache,
} from "./geminiAppQuota.ts";
import {
  ZCODE_QUOTA_PATH,
  defaultZcodeHome,
  isZcodeAcpCommand,
  isZcodeQuotaAuthRejection,
  readZcodeQuotaCandidates,
} from "./zcodeQuota.ts";
import { ensureKiroOauthToken } from "./kiroCredentials.ts";
import {
  CODEBUDDY_RESOURCE_HOST,
  CODEBUDDY_RESOURCE_PATH,
  buildCodebuddyResourceRequest,
  codebuddyResourcesToLimits,
  isCodebuddyAcpCommand,
} from "./codebuddyQuota.ts";

/** Instances refresh at most this often; the page polls every 30s, and
 * Anthropic's OAuth usage endpoint answers bursts with 429s. */
const CACHE_TTL_MS = 5 * 60 * 1000;
/** A transport failure never reached the provider, so it says nothing about
 * the quota and the next read may retry soon; an HTTP answer keeps the full TTL. */
const TRANSIENT_FAILURE_TTL_MS = 45 * 1000;
/** A manual refresh bypasses the TTL but not a read this recent, so a
 * double-click (or several tabs) cannot hammer rate-limited upstreams. */
const REFRESH_FLOOR_MS = 5 * 1000;
const PROBE_TIMEOUT = "10 seconds";
/** The CONNECT exit is local, so its reply only waits on the node dial. */
const EGRESS_CONNECT_TIMEOUT_MS = 10_000;
/** TLS through the exit took up to 8.6s in production, so the handshake and
 * the response each get their own idle window instead of sharing one 10s timer. */
const EGRESS_HANDSHAKE_TIMEOUT_MS = 15_000;
const EGRESS_READ_TIMEOUT_MS = 15_000;
/** nginx in front of the summary route gives up at 30s; answer before that. */
const EGRESS_BUDGET = "25 seconds";

const CLAUDE_SETTINGS_FILE = "settings.json";
const CLAUDE_CREDENTIALS_FILE = ".credentials.json";
const WORKBUDDY_ACCOUNTS_DIR = "/home/ubuntu/.workbuddy2api-hub/accounts";
const KIMI_CLI_CREDENTIALS_FILE = "credentials/kimi-code.json";
/** Credits older than this are labelled stale rather than silently served. */
const WORKBUDDY_CREDITS_STALE_MS = 24 * 60 * 60 * 1000;
const GLM_QUOTA_URL = "https://open.bigmodel.cn/api/monitor/usage/quota/limit";
const GLM_CODING_USAGE_URL = "http://glmuse.mlik.top/api/usage-by-key";
const KIMI_BALANCE_URL = "https://api.moonshot.cn/v1/users/me/balance";
const KIMI_CODE_HOST = "api.kimi.com";
const KIMI_CODE_USAGES_URL = "https://api.kimi.com/coding/v1/usages";
const DEEPSEEK_BALANCE_URL = "https://api.deepseek.com/user/balance";
const MINIMAX_REMAINS_URL = "https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains";
const MINIMAX_CONFIG_FILE = "config.yaml";
const ANTHROPIC_OAUTH_USAGE_PATH = "/api/oauth/usage";
/** Local mihomo CONNECT exit every provider instance rides; `HttpClient` has no proxy support.
 * Tests retarget it at a fake exit. */
export const egressProxy: { host: string; port: number } = { host: "127.0.0.1", port: 7890 };

export class UsageQuotaProbeError extends Data.TaggedError("UsageQuotaProbeError")<{
  readonly probe: string;
  readonly detail: string;
  readonly cause?: unknown;
  /** True when no answer arrived at all (timeout, broken connection). */
  readonly transient?: boolean;
}> {}

/** A timeout or transport failure means the upstream never answered; a
 * status code is an answer, even a 429. */
const isTransientCause = (cause: unknown): boolean => {
  if (typeof cause !== "object" || cause === null) return false;
  const { _tag, reason } = cause as { _tag?: unknown; reason?: unknown };
  if (_tag === "TransportError" || _tag === "TimeoutError") return true;
  // HttpClientError carries the real kind in `reason`.
  return _tag === "HttpClientError" && isTransientCause(reason);
};

const probeError = (probe: string) => (cause: unknown) =>
  new UsageQuotaProbeError({
    probe,
    detail: cause instanceof Error ? cause.message : String(cause),
    cause,
    transient: isTransientCause(cause),
  });

const encodeJsonBody = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Unknown as unknown as Schema.Codec<unknown>),
);
const decodeJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Unknown as unknown as Schema.Codec<unknown>),
);

/* Small helpers                                                        */

const getJson = (
  client: HttpClient.HttpClient,
  probe: string,
  request: HttpClientRequest.HttpClientRequest,
) =>
  client.execute(request).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.text),
    Effect.flatMap(decodeJson),
    Effect.timeout(PROBE_TIMEOUT),
    Effect.mapError(probeError(probe)),
  );

/** Reads one HTTPS JSON document through the local egress CONNECT proxy. */
const getJsonViaProxy = (
  probe: string,
  hostname: string,
  path: string,
  accessToken: string,
  headers: Readonly<Record<string, string>> = {},
  post?: { readonly contentType: string; readonly body: string },
): Effect.Effect<unknown, UsageQuotaProbeError> =>
  Effect.tryPromise({
    try: (signal) =>
      new Promise<unknown>((resolve, reject) => {
        const sockets: NodeNet.Socket[] = [];
        let settled = false;
        const fail = (detail: string, transient = true) => {
          if (settled) return;
          settled = true;
          for (const socket of sockets) socket.destroy();
          reject(
            transient
              ? new UsageQuotaProbeError({ probe, detail, transient })
              : new UsageQuotaProbeError({ probe, detail }),
          );
        };
        const succeed = (document: unknown) => {
          if (settled) return;
          settled = true;
          resolve(document);
        };
        signal.addEventListener("abort", () => fail(`${probe} egress request was cancelled`));
        const proxySocket = NodeNet.connect(egressProxy.port, egressProxy.host);
        sockets.push(proxySocket);
        proxySocket.setTimeout(EGRESS_CONNECT_TIMEOUT_MS, () => {
          fail("egress proxy connect timed out");
        });
        proxySocket.once("error", () =>
          fail(`egress proxy (${egressProxy.host}:${egressProxy.port}) is not reachable`),
        );
        proxySocket.once("connect", () => {
          proxySocket.write(
            `CONNECT ${hostname}:443 HTTP/1.1\r\nHost: ${hostname}:443\r\n` +
              `User-Agent: Node\r\n\r\n`,
          );
          let handshake = "";
          const onHandshakeData = (chunk: Buffer) => {
            handshake += chunk.toString("latin1");
            const headerEnd = handshake.indexOf("\r\n\r\n");
            if (headerEnd === -1) return;
            proxySocket.off("data", onHandshakeData);
            proxySocket.setTimeout(0);
            const statusLine = handshake.slice(0, handshake.indexOf("\r\n"));
            if (!/^HTTP\/1\.[01] 200/.test(statusLine)) {
              fail(`egress proxy CONNECT failed: ${statusLine}`);
              return;
            }
            const tlsSocket = NodeTls.connect({
              socket: proxySocket,
              servername: hostname,
              ALPNProtocols: ["http/1.1"],
            });
            sockets.push(tlsSocket);
            tlsSocket.setTimeout(EGRESS_HANDSHAKE_TIMEOUT_MS, () => {
              fail(`${probe} TLS handshake through the egress proxy timed out`);
            });
            let raw = "";
            let secure = false;
            // Listened from creation, not after the handshake: the exit closes the tunnel
            // at once when its node drops, and an unlistened socket `error` kills the process.
            tlsSocket.on("error", () => {
              if (!secure) {
                fail(`${probe} TLS connection through the egress proxy was reset`);
                return;
              }
              // A socket error after the headers is a connection cut mid-body:
              // transient, like the empty case, unless the body turns out complete.
              const bodyStart = raw.indexOf("\r\n\r\n");
              if (bodyStart === -1) {
                fail(`${probe} response was empty`);
                return;
              }
              try {
                succeed(parseResponseBody(raw, bodyStart));
              } catch {
                fail(`${probe} response was cut off`);
              }
            });
            tlsSocket.once("secureConnect", () => {
              secure = true;
              tlsSocket.setTimeout(EGRESS_READ_TIMEOUT_MS, () => {
                fail(`${probe} response read through the egress proxy timed out`);
              });
              tlsSocket.write(
                `${post === undefined ? "GET" : "POST"} ${path} HTTP/1.1\r\n` +
                  `Host: ${hostname}\r\n` +
                  (accessToken.length > 0 ? `Authorization: Bearer ${accessToken}\r\n` : "") +
                  `Accept: application/json\r\n` +
                  Object.entries(headers)
                    .map(([name, value]) => `${name}: ${value}\r\n`)
                    .join("") +
                  (post === undefined
                    ? ""
                    : `Content-Type: ${post.contentType}\r\n` +
                      `Content-Length: ${Buffer.byteLength(post.body)}\r\n`) +
                  `Connection: close\r\n\r\n` +
                  (post?.body ?? ""),
              );
              tlsSocket.on("data", (chunk: Buffer) => {
                raw += chunk.toString("latin1");
              });
              tlsSocket.once("close", () => {
                const bodyStart = raw.indexOf("\r\n\r\n");
                const statusLine = raw.slice(0, raw.indexOf("\r\n"));
                if (bodyStart === -1) {
                  fail(`${probe} response was empty`);
                  return;
                }
                if (!/^HTTP\/1\.[01] 200/.test(statusLine)) {
                  fail(`${probe} returned ${statusLine}`, false);
                  return;
                }
                try {
                  succeed(parseResponseBody(raw, bodyStart));
                } catch {
                  fail(`${probe} response was not JSON`, false);
                }
              });
            });
          };
          proxySocket.on("data", onHandshakeData);
        });
      }),
    catch: (cause) => (cause instanceof UsageQuotaProbeError ? cause : probeError(probe)(cause)),
  }).pipe(
    Effect.timeout(EGRESS_BUDGET),
    Effect.catchTags({
      TimeoutError: () =>
        Effect.fail(
          new UsageQuotaProbeError({
            probe,
            detail: `${probe} request through the egress proxy exceeded ${EGRESS_BUDGET}`,
            transient: true,
          }),
        ),
    }),
  );

/** Decodes the JSON body of a raw HTTP/1.1 response, joining chunked bodies. */
const parseResponseBody = (raw: string, bodyStart: number): unknown => {
  let body = raw.slice(bodyStart + 4);
  if (/transfer-encoding:\s*chunked/i.test(raw.slice(0, bodyStart))) {
    body = body
      .split("\r\n")
      .filter((line) => !/^[0-9a-fA-F]+$/.test(line) && line.length > 0)
      .join("");
  }
  return JSON.parse(body) as unknown;
};

const windowUnavailable = (checkedAt: string, message: string): ServerProviderUsageLimits => ({
  checkedAt,
  windows: [],
  unavailable: { reason: "probeFailed", message: message.slice(0, 200) as never },
});

const isoFromEpochMs = (epochMs: number): string =>
  DateTime.formatIso(DateTime.makeUnsafe(epochMs));

/* Claude OAuth (Pro/Max subscription, `claude /usage`)                 */

interface ClaudeOauthUsageWindow {
  readonly utilization?: number | null;
  readonly resets_at?: string | null;
}

const CLAUDE_WINDOW_LABELS: ReadonlyArray<{
  readonly key: string;
  readonly id: string;
  readonly kind: ServerProviderUsageWindow["kind"];
  readonly label: string;
}> = [
  { key: "five_hour", id: "five_hour", kind: "session", label: "5 小时窗口" },
  { key: "seven_day", id: "seven_day", kind: "weekly", label: "7 天窗口" },
  { key: "seven_day_opus", id: "seven_day_opus", kind: "weekly", label: "7 天（Opus）" },
  { key: "seven_day_sonnet", id: "seven_day_sonnet", kind: "weekly", label: "7 天（Sonnet）" },
];

const claudeOauthProbe = Effect.fn("UsageQuotaProbe.claudeOauthProbe")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  home: string,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const credentialsText = yield* fileSystem
    .readFileString(path.join(home, CLAUDE_CREDENTIALS_FILE))
    .pipe(Effect.mapError(probeError("claudeOAuth")));
  const credentials = yield* decodeJson(credentialsText).pipe(
    Effect.mapError(probeError("claudeOAuth")),
  );
  const accessToken =
    typeof credentials === "object" && credentials !== null
      ? ((credentials as { claudeAiOauth?: { accessToken?: unknown } }).claudeAiOauth
          ?.accessToken ?? null)
      : null;
  if (typeof accessToken !== "string" || accessToken.length === 0) {
    return windowUnavailable(checkedAt, "OAuth 凭证为空，需要重新 claude auth login");
  }

  // Geo-restricted account: no direct-egress fallback when the proxy is down.
  const document = yield* getJsonViaProxy(
    "claudeOAuth",
    "api.anthropic.com",
    ANTHROPIC_OAUTH_USAGE_PATH,
    accessToken,
    { "anthropic-beta": "oauth-2025-04-20", "User-Agent": "claude-cli/2.0.37 (external, cli)" },
  );

  const windows: ServerProviderUsageWindow[] = [];
  if (typeof document === "object" && document !== null) {
    const usage = document as Record<string, ClaudeOauthUsageWindow | null | undefined>;
    for (const spec of CLAUDE_WINDOW_LABELS) {
      const window = usage[spec.key];
      if (window == null || typeof window.utilization !== "number") continue;
      windows.push({
        id: spec.id,
        kind: spec.kind,
        label: spec.label,
        usedPercent: Math.max(0, Math.min(100, window.utilization)),
        ...(typeof window.resets_at === "string" ? { resetsAt: window.resets_at } : {}),
      });
    }
  }
  if (windows.length === 0) return windowUnavailable(checkedAt, "Anthropic 未返回用量窗口");
  return { checkedAt, windows } satisfies ServerProviderUsageLimits;
});

/* WorkBuddy hub (wb_proxy points pool)                                 */

const workbuddyProbe = Effect.fn("UsageQuotaProbe.workbuddyProbe")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const entries = yield* fileSystem
    .readDirectory(WORKBUDDY_ACCOUNTS_DIR)
    .pipe(Effect.mapError(probeError("workbuddy")));
  const nowMs = yield* DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));

  let remaining = 0;
  let reported = 0;
  let stale = 0;
  for (const entry of entries) {
    if (!entry.endsWith(".json") || entry === "settings.json" || entry === "active_realm.json")
      continue;
    const text = yield* fileSystem
      .readFileString(path.join(WORKBUDDY_ACCOUNTS_DIR, entry))
      .pipe(Effect.orElseSucceed(() => ""));
    if (text.length === 0) continue;
    const document = yield* decodeJson(text).pipe(Effect.orElseSucceed(() => null));
    if (typeof document !== "object" || document === null) continue;
    const credits = (document as { credits?: { remain?: unknown; updated_at?: unknown } }).credits;
    const remain = credits?.remain;
    if (typeof remain !== "number") continue;
    remaining += remain;
    reported += 1;
    if (
      typeof credits?.updated_at !== "number" ||
      nowMs - credits.updated_at * 1000 > WORKBUDDY_CREDITS_STALE_MS
    ) {
      stale += 1;
    }
  }
  if (reported === 0) return windowUnavailable(checkedAt, "wb_proxy 账号目录没有积分缓存");

  return {
    checkedAt,
    windows: [
      {
        id: "points_pool",
        kind: "monthly",
        label:
          stale > 0
            ? `剩余积分（${reported} 账号，${stale} 个缓存超 24h）`
            : `剩余积分（${reported} 账号）`,
        usedPercent: 0,
        remaining: Math.round(remaining),
        remainingUnit: "积分",
      },
    ],
  } satisfies ServerProviderUsageLimits;
});

/* Etcd-held keys (Kimi, Factory)                                       */

/** Current value of an etcd-held key, falling back to `fallback` when etcd
 * is unreachable or holds nothing. Reuses the Droid provider's resolver so
 * the bootstrap credential and caching behave identically. */
const resolveEtcdKey = (etcdKey: string | undefined, fallback: string | undefined) =>
  makeFactoryApiKeyResolver({
    etcdKey,
    baseEnvironment: fallback ? { FACTORY_API_KEY: fallback } : {},
  }).environment.pipe(Effect.map((environment) => environment.FACTORY_API_KEY?.trim() ?? ""));

/** Key for a Claude-home provider (Kimi, DeepSeek): the etcd path named by
 * `apiKeyHelper` (`<script> <etcd-key-path>`), else a static env token. */
const readClaudeHomeApiKey = Effect.fn("UsageQuotaProbe.readClaudeHomeApiKey")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  home: string,
  probe: string,
) {
  const settingsText = yield* fileSystem
    .readFileString(path.join(home, CLAUDE_SETTINGS_FILE))
    .pipe(Effect.mapError(probeError(probe)));
  const settings = yield* decodeJson(settingsText).pipe(Effect.mapError(probeError(probe)));
  const record =
    typeof settings === "object" && settings !== null
      ? (settings as { apiKeyHelper?: unknown; env?: Record<string, unknown> })
      : {};
  const helperArg =
    typeof record.apiKeyHelper === "string"
      ? record.apiKeyHelper
          .trim()
          .split(/\s+/)
          .findLast((part) => part.startsWith("/"))
      : undefined;
  const staticKey =
    typeof record.env?.ANTHROPIC_AUTH_TOKEN === "string"
      ? record.env.ANTHROPIC_AUTH_TOKEN
      : typeof record.env?.ANTHROPIC_API_KEY === "string"
        ? record.env.ANTHROPIC_API_KEY
        : undefined;
  return yield* resolveEtcdKey(
    helperArg !== undefined && helperArg.includes("appkey") ? helperArg : undefined,
    staticKey,
  );
});

/** The native token expires after 900 seconds; the Claude-home key survives idle periods. */
const readKimiCliOAuthToken = Effect.fn("UsageQuotaProbe.readKimiCliOAuthToken")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  homeDirectory: string,
) {
  const nowMs = yield* DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));
  const candidatePaths = [
    path.join(homeDirectory, ".kimi-code", KIMI_CLI_CREDENTIALS_FILE),
    path.join(homeDirectory, ".kimi", KIMI_CLI_CREDENTIALS_FILE),
  ];
  for (const credentialsPath of candidatePaths) {
    const credentialsText = yield* fileSystem
      .readFileString(credentialsPath)
      .pipe(Effect.orElseSucceed(() => ""));
    if (credentialsText.length === 0) continue;
    const credentials = yield* decodeJson(credentialsText).pipe(Effect.orElseSucceed(() => null));
    if (typeof credentials !== "object" || credentials === null) continue;
    const record = credentials as Record<string, unknown>;
    const accessToken = record.access_token;
    const expiresAt = record.expires_at;
    if (typeof accessToken !== "string" || accessToken.length === 0) continue;
    if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) continue;
    if (expiresAt * 1000 <= nowMs + 30_000) continue;
    return accessToken;
  }
  return "";
});

/* GLM (Zhipu BigModel anthropic-compatible subscription)              */

interface GlmLimit {
  readonly type?: string;
  readonly unit?: number;
  readonly number?: number;
  readonly percentage?: number;
  readonly nextResetTime?: number;
  readonly usage?: number;
  readonly currentValue?: number;
}

// `unit` is the window's time unit and `number` its length: unit 3 + number 5
// is the rolling 5-hour token window, unit 6 the week, TIME_LIMIT unit 5 the
// monthly MCP call allowance.
const glmLimitWindows = (limits: ReadonlyArray<GlmLimit>): ServerProviderUsageWindow[] => {
  const windows: ServerProviderUsageWindow[] = [];
  for (const limit of limits) {
    if (typeof limit.percentage !== "number") continue;
    const base = {
      usedPercent: Math.max(0, Math.min(100, limit.percentage)),
      ...(typeof limit.nextResetTime === "number"
        ? { resetsAt: isoFromEpochMs(limit.nextResetTime) }
        : {}),
    } as const;
    if (limit.type === "TIME_LIMIT") {
      windows.push({
        id: "mcp_calls",
        kind: "monthly",
        label:
          typeof limit.currentValue === "number" && typeof limit.usage === "number"
            ? `MCP 调用（${limit.currentValue}/${limit.usage} 次）`
            : "MCP 调用额度",
        ...base,
      });
    } else if (limit.unit === 3) {
      windows.push({
        id: "five_hour",
        kind: "session",
        label: `${limit.number ?? 5} 小时窗口`,
        windowDurationMins: (limit.number ?? 5) * 60,
        ...base,
      });
    } else if (limit.unit === 6) {
      windows.push({
        id: "weekly_tokens",
        kind: "weekly",
        label: "周 token 配额",
        windowDurationMins: 7 * 24 * 60,
        ...base,
      });
    } else {
      windows.push({
        id: `unit_${limit.unit ?? "other"}`,
        kind: "other",
        label: `配额窗口（unit ${limit.unit ?? "?"}）`,
        ...base,
      });
    }
  }
  return windows;
};

const glmLaneWindows = Effect.fn("UsageQuotaProbe.glmLaneWindows")(function* (
  client: HttpClient.HttpClient,
  token: string,
) {
  const document = yield* getJson(
    client,
    "glm",
    HttpClientRequest.get(GLM_QUOTA_URL).pipe(
      HttpClientRequest.setHeader("Authorization", token),
      HttpClientRequest.acceptJson,
    ),
  );
  return glmLimitWindows(
    typeof document === "object" && document !== null
      ? ((document as { data?: { limits?: GlmLimit[] } }).data?.limits ?? [])
      : [],
  );
});

const glmProbe = Effect.fn("UsageQuotaProbe.glmProbe")(function* (
  client: HttpClient.HttpClient,
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  home: string,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const token = yield* readClaudeHomeApiKey(fileSystem, path, home, "glm");
  if (token.length === 0) {
    return windowUnavailable(checkedAt, "glm 缺少可用的 API key");
  }
  const windows = yield* glmLaneWindows(client, token);
  if (windows.length === 0) return windowUnavailable(checkedAt, "GLM 配额接口未返回窗口");
  return { checkedAt, windows } satisfies ServerProviderUsageLimits;
});

/* GLM Coding Plan: the glmuse member dashboard is the source of record (plan
 * allowance and expiry exist nowhere in Zhipu's API); Zhipu's lane endpoint is
 * only a fallback. glmuse indexes keys by their 28-char prefix, so the full key
 * never leaves this machine. */

interface GlmCodingPlanDoc {
  readonly success?: boolean;
  readonly data?: {
    readonly usageLimit?: unknown;
    readonly usageCount?: unknown;
    readonly totalUsageCount?: unknown;
    readonly settleUsageCount?: unknown;
    readonly settleMonthCount?: unknown;
    readonly rate?: unknown;
    readonly expireAt?: unknown;
    readonly quotaData?: { readonly limits?: unknown };
  };
}

/** Tokens charged against the plan, as the dashboard computes them: the
 * settled (peak-weighted) count once a month has settled, else the raw
 * cumulative count times the key's rate. Its `remaining` field ignores
 * settlement and overstates what is left. */
const glmCodingUsedTokens = (data: NonNullable<GlmCodingPlanDoc["data"]>): number | null => {
  const settled = Number(data.settleUsageCount);
  if (
    Number(data.settleMonthCount) > 0 &&
    data.settleUsageCount != null &&
    Number.isFinite(settled)
  )
    return Math.round(settled);
  const raw = Number(
    Object.hasOwn(data, "totalUsageCount") ? data.totalUsageCount : data.usageCount,
  );
  if (data.totalUsageCount === null || !Number.isFinite(raw)) return null;
  const rate = Number(data.rate);
  return Math.round(raw * (Number.isFinite(rate) && rate > 0 ? rate : 1));
};

const glmCodingProbe = Effect.fn("UsageQuotaProbe.glmCodingProbe")(function* (
  client: HttpClient.HttpClient,
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  home: string,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const token = yield* readClaudeHomeApiKey(fileSystem, path, home, "glmCoding");
  if (token.length === 0) {
    return windowUnavailable(checkedAt, "glmCoding 缺少可用的 API key");
  }

  const plan = yield* getJson(
    client,
    "glmCoding",
    HttpClientRequest.post(GLM_CODING_USAGE_URL).pipe(
      HttpClientRequest.bodyJsonUnsafe({ apiKey: token.slice(0, 28) }),
      HttpClientRequest.acceptJson,
    ),
  ).pipe(
    Effect.map((document) => ({ tag: "ok" as const, document })),
    Effect.catch((error) => Effect.succeed({ tag: "fail" as const, detail: error.detail })),
  );
  const data = plan.tag === "ok" ? (plan.document as GlmCodingPlanDoc | null)?.data : undefined;
  const planLimits = data?.quotaData?.limits;
  const planLanes = Array.isArray(planLimits) ? glmLimitWindows(planLimits as GlmLimit[]) : [];
  const lanes =
    planLanes.length > 0
      ? { tag: "ok" as const, windows: planLanes }
      : yield* glmLaneWindows(client, token).pipe(
          Effect.map((windows) => ({ tag: "ok" as const, windows })),
          Effect.catch((error) => Effect.succeed({ tag: "fail" as const, detail: error.detail })),
        );

  const windows: ServerProviderUsageWindow[] = lanes.tag === "ok" ? [...lanes.windows] : [];
  if (data !== undefined) {
    const usageLimit = Number(data.usageLimit);
    const used = glmCodingUsedTokens(data);
    if (Number.isFinite(usageLimit) && usageLimit > 0 && used !== null) {
      const remaining = Math.max(0, usageLimit - used);
      // expireAt is UTC; the dashboard renders it in Beijing time (+8h, read as UTC parts).
      const expireMs = typeof data.expireAt === "string" ? Date.parse(data.expireAt) : NaN;
      const expireParts = Number.isFinite(expireMs)
        ? DateTime.toParts(DateTime.add(DateTime.makeUnsafe(expireMs), { hours: 8 }))
        : null;
      windows.push({
        id: "plan_allowance",
        kind: "monthly",
        label:
          expireParts !== null
            ? `总额度（${expireParts.month}月${expireParts.day}日 到期）`
            : "Coding Plan 总额度",
        usedPercent: Math.round(Math.max(0, Math.min(100, (used / usageLimit) * 100)) * 10) / 10,
        remaining: Math.round(remaining),
        remainingUnit: "tokens",
      });
    }
  }
  if (windows.length === 0) {
    const detail = [
      lanes.tag === "fail" ? `官方额度接口：${lanes.detail}` : null,
      plan.tag === "fail" ? `用量面板：${plan.detail}` : null,
    ]
      .filter((part): part is string => part !== null)
      .join("；");
    return windowUnavailable(checkedAt, detail.length > 0 ? detail : "GLM Coding 未返回额度窗口");
  }
  return { checkedAt, windows } satisfies ServerProviderUsageLimits;
});

/* Kimi (Moonshot prepaid balance, or the Kimi Code plan windows)       */

/** True when the Claude home routes to the Kimi Code plan rather than the
 * pay-as-you-go Moonshot platform; the two keys are not interchangeable. */
const usesKimiCodePlan = (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  home: string,
): Effect.Effect<boolean> =>
  fileSystem.readFileString(path.join(home, CLAUDE_SETTINGS_FILE)).pipe(
    Effect.flatMap(decodeJson),
    Effect.map((settings) => {
      const baseUrl =
        typeof settings === "object" && settings !== null
          ? (settings as { env?: { ANTHROPIC_BASE_URL?: unknown } }).env?.ANTHROPIC_BASE_URL
          : undefined;
      if (typeof baseUrl !== "string") return false;
      try {
        return new URL(baseUrl).hostname === KIMI_CODE_HOST;
      } catch {
        return false;
      }
    }),
    Effect.orElseSucceed(() => false),
  );

/** Known `usages` buckets; unknown ones still render under their raw key. */
const KIMI_CODE_BUCKETS: Record<
  string,
  { readonly label: string; readonly kind: ServerProviderUsageWindow["kind"] }
> = {
  limit_5h: { label: "5 小时窗口", kind: "session" },
  limit_month_total: { label: "本月总额度", kind: "monthly" },
  limit_month_code: { label: "本月 Code 额度", kind: "monthly" },
};

const kimiCodeProbe = Effect.fn("UsageQuotaProbe.kimiCodeProbe")(function* (
  client: HttpClient.HttpClient,
  key: string,
  checkedAt: string,
) {
  const document = yield* getJson(
    client,
    "kimi",
    HttpClientRequest.get(KIMI_CODE_USAGES_URL).pipe(
      HttpClientRequest.setHeader("Authorization", `Bearer ${key}`),
      HttpClientRequest.acceptJson,
    ),
  );
  const usages =
    typeof document === "object" && document !== null
      ? (document as { usages?: unknown }).usages
      : undefined;
  const windows: ServerProviderUsageWindow[] = [];
  if (typeof usages === "object" && usages !== null) {
    for (const [id, bucket] of Object.entries(usages)) {
      if (typeof bucket !== "object" || bucket === null) continue;
      const { used_ratio: ratio, reset_time: resetsAt } = bucket as {
        used_ratio?: unknown;
        reset_time?: unknown;
      };
      if (typeof ratio !== "number" || !Number.isFinite(ratio)) continue;
      const known = KIMI_CODE_BUCKETS[id];
      windows.push({
        id,
        kind: known?.kind ?? "other",
        label: known?.label ?? id,
        usedPercent: Math.round(Math.max(0, Math.min(100, ratio * 100)) * 10) / 10,
        ...(typeof resetsAt === "string" && resetsAt.length > 0 ? { resetsAt } : {}),
      });
    }
  }
  if (windows.length === 0) return windowUnavailable(checkedAt, "Kimi Code 未返回额度窗口");
  return { checkedAt, windows } satisfies ServerProviderUsageLimits;
});

const kimiProbe = Effect.fn("UsageQuotaProbe.kimiProbe")(function* (
  client: HttpClient.HttpClient,
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  home: string,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const key = yield* readClaudeHomeApiKey(fileSystem, path, home, "kimi");
  if (key.length === 0) return windowUnavailable(checkedAt, "kimi 缺少可用的 API key");
  if (yield* usesKimiCodePlan(fileSystem, path, home)) {
    return yield* kimiCodeProbe(client, key, checkedAt);
  }

  const document = yield* getJson(
    client,
    "kimi",
    HttpClientRequest.get(KIMI_BALANCE_URL).pipe(
      HttpClientRequest.setHeader("Authorization", `Bearer ${key}`),
      HttpClientRequest.acceptJson,
    ),
  );
  const data =
    typeof document === "object" && document !== null
      ? (
          document as {
            data?: {
              available_balance?: unknown;
              cash_balance?: unknown;
              voucher_balance?: unknown;
            };
          }
        ).data
      : undefined;
  const available = data?.available_balance;
  if (typeof available !== "number") return windowUnavailable(checkedAt, "Kimi 余额接口未返回余额");

  const parts: string[] = [];
  if (typeof data?.cash_balance === "number") parts.push(`现金 ${data.cash_balance.toFixed(2)}`);
  if (typeof data?.voucher_balance === "number") {
    parts.push(`代金券 ${data.voucher_balance.toFixed(2)}`);
  }
  return {
    checkedAt,
    windows: [
      {
        id: "balance",
        kind: "other",
        label: parts.length > 0 ? `账户余额（${parts.join(" + ")}）` : "账户余额",
        usedPercent: 0,
        remaining: Math.max(0, Math.round(available * 100) / 100),
        remainingUnit: "元",
      },
    ],
  } satisfies ServerProviderUsageLimits;
});

const kimiCliProbe = Effect.fn("UsageQuotaProbe.kimiCliProbe")(function* (
  client: HttpClient.HttpClient,
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  homeDirectory: string,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const nativeToken = yield* readKimiCliOAuthToken(fileSystem, path, homeDirectory);
  const fallbackHome = path.join(homeDirectory, ".claude-kimi");
  const fallbackKey = () =>
    readClaudeHomeApiKey(fileSystem, path, fallbackHome, "kimi").pipe(
      Effect.orElseSucceed(() => ""),
    );
  const key = nativeToken.length > 0 ? nativeToken : yield* fallbackKey();
  if (key.length === 0) return windowUnavailable(checkedAt, "kimi 缺少可用的 API key");
  const result = yield* kimiCodeProbe(client, key, checkedAt).pipe(
    Effect.catch((error) =>
      nativeToken.length === 0
        ? Effect.fail(error)
        : fallbackKey().pipe(
            Effect.flatMap((stableKey) =>
              stableKey.length > 0
                ? kimiCodeProbe(client, stableKey, checkedAt)
                : Effect.fail(error),
            ),
          ),
    ),
  );
  return result;
});

/* DeepSeek (prepaid balance)                                           */

interface DeepseekBalanceInfo {
  readonly currency?: string;
  readonly total_balance?: string;
  readonly granted_balance?: string;
  readonly topped_up_balance?: string;
}

const deepseekProbe = Effect.fn("UsageQuotaProbe.deepseekProbe")(function* (
  client: HttpClient.HttpClient,
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  home: string,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const key = yield* readClaudeHomeApiKey(fileSystem, path, home, "deepseek");
  if (key.length === 0) return windowUnavailable(checkedAt, "deepseek 缺少可用的 API key");

  const document = yield* getJson(
    client,
    "deepseek",
    HttpClientRequest.get(DEEPSEEK_BALANCE_URL).pipe(
      HttpClientRequest.setHeader("Authorization", `Bearer ${key}`),
      HttpClientRequest.acceptJson,
    ),
  );
  const body =
    typeof document === "object" && document !== null
      ? (document as { is_available?: unknown; balance_infos?: DeepseekBalanceInfo[] })
      : {};
  const infos = body.balance_infos ?? [];
  const info = infos.find((entry) => entry.currency === "CNY") ?? infos[0];
  const total = Number(info?.total_balance);
  if (info === undefined || !Number.isFinite(total)) {
    return windowUnavailable(checkedAt, "DeepSeek 余额接口未返回余额");
  }

  const parts: string[] = [];
  const toppedUp = Number(info.topped_up_balance);
  const granted = Number(info.granted_balance);
  if (Number.isFinite(toppedUp)) parts.push(`充值 ${toppedUp.toFixed(2)}`);
  if (Number.isFinite(granted) && granted > 0) parts.push(`赠送 ${granted.toFixed(2)}`);
  const unit = info.currency === "USD" ? "美元" : "元";
  const detail = parts.length > 0 ? `（${parts.join(" + ")}）` : "";
  return {
    checkedAt,
    windows: [
      {
        id: "balance",
        kind: "other",
        label: `账户余额${detail}${body.is_available === false ? "，余额不足" : ""}`,
        usedPercent: 0,
        remaining: Math.max(0, Math.round(total * 100) / 100),
        remainingUnit: unit,
      },
    ],
  } satisfies ServerProviderUsageLimits;
});

/* Factory (Droid subscription token allowance)                         */

interface FactoryBillingWindow {
  readonly usedPercent?: number;
  readonly windowEnd?: string | null;
  readonly secondsRemaining?: number | null;
}

interface FactoryBillingTier {
  readonly fiveHour?: FactoryBillingWindow;
  readonly weekly?: FactoryBillingWindow;
  readonly monthly?: FactoryBillingWindow;
}

const factoryProbe = Effect.fn("UsageQuotaProbe.factoryProbe")(function* (
  etcdKey: string | undefined,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const key = yield* resolveEtcdKey(etcdKey, process.env.FACTORY_API_KEY);
  if (key.length === 0) return windowUnavailable(checkedAt, "factory 缺少可用的 API key");

  const document = yield* getJsonViaProxy("factory", "api.factory.ai", "/api/billing/limits", key, {
    "User-Agent": "droid/0.233.0",
  });
  const limits =
    typeof document === "object" && document !== null
      ? (
          document as {
            limits?: { standard?: FactoryBillingTier; core?: FactoryBillingTier };
          }
        ).limits
      : undefined;

  const windows: ServerProviderUsageWindow[] = [];
  const tiers = [
    ["standard", "标准", limits?.standard],
    ["core", "Droid Core", limits?.core],
  ] as const;
  const windowDefs = [
    ["fiveHour", "5 小时", "session", 300] as const,
    ["weekly", "周", "weekly", 7 * 24 * 60] as const,
    ["monthly", "月", "monthly", 30 * 24 * 60] as const,
  ] as const;
  for (const [tierId, tierName, tier] of tiers) {
    if (tier === undefined) continue;
    for (const [winKey, winLabel, kind, durationMins] of windowDefs) {
      const win = tier[winKey];
      if (win === undefined || typeof win.usedPercent !== "number") continue;
      if (win.usedPercent === 0 && win.windowEnd == null) continue;
      windows.push({
        id: `${tierId}_${winKey}`,
        kind,
        label: `${tierName} ${winLabel}用量`,
        windowDurationMins: durationMins,
        usedPercent: Math.max(0, Math.min(100, win.usedPercent)),
        ...(typeof win.windowEnd === "string" ? { resetsAt: win.windowEnd } : {}),
      });
    }
  }
  if (windows.length === 0) return windowUnavailable(checkedAt, "Factory 用量接口未返回额度");
  return { checkedAt, windows } satisfies ServerProviderUsageLimits;
});

/* MiniMax (Token Plan windows, same endpoint `mcode` polls)            */

interface MinimaxModelRemain {
  readonly model_name?: string;
  readonly end_time?: number;
  readonly weekly_end_time?: number;
  readonly current_interval_status?: number;
  readonly current_interval_remaining_percent?: number;
  readonly current_weekly_status?: number;
  readonly current_weekly_remaining_percent?: number;
}

/** `minimax_api.apiKey` from mcode's config.yaml, without a YAML parser. */
const minimaxApiKey = (configText: string): string =>
  /^minimax_api:[ \t]*\r?\n[ \t]+apiKey:[ \t]*["']?([^\s"']+)/m.exec(configText)?.[1] ?? "";

const minimaxProbe = Effect.fn("UsageQuotaProbe.minimaxProbe")(function* (
  client: HttpClient.HttpClient,
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  dataDir: string,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const configText = yield* fileSystem
    .readFileString(path.join(dataDir, MINIMAX_CONFIG_FILE))
    .pipe(Effect.mapError(probeError("minimax")));
  const key = minimaxApiKey(configText);
  if (key.length === 0) return windowUnavailable(checkedAt, "minimax 缺少可用的 API key");

  const document = yield* getJson(
    client,
    "minimax",
    HttpClientRequest.get(MINIMAX_REMAINS_URL).pipe(
      HttpClientRequest.setHeader("Authorization", `Bearer ${key}`),
      HttpClientRequest.acceptJson,
    ),
  );
  const body =
    typeof document === "object" && document !== null
      ? (document as {
          base_resp?: { status_code?: number; status_msg?: string };
          model_remains?: MinimaxModelRemain[];
        })
      : {};
  if (typeof body.base_resp?.status_code === "number" && body.base_resp.status_code !== 0) {
    return windowUnavailable(checkedAt, `MiniMax 额度接口：${body.base_resp.status_msg ?? "失败"}`);
  }
  // The first entry is the text-model pool; video has its own count quota.
  const general = body.model_remains?.[0];
  if (general === undefined) return windowUnavailable(checkedAt, "MiniMax 额度接口未返回窗口");

  const windows: ServerProviderUsageWindow[] = [];
  const push = (
    id: string,
    kind: "session" | "weekly",
    name: string,
    durationMins: number,
    status: number | undefined,
    remainingPercent: number | undefined,
    endMs: number | undefined,
  ) => {
    const unlimited = status === 3;
    if (!unlimited && remainingPercent === undefined) return;
    windows.push({
      id,
      kind,
      label: unlimited ? `${name}（无限制）` : name,
      windowDurationMins: durationMins,
      usedPercent: unlimited ? 0 : Math.max(0, Math.min(100, 100 - (remainingPercent ?? 100))),
      ...(!unlimited && typeof endMs === "number" && endMs > 0
        ? { resetsAt: isoFromEpochMs(endMs) }
        : {}),
    });
  };
  push(
    "five_hour",
    "session",
    "5 小时额度",
    300,
    general.current_interval_status,
    general.current_interval_remaining_percent,
    general.end_time,
  );
  push(
    "weekly",
    "weekly",
    "周额度",
    7 * 24 * 60,
    general.current_weekly_status,
    general.current_weekly_remaining_percent,
    general.weekly_end_time,
  );
  if (windows.length === 0) return windowUnavailable(checkedAt, "MiniMax 额度接口未返回窗口");
  return { checkedAt, windows } satisfies ServerProviderUsageLimits;
});

/* Antigravity (Google Code Assist quota summary, agy `/usage`)         */

interface AntigravityQuotaBucket {
  readonly bucketId?: string;
  readonly window?: string;
  readonly resetTime?: string;
  readonly remainingFraction?: number;
  readonly displayName?: string;
  readonly disabled?: boolean;
}

interface AntigravityQuotaGroup {
  readonly displayName?: string;
  readonly buckets?: AntigravityQuotaBucket[];
}

const ANTIGRAVITY_TOKEN_FILE = "antigravity-acp/acp_token.json";
/**
 * Code Assist rejects a missing user agent. `antigravity/1.1.1` is accepted
 * but omits the Gemini pools.
 */
const ANTIGRAVITY_USER_AGENT =
  "antigravity/hub/2.24.0 (aidev_client; os_type=linux; arch=x64; cl=963137146)";
/** Pooled 5h/weekly windows live on the daily host. The stable host is the fallback. */
const ANTIGRAVITY_QUOTA_HOSTS = [
  "daily-cloudcode-pa.googleapis.com",
  "cloudcode-pa.googleapis.com",
] as const;

/* Kiro (CodeWhisperer GetUsageLimits)                                 */

const CODEWHISPERER_USAGE_TARGET = "AmazonCodeWhispererService.GetUsageLimits";

interface CodeWhispererUsageBreakdown {
  readonly usageLimitWithPrecision?: number;
  readonly currentUsageWithPrecision?: number;
  readonly overageCap?: number;
  readonly overageRate?: number;
}

interface CodeWhispererUsageLimits {
  readonly subscriptionInfo?: {
    readonly subscriptionTitle?: string;
  };
  readonly nextDateReset?: number;
  readonly usageBreakdownList?: CodeWhispererUsageBreakdown[];
}

const kiroProbe = Effect.fn("UsageQuotaProbe.kiroProbe")(function* (
  client: HttpClient.HttpClient,
  homeDirectory: string,
  commandPath: string,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const token = yield* ensureKiroOauthToken(homeDirectory, commandPath);
  if (token === null) {
    return windowUnavailable(checkedAt, "kiro-cli 未登录或没有凭证");
  }

  const url = `https://codewhisperer.${token.region}.amazonaws.com/`;
  const document = yield* client
    .execute(
      HttpClientRequest.post(url).pipe(
        HttpClientRequest.setHeader("x-amz-target", CODEWHISPERER_USAGE_TARGET),
        HttpClientRequest.setHeader("Content-Type", "application/x-amz-json-1.0"),
        HttpClientRequest.setHeader("Authorization", `Bearer ${token.accessToken}`),
        HttpClientRequest.bodyText("{}", "application/x-amz-json-1.0"),
      ),
    )
    .pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.text),
      Effect.flatMap(decodeJson),
      Effect.timeout(PROBE_TIMEOUT),
      Effect.mapError(probeError("kiro")),
    );

  const limits =
    typeof document === "object" && document !== null ? (document as CodeWhispererUsageLimits) : {};
  const breakdown = limits.usageBreakdownList?.[0];
  if (breakdown === undefined || typeof breakdown.usageLimitWithPrecision !== "number") {
    return windowUnavailable(checkedAt, "CodeWhisperer 未返回额度窗口");
  }

  const limit = breakdown.usageLimitWithPrecision;
  const used = breakdown.currentUsageWithPrecision ?? 0;
  const remaining = Math.max(0, limit - used);
  const usedPercent = limit > 0 ? Math.min(100, (used / limit) * 100) : 0;

  const windows: ServerProviderUsageWindow[] = [
    {
      id: "kiro_credits",
      kind: "monthly",
      label: limits.subscriptionInfo?.subscriptionTitle ?? "KIRO Credits",
      usedPercent: Math.round(usedPercent * 10) / 10,
      remaining: Math.round(remaining * 100) / 100,
      remainingUnit: "credits",
      ...(typeof limits.nextDateReset === "number" && limits.nextDateReset > 0
        ? { resetsAt: isoFromEpochMs(limits.nextDateReset * 1000) }
        : {}),
    },
  ];

  return { checkedAt, windows } satisfies ServerProviderUsageLimits;
});

interface AntigravityParsedBucket {
  readonly bucketId: string;
  readonly window?: string;
  readonly resetTime?: string;
  readonly remainingFraction: number;
  readonly displayName?: string;
  readonly groupName?: string;
}

const readAntigravityBuckets = (document: unknown): AntigravityParsedBucket[] => {
  if (typeof document !== "object" || document === null) return [];
  const body = document as {
    groups?: AntigravityQuotaGroup[];
    buckets?: AntigravityQuotaBucket[];
  };
  const groups = body.groups ?? [];
  const sources = groups.some((group) => (group.buckets ?? []).length > 0)
    ? groups
    : body.buckets
      ? [{ buckets: body.buckets }]
      : [];
  const parsed: AntigravityParsedBucket[] = [];
  for (const group of sources) {
    for (const bucket of group.buckets ?? []) {
      if (bucket.disabled === true) continue;
      if (
        typeof bucket.remainingFraction !== "number" ||
        !Number.isFinite(bucket.remainingFraction)
      ) {
        continue;
      }
      const bucketId = bucket.bucketId?.trim() ?? "";
      const fallbackId = `${group.displayName ?? "quota"}_${bucket.window ?? "window"}`;
      parsed.push({
        bucketId: bucketId.length > 0 ? bucketId : fallbackId,
        ...(bucket.window !== undefined ? { window: bucket.window } : {}),
        ...(typeof bucket.resetTime === "string" ? { resetTime: bucket.resetTime } : {}),
        remainingFraction: bucket.remainingFraction,
        ...(bucket.displayName !== undefined ? { displayName: bucket.displayName } : {}),
        ...(group.displayName !== undefined ? { groupName: group.displayName } : {}),
      });
    }
  }
  return parsed;
};

const antigravityFamily = (bucket: AntigravityParsedBucket): string => {
  const id = bucket.bucketId;
  if (id.startsWith("gemini-argon-")) return bucket.groupName?.trim() || "Gemini Argon";
  if (id.startsWith("gemini-")) return "Gemini";
  if (id.startsWith("3p-") || id.startsWith("claude-") || id.startsWith("gpt-")) {
    return "Claude/GPT";
  }
  return bucket.groupName?.trim() || bucket.displayName?.trim() || "模型";
};

const antigravityWindowLabel = (bucket: AntigravityParsedBucket): string => {
  const family = antigravityFamily(bucket);
  if (bucket.window === "weekly") return `${family} 周额度`;
  if (bucket.window === "5h") return `${family} 5 小时额度`;
  return `${bucket.displayName?.trim() || family} 额度`;
};

const antigravityUsedPercent = (remainingFraction: number): number =>
  Math.round(Math.max(0, Math.min(100, (1 - remainingFraction) * 100)) * 10) / 10;

/**
 * The stable host's "All Models" group repeats one full-remaining row per model
 * and has no window. The daily host's 5-hour and weekly pools are the quotas
 * the agent shows. Those pools win; the model list is only used when no pool
 * came back.
 */
export const antigravityQuotaWindows = (
  documents: readonly unknown[],
): ServerProviderUsageWindow[] => {
  const buckets = documents.flatMap(readAntigravityBuckets);
  const windowed = buckets.filter((bucket) => bucket.window === "5h" || bucket.window === "weekly");
  const windows = new Map<string, ServerProviderUsageWindow>();
  for (const bucket of windowed.length > 0 ? windowed : buckets) {
    const weekly = bucket.window === "weekly";
    const session = bucket.window === "5h";
    const window: ServerProviderUsageWindow = {
      id: bucket.bucketId,
      kind: weekly ? "weekly" : session ? "session" : "other",
      label: antigravityWindowLabel(bucket),
      ...(weekly
        ? { windowDurationMins: 7 * 24 * 60 }
        : session
          ? { windowDurationMins: 300 }
          : {}),
      usedPercent: antigravityUsedPercent(bucket.remainingFraction),
      ...(bucket.resetTime !== undefined ? { resetsAt: bucket.resetTime } : {}),
    };
    const previous = windows.get(window.id);
    if (previous === undefined || window.usedPercent > previous.usedPercent) {
      windows.set(window.id, window);
    }
  }
  return [...windows.values()];
};

/**
 * Mirrors what the agent's `/usage` shows. The access token comes from the
 * legacy refresh-token file or the 1.5 CLI's token file, renewed through
 * `renew` when stale, and is never persisted; both quota hosts ride the mihomo
 * exit the instance uses.
 */
const antigravityProbe = Effect.fn("UsageQuotaProbe.antigravityProbe")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  profileDirectory: string,
  renew: Effect.Effect<void, never, AntigravityInstallation.AntigravityInstallation>,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const tokenExists = (file: string) =>
    fileSystem.exists(file).pipe(Effect.mapError(probeError("antigravity")));
  let accessToken: string;
  let projectId = "";
  if (yield* tokenExists(path.join(profileDirectory, ANTIGRAVITY_TOKEN_FILE))) {
    const tokenText = yield* fileSystem
      .readFileString(path.join(profileDirectory, ANTIGRAVITY_TOKEN_FILE))
      .pipe(Effect.mapError(probeError("antigravity")));
    const stored = yield* decodeJson(tokenText).pipe(Effect.mapError(probeError("antigravity")));
    const credentials =
      typeof stored === "object" && stored !== null
        ? (stored as Record<string, unknown>)
        : ({} as Record<string, unknown>);
    const field = (name: string) =>
      typeof credentials[name] === "string" ? (credentials[name] as string) : "";
    if (field("refresh_token").length === 0 || field("client_id").length === 0) {
      return windowUnavailable(checkedAt, "Antigravity 未登录 Google 账号");
    }

    const refreshed = yield* getJsonViaProxy(
      "antigravity",
      "oauth2.googleapis.com",
      "/token",
      "",
      {},
      {
        contentType: "application/x-www-form-urlencoded",
        body: new URLSearchParams({
          client_id: field("client_id"),
          client_secret: field("client_secret"),
          refresh_token: field("refresh_token"),
          grant_type: "refresh_token",
        }).toString(),
      },
    );
    const refreshedAccess =
      typeof refreshed === "object" && refreshed !== null
        ? (refreshed as { access_token?: unknown }).access_token
        : undefined;
    if (typeof refreshedAccess !== "string" || refreshedAccess.length === 0) {
      return windowUnavailable(checkedAt, "Antigravity 刷新 Google 凭证失败");
    }
    accessToken = refreshedAccess;
    projectId = field("project_id");
  } else {
    let token = yield* readAntigravityCliToken(profileDirectory);
    if (token.tag === "stale") {
      yield* renew;
      token = yield* readAntigravityCliToken(profileDirectory);
    }
    if (token.tag === "missing") {
      return windowUnavailable(checkedAt, "Antigravity 未登录 Google 账号");
    }
    if (token.tag === "stale") {
      return windowUnavailable(
        checkedAt,
        "Antigravity 登录已过期，自动续期没有成功；稍后刷新重试，仍失败请重新登录",
      );
    }
    accessToken = token.accessToken;
  }

  const projectBody = yield* encodeJsonBody(
    projectId.length > 0 ? { project: projectId } : {},
  ).pipe(Effect.mapError(probeError("antigravity")));
  const documents = yield* Effect.forEach(
    ANTIGRAVITY_QUOTA_HOSTS,
    (hostname) =>
      getJsonViaProxy(
        "antigravity",
        hostname,
        "/v1internal:retrieveUserQuotaSummary",
        accessToken,
        { "User-Agent": ANTIGRAVITY_USER_AGENT },
        { contentType: "application/json", body: projectBody },
      ).pipe(Effect.orElseSucceed(() => undefined)),
    { concurrency: "unbounded" },
  );
  const windows = antigravityQuotaWindows(documents.filter((document) => document !== undefined));
  if (windows.length === 0) return windowUnavailable(checkedAt, "Antigravity 未返回额度窗口");
  return { checkedAt, windows } satisfies ServerProviderUsageLimits;
});

/* Grok Build subscription (`cli-chat-proxy` billing): Node fetch ignores
 * HTTPS_PROXY here, so this probe rides the mihomo CONNECT exit like the
 * other quotas. Fork cursor instances reuse it for the shared quota. */

const GROK_BILLING_HOST = "cli-chat-proxy.grok.com";
const GROK_BILLING_PATH = "/v1/billing?format=credits";
const GROK_CUSTOM_CONFIG =
  /^\s*(?:\[\[?\s*)?["']?(?:auth|grok_com_config|endpoints)["']?\s*[.\]=]/m;

const grokPeriodKind = (
  periodType: string,
): { readonly kind: ServerProviderUsageWindow["kind"]; readonly label: string } =>
  periodType === "WEEKLY"
    ? { kind: "weekly", label: "本周额度" }
    : periodType === "MONTHLY"
      ? { kind: "monthly", label: "本月额度" }
      : { kind: "other", label: "订阅额度" };

/** Maps a `/v1/billing?format=credits` body onto one subscription window. */
export const grokBillingToLimits = (
  document: unknown,
  checkedAt: string,
): ServerProviderUsageLimits | null => {
  const config =
    typeof document === "object" && document !== null
      ? (document as { config?: unknown }).config
      : undefined;
  if (typeof config !== "object" || config === null) return null;
  const record = config as {
    creditUsagePercent?: unknown;
    currentPeriod?: { type?: unknown; start?: unknown; end?: unknown };
  };
  const period = record.currentPeriod;
  const periodType =
    typeof period?.type === "string" ? period.type.replace(/^USAGE_PERIOD_TYPE_/, "") : "";
  const { kind, label } = grokPeriodKind(periodType);
  const start = typeof period?.start === "string" ? Date.parse(period.start) : Number.NaN;
  const end = typeof period?.end === "string" ? Date.parse(period.end) : Number.NaN;
  let usedPercent = record.creditUsagePercent;
  if (
    (typeof usedPercent !== "number" || !Number.isFinite(usedPercent)) &&
    (kind === "weekly" || kind === "monthly") &&
    start < end
  ) {
    // Grok omits a zero percentage while retaining the subscription period.
    usedPercent = 0;
  }
  if (typeof usedPercent !== "number" || !Number.isFinite(usedPercent)) return null;
  const windowDurationMins =
    Number.isFinite(start) && end > start ? Math.round((end - start) / 60_000) : 0;
  const window: ServerProviderUsageWindow = {
    id: "subscription",
    kind,
    label,
    usedPercent: Math.round(Math.max(0, Math.min(100, usedPercent)) * 10) / 10,
    ...(Number.isFinite(end) ? { resetsAt: DateTime.formatIso(DateTime.makeUnsafe(end)) } : {}),
    ...(windowDurationMins > 0 ? { windowDurationMins } : {}),
  };
  return { checkedAt, windows: [window] };
};

const grokProbe = Effect.fn("UsageQuotaProbe.grokProbe")(function* (
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  home: string,
  commandPath: string,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  for (const name of ["config.toml", "managed_config.toml", "requirements.toml"]) {
    const config = yield* fileSystem.readFileString(path.join(home, name)).pipe(
      Effect.catchTags({
        PlatformError: (error) =>
          error.reason._tag === "NotFound" ? Effect.succeed("") : Effect.fail(error),
      }),
      Effect.mapError(probeError("grok")),
    );
    if (GROK_CUSTOM_CONFIG.test(config)) {
      return {
        checkedAt,
        windows: [],
        unavailable: {
          reason: "unsupported" as const,
          message: "Grok 使用了自定义登录，页面不探测这份额度",
        },
      } satisfies ServerProviderUsageLimits;
    }
  }
  const credential = yield* ensureGrokQuotaCredential(home, commandPath);
  if (credential.tag === "missing") {
    return windowUnavailable(checkedAt, "Grok 未登录，没有 auth.json");
  }
  if (credential.tag === "apiKey") {
    return {
      checkedAt,
      windows: [],
      unavailable: {
        reason: "unsupported" as const,
        message: "Grok API key 没有订阅额度窗口",
      },
    } satisfies ServerProviderUsageLimits;
  }
  const document = yield* getJsonViaProxy(
    "grok",
    GROK_BILLING_HOST,
    GROK_BILLING_PATH,
    credential.accessToken,
  );
  return (
    grokBillingToLimits(document, checkedAt) ??
    windowUnavailable(checkedAt, "Grok 账单接口没有可显示的额度")
  );
});

/* Tianyi (China Telecom Xing MaaS resource packs). The inference gateway has
 * no usage endpoint; balances only exist behind the console session.        */

const TIANYI_CONSOLE_ORIGIN = "https://console.teleai.com.cn";
const TIANYI_ROUTES_PATH = "/teleai-api/maas-model-center/models/open-platform/mulu/routes";
const TIANYI_SERVICE_LIST_PATH = "/teleai-api/console/productResource/list";
const TIANYI_RESOURCE_LIST_PATH = "/teleai-api/console/productResource/queryProdSpecInstsForOpp";
/** The console `operToken` cookie; the server expires it on its own schedule. */
const TIANYI_OPER_TOKEN_ETCD_KEY = "/tianyiai/operToken";
const TIANYI_PRODUCT = "xing4.1-preview";
const TIANYI_ACTIVE_STATUS = "1000";
const TIANYI_SESSION_EXPIRED = "天翼控制台登录已过期，请更新 etcd /tianyiai/operToken";

const tianyiRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/** The console answers 200 with a business `code`; a lost session is HTTP 401 or
 * code 401/4001, which reads as that rather than as a number. */
const tianyiConsoleJson = (
  client: HttpClient.HttpClient,
  request: HttpClientRequest.HttpClientRequest,
  token: string,
): Effect.Effect<Record<string, unknown>, UsageQuotaProbeError> =>
  client
    .execute(
      request.pipe(
        HttpClientRequest.setHeader("operToken", token),
        HttpClientRequest.setHeader("AUTH_TOKEN_TY", token),
        HttpClientRequest.acceptJson,
      ),
    )
    .pipe(
      Effect.filterOrFail(
        (response) => response.status !== 401,
        () => new UsageQuotaProbeError({ probe: "tianyi", detail: TIANYI_SESSION_EXPIRED }),
      ),
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.text),
      Effect.flatMap(decodeJson),
      Effect.timeout(PROBE_TIMEOUT),
      Effect.mapError((cause) =>
        cause instanceof UsageQuotaProbeError ? cause : probeError("tianyi")(cause),
      ),
      Effect.flatMap((document) => {
        const record = tianyiRecord(document);
        const code = String(record?.code);
        if (code === "401" || code === "4001") {
          return Effect.fail(
            new UsageQuotaProbeError({ probe: "tianyi", detail: TIANYI_SESSION_EXPIRED }),
          );
        }
        if (record === null || (code !== "200" && code !== "0")) {
          const msg = typeof record?.msg === "string" && record.msg !== "" ? `：${record.msg}` : "";
          return Effect.fail(
            new UsageQuotaProbeError({
              probe: "tianyi",
              detail: `天翼控制台接口返回 ${code}${msg}`,
            }),
          );
        }
        return Effect.succeed(record);
      }),
    );

const tianyiTextRoutes = (document: Record<string, unknown>): ReadonlyArray<string> => {
  const items = tianyiRecord(document.data)?.items;
  return (Array.isArray(items) ? items : []).flatMap((item) => {
    const entry = tianyiRecord(item);
    return entry?.categoryCode === "text" && typeof entry.muluRoute === "string"
      ? [entry.muluRoute]
      : [];
  });
};

/** `百万Tokens` and friends → whole tokens; an unknown unit already counts tokens. */
const TIANYI_UNIT_TOKENS: ReadonlyArray<readonly [prefix: string, tokens: number]> = [
  ["亿", 1e8],
  ["百万", 1e6],
  ["万", 1e4],
  ["千", 1e3],
];

const tianyiTokenText = (tokens: number): string =>
  tokens >= 1e8 ? `${Number((tokens / 1e8).toFixed(2))}亿` : `${Math.round(tokens / 1e4)}万`;

/** One window per live pack, purchased ones first. The resource list answers per
 * catalogue route, so other models' packs and retired lines are skipped; the
 * service summary carries no `prodId` or `statusCd` because it lists this
 * model's live packs only. */
export const tianyiResourcesToLimits = (
  resources: unknown,
  service: { readonly prodId?: unknown; readonly freeOfferId?: unknown },
  checkedAt: string,
): ServerProviderUsageLimits => {
  if (!Array.isArray(resources)) {
    return windowUnavailable(checkedAt, "天翼控制台没有返回资源包");
  }
  const purchased: ServerProviderUsageWindow[] = [];
  const free: ServerProviderUsageWindow[] = [];
  for (const [index, resource] of resources.entries()) {
    const pack = tianyiRecord(resource);
    const init = Number(pack?.balanceInit);
    const value = Number(pack?.balanceValue);
    if (
      pack === null ||
      (pack.prodId !== undefined && pack.prodId !== service.prodId) ||
      (pack.statusCd !== undefined && String(pack.statusCd) !== TIANYI_ACTIVE_STATUS) ||
      !(init > 0) ||
      !Number.isFinite(value)
    ) {
      continue;
    }
    const scale =
      TIANYI_UNIT_TOKENS.find(
        ([prefix]) => typeof pack.unitName === "string" && pack.unitName.trim().startsWith(prefix),
      )?.[1] ?? 1;
    const expiry =
      typeof pack.expDate === "string" ? /^(\d{4})-(\d{2})-(\d{2})/.exec(pack.expDate) : null;
    const isFree =
      pack.isFree === true || (service.freeOfferId != null && pack.offerId === service.freeOfferId);
    const window: ServerProviderUsageWindow = {
      id: `pack_${index}`,
      kind: "other",
      label: `${isFree ? "免费额度" : "资源包"}（${tianyiTokenText(value * scale)}/${tianyiTokenText(init * scale)} tokens${expiry === null ? "" : `，${Number(expiry[2])}月${Number(expiry[3])}日到期`}）`,
      usedPercent: Math.round(Math.max(0, Math.min(100, (1 - value / init) * 100)) * 10) / 10,
      remaining: Math.round(Math.max(0, value) * scale),
      remainingUnit: "tokens",
      total: Math.round(init * scale),
    };
    (isFree ? free : purchased).push(window);
  }
  const windows = [...purchased, ...free];
  return windows.length === 0
    ? windowUnavailable(checkedAt, "天翼控制台没有有效的资源包")
    : { checkedAt, windows };
};

export const tianyiConsoleProbe = Effect.fn("UsageQuotaProbe.tianyiConsoleProbe")(function* (
  client: HttpClient.HttpClient,
  token: string,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const call = (path: string, body?: Record<string, unknown>) =>
    tianyiConsoleJson(
      client,
      body === undefined
        ? HttpClientRequest.get(`${TIANYI_CONSOLE_ORIGIN}${path}`)
        : HttpClientRequest.post(`${TIANYI_CONSOLE_ORIGIN}${path}`).pipe(
            HttpClientRequest.bodyJsonUnsafe(body),
          ),
      token,
    );
  const routes = tianyiTextRoutes(yield* call(TIANYI_ROUTES_PATH));
  if (routes.length === 0) return windowUnavailable(checkedAt, "天翼控制台没有文本模型目录");

  const services = tianyiRecord(
    (yield* call(TIANYI_SERVICE_LIST_PATH, {
      server: "modelService",
      muluRoutes: routes,
      consoleType: "0",
      pageNum: 1,
      pageSize: 100,
    })).data,
  )?.list;
  const service = (Array.isArray(services) ? services : []).flatMap((candidate) => {
    const record = tianyiRecord(candidate);
    return typeof record?.websiteProdName === "string" &&
      record.websiteProdName.toLowerCase() === TIANYI_PRODUCT
      ? [record]
      : [];
  })[0];
  if (service === undefined) {
    return windowUnavailable(checkedAt, `天翼控制台未开通 ${TIANYI_PRODUCT}`);
  }

  // The resource list has exact balances and expiry; the summary only whole units.
  const listed = yield* call(TIANYI_RESOURCE_LIST_PATH, {
    muluRoute: routes[0],
    prodId: service.prodId,
    pageNum: 1,
    pageSize: 50,
  }).pipe(
    Effect.map((document) => tianyiRecord(document.data)?.list),
    Effect.catchIf(
      (error: UsageQuotaProbeError) => error.detail !== TIANYI_SESSION_EXPIRED,
      () => Effect.undefined,
    ),
  );
  const limits = tianyiResourcesToLimits(listed, service, checkedAt);
  return limits.windows.length > 0
    ? limits
    : tianyiResourcesToLimits(service.yuLiangList, service, checkedAt);
});

const tianyiProbe = Effect.fn("UsageQuotaProbe.tianyiProbe")(function* (
  client: HttpClient.HttpClient,
) {
  const token = yield* resolveEtcdKey(TIANYI_OPER_TOKEN_ETCD_KEY, process.env.TIANYIAI_OPER_TOKEN);
  if (token.length === 0) {
    return windowUnavailable(
      DateTime.formatIso(yield* DateTime.now),
      "天翼缺少控制台登录令牌（etcd /tianyiai/operToken）",
    );
  }
  return yield* tianyiConsoleProbe(client, token);
});

const geminiAppProbe = Effect.fn("UsageQuotaProbe.geminiAppProbe")(function* (
  fileSystem: FileSystem.FileSystem,
  quotaCachePath: string,
  quotaFetchPath: string | undefined,
  refresh: boolean,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  let refreshError: string | undefined;
  if (refresh && quotaFetchPath !== undefined) {
    const refreshed = yield* refreshGeminiAppQuotaCache(quotaFetchPath);
    if (!refreshed.ok) refreshError = refreshed.detail;
  }
  const raw = yield* fileSystem.readFileString(quotaCachePath).pipe(Effect.orElseSucceed(() => ""));
  if (raw.length === 0) {
    return windowUnavailable(
      checkedAt,
      refreshError !== undefined
        ? `刷新 Gemini 额度失败：${refreshError}`
        : "尚无 Gemini 额度缓存，点击刷新或执行一次任务后更新",
    );
  }
  const parsed = yield* decodeJson(raw).pipe(Effect.orElseSucceed(() => null));
  const limits = parseGeminiAppQuotaCache(parsed, checkedAt);
  if (limits === null) {
    return windowUnavailable(checkedAt, "Gemini 额度缓存格式无效");
  }
  return limits;
});

const zcodeAcpProbe = Effect.fn("UsageQuotaProbe.zcodeAcpProbe")(function* (
  client: HttpClient.HttpClient,
  zcodeHome: string,
  credentialSecret?: string,
  credentialSecretFile?: string,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const platform = yield* HostProcess.Platform;
  const candidates = yield* Effect.promise(() =>
    readZcodeQuotaCandidates(zcodeHome, credentialSecret, credentialSecretFile, platform),
  );
  if (candidates.length === 0) {
    return windowUnavailable(checkedAt, "ZCode 尚未登录或缺少可用凭证");
  }
  let lastMessage = "ZCode 配额接口未返回窗口";
  for (const candidate of candidates) {
    const document = yield* getJson(
      client,
      "zcodeAcp",
      HttpClientRequest.get(`${candidate.host}${ZCODE_QUOTA_PATH}`).pipe(
        HttpClientRequest.setHeader("Authorization", `Bearer ${candidate.token}`),
        HttpClientRequest.acceptJson,
      ),
    );
    if (isZcodeQuotaAuthRejection(document)) {
      const msg =
        typeof document === "object" && document !== null
          ? (document as { msg?: unknown }).msg
          : undefined;
      if (typeof msg === "string" && msg.trim().length > 0) lastMessage = msg.trim();
      continue;
    }
    const rawLimits =
      typeof document === "object" && document !== null
        ? ((document as { data?: { limits?: GlmLimit[] } }).data?.limits ?? [])
        : [];
    const windows = glmLimitWindows(Array.isArray(rawLimits) ? rawLimits : []);
    if (windows.length > 0) {
      return { checkedAt, windows } satisfies ServerProviderUsageLimits;
    }
    const msg =
      typeof document === "object" && document !== null
        ? (document as { msg?: unknown }).msg
        : undefined;
    if (typeof msg === "string" && msg.trim().length > 0) lastMessage = msg.trim();
  }
  return windowUnavailable(checkedAt, lastMessage);
});

/* CodeBuddy (International / WorkBuddy) billing packages. */

const CODEBUDDY_TOKEN_ENV = "CODEBUDDY_AUTH_TOKEN";

const codebuddyProbe = Effect.fn("UsageQuotaProbe.codebuddyProbe")(function* (
  fileSystem: FileSystem.FileSystem,
  accessToken: string | undefined,
  tokenFile: string | undefined,
) {
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  let token =
    accessToken !== undefined && accessToken.length > 0 && !accessToken.includes("\u2022")
      ? accessToken
      : undefined;
  if (token === undefined && tokenFile !== undefined) {
    const stored = yield* fileSystem.readFileString(tokenFile).pipe(Effect.orElseSucceed(() => ""));
    token = stored.trim().length > 0 ? stored.trim() : undefined;
  }
  if (token === undefined) {
    return windowUnavailable(checkedAt, "CodeBuddy 尚未配置 CODEBUDDY_AUTH_TOKEN");
  }
  const nowMs = yield* DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));
  const request = buildCodebuddyResourceRequest(token, nowMs);
  const document = yield* getJsonViaProxy(
    "codebuddy",
    CODEBUDDY_RESOURCE_HOST,
    CODEBUDDY_RESOURCE_PATH,
    token,
    request.headers,
    { contentType: "application/json", body: request.body },
  );
  return codebuddyResourcesToLimits(document, checkedAt);
});

/* Instance wiring + cache                                              */

type ProbeKind =
  | "glm"
  | "glmCoding"
  | "claudeOAuth"
  | "workbuddy"
  | "kimi"
  | "kimiCli"
  | "deepseek"
  | "tianyi"
  | "factory"
  | "minimax"
  | "antigravity"
  | "geminiApp"
  | "zcodeAcp"
  | "kiro"
  | "grok"
  | "codebuddy";

const HOME_ENV_BY_DRIVER: Record<string, string> = {
  claudeAgent: "CLAUDE_CONFIG_DIR",
  codex: "CODEX_HOME",
};

const instanceHome = (settings: ServerSettings, instanceKey: string): string | null => {
  const instance = settings.providerInstances[instanceKey as never];
  if (instance === undefined) return null;
  const config = (instance.config ?? {}) as { homePath?: unknown };
  if (typeof config.homePath === "string" && config.homePath.trim().length > 0) {
    return config.homePath.trim();
  }
  const envName = HOME_ENV_BY_DRIVER[instance.driver];
  if (envName !== undefined) {
    for (const entry of instance.environment ?? []) {
      if (entry.name === envName && typeof entry.value === "string" && entry.value.length > 0) {
        return entry.value;
      }
    }
  }
  return null;
};

/**
 * Mirrors upstream's Antigravity profile layout. Upstream resolves it through
 * an Effect service; the probe's instance wiring is pure, so it hashes the
 * same way here.
 */
export const antigravityProfileDirectory = (stateDir: string, instanceKey: string): string =>
  NodePath.join(
    stateDir,
    "providers",
    "antigravity",
    NodeCrypto.createHash("sha256").update(instanceKey).digest("hex"),
  );

/**
 * Starts the instance's own CLI so it refreshes a stale Google sign-in, the way
 * a session start would. Nothing is started on behalf of a disabled instance.
 */
const renewAntigravitySignIn = Effect.fn("UsageQuotaProbe.renewAntigravitySignIn")(function* (
  settings: ServerSettings,
  instanceKey: string,
  profileDirectory: string,
) {
  const instance = settings.providerInstances[instanceKey as never];
  if (instance === undefined || instance.enabled === false) return;
  const configBinaryPath = ((instance.config ?? {}) as { binaryPath?: unknown }).binaryPath;
  const binaryPath =
    typeof configBinaryPath === "string" && configBinaryPath.trim().length > 0
      ? configBinaryPath.trim()
      : undefined;
  const environment = yield* withVendorCliInstallPath(
    yield* mergeProviderInstanceEnvironment(instance.environment),
  );
  yield* Effect.gen(function* () {
    const installation = yield* AntigravityInstallation.AntigravityInstallation;
    const executable = yield* installation.acquire(binaryPath, environment);
    yield* renewAntigravityCliToken(executable.executablePath, profileDirectory, environment);
  }).pipe(
    Effect.scoped,
    Effect.catch(
      (error: AntigravityInstallation.AntigravityInstallationError | AntigravityCliRenewalError) =>
        Effect.logWarning("Antigravity sign-in renewal failed", {
          instanceKey,
          detail: error.detail,
        }),
    ),
  );
});

/**
 * The legacy→ACP migration (legacyForkProviderInstances) moves each config
 * value into the instance environment, so probes read both spellings. Matching
 * is by instance key because those instances now ride the `acpRegistry` driver.
 */
const instanceEnvVariable = (settings: ServerSettings, instanceKey: string, name: string) => {
  const instance = settings.providerInstances[instanceKey as never];
  for (const entry of instance?.environment ?? []) {
    if (entry.name === name && typeof entry.value === "string" && entry.value.trim().length > 0) {
      return entry.value.trim();
    }
  }
  return null;
};

/** Grok Build billing; cursor on this fork rides the same subscription. */
const resolveGrokQuotaHome = (
  settings: ServerSettings,
  instanceKey: string,
  instance: NonNullable<ServerSettings["providerInstances"][ProviderInstanceId]>,
): string | null => {
  const config = (instance.config ?? {}) as { homePath?: unknown; grokQuotaHome?: unknown };
  if (typeof config.grokQuotaHome === "string" && config.grokQuotaHome.trim().length > 0) {
    return config.grokQuotaHome.trim();
  }
  if (instance.driver === "grok") {
    const configHome = config.homePath;
    if (typeof configHome === "string" && configHome.trim().length > 0) {
      return configHome.trim();
    }
  }
  return (
    instanceEnvVariable(settings, instanceKey, "GROK_HOME") ??
    (process.env.GROK_HOME?.trim() ||
      (typeof process.env.HOME === "string" && process.env.HOME.length > 0
        ? NodePath.join(process.env.HOME, ".grok")
        : null))
  );
};

const probeForInstance = (
  settings: ServerSettings,
  instanceKey: string,
  stateDir: string | undefined,
): {
  readonly kind: ProbeKind;
  readonly home: string | null;
  readonly etcdKey?: string;
  readonly commandPath?: string;
  readonly quotaCachePath?: string;
  readonly quotaFetchPath?: string;
  readonly credentialSecret?: string;
  readonly credentialSecretFile?: string;
  readonly accessToken?: string;
  readonly tokenFile?: string;
} | null => {
  const instance = settings.providerInstances[instanceKey as never];
  if (instanceKey === "claude_glm")
    return { kind: "glm", home: instanceHome(settings, instanceKey) };
  if (instanceKey === "claude_glm_coding")
    return { kind: "glmCoding", home: instanceHome(settings, instanceKey) };
  if (instanceKey === "claude_xjp") {
    return { kind: "claudeOAuth", home: instanceHome(settings, instanceKey) };
  }
  if (instanceKey === "codex_workbuddy") return { kind: "workbuddy", home: null };
  if (instanceKey === "claude_kimi")
    return { kind: "kimi", home: instanceHome(settings, instanceKey) };
  if (instanceKey === "kimi_cli" && instance !== undefined)
    return { kind: "kimiCli", home: process.env.HOME ?? null };
  if (instanceKey === "claude_deepseek")
    return { kind: "deepseek", home: instanceHome(settings, instanceKey) };
  if (instanceKey === "claude_tianyi") return { kind: "tianyi", home: null };
  if (instance?.driver === "antigravity") {
    return {
      kind: "antigravity",
      home: stateDir === undefined ? null : antigravityProfileDirectory(stateDir, instanceKey),
    };
  }
  if (instance !== undefined && (instanceKey === "minimax" || instance.driver === "minimax")) {
    const configDataDir = ((instance?.config ?? {}) as { dataDir?: unknown }).dataDir;
    const dataDir =
      typeof configDataDir === "string" && configDataDir.trim().length > 0
        ? configDataDir.trim()
        : instanceEnvVariable(settings, instanceKey, "MINIMAX_DATA_DIR");
    return {
      kind: "minimax",
      home: dataDir,
    };
  }
  if (instance !== undefined && (instanceKey === "factory" || instance.driver === "factory")) {
    const configEtcdKey = ((instance?.config ?? {}) as { apiKeyEtcdKey?: unknown }).apiKeyEtcdKey;
    const etcdKey =
      typeof configEtcdKey === "string" && configEtcdKey.trim().length > 0
        ? configEtcdKey.trim()
        : (instanceEnvVariable(settings, instanceKey, "T3_FACTORY_API_KEY_ETCD_KEY") ?? undefined);
    return {
      kind: "factory",
      home: null,
      ...(etcdKey !== undefined ? { etcdKey } : {}),
    };
  }
  if (instance?.driver === "grok" || instance?.driver === "cursor") {
    const home = resolveGrokQuotaHome(settings, instanceKey, instance);
    const configCommandPath = ((instance?.config ?? {}) as { commandPath?: unknown }).commandPath;
    const commandPath =
      typeof configCommandPath === "string" && configCommandPath.trim().length > 0
        ? configCommandPath.trim()
        : (instanceEnvVariable(settings, instanceKey, "GROK_CLI_PATH") ?? "grok");
    return { kind: "grok", home, commandPath };
  }
  if (instance !== undefined) {
    const configCommandPath = ((instance.config ?? {}) as { commandPath?: unknown }).commandPath;
    if (
      instanceKey === "gemini_app" ||
      (typeof configCommandPath === "string" && isGeminiAcpCommand(configCommandPath))
    ) {
      const home = process.env.HOME ?? null;
      const quotaCachePath =
        instanceEnvVariable(settings, instanceKey, "GEMINI_ACP_QUOTA_CACHE") ??
        (home !== null ? defaultGeminiAppQuotaCachePath(home) : null);
      const quotaFetchPath =
        instanceEnvVariable(settings, instanceKey, "GEMINI_ACP_QUOTA_FETCH") ??
        (home !== null ? defaultGeminiAppQuotaFetchPath(home) : null);
      return {
        kind: "geminiApp",
        home,
        ...(quotaCachePath !== null ? { quotaCachePath } : {}),
        ...(quotaFetchPath !== null ? { quotaFetchPath } : {}),
      };
    }
    if (
      instanceKey === "zcode" ||
      (typeof configCommandPath === "string" && isZcodeAcpCommand(configCommandPath))
    ) {
      const home = process.env.HOME ?? null;
      const zcodeHome =
        instanceEnvVariable(settings, instanceKey, "ZCODE_HOME") ??
        (home !== null ? defaultZcodeHome(home) : null);
      const credentialSecret =
        instanceEnvVariable(settings, instanceKey, "ZCODE_CREDENTIAL_SECRET") ??
        process.env.ZCODE_CREDENTIAL_SECRET;
      const credentialSecretFile =
        instanceEnvVariable(settings, instanceKey, "ZCODE_CREDENTIAL_SECRET_FILE") ??
        process.env.ZCODE_CREDENTIAL_SECRET_FILE;
      return {
        kind: "zcodeAcp",
        home: zcodeHome,
        ...(credentialSecret ? { credentialSecret } : {}),
        ...(credentialSecretFile ? { credentialSecretFile } : {}),
      };
    }
    if (
      instanceKey === "codebuddy" ||
      (typeof configCommandPath === "string" && isCodebuddyAcpCommand(configCommandPath))
    ) {
      const home = process.env.HOME ?? null;
      const token = instanceEnvVariable(settings, instanceKey, CODEBUDDY_TOKEN_ENV);
      const tokenFile =
        stateDir === undefined
          ? undefined
          : NodePath.join(
              stateDir,
              "secrets",
              `provider-env-${Buffer.from(instanceKey, "utf8").toString("base64url")}-${Buffer.from(CODEBUDDY_TOKEN_ENV, "utf8").toString("base64url")}.bin`,
            );
      return {
        kind: "codebuddy",
        home,
        ...(token !== null ? { accessToken: token } : {}),
        ...(tokenFile !== undefined ? { tokenFile } : {}),
      };
    }
  }
  if (instance !== undefined && (instanceKey === "kiro" || instance.driver === "acpRegistry")) {
    const configCommandPath = ((instance?.config ?? {}) as { commandPath?: unknown }).commandPath;
    const commandPath =
      typeof configCommandPath === "string" && configCommandPath.trim().length > 0
        ? configCommandPath.trim()
        : instanceEnvVariable(settings, instanceKey, "KIRO_CLI_PATH");
    return {
      kind: "kiro",
      home: process.env.HOME ?? null,
      ...(commandPath !== null ? { commandPath } : {}),
    };
  }
  return null;
};

/** Whether a fork probe owns this instance, so its published snapshot is not the quota source. */
export const hasUsageProbe = (
  settings: ServerSettings,
  instanceKey: string,
  stateDir?: string,
): boolean => probeForInstance(settings, instanceKey, stateDir) !== null;

const cache = new Map<
  string,
  { atMs: number; limits: ServerProviderUsageLimits; transient: boolean }
>();

/**
 * Reads one instance's quota windows, cached for {@link CACHE_TTL_MS}
 * ({@link TRANSIENT_FAILURE_TTL_MS} after no answer, {@link REFRESH_FLOOR_MS} on refresh).
 * Instances without a probe resolve to `undefined`.
 */
export const readInstanceUsageLimits = Effect.fn("usageQuotaProbe.readInstanceUsageLimits")(
  function* (
    settings: ServerSettings,
    instanceKey: string,
    options?: {
      readonly refresh?: boolean;
      /** Server state dir; Antigravity profiles live under it. */
      readonly stateDir?: string;
    },
  ) {
    const probe = probeForInstance(settings, instanceKey, options?.stateDir);
    if (probe === null) return undefined;

    const cached = cache.get(instanceKey);
    const nowMs = yield* DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));
    const maxAgeMs =
      options?.refresh === true
        ? REFRESH_FLOOR_MS
        : cached?.transient === true
          ? TRANSIENT_FAILURE_TTL_MS
          : CACHE_TTL_MS;
    if (cached !== undefined && nowMs - cached.atMs < maxAgeMs) {
      return cached.limits;
    }

    const client = yield* HttpClient.HttpClient;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const run: Effect.Effect<
      ServerProviderUsageLimits,
      UsageQuotaProbeError,
      AntigravityInstallation.AntigravityInstallation
    > =
      probe.kind === "glm" && probe.home !== null
        ? glmProbe(client, fileSystem, path, probe.home)
        : probe.kind === "claudeOAuth" && probe.home !== null
          ? claudeOauthProbe(fileSystem, path, probe.home)
          : probe.kind === "workbuddy"
            ? workbuddyProbe(fileSystem, path)
            : probe.kind === "kimi" && probe.home !== null
              ? kimiProbe(client, fileSystem, path, probe.home)
              : probe.kind === "kimiCli" && probe.home !== null
                ? kimiCliProbe(client, fileSystem, path, probe.home)
                : probe.kind === "deepseek" && probe.home !== null
                  ? deepseekProbe(client, fileSystem, path, probe.home)
                  : probe.kind === "minimax" && probe.home !== null
                    ? minimaxProbe(client, fileSystem, path, probe.home)
                    : probe.kind === "factory"
                      ? factoryProbe(probe.etcdKey)
                      : probe.kind === "antigravity" && probe.home !== null
                        ? antigravityProbe(
                            fileSystem,
                            path,
                            probe.home,
                            renewAntigravitySignIn(settings, instanceKey, probe.home),
                          )
                        : probe.kind === "geminiApp" && probe.quotaCachePath !== undefined
                          ? geminiAppProbe(
                              fileSystem,
                              probe.quotaCachePath,
                              probe.quotaFetchPath,
                              options?.refresh === true,
                            )
                          : probe.kind === "zcodeAcp" && probe.home !== null
                            ? zcodeAcpProbe(
                                client,
                                probe.home,
                                probe.credentialSecret,
                                probe.credentialSecretFile,
                              )
                            : probe.kind === "kiro" &&
                                probe.home !== null &&
                                probe.commandPath !== undefined
                              ? kiroProbe(client, probe.home, probe.commandPath)
                              : probe.kind === "glmCoding" && probe.home !== null
                                ? glmCodingProbe(client, fileSystem, path, probe.home)
                                : probe.kind === "grok" &&
                                    probe.home !== null &&
                                    probe.commandPath !== undefined
                                  ? grokProbe(fileSystem, path, probe.home, probe.commandPath)
                                  : probe.kind === "tianyi"
                                    ? tianyiProbe(client)
                                    : probe.kind === "codebuddy"
                                      ? codebuddyProbe(
                                          fileSystem,
                                          probe.accessToken,
                                          probe.tokenFile,
                                        )
                                      : Effect.fail(
                                          new UsageQuotaProbeError({
                                            probe: probe.kind,
                                            detail: "instance home could not be resolved",
                                          }),
                                        );

    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    let transient = false;
    const limits = yield* run.pipe(
      Effect.catch((error: UsageQuotaProbeError) => {
        transient = error.transient === true;
        return Effect.succeed(windowUnavailable(checkedAt, error.detail));
      }),
    );
    cache.set(instanceKey, { atMs: nowMs, limits, transient });
    return limits;
  },
);

/** Test hook: drop all cached windows. */
export const clearUsageQuotaProbeCache = (): void => {
  cache.clear();
};
