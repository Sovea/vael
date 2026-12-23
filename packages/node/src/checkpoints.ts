import { access, copyFile, lstat, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  NodeCaptureCheckpointRequest,
  NodeCaptureCheckpointResult,
  NodeInspectCheckpointDiffRequest,
  NodeInspectCheckpointDiffResult,
  NodePruneCheckpointsRequest,
  NodeRestoreCheckpointRequest,
  NodeRestoreCheckpointResult,
  RewindRepoPreview,
  RunCheckpointRepoSnapshot,
} from "@vael/shared";
import { BRAND, VaelError } from "@vael/shared";
import type { KeyedAsyncLock } from "@vael/shared/locks";
import { detectPrimaryRemote, execGit, execGitRaw, tryExecGit } from "./git.js";
import { isGitDirectory } from "./repo-fs.js";

const CHECKPOINT_GIT_IDENTITY_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: `${BRAND.name} Checkpoint`,
  GIT_AUTHOR_EMAIL: `checkpoint@${BRAND.cli}.local`,
  GIT_COMMITTER_NAME: `${BRAND.name} Checkpoint`,
  GIT_COMMITTER_EMAIL: `checkpoint@${BRAND.cli}.local`,
};

function sanitizeRefSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, "_");
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Computes the exact working-tree Git tree SHA (tracked edits + deletions + untracked non-ignored files)
 * using an isolated temporary GIT_INDEX_FILE so the repo's real index, HEAD, and stash are never touched.
 */
async function writeWorkingTreeSha(worktreePath: string): Promise<string> {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "vael-ckpt-idx-"));
  const tempIndex = path.join(tmpDir, "index");
  try {
    // Seed from this worktree's own index. An empty index drops uninitialized
    // gitlinks and ignores tracked files that now match an ignore rule.
    const index = await execGit(["rev-parse", "--git-path", "index"], worktreePath);
    await copyFile(path.resolve(worktreePath, index.stdout), tempIndex).catch(
      (err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT") throw err;
      },
    );
    const env = { GIT_INDEX_FILE: tempIndex };
    await execGit(["add", "-A"], worktreePath, 30_000, env);
    const { stdout } = await execGit(["write-tree"], worktreePath, 30_000, env);
    return stdout.trim();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

// Gitlinks record commits only. Follow initialized, indexed submodules without
// fetching anything or descending into arbitrary untracked nested checkouts.
async function initializedSubmodules(root: string): Promise<Map<string, string>> {
  const paths = new Map<string, string>();
  async function visit(dir: string, prefix: string) {
    const { stdout } = await execGitRaw(["ls-files", "--stage", "-z"], dir);
    for (const entry of stdout.split("\0")) {
      const link = /^160000 [0-9a-f]+ 0\t([\s\S]+)$/.exec(entry)?.[1];
      if (!link) continue;
      const relative = prefix + link;
      let child = dir;
      for (const part of link.split("/")) {
        const next = path.join(child, part);
        if (
          path.dirname(next) !== child ||
          (await lstat(next).catch(() => null))?.isSymbolicLink()
        ) {
          throw new VaelError("CONFLICT", `Unsafe submodule path '${relative}'`);
        }
        child = next;
      }
      if (!(await isGitDirectory(child))) continue;
      paths.set(relative, child);
      await visit(child, `${relative}/`);
    }
  }
  await visit(root, "");
  return paths;
}

async function captureGitState(dir: string, checkpointId: string, refName: string) {
  const headSha = (await tryExecGit(["rev-parse", "--verify", "HEAD"], dir))?.stdout ?? null;
  const treeSha = await writeWorkingTreeSha(dir);
  const commitArgs = ["commit-tree", treeSha];
  if (headSha) commitArgs.push("-p", headSha);
  commitArgs.push("-m", `${BRAND.cli} checkpoint ${checkpointId}`);
  const { stdout: snapshotCommitSha } = await execGit(
    commitArgs,
    dir,
    30_000,
    CHECKPOINT_GIT_IDENTITY_ENV,
  );
  await execGit(["update-ref", refName, snapshotCommitSha], dir, 15_000);
  return { headSha, treeSha, snapshotCommitSha, refName };
}

export async function captureWorkspaceCheckpoint(
  input: NodeCaptureCheckpointRequest,
  repoLock: KeyedAsyncLock,
): Promise<NodeCaptureCheckpointResult> {
  const safeTask = sanitizeRefSegment(input.taskId);
  const safeCkpt = sanitizeRefSegment(input.checkpointId);
  const repos: RunCheckpointRepoSnapshot[] = [];

  for (const mount of input.mounts) {
    if (!(await pathExists(mount.worktreePath))) {
      repos.push({
        mountId: mount.mountId,
        mountSlug: mount.mountSlug,
        nodeId: mount.nodeId,
        worktreePath: mount.worktreePath,
        branchName: mount.branchName,
        headSha: null,
        treeSha: null,
        snapshotCommitSha: null,
        refName: null,
        skippedReason: "missing_worktree",
      });
      continue;
    }

    const isGit = await isGitDirectory(mount.worktreePath);
    if (!isGit) {
      repos.push({
        mountId: mount.mountId,
        mountSlug: mount.mountSlug,
        nodeId: mount.nodeId,
        worktreePath: mount.worktreePath,
        branchName: mount.branchName,
        headSha: null,
        treeSha: null,
        snapshotCommitSha: null,
        refName: null,
        skippedReason: "non_git",
      });
      continue;
    }

    const snapshot = await repoLock.withLock(mount.worktreePath, async () => {
      const refName = `refs/vael/checkpoints/${safeTask}/${safeCkpt}`;
      const state = await captureGitState(mount.worktreePath, input.checkpointId, refName);
      const submodules: NonNullable<RunCheckpointRepoSnapshot["submodules"]> = [];
      for (const [relative, dir] of await initializedSubmodules(mount.worktreePath)) {
        const child = await captureGitState(dir, input.checkpointId, refName);
        if (!child.headSha) throw new VaelError("CONFLICT", `Submodule '${relative}' has no HEAD`);
        submodules.push({ path: relative, ...child, headSha: child.headSha });
      }
      return {
        ...mount,
        ...state,
        submodules,
        skippedReason: null,
      } satisfies RunCheckpointRepoSnapshot;
    });

    repos.push(snapshot);
  }

  return { repos };
}

async function countTreeChanges(dir: string, baseline: string): Promise<number> {
  const current = await writeWorkingTreeSha(dir);
  if (baseline === current) return 0;
  const diff = await execGitRaw(
    ["diff-tree", "-r", "-z", "--name-only", "--ignore-submodules=none", baseline, current],
    dir,
  );
  return diff.stdout.split("\0").filter(Boolean).length;
}

export async function inspectCheckpointDiff(
  input: NodeInspectCheckpointDiffRequest,
  repoLock: KeyedAsyncLock,
): Promise<NodeInspectCheckpointDiffResult> {
  const repos: RewindRepoPreview[] = [];

  for (const snap of input.snapshots) {
    if (snap.skippedReason || !snap.treeSha) {
      repos.push({
        mountSlug: snap.mountSlug,
        nodeId: snap.nodeId,
        hasChanges: false,
        changedFilesCount: 0,
        headChanged: false,
        pushedAheadOfCheckpoint: false,
        skippedReason: snap.skippedReason ?? "missing_snapshot",
        mountedAfterCheckpoint: false,
      });
      continue;
    }

    if (!(await pathExists(snap.worktreePath))) {
      repos.push({
        mountSlug: snap.mountSlug,
        nodeId: snap.nodeId,
        hasChanges: false,
        changedFilesCount: 0,
        headChanged: false,
        pushedAheadOfCheckpoint: false,
        skippedReason: "missing_worktree",
        mountedAfterCheckpoint: false,
      });
      continue;
    }

    const preview = await repoLock.withLock(snap.worktreePath, async () => {
      const currentHeadRes = await tryExecGit(["rev-parse", "--verify", "HEAD"], snap.worktreePath);
      const currentHeadSha = currentHeadRes?.stdout ? currentHeadRes.stdout.trim() : null;
      const headChanged = Boolean(
        snap.headSha && currentHeadSha && currentHeadSha !== snap.headSha,
      );

      let pushedAheadOfCheckpoint = false;
      if (headChanged && snap.headSha) {
        let upstreamSha: string | null = null;
        const upstreamRes = await tryExecGit(
          ["rev-parse", "--verify", "@{upstream}"],
          snap.worktreePath,
        );
        if (upstreamRes?.stdout) {
          upstreamSha = upstreamRes.stdout.trim();
        } else {
          const remote = await detectPrimaryRemote(snap.worktreePath);
          if (remote && snap.branchName) {
            const remoteRefRes = await tryExecGit(
              ["rev-parse", "--verify", `refs/remotes/${remote}/${snap.branchName}`],
              snap.worktreePath,
            );
            if (remoteRefRes?.stdout) {
              upstreamSha = remoteRefRes.stdout.trim();
            }
          }
        }
        if (upstreamSha) {
          const aheadRes = await tryExecGit(
            ["rev-list", "--count", `${snap.headSha}..${upstreamSha}`],
            snap.worktreePath,
          );
          const count = Number.parseInt(aheadRes?.stdout ?? "0", 10);
          pushedAheadOfCheckpoint = Number.isFinite(count) && count > 0;
        }
      }

      let changedFilesCount = await countTreeChanges(snap.worktreePath, snap.treeSha ?? "");
      const children = await initializedSubmodules(snap.worktreePath);
      for (const child of snap.submodules ?? []) {
        const dir = children.get(child.path);
        changedFilesCount += dir ? await countTreeChanges(dir, child.treeSha) : 1;
        children.delete(child.path);
      }
      // A submodule initialized after capture (or from a legacy checkpoint)
      // has no saved files. Report edits, even if the gitlink has not moved.
      for (const dir of children.values()) {
        changedFilesCount += await countTreeChanges(dir, "HEAD");
      }

      return {
        mountSlug: snap.mountSlug,
        nodeId: snap.nodeId,
        hasChanges: changedFilesCount > 0 || headChanged,
        changedFilesCount,
        headChanged,
        pushedAheadOfCheckpoint,
        skippedReason: null,
        mountedAfterCheckpoint: false,
      } satisfies RewindRepoPreview;
    });

    repos.push(preview);
  }

  return { repos };
}

async function restoreGitState(
  dir: string,
  headSha: string | null,
  treeSha: string,
  submodule: boolean,
) {
  const current = await tryExecGit(["rev-parse", "--verify", "HEAD"], dir);
  if (headSha && current?.stdout !== headSha) {
    // A submodule may be on a user's own branch. Never rewind that branch.
    const args = submodule
      ? ["checkout", "--detach", "--force", "--no-recurse-submodules", headSha]
      : ["reset", "--hard", "--no-recurse-submodules", headSha];
    await execGit(args, dir, 30_000);
  }
  await execGit(["clean", "-fd"], dir, 30_000);
  await execGit(["read-tree", "--reset", "-u", "--no-recurse-submodules", treeSha], dir, 30_000);
  if (headSha) {
    await execGit(["reset", "--mixed", "--no-recurse-submodules", headSha], dir, 30_000);
  } else {
    await tryExecGit(["rm", "-r", "--cached", "--quiet", "--ignore-unmatch", "."], dir);
  }
}

export async function restoreWorkspaceCheckpoint(
  input: NodeRestoreCheckpointRequest,
  repoLock: KeyedAsyncLock,
): Promise<NodeRestoreCheckpointResult> {
  const restoredSlugs: string[] = [];
  const skippedSlugs: Array<{ mountSlug: string; reason: string }> = [];

  for (const snap of input.snapshots) {
    if (snap.skippedReason || !snap.treeSha) {
      skippedSlugs.push({
        mountSlug: snap.mountSlug,
        reason: snap.skippedReason ?? "missing_snapshot",
      });
      continue;
    }

    if (!(await pathExists(snap.worktreePath))) {
      skippedSlugs.push({ mountSlug: snap.mountSlug, reason: "missing_worktree" });
      continue;
    }

    await repoLock.withLock(snap.worktreePath, async () => {
      const children = await initializedSubmodules(snap.worktreePath);
      const saved = new Map((snap.submodules ?? []).map((child) => [child.path, child]));
      for (const [relative, child] of saved) {
        const dir = children.get(relative);
        if (!dir || !(await tryExecGit(["cat-file", "-e", child.treeSha], dir))) {
          throw new VaelError(
            "CONFLICT",
            `Cannot restore missing submodule snapshot '${relative}'`,
          );
        }
      }
      for (const [relative, dir] of children) {
        if (!saved.has(relative) && (await countTreeChanges(dir, "HEAD"))) {
          throw new VaelError("CONFLICT", `No checkpoint for modified submodule '${relative}'`);
        }
      }
      await restoreGitState(snap.worktreePath, snap.headSha, snap.treeSha ?? "", false);
      for (const [relative, dir] of children) {
        const child = saved.get(relative);
        if (child) await restoreGitState(dir, child.headSha, child.treeSha, true);
      }
    });

    restoredSlugs.push(snap.mountSlug);
  }

  return { restoredSlugs, skippedSlugs };
}

export async function pruneTaskCheckpoints(
  input: NodePruneCheckpointsRequest,
  repoLock: KeyedAsyncLock,
): Promise<void> {
  const safeTask = sanitizeRefSegment(input.taskId);
  const prefix = `refs/vael/checkpoints/${safeTask}`;

  for (const worktreePath of input.worktreePaths) {
    if (!(await pathExists(worktreePath))) continue;
    await repoLock.withLock(worktreePath, async () => {
      const children = await initializedSubmodules(worktreePath);
      for (const dir of [worktreePath, ...children.values()]) {
        const refs = await tryExecGit(["for-each-ref", "--format=%(refname)", prefix], dir);
        for (const ref of refs?.stdout.split(/\r?\n/) ?? []) {
          if (ref) await tryExecGit(["update-ref", "-d", ref], dir);
        }
      }
    });
  }
}
