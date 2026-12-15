import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { VaelControlPlane } from "../src/control-plane.js";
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
});
