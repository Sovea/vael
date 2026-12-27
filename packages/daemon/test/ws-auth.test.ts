import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { VaelControlPlane } from "../src/control-plane.js";
import {
  readDaemonConfig,
  readPersistedDaemonAuthToken,
  writeDaemonConfig,
  writePersistedDaemonAuthToken,
} from "../src/runtime-security.js";
import { VaelServer } from "../src/server.js";
import { constantTimeEquals, parseBearerToken, WsTicketStore } from "../src/ws-tickets.js";

const TOKEN = "hub-secret-token-abc";

function tryConnect(url: string, headers?: Record<string, string>): Promise<"open" | number> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, headers ? { headers } : undefined);
    ws.once("open", () => {
      ws.close();
      resolve("open");
    });
    ws.once("unexpected-response", (_req, res) => {
      resolve(res.statusCode ?? 0);
      ws.terminate();
    });
    ws.once("error", () => resolve(0));
  });
}

describe("Hub auth: constant-time token checks and single-use WebSocket tickets", () => {
  let tmpRoot: string;
  let cp: VaelControlPlane;
  let server: VaelServer;
  let baseUrl: string;
  let wsUrl: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-ws-auth-"));
    const dataDir = path.join(tmpRoot, "vael-data");
    const localNode = new LocalInProcessNode({
      dataDir,
      mockAdapter: new MockProviderAdapter(),
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
    });
    cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    await cp.start();
    server = new VaelServer(cp, { host: "127.0.0.1", port: 0, authToken: TOKEN, webDistDir: null });
    const bound = await server.start();
    baseUrl = bound.url;
    wsUrl = bound.wsUrl;
  });

  afterEach(async () => {
    await server.stop();
    cp.stop();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  async function issueTicket(token = TOKEN): Promise<Response> {
    return fetch(`${baseUrl}/api/ws-tickets`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
  }

  it("rejects wrong, prefixed and missing bearer tokens on the REST API", async () => {
    expect((await fetch(`${baseUrl}/api/tasks`)).status).toBe(401);
    for (const header of [`Bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(0, -1)}`, TOKEN]) {
      const res = await fetch(`${baseUrl}/api/tasks`, { headers: { Authorization: header } });
      expect(res.status).toBe(401);
    }
    const ok = await fetch(`${baseUrl}/api/tasks`, {
      headers: { Authorization: `bearer  ${TOKEN}` },
    });
    expect(ok.status).toBe(200);
  });

  it("requires auth to mint tickets and accepts each ticket exactly once", async () => {
    expect((await issueTicket("wrong")).status).toBe(401);

    const res = await issueTicket();
    expect(res.status).toBe(201);
    const { ticket, expiresAt } = (await res.json()) as { ticket: string; expiresAt: number };
    expect(ticket).toMatch(/^vwt_[0-9a-f]{48}$/);
    expect(expiresAt).toBeGreaterThan(Date.now());

    expect(await tryConnect(`${wsUrl}?ticket=${ticket}`)).toBe("open");
    // Replaying the same ticket is refused.
    expect(await tryConnect(`${wsUrl}?ticket=${ticket}`)).toBe(401);
  });

  it("no longer accepts the long-lived token in the WebSocket URL", async () => {
    expect(await tryConnect(`${wsUrl}?token=${TOKEN}`)).toBe(401);
    expect(await tryConnect(wsUrl)).toBe(401);
    expect(await tryConnect(wsUrl, { Authorization: `Bearer ${TOKEN}` })).toBe("open");
    expect(await tryConnect(wsUrl, { Authorization: "Bearer nope" })).toBe(401);
  });

  it("expires tickets and keeps the helpers strict", () => {
    let now = 1_000;
    const store = new WsTicketStore(30_000, () => now);
    const { ticket } = store.issue();
    now += 30_000;
    expect(store.consume(ticket)).toBe(false);
    expect(store.consume(undefined)).toBe(false);
    expect(store.size).toBe(0);

    expect(constantTimeEquals("abc", "abc")).toBe(true);
    expect(constantTimeEquals("abc", "abcd")).toBe(false);
    expect(parseBearerToken("Bearer  tok ")).toBe("tok");
    expect(parseBearerToken("tok")).toBe("");
    expect(parseBearerToken(undefined)).toBe("");
  });

  it("exposes unauthenticated /api/auth/status probe without leaking secrets", async () => {
    // Missing token -> authRequired=true, authenticated=false (HTTP 200, not 401)
    const missingRes = await fetch(`${baseUrl}/api/auth/status`);
    expect(missingRes.status).toBe(200);
    const missingBody = (await missingRes.json()) as Record<string, unknown>;
    expect(missingBody).toEqual({ authRequired: true, authenticated: false });
    expect(JSON.stringify(missingBody)).not.toContain(TOKEN);

    // Wrong token -> authRequired=true, authenticated=false
    const wrongRes = await fetch(`${baseUrl}/api/auth/status`, {
      headers: { Authorization: "Bearer wrong-token" },
    });
    expect(wrongRes.status).toBe(200);
    expect(await wrongRes.json()).toEqual({ authRequired: true, authenticated: false });

    // Valid token -> authRequired=true, authenticated=true
    const validRes = await fetch(`${baseUrl}/api/auth/status`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    expect(validRes.status).toBe(200);
    expect(await validRes.json()).toEqual({ authRequired: true, authenticated: true });

    // Open server without authToken -> authRequired=false, authenticated=true
    const openServer = new VaelServer(cp, { host: "127.0.0.1", port: 0, webDistDir: null });
    const openBound = await openServer.start();
    try {
      const openRes = await fetch(`${openBound.url}/api/auth/status`);
      expect(openRes.status).toBe(200);
      expect(await openRes.json()).toEqual({ authRequired: false, authenticated: true });
    } finally {
      await openServer.stop();
    }
  });

  it("persists non-secret daemon.json separately from 0600 auth.token", async () => {
    const cfgDir = path.join(tmpRoot, "daemon-cfg");
    await writeDaemonConfig(cfgDir, {
      host: "0.0.0.0",
      port: 7420,
      noLocalNode: true,
      allowInsecureNoAuth: false,
      requireAuth: true,
      reattachGraceMs: 15_000,
      updatedAt: 12345,
    });
    const tokenPath = await writePersistedDaemonAuthToken(cfgDir, TOKEN);
    const st = await stat(tokenPath);
    if (process.platform !== "win32") {
      expect(st.mode & 0o777).toBe(0o600);
    }

    const cfg = await readDaemonConfig(cfgDir);
    expect(cfg).toEqual({
      host: "0.0.0.0",
      port: 7420,
      noLocalNode: true,
      allowInsecureNoAuth: false,
      requireAuth: true,
      reattachGraceMs: 15_000,
      updatedAt: 12345,
    });
    expect(JSON.stringify(cfg)).not.toContain(TOKEN);

    const tokenInfo = await readPersistedDaemonAuthToken(cfgDir);
    expect(tokenInfo?.token).toBe(TOKEN);
  });
});
