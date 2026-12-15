import { execFile } from "node:child_process";
import {
  access,
  copyFile,
  lstat,
  mkdir,
  readdir,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
  type MountGitStatus,
  type NodeCleanupTaskRequest,
  type NodeCleanupTaskResult,
  type NodeGetMountGitStatusRequest,
  type NodeListRepoRefsRequest,
  type NodeMountRepoRequest,
  type NodeMountRepoResult,
  type NodeReconcileRequest,
  type NodeReconcileResult,
  type NodeRetargetMountRequest,
  type NodeRetargetMountResult,
  type NodeShipMountRequest,
  type NodeShipMountResult,
  type NodeUnmountRepoRequest,
  type RepoRefsResult,
  shortTaskId,
  VaelError,
} from "@vael/shared";
import { KeyedAsyncLock } from "@vael/shared/locks";

const execFileAsync = promisify(execFile);

import {
  detectPrimaryRemote,
  execGit,
  hasGitRef,
  listGitRefs,
  listWorktrees,
  resolveBaseRef,
  tryExecGit,
  tryFetchRemoteBestEffort,
} from "./git.js";
import { isProcessGroupAlive, terminateProcessGroup } from "./process-groups.js";
import { isGitDirectory } from "./repo-fs.js";
import { projectWorkspaceContext } from "./workspace-projection.js";

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function lstatOrNull(p: string): Promise<import("node:fs").Stats | null> {
  try {
    return await lstat(p);
  } catch {
    return null;
  }
}

async function unlinkDirectRepoSymlinks(workspaceDir: string): Promise<void> {
  const reposDir = path.join(workspaceDir, "repos");
  let entries: import("node:fs").Dirent[];
  try {
    entries = await readdir(reposDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      try {
        await unlink(path.join(reposDir, entry.name));
      } catch {
        // Ignore race if already unlinked
      }
    }
  }
}

export class WorktreeManager {
  private readonly repoLock = new KeyedAsyncLock();
  readonly dataDir: string;
  readonly tasksDir: string;
  readonly repoPoolDir: string;

  constructor(dataDir: string) {
    this.dataDir = path.resolve(dataDir);
    this.tasksDir = path.join(this.dataDir, "tasks");
    this.repoPoolDir = path.join(this.dataDir, "repo-pool");
  }

  getTaskDir(taskId: string): string {
    return path.join(this.tasksDir, taskId);
  }

  getWorkspaceDir(taskId: string): string {
    return path.join(this.getTaskDir(taskId), "workspace");
  }

  async ensureTaskWorkspace(input: {
    taskId: string;
    specMd: string;
    portSlot: { slotId: number; portBase: number; portEnd: number };
  }): Promise<{ taskDir: string; workspaceDir: string; envFilePath: string }> {
    const taskDir = this.getTaskDir(input.taskId);
    const workspaceDir = path.join(taskDir, "workspace");
    const reposDir = path.join(workspaceDir, "repos");
    const artifactsDir = path.join(taskDir, "artifacts");
    const tmpDir = path.join(taskDir, "tmp");

    await Promise.all([
      mkdir(reposDir, { recursive: true }),
      mkdir(artifactsDir, { recursive: true }),
      mkdir(tmpDir, { recursive: true }),
    ]);

    const shortId = shortTaskId(input.taskId);
    const envFilePath = path.join(taskDir, ".env.task");
    const envLines = [
      `VAEL_TASK_ID=${input.taskId}`,
      `VAEL_SLOT_ID=${input.portSlot.slotId}`,
      `VAEL_PORT_BASE=${input.portSlot.portBase}`,
      `VAEL_PORT_END=${input.portSlot.portEnd}`,
      `PORT=${input.portSlot.portBase}`,
      `API_PORT=${input.portSlot.portBase + 1}`,
      `COMPOSE_PROJECT_NAME=vael_${shortId}`,
      `TMPDIR=${tmpDir}`,
      "",
    ];

    await Promise.all([
      writeFile(path.join(taskDir, "spec.md"), input.specMd, "utf8"),
      writeFile(envFilePath, envLines.join("\n"), "utf8"),
    ]);

    await projectWorkspaceContext({
      taskId: input.taskId,
      workspaceDir,
      specMd: input.specMd,
      portSlot: input.portSlot,
    });

    return { taskDir, workspaceDir, envFilePath };
  }

  async mountRepo(input: NodeMountRepoRequest): Promise<NodeMountRepoResult> {
    return this.repoLock.withLock(input.repoId, async () => {
      const { workspaceDir, envFilePath } = await this.ensureTaskWorkspace({
        taskId: input.taskId,
        specMd: input.specMd,
        portSlot: input.portSlot,
      });

      const worktreePath = path.join(workspaceDir, "repos", input.mountSlug);
      if (await lstatOrNull(worktreePath)) {
        throw new VaelError("CONFLICT", `Worktree mount path already exists: ${worktreePath}`);
      }

      // Direct symlink mount for non-Git local directories (no worktree isolation; original folder is never deleted on cleanup)
      const localExists = Boolean(
        input.sourceMode === "local" && input.localPath && (await pathExists(input.localPath)),
      );
      if (localExists && input.localPath && !(await isGitDirectory(input.localPath))) {
        await symlink(
          input.localPath,
          worktreePath,
          process.platform === "win32" ? "junction" : "dir",
        );
        const projected = await projectWorkspaceContext({
          taskId: input.taskId,
          workspaceDir,
          specMd: input.specMd,
          portSlot: input.portSlot,
          crossRepoContracts: input.crossRepoContracts,
        });
        const currentRepoDiscovery = projected.repos.find((r) => r.repoSlug === input.mountSlug);

        return {
          mountKind: "direct",
          worktreePath,
          branchName: "",
          baseRef: "",
          barePath: null,
          workspaceDir,
          envFilePath,
          discoveredInstructions: currentRepoDiscovery?.instructionsFiles ?? [],
          discoveredSkills: currentRepoDiscovery?.skills ?? [],
        };
      }

      let sourceGitDir: string;
      let barePath: string | null = input.barePath;
      let fetchWarning: string | null = null;

      if (localExists && input.localPath) {
        sourceGitDir = input.localPath;
      } else {
        // Fallback to Bare Pool
        if (!input.remoteUrl) {
          throw new VaelError(
            "GIT_ERROR",
            `Repo '${input.repoSlug}' has neither an existing local path nor a remoteUrl for bare pool cloning`,
          );
        }
        await mkdir(this.repoPoolDir, { recursive: true });
        const resolvedBarePath =
          input.barePath ?? path.join(this.repoPoolDir, `${input.repoSlug}.git`);
        barePath = resolvedBarePath;
        if (!(await pathExists(resolvedBarePath))) {
          await execGit(["clone", "--bare", input.remoteUrl, resolvedBarePath], this.repoPoolDir);
        } else if (input.fetchRemote) {
          const fetchRes = await tryFetchRemoteBestEffort(resolvedBarePath, { isBare: true });
          fetchWarning = fetchRes.warning;
        }
        sourceGitDir = resolvedBarePath;
      }

      if (input.fetchRemote && input.sourceMode === "local") {
        const fetchRes = await tryFetchRemoteBestEffort(sourceGitDir, { isBare: false });
        fetchWarning = fetchRes.warning;
      }

      const headCheck = await tryExecGit(["rev-parse", "--verify", "HEAD"], sourceGitDir);
      if (!headCheck) {
        throw new VaelError(
          "GIT_ERROR",
          `Git repository '${input.repoSlug}' has no commits yet. Create an initial commit before mounting it as a worktree.`,
        );
      }

      const resolvedBaseRef = await resolveBaseRef(
        sourceGitDir,
        input.baseRef,
        input.defaultBranch,
        input.baseStrategy,
      );

      const baseBranchName = `vael/${shortTaskId(input.taskId)}/${input.mountSlug}`;
      let branchName = baseBranchName;
      let suffix = 2;
      while (await hasGitRef(sourceGitDir, `refs/heads/${branchName}`)) {
        branchName = `${baseBranchName}-${suffix}`;
        suffix += 1;
      }

      await execGit(
        ["worktree", "add", "-b", branchName, worktreePath, resolvedBaseRef],
        sourceGitDir,
      );

      const headShaRes = await tryExecGit(["rev-parse", "--short", "HEAD"], worktreePath);
      const headSha = headShaRes?.stdout || null;

      // Copy configured untracked local env files from primary local repo into the new worktree
      if (input.sourceMode === "local" && input.localPath && input.envCopyPatterns.length > 0) {
        for (const relFile of input.envCopyPatterns) {
          const normalizedRel = path.normalize(relFile);
          if (normalizedRel.startsWith("..") || path.isAbsolute(normalizedRel)) continue;
          const src = path.join(input.localPath, normalizedRel);
          const dst = path.join(worktreePath, normalizedRel);
          if ((await pathExists(src)) && !(await pathExists(dst))) {
            await mkdir(path.dirname(dst), { recursive: true });
            await copyFile(src, dst);
          }
        }
      }

      const projected = await projectWorkspaceContext({
        taskId: input.taskId,
        workspaceDir,
        specMd: input.specMd,
        portSlot: input.portSlot,
        crossRepoContracts: input.crossRepoContracts,
        mountMetaBySlug: {
          [input.mountSlug]: {
            mountKind: "worktree",
            branchName,
            baseRef: resolvedBaseRef,
          },
        },
      });
      const currentRepoDiscovery = projected.repos.find((r) => r.repoSlug === input.mountSlug);

      return {
        mountKind: "worktree",
        worktreePath,
        branchName,
        baseRef: resolvedBaseRef,
        headSha,
        fetchWarning,
        barePath,
        workspaceDir,
        envFilePath,
        discoveredInstructions: currentRepoDiscovery?.instructionsFiles ?? [],
        discoveredSkills: currentRepoDiscovery?.skills ?? [],
      };
    });
  }

  async listRepoRefs(input: NodeListRepoRefsRequest, nodeId: string): Promise<RepoRefsResult> {
    return this.repoLock.withLock(input.repoId, async () => {
      const localExists = input.localPath ? await pathExists(input.localPath) : false;
      const localIsGit =
        localExists && input.localPath ? await isGitDirectory(input.localPath) : false;

      if (input.vcsKind === "none" || (localExists && !localIsGit)) {
        return {
          repoId: input.repoId,
          repoSlug: input.repoSlug,
          nodeId,
          vcsKind: "none",
          defaultBranch: input.defaultBranch,
          primaryRemote: null,
          resolvedDefaultRef: null,
          localHeadBranch: null,
          localHeadDirtyCount: 0,
          fetched: false,
          fetchWarning: null,
          refs: [],
        };
      }

      let sourceGitDir: string | null = null;
      let isBare = false;
      if (localIsGit && input.localPath) {
        sourceGitDir = input.localPath;
      } else {
        const candidateBare =
          input.barePath ?? path.join(this.repoPoolDir, `${input.repoSlug}.git`);
        if (await pathExists(candidateBare)) {
          sourceGitDir = candidateBare;
          isBare = true;
        }
      }

      if (!sourceGitDir) {
        return {
          repoId: input.repoId,
          repoSlug: input.repoSlug,
          nodeId,
          vcsKind: "git",
          defaultBranch: input.defaultBranch,
          primaryRemote: input.remoteUrl ? "origin" : null,
          resolvedDefaultRef: input.remoteUrl
            ? `origin/${input.defaultBranch}`
            : input.defaultBranch,
          localHeadBranch: null,
          localHeadDirtyCount: 0,
          fetched: false,
          fetchWarning: null,
          refs: [
            {
              ref: input.remoteUrl ? `origin/${input.defaultBranch}` : input.defaultBranch,
              name: input.remoteUrl ? `origin/${input.defaultBranch}` : input.defaultBranch,
              kind: "default",
              sha: null,
              subject: null,
              committedAt: null,
              isDefault: true,
              isCurrentLocalHead: false,
              dirty: false,
              dirtyFilesCount: 0,
            },
          ],
        };
      }

      let fetched = false;
      let fetchWarning: string | null = null;
      if (input.fetchRemote) {
        const fetchRes = await tryFetchRemoteBestEffort(sourceGitDir, { isBare });
        fetched = fetchRes.fetched;
        fetchWarning = fetchRes.warning;
      }

      const listed = await listGitRefs(sourceGitDir, input.defaultBranch);
      return {
        repoId: input.repoId,
        repoSlug: input.repoSlug,
        nodeId,
        vcsKind: "git",
        defaultBranch: input.defaultBranch,
        primaryRemote: listed.primaryRemote,
        resolvedDefaultRef: listed.resolvedDefaultRef,
        localHeadBranch: listed.localHeadBranch,
        localHeadDirtyCount: listed.localHeadDirtyCount,
        fetched,
        fetchWarning,
        refs: listed.refs,
      };
    });
  }

  async retargetMount(input: NodeRetargetMountRequest): Promise<NodeRetargetMountResult> {
    if (input.mountKind === "direct") {
      throw new VaelError(
        "VALIDATION_ERROR",
        `Cannot switch base branch for '${input.mountSlug}': it is mounted directly as a non-Git folder.`,
      );
    }
    if (!(await pathExists(input.worktreePath))) {
      throw new VaelError("NOT_FOUND", `Worktree '${input.worktreePath}' does not exist`);
    }
    if (!(await isGitDirectory(input.worktreePath))) {
      throw new VaelError(
        "VALIDATION_ERROR",
        `Cannot switch base branch for '${input.mountSlug}': directory is not a Git repository.`,
      );
    }

    return this.repoLock.withLock(input.repoId, async () => {
      const statusRes = await execGit(["status", "--porcelain=v1"], input.worktreePath);
      const dirtyLines = statusRes.stdout.split(/\r?\n/).filter((line) => line.trim().length > 0);
      if (dirtyLines.length > 0) {
        throw new VaelError(
          "CONFLICT",
          `Commit or discard ${dirtyLines.length} uncommitted file${dirtyLines.length === 1 ? "" : "s"} in repos/${input.mountSlug} before switching base branch.`,
        );
      }

      let fetchWarning: string | null = null;
      if (input.fetchRemote) {
        const isBareRes = await tryExecGit(
          ["rev-parse", "--is-bare-repository"],
          input.sourceGitDir,
        );
        const isBare = isBareRes?.stdout === "true";
        const fetchRes = await tryFetchRemoteBestEffort(input.sourceGitDir, { isBare });
        fetchWarning = fetchRes.warning;
      }

      const resolvedTarget = await resolveBaseRef(
        input.sourceGitDir,
        input.targetBaseRef,
        input.targetBaseRef,
      );

      let aheadCountBefore = 0;
      const hasCurrentBase =
        Boolean(input.currentBaseRef) &&
        (await hasGitRef(input.worktreePath, input.currentBaseRef));
      if (hasCurrentBase) {
        const aheadRes = await tryExecGit(
          ["rev-list", "--count", `${input.currentBaseRef}..HEAD`],
          input.worktreePath,
        );
        const parsed = Number.parseInt(aheadRes?.stdout ?? "0", 10);
        if (Number.isFinite(parsed) && parsed > 0) {
          aheadCountBefore = parsed;
        }
      }

      let strategyUsed: "reset" | "rebase";
      if (aheadCountBefore === 0) {
        await execGit(["reset", "--hard", resolvedTarget], input.worktreePath);
        strategyUsed = "reset";
      } else if (input.mode === "reset") {
        throw new VaelError(
          "CONFLICT",
          `repos/${input.mountSlug} has ${aheadCountBefore} local commit${aheadCountBefore === 1 ? "" : "s"} ahead of ${input.currentBaseRef}. Use rebase to replay them onto '${resolvedTarget}'.`,
        );
      } else {
        const rebaseArgs = hasCurrentBase
          ? ["rebase", "--onto", resolvedTarget, input.currentBaseRef, "HEAD"]
          : ["rebase", resolvedTarget];
        try {
          await execGit(rebaseArgs, input.worktreePath);
          strategyUsed = "rebase";
        } catch {
          await tryExecGit(["rebase", "--abort"], input.worktreePath);
          throw new VaelError(
            "CONFLICT",
            `Rebasing ${aheadCountBefore} commit${aheadCountBefore === 1 ? "" : "s"} in repos/${input.mountSlug} onto '${resolvedTarget}' hit merge conflicts. Rebase was aborted and your worktree is unchanged.`,
          );
        }
      }

      const headShaRes = await tryExecGit(["rev-parse", "--short", "HEAD"], input.worktreePath);
      const headSha = headShaRes?.stdout || null;

      const workspaceDir = this.getWorkspaceDir(input.taskId);
      const projected = await projectWorkspaceContext({
        taskId: input.taskId,
        workspaceDir,
        specMd: input.specMd,
        portSlot: input.portSlot,
        crossRepoContracts: input.crossRepoContracts,
        mountMetaBySlug: {
          [input.mountSlug]: {
            mountKind: "worktree",
            branchName: input.branchName,
            baseRef: resolvedTarget,
          },
        },
      });
      const currentRepoDiscovery = projected.repos.find((r) => r.repoSlug === input.mountSlug);

      return {
        baseRef: resolvedTarget,
        branchName: input.branchName,
        headSha,
        strategyUsed,
        aheadCountBefore,
        fetchWarning,
        discoveredInstructions: currentRepoDiscovery?.instructionsFiles ?? [],
        discoveredSkills: currentRepoDiscovery?.skills ?? [],
      };
    });
  }

  async unmountRepo(input: NodeUnmountRepoRequest): Promise<void> {
    return this.repoLock.withLock(input.repoId, async () => {
      const mountStat = await lstatOrNull(input.worktreePath);
      if (input.mountKind === "direct" || mountStat?.isSymbolicLink()) {
        // Safety invariant: only unlink the symlink, NEVER recursively delete the user's original directory.
        if (mountStat?.isSymbolicLink()) {
          await unlink(input.worktreePath);
        }
        return;
      }

      if (await pathExists(input.sourceGitDir)) {
        await tryExecGit(["worktree", "remove", "--force", input.worktreePath], input.sourceGitDir);
        await tryExecGit(["worktree", "prune"], input.sourceGitDir);
        if (input.deleteBranch && input.branchName) {
          await tryExecGit(["branch", "-D", input.branchName], input.sourceGitDir);
        }
      }
      const remaining = await lstatOrNull(input.worktreePath);
      if (remaining && !remaining.isSymbolicLink()) {
        await rm(input.worktreePath, { recursive: true, force: true });
      }
    });
  }

  async cleanupTask(input: NodeCleanupTaskRequest): Promise<NodeCleanupTaskResult> {
    const killedPgids: number[] = [];
    for (const pgid of input.pgids) {
      const killed = await terminateProcessGroup(pgid);
      if (killed) killedPgids.push(pgid);
    }

    const removedWorktrees: string[] = [];
    const deletedBranches: string[] = [];
    const shouldDeleteBranches = input.mode === "killed" && input.deleteBranches;

    for (const mount of input.mounts) {
      await this.repoLock.withLock(mount.repoId, async () => {
        const mountStat = await lstatOrNull(mount.worktreePath);
        if (mount.mountKind === "direct" || mountStat?.isSymbolicLink()) {
          if (mountStat?.isSymbolicLink()) {
            await unlink(mount.worktreePath);
            removedWorktrees.push(mount.worktreePath);
          }
          return;
        }

        if (await pathExists(mount.sourceGitDir)) {
          await tryExecGit(
            ["worktree", "remove", "--force", mount.worktreePath],
            mount.sourceGitDir,
          );
          await tryExecGit(["worktree", "prune"], mount.sourceGitDir);
          removedWorktrees.push(mount.worktreePath);

          if (shouldDeleteBranches && mount.branchName) {
            const del = await tryExecGit(["branch", "-D", mount.branchName], mount.sourceGitDir);
            if (del !== null) {
              deletedBranches.push(mount.branchName);
            }
          }
        }
        const remaining = await lstatOrNull(mount.worktreePath);
        if (remaining && !remaining.isSymbolicLink()) {
          await rm(mount.worktreePath, { recursive: true, force: true });
        }
      });
    }

    const taskDir = this.getTaskDir(input.taskId);
    const workspaceDir = path.join(taskDir, "workspace");
    const tmpDir = path.join(taskDir, "tmp");
    const hadWorkspace = await pathExists(workspaceDir);

    // Explicitly unlink any direct-mount symlinks before removing workspace/
    await unlinkDirectRepoSymlinks(workspaceDir);

    // Burn-after-use: delete heavy workspace/ and tmp/, preserve spec.md & artifacts/
    await Promise.all([
      rm(workspaceDir, { recursive: true, force: true }),
      rm(tmpDir, { recursive: true, force: true }),
    ]);

    return {
      killedPgids,
      removedWorktrees,
      deletedBranches,
      removedWorkspace: hadWorkspace,
    };
  }

  async getMountGitStatus(input: NodeGetMountGitStatusRequest): Promise<MountGitStatus> {
    const mountKind = input.mountKind ?? "worktree";
    if (!(await pathExists(input.worktreePath))) {
      return {
        mountId: input.mountId,
        mountSlug: input.mountSlug,
        nodeId: input.nodeId,
        mountKind,
        branchName: input.branchName,
        baseRef: input.baseRef,
        dirtyFilesCount: 0,
        stagedCount: 0,
        untrackedCount: 0,
        aheadCount: 0,
        hasUpstream: false,
        headSha: null,
        error: "Worktree directory not found on disk",
      };
    }

    if (mountKind === "direct" || !(await isGitDirectory(input.worktreePath))) {
      return {
        mountId: input.mountId,
        mountSlug: input.mountSlug,
        nodeId: input.nodeId,
        mountKind: "direct",
        branchName: input.branchName,
        baseRef: input.baseRef,
        dirtyFilesCount: 0,
        stagedCount: 0,
        untrackedCount: 0,
        aheadCount: 0,
        hasUpstream: false,
        headSha: null,
        error: null,
      };
    }

    try {
      const statusRes = await execGit(["status", "--porcelain=v1"], input.worktreePath);
      const lines = statusRes.stdout
        ? statusRes.stdout.split("\n").filter((l) => l.trim().length > 0)
        : [];
      let stagedCount = 0;
      let untrackedCount = 0;
      for (const line of lines) {
        if (line.startsWith("??")) {
          untrackedCount += 1;
        } else if (line[0] && line[0] !== " ") {
          stagedCount += 1;
        }
      }

      const aheadRes = await tryExecGit(
        ["rev-list", "--count", `${input.baseRef}..HEAD`],
        input.worktreePath,
      );
      const aheadCount = aheadRes?.stdout ? Number.parseInt(aheadRes.stdout, 10) || 0 : 0;

      const upstreamRes = await tryExecGit(
        ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
        input.worktreePath,
      );
      const headRes = await tryExecGit(["rev-parse", "--short", "HEAD"], input.worktreePath);

      return {
        mountId: input.mountId,
        mountSlug: input.mountSlug,
        nodeId: input.nodeId,
        mountKind,
        branchName: input.branchName,
        baseRef: input.baseRef,
        dirtyFilesCount: lines.length,
        stagedCount,
        untrackedCount,
        aheadCount,
        hasUpstream: Boolean(upstreamRes?.stdout),
        headSha: headRes?.stdout || null,
        error: null,
      };
    } catch (err) {
      return {
        mountId: input.mountId,
        mountSlug: input.mountSlug,
        nodeId: input.nodeId,
        mountKind,
        branchName: input.branchName,
        baseRef: input.baseRef,
        dirtyFilesCount: 0,
        stagedCount: 0,
        untrackedCount: 0,
        aheadCount: 0,
        hasUpstream: false,
        headSha: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async shipMount(input: NodeShipMountRequest): Promise<NodeShipMountResult> {
    if (input.mountKind === "direct") {
      throw new VaelError(
        "VALIDATION_ERROR",
        `Cannot ship '${input.mountSlug}': it is mounted directly as a non-Git directory.`,
      );
    }
    if (!(await pathExists(input.worktreePath))) {
      throw new VaelError("NOT_FOUND", `Worktree '${input.worktreePath}' does not exist`);
    }
    if (!(await isGitDirectory(input.worktreePath))) {
      throw new VaelError(
        "VALIDATION_ERROR",
        `Cannot ship '${input.mountSlug}': directory is not a Git repository.`,
      );
    }

    return this.repoLock.withLock(input.repoId, async () => {
      const statusRes = await execGit(["status", "--porcelain=v1"], input.worktreePath);
      const isDirty = statusRes.stdout.trim().length > 0;

      let committed = false;
      let commitSha: string | null = null;

      if (isDirty) {
        if (input.action === "commit" || input.commitMessage?.trim()) {
          const message =
            input.commitMessage?.trim() || `chore(${input.mountSlug}): ${input.branchName}`;
          await execGit(["add", "-A"], input.worktreePath);
          await execGit(["commit", "-m", message], input.worktreePath);
          const shaRes = await tryExecGit(["rev-parse", "--short", "HEAD"], input.worktreePath);
          commitSha = shaRes?.stdout || null;
          committed = true;
        } else {
          throw new VaelError(
            "VALIDATION_ERROR",
            `Worktree '${input.mountSlug}' has uncommitted changes. Commit them or provide a commit message before pushing.`,
          );
        }
      } else {
        const shaRes = await tryExecGit(["rev-parse", "--short", "HEAD"], input.worktreePath);
        commitSha = shaRes?.stdout || null;
      }

      if (input.action === "commit") {
        return {
          action: "commit",
          branchName: input.branchName,
          committed,
          commitSha,
          pushed: false,
          prUrl: null,
          message: committed
            ? `Committed changes as ${commitSha ?? "HEAD"} on ${input.branchName}.`
            : `Working tree is already clean on ${input.branchName}.`,
        };
      }

      // Push branch to the repository's primary configured remote
      const remoteName = await detectPrimaryRemote(input.worktreePath);
      if (!remoteName) {
        throw new VaelError(
          "GIT_ERROR",
          `Cannot push branch '${input.branchName}': no Git remote is configured for this repository.`,
        );
      }
      await execGit(["push", "-u", remoteName, input.branchName], input.worktreePath, 120_000);

      if (input.action === "push") {
        return {
          action: "push",
          branchName: input.branchName,
          committed,
          commitSha,
          pushed: true,
          prUrl: null,
          message: `Pushed branch ${input.branchName} to ${remoteName}.`,
        };
      }

      // Create pull request via gh CLI
      const title = input.prTitle?.trim() || input.commitMessage?.trim() || input.branchName;
      const body =
        input.prBody?.trim() || `Automated changes from Vael branch \`${input.branchName}\`.`;
      const ghArgs = ["pr", "create", "--head", input.branchName, "--title", title, "--body", body];
      if (input.draft) ghArgs.push("--draft");

      try {
        const { stdout } = await execFileAsync("gh", ghArgs, {
          cwd: input.worktreePath,
          timeout: 60_000,
          env: { ...process.env, GH_PROMPT_DISABLED: "1" },
        });
        const stdoutLines = stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        let prUrl: string | null = null;
        for (let i = stdoutLines.length - 1; i >= 0; i -= 1) {
          const candidate = stdoutLines[i] ?? "";
          if (/^https?:\/\/\S+$/i.test(candidate)) {
            prUrl = candidate;
            break;
          }
        }
        return {
          action: "pr",
          branchName: input.branchName,
          committed,
          commitSha,
          pushed: true,
          prUrl,
          message: prUrl
            ? `Created pull request: ${prUrl}`
            : `Pushed ${input.branchName} and created pull request.`,
        };
      } catch (err) {
        const e = err as Error & { stderr?: string };
        const detail = (e.stderr ?? e.message ?? "").trim();
        return {
          action: "pr",
          branchName: input.branchName,
          committed,
          commitSha,
          pushed: true,
          prUrl: null,
          message: `Branch ${input.branchName} was pushed to ${remoteName}, but 'gh pr create' failed: ${detail.slice(0, 260)}`,
        };
      }
    });
  }

  async reconcile(input: NodeReconcileRequest): Promise<NodeReconcileResult> {
    const activeSet = new Set(input.activeTaskIds);
    const deadProcessGroupIds: string[] = [];
    const killedOrphanPgids: number[] = [];
    const prunedWorktrees: string[] = [];
    const removedOrphanTaskDirs: string[] = [];

    // 1. Reconcile tracked PGIDs
    for (const pg of input.trackedPgids) {
      const alive = isProcessGroupAlive(pg.pgid);
      if (!alive) {
        deadProcessGroupIds.push(pg.id);
      } else if (!activeSet.has(pg.taskId)) {
        const killed = await terminateProcessGroup(pg.pgid);
        if (killed) killedOrphanPgids.push(pg.pgid);
        deadProcessGroupIds.push(pg.id);
      }
    }

    // 2. Reconcile orphan worktrees inside our tasksDir for known repos
    const tasksPrefix = `${this.tasksDir}${path.sep}`;
    for (const repo of input.knownRepos) {
      if (!(await pathExists(repo.sourceGitDir))) continue;
      if (!(await isGitDirectory(repo.sourceGitDir))) continue;
      await this.repoLock.withLock(repo.repoId, async () => {
        await tryExecGit(["worktree", "prune"], repo.sourceGitDir);
        const entries = await listWorktrees(repo.sourceGitDir);
        for (const entry of entries) {
          if (entry.bare) continue;
          const resolvedEntry = path.resolve(entry.path);
          if (!resolvedEntry.startsWith(tasksPrefix)) continue;
          const rel = resolvedEntry.slice(tasksPrefix.length);
          const taskId = rel.split(path.sep)[0];
          if (taskId && !activeSet.has(taskId)) {
            await tryExecGit(["worktree", "remove", "--force", resolvedEntry], repo.sourceGitDir);
            if (entry.branch?.startsWith("vael/")) {
              await tryExecGit(["branch", "-D", entry.branch], repo.sourceGitDir);
            }
            prunedWorktrees.push(resolvedEntry);
          }
        }
        await tryExecGit(["worktree", "prune"], repo.sourceGitDir);
      });
    }

    // 3. Clean stale workspace/ folders on disk for inactive tasks (keeping spec.md & artifacts/)
    if (await pathExists(this.tasksDir)) {
      const taskFolders = await readdir(this.tasksDir, { withFileTypes: true });
      for (const entry of taskFolders) {
        if (!entry.isDirectory()) continue;
        if (activeSet.has(entry.name)) continue;
        const workspaceDir = path.join(this.tasksDir, entry.name, "workspace");
        const tmpDir = path.join(this.tasksDir, entry.name, "tmp");
        if ((await pathExists(workspaceDir)) || (await pathExists(tmpDir))) {
          await unlinkDirectRepoSymlinks(workspaceDir);
          await rm(workspaceDir, { recursive: true, force: true });
          await rm(tmpDir, { recursive: true, force: true });
          removedOrphanTaskDirs.push(entry.name);
        }
      }
    }

    return {
      deadProcessGroupIds,
      killedOrphanPgids,
      prunedWorktrees,
      removedOrphanTaskDirs,
    };
  }
}
