import { access, copyFile, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  KeyedAsyncLock,
  type NodeCleanupTaskRequest,
  type NodeCleanupTaskResult,
  type NodeMountRepoRequest,
  type NodeMountRepoResult,
  type NodeReconcileRequest,
  type NodeReconcileResult,
  type NodeUnmountRepoRequest,
  shortTaskId,
  VaelError,
} from "@vael/shared";
import { execGit, hasGitRef, listWorktrees, resolveBaseRef, tryExecGit } from "./git.js";
import { isProcessGroupAlive, terminateProcessGroup } from "./process-groups.js";
import { projectWorkspaceContext } from "./workspace-projection.js";

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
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

      let sourceGitDir: string;
      let barePath: string | null = input.barePath;

      if (input.sourceMode === "local" && input.localPath && (await pathExists(input.localPath))) {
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
          await tryExecGit(
            ["fetch", "--prune", "origin", "+refs/heads/*:refs/heads/*"],
            resolvedBarePath,
          );
        }
        sourceGitDir = resolvedBarePath;
      }

      if (input.fetchRemote && input.sourceMode === "local") {
        await tryExecGit(["fetch", "--prune", "origin"], sourceGitDir);
      }

      const resolvedBaseRef = await resolveBaseRef(
        sourceGitDir,
        input.baseRef,
        input.defaultBranch,
      );

      const worktreePath = path.join(workspaceDir, "repos", input.mountSlug);
      if (await pathExists(worktreePath)) {
        throw new VaelError("CONFLICT", `Worktree mount path already exists: ${worktreePath}`);
      }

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
      });
      const currentRepoDiscovery = projected.repos.find((r) => r.repoSlug === input.mountSlug);

      return {
        worktreePath,
        branchName,
        baseRef: resolvedBaseRef,
        barePath,
        workspaceDir,
        envFilePath,
        discoveredInstructions: currentRepoDiscovery?.instructionsFiles ?? [],
        discoveredSkills: currentRepoDiscovery?.skills ?? [],
      };
    });
  }

  async unmountRepo(input: NodeUnmountRepoRequest): Promise<void> {
    return this.repoLock.withLock(input.repoId, async () => {
      if (await pathExists(input.sourceGitDir)) {
        await tryExecGit(["worktree", "remove", "--force", input.worktreePath], input.sourceGitDir);
        await tryExecGit(["worktree", "prune"], input.sourceGitDir);
        if (input.deleteBranch) {
          await tryExecGit(["branch", "-D", input.branchName], input.sourceGitDir);
        }
      }
      if (await pathExists(input.worktreePath)) {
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
        if (await pathExists(mount.sourceGitDir)) {
          await tryExecGit(
            ["worktree", "remove", "--force", mount.worktreePath],
            mount.sourceGitDir,
          );
          await tryExecGit(["worktree", "prune"], mount.sourceGitDir);
          removedWorktrees.push(mount.worktreePath);

          if (shouldDeleteBranches) {
            const del = await tryExecGit(["branch", "-D", mount.branchName], mount.sourceGitDir);
            if (del !== null) {
              deletedBranches.push(mount.branchName);
            }
          }
        }
        if (await pathExists(mount.worktreePath)) {
          await rm(mount.worktreePath, { recursive: true, force: true });
        }
      });
    }

    const taskDir = this.getTaskDir(input.taskId);
    const workspaceDir = path.join(taskDir, "workspace");
    const tmpDir = path.join(taskDir, "tmp");
    const hadWorkspace = await pathExists(workspaceDir);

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
