import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execGit, LocalInProcessNode, MockProviderAdapter, VaelNodeWsClient } from "@vael/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { VaelServer } from "../src/server.js";

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function initTempGitRepo(dir: string, files: Record<string, string>): Promise<void> {
  await mkdir(dir, { recursive: true });
  await execGit(["init", "-b", "main"], dir);
  await execGit(["config", "user.email", "test@vael.dev"], dir);
  await execGit(["config", "user.name", "Vael Test"], dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }
  await execGit(["add", "."], dir);
  await execGit(["commit", "-m", "initial commit"], dir);
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 4_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error("Timed out waiting for condition");
}

describe("Vael M2b Multi-Device Outbound WS Node Scheduling", () => {
  let tmpRoot: string;
  let hubDataDir: string;
  let remoteDataDir: string;
  let remoteReposRoot: string;
  let cp: VaelControlPlane;
  let server: VaelServer;
  let hubWsNodeUrl: string;
  const authToken = "multi-device-secret";

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-m2b-"));
    hubDataDir = path.join(tmpRoot, "hub-data");
    remoteDataDir = path.join(tmpRoot, "macbook-data");
    remoteReposRoot = path.join(tmpRoot, "macbook-dev");
    await mkdir(remoteReposRoot, { recursive: true });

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
      authToken,
      webDistDir: null,
    });
    const bound = await server.start();
    hubWsNodeUrl = `ws://${bound.host}:${bound.port}/ws/node`;
  });

  afterEach(async () => {
    await server.stop();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("rejects unauthorized remote node connections", async () => {
    const badClient = new VaelNodeWsClient({
      nodeId: "node_bad",
      name: "bad-node",
      dataDir: remoteDataDir,
      hubWsUrl: hubWsNodeUrl,
      authToken: "wrong-token",
      autoReconnect: false,
      registryUrl: "http://127.0.0.1:1/unreachable",
    });

    await expect(badClient.connect()).rejects.toThrow();
    expect(cp.listNodes().some((n) => n.id === "node_bad")).toBe(false);
  });

  it("joins outbound remote WS node, runs cross-device mount + streaming run, and executes delayed GC on reconnect", async () => {
    const macRepoDir = path.join(remoteReposRoot, "ios-app");
    await initTempGitRepo(macRepoDir, {
      "README.md": "# iOS App\nSwiftUI client\n",
      "CLAUDE.md": "# iOS Rules\nUse Swift 6\n",
    });

    const remoteMock = new MockProviderAdapter();
    let remoteObservedCwd = "";
    remoteMock.setHandler(async (ctx) => {
      remoteObservedCwd = ctx.resolvedCwd;
      await ctx.onEvent({
        kind: "delta",
        channel: "assistant",
        text: "Built iOS app on remote MacBook node!",
      });
      await ctx.onEvent({
        kind: "finished",
        stopReason: "end_turn",
        summary: "Built iOS app on remote MacBook node!",
      });
    });

    const remoteClient = new VaelNodeWsClient({
      nodeId: "node_macbook",
      name: "macbook-pro",
      tags: ["darwin", "macos-gui", "xcode"],
      sshHost: "macbook.tailnet",
      dataDir: remoteDataDir,
      hubWsUrl: hubWsNodeUrl,
      authToken,
      autoReconnect: false,
      mockAdapter: remoteMock,
      registryUrl: "http://127.0.0.1:1/unreachable",
    });

    await remoteClient.connect();

    try {
      // 1. Hub sees both local VPS node and remote MacBook node online
      const allNodes = cp.listNodes();
      expect(allNodes.map((n) => n.id)).toContain("node_local");
      expect(allNodes.map((n) => n.id)).toContain("node_macbook");
      expect(cp.getNode("node_macbook").status).toBe("online");
      expect(cp.getNode("node_macbook").sshHost).toBe("macbook.tailnet");

      // 2. Browse & register repo on the remote MacBook node over WS JSON-RPC
      const browsed = await cp.browseNodeDirectory({
        path: remoteReposRoot,
        nodeId: "node_macbook",
      });
      expect(browsed.entries.map((e) => ({ name: e.name, isGitRepo: e.isGitRepo }))).toEqual([
        { name: "ios-app", isGitRepo: true },
      ]);
      const registered = await cp.registerLocalOrRemoteRepo({
        localPath: path.join(remoteReposRoot, "ios-app"),
        nodeId: "node_macbook",
      });
      expect(registered.slug).toBe("ios-app");

      // 3. Create task on hub, dynamically mount ios-app on node_macbook (affinity auto-routes!)
      const task = await cp.createTask({
        title: "Verify desktop & iOS build on MacBook",
        specMd: "Run build on node_macbook",
      });
      const mounted = await cp.mountTaskRepoDetailed(task.id, {
        repoRef: "ios-app",
        fetchRemote: false,
      });
      expect(mounted.mount.nodeId).toBe("node_macbook");
      expect(mounted.discoveredInstructions).toEqual(["repos/ios-app/CLAUDE.md"]);
      expect(await exists(mounted.mount.worktreePath)).toBe(true);

      // 4. Execute a repo-scoped Run directly on node_macbook over WS and verify streaming event delivery
      const remoteRun = await cp.startRun(task.id, {
        nodeId: "node_macbook",
        alias: "mac-verifier",
        role: "worker",
        agentId: "mock",
        model: "default",
        cwdScope: "repos/ios-app",
        prompt: "Build iOS target",
        reuseSession: true,
      });
      await cp.waitForRun(remoteRun.id);

      expect(remoteObservedCwd).toBe(mounted.mount.worktreePath);
      const finishedRun = cp.getRun(remoteRun.id);
      expect(finishedRun.status).toBe("completed");
      expect(finishedRun.summary).toContain("Built iOS app on remote MacBook node!");

      const taskEvents = cp.listEvents({ taskId: task.id });
      expect(
        taskEvents.some(
          (e) =>
            e.type === "run.delta" &&
            String(e.payload.text ?? "").includes("Built iOS app on remote MacBook node!"),
        ),
      ).toBe(true);

      // 5. Simulate MacBook lid closed (disconnect) -> kill task -> delayed Outbox GC queued
      await remoteClient.disconnect();
      await waitUntil(() => cp.getNode("node_macbook").status === "offline");

      await cp.closeTask(task.id, { mode: "killed", deleteBranches: true });
      const pending = cp.listOutboxCommands("pending");
      expect(
        pending.some((c) => c.nodeId === "node_macbook" && c.commandType === "cleanup_task"),
      ).toBe(true);
      expect(await exists(mounted.mount.worktreePath)).toBe(true);

      // 6. MacBook wakes up & reconnects -> Hub automatically reconciles & flushes delayed GC over WS!
      await remoteClient.connect();
      await waitUntil(async () => !(await exists(mounted.mount.worktreePath)));
      await waitUntil(
        () =>
          cp.listOutboxCommands("pending").filter((c) => c.nodeId === "node_macbook").length === 0,
      );
    } finally {
      await remoteClient.disconnect();
    }
  });
});
