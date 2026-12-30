import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";

describe("Provider session continuity", () => {
  let tmpRoot: string;
  let cp: VaelControlPlane;
  let mockAdapter: MockProviderAdapter;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-continuity-"));
    const dataDir = path.join(tmpRoot, "vael-data");
    mockAdapter = new MockProviderAdapter();
    const localNode = new LocalInProcessNode({
      dataDir,
      mockAdapter,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
    });
    cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    await cp.start();
  });

  afterEach(async () => {
    cp.stop();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  function startPayload(runId: string): Record<string, unknown> {
    const row = cp.sqlite
      .prepare("SELECT payload_json FROM outbox_commands WHERE run_id = ? AND command_type = ?")
      .get(runId, "start_run") as { payload_json: string };
    return JSON.parse(row.payload_json) as Record<string, unknown>;
  }

  it("includes concurrent updates and events beyond the first page exactly once on resume", async () => {
    const task = await cp.createTask({ title: "Concurrent updates", defaultAgentId: "mock" });
    mockAdapter.setHandler(async (ctx) => {
      if (ctx.request.prompt.includes("first turn")) {
        await cp.publishArtifact(task.id, { kind: "brief", title: "Arrived during execution" });
      }
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn", summary: "ok" });
    });
    const start = async (prompt: string) => {
      const run = await cp.startRun(task.id, { prompt, reuseSession: true });
      await cp.waitForRun(run.id);
      return startPayload(run.id).deltaContextMd;
    };
    await start("first turn");
    for (let i = 0; i < 205; i++) cp.updateTask(task.id, { title: `Change ${i}` });
    await cp.publishArtifact(task.id, { kind: "brief", title: "After noisy events" });
    const delta = await start("second turn");
    expect(delta).toContain("Arrived during execution");
    expect(delta).toContain("After noisy events");
    expect(delta).not.toContain("first turn");
    expect(await start("third turn")).toBeNull();
  });

  it("resolves fallback handoff lazily on demand for resumed runs and records a fresh-session fallback", async () => {
    const task = await cp.createTask({ title: "Continuity", defaultAgentId: "mock" });
    const runInput = {
      agentId: "mock",
      prompt: "first turn",
      cwdScope: ".",
      providerOptions: {},
      reuseSession: true,
    };
    const first = await cp.startRun(task.id, runInput);
    await cp.waitForRun(first.id);
    // A first session has nothing to resume, hence nothing to fall back to.
    expect(startPayload(first.id).forkFallbackContextMd).toBeNull();

    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let observedLazyFallback: string | null = null;
    mockAdapter.setHandler(async (ctx) => {
      // Modern nodes advertising `run.lazy_fallback_handoff.v1` do not receive eager 48 KB
      // handoffs on normal resumes; instead they pull the handoff lazily only on session/load failure.
      expect(ctx.request.forkFallbackContextMd).toBeNull();
      observedLazyFallback = ctx.resolveFallbackContext ? await ctx.resolveFallbackContext() : null;
      await held;
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn" });
    });
    const second = await cp.startRun(task.id, { ...runInput, prompt: "second turn" });
    expect(second.providerSessionId).not.toBeNull();
    // Outbox stays lightweight (zero 48 KB fallback payload persisted on normal resume)
    expect(startPayload(second.id).forkFallbackContextMd).toBeNull();

    const running = cp.getRun(second.id);
    // On-demand hub RPC returns full handoff for the active dispatch and rejects stale dispatches
    const onDemand = cp.getRunFallbackHandoff(second.id, running.currentDispatchId ?? "");
    expect(typeof onDemand).toBe("string");
    expect(String(onDemand)).toContain("first turn");
    expect(cp.getRunFallbackHandoff(second.id, "dsp_stale_fence")).toBeNull();

    // The node reports that the agent rejected the resume and a fresh session was started.
    await cp.handleNodeRunEvent(cp.localNodeId, second.id, running.currentDispatchId ?? "", {
      kind: "started",
      providerSessionId: "sess_fresh",
      sessionContinuity: "fresh_after_resume",
      sessionFallbackReason: "session/resume rejected (-32002): Resource not found",
    });
    release();
    await cp.waitForRun(second.id);
    expect(String(observedLazyFallback)).toContain("first turn");

    const fallbackEvent = cp
      .listEvents({ runId: second.id, limit: 50 })
      .find((e) => e.type === "run.session_fallback");
    expect(fallbackEvent?.payload).toMatchObject({
      requested: "resume",
      previousSessionId: second.providerSessionId,
      providerSessionId: "sess_fresh",
      reason: "session/resume rejected (-32002): Resource not found",
    });
  });
});
