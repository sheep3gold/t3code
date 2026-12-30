// @effect-diagnostics effectSucceedWithVoid:off effectSucceedWithUndefined:off -- fork code predates these upstream style rules.
/**
 * Fork-only `/api/provider-usage-summary` HTTP route polled by zxytech hub
 * pages, with fork quota probes; a raw `HttpRouter` route (untyped JSON).
 * @module fork/usage/http
 */
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  UsageReadError,
  type UsageBucket,
  type UsageDay,
  type UsageInstanceUsage,
} from "@t3tools/contracts/usage";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import {
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentScopeRequired,
} from "../../auth/http.ts";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../../config.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as UsageLimitSources from "../../usage/UsageLimitSources.ts";
import * as UsageService from "../../usage/UsageService.ts";
import { usageLimitsAreStale } from "./usageFreshness.ts";
import {
  dayInZone,
  daySpan,
  foldDailyUsage,
  foldDailyUsageByProvider,
  foldModelRanking,
  isDay,
  shiftDay,
} from "./usageHistory.ts";
import {
  GEMMA_USAGE_PROVIDER_ID,
  LOCAL_GEMMA_INSTANCE_ID,
  gemmaHistorySlice,
  gemmaUsageIdentity,
  isLocalGemmaProvider,
  readGemmaUsage,
} from "./gemmaUsage.ts";
import {
  foldGatewayInstanceUsage,
  gatewayUsageBuckets,
  mergeInstanceUsage,
  readGatewayUsage,
  type GatewayUsageSnapshot,
} from "./gatewayUsage.ts";
import { hasUsageProbe, readInstanceUsageLimits } from "./usageQuotaProbe.ts";
import {
  foldInstanceUsage,
  isGrokQuotaModel,
  readCountedTurns,
  uncoveredTurnBuckets,
  usageReportsTokens,
} from "./localTurnUsage.ts";
import {
  foldZcodeInstanceUsage,
  isZcodeUsageInstance,
  readZcodeUsage,
  zcodeUsageBuckets,
  type ZcodeUsageSnapshot,
} from "./zcodeUsage.ts";
import {
  codebuddyUsageBuckets,
  foldCodebuddyInstanceUsage,
  isCodebuddyUsageInstance,
  readCodebuddyUsage,
  type CodebuddyUsageSnapshot,
} from "./codebuddyUsage.ts";

const PROVIDER_USAGE_SUMMARY_PATH = "/api/provider-usage-summary";

/** Longest trailing window the daily history fold serves. */
const PROVIDER_USAGE_HISTORY_MAX_DAYS = 90;

/** Trailing window the summary attributes to each configured instance. */
const PROVIDER_USAGE_SUMMARY_DAYS = 7;

/** Days bucket into this zone so a turn lands on the day the user experienced. */
const PROVIDER_USAGE_HISTORY_TIME_ZONE = "Asia/Shanghai";

/** The log read already degrades to null, so this only has to carry the value. */
const readGemma = Effect.promise(() => readGemmaUsage());
const readGateway = Effect.promise(() => readGatewayUsage());
const readZcode = (zcodeHome?: string) =>
  Effect.promise(() => readZcodeUsage(zcodeHome === undefined ? undefined : { zcodeHome }));
const readCodebuddy = (codebuddyHome?: string) =>
  Effect.promise(() =>
    readCodebuddyUsage(codebuddyHome === undefined ? undefined : { codebuddyHome }),
  );

const layerProviderUsageSummaryRoute = HttpRouter.add(
  "GET",
  PROVIDER_USAGE_SUMMARY_PATH,
  Effect.gen(function* () {
    // Hubs proxy this sanitized summary behind an nginx IP allowlist, so no
    // credentials is allowed; present credentials need the orchestration read
    // scope, and invalid ones still fail instead of downgrading to anonymous.
    const request = yield* HttpServerRequest.HttpServerRequest;
    const serverAuth = yield* EnvironmentAuth.EnvironmentAuth;
    const session = yield* serverAuth.authenticateHttpRequest(request).pipe(
      Effect.catchIf(
        (error): error is EnvironmentAuth.ServerAuthMissingCredentialError =>
          EnvironmentAuth.isServerAuthCredentialError(error) &&
          EnvironmentAuth.serverAuthCredentialReason(error) === "missing_credential",
        () => Effect.succeed(null),
      ),
      Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
        failEnvironmentAuthInvalid(
          EnvironmentAuth.serverAuthCredentialReason(error),
          EnvironmentAuth.serverAuthDpopFailureReason(error),
        ),
      ),
      Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
        failEnvironmentInternal("internal_error", error),
      ),
    );
    if (session !== null && !session.scopes.includes(AuthOrchestrationReadScope)) {
      return yield* failEnvironmentScopeRequired(AuthOrchestrationReadScope);
    }
    const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
    const usageLimitSources = yield* UsageLimitSources.UsageLimitSources;
    const usageService = yield* UsageService.UsageService;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const providers = yield* providerRegistry.getProviders;
    const usageLimitSourceSnapshots = yield* usageLimitSources.current;
    const settings = yield* serverSettings.getSettings.pipe(Effect.orElseSucceed(() => null));
    const { stateDir } = yield* ServerConfig.ServerConfig;

    // Lazy-loading modes for the model-usage page and the mini program:
    // `scope=index` answers with identities only (no scans, no probes) so the
    // client can paint cards at once; `instance=<id>` computes just that card,
    // and `refresh=1` additionally skips the quota-probe cache.
    const requestUrl = HttpServerRequest.toURL(request);
    const params = Option.isSome(requestUrl)
      ? requestUrl.value.searchParams
      : new URLSearchParams();
    const scope = params.get("scope");
    const instanceParam = params.get("instance");
    const refresh = params.get("refresh") === "1";
    const accountEntries = usageLimitSourceSnapshots.flatMap((source) =>
      source.accounts.map((account) => ({
        id: `${source.id}:${account.id}`,
        driver: account.driver,
        displayName: account.plan ?? source.label,
        modelCount: 0,
        state: "ready" as const,
        usageLimits: account.usageLimits,
      })),
    );
    const providerIdentity = (provider: (typeof providers)[number]) => ({
      id: provider.instanceId,
      driver: provider.driver,
      displayName: provider.displayName ?? provider.driver,
      modelCount: provider.models.length,
      state: provider.status,
    });

    if (scope === "index") {
      return HttpServerResponse.jsonUnsafe({
        providers: [
          ...providers.map(providerIdentity),
          ...accountEntries.map((entry) => ({
            id: entry.id,
            driver: entry.driver,
            displayName: entry.displayName,
            modelCount: entry.modelCount,
            state: entry.state,
          })),
        ],
        readAt: DateTime.formatIso(yield* DateTime.now),
      });
    }

    // Official scans miss subscriptions that only publish a percent. Turns we
    // already stored fill those cards, the chart, and the ranking.
    const countedTurns = yield* readCountedTurns();
    const countedToday = dayInZone(
      DateTime.toEpochMillis(yield* DateTime.now),
      PROVIDER_USAGE_HISTORY_TIME_ZONE,
    );
    const providerByInstance = new Map<string, string>();
    for (const provider of providers) {
      providerByInstance.set(provider.instanceId, provider.driver);
    }
    // Claude and the other transcript providers already report tokens. Cursor and
    // Grok often publish only a quota percent, so their turns are the count.
    // The bar on this card is the Grok subscription, so a Gemini turn on the
    // same Cursor instance stays off it.
    const selfCountedTurns = countedTurns.filter((turn) => {
      const driver = providerByInstance.get(turn.instanceId);
      return (driver === "cursor" || driver === "grok") && isGrokQuotaModel(turn.model);
    });
    const withCountedTurns = (official: readonly UsageBucket[]) => [
      ...official,
      ...uncoveredTurnBuckets(selfCountedTurns, official, providerByInstance),
    ];
    const usageOrCounted = (
      instanceId: string,
      driver: string,
      official: UsageInstanceUsage | { readonly available: false },
    ): UsageInstanceUsage | { readonly available: false } => {
      if ((driver === "cursor" || driver === "grok") && !usageReportsTokens(official)) {
        return (
          foldInstanceUsage(selfCountedTurns, instanceId, driver === "cursor", countedToday) ??
          official
        );
      }
      return official;
    };
    const commandPathForInstance = (instanceId: string): string | undefined => {
      const instance = settings?.providerInstances[instanceId as never];
      const commandPath = ((instance?.config ?? {}) as { commandPath?: unknown }).commandPath;
      return typeof commandPath === "string" ? commandPath : undefined;
    };
    const configuredZcodeHome = (() => {
      if (settings === null) return undefined;
      for (const [instanceId, instance] of Object.entries(settings.providerInstances)) {
        const commandPath = ((instance?.config ?? {}) as { commandPath?: unknown }).commandPath;
        if (
          !isZcodeUsageInstance(
            instanceId,
            typeof commandPath === "string" ? commandPath : undefined,
          )
        ) {
          continue;
        }
        const envEntry = instance?.environment?.find((entry) => entry.name === "ZCODE_HOME");
        if (typeof envEntry?.value === "string" && envEntry.value.trim().length > 0) {
          return envEntry.value.trim();
        }
      }
      return undefined;
    })();
    // Each CodeBuddy instance keeps its own CLI home (CODEBUDDY_CONFIG_DIR);
    // only the primary `codebuddy` instance may fall back to ~/.codebuddy, so a
    // sibling instance without its own home never re-counts the same files.
    const codebuddyHomeForInstance = (instanceId: string): string | null | undefined => {
      if (!isCodebuddyUsageInstance(instanceId, commandPathForInstance(instanceId))) return null;
      const instance = settings?.providerInstances[instanceId as never];
      for (const name of ["CODEBUDDY_CONFIG_DIR", "CODEBUDDY_HOME"]) {
        const envEntry = instance?.environment?.find((entry) => entry.name === name);
        if (typeof envEntry?.value === "string" && envEntry.value.trim().length > 0) {
          return envEntry.value.trim();
        }
      }
      return instanceId === "codebuddy" ? undefined : null;
    };
    const codebuddyInstanceIds = (() => {
      const ids = new Set<string>();
      if (settings !== null) {
        for (const instanceId of Object.keys(settings.providerInstances)) {
          if (codebuddyHomeForInstance(instanceId) !== null) ids.add(instanceId);
        }
      }
      if (!ids.has("codebuddy") && codebuddyHomeForInstance("codebuddy") !== null) {
        ids.add("codebuddy");
      }
      return [...ids];
    })();
    const readCodebuddyInstances = (instanceIds: readonly string[]) =>
      Effect.forEach(
        instanceIds,
        (instanceId) => {
          const home = codebuddyHomeForInstance(instanceId);
          return readCodebuddy(home === null ? undefined : home).pipe(
            Effect.map((snapshot) => [instanceId, snapshot] as const),
          );
        },
        { concurrency: "unbounded" },
      ).pipe(Effect.map((entries) => new Map<string, CodebuddyUsageSnapshot>(entries)));
    const codebuddyBucketsFrom = (
      snapshots: ReadonlyMap<string, CodebuddyUsageSnapshot>,
      sinceDay: UsageDay,
      untilDay: UsageDay,
    ) =>
      [...snapshots].flatMap(([instanceId, snapshot]) =>
        codebuddyUsageBuckets(snapshot, sinceDay, untilDay, instanceId),
      );
    const withInstanceUsage = (
      instanceId: string,
      driver: string,
      official: UsageInstanceUsage | { readonly available: false },
      gateway: GatewayUsageSnapshot,
      zcode: ZcodeUsageSnapshot,
      codebuddy: CodebuddyUsageSnapshot | undefined,
    ): UsageInstanceUsage | { readonly available: false } => {
      const base = mergeInstanceUsage(
        usageOrCounted(instanceId, driver, official),
        foldGatewayInstanceUsage(gateway, instanceId, countedToday),
      );
      const withZcode = isZcodeUsageInstance(instanceId, commandPathForInstance(instanceId))
        ? mergeInstanceUsage(base, foldZcodeInstanceUsage(zcode, countedToday))
        : base;
      return codebuddy === undefined
        ? withZcode
        : mergeInstanceUsage(withZcode, foldCodebuddyInstanceUsage(codebuddy, countedToday));
    };

    if (scope === "history") {
      // Daily rows for the model-usage page's chart: one entry per calendar
      // day, zero-filled, folded from the same transcript scan the usage page
      // reads. Unlike the quota probes this is a local, warm-cached scan, so
      // the page may poll it without hammering any upstream.
      const daysParam = Number.parseInt(params.get("days") ?? "", 10);
      const days = Number.isFinite(daysParam)
        ? Math.min(PROVIDER_USAGE_HISTORY_MAX_DAYS, Math.max(1, daysParam))
        : PROVIDER_USAGE_HISTORY_MAX_DAYS;
      const untilParam = params.get("untilDay");
      if (untilParam !== null && !isDay(untilParam)) {
        return HttpServerResponse.jsonUnsafe({ error: "invalid untilDay" }, { status: 400 });
      }
      // `untilDay` defaults to today in the reporting zone; an explicit value
      // is the caller's own window (a future day simply yields zero rows).
      const untilDay =
        untilParam ??
        dayInZone(DateTime.toEpochMillis(yield* DateTime.now), PROVIDER_USAGE_HISTORY_TIME_ZONE);
      const sinceDay = shiftDay(untilDay, -(days - 1));
      const scanned = yield* usageService
        .readSummary({
          sinceDay,
          untilDay,
          timeZone: PROVIDER_USAGE_HISTORY_TIME_ZONE,
          resolution: "day",
        })
        .pipe(
          Effect.catch((error: UsageReadError) =>
            Effect.logWarning("Provider usage history scan failed", { detail: error.detail }).pipe(
              Effect.as(null),
            ),
          ),
        );
      const [gateway, zcode, codebuddy] = yield* Effect.all(
        [
          readGateway,
          readZcode(configuredZcodeHome),
          readCodebuddyInstances(codebuddyInstanceIds),
        ],
        { concurrency: "unbounded" },
      );
      const historyBuckets = [
        ...withCountedTurns(scanned?.buckets ?? []),
        ...gatewayUsageBuckets(gateway, sinceDay, untilDay),
        ...zcodeUsageBuckets(zcode, sinceDay, untilDay),
        ...codebuddyBucketsFrom(codebuddy, sinceDay, untilDay),
      ];
      const daily = foldDailyUsage(historyBuckets, sinceDay, untilDay);
      const byProvider = foldDailyUsageByProvider(historyBuckets, sinceDay, untilDay);
      const gemma = yield* readGemma;
      return HttpServerResponse.jsonUnsafe({
        timeZone: PROVIDER_USAGE_HISTORY_TIME_ZONE,
        sinceDay,
        untilDay,
        days: daily,
        byProvider: byProvider.map((row) => {
          const slices = Object.fromEntries(row.byProvider);
          const gemmaSlice = gemmaHistorySlice(gemma, row.day);
          if (gemmaSlice !== undefined) {
            slices[LOCAL_GEMMA_INSTANCE_ID] = gemmaSlice;
            slices[GEMMA_USAGE_PROVIDER_ID] = gemmaSlice;
          }
          return { day: row.day, byProvider: slices };
        }),
        available: scanned !== null,
        readAt: scanned?.readAt ?? DateTime.formatIso(yield* DateTime.now),
      });
    }

    if (scope === "ranking") {
      // Per-(provider, model) totals for an inclusive day range; `includeLastUsedAt`
      // keeps the newest record time per bucket so each row can say when the model
      // was last used, not only on which day.
      const today = dayInZone(
        DateTime.toEpochMillis(yield* DateTime.now),
        PROVIDER_USAGE_HISTORY_TIME_ZONE,
      );
      const sinceParam = params.get("sinceDay");
      const untilParam = params.get("untilDay");
      if (
        (sinceParam !== null && !isDay(sinceParam)) ||
        (untilParam !== null && !isDay(untilParam))
      ) {
        return HttpServerResponse.jsonUnsafe({ error: "invalid day" }, { status: 400 });
      }
      const untilDay = untilParam ?? today;
      const sinceDay = sinceParam ?? untilDay;
      const span = daySpan(sinceDay, untilDay);
      if (span < 1) {
        return HttpServerResponse.jsonUnsafe({ error: "sinceDay after untilDay" }, { status: 400 });
      }
      if (span > PROVIDER_USAGE_HISTORY_MAX_DAYS) {
        return HttpServerResponse.jsonUnsafe(
          { error: `window exceeds ${PROVIDER_USAGE_HISTORY_MAX_DAYS} days` },
          { status: 400 },
        );
      }
      const scanned = yield* usageService
        .readSummary({
          sinceDay,
          untilDay,
          timeZone: PROVIDER_USAGE_HISTORY_TIME_ZONE,
          resolution: "day",
          includeLastUsedAt: true,
        })
        .pipe(
          Effect.catch((error: UsageReadError) =>
            Effect.logWarning("Provider usage ranking scan failed", { detail: error.detail }).pipe(
              Effect.as(null),
            ),
          ),
        );
      const [gateway, zcode, codebuddy] = yield* Effect.all(
        [
          readGateway,
          readZcode(configuredZcodeHome),
          readCodebuddyInstances(codebuddyInstanceIds),
        ],
        { concurrency: "unbounded" },
      );
      const rankingBuckets = [
        ...withCountedTurns(scanned?.buckets ?? []),
        ...gatewayUsageBuckets(gateway, sinceDay, untilDay),
        ...zcodeUsageBuckets(zcode, sinceDay, untilDay),
        ...codebuddyBucketsFrom(codebuddy, sinceDay, untilDay),
      ];
      return HttpServerResponse.jsonUnsafe({
        timeZone: PROVIDER_USAGE_HISTORY_TIME_ZONE,
        sinceDay,
        untilDay,
        rows: foldModelRanking(rankingBuckets, sinceDay, untilDay),
        available: scanned !== null,
        readAt: scanned?.readAt ?? DateTime.formatIso(yield* DateTime.now),
      });
    }

    const readAtNow = DateTime.formatIso(yield* DateTime.now);

    if (instanceParam !== null) {
      if (instanceParam === GEMMA_USAGE_PROVIDER_ID) {
        const gemma = yield* readGemma;
        return HttpServerResponse.jsonUnsafe({
          provider: gemma?.provider ?? {
            ...gemmaUsageIdentity,
            state: "warning",
            usage: { available: false },
            usageLimits: {
              checkedAt: readAtNow,
              windows: [],
              unavailable: { reason: "probeFailed" },
            },
          },
          readAt: readAtNow,
        });
      }
      const provider = providers.find((candidate) => candidate.instanceId === instanceParam);
      const account = accountEntries.find((entry) => entry.id === instanceParam);
      if (provider === undefined && account === undefined) {
        return HttpServerResponse.jsonUnsafe({ error: "unknown instance" }, { status: 404 });
      }
      if (provider === undefined || account !== undefined) {
        // A limit-source account carries its windows already and has no
        // transcript home to attribute usage to.
        return HttpServerResponse.jsonUnsafe({
          provider: { ...account, usage: { available: false } },
          readAt: readAtNow,
        });
      }
      // Attribution is best-effort: a scan failure must not blank the quota
      // windows the caller can still use.
      const codebuddyHome = codebuddyHomeForInstance(provider.instanceId);
      const [limits, instancesSummary, gateway, zcode, codebuddy] = yield* Effect.all(
        [
          settings === null
            ? Effect.succeed(undefined)
            : readInstanceUsageLimits(settings, provider.instanceId, {
                refresh,
                stateDir,
              }).pipe(Effect.orElseSucceed(() => undefined)),
          usageService.readInstances({ days: PROVIDER_USAGE_SUMMARY_DAYS }).pipe(
            Effect.catch((error: UsageReadError) =>
              Effect.logWarning("Provider usage attribution scan failed", {
                detail: error.detail,
              }).pipe(Effect.as(null)),
            ),
          ),
          readGateway,
          readZcode(configuredZcodeHome),
          codebuddyHome === null
            ? Effect.succeed(undefined)
            : readCodebuddy(codebuddyHome),
        ],
        { concurrency: "unbounded" },
      );
      // Drivers without a fork probe keep their quota windows in the snapshot
      // they publish with provider status, and that snapshot only refreshes
      // while a T3 client demands provider status. Hub pages have no such
      // client, so ask the provider to probe its own usage before answering.
      let currentProvider = provider;
      if (
        limits === undefined &&
        settings !== null &&
        (refresh ||
          usageLimitsAreStale(provider.usageLimits, DateTime.toEpochMillis(yield* DateTime.now)))
      ) {
        yield* providerRegistry.refreshUsageLimits(provider.instanceId);
        currentProvider =
          (yield* providerRegistry.getProviders).find(
            (candidate) => candidate.instanceId === provider.instanceId,
          ) ?? provider;
      }
      const transcriptUsage = instancesSummary?.instances.find(
        (entry) => entry.instanceId === instanceParam,
      )?.usage ?? { available: false };
      const gemma = isLocalGemmaProvider(
        currentProvider.instanceId,
        currentProvider.displayName ?? undefined,
      )
        ? yield* readGemma
        : null;
      return HttpServerResponse.jsonUnsafe({
        provider: {
          ...providerIdentity(currentProvider),
          usage:
            gemma?.provider.usage ??
            withInstanceUsage(
              currentProvider.instanceId,
              currentProvider.driver,
              transcriptUsage,
              gateway,
              zcode,
              codebuddy,
            ),
          usageLimits: gemma?.provider.usageLimits ??
            limits ??
            currentProvider.usageLimits ?? {
              checkedAt: readAtNow,
              windows: [],
              unavailable: { reason: "unsupported" },
            },
        },
        readAt: readAtNow,
      });
    }

    // Every card at once, for clients that render the whole page in one shot.
    // The instance scan attributes trailing-window usage per configured home;
    // probes fill the rate-limit windows alongside it.
    const instancesSummary = yield* usageService
      .readInstances({ days: PROVIDER_USAGE_SUMMARY_DAYS })
      .pipe(
        Effect.catch((error: UsageReadError) =>
          Effect.logWarning("Provider usage attribution scan failed", {
            detail: error.detail,
          }).pipe(Effect.as(null)),
        ),
      );
    // Same reason as the per-instance branch: a snapshot-backed provider only
    // refreshes while a T3 client demands provider status, which hub pages
    // never do. Refresh the stale ones here before reading the windows.
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const staleSnapshotProviders =
      settings === null
        ? []
        : providers.filter(
            (provider) =>
              !hasUsageProbe(settings, provider.instanceId, stateDir) &&
              (refresh || usageLimitsAreStale(provider.usageLimits, nowMs)),
          );
    const currentProviders =
      staleSnapshotProviders.length === 0
        ? providers
        : yield* Effect.forEach(
            staleSnapshotProviders,
            (provider) => providerRegistry.refreshUsageLimits(provider.instanceId),
            { concurrency: 1, discard: true },
          ).pipe(Effect.andThen(providerRegistry.getProviders));
    const usageByInstance = new Map(
      (instancesSummary?.instances ?? []).map((instance) => [instance.instanceId, instance.usage]),
    );
    const instanceLimits = yield* Effect.forEach(
      currentProviders,
      (provider) =>
        settings === null
          ? Effect.succeed([provider.instanceId, undefined] as const)
          : readInstanceUsageLimits(settings, provider.instanceId, { refresh, stateDir }).pipe(
              Effect.map((limits) => [provider.instanceId, limits] as const),
              Effect.orElseSucceed(() => [provider.instanceId, undefined] as const),
            ),
      // Anthropic's OAuth usage endpoint rate-limits aggressively; serial
      // probes plus the probe cache keep bursts of page refreshes from
      // tripping it.
      { concurrency: 1 },
    );
    const limitsById = new Map(instanceLimits);

    const [gemma, gateway, zcode, codebuddy] = yield* Effect.all(
      [
        readGemma,
        readGateway,
        readZcode(configuredZcodeHome),
        readCodebuddyInstances(codebuddyInstanceIds),
      ],
      {
        concurrency: "unbounded",
      },
    );
    const listed = currentProviders.map((provider) => {
      const local =
        gemma !== null &&
        isLocalGemmaProvider(provider.instanceId, provider.displayName ?? undefined);
      return {
        id: provider.instanceId,
        driver: provider.driver,
        displayName: provider.displayName ?? provider.driver,
        modelCount: provider.models.length,
        state: provider.status,
        usage:
          local && gemma
            ? gemma.provider.usage
            : withInstanceUsage(
                provider.instanceId,
                provider.driver,
                usageByInstance.get(provider.instanceId) ?? { available: false },
                gateway,
                zcode,
                codebuddy.get(provider.instanceId),
              ),
        usageLimits:
          local && gemma
            ? gemma.provider.usageLimits
            : (limitsById.get(provider.instanceId) ??
              provider.usageLimits ?? {
                checkedAt: readAtNow,
                windows: [],
                unavailable: { reason: "unsupported" },
              }),
      };
    });
    const sawGemma = listed.some((provider) =>
      isLocalGemmaProvider(provider.id, provider.displayName),
    );
    const presentUsages = listed.flatMap((provider) =>
      provider.usage && "totalTokens" in provider.usage ? [provider.usage] : [],
    );

    return HttpServerResponse.jsonUnsafe({
      providers: [
        ...listed,
        ...accountEntries.map((entry) => ({
          id: entry.id,
          driver: entry.driver,
          displayName: entry.displayName,
          modelCount: entry.modelCount,
          state: entry.state,
          usage: { available: false },
          usageLimits: entry.usageLimits,
        })),
        ...(sawGemma || gemma === null ? [] : [gemma.provider]),
      ],
      totals: {
        totalTokens: presentUsages.reduce((sum, usage) => sum + usage.totalTokens, 0),
        costUsd: presentUsages.reduce((sum, usage) => sum + usage.costUsd, 0),
        available: presentUsages.length > 0,
      },
      readAt: readAtNow,
    });
  }),
);

export const layer = Layer.mergeAll(layerProviderUsageSummaryRoute);
