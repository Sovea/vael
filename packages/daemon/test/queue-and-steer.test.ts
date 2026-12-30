import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitUntil timed out");
    await new Promise((r) => setTimeout(r, 15));
  }
}

interface Gate {
  promise: Promise<void>;
  release: () => void;
}

function createGate(): Gate {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe("Queue & Steer mode", () => {
  let tmpRoot: string;
  let dataDir: string;
  let mockAdapter: MockProviderAdapter;
  let localNode: LocalInProcessNode;
  let cp: VaelControlPlane;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-queue-steer-"));
    dataDir = path.join(tmpRoot, "vael-data");
    mockAdapter = new MockProviderAdapter();
    localNode = new LocalInProcessNode({
      dataDir,
      mockAdapter,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
    });
    cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    await cp.start();
  });

  afterEach(async () => {
    await cp.stopAsync();
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("starts immediately when enqueueMessage is called on an idle task", async () => {
    const task = await cp.createTask({ title: "Idle enqueue", defaultAgentId: "mock" });
    const res = await cp.enqueueMessage(task.id, {
      prompt: "Run immediately",
      agentId: "mock",
    });

    expect(res.queuedMessage).toBeNull();
    expect(res.run).not.toBeNull();
    expect(res.task.queuedMessages).toHaveLength(0);
    if (res.run) {
      const done = await cp.waitForRun(res.run.id);
      expect(done.status).toBe("completed");
    }
  });

  it("queues follow-ups FIFO while running and auto-dispatches them sequentially on completion", async () => {
    const firstGate = createGate();
    const executedPrompts: string[] = [];

    mockAdapter.setHandler(async (ctx) => {
      executedPrompts.push(ctx.request.prompt);
      if (ctx.request.prompt.includes("first turn")) {
        await firstGate.promise;
      }
      await ctx.onEvent({
        kind: "finished",
        stopReason: "end_turn",
        summary: `finished: ${ctx.request.prompt}`,
      });
    });

    const task = await cp.createTask({ title: "FIFO queue", defaultAgentId: "mock" });
    const firstRun = await cp.startRun(task.id, {
      agentId: "mock",
      prompt: "first turn",
      cwdScope: ".",
      providerOptions: {},
    });
    await waitUntil(() => cp.getRun(firstRun.id).status === "running");

    const q1 = await cp.enqueueMessage(task.id, {
      prompt: "second turn",
      agentId: "mock",
    });
    const q2 = await cp.enqueueMessage(task.id, {
      prompt: "third turn",
      agentId: "mock",
    });

    expect(q1.run).toBeNull();
    expect(q1.queuedMessage?.prompt).toBe("second turn");
    expect(q2.task.queuedMessages.map((m) => m.prompt)).toEqual(["second turn", "third turn"]);

    firstGate.release();
    await cp.waitForRun(firstRun.id);

    await waitUntil(() => {
      const runs = cp.listRuns(task.id);
      return runs.length === 3 && runs.every((r) => r.status === "completed");
    });

    const finalTask = cp.getTask(task.id);
    expect(finalTask.queuedMessages).toHaveLength(0);
    expect(finalTask.queuePausedReason).toBeNull();
    expect(executedPrompts.some((p) => p.includes("first turn"))).toBe(true);
    expect(executedPrompts.some((p) => p.includes("second turn"))).toBe(true);
    expect(executedPrompts.some((p) => p.includes("third turn"))).toBe(true);
    expect(cp.listRuns(task.id).map((r) => r.prompt)).toEqual([
      "first turn",
      "second turn",
      "third turn",
    ]);
  });

  it("supports editing, removing, and clearing queued messages", async () => {
    const gate = createGate();
    mockAdapter.setHandler(async (ctx) => {
      await gate.promise;
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn", summary: "ok" });
    });

    const task = await cp.createTask({ title: "Queue edits", defaultAgentId: "mock" });
    const run = await cp.startRun(task.id, {
      agentId: "mock",
      prompt: "busy",
      cwdScope: ".",
      providerOptions: {},
    });
    await waitUntil(() => cp.getRun(run.id).status === "running");

    const q1 = await cp.enqueueMessage(task.id, { prompt: "draft one", agentId: "mock" });
    const q2 = await cp.enqueueMessage(task.id, { prompt: "draft two", agentId: "mock" });
    expect(q1.queuedMessage).not.toBeNull();
    expect(q2.queuedMessage).not.toBeNull();

    const updated = await cp.updateQueuedMessage(task.id, q1.queuedMessage?.id ?? "", {
      prompt: "draft one revised",
    });
    expect(updated.queuedMessages[0]?.prompt).toBe("draft one revised");

    const afterDelete = await cp.deleteQueuedMessage(task.id, q1.queuedMessage?.id ?? "");
    expect(afterDelete.queuedMessages.map((m) => m.prompt)).toEqual(["draft two"]);

    const afterClear = await cp.clearQueuedMessages(task.id);
    expect(afterClear.queuedMessages).toHaveLength(0);

    gate.release();
    await cp.waitForRun(run.id);
  });

  it("auto-pauses non-empty queue on failure and dispatches next item on resume", async () => {
    const gate = createGate();
    mockAdapter.setHandler(async (ctx) => {
      if (ctx.request.prompt.includes("will fail")) {
        await gate.promise;
        throw new Error("boom");
      }
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn", summary: "recovered" });
    });

    const task = await cp.createTask({ title: "Pause on fail", defaultAgentId: "mock" });
    const run = await cp.startRun(task.id, {
      agentId: "mock",
      prompt: "will fail",
      cwdScope: ".",
      providerOptions: {},
    });
    await waitUntil(() => cp.getRun(run.id).status === "running");

    await cp.enqueueMessage(task.id, { prompt: "after failure", agentId: "mock" });

    gate.release();
    const failed = await cp.waitForRun(run.id);
    expect(failed.status).toBe("failed");

    const pausedTask = cp.getTask(task.id);
    expect(pausedTask.queuePausedReason).toBe("run_failed");
    expect(pausedTask.queuedMessages.map((m) => m.prompt)).toEqual(["after failure"]);

    const resumed = await cp.resumeQueuedMessages(task.id);
    expect(resumed.run).not.toBeNull();
    expect(resumed.task.queuePausedReason).toBeNull();
    expect(resumed.task.queuedMessages).toHaveLength(0);
    if (resumed.run) {
      const done = await cp.waitForRun(resumed.run.id);
      expect(done.status).toBe("completed");
    }
  });

  it("auto-pauses queue on manual cancel and clears pause state when last item is deleted", async () => {
    const gate = createGate();
    mockAdapter.setHandler(async (ctx) => {
      await gate.promise;
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn", summary: "done" });
    });

    const task = await cp.createTask({ title: "Pause on cancel", defaultAgentId: "mock" });
    const run = await cp.startRun(task.id, {
      agentId: "mock",
      prompt: "long job",
      cwdScope: ".",
      providerOptions: {},
    });
    await waitUntil(() => cp.getRun(run.id).status === "running");

    const queued = await cp.enqueueMessage(task.id, { prompt: "waiting item", agentId: "mock" });
    await cp.cancelRun(run.id);

    const paused = cp.getTask(task.id);
    expect(paused.queuePausedReason).toBe("run_cancelled");
    expect(paused.queuedMessages).toHaveLength(1);

    const afterDelete = await cp.deleteQueuedMessage(task.id, queued.queuedMessage?.id ?? "");
    expect(afterDelete.queuedMessages).toHaveLength(0);
    expect(afterDelete.queuePausedReason).toBeNull();

    gate.release();
  });

  it("auto-pauses queue when Lead waits on a decision", async () => {
    const gate = createGate();
    mockAdapter.setHandler(async (ctx) => {
      await gate.promise;
      cp.requestDecision(ctx.request.taskId, ctx.request.runId, {
        title: "Need input",
        contextMd: "",
        options: [{ id: "yes", label: "Yes" }],
        allowFreeform: true,
      });
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn" });
    });

    const task = await cp.createTask({ title: "Pause on decision", defaultAgentId: "mock" });
    const run = await cp.startRun(task.id, {
      agentId: "mock",
      prompt: "ask user",
      cwdScope: ".",
      providerOptions: {},
    });
    await waitUntil(() => cp.getRun(run.id).status === "running");
    await cp.enqueueMessage(task.id, { prompt: "follow-up", agentId: "mock" });

    gate.release();
    const suspended = await cp.waitForRun(run.id);
    expect(suspended.status).toBe("waiting_decision");
    expect(cp.getTask(task.id).queuePausedReason).toBe("waiting_decision");
    expect(cp.getTask(task.id).queuedMessages).toHaveLength(1);
  });

  it("steers an active Lead run cleanly with interruptedReason='steered' and links steeredFromRunId", async () => {
    const gate = createGate();
    const cancelSpy = vi.spyOn(mockAdapter, "cancel");

    mockAdapter.setHandler(async (ctx) => {
      if (ctx.request.prompt.includes("original direction")) {
        await gate.promise;
        return;
      }
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn", summary: "steered ok" });
    });

    const task = await cp.createTask({ title: "Steer run", defaultAgentId: "mock" });
    const first = await cp.startRun(task.id, {
      agentId: "mock",
      prompt: "original direction",
      cwdScope: ".",
      providerOptions: {},
    });
    await waitUntil(() => cp.getRun(first.id).status === "running");

    // Queue an unrelated later item to confirm Steer does not pause remaining queued items.
    await cp.enqueueMessage(task.id, { prompt: "later follow-up", agentId: "mock" });

    const steered = await cp.steerTask(task.id, {
      prompt: "pivot immediately",
      agentId: "mock",
    });

    expect(cancelSpy).toHaveBeenCalledWith(first.id);
    expect(steered.redirectedRunId).toBe(first.id);
    expect(steered.run.steeredFromRunId).toBe(first.id);

    const oldRun = cp.getRun(first.id);
    expect(oldRun.status).toBe("cancelled");
    expect(oldRun.interruptedReason).toBe("steered");

    // Steered run completes, then auto-dispatches the remaining queued item.
    await waitUntil(() => {
      const all = cp.listRuns(task.id);
      return (
        all.length === 3 &&
        all[1]?.status === "completed" &&
        all[2]?.status === "completed" &&
        cp.getTask(task.id).queuedMessages.length === 0
      );
    });
    expect(cp.listRuns(task.id).map((r) => r.prompt)).toEqual([
      "original direction",
      "pivot immediately",
      "later follow-up",
    ]);

    gate.release();
  });

  it("promotes a queued item to Steer immediately and removes it from the queue", async () => {
    const gate = createGate();
    mockAdapter.setHandler(async (ctx) => {
      if (ctx.request.prompt.includes("first slow")) {
        await gate.promise;
        return;
      }
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn", summary: "promoted ok" });
    });

    const task = await cp.createTask({ title: "Promote queued item", defaultAgentId: "mock" });
    const first = await cp.startRun(task.id, {
      agentId: "mock",
      prompt: "first slow",
      cwdScope: ".",
      providerOptions: {},
    });
    await waitUntil(() => cp.getRun(first.id).status === "running");

    const queued = await cp.enqueueMessage(task.id, {
      prompt: "urgent override",
      agentId: "mock",
    });
    expect(queued.queuedMessage).not.toBeNull();

    const promoted = await cp.steerFromQueuedMessage(task.id, queued.queuedMessage?.id ?? "");
    expect(promoted.redirectedRunId).toBe(first.id);
    expect(promoted.run.steeredFromRunId).toBe(first.id);
    expect(promoted.task.queuedMessages).toHaveLength(0);

    const done = await cp.waitForRun(promoted.run.id);
    expect(done.status).toBe("completed");
    expect(cp.getRun(first.id).interruptedReason).toBe("steered");

    gate.release();
  });

  it("clears queued messages when a task is closed", async () => {
    const gate = createGate();
    mockAdapter.setHandler(async (ctx) => {
      await gate.promise;
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn" });
    });

    const task = await cp.createTask({ title: "Close clears queue", defaultAgentId: "mock" });
    const run = await cp.startRun(task.id, {
      agentId: "mock",
      prompt: "running",
      cwdScope: ".",
      providerOptions: {},
    });
    await waitUntil(() => cp.getRun(run.id).status === "running");
    await cp.enqueueMessage(task.id, { prompt: "discard me", agentId: "mock" });
    expect(cp.getTask(task.id).queuedMessages).toHaveLength(1);

    const closed = await cp.closeTask(task.id, { mode: "killed", deleteBranches: false });
    expect(closed.queuedMessages).toHaveLength(0);
    expect(closed.queuePausedReason).toBeNull();

    gate.release();
  });
});
