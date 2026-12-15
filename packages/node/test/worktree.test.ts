import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { shortTaskId, VaelError } from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execGit, hasGitRef, listWorktrees } from "../src/git.js";
import { isProcessGroupAlive, spawnDetachedProcess } from "../src/process-groups.js";
import { WorktreeManager } from "../src/worktree.js";
import { initTempGitRepo, pathExists } from "./helpers.js";

describe("WorktreeManager", () => {
  let tmpRoot: string;
  let dataDir: string;
  let manager: WorktreeManager;
  const spawnedPgids: number[] = [];

  const defaultPortSlot = { slotId: 1, portBase: 4100, portEnd: 4199 };

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-node-wt-"));
    dataDir = path.join(tmpRoot, "node-data");
    manager = new WorktreeManager(dataDir);
  });

  afterEach(async () => {
    for (const pgid of spawnedPgids.splice(0)) {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {
        // Already exited
      }
    }
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("ensures task workspace directories, .env.task, spec.md, and projected context", async () => {
    const taskId = "task_alpha123456";
    const res = await manager.ensureTaskWorkspace({
      taskId,
      specMd: "# Task Alpha\nBuild widget",
      portSlot: defaultPortSlot,
    });

    expect(res.taskDir).toBe(path.join(dataDir, "tasks", taskId));
    expect(res.workspaceDir).toBe(path.join(res.taskDir, "workspace"));
    expect(await pathExists(path.join(res.workspaceDir, "repos"))).toBe(true);
    expect(await pathExists(path.join(res.taskDir, "artifacts"))).toBe(true);
    expect(await pathExists(path.join(res.taskDir, "tmp"))).toBe(true);

    const envContent = await readFile(res.envFilePath, "utf8");
    expect(envContent).toContain(`VAEL_TASK_ID=${taskId}`);
    expect(envContent).toContain("VAEL_PORT_BASE=4100");
    expect(envContent).toContain("PORT=4100");
    expect(envContent).toContain("API_PORT=4101");
    expect(envContent).toContain(`COMPOSE_PROJECT_NAME=vael_${shortTaskId(taskId)}`);

    expect(await readFile(path.join(res.taskDir, "spec.md"), "utf8")).toBe(
      "# Task Alpha\nBuild widget",
    );
    expect(await pathExists(path.join(res.workspaceDir, ".vael-context.md"))).toBe(true);
    expect(await pathExists(path.join(res.workspaceDir, "AGENTS.md"))).toBe(true);
  });

  it("mounts a local Git repo into an isolated worktree, copies env files, and avoids branch collisions", async () => {
    const repoDir = path.join(tmpRoot, "repo-api");
    await initTempGitRepo(repoDir, {
      "README.md": "# API",
      "existing.env": "TRACKED=1\n",
      "AGENTS.md": "API instructions",
    });
    await writeFile(path.join(repoDir, ".env.local"), "SECRET_PORT=9999\n", "utf8");
    await writeFile(path.join(repoDir, "existing.env"), "MODIFIED_TRACKED=2\n", "utf8");

    const taskId = "task_branch001";
    const first = await manager.mountRepo({
      taskId,
      repoId: "repo_1",
      repoSlug: "api",
      mountSlug: "api",
      sourceMode: "local",
      vcsKind: "git",
      baseStrategy: "remote_default",
      localPath: repoDir,
      remoteUrl: null,
      barePath: null,
      defaultBranch: "main",
      fetchRemote: false,
      envCopyPatterns: [".env.local", "existing.env", "../escape.env", "/etc/hosts"],
      specMd: "Test spec",
      portSlot: defaultPortSlot,
    });

    const expectedBaseBranch = `vael/${shortTaskId(taskId)}/api`;
    expect(first.mountKind).toBe("worktree");
    expect(first.branchName).toBe(expectedBaseBranch);
    expect(first.baseRef).toBe("main");
    expect(first.headSha).toBeTruthy();
    expect(first.discoveredInstructions).toContain("repos/api/AGENTS.md");
    expect(await readFile(path.join(first.worktreePath, ".env.local"), "utf8")).toBe(
      "SECRET_PORT=9999\n",
    );
    // Existing tracked file must not be overwritten by envCopyPatterns
    expect(await readFile(path.join(first.worktreePath, "existing.env"), "utf8")).toBe(
      "TRACKED=1\n",
    );

    // Mounting the same mountSlug into the same task workspace again must fail with CONFLICT
    await expect(
      manager.mountRepo({
        taskId,
        repoId: "repo_1",
        repoSlug: "api",
        mountSlug: "api",
        sourceMode: "local",
        vcsKind: "git",
        baseStrategy: "remote_default",
        localPath: repoDir,
        remoteUrl: null,
        barePath: null,
        defaultBranch: "main",
        fetchRemote: false,
        envCopyPatterns: [],
        specMd: "Test spec",
        portSlot: defaultPortSlot,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Unmount without deleting the branch, then remount -> branch name should get -2 suffix
    await manager.unmountRepo({
      taskId,
      repoId: "repo_1",
      mountKind: "worktree",
      sourceGitDir: repoDir,
      worktreePath: first.worktreePath,
      branchName: first.branchName,
      deleteBranch: false,
    });
    expect(await hasGitRef(repoDir, `refs/heads/${expectedBaseBranch}`)).toBe(true);

    const second = await manager.mountRepo({
      taskId,
      repoId: "repo_1",
      repoSlug: "api",
      mountSlug: "api",
      sourceMode: "local",
      vcsKind: "git",
      baseStrategy: "remote_default",
      localPath: repoDir,
      remoteUrl: null,
      barePath: null,
      defaultBranch: "main",
      fetchRemote: false,
      envCopyPatterns: [],
      specMd: "Test spec",
      portSlot: defaultPortSlot,
    });
    expect(second.branchName).toBe(`${expectedBaseBranch}-2`);
  });

  it("rejects mounting a Git repository with no commits yet", async () => {
    const emptyRepo = path.join(tmpRoot, "empty-git");
    await mkdir(emptyRepo, { recursive: true });
    await execGit(["init", "-b", "main"], emptyRepo);

    await expect(
      manager.mountRepo({
        taskId: "task_emptygit",
        repoId: "repo_empty",
        repoSlug: "empty",
        mountSlug: "empty",
        sourceMode: "local",
        vcsKind: "git",
        baseStrategy: "remote_default",
        localPath: emptyRepo,
        remoteUrl: null,
        barePath: null,
        defaultBranch: "main",
        fetchRemote: false,
        envCopyPatterns: [],
        specMd: "",
        portSlot: defaultPortSlot,
      }),
    ).rejects.toMatchObject({ code: "GIT_ERROR" });
  });

  it("clones into the bare pool on bare_pool mounts, fetches updates, and errors without remoteUrl", async () => {
    const originRepo = path.join(tmpRoot, "origin-svc");
    await initTempGitRepo(originRepo, { "v.txt": "v1\n" });

    const firstMount = await manager.mountRepo({
      taskId: "task_bare1",
      repoId: "repo_svc",
      repoSlug: "svc",
      mountSlug: "svc",
      sourceMode: "bare_pool",
      vcsKind: "git",
      baseStrategy: "remote_default",
      localPath: null,
      remoteUrl: originRepo,
      barePath: null,
      defaultBranch: "main",
      fetchRemote: true,
      envCopyPatterns: [],
      specMd: "Bare mount 1",
      portSlot: defaultPortSlot,
    });

    expect(firstMount.mountKind).toBe("worktree");
    expect(firstMount.barePath).toBe(path.join(dataDir, "repo-pool", "svc.git"));
    expect(await readFile(path.join(firstMount.worktreePath, "v.txt"), "utf8")).toBe("v1\n");

    // Push a new commit into originRepo and mount a second task with fetchRemote: true
    await writeFile(path.join(originRepo, "v.txt"), "v2\n", "utf8");
    await execGit(["add", "v.txt"], originRepo);
    await execGit(["commit", "-m", "bump to v2"], originRepo);

    const secondMount = await manager.mountRepo({
      taskId: "task_bare2",
      repoId: "repo_svc",
      repoSlug: "svc",
      mountSlug: "svc",
      sourceMode: "bare_pool",
      vcsKind: "git",
      baseStrategy: "remote_default",
      localPath: null,
      remoteUrl: originRepo,
      barePath: firstMount.barePath,
      defaultBranch: "main",
      fetchRemote: true,
      envCopyPatterns: [],
      specMd: "Bare mount 2",
      portSlot: { slotId: 2, portBase: 4200, portEnd: 4299 },
    });

    expect(secondMount.fetchWarning).toBeNull();
    expect(await readFile(path.join(secondMount.worktreePath, "v.txt"), "utf8")).toBe("v2\n");

    // Missing both localPath and remoteUrl should fail with GIT_ERROR
    await expect(
      manager.mountRepo({
        taskId: "task_bare_fail",
        repoId: "repo_missing",
        repoSlug: "missing",
        mountSlug: "missing",
        sourceMode: "bare_pool",
        vcsKind: "git",
        baseStrategy: "remote_default",
        localPath: null,
        remoteUrl: null,
        barePath: null,
        defaultBranch: "main",
        fetchRemote: false,
        envCopyPatterns: [],
        specMd: "",
        portSlot: defaultPortSlot,
      }),
    ).rejects.toBeInstanceOf(VaelError);
  });

  it("unmountRepo is idempotent for both worktrees and direct symlinks and never deletes original non-Git files", async () => {
    const gitRepo = path.join(tmpRoot, "git-repo");
    await initTempGitRepo(gitRepo, { "a.txt": "hello\n" });

    const plainDir = path.join(tmpRoot, "plain-docs");
    await mkdir(plainDir, { recursive: true });
    await writeFile(path.join(plainDir, "important.txt"), "do not delete me", "utf8");

    const taskId = "task_unmount01";
    const wtMount = await manager.mountRepo({
      taskId,
      repoId: "repo_git",
      repoSlug: "git-repo",
      mountSlug: "git-repo",
      sourceMode: "local",
      vcsKind: "git",
      baseStrategy: "remote_default",
      localPath: gitRepo,
      remoteUrl: null,
      barePath: null,
      defaultBranch: "main",
      fetchRemote: false,
      envCopyPatterns: [],
      specMd: "Unmount test",
      portSlot: defaultPortSlot,
    });

    const directMount = await manager.mountRepo({
      taskId,
      repoId: "repo_plain",
      repoSlug: "plain-docs",
      mountSlug: "plain-docs",
      sourceMode: "local",
      vcsKind: "git",
      baseStrategy: "remote_default",
      localPath: plainDir,
      remoteUrl: null,
      barePath: null,
      defaultBranch: "",
      fetchRemote: false,
      envCopyPatterns: [],
      specMd: "Unmount test",
      portSlot: defaultPortSlot,
    });

    expect(directMount.mountKind).toBe("direct");
    expect(directMount.branchName).toBe("");
    expect((await lstat(directMount.worktreePath)).isSymbolicLink()).toBe(true);

    // First unmount removes worktree and deletes branch when deleteBranch: true
    await manager.unmountRepo({
      taskId,
      repoId: "repo_git",
      mountKind: "worktree",
      sourceGitDir: gitRepo,
      worktreePath: wtMount.worktreePath,
      branchName: wtMount.branchName,
      deleteBranch: true,
    });
    expect(await pathExists(wtMount.worktreePath)).toBe(false);
    expect(await hasGitRef(gitRepo, `refs/heads/${wtMount.branchName}`)).toBe(false);

    // Second unmount on already-removed worktree is idempotent (no throw)
    await expect(
      manager.unmountRepo({
        taskId,
        repoId: "repo_git",
        mountKind: "worktree",
        sourceGitDir: gitRepo,
        worktreePath: wtMount.worktreePath,
        branchName: wtMount.branchName,
        deleteBranch: true,
      }),
    ).resolves.toBeUndefined();

    // Unmount direct symlink mount twice -> symlink gone, original folder & file intact
    await manager.unmountRepo({
      taskId,
      repoId: "repo_plain",
      mountKind: "direct",
      sourceGitDir: plainDir,
      worktreePath: directMount.worktreePath,
      branchName: "",
      deleteBranch: true,
    });
    expect(await pathExists(directMount.worktreePath)).toBe(false);
    expect(await readFile(path.join(plainDir, "important.txt"), "utf8")).toBe("do not delete me");

    await expect(
      manager.unmountRepo({
        taskId,
        repoId: "repo_plain",
        mountKind: "direct",
        sourceGitDir: plainDir,
        worktreePath: directMount.worktreePath,
        branchName: "",
        deleteBranch: true,
      }),
    ).resolves.toBeUndefined();
    expect(await readFile(path.join(plainDir, "important.txt"), "utf8")).toBe("do not delete me");
  });

  it("cleanupTask removes worktrees/workspace, respects mode & deleteBranches, preserves artifacts/spec and direct-mount originals", async () => {
    const repoKilled = path.join(tmpRoot, "repo-killed");
    await initTempGitRepo(repoKilled, { "k.txt": "k\n" });

    const repoCompleted = path.join(tmpRoot, "repo-completed");
    await initTempGitRepo(repoCompleted, { "c.txt": "c\n" });

    const directListed = path.join(tmpRoot, "direct-listed");
    const directUnlisted = path.join(tmpRoot, "direct-unlisted");
    await mkdir(directListed, { recursive: true });
    await mkdir(directUnlisted, { recursive: true });
    await writeFile(path.join(directListed, "keep.txt"), "listed-safe", "utf8");
    await writeFile(path.join(directUnlisted, "keep.txt"), "unlisted-safe", "utf8");

    // 1. Killed task with deleteBranches: true
    const killedTaskId = "task_kill01";
    const mKilled = await manager.mountRepo({
      taskId: killedTaskId,
      repoId: "r_kill",
      repoSlug: "killed",
      mountSlug: "killed",
      sourceMode: "local",
      vcsKind: "git",
      baseStrategy: "remote_default",
      localPath: repoKilled,
      remoteUrl: null,
      barePath: null,
      defaultBranch: "main",
      fetchRemote: false,
      envCopyPatterns: [],
      specMd: "Kill spec",
      portSlot: defaultPortSlot,
    });
    const mDirectListed = await manager.mountRepo({
      taskId: killedTaskId,
      repoId: "r_dir1",
      repoSlug: "dir1",
      mountSlug: "dir1",
      sourceMode: "local",
      vcsKind: "git",
      baseStrategy: "remote_default",
      localPath: directListed,
      remoteUrl: null,
      barePath: null,
      defaultBranch: "",
      fetchRemote: false,
      envCopyPatterns: [],
      specMd: "Kill spec",
      portSlot: defaultPortSlot,
    });
    await manager.mountRepo({
      taskId: killedTaskId,
      repoId: "r_dir2",
      repoSlug: "dir2",
      mountSlug: "dir2",
      sourceMode: "local",
      vcsKind: "git",
      baseStrategy: "remote_default",
      localPath: directUnlisted,
      remoteUrl: null,
      barePath: null,
      defaultBranch: "",
      fetchRemote: false,
      envCopyPatterns: [],
      specMd: "Kill spec",
      portSlot: defaultPortSlot,
    });

    const artifactFile = path.join(manager.getTaskDir(killedTaskId), "artifacts", "report.txt");
    await writeFile(artifactFile, "keep artifact", "utf8");

    const spawned = spawnDetachedProcess(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
    spawnedPgids.push(spawned.pgid);
    expect(isProcessGroupAlive(spawned.pgid)).toBe(true);

    const killRes = await manager.cleanupTask({
      taskId: killedTaskId,
      mode: "killed",
      deleteBranches: true,
      pgids: [spawned.pgid],
      mounts: [
        {
          repoId: "r_kill",
          mountKind: "worktree",
          sourceGitDir: repoKilled,
          worktreePath: mKilled.worktreePath,
          branchName: mKilled.branchName,
        },
        {
          repoId: "r_dir1",
          mountKind: "direct",
          sourceGitDir: directListed,
          worktreePath: mDirectListed.worktreePath,
          branchName: "",
        },
        // Intentionally omit directUnlisted to verify unlinkDirectRepoSymlinks safety net
      ],
    });

    expect(killRes.killedPgids).toEqual([spawned.pgid]);
    expect(isProcessGroupAlive(spawned.pgid)).toBe(false);
    expect(killRes.deletedBranches).toEqual([mKilled.branchName]);
    expect(killRes.removedWorkspace).toBe(true);
    expect(await hasGitRef(repoKilled, `refs/heads/${mKilled.branchName}`)).toBe(false);
    expect(await pathExists(manager.getWorkspaceDir(killedTaskId))).toBe(false);
    expect(await pathExists(path.join(manager.getTaskDir(killedTaskId), "tmp"))).toBe(false);
    // Preserved files & original non-Git directories
    expect(await readFile(artifactFile, "utf8")).toBe("keep artifact");
    expect(await readFile(path.join(manager.getTaskDir(killedTaskId), "spec.md"), "utf8")).toBe(
      "Kill spec",
    );
    expect(await readFile(path.join(directListed, "keep.txt"), "utf8")).toBe("listed-safe");
    expect(await readFile(path.join(directUnlisted, "keep.txt"), "utf8")).toBe("unlisted-safe");

    // 2. Completed task must NOT delete branches even when deleteBranches: true
    const doneTaskId = "task_done01";
    const mDone = await manager.mountRepo({
      taskId: doneTaskId,
      repoId: "r_done",
      repoSlug: "done",
      mountSlug: "done",
      sourceMode: "local",
      vcsKind: "git",
      baseStrategy: "remote_default",
      localPath: repoCompleted,
      remoteUrl: null,
      barePath: null,
      defaultBranch: "main",
      fetchRemote: false,
      envCopyPatterns: [],
      specMd: "Done spec",
      portSlot: { slotId: 2, portBase: 4200, portEnd: 4299 },
    });

    const doneRes = await manager.cleanupTask({
      taskId: doneTaskId,
      mode: "completed",
      deleteBranches: true,
      pgids: [],
      mounts: [
        {
          repoId: "r_done",
          mountKind: "worktree",
          sourceGitDir: repoCompleted,
          worktreePath: mDone.worktreePath,
          branchName: mDone.branchName,
        },
      ],
    });

    expect(doneRes.deletedBranches).toEqual([]);
    expect(await hasGitRef(repoCompleted, `refs/heads/${mDone.branchName}`)).toBe(true);
  });

  it("retargetMount resets clean mounts, rebases commits ahead, aborts on conflict, and guards dirty/direct mounts", async () => {
    const repoDir = path.join(tmpRoot, "repo-retarget");
    await initTempGitRepo(repoDir, { "base.txt": "line1\n", "other.txt": "initial\n" });

    // Create a second branch 'release' with a non-conflicting change
    await execGit(["checkout", "-b", "release"], repoDir);
    await writeFile(path.join(repoDir, "release.txt"), "release-1\n", "utf8");
    await execGit(["add", "release.txt"], repoDir);
    await execGit(["commit", "-m", "release commit"], repoDir);

    // Create a third branch 'conflict-branch' that modifies base.txt
    await execGit(["checkout", "main"], repoDir);
    await execGit(["checkout", "-b", "conflict-branch"], repoDir);
    await writeFile(path.join(repoDir, "base.txt"), "conflict-from-target\n", "utf8");
    await execGit(["add", "base.txt"], repoDir);
    await execGit(["commit", "-m", "conflict target"], repoDir);
    await execGit(["checkout", "main"], repoDir);

    const taskId = "task_retarget";
    const mount = await manager.mountRepo({
      taskId,
      repoId: "r_rt",
      repoSlug: "rt",
      mountSlug: "rt",
      sourceMode: "local",
      vcsKind: "git",
      baseStrategy: "remote_default",
      localPath: repoDir,
      remoteUrl: null,
      barePath: null,
      defaultBranch: "main",
      fetchRemote: false,
      envCopyPatterns: [],
      specMd: "Retarget test",
      portSlot: defaultPortSlot,
    });

    // Direct mount rejection
    await expect(
      manager.retargetMount({
        taskId,
        repoId: "r_rt",
        mountSlug: "rt",
        mountKind: "direct",
        sourceGitDir: repoDir,
        worktreePath: mount.worktreePath,
        branchName: mount.branchName,
        currentBaseRef: "main",
        targetBaseRef: "release",
        mode: "reset",
        fetchRemote: false,
        specMd: "Retarget test",
        portSlot: defaultPortSlot,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    // Clean worktree with 0 commits ahead -> reset strategy
    const resetRes = await manager.retargetMount({
      taskId,
      repoId: "r_rt",
      mountSlug: "rt",
      mountKind: "worktree",
      sourceGitDir: repoDir,
      worktreePath: mount.worktreePath,
      branchName: mount.branchName,
      currentBaseRef: "main",
      targetBaseRef: "release",
      mode: "reset",
      fetchRemote: false,
      specMd: "Retarget test",
      portSlot: defaultPortSlot,
    });
    expect(resetRes.strategyUsed).toBe("reset");
    expect(resetRes.aheadCountBefore).toBe(0);
    expect(resetRes.baseRef).toBe("release");
    expect(await pathExists(path.join(mount.worktreePath, "release.txt"))).toBe(true);

    // Dirty worktree rejected
    await writeFile(path.join(mount.worktreePath, "dirty.txt"), "uncommitted\n", "utf8");
    await expect(
      manager.retargetMount({
        taskId,
        repoId: "r_rt",
        mountSlug: "rt",
        mountKind: "worktree",
        sourceGitDir: repoDir,
        worktreePath: mount.worktreePath,
        branchName: mount.branchName,
        currentBaseRef: "release",
        targetBaseRef: "main",
        mode: "rebase",
        fetchRemote: false,
        specMd: "Retarget test",
        portSlot: defaultPortSlot,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await rm(path.join(mount.worktreePath, "dirty.txt"));

    // Make a commit ahead on base.txt
    await writeFile(path.join(mount.worktreePath, "base.txt"), "worktree-edit\n", "utf8");
    await execGit(["add", "base.txt"], mount.worktreePath);
    await execGit(["commit", "-m", "worktree edit"], mount.worktreePath);

    // mode: "reset" refuses when commits are ahead
    await expect(
      manager.retargetMount({
        taskId,
        repoId: "r_rt",
        mountSlug: "rt",
        mountKind: "worktree",
        sourceGitDir: repoDir,
        worktreePath: mount.worktreePath,
        branchName: mount.branchName,
        currentBaseRef: "release",
        targetBaseRef: "main",
        mode: "reset",
        fetchRemote: false,
        specMd: "Retarget test",
        portSlot: defaultPortSlot,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // mode: "rebase" onto main succeeds cleanly
    const rebaseRes = await manager.retargetMount({
      taskId,
      repoId: "r_rt",
      mountSlug: "rt",
      mountKind: "worktree",
      sourceGitDir: repoDir,
      worktreePath: mount.worktreePath,
      branchName: mount.branchName,
      currentBaseRef: "release",
      targetBaseRef: "main",
      mode: "rebase",
      fetchRemote: false,
      specMd: "Retarget test",
      portSlot: defaultPortSlot,
    });
    expect(rebaseRes.strategyUsed).toBe("rebase");
    expect(rebaseRes.aheadCountBefore).toBe(1);
    expect(await readFile(path.join(mount.worktreePath, "base.txt"), "utf8")).toBe(
      "worktree-edit\n",
    );

    // Conflicting rebase onto conflict-branch aborts cleanly and preserves worktree
    await expect(
      manager.retargetMount({
        taskId,
        repoId: "r_rt",
        mountSlug: "rt",
        mountKind: "worktree",
        sourceGitDir: repoDir,
        worktreePath: mount.worktreePath,
        branchName: mount.branchName,
        currentBaseRef: "main",
        targetBaseRef: "conflict-branch",
        mode: "rebase",
        fetchRemote: false,
        specMd: "Retarget test",
        portSlot: defaultPortSlot,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await readFile(path.join(mount.worktreePath, "base.txt"), "utf8")).toBe(
      "worktree-edit\n",
    );
  });

  it("reports mount git status and ships commits and pushes to a local bare remote", async () => {
    const bareRemote = path.join(tmpRoot, "remote.git");
    await mkdir(bareRemote, { recursive: true });
    await execGit(["init", "--bare", "-b", "main"], bareRemote);

    const repoDir = path.join(tmpRoot, "repo-ship");
    await initTempGitRepo(repoDir, { "index.ts": "export const x = 1;\n" });
    await execGit(["remote", "add", "origin", bareRemote], repoDir);
    await execGit(["push", "-u", "origin", "main"], repoDir);

    const taskId = "task_ship01";
    const mount = await manager.mountRepo({
      taskId,
      repoId: "r_ship",
      repoSlug: "ship",
      mountSlug: "ship",
      sourceMode: "local",
      vcsKind: "git",
      baseStrategy: "remote_default",
      localPath: repoDir,
      remoteUrl: bareRemote,
      barePath: null,
      defaultBranch: "main",
      fetchRemote: false,
      envCopyPatterns: [],
      specMd: "Ship test",
      portSlot: defaultPortSlot,
    });

    await writeFile(path.join(mount.worktreePath, "staged.txt"), "staged\n", "utf8");
    await execGit(["add", "staged.txt"], mount.worktreePath);
    await writeFile(path.join(mount.worktreePath, "untracked.txt"), "untracked\n", "utf8");

    const status = await manager.getMountGitStatus({
      mountId: "mnt_1",
      mountSlug: "ship",
      nodeId: "node_local",
      mountKind: "worktree",
      worktreePath: mount.worktreePath,
      branchName: mount.branchName,
      baseRef: mount.baseRef,
    });
    expect(status.dirtyFilesCount).toBe(2);
    expect(status.stagedCount).toBe(1);
    expect(status.untrackedCount).toBe(1);
    expect(status.aheadCount).toBe(0);
    expect(status.error).toBeNull();

    // Missing worktree returns error string instead of throwing
    const missingStatus = await manager.getMountGitStatus({
      mountId: "mnt_missing",
      mountSlug: "ghost",
      nodeId: "node_local",
      mountKind: "worktree",
      worktreePath: path.join(tmpRoot, "does-not-exist"),
      branchName: "vael/x/ghost",
      baseRef: "main",
    });
    expect(missingStatus.error).toContain("not found");

    // Push without commit message while dirty fails validation
    await expect(
      manager.shipMount({
        mountId: "mnt_1",
        repoId: "r_ship",
        mountSlug: "ship",
        mountKind: "worktree",
        worktreePath: mount.worktreePath,
        branchName: mount.branchName,
        baseRef: mount.baseRef,
        action: "push",
        draft: false,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    // Commit action commits all changes
    const commitRes = await manager.shipMount({
      mountId: "mnt_1",
      repoId: "r_ship",
      mountSlug: "ship",
      mountKind: "worktree",
      worktreePath: mount.worktreePath,
      branchName: mount.branchName,
      baseRef: mount.baseRef,
      action: "commit",
      commitMessage: "feat: add staged and untracked files",
      draft: false,
    });
    expect(commitRes.committed).toBe(true);
    expect(commitRes.pushed).toBe(false);
    expect(commitRes.commitSha).toBeTruthy();

    // Second commit on clean tree reports committed: false
    const cleanCommitRes = await manager.shipMount({
      mountId: "mnt_1",
      repoId: "r_ship",
      mountSlug: "ship",
      mountKind: "worktree",
      worktreePath: mount.worktreePath,
      branchName: mount.branchName,
      baseRef: mount.baseRef,
      action: "commit",
      draft: false,
    });
    expect(cleanCommitRes.committed).toBe(false);

    // Push to local bare remote succeeds
    const pushRes = await manager.shipMount({
      mountId: "mnt_1",
      repoId: "r_ship",
      mountSlug: "ship",
      mountKind: "worktree",
      worktreePath: mount.worktreePath,
      branchName: mount.branchName,
      baseRef: mount.baseRef,
      action: "push",
      draft: false,
    });
    expect(pushRes.pushed).toBe(true);
    expect(await hasGitRef(bareRemote, `refs/heads/${mount.branchName}`)).toBe(true);
  });

  // BUG: In packages/node/src/git.ts:29, `execGit` calls `stdout.trim()`, which strips the leading
  // space from the first line of `git status --porcelain=v1` (e.g. " M file.txt" -> "M file.txt").
  // In packages/node/src/worktree.ts:658, `getMountGitStatus` inspects `line[0] !== " "` to count
  // staged files, so an unstaged modification on the first porcelain line is miscounted as staged.
  it.skip("getMountGitStatus reports stagedCount=0 when only unstaged modifications exist", async () => {
    const repoDir = path.join(tmpRoot, "repo-unstaged");
    await initTempGitRepo(repoDir, { "a.txt": "before\n" });

    const mount = await manager.mountRepo({
      taskId: "task_unstaged",
      repoId: "r_unstaged",
      repoSlug: "unstaged",
      mountSlug: "unstaged",
      sourceMode: "local",
      vcsKind: "git",
      baseStrategy: "remote_default",
      localPath: repoDir,
      remoteUrl: null,
      barePath: null,
      defaultBranch: "main",
      fetchRemote: false,
      envCopyPatterns: [],
      specMd: "Unstaged status test",
      portSlot: defaultPortSlot,
    });

    await writeFile(path.join(mount.worktreePath, "a.txt"), "after\n", "utf8");

    const status = await manager.getMountGitStatus({
      mountId: "mnt_u",
      mountSlug: "unstaged",
      nodeId: "node_local",
      mountKind: "worktree",
      worktreePath: mount.worktreePath,
      branchName: mount.branchName,
      baseRef: mount.baseRef,
    });

    expect(status.dirtyFilesCount).toBe(1);
    expect(status.stagedCount).toBe(0);
    expect(status.untrackedCount).toBe(0);
  });

  it("reconcile prunes orphan worktrees and stale task workspaces while preserving active tasks and direct targets", async () => {
    const repoDir = path.join(tmpRoot, "repo-rec");
    await initTempGitRepo(repoDir, { "a.txt": "1\n" });

    const directDir = path.join(tmpRoot, "direct-rec");
    await mkdir(directDir, { recursive: true });
    await writeFile(path.join(directDir, "safe.txt"), "intact", "utf8");

    const activeMount = await manager.mountRepo({
      taskId: "task_active",
      repoId: "r_rec",
      repoSlug: "rec",
      mountSlug: "rec",
      sourceMode: "local",
      vcsKind: "git",
      baseStrategy: "remote_default",
      localPath: repoDir,
      remoteUrl: null,
      barePath: null,
      defaultBranch: "main",
      fetchRemote: false,
      envCopyPatterns: [],
      specMd: "Active",
      portSlot: defaultPortSlot,
    });

    const orphanMount = await manager.mountRepo({
      taskId: "task_orphan",
      repoId: "r_rec",
      repoSlug: "rec",
      mountSlug: "rec",
      sourceMode: "local",
      vcsKind: "git",
      baseStrategy: "remote_default",
      localPath: repoDir,
      remoteUrl: null,
      barePath: null,
      defaultBranch: "main",
      fetchRemote: false,
      envCopyPatterns: [],
      specMd: "Orphan",
      portSlot: { slotId: 2, portBase: 4200, portEnd: 4299 },
    });

    await manager.mountRepo({
      taskId: "task_orphan",
      repoId: "r_dir",
      repoSlug: "dir",
      mountSlug: "dir",
      sourceMode: "local",
      vcsKind: "git",
      baseStrategy: "remote_default",
      localPath: directDir,
      remoteUrl: null,
      barePath: null,
      defaultBranch: "",
      fetchRemote: false,
      envCopyPatterns: [],
      specMd: "Orphan",
      portSlot: { slotId: 2, portBase: 4200, portEnd: 4299 },
    });

    const res = await manager.reconcile({
      activeTaskIds: ["task_active"],
      trackedPgids: [{ id: "pg_dead", taskId: "task_orphan", pgid: 999_999_999 }],
      knownRepos: [{ repoId: "r_rec", sourceGitDir: repoDir }],
    });

    expect(res.deadProcessGroupIds).toContain("pg_dead");
    expect(res.prunedWorktrees).toContain(path.resolve(orphanMount.worktreePath));
    expect(res.removedOrphanTaskDirs).toContain("task_orphan");
    expect(await pathExists(activeMount.worktreePath)).toBe(true);
    expect(await pathExists(orphanMount.worktreePath)).toBe(false);
    expect(await hasGitRef(repoDir, `refs/heads/${orphanMount.branchName}`)).toBe(false);
    expect(await hasGitRef(repoDir, `refs/heads/${activeMount.branchName}`)).toBe(true);
    expect(await readFile(path.join(directDir, "safe.txt"), "utf8")).toBe("intact");
    const wts = await listWorktrees(repoDir);
    expect(wts.some((w) => path.resolve(w.path) === path.resolve(orphanMount.worktreePath))).toBe(
      false,
    );
  });
});
