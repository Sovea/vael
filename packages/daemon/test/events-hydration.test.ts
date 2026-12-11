import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalInProcessNode } from "@vael/node";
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
      const { runs } = await import("../src/db/schema.js");
      const { eq } = await import("drizzle-orm");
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
});
