import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { RUN_DISPATCH_DEADLINE_MS } from "../src/run-dispatcher.js";

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitUntil timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

interface OutboxRow {
  id: string;
  command_type: string;
  status: string;
  attempts: number;
  last_error: string | null;
}

describe("Run dispatch through the transactional outbox (start_run / cancel_run)", () => {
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

  function runCommands(runId: string): OutboxRow[] {
    return cp.sqlite
      .prepare(
        "SELECT id, command_type, status, attempts, last_error FROM outbox_commands WHERE run_id = ? ORDER BY created_at",
      )
      .all(runId) as OutboxRow[];
  }

  function makeDue(commandId: string): void {
    cp.sqlite
      .prepare("UPDATE outbox_commands SET next_retry_at = ? WHERE id = ?")
      .run(Date.now() - 1, commandId);
  }

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-dispatch-"));
    dataDir = path.join(tmpRoot, "vael-data");
    cp = buildControlPlane();
    await cp.start();
  });

  afterEach(async () => {
    cp.stop();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("admits a run durably and delivers it after a daemon crash between admission and dispatch", async () => {
    const task = await cp.createTask({ title: "Crash after admission", defaultAgentId: "mock" });

    // Simulate a crash right after the admission transaction: nothing gets delivered.
    const internals = cp as unknown as {
      services: { outbox: { flushNodeOutbox: (nodeId: string) => Promise<number> } };
    };
    internals.services.outbox.flushNodeOutbox = async () => 0;
    const admitted = await cp.startRun(task.id, {
      agentId: "mock",
      prompt: "survive the crash",
      cwdScope: ".",
      providerOptions: {},
    });
    expect(admitted.status).toBe("queued");
    expect(runCommands(admitted.id).map((c) => [c.command_type, c.status])).toEqual([
      ["start_run", "pending"],
    ]);
    cp.stop();

    // Restart on the same data dir: the queued run must neither be orphaned nor lost.
    cp = buildControlPlane();
    await cp.start();
    await cp.flushOutbox();
    await cp.waitForRun(admitted.id);

    const run = cp.getRun(admitted.id);
    expect(run.status).toBe("completed");
    expect(runCommands(admitted.id).map((c) => c.status)).toEqual(["acked"]);
  });

  it("keeps the run queued on a transient delivery failure and retries it", async () => {
    const task = await cp.createTask({ title: "Transient failure", defaultAgentId: "mock" });
    const original = localNode.ensureTaskWorkspace.bind(localNode);
    let failures = 0;
    localNode.ensureTaskWorkspace = async (req) => {
      if (failures === 0) {
        failures += 1;
        throw new Error("Node connection closed");
      }
      return original(req);
    };

    const admitted = await cp.startRun(task.id, {
      agentId: "mock",
      prompt: "retry me",
      cwdScope: ".",
      providerOptions: {},
    });
    expect(admitted.status).toBe("queued");
    const [cmd] = runCommands(admitted.id);
    expect(cmd?.status).toBe("failed");
    expect(cmd?.last_error).toContain("connection closed");

    makeDue(cmd?.id ?? "");
    await cp.flushOutbox();
    await cp.waitForRun(admitted.id);
    expect(cp.getRun(admitted.id).status).toBe("completed");
    expect(runCommands(admitted.id).map((c) => [c.status, c.attempts])).toEqual([["acked", 2]]);
  });

  it("fails a run whose start could not be delivered before the dispatch deadline", async () => {
    const task = await cp.createTask({ title: "Overdue dispatch", defaultAgentId: "mock" });
    localNode.ensureTaskWorkspace = async () => {
      throw new Error("Node not connected");
    };

    const admitted = await cp.startRun(task.id, {
      agentId: "mock",
      prompt: "never delivered",
      cwdScope: ".",
      providerOptions: {},
    });
    expect(admitted.status).toBe("queued");

    const [cmd] = runCommands(admitted.id);
    cp.sqlite
      .prepare("UPDATE outbox_commands SET created_at = ? WHERE id = ?")
      .run(Date.now() - RUN_DISPATCH_DEADLINE_MS - 1_000, cmd?.id ?? "");
    await cp.flushOutbox();

    const run = cp.getRun(admitted.id);
    expect(run.status).toBe("failed");
    expect(run.errorMessage).toContain("could not be dispatched");
    expect(run.currentDispatchId).toBeNull();
    expect(runCommands(admitted.id).map((c) => c.status)).toEqual(["dead"]);
    // Lead failure on an active task fails the task
    expect(cp.getTask(task.id).status).toBe("failed");
  });

  it("cancels in the database immediately and retries a cancel_run the node did not receive", async () => {
    const task = await cp.createTask({ title: "Cancel retry", defaultAgentId: "mock" });
    let release: () => void = () => {};
    mockAdapter.setHandler(async (ctx) => {
      await new Promise<void>((r) => {
        release = r;
      });
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn", summary: "late" });
    });
    const run = await cp.startRun(task.id, {
      agentId: "mock",
      prompt: "long running",
      cwdScope: ".",
      providerOptions: {},
    });
    await waitUntil(() => cp.getRun(run.id).status === "running");

    const originalCancel = localNode.cancelRun.bind(localNode);
    const cancelCalls: string[] = [];
    let cancelFailures = 0;
    localNode.cancelRun = async (runId: string) => {
      cancelCalls.push(runId);
      if (cancelFailures === 0) {
        cancelFailures += 1;
        throw new Error("Node not connected");
      }
      return originalCancel(runId);
    };

    const cancelled = await cp.cancelRun(run.id);
    expect(cancelled.status).toBe("cancelled");
    const cancelCmd = runCommands(run.id).find((c) => c.command_type === "cancel_run");
    expect(cancelCmd?.status).toBe("failed");

    makeDue(cancelCmd?.id ?? "");
    await cp.flushOutbox();
    expect(cancelCalls).toEqual([run.id, run.id]);
    expect(runCommands(run.id).find((c) => c.command_type === "cancel_run")?.status).toBe("acked");

    // A late completion from the stopped agent is fenced off and cannot resurrect the run.
    release();
    await cp.waitForRun(run.id);
    expect(cp.getRun(run.id).status).toBe("cancelled");
  });

  it("derives a stable per-dispatch run token that survives retries and hub restarts", async () => {
    const task = await cp.createTask({ title: "Stable token", defaultAgentId: "mock" });
    let seenToken = "";
    let release: () => void = () => {};
    mockAdapter.setHandler(async (ctx) => {
      seenToken = ctx.request.env.VAEL_RUN_TOKEN ?? "";
      await new Promise<void>((r) => {
        release = r;
      });
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn", summary: "ok" });
    });
    const run = await cp.startRun(task.id, {
      agentId: "mock",
      prompt: "hold",
      cwdScope: ".",
      providerOptions: {},
    });
    await waitUntil(() => cp.getRun(run.id).status === "running" && seenToken.length > 0);
    const dispatchId = cp.authenticateRunToken(seenToken).dispatchId;

    const derive = (plane: VaelControlPlane, runId: string, dsp: string) =>
      (
        plane as unknown as {
          services: { runs: { runTokenFor: (r: string, d: string) => string } };
        }
      ).services.runs.runTokenFor(runId, dsp);
    // A redelivery of the same dispatch hands out the very same token...
    expect(derive(cp, run.id, dispatchId)).toBe(seenToken);
    // ...while a different dispatch gets a different one.
    expect(derive(cp, run.id, "dsp_other")).not.toBe(seenToken);

    const keyStat = await stat(path.join(dataDir, "run-token.key"));
    if (process.platform !== "win32") {
      expect(keyStat.mode & 0o777).toBe(0o600);
    }

    // A fresh control plane over the same data dir (hub restart) derives the same token and
    // accepts it from the durable hash alone.
    const restarted = buildControlPlane();
    try {
      expect(derive(restarted, run.id, dispatchId)).toBe(seenToken);
      expect(restarted.authenticateRunToken(seenToken).runId).toBe(run.id);
    } finally {
      restarted.stop();
    }

    release();
    await cp.waitForRun(run.id);
    expect(() => cp.authenticateRunToken(seenToken)).toThrow("Invalid or expired run token");
  });
});
