import { access, lstat, mkdir, readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type BrowseDirectoryResult,
  type DirectoryEntry,
  type InspectedLocalRepo,
  type NodeCloneRepoRequest,
  type NodeCreateRepoRequest,
  slugify,
  stripMarkdownToPlainText,
  VaelError,
} from "@vael/shared";
import { detectDefaultBranch, execGit, getRemoteUrl, tryExecGit } from "./git.js";

export function expandHomePath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") {
    return os.homedir();
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

export async function isGitDirectory(dir: string): Promise<boolean> {
  try {
    const gitStat = await lstat(path.join(dir, ".git"));
    return gitStat.isDirectory() || gitStat.isFile();
  } catch {
    return false;
  }
}

async function extractReadmeSummary(repoDir: string): Promise<string> {
  for (const readmeName of ["README.md", "readme.md", "README.MD", "README"]) {
    try {
      const raw = await readFile(path.join(repoDir, readmeName), "utf8");
      const lines = raw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(
          (l) => l.length > 0 && !l.startsWith("![") && !l.startsWith("[![") && !l.startsWith("<"),
        );
      if (lines.length > 0) {
        return stripMarkdownToPlainText(lines.slice(0, 3).join(" "), 240);
      }
    } catch {
      // Try next candidate
    }
  }
  return "";
}

function validateFolderName(raw: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0")
  ) {
    throw new VaelError(
      "VALIDATION_ERROR",
      `Invalid folder name '${raw}'. Provide a single directory name without path separators.`,
    );
  }
  return trimmed;
}

export function deriveFolderNameFromUrl(remoteUrl: string): string {
  const normalized = remoteUrl.trim().replace(/[\\/]+$/, "");
  const colonIdx = normalized.indexOf(":");
  const tail =
    colonIdx !== -1 && !normalized.includes("://") && !/^[A-Za-z]:/.test(normalized)
      ? normalized.slice(colonIdx + 1)
      : normalized;
  const segment = tail.split(/[\\/]/).filter(Boolean).pop();
  const stripped = segment ? segment.replace(/\.git$/i, "") : "";
  return stripped || "repo";
}

/**
 * Inspect a single local directory (Git repository or plain folder) using pure filesystem/Git metadata.
 */
export async function inspectLocalRepo(localPath: string): Promise<InspectedLocalRepo> {
  const resolved = expandHomePath(localPath);
  let dirStat: import("node:fs").Stats;
  try {
    dirStat = await stat(resolved);
  } catch {
    throw new VaelError("VALIDATION_ERROR", `Directory does not exist: '${resolved}'.`);
  }
  if (!dirStat.isDirectory()) {
    throw new VaelError("VALIDATION_ERROR", `Path '${resolved}' is not a directory.`);
  }

  const name = path.basename(resolved) || "repo";
  const git = await isGitDirectory(resolved);
  if (!git) {
    const summary = await extractReadmeSummary(resolved);
    return {
      slug: slugify(name),
      name,
      localPath: resolved,
      vcsKind: "none",
      remoteUrl: null,
      defaultBranch: "",
      summary,
    };
  }

  const [remoteUrl, defaultBranch, summary] = await Promise.all([
    getRemoteUrl(resolved),
    detectDefaultBranch(resolved),
    extractReadmeSummary(resolved),
  ]);

  return {
    slug: slugify(name),
    name,
    localPath: resolved,
    vcsKind: "git",
    remoteUrl,
    defaultBranch,
    summary,
  };
}

/**
 * Browse subdirectories of a local path on this node for the lightweight directory browser UI.
 */
export async function browseDirectory(input?: {
  path?: string;
  showHidden?: boolean;
}): Promise<BrowseDirectoryResult> {
  const homeDir = os.homedir();
  const requested = input?.path?.trim();
  const resolved = requested ? expandHomePath(requested) : homeDir;
  const showHidden = Boolean(input?.showHidden);

  let dirStat: import("node:fs").Stats;
  try {
    dirStat = await stat(resolved);
  } catch {
    throw new VaelError("VALIDATION_ERROR", `Directory does not exist: '${resolved}'.`);
  }
  if (!dirStat.isDirectory()) {
    throw new VaelError("VALIDATION_ERROR", `Path '${resolved}' is not a directory.`);
  }

  let rawEntries: import("node:fs").Dirent[];
  try {
    rawEntries = await readdir(resolved, { withFileTypes: true });
  } catch (err) {
    throw new VaelError(
      "VALIDATION_ERROR",
      `Cannot read directory '${resolved}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const candidateDirs: Array<{ name: string; fullPath: string }> = [];
  for (const entry of rawEntries) {
    if (!showHidden && entry.name.startsWith(".")) continue;
    const fullPath = path.join(resolved, entry.name);
    if (entry.isDirectory()) {
      candidateDirs.push({ name: entry.name, fullPath });
    } else if (entry.isSymbolicLink()) {
      try {
        const targetStat = await stat(fullPath);
        if (targetStat.isDirectory()) {
          candidateDirs.push({ name: entry.name, fullPath });
        }
      } catch {
        // Ignore broken or unreadable symlinks
      }
    }
  }

  const entries: DirectoryEntry[] = await Promise.all(
    candidateDirs.map(async (item) => ({
      name: item.name,
      path: item.fullPath,
      isGitRepo: await isGitDirectory(item.fullPath),
    })),
  );

  entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));

  const parent = path.dirname(resolved);
  const parentPath = parent !== resolved ? parent : null;
  const currentIsGit = await isGitDirectory(resolved);

  return {
    currentPath: resolved,
    parentPath,
    homeDir,
    isGitRepo: currentIsGit,
    entries,
  };
}

/**
 * Clone a remote Git repository into a target local directory and inspect it.
 */
export async function cloneLocalRepo(input: NodeCloneRepoRequest): Promise<InspectedLocalRepo> {
  const remoteUrl = input.remoteUrl.trim();
  if (!remoteUrl || remoteUrl.startsWith("-")) {
    throw new VaelError("VALIDATION_ERROR", "Provide a valid Git repository URL.");
  }

  const parentDir = expandHomePath(input.parentDir);
  const folderName = validateFolderName(
    input.folderName?.trim() || deriveFolderNameFromUrl(remoteUrl),
  );
  const targetDir = path.join(parentDir, folderName);

  if (await pathExists(targetDir)) {
    throw new VaelError(
      "CONFLICT",
      `Target directory already exists: '${targetDir}'. Choose a different folder name or add it as a local folder.`,
    );
  }

  await mkdir(parentDir, { recursive: true });
  await execGit(["clone", "--", remoteUrl, targetDir], parentDir, 300_000);
  return inspectLocalRepo(targetDir);
}

/**
 * Create a new local directory (optionally initialized as a Git repo with an initial commit so worktrees work immediately).
 */
export async function createLocalRepo(input: NodeCreateRepoRequest): Promise<InspectedLocalRepo> {
  const parentDir = expandHomePath(input.parentDir);
  const folderName = validateFolderName(input.name);
  const targetDir = path.join(parentDir, folderName);

  if (await pathExists(targetDir)) {
    throw new VaelError("CONFLICT", `Directory already exists: '${targetDir}'.`);
  }

  await mkdir(targetDir, { recursive: true });

  if (input.initGit !== false) {
    try {
      await execGit(["init", "-b", "main"], targetDir);
    } catch {
      await execGit(["init"], targetDir);
      await tryExecGit(["symbolic-ref", "HEAD", "refs/heads/main"], targetDir);
    }

    try {
      await execGit(["commit", "--allow-empty", "-m", "Initial commit"], targetDir);
    } catch {
      await execGit(
        [
          "-c",
          "user.name=Vael",
          "-c",
          "user.email=vael@local",
          "commit",
          "--allow-empty",
          "-m",
          "Initial commit",
        ],
        targetDir,
      );
    }
  }

  return inspectLocalRepo(targetDir);
}
