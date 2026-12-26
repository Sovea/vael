import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execGit, LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import { BRAND, type OrchestratorReadyAgent } from "@vael/shared";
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
  nodeId: string,
  agentId: string,
  defaultModel: string,
  models: string[],
): OrchestratorReadyAgent {
  return {
    nodeId,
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

describe("On-demand cross-family review", () => {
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

  it("never triggers reviews automatically on turn completion, and runs cross-family review when requested manually", async () => {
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
    mockReadyAgents(cp, [readyAgent(cp.localNodeId, "mock", "gpt-6", ["gpt-6", "claude-opus-5"])]);

    try {
      await cp.registerLocalOrRemoteRepo({ localPath: repoDir, nodeId: cp.localNodeId });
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

      const leadRun = await cp.startRun(task.id, {
        prompt: "Add a feature flag",
        agentId: "mock",
        model: "gpt-6",
      });
      await cp.waitForRun(leadRun.id);
      await new Promise((r) => setTimeout(r, 150));

      // No automatic review is triggered after the Lead finishes committing.
      expect(cp.getTask(task.id).reviews).toHaveLength(0);
      expect(reviewRequests).toHaveLength(0);

      // Explicitly requesting a manual review runs read-only on the other model family.
      const started = await cp.startReview(task.id, { mountSlug: "api" });
      await waitUntil(() => {
        const t = cp.getTask(task.id);
        return t.reviews.length === 1 && t.reviews[0]?.verdict !== null;
      });
      let detail = cp.getTask(task.id);
      const review = detail.reviews[0];
      expect(review).toMatchObject({
        id: started.id,
        mountSlug: "api",
        trigger: "manual",
        baseRef: "main",
        commitCount: 1,
        reviewerFamily: "anthropic",
        implementerFamilies: ["openai"],
        crossFamily: true,
        verdict: "issues",
        findings: "1. `feature.ts:1` exports the wrong constant.",
        outcome: "pending",
      });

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

      // Nothing new since the review: a duplicate manual request is refused
      await expect(cp.startReview(task.id, { mountSlug: "api" })).rejects.toThrow(
        "No new commits in 'api' since the last review.",
      );

      // A turn without commits does not leak review findings through the context delta
      await cp.startRun(task.id, { prompt: "Anything else?", agentId: "mock", model: "gpt-6" });
      await waitUntil(() => leadTurns === 2);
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

  it("leaves a needs-decision task status untouched during a manual review", async () => {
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
    mockReadyAgents(cp, [readyAgent(cp.localNodeId, "mock", "claude-opus-5", ["claude-opus-5"])]);

    try {
      await cp.registerLocalOrRemoteRepo({ localPath: repoDir, nodeId: cp.localNodeId });
      const task = await cp.createTask({ title: "B", specMd: "" });
      const mount = await cp.mountTaskRepo(task.id, {
        repoRef: "api",
        mountMode: "worktree",
        fetchRemote: false,
      });
      worktreePath = mount.worktreePath;

      const lead = await cp.startRun(task.id, { prompt: "Add b", agentId: "mock", model: "gpt-6" });
      await cp.waitForRun(lead.id);
      await new Promise((r) => setTimeout(r, 150));
      expect(cp.getTask(task.id).reviews).toHaveLength(0);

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
});
