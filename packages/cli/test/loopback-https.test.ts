import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import https from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { VaelHttpClient } from "../src/client.js";
import { fetchDaemonHealth } from "../src/runtime/health.js";
import { isLoopbackHttpsUrl } from "../src/runtime/loopback-https.js";

describe("loopback HTTPS CLI probing", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it("only matches https:// URLs targeting loopback interfaces", () => {
    expect(isLoopbackHttpsUrl("https://127.0.0.1:8787/health")).toBe(true);
    expect(isLoopbackHttpsUrl("https://localhost:8787/health")).toBe(true);
    expect(isLoopbackHttpsUrl("https://[::1]:8787/health")).toBe(true);

    expect(isLoopbackHttpsUrl("http://127.0.0.1:8787/health")).toBe(false);
    expect(isLoopbackHttpsUrl("https://192.168.1.50:8787/health")).toBe(false);
    expect(isLoopbackHttpsUrl("https://vael.lan.example.com:8787/health")).toBe(false);
    expect(isLoopbackHttpsUrl("not-a-url")).toBe(false);
  });

  it("probes local HTTPS daemons even when the certificate SAN does not include 127.0.0.1", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "vael-cli-tls-"));
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }));

    const certPath = path.join(tmpDir, "cert.pem");
    const keyPath = path.join(tmpDir, "key.pem");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-nodes",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-days",
        "7",
        "-subj",
        "/CN=vael-lan-only.internal",
        "-addext",
        "subjectAltName=DNS:vael-lan-only.internal",
      ],
      { stdio: "pipe" },
    );

    const [cert, key] = await Promise.all([readFile(certPath, "utf8"), readFile(keyPath, "utf8")]);
    const srv = https.createServer({ cert, key }, (req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/health") {
        res.end(
          JSON.stringify({
            ok: true,
            pid: 4242,
            appVersion: "1.2.3",
            onlineNodes: 1,
            activeRuns: 0,
            tls: { enabled: true },
          }),
        );
        return;
      }
      res.end(JSON.stringify({ ok: true, path: req.url }));
    });

    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
    const { port } = srv.address() as AddressInfo;
    const baseUrl = `https://127.0.0.1:${port}`;

    const health = await fetchDaemonHealth(baseUrl);
    expect(health?.ok).toBe(true);
    expect(health?.pid).toBe(4242);
    expect(health?.tls?.enabled).toBe(true);

    const client = new VaelHttpClient({ baseUrl });
    const echo = await client.request<{ ok: boolean; path: string }>("GET", "/api/ping");
    expect(echo).toEqual({ ok: true, path: "/api/ping" });
  });
});
