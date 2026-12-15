import { mkdir, mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { computeReconnectDelayMs, VaelNodeWsClient } from "@vael/node";
import { type NodeDescriptor, PROTOCOL_VERSION } from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { VaelControlPlane } from "../src/control-plane.js";
import { VaelServer } from "../src/server.js";

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 4_000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

function registerRawNode(ws: WebSocket, nodeId: string, name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onMessage = (raw: WebSocket.RawData) => {
      try {
        const msg = JSON.parse(raw.toString("utf8")) as {
          id?: number;
          error?: { message?: string };
        };
        if (msg.id !== 1) return;
        ws.off("message", onMessage);
        if (msg.error) {
          reject(new Error(msg.error.message ?? "node.register failed"));
        } else {
          resolve();
        }
      } catch {
        // Ignore unrelated frames
      }
    };
    ws.on("message", onMessage);
    const descriptor: NodeDescriptor = {
      id: nodeId,
      name,
      transport: "ws",
      os: process.platform,
      arch: process.arch,
      sshHost: null,
      tags: [],
      agents: [],
      maxConcurrency: 4,
    };
    ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "node.register",
        params: {
          protocolVersion: PROTOCOL_VERSION,
          descriptor,
          draining: false,
          activeRuns: [],
        },
      }),
    );
  });
}

describe("WebSocket Liveness, Heartbeat Staleness, and Reconnect Backoff", () => {
  let tmpRoot: string;
  let hubDataDir: string;
  let nodeDataDir: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-liveness-"));
    hubDataDir = path.join(tmpRoot, "hub-data");
    nodeDataDir = path.join(tmpRoot, "node-data");
    await mkdir(hubDataDir, { recursive: true });
    await mkdir(nodeDataDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  describe("computeReconnectDelayMs", () => {
    it("doubles exponentially per attempt and caps at maxDelayMs with full jitter", () => {
      const ceilings = [0, 1, 2, 3, 4, 5, 6, 50].map((attempt) =>
        computeReconnectDelayMs({
          attempt,
          baseDelayMs: 1_500,
          maxDelayMs: 30_000,
          random: () => 1,
        }),
      );
      expect(ceilings).toEqual([1_500, 3_000, 6_000, 12_000, 24_000, 30_000, 30_000, 30_000]);

      const halfJitter = [0, 1, 2, 3, 4, 5].map((attempt) =>
        computeReconnectDelayMs({
          attempt,
          baseDelayMs: 1_500,
          maxDelayMs: 30_000,
          random: () => 0.5,
        }),
      );
      expect(halfJitter).toEqual([750, 1_500, 3_000, 6_000, 12_000, 15_000]);

      expect(
        computeReconnectDelayMs({
          attempt: 3,
          baseDelayMs: 1_500,
          maxDelayMs: 30_000,
          random: () => 0,
        }),
      ).toBe(0);
    });

    it("handles negative attempts and small caps safely", () => {
      expect(
        computeReconnectDelayMs({
          attempt: -4,
          baseDelayMs: 1_500,
          maxDelayMs: 500,
          random: () => 1,
        }),
      ).toBe(500);
    });
  });

  it("terminates a node socket that stops responding to pings and marks the node offline", async () => {
    const cp = new VaelControlPlane({
      dataDir: hubDataDir,
      disableLocalNode: true,
      outboxPollIntervalMs: 60_000,
    });
    const server = new VaelServer(cp, {
      host: "127.0.0.1",
      port: 0,
      webDistDir: null,
      wsPingIntervalMs: 25,
      wsPongTimeoutMs: 80,
      wsNodeHeartbeatTimeoutMs: 5_000,
    });
    const bound = await server.start();
    const hubWsNodeUrl = `ws://${bound.host}:${bound.port}/ws/node`;

    const silentNodeWs = new WebSocket(hubWsNodeUrl, { autoPong: false });
    let closed = false;
    silentNodeWs.once("close", () => {
      closed = true;
    });

    try {
      await new Promise<void>((resolve, reject) => {
        silentNodeWs.once("open", () => resolve());
        silentNodeWs.once("error", reject);
      });

      await registerRawNode(silentNodeWs, "node_silent", "silent-node");
      expect(cp.getNode("node_silent").status).toBe("online");

      // Because autoPong is disabled and no messages are sent, the hub must terminate it
      // and flow through the existing close handler to mark the node offline.
      await waitUntil(() => closed && cp.getNode("node_silent").status === "offline", 2_000);
      expect(closed).toBe(true);
      expect(cp.getNode("node_silent").status).toBe("offline");
    } finally {
      silentNodeWs.terminate();
      await server.stop();
    }
  });

  it("terminates a node socket that answers pings but stops sending heartbeats or messages", async () => {
    const cp = new VaelControlPlane({
      dataDir: hubDataDir,
      disableLocalNode: true,
      outboxPollIntervalMs: 60_000,
    });
    const server = new VaelServer(cp, {
      host: "127.0.0.1",
      port: 0,
      webDistDir: null,
      wsPingIntervalMs: 20,
      wsPongTimeoutMs: 80,
      wsNodeHeartbeatTimeoutMs: 110,
    });
    const bound = await server.start();
    const hubWsNodeUrl = `ws://${bound.host}:${bound.port}/ws/node`;

    // autoPong: true means protocol-level pongs succeed, but no node.heartbeat messages follow.
    const pongOnlyWs = new WebSocket(hubWsNodeUrl, { autoPong: true });
    let closed = false;
    let receivedPings = 0;
    pongOnlyWs.on("ping", () => {
      receivedPings += 1;
    });
    pongOnlyWs.once("close", () => {
      closed = true;
    });

    try {
      await new Promise<void>((resolve, reject) => {
        pongOnlyWs.once("open", () => resolve());
        pongOnlyWs.once("error", reject);
      });

      await registerRawNode(pongOnlyWs, "node_stale_hb", "stale-heartbeat-node");
      expect(cp.getNode("node_stale_hb").status).toBe("online");

      await waitUntil(() => closed && cp.getNode("node_stale_hb").status === "offline", 2_000);
      expect(receivedPings).toBeGreaterThanOrEqual(1);
      expect(cp.getNode("node_stale_hb").status).toBe("offline");
    } finally {
      pongOnlyWs.terminate();
      await server.stop();
    }
  });

  it("keeps a healthy VaelNodeWsClient online across multiple ping and heartbeat cycles", async () => {
    const cp = new VaelControlPlane({
      dataDir: hubDataDir,
      disableLocalNode: true,
      outboxPollIntervalMs: 60_000,
    });
    const server = new VaelServer(cp, {
      host: "127.0.0.1",
      port: 0,
      webDistDir: null,
      wsPingIntervalMs: 25,
      wsPongTimeoutMs: 80,
      wsNodeHeartbeatTimeoutMs: 120,
    });
    const bound = await server.start();

    const nodeClient = new VaelNodeWsClient({
      nodeId: "node_healthy",
      name: "healthy-node",
      dataDir: nodeDataDir,
      hubWsUrl: `ws://${bound.host}:${bound.port}/ws/node`,
      heartbeatIntervalMs: 35,
      autoReconnect: false,
      registryUrl: "http://127.0.0.1:1/unreachable",
    });

    try {
      await nodeClient.connect();
      expect(cp.getNode("node_healthy").status).toBe("online");

      await new Promise((r) => setTimeout(r, 220));
      expect(cp.getNode("node_healthy").status).toBe("online");
    } finally {
      await nodeClient.disconnect();
      await server.stop();
    }
  });

  it("rejects sendHubRequest (node.register) when the hub does not respond within hubRequestTimeoutMs", async () => {
    const silentHub = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => silentHub.once("listening", () => resolve()));
    const addr = silentHub.address() as AddressInfo;

    const nodeClient = new VaelNodeWsClient({
      nodeId: "node_rpc_timeout",
      name: "rpc-timeout-node",
      dataDir: nodeDataDir,
      hubWsUrl: `ws://127.0.0.1:${addr.port}/ws/node`,
      hubRequestTimeoutMs: 60,
      autoReconnect: false,
      registryUrl: "http://127.0.0.1:1/unreachable",
    });

    try {
      const startedAt = Date.now();
      await expect(nodeClient.connect()).rejects.toThrow(/timed out/i);
      const elapsedMs = Date.now() - startedAt;
      expect(elapsedMs).toBeLessThan(1_500);
    } finally {
      await nodeClient.disconnect();
      await new Promise<void>((resolve) => silentHub.close(() => resolve()));
    }
  });

  it("detects a dead hub on the node side and terminates + reconnects automatically", async () => {
    // Disable autoPong on the mock hub so the node's heartbeat pings receive no pong.
    const deadHub = new WebSocketServer({ host: "127.0.0.1", port: 0, autoPong: false });
    await new Promise<void>((resolve) => deadHub.once("listening", () => resolve()));
    const addr = deadHub.address() as AddressInfo;

    let registrationCount = 0;
    let firstSocketClosed = false;

    deadHub.on("connection", (ws) => {
      const connIndex = registrationCount + 1;
      if (connIndex === 1) {
        ws.once("close", () => {
          firstSocketClosed = true;
        });
      }
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as { id?: number; method?: string };
        if (msg.method === "node.register" && typeof msg.id === "number") {
          registrationCount += 1;
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: { ok: true, protocolVersion: PROTOCOL_VERSION, nodeId: "node_dead_hub" },
            }),
          );
        }
      });
    });

    const nodeClient = new VaelNodeWsClient({
      nodeId: "node_dead_hub",
      name: "dead-hub-detector",
      dataDir: nodeDataDir,
      hubWsUrl: `ws://127.0.0.1:${addr.port}/ws/node`,
      heartbeatIntervalMs: 30,
      hubLivenessTimeoutMs: 80,
      reconnectDelayMs: 30,
      maxReconnectDelayMs: 60,
      autoReconnect: true,
      registryUrl: "http://127.0.0.1:1/unreachable",
    });

    try {
      await nodeClient.connect();
      expect(registrationCount).toBe(1);

      // Hub sends no pongs and no messages -> node must detect dead hub, terminate, and reconnect.
      await waitUntil(() => firstSocketClosed && registrationCount >= 2, 2_000);
      expect(firstSocketClosed).toBe(true);
      expect(registrationCount).toBeGreaterThanOrEqual(2);
    } finally {
      await nodeClient.disconnect();
      for (const client of deadHub.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => deadHub.close(() => resolve()));
    }
  });

  it("retries cleanly after an initial connection failure and connects once the hub starts", async () => {
    // Obtain an ephemeral free port, then close it so the initial connect hits ECONNREFUSED.
    const probeServer = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => probeServer.once("listening", () => resolve()));
    const { port } = probeServer.address() as AddressInfo;
    await new Promise<void>((resolve) => probeServer.close(() => resolve()));

    const nodeClient = new VaelNodeWsClient({
      nodeId: "node_retry_once",
      name: "retry-once-node",
      dataDir: nodeDataDir,
      hubWsUrl: `ws://127.0.0.1:${port}/ws/node`,
      reconnectDelayMs: 40,
      maxReconnectDelayMs: 120,
      autoReconnect: true,
      registryUrl: "http://127.0.0.1:1/unreachable",
    });

    let lateHub: WebSocketServer | null = null;
    try {
      await expect(nodeClient.connect()).rejects.toThrow();

      let registered = false;
      lateHub = new WebSocketServer({ host: "127.0.0.1", port });
      await new Promise<void>((resolve) => lateHub?.once("listening", () => resolve()));
      lateHub.on("connection", (ws) => {
        ws.on("message", (raw) => {
          const msg = JSON.parse(raw.toString("utf8")) as { id?: number; method?: string };
          if (msg.method === "node.register" && typeof msg.id === "number") {
            registered = true;
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { ok: true, protocolVersion: PROTOCOL_VERSION, nodeId: "node_retry_once" },
              }),
            );
          }
        });
      });

      await waitUntil(() => registered, 2_500);
      expect(registered).toBe(true);
    } finally {
      await nodeClient.disconnect();
      if (lateHub) {
        for (const client of lateHub.clients) {
          client.terminate();
        }
        await new Promise<void>((resolve) => lateHub?.close(() => resolve()));
      }
    }
  });
});
