import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  LocalInProcessNode,
  MockProviderAdapter,
  VaelNodeServer,
  VaelNodeWsClient,
} from "@vael/node";
import {
  BRAND,
  type ExchangeHubPairingCodeResult,
  type HubPairingCodeRecord,
  type NodeRecord,
} from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { VaelServer } from "../src/server.js";

const execFileAsync = promisify(execFile);

async function initTempGitRepo(dir: string, remoteUrl?: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await execFileAsync("git", ["init", "-b", "main"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "test@vael.dev"], { cwd: dir });
  await execFileAsync("git", ["config", "user.name", "Vael Test"], { cwd: dir });
  await writeFile(path.join(dir, "README.md"), "# demo\n", "utf8");
  await execFileAsync("git", ["add", "."], { cwd: dir });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: dir });
  if (remoteUrl) {
    await execFileAsync("git", ["remote", "add", "origin", remoteUrl], { cwd: dir });
  }
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 35));
  }
  throw new Error("Timed out waiting for condition");
}

describe("Server-initiated node pairing, WS MCP tunneling, and NAT one-time codes", () => {
  let tmpRoot: string;
  let hubDataDir: string;
  let remoteDataDir: string;
  let cp: VaelControlPlane | null = null;
  let server: VaelServer | null = null;
  let nodeServer: VaelNodeServer | null = null;
  let natClient: VaelNodeWsClient | null = null;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-pair-"));
    hubDataDir = path.join(tmpRoot, "hub-data");
    remoteDataDir = path.join(tmpRoot, "remote-node-data");
    await mkdir(hubDataDir, { recursive: true });
    await mkdir(remoteDataDir, { recursive: true });
  });

  afterEach(async () => {
    if (natClient) {
      await natClient.disconnect();
      natClient = null;
    }
    if (server) {
      await server.stop();
      server = null;
      cp = null;
    }
    if (nodeServer) {
      await nodeServer.stop();
      nodeServer = null;
    }
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("pairs via URL + one-time code from Hub, tunnels MCP & attachments over WS when Hub HTTP is unreachable, survives Hub restart, and unpairs cleanly", async () => {
    const mockAdapter = new MockProviderAdapter();
    let observedMcpNodesCount = 0;
    let observedAttachmentText = "";
    let observedMcpCommand = "";

    mockAdapter.setHandler(async (ctx) => {
      const vaelMcp = ctx.request.mcpServers.find((s) => s.name === BRAND.mcpServerName);
      observedMcpCommand = vaelMcp?.command ?? "";
      const tunnelHubUrl = ctx.request.env.VAEL_HUB_URL ?? "";
      const runToken = ctx.request.env.VAEL_RUN_TOKEN ?? "";

      // Verify MCP HTTP call works through the node's loopback WS tunnel even when Hub's real URL is unreachable
      const res = await fetch(`${tunnelHubUrl}/api/mcp/nodes`, {
        headers: { Authorization: `Bearer ${runToken}` },
      });
      if (!res.ok) {
        throw new Error(`MCP tunnel failed: HTTP ${res.status}`);
      }
      const data = (await res.json()) as { nodes: NodeRecord[] };
      observedMcpNodesCount = data.nodes.length;

      // Verify attachment materialized through the same WS tunnel
      const att = ctx.materializedAttachments[0];
      if (att) {
        observedAttachmentText = await readFile(att.absolutePath, "utf8");
      }

      await ctx.onEvent({ kind: "delta", channel: "assistant", text: "Tunnel verified" });
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn" });
    });

    nodeServer = new VaelNodeServer({
      nodeId: "node_gpu_box",
      name: "gpu-box",
      dataDir: remoteDataDir,
      host: "127.0.0.1",
      port: 0,
      tags: ["linux", "gpu"],
      enableMockAgent: true,
      mockAdapter,
    });
    const boundNode = await nodeServer.start();
    const issued = nodeServer.issuePairingCode();

    const startHub = async () => {
      const localNode = new LocalInProcessNode({
        dataDir: hubDataDir,
        registryUrl: "http://127.0.0.1:1/unreachable",
      });
      cp = new VaelControlPlane({
        dataDir: hubDataDir,
        localNode,
        outboxPollIntervalMs: 60_000,
      });
      server = new VaelServer(cp, {
        host: "127.0.0.1",
        port: 0,
        webDistDir: null,
      });
      return await server.start();
    };

    const boundHub = await startHub();

    // Wrong pairing code is rejected with 401
    const badRes = await fetch(`${boundHub.url}/api/nodes/connect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: boundNode.advertiseUrl, pairingCode: "2222-3333-4444" }),
    });
    expect(badRes.status).toBe(401);

    // Valid URL + pairing code pairs and brings node online immediately
    const connectRes = await fetch(`${boundHub.url}/api/nodes/connect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: boundNode.advertiseUrl,
        pairingCode: issued.code,
        name: "GPU Box Alpha",
        tags: ["linux", "cuda"],
        sshHost: "gpu-box.ts",
      }),
    });
    expect(connectRes.status).toBe(201);
    const { node: connectedNode } = (await connectRes.json()) as { node: NodeRecord };
    expect(connectedNode.id).toBe("node_gpu_box");
    expect(connectedNode.name).toBe("GPU Box Alpha");
    expect(connectedNode.connectionMode).toBe("hub_outbound");
    expect(connectedNode.endpointUrl).toBe(boundNode.advertiseUrl);
    expect(connectedNode.tags).toEqual(["linux", "cuda"]);
    expect(connectedNode.sshHost).toBe("gpu-box.ts");
    expect(connectedNode.status).toBe("online");
    expect(JSON.stringify(connectedNode)).not.toContain("vnt_");

    // Reusing the single-use pairing code fails
    const reuseRes = await fetch(`${boundHub.url}/api/nodes/connect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: boundNode.advertiseUrl, pairingCode: issued.code }),
    });
    expect(reuseRes.status).toBe(401);

    // Simulate a Hub whose HTTP address is unreachable from the remote machine (e.g. laptop behind NAT)
    cp?.setHubUrl("http://127.0.0.1:1");

    // Upload an attachment and dispatch a run on the remote node
    const form = new FormData();
    form.append("file", new Blob(["hello-over-ws-tunnel"], { type: "text/plain" }), "note.txt");
    form.append("name", "note.txt");
    const uploadRes = await fetch(`${boundHub.url}/api/attachments`, {
      method: "POST",
      body: form,
    });
    expect(uploadRes.status).toBe(201);
    const { attachment } = (await uploadRes.json()) as { attachment: { id: string } };

    if (!cp) throw new Error("Control plane not initialized");
    const task = await cp.createTask({
      title: "Tunnel verification",
      prompt: "Check MCP and attachment over WS tunnel",
      preferredNodeId: "node_gpu_box",
      defaultAgentId: "mock",
      attachmentIds: [attachment.id],
      autoStart: true,
    });

    await waitUntil(() => {
      const detail = cp?.getTask(task.id);
      return detail?.runs[0]?.status === "completed";
    });

    expect(observedMcpCommand).toBe(process.execPath);
    expect(observedMcpNodesCount).toBe(2);
    expect(observedAttachmentText).toBe("hello-over-ws-tunnel");

    // Update machine alias via PATCH and restart the Hub: Hub must auto-reconnect and keep alias
    const patchRes = await fetch(`${boundHub.url}/api/nodes/node_gpu_box`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "GPU Box Renamed", tags: ["linux", "h100"] }),
    });
    expect(patchRes.status).toBe(200);

    await server?.stop();
    server = null;
    cp = null;

    const boundHub2 = await startHub();
    await waitUntil(async () => {
      const res = await fetch(`${boundHub2.url}/api/nodes`);
      const { nodes } = (await res.json()) as { nodes: NodeRecord[] };
      const remote = nodes.find((n) => n.id === "node_gpu_box");
      return remote?.status === "online" && remote.name === "GPU Box Renamed";
    });

    // Unpair from Hub: revokes credentials, notifies remote nodeServer, hides machine from /api/nodes
    const delRes = await fetch(`${boundHub2.url}/api/nodes/node_gpu_box`, {
      method: "DELETE",
    });
    expect(delRes.status).toBe(200);

    const listAfterDel = (await (await fetch(`${boundHub2.url}/api/nodes`)).json()) as {
      nodes: NodeRecord[];
    };
    expect(listAfterDel.nodes.some((n) => n.id === "node_gpu_box")).toBe(false);

    // Remote nodeServer received /unpair and cleared its pairing state
    await waitUntil(() => nodeServer?.getPairingState() === null);

    // Historical task referencing the retired node remains readable
    const historicalTask = cp?.getTask(task.id);
    expect(historicalTask?.runs[0]?.status).toBe("completed");
  });

  it("supports NAT outbound join using a single-use Hub pairing code and scoped per-node token without exposing Hub master auth token", async () => {
    const masterToken = "hub_master_secret_1234567890";
    const localNode = new LocalInProcessNode({
      dataDir: hubDataDir,
      registryUrl: "http://127.0.0.1:1/unreachable",
    });
    cp = new VaelControlPlane({
      dataDir: hubDataDir,
      localNode,
      outboxPollIntervalMs: 60_000,
    });
    server = new VaelServer(cp, {
      host: "127.0.0.1",
      port: 0,
      authToken: masterToken,
      webDistDir: null,
    });
    const bound = await server.start();

    // Authenticated Hub user issues a one-time pairing code
    const codeRes = await fetch(`${bound.url}/api/nodes/pairing-codes`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${masterToken}`,
      },
      body: JSON.stringify({ ttlSeconds: 300 }),
    });
    expect(codeRes.status).toBe(201);
    const { pairingCode } = (await codeRes.json()) as { pairingCode: HubPairingCodeRecord };

    // Remote NAT machine exchanges pairing code WITHOUT knowing masterToken
    const exchangeRes = await fetch(`${bound.url}/api/nodes/pair-exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairingCode: pairingCode.code,
        nodeId: "node_nat_laptop",
        name: "macbook-nat",
      }),
    });
    expect(exchangeRes.status).toBe(200);
    const exchanged = (await exchangeRes.json()) as ExchangeHubPairingCodeResult;
    expect(exchanged.nodeId).toBe("node_nat_laptop");
    expect(exchanged.nodeToken.startsWith("vnt_")).toBe(true);

    // Code is single-use
    const replayRes = await fetch(`${bound.url}/api/nodes/pair-exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pairingCode: pairingCode.code }),
    });
    expect(replayRes.status).toBe(401);

    // Scoped nodeToken MUST NOT grant Hub API access
    const apiAttempt = await fetch(`${bound.url}/api/nodes`, {
      headers: { Authorization: `Bearer ${exchanged.nodeToken}` },
    });
    expect(apiAttempt.status).toBe(401);

    // Connecting with the scoped nodeToken succeeds for the bound nodeId
    natClient = new VaelNodeWsClient({
      nodeId: exchanged.nodeId,
      name: "macbook-nat",
      dataDir: remoteDataDir,
      hubWsUrl: `ws://${bound.host}:${bound.port}${exchanged.hubWsPath}`,
      authToken: exchanged.nodeToken,
      autoReconnect: false,
      enableMockAgent: true,
    });
    await natClient.connect();

    await waitUntil(() => {
      const remote = cp?.listNodes().find((n) => n.id === "node_nat_laptop");
      return remote?.status === "online" && remote.connectionMode === "node_outbound";
    });

    // Unpairing revokes the per-node token immediately
    const removeRes = await fetch(`${bound.url}/api/nodes/node_nat_laptop`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${masterToken}` },
    });
    expect(removeRes.status).toBe(200);

    await natClient.disconnect();
    natClient = null;

    // Reconnecting with the revoked per-node token is rejected with 401
    const revokedClient = new VaelNodeWsClient({
      nodeId: "node_nat_laptop",
      name: "macbook-nat",
      dataDir: remoteDataDir,
      hubWsUrl: `ws://${bound.host}:${bound.port}/ws/node`,
      authToken: exchanged.nodeToken,
      autoReconnect: false,
    });
    await expect(revokedClient.connect()).rejects.toThrow(/401|Authentication failed/);
    await revokedClient.disconnect();
  });

  it("mounts remote-backed repos on the task's preferredNodeId instead of drifting to another node's local checkout", async () => {
    const bareOrigin = path.join(tmpRoot, "origin.git");
    await mkdir(bareOrigin, { recursive: true });
    await execFileAsync("git", ["init", "--bare", "-b", "main"], { cwd: bareOrigin });

    const localCheckout = path.join(tmpRoot, "shared-service");
    await initTempGitRepo(localCheckout, bareOrigin);
    await execFileAsync("git", ["push", "-u", "origin", "main"], { cwd: localCheckout });

    const localOnlyDir = path.join(tmpRoot, "local-only-app");
    await initTempGitRepo(localOnlyDir);

    nodeServer = new VaelNodeServer({
      nodeId: "node_gpu_target",
      name: "gpu-target",
      dataDir: remoteDataDir,
      host: "127.0.0.1",
      port: 0,
      enableMockAgent: true,
    });
    const nodeBound = await nodeServer.start();
    const pairCode = nodeServer.issuePairingCode();

    const localNode = new LocalInProcessNode({
      dataDir: hubDataDir,
      registryUrl: "http://127.0.0.1:1/unreachable",
    });
    cp = new VaelControlPlane({
      dataDir: hubDataDir,
      localNode,
      outboxPollIntervalMs: 60_000,
    });
    server = new VaelServer(cp, { host: "127.0.0.1", port: 0, webDistDir: null });
    const hubBound = await server.start();

    const connectRes = await fetch(`${hubBound.url}/api/nodes/connect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: nodeBound.advertiseUrl,
        pairingCode: pairCode.code,
      }),
    });
    expect(connectRes.status).toBe(201);
    await waitUntil(() => cp?.getNode("node_gpu_target").status === "online");

    // Register both repos on the local node (one has a remoteUrl, one is local-only)
    await cp.registerLocalOrRemoteRepo({ localPath: localCheckout, nodeId: cp.localNodeId });
    await cp.registerLocalOrRemoteRepo({ localPath: localOnlyDir, nodeId: cp.localNodeId });

    // Task explicitly targeting node_gpu_target should mount remote-backed repo on node_gpu_target via bare_pool
    const gpuTask = await cp.createTask({
      title: "Run on GPU box",
      preferredNodeId: "node_gpu_target",
      autoStart: false,
    });
    const remoteMount = await cp.mountTaskRepo(gpuTask.id, {
      repoRef: "shared-service",
      fetchRemote: false,
    });
    expect(remoteMount.nodeId).toBe("node_gpu_target");

    // Local-only repo with no remoteUrl still falls back to its local owner node cleanly
    const fallbackMount = await cp.mountTaskRepo(gpuTask.id, {
      repoRef: "local-only-app",
      fetchRemote: false,
    });
    expect(fallbackMount.nodeId).toBe(cp.localNodeId);
  });

  it("probes multiple candidate endpoints in parallel, auto-selects a reachable alternate on connect, and exposes /api/hub/addresses", async () => {
    nodeServer = new VaelNodeServer({
      nodeId: "node_multi_nic",
      name: "multi-nic-box",
      dataDir: remoteDataDir,
      host: "127.0.0.1",
      port: 0,
      tags: ["linux"],
      enableMockAgent: true,
    });
    const boundNode = await nodeServer.start();
    const issued = await nodeServer.issuePairingCodeAsync();

    const localNode = new LocalInProcessNode({
      dataDir: hubDataDir,
      registryUrl: "http://127.0.0.1:1/unreachable",
    });
    cp = new VaelControlPlane({
      dataDir: hubDataDir,
      localNode,
      outboxPollIntervalMs: 60_000,
    });
    server = new VaelServer(cp, { host: "127.0.0.1", port: 0, webDistDir: null });
    const boundHub = await server.start();

    // 1. /api/hub/addresses reports loopbackOnly accurately when Hub is bound to 127.0.0.1
    const addrRes = await fetch(`${boundHub.url}/api/hub/addresses`);
    expect(addrRes.status).toBe(200);
    const addrBody = (await addrRes.json()) as {
      listenHost: string;
      listenPort: number;
      loopbackOnly: boolean;
      candidates: Array<{ url: string; kind: string }>;
    };
    expect(addrBody.listenHost).toBe("127.0.0.1");
    expect(addrBody.loopbackOnly).toBe(true);
    expect(addrBody.candidates[0]?.kind).toBe("loopback");

    // 2. /api/nodes/probe tests an unreachable port and the live node in parallel
    const unreachableUrl = "http://127.0.0.1:1";
    const probeRes = await fetch(`${boundHub.url}/api/nodes/probe`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ urls: [unreachableUrl, boundNode.advertiseUrl] }),
    });
    expect(probeRes.status).toBe(200);
    const probeBody = (await probeRes.json()) as {
      recommendedUrl: string | null;
      results: Array<{ url: string; reachable: boolean; nodeId: string | null }>;
    };
    expect(probeBody.recommendedUrl).toBe(boundNode.advertiseUrl);
    expect(probeBody.results.find((r) => r.url === unreachableUrl)?.reachable).toBe(false);
    expect(probeBody.results.find((r) => r.url === boundNode.advertiseUrl)).toMatchObject({
      reachable: true,
      nodeId: "node_multi_nic",
    });

    // 3. /api/nodes/connect succeeds even when primary URL is dead because alternateUrls includes the live endpoint
    const connectRes = await fetch(`${boundHub.url}/api/nodes/connect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: unreachableUrl,
        alternateUrls: [boundNode.advertiseUrl],
        pairingCode: issued.code,
      }),
    });
    expect(connectRes.status).toBe(201);
    const connected = (await connectRes.json()) as { node: NodeRecord };
    expect(connected.node.id).toBe("node_multi_nic");
    expect(connected.node.endpointUrl).toBe(boundNode.advertiseUrl);
    await waitUntil(() => cp?.getNode("node_multi_nic").status === "online");
  });
});
