import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import { BRAND, mcpToolName } from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { VaelServer } from "../src/server.js";

const execFileAsync = promisify(execFile);

async function initTempGitRepo(dir: string, files: Record<string, string>): Promise<void> {
  await mkdir(dir, { recursive: true });
  await execFileAsync("git", ["init", "-b", "main"], { cwd: dir });
  await execFileAsync("git", ["config", "user.email", "test@vael.local"], { cwd: dir });
  await execFileAsync("git", ["config", "user.name", "Vael Test"], { cwd: dir });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }
  await execFileAsync("git", ["add", "."], { cwd: dir });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: dir });
}

describe("Cross-task read-only MCP APIs & referenced-task prompt injection", () => {
  let tmpRoot: string;
  let dataDir: string;
  let reposRoot: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-cross-task-"));
    dataDir = path.join(tmpRoot, "vael-data");
    reposRoot = path.join(tmpRoot, "repos");
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("lists tasks via /api/mcp/tasks, reads another task's history via ?taskId=, rejects mismatched runId, and injects [Vael Referenced Tasks]", async () => {
    const apiRepoDir = path.join(reposRoot, "billing-api");
    await initTempGitRepo(apiRepoDir, {
      "README.md": "# Billing API\n",
    });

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

    const server = new VaelServer(cp, { host: "127.0.0.1", port: 0 });
    const { url: hubUrl } = await server.start();
    cp.setHubUrl(hubUrl);

    try {
      await cp.registerLocalOrRemoteRepo({ localPath: apiRepoDir });

      // Seed Task A (mounted with billing-api) and complete 1 turn
      const taskA = await cp.createTask({
        title: "Stripe webhook idempotency audit",
        initialRepos: ["billing-api"],
      });
      const runA = await cp.startRun(taskA.id, {
        alias: "lead",
        role: "lead",
        agentId: "mock",
        model: "alpha",
        cwdScope: ".",
        reuseSession: true,
        prompt: "Audit webhook deduplication keys in billing-api.",
      });
      await cp.waitForRun(runA.id);

      // Seed Task B (unrelated, no repo)
      const taskB = await cp.createTask({
        title: "Frontend icon typography polish",
      });
      const runB = await cp.startRun(taskB.id, {
        alias: "lead",
        role: "lead",
        agentId: "mock",
        model: "alpha",
        cwdScope: ".",
        reuseSession: true,
        prompt: "Refine SVG stroke weights.",
      });
      await cp.waitForRun(runB.id);

      // Seed Task C which references @taskA in its user prompt and calls MCP endpoints
      const taskC = await cp.createTask({
        title: "Follow-up webhook retry worker",
      });

      let observedPrompt = "";
      let listByQueryStatus = 0;
      let listByQueryBody: Record<string, unknown> = {};
      let listByRepoBody: Record<string, unknown> = {};
      let crossHistoryListStatus = 0;
      let crossHistoryListBody: Record<string, unknown> = {};
      let crossHistoryTurnStatus = 0;
      let crossHistoryTurnBody: Record<string, unknown> = {};
      let mismatchStatus = 0;

      mock.setHandler(async (ctx) => {
        observedPrompt = ctx.request.prompt;
        const token = ctx.request.env.VAEL_RUN_TOKEN ?? "";
        const hub = ctx.request.env.VAEL_HUB_URL ?? hubUrl;
        const headers = { Authorization: `Bearer ${token}` };

        // 1. Search tasks by keyword
        const qRes = await fetch(`${hub}/api/mcp/tasks?q=idempotency&limit=5`, { headers });
        listByQueryStatus = qRes.status;
        listByQueryBody = (await qRes.json()) as Record<string, unknown>;

        // 2. Filter tasks by mounted repo slug
        const repoRes = await fetch(`${hub}/api/mcp/tasks?repo=billing-api`, { headers });
        listByRepoBody = (await repoRes.json()) as Record<string, unknown>;

        // 3. Read Task A's turn list cross-task
        const hListRes = await fetch(
          `${hub}/api/mcp/task/history?taskId=${encodeURIComponent(taskA.id)}`,
          { headers },
        );
        crossHistoryListStatus = hListRes.status;
        crossHistoryListBody = (await hListRes.json()) as Record<string, unknown>;

        // 4. Read Task A's specific turn cross-task
        const hTurnRes = await fetch(
          `${hub}/api/mcp/task/history?taskId=${encodeURIComponent(taskA.id)}&runId=${encodeURIComponent(runA.id)}&field=prompt`,
          { headers },
        );
        crossHistoryTurnStatus = hTurnRes.status;
        crossHistoryTurnBody = (await hTurnRes.json()) as Record<string, unknown>;

        // 5. Reject mismatched taskId + runId (runB belongs to taskB, not taskA)
        const mismatchRes = await fetch(
          `${hub}/api/mcp/task/history?taskId=${encodeURIComponent(taskA.id)}&runId=${encodeURIComponent(runB.id)}`,
          { headers },
        );
        mismatchStatus = mismatchRes.status;

        await ctx.onEvent({
          kind: "text_delta",
          text: `Reviewed [${taskA.title}](/?task=${taskA.id}).`,
        });
        await ctx.onEvent({
          kind: "finished",
          stopReason: "completed",
          summary: "Cross-task verification done",
        });
      });

      const runC = await cp.startRun(taskC.id, {
        alias: "lead",
        role: "lead",
        agentId: "mock",
        model: "alpha",
        cwdScope: ".",
        reuseSession: true,
        prompt: `Build retry worker based on findings from @${taskA.id}.`,
      });
      const doneC = await cp.waitForRun(runC.id);
      expect(doneC.status, doneC.errorMessage ?? undefined).toBe("completed");

      // Prompt injection check: Referenced Tasks block includes Task A metadata & MCP pointer
      expect(observedPrompt).toContain(`[${BRAND.name} Referenced Tasks]`);
      expect(observedPrompt).toContain(taskA.id);
      expect(observedPrompt).toContain("Stripe webhook idempotency audit");
      expect(observedPrompt).toContain(mcpToolName("read_task_history"));

      // /api/mcp/tasks keyword filter check
      expect(listByQueryStatus).toBe(200);
      const qTasks = listByQueryBody.tasks as Array<{
        id: string;
        title: string;
        urlPath: string;
        link: string;
        repos: string[];
        turnCount: number;
      }>;
      expect(qTasks).toHaveLength(1);
      expect(qTasks[0]).toMatchObject({
        id: taskA.id,
        title: "Stripe webhook idempotency audit",
        urlPath: `/?task=${taskA.id}`,
        link: `[Stripe webhook idempotency audit](/?task=${taskA.id})`,
        repos: ["billing-api"],
        turnCount: 1,
      });

      // /api/mcp/tasks repo filter check
      const repoTasks = listByRepoBody.tasks as Array<{ id: string }>;
      expect(repoTasks.map((t) => t.id)).toEqual([taskA.id]);

      // /api/mcp/task/history?taskId=<taskA> list mode check
      expect(crossHistoryListStatus).toBe(200);
      expect(crossHistoryListBody).toMatchObject({
        taskId: taskA.id,
        taskTitle: "Stripe webhook idempotency audit",
        urlPath: `/?task=${taskA.id}`,
        link: `[Stripe webhook idempotency audit](/?task=${taskA.id})`,
        totalTurns: 1,
      });
      const turns = crossHistoryListBody.turns as Array<{ runId: string; urlPath: string }>;
      expect(turns[0]).toMatchObject({
        runId: runA.id,
        urlPath: `/?task=${taskA.id}&run=${runA.id}`,
      });

      // /api/mcp/task/history?taskId=<taskA>&runId=<runA> read mode check
      expect(crossHistoryTurnStatus).toBe(200);
      expect(crossHistoryTurnBody.text).toContain("Audit webhook deduplication keys");
      expect(crossHistoryTurnBody.runUrlPath).toBe(`/?task=${taskA.id}&run=${runA.id}`);

      // Mismatched taskId/runId rejected with 401
      expect(mismatchStatus).toBe(401);

      // Unauthenticated call to /api/mcp/tasks rejected with 401
      const unauthRes = await fetch(`${hubUrl}/api/mcp/tasks`);
      expect(unauthRes.status).toBe(401);
    } finally {
      await server.stop();
      await cp.stop();
    }
  });
});
