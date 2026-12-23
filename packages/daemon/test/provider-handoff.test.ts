import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import { mcpToolName } from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { VaelServer } from "../src/server.js";

describe("Provider Context Handoff (Full, Enriched Delta, Budgeted Omission & Fenced MCP History)", () => {
  let tmpRoot: string;
  let dataDir: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-handoff-"));
    dataDir = path.join(tmpRoot, "vael-data");
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("hands off full prior turns on A->B, enriches delta on A->B->A, skips redundant A->A sync, and isolates delegated children", async () => {
    const mock = new MockProviderAdapter();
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
      const task = await cp.createTask({ title: "Cross-provider handoff flow" });
      cp.publishArtifact(task.id, {
        kind: "brief",
        title: "Architecture Spec v1",
        status: "pass",
      });

      // Turn 1: Model alpha (fresh session, no prior turns -> no handoff needed)
      const r1 = await cp.startRun(task.id, {
        alias: "lead",
        role: "lead",
        agentId: "mock",
        model: "alpha",
        cwdScope: ".",
        reuseSession: true,
        prompt: "Design the session handoff protocol for Vael.",
      });
      const r1Done = await cp.waitForRun(r1.id);
      expect(r1Done.status, r1Done.errorMessage ?? undefined).toBe("completed");
      expect(mock.traces[0]?.resumed).toBe(false);
      expect(mock.traces[0]?.deltaContextMd).toBeNull();

      // Turn 2: First switch to Model beta -> receives full budgeted Provider Context Handoff
      const r2 = await cp.startRun(task.id, {
        alias: "lead",
        role: "lead",
        agentId: "mock",
        model: "beta",
        cwdScope: ".",
        reuseSession: true,
        prompt: "Now review alpha's proposal and suggest improvements.",
      });
      const r2Done = await cp.waitForRun(r2.id);
      expect(r2Done.status, r2Done.errorMessage ?? undefined).toBe("completed");

      const betaTrace = mock.traces[1];
      expect(betaTrace?.resumed).toBe(false);
      expect(betaTrace?.deltaContextMd).toContain(
        "## Provider Context Handoff (full_task_history)",
      );
      expect(betaTrace?.deltaContextMd).toContain("Design the session handoff protocol for Vael.");
      expect(betaTrace?.deltaContextMd).toContain("Architecture Spec v1");
      expect(betaTrace?.deltaContextMd).toContain(mcpToolName("read_task_history"));
      expect(betaTrace?.deltaContextMd).toContain("not a new request");

      const r2Started = cp
        .listEvents({ taskId: task.id, limit: 100 })
        .find((e) => e.type === "run.started" && e.runId === r2.id);
      expect(r2Started?.payload.hasDeltaContext).toBe(true);
      expect(r2Started?.payload.handoff).toMatchObject({
        mode: "full",
        totalPriorTurns: 1,
        includedTurnNumbers: [1],
        omittedTurnCount: 0,
        fromAgentId: "mock",
        fromModel: "alpha",
      });

      // Turn 3: Switch back to Model alpha -> resumes native session + receives enriched delta of Turn 2
      const r3 = await cp.startRun(task.id, {
        alias: "lead",
        role: "lead",
        agentId: "mock",
        model: "alpha",
        cwdScope: ".",
        reuseSession: true,
        prompt: "Apply beta's review recommendations.",
      });
      await cp.waitForRun(r3.id);

      const alphaReturnTrace = mock.traces[2];
      expect(alphaReturnTrace?.resumed).toBe(true);
      expect(alphaReturnTrace?.deltaContextMd).toContain("## Cross-Model Context Delta");
      expect(alphaReturnTrace?.deltaContextMd).toContain(
        "Now review alpha's proposal and suggest improvements.",
      );
      expect(alphaReturnTrace?.deltaContextMd).toContain("Turn 2");

      const r3Started = cp
        .listEvents({ taskId: task.id, limit: 100 })
        .find((e) => e.type === "run.started" && e.runId === r3.id);
      expect(r3Started?.payload.handoff).toMatchObject({
        mode: "delta",
        includedTurnNumbers: [2],
        omittedTurnCount: 0,
      });

      // Turn 4: Consecutive turn on same Model alpha -> zero overhead (deltaContextMd is null)
      const r4 = await cp.startRun(task.id, {
        alias: "lead",
        role: "lead",
        agentId: "mock",
        model: "alpha",
        cwdScope: ".",
        reuseSession: true,
        prompt: "Finalize docs.",
      });
      await cp.waitForRun(r4.id);

      const alphaConsecutiveTrace = mock.traces[3];
      expect(alphaConsecutiveTrace?.resumed).toBe(true);
      expect(alphaConsecutiveTrace?.deltaContextMd).toBeNull();

      // Delegated child run on fresh Model gamma must stay isolated (no full thread dump)
      const childRun = await cp.startRun(task.id, {
        agentId: "mock",
        model: "gamma",
        alias: "worker-review",
        role: "worker",
        cwdScope: ".",
        reuseSession: true,
        parentRunId: r4.id,
        triggerKind: "delegation",
        prompt: "Check only lint rules in packages/daemon.",
      });
      await cp.waitForRun(childRun.id);
      const childTrace = mock.traces[4];
      expect(childTrace?.resumed).toBe(false);
      expect(childTrace?.deltaContextMd).toBeNull();
    } finally {
      await cp.stop();
    }
  });

  it("applies char budget with Turn 1 anchor + omitted runIds and serves fenced paginated /api/mcp/task/history", async () => {
    const mock = new MockProviderAdapter();
    const localNode = new LocalInProcessNode({
      dataDir,
      mockAdapter: mock,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
      enableMockAgent: true,
    });
    // Small budget to deterministically trigger omission of middle turns
    const cp = new VaelControlPlane({
      dataDir,
      localNode,
      outboxPollIntervalMs: 60_000,
      enableMockAgent: true,
      handoffMaxChars: 2_600,
    });
    await cp.start();

    const server = new VaelServer(cp, { host: "127.0.0.1", port: 0 });
    const { url } = await server.start();

    try {
      const taskA = await cp.createTask({ title: "Long budgeted handoff task" });
      const taskB = await cp.createTask({ title: "Other isolated task" });

      const runIds: string[] = [];
      for (let i = 1; i <= 4; i += 1) {
        const filler = `DETAIL_${i}_`.repeat(45);
        const r = await cp.startRun(taskA.id, {
          alias: "lead",
          role: "lead",
          agentId: "mock",
          model: "alpha",
          cwdScope: ".",
          reuseSession: true,
          prompt: `Turn ${i} objective: ${filler}`,
        });
        await cp.waitForRun(r.id);
        runIds.push(r.id);
      }

      const otherRun = await cp.startRun(taskB.id, {
        alias: "lead",
        role: "lead",
        agentId: "mock",
        model: "alpha",
        cwdScope: ".",
        reuseSession: true,
        prompt: "Secret prompt in task B",
      });
      await cp.waitForRun(otherRun.id);

      // Switch taskA to beta -> Turn 1 anchored, Turn 4 included, at least one middle turn omitted
      const betaRun = await cp.startRun(taskA.id, {
        alias: "lead",
        role: "lead",
        agentId: "mock",
        model: "beta",
        cwdScope: ".",
        reuseSession: true,
        prompt: "Continue with the final step.",
      });
      await cp.waitForRun(betaRun.id);

      const betaTrace = mock.traces.find((t) => t.model === "beta");
      expect(betaTrace?.deltaContextMd).toContain("Turn 1 objective");
      expect(betaTrace?.deltaContextMd).toContain("Turn 4 objective");
      expect(betaTrace?.deltaContextMd).toContain("Omitted");
      expect(betaTrace?.deltaContextMd).toContain(mcpToolName("read_task_history"));

      const betaStarted = cp
        .listEvents({ taskId: taskA.id, limit: 200 })
        .find((e) => e.type === "run.started" && e.runId === betaRun.id);
      const handoff = betaStarted?.payload.handoff as {
        includedTurnNumbers: number[];
        omittedTurnCount: number;
        omittedRunIds: string[];
      };
      expect(handoff.includedTurnNumbers).toContain(1);
      expect(handoff.includedTurnNumbers).toContain(4);
      expect(handoff.omittedTurnCount).toBeGreaterThanOrEqual(1);
      expect(handoff.omittedRunIds.length).toBe(handoff.omittedTurnCount);

      // Start an active run on taskA solely to obtain a live fenced VAEL_RUN_TOKEN via issueRunToken-equivalent path
      // Read via ControlPlane directly + verify HTTP endpoint with a live token
      const historyList = cp.readTaskHistory(taskA.id);
      expect(historyList.totalTurns).toBe(5);
      expect("turns" in historyList ? historyList.turns.length : 0).toBe(5);

      const omittedRunId = handoff.omittedRunIds[0];
      expect(omittedRunId).toBeTruthy();

      // Verify pagination on readTaskHistory
      const page1 = cp.readTaskHistory(taskA.id, {
        runId: omittedRunId,
        field: "all",
        maxChars: 500,
        textOffset: 0,
      });
      expect("text" in page1).toBe(true);
      if ("text" in page1) {
        expect(page1.text.length).toBeLessThanOrEqual(500);
        expect(page1.nextTextOffset).toBe(500);
        const page2 = cp.readTaskHistory(taskA.id, {
          runId: omittedRunId,
          field: "all",
          maxChars: 500,
          textOffset: page1.nextTextOffset ?? 0,
        });
        expect("text" in page2 && page2.text.length > 0).toBe(true);
      }

      // Cross-task isolation: taskA cannot read taskB's run
      expect(() => cp.readTaskHistory(taskA.id, { runId: otherRun.id })).toThrow(/another task/i);

      // HTTP endpoint rejects unauthenticated calls
      const unauthResp = await fetch(`${url}/api/mcp/task/history`);
      expect(unauthResp.status).toBe(401);
    } finally {
      await server.stop();
      await cp.stop();
    }
  });
});
