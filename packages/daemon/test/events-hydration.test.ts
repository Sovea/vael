import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import type { VaelEvent } from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { events } from "../src/db/schema.js";
import { VaelServer } from "../src/server.js";

describe("Event Hydration Queries (tail, runId) & Cancelled Run Transcript Persistence", () => {
  let tmpRoot: string;
  let dataDir: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-events-"));
    dataDir = path.join(tmpRoot, "vael-data");
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("supports tail=true (newest N in ASC order) and exact runId filtering via GET /api/events", async () => {
    const cp = new VaelControlPlane({
      dataDir,
      localNode: new LocalInProcessNode({
        dataDir,
        registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
        enableMockAgent: true,
      }),
      outboxPollIntervalMs: 60_000,
    });
    await cp.start();
    const server = new VaelServer(cp, { host: "127.0.0.1", port: 0, webDistDir: null });
    const listening = await server.start();

    try {
      const task = await cp.createTask({ title: "Long multi-turn task" });
      const run1 = await cp.startRun(task.id, {
        agentId: "mock",
        model: "default",
        cwdScope: ".",
        prompt: "First turn",
        providerOptions: {},
        reuseSession: true,
      });
      await cp.waitForRun(run1.id);

      const run2 = await cp.startRun(task.id, {
        agentId: "mock",
        model: "default",
        cwdScope: ".",
        prompt: "Second turn",
        providerOptions: {},
        reuseSession: true,
      });
      await cp.waitForRun(run2.id);

      // All task events in ascending order
      const allRes = await fetch(
        `${listening.url}/api/events?taskId=${encodeURIComponent(task.id)}&limit=1000`,
      );
      expect(allRes.status).toBe(200);
      const { events: allEvents } = (await allRes.json()) as { events: VaelEvent[] };
      expect(allEvents.length).toBeGreaterThan(4);

      // Tail query returns the newest 3 events in ascending chronological order
      const tailRes = await fetch(
        `${listening.url}/api/events?taskId=${encodeURIComponent(task.id)}&tail=true&limit=3`,
      );
      expect(tailRes.status).toBe(200);
      const { events: tailEvents } = (await tailRes.json()) as { events: VaelEvent[] };
      expect(tailEvents).toHaveLength(3);
      expect(tailEvents.map((e) => e.seq)).toEqual(allEvents.slice(-3).map((e) => e.seq));

      // runId query isolates run2's full event stream without run1's events
      const run2Res = await fetch(
        `${listening.url}/api/events?taskId=${encodeURIComponent(task.id)}&runId=${encodeURIComponent(run2.id)}&limit=2000`,
      );
      expect(run2Res.status).toBe(200);
      const { events: run2Events } = (await run2Res.json()) as { events: VaelEvent[] };
      expect(run2Events.length).toBeGreaterThan(0);
      expect(run2Events.every((e) => e.runId === run2.id)).toBe(true);
      expect(run2Events.map((e) => e.seq)).toEqual(
        allEvents.filter((e) => e.runId === run2.id).map((e) => e.seq),
      );
    } finally {
      await server.stop();
      cp.stop();
    }
  });

  it("persists partial assistant text and tool calls to transcriptJson when cancelling an active run", async () => {
    const cp = new VaelControlPlane({
      dataDir,
      localNode: new LocalInProcessNode({
        dataDir,
        registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
        enableMockAgent: true,
      }),
      outboxPollIntervalMs: 60_000,
    });
    await cp.start();

    try {
      const task = await cp.createTask({ title: "Cancelled run transcript test" });
      const run = await cp.startRun(task.id, {
        agentId: "mock",
        model: "default",
        cwdScope: ".",
        prompt: "Long work to cancel mid-stream",
        providerOptions: {},
        reuseSession: true,
      });
      await cp.waitForRun(run.id);

      // Re-open the run as active with null transcript and seed partial run events to simulate mid-run cancel
      const { runs, runTranscripts } = await import("../src/db/schema.js");
      const { eq } = await import("drizzle-orm");
      cp.db.delete(runTranscripts).where(eq(runTranscripts.runId, run.id)).run();
      cp.db
        .update(runs)
        .set({ status: "running", transcriptJson: null, endedAt: null })
        .where(eq(runs.id, run.id))
        .run();

      const now = Date.now();
      cp.db
        .insert(events)
        .values([
          {
            taskId: task.id,
            runId: run.id,
            nodeId: run.nodeId,
            type: "run.delta",
            payloadJson: JSON.stringify({ channel: "assistant", text: "Partial progress text." }),
            createdAt: now,
          },
          {
            taskId: task.id,
            runId: run.id,
            nodeId: run.nodeId,
            type: "run.tool_use",
            payloadJson: JSON.stringify({
              kind: "tool_use",
              toolCallId: "tc_1",
              name: "read_file",
              input: { path: "README.md" },
            }),
            createdAt: now + 1,
          },
          {
            taskId: task.id,
            runId: run.id,
            nodeId: run.nodeId,
            type: "run.tool_result",
            payloadJson: JSON.stringify({
              kind: "tool_result",
              toolCallId: "tc_1",
              status: "completed",
              output: "ok",
            }),
            createdAt: now + 2,
          },
        ])
        .run();

      const cancelled = await cp.cancelRun(run.id);
      expect(cancelled.status).toBe("cancelled");
      expect(cancelled.transcript).not.toBeNull();
      expect(cancelled.transcript?.assistantText).toContain("Partial progress text.");
      expect(cancelled.transcript?.tools).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: "tc_1",
            name: "read_file",
            status: "completed",
          }),
        ]),
      );
    } finally {
      cp.stop();
    }
  });

  it("persists chronological interleaved transcript blocks and separates distinct thought bursts cleanly", async () => {
    const mockAdapter = new MockProviderAdapter();
    mockAdapter.setHandler(async (ctx) => {
      await ctx.onEvent({
        kind: "started",
        providerSessionId: "sess_blocks",
        acpProtocolVersion: "1",
      });
      await ctx.onEvent({
        kind: "delta",
        channel: "assistant",
        text: "Step 1: inspecting README.",
      });
      await ctx.onEvent({
        kind: "tool_use",
        toolCallId: "t1",
        name: "read_file",
        input: { path: "README.md" },
      });
      await ctx.onEvent({
        kind: "tool_result",
        toolCallId: "t1",
        status: "completed",
        output: "ok",
      });
      await ctx.onEvent({
        kind: "delta",
        channel: "thought",
        text: "**Wiring appApi.ping**",
      });
      await ctx.onEvent({
        kind: "tool_use",
        toolCallId: "t2",
        name: "rg",
        input: { pattern: "ping" },
      });
      await ctx.onEvent({
        kind: "tool_result",
        toolCallId: "t2",
        status: "completed",
        output: "matched",
      });
      await ctx.onEvent({
        kind: "delta",
        channel: "thought",
        text: "**Choosing README implementation**",
      });
      await ctx.onEvent({
        kind: "delta",
        channel: "assistant",
        text: "Final summary after edits.",
      });
      await ctx.onEvent({
        kind: "finished",
        stopReason: "end_turn",
        summary: "Final summary after edits.",
        providerSessionId: "sess_blocks",
      });
    });

    const cp = new VaelControlPlane({
      dataDir,
      localNode: new LocalInProcessNode({
        dataDir,
        registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
        mockAdapter,
        enableMockAgent: true,
      }),
      outboxPollIntervalMs: 60_000,
    });
    await cp.start();

    try {
      const task = await cp.createTask({ title: "Chronological transcript blocks test" });
      const run = await cp.startRun(task.id, {
        agentId: "mock",
        model: "default",
        cwdScope: ".",
        prompt: "Rewrite README",
        providerOptions: {},
        reuseSession: true,
      });
      await cp.waitForRun(run.id);

      const completed = cp.getRun(run.id);
      expect(completed.transcript?.blocks?.map((b) => b.kind)).toEqual([
        "text",
        "tool",
        "thought",
        "tool",
        "thought",
        "text",
      ]);
      // Distinct thought bursts across tool calls must NEVER fuse into `****`
      expect(completed.transcript?.thoughtText).toBe(
        "**Wiring appApi.ping**\n\n**Choosing README implementation**",
      );
      expect(completed.transcript?.thoughtText).not.toContain("****");
      expect(completed.transcript?.assistantText).toBe(
        "Step 1: inspecting README.\n\nFinal summary after edits.",
      );
    } finally {
      cp.stop();
    }
  });

  it("expands GET /api/tasks/:id runLimit window to include an older deep-linked targetRunId", async () => {
    const cp = new VaelControlPlane({
      dataDir,
      localNode: new LocalInProcessNode({
        dataDir,
        registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
        enableMockAgent: true,
      }),
      outboxPollIntervalMs: 60_000,
    });
    await cp.start();
    const server = new VaelServer(cp, { host: "127.0.0.1", port: 0, webDistDir: null });
    const listening = await server.start();

    try {
      const task = await cp.createTask({ title: "Deep-link targetRunId window test" });
      const createdRunIds: string[] = [];
      for (const prompt of ["Turn 1", "Turn 2", "Turn 3", "Turn 4"]) {
        const run = await cp.startRun(task.id, {
          agentId: "mock",
          model: "default",
          cwdScope: ".",
          prompt,
          providerOptions: {},
          reuseSession: true,
        });
        await cp.waitForRun(run.id);
        createdRunIds.push(run.id);
      }

      // Without targetRunId, runLimit=1 only returns the newest run
      const tailOnlyRes = await fetch(
        `${listening.url}/api/tasks/${encodeURIComponent(task.id)}?runLimit=1&includeRunIndex=true`,
      );
      expect(tailOnlyRes.status).toBe(200);
      const { task: tailOnlyTask } = (await tailOnlyRes.json()) as {
        task: { runs: Array<{ id: string }>; hasMoreRuns: boolean; totalRuns: number };
      };
      expect(tailOnlyTask.runs.map((r) => r.id)).toEqual([createdRunIds[3]]);
      expect(tailOnlyTask.hasMoreRuns).toBe(true);
      expect(tailOnlyTask.totalRuns).toBe(4);

      // With targetRunId=Turn 2, window expands contiguously from Turn 2 through Turn 4
      const targetId = createdRunIds[1] ?? "";
      const expandedRes = await fetch(
        `${listening.url}/api/tasks/${encodeURIComponent(task.id)}?runLimit=1&includeRunIndex=true&targetRunId=${encodeURIComponent(targetId)}`,
      );
      expect(expandedRes.status).toBe(200);
      const { task: expandedTask } = (await expandedRes.json()) as {
        task: { runs: Array<{ id: string }>; hasMoreRuns: boolean; totalRuns: number };
      };
      expect(expandedTask.runs.map((r) => r.id)).toEqual(createdRunIds.slice(1));
      expect(expandedTask.hasMoreRuns).toBe(true);
      expect(expandedTask.totalRuns).toBe(4);
    } finally {
      await server.stop();
      cp.stop();
    }
  });
});
