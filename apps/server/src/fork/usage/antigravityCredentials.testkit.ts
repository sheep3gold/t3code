// @effect-diagnostics nodeBuiltinImport:off -- test fixtures are plain Node code
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** Far enough ahead that a token expiring then counts as live. */
const LIVE_TOKEN_EXPIRY = "2100-01-01T00:00:00.000Z";
/** An expiry in the past. */
const STALE_TOKEN_EXPIRY = "2026-01-01T00:00:00Z";

export interface StubAcpCli {
  readonly path: string;
  /** One JSON line per ACP request the stub was asked. */
  readonly log: string;
  readonly pidFile: string;
}

/**
 * Writes an executable that answers `initialize`, then answers `authenticate`
 * by rewriting the profile's token file with `renewed-token`, unless
 * `STUB_ACP_MODE` is `refuse` (it answers the CLI's no-browser error and
 * leaves the token alone) or `hang` (it never answers).
 */
export const writeStubAcpCli = (directory: string): StubAcpCli => {
  const path = NodePath.join(directory, "antigravity-stub.mjs");
  const log = NodePath.join(directory, "stub-acp.log");
  const pidFile = NodePath.join(directory, "stub-acp.pid");
  NodeFS.writeFileSync(
    path,
    [
      "#!/usr/bin/env node",
      `import { appendFileSync, readFileSync, writeFileSync } from "node:fs";`,
      `import { createInterface } from "node:readline";`,
      `const profile = process.env.GEMINI_HOME;`,
      `const mode = process.env.STUB_ACP_MODE ?? "renew";`,
      `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      `const reply = (message, payload) =>`,
      `  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...payload }) + "\\n");`,
      `createInterface({ input: process.stdin }).on("line", (line) => {`,
      `  const message = JSON.parse(line);`,
      `  appendFileSync(`,
      `    ${JSON.stringify(log)},`,
      `    JSON.stringify({`,
      `      method: message.method,`,
      `      args: process.argv.slice(2),`,
      `      cwd: process.cwd(),`,
      `      sshConnection: process.env.SSH_CONNECTION,`,
      `      fileStorage: process.env.AGY_ACP_FORCE_FILE_STORAGE,`,
      `    }) + "\\n",`,
      `  );`,
      `  if (message.method === "initialize") {`,
      `    reply(message, { result: { protocolVersion: 1 } });`,
      `    return;`,
      `  }`,
      `  if (mode === "hang") return;`,
      `  if (mode === "refuse") {`,
      `    reply(message, { error: { code: -32603, message: "No browser is available here" } });`,
      `    return;`,
      `  }`,
      `  const tokenFile = profile + "/antigravity-acp/antigravity-oauth-token";`,
      `  const stored = JSON.parse(readFileSync(tokenFile, "utf8"));`,
      `  stored.token.access_token = "renewed-token";`,
      `  stored.token.expiry = ${JSON.stringify(LIVE_TOKEN_EXPIRY)};`,
      `  writeFileSync(tokenFile, JSON.stringify(stored));`,
      `  reply(message, { result: {} });`,
      `});`,
      "",
    ].join("\n"),
  );
  NodeFS.chmodSync(path, 0o755);
  return { path, log, pidFile };
};

export const readStubAcpLog = (log: string): ReadonlyArray<Record<string, unknown>> =>
  NodeFS.existsSync(log)
    ? NodeFS.readFileSync(log, "utf8")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>)
    : [];

/** Writes the CLI's token file under a profile with a stale access token; returns its path. */
export const writeStaleCliToken = (profile: string): string => {
  const tokenFile = NodePath.join(profile, "antigravity-acp", "antigravity-oauth-token");
  NodeFS.mkdirSync(NodePath.dirname(tokenFile), { recursive: true });
  writeCliToken(tokenFile, "ya29.stale", STALE_TOKEN_EXPIRY);
  return tokenFile;
};

export const writeLiveCliToken = (tokenFile: string): void =>
  writeCliToken(tokenFile, "live-token", LIVE_TOKEN_EXPIRY);

const writeCliToken = (tokenFile: string, accessToken: string, expiry: string): void => {
  NodeFS.writeFileSync(tokenFile, JSON.stringify({ token: { access_token: accessToken, expiry } }));
};

export const readAccessToken = (tokenFile: string): unknown =>
  (JSON.parse(NodeFS.readFileSync(tokenFile, "utf8")) as { token: { access_token: unknown } }).token
    .access_token;
