import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execGit, LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import {
  BRAND,
  CreateTaskInputSchema,
  type OrchestratorReadyAgent,
  StartRunInputSchema,
} from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { VaelServer } from "../src/server.js";

async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error("Timed out waiting for condition");
}

async function initTempGitRepo(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await execGit(["init", "-b", "main"], dir);
  await execGit(["config", "user.email", "test@vael.dev"], dir);
  await execGit(["config", "user.name", "Vael Test"], dir);
  await writeFile(path.join(dir, "app.ts"), "export const version = 1;\n", "utf8");
  await execGit(["add", "."], dir);
  await execGit(["commit", "-m", "initial commit"], dir);
}

function readyAgent(
  agentId: string,
  defaultModel: string,
  models: string[],
): OrchestratorReadyAgent {
  return {
    nodeId: "node_local",
    nodeName: "local",
    nodeTags: [],
    agentId,
    name: agentId,
    defaultModel,
    models,
    permissionMode: "auto_edits",
    status: "ready",
    configOptions: [],
  };
}

function mockReadyAgents(cp: VaelControlPlane, readyAgents: OrchestratorReadyAgent[]): void {
  const { agents } = (
    cp as unknown as {
      services: { agents: { listOrchestrationCapabilities: () => Promise<unknown> } };
    }
  ).services;
  agents.listOrchestrationCapabilities = async () => ({
    delegationPolicy: "auto",
    onlineNodeCount: 1,
    profiles: [],
    readyAgents,
  });
}

describe("Automatic cross-family review", () => {
  let tmpRoot: string;
  let dataDir: string;
  let repoDir: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-review-"));
    dataDir = path.join(tmpRoot, "vael-data");
    repoDir = path.join(tmpRoot, "dev", "api");
    await initTempGitRepo(repoDir);
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("recovers a pending automatic review once when the daemon stops before review admission", async () => {
    function createHub() {
      const localNode = new LocalInProcessNode({
        dataDir,
        mockAdapter: new MockProviderAdapter(),
        registryUrl: "http://127.0.0.1:1/unreachable",
      });
      const hub = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
      mockReadyAgents(hub, [readyAgent("mock", "gpt-6", ["gpt-6", "claude-opus-5"])]);
      return { hub, localNode };
    }
    const { hub, localNode } = createHub();
    await hub.start();
    let taskId: string;
    try {
      const repo = hub.registerRepo({ localPath: repoDir, slug: "api" });
      const task = await hub.createTask({
        title: "Restart",
        defaultAgentId: "mock",
        defaultModel: "gpt-6",
      });
      taskId = task.id;
      const mount = await hub.mountTaskRepo(taskId, { repoRef: repo.id, fetchRemote: false });
      await writeFile(path.join(mount.worktreePath, "app.ts"), "export const version = 2;\n");
      await execGit(["commit", "-am", "Change version"], mount.worktreePath);
      let attempted = false;
      localNode.getMountGitStatus = async () => {
        attempted = true;
        throw new Error("Node unavailable");
      };
      const lead = await hub.startRun(taskId, { prompt: "Update version" });
      await hub.waitForRun(lead.id);
      await waitUntil(() => attempted);
      expect(hub.getTask(taskId).reviews).toHaveLength(0);
    } finally {
      hub.stop();
    }
    const { hub: restarted } = createHub();
    try {
      await restarted.start();
      const review = restarted.getTask(taskId).reviews[0];
      if (!review) throw new Error("Expected a recovered review");
      await restarted.waitForRun(review.runId);
      await restarted.reconcileNode();
      expect(restarted.getTask(taskId).reviews).toHaveLength(1);
    } finally {
      restarted.stop();
    }
  });

  it("reviews a turn's new commits on another family and lets the user hand findings to the Lead", async () => {
    let worktreePath = "";
    let leadTurns = 0;
    const reviewRequests: Array<{ model: string; readOnly: boolean; prompt: string }> = [];
    const leadPrompts: string[] = [];
    const leadDeltas: Array<string | null> = [];
    let releaseSecondTurn: () => void = () => {};
    const secondTurnGate = new Promise<void>((resolve) => {
      releaseSecondTurn = resolve;
    });

    const mockAdapter = new MockProviderAdapter();
    mockAdapter.setHandler(async (ctx) => {
      const sessionId = ctx.request.resumeProviderSessionId ?? `sess_${ctx.request.alias}`;
      if (ctx.request.alias === "review:api") {
        reviewRequests.push({
          model: ctx.request.model,
          readOnly: Boolean(ctx.request.readOnly),
          prompt: ctx.request.prompt,
        });
        await ctx.onEvent({
          kind: "delta",
          channel: "assistant",
          text: "1. `feature.ts:1` exports the wrong constant.\n\nVERDICT: issues",
        });
      } else {
        leadTurns += 1;
        leadPrompts.push(ctx.request.prompt);
        leadDeltas.push(ctx.request.deltaContextMd);
        if (leadTurns === 1) {
          await writeFile(path.join(worktreePath, "feature.ts"), "export const ok = 1;\n", "utf8");
          await execGit(["add", "."], worktreePath);
          await execGit(["commit", "-m", "Add feature flag"], worktreePath);
        }
        if (leadTurns === 2) await secondTurnGate;
        await ctx.onEvent({ kind: "delta", channel: "assistant", text: `Lead turn ${leadTurns}` });
      }
      await ctx.onEvent({
        kind: "finished",
        stopReason: "end_turn",
        providerSessionId: sessionId,
      });
    });

    const localNode = new LocalInProcessNode({
      dataDir,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
      mockAdapter,
    });
    const cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    await cp.start();
    const server = new VaelServer(cp, { host: "127.0.0.1", port: 0, webDistDir: null });
    const listening = await server.start();
    // The mock agent stands in for two providers: an OpenAI-family Lead and an Anthropic reviewer.
    mockReadyAgents(cp, [readyAgent("mock", "gpt-6", ["gpt-6", "claude-opus-5"])]);

    try {
      await cp.registerLocalOrRemoteRepo({ localPath: repoDir, nodeId: "node_local" });
      const task = await cp.createTask({
        title: "Feature flag",
        specMd: "",
        defaultAgentId: "mock",
        defaultModel: "gpt-6",
      });
      const mount = await cp.mountTaskRepo(task.id, {
        repoRef: "api",
        mountMode: "worktree",
        fetchRemote: false,
      });
      worktreePath = mount.worktreePath;

      await cp.startRun(task.id, { prompt: "Add a feature flag", agentId: "mock", model: "gpt-6" });

      await waitUntil(() => {
        const t = cp.getTask(task.id);
        return t.reviews.length === 1 && t.reviews[0]?.verdict !== null;
      });
      let detail = cp.getTask(task.id);
      const review = detail.reviews[0];
      expect(review).toMatchObject({
        mountSlug: "api",
        trigger: "auto",
        baseRef: "main",
        commitCount: 1,
        reviewerFamily: "anthropic",
        implementerFamilies: ["openai"],
        crossFamily: true,
        verdict: "issues",
        findings: "1. `feature.ts:1` exports the wrong constant.",
        outcome: "pending",
      });

      // The review ran read-only on the other family, with the commits and diff in its prompt
      expect(reviewRequests).toHaveLength(1);
      expect(reviewRequests[0]?.model).toBe("claude-opus-5");
      expect(reviewRequests[0]?.readOnly).toBe(true);
      expect(reviewRequests[0]?.prompt).toContain("Add feature flag");
      expect(reviewRequests[0]?.prompt).toContain("+export const ok = 1;");
      expect(reviewRequests[0]?.prompt).toContain("> Add a feature flag");
      expect(reviewRequests[0]?.prompt).not.toContain(`[${BRAND.name} Orchestrator`);

      const reviewRun = detail.runs.find((r) => r.id === review?.runId);
      expect(reviewRun).toMatchObject({
        triggerKind: "review",
        role: "reviewer",
        readOnly: true,
        cwdScope: "repos/api",
        routingSource: "policy_review",
      });
      expect(reviewRun?.parentRunId).toBe(detail.runs[0]?.id);
      expect(reviewRun?.routingReason).toContain("Anthropic, a different family from OpenAI");

      // Nothing new since the review: a manual request is refused
      await expect(cp.startReview(task.id, { mountSlug: "api" })).rejects.toThrow(
        "No new commits in 'api' since the last review.",
      );

      // A turn without commits does not trigger another review, and the Lead never sees the
      // review through the context delta
      await cp.startRun(task.id, { prompt: "Anything else?", agentId: "mock", model: "gpt-6" });
      await waitUntil(() => leadTurns === 2);
      // The Lead's session is busy, so the findings have to wait for its turn to end
      await expect(cp.handReviewToLead(review?.id ?? "")).rejects.toThrow(
        "The Lead is still working",
      );
      expect(cp.getTask(task.id).reviews[0]?.outcome).toBe("pending");
      releaseSecondTurn();
      await waitUntil(() => cp.getTask(task.id).runs.every((r) => r.status === "completed"));
      expect(cp.getTask(task.id).reviews).toHaveLength(1);
      expect(leadDeltas[1] ?? "").not.toContain("exports the wrong constant");

      // Handing the findings over starts a Lead turn that quotes them
      const handRes = await fetch(`${listening.url}/api/reviews/${review?.id}/hand-to-lead`, {
        method: "POST",
      });
      expect(handRes.status).toBe(200);
      await waitUntil(() => leadTurns === 3);
      expect(leadPrompts[2]).toContain("Review findings from mock · claude-opus-5 on `api`");
      expect(leadPrompts[2]).toContain("exports the wrong constant");
      await waitUntil(() => cp.getTask(task.id).runs.every((r) => r.status === "completed"));
      detail = cp.getTask(task.id);
      const handedRun = detail.runs.at(-1);
      expect(detail.reviews[0]?.outcome).toBe("handed");
      expect(detail.reviews[0]?.handedRunId).toBe(handedRun?.id);
      expect(handedRun?.routingReason).toBe("Review findings handed to mock · gpt-6");
      expect(() => cp.dismissReview(review?.id ?? "")).toThrow("already handed");

      const stats = cp.getOrchestratorStats(30);
      expect(stats.reviews).toMatchObject({
        total: 1,
        crossFamily: 1,
        byVerdict: { clean: 0, issues: 1, blocking: 0, unknown: 0 },
        withFindings: 1,
        handed: 1,
        dismissed: 0,
      });
      expect(stats.bySource).toContainEqual({ source: "policy_review", runs: 1 });
    } finally {
      await server.stop();
      cp.stop();
    }
  });

  it("does not review automatically when disabled and keeps a needs-decision task untouched", async () => {
    let worktreePath = "";
    const mockAdapter = new MockProviderAdapter();
    mockAdapter.setHandler(async (ctx) => {
      if (ctx.request.alias === "lead") {
        await writeFile(path.join(worktreePath, "b.ts"), "export const b = 2;\n", "utf8");
        await execGit(["add", "."], worktreePath);
        await execGit(["commit", "-m", "Add b"], worktreePath);
      } else {
        await ctx.onEvent({
          kind: "delta",
          channel: "assistant",
          text: "Looks good.\nVERDICT: clean",
        });
      }
      await ctx.onEvent({
        kind: "finished",
        stopReason: "end_turn",
        providerSessionId: `sess_${ctx.request.alias}`,
      });
    });
    const localNode = new LocalInProcessNode({
      dataDir,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
      mockAdapter,
    });
    const cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    await cp.start();
    mockReadyAgents(cp, [readyAgent("mock", "claude-opus-5", ["claude-opus-5"])]);

    try {
      cp.updateSettings({ autoReview: false });
      await cp.registerLocalOrRemoteRepo({ localPath: repoDir, nodeId: "node_local" });
      const task = await cp.createTask({ title: "B", specMd: "" });
      const mount = await cp.mountTaskRepo(task.id, {
        repoRef: "api",
        mountMode: "worktree",
        fetchRemote: false,
      });
      worktreePath = mount.worktreePath;

      await cp.startRun(task.id, { prompt: "Add b", agentId: "mock", model: "gpt-6" });
      await waitUntil(() => cp.getTask(task.id).runs.every((r) => r.status === "completed"));
      await new Promise((r) => setTimeout(r, 150));
      expect(cp.getTask(task.id).reviews).toHaveLength(0);

      // A manual review still works, and starting it leaves the task status alone
      (
        cp as unknown as { sqlite: { prepare: (sql: string) => { run: (id: string) => void } } }
      ).sqlite
        .prepare("UPDATE tasks SET status = 'needs_decision' WHERE id = ?")
        .run(task.id);
      const review = await cp.startReview(task.id, { mountSlug: "api" });
      expect(review).toMatchObject({ trigger: "manual", commitCount: 1, crossFamily: true });
      expect(cp.getTask(task.id).status).toBe("needs_decision");
      await waitUntil(() => cp.getTask(task.id).reviews[0]?.verdict === "clean");
      expect(cp.getTask(task.id).status).toBe("needs_decision");
    } finally {
      cp.stop();
    }
  });

  it.each(["completed", "failed"] as const)(
    "coalesces overlapping edits after the first review has %s",
    async (outcome) => {
      const mockAdapter = new MockProviderAdapter();
      const localNode = new LocalInProcessNode({
        dataDir,
        mockAdapter,
        registryUrl: "http://127.0.0.1:1/unreachable",
      });
      const cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
      await cp.start();
      let release = () => {};
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      let turns = 0;
      let reviews = 0;
      mockReadyAgents(cp, [readyAgent("mock", "gpt-6", ["gpt-6", "claude-opus-5"])]);
      try {
        await cp.registerLocalOrRemoteRepo({ localPath: repoDir, nodeId: "node_local" });
        const task = await cp.createTask(
          CreateTaskInputSchema.parse({
            title: "Test overlap",
            defaultAgentId: "mock",
            defaultModel: "gpt-6",
          }),
        );
        const { worktreePath } = await cp.mountTaskRepo(task.id, {
          repoRef: "api",
          fetchRemote: false,
        });
        mockAdapter.setHandler(async (ctx) => {
          if (ctx.request.alias === "review:api") {
            reviews++;
            if (reviews === 1) {
              await hold;
              if (outcome === "failed") {
                await ctx.onEvent({ kind: "error", message: "Reviewer interrupted" });
                return;
              }
            }
            await ctx.onEvent({ kind: "delta", channel: "assistant", text: "VERDICT: clean" });
          } else {
            turns++;
            await writeFile(path.join(worktreePath, "new.txt"), String(turns));
            await execGit(["add", "."], worktreePath);
            await execGit(["commit", "-m", `Change ${turns}`], worktreePath);
          }
          await ctx.onEvent({ kind: "finished", stopReason: "end_turn" });
        });
        await cp.startRun(
          task.id,
          StartRunInputSchema.parse({ prompt: "First", agentId: "mock", model: "gpt-6" }),
        );
        await waitUntil(() => reviews === 1);
        const first = cp.getTask(task.id).reviews[0];
        if (!first) throw new Error("Expected a running review");
        const edit = async (prompt: string) => {
          const run = await cp.startRun(
            task.id,
            StartRunInputSchema.parse({ prompt, agentId: "mock", model: "gpt-6" }),
          );
          await waitUntil(() =>
            cp
              .listEvents({ runId: first.runId })
              .some(
                (event) =>
                  event.type === "review.deferred" && event.payload.triggerRunId === run.id,
              ),
          );
          return run;
        };
        await edit("Second");
        const last = await edit("Third");
        expect(cp.getTask(task.id).reviews).toHaveLength(1);
        await expect(cp.startReview(task.id, { mountSlug: "api" })).rejects.toThrow(
          /already running/,
        );
        const headBeforeRelease = (await execGit(["rev-parse", "--short", "HEAD"], worktreePath))
          .stdout;
        release();
        await waitUntil(
          () =>
            cp
              .getTask(task.id)
              .reviews.some((r) => r.headSha === headBeforeRelease && r.completedAt !== null),
          3000,
        );

        const detail = cp.getTask(task.id);
        expect(detail.reviews).toHaveLength(2);
        expect(cp.getRun(first.runId).status).toBe(outcome);
        const followUp = detail.reviews[1];
        expect(followUp).toMatchObject({
          trigger: "auto",
          baseRef: outcome === "completed" ? first.headSha : first.baseRef,
          headSha: headBeforeRelease,
          commitCount: outcome === "completed" ? 2 : 3,
        });
        expect(detail.runs.find((run) => run.id === followUp?.runId)?.parentRunId).toBe(last.id);
      } finally {
        release();
        cp.stop();
      }
    },
  );
});
