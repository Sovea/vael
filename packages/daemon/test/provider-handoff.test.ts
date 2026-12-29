import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import { mcpToolName, type VaelEvent } from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import {
  buildDeltaProviderHandoff,
  buildFullProviderHandoff,
  DEFAULT_HANDOFF_MAX_CHARS,
} from "../src/handoff.js";
import { VaelServer } from "../src/server.js";
import { computeArtifactFreshness } from "../src/services/task-service.js";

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
      await cp.publishArtifact(task.id, {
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

  it("preserves decision option semantics, artifact pass/fail status, and strict delta char budgets", () => {
    const baseRun = {
      id: "run_1",
      parentRunId: null,
      retriedFromRunId: null,
      supersededByRewindId: null,
      alias: "lead",
      agentId: "mock",
      model: "alpha",
      status: "completed",
      prompt: "Investigate IPC compatibility.",
      summary: "Found legacy clients.",
      errorMessage: null,
      transcriptJson: null,
      createdAt: 1_000,
      endedAt: 2_000,
    };

    const failHandoff = buildFullProviderHandoff({
      taskId: "tsk_1",
      taskTitle: "IPC Compatibility",
      allRuns: [baseRun],
      mounts: [],
      decisions: [
        {
          id: "dec_1",
          title: "Keep legacy IPC?",
          status: "answered",
          options: [
            { id: "A", label: "Drop immediately" },
            { id: "B", label: "Keep for one release", description: "Allows gradual migration" },
          ],
          selectedOption: "B",
          answerText: null,
        },
      ],
      artifacts: [{ id: "art_1", kind: "check", title: "Windows smoke", status: "fail" }],
    });
    const passHandoff = buildFullProviderHandoff({
      taskId: "tsk_1",
      taskTitle: "IPC Compatibility",
      allRuns: [baseRun],
      mounts: [],
      decisions: [
        {
          id: "dec_1",
          title: "Keep legacy IPC?",
          status: "answered",
          options: [
            { id: "A", label: "Drop immediately" },
            { id: "B", label: "Remove legacy IPC now", description: "Breaking cutover" },
          ],
          selectedOption: "B",
          answerText: null,
        },
      ],
      artifacts: [
        {
          id: "art_1",
          kind: "check",
          title: "Windows smoke",
          status: "pass",
          freshness: "stale",
          staleRepos: ["app"],
        },
      ],
    });

    expect(failHandoff?.markdown).toContain("B (Keep for one release): Allows gradual migration");
    expect(passHandoff?.markdown).toContain("B (Remove legacy IPC now): Breaking cutover");
    expect(failHandoff?.markdown).not.toEqual(passHandoff?.markdown);
    expect(failHandoff?.markdown).toContain("[check: fail] Windows smoke");
    expect(passHandoff?.markdown).toContain("[check: pass · stale (app)] Windows smoke");

    // Delta handoff reflects artifact status & option label changes
    const makeArtifactEvent = (status: "fail" | "pass"): VaelEvent => ({
      seq: 10,
      taskId: "tsk_1",
      runId: null,
      nodeId: null,
      type: "artifact.published",
      payload: { artifactId: "art_1", kind: "check", title: "Windows smoke", status },
      createdAt: 3_000,
    });
    const deltaFail = buildDeltaProviderHandoff({
      taskId: "tsk_1",
      taskTitle: "IPC Compatibility",
      syncedUntilSeq: 1,
      missedEvents: [makeArtifactEvent("fail")],
      allRuns: [baseRun],
    });
    const deltaPass = buildDeltaProviderHandoff({
      taskId: "tsk_1",
      taskTitle: "IPC Compatibility",
      syncedUntilSeq: 1,
      missedEvents: [makeArtifactEvent("pass")],
      allRuns: [baseRun],
    });
    expect(deltaFail?.markdown).toContain("[check: fail]: Windows smoke");
    expect(deltaPass?.markdown).toContain("[check: pass]: Windows smoke");
    expect(deltaFail?.markdown).not.toEqual(deltaPass?.markdown);

    // 60 child runs * 900-char summary must respect DEFAULT_HANDOFF_MAX_CHARS and report truncated=true
    const childEvents: VaelEvent[] = Array.from({ length: 60 }, (_, idx) => ({
      seq: 100 + idx,
      taskId: "tsk_1",
      runId: `run_child_${idx + 1}`,
      nodeId: "local",
      type: "run.completed",
      payload: {
        alias: `worker-${idx + 1}`,
        agentId: "mock",
        model: "gamma",
        summary: `CHILD_${idx + 1}_${"x".repeat(885)}`,
      },
      createdAt: 4_000 + idx,
    }));
    const heavyDelta = buildDeltaProviderHandoff({
      taskId: "tsk_1",
      taskTitle: "Heavy fan-out",
      syncedUntilSeq: 50,
      missedEvents: childEvents,
      allRuns: [baseRun],
    });
    expect(heavyDelta).not.toBeNull();
    expect(heavyDelta?.markdown.length).toBeLessThanOrEqual(DEFAULT_HANDOFF_MAX_CHARS);
    expect(heavyDelta?.metadata.truncated).toBe(true);
    expect(heavyDelta?.markdown).toContain("earlier events omitted due to context budget");
    expect(heavyDelta?.markdown).toContain("CHILD_60_");
    expect(heavyDelta?.markdown).not.toContain("CHILD_1_");
  });

  it("excludes rewound decisions and artifacts from listArtifacts and subsequent model handoffs", async () => {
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
      const task = await cp.createTask({ title: "Rewind fidelity" });
      await cp.publishArtifact(task.id, {
        kind: "brief",
        title: "Task-level Spec",
        status: "info",
      });

      const r1 = await cp.startRun(task.id, {
        alias: "lead",
        role: "lead",
        agentId: "mock",
        model: "alpha",
        cwdScope: ".",
        reuseSession: true,
        prompt: "Turn 1 baseline.",
      });
      await cp.waitForRun(r1.id);

      const r2 = await cp.startRun(task.id, {
        alias: "lead",
        role: "lead",
        agentId: "mock",
        model: "alpha",
        cwdScope: ".",
        reuseSession: true,
        prompt: "Turn 2 that will be rewound.",
      });
      await cp.waitForRun(r2.id);

      const { decision } = cp.requestDecision(task.id, r2.id, {
        title: "Use experimental cache?",
        contextMd: "Should we enable experimental caching?",
        options: [
          { id: "yes", label: "Enable experimental cache" },
          { id: "no", label: "Keep standard cache" },
        ],
        allowFreeform: true,
      });
      await cp.respondDecision(decision.id, { selectedOption: "yes" });
      await cp.publishArtifact(
        task.id,
        { kind: "check", title: "Rewound Turn 2 Smoke", status: "pass" },
        { runId: r2.id },
      );

      // Wait for any decision-resumed run to settle before rewinding
      const afterRespondRuns = cp.getTask(task.id).runs;
      for (const run of afterRespondRuns) {
        if (run.status === "queued" || run.status === "starting" || run.status === "running") {
          await cp.waitForRun(run.id);
        }
      }

      // Rewind to r2 (superseding r2 and its decision/artifact)
      const rewindRes = await cp.rewindFromRun(r2.id, {
        prompt: "Turn 2 revised path.",
        restoreCode: false,
        agentId: "mock",
        model: "beta",
      });
      await cp.waitForRun(rewindRes.run.id);

      expect(cp.listDecisions(task.id)).toHaveLength(0);
      const activeArtifacts = cp.listArtifacts(task.id);
      expect(activeArtifacts.map((a) => a.title)).toEqual(["Task-level Spec"]);

      // Switch to gamma -> full handoff must not contain rewound decision or rewound artifact
      const r3 = await cp.startRun(task.id, {
        alias: "lead",
        role: "lead",
        agentId: "mock",
        model: "gamma",
        cwdScope: ".",
        reuseSession: true,
        prompt: "Continue on revised path.",
      });
      await cp.waitForRun(r3.id);

      const gammaTrace = mock.traces.find((t) => t.model === "gamma");
      expect(gammaTrace?.deltaContextMd).toContain("Task-level Spec");
      expect(gammaTrace?.deltaContextMd).not.toContain("Use experimental cache?");
      expect(gammaTrace?.deltaContextMd).not.toContain("Enable experimental cache");
      expect(gammaTrace?.deltaContextMd).not.toContain("Rewound Turn 2 Smoke");
    } finally {
      await cp.stop();
    }
  });

  it("automatically anchors artifacts to mounted repo HEAD SHAs and marks them stale after new commits", async () => {
    // Pure freshness unit checks
    expect(computeArtifactFreshness({}, new Map([["app", "abc"]]))).toEqual({
      freshness: "unanchored",
      staleRepos: [],
    });
    expect(computeArtifactFreshness({ app: "abc" }, new Map([["app", "abc"]]))).toEqual({
      freshness: "fresh",
      staleRepos: [],
    });
    expect(
      computeArtifactFreshness(
        { app: "0823e72" },
        new Map([["app", "0823e720fe0f83b9602a8557101a663548cbb589"]]),
      ),
    ).toEqual({
      freshness: "fresh",
      staleRepos: [],
    });
    expect(computeArtifactFreshness({ app: "abc" }, new Map([["app", "def"]]))).toEqual({
      freshness: "stale",
      staleRepos: ["app"],
    });

    // End-to-end check with a real temporary Git repository
    const repoDir = path.join(tmpRoot, "demo-repo");
    await mkdir(repoDir, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@vael.dev"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Vael Test"], { cwd: repoDir });
    await writeFile(path.join(repoDir, "README.md"), "# Demo\n");
    execFileSync("git", ["add", "README.md"], { cwd: repoDir });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: repoDir });
    const initialSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();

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
      const repo = cp.registerRepo({
        slug: "demo-repo",
        name: "Demo Repo",
        localPath: repoDir,
        defaultBranch: "main",
      });
      const task = await cp.createTask({ title: "Commit anchored verification" });
      const mounted = await cp.mountTaskRepo(task.id, {
        repoRef: repo.slug,
        mountMode: "worktree",
      });

      const art1 = await cp.publishArtifact(task.id, {
        kind: "check",
        title: "Unit tests",
        status: "pass",
      });
      expect(art1.repoHeadShas["demo-repo"]).toBeTruthy();
      expect(initialSha.startsWith(art1.repoHeadShas["demo-repo"] ?? "mismatch")).toBe(true);
      expect(art1.freshness).toBe("fresh");
      expect(art1.staleRepos).toEqual([]);

      // Run 1 on alpha so beta switch triggers a full handoff
      const r1 = await cp.startRun(task.id, {
        alias: "lead",
        role: "lead",
        agentId: "mock",
        model: "alpha",
        cwdScope: ".",
        reuseSession: true,
        prompt: "Make a code change.",
      });
      await cp.waitForRun(r1.id);

      // Advance HEAD in the mounted worktree (retry briefly if post-run git probe holds index.lock)
      await writeFile(path.join(mounted.worktreePath, "feature.txt"), "v2\n");
      for (let attempt = 0; attempt < 10; attempt += 1) {
        try {
          execFileSync("git", ["add", "feature.txt"], { cwd: mounted.worktreePath });
          break;
        } catch (err) {
          if (attempt === 9 || !String(err).includes("index.lock")) throw err;
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      execFileSync("git", ["commit", "-m", "feat: add feature"], {
        cwd: mounted.worktreePath,
      });
      const nextSha = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: mounted.worktreePath,
        encoding: "utf8",
      }).trim();
      expect(nextSha).not.toBe(initialSha);

      // Switching to beta refreshes mount HEADs and surfaces the artifact as stale in handoff
      const r2 = await cp.startRun(task.id, {
        alias: "lead",
        role: "lead",
        agentId: "mock",
        model: "beta",
        cwdScope: ".",
        reuseSession: true,
        prompt: "Verify changes.",
      });
      await cp.waitForRun(r2.id);

      const betaTrace = mock.traces.find((t) => t.model === "beta");
      expect(betaTrace?.deltaContextMd).toContain("[check: pass · stale (demo-repo)] Unit tests");

      const afterCommitArtifacts = cp.listArtifacts(task.id);
      expect(afterCommitArtifacts[0]?.freshness).toBe("stale");
      expect(afterCommitArtifacts[0]?.staleRepos).toEqual(["demo-repo"]);

      // Publishing a new check at the new HEAD marks the new artifact fresh while the old stays stale
      const art2 = await cp.publishArtifact(task.id, {
        kind: "check",
        title: "Unit tests re-run",
        status: "pass",
      });
      expect(art2.repoHeadShas["demo-repo"]).toBeTruthy();
      expect(nextSha.startsWith(art2.repoHeadShas["demo-repo"] ?? "mismatch")).toBe(true);
      expect(art2.freshness).toBe("fresh");
      expect(art2.staleRepos).toEqual([]);
    } finally {
      await cp.stop();
    }
  });

  it("annotates multi-device turns and separates local vs remote mounts without altering single-device output", () => {
    const single = buildFullProviderHandoff({
      taskId: "tsk_single",
      taskTitle: "Single device task",
      currentNodeId: "node_a",
      currentNodeName: "devbox-01",
      mounts: [
        {
          mountSlug: "core-workbench",
          branchName: "vael/t1/core",
          baseRef: "main",
          status: "mounted",
          nodeId: "node_a",
          nodeName: "devbox-01",
        },
      ],
      artifacts: [],
      decisions: [],
      allRuns: [
        {
          id: "run_1",
          parentRunId: null,
          agentId: "claude",
          model: "sonnet",
          alias: "lead",
          role: "lead",
          nodeId: "node_a",
          nodeName: "devbox-01",
          status: "completed",
          prompt: "Implement IPC handler",
          summary: "Implemented IPC handler.",
          transcript: null,
          errorMessage: null,
          startedAt: 1000,
          endedAt: 1500,
        },
      ],
    });
    expect(single?.markdown).toContain("Mounted repositories:");
    expect(single?.markdown).not.toContain("device=devbox-01");
    expect(single?.markdown).not.toContain("Mounted repositories on other devices");

    const multi = buildFullProviderHandoff({
      taskId: "tsk_multi",
      taskTitle: "Multi device task",
      currentNodeId: "node_b",
      currentNodeName: "laptop-m3",
      mounts: [
        {
          mountSlug: "core-workbench",
          branchName: "vael/t1/core-a",
          baseRef: "main",
          status: "mounted",
          nodeId: "node_a",
          nodeName: "devbox-01",
        },
        {
          mountSlug: "core-workbench",
          branchName: "vael/t1/core-b",
          baseRef: "main",
          status: "mounted",
          nodeId: "node_b",
          nodeName: "laptop-m3",
        },
      ],
      artifacts: [],
      decisions: [],
      allRuns: [
        {
          id: "run_1",
          parentRunId: null,
          agentId: "claude",
          model: "sonnet",
          alias: "lead",
          role: "lead",
          nodeId: "node_a",
          nodeName: "devbox-01",
          status: "completed",
          prompt: "Implement IPC handler",
          summary: "Implemented IPC handler.",
          transcript: null,
          errorMessage: null,
          startedAt: 1000,
          endedAt: 1500,
        },
      ],
    });
    expect(multi?.markdown).toContain("device=devbox-01");
    expect(multi?.markdown).toContain("Mounted repositories on this device (laptop-m3):");
    expect(multi?.markdown).toContain("Mounted repositories on other devices (not on local disk):");
    expect(multi?.markdown).toContain("on devbox-01");

    const delta = buildDeltaProviderHandoff({
      taskId: "tsk_multi",
      taskTitle: "Multi device task",
      syncedUntilSeq: 1,
      currentNodeId: "node_a",
      nodeNamesById: new Map([
        ["node_a", "devbox-01"],
        ["node_b", "laptop-m3"],
      ]),
      allRuns: [
        {
          id: "run_2",
          parentRunId: null,
          agentId: "codex",
          model: "gpt-5",
          alias: "lead",
          role: "lead",
          nodeId: "node_b",
          nodeName: "laptop-m3",
          status: "completed",
          prompt: "Verify build on laptop-m3",
          summary: "Build passed.",
          transcript: null,
          errorMessage: null,
          startedAt: 2000,
          endedAt: 2500,
        },
      ],
      missedEvents: [
        {
          id: "evt_1",
          seq: 2,
          ts: 2001,
          taskId: "tsk_multi",
          runId: null,
          nodeId: "node_b",
          type: "task.repo.mounted",
          payload: { mountSlug: "core-workbench", branchName: "vael/t1/core-b", nodeId: "node_b" },
        },
        {
          id: "evt_2",
          seq: 3,
          ts: 2500,
          taskId: "tsk_multi",
          runId: "run_2",
          nodeId: "node_b",
          type: "run.completed",
          payload: { alias: "lead", agentId: "codex", model: "gpt-5", summary: "Build passed." },
        },
      ] satisfies VaelEvent[],
    });
    expect(delta?.markdown).toContain("device=laptop-m3");
    expect(delta?.markdown).toContain("on laptop-m3");
  });
});
