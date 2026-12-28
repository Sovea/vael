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

  async function setupSubmodule() {
    const child = path.join(tmpRoot, "child");
    const parent = path.join(tmpRoot, "parent");
    const link = "modules/shared app";
    await initTempGitRepo(child, { "core.txt": "original", ".gitignore": ".private\n" });
    await initTempGitRepo(parent, { "app.txt": "parent" });
    await execGit(["-c", "protocol.file.allow=always", "submodule", "add", child, link], parent);
    await execGit(["commit", "-m", "Pin child"], parent);
    const worktreePath = path.join(tmpRoot, "worktree");
    await execGit(["worktree", "add", "-b", "task", worktreePath], parent);
    const mount = {
      mountId: "m",
      mountSlug: "app",
      nodeId: "local",
      worktreePath,
      branchName: "task",
    };
    const input = { taskId: "t", checkpointId: "c", mounts: [mount] };
    return { input, worktreePath, link, childPath: path.join(worktreePath, link) };
  }

  it("keeps an uninitialized submodule gitlink in a linked worktree without fetching it", async () => {
    const { input, worktreePath, link, childPath } = await setupSubmodule();
    const { repos } = await captureWorkspaceCheckpoint(input, repoLock);
    const snap = repos[0];
    if (!snap?.treeSha) throw new Error("Expected a parent snapshot");
    const pinned = (await execGit(["ls-tree", "HEAD", "--", link], worktreePath)).stdout;
    expect(pinned).toMatch(/^160000 commit /);
    expect((await execGit(["ls-tree", snap.treeSha, "--", link], worktreePath)).stdout).toBe(
      pinned,
    );
    expect(await pathExists(path.join(childPath, ".git"))).toBe(false);
    expect((await execGit(["status", "--porcelain"], worktreePath)).stdout).toBe("");
  });

  it("captures, compares, restores and prunes submodule edits independently of the parent pin", async () => {
    const { input, worktreePath, link, childPath } = await setupSubmodule();
    await execGit(
      ["-c", "protocol.file.allow=always", "submodule", "update", "--init"],
      worktreePath,
    );
    const file = path.join(childPath, "core.txt");
    const added = path.join(childPath, "new.txt");
    const head = (await execGit(["rev-parse", "HEAD"], childPath)).stdout;
    await writeFile(file, "before");
    await writeFile(added, "also before");
    const { repos: snapshots } = await captureWorkspaceCheckpoint(input, repoLock);
    const request = { taskId: input.taskId, snapshots };
    const inspect = async () => (await inspectCheckpointDiff(request, repoLock)).repos[0];
    await writeFile(path.join(childPath, ".private"), "ignored");
    expect(await inspect()).toMatchObject({ hasChanges: false });
    await writeFile(file, "after");
    await rm(added);
    expect(await inspect()).toMatchObject({ hasChanges: true, headChanged: false });
    expect((await execGit(["rev-parse", "HEAD"], childPath)).stdout).toBe(head);
    expect(
      (await execGit(["rev-parse", `${snapshots[0]?.treeSha}:${link}`], worktreePath)).stdout,
    ).toBe(head);
    expect((await restoreWorkspaceCheckpoint(request, repoLock)).restoredSlugs).toEqual(["app"]);
    expect(await readFile(file, "utf8")).toBe("before");
    expect(await readFile(added, "utf8")).toBe("also before");
    expect(await readFile(path.join(childPath, ".private"), "utf8")).toBe("ignored");
    expect(await inspect()).toMatchObject({ hasChanges: false });
    const refs = async () =>
      (await execGit(["for-each-ref", "refs/vael/checkpoints"], childPath)).stdout;
    expect(await refs()).toContain("refs/vael/checkpoints/t/");
    await pruneTaskCheckpoints({ taskId: input.taskId, worktreePaths: [worktreePath] }, repoLock);
    expect(await refs()).toBe("");
  });

  it("protects edits made in a submodule initialized after the checkpoint", async () => {
    const { input, worktreePath, childPath } = await setupSubmodule();
    const { repos: snapshots } = await captureWorkspaceCheckpoint(input, repoLock);
    await execGit(
      ["-c", "protocol.file.allow=always", "submodule", "update", "--init"],
      worktreePath,
    );
    const file = path.join(childPath, "core.txt");
    await writeFile(file, "new work");
    await writeFile(path.join(worktreePath, "app.txt"), "parent change");
    const request = { taskId: input.taskId, snapshots };
    expect((await inspectCheckpointDiff(request, repoLock)).repos[0]?.changedFilesCount).toBe(2);
    await expect(restoreWorkspaceCheckpoint(request, repoLock)).rejects.toThrow(
      /modified submodule/,
    );
    expect(await readFile(file, "utf8")).toBe("new work");
    expect(await readFile(path.join(worktreePath, "app.txt"), "utf8")).toBe("parent change");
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

  it("skips non-Git directories and missing worktrees gracefully across capture, inspect, and restore", async () => {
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
            mountId: "m2",
            mountSlug: "plain-non-git",
            nodeId: "node_local",
            worktreePath: plainDir,
            branchName: "",
          },
          {
            mountId: "m3",
            mountSlug: "missing-wt",
            nodeId: "node_local",
            worktreePath: missingDir,
            branchName: "main",
          },
        ],
      },
      repoLock,
    );

    expect(captured.repos.map((r) => [r.mountSlug, r.skippedReason])).toEqual([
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

  it("handles clean fast path, staged-only edits, tracked-but-ignored edits, and moved submodule gitlinks accurately", async () => {
    const { input, worktreePath, link, childPath } = await setupSubmodule();
    await execGit(
      ["-c", "protocol.file.allow=always", "submodule", "update", "--init"],
      worktreePath,
    );

    // 1. Clean repo fast path matches HEAD^{tree}
    const cleanHeadTree = (await execGit(["rev-parse", "HEAD^{tree}"], worktreePath)).stdout;
    const cleanSnap = (await captureWorkspaceCheckpoint(input, repoLock)).repos[0];
    expect(cleanSnap?.treeSha).toBe(cleanHeadTree);

    // 2. Staged-only change (worktree clean relative to index)
    await writeFile(path.join(worktreePath, "app.txt"), "staged-only\n", "utf8");
    await execGit(["add", "app.txt"], worktreePath);
    const stagedSnap = (
      await captureWorkspaceCheckpoint({ ...input, checkpointId: "c-staged" }, repoLock)
    ).repos[0];
    expect(stagedSnap?.treeSha).not.toBe(cleanHeadTree);
    const stagedDiff = await inspectCheckpointDiff(
      { taskId: input.taskId, snapshots: stagedSnap ? [stagedSnap] : [] },
      repoLock,
    );
    expect(stagedDiff.repos[0]?.hasChanges).toBe(false);

    // 3. Tracked file that now matches .gitignore still captures modifications cleanly
    await writeFile(path.join(worktreePath, ".gitignore"), "app.txt\n", "utf8");
    await writeFile(path.join(worktreePath, "app.txt"), "ignored-but-tracked-edit\n", "utf8");
    const ignoredTrackedDiff = await inspectCheckpointDiff(
      { taskId: input.taskId, snapshots: stagedSnap ? [stagedSnap] : [] },
      repoLock,
    );
    expect(ignoredTrackedDiff.repos[0]?.hasChanges).toBe(true);
    expect(ignoredTrackedDiff.repos[0]?.changedFilesCount).toBe(2);

    // 4. Reset superproject clean, then advance submodule HEAD commit (clean inside submodule)
    await restoreWorkspaceCheckpoint(
      { taskId: input.taskId, snapshots: cleanSnap ? [cleanSnap] : [] },
      repoLock,
    );
    await writeFile(path.join(childPath, "core.txt"), "submodule-v2\n", "utf8");
    await execGit(["add", "core.txt"], childPath);
    await execGit(
      ["-c", "user.name=Test", "-c", "user.email=test@vael.dev", "commit", "-m", "sub v2"],
      childPath,
    );
    const newSubHead = (await execGit(["rev-parse", "HEAD"], childPath)).stdout;
    const movedSubSnap = (
      await captureWorkspaceCheckpoint({ ...input, checkpointId: "c-sub-moved" }, repoLock)
    ).repos[0];
    // Superproject gitlink must reflect the new submodule HEAD commit (not stale HEAD^{tree})
    expect(movedSubSnap?.treeSha).not.toBe(cleanHeadTree);
    expect(
      (await execGit(["rev-parse", `${movedSubSnap?.treeSha}:${link}`], worktreePath)).stdout,
    ).toBe(newSubHead);
  });

  it("idempotently reuses previous checkpoint ref when working tree is unchanged and creates a new ref on edit", async () => {
    const repoDir = path.join(tmpRoot, "idem-repo");
    await initTempGitRepo(repoDir, { "README.md": "v1\n" });

    const mount = {
      mountId: "mnt_idem",
      mountSlug: "idem",
      nodeId: "node_local",
      worktreePath: repoDir,
      branchName: "main",
    };

    const first = (
      await captureWorkspaceCheckpoint(
        { taskId: "task_idem", checkpointId: "c1", mounts: [mount] },
        repoLock,
      )
    ).repos[0];
    expect(first?.snapshotCommitSha).toBeTruthy();
    expect(first?.refName).toBe("refs/vael/checkpoints/task_idem/c1");

    // Second capture with previousSnapshot hint on identical tree reuses c1 without creating c2 ref
    const second = (
      await captureWorkspaceCheckpoint(
        {
          taskId: "task_idem",
          checkpointId: "c2",
          mounts: [
            {
              ...mount,
              previousSnapshot: {
                headSha: first?.headSha ?? null,
                treeSha: first?.treeSha ?? "",
                snapshotCommitSha: first?.snapshotCommitSha ?? "",
                refName: first?.refName ?? "",
              },
            },
          ],
        },
        repoLock,
      )
    ).repos[0];

    expect(second?.snapshotCommitSha).toBe(first?.snapshotCommitSha);
    expect(second?.refName).toBe(first?.refName);
    expect(await hasGitRef(repoDir, "refs/vael/checkpoints/task_idem/c1")).toBe(true);
    expect(await hasGitRef(repoDir, "refs/vael/checkpoints/task_idem/c2")).toBe(false);

    // Modifying a file invalidates the hint and writes a brand new c3 snapshot & ref
    await writeFile(path.join(repoDir, "README.md"), "v2\n", "utf8");
    const third = (
      await captureWorkspaceCheckpoint(
        {
          taskId: "task_idem",
          checkpointId: "c3",
          mounts: [
            {
              ...mount,
              previousSnapshot: {
                headSha: second?.headSha ?? null,
                treeSha: second?.treeSha ?? "",
                snapshotCommitSha: second?.snapshotCommitSha ?? "",
                refName: second?.refName ?? "",
              },
            },
          ],
        },
        repoLock,
      )
    ).repos[0];

    expect(third?.snapshotCommitSha).not.toBe(first?.snapshotCommitSha);
    expect(third?.refName).toBe("refs/vael/checkpoints/task_idem/c3");
    expect(await hasGitRef(repoDir, "refs/vael/checkpoints/task_idem/c3")).toBe(true);

    // Restoring back to the reused snapshot restores v1 cleanly
    await restoreWorkspaceCheckpoint(
      { taskId: "task_idem", snapshots: second ? [second] : [] },
      repoLock,
    );
    expect(await readFile(path.join(repoDir, "README.md"), "utf8")).toBe("v1\n");
  });
});
