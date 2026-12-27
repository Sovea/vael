import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import { deriveTaskAttention } from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";

describe("Attention summary hydration and Unblock-First inbox ordering", () => {
  let tmpRoot: string;
  let dataDir: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-attention-summary-"));
    dataDir = path.join(tmpRoot, "vael-data");
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("tracks consecutiveFailures in summary mode and resets after a successful run", async () => {
    let failCount = 0;
    const mock = new MockProviderAdapter();
    mock.setHandler(async (ctx) => {
      if (ctx.request.prompt.includes("FORCE_FAIL")) {
        failCount += 1;
        await ctx.onEvent({ kind: "error", message: `Simulated failure #${failCount}` });
        return;
      }
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn", summary: "Recovered cleanly" });
    });

    const localNode = new LocalInProcessNode({
      dataDir,
      mockAdapter: mock,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
      enableMockAgent: true,
    });
    const cp = new VaelControlPlane({
      dataDir,
      localNode,
      outboxPollIntervalMs: 60_000,
      enableMockAgent: true,
    });
    await cp.start();

    try {
      const task = await cp.createTask({ title: "Flaky pipeline", defaultAgentId: "mock" });
      const r1 = await cp.startRun(task.id, { prompt: "FORCE_FAIL attempt 1" });
      await cp.waitForRun(r1.id);
      const r2 = await cp.startRun(task.id, { prompt: "FORCE_FAIL attempt 2" });
      await cp.waitForRun(r2.id);

      const summaryAfterFails = cp
        .listTasks(undefined, { summary: true })
        .find((t) => t.id === task.id);
      expect(summaryAfterFails?.status).toBe("failed");
      expect(summaryAfterFails?.consecutiveFailures).toBe(2);
      const att = summaryAfterFails ? deriveTaskAttention(summaryAfterFails) : null;
      expect(att?.primaryKind).toBe("stagnation");
      expect(att?.tier).toBe("blocked");

      // A subsequent successful run resets consecutiveFailures to 0
      const r3 = await cp.startRun(task.id, { prompt: "Succeed now" });
      await cp.waitForRun(r3.id);

      const summaryAfterRecovery = cp
        .listTasks(undefined, { summary: true })
        .find((t) => t.id === task.id);
      expect(summaryAfterRecovery?.status).toBe("active");
      expect(summaryAfterRecovery?.consecutiveFailures).toBe(0);
      expect(
        summaryAfterRecovery ? deriveTaskAttention(summaryAfterRecovery).needsAttention : true,
      ).toBe(false);
    } finally {
      await cp.stop();
    }
  });
});
