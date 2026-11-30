// @effect-diagnostics nodeBuiltinImport:off - shells out to the grok CLI and reads its auth.json at the Node boundary
/**
 * Grok CLI credentials for the usage probe. The stored OIDC access token
 * lives about six hours and only the CLI's own commands renew it, so a stale
 * token is refreshed through `grok models` rather than replaying the OIDC
 * refresh with the CLI's client credentials.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

const GROK_AUTH_FILE = "auth.json";
/** Account ids the Grok CLI writes. Never pick an arbitrary extra entry. */
const GROK_ACCOUNT_KEYS = [
  "https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828",
  "https://accounts.x.ai/sign-in",
] as const;

/** A token with less than this much life left is renewed before it is used. */
const EXPIRY_MARGIN_MS = 60_000;
/** `grok models` also discovers the model catalog, so a cold start is tolerated once. */
const REFRESH_TIMEOUT_MS = 20_000;

export type GrokQuotaCredential =
  | { readonly tag: "token"; readonly accessToken: string }
  | { readonly tag: "apiKey" }
  | { readonly tag: "missing" };

interface StoredGrokAccount {
  readonly key?: unknown;
  readonly auth_mode?: unknown;
  readonly expires_at?: unknown;
}

const readAccount = (home: string): StoredGrokAccount | null => {
  try {
    const parsed: unknown = JSON.parse(
      NodeFS.readFileSync(NodePath.join(home, GROK_AUTH_FILE), "utf8"),
    );
    if (typeof parsed !== "object" || parsed === null) return null;
    for (const accountKey of GROK_ACCOUNT_KEYS) {
      const entry = (parsed as Record<string, unknown>)[accountKey];
      if (typeof entry === "object" && entry !== null) return entry as StoredGrokAccount;
    }
  } catch {
    return null;
  }
  return null;
};

/** Ask the grok CLI to renew its token; re-reading decides whether it did. */
const refreshStoredToken = (home: string, commandPath: string): Effect.Effect<void> =>
  Effect.promise(
    () =>
      new Promise<void>((resolve) => {
        NodeChildProcess.execFile(
          commandPath,
          ["models"],
          { timeout: REFRESH_TIMEOUT_MS, env: { ...process.env, GROK_HOME: home } },
          () => resolve(),
        );
      }),
  );

/** The billing probe's credential, renewed when the stored token is stale. */
export const ensureGrokQuotaCredential = Effect.fn("GrokCredentials.ensureGrokQuotaCredential")(
  function* (home: string, commandPath: string) {
    const stored = readAccount(home);
    if (stored === null) return { tag: "missing" } as const;
    if (stored.auth_mode === "api_key") return { tag: "apiKey" } as const;
    const token = typeof stored.key === "string" ? stored.key.trim() : "";
    const expiresAtMs =
      typeof stored.expires_at === "string" ? Date.parse(stored.expires_at) : Number.NaN;
    const nowMs = yield* DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));
    if (token.length > 0 && expiresAtMs - nowMs > EXPIRY_MARGIN_MS) {
      return { tag: "token", accessToken: token } as const;
    }
    yield* refreshStoredToken(home, commandPath);
    const renewed = readAccount(home);
    const renewedToken = typeof renewed?.key === "string" ? renewed.key.trim() : "";
    if (renewedToken.length === 0 && token.length === 0) return { tag: "missing" } as const;
    return { tag: "token", accessToken: renewedToken.length > 0 ? renewedToken : token } as const;
  },
);
