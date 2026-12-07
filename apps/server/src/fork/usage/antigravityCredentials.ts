// @effect-diagnostics nodeBuiltinImport:off preferSchemaTaggedError:off globalTimers:off -- fork code predates these upstream style rules; the spawned CLI owns its answer and exit deadlines at the Promise boundary.
/**
 * Antigravity CLI credentials for the usage probe. The 1.5 CLI keeps its Google
 * sign-in in a token file that holds no OAuth client, so the probe cannot mint
 * an access token the way it does for the legacy sign-in. Only the CLI renews
 * it, when a client asks its ACP server to `authenticate`.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";

import * as Data from "effect/Data";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

const CLI_TOKEN_FILE = "antigravity-acp/antigravity-oauth-token";
/** A token with less than this much life left is renewed before it is used. */
const EXPIRY_MARGIN_MS = 60_000;
/** The CLI budgets ten seconds for its Google refresh; the rest is its start and exit. */
const RENEW_TIMEOUT_MS = 20_000;
/** Once `authenticate` is answered the CLI is told to exit; one still running this long later is killed. */
const EXIT_GRACE_MS = 5_000;
const INITIALIZE_ID = 0;
const AUTHENTICATE_ID = 1;

export class AntigravityCliRenewalError extends Data.TaggedError("AntigravityCliRenewalError")<{
  readonly detail: string;
}> {}

export type AntigravityCliToken =
  | { readonly tag: "live"; readonly accessToken: string }
  /** Present, but too close to its expiry to be used as-is. */
  | { readonly tag: "stale" }
  | { readonly tag: "missing" };

interface StoredCliToken {
  readonly accessToken: string;
  readonly expiresAtMs: number;
}

const readStoredToken = (profileDirectory: string): StoredCliToken | null => {
  try {
    const parsed: unknown = JSON.parse(
      NodeFS.readFileSync(NodePath.join(profileDirectory, CLI_TOKEN_FILE), "utf8"),
    );
    const token = (parsed as { token?: { access_token?: unknown; expiry?: unknown } } | null)
      ?.token;
    const accessToken = typeof token?.access_token === "string" ? token.access_token : "";
    if (accessToken.length === 0) return null;
    const expiryMs = typeof token?.expiry === "string" ? Date.parse(token.expiry) : Number.NaN;
    return { accessToken, expiresAtMs: Number.isNaN(expiryMs) ? 0 : expiryMs };
  } catch {
    return null;
  }
};

interface AcpResponse {
  readonly id?: unknown;
  readonly error?: { readonly message?: unknown };
}

const parseResponse = (line: string): AcpResponse | null => {
  try {
    const parsed: unknown = JSON.parse(line);
    return typeof parsed === "object" && parsed !== null ? (parsed as AcpResponse) : null;
  } catch {
    return null;
  }
};

/**
 * Starts the CLI's ACP server on the profile and asks it to `authenticate`.
 * Whether the sign-in was renewed is read back from the token file; this only
 * reports whether the CLI answered.
 */
export const renewAntigravityCliToken = Effect.fn(
  "AntigravityCredentials.renewAntigravityCliToken",
)(function* (
  commandPath: string,
  profileDirectory: string,
  baseEnv: NodeJS.ProcessEnv,
  timeoutMs: number = RENEW_TIMEOUT_MS,
) {
  yield* Effect.tryPromise({
    try: (signal) =>
      new Promise<void>((resolve, reject) => {
        const child = NodeChildProcess.spawn(
          commandPath,
          ["acp", "--gemini-dir", profileDirectory, "--app-data-dir", "antigravity-acp"],
          {
            cwd: profileDirectory,
            // The CLI files its Google sign-in under the profile instead of the
            // OS keyring only where it believes it runs over SSH.
            env: {
              ...baseEnv,
              SSH_CONNECTION: baseEnv.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0",
              GEMINI_HOME: profileDirectory,
              AGY_ACP_FORCE_FILE_STORAGE: "1",
              AGY_CLI_DISABLE_AUTO_UPDATE: "true",
            },
            stdio: "pipe",
          },
        );
        let failure: string | null = null;
        let answered = false;
        let grace: NodeJS.Timeout | undefined;
        const kill = () => child.kill("SIGKILL");
        // Its exit is the report, so the process is gone before this settles.
        const deadline = setTimeout(() => {
          failure ??= "did not answer authenticate in time";
          kill();
        }, timeoutMs);
        const finish = (detail: string | null) => {
          clearTimeout(deadline);
          clearTimeout(grace);
          signal.removeEventListener("abort", kill);
          if (detail === null) resolve();
          else reject(new Error(detail));
        };
        signal.addEventListener("abort", kill);
        // A write after the CLI died raises EPIPE; its exit reports that instead.
        child.stdin.on("error", () => undefined);
        child.stderr.resume();
        child.once("error", (error) => finish(`could not start: ${error.message}`));
        child.once("close", (code) =>
          finish(
            failure ??
              (answered ? null : `exited with code ${code} before it answered authenticate`),
          ),
        );
        const send = (id: number, method: string, params: Record<string, unknown>) =>
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        NodeReadline.createInterface({ input: child.stdout }).on("line", (line) => {
          const response = parseResponse(line);
          if (response?.id === INITIALIZE_ID) {
            send(AUTHENTICATE_ID, "authenticate", { methodId: "oauth-personal" });
          } else if (response?.id === AUTHENTICATE_ID) {
            if (response.error !== undefined) {
              failure = `refused authenticate: ${String(response.error.message ?? "unknown error")}`;
            }
            answered = true;
            child.stdin.end();
            grace = setTimeout(kill, EXIT_GRACE_MS);
          }
        });
        send(INITIALIZE_ID, "initialize", {
          protocolVersion: 2,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
        });
      }),
    catch: (cause) =>
      new AntigravityCliRenewalError({
        detail: (cause instanceof Error ? cause.message : String(cause)).slice(0, 200),
      }),
  });
});

/** The CLI's stored sign-in, by whether its access token can still be used. */
export const readAntigravityCliToken = Effect.fn("AntigravityCredentials.readAntigravityCliToken")(
  function* (profileDirectory: string) {
    const stored = readStoredToken(profileDirectory);
    if (stored === null) return { tag: "missing" } as const;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    return stored.expiresAtMs - nowMs > EXPIRY_MARGIN_MS
      ? ({ tag: "live", accessToken: stored.accessToken } as const)
      : ({ tag: "stale" } as const);
  },
);
