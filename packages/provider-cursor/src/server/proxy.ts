// @effect-diagnostics nodeBuiltinImport:off -- The Cursor SDK dials with node:http2 and node:https. Effect's HttpClient cannot sit under http2.connect.
import * as NodeHttp from "node:http";
import type * as NodeHttp2 from "node:http2";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodeStream from "node:stream";
import * as NodeTls from "node:tls";

const MAX_PROXY_RESPONSE_HEAD = 16 * 1024;

function stripBrackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function bypassesProxy(noProxy: string, hostname: string, port: number): boolean {
  const host = hostname.toLowerCase();
  for (const raw of noProxy.split(/[\s,]+/)) {
    const entry = raw.trim().toLowerCase();
    if (entry === "") continue;
    if (entry === "*") return true;
    const portMatch = /^(.+):(\d+)$/.exec(entry);
    if (portMatch && !entry.startsWith("[") && Number(portMatch[2]) !== port) continue;
    const entryHost = stripBrackets(portMatch ? portMatch[1]! : entry);
    if (entryHost.startsWith("*.") || entryHost.startsWith(".")) {
      if (host.endsWith(entryHost.slice(entryHost.indexOf(".")))) return true;
    } else if (host === entryHost) {
      return true;
    }
  }
  return false;
}

/** Resolves the proxy for an HTTPS origin the way Node's `NODE_USE_ENV_PROXY` does. */
export function httpsProxyFor(
  env: NodeJS.ProcessEnv,
  hostname: string,
  port: number,
): URL | undefined {
  const value = env.https_proxy || env.HTTPS_PROXY;
  if (!value) return undefined;
  const noProxy = env.no_proxy || env.NO_PROXY || "";
  if (bypassesProxy(noProxy, stripBrackets(hostname), port)) return undefined;
  try {
    const proxy = new URL(value);
    return proxy.protocol === "http:" || proxy.protocol === "https:" ? proxy : undefined;
  } catch {
    return undefined;
  }
}

function connectRequest(proxy: URL, authority: string): string {
  const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`];
  if (proxy.username !== "" || proxy.password !== "") {
    const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
    lines.push(`Proxy-Authorization: Basic ${Buffer.from(credentials).toString("base64")}`);
  }
  return `${lines.join("\r\n")}\r\n\r\n`;
}

/**
 * A byte stream to `host:port` through an HTTP CONNECT proxy. It is usable
 * immediately: writes made before the proxy answers are held, so callers that
 * need a socket synchronously (such as `http2.connect`'s `createConnection`)
 * can layer TLS on it right away.
 */
export class ProxyTunnel extends NodeStream.Duplex {
  readonly #socket: NodeNet.Socket;
  #established = false;
  readonly #held: Array<() => void> = [];

  constructor(proxy: URL, host: string, port: number) {
    super();
    const secureProxy = proxy.protocol === "https:";
    const proxyHost = stripBrackets(proxy.hostname);
    const proxyPort = Number(proxy.port) || (secureProxy ? 443 : 80);
    const socket = secureProxy
      ? NodeTls.connect({
          host: proxyHost,
          port: proxyPort,
          ...(NodeNet.isIP(proxyHost) ? {} : { servername: proxyHost }),
        })
      : NodeNet.connect(proxyPort, proxyHost);
    this.#socket = socket;
    const authority = NodeNet.isIPv6(host) ? `[${host}]:${port}` : `${host}:${port}`;
    socket.once(secureProxy ? "secureConnect" : "connect", () => {
      socket.write(connectRequest(proxy, authority));
    });

    let head = Buffer.alloc(0);
    const onHead = (chunk: Buffer) => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end === -1) {
        if (head.length > MAX_PROXY_RESPONSE_HEAD) {
          this.destroy(new Error(`Proxy response to CONNECT ${authority} is too large`));
        }
        return;
      }
      socket.off("data", onHead);
      const statusLine = head.subarray(0, head.indexOf("\r\n")).toString("latin1");
      if (!/^HTTP\/1\.[01] 2\d\d(?:\s|$)/.test(statusLine)) {
        this.destroy(new Error(`Proxy refused CONNECT ${authority}: ${statusLine}`));
        return;
      }
      this.#established = true;
      socket.on("data", (data: Buffer) => {
        if (!this.push(data)) socket.pause();
      });
      socket.on("end", () => this.push(null));
      const rest = head.subarray(end + 4);
      if (rest.length > 0 && !this.push(rest)) socket.pause();
      for (const release of this.#held.splice(0)) release();
    };
    socket.on("data", onHead);
    socket.on("error", (error) => this.destroy(error));
    socket.on("close", () => {
      this.destroy(
        this.#established
          ? undefined
          : new Error(`Proxy closed the connection before CONNECT ${authority} completed`),
      );
    });
  }

  override _read(): void {
    if (this.#established) this.#socket.resume();
  }

  override _write(
    chunk: Buffer,
    encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    const write = () => this.#socket.write(chunk, encoding, callback);
    if (this.#established) write();
    else this.#held.push(write);
  }

  override _final(callback: (error?: Error | null) => void): void {
    const end = () => this.#socket.end(callback);
    if (this.#established) end();
    else this.#held.push(end);
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.#socket.destroy();
    callback(error);
  }
}

type SetGlobalProxyFromEnv = (env: NodeJS.ProcessEnv) => void;

/**
 * The Cursor SDK talks to its backend over `node:http2` and `node:https` and
 * ignores the standard proxy variables, so on hosts that can only reach Cursor
 * through a proxy every run stalls. Route both through `HTTPS_PROXY`.
 */
let installed = false;

export function installCursorSdkProxy(env: NodeJS.ProcessEnv): void {
  if (installed) return;
  const httpsProxy = env.https_proxy || env.HTTPS_PROXY;
  if (!httpsProxy) return;
  installed = true;
  // Node 24.5+; older runtimes keep direct agents. HTTP_PROXY is left out so
  // plain-http loopback MCP servers never detour through the proxy.
  (NodeHttp as { setGlobalProxyFromEnv?: SetGlobalProxyFromEnv }).setGlobalProxyFromEnv?.({
    HTTPS_PROXY: httpsProxy,
    NO_PROXY: env.no_proxy || env.NO_PROXY || "",
  });

  // The SDK reads `connect` off the module namespace at call time, so patching
  // the CJS export and syncing builtin ESM exports reaches it.
  const http2 = NodeModule.createRequire(import.meta.url)("node:http2") as typeof NodeHttp2;
  const connect = http2.connect;
  type ConnectListener = (
    session: NodeHttp2.ClientHttp2Session,
    socket: NodeNet.Socket | NodeTls.TLSSocket,
  ) => void;
  const proxiedConnect = (
    authority: string | URL,
    optionsOrListener?: NodeHttp2.SecureClientSessionOptions | ConnectListener,
    maybeListener?: ConnectListener,
  ) => {
    const options = typeof optionsOrListener === "function" ? undefined : optionsOrListener;
    const listener = typeof optionsOrListener === "function" ? optionsOrListener : maybeListener;
    const url = typeof authority === "string" ? new URL(authority) : authority;
    const host = stripBrackets(url.hostname);
    const port = Number(url.port) || 443;
    const proxy =
      url.protocol === "https:" && !options?.createConnection
        ? httpsProxyFor(env, host, port)
        : undefined;
    if (!proxy) return connect(authority, options, listener);
    return connect(
      authority,
      {
        ...options,
        createConnection: (_authority, sessionOptions) =>
          NodeTls.connect({
            ...(sessionOptions as NodeTls.ConnectionOptions),
            host,
            port,
            socket: new ProxyTunnel(proxy, host, port),
            ALPNProtocols: ["h2"],
            ...(NodeNet.isIP(host) ? {} : { servername: options?.servername ?? host }),
          }),
      },
      listener,
    );
  };
  http2.connect = proxiedConnect as typeof http2.connect;
  NodeModule.syncBuiltinESMExports();
}
