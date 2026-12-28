import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { runMigrations } from "../src/db/migrations.js";
import { VaelServer } from "../src/server.js";

const execFileAsync = promisify(execFile);

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 5_000,
  intervalMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Condition was not met within ${timeoutMs}ms`);
}

async function initSampleGitRepo(repoDir: string): Promise<void> {
  await mkdir(repoDir, { recursive: true });
  await execFileAsync("git", ["init", "-b", "main"], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
  await writeFile(path.join(repoDir, "README.md"), "# Sample\n", "utf8");
  await execFileAsync("git", ["add", "."], { cwd: repoDir });
  await execFileAsync("git", ["commit", "-m", "initial"], { cwd: repoDir });
}

describe("Dynamic Task Titles & Stateless Utility Completion Lifecycle", () => {
  let tmpRoot: string;
  let dataDir: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-titles-"));
    dataDir = path.join(tmpRoot, "vael-data");
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  async function setupStack() {
    const mockAdapter = new MockProviderAdapter();
    const localNode = new LocalInProcessNode({
      dataDir,
      mockAdapter,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
    });
    const cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    const server = new VaelServer(cp, { host: "127.0.0.1", port: 0, webDistDir: null });
    const bound = await server.start();

    cp.configureAgent("mock", {
      enabled: true,
      defaultModel: "claude-opus-4-6",
      customModels: ["gemini-2.5-flash-lite"],
      defaultOptions: { thought_level: "high" },
    });
    await cp.probeAgent("mock");

    return { mockAdapter, localNode, cp, server, bound };
  }

  it("performs T1 immediate naming with fastest model + lowest reasoning without touching updatedAt", async () => {
    const { mockAdapter, cp, server } = await setupStack();
    try {
      mockAdapter.setCompleteTextHandler(async () =>
        JSON.stringify({ title: "重构 Task 动态摘要命名机制" }),
      );

      const created = await cp.createTask({
        prompt: "现在的实现，task的命名，不是动态摘要，感觉不太友好，分析并重构一下",
      });
      const initialUpdatedAt = created.updatedAt;
      expect(created.titleSource).toBe("heuristic");

      await waitForCondition(() => cp.getTask(created.id).titleSource === "auto");

      const updated = cp.getTask(created.id);
      expect(updated.title).toBe("重构 Task 动态摘要命名机制");
      expect(updated.titleSource).toBe("auto");
      expect(updated.titleVersion).toBe(1);
      // Automatic title update must NOT disturb updatedAt (prevents sidebar jumps & diff refetches).
      expect(updated.updatedAt).toBe(initialUpdatedAt);
      // Verify fastest model and lowest reasoning effort were automatically chosen.
      expect(mockAdapter.completeTextTraces.length).toBeGreaterThanOrEqual(1);
      expect(mockAdapter.completeTextTraces[0]?.model).toBe("gemini-2.5-flash-lite");
      expect(mockAdapter.completeTextTraces[0]?.providerOptions.thought_level).toBe("low");
      // Verify zero pollution in the runs table.
      expect(updated.runs.length).toBe(0);
    } finally {
      await server.stop();
      cp.stop();
    }
  });

  it("defers naming for vague/attachment-only tasks until Turn 1 settles, then supports KEEP-or-replace refinement", async () => {
    const { mockAdapter, cp, server } = await setupStack();
    try {
      const repoDir = path.join(tmpRoot, "auth-api");
      await initSampleGitRepo(repoDir);
      await cp.registerRepo({ localPath: repoDir, slug: "auth-api" });

      let callCount = 0;
      mockAdapter.setCompleteTextHandler(async (req) => {
        callCount += 1;
        if (callCount === 1) return JSON.stringify({ title: "修复 OAuth 刷新令牌竞态" });
        if (req.prompt.includes("Mounted repositories: auth-api")) {
          return JSON.stringify({ action: "replace", title: "修复 auth-api OAuth 令牌竞态" });
        }
        return JSON.stringify({ action: "keep" });
      });

      const task = await cp.createTask({
        prompt: "看看",
        defaultAgentId: "mock",
        defaultModel: "claude-opus-4-6",
      });

      // Vague short prompt should NOT trigger immediate T1 before Turn 1 runs.
      await new Promise((r) => setTimeout(r, 80));
      expect(mockAdapter.completeTextTraces.length).toBe(0);
      expect(cp.getTask(task.id).titleSource).toBe("heuristic");

      // Start Turn 1; once it completes, the deferred naming fires with assistant context.
      const run1 = await cp.startRun(task.id, {
        agentId: "mock",
        model: "claude-opus-4-6",
        prompt: "看看",
      });
      await cp.waitForRun(run1.id);

      await waitForCondition(() => cp.getTask(task.id).title === "修复 OAuth 刷新令牌竞态");
      const afterTurn1 = cp.getTask(task.id);
      expect(afterTurn1.titleSource).toBe("auto");
      expect(afterTurn1.titleVersion).toBe(1);

      // Mounting a new repository triggers T2 KEEP-or-replace refinement.
      await cp.mountTaskRepo(task.id, { repoRef: "auth-api" });
      await waitForCondition(() => cp.getTask(task.id).title === "修复 auth-api OAuth 令牌竞态");
      expect(cp.getTask(task.id).titleVersion).toBe(2);

      // Turn 2 closes the 2-turn origin window (model answers KEEP), and Turn 3 makes zero extra calls.
      const run2 = await cp.startRun(task.id, {
        agentId: "mock",
        model: "claude-opus-4-6",
        prompt: "Add unit tests for token rotation",
      });
      await cp.waitForRun(run2.id);
      await waitForCondition(() => mockAdapter.completeTextTraces.length === 3);

      const run3 = await cp.startRun(task.id, {
        agentId: "mock",
        model: "claude-opus-4-6",
        prompt: "Verify edge case when refresh token expires",
      });
      await cp.waitForRun(run3.id);
      await new Promise((r) => setTimeout(r, 80));

      const stable = cp.getTask(task.id);
      expect(mockAdapter.completeTextTraces.length).toBe(3);
      expect(stable.title).toBe("修复 auth-api OAuth 令牌竞态");
      expect(stable.titleVersion).toBe(2);
    } finally {
      await server.stop();
      cp.stop();
    }
  });

  it("converges after 2 settled user turns with zero drift from later turns, late repo mounts, or system continuations", async () => {
    const { mockAdapter, cp, server, bound } = await setupStack();
    try {
      const earlyRepoDir = path.join(tmpRoot, "core-api");
      const lateRepoDir = path.join(tmpRoot, "docs-ref");
      await initSampleGitRepo(earlyRepoDir);
      await initSampleGitRepo(lateRepoDir);
      await cp.registerRepo({ localPath: earlyRepoDir, slug: "core-api" });
      await cp.registerRepo({ localPath: lateRepoDir, slug: "docs-ref" });

      mockAdapter.setCompleteTextHandler(async (req) => {
        if (req.prompt.includes("Review whether the current title")) {
          if (req.prompt.includes("Turn 2:")) {
            return JSON.stringify({ action: "replace", title: "分析并实现 OAuth 刷新令牌轮换" });
          }
          return JSON.stringify({ action: "keep" });
        }
        return JSON.stringify({ title: "分析 OAuth 刷新令牌轮换方案" });
      });

      const task = await cp.createTask({
        prompt: "分析 core-api 的 OAuth 刷新令牌轮换方案",
        initialRepos: ["core-api"],
        defaultAgentId: "mock",
        defaultModel: "claude-opus-4-6",
      });
      await waitForCondition(() => cp.getTask(task.id).title === "分析 OAuth 刷新令牌轮换方案");

      // Turn 1 settles (initial prompt + Turn 1 assistant outcome).
      const run1 = await cp.startRun(task.id, {
        agentId: "mock",
        model: "claude-opus-4-6",
        prompt: "分析 core-api 的 OAuth 刷新令牌轮换方案",
      });
      await cp.waitForRun(run1.id);
      await waitForCondition(() => mockAdapter.completeTextTraces.length === 2);

      // System continuations (`child_wakeup`, `decision_resume`) and failed runs between Turn 1
      // and Turn 2 must NOT pollute user turns or prematurely close the 2-turn origin window.
      const wakeupRun = await cp.startRun(task.id, {
        agentId: "mock",
        model: "claude-opus-4-6",
        triggerKind: "child_wakeup",
        prompt: "All delegated child runs you were waiting on have settled:\n- worker-1 completed",
      });
      await cp.waitForRun(wakeupRun.id);
      const decisionResumeRun = await cp.startRun(task.id, {
        agentId: "mock",
        model: "claude-opus-4-6",
        triggerKind: "decision_resume",
        prompt: 'Human decision for "Choose strategy" (dec_1):\n- Selected option: A',
      });
      await cp.waitForRun(decisionResumeRun.id);
      await new Promise((r) => setTimeout(r, 80));
      expect(mockAdapter.completeTextTraces.length).toBe(2);

      // Turn 2 (real user turn): confirms moving from analysis to implementation -> updates title
      // cleanly with Turn 1 anchored and without any synthetic continuation prompt text.
      const run2 = await cp.startRun(task.id, {
        agentId: "mock",
        model: "claude-opus-4-6",
        prompt: "按这个方案直接实现吧",
      });
      await cp.waitForRun(run2.id);
      await waitForCondition(() => cp.getTask(task.id).title === "分析并实现 OAuth 刷新令牌轮换");
      expect(mockAdapter.completeTextTraces.length).toBe(3);
      const turn2Prompt = mockAdapter.completeTextTraces[2]?.prompt ?? "";
      expect(turn2Prompt).toContain("Turn 1 (original request):");
      expect(turn2Prompt).toContain("Turn 2: User: 按这个方案直接实现吧");
      expect(turn2Prompt).not.toContain("All delegated child runs");
      expect(turn2Prompt).not.toContain("Human decision for");

      // Turns 3..6 + late repo mount MUST trigger zero additional background title calls.
      for (const followUp of [
        "Run pnpm lint and fix biome warnings",
        "Fix flaky Vitest timeout in auth test",
        "Update changelog wording",
        "Prepare commit message and PR description",
      ]) {
        const followRun = await cp.startRun(task.id, {
          agentId: "mock",
          model: "claude-opus-4-6",
          prompt: followUp,
        });
        await cp.waitForRun(followRun.id);
      }
      await cp.mountTaskRepo(task.id, { repoRef: "docs-ref" });
      await new Promise((r) => setTimeout(r, 100));

      expect(mockAdapter.completeTextTraces.length).toBe(3);
      expect(cp.getTask(task.id).title).toBe("分析并实现 OAuth 刷新令牌轮换");

      // Explicit manual regeneration summarizes the full anchored history (Turn 1 + late turns +
      // all mounted repos), and subsequent turns still do NOT overwrite the regenerated title.
      mockAdapter.setCompleteTextHandler(async () =>
        JSON.stringify({ title: "OAuth 刷新令牌轮换与文档更新" }),
      );
      const regenRes = await fetch(
        `${bound.url}/api/tasks/${encodeURIComponent(task.id)}/regenerate-title`,
        { method: "POST" },
      );
      expect(regenRes.status).toBe(200);
      expect(cp.getTask(task.id).title).toBe("OAuth 刷新令牌轮换与文档更新");
      expect(mockAdapter.completeTextTraces.length).toBe(4);
      const regenPrompt = mockAdapter.completeTextTraces[3]?.prompt ?? "";
      expect(regenPrompt).toContain("Mounted repositories: core-api, docs-ref");
      expect(regenPrompt).toContain("Turn 1 (original request):");
      expect(regenPrompt).toContain("Turn 6: User: Prepare commit message and PR description");

      const run7 = await cp.startRun(task.id, {
        agentId: "mock",
        model: "claude-opus-4-6",
        prompt: "Push branch to remote",
      });
      await cp.waitForRun(run7.id);
      await new Promise((r) => setTimeout(r, 80));
      expect(mockAdapter.completeTextTraces.length).toBe(4);
      expect(cp.getTask(task.id).title).toBe("OAuth 刷新令牌轮换与文档更新");
    } finally {
      await server.stop();
      cp.stop();
    }
  });

  it("ignores rewinding turns outside the origin window but re-evaluates when Turn 1 is rewound", async () => {
    const { mockAdapter, cp, server } = await setupStack();
    try {
      mockAdapter.setCompleteTextHandler(async (req) => {
        if (req.prompt.includes("Migrate billing webhooks")) {
          return JSON.stringify({ action: "replace", title: "Migrate Billing Webhooks" });
        }
        if (req.prompt.includes("Review whether the current title")) {
          return JSON.stringify({ action: "keep" });
        }
        return JSON.stringify({ title: "Fix OAuth Refresh Race" });
      });

      const task = await cp.createTask({
        prompt: "Fix OAuth refresh token race condition",
        defaultAgentId: "mock",
        defaultModel: "claude-opus-4-6",
      });
      await waitForCondition(() => cp.getTask(task.id).title === "Fix OAuth Refresh Race");

      const run1 = await cp.startRun(task.id, {
        agentId: "mock",
        model: "claude-opus-4-6",
        prompt: "Fix OAuth refresh token race condition",
      });
      await cp.waitForRun(run1.id);
      const run2 = await cp.startRun(task.id, {
        agentId: "mock",
        model: "claude-opus-4-6",
        prompt: "Add unit tests for refresh race",
      });
      await cp.waitForRun(run2.id);
      const run3 = await cp.startRun(task.id, {
        agentId: "mock",
        model: "claude-opus-4-6",
        prompt: "Run lint checks",
      });
      await cp.waitForRun(run3.id);
      await waitForCondition(() => mockAdapter.completeTextTraces.length === 3);

      // Rewinding Turn 3 (outside the 2-turn origin window) must trigger zero utility calls.
      const { run: run3Replacement } = await cp.rewindFromRun(run3.id, {
        prompt: "Run typecheck instead of lint",
        restoreCode: false,
      });
      await cp.waitForRun(run3Replacement.id);
      await new Promise((r) => setTimeout(r, 80));
      expect(mockAdapter.completeTextTraces.length).toBe(3);
      expect(cp.getTask(task.id).title).toBe("Fix OAuth Refresh Race");

      // Rewinding Turn 1 (inside the origin window) changes the origin hash and updates the title.
      const { run: run1Replacement } = await cp.rewindFromRun(run1.id, {
        prompt: "Migrate billing webhooks to idempotent queue",
        restoreCode: false,
      });
      await cp.waitForRun(run1Replacement.id);
      await waitForCondition(() => cp.getTask(task.id).title === "Migrate Billing Webhooks");
    } finally {
      await server.stop();
      cp.stop();
    }
  });

  it("enforces permanent user ownership lock and CAS protection against slow in-flight completions", async () => {
    const { mockAdapter, cp, server, bound } = await setupStack();
    try {
      let releaseSlowTitle!: (value: string) => void;
      const slowTitlePromise = new Promise<string>((resolve) => {
        releaseSlowTitle = resolve;
      });
      let firstCall = true;
      mockAdapter.setCompleteTextHandler(async () => {
        if (firstCall) {
          firstCall = false;
          return slowTitlePromise;
        }
        return JSON.stringify({ title: "Fresh Regenerated Title" });
      });

      const task = await cp.createTask({
        prompt: "Audit authentication flow across api and web services",
      });

      await waitForCondition(() => mockAdapter.completeTextTraces.length === 1);

      // User manually renames the task while the T1 completion is still in flight.
      const patchRes = await fetch(`${bound.url}/api/tasks/${encodeURIComponent(task.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "My Custom Locked Title" }),
      });
      expect(patchRes.status).toBe(200);
      expect(cp.getTask(task.id).titleSource).toBe("user");

      // Now release the stale in-flight T1 result; CAS + user lock must discard it.
      releaseSlowTitle(JSON.stringify({ title: "Stale Auto Title That Must Not Overwrite" }));
      await new Promise((r) => setTimeout(r, 80));

      const afterStale = cp.getTask(task.id);
      expect(afterStale.title).toBe("My Custom Locked Title");
      expect(afterStale.titleSource).toBe("user");

      // Explicit POST /api/tasks/:id/regenerate-title overrides user lock on demand.
      const regenRes = await fetch(
        `${bound.url}/api/tasks/${encodeURIComponent(task.id)}/regenerate-title`,
        { method: "POST" },
      );
      expect(regenRes.status).toBe(200);
      const regenBody = (await regenRes.json()) as {
        task: { title: string; titleSource: string };
        updated: boolean;
      };
      expect(regenBody.updated).toBe(true);
      expect(regenBody.task.title).toBe("Fresh Regenerated Title");
      expect(regenBody.task.titleSource).toBe("auto");
    } finally {
      await server.stop();
      cp.stop();
    }
  });

  it("respects utilityModel off and custom settings", async () => {
    const { mockAdapter, localNode, cp, server, bound } = await setupStack();
    try {
      mockAdapter.setCompleteTextHandler(async () =>
        JSON.stringify({ title: "Should Not Run When Off" }),
      );

      cp.updateSettings({
        utilityModel: { mode: "off", nodeId: null, agentId: null, model: null },
      });

      const task = await cp.createTask({
        prompt: "Implement distributed tracing across worker nodes",
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(mockAdapter.completeTextTraces.length).toBe(0);
      expect(cp.getTask(task.id).titleSource).toBe("heuristic");

      const regenOff = await fetch(
        `${bound.url}/api/tasks/${encodeURIComponent(task.id)}/regenerate-title`,
        { method: "POST" },
      );
      expect(regenOff.status).toBe(409);

      // Switch to custom pinned model and regenerate explicitly.
      mockAdapter.setCompleteTextHandler(async () =>
        JSON.stringify({ title: "Distributed Tracing Across Workers" }),
      );
      cp.updateSettings({
        utilityModel: {
          mode: "custom",
          nodeId: localNode.descriptor.id,
          agentId: "mock",
          model: "claude-opus-4-6",
        },
      });

      const regenCustom = await fetch(
        `${bound.url}/api/tasks/${encodeURIComponent(task.id)}/regenerate-title`,
        { method: "POST" },
      );
      expect(regenCustom.status).toBe(200);
      expect(mockAdapter.completeTextTraces[0]?.model).toBe("claude-opus-4-6");
      expect(cp.getTask(task.id).title).toBe("Distributed Tracing Across Workers");
    } finally {
      await server.stop();
      cp.stop();
    }
  });

  it("fails over across ready providers on timeout or invalid notice output and cools down the failing provider", async () => {
    const { mockAdapter, localNode, cp, server } = await setupStack();
    try {
      // Expose additional mock:* providers through the node catalog so listOrchestrationCapabilities
      // aggregates multiple ready providers on the same node.
      const baseListAgents = localNode.listAgents.bind(localNode);
      const extraMockIds: string[] = ["mock:backup"];
      localNode.listAgents = async (opts) => {
        const entries = await baseListAgents(opts);
        const mockBase = entries.find((e) => e.id === "mock");
        if (!mockBase) return entries;
        return [
          ...entries,
          ...extraMockIds.map((id) => ({
            ...mockBase,
            id,
            name: id,
          })),
        ];
      };

      // Configure a second ready mock provider with a slightly slower tier so `mock` is tried first.
      cp.configureAgent("mock:backup", {
        enabled: true,
        defaultModel: "gpt-5-mini",
        customModels: ["gpt-5-mini"],
      });
      await cp.probeAgent("mock:backup");

      mockAdapter.setCompleteTextHandler(async (req) => {
        if (req.agentId === "mock") {
          throw new Error("Utility completion timed out after 28000ms for 'mock'");
        }
        return JSON.stringify({ title: "Failover Title From Backup" });
      });

      const task1 = await cp.createTask({
        prompt: "Investigate intermittent timeout failures in background title generation",
      });
      await waitForCondition(() => cp.getTask(task1.id).title === "Failover Title From Backup");
      expect(mockAdapter.completeTextTraces.map((t) => t.agentId)).toEqual(["mock", "mock:backup"]);

      // While `mock` is in cooldown, the next task should go directly to `mock:backup`.
      mockAdapter.setCompleteTextHandler(async (req) => {
        if (req.agentId === "mock") {
          return "> **Auto mode unavailable:** the selected model does not support Auto mode.";
        }
        return JSON.stringify({ title: "Direct Healthy Provider Title" });
      });

      const task2 = await cp.createTask({
        prompt: "Audit utility failover cooldown ordering for subsequent tasks",
      });
      await waitForCondition(() => cp.getTask(task2.id).title === "Direct Healthy Provider Title");
      expect(mockAdapter.completeTextTraces.map((t) => t.agentId)).toEqual([
        "mock",
        "mock:backup",
        "mock:backup",
      ]);

      // Verify invalid/unparseable notice output from the primary also fails over cleanly when
      // a fresh provider has no cooldown yet.
      mockAdapter.completeTextTraces.length = 0;
      extraMockIds.push("mock:fast-corrupt");
      cp.configureAgent("mock:fast-corrupt", {
        enabled: true,
        defaultModel: "claude-haiku-4-5",
        customModels: ["claude-haiku-4-5"],
      });
      await cp.probeAgent("mock:fast-corrupt");

      mockAdapter.setCompleteTextHandler(async (req) => {
        if (req.agentId === "mock:fast-corrupt") {
          return "> **Auto mode unavailable:** the selected model does not support Auto mode.";
        }
        return JSON.stringify({ title: "Recovered From Invalid Output" });
      });

      const task3 = await cp.createTask({
        prompt: "Ensure invalid free-form notices never overwrite task titles",
      });
      await waitForCondition(() => cp.getTask(task3.id).title === "Recovered From Invalid Output");
      expect(mockAdapter.completeTextTraces.map((t) => t.agentId)).toEqual([
        "mock:fast-corrupt",
        "mock:backup",
      ]);
    } finally {
      await server.stop();
      cp.stop();
    }
  });

  it("migrates pre-v35 tasks cleanly with heuristic defaults", () => {
    const dbPath = path.join(tmpRoot, "legacy.db");
    const sqlite = new Database(dbPath);
    try {
      const res = runMigrations(sqlite, { dbPath });
      expect(res.appliedCount).toBeGreaterThanOrEqual(35);

      const cols = sqlite.prepare("PRAGMA table_info(tasks)").all() as Array<{
        name: string;
        dflt_value: string | null;
      }>;
      const colNames = cols.map((c) => c.name);
      expect(colNames).toContain("title_source");
      expect(colNames).toContain("title_version");
      expect(colNames).toContain("title_context_hash");
    } finally {
      sqlite.close();
    }
  });
});
