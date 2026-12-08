import * as NodeNet from "node:net";

import { describe, expect, it } from "vite-plus/test";

import { ProxyTunnel, httpsProxyFor } from "./proxy.ts";

const listen = async (server: NodeNet.Server) => {
  server.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  return (server.address() as NodeNet.AddressInfo).port;
};

describe("httpsProxyFor", () => {
  const env = {
    HTTPS_PROXY: "http://127.0.0.1:7890",
    NO_PROXY: "localhost,127.0.0.1,.zxytech.cn,*.internal,example.org:8443",
  };

  it("proxies origins that NO_PROXY does not cover", () => {
    expect(httpsProxyFor(env, "api2.cursor.sh", 443)?.href).toBe("http://127.0.0.1:7890/");
    expect(httpsProxyFor(env, "example.org", 443)).toBeDefined();
  });

  it.each([
    ["localhost", 443],
    ["127.0.0.1", 443],
    ["docs.zxytech.cn", 443],
    ["db.internal", 443],
    ["example.org", 8443],
  ])("bypasses %s:%d", (host, port) => {
    expect(httpsProxyFor(env, host, port)).toBeUndefined();
  });

  it("does nothing without HTTPS_PROXY", () => {
    expect(httpsProxyFor({ HTTP_PROXY: "http://127.0.0.1:7890" }, "api2.cursor.sh", 443)).toBe(
      undefined,
    );
  });
});

describe("ProxyTunnel", () => {
  it("holds early writes until the proxy accepts CONNECT", async () => {
    const echo = NodeNet.createServer((socket) => socket.pipe(socket));
    const echoPort = await listen(echo);
    const requests: string[] = [];
    const proxy = NodeNet.createServer((client) => {
      client.once("data", (head: Buffer) => {
        requests.push(head.toString("latin1").split("\r\n")[0]!);
        const upstream = NodeNet.connect(echoPort, "127.0.0.1", () => {
          client.write("HTTP/1.1 200 Connection established\r\n\r\n");
          client.pipe(upstream);
          upstream.pipe(client);
        });
      });
    });
    const proxyPort = await listen(proxy);

    const tunnel = new ProxyTunnel(new URL(`http://127.0.0.1:${proxyPort}`), "upstream.test", 443);
    tunnel.write("ping");
    const reply = await new Promise<Buffer>((resolve) => tunnel.once("data", resolve));
    expect(reply.toString()).toBe("ping");
    expect(requests).toEqual(["CONNECT upstream.test:443 HTTP/1.1"]);

    tunnel.destroy();
    proxy.close();
    echo.close();
  });

  it("fails when the proxy refuses CONNECT", async () => {
    const proxy = NodeNet.createServer((client) => {
      client.once("data", () => client.end("HTTP/1.1 403 Forbidden\r\n\r\n"));
    });
    const proxyPort = await listen(proxy);

    const tunnel = new ProxyTunnel(new URL(`http://127.0.0.1:${proxyPort}`), "upstream.test", 443);
    tunnel.write("ping");
    const error = await new Promise<Error>((resolve) => tunnel.once("error", resolve));
    expect(String(error)).toContain("403 Forbidden");

    proxy.close();
  });
});
