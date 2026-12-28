import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import {
  compactVaelDatabase,
  events,
  openVaelDatabase,
  outboxCommands,
  processGroups,
  runCheckpoints,
} from "../src/db/index.js";

describe("Runtime hardening & operational performance regressions", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it("marks run-scoped process groups dead when a run settles while preserving task-level groups", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "vael-pg-lifecycle-"));
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }));

    const dataDir = path.join(tmpDir, "data");
    const mockAdapter = new MockProviderAdapter();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockAdapter.setHandler(async (ctx) => {
      await ctx.onEvent({ kind: "started", providerSessionId: "sess_pg_1", pgid: 424242 });
      await held;
      await ctx.onEvent({ kind: "delta", channel: "assistant", text: "Done." });
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn" });
    });

    const localNode = new LocalInProcessNode({
      dataDir,
      mockAdapter,
      registryUrl: "http://127.0.0.1:1/unreachable",
    });
    const cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    await cp.start();
    cleanups.push(async () => cp.stop());

    const task = await cp.createTask({ title: "PG lifecycle", defaultAgentId: "mock" });
    const localNodeId = cp.listNodes()[0]?.id ?? "";
    expect(localNodeId).toBeTruthy();
    // Register an unrelated task-level process group (runId = null)
    const now = Date.now();
    cp.db
      .insert(processGroups)
      .values({
        id: "pg_task_devserver",
        taskId: task.id,
        nodeId: localNodeId,
        runId: null,
        pgid: 999999,
        label: "devserver",
        alive: 1,
        startedAt: now,
        endedAt: null,
      })
      .run();

    const run = await cp.startRun(task.id, {
      agentId: "mock",
      prompt: "run work",
      cwdScope: ".",
      providerOptions: {},
    });

    // Wait briefly for started event to insert run process group
    for (let i = 0; i < 40; i += 1) {
      const alivePg = cp.db
        .select()
        .from(processGroups)
        .where(eq(processGroups.runId, run.id))
        .get();
      if (alivePg) break;
      await new Promise((r) => setTimeout(r, 15));
    }

    const beforeFinish = cp.db
      .select()
      .from(processGroups)
      .where(eq(processGroups.runId, run.id))
      .get();
    expect(beforeFinish?.alive).toBe(1);
    expect(beforeFinish?.endedAt).toBeNull();

    release();
    await cp.waitForRun(run.id);

    const afterFinish = cp.db
      .select()
      .from(processGroups)
      .where(eq(processGroups.runId, run.id))
      .get();
    expect(afterFinish?.alive).toBe(0);
    expect(afterFinish?.endedAt).not.toBeNull();

    // Task-level process group (runId = null) remains alive
    const taskPg = cp.db
      .select()
      .from(processGroups)
      .where(eq(processGroups.id, "pg_task_devserver"))
      .get();
    expect(taskPg?.alive).toBe(1);
  });

  it("scrubs payloads of older settled outbox commands and deletes rows past retention", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "vael-outbox-prune-"));
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }));

    const dataDir = path.join(tmpDir, "data");
    const cp = new VaelControlPlane({ dataDir, outboxPollIntervalMs: 60_000 });
    await cp.start();
    cleanups.push(async () => cp.stop());

    const localNodeId = cp.listNodes()[0]?.id ?? "";
    expect(localNodeId).toBeTruthy();
    const now = Date.now();
    const bigPayload = JSON.stringify({ forkFallbackContextMd: "X".repeat(20_000) });
    cp.db
      .insert(outboxCommands)
      .values([
        {
          id: "cmd_recent",
          nodeId: localNodeId,
          taskId: null,
          runId: null,
          dispatchId: null,
          commandType: "start_run",
          payloadJson: bigPayload,
          status: "acked",
          attempts: 1,
          nextRetryAt: now,
          lastError: null,
          createdAt: now - 10_000,
          updatedAt: now - 10_000,
        },
        {
          id: "cmd_scrub",
          nodeId: localNodeId,
          taskId: null,
          runId: null,
          dispatchId: null,
          commandType: "start_run",
          payloadJson: bigPayload,
          status: "acked",
          attempts: 1,
          nextRetryAt: now,
          lastError: null,
          createdAt: now - 10 * 60_000,
          updatedAt: now - 10 * 60_000,
        },
        {
          id: "cmd_delete",
          nodeId: localNodeId,
          taskId: null,
          runId: null,
          dispatchId: null,
          commandType: "start_run",
          payloadJson: bigPayload,
          status: "acked",
          attempts: 1,
          nextRetryAt: now,
          lastError: null,
          createdAt: now - 25 * 60 * 60_000,
          updatedAt: now - 25 * 60 * 60_000,
        },
      ])
      .run();

    const services = (
      cp as unknown as {
        services: {
          outbox: {
            pruneSettledOutboxCommands: (t: number) => { scrubbed: number; deleted: number };
          };
        };
      }
    ).services;
    const res = services.outbox.pruneSettledOutboxCommands(now);
    expect(res).toEqual({ scrubbed: 1, deleted: 1 });

    const recent = cp.db
      .select()
      .from(outboxCommands)
      .where(eq(outboxCommands.id, "cmd_recent"))
      .get();
    const scrubbed = cp.db
      .select()
      .from(outboxCommands)
      .where(eq(outboxCommands.id, "cmd_scrub"))
      .get();
    const deleted = cp.db
      .select()
      .from(outboxCommands)
      .where(eq(outboxCommands.id, "cmd_delete"))
      .get();
    expect(recent?.payloadJson).toBe(bigPayload);
    expect(scrubbed?.payloadJson).toBe("{}");
    expect(deleted).toBeUndefined();
  });

  it("skips pre-run checkpoint for read-only runs and preserves session_reuse when a run fails before starting", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "vael-readonly-reuse-"));
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }));

    const dataDir = path.join(tmpDir, "data");
    const mockAdapter = new MockProviderAdapter();
    mockAdapter.setHandler(async (ctx) => {
      await ctx.onEvent({
        kind: "delta",
        channel: "assistant",
        text: `Reply: ${ctx.request.prompt}`,
      });
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn" });
    });

    const localNode = new LocalInProcessNode({
      dataDir,
      mockAdapter,
      registryUrl: "http://127.0.0.1:1/unreachable",
    });
    const origExecuteRun = localNode.executeRun.bind(localNode);
    let startAttempts = 0;
    localNode.executeRun = async (req, onEvent) => {
      startAttempts += 1;
      if (startAttempts === 2) {
        // Simulate an ACP option rejection before `started` / `session/prompt` runs
        throw new Error("The agent rejected the requested ACP option 'mode'.");
      }
      return origExecuteRun(req, onEvent);
    };
    const cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    await cp.start();
    cleanups.push(async () => cp.stop());

    const task = await cp.createTask({ title: "Readonly & Reuse", defaultAgentId: "mock" });
    const r1 = await cp.startRun(task.id, {
      agentId: "mock",
      prompt: "turn 1 readonly",
      cwdScope: ".",
      readOnly: true,
      reuseSession: true,
      providerOptions: {},
    });
    await cp.waitForRun(r1.id);

    // Read-only run skipped pre_run checkpoint creation
    const r1Ckpt = cp.db.select().from(runCheckpoints).where(eq(runCheckpoints.runId, r1.id)).get();
    expect(r1Ckpt).toBeUndefined();

    // Turn 2 fails before `started` event is emitted
    const r2 = await cp.startRun(task.id, {
      agentId: "mock",
      prompt: "turn 2 bad option",
      cwdScope: ".",
      reuseSession: true,
      providerOptions: {},
    });
    await cp.waitForRun(r2.id);
    const r2Settled = cp.getRun(r2.id);
    expect(r2Settled.status).toBe("failed");
    expect(r2Settled.startedAt).toBeNull();

    // Rewinding from Turn 2 must preserve the warm session via session_reuse instead of context_replay
    const preview = await cp.getRunRewindPreview(r2.id);
    expect(preview.sessionMode).toBe("session_reuse");
    const { rewind, run: r2Fixed } = await cp.rewindFromRun(r2.id, {
      prompt: "turn 2 fixed",
      restoreCode: false,
    });
    await cp.waitForRun(r2Fixed.id);
    expect(rewind.sessionMode).toBe("session_reuse");
  });

  it("compacts oversized legacy tool events, enables incremental auto_vacuum, and reclaims freelist pages", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "vael-db-compact-"));
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }));

    const dbPath = path.join(tmpDir, "vael.db");
    const handle = openVaelDatabase(dbPath);
    // Simulate a legacy DB with auto_vacuum = NONE and oversized pre-cap tool events
    handle.sqlite.pragma("auto_vacuum = NONE");
    handle.sqlite.exec("VACUUM");
    const now = Date.now();
    const hugeEventPayload = JSON.stringify({
      kind: "tool_result",
      toolCallId: "tc_huge",
      status: "completed",
      output: "Z".repeat(50_000),
    });
    handle.db
      .insert(events)
      .values([
        {
          taskId: null,
          runId: null,
          nodeId: null,
          type: "run.tool_result",
          payloadJson: hugeEventPayload,
          createdAt: now,
        },
        {
          taskId: null,
          runId: null,
          nodeId: null,
          type: "run.tool_result",
          payloadJson: hugeEventPayload,
          createdAt: now,
        },
      ])
      .run();

    const res = compactVaelDatabase(handle.sqlite, { forceVacuum: true });
    expect(res.compactedEvents).toBe(2);
    expect(res.autoVacuumBefore).toBe(0);
    expect(res.autoVacuumAfter).toBe(2);
    expect(res.vacuumed).toBe(true);
    expect(res.freelistPagesAfter).toBe(0);
    expect(res.logicalBytesAfter).toBeLessThan(res.logicalBytesBefore);
    handle.close();
  });

  it("persists Web Push consecutive failure counts across daemon restarts before auto-pruning", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "vael-push-persist-"));
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }));
    const dataDir = path.join(tmpDir, "data");

    const failingSender = async () => {
      const err = new Error("HTTP 403") as Error & { statusCode: number; body?: string };
      err.statusCode = 403;
      err.body = JSON.stringify({ reason: "BadJwtToken" });
      throw err;
    };

    const makeCp = () =>
      new VaelControlPlane({
        dataDir,
        disableLocalNode: true,
        outboxPollIntervalMs: 60_000,
        pushSender: failingSender,
      });

    // Boot 1: subscribe + fail once (count = 1)
    const cp1 = makeCp();
    cp1.subscribePush({
      endpoint: "https://web.push.apple.com/sub/restart-test",
      keys: { p256dh: "p1", auth: "a1" },
    });
    const res1 = await cp1.sendTestPush();
    expect(res1.failed).toBe(1);
    expect(res1.removed).toBe(0);
    expect(cp1.getPushStatus().subscriptions[0]?.consecutiveFailures).toBe(1);
    cp1.stop();

    // Boot 2: fail a second time across restart (count = 2)
    const cp2 = makeCp();
    const res2 = await cp2.sendTestPush();
    expect(res2.failed).toBe(1);
    expect(res2.removed).toBe(0);
    expect(cp2.getPushStatus().subscriptions[0]?.consecutiveFailures).toBe(2);
    cp2.stop();

    // Boot 3: third consecutive 403 across restarts auto-prunes the dead subscription
    const cp3 = makeCp();
    cleanups.push(async () => cp3.stop());
    const res3 = await cp3.sendTestPush();
    expect(res3.removed).toBe(1);
    expect(cp3.getPushStatus().subscriptionCount).toBe(0);
  });
});
