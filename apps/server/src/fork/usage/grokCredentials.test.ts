// @effect-diagnostics nodeBuiltinImport:off processEnvInEffect:off globalDateInEffect:off -- fork code predates these upstream style rules.
import { assert, describe, it } from "@effect/vitest";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";

import { ensureGrokQuotaCredential } from "./grokCredentials.ts";

const ACCOUNT_KEY = "https://accounts.x.ai/sign-in";
const LIVE_UNTIL_MS = 4_102_444_800_000;

const withTempHome = <A>(use: (home: string) => Effect.Effect<A>): Effect.Effect<A> =>
  Effect.acquireUseRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "grok-cred-"))),
    use,
    (home) => Effect.sync(() => NodeFS.rmSync(home, { recursive: true, force: true })),
  );

/** An executable standing in for `grok`: rewrites auth.json like the CLI's
 * refresh does, and drops a marker so tests can see it ran. */
const writeStubCli = (directory: string): { readonly path: string; readonly marker: string } => {
  const path = NodePath.join(directory, "grok-stub.mjs");
  const marker = NodePath.join(directory, "stub-ran");
  NodeFS.writeFileSync(
    path,
    [
      "#!/usr/bin/env node",
      `import { readFileSync, writeFileSync } from "node:fs";`,
      `const authPath = process.env.GROK_HOME + "/auth.json";`,
      `const accounts = JSON.parse(readFileSync(authPath, "utf8"));`,
      `accounts[${JSON.stringify(ACCOUNT_KEY)}].key = "renewed-token";`,
      `accounts[${JSON.stringify(ACCOUNT_KEY)}].expires_at = new Date(Date.now() + 3600_000).toISOString();`,
      `writeFileSync(authPath, JSON.stringify(accounts));`,
      `writeFileSync(${JSON.stringify(marker)}, "1");`,
      "",
    ].join("\n"),
  );
  NodeFS.chmodSync(path, 0o755);
  return { path, marker };
};

const writeAuth = (home: string, entry: Record<string, unknown>) => {
  NodeFS.writeFileSync(NodePath.join(home, "auth.json"), JSON.stringify({ [ACCOUNT_KEY]: entry }));
};

describe("GrokCredentials", () => {
  it.live("returns a live token without spawning the CLI", () =>
    withTempHome((home) =>
      Effect.gen(function* () {
        const stub = writeStubCli(home);
        writeAuth(home, {
          key: "live-token",
          expires_at: new Date(LIVE_UNTIL_MS).toISOString(),
        });
        const credential = yield* ensureGrokQuotaCredential(home, stub.path);
        assert.strictEqual(credential.tag, "token");
        if (credential.tag === "token") assert.strictEqual(credential.accessToken, "live-token");
        assert.isFalse(NodeFS.existsSync(stub.marker));
      }),
    ),
  );

  it.live("renews an expired token through the CLI and uses the fresh one", () =>
    withTempHome((home) =>
      Effect.gen(function* () {
        const stub = writeStubCli(home);
        writeAuth(home, {
          key: "stale-token",
          expires_at: new Date(0).toISOString(),
        });
        const credential = yield* ensureGrokQuotaCredential(home, stub.path);
        assert.strictEqual(credential.tag, "token");
        if (credential.tag === "token") assert.strictEqual(credential.accessToken, "renewed-token");
        assert.isTrue(NodeFS.existsSync(stub.marker));
      }),
    ),
  );

  it.live("falls back to the stale token when the CLI renews nothing", () =>
    withTempHome((home) =>
      Effect.gen(function* () {
        const noop = NodePath.join(home, "noop.mjs");
        NodeFS.writeFileSync(noop, "#!/usr/bin/env node\n");
        NodeFS.chmodSync(noop, 0o755);
        writeAuth(home, {
          key: "stale-token",
          expires_at: new Date(0).toISOString(),
        });
        const credential = yield* ensureGrokQuotaCredential(home, noop);
        assert.strictEqual(credential.tag, "token");
        if (credential.tag === "token") assert.strictEqual(credential.accessToken, "stale-token");
      }),
    ),
  );

  it.live("leaves API-key logins and missing files to the probe's own handling", () =>
    withTempHome((home) =>
      Effect.gen(function* () {
        const stub = writeStubCli(home);
        writeAuth(home, {
          key: "sk-test",
          auth_mode: "api_key",
          expires_at: new Date(0).toISOString(),
        });
        assert.strictEqual((yield* ensureGrokQuotaCredential(home, stub.path)).tag, "apiKey");
        assert.isFalse(NodeFS.existsSync(stub.marker));
        const empty = NodePath.join(home, "empty");
        NodeFS.mkdirSync(empty);
        assert.strictEqual((yield* ensureGrokQuotaCredential(empty, stub.path)).tag, "missing");
      }),
    ),
  );
});
