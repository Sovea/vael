import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  execGit,
  isProcessGroupAlive,
  LocalInProcessNode,
  listWorktrees,
  spawnDetachedProcess,
} from "@vael/node";
import { isVaelError, type VaelEvent } from "@vael/shared";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { VaelControlPlane } from "../src/control-plane.js";
import { runs, tasks } from "../src/db/schema.js";
import { VaelServer } from "../src/server.js";

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function initTempGitRepo(dir: string, files: Record<string, string>): Promise<void> {
  await mkdir(dir, { recursive: true });
  await execGit(["init", "-b", "main"], dir);
  await execGit(["config", "user.email", "test@vael.dev"], dir);
  await execGit(["config", "user.name", "Vael Test"], dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }
  await execGit(["add", "."], dir);
  await execGit(["commit", "-m", "initial commit"], dir);
}

describe("Vael M0 End-to-End Integration", () => {
  let tmpRoot: string;
  let dataDir: string;
  let reposRoot: string;
  let cp: VaelControlPlane;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-m0-"));
    dataDir = path.join(tmpRoot, "vael-data");
    reposRoot = path.join(tmpRoot, "dev");
    await mkdir(reposRoot, { recursive: true });

    cp = new VaelControlPlane({
      dataDir,
      outboxPollIntervalMs: 60_000,
    });
    await cp.start();
  });

  afterEach(async () => {
    await cp.stopAsync();
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("supports repo-less task creation, port isolation, and clientRequestId idempotency", async () => {
    const t1 = await cp.createTask({
      title: "Explore cross-repo auth",
      specMd: "# Spec\nDesign refresh tokens",
      clientRequestId: "req-abc-1",
    });
    const t1Dup = await cp.createTask({
      title: "Explore cross-repo auth",
      specMd: "# Spec\nDesign refresh tokens",
      clientRequestId: "req-abc-1",
    });
    expect(t1Dup.id).toBe(t1.id);

    const t2 = await cp.createTask({
      title: "Second parallel task",
      specMd: "Independent work",
    });

    expect(t1.mounts).toHaveLength(0);
    expect(t1.portLeases).toHaveLength(1);
    expect(t2.portLeases).toHaveLength(1);
    expect(t1.portLeases[0]?.slotId).toBe(1);
    expect(t1.portLeases[0]?.portBase).toBe(10100);
    expect(t2.portLeases[0]?.slotId).toBe(2);
    expect(t2.portLeases[0]?.portBase).toBe(10200);

    const envFile = await readFile(path.join(dataDir, "tasks", t1.id, ".env.task"), "utf8");
    expect(envFile).toContain("VAEL_SLOT_ID=1");
    expect(envFile).toContain("PORT=10100");
    expect(await exists(path.join(dataDir, "tasks", t1.id, "workspace", "repos"))).toBe(true);
  });

  it("scans local repos, copies .env.local, and safely mounts same repo concurrently via per-repo mutex", async () => {
    const webDir = path.join(reposRoot, "web-app");
    const sdkDir = path.join(reposRoot, "shared-sdk");

    await initTempGitRepo(webDir, {
      "package.json": JSON.stringify({
        name: "web-app",
        description: "Frontend web application",
        dependencies: { react: "^19.0.0" },
        devDependencies: { typescript: "^5.9.0" },
      }),
      ".gitignore": ".env.local\n",
      "src/index.ts": "export const hello = 'web';\n",
    });
    // Untracked local env file
    await writeFile(path.join(webDir, ".env.local"), "SECRET_LOCAL=123\n", "utf8");

    await initTempGitRepo(sdkDir, {
      "go.mod": "module example.com/sdk\n",
      "README.md": "# Shared SDK\nCore domain utilities\n",
    });

    const webRepo = await cp.registerLocalOrRemoteRepo({ localPath: webDir });
    const sdkRepo = await cp.registerLocalOrRemoteRepo({ localPath: sdkDir });
    expect([sdkRepo.slug, webRepo.slug]).toEqual(["shared-sdk", "web-app"]);

    expect(webRepo.defaultBranch).toBe("main");
    expect(sdkRepo.summary).toContain("Shared SDK");

    // Configure envCopyPatterns on web-app
    cp.registerRepo({
      slug: "web-app",
      localPath: webDir,
      envCopyPatterns: [".env.local"],
    });

    // Mount web-app across 4 concurrent tasks simultaneously (exercises KeyedAsyncLock!)
    const parallelTasks = await Promise.all([
      cp.createTask({ title: "Parallel 1", specMd: "" }),
      cp.createTask({ title: "Parallel 2", specMd: "" }),
      cp.createTask({ title: "Parallel 3", specMd: "" }),
      cp.createTask({ title: "Parallel 4", specMd: "" }),
    ]);

    const mounts = await Promise.all(
      parallelTasks.map((t) => cp.mountTaskRepo(t.id, { repoRef: "web-app", fetchRemote: false })),
    );
    expect(mounts).toHaveLength(4);
    expect(new Set(mounts.map((m) => m.branchName)).size).toBe(4);

    // Also mount shared-sdk onto task 0 for cross-repo workspace
    const firstTask = parallelTasks[0];
    const firstMount = mounts[0];
    if (!firstTask || !firstMount) {
      throw new Error("Expected parallel tasks and mounts");
    }
    const sdkMount = await cp.mountTaskRepo(firstTask.id, {
      repoRef: "shared-sdk",
      fetchRemote: false,
    });
    expect(await exists(path.join(sdkMount.worktreePath, "go.mod"))).toBe(true);

    // Verify untracked .env.local was copied into the worktree
    const copiedEnv = await readFile(path.join(firstMount.worktreePath, ".env.local"), "utf8");
    expect(copiedEnv).toBe("SECRET_LOCAL=123\n");

    // Verify primary repo remained clean on main
    const headBranch = await execGit(["symbolic-ref", "--short", "HEAD"], webDir);
    expect(headBranch.stdout).toBe("main");
  });

  it("falls back to bare_pool when repo is only known by remoteUrl", async () => {
    // Create a local repo and clone it into a bare remote URL on disk
    const srcDir = path.join(tmpRoot, "origin-src");
    const bareOrigin = path.join(tmpRoot, "remotes", "remote-svc.git");
    await initTempGitRepo(srcDir, { "README.md": "# Remote Service\n" });
    await mkdir(path.dirname(bareOrigin), { recursive: true });
    await execGit(["clone", "--bare", srcDir, bareOrigin], tmpRoot);

    cp.registerRepo({
      slug: "remote-svc",
      remoteUrl: bareOrigin,
      defaultBranch: "main",
    });

    const task = await cp.createTask({ title: "Use bare pool repo", specMd: "" });
    const mount = await cp.mountTaskRepo(task.id, { repoRef: "remote-svc", fetchRemote: false });

    expect(await exists(path.join(mount.worktreePath, "README.md"))).toBe(true);
    expect(await exists(path.join(dataDir, "repo-pool", "remote-svc.git"))).toBe(true);
  });

  it("executes burn-after-use GC: kills PGID, removes worktree & branch, releases slot, preserves artifacts", async () => {
    const repoDir = path.join(reposRoot, "api-svc");
    await initTempGitRepo(repoDir, { "README.md": "# API\n" });
    await cp.registerLocalOrRemoteRepo({ localPath: repoDir });

    const task = await cp.createTask({ title: "Killable task", specMd: "Will be killed" });
    const mount = await cp.mountTaskRepo(task.id, { repoRef: "api-svc", fetchRemote: false });

    // Write an artifact that MUST survive GC
    const briefPath = path.join(dataDir, "tasks", task.id, "artifacts", "brief.md");
    await writeFile(briefPath, "# Decision Brief\nKept after GC\n", "utf8");

    // Spawn a real detached background process and track its PGID
    const { child, pgid } = spawnDetachedProcess(process.execPath, [
      "-e",
      "setTimeout(() => {}, 60000)",
    ]);
    child.unref();
    cp.registerProcessGroup({ taskId: task.id, pgid, label: "test-dev-server" });
    expect(isProcessGroupAlive(pgid)).toBe(true);

    const closed = await cp.closeTask(task.id, {
      mode: "killed",
      reason: "Approach discarded",
      deleteBranches: true,
    });

    expect(closed.status).toBe("killed");
    expect(closed.portLeases).toHaveLength(0);
    expect(isProcessGroupAlive(pgid)).toBe(false);
    expect(await exists(mount.worktreePath)).toBe(false);
    expect(await exists(path.join(dataDir, "tasks", task.id, "workspace"))).toBe(false);
    // Artifacts & spec preserved
    expect(await exists(briefPath)).toBe(true);
    expect(await exists(path.join(dataDir, "tasks", task.id, "spec.md"))).toBe(true);

    // Worktree & branch cleaned from source repo
    const wts = await listWorktrees(repoDir);
    const canonicalWtPaths = await Promise.all(
      wts.map((w) => realpath(w.path).catch(() => path.resolve(w.path))),
    );
    expect(canonicalWtPaths).toEqual([await realpath(repoDir)]);

    // Slot 1 is immediately reusable
    const nextTask = await cp.createTask({ title: "Reuses slot 1", specMd: "" });
    expect(nextTask.portLeases[0]?.slotId).toBe(1);
  });

  it("queues outbox cleanup while node is offline and auto-executes when node rejoins", async () => {
    const repoDir = path.join(reposRoot, "offline-repo");
    await initTempGitRepo(repoDir, { "README.md": "# Offline test\n" });
    await cp.registerLocalOrRemoteRepo({ localPath: repoDir });

    const task = await cp.createTask({ title: "Delayed GC test", specMd: "" });
    const mount = await cp.mountTaskRepo(task.id, { repoRef: "offline-repo", fetchRemote: false });

    // Simulate node going offline before task is killed
    cp.setNodeOffline(cp.localNodeId);
    await cp.closeTask(task.id, { mode: "killed", deleteBranches: true });

    const pendingCmds = cp.listOutboxCommands("pending");
    expect(pendingCmds).toHaveLength(1);
    expect(pendingCmds[0]?.commandType).toBe("cleanup_task");
    // Worktree still exists because node was offline
    expect(await exists(mount.worktreePath)).toBe(true);

    // Node rejoins -> flushOutbox executes delayed GC
    cp.registerNodeExecutor(new LocalInProcessNode({ dataDir }));
    const acked = await cp.flushOutbox();
    expect(acked).toBe(1);
    expect(cp.listOutboxCommands("pending")).toHaveLength(0);
    expect(await exists(mount.worktreePath)).toBe(false);
  });

  it("recovers orphan PGIDs, worktrees, and slots during crash reconciliation", async () => {
    const repoDir = path.join(reposRoot, "crash-repo");
    await initTempGitRepo(repoDir, { "README.md": "# Crash\n" });
    await cp.registerLocalOrRemoteRepo({ localPath: repoDir });

    const task = await cp.createTask({ title: "Crashed task", specMd: "" });
    const mount = await cp.mountTaskRepo(task.id, {
      repoRef: "crash-repo",
      mountMode: "worktree",
      fetchRemote: false,
    });

    const { child, pgid } = spawnDetachedProcess(process.execPath, [
      "-e",
      "setTimeout(() => {}, 60000)",
    ]);
    child.unref();
    cp.registerProcessGroup({ taskId: task.id, pgid, label: "orphan-proc" });

    // Simulate abrupt DB state / crash where task is marked killed without GC having run
    cp.db
      .update(tasks)
      .set({ status: "killed", closedAt: Date.now() })
      .where(eq(tasks.id, task.id))
      .run();

    const rec = await cp.reconcileNode();
    expect(rec.killedOrphanPgids).toContain(pgid);
    expect(rec.prunedWorktrees.length).toBeGreaterThanOrEqual(1);
    expect(isProcessGroupAlive(pgid)).toBe(false);
    expect(await exists(mount.worktreePath)).toBe(false);
    expect(cp.getTask(task.id).portLeases).toHaveLength(0);
  });

  it("enforces Dispatch ID fencing to reject stale worker reports", async () => {
    const task = await cp.createTask({ title: "Fence test", specMd: "" });
    const now = Date.now();
    cp.db
      .insert(runs)
      .values({
        id: "run_fence_1",
        taskId: task.id,
        nodeId: cp.localNodeId,
        parentRunId: null,
        alias: "lead",
        role: "lead",
        agentId: "mock",
        model: "mock-1",
        cwdScope: ".",
        prompt: "test",
        providerSessionId: null,
        currentDispatchId: "dsp_current",
        status: "running",
        createdAt: now,
      })
      .run();

    expect(() => cp.verifyDispatchFence("run_fence_1", "dsp_current")).not.toThrow();
    try {
      cp.verifyDispatchFence("run_fence_1", "dsp_stale_old");
      expect.unreachable("Should have thrown STALE_DISPATCH");
    } catch (err) {
      expect(isVaelError(err)).toBe(true);
      if (isVaelError(err)) {
        expect(err.code).toBe("STALE_DISPATCH");
      }
    }
  });

  it("serves HTTP REST + authenticated WebSocket JSON-RPC 2.0 with lastSeq replay and live push", async () => {
    const server = new VaelServer(cp, {
      host: "127.0.0.1",
      port: 0,
      authToken: "secret-token-123",
    });
    const bound = await server.start();

    try {
      // Unauthorized HTTP request rejected
      const unauth = await fetch(`${bound.url}/api/tasks`);
      expect(unauth.status).toBe(401);

      // Authorized HTTP health & task create
      const createRes = await fetch(`${bound.url}/api/tasks`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer secret-token-123",
        },
        body: JSON.stringify({ title: "Created via HTTP", specMd: "Hello" }),
      });
      expect(createRes.status).toBe(201);

      // Connect WS client and test JSON-RPC hello replay + live push
      const ws = new WebSocket(bound.wsUrl, {
        headers: { Authorization: "Bearer secret-token-123" },
      });
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });

      const receivedEvents: VaelEvent[] = [];
      const rpcResponses = new Map<number, unknown>();

      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as {
          id?: number;
          method?: string;
          params?: VaelEvent;
          result?: unknown;
        };
        if (msg.method === "vael.event" && msg.params) {
          receivedEvents.push(msg.params);
        } else if (typeof msg.id === "number") {
          rpcResponses.set(msg.id, msg.result);
        }
      });

      ws.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "hello", params: { lastSeq: 0 } }));
      await new Promise((r) => setTimeout(r, 150));

      expect(rpcResponses.has(1)).toBe(true);
      expect(receivedEvents.some((e) => e.type === "task.created")).toBe(true);

      const countBefore = receivedEvents.length;
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tasks.create",
          params: { title: "Created via WS JSON-RPC", specMd: "" },
        }),
      );
      await new Promise((r) => setTimeout(r, 150));

      expect(rpcResponses.has(2)).toBe(true);
      expect(receivedEvents.length).toBeGreaterThan(countBefore);

      ws.close();
    } finally {
      await server.stop();
    }
  });
});
