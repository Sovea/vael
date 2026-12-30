import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BRAND, shortTaskId, VaelError } from "@vael/shared";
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
    await manager.trashReaper.dispose();
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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
    const composePrefix = BRAND.cli.replace(/[^a-z0-9]/gi, "_") || "vael";
    expect(envContent).toContain(`COMPOSE_PROJECT_NAME=${composePrefix}_${shortTaskId(taskId)}`);

    expect(await readFile(path.join(res.taskDir, "spec.md"), "utf8")).toBe(
      "# Task Alpha\nBuild widget",
    );
    expect(await pathExists(path.join(res.workspaceDir, `.${BRAND.cli}-context.md`))).toBe(true);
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

    const expectedBaseBranch = `${BRAND.branchPrefix}/${shortTaskId(taskId)}/api`;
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

    expect(firstMount.barePath).toBe(path.join(dataDir, "repo-pool", "svc.git"));
    expect(
      (await readFile(path.join(firstMount.worktreePath, "v.txt"), "utf8")).replace(/\r\n/g, "\n"),
    ).toBe("v1\n");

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
    expect(
      (await readFile(path.join(secondMount.worktreePath, "v.txt"), "utf8")).replace(/\r\n/g, "\n"),
    ).toBe("v2\n");

    // Missing both localPath and remoteUrl should fail with GIT_ERROR
    await expect(
      manager.mountRepo({
        taskId: "task_bare_fail",
        repoId: "repo_missing",
        repoSlug: "missing",
        mountSlug: "missing",
        sourceMode: "bare_pool",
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

  it("unmountRepo is idempotent, and mountRepo rejects plain folders without touching them", async () => {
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

    await expect(
      manager.mountRepo({
        taskId,
        repoId: "repo_plain",
        repoSlug: "plain-docs",
        mountSlug: "plain-docs",
        sourceMode: "local",
        baseStrategy: "remote_default",
        localPath: plainDir,
        remoteUrl: null,
        barePath: null,
        defaultBranch: "main",
        fetchRemote: false,
        envCopyPatterns: [],
        specMd: "Unmount test",
        portSlot: defaultPortSlot,
      }),
    ).rejects.toThrow(/not a Git repository.*git init/i);
    expect(
      await pathExists(path.join(manager.getWorkspaceDir(taskId), "repos", "plain-docs")),
    ).toBe(false);

    // First unmount removes worktree and deletes branch when deleteBranch: true
    await manager.unmountRepo({
      taskId,
      repoId: "repo_git",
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
        sourceGitDir: gitRepo,
        worktreePath: wtMount.worktreePath,
        branchName: wtMount.branchName,
        deleteBranch: true,
      }),
    ).resolves.toBeUndefined();

    expect(await readFile(path.join(plainDir, "important.txt"), "utf8")).toBe("do not delete me");
  });

  it("cleanupTask removes worktrees/workspace, respects mode & deleteBranches, preserves artifacts/spec and symlink targets", async () => {
    const repoKilled = path.join(tmpRoot, "repo-killed");
    await initTempGitRepo(repoKilled, { "k.txt": "k\n" });

    const repoCompleted = path.join(tmpRoot, "repo-completed");
    await initTempGitRepo(repoCompleted, { "c.txt": "c\n" });

    const linkTarget = path.join(tmpRoot, "outside-dir");
    await mkdir(linkTarget, { recursive: true });
    await writeFile(path.join(linkTarget, "keep.txt"), "outside-safe", "utf8");

    // 1. Killed task with deleteBranches: true
    const killedTaskId = "task_kill01";
    const mKilled = await manager.mountRepo({
      taskId: killedTaskId,
      repoId: "r_kill",
      repoSlug: "killed",
      mountSlug: "killed",
      sourceMode: "local",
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
    // A stray symlink inside workspace/repos must be unlinked without touching its target
    await symlink(
      linkTarget,
      path.join(manager.getWorkspaceDir(killedTaskId), "repos", "stray-link"),
      "dir",
    );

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
          sourceGitDir: repoKilled,
          worktreePath: mKilled.worktreePath,
          branchName: mKilled.branchName,
        },
      ],
    });

    expect(killRes.killedPgids).toEqual([spawned.pgid]);
    expect(isProcessGroupAlive(spawned.pgid)).toBe(false);
    expect(killRes.deletedBranches).toEqual([mKilled.branchName]);
    expect(killRes.removedWorkspace).toBe(true);
    expect(await hasGitRef(repoKilled, `refs/heads/${mKilled.branchName}`)).toBe(false);
    expect(await pathExists(manager.getWorkspaceDir(killedTaskId))).toBe(false);
    expect(await pathExists(path.join(manager.getTaskDir(killedTaskId), "tmp"))).toBe(false);
    // Preserved files & symlink targets outside the workspace
    expect(await readFile(artifactFile, "utf8")).toBe("keep artifact");
    expect(await readFile(path.join(manager.getTaskDir(killedTaskId), "spec.md"), "utf8")).toBe(
      "Kill spec",
    );
    expect(await readFile(path.join(linkTarget, "keep.txt"), "utf8")).toBe("outside-safe");

    // 2. Completed task defaults to prune_merged: preserves branches with unmerged commits
    //    even when deleteBranches: true, while pruning already-merged branches.
    const doneTaskId = "task_done01";
    const mDone = await manager.mountRepo({
      taskId: doneTaskId,
      repoId: "r_done",
      repoSlug: "done",
      mountSlug: "done",
      sourceMode: "local",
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
    await writeFile(path.join(mDone.worktreePath, "unmerged.txt"), "keep me\n", "utf8");
    await execGit(["add", "unmerged.txt"], mDone.worktreePath);
    await execGit(["commit", "-m", "unmerged work"], mDone.worktreePath);

    const doneRes = await manager.cleanupTask({
      taskId: doneTaskId,
      mode: "completed",
      deleteBranches: true,
      pgids: [],
      mounts: [
        {
          repoId: "r_done",
          sourceGitDir: repoCompleted,
          worktreePath: mDone.worktreePath,
          branchName: mDone.branchName,
        },
      ],
    });

    expect(doneRes.deletedBranches).toEqual([]);
    expect(doneRes.preservedBranches).toEqual([{ branchName: mDone.branchName, aheadCount: 1 }]);
    expect(await hasGitRef(repoCompleted, `refs/heads/${mDone.branchName}`)).toBe(true);
  });

  it("protects edits made between the hub check and node cleanup even when Git hides untracked files", async () => {
    const sourceGitDir = path.join(tmpRoot, "late");
    await initTempGitRepo(sourceGitDir, { "a.txt": "clean" });
    await execGit(["config", "status.showUntrackedFiles", "no"], sourceGitDir);
    const taskId = "task_late";
    const { worktreePath, branchName } = await manager.mountRepo({
      taskId,
      repoId: "r",
      repoSlug: "late",
      mountSlug: "late",
      sourceMode: "local",
      baseStrategy: "remote_default",
      localPath: sourceGitDir,
      remoteUrl: null,
      barePath: null,
      defaultBranch: "main",
      fetchRemote: false,
      envCopyPatterns: [],
      specMd: "",
      portSlot: defaultPortSlot,
    });
    const file = path.join(worktreePath, "late.txt");
    await writeFile(file, "still here");
    const command = {
      taskId,
      mode: "completed" as const,
      deleteBranches: false,
      branchCleanupPolicy: "keep" as const,
      pgids: [],
      mounts: [{ repoId: "r", sourceGitDir, worktreePath, branchName }],
    };
    await expect(manager.cleanupTask(command)).rejects.toThrow(/safely remove/);
    expect(await readFile(file, "utf8")).toBe("still here");
    await manager.cleanupTask({ ...command, force: true });
    await manager.cleanupTask(command);
    expect(await pathExists(worktreePath)).toBe(false);
    expect(await hasGitRef(sourceGitDir, `refs/heads/${branchName}`)).toBe(true);
  });

  it("retargetMount resets clean mounts, rebases commits ahead, aborts on conflict, and guards dirty mounts", async () => {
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

    // Clean worktree with 0 commits ahead -> reset strategy
    const resetRes = await manager.retargetMount({
      taskId,
      repoId: "r_rt",
      mountSlug: "rt",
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

  it("reports mount git status before and after committing and pushing", async () => {
    const bareRemote = path.join(tmpRoot, "remote.git");
    await mkdir(bareRemote, { recursive: true });
    await execGit(["init", "--bare", "-b", "main"], bareRemote);

    const repoDir = path.join(tmpRoot, "repo-status");
    await initTempGitRepo(repoDir, { "index.ts": "export const x = 1;\n" });
    await execGit(["remote", "add", "origin", bareRemote], repoDir);
    await execGit(["push", "-u", "origin", "main"], repoDir);

    const taskId = "task_status01";
    const mount = await manager.mountRepo({
      taskId,
      repoId: "r_status",
      repoSlug: "status",
      mountSlug: "status",
      sourceMode: "local",
      baseStrategy: "remote_default",
      localPath: repoDir,
      remoteUrl: bareRemote,
      barePath: null,
      defaultBranch: "main",
      fetchRemote: false,
      envCopyPatterns: [],
      specMd: "Git status test",
      portSlot: defaultPortSlot,
    });

    await writeFile(path.join(mount.worktreePath, "staged.txt"), "staged\n", "utf8");
    await execGit(["add", "staged.txt"], mount.worktreePath);
    await writeFile(path.join(mount.worktreePath, "untracked.txt"), "untracked\n", "utf8");

    const status = await manager.getMountGitStatus({
      mountId: "mnt_1",
      mountSlug: "status",
      nodeId: "node_local",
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
      worktreePath: path.join(tmpRoot, "does-not-exist"),
      branchName: "vael/x/ghost",
      baseRef: "main",
    });
    expect(missingStatus.error).toContain("not found");

    // Committing and pushing from the worktree is reflected in the status
    await execGit(["add", "-A"], mount.worktreePath);
    await execGit(["commit", "-m", "feat: add staged and untracked files"], mount.worktreePath);
    await execGit(["push", "-u", "origin", mount.branchName], mount.worktreePath);
    expect(await hasGitRef(bareRemote, `refs/heads/${mount.branchName}`)).toBe(true);

    const pushedStatus = await manager.getMountGitStatus({
      mountId: "mnt_1",
      mountSlug: "status",
      nodeId: "node_local",
      worktreePath: mount.worktreePath,
      branchName: mount.branchName,
      baseRef: mount.baseRef,
    });
    expect(pushedStatus.dirtyFilesCount).toBe(0);
    expect(pushedStatus.aheadCount).toBe(1);
    expect(pushedStatus.hasUpstream).toBe(true);
    expect(pushedStatus.error).toBeNull();
  });

  // Regression: porcelain output must not be trimmed, or a leading ' ' (unstaged) is lost.
  it("getMountGitStatus reports stagedCount=0 when only unstaged modifications exist", async () => {
    const repoDir = path.join(tmpRoot, "repo-unstaged");
    await initTempGitRepo(repoDir, { "a.txt": "before\n" });

    const mount = await manager.mountRepo({
      taskId: "task_unstaged",
      repoId: "r_unstaged",
      repoSlug: "unstaged",
      mountSlug: "unstaged",
      sourceMode: "local",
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
      worktreePath: mount.worktreePath,
      branchName: mount.branchName,
      baseRef: mount.baseRef,
    });

    expect(status.dirtyFilesCount).toBe(1);
    expect(status.stagedCount).toBe(0);
    expect(status.untrackedCount).toBe(0);
  });

  it("only unlinks matching legacy mounts and never projects instructions through leftover links", async () => {
    const taskId = "task_legacy";
    const source = path.join(tmpRoot, "original");
    const other = path.join(tmpRoot, "other");
    const workspace = manager.getWorkspaceDir(taskId);
    const repos = path.join(workspace, "repos");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    await mkdir(source);
    await mkdir(other);
    await mkdir(path.join(repos, "directory"), { recursive: true });
    await writeFile(path.join(source, "AGENTS.md"), "Private instructions");
    await symlink(source, path.join(repos, "legacy"), linkType);
    await symlink(other, path.join(repos, "retargeted"), linkType);
    await symlink(source, path.join(repos, "untracked"), linkType);
    await symlink(source, path.join(workspace, "outside"), linkType);
    const legacyDirectMounts = ["legacy", "retargeted", "directory", "../outside"].map(
      (mountSlug) => ({
        taskId,
        mountSlug,
        worktreePath: path.join(repos, mountSlug),
      }),
    );
    const request = {
      activeTaskIds: [taskId],
      knownRepos: [{ repoId: "r_legacy", sourceGitDir: source, legacyDirectMounts }],
      trackedPgids: [],
    };
    await manager.reconcile(request);
    await manager.reconcile(request);
    await expect(lstat(path.join(repos, "legacy"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readlink(path.join(repos, "retargeted"))).toBe(other);
    expect(await readlink(path.join(repos, "untracked"))).toBe(source);
    expect(await readlink(path.join(workspace, "outside"))).toBe(source);
    expect((await lstat(path.join(repos, "directory"))).isDirectory()).toBe(true);
    expect(await readFile(path.join(source, "AGENTS.md"), "utf8")).toBe("Private instructions");
    await manager.ensureTaskWorkspace({ taskId, specMd: "", portSlot: defaultPortSlot });
    const index = await readFile(path.join(workspace, "AGENTS.md"), "utf8");
    expect(index).toContain("repos/directory/");
    expect(index).not.toContain("repos/untracked/");
    expect(index).not.toContain("repos/retargeted/");
  });

  it("reconcile prunes orphan worktrees and stale task workspaces while preserving active tasks and symlink targets", async () => {
    const repoDir = path.join(tmpRoot, "repo-rec");
    await initTempGitRepo(repoDir, { "a.txt": "1\n" });

    const linkTarget = path.join(tmpRoot, "outside-rec");
    await mkdir(linkTarget, { recursive: true });
    await writeFile(path.join(linkTarget, "safe.txt"), "intact", "utf8");

    const activeMount = await manager.mountRepo({
      taskId: "task_active",
      repoId: "r_rec",
      repoSlug: "rec",
      mountSlug: "rec",
      sourceMode: "local",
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

    await symlink(
      linkTarget,
      path.join(manager.getWorkspaceDir("task_orphan"), "repos", "stray-link"),
      "dir",
    );

    const canonicalOrphanWorktree = await realpath(orphanMount.worktreePath);
    const res = await manager.reconcile({
      activeTaskIds: ["task_active"],
      trackedPgids: [{ id: "pg_dead", taskId: "task_orphan", pgid: 999_999_999 }],
      knownRepos: [{ repoId: "r_rec", sourceGitDir: repoDir }],
    });

    expect(res.deadProcessGroupIds).toContain("pg_dead");
    expect(res.prunedWorktrees).toContain(canonicalOrphanWorktree);
    expect(res.removedOrphanTaskDirs).toContain("task_orphan");
    expect(await pathExists(activeMount.worktreePath)).toBe(true);
    expect(await pathExists(orphanMount.worktreePath)).toBe(false);
    expect(await hasGitRef(repoDir, `refs/heads/${orphanMount.branchName}`)).toBe(false);
    expect(await hasGitRef(repoDir, `refs/heads/${activeMount.branchName}`)).toBe(true);
    expect(await readFile(path.join(linkTarget, "safe.txt"), "utf8")).toBe("intact");
    const wts = await listWorktrees(repoDir);
    expect(wts.some((w) => path.resolve(w.path) === canonicalOrphanWorktree)).toBe(false);
  });

  it("reconciles orphan worktrees even when dataDir traverses a symlinked path (e.g. macOS /var -> /private/var)", async () => {
    const repoDir = path.join(tmpRoot, "repo-sym");
    await initTempGitRepo(repoDir, { "README.md": "sym" });

    const realDataDir = path.join(tmpRoot, "real-data-dir");
    const linkedDataDir = path.join(tmpRoot, "linked-data-dir");
    await mkdir(realDataDir, { recursive: true });
    await symlink(realDataDir, linkedDataDir, "dir");

    const symlinkManager = new WorktreeManager(linkedDataDir);
    const orphanMount = await symlinkManager.mountRepo({
      taskId: "task_sym_orphan",
      repoId: "r_sym",
      repoSlug: "sym",
      mountSlug: "sym",
      sourceMode: "local",
      baseStrategy: "remote_default",
      localPath: repoDir,
      remoteUrl: null,
      barePath: null,
      defaultBranch: "main",
      fetchRemote: false,
      envCopyPatterns: [],
      specMd: "Symlink Orphan",
      portSlot: defaultPortSlot,
    });
    const canonicalOrphan = await realpath(orphanMount.worktreePath);

    const res = await symlinkManager.reconcile({
      activeTaskIds: [],
      trackedPgids: [],
      knownRepos: [{ repoId: "r_sym", sourceGitDir: repoDir }],
    });

    expect(res.prunedWorktrees).toContain(canonicalOrphan);
    expect(res.removedOrphanTaskDirs).toContain("task_sym_orphan");
    expect(await pathExists(orphanMount.worktreePath)).toBe(false);
    expect(await hasGitRef(repoDir, `refs/heads/${orphanMount.branchName}`)).toBe(false);
  });

  it("mounts local checkout in direct mode and never deletes source files or branches on unmount, kill, or reconcile", async () => {
    const repoDir = path.join(tmpRoot, "repo-direct");
    await initTempGitRepo(repoDir, {
      "README.md": "# Local repo\n",
      "AGENTS.md": "Use strict mode\n",
    });
    await execGit(["checkout", "-b", "feat/user-local"], repoDir);
    await writeFile(path.join(repoDir, "uncommitted.txt"), "precious local work\n", "utf8");

    const mount = await manager.mountRepo({
      taskId: "task_direct_1",
      repoId: "r_direct",
      repoSlug: "local-app",
      mountSlug: "local-app",
      mountMode: "direct",
      sourceMode: "local",
      baseStrategy: "remote_default",
      localPath: repoDir,
      remoteUrl: null,
      barePath: null,
      defaultBranch: "main",
      fetchRemote: false,
      envCopyPatterns: [],
      specMd: "Work directly in local checkout",
      portSlot: defaultPortSlot,
    });

    expect(mount.mountMode).toBe("direct");
    expect(mount.branchName).toBe("feat/user-local");
    expect(mount.discoveredInstructions).toEqual(["repos/local-app/AGENTS.md"]);
    expect((await lstat(mount.worktreePath)).isSymbolicLink()).toBe(true);
    expect(await realpath(mount.worktreePath)).toBe(await realpath(repoDir));

    // Re-running ensureTaskWorkspace preserves tracked direct mount projection
    await manager.ensureTaskWorkspace({
      taskId: "task_direct_1",
      specMd: "Work directly in local checkout",
      portSlot: defaultPortSlot,
    });
    const wsAgents = await readFile(
      path.join(manager.getWorkspaceDir("task_direct_1"), "AGENTS.md"),
      "utf8",
    );
    expect(wsAgents).toContain("repos/local-app/");
    expect(wsAgents).toContain("local checkout");

    // Unmount only unlinks the workspace symlink — local checkout, dirty file, and branch stay intact
    await manager.unmountRepo({
      taskId: "task_direct_1",
      repoId: "r_direct",
      sourceGitDir: repoDir,
      worktreePath: mount.worktreePath,
      branchName: mount.branchName,
      mountMode: "direct",
      deleteBranch: true,
    });
    await expect(lstat(mount.worktreePath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(path.join(repoDir, "uncommitted.txt"), "utf8")).toBe(
      "precious local work\n",
    );
    expect(await hasGitRef(repoDir, "refs/heads/feat/user-local")).toBe(true);

    // Re-mount and test cleanupTask(killed, deleteBranches=true) and reconcile(orphan)
    const mount2 = await manager.mountRepo({
      taskId: "task_direct_2",
      repoId: "r_direct",
      repoSlug: "local-app",
      mountSlug: "local-app",
      mountMode: "direct",
      sourceMode: "local",
      baseStrategy: "remote_default",
      localPath: repoDir,
      remoteUrl: null,
      barePath: null,
      defaultBranch: "main",
      fetchRemote: false,
      envCopyPatterns: [],
      specMd: "Kill safety check",
      portSlot: defaultPortSlot,
    });

    await manager.cleanupTask({
      taskId: "task_direct_2",
      mode: "killed",
      force: false,
      deleteBranches: true,
      mounts: [
        {
          repoId: "r_direct",
          sourceGitDir: repoDir,
          worktreePath: mount2.worktreePath,
          branchName: mount2.branchName,
          mountMode: "direct",
        },
      ],
      pgids: [],
    });

    expect(await pathExists(mount2.worktreePath)).toBe(false);
    expect(await readFile(path.join(repoDir, "uncommitted.txt"), "utf8")).toBe(
      "precious local work\n",
    );
    expect(await hasGitRef(repoDir, "refs/heads/feat/user-local")).toBe(true);

    // Orphan direct-mount workspace cleaned by reconcile also preserves local checkout
    const mount3 = await manager.mountRepo({
      taskId: "task_direct_orphan",
      repoId: "r_direct",
      repoSlug: "local-app",
      mountSlug: "local-app",
      mountMode: "direct",
      sourceMode: "local",
      baseStrategy: "remote_default",
      localPath: repoDir,
      remoteUrl: null,
      barePath: null,
      defaultBranch: "main",
      fetchRemote: false,
      envCopyPatterns: [],
      specMd: "Orphan safety check",
      portSlot: defaultPortSlot,
    });
    const rec = await manager.reconcile({
      activeTaskIds: [],
      trackedPgids: [],
      knownRepos: [{ repoId: "r_direct", sourceGitDir: repoDir }],
    });
    expect(rec.removedOrphanTaskDirs).toContain("task_direct_orphan");
    expect(await pathExists(mount3.worktreePath)).toBe(false);
    expect(await readFile(path.join(repoDir, "uncommitted.txt"), "utf8")).toBe(
      "precious local work\n",
    );
    expect(await hasGitRef(repoDir, "refs/heads/feat/user-local")).toBe(true);
  });
});
