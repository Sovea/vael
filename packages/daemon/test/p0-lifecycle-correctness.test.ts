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
    await cp.stopAsync();
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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

  it("recovers an answered decision once after interrupted admission and keeps descendants read-only", async () => {
    mockAdapter.setHandler(async (ctx) => {
      cp.requestDecision(ctx.request.taskId, ctx.request.runId, {
        title: "Choose",
        contextMd: "",
        options: [],
        allowFreeform: true,
      });
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn" });
    });
    const task = await cp.createTask({
      title: "Read only",
      defaultAgentId: "mock",
      autoStart: true,
      readOnly: true,
      permissionMode: "full_auto",
    });
    const original = await cp.waitForRun(task.runs[0]?.id ?? "");
    expect(original).toMatchObject({
      status: "waiting_decision",
      readOnly: true,
      permissionMode: "ask",
    });
    const decision = cp.listDecisions(task.id)[0];
    if (!decision) throw new Error("Expected a decision");
    cp.sqlite.exec(`CREATE TEMP TRIGGER fail_resume BEFORE INSERT ON outbox_commands
      WHEN NEW.command_type = 'start_run' BEGIN SELECT RAISE(ABORT, 'interrupted admission'); END`);
    await expect(
      cp.respondDecision(decision.id, { answerText: "Use the stable build" }),
    ).rejects.toThrow(/interrupted admission/);
    expect(cp.listDecisions(task.id)[0]?.status).toBe("answered");
    expect(cp.getRun(original.id).status).toBe("waiting_decision");
    cp.stop();
    cp = buildControlPlane();
    await cp.start();
    await cp.reconcileNode();
    const resumes = cp.listRuns(task.id).filter((r) => r.triggerKind === "decision_resume");
    expect(resumes).toHaveLength(1);
    const resumed = await cp.waitForRun(resumes[0]?.id ?? "");
    expect(resumed).toMatchObject({ readOnly: true, permissionMode: "ask", status: "completed" });
    expect(resumed.prompt).toContain("Use the stable build");
    const child = await cp.startRun(task.id, {
      parentRunId: resumed.id,
      prompt: "Check",
      readOnly: false,
      permissionMode: "full_auto",
    });
    expect(await cp.waitForRun(child.id)).toMatchObject({ readOnly: true, permissionMode: "ask" });
  });

  it("retries a settled wait set on restart if wakeup admission rolled back", async () => {
    const task = await cp.createTask({ title: "Wakeup", defaultAgentId: "mock" });
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockAdapter.setHandler(async (ctx) => {
      if (ctx.request.alias === "child") await gate;
      else
        cp.waitForRuns(task.id, ctx.request.runId, {
          runIds: [child.id],
          note: "Verify the change",
        });
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn", summary: "child result" });
    });
    const child = await cp.startRun(task.id, { alias: "child", role: "worker", prompt: "Test" });
    const parent = await cp.startRun(task.id, { alias: "lead", prompt: "Wait" });
    expect((await cp.waitForRun(parent.id)).status).toBe("waiting_children");
    let failed = false;
    cp.sqlite.function("record_failure", () => {
      failed = true;
      return 0;
    });
    cp.sqlite.exec(`CREATE TEMP TRIGGER fail_resume BEFORE INSERT ON outbox_commands
      WHEN NEW.command_type = 'start_run' BEGIN SELECT record_failure(); SELECT RAISE(ABORT, 'restart'); END`);
    release();
    await cp.waitForRun(child.id);
    await waitUntil(() => failed);
    expect(cp.getRun(parent.id).status).toBe("waiting_children");
    expect(cp.listEvents({ taskId: task.id }).some((e) => e.type === "run.children_settled")).toBe(
      false,
    );
    cp.stop();
    cp = buildControlPlane();
    await cp.start();
    await cp.reconcileNode();
    const wakeups = cp.listRuns(task.id).filter((r) => r.triggerKind === "child_wakeup");
    expect(wakeups).toHaveLength(1);
    const wakeup = await cp.waitForRun(wakeups[0]?.id ?? "");
    expect(wakeup.prompt).toContain("Verify the change");
    expect(wakeup.prompt).toContain("child result");
    expect(cp.getRun(parent.id).status).toBe("completed");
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
        cp.localNodeId,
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
