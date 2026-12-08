import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { type DiscoveredRepo, slugify } from "@vael/shared";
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

async function detectStack(repoDir: string): Promise<string[]> {
  const stack = new Set<string>();
  let entries: string[];
  try {
    entries = await readdir(repoDir);
  } catch {
    return [];
  }

  const names = new Set(entries);
  if (names.has("package.json")) {
    stack.add("node");
    try {
      const raw = await readFile(path.join(repoDir, "package.json"), "utf8");
      const pkg = JSON.parse(raw) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const allDeps = {
        ...(pkg.dependencies ?? {}),
        ...(pkg.devDependencies ?? {}),
      };
      if ("typescript" in allDeps || names.has("tsconfig.json")) stack.add("ts");
      if ("react" in allDeps) stack.add("react");
      if ("next" in allDeps) stack.add("nextjs");
      if ("electron" in allDeps) stack.add("electron");
    } catch {
      // Ignore malformed package.json
    }
  }
  if (names.has("pnpm-workspace.yaml") || names.has("pnpm-lock.yaml")) stack.add("pnpm");
  if (names.has("tsconfig.json")) stack.add("ts");
  if (names.has("go.mod")) stack.add("go");
  if (names.has("Cargo.toml")) stack.add("rust");
  if (names.has("pyproject.toml") || names.has("requirements.txt")) stack.add("python");
  if (names.has("Dockerfile") || names.has("docker-compose.yml") || names.has("compose.yml")) {
    stack.add("docker");
  }

  return Array.from(stack);
}

async function extractSummary(repoDir: string): Promise<string> {
  // Prefer package.json description if present
  try {
    const raw = await readFile(path.join(repoDir, "package.json"), "utf8");
    const pkg = JSON.parse(raw) as { description?: unknown };
    if (typeof pkg.description === "string" && pkg.description.trim().length > 0) {
      return pkg.description.trim().slice(0, 240);
    }
  } catch {
    // Fall through to README
  }

  for (const readmeName of ["README.md", "readme.md", "README.MD"]) {
    try {
      const raw = await readFile(path.join(repoDir, readmeName), "utf8");
      const lines = raw
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.startsWith("![") && !l.startsWith("[!["));
      if (lines.length > 0) {
        return lines
          .slice(0, 3)
          .join(" ")
          .replace(/^#+\s*/, "")
          .slice(0, 240);
      }
    } catch {
      // Try next candidate
    }
  }
  return "";
}

async function extractDetectedDeps(repoDir: string): Promise<string[]> {
  const deps = new Set<string>();
  try {
    const raw = await readFile(path.join(repoDir, "package.json"), "utf8");
    const pkg = JSON.parse(raw) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };
    const allNames = [
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.devDependencies ?? {}),
      ...Object.keys(pkg.peerDependencies ?? {}),
    ];
    for (const depName of allNames) {
      deps.add(depName.toLowerCase());
      const unscoped = depName.includes("/") ? depName.split("/").pop() : depName;
      if (unscoped) deps.add(unscoped.toLowerCase());
    }
  } catch {
    // No package.json
  }
  try {
    const goMod = await readFile(path.join(repoDir, "go.mod"), "utf8");
    for (const line of goMod.split("\n")) {
      const m = line.trim().match(/^(?:require\s+)?([^\s()]+)\s+v[\d.]/);
      if (m?.[1]) {
        const lastSeg = m[1].split("/").pop();
        if (lastSeg) deps.add(lastSeg.toLowerCase());
      }
    }
  } catch {
    // No go.mod
  }
  return Array.from(deps).slice(0, 120);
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
    const name = path.basename(localPath);
    const [remoteUrl, defaultBranch, stack, summary, detectedDeps] = await Promise.all([
      getRemoteUrl(localPath),
      detectDefaultBranch(localPath),
      detectStack(localPath),
      extractSummary(localPath),
      extractDetectedDeps(localPath),
    ]);
    results.push({
      slug: slugify(name),
      name,
      localPath,
      remoteUrl,
      defaultBranch,
      stack,
      summary,
      detectedDeps,
    });
  }

  results.sort((a, b) => a.slug.localeCompare(b.slug));
  return results;
}
