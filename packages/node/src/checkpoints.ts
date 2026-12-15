import { access, mkdtemp, rm } from "node:fs/promises";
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
import type { KeyedAsyncLock } from "@vael/shared/locks";
import { detectPrimaryRemote, execGit, tryExecGit } from "./git.js";
import { isGitDirectory } from "./repo-fs.js";

const CHECKPOINT_GIT_IDENTITY_ENV: Record<string, string> = {
  GIT_AUTHOR_NAME: "Vael Checkpoint",
  GIT_AUTHOR_EMAIL: "checkpoint@vael.local",
  GIT_COMMITTER_NAME: "Vael Checkpoint",
  GIT_COMMITTER_EMAIL: "checkpoint@vael.local",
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
    const env = { GIT_INDEX_FILE: tempIndex };
    await execGit(["add", "-A"], worktreePath, 30_000, env);
    const { stdout } = await execGit(["write-tree"], worktreePath, 30_000, env);
    return stdout.trim();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

export async function captureWorkspaceCheckpoint(
  input: NodeCaptureCheckpointRequest,
  repoLock: KeyedAsyncLock,
): Promise<NodeCaptureCheckpointResult> {
  const safeTask = sanitizeRefSegment(input.taskId);
  const safeCkpt = sanitizeRefSegment(input.checkpointId);
  const repos: RunCheckpointRepoSnapshot[] = [];

  for (const mount of input.mounts) {
    if (mount.mountKind === "direct") {
      repos.push({
        mountId: mount.mountId,
        mountSlug: mount.mountSlug,
        nodeId: mount.nodeId,
        worktreePath: mount.worktreePath,
        mountKind: mount.mountKind,
        branchName: mount.branchName,
        headSha: null,
        treeSha: null,
        snapshotCommitSha: null,
        refName: null,
        skippedReason: "non_git",
      });
      continue;
    }

    if (!(await pathExists(mount.worktreePath))) {
      repos.push({
        mountId: mount.mountId,
        mountSlug: mount.mountSlug,
        nodeId: mount.nodeId,
        worktreePath: mount.worktreePath,
        mountKind: mount.mountKind,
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
        mountKind: mount.mountKind,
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
      const headRes = await tryExecGit(["rev-parse", "--verify", "HEAD"], mount.worktreePath);
      const headSha = headRes?.stdout ? headRes.stdout.trim() : null;
      const treeSha = await writeWorkingTreeSha(mount.worktreePath);

      const commitArgs = ["commit-tree", treeSha];
      if (headSha) {
        commitArgs.push("-p", headSha);
      }
      commitArgs.push("-m", `vael checkpoint ${input.checkpointId}`);

      const commitRes = await execGit(
        commitArgs,
        mount.worktreePath,
        30_000,
        CHECKPOINT_GIT_IDENTITY_ENV,
      );
      const snapshotCommitSha = commitRes.stdout.trim();
      const refName = `refs/vael/checkpoints/${safeTask}/${safeCkpt}`;
      await execGit(["update-ref", refName, snapshotCommitSha], mount.worktreePath, 15_000);

      return {
        mountId: mount.mountId,
        mountSlug: mount.mountSlug,
        nodeId: mount.nodeId,
        worktreePath: mount.worktreePath,
        mountKind: mount.mountKind,
        branchName: mount.branchName,
        headSha,
        treeSha,
        snapshotCommitSha,
        refName,
        skippedReason: null,
      } satisfies RunCheckpointRepoSnapshot;
    });

    repos.push(snapshot);
  }

  return { repos };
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
        mountKind: snap.mountKind,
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
        mountKind: snap.mountKind,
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

      const currentTreeSha = await writeWorkingTreeSha(snap.worktreePath);
      let changedFilesCount = 0;
      if (currentTreeSha !== snap.treeSha) {
        const diffRes = await tryExecGit(
          ["diff-tree", "-r", "--name-only", snap.treeSha ?? "", currentTreeSha],
          snap.worktreePath,
        );
        changedFilesCount = diffRes?.stdout
          ? diffRes.stdout
              .split(/\r?\n/)
              .map((l) => l.trim())
              .filter(Boolean).length
          : 1;
      }

      return {
        mountSlug: snap.mountSlug,
        nodeId: snap.nodeId,
        mountKind: snap.mountKind,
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
      // 1. Restore HEAD commit if commits were added after the checkpoint
      const currentHeadRes = await tryExecGit(["rev-parse", "--verify", "HEAD"], snap.worktreePath);
      const currentHeadSha = currentHeadRes?.stdout ? currentHeadRes.stdout.trim() : null;
      if (snap.headSha && currentHeadSha !== snap.headSha) {
        await execGit(["reset", "--hard", snap.headSha], snap.worktreePath, 30_000);
      }

      // 2. Remove post-checkpoint untracked non-ignored files (preserves .gitignore files like node_modules)
      await execGit(["clean", "-fd"], snap.worktreePath, 30_000);

      // 3. Materialize the exact checkpoint working tree byte-for-byte
      await execGit(["read-tree", "--reset", "-u", snap.treeSha ?? ""], snap.worktreePath, 30_000);

      // 4. Reset the real index back to HEAD without modifying working-tree files so unstaged/untracked state matches
      if (snap.headSha) {
        await execGit(["reset", "--mixed", snap.headSha], snap.worktreePath, 30_000);
      } else {
        await tryExecGit(
          ["rm", "-r", "--cached", "--quiet", "--ignore-unmatch", "."],
          snap.worktreePath,
        );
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
      const refsRes = await tryExecGit(
        ["for-each-ref", "--format=%(refname)", prefix],
        worktreePath,
      );
      const refs = refsRes?.stdout
        ? refsRes.stdout
            .split(/\r?\n/)
            .map((r) => r.trim())
            .filter(Boolean)
        : [];
      for (const ref of refs) {
        await tryExecGit(["update-ref", "-d", ref], worktreePath);
      }
    });
  }
}
