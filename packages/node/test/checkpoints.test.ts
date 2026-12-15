import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { KeyedAsyncLock } from "@vael/shared/locks";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  captureWorkspaceCheckpoint,
  inspectCheckpointDiff,
  pruneTaskCheckpoints,
  restoreWorkspaceCheckpoint,
} from "../src/checkpoints.js";
import { execGit, hasGitRef } from "../src/git.js";
import { initTempGitRepo, pathExists } from "./helpers.js";

describe("Workspace Checkpoints (capture, inspect, restore, prune)", () => {
  let tmpRoot: string;
  let repoLock: KeyedAsyncLock;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-node-ckpt-"));
    repoLock = new KeyedAsyncLock();
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("captures a pre-run checkpoint without polluting working branch, HEAD, index, or stash, and restores exact state", async () => {
    const repoDir = path.join(tmpRoot, "repo-main");
    await initTempGitRepo(repoDir, {
      ".gitignore": "node_modules/\n.env.secret\n",
      "tracked.txt": "original-tracked\n",
      "staged.txt": "original-staged\n",
      "to-delete.txt": "will-be-deleted\n",
    });

    // Create a gitignored file that must be ignored by checkpoint and preserved across restore
    await mkdir(path.join(repoDir, "node_modules"), { recursive: true });
    await writeFile(path.join(repoDir, "node_modules", "dep.js"), "ignored-dep", "utf8");

    // Create a rich pre-run state: staged edit, unstaged edit, tracked deletion, untracked file
    await writeFile(path.join(repoDir, "staged.txt"), "staged-before-run\n", "utf8");
    await execGit(["add", "staged.txt"], repoDir);
    await writeFile(path.join(repoDir, "tracked.txt"), "unstaged-before-run\n", "utf8");
    await rm(path.join(repoDir, "to-delete.txt"));
    await writeFile(path.join(repoDir, "untracked-pre.txt"), "keep-me-on-restore\n", "utf8");

    const branchBefore = (await execGit(["symbolic-ref", "--short", "HEAD"], repoDir)).stdout;
    const headBefore = (await execGit(["rev-parse", "HEAD"], repoDir)).stdout;
    const statusBefore = (await execGit(["status", "--porcelain=v1"], repoDir)).stdout;
    const stashBefore = (await execGit(["stash", "list"], repoDir)).stdout;

    const captured = await captureWorkspaceCheckpoint(
      {
        taskId: "task/with:chars",
        checkpointId: "ckpt-001",
        mounts: [
          {
            mountId: "mnt_1",
            mountSlug: "repo-main",
            nodeId: "node_local",
            worktreePath: repoDir,
            mountKind: "worktree",
            branchName: "main",
          },
        ],
      },
      repoLock,
    );

    expect(captured.repos).toHaveLength(1);
    const snap = captured.repos[0];
    expect(snap).toBeDefined();
    if (!snap) return;

    expect(snap.skippedReason).toBeNull();
    expect(snap.headSha).toBe(headBefore);
    expect(snap.treeSha).toBeTruthy();
    expect(snap.snapshotCommitSha).toBeTruthy();
    expect(snap.refName).toBe("refs/vael/checkpoints/task_with_chars/ckpt-001");
    expect(await hasGitRef(repoDir, snap.refName ?? "")).toBe(true);

    // Crucial invariant: capturing must NOT modify working branch, HEAD, real index, or stash
    expect((await execGit(["symbolic-ref", "--short", "HEAD"], repoDir)).stdout).toBe(branchBefore);
    expect((await execGit(["rev-parse", "HEAD"], repoDir)).stdout).toBe(headBefore);
    expect((await execGit(["status", "--porcelain=v1"], repoDir)).stdout).toBe(statusBefore);
    expect((await execGit(["stash", "list"], repoDir)).stdout).toBe(stashBefore);
    // Normal branch listing must not include hidden refs/vael/* refs
    const branches = (await execGit(["branch", "--list"], repoDir)).stdout;
    expect(branches).not.toContain("ckpt-001");

    // Inspect diff immediately after capture -> no changes
    const cleanDiff = await inspectCheckpointDiff(
      { taskId: "task/with:chars", snapshots: [snap] },
      repoLock,
    );
    expect(cleanDiff.repos[0]?.hasChanges).toBe(false);
    expect(cleanDiff.repos[0]?.changedFilesCount).toBe(0);
    expect(cleanDiff.repos[0]?.headChanged).toBe(false);

    // Simulate an agent making commits, editing tracked files, and adding untracked files
    await writeFile(path.join(repoDir, "tracked.txt"), "agent-corrupted\n", "utf8");
    await writeFile(path.join(repoDir, "agent-new.txt"), "agent-file\n", "utf8");
    await execGit(["add", "tracked.txt"], repoDir);
    await execGit(["commit", "-m", "agent commit"], repoDir);
    await writeFile(path.join(repoDir, "agent-untracked.txt"), "temp-junk\n", "utf8");

    const dirtyDiff = await inspectCheckpointDiff(
      { taskId: "task/with:chars", snapshots: [snap] },
      repoLock,
    );
    expect(dirtyDiff.repos[0]?.hasChanges).toBe(true);
    expect(dirtyDiff.repos[0]?.headChanged).toBe(true);
    expect((dirtyDiff.repos[0]?.changedFilesCount ?? 0) >= 2).toBe(true);

    // Restore checkpoint
    const restored = await restoreWorkspaceCheckpoint(
      { taskId: "task/with:chars", snapshots: [snap] },
      repoLock,
    );
    expect(restored.restoredSlugs).toEqual(["repo-main"]);
    expect(restored.skippedSlugs).toEqual([]);

    // Verify exact pre-run state is back, post-run commits & files are gone, gitignored preserved
    expect((await execGit(["rev-parse", "HEAD"], repoDir)).stdout).toBe(headBefore);
    expect(await readFile(path.join(repoDir, "tracked.txt"), "utf8")).toBe("unstaged-before-run\n");
    expect(await readFile(path.join(repoDir, "staged.txt"), "utf8")).toBe("staged-before-run\n");
    expect(await readFile(path.join(repoDir, "untracked-pre.txt"), "utf8")).toBe(
      "keep-me-on-restore\n",
    );
    expect(await pathExists(path.join(repoDir, "to-delete.txt"))).toBe(false);
    expect(await pathExists(path.join(repoDir, "agent-new.txt"))).toBe(false);
    expect(await pathExists(path.join(repoDir, "agent-untracked.txt"))).toBe(false);
    expect(await readFile(path.join(repoDir, "node_modules", "dep.js"), "utf8")).toBe(
      "ignored-dep",
    );

    // After restore, diff against the same checkpoint reports no changes
    const postRestoreDiff = await inspectCheckpointDiff(
      { taskId: "task/with:chars", snapshots: [snap] },
      repoLock,
    );
    expect(postRestoreDiff.repos[0]?.hasChanges).toBe(false);
    expect(postRestoreDiff.repos[0]?.changedFilesCount).toBe(0);
    expect(postRestoreDiff.repos[0]?.headChanged).toBe(false);
  });

  it("detects pushedAheadOfCheckpoint when commits after the checkpoint have been pushed to upstream", async () => {
    const bareRemote = path.join(tmpRoot, "remote.git");
    await mkdir(bareRemote, { recursive: true });
    await execGit(["init", "--bare", "-b", "main"], bareRemote);

    const repoDir = path.join(tmpRoot, "repo-pushed");
    await initTempGitRepo(repoDir, { "app.txt": "v1\n" });
    await execGit(["remote", "add", "origin", bareRemote], repoDir);
    await execGit(["push", "-u", "origin", "main"], repoDir);

    const { repos } = await captureWorkspaceCheckpoint(
      {
        taskId: "task_push_detect",
        checkpointId: "ckpt_before_push",
        mounts: [
          {
            mountId: "mnt_p",
            mountSlug: "repo-pushed",
            nodeId: "node_local",
            worktreePath: repoDir,
            mountKind: "worktree",
            branchName: "main",
          },
        ],
      },
      repoLock,
    );
    const snap = repos[0];
    expect(snap).toBeDefined();
    if (!snap) return;

    await writeFile(path.join(repoDir, "app.txt"), "v2\n", "utf8");
    await execGit(["add", "app.txt"], repoDir);
    await execGit(["commit", "-m", "v2"], repoDir);
    await execGit(["push", "origin", "main"], repoDir);

    const preview = await inspectCheckpointDiff(
      { taskId: "task_push_detect", snapshots: [snap] },
      repoLock,
    );
    expect(preview.repos[0]?.headChanged).toBe(true);
    expect(preview.repos[0]?.pushedAheadOfCheckpoint).toBe(true);
  });

  it("skips direct mounts, non-Git directories, and missing worktrees gracefully across capture, inspect, and restore", async () => {
    const plainDir = path.join(tmpRoot, "plain-dir");
    await mkdir(plainDir, { recursive: true });
    await writeFile(path.join(plainDir, "note.txt"), "plain", "utf8");

    const missingDir = path.join(tmpRoot, "does-not-exist");

    const captured = await captureWorkspaceCheckpoint(
      {
        taskId: "task_skip",
        checkpointId: "ckpt_skip",
        mounts: [
          {
            mountId: "m1",
            mountSlug: "direct-mount",
            nodeId: "node_local",
            worktreePath: plainDir,
            mountKind: "direct",
            branchName: "",
          },
          {
            mountId: "m2",
            mountSlug: "plain-non-git",
            nodeId: "node_local",
            worktreePath: plainDir,
            mountKind: "worktree",
            branchName: "",
          },
          {
            mountId: "m3",
            mountSlug: "missing-wt",
            nodeId: "node_local",
            worktreePath: missingDir,
            mountKind: "worktree",
            branchName: "main",
          },
        ],
      },
      repoLock,
    );

    expect(captured.repos.map((r) => [r.mountSlug, r.skippedReason])).toEqual([
      ["direct-mount", "non_git"],
      ["plain-non-git", "non_git"],
      ["missing-wt", "missing_worktree"],
    ]);

    const diff = await inspectCheckpointDiff(
      { taskId: "task_skip", snapshots: captured.repos },
      repoLock,
    );
    expect(diff.repos.every((r) => !r.hasChanges && r.skippedReason !== null)).toBe(true);

    const restore = await restoreWorkspaceCheckpoint(
      { taskId: "task_skip", snapshots: captured.repos },
      repoLock,
    );
    expect(restore.restoredSlugs).toEqual([]);
    expect(restore.skippedSlugs).toEqual([
      { mountSlug: "direct-mount", reason: "non_git" },
      { mountSlug: "plain-non-git", reason: "non_git" },
      { mountSlug: "missing-wt", reason: "missing_worktree" },
    ]);
  });

  it("prunes hidden checkpoint refs for a specific task without deleting other tasks' checkpoints or normal branches", async () => {
    const repoDir = path.join(tmpRoot, "repo-prune");
    await initTempGitRepo(repoDir, { "f.txt": "v1\n" });
    await execGit(["branch", "feature-keep"], repoDir);

    const mount = {
      mountId: "m1",
      mountSlug: "repo-prune",
      nodeId: "node_local",
      worktreePath: repoDir,
      mountKind: "worktree" as const,
      branchName: "main",
    };

    const ckptA1 = await captureWorkspaceCheckpoint(
      { taskId: "task_1", checkpointId: "c1", mounts: [mount] },
      repoLock,
    );
    const ckptA2 = await captureWorkspaceCheckpoint(
      { taskId: "task_1", checkpointId: "c2", mounts: [mount] },
      repoLock,
    );
    // Prefix-similar task ID must NOT be affected when pruning task_1
    const ckptB1 = await captureWorkspaceCheckpoint(
      { taskId: "task_10", checkpointId: "c1", mounts: [mount] },
      repoLock,
    );

    const refA1 = ckptA1.repos[0]?.refName ?? "";
    const refA2 = ckptA2.repos[0]?.refName ?? "";
    const refB1 = ckptB1.repos[0]?.refName ?? "";

    expect(await hasGitRef(repoDir, refA1)).toBe(true);
    expect(await hasGitRef(repoDir, refA2)).toBe(true);
    expect(await hasGitRef(repoDir, refB1)).toBe(true);

    await pruneTaskCheckpoints(
      { taskId: "task_1", worktreePaths: [repoDir, path.join(tmpRoot, "missing-dir")] },
      repoLock,
    );

    expect(await hasGitRef(repoDir, refA1)).toBe(false);
    expect(await hasGitRef(repoDir, refA2)).toBe(false);
    expect(await hasGitRef(repoDir, refB1)).toBe(true);
    expect(await hasGitRef(repoDir, "refs/heads/main")).toBe(true);
    expect(await hasGitRef(repoDir, "refs/heads/feature-keep")).toBe(true);
  });
});
