import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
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
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  async function connectRepo(mockAdapter = new MockProviderAdapter()) {
    const repoDir = path.join(remoteReposRoot, "sample");
    await initTempGitRepo(repoDir, { "src/app.txt": "original" });
    const client = new VaelNodeWsClient({
      nodeId: "node_remote",
      name: "remote",
      tags: ["xcode"],
      dataDir: remoteDataDir,
      hubWsUrl: hubWsNodeUrl,
      authToken,
      autoReconnect: false,
      mockAdapter,
      registryUrl: "http://127.0.0.1:1/unreachable",
    });
    await client.connect();
    await cp.registerLocalOrRemoteRepo({ localPath: repoDir, nodeId: "node_remote" });
    return { client, repoDir };
  }

  it("keeps offline edits intact on normal completion and honors branch retention on delayed cleanup", async () => {
    const { client, repoDir } = await connectRepo();
    try {
      const task = await cp.createTask({ title: "Keep remote work" });
      const mount = await cp.mountTaskRepo(task.id, {
        repoRef: "sample",
        mountMode: "worktree",
        fetchRemote: false,
      });
      const file = path.join(mount.worktreePath, "src/app.txt");
      await writeFile(file, "committed");
      await execGit(["commit", "-am", "Local work"], mount.worktreePath);
      const head = (await execGit(["rev-parse", "HEAD"], mount.worktreePath)).stdout;
      await writeFile(file, "not committed");
      await client.disconnect();
      await waitUntil(() => cp.getNode("node_remote").status === "offline");

      const close = { mode: "completed" as const, deleteBranches: false, force: false };
      await expect(cp.closeTask(task.id, close)).rejects.toThrow(/sample.*offline/i);
      expect(cp.getTask(task.id).status).toBe("active");
      expect(cp.listOutboxCommands().some((c) => c.commandType === "cleanup_task")).toBe(false);
      await client.connect();
      await cp.reconcileNode("node_remote");
      expect(await readFile(file, "utf8")).toBe("not committed");
      await expect(cp.closeTask(task.id, close)).rejects.toThrow(/uncommitted/);

      await client.disconnect();
      await waitUntil(() => cp.getNode("node_remote").status === "offline");
      await cp.closeTask(task.id, { ...close, force: true });
      await client.connect();
      await waitUntil(() =>
        cp
          .listOutboxCommands("acked")
          .some((c) => c.nodeId === "node_remote" && c.commandType === "cleanup_task"),
      );
      expect(await exists(mount.worktreePath)).toBe(false);
      expect((await execGit(["rev-parse", mount.branchName], repoDir)).stdout).toBe(head);
    } finally {
      await client.disconnect();
    }
  });

  it("resolves both kinds of initial mounts and a scoped auto-start on their owning nodes", async () => {
    const mock = new MockProviderAdapter();
    let cwd = "";
    mock.setHandler(async (ctx) => {
      cwd = ctx.resolvedCwd;
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn" });
    });
    const { client, repoDir } = await connectRepo(mock);
    try {
      const local = path.join(tmpRoot, "local");
      await initTempGitRepo(local, { "app.txt": "local" });
      cp.registerRepo({ localPath: local, slug: "local" });
      const task = await cp.createTask({
        title: "Cross-device work",
        initialRepos: ["local", { repoRef: "sample", mountSlug: "app", fetchRemote: false }],
        autoStart: true,
        defaultAgentId: "mock",
        cwdScope: "repos/app/src",
      });
      expect(task.mounts.map((m) => [m.mountSlug, m.nodeId])).toEqual([
        ["local", cp.localNodeId],
        ["app", "node_remote"],
      ]);
      const lead = task.runs[0];
      if (!lead) throw new Error("Expected a lead run");
      await cp.waitForRun(lead.id);
      expect(lead.nodeId).toBe("node_remote");
      expect(cwd).toBe(await realpath(path.join(repoDir, "src")));
    } finally {
      await client.disconnect();
    }
  });

  it("routes scoped workers by mount and rejects unavailable or conflicting destinations before dispatch", async () => {
    const { client } = await connectRepo();
    try {
      const task = await cp.createTask({ title: "Remote worker" });
      await cp.mountTaskRepo(task.id, { repoRef: "sample", fetchRemote: false });
      const input = {
        agentId: "mock",
        role: "worker" as const,
        prompt: "Check",
        cwdScope: "./repos/sample/src",
      };
      const run = await cp.startRun(task.id, input);
      await cp.waitForRun(run.id);
      expect(run.nodeId).toBe("node_remote");
      await expect(cp.startRun(task.id, { ...input, nodeId: cp.localNodeId })).rejects.toThrow(
        /sample/,
      );
      await expect(cp.startRun(task.id, { ...input, cwdScope: "repos/missing" })).rejects.toThrow(
        /missing/,
      );
      await client.disconnect();
      await waitUntil(() => cp.getNode("node_remote").status === "offline");
      await expect(cp.startRun(task.id, input)).rejects.toMatchObject({ code: "NODE_OFFLINE" });
      expect(cp.getTask(task.id).runs).toHaveLength(1);
    } finally {
      await client.disconnect();
    }
  });

  it.each([false, true])(
    "recovers offline answers once, respecting read-only mode and cancellation (cancel = %s)",
    async (cancel) => {
      const mock = new MockProviderAdapter();
      mock.setHandler(async (ctx) => {
        if (mock.traces.length === 1) {
          cp.requestDecision(ctx.request.taskId, ctx.request.runId, {
            title: "Choose",
            contextMd: "",
            options: [],
            allowFreeform: true,
          });
        }
        await ctx.onEvent({ kind: "finished", stopReason: "end_turn" });
      });
      const { client } = await connectRepo(mock);
      try {
        const task = await cp.createTask({ title: "Remote decision", initialRepos: ["sample"] });
        const first = await cp.startRun(task.id, {
          prompt: "Ask",
          agentId: "mock",
          cwdScope: "repos/sample",
          readOnly: true,
        });
        await cp.waitForRun(first.id);
        const decision = cp.listDecisions(task.id)[0];
        if (!decision) throw new Error("Expected a decision");
        await client.disconnect();
        await waitUntil(() => cp.getNode("node_remote").status === "offline");
        const result = await cp.respondDecision(decision.id, { answerText: "Inspect only" });
        expect(result.decision.status).toBe("answered");
        expect(result.resumedRun).toBeNull();
        if (cancel) await cp.cancelRun(first.id);
        await client.connect();
        if (cancel) {
          await cp.reconcileNode("node_remote");
          expect(cp.getRun(first.id).status).toBe("cancelled");
          expect(cp.listRuns(task.id)).toHaveLength(1);
          return;
        }
        await waitUntil(() =>
          cp
            .listRuns(task.id)
            .some((r) => r.triggerKind === "decision_resume" && r.status === "completed"),
        );
        await cp.reconcileNode("node_remote");
        expect(mock.traces).toHaveLength(2);
        expect(mock.traces[1]?.prompt).toContain("Inspect only");
        expect(cp.listRuns(task.id).find((r) => r.triggerKind === "decision_resume")).toMatchObject(
          {
            nodeId: "node_remote",
            readOnly: true,
            permissionMode: "ask",
          },
        );
      } finally {
        await client.disconnect();
      }
    },
  );

  it("requires a node or matching profile when two mounts share a slug", async () => {
    const { client } = await connectRepo();
    try {
      const task = await cp.createTask({ title: "Two checkouts", initialRepos: ["sample"] });
      const local = path.join(tmpRoot, "other");
      await initTempGitRepo(local, { "app.txt": "other" });
      const repo = cp.registerRepo({ localPath: local, slug: "other" });
      await cp.mountTaskRepo(task.id, {
        repoRef: repo.id,
        mountSlug: "sample",
        fetchRemote: false,
      });
      const input = { agentId: "mock", cwdScope: "repos/sample", prompt: "Check" };
      await expect(cp.startRun(task.id, input)).rejects.toThrow(/multiple nodes/);
      cp.upsertProfile({
        id: "builder",
        name: "Build",
        description: "",
        role: "worker",
        agentId: "mock",
        model: "default",
        providerOptions: {},
        permissionMode: "ask",
        readOnly: false,
        nodeTags: ["Xcode"],
        instructions: "",
        enabled: true,
      });
      const run = await cp.startRun(task.id, { ...input, profileId: "builder" });
      expect((await cp.waitForRun(run.id)).nodeId).toBe("node_remote");
      await expect(
        cp.startRun(task.id, { ...input, profileId: "builder", nodeId: cp.localNodeId }),
      ).rejects.toThrow(/profile tags/);
    } finally {
      await client.disconnect();
    }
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
      expect(allNodes.map((n) => n.id)).toContain(cp.localNodeId);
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

      expect(remoteObservedCwd).toBe(await realpath(macRepoDir));
      const finishedRun = cp.getRun(remoteRun.id);
      expect(finishedRun.status).toBe("completed");
      expect(finishedRun.summary).toContain("Built iOS app on remote MacBook node!");

      expect(finishedRun.transcript?.assistantText).toContain(
        "Built iOS app on remote MacBook node!",
      );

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

  it("disambiguates same-slug mounts across devices by mountId and hands off context across devices", async () => {
    const remoteMock = new MockProviderAdapter();
    const { client, repoDir } = await connectRepo(remoteMock);
    try {
      const sharedRemote = "https://github.com/acme/sample.git";
      await execGit(["remote", "add", "origin", sharedRemote], repoDir);
      await cp.registerLocalOrRemoteRepo({
        localPath: repoDir,
        remoteUrl: sharedRemote,
        nodeId: "node_remote",
      });

      const localRepoDir = path.join(tmpRoot, "local-sample");
      await initTempGitRepo(localRepoDir, { "src/app.txt": "local copy" });
      await execGit(["remote", "add", "origin", sharedRemote], localRepoDir);
      await cp.registerLocalOrRemoteRepo({
        localPath: localRepoDir,
        remoteUrl: sharedRemote,
        nodeId: cp.localNodeId,
      });

      const task = await cp.createTask({ title: "Dual-device same-slug task" });
      const localMount = await cp.mountTaskRepo(task.id, {
        repoRef: "sample",
        nodeId: cp.localNodeId,
        mountMode: "worktree",
        fetchRemote: false,
      });
      const remoteMount = await cp.mountTaskRepo(task.id, {
        repoRef: "sample",
        nodeId: "node_remote",
        mountMode: "worktree",
        fetchRemote: false,
      });

      expect(localMount.id).not.toBe(remoteMount.id);
      expect(localMount.mountSlug).toBe("sample");
      expect(remoteMount.mountSlug).toBe("sample");

      // Turn 1 on local node, Turn 2 on remote node -> remote node receives multi-device handoff
      const run1 = await cp.startRun(task.id, {
        nodeId: cp.localNodeId,
        alias: "lead",
        role: "lead",
        agentId: "mock",
        model: "default",
        cwdScope: ".",
        reuseSession: true,
        prompt: "Prepare changes on primary device",
      });
      await cp.waitForRun(run1.id);

      const run2 = await cp.startRun(task.id, {
        nodeId: "node_remote",
        alias: "lead",
        role: "lead",
        agentId: "mock",
        model: "default",
        cwdScope: ".",
        reuseSession: true,
        prompt: "Verify changes on remote device",
      });
      await cp.waitForRun(run2.id);

      const remoteTrace = remoteMock.traces.at(-1);
      expect(remoteTrace?.deltaContextMd).toContain(
        "Mounted repositories on this device (remote):",
      );
      expect(remoteTrace?.deltaContextMd).toContain(
        "Mounted repositories on other devices (not on local disk):",
      );

      // Unmount ONLY remoteMount by mountId -> localMount stays mounted
      await cp.unmountTaskRepo(task.id, "sample", false, { mountId: remoteMount.id });
      const refreshed = cp.getTask(task.id);
      const activeMounts = refreshed.mounts.filter((m) => m.status === "mounted");
      expect(activeMounts.map((m) => m.id)).toEqual([localMount.id]);
      expect(activeMounts[0]?.nodeId).toBe(cp.localNodeId);
    } finally {
      await client.disconnect();
    }
  });

  it("never silently drifts a run to another node when the target node lacks the requested agent", async () => {
    const remoteMock = new MockProviderAdapter();
    const { client } = await connectRepo(remoteMock);
    try {
      const task = await cp.createTask({
        title: "Pinned node task",
        preferredNodeId: cp.localNodeId,
      });
      // Disable mock on local node and enable it ONLY on node_remote
      cp.configureAgent("mock", { nodeId: cp.localNodeId, enabled: false });
      cp.configureAgent("mock", { nodeId: "node_remote", enabled: true });
      // Starting a run without explicit nodeId or nodeTags MUST stay pinned to task.preferredNodeId
      // rather than silently drifting onto node_remote
      const run = await cp.startRun(task.id, {
        agentId: "mock",
        model: "default",
        cwdScope: ".",
        prompt: "Should not drift",
      });
      const settled = await cp.waitForRun(run.id);
      expect(settled.nodeId).toBe(cp.localNodeId);
      expect(settled.status).toBe("failed");
      expect(remoteMock.traces).toHaveLength(0);
    } finally {
      await client.disconnect();
    }
  });

  it("injects Referenced Machines delegation guidance when the user mentions @remote without switching Lead", async () => {
    const localMock = new MockProviderAdapter();
    const localNodeWithMock = new LocalInProcessNode({
      dataDir: path.join(tmpRoot, "hub-data-ref"),
      mockAdapter: localMock,
      registryUrl: "http://127.0.0.1:1/unreachable",
      enableMockAgent: true,
    });
    const refCp = new VaelControlPlane({
      dataDir: path.join(tmpRoot, "hub-data-ref"),
      localNode: localNodeWithMock,
      outboxPollIntervalMs: 60_000,
      enableMockAgent: true,
    });
    const refServer = new VaelServer(refCp, {
      host: "127.0.0.1",
      port: 0,
      authToken,
      webDistDir: null,
    });
    const bound = await refServer.start();
    const remoteClient = new VaelNodeWsClient({
      nodeId: "node_worker_gpu",
      name: "gpu-4090",
      tags: ["cuda"],
      dataDir: path.join(tmpRoot, "gpu-data"),
      hubWsUrl: `ws://${bound.host}:${bound.port}/ws/node`,
      authToken,
      autoReconnect: false,
      mockAdapter: new MockProviderAdapter(),
      registryUrl: "http://127.0.0.1:1/unreachable",
    });
    try {
      await remoteClient.connect();
      const task = await refCp.createTask({
        title: "Device delegation mention test",
        preferredNodeId: refCp.localNodeId,
      });
      const run = await refCp.startRun(task.id, {
        agentId: "mock",
        model: "default",
        cwdScope: ".",
        reuseSession: true,
        prompt: "Ask @gpu-4090 to run the CUDA benchmark and summarize here.",
      });
      const settled = await refCp.waitForRun(run.id);
      expect(settled.status).toBe("completed");
      expect(settled.nodeId).toBe(refCp.localNodeId);
      const trace = localMock.traces.at(-1);
      expect(trace?.prompt).toContain("Referenced Machines");
      expect(trace?.prompt).toContain('nodeId: "node_worker_gpu"');
      expect(trace?.prompt).toContain("@gpu-4090");

      // Plain-text fallback ignores mentions inside inline code, fenced code blocks, and scoped packages.
      const codeOnlyRun = await refCp.startRun(task.id, {
        agentId: "mock",
        model: "default",
        cwdScope: ".",
        reuseSession: true,
        prompt:
          "Inspect `@gpu-4090` and @gpu-4090/sdk plus:\n```ts\nconst host = '@gpu-4090';\n```",
      });
      await refCp.waitForRun(codeOnlyRun.id);
      expect(localMock.traces.at(-1)?.prompt).not.toContain("Referenced Machines");

      // Structured editor payload (`references: []`) suppresses plain-text @machine guessing completely.
      const explicitEmptyRun = await refCp.startRun(task.id, {
        agentId: "mock",
        model: "default",
        cwdScope: ".",
        reuseSession: true,
        prompt: "Talking about plain text @gpu-4090 without selecting a chip.",
        references: [],
      });
      await refCp.waitForRun(explicitEmptyRun.id);
      expect(localMock.traces.at(-1)?.prompt).not.toContain("Referenced Machines");

      // Explicit machine reference resolves by durable nodeId even without a regex-parseable @name.
      const explicitMachineRun = await refCp.startRun(task.id, {
        agentId: "mock",
        model: "default",
        cwdScope: ".",
        reuseSession: true,
        prompt: "Delegate benchmark to the selected GPU node.",
        references: [{ kind: "machine", nodeId: "node_worker_gpu" }],
      });
      await refCp.waitForRun(explicitMachineRun.id);
      expect(localMock.traces.at(-1)?.prompt).toContain("Referenced Machines");
      expect(localMock.traces.at(-1)?.prompt).toContain('nodeId: "node_worker_gpu"');
    } finally {
      await remoteClient.disconnect();
      await refServer.stop();
    }
  });
});
