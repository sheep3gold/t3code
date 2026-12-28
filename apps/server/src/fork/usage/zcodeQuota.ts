// @effect-diagnostics nodeBuiltinImport:off -- reads local ZCode credential files and decrypts AES-256-GCM entries at the Node boundary.
/**
 * Local ZCode ACP command detection, credential decryption, and quota
 * candidate resolution (mirroring `zcode-acp-server`'s `credential-store.ts`
 * and `quota/client.ts`).
 * @module fork/usage/zcodeQuota
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as HostProcess from "@t3tools/shared/HostProcess";

const ENCRYPTED_V1_PREFIX = "enc:v1:";
const ENCRYPTED_V2_OS_PREFIX = "enc:v2:os:";
const ENCRYPTED_V2_ENV_PREFIX = "enc:v2:env:";
const CIPHER_ALGORITHM = "aes-256-gcm";

const ZCODE_BIGMODEL_HOST = "https://open.bigmodel.cn";
const ZCODE_ZAI_HOST = "https://api.z.ai";
export const ZCODE_QUOTA_PATH = "/api/monitor/usage/quota/limit";

export interface ZcodeQuotaCandidate {
  readonly host: string;
  readonly token: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function isZcodeAcpCommand(commandPath: string | null | undefined): boolean {
  if (typeof commandPath !== "string") return false;
  const trimmed = commandPath.trim();
  if (trimmed.length === 0) return false;
  const base = trimmed.split(/[\\/]/).pop() ?? "";
  return (
    base === "zcode-acp" ||
    base === "zcode-acp-server" ||
    base === "zcode-acp.sh" ||
    base === "zcode-acp.mjs"
  );
}

export function defaultZcodeHome(homeDirectory: string): string {
  return NodePath.join(homeDirectory, ".zcode");
}

function resolveQuotaHost(baseURL: string): string {
  return baseURL.includes("api.z.ai") ? ZCODE_ZAI_HOST : ZCODE_BIGMODEL_HOST;
}

function resolveFallbackV1Secret(platform?: string): string {
  let username = "unknown";
  try {
    username = NodeOS.userInfo().username;
  } catch {
    // Sandboxed environments may lack userInfo().
  }
  return `zcode-credential-fallback:${platform ?? HostProcess.Platform.defaultValue()}:${NodeOS.homedir()}:${username}`;
}

function decryptAesGcm(
  key: Buffer,
  ivRaw: string,
  tagRaw: string,
  cipherRaw: string,
): string | null {
  try {
    const iv = Buffer.from(ivRaw, "base64url");
    const authTag = Buffer.from(tagRaw, "base64url");
    const cipherText = Buffer.from(cipherRaw, "base64url");
    const decipher = NodeCrypto.createDecipheriv(CIPHER_ALGORITHM, key, iv);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(cipherText), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

function decryptV2Env(value: string, secretCandidates: readonly string[]): string | null {
  const rest = value.slice(ENCRYPTED_V2_ENV_PREFIX.length);
  const colon = rest.indexOf(":");
  if (colon === -1) return null;
  const fingerprint = rest.slice(0, colon);
  const parts = rest.slice(colon + 1).split(".");
  if (parts.length !== 3) return null;
  const [ivRaw, tagRaw, cipherRaw] = parts;
  if (!ivRaw || !tagRaw || !cipherRaw) return null;
  for (const secret of secretCandidates) {
    if (secret.length === 0) continue;
    const key = NodeCrypto.createHash("sha256").update(secret).digest();
    const expected = NodeCrypto.createHash("sha256").update(key).digest("hex").slice(0, 24);
    if (fingerprint !== expected) continue;
    const decrypted = decryptAesGcm(key, ivRaw, tagRaw, cipherRaw);
    if (decrypted !== null) return decrypted;
  }
  return null;
}

/**
 * Decrypts a single entry from `~/.zcode/v2/credentials.json`.
 * Supports plaintext, `enc:v1:<iv>.<tag>.<ciphertext>`, and
 * `enc:v2:env:<fp24>:<iv>.<tag>.<ciphertext>`. Unknown `enc:` prefixes (such
 * as `enc:v2:os:`) return `null` instead of leaking ciphertext as a token.
 */
function decryptZcodeCredentialValue(
  raw: string,
  secret?: string,
  platform?: string,
): string | null {
  if (!raw.startsWith("enc:")) return raw;
  if (raw.startsWith(ENCRYPTED_V2_OS_PREFIX)) return null;
  if (raw.startsWith(ENCRYPTED_V2_ENV_PREFIX)) {
    const candidates: string[] = [];
    if (secret !== undefined && secret.length > 0) {
      candidates.push(secret);
      const stripped = secret.replace(/[\r\n]+$/, "");
      if (stripped.length > 0 && stripped !== secret) candidates.push(stripped);
    }
    return decryptV2Env(raw, candidates);
  }
  if (!raw.startsWith(ENCRYPTED_V1_PREFIX)) return null;
  const parts = raw.slice(ENCRYPTED_V1_PREFIX.length).split(".");
  if (parts.length !== 3) return null;
  const [ivRaw, tagRaw, cipherRaw] = parts;
  if (!ivRaw || !tagRaw || !cipherRaw) return null;
  const effectiveSecret =
    secret !== undefined && secret.trim().length > 0
      ? secret.trim()
      : resolveFallbackV1Secret(platform);
  const key = NodeCrypto.createHash("sha256").update(effectiveSecret).digest();
  return decryptAesGcm(key, ivRaw, tagRaw, cipherRaw);
}

function parseJsonObject(raw: string | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function activeAccountId(store: Readonly<Record<string, string>>): string | null {
  const provider = store["oauth:active_provider"]?.trim();
  if (!provider) return null;
  const profile = parseJsonObject(store[`oauth:${provider}:user_info`]);
  if (!profile) return null;
  if (typeof profile.id === "string") return profile.id;
  if ((provider === "zai" || provider === "zai_cn") && typeof profile.user_id === "string") {
    return profile.user_id;
  }
  return null;
}

function codingPlanLoginToken(
  store: Readonly<Record<string, string>>,
  family: "bigmodel" | "zai",
): string | null {
  const direct = store[`oauth:${family}:access_token`]?.trim() || null;
  let linked: string | null = null;
  if (family === "bigmodel") {
    const record = parseJsonObject(store["oauth:linked_bigmodel"]);
    const accountId = activeAccountId(store);
    if (
      record &&
      typeof record.accessToken === "string" &&
      accountId !== null &&
      record.userId === accountId
    ) {
      linked = record.accessToken.trim() || null;
    }
  }
  const token = linked ?? direct;
  return token ? token.replace(/^Bearer\s+/iu, "") || null : null;
}

async function readJsonFile(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const text = await NodeFSP.readFile(filePath, "utf8");
    return parseJsonObject(text);
  } catch {
    return null;
  }
}

async function readSecret(
  zcodeHome: string,
  envSecret: string | undefined,
  envSecretFile: string | undefined,
): Promise<string | undefined> {
  if (envSecret !== undefined && envSecret.length > 0 && !envSecretFile) {
    return envSecret;
  }
  const secretPath = envSecretFile || NodePath.join(zcodeHome, "credential-secret");
  try {
    return await NodeFSP.readFile(secretPath, "utf8");
  } catch {
    return envSecret && envSecret.length > 0 ? envSecret : undefined;
  }
}

/**
 * Reads quota credential candidates in priority order:
 * 1. `~/.zcode/v2/acp-accounts.json` (manual Coding Plan key setup)
 * 2. `~/.zcode/v2/config.json` (static provider API key if present)
 * 3. `~/.zcode/v2/credentials.json` (OAuth login JWTs decrypted via secret)
 */
export async function readZcodeQuotaCandidates(
  zcodeHome: string,
  envSecret?: string,
  envSecretFile?: string,
  platform?: string,
): Promise<ReadonlyArray<ZcodeQuotaCandidate>> {
  const seen = new Set<string>();
  const candidates: ZcodeQuotaCandidate[] = [];
  const push = (host: string, rawToken: string | null | undefined) => {
    const token = rawToken?.trim().replace(/^Bearer\s+/iu, "") ?? "";
    if (token.length === 0) return;
    const key = `${host}\0${token}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ host, token });
  };

  const bridgeAccounts = await readJsonFile(NodePath.join(zcodeHome, "v2", "acp-accounts.json"));
  if (bridgeAccounts?.version === 1 && isRecord(bridgeAccounts.accounts)) {
    const bigmodel = bridgeAccounts.accounts.bigmodel;
    if (isRecord(bigmodel) && typeof bigmodel.apiKey === "string") {
      push(ZCODE_BIGMODEL_HOST, bigmodel.apiKey);
    }
    const zai = bridgeAccounts.accounts.zai;
    if (isRecord(zai) && typeof zai.apiKey === "string") {
      push(ZCODE_ZAI_HOST, zai.apiKey);
    }
  }

  const desktopConfig = await readJsonFile(NodePath.join(zcodeHome, "v2", "config.json"));
  if (desktopConfig && isRecord(desktopConfig.provider)) {
    for (const rawProvider of Object.values(desktopConfig.provider)) {
      if (!isRecord(rawProvider) || rawProvider.enabled !== true) continue;
      const options = isRecord(rawProvider.options) ? rawProvider.options : null;
      const apiKey = typeof options?.apiKey === "string" ? options.apiKey : "";
      const baseURL = typeof options?.baseURL === "string" ? options.baseURL : "";
      if (apiKey.trim().length > 0) {
        push(resolveQuotaHost(baseURL), apiKey);
      }
    }
  }

  const encryptedStore = await readJsonFile(NodePath.join(zcodeHome, "v2", "credentials.json"));
  if (encryptedStore) {
    const secret = await readSecret(zcodeHome, envSecret, envSecretFile);
    const decrypted: Record<string, string> = {};
    for (const [key, value] of Object.entries(encryptedStore)) {
      if (typeof value !== "string") continue;
      const plain = decryptZcodeCredentialValue(value, secret, platform);
      if (plain !== null) decrypted[key] = plain;
    }
    push(ZCODE_BIGMODEL_HOST, codingPlanLoginToken(decrypted, "bigmodel"));
    push(ZCODE_ZAI_HOST, codingPlanLoginToken(decrypted, "zai"));
  }

  return candidates;
}

/**
 * BigModel returns HTTP 200 even on auth rejections (`code: 1000` / `code: 401`
 * with `success: false`). That means try the next credential candidate.
 */
export function isZcodeQuotaAuthRejection(document: unknown): boolean {
  if (!isRecord(document)) return false;
  return document.success === false && (document.code === 1000 || document.code === 401);
}
