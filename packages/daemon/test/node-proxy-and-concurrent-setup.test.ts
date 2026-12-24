import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { LocalInProcessNode } from "@vael/node";
import type {
  AgentCatalogEntry,
  AgentInstallResult,
  AgentProbeResult,
  AgentSetupProgress,
  NodeExecutor,
} from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { VaelServer } from "../src/server.js";

function makeFakeBinaryEntry(id: string): AgentCatalogEntry {
  return {
    id,
    name: `Agent ${id}`,
    version: "1.0.0",
    description: "Test binary agent",
    source: "acp_registry",
    distributionKinds: ["binary"],
    icon: null,
    installed: false,
    installPath: null,
    configured: false,
    enabled: false,
    permissionMode: "auto_edits",
    defaultModel: null,
    models: [],
    customModels: [],
    configOptions: [],
    commands: [],
    defaultOptions: {},
    authMethods: [],
    supportsLogout: false,
    lastProbeStatus: null,
    lastProbeError: null,
    lastProbedAt: null,
    commandOverride: null,
    argsOverride: null,
    envKeys: [],
  };
}

describe("per-node proxy config & concurrent multi-provider setup", () => {
  let tmpDir: string;
  let localNode: LocalInProcessNode;
  let cp: VaelControlPlane;
  let server: VaelServer;
  let baseUrl: string;
  let mockProxyServer: http.Server | null = null;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "vael-proxy-setup-"));
    localNode = new LocalInProcessNode({
      dataDir: tmpDir,
      enableMockAgent: true,
    });
    cp = new VaelControlPlane({
      dataDir: tmpDir,
      localNode,
      outboxPollIntervalMs: 60_000,
    });
    server = new VaelServer(cp, {
      host: "127.0.0.1",
      port: 0,
    });
    const bound = await server.start();
    baseUrl = bound.url;
  });

  afterEach(async () => {
    if (mockProxyServer) {
      await new Promise<void>((resolve) => mockProxyServer?.close(() => resolve()));
      mockProxyServer = null;
    }
    await server?.stop();
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("persists per-node proxy config, redacts credentials in API, preserves them on patch, and runs live proxy test", async () => {
    mockProxyServer = http.createServer((req, res) => {
      if (req.url === "http://registry.offline.test/registry.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ agents: [] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => mockProxyServer?.listen(0, "127.0.0.1", () => resolve()));
    const addr = mockProxyServer.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind mock proxy");
    const proxyPort = addr.port;

    // 1. Default node starts in system mode
    const initialNodes = (await (await fetch(`${baseUrl}/api/nodes`)).json()) as {
      nodes: Array<{
        id: string;
        proxy: {
          mode: string;
          url: string | null;
          hasCredentials: boolean;
          noProxy: string | null;
        };
      }>;
    };
    const localNode = initialNodes.nodes[0];
    expect(localNode).toBeDefined();
    expect(localNode?.proxy).toEqual({
      mode: "system",
      url: null,
      hasCredentials: false,
      noProxy: null,
      applyToAgents: true,
    });

    // 2. Patch node with authenticated custom proxy -> API response redacts password
    const patchRes = await fetch(`${baseUrl}/api/nodes/${localNode?.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        proxy: {
          mode: "custom",
          url: `http://alice:supersecret@127.0.0.1:${proxyPort}`,
          noProxy: "*.corp.internal",
          applyToAgents: true,
        },
      }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as {
      node: { proxy: { mode: string; url: string | null; hasCredentials: boolean } };
    };
    expect(patched.node.proxy.url).toBe(`http://alice:***@127.0.0.1:${proxyPort}`);
    expect(patched.node.proxy.hasCredentials).toBe(true);

    // 3. Partial patch echoing back redacted URL keeps real stored credentials intact
    const patchRes2 = await fetch(`${baseUrl}/api/nodes/${localNode?.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        proxy: {
          mode: "custom",
          url: patched.node.proxy.url,
          noProxy: "*.corp.internal,10.0.0.0/8",
        },
      }),
    });
    expect(patchRes2.status).toBe(200);

    // 4. Live proxy test via POST /api/nodes/:id/proxy/test succeeds through local mock proxy
    const testRes = await fetch(`${baseUrl}/api/nodes/${localNode?.id}/proxy/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        targetUrl: "http://registry.offline.test/registry.json",
      }),
    });
    expect(testRes.status).toBe(200);
    const testJson = (await testRes.json()) as {
      result: { ok: boolean; statusCode: number | null; effectiveProxy: string | null };
    };
    expect(testJson.result.ok).toBe(true);
    expect(testJson.result.statusCode).toBe(200);
    expect(testJson.result.effectiveProxy).toBe(`http://alice:***@127.0.0.1:${proxyPort}`);
  });

  it("gates proxy testing with CAPABILITY_UNSUPPORTED when a legacy node lacks node.proxy.v1", async () => {
    const legacyNode = new LocalInProcessNode({
      nodeId: "node_legacy",
      name: "legacy-box",
      dataDir: path.join(tmpDir, "legacy"),
      capabilities: ["mcp.ws_tunnel.v1", "agent.async_setup.v1"],
    });
    cp.registerNodeExecutor(legacyNode);

    const res = await fetch(`${baseUrl}/api/nodes/node_legacy/proxy/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(501);
    const body = (await res.json()) as { error?: { code?: string; message?: string } };
    expect(body.error?.code).toBe("CAPABILITY_UNSUPPORTED");
    expect(body.error?.message).toContain("node.proxy.v1");
  });

  it("runs up to 3 provider setups concurrently per node, queues the 4th, and allows cancelling queued installs", async () => {
    const installedSet = new Set<string>();
    const activeInstalls = new Set<string>();
    let peakConcurrent = 0;
    const gates = new Map<string, () => void>();

    const fakeCatalog = ["p1", "p2", "p3", "p4", "p5"].map(makeFakeBinaryEntry);

    const stubExecutor: NodeExecutor = Object.assign(
      Object.create(Object.getPrototypeOf(localNode)) as NodeExecutor,
      localNode,
      {
        listAgents: async () =>
          fakeCatalog.map((e) => ({ ...e, installed: installedSet.has(e.id) })),
        installAgent: async (
          agentId: string,
          onProgress?: (p: AgentSetupProgress) => void,
          options?: { signal?: AbortSignal },
        ): Promise<AgentInstallResult> => {
          activeInstalls.add(agentId);
          peakConcurrent = Math.max(peakConcurrent, activeInstalls.size);
          onProgress?.({
            agentId,
            stage: "downloading",
            message: `Downloading ${agentId}`,
            percent: 50,
            cancellable: true,
          });
          await new Promise<void>((resolve, reject) => {
            gates.set(agentId, resolve);
            options?.signal?.addEventListener(
              "abort",
              () => reject(new Error(`cancelled ${agentId}`)),
              { once: true },
            );
          });
          activeInstalls.delete(agentId);
          installedSet.add(agentId);
          return {
            agentId,
            version: "1.0.0",
            platform: "linux-x86_64",
            installDir: `/tmp/${agentId}`,
            binaryPath: `/tmp/${agentId}/bin`,
            sha256Verified: true,
          };
        },
        probeAgent: async (agentId: string): Promise<AgentProbeResult> => ({
          agentId,
          status: "ready",
          protocolVersion: "1",
          agentName: `Agent ${agentId}`,
          agentVersion: "1.0.0",
          authMethods: [],
          supportsLogout: false,
          models: ["model-1"],
          configOptions: [],
          commands: [],
          error: null,
        }),
      },
    );
    cp.registerNodeExecutor(stubExecutor);

    const stagesByAgent = new Map<string, string[]>();
    cp.subscribeTransient(({ method, params }) => {
      if (method !== "vael.agentProgress") return;
      const p = params as AgentSetupProgress;
      const list = stagesByAgent.get(p.agentId) ?? [];
      list.push(p.stage);
      stagesByAgent.set(p.agentId, list);
    });

    // Fire 5 concurrent setups on the same node
    const p1 = cp.setupAgent("p1");
    const p2 = cp.setupAgent("p2");
    const p3 = cp.setupAgent("p3");
    const p4 = cp.setupAgent("p4");
    const p5 = cp.setupAgent("p5");

    // Wait briefly for p1..p3 to enter downloading and p4..p5 to queue
    await new Promise((r) => setTimeout(r, 40));

    expect(peakConcurrent).toBe(3);
    expect(activeInstalls.size).toBe(3);
    expect(stagesByAgent.get("p4")).toContain("queued");
    expect(stagesByAgent.get("p5")).toContain("queued");

    // Cancel queued p5 before any slot frees up
    const cancelRes = await cp.cancelAgentSetup("p5");
    expect(cancelRes.cancelled).toBe(true);
    await expect(p5).rejects.toThrow();
    expect(stagesByAgent.get("p5")).toContain("cancelled");

    // Release p1 -> p4 should automatically claim the freed slot
    gates.get("p1")?.();
    await p1;
    await new Promise((r) => setTimeout(r, 40));
    expect(activeInstalls.has("p4")).toBe(true);

    // Release remaining setups
    gates.get("p2")?.();
    gates.get("p3")?.();
    gates.get("p4")?.();
    const [r2, r3, r4] = await Promise.all([p2, p3, p4]);
    expect(r2.probe.status).toBe("ready");
    expect(r3.probe.status).toBe("ready");
    expect(r4.probe.status).toBe("ready");
    expect(peakConcurrent).toBe(3);
    expect(cp.getSettings().defaultLeadAgentId).toBe("");
  });
});
