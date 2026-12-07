// @effect-diagnostics nodeBuiltinImport:off processEnvInEffect:off -- fork code predates these upstream style rules.
import { assert, describe, it } from "@effect/vitest";
import * as Exit from "effect/Exit";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { readAntigravityCliToken, renewAntigravityCliToken } from "./antigravityCredentials.ts";
import {
  readAccessToken,
  readStubAcpLog,
  writeLiveCliToken,
  writeStaleCliToken,
  writeStubAcpCli,
} from "./antigravityCredentials.testkit.ts";

/** Without a session's `SSH_CONNECTION`, so the CLI is asked for its file-storage fallback. */
const baseEnv = { ...process.env, SSH_CONNECTION: "" };

/** The error an effect failed with; a success is a test bug. */
const failureOf = <A, E>(exit: Exit.Exit<A, E>): E => Option.getOrThrow(Exit.findErrorOption(exit));

const withTempProfile = <A>(use: (profile: string) => Effect.Effect<A>): Effect.Effect<A> =>
  Effect.acquireUseRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agy-cred-"))),
    use,
    (profile) => Effect.sync(() => NodeFS.rmSync(profile, { recursive: true, force: true })),
  );

describe("AntigravityCredentials", () => {
  it.live("reads a live sign-in, a stale one, and no sign-in apart", () =>
    withTempProfile((profile) =>
      Effect.gen(function* () {
        assert.deepStrictEqual(yield* readAntigravityCliToken(profile), { tag: "missing" });
        const tokenFile = writeStaleCliToken(profile);
        assert.deepStrictEqual(yield* readAntigravityCliToken(profile), { tag: "stale" });
        writeLiveCliToken(tokenFile);
        assert.deepStrictEqual(yield* readAntigravityCliToken(profile), {
          tag: "live",
          accessToken: "live-token",
        });
      }),
    ),
  );

  it.live("renews a sign-in through the CLI's ACP handshake", () =>
    withTempProfile((profile) =>
      Effect.gen(function* () {
        const stub = writeStubAcpCli(profile);
        const tokenFile = writeStaleCliToken(profile);
        const renewal = yield* Effect.exit(renewAntigravityCliToken(stub.path, profile, baseEnv));
        assert.isTrue(Exit.isSuccess(renewal));
        assert.strictEqual(readAccessToken(tokenFile), "renewed-token");
        const asked = readStubAcpLog(stub.log);
        assert.deepStrictEqual(
          asked.map((entry) => entry.method),
          ["initialize", "authenticate"],
        );
        assert.deepStrictEqual(asked[1], {
          method: "authenticate",
          args: ["acp", "--gemini-dir", profile, "--app-data-dir", "antigravity-acp"],
          cwd: profile,
          sshConnection: "127.0.0.1 0 127.0.0.1 0",
          fileStorage: "1",
        });
      }),
    ),
  );

  it.live("reports the CLI's refusal and leaves the sign-in alone", () =>
    withTempProfile((profile) =>
      Effect.gen(function* () {
        const stub = writeStubAcpCli(profile);
        const tokenFile = writeStaleCliToken(profile);
        const refused = renewAntigravityCliToken(stub.path, profile, {
          ...baseEnv,
          STUB_ACP_MODE: "refuse",
        });
        const error = failureOf(yield* Effect.exit(refused));
        assert.include(error.detail, "No browser is available here");
        assert.strictEqual(readAccessToken(tokenFile), "ya29.stale");
      }),
    ),
  );

  it.live("kills a CLI that never answers", () =>
    withTempProfile((profile) =>
      Effect.gen(function* () {
        const stub = writeStubAcpCli(profile);
        writeStaleCliToken(profile);
        const error = failureOf(
          yield* Effect.exit(
            renewAntigravityCliToken(
              stub.path,
              profile,
              { ...baseEnv, STUB_ACP_MODE: "hang" },
              1_000,
            ),
          ),
        );
        assert.include(error.detail, "did not answer");
        const pid = Number(NodeFS.readFileSync(stub.pidFile, "utf8"));
        assert.throws(() => process.kill(pid, 0));
      }),
    ),
  );
});
