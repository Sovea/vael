import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import type { VaelEvent } from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { taskStatusAfterRunFailure } from "../src/run-lifecycle.js";

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitUntil timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("P0 lifecycle correctness (locks, outbox recovery, dispatch gaps, terminal rules)", () => {
  let tmpRoot: string;
  let dataDir: string;
  let mockAdapter: MockProviderAdapter;
  let localNode: LocalInProcessNode;
  let cp: VaelControlPlane;

  function buildControlPlane(): VaelControlPlane {
    mockAdapter = new MockProviderAdapter();
    localNode = new LocalInProcessNode({
      dataDir,
      mockAdapter,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
    });
    return new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
  }

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-p0-"));
    dataDir = path.join(tmpRoot, "vael-data");
    cp = buildControlPlane();
    await cp.start();
  });

  afterEach(async () => {
    cp.stop();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("serializes startRun admission behind closeTask so a closing task never admits a run", async () => {
    const task = await cp.createTask({ title: "Close vs start race", defaultAgentId: "mock" });

    const closing = cp.closeTask(task.id, { mode: "killed", deleteBranches: false });
    const starting = cp.startRun(task.id, {
      agentId: "mock",
      prompt: "should never run",
      cwdScope: ".",
      providerOptions: {},
    });

    const [closeRes, startRes] = await Promise.allSettled([closing, starting]);
    expect(closeRes.status).toBe("fulfilled");
    expect(startRes.status).toBe("rejected");
    if (startRes.status === "rejected") {
      expect(String(startRes.reason)).toContain("closed task");
    }
    expect(cp.getTask(task.id).status).toBe("killed");
    expect(cp.listRuns(task.id)).toHaveLength(0);
  });

  it("answers a decision exactly once under concurrent responses", async () => {
    const task = await cp.createTask({ title: "Decision race", defaultAgentId: "mock" });
    mockAdapter.setHandler(async (ctx) => {
      if (ctx.request.prompt.includes("ask the human")) {
        cp.requestDecision(ctx.request.taskId, ctx.request.runId, {
          title: "Pick one",
          contextMd: "",
          options: [
            { id: "a", label: "A" },
            { id: "b", label: "B" },
          ],
          allowFreeform: true,
        });
      }
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn", summary: "done" });
    });

    const run = await cp.startRun(task.id, {
      agentId: "mock",
      prompt: "ask the human",
      cwdScope: ".",
      providerOptions: {},
    });
    await cp.waitForRun(run.id);
    expect(cp.getRun(run.id).status).toBe("waiting_decision");
    const decision = cp.listDecisions(task.id).find((d) => d.status === "pending");
    expect(decision).toBeDefined();

    const results = await Promise.allSettled([
      cp.respondDecision(decision?.id ?? "", { selectedOption: "a" }),
      cp.respondDecision(decision?.id ?? "", { selectedOption: "b" }),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(String((rejected[0] as PromiseRejectedResult).reason)).toContain("already");

    const resumed = cp.listRuns(task.id).filter((r) => r.triggerKind === "decision_resume");
    expect(resumed).toHaveLength(1);
  });

  it("fails and broadcasts a run whose dispatch throws after admission (no stuck 'starting')", async () => {
    const task = await cp.createTask({ title: "Dispatch gap", defaultAgentId: "mock" });
    const seen: VaelEvent[] = [];
    cp.subscribe((ev) => seen.push(ev));

    const original = localNode.ensureTaskWorkspace.bind(localNode);
    localNode.ensureTaskWorkspace = async () => {
      throw new Error("disk full");
    };
    try {
      await expect(
        cp.startRun(task.id, {
          agentId: "mock",
          prompt: "hello",
          cwdScope: ".",
          providerOptions: {},
        }),
      ).rejects.toThrow("disk full");
    } finally {
      localNode.ensureTaskWorkspace = original;
    }

    const [run] = cp.listRuns(task.id);
    expect(run?.status).toBe("failed");
    expect(run?.errorMessage).toContain("disk full");
    expect(run?.currentDispatchId).toBeNull();
    const types = seen.filter((e) => e.runId === run?.id).map((e) => e.type);
    expect(types).toEqual(["run.started", "run.failed"]);
    // A failed lead on an active task fails the task
    expect(cp.getTask(task.id).status).toBe("failed");
  });

  it("does not register a run token when admission is rejected", async () => {
    const task = await cp.createTask({ title: "Token leak", defaultAgentId: "mock" });
    let release: () => void = () => {};
    mockAdapter.setHandler(async (ctx) => {
      await new Promise<void>((r) => {
        release = r;
      });
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn", summary: "ok" });
    });
    const lead = await cp.startRun(task.id, {
      agentId: "mock",
      alias: "lead",
      role: "lead",
      prompt: "long",
      cwdScope: ".",
      providerOptions: {},
    });
    await waitUntil(() => cp.getRun(lead.id).status === "running");

    const tokensBefore = (
      cp as unknown as { services: { runs: { runTokens: Map<string, unknown> } } }
    ).services.runs.runTokens.size;
    await expect(
      cp.startRun(task.id, {
        agentId: "mock",
        alias: "lead",
        role: "lead",
        prompt: "conflict",
        cwdScope: ".",
        providerOptions: {},
      }),
    ).rejects.toThrow("still");
    const tokensAfter = (
      cp as unknown as { services: { runs: { runTokens: Map<string, unknown> } } }
    ).services.runs.runTokens.size;
    expect(tokensAfter).toBe(tokensBefore);

    release();
    await cp.waitForRun(lead.id);
  });

  it("treats cancelRun on a settled run as a no-op", async () => {
    const task = await cp.createTask({ title: "Cancel after complete", defaultAgentId: "mock" });
    const run = await cp.startRun(task.id, {
      agentId: "mock",
      prompt: "quick",
      cwdScope: ".",
      providerOptions: {},
    });
    await cp.waitForRun(run.id);
    expect(cp.getRun(run.id).status).toBe("completed");
    const eventsBefore = cp.listEvents({ runId: run.id, limit: 100 }).length;

    const after = await cp.cancelRun(run.id);
    expect(after.status).toBe("completed");
    expect(cp.listEvents({ runId: run.id, limit: 100 })).toHaveLength(eventsBefore);
  });

  it("only lets a lead failure fail the task; worker failures are reported to the parent", async () => {
    const task = await cp.createTask({ title: "Worker failure", defaultAgentId: "mock" });
    mockAdapter.setHandler(async (ctx) => {
      if (ctx.request.prompt.includes("worker-boom")) {
        await ctx.onEvent({ kind: "error", message: "worker exploded" });
        return;
      }
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn", summary: "lead ok" });
    });

    const lead = await cp.startRun(task.id, {
      agentId: "mock",
      prompt: "lead",
      cwdScope: ".",
      providerOptions: {},
    });
    await cp.waitForRun(lead.id);
    const worker = await cp.startRun(task.id, {
      agentId: "mock",
      parentRunId: lead.id,
      role: "worker",
      alias: "worker-1",
      prompt: "worker-boom",
      cwdScope: ".",
      providerOptions: {},
    });
    await cp.waitForRun(worker.id);
    expect(cp.getRun(worker.id).status).toBe("failed");
    expect(cp.getTask(task.id).status).toBe("active");

    // Pure rule coverage for the statuses a lead failure must not override
    expect(taskStatusAfterRunFailure({ role: "lead", taskStatus: "active" })).toBe("failed");
    expect(taskStatusAfterRunFailure({ role: "lead", taskStatus: "needs_decision" })).toBeNull();
    expect(taskStatusAfterRunFailure({ role: "lead", taskStatus: "completed" })).toBeNull();
    expect(taskStatusAfterRunFailure({ role: "worker", taskStatus: "active" })).toBeNull();
  });

  it("re-queues outbox commands left in_flight by a crashed daemon and delivers them on start", async () => {
    const task = await cp.createTask({ title: "Outbox recovery" });
    const now = Date.now();
    cp.sqlite
      .prepare(
        `INSERT INTO outbox_commands
          (id, node_id, task_id, run_id, dispatch_id, command_type, payload_json, status, attempts,
           next_retry_at, last_error, created_at, updated_at)
         VALUES (?, ?, ?, NULL, ?, 'cleanup_task', ?, 'in_flight', 1, ?, NULL, ?, ?)`,
      )
      .run(
        "cmd_stuck",
        "node_local",
        task.id,
        "dsp_stuck",
        JSON.stringify({
          taskId: task.id,
          mode: "killed",
          deleteBranches: false,
          mounts: [],
          pgids: [],
        }),
        now,
        now,
        now,
      );

    // Simulate a daemon restart on the same data dir
    cp.stop();
    cp = buildControlPlane();
    await cp.start();

    const cmd = cp.listOutboxCommands().find((c) => c.id === "cmd_stuck");
    expect(cmd?.status).toBe("acked");
    expect(cmd?.attempts).toBe(2);
  });
});
