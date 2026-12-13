import {
  access,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type CrossRepoContractHint,
  type DiscoveredSkill,
  type GlobalSkillRecord,
  shortTaskId,
} from "@vael/shared";
import { tryExecGit } from "./git.js";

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
  mountKind?: "worktree" | "direct";
  branchName?: string;
  baseRef?: string;
}

export async function projectWorkspaceContext(input: {
  taskId: string;
  workspaceDir: string;
  specMd: string;
  portSlot: { slotId: number; portBase: number; portEnd: number };
  crossRepoContracts?: CrossRepoContractHint[];
  mountMetaBySlug?: Record<string, ProjectedMountMeta>;
}): Promise<{
  repos: RepoContextDiscovery[];
}> {
  const reposDir = path.join(input.workspaceDir, "repos");
  let mountedSlugs: string[] = [];
  try {
    const entries = await readdir(reposDir, { withFileTypes: true });
    mountedSlugs = entries
      .filter((e) => e.isDirectory() || e.isSymbolicLink())
      .map((e) => e.name)
      .sort();
  } catch {
    mountedSlugs = [];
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
        await symlink(skill.sourceDir, linkPath, "dir");
      }
      skill.projectedPath = primaryLink;
    }
  }

  // Build root workspace index (written to .vael-context.md, AGENTS.md, CLAUDE.md)
  const repoLines: string[] = [];
  if (discoveries.length === 0) {
    repoLines.push(
      "_No repositories mounted yet. Use `vael_search_repos`, `vael_list_repo_refs`, and `vael_mount_repo` to discover and mount repos on demand._",
    );
  } else {
    for (const d of discoveries) {
      const wtPath = path.join(reposDir, d.repoSlug);
      const meta = input.mountMetaBySlug?.[d.repoSlug];
      let gitSummary = "";
      if (meta?.mountKind === "direct") {
        gitSummary = " _(direct folder, no Git)_";
      } else {
        const [branchRes, shaRes] = await Promise.all([
          tryExecGit(["symbolic-ref", "--short", "HEAD"], wtPath, 5_000),
          tryExecGit(["rev-parse", "--short", "HEAD"], wtPath, 5_000),
        ]);
        const branch = branchRes?.stdout || meta?.branchName || "";
        const sha = shaRes?.stdout || "";
        const baseRef = meta?.baseRef || "";
        const parts: string[] = [];
        if (branch) parts.push(`branch \`${branch}\``);
        if (baseRef) parts.push(`based on \`${baseRef}\``);
        if (sha) parts.push(`HEAD \`${sha}\``);
        if (parts.length > 0) {
          gitSummary = ` (${parts.join(", ")})`;
        }
      }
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

  const contractLines: string[] = [];
  if (input.crossRepoContracts && input.crossRepoContracts.length > 0) {
    contractLines.push("", "## Cross-Repo Contracts & Topology", "");
    for (const edge of input.crossRepoContracts) {
      const weightTag = edge.weight > 1 ? ` (seen in ${edge.weight} tasks)` : "";
      const noteText = edge.note.trim() ? `: ${edge.note.trim()}` : "";
      contractLines.push(
        `- \`${edge.sourceSlug}\` --${edge.relation}--> \`${edge.targetSlug}\`${weightTag}${noteText}`,
      );
    }
  }

  const contextDoc = [
    `# Vael Task Workspace: ${input.taskId}`,
    "",
    `- **Port Slot**: #${input.portSlot.slotId} (\`${input.portSlot.portBase}-${input.portSlot.portEnd}\`)`,
    `- **Compose Project**: \`vael_${shortTaskId(input.taskId)}\``,
    "",
    "## Multi-Repo & Multi-Model Orchestration Guidelines",
    "",
    "- Each mounted repository lives under `repos/<slug>/` on its own isolated `vael/*` git branch.",
    '- Call `vael_list_profiles` to inspect available specialist Agent Profiles (sidekicks, reviewers, researchers, device-specific runners). For deep repo-specific or isolated work, delegate via `vael_spawn_run({ profileId, cwdScope: "repos/<slug>", prompt })` and suspend cleanly with `vael_wait_runs({ runIds })` — Vael automatically resumes your session once children finish.',
    "- When you discover a lasting cross-repo API contract or dependency between repositories, record it via `vael_record_repo_relation` so future tasks inherit it automatically.",
    "- When working directly from this workspace root, read the target repository's instruction files listed below before making changes.",
    "",
    "## Mounted Repositories & Discovered Context",
    "",
    ...repoLines,
    ...contractLines,
    "",
    "## Task Specification",
    "",
    input.specMd.trim() || "_No specification provided._",
    "",
  ].join("\n");

  await Promise.all([
    writeFile(path.join(input.workspaceDir, ".vael-context.md"), contextDoc, "utf8"),
    writeFile(path.join(input.workspaceDir, "AGENTS.md"), contextDoc, "utf8"),
    writeFile(path.join(input.workspaceDir, "CLAUDE.md"), contextDoc, "utf8"),
    writeFile(path.join(input.workspaceDir, "GEMINI.md"), contextDoc, "utf8"),
  ]);

  return { repos: discoveries };
}
