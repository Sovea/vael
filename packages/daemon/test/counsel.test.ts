import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import {
  type CounselRecord,
  CreateTaskInputSchema,
  type OrchestratorReadyAgent,
  StartRunInputSchema,
} from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { openVaelDatabase } from "../src/db/index.js";
import { runMigrations } from "../src/db/migrations.js";
import { VaelServer } from "../src/server.js";

type Handler = Parameters<MockProviderAdapter["setHandler"]>[0];
type HandlerContext = Parameters<Handler>[0];

const QUESTION = "Do drafts belong in the event log or in a table?";
const LEAD_ANSWER = "LEAD-SECRET: put them in the event log.";

async function waitUntil(pred: () => boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Timed out waiting for condition");
}

function readyAgent(
  nodeId: string,
  defaultModel: string,
  models: string[],
): OrchestratorReadyAgent {
  return {
    nodeId,
    nodeName: "local",
    nodeTags: [],
    agentId: "mock",
    name: "Mock",
    defaultModel,
    models,
    permissionMode: "auto_edits",
    status: "ready",
    configOptions: [],
  };
}

function gate(): { promise: Promise<void>; open: () => void } {
  let open = () => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

async function say(ctx: HandlerContext, text: string): Promise<void> {
  await ctx.onEvent({ kind: "delta", channel: "assistant", text });
  await ctx.onEvent({
    kind: "finished",
    stopReason: "end_turn",
    providerSessionId: ctx.request.resumeProviderSessionId ?? `sess_${ctx.request.runId}`,
  });
}

function adviserReply(recommendation: string): string {
  return `### Recommendation\n${recommendation}\n\n### Deciding reasons\nThe log is append-only.\n\n### Strongest case against\nMigration cost.\n\n### Not verified\nWrite volume.`;
}

describe("Counsel", () => {
  let tmpRoot: string;
  let cp: VaelControlPlane;
  let adapter: MockProviderAdapter;
  let requests: HandlerContext["request"][];
  let onAdviser: (ctx: HandlerContext) => Promise<void>;
  let onLead: (ctx: HandlerContext, turn: number) => Promise<void>;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-counsel-"));
    adapter = new MockProviderAdapter();
    requests = [];
    onAdviser = (ctx) => say(ctx, adviserReply(`${ctx.request.model} says table.`));
    onLead = (ctx) => say(ctx, LEAD_ANSWER);
    let leadTurns = 0;
    adapter.setHandler(async (ctx) => {
      requests.push(ctx.request);
      if (ctx.request.alias.startsWith("counsel:")) return onAdviser(ctx);
      leadTurns += 1;
      return onLead(ctx, leadTurns);
    });
    cp = new VaelControlPlane({
      dataDir: path.join(tmpRoot, "data"),
      localNode: new LocalInProcessNode({
        dataDir: path.join(tmpRoot, "data"),
        registryUrl: "http://127.0.0.1:1/unreachable",
        mockAdapter: adapter,
      }),
      hubUrl: "http://127.0.0.1:1",
      outboxPollIntervalMs: 60_000,
    });
    await cp.start();
    expect(cp.getSettings().counselEnabled).toBe(false);
    cp.updateSettings({ counselEnabled: true });
    setReadyModels(["gpt-6", "claude-opus-5", "gemini-4"]);
  });

  afterEach(async () => {
    cp.stop();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  /** The mock agent stands in for every provider, so the model name alone sets the family. */
  function setReadyModels(models: string[]): void {
    const { agents } = (
      cp as unknown as {
        services: { agents: { listOrchestrationCapabilities: () => Promise<unknown> } };
      }
    ).services;
    agents.listOrchestrationCapabilities = async () => ({
      delegationPolicy: "auto",
      onlineNodeCount: 1,
      profiles: [],
      readyAgents: [readyAgent(cp.localNodeId, "gpt-6", models)],
    });
  }

  async function leadTurn(taskId: string, prompt: string) {
    const run = await cp.startRun(
      taskId,
      StartRunInputSchema.parse({ prompt, agentId: "mock", model: "gpt-6" }),
    );
    return cp.waitForRun(run.id);
  }

  async function answeredTask(): Promise<{ taskId: string; targetRunId: string }> {
    const task = await cp.createTask(
      CreateTaskInputSchema.parse({
        title: "Drafts",
        defaultAgentId: "mock",
        defaultModel: "gpt-6",
      }),
    );
    onLead = (ctx) => say(ctx, "Drafts live in the composer today.");
    await leadTurn(task.id, "Where do drafts live today?");
    onLead = (ctx) => say(ctx, LEAD_ANSWER);
    const target = await leadTurn(task.id, QUESTION);
    return { taskId: task.id, targetRunId: target.id };
  }

  const counselOf = (taskId: string): CounselRecord => {
    const counsel = cp.getTask(taskId).counsels.at(-1);
    if (!counsel) throw new Error("Expected counsel");
    return counsel;
  };
  const settled = (taskId: string) =>
    cp.getTask(taskId).runs.every((r) => ["completed", "failed", "cancelled"].includes(r.status));

  it("asks other families blind, keeps the answers from the Lead, then has it weigh them", async () => {
    const { taskId, targetRunId } = await answeredTask();
    const options = await cp.getCounselOptions(taskId);
    expect(options).toMatchObject({ targetRunId, question: QUESTION, leadFamily: "openai" });
    expect(options.advisers.map((a) => a.family)).toEqual(["anthropic", "google"]);

    const both = gate();
    onAdviser = async (ctx) => {
      await both.promise;
      await say(ctx, adviserReply(`${ctx.request.model} says table.`));
    };
    // Advice must not pull the task out of a pending decision
    (
      cp as unknown as { sqlite: { prepare: (sql: string) => { run: (id: string) => void } } }
    ).sqlite
      .prepare("UPDATE tasks SET status = 'needs_decision' WHERE id = ?")
      .run(taskId);
    await cp.seekCounsel(taskId, {
      targetRunId,
      question: QUESTION,
      families: ["anthropic", "google"],
    });
    expect(cp.getTask(taskId).status).toBe("needs_decision");
    // Both advisers run at the same time
    await waitUntil(() => requests.filter((r) => r.alias.startsWith("counsel:")).length === 2);
    await expect(
      cp.seekCounsel(taskId, { targetRunId, question: QUESTION, families: ["google"] }),
    ).rejects.toThrow("already requested");
    await expect(cp.weighCounsel(counselOf(taskId).id)).rejects.toThrow("still working");
    both.open();
    await waitUntil(() => counselOf(taskId).answers.every((a) => a.answer !== null));
    expect(cp.getTask(taskId).status).toBe("needs_decision");

    for (const request of requests.filter((r) => r.alias.startsWith("counsel:"))) {
      const seen = JSON.stringify(request);
      expect(seen).not.toContain("LEAD-SECRET");
      expect(seen).not.toContain("says table");
      expect(request.deltaContextMd).toContain("Drafts live in the composer today.");
      expect(request.prompt).toContain(`> ${QUESTION}`);
      expect(request.readOnly).toBe(false);
      expect(request.permissionMode).toBe("full_auto");
      expect(request.mcpServers).toEqual([]);
      expect(request.resumeProviderSessionId).toBeNull();
    }
    const detail = cp.getTask(taskId);
    expect(detail.runs.filter((r) => r.triggerKind === "counsel")).toHaveLength(2);
    expect(detail.runs.find((r) => r.triggerKind === "counsel")).toMatchObject({
      parentRunId: targetRunId,
      routingSource: "user_selected",
      routingReason: "Counsel from Anthropic, independent of the Lead's OpenAI",
    });

    // The Lead's next turn does not learn about the advice
    await leadTurn(taskId, "Anything else?");
    const nextLead = requests.at(-1);
    expect(nextLead?.alias).toBe("lead");
    expect(JSON.stringify(nextLead)).not.toContain("says table");

    onLead = (ctx) =>
      say(ctx, "They are right.\n\nRECOMMENDATION: Use a table.\nPOSITION: changed");
    const counselId = counselOf(taskId).id;
    const results = await Promise.allSettled([
      cp.weighCounsel(counselId),
      cp.weighCounsel(counselId),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    await waitUntil(() => counselOf(taskId).position !== null);
    const weighed = counselOf(taskId);
    expect(weighed).toMatchObject({
      outcome: "weighed",
      position: "changed",
      conclusion: "Use a table.",
      weighedRunStatus: "completed",
    });
    const weighPrompt = cp.getRun(weighed.weighedRunId ?? "").prompt;
    expect(weighPrompt).toContain("> claude-opus-5 says table.");
    expect(weighPrompt).toContain("> gemini-4 says table.");
    expect(cp.getTask(taskId).runs.filter((r) => r.prompt === weighPrompt)).toHaveLength(1);
    expect(() => cp.dismissCounsel(counselId)).toThrow("already weighed");
    expect(cp.getOrchestratorStats(30).counsel).toEqual({
      total: 1,
      pending: 0,
      weighed: 1,
      dismissed: 0,
      byPosition: { kept: 0, revised: 0, changed: 1, unknown: 0 },
    });

    // Counsel on the weighing goes back to the original question and hides both Lead answers
    const again = await cp.getCounselOptions(taskId);
    expect(again).toMatchObject({ targetRunId: weighed.weighedRunId, question: QUESTION });
    requests = [];
    await cp.seekCounsel(taskId, {
      targetRunId: again.targetRunId,
      question: QUESTION,
      families: ["google"],
    });
    await waitUntil(() => settled(taskId));
    const secondRound = JSON.stringify(requests[0]);
    expect(secondRound).not.toContain("LEAD-SECRET");
    expect(secondRound).not.toContain("says table");
  });

  it("keeps a failed adviser on the same card and lets the user ask it again", async () => {
    const { taskId, targetRunId } = await answeredTask();
    let failing = true;
    onAdviser = async (ctx) => {
      if (ctx.request.model === "claude-opus-5" && failing) {
        await ctx.onEvent({ kind: "error", message: "Sign-in expired" });
        return;
      }
      await say(ctx, adviserReply(`${ctx.request.model} says table.`));
    };
    await cp.seekCounsel(taskId, {
      targetRunId,
      question: "Reworded: table or log?",
      families: ["anthropic", "google"],
    });
    await waitUntil(() => settled(taskId));
    const [claude, gemini] = counselOf(taskId).answers;
    expect(claude).toMatchObject({
      status: "failed",
      errorMessage: "Sign-in expired",
      answer: null,
    });
    expect(gemini?.answer).toContain("gemini-4 says table.");
    expect(cp.getTask(taskId).status).toBe("active");

    failing = false;
    requests = [];
    const retry = await cp.retryRun(claude?.runId ?? "");
    expect(retry).toMatchObject({ triggerKind: "counsel", retriedFromRunId: claude?.runId });
    await expect(cp.retryRun(claude?.runId ?? "")).rejects.toThrow();
    await waitUntil(() => settled(taskId));
    const counsel = counselOf(taskId);
    expect(cp.getTask(taskId).counsels).toHaveLength(1);
    expect(counsel.answers.map((a) => a.family)).toEqual(["anthropic", "google"]);
    expect(counsel.answers[0]).toMatchObject({ id: claude?.id, runId: retry.id });
    expect(counsel.answers[0]?.answer).toContain("claude-opus-5 says table.");
    expect(requests[0]?.prompt).toContain("> Reworded: table or log?");
    expect(JSON.stringify(requests[0])).not.toContain("LEAD-SECRET");
  });

  it("marks an empty adviser reply as failed so it cannot be weighed and can be asked again", async () => {
    const { taskId, targetRunId } = await answeredTask();
    let silent = true;
    onAdviser = async (ctx) => {
      if (silent) {
        await ctx.onEvent({
          kind: "finished",
          stopReason: "end_turn",
          providerSessionId: `sess_${ctx.request.runId}`,
        });
        return;
      }
      await say(ctx, adviserReply("Use a table."));
    };

    await cp.seekCounsel(taskId, { targetRunId, question: QUESTION, families: ["google"] });
    await waitUntil(() => settled(taskId));

    const first = counselOf(taskId);
    expect(first.answers[0]).toMatchObject({
      status: "failed",
      answer: null,
      errorMessage: "The adviser finished without a reply.",
    });
    await expect(cp.weighCounsel(first.id)).rejects.toThrow("No adviser has answered yet");

    silent = false;
    const retry = await cp.retryRun(first.answers[0]?.runId ?? "");
    expect(retry.triggerKind).toBe("counsel");
    await waitUntil(() => settled(taskId));
    expect(counselOf(taskId).answers[0]).toMatchObject({
      runId: retry.id,
      status: "completed",
    });
    expect(counselOf(taskId).answers[0]?.answer).toContain("Use a table.");
  });

  it("is disabled by default and blocks new counsel requests while letting existing counsels settle", async () => {
    const { taskId, targetRunId } = await answeredTask();
    cp.updateSettings({ counselEnabled: false });

    await expect(cp.getCounselOptions(taskId)).rejects.toThrow("currently disabled");
    await expect(
      cp.seekCounsel(taskId, { targetRunId, question: QUESTION, families: ["google"] }),
    ).rejects.toThrow("currently disabled");

    // Re-enable, request counsel, then disable again: the existing counsel can still be dismissed.
    cp.updateSettings({ counselEnabled: true });
    await cp.seekCounsel(taskId, { targetRunId, question: QUESTION, families: ["google"] });
    await waitUntil(() => settled(taskId));

    cp.updateSettings({ counselEnabled: false });
    expect(cp.dismissCounsel(counselOf(taskId).id).outcome).toBe("dismissed");
  });

  it("follows retries and rewinds of the turn that weighs", async () => {
    const { taskId, targetRunId } = await answeredTask();
    await cp.seekCounsel(taskId, { targetRunId, question: QUESTION, families: ["google"] });
    await waitUntil(() => settled(taskId));
    onLead = (ctx) => ctx.onEvent({ kind: "error", message: "Overloaded" });
    await cp.weighCounsel(counselOf(taskId).id);
    await waitUntil(() => counselOf(taskId).weighedRunStatus === "failed");

    onLead = (ctx) => say(ctx, "Mine stands.\nRECOMMENDATION: Keep the log.\nPOSITION: kept");
    const retry = await cp.retryRun(counselOf(taskId).weighedRunId ?? "");
    await waitUntil(() => counselOf(taskId).position === "kept");
    expect(counselOf(taskId).weighedRunId).toBe(retry.id);

    // Rewinding the weighing makes the counsel available again; rewinding its target hides it
    onLead = (ctx) => say(ctx, "Fine.");
    await cp.rewindFromRun(retry.id, { prompt: "Never mind", restoreCode: false });
    await waitUntil(() => settled(taskId));
    expect(counselOf(taskId)).toMatchObject({
      outcome: "pending",
      weighedRunId: null,
      position: null,
    });
    await cp.rewindFromRun(targetRunId, { prompt: "Start over", restoreCode: false });
    await waitUntil(() => settled(taskId));
    expect(cp.getTask(taskId).counsels).toEqual([]);
  });

  it("refuses counsel without an answer or an independent model, and can be asked for again after dismissal", async () => {
    const { taskId, targetRunId } = await answeredTask();
    setReadyModels(["gpt-6", "gpt-5"]);
    expect((await cp.getCounselOptions(taskId)).advisers).toEqual([]);
    await expect(
      cp.seekCounsel(taskId, { targetRunId, question: QUESTION, families: ["anthropic"] }),
    ).rejects.toThrow("No Anthropic model is ready");
    setReadyModels(["gpt-6", "claude-opus-5"]);

    await cp.seekCounsel(taskId, { targetRunId, question: QUESTION, families: ["anthropic"] });
    await waitUntil(() => settled(taskId));
    expect(cp.dismissCounsel(counselOf(taskId).id).outcome).toBe("dismissed");
    await expect(cp.weighCounsel(counselOf(taskId).id)).rejects.toThrow("already dismissed");
    await cp.seekCounsel(taskId, { targetRunId, question: QUESTION, families: ["anthropic"] });
    await waitUntil(() => settled(taskId));
    expect(cp.getTask(taskId).counsels).toHaveLength(2);

    const busy = gate();
    onLead = async (ctx) => {
      await busy.promise;
      await say(ctx, "Done");
    };
    const next = await cp.startRun(
      taskId,
      StartRunInputSchema.parse({ prompt: "Go on", agentId: "mock", model: "gpt-6" }),
    );
    await expect(cp.getCounselOptions(taskId)).rejects.toThrow("once the Lead has answered");
    await expect(cp.weighCounsel(counselOf(taskId).id)).rejects.toThrow("still working");
    busy.open();
    await cp.waitForRun(next.id);
    await expect(
      cp.seekCounsel(taskId, { targetRunId, question: QUESTION, families: ["anthropic"] }),
    ).rejects.toThrow("moved on");
  });

  it("serves counsel over HTTP and closes Vael's agent API to advisers", async () => {
    const { taskId, targetRunId } = await answeredTask();
    const server = new VaelServer(cp, { host: "127.0.0.1", port: 0, webDistDir: null });
    const { url } = await server.start();
    const hold = gate();
    onAdviser = async (ctx) => {
      await hold.promise;
      await say(ctx, "Just use a table.");
    };
    try {
      const post = (route: string, body: unknown = {}) =>
        fetch(`${url}${route}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
      const { options } = (await (
        await fetch(`${url}/api/tasks/${taskId}/counsel/options`)
      ).json()) as {
        options: { targetRunId: string };
      };
      expect(options.targetRunId).toBe(targetRunId);
      const bad = await post(`/api/tasks/${taskId}/counsel`, {
        targetRunId,
        question: QUESTION,
        families: ["anthropic", "google", "xai"],
      });
      expect(bad.status).toBe(400);
      const created = await post(`/api/tasks/${taskId}/counsel`, {
        targetRunId,
        question: QUESTION,
        families: ["google"],
      });
      expect(created.status).toBe(201);
      const { counsel } = (await created.json()) as { counsel: CounselRecord };

      await waitUntil(() => requests.at(-1)?.alias === "counsel:google");
      const token = requests.at(-1)?.env.VAEL_RUN_TOKEN;
      const history = await fetch(`${url}/api/mcp/task/history`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(history.status).toBe(401);
      hold.open();
      await waitUntil(() => settled(taskId));
      // A reply without the requested headings is kept whole
      expect(counselOf(taskId).answers[0]?.answer).toBe("Just use a table.");

      expect((await post(`/api/counsel/${counsel.id}/weigh`)).status).toBe(200);
      await waitUntil(() => settled(taskId));
      expect(counselOf(taskId).position).toBe("unknown");
      expect((await post(`/api/counsel/${counsel.id}/dismiss`)).status).toBe(409);
    } finally {
      hold.open();
      await server.stop();
    }
  });
});

it("adds the counsel tables to a database created before migration 029", () => {
  const handle = openVaelDatabase(":memory:");
  try {
    const { sqlite } = handle;
    sqlite.exec(`
      DROP TABLE counsel_answers;
      DROP TABLE counsel_requests;
      DELETE FROM _vael_migrations WHERE version = 29;
    `);
    runMigrations(sqlite);
    runMigrations(sqlite);
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM counsel_requests").get()).toEqual({ n: 0 });
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM counsel_answers").get()).toEqual({ n: 0 });
  } finally {
    handle.close();
  }
});
