import {
  type AgentProfile,
  type AgentSlashCommand,
  BRAND,
  type DiscoveredSkill,
  type GlobalSkillRecord,
  type RepoWithLocations,
  type TaskRepoRecord,
} from "@vael/shared";

export type PromptReferenceKind = "skill" | "repo" | "command" | "task" | "preset" | "attachment";

export interface PromptAttachmentCatalogEntry {
  id?: string | null;
  localId?: string;
  name: string;
  kind: "image" | "file";
  mimeType: string;
  sizeBytes: number;
  workspaceRelPath?: string | null;
}

export interface PromptTextSegment {
  kind: "text";
  start: number;
  raw: string;
}

export interface PromptReferenceSegment {
  kind: PromptReferenceKind;
  start: number;
  raw: string;
  sigil: "$" | "@" | "/";
  name: string;
  label: string;
  tooltip: string;
  /** Workspace-relative file path when clickable inside the task sandbox (e.g. repo skill SKILL.md) */
  workspaceFilePath?: string;
  /** Mounted repo slug when clickable to open the repo tree in Files */
  mountedRepoSlug?: string;
  /** Referenced Vael task ID when clickable to navigate to another task */
  taskId?: string;
  /** Referenced Orchestrator preset ID when clickable to inspect in Settings */
  presetId?: string;
  /** Referenced attachment ID (server `att_...` or staged `loc_...`) */
  attachmentId?: string;
  /** Attachment media kind for choosing linear icon */
  attachmentKind?: "image" | "file";
  /** Attachment MIME type for video/audio/file icon precision */
  attachmentMimeType?: string;
}

export type PromptSegment = PromptTextSegment | PromptReferenceSegment;

export interface PromptReferenceCatalog {
  mountedRepos?: TaskRepoRecord[];
  repos?: RepoWithLocations[];
  globalSkills?: GlobalSkillRecord[];
  tasks?: Array<{ id: string; title: string; status: string }>;
  profiles?: AgentProfile[];
  slashCommands?: AgentSlashCommand[];
  builtinCommands?: Array<{ name: string; description: string }>;
  attachments?: PromptAttachmentCatalogEntry[];
}

const DEFAULT_BUILTIN_COMMANDS: Array<{ name: string; description: string }> = [
  { name: "mount", description: "Mount a repository into this task workspace" },
  { name: "unmount", description: "Unmount a repository from this task workspace" },
  { name: "repos", description: "Open Repositories & Topology" },
  { name: "diff", description: "Open Changes & Diff Inspector" },
  { name: "review", description: "Switch to Diff & Review" },
  { name: "settings", description: `Open ${BRAND.name} Settings` },
];

/**
 * Tokenizes a user prompt into plain text and strictly verified inline references
 * (`$skill`, `@repo`, `@task`, `/command`). Unknown `$ENV_VAR`, emails, or file paths
 * stay plain text to prevent false-positive highlighting.
 */
export function tokenizePromptReferences(
  text: string,
  catalog: PromptReferenceCatalog,
): PromptSegment[] {
  if (!text) return [];

  // Build exact lookup maps
  const workspaceSkillByNamespaced = new Map<
    string,
    { mountSlug: string; skill: DiscoveredSkill }
  >();
  const workspaceSkillByBare = new Map<
    string,
    Array<{ mountSlug: string; skill: DiscoveredSkill }>
  >();
  const mountedSlugSet = new Set<string>();

  for (const mount of catalog.mountedRepos ?? []) {
    if (mount.status !== "mounted") continue;
    mountedSlugSet.add(mount.mountSlug.toLowerCase());
    for (const skill of mount.discoveredSkills ?? []) {
      workspaceSkillByNamespaced.set(skill.namespacedName.toLowerCase(), {
        mountSlug: mount.mountSlug,
        skill,
      });
      const bareKey = skill.name.toLowerCase();
      const list = workspaceSkillByBare.get(bareKey) ?? [];
      list.push({ mountSlug: mount.mountSlug, skill });
      workspaceSkillByBare.set(bareKey, list);
    }
  }

  const globalSkillMap = new Map<string, GlobalSkillRecord>();
  for (const gs of catalog.globalSkills ?? []) {
    globalSkillMap.set(gs.name.toLowerCase(), gs);
  }

  const repoMap = new Map<string, RepoWithLocations>();
  for (const r of catalog.repos ?? []) {
    repoMap.set(r.slug.toLowerCase(), r);
  }

  const taskMap = new Map<string, { id: string; title: string; status: string }>();
  for (const t of catalog.tasks ?? []) {
    taskMap.set(t.id.toLowerCase(), t);
  }

  const profileById = new Map<string, AgentProfile>();
  const profileByName = new Map<string, AgentProfile>();
  for (const p of catalog.profiles ?? []) {
    if (!p.enabled) continue;
    profileById.set(p.id.toLowerCase(), p);
    profileByName.set(p.name.trim().toLowerCase(), p);
  }

  const commandMap = new Map<string, string>();
  for (const cmd of catalog.builtinCommands ?? DEFAULT_BUILTIN_COMMANDS) {
    commandMap.set(cmd.name.toLowerCase(), cmd.description);
  }
  for (const cmd of catalog.slashCommands ?? []) {
    const clean = cmd.name.replace(/^\/+/, "").toLowerCase();
    if (clean && !commandMap.has(clean)) {
      commandMap.set(clean, cmd.description || "Agent slash command");
    }
  }

  const attachmentMap = new Map<string, PromptAttachmentCatalogEntry>();
  for (const att of catalog.attachments ?? []) {
    if (att.id) attachmentMap.set(att.id.toLowerCase(), att);
    if (att.localId) attachmentMap.set(att.localId.toLowerCase(), att);
  }

  // Match $, @, or line-start / tokens without capturing trailing sentence punctuation
  const regex = /(?<![a-zA-Z0-9_\\])([$@/])([a-zA-Z0-9][a-zA-Z0-9._-]*)/g;
  const segments: PromptSegment[] = [];
  let cursor = 0;

  const pushText = (chunk: string, start: number) => {
    if (!chunk) return;
    const prev = segments[segments.length - 1];
    if (prev && prev.kind === "text") {
      prev.raw += chunk;
    } else {
      segments.push({ kind: "text", start, raw: chunk });
    }
  };

  for (const match of text.matchAll(regex)) {
    const startIdx = match.index ?? 0;
    const sigil = match[1] as "$" | "@" | "/";
    const rawTokenBody = match[2] ?? "";
    const trimmedBody = rawTokenBody.replace(/[._-]+$/, "");
    if (!trimmedBody) continue;

    const endIdx = startIdx + 1 + trimmedBody.length;
    const raw = text.slice(startIdx, endIdx);
    const lower = trimmedBody.toLowerCase();

    let resolved: PromptReferenceSegment | null = null;

    if (sigil === "$") {
      const wsNamespaced = workspaceSkillByNamespaced.get(lower);
      if (wsNamespaced) {
        resolved = {
          kind: "skill",
          start: startIdx,
          raw,
          sigil: "$",
          name: trimmedBody,
          label: wsNamespaced.skill.namespacedName,
          tooltip: wsNamespaced.skill.description
            ? `${wsNamespaced.skill.description} (${wsNamespaced.skill.skillFilePath})`
            : wsNamespaced.skill.skillFilePath,
          workspaceFilePath: wsNamespaced.skill.skillFilePath,
        };
      } else {
        const bareMatches = workspaceSkillByBare.get(lower);
        const uniqueWs = bareMatches && bareMatches.length === 1 ? bareMatches[0] : undefined;
        if (uniqueWs) {
          resolved = {
            kind: "skill",
            start: startIdx,
            raw,
            sigil: "$",
            name: trimmedBody,
            label: uniqueWs.skill.name,
            tooltip: uniqueWs.skill.description
              ? `${uniqueWs.skill.description} (${uniqueWs.skill.skillFilePath})`
              : uniqueWs.skill.skillFilePath,
            workspaceFilePath: uniqueWs.skill.skillFilePath,
          };
        } else {
          const globalSkill = globalSkillMap.get(lower);
          if (globalSkill) {
            resolved = {
              kind: "skill",
              start: startIdx,
              raw,
              sigil: "$",
              name: trimmedBody,
              label: globalSkill.name,
              tooltip: globalSkill.description
                ? `${globalSkill.description} (${globalSkill.rootLabel}/${globalSkill.name})`
                : globalSkill.skillFilePath,
            };
          }
        }
      }
    } else if (sigil === "@") {
      // Avoid matching email addresses like user@domain
      const charBefore = startIdx > 0 ? text[startIdx - 1] : "";
      if (charBefore && /[a-zA-Z0-9._%+-]/.test(charBefore)) {
        continue;
      }
      const matchedAttachment = attachmentMap.get(lower);
      if (matchedAttachment) {
        resolved = {
          kind: "attachment",
          start: startIdx,
          raw,
          sigil: "@",
          name: matchedAttachment.name,
          label: matchedAttachment.name,
          tooltip: matchedAttachment.workspaceRelPath
            ? `${matchedAttachment.name} (${matchedAttachment.workspaceRelPath})`
            : matchedAttachment.name,
          workspaceFilePath: matchedAttachment.workspaceRelPath ?? undefined,
          attachmentId: matchedAttachment.id ?? matchedAttachment.localId ?? trimmedBody,
          attachmentKind: matchedAttachment.kind,
          attachmentMimeType: matchedAttachment.mimeType,
        };
      } else {
        const repo = repoMap.get(lower);
        const isMounted = mountedSlugSet.has(lower);
        if (repo || isMounted) {
          const slug = repo?.slug ?? trimmedBody;
          resolved = {
            kind: "repo",
            start: startIdx,
            raw,
            sigil: "@",
            name: trimmedBody,
            label: slug,
            tooltip:
              repo?.summary || (isMounted ? `Mounted at repos/${slug}` : `Repository ${slug}`),
            mountedRepoSlug: isMounted ? slug : undefined,
          };
        } else if (/^tsk_\d{8}_[a-z0-9]{6,16}$/i.test(trimmedBody)) {
          const matchedTask = taskMap.get(lower);
          const taskId = matchedTask?.id ?? trimmedBody;
          resolved = {
            kind: "task",
            start: startIdx,
            raw,
            sigil: "@",
            name: matchedTask ? matchedTask.title : trimmedBody,
            label: matchedTask ? matchedTask.title : trimmedBody,
            tooltip: matchedTask
              ? `Task: ${matchedTask.title} (${matchedTask.id} · ${matchedTask.status})`
              : `Task ${taskId}`,
            taskId,
          };
        } else {
          const matchedProfile = profileById.get(lower) ?? profileByName.get(lower);
          if (matchedProfile) {
            const specParts = [
              matchedProfile.model === "default"
                ? matchedProfile.agentId
                : `${matchedProfile.agentId}/${matchedProfile.model}`,
              matchedProfile.readOnly ? "read-only" : null,
            ].filter(Boolean);
            const desc = matchedProfile.description.trim();
            resolved = {
              kind: "preset",
              start: startIdx,
              raw,
              sigil: "@",
              name: matchedProfile.name,
              label: matchedProfile.name,
              tooltip: desc
                ? `Preset: ${matchedProfile.name} (${specParts.join(" · ")}) — ${desc}`
                : `Preset: ${matchedProfile.name} (${specParts.join(" · ")})`,
              presetId: matchedProfile.id,
            };
          }
        }
      }
    } else if (sigil === "/") {
      // Only treat /command as a slash command at the start of the prompt or a new line
      const lineStart = text.lastIndexOf("\n", startIdx - 1) + 1;
      const beforeOnLine = text.slice(lineStart, startIdx);
      if (beforeOnLine.trim().length === 0) {
        const desc = commandMap.get(lower);
        if (desc !== undefined) {
          resolved = {
            kind: "command",
            start: startIdx,
            raw,
            sigil: "/",
            name: trimmedBody,
            label: trimmedBody,
            tooltip: desc,
          };
        }
      }
    }

    if (!resolved) continue;

    if (startIdx > cursor) {
      pushText(text.slice(cursor, startIdx), cursor);
    }
    segments.push(resolved);
    cursor = endIdx;
  }

  if (cursor < text.length) {
    pushText(text.slice(cursor), cursor);
  }

  return segments;
}

/**
 * Return the set of attachment IDs (and/or localIds) explicitly cited inline via `@att_...`
 * or `@loc_...` tokens inside a prompt string.
 */
export function extractCitedAttachmentIds(
  text: string,
  attachments: ReadonlyArray<{ id?: string | null; localId?: string }>,
): Set<string> {
  const cited = new Set<string>();
  if (!text || attachments.length === 0) return cited;

  const lookup = new Map<string, string[]>();
  for (const att of attachments) {
    const keys: string[] = [];
    if (att.id) keys.push(att.id);
    if (att.localId) keys.push(att.localId);
    for (const key of keys) {
      lookup.set(key.toLowerCase(), keys);
    }
  }

  const regex = /(?<![a-zA-Z0-9._%+-])@([a-zA-Z0-9][a-zA-Z0-9._-]*)/g;
  for (const match of text.matchAll(regex)) {
    const rawId = (match[1] ?? "").replace(/[._-]+$/, "").toLowerCase();
    const matchedKeys = lookup.get(rawId);
    if (matchedKeys) {
      for (const k of matchedKeys) cited.add(k);
    }
  }
  return cited;
}

/**
 * Replace an inline attachment token (`@fromId`) with `@toId` in a prompt string
 * (used when a staged `loc_...` upload finishes and receives its durable `att_...` ID).
 */
export function rewriteInlineAttachmentToken(text: string, fromId: string, toId: string): string {
  if (!text || !fromId || !toId || fromId === toId) return text;
  const escaped = fromId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?<![a-zA-Z0-9._%+-])@${escaped}(?![a-zA-Z0-9_-])`, "g");
  return text.replace(re, `@${toId}`);
}
