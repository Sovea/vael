import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { type DefaultBaseStrategy, type RepoRefEntry, VaelError } from "@vael/shared";
import type { Logger } from "pino";

const execFileAsync = promisify(execFile);
const SLOW_GIT_WARN_MS = 1_000;

let gitCommandLogger: Logger | null = null;

/** Registers a local logger for slow/failed Git commands (zero telemetry). */
export function setGitCommandLogger(logger: Logger | null): void {
  gitCommandLogger = logger;
}

function sanitizeGitArgsForLog(args: readonly string[]): string[] {
  return args.map((arg) =>
    // Scrub embedded credentials in clone/fetch URLs like https://user:token@host/repo.git
    arg.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+)@/gi, "$1[REDACTED]@"),
  );
}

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
  return runGit(args, cwd, { timeoutMs, extraEnv, trim: true });
}

/**
 * Like {@link execGit} but keeps stdout byte-exact. Use it for column-sensitive output such as
 * `git status --porcelain`, where a leading space is significant.
 */
export async function execGitRaw(args: string[], cwd: string): Promise<GitExecResult> {
  return runGit(args, cwd, { timeoutMs: 60_000, trim: false });
}

async function runGit(
  args: string[],
  cwd: string,
  options: {
    timeoutMs: number;
    extraEnv?: Record<string, string>;
    trim: boolean;
    quietError?: boolean;
  },
): Promise<GitExecResult> {
  const { timeoutMs, extraEnv } = options;
  const startedAt = Date.now();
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
    const durationMs = Date.now() - startedAt;
    if (gitCommandLogger && durationMs >= SLOW_GIT_WARN_MS) {
      gitCommandLogger.warn(
        { args: sanitizeGitArgsForLog(args), cwd, durationMs },
        "Slow git command",
      );
    }
    return { stdout: options.trim ? stdout.trim() : stdout, stderr: stderr.trim() };
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    const e = err as Error & {
      stderr?: string;
      stdout?: string;
      code?: number | string;
      killed?: boolean;
    };
    const stderr = (e.stderr ?? "").trim();
    if (gitCommandLogger && (!options.quietError || e.killed || durationMs >= SLOW_GIT_WARN_MS)) {
      gitCommandLogger.warn(
        {
          args: sanitizeGitArgsForLog(args),
          cwd,
          durationMs,
          exitCode: e.code,
          timedOut: Boolean(e.killed),
          stderr: stderr.slice(0, 300),
        },
        e.killed ? "Git command timed out" : "Git command failed",
      );
    }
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
    return await runGit(args, cwd, { timeoutMs, trim: true, quietError: true });
  } catch {
    return null;
  }
}

/**
 * Executes a Git command that consumes structured batch input on stdin (for example
 * `git update-ref --stdin`), avoiding N process spawns for N ref mutations.
 */
export async function execGitWithStdin(
  args: string[],
  cwd: string,
  stdinContent: string,
  timeoutMs = 15_000,
): Promise<GitExecResult> {
  return await new Promise<GitExecResult>((resolve, reject) => {
    const child = spawn("git", args, {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
      },
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(
        new VaelError(
          "GIT_ERROR",
          `git ${args.join(" ")} timed out after ${timeoutMs}ms in ${cwd}`,
          {
            args,
            cwd,
            timeoutMs,
          },
        ),
      );
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new VaelError("GIT_ERROR", `git ${args.join(" ")} failed in ${cwd}: ${err.message}`));
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8").trim();
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(
          new VaelError(
            "GIT_ERROR",
            `git ${args.join(" ")} failed in ${cwd}: ${stderr || `exit code ${code}`}`,
            { args, cwd, stderr, exitCode: code },
          ),
        );
      }
    });

    child.stdin.on("error", () => {
      // Ignore EPIPE if git exits early
    });
    child.stdin.end(stdinContent, "utf8");
  });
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
  baseStrategy: DefaultBaseStrategy = "local_head",
): Promise<string> {
  const remote = await detectPrimaryRemote(repoDir);

  if (requestedRef) {
    if (await hasGitRef(repoDir, requestedRef)) {
      return requestedRef;
    }
    if (
      remote &&
      !requestedRef.includes("/") &&
      (await hasGitRef(repoDir, `${remote}/${requestedRef}`))
    ) {
      return `${remote}/${requestedRef}`;
    }
    throw new VaelError(
      "GIT_ERROR",
      `Requested base ref '${requestedRef}' does not exist in ${repoDir}`,
    );
  }

  const candidates: string[] = [];
  if (baseStrategy === "local_head") {
    const isBareRes = await tryExecGit(["rev-parse", "--is-bare-repository"], repoDir);
    if (isBareRes?.stdout !== "true") {
      const headBranch = await tryExecGit(["symbolic-ref", "--short", "HEAD"], repoDir);
      if (headBranch?.stdout) {
        candidates.push(headBranch.stdout);
      } else {
        // Detached HEAD on a local checkout: respect the checked-out commit instead of falling back to main.
        candidates.push("HEAD");
      }
    }
  }
  if (remote) {
    candidates.push(`${remote}/${defaultBranch}`);
  }
  candidates.push(defaultBranch, "HEAD");

  for (const candidate of candidates) {
    if (await hasGitRef(repoDir, candidate)) {
      return candidate;
    }
  }
  throw new VaelError("GIT_ERROR", `Unable to resolve a valid base ref in ${repoDir}`);
}

function extractBranchForTargetedFetch(
  targetRef: string | undefined,
  remote: string,
): string | null {
  const trimmed = targetRef?.trim();
  if (!trimmed) return null;
  if (trimmed === "HEAD" || /^[0-9a-f]{7,40}$/i.test(trimmed)) return null;
  const remotePrefix = `${remote}/`;
  const withoutRemote = trimmed.startsWith(remotePrefix)
    ? trimmed.slice(remotePrefix.length)
    : trimmed;
  if (withoutRemote.startsWith("refs/")) {
    const match = /^refs\/(?:heads|remotes\/[^/]+)\/(.+)$/.exec(withoutRemote);
    return match?.[1] ?? null;
  }
  return withoutRemote || null;
}

export async function tryFetchRemoteBestEffort(
  repoDir: string,
  options: { isBare?: boolean; timeoutMs?: number; targetRef?: string } = {},
): Promise<{ fetched: boolean; warning: string | null }> {
  const remote = (await detectPrimaryRemote(repoDir)) ?? (options.isBare ? "origin" : null);
  if (!remote) {
    return { fetched: false, warning: null };
  }
  const timeoutMs = options.timeoutMs ?? 8_000;
  const targetBranch = extractBranchForTargetedFetch(options.targetRef, remote);

  // Fast targeted single-ref fetch with `--no-tags` avoids pulling thousands of unrelated
  // branches/tags on large monorepos. Falls back to full fetch if the target ref is a tag
  // or non-branch refspec.
  if (targetBranch) {
    const targetedArgs = options.isBare
      ? ["fetch", "--no-tags", remote, `+refs/heads/${targetBranch}:refs/heads/${targetBranch}`]
      : ["fetch", "--no-tags", remote, targetBranch];
    try {
      await execGit(targetedArgs, repoDir, timeoutMs);
      return { fetched: true, warning: null };
    } catch {
      // Fall through to general fetch (e.g. tag, deleted branch, or custom refspec)
    }
  }

  const args = options.isBare
    ? ["fetch", "--no-tags", "--prune", remote, "+refs/heads/*:refs/heads/*"]
    : ["fetch", "--no-tags", "--prune", remote];
  try {
    await execGit(args, repoDir, timeoutMs);
    return { fetched: true, warning: null };
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    const shortMsg = raw.length > 180 ? `${raw.slice(0, 177)}...` : raw;
    return { fetched: false, warning: `Fetch skipped (${remote}): ${shortMsg}` };
  }
}

export interface ListedGitRefs {
  primaryRemote: string | null;
  resolvedDefaultRef: string | null;
  localHeadBranch: string | null;
  localHeadDirtyCount: number;
  refs: RepoRefEntry[];
}

export async function listGitRefs(repoDir: string, defaultBranch: string): Promise<ListedGitRefs> {
  const primaryRemote = await detectPrimaryRemote(repoDir);
  const isBareRes = await tryExecGit(["rev-parse", "--is-bare-repository"], repoDir);
  const isBare = isBareRes?.stdout === "true";

  let resolvedDefaultRef: string | null = null;
  try {
    resolvedDefaultRef = await resolveBaseRef(repoDir, undefined, defaultBranch, "remote_default");
  } catch {
    resolvedDefaultRef = null;
  }

  let localHeadBranch: string | null = null;
  let localHeadDirtyCount = 0;
  if (!isBare) {
    const headRes = await tryExecGit(["symbolic-ref", "--short", "HEAD"], repoDir);
    localHeadBranch = headRes?.stdout || null;
    const statusRes = await tryExecGit(["status", "--porcelain=v1"], repoDir);
    if (statusRes?.stdout) {
      localHeadDirtyCount = statusRes.stdout
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0).length;
    }
  }

  const fmt =
    "%(refname)%09%(refname:short)%09%(objectname:short)%09%(committerdate:unix)%09%(subject)";
  const rawRes = await tryExecGit(
    ["for-each-ref", "--sort=-committerdate", `--format=${fmt}`, "refs/heads", "refs/remotes"],
    repoDir,
  );

  const refs: RepoRefEntry[] = [];
  if (rawRes?.stdout) {
    for (const line of rawRes.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [fullRef, shortName, sha, unixStr, ...subjectParts] = line.split("\t");
      if (!fullRef || !shortName) continue;
      // Skip remote HEAD symbolic pointers like origin/HEAD
      if (fullRef.startsWith("refs/remotes/") && fullRef.endsWith("/HEAD")) continue;

      const isRemote = fullRef.startsWith("refs/remotes/");
      const unixSec = Number(unixStr);
      const committedAt = Number.isFinite(unixSec) && unixSec > 0 ? unixSec * 1000 : null;
      const subject = subjectParts.join("\t").trim() || null;
      const isDefault = resolvedDefaultRef !== null && shortName === resolvedDefaultRef;
      const isCurrentLocalHead =
        !isRemote && localHeadBranch !== null && shortName === localHeadBranch;

      refs.push({
        ref: shortName,
        name: shortName,
        kind: isDefault
          ? "default"
          : isCurrentLocalHead
            ? "local_head"
            : isRemote
              ? "remote"
              : "local",
        sha: sha || null,
        subject,
        committedAt,
        isDefault,
        isCurrentLocalHead,
        dirty: isCurrentLocalHead && localHeadDirtyCount > 0,
        dirtyFilesCount: isCurrentLocalHead ? localHeadDirtyCount : 0,
      });
    }
  }

  // Include a synthetic local_head entry when a non-bare local checkout is on a detached HEAD.
  if (!isBare && localHeadBranch === null) {
    const detachedRes = await tryExecGit(
      ["show", "-s", "--format=%h%x09%ct%x09%s", "HEAD"],
      repoDir,
    );
    if (detachedRes?.stdout) {
      const [sha, unixStr, ...subjectParts] = detachedRes.stdout.split("\t");
      const unixSec = Number(unixStr);
      refs.unshift({
        ref: "HEAD",
        name: sha ? `HEAD (${sha})` : "HEAD",
        kind: "local_head",
        sha: sha || null,
        subject: subjectParts.join("\t").trim() || null,
        committedAt: Number.isFinite(unixSec) && unixSec > 0 ? unixSec * 1000 : null,
        isDefault: false,
        isCurrentLocalHead: true,
        dirty: localHeadDirtyCount > 0,
        dirtyFilesCount: localHeadDirtyCount,
      });
    }
  }

  return {
    primaryRemote,
    resolvedDefaultRef,
    localHeadBranch,
    localHeadDirtyCount,
    refs,
  };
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
