import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execGit, LocalInProcessNode } from "@vael/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane, VaelServer } from "../src/index.js";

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

describe("Branch baseline management: listRepoRefs, per-repo baseRef, strategies, and retargetMount", () => {
  let tmpRoot: string;
  let dataDir: string;
  let cp: VaelControlPlane;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-branches-"));
    dataDir = path.join(tmpRoot, "data");
    await mkdir(dataDir, { recursive: true });

    const localNode = new LocalInProcessNode({
      dataDir,
      registryUrl: "http://127.0.0.1:1/unreachable",
      enableMockAgent: true,
    });
    cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
  });

  afterEach(async () => {
    cp.stop();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("lists default, local HEAD (with dirty count), feature branches, and active task branches", async () => {
    const bareRemote = path.join(tmpRoot, "remotes", "app.git");
    const seedDir = path.join(tmpRoot, "seed");
    const localRepo = path.join(tmpRoot, "app");

    await initTempGitRepo(seedDir, { "README.md": "# Main\n", "app.ts": "export const v = 1;\n" });
    await mkdir(path.dirname(bareRemote), { recursive: true });
    await execGit(["clone", "--bare", seedDir, bareRemote], tmpRoot);
    await execGit(["clone", bareRemote, localRepo], tmpRoot);
    await execGit(["config", "user.email", "test@vael.dev"], localRepo);
    await execGit(["config", "user.name", "Vael Test"], localRepo);

    // Create a local feature branch and check it out with one uncommitted file
    await execGit(["checkout", "-b", "feat/auth"], localRepo);
    await writeFile(path.join(localRepo, "auth.ts"), "export const auth = true;\n", "utf8");
    await execGit(["add", "."], localRepo);
    await execGit(["commit", "-m", "add auth"], localRepo);
    await writeFile(path.join(localRepo, "wip.txt"), "uncommitted\n", "utf8");

    const repo = await cp.registerLocalOrRemoteRepo({ localPath: localRepo });

    // Create Task A on feat/auth and add an uncommitted file in Task A's worktree
    const taskA = await cp.createTask({
      title: "Refactor auth pipeline",
      initialRepos: [{ repoRef: repo.slug, baseRef: "feat/auth", fetchRemote: false }],
    });
    const mountA = taskA.mounts[0];
    expect(mountA).toBeDefined();
    expect(mountA?.baseRef).toBe("feat/auth");
    await writeFile(path.join(mountA?.worktreePath ?? "", "draft.txt"), "dirty\n", "utf8");

    // Verify workspace projection includes branch and baseRef metadata
    const contextMd = await readFile(
      path.join(path.dirname(path.dirname(mountA?.worktreePath ?? "")), "AGENTS.md"),
      "utf8",
    );
    expect(contextMd).toContain("based on `feat/auth`");

    // List refs from outside Task A: should show Task A as active_task with dirty flag
    const refsResult = await cp.listRepoRefs(repo.id);
    expect(refsResult.resolvedDefaultRef).toBe("origin/main");
    expect(refsResult.localHeadBranch).toBe("feat/auth");
    expect(refsResult.localHeadDirtyCount).toBe(1);

    const activeEntry = refsResult.refs.find((r) => r.kind === "active_task");
    expect(activeEntry).toBeDefined();
    expect(activeEntry?.taskId).toBe(taskA.id);
    expect(activeEntry?.taskTitle).toBe("Refactor auth pipeline");
    expect(activeEntry?.ref).toBe(mountA?.branchName);
    expect(activeEntry?.dirty).toBe(true);
    expect(activeEntry?.dirtyFilesCount).toBe(1);

    const defaultEntry = refsResult.refs.find((r) => r.kind === "default");
    expect(defaultEntry?.ref).toBe("origin/main");

    const headEntry = refsResult.refs.find((r) => r.kind === "local_head");
    expect(headEntry?.ref).toBe("feat/auth");
    expect(headEntry?.dirty).toBe(true);

    // Excluding Task A hides its own branch from active_task
    const excluded = await cp.listRepoRefs(repo.id, { excludeTaskId: taskA.id });
    expect(excluded.refs.some((r) => r.taskId === taskA.id)).toBe(false);
  });

  it("supports defaultBaseStrategy (remote_default + auto-fetch vs local_head)", async () => {
    const bareRemote = path.join(tmpRoot, "remotes", "svc.git");
    const seedDir = path.join(tmpRoot, "seed-svc");
    const localRepo = path.join(tmpRoot, "svc");

    await initTempGitRepo(seedDir, { "ver.txt": "v1\n" });
    await mkdir(path.dirname(bareRemote), { recursive: true });
    await execGit(["clone", "--bare", seedDir, bareRemote], tmpRoot);
    await execGit(["clone", bareRemote, localRepo], tmpRoot);
    await execGit(["config", "user.email", "test@vael.dev"], localRepo);
    await execGit(["config", "user.name", "Vael Test"], localRepo);

    // Checkout a local branch in localRepo
    await execGit(["checkout", "-b", "feat/local-branch"], localRepo);
    await writeFile(path.join(localRepo, "local.txt"), "from-local\n", "utf8");
    await execGit(["add", "."], localRepo);
    await execGit(["commit", "-m", "local feature"], localRepo);

    // Push a newer commit to bareRemote/main from seedDir (localRepo hasn't fetched it yet!)
    await writeFile(path.join(seedDir, "ver.txt"), "v2-remote\n", "utf8");
    await execGit(["add", "."], seedDir);
    await execGit(["commit", "-m", "remote main v2"], seedDir);
    await execGit(["push", bareRemote, "main:main"], seedDir);

    const repo = await cp.registerLocalOrRemoteRepo({ localPath: localRepo });
    cp.updateSettings({ defaultMountMode: "worktree" });

    // Default strategy is local_head -> new task follows feat/local-branch automatically
    const taskLocal = await cp.createTask({
      title: "Local head default check",
      initialRepos: [repo.slug],
    });
    const localMount = taskLocal.mounts[0];
    expect(localMount?.baseRef).toBe("feat/local-branch");
    const localContent = await readFile(
      path.join(localMount?.worktreePath ?? "", "local.txt"),
      "utf8",
    );
    expect(localContent.trim()).toBe("from-local");

    // Detached HEAD under local_head respects the checked-out commit instead of jumping to origin/main
    const detachedSha = (await execGit(["rev-parse", "HEAD"], localRepo)).stdout.trim();
    await execGit(["checkout", "--detach", detachedSha], localRepo);
    const detachedRefs = await cp.listRepoRefs(repo.id);
    expect(detachedRefs.localHeadBranch).toBeNull();
    expect(detachedRefs.refs.some((r) => r.kind === "local_head" && r.ref === "HEAD")).toBe(true);
    const taskDetached = await cp.createTask({
      title: "Detached head check",
      initialRepos: [repo.slug],
    });
    expect(taskDetached.mounts[0]?.baseRef).toBe("HEAD");
    const detachedContent = await readFile(
      path.join(taskDetached.mounts[0]?.worktreePath ?? "", "local.txt"),
      "utf8",
    );
    expect(detachedContent.trim()).toBe("from-local");

    // Switch global setting to remote_default + fetchRemoteOnMount=true -> fetches v2-remote from origin/main
    cp.updateSettings({ defaultBaseStrategy: "remote_default" });
    const taskRemote = await cp.createTask({
      title: "Remote default check",
      initialRepos: [repo.slug],
    });
    const remoteMount = taskRemote.mounts[0];
    expect(remoteMount?.baseRef).toBe("origin/main");
    const verInRemoteTask = await readFile(
      path.join(remoteMount?.worktreePath ?? "", "ver.txt"),
      "utf8",
    );
    expect(verInRemoteTask.trim()).toBe("v2-remote");
  });

  it("safely retargets a mounted worktree (reset, rebase, dirty block, conflict rollback) and exposes HTTP endpoints", async () => {
    const localRepo = path.join(tmpRoot, "core");
    await initTempGitRepo(localRepo, { "shared.txt": "line1\n", "base.txt": "main-version\n" });

    // Create branch feat/v2 modifying base.txt
    await execGit(["checkout", "-b", "feat/v2"], localRepo);
    await writeFile(path.join(localRepo, "base.txt"), "v2-version\n", "utf8");
    await execGit(["add", "."], localRepo);
    await execGit(["commit", "-m", "v2 change"], localRepo);

    // Create branch feat/conflict modifying shared.txt
    await execGit(["checkout", "main"], localRepo);
    await execGit(["checkout", "-b", "feat/conflict"], localRepo);
    await writeFile(path.join(localRepo, "shared.txt"), "conflict-from-branch\n", "utf8");
    await execGit(["add", "."], localRepo);
    await execGit(["commit", "-m", "conflict change"], localRepo);
    await execGit(["checkout", "main"], localRepo);

    const repo = await cp.registerLocalOrRemoteRepo({ localPath: localRepo });
    const task = await cp.createTask({
      title: "Retarget test",
      initialRepos: [{ repoRef: repo.slug, baseRef: "main", fetchRemote: false }],
    });
    const mount = task.mounts[0];
    expect(mount?.baseRef).toBe("main");

    // 1. Dirty worktree must be rejected cleanly
    const dirtyFile = path.join(mount?.worktreePath ?? "", "temp.txt");
    await writeFile(dirtyFile, "unsaved\n", "utf8");
    await expect(
      cp.retargetTaskMount(task.id, repo.slug, {
        baseRef: "feat/v2",
        mode: "auto",
        fetchRemote: false,
      }),
    ).rejects.toThrow(/uncommitted file/i);
    await rm(dirtyFile);

    // 2. Clean worktree with 0 commits resets cleanly to feat/v2 and updates DB + event
    const resetRes = await cp.retargetTaskMount(task.id, repo.slug, {
      baseRef: "feat/v2",
      mode: "auto",
      fetchRemote: false,
    });
    expect(resetRes.result.strategyUsed).toBe("reset");
    expect(resetRes.mount.baseRef).toBe("feat/v2");
    const baseAfterReset = await readFile(path.join(mount?.worktreePath ?? "", "base.txt"), "utf8");
    expect(baseAfterReset.trim()).toBe("v2-version");

    // 3. Add a non-conflicting commit on task branch and retarget back to main -> rebases cleanly
    const wtPath = mount?.worktreePath ?? "";
    await execGit(["config", "user.email", "test@vael.dev"], wtPath);
    await execGit(["config", "user.name", "Vael Test"], wtPath);
    await writeFile(path.join(wtPath, "task-work.txt"), "my-commit\n", "utf8");
    await execGit(["add", "."], wtPath);
    await execGit(["commit", "-m", "task work"], wtPath);

    const rebaseRes = await cp.retargetTaskMount(task.id, repo.slug, {
      baseRef: "main",
      mode: "auto",
      fetchRemote: false,
    });
    expect(rebaseRes.result.strategyUsed).toBe("rebase");
    expect(rebaseRes.result.aheadCountBefore).toBe(1);
    expect(rebaseRes.mount.baseRef).toBe("main");
    expect((await readFile(path.join(wtPath, "task-work.txt"), "utf8")).trim()).toBe("my-commit");
    expect((await readFile(path.join(wtPath, "base.txt"), "utf8")).trim()).toBe("main-version");

    // 4. Add a conflicting commit touching shared.txt and try rebasing onto feat/conflict -> aborts safely
    await writeFile(path.join(wtPath, "shared.txt"), "conflict-from-task\n", "utf8");
    await execGit(["add", "."], wtPath);
    await execGit(["commit", "-m", "touch shared"], wtPath);

    await expect(
      cp.retargetTaskMount(task.id, repo.slug, {
        baseRef: "feat/conflict",
        mode: "auto",
        fetchRemote: false,
      }),
    ).rejects.toThrow(/merge conflicts.*aborted/i);

    // Worktree remains clean and baseRef remains "main"
    const updatedTask = cp.getTask(task.id);
    expect(updatedTask.mounts[0]?.baseRef).toBe("main");
    const statusAfterAbort = await execGit(["status", "--porcelain=v1"], wtPath);
    expect(statusAfterAbort.stdout).toBe("");

    // 5. Verify HTTP API endpoints end-to-end
    const server = new VaelServer(cp, { host: "127.0.0.1", port: 0, webDistDir: null });
    const { url } = await server.start();
    try {
      const refsResp = await fetch(`${url}/api/repos/${encodeURIComponent(repo.id)}/refs`);
      expect(refsResp.status).toBe(200);
      const refsJson = (await refsResp.json()) as { refs: Array<{ ref: string }> };
      expect(refsJson.refs.some((r) => r.ref === "feat/v2")).toBe(true);
    } finally {
      await server.stop();
    }
  });
});
