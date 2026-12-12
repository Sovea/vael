import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { VaelError } from "@vael/shared";

const execFileAsync = promisify(execFile);

export interface GitExecResult {
  stdout: string;
  stderr: string;
}

export async function execGit(
  args: string[],
  cwd: string,
  timeoutMs = 60_000,
  extraEnv?: Record<string, string>,
): Promise<GitExecResult> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        ...extraEnv,
      },
    });
    return { stdout: stdout.trim(), stderr: stderr.trim() };
  } catch (err) {
    const e = err as Error & { stderr?: string; stdout?: string; code?: number | string };
    const stderr = (e.stderr ?? "").trim();
    throw new VaelError(
      "GIT_ERROR",
      `git ${args.join(" ")} failed in ${cwd}: ${stderr || e.message}`,
      { args, cwd, stderr, exitCode: e.code },
    );
  }
}

export async function tryExecGit(
  args: string[],
  cwd: string,
  timeoutMs = 15_000,
): Promise<GitExecResult | null> {
  try {
    return await execGit(args, cwd, timeoutMs);
  } catch {
    return null;
  }
}

export async function detectPrimaryRemote(repoDir: string): Promise<string | null> {
  // 1. Prefer the remote configured for the current branch (if on a branch)
  const headBranch = await tryExecGit(["symbolic-ref", "--short", "HEAD"], repoDir);
  if (headBranch?.stdout) {
    const branchRemote = await tryExecGit(
      ["config", "--get", `branch.${headBranch.stdout}.remote`],
      repoDir,
    );
    if (branchRemote?.stdout) {
      return branchRemote.stdout;
    }
  }
  // 2. Otherwise inspect configured remotes: prefer "origin" if present, else first available remote
  const remotesRes = await tryExecGit(["remote"], repoDir);
  if (!remotesRes?.stdout) return null;
  const remotes = remotesRes.stdout
    .split(/\r?\n/)
    .map((r) => r.trim())
    .filter(Boolean);
  if (remotes.length === 0) return null;
  return remotes.includes("origin") ? "origin" : (remotes[0] ?? null);
}

export async function getRemoteUrl(repoDir: string): Promise<string | null> {
  const remote = await detectPrimaryRemote(repoDir);
  if (!remote) return null;
  const res = await tryExecGit(["remote", "get-url", remote], repoDir);
  return res && res.stdout.length > 0 ? res.stdout : null;
}

export async function detectDefaultBranch(repoDir: string): Promise<string> {
  const remote = await detectPrimaryRemote(repoDir);
  if (remote) {
    const remoteHead = await tryExecGit(
      ["symbolic-ref", "--short", `refs/remotes/${remote}/HEAD`],
      repoDir,
    );
    if (remoteHead?.stdout) {
      return remoteHead.stdout.replace(
        new RegExp(`^${remote.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/`),
        "",
      );
    }
  }

  const headRef = await tryExecGit(["symbolic-ref", "--short", "HEAD"], repoDir);
  if (headRef?.stdout) {
    return headRef.stdout;
  }

  for (const candidate of ["main", "master"]) {
    const check = await tryExecGit(["rev-parse", "--verify", candidate], repoDir);
    if (check) return candidate;
  }
  return "main";
}

export async function hasGitRef(repoDir: string, ref: string): Promise<boolean> {
  const res = await tryExecGit(["rev-parse", "--verify", "--quiet", ref], repoDir);
  return res !== null;
}

export async function resolveBaseRef(
  repoDir: string,
  requestedRef: string | undefined,
  defaultBranch: string,
): Promise<string> {
  if (requestedRef) {
    if (await hasGitRef(repoDir, requestedRef)) {
      return requestedRef;
    }
    throw new VaelError(
      "GIT_ERROR",
      `Requested base ref '${requestedRef}' does not exist in ${repoDir}`,
    );
  }

  const remote = await detectPrimaryRemote(repoDir);
  const candidates = [...(remote ? [`${remote}/${defaultBranch}`] : []), defaultBranch, "HEAD"];
  for (const candidate of candidates) {
    if (await hasGitRef(repoDir, candidate)) {
      return candidate;
    }
  }
  throw new VaelError("GIT_ERROR", `Unable to resolve a valid base ref in ${repoDir}`);
}

export interface GitWorktreeEntry {
  path: string;
  head: string | null;
  branch: string | null;
  bare: boolean;
}

export async function listWorktrees(repoDir: string): Promise<GitWorktreeEntry[]> {
  const res = await tryExecGit(["worktree", "list", "--porcelain"], repoDir);
  if (!res?.stdout) return [];

  const entries: GitWorktreeEntry[] = [];
  let current: GitWorktreeEntry | null = null;

  for (const rawLine of res.stdout.split("\n")) {
    const line = rawLine.trim();
    if (line.length === 0) {
      if (current) {
        entries.push(current);
        current = null;
      }
      continue;
    }
    if (line.startsWith("worktree ")) {
      if (current) entries.push(current);
      current = {
        path: line.slice("worktree ".length),
        head: null,
        branch: null,
        bare: false,
      };
    } else if (current) {
      if (line.startsWith("HEAD ")) {
        current.head = line.slice("HEAD ".length);
      } else if (line.startsWith("branch ")) {
        current.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
      } else if (line === "bare") {
        current.bare = true;
      }
    }
  }
  if (current) entries.push(current);
  return entries;
}
