// @effect-diagnostics processEnvInEffect:off -- fork code predates these upstream style rules.
import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as NodeNet from "node:net";

import * as AntigravityInstallation from "../../provider/AntigravityInstallation.ts";
import {
  readAccessToken,
  readStubAcpLog,
  writeLiveCliToken,
  writeStaleCliToken,
  writeStubAcpCli,
} from "./antigravityCredentials.testkit.ts";
import {
  antigravityProfileDirectory,
  antigravityQuotaWindows,
  clearUsageQuotaProbeCache,
  egressProxy,
  grokBillingToLimits,
  readInstanceUsageLimits,
  tianyiConsoleProbe,
  tianyiResourcesToLimits,
} from "./usageQuotaProbe.ts";
import { codebuddyResourcesToLimits } from "./codebuddyQuota.ts";

/** The probe only asks for the Antigravity CLI to renew a stale sign-in; a
 * test that renews one hands in its own. */
const noAntigravityCli = Layer.succeed(AntigravityInstallation.AntigravityInstallation, {
  acquire: () =>
    Effect.fail(
      new AntigravityInstallation.AntigravityInstallationError({
        operation: "acquire",
        detail: "not installed in this test",
      }),
    ),
} as never);
const probeServices = Layer.merge(NodeServices.layer, noAntigravityCli);

const layers = Layer.merge(probeServices, FetchHttpClient.layer);

type RecordedRequest = {
  url: string;
  authorization?: string | undefined;
  body?: unknown;
  operToken?: string | undefined;
};

/** HttpClient answering each request with the first route whose URL prefix
 * matches, recording the URLs hit. */
const stubClientByRoute = (
  routes: ReadonlyArray<{
    readonly prefix: string;
    readonly body: unknown;
    readonly status?: number;
  }>,
  requests: Array<RecordedRequest>,
) =>
  Layer.merge(
    probeServices,
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        requests.push({
          url: request.url,
          authorization: request.headers.authorization,
          body: request.body,
          // Header names are stored lower-cased.
          ...(request.headers.opertoken === undefined
            ? {}
            : { operToken: request.headers.opertoken }),
        });
        const route = routes.find((candidate) => request.url.startsWith(candidate.prefix));
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify(route?.body ?? {}), {
              status: route?.status ?? (route === undefined ? 404 : 200),
            }),
          ),
        );
      }),
    ),
  );

/** HttpClient answering every request with `body`, recording the URLs hit. */
const stubClient = (
  body: unknown,
  requests: Array<{ url: string; authorization?: string | undefined }>,
) =>
  Layer.merge(
    probeServices,
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        requests.push({
          url: request.url,
          authorization: request.headers.authorization,
        });
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, new Response(JSON.stringify(body))),
        );
      }),
    ),
  );

/** The 1.5 CLI's token file with an access token that has expired. */
const STALE_CLI_TOKEN = '{"token":{"access_token":"ya29.stale","expiry":"2026-01-01T00:00:00Z"}}';

/** A CONNECT exit that answers, then drops the tunnel before the TLS handshake.
 * While held, probes ride it instead of the real mihomo exit. */
const exit = NodeNet.createServer((socket) => {
  socket.once("data", () => {
    socket.end("HTTP/1.1 200 Connection established\r\n\r\n");
  });
});
const droppedTunnelExit = Effect.acquireRelease(
  Effect.promise(
    () =>
      new Promise<number>((resolve, reject) => {
        exit.once("error", reject);
        exit.listen(0, "127.0.0.1", () => {
          const address = exit.address();
          if (address === null || typeof address === "string") {
            reject(new Error("the fake exit has no port"));
            return;
          }
          resolve(address.port);
        });
      }),
  ),
  () =>
    Effect.sync(() => {
      egressProxy.port = 7890;
    }).pipe(
      Effect.andThen(
        Effect.promise(() => new Promise<void>((resolve) => exit.close(() => resolve()))),
      ),
    ),
).pipe(
  Effect.tap((port) =>
    Effect.sync(() => {
      egressProxy.port = port;
    }),
  ),
);

/** The installation as a renewal test sees it: one CLI handed in, never the managed runtime. */
const installationWith = (executablePath: string) =>
  Effect.provideService(AntigravityInstallation.AntigravityInstallation, {
    acquire: () =>
      Effect.succeed({
        executablePath,
        source: "override",
        version: null,
        managedVersionDirectory: null,
      }),
  } as never);

/** An `antigravity_yx` profile holding only the CLI's stale token file, and a stub CLI beside it. */
const staleCliProfile = (stateDir: string) => ({
  tokenFile: writeStaleCliToken(antigravityProfileDirectory(stateDir, "antigravity_yx")),
  stub: writeStubAcpCli(stateDir),
});

describe("usageQuotaProbe", () => {
  it.live("returns undefined for instances without a probe", () =>
    Effect.gen(function* () {
      const settings = { providerInstances: {} } as never;
      assert.isUndefined(yield* readInstanceUsageLimits(settings, "codex_xjp"));
      assert.isUndefined(yield* readInstanceUsageLimits(settings, "minimax"));
      assert.isUndefined(yield* readInstanceUsageLimits(settings, "claude_grok"));
    }).pipe(Effect.provide(layers)),
  );

  it.live("workbuddy probe resolves to a well-formed points-pool window", () =>
    Effect.gen(function* () {
      clearUsageQuotaProbeCache();
      const settings = {
        providerInstances: { codex_workbuddy: { driver: "codex" } },
      } as never;
      const limits = yield* readInstanceUsageLimits(settings, "codex_workbuddy");
      assert.isDefined(limits);
      assert.isString(limits?.checkedAt);
      if (limits?.unavailable) {
        assert.strictEqual(limits.unavailable.reason, "probeFailed");
        return;
      }
      assert.strictEqual(limits?.windows.length, 1);
      const window = limits?.windows[0];
      assert.strictEqual(window?.id, "points_pool");
      assert.strictEqual(window?.remainingUnit, "积分");
      assert.isNumber(window?.remaining);

      // The second read must come from the cache, byte-identical.
      const cached = yield* readInstanceUsageLimits(settings, "codex_workbuddy");
      assert.deepStrictEqual(cached, limits);
    }).pipe(Effect.provide(layers)),
  );

  it.live("kimi probe reports the prepaid balance with its cash/voucher split", () => {
    const requests: Array<{ url: string; authorization?: string | undefined }> = [];
    return Effect.gen(function* () {
      clearUsageQuotaProbeCache();
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.writeFileString(
        path.join(home, "settings.json"),
        JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: "sk-test" } }),
      );
      const settings = {
        providerInstances: { claude_kimi: { driver: "claudeAgent", config: { homePath: home } } },
      } as never;
      const limits = yield* readInstanceUsageLimits(settings, "claude_kimi");
      assert.isUndefined(limits?.unavailable);
      const window = limits?.windows[0];
      assert.strictEqual(window?.id, "balance");
      assert.strictEqual(window?.remaining, 59.09);
      assert.strictEqual(window?.remainingUnit, "元");
      assert.include(window?.label ?? "", "现金 47.05");
      assert.include(window?.label ?? "", "代金券 12.05");
      assert.deepStrictEqual(requests, [
        { url: "https://api.moonshot.cn/v1/users/me/balance", authorization: "Bearer sk-test" },
      ]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        stubClient(
          {
            data: {
              available_balance: 59.092506,
              cash_balance: 47.046238,
              voucher_balance: 12.046269,
            },
          },
          requests,
        ),
      ),
    );
  });

  it.live(
    "kimi_cli reads native token without a claude_kimi instance, then falls back when expired",
    () => {
      const requests: Array<{ url: string; authorization?: string | undefined }> = [];
      return Effect.gen(function* () {
        clearUsageQuotaProbeCache();
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped();
        const credentialDir = path.join(home, ".kimi", "credentials");
        yield* fileSystem.makeDirectory(credentialDir, { recursive: true });
        const settings = { providerInstances: { kimi_cli: { driver: "acpRegistry" } } } as never;
        const originalHome = process.env.HOME;
        process.env.HOME = home;
        try {
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          yield* fileSystem.writeFileString(
            path.join(credentialDir, "kimi-code.json"),
            JSON.stringify({ access_token: "native-key", expires_at: nowMs / 1000 + 900 }),
          );
          const native = yield* readInstanceUsageLimits(settings, "kimi_cli");
          assert.deepStrictEqual(
            native?.windows.map((window) => window.usedPercent),
            [25],
          );
          assert.deepStrictEqual(requests, [
            { url: "https://api.kimi.com/coding/v1/usages", authorization: "Bearer native-key" },
          ]);

          clearUsageQuotaProbeCache();
          yield* fileSystem.writeFileString(
            path.join(credentialDir, "kimi-code.json"),
            JSON.stringify({ access_token: "expired-key", expires_at: 1 }),
          );
          const fallbackHome = path.join(home, ".claude-kimi");
          yield* fileSystem.makeDirectory(fallbackHome);
          yield* fileSystem.writeFileString(
            path.join(fallbackHome, "settings.json"),
            JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: "stable-key" } }),
          );
          const fallback = yield* readInstanceUsageLimits(settings, "kimi_cli");
          assert.deepStrictEqual(
            fallback?.windows.map((window) => window.usedPercent),
            [25],
          );
          assert.deepStrictEqual(requests[1], {
            url: "https://api.kimi.com/coding/v1/usages",
            authorization: "Bearer stable-key",
          });
        } finally {
          if (originalHome === undefined) delete process.env.HOME;
          else process.env.HOME = originalHome;
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(stubClient({ usages: { limit_5h: { used_ratio: 0.25 } } }, requests)),
      );
    },
  );

  it.live("kimi_cli prefers ~/.kimi-code credentials over legacy ~/.kimi credentials", () => {
    const requests: Array<{ url: string; authorization?: string | undefined }> = [];
    return Effect.gen(function* () {
      clearUsageQuotaProbeCache();
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped();
      const legacyDir = path.join(home, ".kimi", "credentials");
      const newDir = path.join(home, ".kimi-code", "credentials");
      yield* fileSystem.makeDirectory(legacyDir, { recursive: true });
      yield* fileSystem.makeDirectory(newDir, { recursive: true });
      const settings = { providerInstances: { kimi_cli: { driver: "acpRegistry" } } } as never;
      const originalHome = process.env.HOME;
      process.env.HOME = home;
      try {
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        yield* fileSystem.writeFileString(
          path.join(legacyDir, "kimi-code.json"),
          JSON.stringify({ access_token: "legacy-key", expires_at: nowMs / 1000 + 900 }),
        );
        yield* fileSystem.writeFileString(
          path.join(newDir, "kimi-code.json"),
          JSON.stringify({ access_token: "new-key", expires_at: nowMs / 1000 + 900 }),
        );
        yield* readInstanceUsageLimits(settings, "kimi_cli");
        assert.deepStrictEqual(requests[0], {
          url: "https://api.kimi.com/coding/v1/usages",
          authorization: "Bearer new-key",
        });

        clearUsageQuotaProbeCache();
        yield* fileSystem.writeFileString(
          path.join(newDir, "kimi-code.json"),
          JSON.stringify({ access_token: "expired-new", expires_at: 1 }),
        );
        yield* readInstanceUsageLimits(settings, "kimi_cli");
        assert.deepStrictEqual(requests[1], {
          url: "https://api.kimi.com/coding/v1/usages",
          authorization: "Bearer legacy-key",
        });
      } finally {
        if (originalHome === undefined) delete process.env.HOME;
        else process.env.HOME = originalHome;
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(stubClient({ usages: { limit_5h: { used_ratio: 0.25 } } }, requests)),
    );
  });

  it.live("deepseek probe reports the CNY prepaid balance with its top-up/granted split", () => {
    const requests: Array<{ url: string; authorization?: string | undefined }> = [];
    return Effect.gen(function* () {
      clearUsageQuotaProbeCache();
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.writeFileString(
        path.join(home, "settings.json"),
        JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: "sk-ds" } }),
      );
      const settings = {
        providerInstances: {
          claude_deepseek: { driver: "claudeAgent", config: { homePath: home } },
        },
      } as never;
      const limits = yield* readInstanceUsageLimits(settings, "claude_deepseek");
      assert.isUndefined(limits?.unavailable);
      const window = limits?.windows[0];
      assert.strictEqual(window?.id, "balance");
      assert.strictEqual(window?.remaining, 120.37);
      assert.strictEqual(window?.remainingUnit, "元");
      assert.include(window?.label ?? "", "充值 120.37");
      assert.notInclude(window?.label ?? "", "赠送");
      assert.notInclude(window?.label ?? "", "余额不足");
      assert.deepStrictEqual(requests, [
        { url: "https://api.deepseek.com/user/balance", authorization: "Bearer sk-ds" },
      ]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        stubClient(
          {
            is_available: true,
            balance_infos: [
              {
                currency: "CNY",
                total_balance: "120.37",
                granted_balance: "0.00",
                topped_up_balance: "120.37",
              },
            ],
          },
          requests,
        ),
      ),
    );
  });

  it.live("deepseek probe flags an unavailable (exhausted) account and shows grants", () => {
    const requests: Array<{ url: string; authorization?: string | undefined }> = [];
    return Effect.gen(function* () {
      clearUsageQuotaProbeCache();
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.writeFileString(
        path.join(home, "settings.json"),
        JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: "sk-ds" } }),
      );
      const settings = {
        providerInstances: {
          claude_deepseek: { driver: "claudeAgent", config: { homePath: home } },
        },
      } as never;
      const window = (yield* readInstanceUsageLimits(settings, "claude_deepseek"))?.windows[0];
      assert.strictEqual(window?.remaining, 0.5);
      assert.include(window?.label ?? "", "赠送 0.50");
      assert.include(window?.label ?? "", "余额不足");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        stubClient(
          {
            is_available: false,
            balance_infos: [
              {
                currency: "CNY",
                total_balance: "0.50",
                granted_balance: "0.50",
                topped_up_balance: "0.00",
              },
            ],
          },
          requests,
        ),
      ),
    );
  });

  const minimaxInstance = (dataDir: string) =>
    ({ providerInstances: { minimax: { driver: "minimax", config: { dataDir } } } }) as never;
  const minimaxYaml = (key: string) =>
    `defaultModel: x\nminimax_api:\n  apiKey: ${key}\nminimaxModelSource: minimax_api_key\n`;

  it.live("minimax probe maps the 5-hour percent window and an unlimited weekly window", () => {
    const requests: Array<{ url: string; authorization?: string | undefined }> = [];
    return Effect.gen(function* () {
      clearUsageQuotaProbeCache();
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dataDir = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.writeFileString(
        path.join(dataDir, "config.yaml"),
        minimaxYaml("sk-cp-test"),
      );
      const limits = yield* readInstanceUsageLimits(minimaxInstance(dataDir), "minimax");
      assert.isUndefined(limits?.unavailable);
      assert.strictEqual(limits?.windows.length, 2);
      const [fiveHour, weekly] = limits?.windows ?? [];
      assert.strictEqual(fiveHour?.id, "five_hour");
      assert.strictEqual(fiveHour?.usedPercent, 1);
      assert.strictEqual(fiveHour?.resetsAt, "2026-10-03T14:40:00.000Z");
      assert.strictEqual(weekly?.id, "weekly");
      assert.strictEqual(weekly?.usedPercent, 0);
      assert.include(weekly?.label ?? "", "无限制");
      assert.isUndefined(weekly?.resetsAt);
      assert.deepStrictEqual(requests, [
        {
          url: "https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains",
          authorization: "Bearer sk-cp-test",
        },
      ]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        stubClient(
          {
            base_resp: { status_code: 0, status_msg: "success" },
            model_remains: [
              {
                model_name: "general",
                end_time: 1791038400000,
                weekly_end_time: 1791129600000,
                current_interval_status: 1,
                current_interval_remaining_percent: 99,
                current_weekly_status: 3,
                current_weekly_remaining_percent: 100,
              },
              { model_name: "video", current_interval_status: 3 },
            ],
          },
          requests,
        ),
      ),
    );
  });

  it.live("minimax probe degrades to probeFailed when config.yaml holds no key", () =>
    Effect.gen(function* () {
      clearUsageQuotaProbeCache();
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dataDir = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.writeFileString(path.join(dataDir, "config.yaml"), "defaultModel: x\n");
      const limits = yield* readInstanceUsageLimits(minimaxInstance(dataDir), "minimax");
      assert.strictEqual(limits?.unavailable?.reason, "probeFailed");
      assert.strictEqual(limits?.windows.length, 0);
    }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  // The legacy→ACP migration renamed the driver to acpRegistry and moved
  // dataDir into the instance environment; the probe must keep up.
  it.live(
    "minimax probe still runs for the migrated acpRegistry instance via MINIMAX_DATA_DIR",
    () => {
      const requests: Array<{ url: string; authorization?: string | undefined }> = [];
      return Effect.gen(function* () {
        clearUsageQuotaProbeCache();
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dataDir = yield* fileSystem.makeTempDirectoryScoped();
        yield* fileSystem.writeFileString(
          path.join(dataDir, "config.yaml"),
          minimaxYaml("sk-cp-acp"),
        );
        const settings = {
          providerInstances: {
            minimax: {
              driver: "acpRegistry",
              environment: [{ name: "MINIMAX_DATA_DIR", value: dataDir }],
            },
          },
        } as never;
        const limits = yield* readInstanceUsageLimits(settings, "minimax");
        assert.isUndefined(limits?.unavailable);
        assert.strictEqual(limits?.windows.length, 2);
        assert.deepStrictEqual(requests, [
          {
            url: "https://www.minimaxi.com/v1/api/openplatform/coding_plan/remains",
            authorization: "Bearer sk-cp-acp",
          },
        ]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          stubClient(
            {
              base_resp: { status_code: 0, status_msg: "success" },
              model_remains: [
                {
                  model_name: "general",
                  current_interval_status: 3,
                  current_weekly_status: 3,
                },
              ],
            },
            requests,
          ),
        ),
      );
    },
  );

  it.live("factory probe is selected for the migrated acpRegistry instance", () =>
    Effect.gen(function* () {
      const previousKey = process.env.FACTORY_API_KEY;
      delete process.env.FACTORY_API_KEY;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (previousKey !== undefined) process.env.FACTORY_API_KEY = previousKey;
        }),
      );
      clearUsageQuotaProbeCache();
      const settings = {
        providerInstances: { factory: { driver: "acpRegistry" } },
      } as never;
      // No etcd env and no FACTORY_API_KEY: the probe must be selected (not
      // "unsupported") and stop at the missing-key guard. Pointing the etcd
      // env at the real resolver would reach live etcd and the Factory API,
      // so the env-variable path stays covered by the minimax test above.
      const limits = yield* readInstanceUsageLimits(settings, "factory");
      assert.isDefined(limits);
      assert.strictEqual(limits?.unavailable?.reason, "probeFailed");
      assert.include(limits?.unavailable?.message ?? "", "缺少可用的 API key");
    }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  it.live("antigravity quota keeps pooled windows and drops the All Models list", () =>
    Effect.sync(() => {
      const stable = {
        groups: [
          {
            displayName: "All Models",
            buckets: [
              {
                bucketId: "claude-sonnet-4-6",
                displayName: "Claude Sonnet 4.6 (Thinking)",
                remainingFraction: 1,
                resetTime: "2026-11-29T08:04:00Z",
              },
              {
                bucketId: "claude-opus-4-6-thinking",
                displayName: "Claude Opus 4.6 (Thinking)",
                remainingFraction: 1,
                resetTime: "2026-11-29T08:04:00Z",
              },
              {
                bucketId: "gpt-oss-120b-medium",
                displayName: "GPT-OSS 120B (Medium)",
                remainingFraction: 1,
                resetTime: "2026-11-29T08:04:00Z",
              },
            ],
          },
        ],
      };
      const daily = {
        groups: [
          {
            displayName: "Gemini Models",
            buckets: [
              {
                bucketId: "gemini-weekly",
                window: "weekly",
                remainingFraction: 0.72181946,
                resetTime: "2026-12-03T10:40:23Z",
              },
              {
                bucketId: "gemini-5h",
                window: "5h",
                remainingFraction: 0.009602667,
                resetTime: "2026-11-29T04:21:18Z",
              },
            ],
          },
          {
            displayName: "Claude and GPT models",
            buckets: [
              {
                bucketId: "3p-weekly",
                window: "weekly",
                remainingFraction: 1,
                resetTime: "2026-12-06T03:10:34Z",
              },
              {
                bucketId: "3p-5h",
                window: "5h",
                remainingFraction: 1,
                resetTime: "2026-11-29T08:10:34Z",
              },
            ],
          },
        ],
      };
      const windows = antigravityQuotaWindows([daily, stable]);
      assert.deepStrictEqual(
        windows.map((window) => window.id),
        ["gemini-weekly", "gemini-5h", "3p-weekly", "3p-5h"],
      );
      const byId = new Map(windows.map((window) => [window.id, window]));
      assert.strictEqual(byId.get("gemini-5h")?.label, "Gemini 5 小时额度");
      assert.strictEqual(byId.get("gemini-5h")?.kind, "session");
      assert.strictEqual(byId.get("gemini-5h")?.usedPercent, 99);
      assert.strictEqual(byId.get("gemini-5h")?.windowDurationMins, 300);
      assert.strictEqual(byId.get("gemini-weekly")?.label, "Gemini 周额度");
      assert.strictEqual(byId.get("gemini-weekly")?.usedPercent, 27.8);
      assert.strictEqual(byId.get("3p-5h")?.label, "Claude/GPT 5 小时额度");
      assert.strictEqual(byId.get("3p-weekly")?.label, "Claude/GPT 周额度");

      const modelList = antigravityQuotaWindows([stable]);
      assert.deepStrictEqual(
        modelList.map((window) => window.label),
        [
          "Claude Sonnet 4.6 (Thinking) 额度",
          "Claude Opus 4.6 (Thinking) 额度",
          "GPT-OSS 120B (Medium) 额度",
        ],
      );

      const merged = antigravityQuotaWindows([
        {
          buckets: [
            { bucketId: "gemini-5h", window: "5h", remainingFraction: 1 },
            { bucketId: "disabled", window: "5h", remainingFraction: 0, disabled: true },
          ],
        },
        {
          buckets: [{ bucketId: "gemini-5h", window: "5h", remainingFraction: 0.5 }],
        },
      ]);
      assert.strictEqual(merged.length, 1);
      assert.strictEqual(merged[0]?.usedPercent, 50);
    }),
  );

  it.live("antigravity probe reads the instance profile under stateDir", () =>
    Effect.gen(function* () {
      clearUsageQuotaProbeCache();
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fileSystem.makeTempDirectoryScoped();
      const settings = {
        providerInstances: { antigravity: { driver: "antigravity" } },
      } as never;

      // Without a state dir the profile cannot be located.
      const unresolved = yield* readInstanceUsageLimits(settings, "antigravity");
      assert.strictEqual(unresolved?.unavailable?.reason, "probeFailed");

      clearUsageQuotaProbeCache();
      const profile = antigravityProfileDirectory(stateDir, "antigravity");
      yield* fileSystem.makeDirectory(path.join(profile, "antigravity-acp"), { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(profile, "antigravity-acp", "acp_token.json"),
        '{"client_id":"","refresh_token":""}',
      );
      const signedOut = yield* readInstanceUsageLimits(settings, "antigravity", { stateDir });
      assert.strictEqual(signedOut?.unavailable?.reason, "probeFailed");
      assert.include(signedOut?.unavailable?.message ?? "", "未登录");

      // No token file at all (fresh profile): signed out, not a probe crash.
      clearUsageQuotaProbeCache();
      yield* fileSystem.remove(path.join(profile, "antigravity-acp", "acp_token.json"));
      const noToken = yield* readInstanceUsageLimits(settings, "antigravity", { stateDir });
      assert.strictEqual(noToken?.unavailable?.reason, "probeFailed");
      assert.include(noToken?.unavailable?.message ?? "", "未登录");

      // A stale CLI token and no CLI to renew it: expired, not a probe crash.
      clearUsageQuotaProbeCache();
      yield* fileSystem.writeFileString(
        path.join(profile, "antigravity-acp", "antigravity-oauth-token"),
        STALE_CLI_TOKEN,
      );
      const expired = yield* readInstanceUsageLimits(settings, "antigravity", { stateDir });
      assert.strictEqual(expired?.unavailable?.reason, "probeFailed");
      assert.include(expired?.unavailable?.message ?? "", "已过期");
    }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  it.live("antigravity probe renews a stale CLI sign-in through the instance's CLI", () =>
    Effect.gen(function* () {
      // Hermetic egress: the quota fetch that follows the renewal ends at a dropped tunnel.
      yield* droppedTunnelExit;
      clearUsageQuotaProbeCache();
      const stateDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const { tokenFile, stub } = staleCliProfile(stateDir);
      const settings = {
        providerInstances: { antigravity_yx: { driver: "antigravity" } },
      } as never;

      const limits = yield* readInstanceUsageLimits(settings, "antigravity_yx", { stateDir }).pipe(
        installationWith(stub.path),
      );

      // The instance's own CLI renewed the sign-in and the token stage passed:
      // only the dropped tunnel keeps the quota fetch from answering.
      assert.strictEqual(readAccessToken(tokenFile), "renewed-token");
      assert.deepStrictEqual(
        readStubAcpLog(stub.log).map((entry) => entry.method),
        ["initialize", "authenticate"],
      );
      assert.strictEqual(limits?.unavailable?.reason, "probeFailed");
      assert.include(limits?.unavailable?.message ?? "", "未返回额度窗口");
    }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  it.live("antigravity probe asks no CLI about a live CLI sign-in", () =>
    Effect.gen(function* () {
      yield* droppedTunnelExit;
      clearUsageQuotaProbeCache();
      const stateDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const { tokenFile, stub } = staleCliProfile(stateDir);
      writeLiveCliToken(tokenFile);
      const settings = {
        providerInstances: { antigravity_yx: { driver: "antigravity" } },
      } as never;

      const limits = yield* readInstanceUsageLimits(settings, "antigravity_yx", { stateDir }).pipe(
        installationWith(stub.path),
      );

      // The stored sign-in carried the token stage; only the dropped tunnel
      // keeps the quota fetch from answering.
      assert.include(limits?.unavailable?.message ?? "", "未返回额度窗口");
      assert.deepStrictEqual(readStubAcpLog(stub.log), []);
    }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  it.live("antigravity probe starts no CLI for a disabled instance", () =>
    Effect.gen(function* () {
      yield* droppedTunnelExit;
      clearUsageQuotaProbeCache();
      const stateDir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const { tokenFile, stub } = staleCliProfile(stateDir);
      const settings = {
        providerInstances: { antigravity_yx: { driver: "antigravity", enabled: false } },
      } as never;

      const limits = yield* readInstanceUsageLimits(settings, "antigravity_yx", { stateDir }).pipe(
        installationWith(stub.path),
      );

      assert.include(limits?.unavailable?.message ?? "", "已过期");
      assert.strictEqual(readAccessToken(tokenFile), "ya29.stale");
      assert.deepStrictEqual(readStubAcpLog(stub.log), []);
    }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  it.live(
    "antigravity probe reports an exit tunnel dropped before the TLS handshake instead of crashing",
    () => {
      // The exit's node drops the tunnel right after CONNECT. The TLS socket's
      // `error` for that has no listener on main, which kills the server process.
      return Effect.gen(function* () {
        yield* droppedTunnelExit;
        clearUsageQuotaProbeCache();
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const stateDir = yield* fileSystem.makeTempDirectoryScoped();
        const profile = antigravityProfileDirectory(stateDir, "antigravity");
        yield* fileSystem.makeDirectory(path.join(profile, "antigravity-acp"), { recursive: true });
        yield* fileSystem.writeFileString(
          path.join(profile, "antigravity-acp", "acp_token.json"),
          JSON.stringify({ client_id: "id", client_secret: "secret", refresh_token: "refresh" }),
        );
        const settings = {
          providerInstances: { antigravity: { driver: "antigravity" } },
        } as never;
        const limits = yield* readInstanceUsageLimits(settings, "antigravity", { stateDir });
        assert.strictEqual(limits?.unavailable?.reason, "probeFailed");
        assert.include(limits?.unavailable?.message ?? "", "reset");
      }).pipe(Effect.scoped, Effect.provide(layers));
    },
  );

  it.live("kiro probe is selected for acpRegistry instance with commandPath", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const previousHome = process.env.HOME;
      process.env.HOME = yield* fileSystem.makeTempDirectoryScoped();
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (previousHome === undefined) {
            delete process.env.HOME;
          } else {
            process.env.HOME = previousHome;
          }
        }),
      );
      clearUsageQuotaProbeCache();
      const settings = {
        providerInstances: {
          kiro: {
            driver: "acpRegistry",
            config: { commandPath: "/usr/bin/kiro-cli" },
          },
        },
      } as never;

      // Probe is selected (not "unsupported"), but without kiro-cli DB it fails.
      const limits = yield* readInstanceUsageLimits(settings, "kiro");
      assert.isDefined(limits);
      assert.strictEqual(limits?.unavailable?.reason, "probeFailed");
      assert.include(limits?.unavailable?.message ?? "", "未登录");
    }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  it.live("gemini_app reads cached session, weekly, and credits windows", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped();
      const cachePath = path.join(dir, "quota-cache.json");
      const checkedAt = "2026-12-28T14:58:30.602Z";
      yield* fileSystem.writeFileString(
        cachePath,
        JSON.stringify({
          ok: true,
          checkedAt,
          windows: [
            {
              id: "gemini_session",
              kind: "session",
              label: "当前用量",
              usedPercent: 4.0,
              resetsAt: "2026-12-28T19:03:00Z",
            },
            {
              id: "gemini_weekly",
              kind: "weekly",
              label: "每周限额",
              usedPercent: 0.0,
              resetsAt: "2027-01-04T14:03:00Z",
            },
            {
              id: "gemini_credits",
              kind: "other",
              label: "AI 点数",
              usedPercent: 0,
              remaining: 0,
              remainingUnit: "点数",
            },
          ],
        }),
      );
      clearUsageQuotaProbeCache();
      const settings = {
        providerInstances: {
          gemini_app: {
            driver: "acpRegistry",
            environment: [{ name: "GEMINI_ACP_QUOTA_CACHE", value: cachePath }],
          },
        },
      } as never;

      const limits = yield* readInstanceUsageLimits(settings, "gemini_app");
      assert.isDefined(limits);
      assert.isUndefined(limits?.unavailable);
      assert.strictEqual(limits?.checkedAt, checkedAt);
      assert.deepStrictEqual(
        limits?.windows.map((w) => [w.id, w.kind, w.usedPercent, w.remaining, w.remainingUnit]),
        [
          ["gemini_session", "session", 4, undefined, undefined],
          ["gemini_weekly", "weekly", 0, undefined, undefined],
          ["gemini_credits", "other", 0, 0, "点数"],
        ],
      );
      assert.strictEqual(limits?.windows[0]?.resetsAt, "2026-12-28T19:03:00Z");
      assert.strictEqual(limits?.windows[1]?.resetsAt, "2027-01-04T14:03:00Z");
    }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  it.live("arbitrary acpRegistry instance running gemini-acp routes to geminiApp probe", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const previousHome = process.env.HOME;
      process.env.HOME = yield* fileSystem.makeTempDirectoryScoped();
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (previousHome === undefined) {
            delete process.env.HOME;
          } else {
            process.env.HOME = previousHome;
          }
        }),
      );
      clearUsageQuotaProbeCache();
      const settings = {
        providerInstances: {
          acp_gemini_mac32: {
            driver: "acpRegistry",
            config: {
              source: "local",
              commandPath: "/home/ubuntu/.local/bin/gemini-acp",
            },
          },
        },
      } as never;

      const limits = yield* readInstanceUsageLimits(settings, "acp_gemini_mac32");
      assert.isDefined(limits);
      assert.strictEqual(limits?.unavailable?.reason, "probeFailed");
      assert.include(limits?.unavailable?.message ?? "", "Gemini 额度缓存");
    }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  it.live("gemini_app refresh executes fetch script and falls back to cache on failure", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fileSystem.makeTempDirectoryScoped();
      const cachePath = path.join(dir, "quota-cache.json");
      const okFetchPath = path.join(dir, "fetch-ok.sh");
      const failFetchPath = path.join(dir, "fetch-fail.sh");
      yield* fileSystem.writeFileString(
        okFetchPath,
        `#!/bin/sh\ncat > ${JSON.stringify(cachePath)} <<'JSON'\n{"ok":true,"checkedAt":"2026-12-28T15:10:00Z","windows":[{"id":"gemini_session","kind":"session","label":"当前用量","usedPercent":12}]}\nJSON\n`,
      );
      yield* fileSystem.chmod(okFetchPath, 0o755);
      yield* fileSystem.writeFileString(failFetchPath, "#!/bin/sh\necho boom >&2\nexit 1\n");
      yield* fileSystem.chmod(failFetchPath, 0o755);

      clearUsageQuotaProbeCache();
      const okSettings = {
        providerInstances: {
          gemini_app: {
            driver: "acpRegistry",
            environment: [
              { name: "GEMINI_ACP_QUOTA_CACHE", value: cachePath },
              { name: "GEMINI_ACP_QUOTA_FETCH", value: okFetchPath },
            ],
          },
        },
      } as never;
      const refreshed = yield* readInstanceUsageLimits(okSettings, "gemini_app", { refresh: true });
      assert.strictEqual(refreshed?.checkedAt, "2026-12-28T15:10:00Z");
      assert.strictEqual(refreshed?.windows[0]?.usedPercent, 12);

      clearUsageQuotaProbeCache();
      const failSettings = {
        providerInstances: {
          gemini_app: {
            driver: "acpRegistry",
            environment: [
              { name: "GEMINI_ACP_QUOTA_CACHE", value: cachePath },
              { name: "GEMINI_ACP_QUOTA_FETCH", value: failFetchPath },
            ],
          },
        },
      } as never;
      const fallback = yield* readInstanceUsageLimits(failSettings, "gemini_app", {
        refresh: true,
      });
      assert.isUndefined(fallback?.unavailable);
      assert.strictEqual(fallback?.checkedAt, "2026-12-28T15:10:00Z");
      assert.strictEqual(fallback?.windows[0]?.usedPercent, 12);
    }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  it.live(
    "zcode instance routes to zcodeAcp probe (not kiro) and falls back on HTTP 200 auth rejection",
    () =>
      Effect.gen(function* () {
        const crypto = yield* Effect.promise(() => import("node:crypto"));
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fileSystem.makeTempDirectoryScoped();
        const v2Dir = path.join(dir, "v2");
        yield* fileSystem.makeDirectory(v2Dir, { recursive: true });
        const secret = "s".repeat(64);
        const key = crypto.createHash("sha256").update(secret).digest();
        const fingerprint = crypto.createHash("sha256").update(key).digest("hex").slice(0, 24);
        const iv = crypto.randomBytes(12);
        const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
        const ct = Buffer.concat([cipher.update("oauth-jwt-ok", "utf8"), cipher.final()]);
        const tag = cipher.getAuthTag();
        const encJwt = `enc:v2:env:${fingerprint}:${iv.toString("base64url")}.${tag.toString("base64url")}.${ct.toString("base64url")}`;
        yield* fileSystem.writeFileString(path.join(dir, "credential-secret"), secret);
        yield* fileSystem.writeFileString(
          path.join(v2Dir, "acp-accounts.json"),
          JSON.stringify({ version: 1, accounts: { bigmodel: { apiKey: "stale-key" } } }),
        );
        yield* fileSystem.writeFileString(
          path.join(v2Dir, "credentials.json"),
          JSON.stringify({ "oauth:bigmodel:access_token": encJwt }),
        );

        const seenAuth: string[] = [];
        const zcodeLayers = Layer.mergeAll(
          probeServices,
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((request) => {
              const auth = request.headers.authorization ?? "";
              seenAuth.push(auth);
              const body =
                auth === "Bearer stale-key"
                  ? { success: false, code: 1000, msg: "token expired" }
                  : {
                      success: true,
                      code: 200,
                      data: {
                        limits: [
                          { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 18 },
                          { type: "TOKENS_LIMIT", unit: 6, number: 7, percentage: 42 },
                          {
                            type: "TIME_LIMIT",
                            unit: 5,
                            currentValue: 12,
                            usage: 100,
                            percentage: 12,
                          },
                        ],
                      },
                    };
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  new Response(JSON.stringify(body), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  }),
                ),
              );
            }),
          ),
        );

        clearUsageQuotaProbeCache();
        const settings = {
          providerInstances: {
            zcode: {
              driver: "acpRegistry",
              environment: [{ name: "ZCODE_HOME", value: dir }],
              config: { source: "local", commandPath: "/home/ubuntu/.local/bin/zcode-acp" },
            },
          },
        } as never;

        const limits = yield* readInstanceUsageLimits(settings, "zcode").pipe(
          Effect.provide(zcodeLayers),
        );
        assert.isUndefined(limits?.unavailable);
        assert.deepStrictEqual(seenAuth, ["Bearer stale-key", "Bearer oauth-jwt-ok"]);
        assert.deepStrictEqual(
          limits?.windows.map((w) => [w.id, w.kind, w.usedPercent]),
          [
            ["five_hour", "session", 18],
            ["weekly_tokens", "weekly", 42],
            ["mcp_calls", "monthly", 12],
          ],
        );
      }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  it.live(
    "arbitrary acpRegistry instance running zcode-acp routes to zcodeAcp probe when unauthenticated",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const dir = yield* fileSystem.makeTempDirectoryScoped();
        clearUsageQuotaProbeCache();
        const settings = {
          providerInstances: {
            acp_zcode_local: {
              driver: "acpRegistry",
              environment: [{ name: "ZCODE_HOME", value: dir }],
              config: { source: "local", commandPath: "/home/ubuntu/.local/bin/zcode-acp" },
            },
          },
        } as never;

        const limits = yield* readInstanceUsageLimits(settings, "acp_zcode_local");
        assert.strictEqual(limits?.unavailable?.reason, "probeFailed");
        assert.include(limits?.unavailable?.message ?? "", "ZCode");
      }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  // The glmuse dashboard indexes keys by their 28-char prefix; the probe must
  // send exactly that and never the full key.
  const glmCodingKey = "a".repeat(24) + "." + "b".repeat(24);
  const requestBodyText = (body: unknown): string => {
    if (typeof body === "string") return body;
    if (body instanceof Uint8Array) return new TextDecoder().decode(body);
    const inner = (body as { body?: unknown } | null | undefined)?.body;
    if (inner instanceof Uint8Array) return new TextDecoder().decode(inner);
    return body === undefined || body === null ? "" : JSON.stringify(body);
  };
  const glmCodingHome = (fileSystem: FileSystem.FileSystem, path: Path.Path) =>
    Effect.gen(function* () {
      const home = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.writeFileString(
        path.join(home, "settings.json"),
        JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: glmCodingKey } }),
      );
      return home;
    });
  const glmCodingSettings = (home: string) =>
    ({
      providerInstances: {
        claude_glm_coding: { driver: "claudeAgent", config: { homePath: home } },
      },
    }) as never;

  it.live("glm_coding probe reads lanes and the settled plan allowance from glmuse", () => {
    const requests: Array<{ url: string; authorization?: string | undefined; body?: unknown }> = [];
    return Effect.gen(function* () {
      clearUsageQuotaProbeCache();
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* glmCodingHome(fileSystem, path);
      const limits = yield* readInstanceUsageLimits(glmCodingSettings(home), "claude_glm_coding");
      assert.isUndefined(limits?.unavailable);
      assert.deepStrictEqual(
        limits?.windows.map((window) => [window.id, window.label, window.usedPercent]),
        [
          ["five_hour", "5 小时窗口", 7],
          ["weekly_tokens", "周 token 配额", 76],
          ["mcp_calls", "MCP 调用（91/4000 次）", 2],
          ["plan_allowance", "总额度（12月10日 到期）", 37.4],
        ],
      );
      const [fiveHour, , , plan] = limits?.windows ?? [];
      assert.strictEqual(fiveHour?.windowDurationMins, 300);
      assert.strictEqual(
        fiveHour?.resetsAt,
        DateTime.formatIso(DateTime.makeUnsafe(1795680974673)),
      );
      // The dashboard's own `remaining` (361194650) ignores settlement.
      assert.strictEqual(plan?.remaining, 361238987 - 135012109);
      assert.strictEqual(plan?.remainingUnit, "tokens");

      const bodyText = requests.map((request) => requestBodyText(request.body)).join("\n");
      assert.notInclude(bodyText, "b".repeat(21));
      assert.include(bodyText, glmCodingKey.slice(0, 28));
      assert.deepStrictEqual(
        requests.map((request) => request.url),
        ["http://glmuse.mlik.top/api/usage-by-key"],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        stubClientByRoute(
          [
            {
              prefix: "http://glmuse.mlik.top/api/usage-by-key",
              body: {
                success: true,
                data: {
                  usageLimit: 361238987,
                  expireAt: "2026-12-10T15:59:59.999Z",
                  usageCount: 178641053,
                  totalUsageCount: 44337,
                  settleUsageCount: 135012109,
                  settleMonthCount: 1,
                  remaining: 361194650,
                  rate: 1,
                  quotaData: {
                    limits: [
                      {
                        type: "TOKENS_LIMIT",
                        unit: 3,
                        number: 5,
                        percentage: 7,
                        nextResetTime: 1795680974673,
                      },
                      {
                        type: "TOKENS_LIMIT",
                        unit: 6,
                        number: 1,
                        percentage: 76,
                        nextResetTime: 1796175068984,
                      },
                      {
                        type: "TIME_LIMIT",
                        unit: 5,
                        number: 1,
                        usage: 4000,
                        currentValue: 91,
                        remaining: 3909,
                        percentage: 2,
                        nextResetTime: 1797326260984,
                      },
                    ],
                  },
                },
              },
            },
          ],
          requests,
        ),
      ),
    );
  });

  it.live("glm_coding probe charges unsettled usage at the key's rate", () => {
    const requests: Array<{ url: string; authorization?: string | undefined; body?: unknown }> = [];
    return Effect.gen(function* () {
      clearUsageQuotaProbeCache();
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* glmCodingHome(fileSystem, path);
      const limits = yield* readInstanceUsageLimits(glmCodingSettings(home), "claude_glm_coding");
      const plan = limits?.windows.find((window) => window.id === "plan_allowance");
      assert.strictEqual(plan?.remaining, 1000000000 - 50000000);
      assert.strictEqual(plan?.usedPercent, 5);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        stubClientByRoute(
          [
            {
              prefix: "http://glmuse.mlik.top/api/usage-by-key",
              body: {
                success: true,
                data: {
                  usageLimit: 1000000000,
                  usageCount: 999,
                  totalUsageCount: 20000000,
                  settleMonthCount: 0,
                  rate: 2.5,
                  quotaData: { limits: [{ type: "TOKENS_LIMIT", unit: 3, percentage: 1 }] },
                },
              },
            },
          ],
          requests,
        ),
      ),
    );
  });

  it.live("glm_coding probe falls back to Zhipu lanes when the dashboard has none", () => {
    const requests: Array<{ url: string; authorization?: string | undefined; body?: unknown }> = [];
    return Effect.gen(function* () {
      clearUsageQuotaProbeCache();
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* glmCodingHome(fileSystem, path);
      const limits = yield* readInstanceUsageLimits(glmCodingSettings(home), "claude_glm_coding");
      assert.isUndefined(limits?.unavailable);
      assert.deepStrictEqual(
        limits?.windows.map((window) => window.id),
        ["five_hour"],
      );
      assert.deepStrictEqual(
        requests.map((request) => request.url),
        [
          "http://glmuse.mlik.top/api/usage-by-key",
          "https://open.bigmodel.cn/api/monitor/usage/quota/limit",
        ],
      );
    }).pipe(
      Effect.scoped,
      Effect.provide(
        stubClientByRoute(
          [
            {
              prefix: "https://open.bigmodel.cn/api/monitor/usage/quota/limit",
              body: { data: { limits: [{ unit: 3, number: 5, percentage: 40 }] } },
            },
            { prefix: "http://glmuse.mlik.top/api/usage-by-key", body: {}, status: 500 },
          ],
          requests,
        ),
      ),
    );
  });

  it.live("glm_coding probe degrades to probeFailed when both upstreams fail", () => {
    const requests: Array<{ url: string; authorization?: string | undefined; body?: unknown }> = [];
    return Effect.gen(function* () {
      clearUsageQuotaProbeCache();
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* glmCodingHome(fileSystem, path);
      const limits = yield* readInstanceUsageLimits(glmCodingSettings(home), "claude_glm_coding");
      assert.strictEqual(limits?.unavailable?.reason, "probeFailed");
      assert.strictEqual(limits?.windows.length, 0);
      assert.include(limits?.unavailable?.message ?? "", "官方额度接口");
      assert.include(limits?.unavailable?.message ?? "", "用量面板");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        stubClientByRoute(
          [
            {
              prefix: "https://open.bigmodel.cn/api/monitor/usage/quota/limit",
              body: {},
              status: 500,
            },
            { prefix: "http://glmuse.mlik.top/api/usage-by-key", body: {}, status: 500 },
          ],
          requests,
        ),
      ),
    );
  });

  it.effect("grok billing body becomes one weekly window", () =>
    Effect.sync(() => {
      const limits = grokBillingToLimits(
        {
          config: {
            creditUsagePercent: 1,
            currentPeriod: {
              type: "USAGE_PERIOD_TYPE_WEEKLY",
              start: "2026-11-25T05:22:04.939+00:00",
              end: "2026-12-02T05:22:04.939+00:00",
            },
            prepaidBalance: { val: 0 },
          },
        },
        "2026-11-28T08:00:00.000Z",
      );
      assert.strictEqual(limits?.windows.length, 1);
      assert.strictEqual(limits?.windows[0]?.id, "subscription");
      assert.strictEqual(limits?.windows[0]?.kind, "weekly");
      assert.strictEqual(limits?.windows[0]?.label, "本周额度");
      assert.strictEqual(limits?.windows[0]?.usedPercent, 1);
      assert.strictEqual(limits?.windows[0]?.resetsAt, "2026-12-02T05:22:04.939Z");
      assert.strictEqual(limits?.windows[0]?.windowDurationMins, 7 * 24 * 60);
      assert.isNull(
        grokBillingToLimits({ config: { prepaidBalance: { val: 0 } } }, "2026-11-28T08:00:00.000Z"),
      );
      const omitted = grokBillingToLimits(
        {
          config: {
            currentPeriod: {
              type: "USAGE_PERIOD_TYPE_MONTHLY",
              start: "2026-11-01T00:00:00.000Z",
              end: "2026-12-01T00:00:00.000Z",
            },
          },
        },
        "2026-11-28T08:00:00.000Z",
      );
      assert.strictEqual(omitted?.windows[0]?.kind, "monthly");
      assert.strictEqual(omitted?.windows[0]?.usedPercent, 0);
    }),
  );

  it.effect("grok probe reports a missing login instead of calling upstream", () =>
    Effect.gen(function* () {
      clearUsageQuotaProbeCache();
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.makeTempDirectoryScoped();
      const settings = {
        providerInstances: { grok: { driver: "grok", config: { homePath: home } } },
      } as never;
      const limits = yield* readInstanceUsageLimits(settings, "grok");
      assert.strictEqual(limits?.unavailable?.reason, "probeFailed");
      assert.strictEqual(limits?.windows.length, 0);
      assert.include(limits?.unavailable?.message ?? "", "auth.json");
    }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  it.effect("grok probe leaves API-key logins unsupported", () =>
    Effect.gen(function* () {
      clearUsageQuotaProbeCache();
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.writeFileString(
        path.join(home, "auth.json"),
        JSON.stringify({
          "https://accounts.x.ai/sign-in": { key: "sk-test", auth_mode: "api_key", email: "a@b.c" },
        }),
      );
      const settings = {
        providerInstances: { grok: { driver: "grok", config: { homePath: home } } },
      } as never;
      const limits = yield* readInstanceUsageLimits(settings, "grok");
      assert.strictEqual(limits?.unavailable?.reason, "unsupported");
      assert.strictEqual(limits?.windows.length, 0);
    }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  it.effect("cursor instances probe Grok Build billing instead of Cursor dashboard", () =>
    Effect.gen(function* () {
      clearUsageQuotaProbeCache();
      const fileSystem = yield* FileSystem.FileSystem;
      const home = yield* fileSystem.makeTempDirectoryScoped();
      const settings = {
        providerInstances: { cursor: { driver: "cursor", config: { grokQuotaHome: home } } },
      } as never;
      const limits = yield* readInstanceUsageLimits(settings, "cursor");
      assert.strictEqual(limits?.unavailable?.reason, "probeFailed");
      assert.strictEqual(limits?.windows.length, 0);
      assert.include(limits?.unavailable?.message ?? "", "auth.json");
    }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  /** A DeepSeek home with a key, so the probe reaches HttpClient. */
  const deepseekHome = Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fileSystem.makeTempDirectoryScoped();
    yield* fileSystem.writeFileString(
      path.join(home, "settings.json"),
      JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: "sk-ds" } }),
    );
    return {
      providerInstances: { claude_deepseek: { driver: "claudeAgent", config: { homePath: home } } },
    } as never;
  });

  it.effect("a transport failure is retried on the next read instead of staying cached", () => {
    let attempts = 0;
    const transportFailure = Layer.merge(
      probeServices,
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          attempts += 1;
          return Effect.fail(
            new HttpClientError.HttpClientError({
              reason: new HttpClientError.TransportError({ request, description: "ECONNRESET" }),
            }),
          );
        }),
      ),
    );
    return Effect.gen(function* () {
      clearUsageQuotaProbeCache();
      const settings = yield* deepseekHome;
      const first = yield* readInstanceUsageLimits(settings, "claude_deepseek");
      assert.strictEqual(first?.unavailable?.reason, "probeFailed");
      assert.strictEqual(attempts, 1);
      yield* TestClock.adjust("46 seconds");
      yield* readInstanceUsageLimits(settings, "claude_deepseek");
      assert.strictEqual(attempts, 2);
    }).pipe(Effect.scoped, Effect.provide(transportFailure));
  });

  it.effect("an HTTP answer such as 429 keeps the five-minute cache", () => {
    let attempts = 0;
    const rateLimited = Layer.merge(
      probeServices,
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => {
          attempts += 1;
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response("busy", { status: 429 })),
          );
        }),
      ),
    );
    return Effect.gen(function* () {
      clearUsageQuotaProbeCache();
      const settings = yield* deepseekHome;
      const first = yield* readInstanceUsageLimits(settings, "claude_deepseek");
      assert.strictEqual(first?.unavailable?.reason, "probeFailed");
      assert.include(first?.unavailable?.message ?? "", "429");
      yield* TestClock.adjust("46 seconds");
      yield* readInstanceUsageLimits(settings, "claude_deepseek");
      assert.strictEqual(attempts, 1);
      yield* TestClock.adjust("5 minutes");
      yield* readInstanceUsageLimits(settings, "claude_deepseek");
      assert.strictEqual(attempts, 2);
    }).pipe(Effect.scoped, Effect.provide(rateLimited));
  });

  it.effect("tianyi resources become one window per live pack, purchased first", () =>
    Effect.sync(() => {
      const checkedAt = "2026-12-05T12:00:00.000Z";
      const service = { prodId: "prod-4-1", freeOfferId: "free" };
      assert.deepStrictEqual(
        tianyiResourcesToLimits(
          [
            // The pay-as-you-go line is retired and has no balance to spend.
            {
              prodId: "prod-4-1",
              statusCd: "1100",
              offerId: "postpaid",
              balanceInit: 0,
              balanceValue: 0,
            },
            // The list answers per catalogue route, so other models arrive too.
            {
              prodId: "prod-4-0",
              statusCd: "1000",
              offerId: "other",
              balanceInit: 100,
              balanceValue: 100,
              unitName: "百万Tokens",
              expDate: "2027-03-05 19:44:26",
            },
            {
              prodId: "prod-4-1",
              statusCd: "1000",
              offerId: "free",
              balanceInit: 100,
              balanceValue: 99.9055,
              unitName: "百万Tokens",
              expDate: "2027-01-04 19:44:14",
            },
            {
              prodId: "prod-4-1",
              statusCd: "1000",
              offerId: "paid",
              balanceInit: 1000,
              balanceValue: 1000,
              unitName: "百万Tokens",
              expDate: "2027-01-04 19:43:11",
            },
          ],
          service,
          checkedAt,
        ),
        {
          checkedAt,
          windows: [
            {
              id: "pack_3",
              kind: "other",
              label: "资源包（10亿/10亿 tokens，1月4日到期）",
              usedPercent: 0,
              remaining: 1_000_000_000,
              remainingUnit: "tokens",
              total: 1_000_000_000,
            },
            {
              id: "pack_2",
              kind: "other",
              label: "免费额度（9991万/1亿 tokens，1月4日到期）",
              usedPercent: 0.1,
              remaining: 99_905_500,
              remainingUnit: "tokens",
              total: 100_000_000,
            },
          ],
        },
      );
      for (const resources of [undefined, [], [{ statusCd: "1100", balanceInit: 1 }]]) {
        assert.strictEqual(
          tianyiResourcesToLimits(resources, {}, checkedAt).unavailable?.reason,
          "probeFailed",
        );
      }
      // The service summary lists this model's live packs only: no status, no product.
      assert.strictEqual(
        tianyiResourcesToLimits([{ balanceInit: 100, balanceValue: 100 }], {}, checkedAt).windows
          .length,
        1,
      );
    }),
  );

  it.live("tianyi probe reads the resource list through the console session", () => {
    const requests: Array<RecordedRequest> = [];
    const consoleApi = "https://console.teleai.com.cn/teleai-api";
    const pack = (prodId: string, offerId: string, balance: number, expiry: string) => ({
      prodId,
      statusCd: "1000",
      offerId,
      balanceInit: balance,
      balanceValue: balance,
      unitName: "百万Tokens",
      expDate: expiry,
    });
    return Effect.gen(function* () {
      const limits = yield* tianyiConsoleProbe(yield* HttpClient.HttpClient, "oper-token");
      assert.deepStrictEqual(
        requests.map((request) => [
          request.url.slice(consoleApi.length),
          request.operToken,
          (request.body as { _tag?: string } | undefined)?._tag === "Empty"
            ? {}
            : JSON.parse(requestBodyText(request.body)),
        ]),
        [
          ["/maas-model-center/models/open-platform/mulu/routes", "oper-token", {}],
          [
            "/console/productResource/list",
            "oper-token",
            {
              server: "modelService",
              muluRoutes: ["Semantic"],
              consoleType: "0",
              pageNum: 1,
              pageSize: 100,
            },
          ],
          [
            "/console/productResource/queryProdSpecInstsForOpp",
            "oper-token",
            { muluRoute: "Semantic", prodId: "prod-4-1", pageNum: 1, pageSize: 50 },
          ],
        ],
      );
      assert.deepStrictEqual(
        limits.windows.map((window) => window.label),
        ["资源包（10亿/10亿 tokens，1月4日到期）", "免费额度（1亿/1亿 tokens，1月4日到期）"],
      );
    }).pipe(
      Effect.provide(
        stubClientByRoute(
          [
            {
              prefix: `${consoleApi}/maas-model-center/models/open-platform/mulu/routes`,
              body: {
                code: "0",
                data: {
                  items: [
                    { muluRoute: "NewSpeechModel", categoryCode: "voice" },
                    { muluRoute: "Semantic", categoryCode: "text" },
                  ],
                },
              },
            },
            {
              prefix: `${consoleApi}/console/productResource/list`,
              body: {
                code: 200,
                data: {
                  list: [
                    { prodId: "prod-4-0", websiteProdName: "Xing4.0-29B-A4B" },
                    { prodId: "prod-4-1", websiteProdName: "Xing4.1-Preview", freeOfferId: "free" },
                  ],
                },
              },
            },
            {
              prefix: `${consoleApi}/console/productResource/queryProdSpecInstsForOpp`,
              body: {
                code: 200,
                data: {
                  list: [
                    pack("prod-4-0", "other", 100, "2027-03-05 19:44:26"),
                    pack("prod-4-1", "free", 100, "2027-01-04 19:44:14"),
                    pack("prod-4-1", "paid", 1000, "2027-01-04 19:43:11"),
                  ],
                },
              },
            },
          ],
          requests,
        ),
      ),
    );
  });

  it.live("tianyi probe names an expired console session either way the console reports it", () => {
    const expired = { code: "4001", data: "令牌不能为空", msg: "401" };
    const answers: ReadonlyArray<{ readonly status: number; readonly body: unknown }> = [
      { status: 401, body: expired },
      { status: 200, body: { ...expired, code: 401 } },
    ];
    return Effect.gen(function* () {
      for (const answer of answers) {
        const error = yield* Effect.gen(function* () {
          return yield* tianyiConsoleProbe(yield* HttpClient.HttpClient, "expired");
        }).pipe(
          Effect.flip,
          Effect.provide(
            stubClientByRoute([{ prefix: "https://console.teleai.com.cn/", ...answer }], []),
          ),
        );
        assert.strictEqual(error.detail, "天翼控制台登录已过期，请更新 etcd /tianyiai/operToken");
        assert.notStrictEqual(error.transient, true);
      }
    });
  });

  it.live("tianyi probe is selected and stops at the missing session token", () =>
    Effect.gen(function* () {
      const previousHome = process.env.T3CODE_HOME;
      const previousToken = process.env.TIANYIAI_OPER_TOKEN;
      // No etcd bootstrap file under this home, so the lookup stays offline.
      process.env.T3CODE_HOME = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      delete process.env.TIANYIAI_OPER_TOKEN;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (previousHome === undefined) delete process.env.T3CODE_HOME;
          else process.env.T3CODE_HOME = previousHome;
          if (previousToken !== undefined) process.env.TIANYIAI_OPER_TOKEN = previousToken;
        }),
      );
      clearUsageQuotaProbeCache();
      const limits = yield* readInstanceUsageLimits(
        { providerInstances: { claude_tianyi: { driver: "claudeAgent" } } } as never,
        "claude_tianyi",
      );
      assert.strictEqual(limits?.unavailable?.reason, "probeFailed");
      assert.include(limits?.unavailable?.message ?? "", "控制台登录令牌");
    }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  it.effect("codebuddy resource packs keep exact balances and expiry times", () =>
    Effect.sync(() => {
      const checkedAt = "2026-12-29T12:00:00.000Z";
      const limits = codebuddyResourcesToLimits(
        {
          code: 0,
          msg: "OK",
          data: {
            Response: {
              Data: {
                TotalCount: 3,
                Accounts: [
                  {
                    PackageName: "Top-Up Pack",
                    CycleCapacitySize: 100,
                    CycleCapacityRemain: 100,
                    CycleCapacitySizePrecise: "100",
                    CycleCapacityRemainPrecise: "100",
                    CycleEndTime: "2027-01-29 10:58:05",
                    DeductionEndTime: 1801191485000,
                  },
                  {
                    PackageName: "Check-in Bonus Credits",
                    CycleCapacitySize: 25,
                    CycleCapacityRemain: 10,
                    CycleCapacityUsed: 14,
                    CycleCapacitySizePrecise: "25",
                    CycleCapacityRemainPrecise: "10.39",
                    DeductionEndTime: 1798732799000,
                  },
                  {
                    PackageName: "Bonus Pack",
                    CapacitySize: 300,
                    CapacityRemain: 300,
                    CapacitySizePrecise: "300",
                    CapacityRemainPrecise: "300",
                    CycleEndTime: "2027-03-29 12:18:09",
                    DeductionEndTime: 1806293889000,
                  },
                ],
              },
            },
          },
        },
        checkedAt,
      );
      assert.isUndefined(limits.unavailable);
      assert.deepStrictEqual(limits.windows, [
        {
          id: "pack_0",
          kind: "other",
          label: "Top-Up Pack",
          usedPercent: 0,
          remaining: 100,
          remainingUnit: "积分",
          total: 100,
          resetsAt: "2027-01-29T02:58:05.000Z",
        },
        {
          id: "pack_1",
          kind: "other",
          label: "Check-in Bonus Credits",
          usedPercent: 58.4,
          remaining: 10.39,
          remainingUnit: "积分",
          total: 25,
          resetsAt: "2026-12-31T15:59:59.000Z",
        },
        {
          id: "pack_2",
          kind: "other",
          label: "Bonus Pack",
          usedPercent: 0,
          remaining: 300,
          remainingUnit: "积分",
          total: 300,
          resetsAt: "2027-03-29T04:18:09.000Z",
        },
      ]);

      const expired = codebuddyResourcesToLimits({ code: 401, msg: "token expired" }, checkedAt);
      assert.strictEqual(expired.unavailable?.reason, "probeFailed");
      assert.include(expired.unavailable?.message ?? "", "401");
      assert.deepStrictEqual(expired.windows, []);
    }),
  );

  it.live(
    "codebuddy probe is selected instead of the kiro fallback and stops without a token",
    () =>
      Effect.gen(function* () {
        clearUsageQuotaProbeCache();
        const settings = {
          providerInstances: {
            custom_cb: {
              driver: "acpRegistry",
              config: { commandPath: "/home/ubuntu/.local/bin/codebuddy-acp" },
            },
          },
        } as never;
        const limits = yield* readInstanceUsageLimits(settings, "custom_cb");
        assert.strictEqual(limits?.unavailable?.reason, "probeFailed");
        assert.include(limits?.unavailable?.message ?? "", "CodeBuddy");
        assert.notInclude(limits?.unavailable?.message ?? "", "kiro");
      }).pipe(Effect.scoped, Effect.provide(layers)),
  );

  it.live("codebuddy probe tunnels the billing request with the instance token", () =>
    Effect.gen(function* () {
      yield* droppedTunnelExit;
      clearUsageQuotaProbeCache();
      const payload = Buffer.from(JSON.stringify({ sub: "123456" }), "utf8").toString("base64url");
      const settings = {
        providerInstances: {
          codebuddy: {
            driver: "acpRegistry",
            config: { commandPath: "/home/ubuntu/.local/bin/codebuddy-acp" },
            environment: [{ name: "CODEBUDDY_AUTH_TOKEN", value: `h.${payload}.s` }],
          },
        },
      } as never;
      const limits = yield* readInstanceUsageLimits(settings, "codebuddy");
      assert.strictEqual(limits?.unavailable?.reason, "probeFailed");
      assert.include(limits?.unavailable?.message ?? "", "reset");
    }).pipe(Effect.scoped, Effect.provide(layers)),
  );
});
