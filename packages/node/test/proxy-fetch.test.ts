import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildUpdateProcessEnv } from "../src/package-update.js";
import { buildAcpChildEnv } from "../src/providers/acp/connection.js";
import { fetchWithProxy, resolveEffectiveProxyForUrl } from "../src/providers/acp/proxy-fetch.js";
import { type AcpRegistryDocument, AcpRegistryManager } from "../src/providers/acp/registry.js";

async function listenHttpServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; port: number; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind server");
  return {
    server,
    port: addr.port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/**
 * Starts a minimal RFC 1928 / RFC 1929 SOCKS5 proxy bound to 127.0.0.1 that redirects all
 * target connections to `upstreamPort` on 127.0.0.1 so tests stay 100% offline.
 */
async function startMockSocks5Proxy(options: {
  upstreamPort: number;
  expectedAuth?: { user: string; pass: string };
}): Promise<{ port: number; targetsSeen: string[]; close: () => Promise<void> }> {
  const targetsSeen: string[] = [];
  const server = net.createServer((client) => {
    let phase: "greeting" | "auth" | "connect" | "pipe" = "greeting";
    let buf = Buffer.alloc(0);

    const onData = (chunk: Buffer) => {
      if (phase === "pipe") return;
      buf = Buffer.concat([buf, chunk]);

      if (phase === "greeting") {
        if (buf.byteLength < 2) return;
        const nMethods = buf[1] ?? 0;
        if (buf.byteLength < 2 + nMethods) return;
        const methods = buf.subarray(2, 2 + nMethods);
        buf = buf.subarray(2 + nMethods);
        if (options.expectedAuth) {
          if (!methods.includes(0x02)) {
            client.end(Buffer.from([0x05, 0xff]));
            return;
          }
          client.write(Buffer.from([0x05, 0x02]));
          phase = "auth";
        } else {
          client.write(Buffer.from([0x05, 0x00]));
          phase = "connect";
        }
      }

      if (phase === "auth") {
        if (buf.byteLength < 2) return;
        const ulen = buf[1] ?? 0;
        if (buf.byteLength < 2 + ulen + 1) return;
        const user = buf.subarray(2, 2 + ulen).toString("utf8");
        const plen = buf[2 + ulen] ?? 0;
        if (buf.byteLength < 2 + ulen + 1 + plen) return;
        const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString("utf8");
        buf = buf.subarray(3 + ulen + plen);
        const ok =
          options.expectedAuth &&
          user === options.expectedAuth.user &&
          pass === options.expectedAuth.pass;
        client.write(Buffer.from([0x01, ok ? 0x00 : 0x01]));
        if (!ok) {
          client.end();
          return;
        }
        phase = "connect";
      }

      if (phase === "connect") {
        if (buf.byteLength < 4) return;
        const atyp = buf[3];
        let host = "";
        let offset = 4;
        if (atyp === 0x03) {
          if (buf.byteLength < 5) return;
          const len = buf[4] ?? 0;
          if (buf.byteLength < 5 + len + 2) return;
          host = buf.subarray(5, 5 + len).toString("utf8");
          offset = 5 + len;
        } else if (atyp === 0x01) {
          if (buf.byteLength < 4 + 4 + 2) return;
          host = Array.from(buf.subarray(4, 8)).join(".");
          offset = 8;
        } else {
          client.end();
          return;
        }
        const port = buf.readUInt16BE(offset);
        const leftover = buf.subarray(offset + 2);
        buf = Buffer.alloc(0);
        targetsSeen.push(`${host}:${port}`);

        const upstream = net.connect(options.upstreamPort, "127.0.0.1", () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          phase = "pipe";
          client.off("data", onData);
          if (leftover.byteLength > 0) upstream.write(leftover);
          client.pipe(upstream);
          upstream.pipe(client);
        });
        upstream.on("error", () => client.destroy());
        client.on("error", () => upstream.destroy());
      }
    };

    client.on("data", onData);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind SOCKS5 mock");
  return {
    port: addr.port,
    targetsSeen,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("proxy-fetch & registry hardening", () => {
  let tmpRoot: string;
  let originalFetch: typeof globalThis.fetch;
  const closers: Array<() => Promise<void>> = [];

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-proxy-fetch-"));
    originalFetch = globalThis.fetch;
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    while (closers.length > 0) {
      const fn = closers.pop();
      if (fn) await fn().catch(() => {});
    }
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("routes HTTP requests through an HTTP proxy with Basic auth and follows redirects", async () => {
    const receivedPaths: string[] = [];
    const authHeaders: Array<string | undefined> = [];

    const proxyServer = await listenHttpServer((req, res) => {
      receivedPaths.push(req.url ?? "");
      authHeaders.push(req.headers["proxy-authorization"]);
      if (req.url === "http://registry.offline.test/start") {
        res.writeHead(302, { Location: "http://cdn.offline.test/final.json" });
        res.end();
        return;
      }
      if (req.url === "http://cdn.offline.test/final.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, via: "http-proxy" }));
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    closers.push(proxyServer.close);

    const res = await fetchWithProxy("http://registry.offline.test/start", {
      proxy: {
        mode: "custom",
        url: `http://alice:secret@127.0.0.1:${proxyServer.port}`,
        noProxy: null,
        applyToAgents: true,
      },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, via: "http-proxy" });
    expect(receivedPaths).toEqual([
      "http://registry.offline.test/start",
      "http://cdn.offline.test/final.json",
    ]);
    const expectedAuth = `Basic ${Buffer.from("alice:secret").toString("base64")}`;
    expect(authHeaders).toEqual([expectedAuth, expectedAuth]);
  });

  it("routes requests through a SOCKS5 proxy with username/password auth", async () => {
    const upstream = await listenHttpServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, path: req.url, host: req.headers.host }));
    });
    closers.push(upstream.close);

    const socks = await startMockSocks5Proxy({
      upstreamPort: upstream.port,
      expectedAuth: { user: "bob", pass: "topsecret" },
    });
    closers.push(socks.close);

    const res = await fetchWithProxy("http://archive.offline.test/pkg.tar.gz", {
      proxy: {
        mode: "custom",
        url: `socks5://bob:topsecret@127.0.0.1:${socks.port}`,
        noProxy: null,
        applyToAgents: true,
      },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      path: "/pkg.tar.gz",
      host: "archive.offline.test",
    });
    expect(socks.targetsSeen).toEqual(["archive.offline.test:80"]);
  });

  it("bypasses proxy for loopback URLs and NO_PROXY matches, and reads system env by default", () => {
    expect(
      resolveEffectiveProxyForUrl(
        "http://127.0.0.1:7420/api/health",
        { mode: "custom", url: "http://127.0.0.1:7890", noProxy: null, applyToAgents: true },
        {},
      ).proxyUrl,
    ).toBeNull();

    expect(
      resolveEffectiveProxyForUrl(
        "https://git.corp.internal/repo",
        {
          mode: "custom",
          url: "http://127.0.0.1:7890",
          noProxy: ".corp.internal",
          applyToAgents: true,
        },
        {},
      ).proxyUrl,
    ).toBeNull();

    expect(
      resolveEffectiveProxyForUrl("https://cdn.agentclientprotocol.com/registry.json", undefined, {
        HTTPS_PROXY: "http://127.0.0.1:7890",
      }),
    ).toEqual({
      mode: "system",
      proxyUrl: "http://127.0.0.1:7890",
      displayProxyUrl: "http://127.0.0.1:7890",
    });

    expect(
      resolveEffectiveProxyForUrl(
        "https://cdn.agentclientprotocol.com/registry.json",
        { mode: "direct", url: null, noProxy: null, applyToAgents: true },
        { HTTPS_PROXY: "http://127.0.0.1:7890" },
      ).proxyUrl,
    ).toBeNull();
  });

  it("coalesces concurrent getRegistry refreshes into one request and writes cache atomically", async () => {
    const dataDir = path.join(tmpRoot, "data");
    await mkdir(dataDir, { recursive: true });
    const doc: AcpRegistryDocument = {
      version: "1",
      agents: [{ id: "agent-a", name: "Agent A", version: "1.0.0" }],
    };

    let calls = 0;
    globalThis.fetch = vi.fn(async () => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 40));
      return new Response(JSON.stringify(doc), { status: 200 });
    }) as unknown as typeof fetch;

    const mgr = new AcpRegistryManager(dataDir, {
      registryUrl: "https://offline.invalid/registry.json",
    });
    const results = await Promise.all([
      mgr.getRegistry({ refresh: true }),
      mgr.getRegistry({ refresh: true }),
      mgr.getRegistry({ refresh: true }),
    ]);
    expect(calls).toBe(1);
    for (const r of results) {
      expect(r.agents.map((a) => a.id)).toEqual(["agent-a"]);
    }

    const diskRaw = await readFile(path.join(dataDir, "agents", "registry.json"), "utf8");
    expect(JSON.parse(diskRaw).doc.agents[0].id).toBe("agent-a");
  });

  it("testProxy verifies reachability via custom HTTP proxy and reports sanitized proxy URL", async () => {
    const proxyServer = await listenHttpServer((req, res) => {
      if (req.url === "http://registry.offline.test/registry.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ agents: [] }));
        return;
      }
      res.writeHead(502);
      res.end("bad gateway");
    });
    closers.push(proxyServer.close);

    const mgr = new AcpRegistryManager(path.join(tmpRoot, "proxy-test"), {
      registryUrl: "http://registry.offline.test/registry.json",
    });
    const res = await mgr.testProxy({
      proxy: {
        mode: "custom",
        url: `http://user:pw@127.0.0.1:${proxyServer.port}`,
        noProxy: null,
        applyToAgents: true,
      },
    });
    expect(res.ok).toBe(true);
    expect(res.statusCode).toBe(200);
    expect(res.effectiveMode).toBe("custom");
    expect(res.effectiveProxy).toBe(`http://user:***@127.0.0.1:${proxyServer.port}`);
    expect(res.error).toBeNull();
  });

  it("buildAcpChildEnv unsets proxy vars on empty override and injects loopback NO_PROXY when active", () => {
    const prevHttps = process.env.HTTPS_PROXY;
    const prevNoProxy = process.env.NO_PROXY;
    process.env.HTTPS_PROXY = "http://127.0.0.1:7890";
    delete process.env.NO_PROXY;
    try {
      const inherited = buildAcpChildEnv();
      expect(inherited.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
      expect(inherited.NO_PROXY).toBe("127.0.0.1,localhost,::1");
      expect(inherited.no_proxy).toBe("127.0.0.1,localhost,::1");

      const cleared = buildAcpChildEnv({
        HTTPS_PROXY: "",
        HTTP_PROXY: "",
        ALL_PROXY: "",
        https_proxy: "",
        http_proxy: "",
        all_proxy: "",
      });
      expect(cleared.HTTPS_PROXY).toBeUndefined();
      expect(cleared.HTTP_PROXY).toBeUndefined();
    } finally {
      if (prevHttps === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = prevHttps;
      if (prevNoProxy === undefined) delete process.env.NO_PROXY;
      else process.env.NO_PROXY = prevNoProxy;
    }
  });

  it("buildUpdateProcessEnv applies custom/direct/system proxy modes for package updates", () => {
    const base = { HTTPS_PROXY: "http://host-env:7890", PATH: "/usr/bin" };

    const sysEnv = buildUpdateProcessEnv(base, {
      mode: "system",
      url: null,
      noProxy: null,
      applyToAgents: true,
    });
    expect(sysEnv.HTTPS_PROXY).toBe("http://host-env:7890");
    expect(sysEnv.NO_PROXY).toBe("127.0.0.1,localhost,::1");

    const directEnv = buildUpdateProcessEnv(base, {
      mode: "direct",
      url: null,
      noProxy: null,
      applyToAgents: true,
    });
    expect(directEnv.HTTPS_PROXY).toBeUndefined();
    expect(directEnv.HTTP_PROXY).toBeUndefined();

    const customEnv = buildUpdateProcessEnv(base, {
      mode: "custom",
      url: "http://127.0.0.1:7890",
      noProxy: "registry.internal",
      applyToAgents: false,
    });
    expect(customEnv.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
    expect(customEnv.NO_PROXY).toBe("127.0.0.1,localhost,::1,registry.internal");
  });
});
