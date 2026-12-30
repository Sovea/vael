import {
  type AgentProfile,
  type AgentSlashCommand,
  BRAND,
  type DiscoveredSkill,
  findMarkdownCodeRanges,
  type GlobalSkillRecord,
  isOffsetInsideCodeRanges,
  isValidReferenceLeftBoundary,
  isValidReferenceRightBoundary,
  type NodeRecord,
  type PromptReferenceInput,
  type PromptSigil,
  type RepoWithLocations,
  type TaskRepoRecord,
} from "@vael/shared";

export {
  isValidReferenceLeftBoundary,
  isValidReferenceRightBoundary,
  type PromptReferenceInput,
  type PromptSigil,
};

export type PromptReferenceKind =
  | "skill"
  | "repo"
  | "command"
  | "task"
  | "preset"
  | "machine"
  | "attachment";

export interface ComposerInlineReference {
  readonly kind: PromptReferenceKind;
  readonly raw: string;
  readonly sigil: PromptSigil;
  readonly name: string;
  /** Durable identifier for structured reference dispatch (nodeId, profileId, taskId, skill name). */
  readonly entityId?: string;
}

export type SerializedPromptPart =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "reference"; readonly sigil: PromptSigil; readonly raw: string };

/**
 * Serializes inline text and structured reference parts into a canonical prompt string,
 * inserting a single separating space only when adjacent text would otherwise merge into
 * or invalidate the reference token boundary during round-trip parsing.
 */
export function serializePromptParts(parts: readonly SerializedPromptPart[]): string {
  let out = "";
  let prevReferenceSigil: PromptSigil | null = null;

  for (const part of parts) {
    if (part.kind === "text") {
      if (part.text.length === 0) continue;
      if (prevReferenceSigil && !isValidReferenceRightBoundary(prevReferenceSigil, part.text[0])) {
        out += " ";
      }
      out += part.text;
      prevReferenceSigil = null;
      continue;
    }

    if (prevReferenceSigil) {
      out += " ";
    } else if (out.length > 0 && part.sigil !== "/") {
      const lastChar = out[out.length - 1];
      const lineStart = out.lastIndexOf("\n") + 1;
      const beforeOnLine = out.slice(lineStart);
      if (!isValidReferenceLeftBoundary(part.sigil, lastChar, beforeOnLine)) {
        out += " ";
      }
    }
    out += part.raw;
    prevReferenceSigil = part.sigil;
  }

  return out;
}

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
  /** Referenced execution machine ID for cross-device delegation */
  nodeId?: string;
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
  nodes?: NodeRecord[];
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

  const nodeById = new Map<string, NodeRecord>();
  const nodeByName = new Map<string, NodeRecord>();
  if ((catalog.nodes?.length ?? 0) >= 2) {
    for (const n of catalog.nodes ?? []) {
      nodeById.set(n.id.toLowerCase(), n);
      nodeByName.set(n.name.trim().toLowerCase(), n);
    }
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

  // Match $, @, or / tokens outside Markdown code spans and validate boundaries via shared primitives.
  const codeRanges = findMarkdownCodeRanges(text);
  const regex = /([$@/])([a-zA-Z0-9][a-zA-Z0-9._-]*)/g;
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
    if (isOffsetInsideCodeRanges(startIdx, codeRanges)) {
      continue;
    }
    const sigil = match[1] as PromptSigil;
    const rawTokenBody = match[2] ?? "";
    const trimmedBody = rawTokenBody.replace(/[._-]+$/, "");
    if (!trimmedBody) continue;

    const endIdx = startIdx + 1 + trimmedBody.length;
    const charBefore = startIdx > 0 ? text[startIdx - 1] : undefined;
    const lineStart = text.lastIndexOf("\n", startIdx - 1) + 1;
    const beforeOnLine = text.slice(lineStart, startIdx);
    if (!isValidReferenceLeftBoundary(sigil, charBefore, beforeOnLine)) {
      continue;
    }
    const charAfter = endIdx < text.length ? text[endIdx] : undefined;
    if (!isValidReferenceRightBoundary(sigil, charAfter)) {
      continue;
    }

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
          } else {
            const matchedNode = nodeById.get(lower) ?? nodeByName.get(lower);
            if (matchedNode) {
              resolved = {
                kind: "machine",
                start: startIdx,
                raw,
                sigil: "@",
                name: matchedNode.name,
                label: matchedNode.name,
                tooltip: `Delegate to machine ${matchedNode.name} (${matchedNode.os} ${matchedNode.arch})`,
                nodeId: matchedNode.id,
              };
            }
          }
        }
      }
    } else if (sigil === "/") {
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

  const lookup = buildAttachmentIdLookup(attachments);
  const codeRanges = findMarkdownCodeRanges(text);

  const regex = /@([a-zA-Z0-9][a-zA-Z0-9._-]*)/g;
  for (const match of text.matchAll(regex)) {
    const startIdx = match.index ?? 0;
    if (isOffsetInsideCodeRanges(startIdx, codeRanges)) continue;
    const rawId = (match[1] ?? "").replace(/[._-]+$/, "");
    if (!rawId) continue;
    const endIdx = startIdx + 1 + rawId.length;
    const charBefore = startIdx > 0 ? text[startIdx - 1] : undefined;
    const charAfter = endIdx < text.length ? text[endIdx] : undefined;
    if (
      !isValidReferenceLeftBoundary("@", charBefore) ||
      !isValidReferenceRightBoundary("@", charAfter)
    ) {
      continue;
    }
    const matchedKeys = lookup.get(rawId.toLowerCase());
    if (matchedKeys) {
      for (const k of matchedKeys) cited.add(k);
    }
  }
  return cited;
}

/**
 * Converts explicit inline `ReferenceNode`s from the composer AST into deduplicated
 * structured `PromptReferenceInput` entries sent alongside the prompt text so the daemon
 * never has to guess whether plain `@word` text was intended as a machine or preset mention.
 */
export function buildPromptReferenceInputs(
  references: ReadonlyArray<ComposerInlineReference>,
): PromptReferenceInput[] {
  const out: PromptReferenceInput[] = [];
  const seen = new Set<string>();

  for (const ref of references) {
    if (ref.kind === "machine") {
      const nodeId = ref.entityId?.trim();
      if (!nodeId) continue;
      const key = `machine:${nodeId.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ kind: "machine", nodeId });
    } else if (ref.kind === "preset") {
      const profileId = (
        ref.entityId ?? (ref.raw.startsWith("@") ? ref.raw.slice(1) : ref.raw)
      ).trim();
      if (!profileId) continue;
      const key = `preset:${profileId.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ kind: "preset", profileId });
    } else if (ref.kind === "task") {
      const taskId = (
        ref.entityId ?? (ref.raw.startsWith("@") ? ref.raw.slice(1) : ref.raw)
      ).trim();
      if (!taskId) continue;
      const key = `task:${taskId.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ kind: "task", taskId });
    } else if (ref.kind === "skill") {
      const name = (ref.entityId ?? (ref.raw.startsWith("$") ? ref.raw.slice(1) : ref.name)).trim();
      if (!name) continue;
      const key = `skill:${name.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ kind: "skill", name });
    }
  }

  return out;
}

/**
 * Return the set of attachment IDs (and/or localIds) directly present as inline
 * `ReferenceNode`s in the composer editor AST, independent of surrounding text.
 */
export function extractCitedAttachmentIdsFromReferences(
  references: ReadonlyArray<Pick<ComposerInlineReference, "kind" | "raw">>,
  attachments: ReadonlyArray<{ id?: string | null; localId?: string }>,
): Set<string> {
  const cited = new Set<string>();
  if (references.length === 0 || attachments.length === 0) return cited;

  const lookup = buildAttachmentIdLookup(attachments);
  for (const ref of references) {
    if (ref.kind !== "attachment") continue;
    const rawId = ref.raw.startsWith("@") ? ref.raw.slice(1) : ref.raw;
    const matchedKeys = lookup.get(rawId.toLowerCase());
    if (matchedKeys) {
      for (const k of matchedKeys) cited.add(k);
    }
  }
  return cited;
}

function buildAttachmentIdLookup(
  attachments: ReadonlyArray<{ id?: string | null; localId?: string }>,
): Map<string, string[]> {
  const lookup = new Map<string, string[]>();
  for (const att of attachments) {
    const keys: string[] = [];
    if (att.id) keys.push(att.id);
    if (att.localId) keys.push(att.localId);
    for (const key of keys) {
      lookup.set(key.toLowerCase(), keys);
    }
  }
  return lookup;
}

/**
 * Replace an inline attachment token (`@fromId`) with `@toId` in a prompt string
 * (used when a staged `loc_...` upload finishes and receives its durable `att_...` ID).
 */
export function rewriteInlineAttachmentToken(text: string, fromId: string, toId: string): string {
  if (!text || !fromId || !toId || fromId === toId) return text;
  const escaped = fromId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`@${escaped}`, "g");
  return text.replace(re, (match, offset: number, source: string) => {
    const charBefore = offset > 0 ? source[offset - 1] : undefined;
    const charAfter =
      offset + match.length < source.length ? source[offset + match.length] : undefined;
    if (
      !isValidReferenceLeftBoundary("@", charBefore) ||
      !isValidReferenceRightBoundary("@", charAfter)
    ) {
      return match;
    }
    return `@${toId}`;
  });
}
