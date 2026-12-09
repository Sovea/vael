import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { type DiscoveredRepo, slugify, stripMarkdownToPlainText, VaelError } from "@vael/shared";
import { detectDefaultBranch, getRemoteUrl } from "./git.js";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "target",
  ".next",
  ".nuxt",
  ".venv",
  "venv",
  "__pycache__",
  ".vael",
  ".vael-node",
]);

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

async function isPrimaryGitRepo(dir: string): Promise<boolean> {
  try {
    const gitStat = await lstat(path.join(dir, ".git"));
    // Primary clones have a `.git` directory; linked worktrees have a `.git` file.
    return gitStat.isDirectory();
  } catch {
    return false;
  }
}

async function isGitRepo(dir: string): Promise<boolean> {
  try {
    const gitStat = await lstat(path.join(dir, ".git"));
    return gitStat.isDirectory() || gitStat.isFile();
  } catch {
    return false;
  }
}

/**
 * Inspect a single local Git repository using pure Git metadata (no language/stack heuristics).
 */
export async function inspectLocalRepo(localPath: string): Promise<DiscoveredRepo> {
  const resolved = path.resolve(localPath);
  if (!(await isGitRepo(resolved))) {
    throw new VaelError(
      "VALIDATION_ERROR",
      `Path '${resolved}' is not a Git repository (missing .git).`,
    );
  }
  const name = path.basename(resolved);
  const [remoteUrl, defaultBranch, summary] = await Promise.all([
    getRemoteUrl(resolved),
    detectDefaultBranch(resolved),
    extractReadmeSummary(resolved),
  ]);
  return {
    slug: slugify(name),
    name,
    localPath: resolved,
    remoteUrl,
    defaultBranch,
    stack: [],
    summary,
  };
}

async function walkForRepos(
  dir: string,
  depth: number,
  maxDepth: number,
  out: string[],
): Promise<void> {
  if (await isPrimaryGitRepo(dir)) {
    out.push(dir);
    return;
  }
  if (depth >= maxDepth) return;

  let entries: import("node:fs").Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith(".") || IGNORED_DIRS.has(entry.name)) continue;
    await walkForRepos(path.join(dir, entry.name), depth + 1, maxDepth, out);
  }
}

export async function scanLocalRepos(roots: string[], maxDepth = 2): Promise<DiscoveredRepo[]> {
  const discoveredDirs = new Set<string>();
  for (const root of roots) {
    const resolved = path.resolve(root);
    const found: string[] = [];
    await walkForRepos(resolved, 0, maxDepth, found);
    for (const d of found) discoveredDirs.add(d);
  }

  const results: DiscoveredRepo[] = [];
  for (const localPath of discoveredDirs) {
    results.push(await inspectLocalRepo(localPath));
  }

  results.sort((a, b) => a.slug.localeCompare(b.slug));
  return results;
}
