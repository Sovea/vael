import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { buildAcpChildEnv, LocalInProcessNode } from "@vael/node";
import { BRAND } from "@vael/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { runs } from "../src/db/schema.js";
import {
  isLoopbackBindHost,
  readDaemonPidFile,
  removeDaemonPidFile,
  resolveDaemonAuthToken,
  writeDaemonPidFile,
} from "../src/runtime-security.js";
import { VaelServer } from "../src/server.js";

const execFileAsync = promisify(execFile);

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Vael Test",
      GIT_AUTHOR_EMAIL: "test@vael.local",
      GIT_COMMITTER_NAME: "Vael Test",
      GIT_COMMITTER_EMAIL: "test@vael.local",
    },
  });
  return stdout.trim();
}

describe("Vael P1 Polish (Startup Orphan Recovery, Retry, Repo CRUD & Remote Bind Security)", () => {
  let tmpRoot: string;
  let dataDir: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-p1-"));
    dataDir = path.join(tmpRoot, "vael-data");
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("recovers orphaned running runs on daemon restart and retries them cleanly via REST API", async () => {
    // 1) Start initial control plane, create a task + run, then simulate an abrupt crash by forcing status='running'
    const cp1 = new VaelControlPlane({
      dataDir,
      localNode: new LocalInProcessNode({
        dataDir,
        registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
        enableMockAgent: true,
      }),
      outboxPollIntervalMs: 60_000,
    });
    await cp1.start();

    const task = await cp1.createTask({ title: "Interrupted task recovery" });
    const run1 = await cp1.startRun(task.id, {
      agentId: "mock",
      model: "default",
      cwdScope: ".",
      prompt: "Execute work before simulated crash",
      providerOptions: {},
      reuseSession: true,
    });
    await cp1.waitForRun(run1.id);

    // Simulate daemon dying while run1 was still running
    cp1.db
      .update(runs)
      .set({ status: "running", endedAt: null, errorMessage: null })
      .where(eq(runs.id, run1.id))
      .run();
    cp1.stop();

    // 2) Restart control plane on the exact same SQLite database
    const cp2 = new VaelControlPlane({
      dataDir,
      localNode: new LocalInProcessNode({
        dataDir,
        registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
        enableMockAgent: true,
      }),
      outboxPollIntervalMs: 60_000,
    });
    await cp2.start();
    const server = new VaelServer(cp2, { host: "127.0.0.1", port: 0, webDistDir: null });
    const listening = await server.start();

    try {
      const recoveredRun = cp2.getRun(run1.id);
      expect(recoveredRun.status).toBe("failed");
      expect(recoveredRun.errorMessage).toContain("daemon restart");

      const recoveredTask = cp2.getTask(task.id);
      expect(recoveredTask.status).toBe("failed");

      // 3) Retry via POST /api/runs/:runId/retry
      const retryRes = await fetch(`${listening.url}/api/runs/${run1.id}/retry`, {
        method: "POST",
      });
      expect(retryRes.status).toBe(201);
      const retryJson = (await retryRes.json()) as { run: { id: string } };
      await cp2.waitForRun(retryJson.run.id);

      const retried = cp2.getRun(retryJson.run.id);
      expect(retried.status).toBe("completed");
      expect(retried.prompt).toBe("Execute work before simulated crash");
      expect(cp2.getTask(task.id).status).toBe("active");
    } finally {
      await server.stop();
      cp2.stop();
    }
  });

  it("supports repo PATCH/DELETE with active-mount protection", async () => {
    const repoDir = path.join(tmpRoot, "sample-repo");
    await mkdir(repoDir, { recursive: true });
    await git(["init", "-b", "main"], repoDir);
    await writeFile(path.join(repoDir, "index.ts"), "export const x = 1;\n");
    await git(["add", "index.ts"], repoDir);
    await git(["commit", "-m", "init"], repoDir);

    const cp = new VaelControlPlane({
      dataDir,
      localNode: new LocalInProcessNode({
        dataDir,
        registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
      }),
      outboxPollIntervalMs: 60_000,
    });
    await cp.start();
    const server = new VaelServer(cp, { host: "127.0.0.1", port: 0, webDistDir: null });
    const listening = await server.start();

    try {
      const repo = cp.registerRepo({ localPath: repoDir, slug: "sample-repo" });

      // Update defaultBranch, envCopyPatterns & summary via PATCH
      const patchRes = await fetch(`${listening.url}/api/repos/${repo.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          defaultBranch: "develop",
          envCopyPatterns: [".env.local", ".env.test"],
          summary: "Core sample service",
        }),
      });
      expect(patchRes.status).toBe(200);
      const patched = (await patchRes.json()) as {
        repo: { defaultBranch: string; envCopyPatterns: string[]; summary: string };
      };
      expect(patched.repo.defaultBranch).toBe("develop");
      expect(patched.repo.envCopyPatterns).toEqual([".env.local", ".env.test"]);
      expect(patched.repo.summary).toBe("Core sample service");

      // Revert defaultBranch to main so mounting succeeds
      cp.updateRepo(repo.id, { defaultBranch: "main" });

      const task = await cp.createTask({ title: "Mount guard test" });
      await cp.mountTaskRepo(task.id, { repoRef: repo.id });

      // Deleting a mounted repo returns 409 CONFLICT
      const blockedDel = await fetch(`${listening.url}/api/repos/${repo.id}`, {
        method: "DELETE",
      });
      expect(blockedDel.status).toBe(409);

      // Unmount via REST API, then DELETE succeeds
      const unmountRes = await fetch(`${listening.url}/api/tasks/${task.id}/mounts/sample-repo`, {
        method: "DELETE",
      });
      expect(unmountRes.status).toBe(200);

      const okDel = await fetch(`${listening.url}/api/repos/${repo.id}`, {
        method: "DELETE",
      });
      expect(okDel.status).toBe(200);
      expect(cp.listRepos()).toHaveLength(0);
    } finally {
      await server.stop();
      cp.stop();
    }
  });

  it("auto-generates and persists a 0600 auth token on non-loopback binds and manages PID files", async () => {
    expect(isLoopbackBindHost("127.0.0.1")).toBe(true);
    expect(isLoopbackBindHost("localhost")).toBe(true);
    expect(isLoopbackBindHost("::1")).toBe(true);
    expect(isLoopbackBindHost("0.0.0.0")).toBe(false);
    expect(isLoopbackBindHost("100.64.0.12")).toBe(false);

    // Loopback bind does not require an auto-generated token
    const localAuth = await resolveDaemonAuthToken({ host: "127.0.0.1", dataDir });
    expect(localAuth.source).toBe("none");
    expect(localAuth.token).toBeUndefined();

    // Non-loopback bind generates and persists a 0600 token file
    const firstRemote = await resolveDaemonAuthToken({ host: "0.0.0.0", dataDir });
    expect(firstRemote.source).toBe("generated");
    expect(firstRemote.token).toMatch(
      new RegExp(`^${BRAND.tokenPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[0-9a-f]{48}$`),
    );
    expect(firstRemote.tokenFilePath).toBeTruthy();

    const fileStat = await stat(firstRemote.tokenFilePath ?? "");
    if (process.platform !== "win32") {
      expect(fileStat.mode & 0o077).toBe(0);
    }

    // Subsequent remote start reuses the exact persisted token
    const secondRemote = await resolveDaemonAuthToken({ host: "0.0.0.0", dataDir });
    expect(secondRemote.source).toBe("persisted");
    expect(secondRemote.token).toBe(firstRemote.token);

    // Explicit opt-out or explicit token still work cleanly
    const explicit = await resolveDaemonAuthToken({
      host: "0.0.0.0",
      dataDir,
      explicitToken: "custom_secret",
    });
    expect(explicit.source).toBe("explicit");
    expect(explicit.token).toBe("custom_secret");

    const optOut = await resolveDaemonAuthToken({
      host: "0.0.0.0",
      dataDir,
      allowInsecureNoAuth: true,
    });
    expect(optOut.source).toBe("none");
    expect(optOut.token).toBeUndefined();

    // PID file round-trip
    await writeDaemonPidFile(dataDir, {
      pid: process.pid,
      host: "127.0.0.1",
      port: 7420,
      url: "http://127.0.0.1:7420",
      startedAt: Date.now(),
    });
    const readBack = await readDaemonPidFile(dataDir);
    expect(readBack?.pid).toBe(process.pid);
    await removeDaemonPidFile(dataDir, process.pid);
    expect(await readDaemonPidFile(dataDir)).toBeNull();
  });

  it("supports summary task listing, runLimit detail window with runIndex, and cursor run pagination", async () => {
    const cp = new VaelControlPlane({ dataDir, enableMockAgent: true });
    const server = new VaelServer(cp, { host: "127.0.0.1", port: 0 });
    const listening = await server.start();
    try {
      const task = await cp.createTask({ title: "Paginated session" });
      const createdRunIds: string[] = [];
      for (let i = 1; i <= 5; i += 1) {
        const run = await cp.startRun(task.id, {
          prompt: `Turn ${i} prompt`,
          agentId: "mock",
          model: "default",
          cwdScope: ".",
        });
        createdRunIds.push(run.id);
        await new Promise<void>((resolve) => {
          const check = () => {
            const cur = cp.getRun(run.id);
            if (cur.status === "completed" || cur.status === "failed") {
              resolve();
            } else {
              setTimeout(check, 20);
            }
          };
          check();
        });
      }

      // 1. Summary list strips transcripts and keeps payload lightweight
      const summaryRes = await fetch(`${listening.url}/api/tasks?summary=true`);
      expect(summaryRes.status).toBe(200);
      const summaryBody = (await summaryRes.json()) as {
        tasks: Array<{
          id: string;
          runs: Array<{ id: string; transcript?: unknown }>;
          totalRuns?: number;
          hasMoreRuns?: boolean;
        }>;
      };
      const summaryTask = summaryBody.tasks.find((t) => t.id === task.id);
      expect(summaryTask?.totalRuns).toBe(5);
      expect(summaryTask?.hasMoreRuns).toBe(true);
      expect(summaryTask?.runs.length).toBe(1);
      expect(summaryTask?.runs[0]?.transcript).toBeNull();

      // 2. Detail with runLimit=2 returns latest 2 full runs + complete 5-entry runIndex
      const detailRes = await fetch(`${listening.url}/api/tasks/${task.id}?runLimit=2`);
      expect(detailRes.status).toBe(200);
      const detailBody = (await detailRes.json()) as {
        task: {
          runs: Array<{ id: string }>;
          totalRuns?: number;
          hasMoreRuns?: boolean;
          runIndex?: Array<{ id: string; promptPreview: string }>;
        };
      };
      expect(detailBody.task.totalRuns).toBe(5);
      expect(detailBody.task.hasMoreRuns).toBe(true);
      expect(detailBody.task.runs.map((r) => r.id)).toEqual(createdRunIds.slice(3, 5));
      expect(detailBody.task.runIndex?.map((r) => r.id)).toEqual(createdRunIds);
      expect(detailBody.task.runIndex?.[0]?.promptPreview).toContain("Turn 1 prompt");

      // 3. Cursor pagination loads earlier page before run #4
      const oldestLoadedId = createdRunIds[3] ?? "";
      const pageRes = await fetch(
        `${listening.url}/api/tasks/${task.id}/runs?beforeRunId=${encodeURIComponent(oldestLoadedId)}&limit=2`,
      );
      expect(pageRes.status).toBe(200);
      const pageBody = (await pageRes.json()) as {
        runs: Array<{ id: string }>;
        hasMore: boolean;
        totalRuns: number;
      };
      expect(pageBody.runs.map((r) => r.id)).toEqual(createdRunIds.slice(1, 3));
      expect(pageBody.hasMore).toBe(true);
      expect(pageBody.totalRuns).toBe(5);

      // 4. Direct jump via upToRunId fetches all the way back to run #1 in one call
      const firstRunId = createdRunIds[0] ?? "";
      const jumpRes = await fetch(
        `${listening.url}/api/tasks/${task.id}/runs?beforeRunId=${encodeURIComponent(oldestLoadedId)}&upToRunId=${encodeURIComponent(firstRunId)}&limit=1`,
      );
      expect(jumpRes.status).toBe(200);
      const jumpBody = (await jumpRes.json()) as {
        runs: Array<{ id: string }>;
        hasMore: boolean;
      };
      expect(jumpBody.runs.map((r) => r.id)).toEqual(createdRunIds.slice(0, 3));
      expect(jumpBody.hasMore).toBe(false);
    } finally {
      await server.stop();
      cp.stop();
    }
  });

  it("excludes mock agent in production mode, rejects unconfigured runs, and marks unknown outbox commands dead", async () => {
    const cp = new VaelControlPlane({
      dataDir,
      localNode: new LocalInProcessNode({
        dataDir,
        registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
      }),
      outboxPollIntervalMs: 60_000,
    });
    await cp.start();
    try {
      const agents = await cp.listAgents();
      expect(agents.some((a) => a.id === "mock")).toBe(false);

      const task = await cp.createTask({ title: "No agent configured" });
      await expect(
        cp.startRun(task.id, {
          prompt: "Should fail without a configured provider",
          cwdScope: ".",
          providerOptions: {},
          reuseSession: true,
        }),
      ).rejects.toThrow(/No agent configured/i);

      // Enqueue an unsupported outbox command and verify flushOutbox marks it dead instead of silently ACKing
      const now = Date.now();
      cp.sqlite
        .prepare(
          `INSERT INTO outbox_commands (id, node_id, task_id, run_id, dispatch_id, command_type, payload_json, status, attempts, next_retry_at, last_error, created_at, updated_at)
           VALUES (?, ?, ?, NULL, NULL, ?, '{}', 'pending', 0, ?, NULL, ?, ?)`,
        )
        .run("obx_unsupported", cp.localNodeId, task.id, "mount_repo", now - 1000, now, now);

      const acked = await cp.flushOutbox();
      expect(acked).toBe(0);
      const row = cp.sqlite
        .prepare("SELECT status, last_error FROM outbox_commands WHERE id = ?")
        .get("obx_unsupported") as { status: string; last_error: string | null };
      expect(row.status).toBe("dead");
      expect(row.last_error).toContain("Unsupported outbox command type");
    } finally {
      cp.stop();
    }
  });

  it("links retried runs via retriedFromRunId and strips nested harness env without losing user GEMINI_HOME", async () => {
    const cp = new VaelControlPlane({ dataDir, enableMockAgent: true });
    try {
      const task = await cp.createTask({ title: "Retry chain check" });
      const first = await cp.startRun(task.id, {
        prompt: "Initial attempt",
        agentId: "mock",
        model: "default",
        cwdScope: ".",
        providerOptions: {},
        reuseSession: true,
      });
      await new Promise<void>((resolve) => {
        const check = () => {
          const cur = cp.getRun(first.id);
          if (cur.status === "completed" || cur.status === "failed") resolve();
          else setTimeout(check, 20);
        };
        check();
      });

      const second = await cp.retryRun(first.id);
      expect(second.retriedFromRunId).toBe(first.id);
      await new Promise<void>((resolve) => {
        const check = () => {
          const cur = cp.getRun(second.id);
          if (cur.status === "completed" || cur.status === "failed") resolve();
          else setTimeout(check, 20);
        };
        check();
      });

      const third = await cp.retryRun(second.id);
      expect(third.retriedFromRunId).toBe(second.id);

      const detail = cp.getTask(task.id, { includeRunIndex: true });
      const idxMap = new Map((detail.runIndex ?? []).map((item) => [item.id, item]));
      expect(idxMap.get(first.id)?.retriedFromRunId).toBeNull();
      expect(idxMap.get(second.id)?.retriedFromRunId).toBe(first.id);
      expect(idxMap.get(third.id)?.retriedFromRunId).toBe(second.id);
    } finally {
      cp.stop();
    }

    // Verify buildAcpChildEnv strips harness-redirected GEMINI_HOME + session keys, but keeps user GEMINI_HOME
    const prevEnv = {
      ANTIGRAVITY_AGENT: process.env.ANTIGRAVITY_AGENT,
      ANTIGRAVITY_APP_DATA_DIR: process.env.ANTIGRAVITY_APP_DATA_DIR,
      GEMINI_HOME: process.env.GEMINI_HOME,
      T3CODE_HOME: process.env.T3CODE_HOME,
    };
    try {
      process.env.ANTIGRAVITY_AGENT = "1";
      process.env.T3CODE_HOME = "/tmp/fake-t3";
      process.env.GEMINI_HOME = "/tmp/fake-t3/userdata/providers/antigravity/abc";
      process.env.ANTIGRAVITY_APP_DATA_DIR =
        "/tmp/fake-t3/userdata/providers/antigravity/abc/antigravity-acp";
      const stripped = buildAcpChildEnv();
      expect(stripped.ANTIGRAVITY_AGENT).toBeUndefined();
      expect(stripped.ANTIGRAVITY_APP_DATA_DIR).toBeUndefined();
      expect(stripped.GEMINI_HOME).toBeUndefined();

      process.env.GEMINI_HOME = "/custom/user/gemini-home";
      delete process.env.ANTIGRAVITY_APP_DATA_DIR;
      const preserved = buildAcpChildEnv();
      expect(preserved.GEMINI_HOME).toBe("/custom/user/gemini-home");
    } finally {
      for (const [key, val] of Object.entries(prevEnv)) {
        if (val === undefined) delete process.env[key];
        else process.env[key] = val;
      }
    }
  });
});
