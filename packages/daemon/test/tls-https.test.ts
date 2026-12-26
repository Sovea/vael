import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import type { TLSSocket } from "node:tls";
import type { HubAddressesResponse, HubTlsStatus } from "@vael/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { VaelControlPlane } from "../src/control-plane.js";
import { readDaemonConfig, writeDaemonConfig } from "../src/runtime-security.js";
import { VaelServer } from "../src/server.js";
import { loadAndValidateTlsMaterial, resolveDaemonTlsPaths } from "../src/tls.js";

function generateSelfSignedCert(
  dir: string,
  prefix: string,
  options: { cn: string; org?: string; san: string; days: number },
): { certPath: string; keyPath: string } {
  const certPath = path.join(dir, `${prefix}.pem`);
  const keyPath = path.join(dir, `${prefix}.key`);
  const subject = `/O=${options.org ?? "Vael Test CA"}/CN=${options.cn}`;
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
      String(options.days),
      "-subj",
      subject,
      "-addext",
      `subjectAltName=${options.san}`,
    ],
    { stdio: "pipe" },
  );
  return { certPath, keyPath };
}

function httpsJsonRequest<T>(
  url: string,
  options?: { method?: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; data: T; peerCn: string | undefined }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method: options?.method ?? "GET",
        headers: options?.headers,
        agent: false,
        rejectUnauthorized: false,
      },
      (res) => {
        const tlsSocket = res.socket as TLSSocket;
        const peerCert = tlsSocket.getPeerCertificate();
        const peerCn =
          typeof peerCert.subject?.CN === "string"
            ? peerCert.subject.CN
            : Array.isArray(peerCert.subject?.CN)
              ? peerCert.subject.CN[0]
              : undefined;
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        });
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: res.statusCode ?? 0,
            data: JSON.parse(text) as T,
            peerCn,
          });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    if (options?.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

describe("Native HTTPS & TLS support", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it("validates TLS path pairing and extracts X.509 certificate metadata", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "vael-tls-meta-"));
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }));

    expect(resolveDaemonTlsPaths({})).toBeUndefined();
    expect(() => resolveDaemonTlsPaths({ certPath: "/tmp/a.pem" })).toThrow(
      /Both --tls-cert and --tls-key/,
    );
    expect(() => resolveDaemonTlsPaths({ keyPath: "/tmp/a.key" })).toThrow(
      /Both --tls-cert and --tls-key/,
    );
    expect(() => resolveDaemonTlsPaths({ caPath: "/tmp/ca.pem" })).toThrow(/--tls-ca requires/);

    const first = generateSelfSignedCert(tmpDir, "first", {
      cn: "vael.lan.test",
      org: "Lab Internal CA",
      san: "DNS:vael.lan.test,IP:192.168.10.5",
      days: 10,
    });
    const second = generateSelfSignedCert(tmpDir, "second", {
      cn: "other.lan.test",
      san: "DNS:other.lan.test",
      days: 60,
    });

    const loaded = await loadAndValidateTlsMaterial(first);
    expect(loaded.metadata.enabled).toBe(true);
    expect(loaded.metadata.subject).toBe("vael.lan.test");
    expect(loaded.metadata.issuer).toContain("Lab Internal CA");
    expect(loaded.metadata.sans).toEqual(["vael.lan.test", "192.168.10.5"]);
    expect(loaded.metadata.expired).toBe(false);
    expect(loaded.metadata.expiringSoon).toBe(true);
    expect(loaded.metadata.daysRemaining).toBeGreaterThanOrEqual(9);
    expect(loaded.metadata.daysRemaining).toBeLessThanOrEqual(11);

    // Mismatched certificate + private key must fail pre-flight validation
    await expect(
      loadAndValidateTlsMaterial({ certPath: first.certPath, keyPath: second.keyPath }),
    ).rejects.toThrow(/validation failed/i);

    // Missing file must fail clearly
    await expect(
      loadAndValidateTlsMaterial({
        certPath: path.join(tmpDir, "missing.pem"),
        keyPath: first.keyPath,
      }),
    ).rejects.toThrow(/not found/i);
  });

  it("persists TLS paths in daemon.json without altering other fields", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "vael-tls-cfg-"));
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }));

    await writeDaemonConfig(tmpDir, {
      host: "0.0.0.0",
      port: 8787,
      noLocalNode: false,
      allowInsecureNoAuth: false,
      requireAuth: true,
      tlsCertPath: "/etc/vael/fullchain.pem",
      tlsKeyPath: "/etc/vael/privkey.pem",
      updatedAt: 1_700_000_000_000,
    });

    const readBack = await readDaemonConfig(tmpDir);
    expect(readBack?.tlsCertPath).toBe("/etc/vael/fullchain.pem");
    expect(readBack?.tlsKeyPath).toBe("/etc/vael/privkey.pem");
    expect(readBack?.tlsCaPath).toBeUndefined();
  });

  it("serves HTTPS + WSS, reports /api/system/tls, hot-reloads certificates, and preserves active TLS on invalid reload", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "vael-tls-server-"));
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }));

    const certDir = path.join(tmpDir, "certs");
    const dataDir = path.join(tmpDir, "data");
    const { certPath, keyPath } = generateSelfSignedCert(tmpDir, "live", {
      cn: "vael-v1.lan.test",
      org: "Vael Test CA",
      san: "DNS:vael-v1.lan.test,IP:127.0.0.1",
      days: 60,
    });

    // Copy into dedicated certDir so we can swap live cert/key files in place
    const activeCertPath = path.join(certDir, "fullchain.pem");
    const activeKeyPath = path.join(certDir, "privkey.pem");
    const { mkdir, copyFile } = await import("node:fs/promises");
    await mkdir(certDir, { recursive: true });
    await copyFile(certPath, activeCertPath);
    await copyFile(keyPath, activeKeyPath);

    const cp = new VaelControlPlane({ dataDir, disableLocalNode: true });
    const server = new VaelServer(cp, {
      host: "127.0.0.1",
      port: 0,
      authToken: "vlt_test_tls_token_12345",
      webDistDir: null,
      disableAutoUpdateCheck: true,
      tls: { certPath: activeCertPath, keyPath: activeKeyPath },
    });

    const startBots = vi.spyOn(cp.bots, "start");
    const updateBots = vi.spyOn(cp.bots, "updateHubCertificate");
    const bound = await server.start();
    cleanups.push(() => server.stop());

    expect(bound.url.startsWith("https://127.0.0.1:")).toBe(true);
    expect(bound.wsUrl.startsWith("wss://127.0.0.1:")).toBe(true);
    const initial = await loadAndValidateTlsMaterial({ certPath, keyPath });
    expect(startBots).toHaveBeenCalledWith(bound.url, initial.leafCertificate);

    // 1. /health reports tls.enabled = true
    const healthRes = await httpsJsonRequest<{ ok: boolean; tls?: { enabled: boolean } }>(
      `${bound.url}/health`,
    );
    expect(healthRes.status).toBe(200);
    expect(healthRes.data.ok).toBe(true);
    expect(healthRes.data.tls?.enabled).toBe(true);
    expect(healthRes.peerCn).toBe("vael-v1.lan.test");

    // 2. /api/system/tls requires auth and exposes read-only metadata only
    const unauthTls = await httpsJsonRequest<{ error?: { code: string } }>(
      `${bound.url}/api/system/tls`,
    );
    expect(unauthTls.status).toBe(401);

    const authHeaders = { Authorization: "Bearer vlt_test_tls_token_12345" };
    const tlsRes = await httpsJsonRequest<{ tls: HubTlsStatus }>(`${bound.url}/api/system/tls`, {
      headers: authHeaders,
    });
    expect(tlsRes.status).toBe(200);
    expect(tlsRes.data.tls.enabled).toBe(true);
    expect(tlsRes.data.tls.subject).toBe("vael-v1.lan.test");
    expect(tlsRes.data.tls.sans).toEqual(["vael-v1.lan.test", "127.0.0.1"]);
    expect(tlsRes.data.tls.expired).toBe(false);
    expect(tlsRes.data.tls.expiringSoon).toBe(false);
    expect(tlsRes.data.tls.lastReloadError).toBeNull();
    // Never leak file paths or private key material
    const serialized = JSON.stringify(tlsRes.data);
    expect(serialized).not.toContain(activeKeyPath);
    expect(serialized).not.toContain("PRIVATE KEY");

    // 3. /api/hub/addresses advertises https:// URLs when TLS is active
    const addrRes = await httpsJsonRequest<HubAddressesResponse>(`${bound.url}/api/hub/addresses`, {
      headers: authHeaders,
    });
    expect(addrRes.status).toBe(200);
    expect(addrRes.data.candidates.length).toBeGreaterThan(0);
    expect(addrRes.data.candidates.every((c) => c.url.startsWith("https://"))).toBe(true);

    // 4. WSS client connection succeeds natively
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(bound.wsUrl, {
        headers: authHeaders,
        rejectUnauthorized: false,
      });
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error("Timed out opening WSS connection"));
      }, 5_000);
      ws.once("open", () => {
        clearTimeout(timer);
        ws.close();
        resolve();
      });
      ws.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    // 5. Rotate certificate on disk and hot-reload without restarting server
    const rotated = generateSelfSignedCert(tmpDir, "rotated", {
      cn: "vael-v2.lan.test",
      org: "Vael Rotated CA",
      san: "DNS:vael-v2.lan.test,IP:127.0.0.1",
      days: 90,
    });
    await copyFile(rotated.certPath, activeCertPath);
    await copyFile(rotated.keyPath, activeKeyPath);

    const reloadRes = await httpsJsonRequest<{ tls: HubTlsStatus }>(
      `${bound.url}/api/system/tls/reload`,
      { method: "POST", headers: authHeaders },
    );
    expect(reloadRes.status).toBe(200);
    expect(reloadRes.data.tls.subject).toBe("vael-v2.lan.test");
    expect(reloadRes.data.tls.lastReloadError).toBeNull();

    const next = await loadAndValidateTlsMaterial(rotated);
    expect(updateBots).toHaveBeenLastCalledWith(next.leafCertificate);

    // New TLS handshake must present the rotated certificate
    const afterRotateHealth = await httpsJsonRequest<{ ok: boolean }>(`${bound.url}/health`);
    expect(afterRotateHealth.status).toBe(200);
    expect(afterRotateHealth.peerCn).toBe("vael-v2.lan.test");

    // 6. Corrupt the key file -> reload fails cleanly and preserves the live v2 certificate
    await writeFile(activeKeyPath, "not-a-valid-private-key", "utf8");
    const badReloadRes = await httpsJsonRequest<{ error?: { code: string; message: string } }>(
      `${bound.url}/api/system/tls/reload`,
      { method: "POST", headers: authHeaders },
    );
    expect(badReloadRes.status).toBe(400);
    expect(badReloadRes.data.error?.code).toBe("VALIDATION_ERROR");

    const afterFailedReload = await httpsJsonRequest<{ tls: HubTlsStatus }>(
      `${bound.url}/api/system/tls`,
      { headers: authHeaders },
    );
    expect(afterFailedReload.status).toBe(200);
    expect(afterFailedReload.peerCn).toBe("vael-v2.lan.test");
    expect(afterFailedReload.data.tls.subject).toBe("vael-v2.lan.test");
    expect(afterFailedReload.data.tls.lastReloadError).toBeTruthy();
    expect(updateBots).toHaveBeenLastCalledWith(next.leafCertificate);
  });

  it("reports TLS disabled on plain HTTP hubs and rejects manual reload", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "vael-http-only-"));
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }));

    const cp = new VaelControlPlane({ dataDir: tmpDir, disableLocalNode: true });
    const server = new VaelServer(cp, {
      host: "127.0.0.1",
      port: 0,
      webDistDir: null,
      disableAutoUpdateCheck: true,
    });
    const bound = await server.start();
    cleanups.push(() => server.stop());

    const res = await fetch(`${bound.url}/api/system/tls`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { tls: HubTlsStatus };
    expect(body.tls.enabled).toBe(false);
    expect(body.tls.subject).toBeNull();

    const reloadRes = await fetch(`${bound.url}/api/system/tls/reload`, { method: "POST" });
    expect(reloadRes.status).toBe(400);
  });
});
