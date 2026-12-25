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
      mockAdapter.setCompleteTextHandler(async () => "重构 Task 动态摘要命名机制");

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
        if (callCount === 1) return "修复 OAuth 刷新令牌竞态";
        if (req.prompt.includes("Mounted repositories: auth-api")) {
          return "修复 auth-api OAuth 令牌竞态";
        }
        return "KEEP";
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

      // Two more turns where model answers KEEP must keep title & titleVersion stable.
      const run2 = await cp.startRun(task.id, {
        agentId: "mock",
        model: "claude-opus-4-6",
        prompt: "Add unit tests for token rotation",
      });
      await cp.waitForRun(run2.id);
      const run3 = await cp.startRun(task.id, {
        agentId: "mock",
        model: "claude-opus-4-6",
        prompt: "Verify edge case when refresh token expires",
      });
      await cp.waitForRun(run3.id);

      await waitForCondition(() => mockAdapter.completeTextTraces.length >= 3);
      await new Promise((r) => setTimeout(r, 50));
      const stable = cp.getTask(task.id);
      expect(stable.title).toBe("修复 auth-api OAuth 令牌竞态");
      expect(stable.titleVersion).toBe(2);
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
        return "Fresh Regenerated Title";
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
      releaseSlowTitle("Stale Auto Title That Must Not Overwrite");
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
      mockAdapter.setCompleteTextHandler(async () => "Should Not Run When Off");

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
      mockAdapter.setCompleteTextHandler(async () => "Distributed Tracing Across Workers");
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
