import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MockProviderAdapter, VaelNodeWsClient } from "@vael/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { VaelServer } from "../src/server.js";

function createDeferred<T = void>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 8_000,
  intervalMs = 40,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitUntil timed out after ${timeoutMs}ms`);
}

/** Concatenated text of a run's journaled deltas. */
function journalText(cp: VaelControlPlane, runId: string): string {
  const rows = cp.sqlite
    .prepare("SELECT op_json FROM run_journal WHERE run_id = ? ORDER BY id")
    .all(runId) as Array<{ op_json: string }>;
  return rows
    .map((row) => JSON.parse(row.op_json) as { kind: string; text?: string })
    .map((op) => (op.kind === "delta" ? (op.text ?? "") : ""))
    .join("");
}

describe("Resilient Decoupled Control Plane & Node Reattach", () => {
  let tmpRoot: string;
  let hubDataDir: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-resilient-"));
    hubDataDir = path.join(tmpRoot, "vael-data");
    await mkdir(hubDataDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("survives a full vaeld restart mid-run without interrupting the active agent or losing events/MCP auth", async () => {
    const cp1 = new VaelControlPlane({
      dataDir: hubDataDir,
      disableLocalNode: true,
      enableMockAgent: true,
      reattachGraceMs: 10_000,
      outboxPollIntervalMs: 60_000,
    });
    const server1 = new VaelServer(cp1, {
      host: "127.0.0.1",
      port: 0,
      webDistDir: null,
    });
    const bound1 = await server1.start();
    const port = bound1.port;
    const hubWsNodeUrl = `ws://127.0.0.1:${port}/ws/node`;

    const beforeRestartEmitted = createDeferred();
    const allowDuringRestartEmit = createDeferred();
    const duringRestartEmitted = createDeferred();
    const allowFinish = createDeferred();
    let mcpHttpStatusAfterRestart = 0;

    const mock = new MockProviderAdapter();
    mock.setHandler(async (ctx) => {
      await ctx.onEvent({
        kind: "delta",
        channel: "assistant",
        text: "Before restart... ",
      });
      beforeRestartEmitted.resolve();

      await allowDuringRestartEmit.promise;
      await ctx.onEvent({
        kind: "delta",
        channel: "assistant",
        text: "During restart... ",
      });
      duringRestartEmitted.resolve();

      await allowFinish.promise;

      // Verify VAEL_RUN_TOKEN remains valid via DB run_token_hash even after vaeld restarted!
      const token = ctx.request.env.VAEL_RUN_TOKEN;
      const hubBase = ctx.request.env.VAEL_HUB_URL;
      const res = await fetch(`${hubBase}/api/mcp/nodes`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      mcpHttpStatusAfterRestart = res.status;

      await ctx.onEvent({
        kind: "delta",
        channel: "assistant",
        text: "After restart!",
      });
      await ctx.onEvent({
        kind: "finished",
        stopReason: "end_turn",
        summary: "Before restart... During restart... After restart!",
      });
    });

    const nodeClient = new VaelNodeWsClient({
      nodeId: "node_local",
      name: "detached-local",
      dataDir: hubDataDir,
      hubWsUrl: hubWsNodeUrl,
      autoReconnect: true,
      reconnectDelayMs: 150,
      mockAdapter: mock,
      enableMockAgent: true,
      registryUrl: "http://127.0.0.1:1/unreachable",
    });

    await nodeClient.connect();

    let cp2: VaelControlPlane | null = null;
    let server2: VaelServer | null = null;

    try {
      expect(cp1.getRuntimeHealth().mode).toBe("hub-only");
      expect(cp1.getNode("node_local").status).toBe("online");

      const task = await cp1.createTask({ title: "Survive hub restart" });
      const run = await cp1.startRun(task.id, {
        prompt: "Keep working while vaeld restarts",
        agentId: "mock",
        model: "mock-v1",
        cwdScope: ".",
        reuseSession: true,
      });

      await beforeRestartEmitted.promise;
      // Wait for the first delta to be journaled in SQLite before stopping vaeld #1
      await waitUntil(() => journalText(cp1, run.id).includes("Before restart... "));

      // Stop vaeld #1 completely (simulating systemctl restart vaeld)
      await server1.stop();

      // Emit delta #2 while vaeld is completely offline!
      allowDuringRestartEmit.resolve();
      await duringRestartEmitted.promise;

      // Boot fresh vaeld #2 on the exact same port & SQLite DB
      cp2 = new VaelControlPlane({
        dataDir: hubDataDir,
        disableLocalNode: true,
        enableMockAgent: true,
        reattachGraceMs: 10_000,
        outboxPollIntervalMs: 60_000,
      });
      server2 = new VaelServer(cp2, {
        host: "127.0.0.1",
        port,
        webDistDir: null,
      });
      await server2.start();

      // Wait for vael-node to auto-reconnect and replay the buffered event on top of the
      // transcript rehydrated from the journal
      const cp2Ref = cp2;
      await waitUntil(async () => {
        const snapshot = await cp2Ref.getRunLiveSnapshot(run.id);
        return snapshot.transcript?.assistantText === "Before restart... During restart...";
      });

      // Run should still be running, NOT marked failed!
      expect(cp2.getRun(run.id).status).toBe("running");

      // Release the agent to call MCP and finish
      allowFinish.resolve();
      const finished = await cp2.waitForRun(run.id);

      expect(finished.status).toBe("completed");
      expect(finished.interruptedReason).toBeNull();
      expect(mcpHttpStatusAfterRestart).toBe(200);
      expect(finished.transcript?.assistantText).toBe(
        "Before restart... During restart... After restart!",
      );

      // Deltas stream transiently: no per-delta event rows, and the journal is gone once settled
      expect(cp2.listEvents({ taskId: task.id }).some((e) => e.type === "run.delta")).toBe(false);
      expect(journalText(cp2, run.id)).toBe("");
    } finally {
      await nodeClient.disconnect();
      if (server2) {
        await server2.stop();
      }
    }
  }, 15_000);

  it("replays buffered terminal completion when a run finishes while vaeld is offline", async () => {
    const cp1 = new VaelControlPlane({
      dataDir: hubDataDir,
      disableLocalNode: true,
      enableMockAgent: true,
      reattachGraceMs: 10_000,
      outboxPollIntervalMs: 60_000,
    });
    const server1 = new VaelServer(cp1, {
      host: "127.0.0.1",
      port: 0,
      webDistDir: null,
    });
    const bound1 = await server1.start();
    const port = bound1.port;

    const started = createDeferred();
    const allowFinish = createDeferred();
    const finishedLocally = createDeferred();

    const mock = new MockProviderAdapter();
    mock.setHandler(async (ctx) => {
      await ctx.onEvent({ kind: "delta", channel: "assistant", text: "Part 1. " });
      started.resolve();
      await allowFinish.promise;
      await ctx.onEvent({ kind: "delta", channel: "assistant", text: "Part 2 done." });
      await ctx.onEvent({
        kind: "finished",
        stopReason: "end_turn",
        summary: "Part 1. Part 2 done.",
      });
      finishedLocally.resolve();
    });

    const nodeClient = new VaelNodeWsClient({
      nodeId: "node_local",
      name: "detached-local",
      dataDir: hubDataDir,
      hubWsUrl: `ws://127.0.0.1:${port}/ws/node`,
      autoReconnect: true,
      reconnectDelayMs: 150,
      mockAdapter: mock,
      enableMockAgent: true,
      registryUrl: "http://127.0.0.1:1/unreachable",
    });
    await nodeClient.connect();

    let server2: VaelServer | null = null;
    try {
      const task = await cp1.createTask({ title: "Finish during restart" });
      const run = await cp1.startRun(task.id, {
        prompt: "Finish while hub is offline",
        agentId: "mock",
        model: "mock-v1",
        cwdScope: ".",
        reuseSession: true,
      });
      await started.promise;
      await server1.stop();

      // Finish completely while hub is down
      allowFinish.resolve();
      await finishedLocally.promise;

      const cp2 = new VaelControlPlane({
        dataDir: hubDataDir,
        disableLocalNode: true,
        enableMockAgent: true,
        reattachGraceMs: 10_000,
        outboxPollIntervalMs: 60_000,
      });
      server2 = new VaelServer(cp2, { host: "127.0.0.1", port, webDistDir: null });
      await server2.start();

      await waitUntil(() => cp2.getRun(run.id).status === "completed");
      const finalRun = cp2.getRun(run.id);
      expect(finalRun.transcript?.assistantText).toBe("Part 1. Part 2 done.");
    } finally {
      await nodeClient.disconnect();
      if (server2) await server2.stop();
    }
  });

  it("drains vael-node gracefully and exits only after in-flight runs finish and are ACKed", async () => {
    const cp = new VaelControlPlane({
      dataDir: hubDataDir,
      disableLocalNode: true,
      enableMockAgent: true,
      outboxPollIntervalMs: 60_000,
    });
    const server = new VaelServer(cp, { host: "127.0.0.1", port: 0, webDistDir: null });
    const bound = await server.start();

    const started = createDeferred();
    const allowFinish = createDeferred();
    let drainCompleted = false;

    const mock = new MockProviderAdapter();
    mock.setHandler(async (ctx) => {
      await ctx.onEvent({ kind: "delta", channel: "assistant", text: "Draining cleanly..." });
      started.resolve();
      await allowFinish.promise;
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn", summary: "Drained cleanly" });
    });

    const nodeClient = new VaelNodeWsClient({
      nodeId: "node_local",
      name: "drainable-node",
      dataDir: hubDataDir,
      hubWsUrl: `ws://127.0.0.1:${bound.port}/ws/node`,
      autoReconnect: false,
      mockAdapter: mock,
      enableMockAgent: true,
      registryUrl: "http://127.0.0.1:1/unreachable",
      onDrainComplete: () => {
        drainCompleted = true;
      },
    });
    await nodeClient.connect();

    try {
      const task = await cp.createTask({ title: "Graceful drain task" });
      const run = await cp.startRun(task.id, {
        prompt: "Hold until drained",
        agentId: "mock",
        model: "mock-v1",
        cwdScope: ".",
        reuseSession: true,
      });
      await started.promise;

      // Initiate drain via control plane
      const drainRes = await cp.drainNode("node_local", { exitWhenIdle: true });
      expect(drainRes.draining).toBe(true);
      expect(drainRes.activeRuns).toBe(1);
      expect(drainRes.exiting).toBe(false);
      expect(drainCompleted).toBe(false);
      expect(cp.getNode("node_local").status).toBe("draining");

      // New runs cannot be scheduled onto a draining node
      await expect(
        cp.startRun(task.id, {
          prompt: "Should be rejected while draining",
          agentId: "mock",
          model: "mock-v1",
          cwdScope: ".",
          reuseSession: true,
          nodeId: "node_local",
        }),
      ).rejects.toThrow(/offline|unavailable|draining/i);

      // Finish active run -> node should ACK and trigger onDrainComplete
      allowFinish.resolve();
      const finished = await cp.waitForRun(run.id);
      expect(finished.status).toBe("completed");
      await waitUntil(() => drainCompleted);
    } finally {
      await nodeClient.disconnect();
      await server.stop();
    }
  });

  it("marks runs interrupted when the execution node itself restarts and auto-resumes when enabled", async () => {
    const cp = new VaelControlPlane({
      dataDir: hubDataDir,
      disableLocalNode: true,
      enableMockAgent: true,
      reattachGraceMs: 10_000,
      outboxPollIntervalMs: 60_000,
    });
    const server = new VaelServer(cp, { host: "127.0.0.1", port: 0, webDistDir: null });
    const bound = await server.start();
    const hubWsNodeUrl = `ws://127.0.0.1:${bound.port}/ws/node`;

    cp.updateSettings({ autoResumeInterruptedRuns: true });

    const run1Started = createDeferred();
    const run1Hang = createDeferred();
    const mock1 = new MockProviderAdapter();
    mock1.setHandler(async (ctx) => {
      await ctx.onEvent({ kind: "delta", channel: "assistant", text: "Working before crash..." });
      run1Started.resolve();
      await run1Hang.promise;
    });

    const node1 = new VaelNodeWsClient({
      nodeId: "node_local",
      name: "node-v1",
      dataDir: hubDataDir,
      hubWsUrl: hubWsNodeUrl,
      autoReconnect: false,
      mockAdapter: mock1,
      enableMockAgent: true,
      registryUrl: "http://127.0.0.1:1/unreachable",
    });
    await node1.connect();

    let observedResumedSessionId: string | null = null;
    const mock2 = new MockProviderAdapter();
    mock2.setHandler(async (ctx) => {
      observedResumedSessionId = ctx.request.resumeProviderSessionId;
      await ctx.onEvent({ kind: "delta", channel: "assistant", text: "Resumed seamlessly!" });
      await ctx.onEvent({
        kind: "finished",
        stopReason: "end_turn",
        summary: "Resumed seamlessly!",
      });
    });

    const node2 = new VaelNodeWsClient({
      nodeId: "node_local",
      name: "node-v2",
      dataDir: hubDataDir,
      hubWsUrl: hubWsNodeUrl,
      autoReconnect: false,
      mockAdapter: mock2,
      enableMockAgent: true,
      registryUrl: "http://127.0.0.1:1/unreachable",
    });

    try {
      const task = await cp.createTask({ title: "Auto resume after node restart" });
      const run1 = await cp.startRun(task.id, {
        prompt: "Long job",
        agentId: "mock",
        model: "mock-v1",
        cwdScope: ".",
        reuseSession: true,
      });
      await run1Started.promise;
      await waitUntil(() => Boolean(cp.getRun(run1.id).providerSessionId));
      const originalSessionId = cp.getRun(run1.id).providerSessionId;

      // Simulate node process crash/restart: disconnect node1 and bring up fresh node2
      await node1.disconnect();
      run1Hang.resolve();
      await node2.connect();

      // Control plane detects run1 is absent from node2, marks it interrupted, and auto-resumes!
      await waitUntil(() => {
        const all = cp.listRuns(task.id);
        return all.length === 2 && all[1]?.status === "completed";
      });

      const allRuns = cp.listRuns(task.id);
      expect(allRuns[0]?.status).toBe("failed");
      expect(allRuns[0]?.interruptedReason).toBe("node_restarted");
      expect(allRuns[1]?.retriedFromRunId).toBe(run1.id);
      expect(allRuns[1]?.status).toBe("completed");
      expect(observedResumedSessionId).toBe(originalSessionId);
    } finally {
      await node2.disconnect();
      await server.stop();
    }
  });
});
