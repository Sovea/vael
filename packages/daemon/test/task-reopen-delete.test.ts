import { execFile } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import { CreateTaskInputSchema, type InitialRepoMountSpec } from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";

const execFileAsync = promisify(execFile);

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout.trim();
}

async function createSampleRepo(dir: string): Promise<void> {
  await git(["init", "-b", "main"], dir);
  await git(["config", "user.email", "test@vael.dev"], dir);
  await git(["config", "user.name", "Vael Test"], dir);
  await writeFile(path.join(dir, "README.md"), "# Sample\n", "utf8");
  await git(["add", "."], dir);
  await git(["commit", "-m", "initial commit"], dir);
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

describe("Task Archive, Reopen, and Delete lifecycle", () => {
  let tmpRoot: string;
  let dataDir: string;
  let repoDir: string;
  let cp: VaelControlPlane;

  function createMockTask(title: string, repo: InitialRepoMountSpec) {
    return cp.createTask(
      CreateTaskInputSchema.parse({ title, defaultAgentId: "mock", initialRepos: [repo] }),
    );
  }

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-reopen-delete-"));
    dataDir = path.join(tmpRoot, "vael-data");
    repoDir = path.join(tmpRoot, "demo-repo");
    await execFileAsync("mkdir", ["-p", repoDir]);
    await createSampleRepo(repoDir);

    const localNode = new LocalInProcessNode({
      dataDir,
      mockAdapter: new MockProviderAdapter(),
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
    });
    cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    await cp.start();
  });

  afterEach(async () => {
    await cp.stopAsync();
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("reopens an archived direct-mount task and falls back to worktree if local checkout is occupied", async () => {
    const repo = await cp.registerLocalOrRemoteRepo({ localPath: repoDir });
    const taskA = await createMockTask("Direct task A", repo.slug);
    expect(taskA.mounts[0]?.mountMode).toBe("direct");

    // Archive task A -> releases local direct lock, leaves local repo files untouched
    await cp.closeTask(taskA.id, { mode: "completed", deleteBranches: false, force: false });
    expect(cp.getTask(taskA.id).status).toBe("completed");
    expect(await readFile(path.join(repoDir, "README.md"), "utf8")).toBe("# Sample\n");

    // Task B now acquires the freed direct lock
    const taskB = await createMockTask("Direct task B", repo.slug);
    expect(taskB.mounts[0]?.mountMode).toBe("direct");

    // Reopen task A while task B holds direct -> gracefully falls back to worktree
    const reopenedWhileBusy = await cp.reopenTask(taskA.id);
    expect(reopenedWhileBusy.task.status).toBe("active");
    expect(reopenedWhileBusy.task.closedAt).toBeNull();
    expect(reopenedWhileBusy.restoredMounts).toHaveLength(1);
    expect(reopenedWhileBusy.restoredMounts[0]?.mountMode).toBe("worktree");
    expect(reopenedWhileBusy.restoredMounts[0]?.fallbackReason).toBe("local_mount_in_use");

    // Archive both, then reopen task B -> gets direct back when local checkout is free
    await cp.closeTask(taskA.id, { mode: "completed", deleteBranches: false, force: false });
    await cp.closeTask(taskB.id, { mode: "completed", deleteBranches: false, force: false });

    const reopenedFree = await cp.reopenTask(taskB.id);
    expect(reopenedFree.task.status).toBe("active");
    expect(reopenedFree.restoredMounts).toHaveLength(1);
    expect(reopenedFree.restoredMounts[0]?.mountMode).toBe("direct");
    expect(reopenedFree.restoredMounts[0]?.fallbackReason).toBeNull();

    // Can continue sending runs after reopen
    const run = await cp.startRun(taskB.id, {
      agentId: "mock",
      prompt: "Continue after reopen",
      reuseSession: true,
      cwdScope: ".",
      providerOptions: {},
    });
    const settled = await cp.waitForRun(run.id);
    expect(settled.status).toBe("completed");
  });

  it("re-attaches preserved branch when reopening an archived worktree task, and handles missing or discarded branches", async () => {
    const repo = await cp.registerLocalOrRemoteRepo({ localPath: repoDir });
    const task = await createMockTask("Worktree task", {
      repoRef: repo.slug,
      mountMode: "worktree",
    });
    const mount = task.mounts[0];
    expect(mount?.mountMode).toBe("worktree");
    if (!mount) throw new Error("expected mount");

    // Create a commit on the task branch before archiving
    await writeFile(path.join(mount.worktreePath, "feature.txt"), "hello worktree\n", "utf8");
    await git(["add", "feature.txt"], mount.worktreePath);
    await git(["commit", "-m", "add feature"], mount.worktreePath);
    const savedSha = await git(["rev-parse", "HEAD"], mount.worktreePath);

    await cp.closeTask(task.id, { mode: "completed", deleteBranches: false, force: false });
    expect(await pathExists(mount.worktreePath)).toBe(false);

    // Reopen re-attaches the exact preserved branch with our commit intact
    const reopened = await cp.reopenTask(task.id);
    expect(reopened.task.status).toBe("active");
    expect(reopened.restoredMounts).toHaveLength(1);
    expect(reopened.restoredMounts[0]?.branchName).toBe(mount.branchName);
    const restoredMount = reopened.task.mounts.find((m) => m.status === "mounted");
    expect(restoredMount?.id).toBe(mount.id);
    expect(restoredMount?.branchName).toBe(mount.branchName);
    expect(await git(["rev-parse", "HEAD"], restoredMount?.worktreePath ?? "")).toBe(savedSha);

    // Discard (killed) removes the branch; reopening skips remounting with reason branch_discarded
    await cp.closeTask(task.id, { mode: "killed", deleteBranches: true, force: true });
    const reopenedAfterDiscard = await cp.reopenTask(task.id);
    expect(reopenedAfterDiscard.task.status).toBe("active");
    expect(reopenedAfterDiscard.restoredMounts).toHaveLength(0);
    expect(reopenedAfterDiscard.skippedMounts).toHaveLength(1);
    expect(reopenedAfterDiscard.skippedMounts[0]?.reason).toBe("branch_discarded");

    // Mount a fresh worktree with an unmerged commit, archive (branch preserved), manually delete it, then reopen -> branch_missing
    const remounted = await cp.mountTaskRepo(task.id, {
      repoRef: repo.slug,
      mountMode: "worktree",
    });
    await writeFile(path.join(remounted.worktreePath, "unmerged.txt"), "wip\n", "utf8");
    await git(["add", "unmerged.txt"], remounted.worktreePath);
    await git(["commit", "-m", "wip unmerged"], remounted.worktreePath);
    await cp.closeTask(task.id, { mode: "completed", deleteBranches: false, force: false });
    await git(["branch", "-D", remounted.branchName], repoDir);

    const reopenedMissingBranch = await cp.reopenTask(task.id);
    expect(reopenedMissingBranch.task.status).toBe("active");
    expect(reopenedMissingBranch.restoredMounts).toHaveLength(0);
    expect(reopenedMissingBranch.skippedMounts).toHaveLength(1);
    expect(reopenedMissingBranch.skippedMounts[0]?.reason).toBe("branch_missing");
  });

  it("permanently deletes an active task with runs, decisions, attachments, and mounts without touching direct local repos", async () => {
    const repo = await cp.registerLocalOrRemoteRepo({ localPath: repoDir });
    const uploaded = await cp.createAttachment({
      name: "note.txt",
      mimeType: "text/plain",
      source: "upload",
      buffer: Buffer.from("hello attachment", "utf8"),
    });

    const task = await createMockTask("Delete me", repo.slug);
    const run = await cp.startRun(task.id, {
      agentId: "mock",
      prompt: "run with attachment",
      reuseSession: true,
      attachmentIds: [uploaded.id],
      cwdScope: ".",
      providerOptions: {},
    });
    await cp.waitForRun(run.id);
    cp.requestDecision(task.id, run.id, {
      title: "Pick one",
      contextMd: "context",
      options: [{ id: "a", label: "A", description: "", recommended: true }],
      allowFreeform: true,
    });

    const taskDir = path.join(dataDir, "tasks", task.id);
    expect(await pathExists(taskDir)).toBe(true);

    const res = await cp.deleteTask(task.id, { deleteBranches: true, force: true });
    expect(res).toEqual({ deleted: true, taskId: task.id });
    expect(() => cp.getTask(task.id)).toThrow(/not found/i);
    expect(await pathExists(taskDir)).toBe(false);
    // Direct local checkout must remain completely untouched
    expect(await readFile(path.join(repoDir, "README.md"), "utf8")).toBe("# Sample\n");

    const recentEvents = cp.listEvents({ limit: 20 });
    expect(
      recentEvents.some((ev) => ev.type === "task.deleted" && ev.payload.taskId === task.id),
    ).toBe(true);
  });
});
