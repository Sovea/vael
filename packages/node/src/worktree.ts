import {
  access,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readlink,
  realpath,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import {
  BRAND,
  type BranchCleanupPolicy,
  type LegacyDirectMount,
  type MountGitStatus,
  type NodeCleanupTaskRequest,
  type NodeCleanupTaskResult,
  type NodeGetMountGitStatusRequest,
  type NodeListRepoRefsRequest,
  type NodeMountRepoRequest,
  type NodeMountRepoResult,
  type NodePrunableBranch,
  type NodePruneMergedBranchesRequest,
  type NodePruneMergedBranchesResult,
  type NodeReconcileRequest,
  type NodeReconcileResult,
  type NodeRetargetMountRequest,
  type NodeRetargetMountResult,
  type NodeStorageUsageRequest,
  type NodeStorageUsageResult,
  type NodeStorageWorktreeEntry,
  type NodeUnmountRepoRequest,
  type PreservedBranchInfo,
  type RepoRefsResult,
  shortTaskId,
  VaelError,
} from "@vael/shared";
import { KeyedAsyncLock } from "@vael/shared/locks";

import {
  execGit,
  execGitRaw,
  hasGitRef,
  listGitRefs,
  listWorktrees,
  resolveBaseRef,
  tryExecGit,
  tryFetchRemoteBestEffort,
} from "./git.js";
import { linkDirectory } from "./platform/fs-security.js";
import { isProcessGroupAlive, terminateProcessGroup } from "./process-groups.js";
import { isGitDirectory } from "./repo-fs.js";
import { projectWorkspaceContext, removeTrackedDirectMount } from "./workspace-projection.js";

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

async function getDirectorySizeBytes(rootPath: string): Promise<number> {
  const rootStat = await lstatOrNull(rootPath);
  if (!rootStat) return 0;
  if (rootStat.isSymbolicLink()) return 0;
  if (!rootStat.isDirectory()) return rootStat.size;

  let total = 0;
  const stack: string[] = [rootPath];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (!dir) continue;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        const st = await lstatOrNull(full);
        if (st && !st.isSymbolicLink()) {
          total += st.size;
        }
      }
    }
  }
  return total;
}

function isVaelManagedBranch(branchName: string): boolean {
  return branchName.startsWith(`${BRAND.branchPrefix}/`) || branchName.startsWith("vael/");
}

/**
 * Determines with zero false positives whether a Vael-managed local branch is already merged
 * into the repository's default branch / `origin/<default>` / `baseRef`:
 * - Stage 1 (Merge / Rebase / Fast-Forward): `git merge-base --is-ancestor <branch> <target>`
 * - Stage 2 (Squash Merge): constructs a dangling equivalent squash commit via `git commit-tree`
 *   and verifies `git cherry <target> <tempSha>` reports `-` (exact net diff already present).
 */
async function isBranchSafelyMerged(
  sourceGitDir: string,
  branchName: string,
  options?: { defaultBranch?: string | null; baseRef?: string | null },
): Promise<{ merged: boolean; mergedInto: string | null; aheadCount: number }> {
  const fullBranchRef = `refs/heads/${branchName}`;
  if (!(await hasGitRef(sourceGitDir, fullBranchRef))) {
    return { merged: false, mergedInto: null, aheadCount: 0 };
  }

  const candidateNames: string[] = [];
  const addCandidate = (ref: string | null | undefined) => {
    const trimmed = ref?.trim();
    if (!trimmed || trimmed === branchName || trimmed === fullBranchRef) return;
    if (!candidateNames.includes(trimmed)) {
      candidateNames.push(trimmed);
    }
  };

  if (options?.defaultBranch) {
    addCandidate(`origin/${options.defaultBranch}`);
    addCandidate(options.defaultBranch);
  }
  const originHead = await tryExecGit(
    ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"],
    sourceGitDir,
  );
  if (originHead?.stdout.trim()) {
    const ref = originHead.stdout.trim();
    addCandidate(ref);
    if (ref.startsWith("origin/")) {
      addCandidate(ref.slice("origin/".length));
    }
  }
  addCandidate("origin/main");
  addCandidate("main");
  addCandidate("origin/master");
  addCandidate("master");
  addCandidate(options?.baseRef);

  const validTargets: string[] = [];
  for (const name of candidateNames) {
    const verified = await tryExecGit(
      ["rev-parse", "--verify", "--quiet", `${name}^{commit}`],
      sourceGitDir,
    );
    if (verified?.stdout.trim()) {
      validTargets.push(name);
    }
  }
  if (validTargets.length === 0) {
    return { merged: false, mergedInto: null, aheadCount: 0 };
  }

  for (const target of validTargets) {
    // Stage 1: standard merge / rebase / fast-forward ancestor check
    const ancestor = await tryExecGit(
      ["merge-base", "--is-ancestor", fullBranchRef, target],
      sourceGitDir,
    );
    if (ancestor !== null) {
      return { merged: true, mergedInto: target, aheadCount: 0 };
    }

    // Stage 2: zero-false-positive squash-merge equivalence via commit-tree + git cherry
    const mbRes = await tryExecGit(["merge-base", target, fullBranchRef], sourceGitDir);
    const mb = mbRes?.stdout.trim();
    if (!mb) continue;
    const treeRes = await tryExecGit(["rev-parse", `${fullBranchRef}^{tree}`], sourceGitDir);
    const tree = treeRes?.stdout.trim();
    if (!tree) continue;
    const tempRes = await tryExecGit(["commit-tree", tree, "-p", mb, "-m", "_"], sourceGitDir);
    const tempCommit = tempRes?.stdout.trim();
    if (!tempCommit) continue;
    const cherryRes = await tryExecGit(["cherry", target, tempCommit], sourceGitDir);
    if (cherryRes?.stdout.trim().startsWith("- ")) {
      return { merged: true, mergedInto: target, aheadCount: 0 };
    }
  }

  const primaryTarget = validTargets[0];
  let aheadCount = 1;
  if (primaryTarget) {
    const aheadRes = await tryExecGit(
      ["rev-list", "--count", `${primaryTarget}..${fullBranchRef}`],
      sourceGitDir,
    );
    const parsed = aheadRes?.stdout ? Number.parseInt(aheadRes.stdout.trim(), 10) : Number.NaN;
    if (Number.isFinite(parsed) && parsed >= 0) {
      aheadCount = parsed;
    }
  }
  return { merged: false, mergedInto: null, aheadCount };
}

async function listVaelLocalBranches(sourceGitDir: string): Promise<string[]> {
  const res = await tryExecGit(
    ["for-each-ref", "--format=%(refname:short)", "refs/heads/"],
    sourceGitDir,
  );
  if (!res) return [];
  return res.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((name) => name.length > 0 && isVaelManagedBranch(name));
}

async function canonicalPath(p: string): Promise<string> {
  const resolved = path.resolve(p);
  try {
    return await realpath(resolved);
  } catch {
    return resolved;
  }
}

function readWorktreeStatus(worktreePath: string) {
  return execGitRaw(
    ["status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=none"],
    worktreePath,
  );
}

export class WorktreeManager {
  private readonly repoLock = new KeyedAsyncLock();
  private readonly workspaceLock = new KeyedAsyncLock();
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
    return this.workspaceLock.withLock(input.taskId, async () => {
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
        `COMPOSE_PROJECT_NAME=${BRAND.cli.replace(/[^a-z0-9]/gi, "_") || "vael"}_${shortId}`,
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
    });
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

      const mountMode = input.mountMode ?? "worktree";

      const localExists = Boolean(
        input.sourceMode === "local" && input.localPath && (await pathExists(input.localPath)),
      );

      if (mountMode === "direct") {
        if (!localExists || !input.localPath) {
          throw new VaelError(
            "VALIDATION_ERROR",
            `Direct local mount requires an existing local checkout of '${input.repoSlug}' on this machine.`,
          );
        }
        if (!(await isGitDirectory(input.localPath))) {
          throw new VaelError(
            "VALIDATION_ERROR",
            `Repo '${input.repoSlug}' at '${input.localPath}' is not a Git repository. Run \`git init\` and create an initial commit, then mount it again.`,
          );
        }

        let fetchWarning: string | null = null;
        if (input.fetchRemote) {
          const fetchRes = await tryFetchRemoteBestEffort(input.localPath, { isBare: false });
          fetchWarning = fetchRes.warning;
        }

        const [branchRes, fullHeadRes, shortHeadRes] = await Promise.all([
          tryExecGit(["symbolic-ref", "--short", "HEAD"], input.localPath),
          tryExecGit(["rev-parse", "HEAD"], input.localPath),
          tryExecGit(["rev-parse", "--short", "HEAD"], input.localPath),
        ]);
        const branchName = branchRes?.stdout?.trim() || "HEAD";
        const baseRef = fullHeadRes?.stdout?.trim() || "HEAD";
        const headSha = shortHeadRes?.stdout?.trim() || null;

        await linkDirectory(input.localPath, worktreePath);

        const projected = await this.workspaceLock.withLock(input.taskId, () =>
          projectWorkspaceContext({
            taskId: input.taskId,
            workspaceDir,
            specMd: input.specMd,
            portSlot: input.portSlot,
            mountMetaBySlug: {
              [input.mountSlug]: {
                mountMode: "direct",
                localPath: input.localPath ?? "",
                branchName,
                baseRef,
              },
            },
          }),
        );
        const currentRepoDiscovery = projected.repos.find((r) => r.repoSlug === input.mountSlug);

        return {
          worktreePath,
          mountMode: "direct",
          branchName,
          baseRef,
          headSha,
          fetchWarning,
          barePath: null,
          workspaceDir,
          envFilePath,
          discoveredInstructions: currentRepoDiscovery?.instructionsFiles ?? [],
          discoveredSkills: currentRepoDiscovery?.skills ?? [],
        };
      }

      if (localExists && input.localPath && !(await isGitDirectory(input.localPath))) {
        throw new VaelError(
          "VALIDATION_ERROR",
          `Repo '${input.repoSlug}' at '${input.localPath}' is not a Git repository. Run \`git init\` and create an initial commit, then mount it again.`,
        );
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

      let branchName: string;
      if (input.existingBranchName) {
        const exists = await hasGitRef(sourceGitDir, `refs/heads/${input.existingBranchName}`);
        if (!exists) {
          throw new VaelError(
            "NOT_FOUND",
            `Branch '${input.existingBranchName}' no longer exists in '${input.repoSlug}'.`,
          );
        }
        branchName = input.existingBranchName;
        await execGit(["worktree", "add", worktreePath, branchName], sourceGitDir);
      } else {
        const baseBranchName = `${BRAND.branchPrefix}/${shortTaskId(input.taskId)}/${input.mountSlug}`;
        branchName = baseBranchName;
        let suffix = 2;
        while (await hasGitRef(sourceGitDir, `refs/heads/${branchName}`)) {
          branchName = `${baseBranchName}-${suffix}`;
          suffix += 1;
        }

        await execGit(
          ["worktree", "add", "-b", branchName, worktreePath, resolvedBaseRef],
          sourceGitDir,
        );
      }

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

      const projected = await this.workspaceLock.withLock(input.taskId, () =>
        projectWorkspaceContext({
          taskId: input.taskId,
          workspaceDir,
          specMd: input.specMd,
          portSlot: input.portSlot,
          mountMetaBySlug: {
            [input.mountSlug]: {
              mountMode: "worktree",
              branchName,
              baseRef: resolvedBaseRef,
            },
          },
        }),
      );
      const currentRepoDiscovery = projected.repos.find((r) => r.repoSlug === input.mountSlug);

      return {
        worktreePath,
        mountMode: "worktree",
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
        mountMetaBySlug: {
          [input.mountSlug]: {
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

  /**
   * Unlinks a direct-mount symlink/junction inside a task workspace without ever touching the
   * target local repository directory or its Git state.
   */
  private async safeUnlinkDirectMount(worktreePath: string): Promise<void> {
    const st = await lstatOrNull(worktreePath);
    if (!st) return;
    if (!st.isSymbolicLink()) return;
    try {
      await unlink(worktreePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }

  /**
   * Unlinks any direct-mount symlinks/junctions under `<workspace>/repos/` before removing the
   * workspace folder so recursive deletion never interacts with linked local directories.
   */
  private async unlinkDirectSymlinksInWorkspace(workspaceDir: string): Promise<void> {
    const reposDir = path.join(workspaceDir, "repos");
    let entries: import("node:fs").Dirent[];
    try {
      entries = await readdir(reposDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const candidate = path.join(reposDir, entry.name);
      const st = await lstatOrNull(candidate);
      if (st?.isSymbolicLink()) {
        await unlink(candidate).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== "ENOENT") throw err;
        });
      }
    }
  }

  async unmountRepo(input: NodeUnmountRepoRequest): Promise<void> {
    return this.repoLock.withLock(input.repoId, async () => {
      const mountSlug = path.basename(input.worktreePath);
      const workspaceDir = this.getWorkspaceDir(input.taskId);
      if (input.mountMode === "direct") {
        await this.safeUnlinkDirectMount(input.worktreePath);
        await removeTrackedDirectMount(workspaceDir, mountSlug);
        return;
      }
      const existing = await lstatOrNull(input.worktreePath);
      if (existing?.isSymbolicLink()) {
        await this.safeUnlinkDirectMount(input.worktreePath);
        await removeTrackedDirectMount(workspaceDir, mountSlug);
        return;
      }
      if (await pathExists(input.sourceGitDir)) {
        await tryExecGit(["worktree", "remove", "--force", input.worktreePath], input.sourceGitDir);
        await tryExecGit(["worktree", "prune"], input.sourceGitDir);
        if (input.deleteBranch && input.branchName) {
          await tryExecGit(["branch", "-D", input.branchName], input.sourceGitDir);
        }
      }
      if (await lstatOrNull(input.worktreePath)) {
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
    const preservedBranches: PreservedBranchInfo[] = [];
    const branchPolicy: BranchCleanupPolicy =
      input.branchCleanupPolicy ??
      (input.mode === "killed" && input.deleteBranches
        ? "delete_all"
        : input.mode === "completed"
          ? "prune_merged"
          : "keep");

    for (const mount of input.mounts) {
      await this.repoLock.withLock(mount.repoId, async () => {
        // Direct mounts point to the user's live local checkout: only unlink the workspace symlink
        // and never block on uncommitted edits, remove the directory, or delete any local branch.
        if (mount.mountMode === "direct") {
          await this.safeUnlinkDirectMount(mount.worktreePath);
          return;
        }
        const entry = await lstat(mount.worktreePath).catch((err: NodeJS.ErrnoException) => {
          if (err.code === "ENOENT") return null;
          throw err;
        });
        if (entry?.isSymbolicLink()) {
          await this.safeUnlinkDirectMount(mount.worktreePath);
          return;
        }
        // A command may arrive long after the daemon's initial check. Refuse to
        // discard late edits, including changes hidden by local Git preferences.
        if (input.mode === "completed" && !input.force) {
          if (!entry) return; // Already removed by a prior delivery.
          if (!entry.isDirectory() || (await readWorktreeStatus(mount.worktreePath)).stdout) {
            throw new VaelError(
              "CONFLICT",
              `Cannot safely remove worktree '${mount.worktreePath}'`,
            );
          }
        }
        if (await pathExists(mount.sourceGitDir)) {
          await tryExecGit(
            ["worktree", "remove", "--force", mount.worktreePath],
            mount.sourceGitDir,
          );
          await tryExecGit(["worktree", "prune"], mount.sourceGitDir);
          removedWorktrees.push(mount.worktreePath);

          if (mount.branchName && isVaelManagedBranch(mount.branchName)) {
            if (branchPolicy === "delete_all") {
              const del = await tryExecGit(["branch", "-D", mount.branchName], mount.sourceGitDir);
              if (del !== null) {
                deletedBranches.push(mount.branchName);
              }
            } else if (branchPolicy === "prune_merged") {
              const check = await isBranchSafelyMerged(mount.sourceGitDir, mount.branchName, {
                defaultBranch: mount.defaultBranch,
                baseRef: mount.baseRef,
              });
              if (check.merged) {
                const del = await tryExecGit(
                  ["branch", "-D", mount.branchName],
                  mount.sourceGitDir,
                );
                if (del !== null) {
                  deletedBranches.push(mount.branchName);
                }
              } else if (check.aheadCount > 0) {
                preservedBranches.push({
                  branchName: mount.branchName,
                  aheadCount: check.aheadCount,
                });
              }
            }
          }
        }
        if (await lstatOrNull(mount.worktreePath)) {
          await rm(mount.worktreePath, { recursive: true, force: true });
        }
      });
    }

    const taskDir = this.getTaskDir(input.taskId);
    const workspaceDir = path.join(taskDir, "workspace");
    const tmpDir = path.join(taskDir, "tmp");
    const hadWorkspace = await pathExists(workspaceDir);

    // Unlink any remaining direct-mount symlinks before removing workspace/
    await this.unlinkDirectSymlinksInWorkspace(workspaceDir);

    // Burn-after-use: delete heavy workspace/ and tmp/, preserve spec.md & artifacts/
    // When deleting a task permanently (`removeTaskDir`), remove the entire task directory.
    if (input.removeTaskDir) {
      await rm(taskDir, { recursive: true, force: true });
    } else {
      await Promise.all([
        rm(workspaceDir, { recursive: true, force: true }),
        rm(tmpDir, { recursive: true, force: true }),
      ]);
    }

    return {
      killedPgids,
      removedWorktrees,
      deletedBranches,
      preservedBranches,
      removedWorkspace: hadWorkspace,
    };
  }

  async getMountGitStatus(input: NodeGetMountGitStatusRequest): Promise<MountGitStatus> {
    if (!(await pathExists(input.worktreePath))) {
      return {
        mountId: input.mountId,
        mountSlug: input.mountSlug,
        nodeId: input.nodeId,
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

    try {
      // Combine branch/HEAD/upstream/status checks into a single porcelain-v2 spawn and run
      // `rev-list --count` in parallel (2 parallel spawns instead of 5 serial spawns).
      const [statusV2Res, aheadRes] = await Promise.all([
        execGitRaw(
          [
            "status",
            "--porcelain=v2",
            "--branch",
            "--untracked-files=normal",
            "--ignore-submodules=none",
          ],
          input.worktreePath,
        ),
        tryExecGit(["rev-list", "--count", `${input.baseRef}..HEAD`], input.worktreePath),
      ]);

      let dirtyFilesCount = 0;
      let stagedCount = 0;
      let untrackedCount = 0;
      let branchName = input.branchName;
      let hasUpstream = false;
      let headSha: string | null = null;

      for (const rawLine of statusV2Res.stdout.split(/\r?\n/)) {
        if (!rawLine) continue;
        if (rawLine.startsWith("# branch.oid ")) {
          const oid = rawLine.slice("# branch.oid ".length).trim();
          if (oid && oid !== "(initial)") {
            headSha = oid.slice(0, 7);
          }
          continue;
        }
        if (rawLine.startsWith("# branch.head ")) {
          const head = rawLine.slice("# branch.head ".length).trim();
          if (head && head !== "(detached)") {
            branchName = head;
          }
          continue;
        }
        if (rawLine.startsWith("# branch.upstream ")) {
          const upstream = rawLine.slice("# branch.upstream ".length).trim();
          if (upstream) {
            hasUpstream = true;
          }
          continue;
        }
        if (rawLine.startsWith("# ")) {
          continue;
        }
        if (rawLine.startsWith("? ")) {
          dirtyFilesCount += 1;
          untrackedCount += 1;
          continue;
        }
        if (rawLine.startsWith("1 ") || rawLine.startsWith("2 ") || rawLine.startsWith("u ")) {
          dirtyFilesCount += 1;
          const indexStatus = rawLine[2];
          if (indexStatus && indexStatus !== ".") {
            stagedCount += 1;
          }
        }
      }

      const aheadCount = aheadRes?.stdout ? Number.parseInt(aheadRes.stdout, 10) || 0 : 0;

      return {
        mountId: input.mountId,
        mountSlug: input.mountSlug,
        nodeId: input.nodeId,
        branchName,
        baseRef: input.baseRef,
        dirtyFilesCount,
        stagedCount,
        untrackedCount,
        aheadCount,
        hasUpstream,
        headSha,
        error: null,
      };
    } catch (err) {
      return {
        mountId: input.mountId,
        mountSlug: input.mountSlug,
        nodeId: input.nodeId,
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

  private async unlinkLegacyDirectMount(
    mount: LegacyDirectMount,
    sourceDir: string,
  ): Promise<void> {
    const taskDir = this.getTaskDir(mount.taskId);
    const workspace = this.getWorkspaceDir(mount.taskId);
    const reposDir = path.join(workspace, "repos");
    const link = path.join(reposDir, mount.mountSlug);
    if (
      path.dirname(taskDir) !== this.tasksDir ||
      path.dirname(link) !== reposDir ||
      link !== mount.worktreePath ||
      !path.isAbsolute(sourceDir)
    )
      return;

    // Never follow a replaced parent or remove a directory or a retargeted link.
    for (const dir of [taskDir, workspace, reposDir]) {
      if (!(await lstatOrNull(dir))?.isDirectory()) return;
    }
    if (!(await lstatOrNull(link))?.isSymbolicLink()) return;
    try {
      const target = path.resolve(reposDir, await readlink(link));
      const [canonSource, canonTarget] = await Promise.all([
        canonicalPath(sourceDir),
        canonicalPath(target),
      ]);
      if (path.relative(canonSource, canonTarget) === "") await unlink(link);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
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
    const canonicalTasksDir = await canonicalPath(this.tasksDir);
    const tasksPrefixes = Array.from(
      new Set([`${canonicalTasksDir}${path.sep}`, `${this.tasksDir}${path.sep}`]),
    );
    for (const repo of input.knownRepos) {
      await this.repoLock.withLock(repo.repoId, async () => {
        for (const mount of repo.legacyDirectMounts ?? []) {
          if (activeSet.has(mount.taskId)) {
            await this.unlinkLegacyDirectMount(mount, repo.sourceGitDir);
          }
        }
        if (!(await isGitDirectory(repo.sourceGitDir))) return;
        await tryExecGit(["worktree", "prune"], repo.sourceGitDir);
        const entries = await listWorktrees(repo.sourceGitDir);
        for (const entry of entries) {
          if (entry.bare) continue;
          const resolvedEntry = await canonicalPath(entry.path);
          const matchedPrefix = tasksPrefixes.find((prefix) => resolvedEntry.startsWith(prefix));
          if (!matchedPrefix) continue;
          const rel = resolvedEntry.slice(matchedPrefix.length);
          const taskId = rel.split(path.sep)[0];
          if (taskId && !activeSet.has(taskId)) {
            await tryExecGit(["worktree", "remove", "--force", resolvedEntry], repo.sourceGitDir);
            if (
              entry.branch?.startsWith(`${BRAND.branchPrefix}/`) ||
              entry.branch?.startsWith("vael/")
            ) {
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
          await this.unlinkDirectSymlinksInWorkspace(workspaceDir);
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

  /**
   * Computes disk usage for this execution node's task workspaces, managed agent binaries,
   * bare repo pool, and lists Vael-managed branches already merged and safe to prune.
   */
  async getStorageUsage(
    input: NodeStorageUsageRequest,
    agentsDir: string,
  ): Promise<NodeStorageUsageResult> {
    const activeSet = new Set(input.activeTaskIds);
    const worktrees: NodeStorageWorktreeEntry[] = [];
    let tasksBytes = 0;

    if (await pathExists(this.tasksDir)) {
      const entries = await readdir(this.tasksDir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const bytes = await getDirectorySizeBytes(path.join(this.tasksDir, entry.name));
        tasksBytes += bytes;
        if (activeSet.has(entry.name) || bytes >= 1024 * 1024) {
          worktrees.push({
            taskId: entry.name,
            bytes,
            active: activeSet.has(entry.name),
          });
        }
      }
    }
    worktrees.sort((a, b) => b.bytes - a.bytes);

    const [agentBinariesBytes, barePoolBytes] = await Promise.all([
      getDirectorySizeBytes(path.join(agentsDir, "bin")).then(
        async (b) => b + (await getDirectorySizeBytes(path.join(agentsDir, "npm"))),
      ),
      getDirectorySizeBytes(this.repoPoolDir),
    ]);

    const prunableMergedBranches: NodePrunableBranch[] = [];
    for (const repo of input.knownRepos) {
      if (!(await isGitDirectory(repo.sourceGitDir))) continue;
      const checkedOutBranches = new Set(
        (await listWorktrees(repo.sourceGitDir))
          .map((w) => w.branch)
          .filter((b): b is string => Boolean(b)),
      );
      const vaelBranches = await listVaelLocalBranches(repo.sourceGitDir);
      for (const branchName of vaelBranches) {
        if (checkedOutBranches.has(branchName)) continue;
        const check = await isBranchSafelyMerged(repo.sourceGitDir, branchName, {
          defaultBranch: repo.defaultBranch,
        });
        if (check.merged && check.mergedInto) {
          prunableMergedBranches.push({
            repoId: repo.repoId,
            repoSlug: repo.slug,
            branchName,
            mergedInto: check.mergedInto,
          });
        }
      }
    }

    return {
      tasksBytes,
      agentBinariesBytes,
      barePoolBytes,
      worktrees,
      prunableMergedBranches,
    };
  }

  /**
   * Safely deletes Vael-managed (`vael/*`) branches that are already merged (merge, rebase, or
   * squash-merge) and not checked out by any active worktree. Never touches unmerged or user branches.
   */
  async pruneMergedBranches(
    input: NodePruneMergedBranchesRequest,
  ): Promise<NodePruneMergedBranchesResult> {
    const activeBranches = new Set(input.activeBranches);
    const deletedBranches: NodePruneMergedBranchesResult["deletedBranches"] = [];
    let preservedCount = 0;

    for (const repo of input.knownRepos) {
      await this.repoLock.withLock(repo.repoId, async () => {
        if (!(await isGitDirectory(repo.sourceGitDir))) return;
        const checkedOutBranches = new Set(
          (await listWorktrees(repo.sourceGitDir))
            .map((w) => w.branch)
            .filter((b): b is string => Boolean(b)),
        );
        const vaelBranches = await listVaelLocalBranches(repo.sourceGitDir);
        for (const branchName of vaelBranches) {
          if (activeBranches.has(branchName) || checkedOutBranches.has(branchName)) {
            preservedCount += 1;
            continue;
          }
          const check = await isBranchSafelyMerged(repo.sourceGitDir, branchName, {
            defaultBranch: repo.defaultBranch,
          });
          if (check.merged && check.mergedInto) {
            const del = await tryExecGit(["branch", "-D", branchName], repo.sourceGitDir);
            if (del !== null) {
              deletedBranches.push({
                repoId: repo.repoId,
                repoSlug: repo.slug,
                branchName,
                mergedInto: check.mergedInto,
              });
            }
          } else {
            preservedCount += 1;
          }
        }
      });
    }

    return { deletedBranches, preservedCount };
  }
}
