import { access, lstat, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  BRAND,
  type DiscoveredSkill,
  type GlobalSkillRecord,
  mcpToolName,
  shortTaskId,
} from "@vael/shared";
import { tryExecGit } from "./git.js";
import { linkDirectory } from "./platform/fs-security.js";

const INSTRUCTION_CANDIDATES = [
  "AGENTS.md",
  "CLAUDE.md",
  "GEMINI.md",
  ".cursorrules",
  ".github/copilot-instructions.md",
];

const SKILL_ROOT_CANDIDATES = [
  ".agents/skills",
  ".claude/skills",
  ".codex/skills",
  ".gemini/skills",
] as const;

const GLOBAL_SKILL_ROOTS = [
  { rel: ".agents/skills", label: "~/.agents/skills" },
  { rel: ".claude/skills", label: "~/.claude/skills" },
  { rel: ".codex/skills", label: "~/.codex/skills" },
  { rel: ".gemini/config/skills", label: "~/.gemini/config/skills" },
  { rel: ".gemini/skills", label: "~/.gemini/skills" },
] as const;

export async function discoverGlobalSkills(homeDir = os.homedir()): Promise<GlobalSkillRecord[]> {
  const seenNames = new Set<string>();
  const seenCanonicalPaths = new Set<string>();
  const skills: GlobalSkillRecord[] = [];

  for (const rootSpec of GLOBAL_SKILL_ROOTS) {
    const absRoot = path.join(homeDir, rootSpec.rel);
    if (!(await exists(absRoot))) continue;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await readdir(absRoot, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (entry.name.startsWith(".")) continue;
      if (seenNames.has(entry.name)) continue;

      const skillFile = path.join(absRoot, entry.name, "SKILL.md");
      if (!(await exists(skillFile))) continue;

      const canonicalFile = await realpath(skillFile).catch(() => path.resolve(skillFile));
      if (seenCanonicalPaths.has(canonicalFile)) continue;

      let description = "";
      try {
        const content = await readFile(skillFile, "utf8");
        description = parseSkillDescription(content);
      } catch {
        description = "";
      }

      seenNames.add(entry.name);
      seenCanonicalPaths.add(canonicalFile);
      skills.push({
        name: entry.name,
        description,
        source: "global",
        rootLabel: rootSpec.label,
        skillFilePath: skillFile,
      });
    }
  }

  skills.sort((a, b) => a.name.localeCompare(b.name));
  return skills;
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

function parseSkillDescription(content: string): string {
  // Parse YAML frontmatter description (including multi-line folded '>' and literal '|' block scalars)
  const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (fmMatch?.[1]) {
    const lines = fmMatch[1].split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      const m = line.match(/^description:\s*(.*)$/);
      if (!m) continue;
      const inline = (m[1] ?? "").trim();
      if (inline === ">" || inline === "|-" || inline === ">-" || inline === "|") {
        const blockLines: string[] = [];
        for (let j = i + 1; j < lines.length; j += 1) {
          const next = lines[j] ?? "";
          if (/^\s+\S/.test(next)) {
            blockLines.push(next.trim());
          } else if (next.trim() === "") {
            if (blockLines.length > 0) blockLines.push("");
          } else {
            break;
          }
        }
        const joined = blockLines.join(" ").replace(/\s+/g, " ").trim();
        if (joined) return joined.slice(0, 200);
      } else if (inline) {
        return inline.replace(/^["']|["']$/g, "").slice(0, 200);
      }
    }
  }
  const firstLine = content
    .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  return (firstLine ?? "").replace(/^#+\s*/, "").slice(0, 200);
}

export interface RepoContextDiscovery {
  repoSlug: string;
  instructionsFiles: string[];
  skills: DiscoveredSkill[];
}

export async function discoverRepoInstructionsAndSkills(
  worktreePath: string,
  repoSlug: string,
): Promise<RepoContextDiscovery> {
  const instructionsFiles: string[] = [];
  for (const rel of INSTRUCTION_CANDIDATES) {
    if (await exists(path.join(worktreePath, rel))) {
      instructionsFiles.push(`repos/${repoSlug}/${rel}`);
    }
  }

  const seenSkillNames = new Set<string>();
  const skills: DiscoveredSkill[] = [];

  for (const relRoot of SKILL_ROOT_CANDIDATES) {
    const rootDir = path.join(worktreePath, relRoot);
    if (!(await exists(rootDir))) continue;

    let entries: import("node:fs").Dirent[];
    try {
      entries = await readdir(rootDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (seenSkillNames.has(entry.name)) continue;

      const skillDir = path.join(rootDir, entry.name);
      const skillFile = path.join(skillDir, "SKILL.md");
      if (!(await exists(skillFile))) continue;

      seenSkillNames.add(entry.name);
      let description = "";
      try {
        const content = await readFile(skillFile, "utf8");
        description = parseSkillDescription(content);
      } catch {
        description = "";
      }

      skills.push({
        name: entry.name,
        repoSlug,
        namespacedName: `${repoSlug}--${entry.name}`,
        sourceDir: skillDir,
        skillFilePath: `repos/${repoSlug}/${relRoot}/${entry.name}/SKILL.md`,
        projectedPath: null,
        description,
      });
    }
  }

  return { repoSlug, instructionsFiles, skills };
}

async function safeRemoveSymlinkOrPath(target: string): Promise<void> {
  try {
    await lstat(target);
    await rm(target, { recursive: true, force: true });
  } catch {
    // Not present
  }
}

export interface ProjectedMountMeta {
  mountMode?: "worktree" | "direct";
  localPath?: string;
  branchName?: string;
  baseRef?: string;
  headSha?: string | null;
}

const DIRECT_MOUNTS_META_FILENAME = "direct-mounts.json";

function directMountsMetaPath(workspaceDir: string): string {
  return path.join(path.dirname(workspaceDir), DIRECT_MOUNTS_META_FILENAME);
}

async function readTrackedDirectMounts(workspaceDir: string): Promise<Record<string, string>> {
  try {
    const raw = await readFile(directMountsMetaPath(workspaceDir), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" && v.length > 0) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

async function writeTrackedDirectMounts(
  workspaceDir: string,
  entries: Record<string, string>,
): Promise<void> {
  const metaFile = directMountsMetaPath(workspaceDir);
  await mkdir(path.dirname(metaFile), { recursive: true });
  await writeFile(metaFile, JSON.stringify(entries, null, 2), "utf8");
}

export async function removeTrackedDirectMount(
  workspaceDir: string,
  mountSlug: string,
): Promise<void> {
  const tracked = await readTrackedDirectMounts(workspaceDir);
  if (!(mountSlug in tracked)) return;
  delete tracked[mountSlug];
  await writeTrackedDirectMounts(workspaceDir, tracked);
}

export async function projectWorkspaceContext(input: {
  taskId: string;
  workspaceDir: string;
  specMd: string;
  portSlot: { slotId: number; portBase: number; portEnd: number };
  mountMetaBySlug?: Record<string, ProjectedMountMeta>;
}): Promise<{
  repos: RepoContextDiscovery[];
}> {
  const trackedDirectMounts = await readTrackedDirectMounts(input.workspaceDir);
  let trackedChanged = false;
  for (const [slug, meta] of Object.entries(input.mountMetaBySlug ?? {})) {
    if (meta.mountMode === "direct" && meta.localPath) {
      const canonical = await realpath(meta.localPath).catch(() =>
        path.resolve(meta.localPath ?? ""),
      );
      if (trackedDirectMounts[slug] !== canonical) {
        trackedDirectMounts[slug] = canonical;
        trackedChanged = true;
      }
    } else if (meta.mountMode === "worktree" && slug in trackedDirectMounts) {
      delete trackedDirectMounts[slug];
      trackedChanged = true;
    }
  }
  if (trackedChanged) {
    await writeTrackedDirectMounts(input.workspaceDir, trackedDirectMounts);
  }

  const reposDir = path.join(input.workspaceDir, "repos");
  const mountedSlugs: string[] = [];
  try {
    const entries = await readdir(reposDir, { withFileTypes: true });
    for (const e of entries) {
      if (e.isDirectory()) {
        mountedSlugs.push(e.name);
        continue;
      }
      // Only project symlinks that correspond to explicitly tracked direct mounts whose target
      // matches the registered local checkout path (never project leftover/untracked links).
      if (e.isSymbolicLink()) {
        const expectedTarget = trackedDirectMounts[e.name];
        if (!expectedTarget) continue;
        const resolved = await realpath(path.join(reposDir, e.name)).catch(() => null);
        if (resolved && resolved === expectedTarget) {
          mountedSlugs.push(e.name);
        }
      }
    }
    mountedSlugs.sort();
  } catch {
    // No repos directory yet
  }

  const discoveries: RepoContextDiscovery[] = [];
  for (const slug of mountedSlugs) {
    const wtPath = path.join(reposDir, slug);
    discoveries.push(await discoverRepoInstructionsAndSkills(wtPath, slug));
  }

  // Refresh namespaced skill symlinks across all supported workspace skill roots
  const projectionRoots = SKILL_ROOT_CANDIDATES.map((rel) => path.join(input.workspaceDir, rel));

  const desiredNamespacedNames = new Set<string>();
  for (const d of discoveries) {
    for (const s of d.skills) {
      desiredNamespacedNames.add(s.namespacedName);
    }
  }

  for (const projRoot of projectionRoots) {
    if (desiredNamespacedNames.size > 0) {
      await mkdir(projRoot, { recursive: true });
    }
    if (await exists(projRoot)) {
      const existing = await readdir(projRoot);
      for (const name of existing) {
        if (!desiredNamespacedNames.has(name)) {
          await safeRemoveSymlinkOrPath(path.join(projRoot, name));
        }
      }
    }
  }

  for (const d of discoveries) {
    for (const skill of d.skills) {
      const primaryLink = path.join(projectionRoots[0] ?? "", skill.namespacedName);
      for (const projRoot of projectionRoots) {
        const linkPath = path.join(projRoot, skill.namespacedName);
        await safeRemoveSymlinkOrPath(linkPath);
        await linkDirectory(skill.sourceDir, linkPath);
      }
      skill.projectedPath = primaryLink;
    }
  }

  // Build root workspace index (written to .vael-context.md, AGENTS.md, CLAUDE.md)
  const composePrefix = BRAND.cli.replace(/[^a-z0-9]/gi, "_") || "vael";
  const repoLines: string[] = [];
  if (discoveries.length === 0) {
    repoLines.push(
      `_No repositories mounted yet. Use \`${mcpToolName("search_repos")}\`, \`${mcpToolName("list_repo_refs")}\`, and \`${mcpToolName("mount_repo")}\` to discover and mount repos on demand._`,
    );
  } else {
    for (const d of discoveries) {
      const wtPath = path.join(reposDir, d.repoSlug);
      const meta = input.mountMetaBySlug?.[d.repoSlug];
      const entryStat = await lstat(wtPath).catch(() => null);
      const isDirectMount = meta?.mountMode === "direct" || Boolean(entryStat?.isSymbolicLink());
      const resolvedRealPath = isDirectMount
        ? (meta?.localPath ?? (await realpath(wtPath).catch(() => null)))
        : null;
      const hasFreshMountMeta = Boolean(meta?.branchName && meta?.headSha);
      const [branchRes, shaRes] = hasFreshMountMeta
        ? [null, null]
        : await Promise.all([
            tryExecGit(["symbolic-ref", "--short", "HEAD"], wtPath, 5_000),
            tryExecGit(["rev-parse", "--short", "HEAD"], wtPath, 5_000),
          ]);
      const branch = hasFreshMountMeta
        ? (meta?.branchName ?? "")
        : branchRes?.stdout || meta?.branchName || "";
      const sha = hasFreshMountMeta ? (meta?.headSha ?? "") : shaRes?.stdout || "";
      const baseRef = !isDirectMount ? meta?.baseRef || "" : "";
      const parts: string[] = [];
      if (isDirectMount) {
        parts.push(resolvedRealPath ? `local checkout \`${resolvedRealPath}\`` : "local checkout");
      }
      if (branch) parts.push(`branch \`${branch}\``);
      if (baseRef) parts.push(`based on \`${baseRef}\``);
      if (sha) parts.push(`HEAD \`${sha}\``);
      const gitSummary = parts.length > 0 ? ` (${parts.join(", ")})` : "";
      repoLines.push(`- \`repos/${d.repoSlug}/\`${gitSummary}`);
      if (d.instructionsFiles.length > 0) {
        repoLines.push(
          `  - Instructions: ${d.instructionsFiles.map((f) => `\`${f}\``).join(", ")}`,
        );
      }
      if (d.skills.length > 0) {
        const skillSummary = d.skills
          .map((s) => `\`${s.namespacedName}\` (\`${s.skillFilePath}\`)`)
          .join(", ");
        repoLines.push(`  - Skills: ${skillSummary}`);
      }
    }
  }

  const contextDoc = [
    `# ${BRAND.name} Task Workspace: ${input.taskId}`,
    "",
    `- **Port Slot**: #${input.portSlot.slotId} (\`${input.portSlot.portBase}-${input.portSlot.portEnd}\`)`,
    `- **Compose Project**: \`${composePrefix}_${shortTaskId(input.taskId)}\``,
    "",
    "## Working in This Workspace",
    "",
    `- Each mounted repository lives under \`repos/<slug>/\` (either linked directly to its local checkout or on an isolated \`${BRAND.branchPrefix}/*\` git worktree branch). Read a repository's instruction files (listed below) before changing it.`,
    `- For deep work that needs one repository's own instructions and skills, delegate with \`${mcpToolName("spawn_run")}({ cwdScope: "repos/<slug>", prompt })\`. Searching and reading across this workspace needs no delegation.`,
    `- Save deliverables for the user (reports, diagrams, HTML prototypes, images) inside this task workspace and link to them in Markdown with workspace-relative paths (e.g. \`[Prototype](demo/index.html)\`). ${BRAND.name} previews Markdown, images, code, and interactive HTML directly in the side panel; do not copy deliverables to \`/mnt/data\` or emit \`sandbox:\` links.`,
    "",
    "## Mounted Repositories & Discovered Context",
    "",
    ...repoLines,
    "",
    "## Task Specification",
    "",
    input.specMd.trim() || "_No specification provided._",
    "",
  ].join("\n");

  await Promise.all([
    writeFile(path.join(input.workspaceDir, `.${BRAND.cli}-context.md`), contextDoc, "utf8"),
    writeFile(path.join(input.workspaceDir, "AGENTS.md"), contextDoc, "utf8"),
    writeFile(path.join(input.workspaceDir, "CLAUDE.md"), contextDoc, "utf8"),
    writeFile(path.join(input.workspaceDir, "GEMINI.md"), contextDoc, "utf8"),
  ]);

  return { repos: discoveries };
}
