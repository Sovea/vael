import crypto from "node:crypto";
import path from "node:path";
import type {
  AgentProfile,
  DelegationPolicy,
  DiscoveredSkill,
  OrchestratorReadyAgent,
  PromptReferenceInput,
} from "@vael/shared";
import {
  BRAND,
  extractBareTaskIds,
  formatPresetRuntimeParts,
  mcpToolName,
  parseStoredTranscript,
  resolvePlainTextAtReferences,
  scanPromptSigilTokens,
  VaelError,
} from "@vael/shared";
import { and, asc, desc, eq, gt, inArray, isNull } from "drizzle-orm";
import {
  events,
  nodeAgentConfigs,
  nodeRepos,
  nodes,
  repos,
  runs,
  taskRepos,
  tasks,
} from "../db/index.js";
import type { BuiltProviderHandoff, HistoryReadField } from "../handoff.js";
import {
  buildCounselContext,
  buildDeltaProviderHandoff,
  buildFullProviderHandoff,
  formatTurnHistoryForRead,
  HANDOFF_DELTA_EVENT_TYPES,
  indexActiveTopLevelTurns,
  paginateHistoryText,
} from "../handoff.js";
import { ControlPlaneService } from "./base.js";
import { parseJsonRecord } from "./support.js";

const MAX_GUIDANCE_PRESETS = 8;
const MAX_PRESET_DESC_CHARS = 110;

function formatGuidancePresetLine(p: AgentProfile): string {
  const spec = formatPresetRuntimeParts(p).join(", ");
  const desc = p.description.trim().replace(/\s+/g, " ");
  const clipped =
    desc.length > MAX_PRESET_DESC_CHARS ? `${desc.slice(0, MAX_PRESET_DESC_CHARS - 1)}…` : desc;
  return `- \`${p.id}\` (${p.name} · ${spec})${clipped ? `: ${clipped}` : ""}`;
}

export class PromptComposer extends ControlPlaneService {
  private selectGuidancePresets(
    caps: {
      delegationPolicy: DelegationPolicy;
      profiles: AgentProfile[];
    },
    currentLead?: { agentId: string; model: string },
  ): AgentProfile[] {
    if (caps.delegationPolicy === "manual") {
      return [];
    }
    const enabled = caps.profiles.filter((p) => p.enabled);
    if (caps.delegationPolicy === "same_model" && currentLead) {
      return enabled.filter(
        (p) => p.agentId === currentLead.agentId && p.model === currentLead.model,
      );
    }
    return enabled;
  }

  /**
   * Deterministic fingerprint of the enabled Orchestrator presets visible to a Lead session.
   * Stored on `provider_sessions.profiles_fingerprint` so resumed sessions stay prompt-cache clean
   * when presets are unchanged and receive a compact delta notice when presets change mid-task.
   */
  computeProfilesFingerprint(
    caps: {
      delegationPolicy: DelegationPolicy;
      profiles: AgentProfile[];
    },
    currentLead?: { agentId: string; model: string },
  ): string {
    const presets = this.selectGuidancePresets(caps, currentLead)
      .map((p) => ({
        id: p.id,
        name: p.name,
        agentId: p.agentId,
        model: p.model,
        providerOptions: Object.entries(p.providerOptions).sort(([a], [b]) => a.localeCompare(b)),
        readOnly: p.readOnly,
        nodeTags: [...p.nodeTags].sort(),
        description: p.description.trim(),
      }))
      .sort((a, b) => a.id.localeCompare(b.id));

    return crypto
      .createHash("sha256")
      .update(JSON.stringify({ policy: caps.delegationPolicy, presets }))
      .digest("hex")
      .slice(0, 16);
  }

  /**
   * Short routing guidance for a fresh Lead session. It names only what a single agent session
   * cannot do on its own; how to call each tool lives in the MCP tool descriptions, and the full
   * list of ready models is one `vael_list_profiles` call away.
   */
  buildOrchestratorGuidanceFromCaps(
    caps: {
      delegationPolicy: DelegationPolicy;
      onlineNodeCount: number;
      profiles: AgentProfile[];
      readyAgents: OrchestratorReadyAgent[];
    },
    currentLead?: { agentId: string; model: string },
  ): string {
    if (caps.delegationPolicy === "manual") {
      return "";
    }
    const sameModel = caps.delegationPolicy === "same_model";
    const t = (suffix: string) => mcpToolName(suffix);
    const lines = [
      `[${BRAND.name} Orchestrator]`,
      `Use ${BRAND.name} only for what your own session cannot do:`,
    ];
    if (!sameModel) {
      lines.push(
        `- A second opinion from another model family: \`${t("spawn_run")}\` with a preset (\`profileId\`) or \`agentId\`/\`model\`; \`${t("list_profiles")}\` lists what is ready.`,
      );
    }
    lines.push(
      `- Another repository's own instructions and skills: \`${t("mount_repo")}\`, then \`${t("spawn_run")}({ cwdScope: "repos/<slug>" })\`.`,
    );
    if (caps.onlineNodeCount > 1) {
      lines.push(
        `- Another machine (keep your own session intact; supports parallel multi-machine work): call \`${t("list_nodes")}\` to inspect fleet machines, \`${t("mount_repo")}({ repoRef, nodeId })\` if a repo is needed there, and \`${t("spawn_run")}({ nodeId, prompt })\` (or a preset bound to that machine's tags).`,
      );
    }
    lines.push(`- A decision only the user can make: \`${t("request_decision")}\`.`);
    lines.push(
      "Searching, reading, and parallel work inside this workspace: use your own tools and subagents.",
    );
    if (sameModel) {
      lines.push("Delegated runs must use your current model.");
    }
    lines.push("Follow explicit user requests for a specific model, preset, or machine.");

    const presets = this.selectGuidancePresets(caps, currentLead);
    if (presets.length > 0) {
      lines.push("Available Orchestrator presets (delegate via `profileId`):");
      for (const p of presets.slice(0, MAX_GUIDANCE_PRESETS)) {
        lines.push(formatGuidancePresetLine(p));
      }
      const more = presets.length - MAX_GUIDANCE_PRESETS;
      if (more > 0) {
        lines.push(`- ...and ${more} more (call \`${t("list_profiles")}\` to inspect all).`);
      }
    }
    return lines.join("\n");
  }

  /**
   * Compact delta notification injected into a resumed Lead session only when the enabled
   * Orchestrator presets changed since the session last ran.
   */
  buildProfilesSyncDeltaBlock(
    caps: {
      delegationPolicy: DelegationPolicy;
      profiles: AgentProfile[];
    },
    currentLead?: { agentId: string; model: string },
  ): string | null {
    if (caps.delegationPolicy === "manual") {
      return null;
    }
    const t = (suffix: string) => mcpToolName(suffix);
    const presets = this.selectGuidancePresets(caps, currentLead);
    if (presets.length === 0) {
      return [
        `[${BRAND.name} Orchestrator Presets Updated]`,
        `No enabled presets are currently available for delegation. Call \`${t("list_profiles")}\` if you need ready providers.`,
      ].join("\n");
    }
    const lines = [
      `[${BRAND.name} Orchestrator Presets Updated]`,
      `Available presets for delegation via \`${t("spawn_run")}({ profileId })\` have changed:`,
    ];
    for (const p of presets.slice(0, MAX_GUIDANCE_PRESETS)) {
      lines.push(formatGuidancePresetLine(p));
    }
    const more = presets.length - MAX_GUIDANCE_PRESETS;
    if (more > 0) {
      lines.push(`- ...and ${more} more (call \`${t("list_profiles")}\` to inspect all).`);
    }
    return lines.join("\n");
  }

  private listKnownRepoSlugsForTask(taskId?: string | null): string[] {
    const slugs = new Set<string>();
    const repoRows = this.ctx.db.select({ slug: repos.slug }).from(repos).all();
    for (const r of repoRows) slugs.add(r.slug);
    if (taskId) {
      const mountRows = this.ctx.db
        .select({ mountSlug: taskRepos.mountSlug })
        .from(taskRepos)
        .where(and(eq(taskRepos.taskId, taskId), eq(taskRepos.status, "mounted")))
        .all();
      for (const m of mountRows) slugs.add(m.mountSlug);
    }
    return [...slugs];
  }

  /**
   * Resolves explicit `@preset` mentions in a user message against live enabled presets so the
   * Lead delegates to those Orchestrator subagent presets without switching the main session.
   * When `explicitReferences` is provided (from structured editors), only explicit preset chips
   * are honored; otherwise falls back to the shared code-aware, priority-disambiguated parser.
   */
  buildReferencedPresetsBlock(
    prompt: string,
    options?: {
      taskId?: string | null;
      currentNodeId?: string | null;
      explicitReferences?: readonly PromptReferenceInput[];
    },
  ): string | null {
    const enabledPresets = this.services.agents.listProfiles({ enabledOnly: true });
    if (enabledPresets.length === 0) return null;

    const byId = new Map<string, AgentProfile>();
    for (const p of enabledPresets) {
      byId.set(p.id.toLowerCase(), p);
    }

    let matchedIds: string[];
    if (options?.explicitReferences !== undefined) {
      const seen = new Set<string>();
      matchedIds = [];
      for (const ref of options.explicitReferences) {
        if (ref.kind !== "preset") continue;
        const found = byId.get(ref.profileId.toLowerCase());
        if (!found || seen.has(found.id)) continue;
        seen.add(found.id);
        matchedIds.push(found.id);
      }
    } else {
      if (!prompt.includes("@")) return null;
      const allNodes = this.ctx.db.select({ id: nodes.id, name: nodes.name }).from(nodes).all();
      const resolved = resolvePlainTextAtReferences(prompt, {
        repoSlugs: this.listKnownRepoSlugsForTask(options?.taskId),
        profiles: enabledPresets.map((p) => ({ id: p.id, name: p.name })),
        nodes: allNodes,
        currentNodeId: options?.currentNodeId,
      });
      matchedIds = resolved.profileIds;
    }

    const matched = matchedIds
      .map((id) => byId.get(id.toLowerCase()))
      .filter((p): p is AgentProfile => Boolean(p));
    if (matched.length === 0) return null;

    const t = (suffix: string) => mcpToolName(suffix);
    const lines = [
      `[${BRAND.name} Referenced Presets]`,
      `The user referenced the following Orchestrator preset(s). Keep this lead session intact and delegate any requested work for them with \`${t("spawn_run")}({ profileId, prompt })\` (then await results with \`${t("wait_runs")}\`):`,
    ];
    for (const p of matched) {
      const specParts = formatPresetRuntimeParts(p);
      const desc = p.description.trim().replace(/\s+/g, " ");
      lines.push(
        `- \`@${p.id}\` -> \`profileId: "${p.id}"\` (${p.name} · ${specParts.join(", ")})${desc ? `: ${desc}` : ""}`,
      );
    }
    return lines.join("\n");
  }

  /**
   * Resolves explicit `@machine` mentions in a user message against registered execution nodes
   * so Lead keeps its own warm session intact and delegates work to that machine as a resource.
   * When `explicitReferences` is provided (from structured editors), only explicit machine chips
   * are honored; otherwise falls back to the shared code-aware, priority-disambiguated parser.
   */
  buildReferencedMachinesBlock(
    prompt: string,
    currentNodeId?: string | null,
    options?: {
      taskId?: string | null;
      explicitReferences?: readonly PromptReferenceInput[];
    },
  ): string | null {
    const allNodes = this.ctx.db
      .select({
        id: nodes.id,
        name: nodes.name,
        os: nodes.os,
        arch: nodes.arch,
        status: nodes.status,
      })
      .from(nodes)
      .all();
    if (allNodes.length < 2) return null;

    const byId = new Map<string, (typeof allNodes)[number]>();
    for (const n of allNodes) {
      byId.set(n.id.toLowerCase(), n);
    }

    let matchedNodeIds: string[];
    if (options?.explicitReferences !== undefined) {
      const seen = new Set<string>();
      matchedNodeIds = [];
      for (const ref of options.explicitReferences) {
        if (ref.kind !== "machine") continue;
        const found = byId.get(ref.nodeId.toLowerCase());
        if (!found || seen.has(found.id)) continue;
        if (currentNodeId && found.id === currentNodeId) continue;
        seen.add(found.id);
        matchedNodeIds.push(found.id);
      }
    } else {
      if (!prompt.includes("@")) return null;
      const enabledPresets = this.services.agents.listProfiles({ enabledOnly: true });
      const resolved = resolvePlainTextAtReferences(prompt, {
        repoSlugs: this.listKnownRepoSlugsForTask(options?.taskId),
        profiles: enabledPresets.map((p) => ({ id: p.id, name: p.name })),
        nodes: allNodes.map((n) => ({ id: n.id, name: n.name })),
        currentNodeId,
      });
      matchedNodeIds = resolved.nodeIds;
    }

    const matched = matchedNodeIds
      .map((id) => byId.get(id.toLowerCase()))
      .filter((n): n is (typeof allNodes)[number] => Boolean(n));
    if (matched.length === 0) return null;

    const matchedIds = matched.map((n) => n.id);
    const enabledAgentsByNode = new Map<string, string[]>();
    const agentRows = this.ctx.db
      .select({
        nodeId: nodeAgentConfigs.nodeId,
        agentId: nodeAgentConfigs.agentId,
        enabled: nodeAgentConfigs.enabled,
      })
      .from(nodeAgentConfigs)
      .where(inArray(nodeAgentConfigs.nodeId, matchedIds))
      .all();
    for (const row of agentRows) {
      if (row.enabled !== 1) continue;
      const list = enabledAgentsByNode.get(row.nodeId) ?? [];
      list.push(row.agentId);
      enabledAgentsByNode.set(row.nodeId, list);
    }

    const localReposByNode = new Map<string, string[]>();
    const repoRows = this.ctx.db
      .select({
        nodeId: nodeRepos.nodeId,
        slug: repos.slug,
        sourceMode: nodeRepos.sourceMode,
      })
      .from(nodeRepos)
      .innerJoin(repos, eq(nodeRepos.repoId, repos.id))
      .where(inArray(nodeRepos.nodeId, matchedIds))
      .all();
    for (const row of repoRows) {
      if (row.sourceMode !== "local") continue;
      const list = localReposByNode.get(row.nodeId) ?? [];
      if (!list.includes(row.slug)) list.push(row.slug);
      localReposByNode.set(row.nodeId, list);
    }

    const t = (suffix: string) => mcpToolName(suffix);
    const lines = [
      `[${BRAND.name} Referenced Machines]`,
      `The user referenced the following execution machine(s). Keep this lead session intact and delegate any requested work for them with \`${t("spawn_run")}({ nodeId, prompt })\` (mount any required repo onto that machine first with \`${t("mount_repo")}({ repoRef, nodeId })\`, then await results with \`${t("wait_runs")}\`):`,
    ];
    for (const n of matched) {
      const providers = enabledAgentsByNode.get(n.id) ?? [];
      const localRepos = localReposByNode.get(n.id) ?? [];
      const metaParts = [
        `${n.os} ${n.arch}`,
        n.status !== "online" ? `status: ${n.status}` : null,
        providers.length > 0 ? `providers: ${providers.join(", ")}` : null,
        localRepos.length > 0 ? `local repos: ${localRepos.slice(0, 6).join(", ")}` : null,
      ].filter(Boolean);
      lines.push(`- \`@${n.name}\` -> \`nodeId: "${n.id}"\` (${metaParts.join(" · ")})`);
    }
    return lines.join("\n");
  }

  // --- Runs & Dual-Layer Provider Context Handoff ---

  private loadNodeNamesById(): Map<string, string> {
    const rows = this.ctx.db.select({ id: nodes.id, name: nodes.name }).from(nodes).all();
    return new Map(rows.map((row) => [row.id, row.name]));
  }

  private enrichRunsWithAttachmentsForHandoff(
    taskRunRows: Array<typeof runs.$inferSelect>,
    transcriptSubset?: ReadonlySet<string>,
    nodeNamesById?: ReadonlyMap<string, string>,
  ) {
    const attMap = this.services.attachments.getAttachmentsByRunIds(taskRunRows.map((r) => r.id));
    const runsNeedingTranscript = transcriptSubset
      ? taskRunRows.filter((r) => transcriptSubset.has(r.id))
      : taskRunRows;
    const transcriptMap = this.ctx.getRunTranscriptJsonMap(runsNeedingTranscript);
    return taskRunRows.map((r) => ({
      ...r,
      nodeName: nodeNamesById?.get(r.nodeId) ?? null,
      transcriptJson: transcriptMap.get(r.id) ?? r.transcriptJson,
      attachments: attMap.get(r.id) ?? [],
    }));
  }

  buildFullHandoffForTask(
    taskId: string,
    taskTitle: string,
    excludeRunId: string,
    currentNodeId?: string | null,
  ): BuiltProviderHandoff | null {
    const taskRunRows = this.ctx.db.select().from(runs).where(eq(runs.taskId, taskId)).all();
    // Pre-filter to active top-level runs and only hydrate full transcripts for turn 1 + the
    // most recent tail turns that can actually fit within the handoff character budget.
    const candidateRuns = taskRunRows
      .filter(
        (r) =>
          !r.parentRunId &&
          !r.supersededByRewindId &&
          r.id !== excludeRunId &&
          r.status !== "starting" &&
          r.status !== "running",
      )
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    const retriedIds = new Set<string>();
    for (const r of candidateRuns) {
      if (r.retriedFromRunId) retriedIds.add(r.retriedFromRunId);
    }
    const latestTopLevel = candidateRuns.filter((r) => !retriedIds.has(r.id));
    const transcriptSubset = new Set<string>();
    if (latestTopLevel[0]) {
      transcriptSubset.add(latestTopLevel[0].id);
    }
    const MAX_HANDOFF_TRANSCRIPT_TAIL = 24;
    for (const r of latestTopLevel.slice(-MAX_HANDOFF_TRANSCRIPT_TAIL)) {
      transcriptSubset.add(r.id);
    }
    const nodeNamesById = this.loadNodeNamesById();
    const enrichedRuns = this.enrichRunsWithAttachmentsForHandoff(
      latestTopLevel,
      transcriptSubset,
      nodeNamesById,
    );
    const activeMounts = this.ctx.db
      .select()
      .from(taskRepos)
      .where(and(eq(taskRepos.taskId, taskId), eq(taskRepos.status, "mounted")))
      .all()
      .map((m) => ({
        ...m,
        nodeName: nodeNamesById.get(m.nodeId) ?? null,
      }));
    const taskDecisions = this.services.decisions.listDecisions(taskId);
    const taskArtifacts = this.services.tasks.listArtifacts(taskId);

    return buildFullProviderHandoff({
      taskId,
      taskTitle,
      allRuns: enrichedRuns,
      excludeRunId,
      mounts: activeMounts,
      decisions: taskDecisions,
      artifacts: taskArtifacts,
      currentNodeId: currentNodeId ?? null,
      currentNodeName: currentNodeId ? (nodeNamesById.get(currentNodeId) ?? null) : null,
      maxChars: this.ctx.handoffMaxChars,
    });
  }

  /** Conversation context for an adviser: `priorRuns` are the turns before its question. */
  buildCounselContextForTask(taskId: string, priorRuns: Array<typeof runs.$inferSelect>): string {
    const task = this.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    const mounts = this.ctx.db
      .select()
      .from(taskRepos)
      .where(and(eq(taskRepos.taskId, taskId), eq(taskRepos.status, "mounted")))
      .all();
    return buildCounselContext({
      taskTitle: task?.title ?? taskId,
      priorRuns: this.enrichRunsWithAttachmentsForHandoff(priorRuns),
      mounts,
      decisions: this.services.decisions.listDecisions(taskId),
      maxChars: this.ctx.handoffMaxChars,
    });
  }

  buildDeltaHandoffForSession(
    taskId: string,
    taskTitle: string,
    syncedUntilSeq: number,
    excludeRunId: string,
    currentNodeId?: string | null,
  ): BuiltProviderHandoff | null {
    // The cursor names the previous admission. The native session already knows
    // its own turn, but other work may have finished while that turn was running.
    const prior = this.ctx.db
      .select({ runId: events.runId })
      .from(events)
      .where(and(eq(events.seq, syncedUntilSeq), eq(events.type, "run.started")))
      .get();
    const taskRunRows = this.ctx.db.select().from(runs).where(eq(runs.taskId, taskId)).all();
    const rewoundRunIds = new Set(
      taskRunRows.filter((r) => Boolean(r.supersededByRewindId)).map((r) => r.id),
    );
    const missedEvents = this.ctx.db
      .select()
      .from(events)
      .where(
        and(
          eq(events.taskId, taskId),
          gt(events.seq, syncedUntilSeq),
          inArray(events.type, [...HANDOFF_DELTA_EVENT_TYPES]),
        ),
      )
      .orderBy(asc(events.seq))
      .all()
      .filter(
        (e) =>
          !(prior?.runId && e.runId === prior.runId && e.type.startsWith("run.")) &&
          !(e.runId && rewoundRunIds.has(e.runId)),
      )
      .map(({ payloadJson, ...event }) => ({ ...event, payload: parseJsonRecord(payloadJson) }));
    if (missedEvents.length === 0) return null;
    const nodeNamesById = this.loadNodeNamesById();
    const enrichedRuns = this.enrichRunsWithAttachmentsForHandoff(
      taskRunRows,
      undefined,
      nodeNamesById,
    );
    return buildDeltaProviderHandoff({
      taskId,
      taskTitle,
      syncedUntilSeq,
      missedEvents,
      allRuns: enrichedRuns,
      decisions: this.services.decisions.listDecisions(taskId),
      excludeRunId,
      currentNodeId: currentNodeId ?? null,
      nodeNamesById,
      maxChars: this.ctx.handoffMaxChars,
    });
  }

  listTasksForMcp(
    options: { query?: string; repoSlug?: string; status?: string; limit?: number } = {},
  ) {
    const allTasks = this.ctx.db.select().from(tasks).orderBy(desc(tasks.updatedAt)).all();
    const allMounts = this.ctx.db
      .select({
        taskId: taskRepos.taskId,
        mountSlug: taskRepos.mountSlug,
        status: taskRepos.status,
      })
      .from(taskRepos)
      .all();
    const reposByTask = new Map<string, Set<string>>();
    for (const m of allMounts) {
      const set = reposByTask.get(m.taskId) ?? new Set<string>();
      set.add(m.mountSlug);
      reposByTask.set(m.taskId, set);
    }

    const allTopLevelRuns = this.ctx.db
      .select({
        taskId: runs.taskId,
      })
      .from(runs)
      .where(and(isNull(runs.parentRunId), isNull(runs.supersededByRewindId)))
      .all();
    const turnCountByTask = new Map<string, number>();
    for (const r of allTopLevelRuns) {
      turnCountByTask.set(r.taskId, (turnCountByTask.get(r.taskId) ?? 0) + 1);
    }

    const q = options.query?.trim().toLowerCase() ?? "";
    const repoFilter = options.repoSlug?.trim().toLowerCase() ?? "";
    const statusFilter = options.status?.trim().toLowerCase() ?? "";

    const filtered = allTasks.filter((t) => {
      if (statusFilter && t.status.toLowerCase() !== statusFilter) return false;
      const taskRepoList = [...(reposByTask.get(t.id) ?? [])];
      if (repoFilter && !taskRepoList.some((slug) => slug.toLowerCase() === repoFilter)) {
        return false;
      }
      if (!q) return true;
      return (
        t.id.toLowerCase().includes(q) ||
        t.title.toLowerCase().includes(q) ||
        t.specMd.toLowerCase().includes(q) ||
        taskRepoList.some((slug) => slug.toLowerCase().includes(q))
      );
    });

    const limit = Math.min(50, Math.max(1, Math.floor(options.limit ?? 20)));
    const slice = filtered.slice(0, limit);
    return {
      totalMatching: filtered.length,
      tasks: slice.map((t) => {
        const urlPath = `/?task=${encodeURIComponent(t.id)}`;
        const safeTitle = t.title.replace(/[[\]]/g, "");
        return {
          id: t.id,
          title: t.title,
          status: t.status,
          urlPath,
          link: `[${safeTitle || t.id}](${urlPath})`,
          repos: [...(reposByTask.get(t.id) ?? [])],
          turnCount: turnCountByTask.get(t.id) ?? 0,
          createdAt: t.createdAt,
          updatedAt: t.updatedAt,
        };
      }),
    };
  }

  readTaskHistory(
    taskId: string,
    options: {
      runId?: string;
      field?: HistoryReadField;
      includeTools?: boolean;
      textOffset?: number;
      maxChars?: number;
      limit?: number;
    } = {},
  ) {
    const taskRow = this.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!taskRow) {
      throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
    }

    const taskRunRows = this.ctx.db.select().from(runs).where(eq(runs.taskId, taskId)).all();
    const enrichedRuns = this.enrichRunsWithAttachmentsForHandoff(taskRunRows);
    const indexed = indexActiveTopLevelTurns(enrichedRuns);
    const taskUrlPath = `/?task=${encodeURIComponent(taskId)}`;
    const safeTitle = taskRow.title.replace(/[[\]]/g, "");
    const taskLink = `[${safeTitle || taskId}](${taskUrlPath})`;

    if (options.runId) {
      const targetRow = this.ctx.db.select().from(runs).where(eq(runs.id, options.runId)).get();
      if (!targetRow) {
        throw new VaelError("NOT_FOUND", `Run '${options.runId}' not found`);
      }
      if (targetRow.taskId !== taskId) {
        throw new VaelError("UNAUTHORIZED", "Cannot inspect a run belonging to another task");
      }

      const targetEnriched = this.enrichRunsWithAttachmentsForHandoff([targetRow])[0] ?? targetRow;
      const matched =
        indexed.find((t) => t.run.id === targetRow.id) ??
        indexActiveTopLevelTurns([targetEnriched])[0];
      if (!matched) {
        throw new VaelError("NOT_FOUND", `Run '${options.runId}' has no readable history yet`);
      }
      const field: HistoryReadField = options.field ?? "all";
      const fullText = formatTurnHistoryForRead(matched, {
        field,
        includeTools: Boolean(options.includeTools),
      });
      const page = paginateHistoryText(fullText, options.textOffset, options.maxChars);
      const runUrlPath = `/?task=${encodeURIComponent(taskId)}&run=${encodeURIComponent(targetRow.id)}`;
      return {
        taskId,
        taskTitle: taskRow.title,
        taskStatus: taskRow.status,
        link: taskLink,
        runUrlPath,
        runLink: `[${safeTitle || taskId} · Turn ${matched.turnNumber}](${runUrlPath})`,
        runId: targetRow.id,
        turnNumber: matched.turnNumber,
        agentId: targetRow.agentId,
        model: targetRow.model,
        status: targetRow.status,
        field,
        ...page,
      };
    }

    const taskRepoSlugs = [
      ...new Set(
        this.ctx.db
          .select({ mountSlug: taskRepos.mountSlug })
          .from(taskRepos)
          .where(eq(taskRepos.taskId, taskId))
          .all()
          .map((m) => m.mountSlug),
      ),
    ];

    const limit = Math.min(100, Math.max(1, Math.floor(options.limit ?? 50)));
    const slice = indexed.slice(-limit);
    return {
      taskId,
      taskTitle: taskRow.title,
      taskStatus: taskRow.status,
      urlPath: taskUrlPath,
      link: taskLink,
      repos: taskRepoSlugs,
      totalTurns: indexed.length,
      turns: slice.map((t) => ({
        turnNumber: t.turnNumber,
        runId: t.run.id,
        urlPath: `/?task=${encodeURIComponent(taskId)}&run=${encodeURIComponent(t.run.id)}`,
        agentId: t.run.agentId,
        model: t.run.model,
        status: t.run.status,
        promptPreview:
          t.run.prompt.length > 160 ? `${t.run.prompt.slice(0, 157)}...` : t.run.prompt,
        promptChars: t.run.prompt.length,
        assistantChars: t.assistantText.length,
        toolCount: t.tools.length,
        createdAt: t.run.createdAt,
        endedAt: t.run.endedAt,
      })),
    };
  }

  /**
   * Detects explicit cross-task references (`@tsk_...` or bare `tsk_YYYYMMDD_xxxxxxxx`)
   * in the user's prompt so the agent immediately knows their titles/statuses and how to
   * read them on demand via `vael_read_task_history(taskId=...)`.
   */
  buildReferencedTasksBlock(
    currentTaskId: string,
    prompt: string,
    explicitReferences?: readonly PromptReferenceInput[],
  ): string | null {
    const candidateIds: string[] = [];
    const seen = new Set<string>();
    const addCandidate = (id: string) => {
      if (!id || id === currentTaskId) return;
      const key = id.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      candidateIds.push(id);
    };

    if (explicitReferences) {
      for (const ref of explicitReferences) {
        if (ref.kind === "task") addCandidate(ref.taskId);
      }
    }
    for (const id of extractBareTaskIds(prompt)) {
      addCandidate(id);
    }

    const uniqueIds = candidateIds.slice(0, 8);
    if (uniqueIds.length === 0) return null;

    const rows = this.ctx.db.select().from(tasks).where(inArray(tasks.id, uniqueIds)).all();
    if (rows.length === 0) return null;

    const readHistoryTool = mcpToolName("read_task_history");
    const lines = [
      `[${BRAND.name} Referenced Tasks]`,
      `The user referenced the following other ${BRAND.name} tasks. Inspect them on demand via MCP tool \`${readHistoryTool}\`:`,
    ];
    for (const row of rows) {
      const urlPath = `/?task=${encodeURIComponent(row.id)}`;
      const safeTitle = row.title.replace(/[[\]]/g, "");
      lines.push(
        `- \`${row.id}\` ("${row.title}", status=${row.status}) — call \`${readHistoryTool}(taskId="${row.id}")\`; cite in replies as \`[${safeTitle || row.id}](${urlPath})\``,
      );
    }
    return lines.join("\n");
  }

  /**
   * Resolves explicit `$skill` references in a user prompt against mounted workspace skills
   * and the target node's global skills, returning a concise path-reference header so any
   * ACP agent (Antigravity, Claude Code, Codex, OpenCode, etc.) can read the exact SKILL.md
   * regardless of provider-specific `$` / `/` syntax or skill-root conventions.
   */
  async buildReferencedSkillsBlock(
    taskId: string,
    nodeId: string,
    cwdScope: string,
    prompt: string,
    explicitReferences?: readonly PromptReferenceInput[],
  ): Promise<string | null> {
    const referencedTokens: string[] = [];
    const seenTokens = new Set<string>();
    const addSkillToken = (rawName: string) => {
      const cleaned = rawName
        .trim()
        .replace(/^\$+/, "")
        .replace(/[._-]+$/, "");
      if (!cleaned) return;
      const key = cleaned.toLowerCase();
      if (seenTokens.has(key)) return;
      seenTokens.add(key);
      referencedTokens.push(cleaned);
    };

    if (explicitReferences) {
      for (const ref of explicitReferences) {
        if (ref.kind === "skill") addSkillToken(ref.name);
      }
    }
    if (prompt.includes("$")) {
      for (const tok of scanPromptSigilTokens(prompt, { sigils: ["$"] })) {
        addSkillToken(tok.body);
      }
    }
    if (referencedTokens.length === 0) return null;

    const mountRows = this.ctx.db
      .select()
      .from(taskRepos)
      .where(and(eq(taskRepos.taskId, taskId), eq(taskRepos.status, "mounted")))
      .all();

    const repoSkills: Array<{ mountSlug: string; skill: DiscoveredSkill }> = [];
    for (const m of mountRows) {
      let parsed: DiscoveredSkill[] = [];
      try {
        const raw = JSON.parse(m.discoveredSkillsJson) as unknown;
        if (Array.isArray(raw)) parsed = raw as DiscoveredSkill[];
      } catch {
        parsed = [];
      }
      for (const skill of parsed) {
        repoSkills.push({ mountSlug: m.mountSlug, skill });
      }
    }

    const globalSkills = await this.services.agents.listGlobalSkills(nodeId);
    const scopedRepoSlug = cwdScope.startsWith("repos/")
      ? cwdScope.slice("repos/".length).split("/")[0] || null
      : null;

    const formatRepoSkillPath = (mountSlug: string, skill: DiscoveredSkill): string => {
      const expectedPrefix = `repos/${mountSlug}/`;
      if (scopedRepoSlug === mountSlug && skill.skillFilePath.startsWith(expectedPrefix)) {
        return skill.skillFilePath.slice(expectedPrefix.length);
      }
      if (cwdScope === "." || cwdScope === "") {
        return skill.skillFilePath;
      }
      return path.join(skill.sourceDir, "SKILL.md");
    };

    const resolvedLines: string[] = [];
    const seenPaths = new Set<string>();

    for (const token of referencedTokens) {
      const lower = token.toLowerCase();

      // 1. Exact namespaced repo skill match (e.g. $zustron--release)
      const byNamespaced = repoSkills.find(
        (item) => item.skill.namespacedName.toLowerCase() === lower,
      );
      if (byNamespaced) {
        const filePath = formatRepoSkillPath(byNamespaced.mountSlug, byNamespaced.skill);
        if (!seenPaths.has(filePath)) {
          seenPaths.add(filePath);
          resolvedLines.push(`- \`$${byNamespaced.skill.namespacedName}\`: \`${filePath}\``);
        }
        continue;
      }

      // 2. Bare repo skill match (prefer current cwdScope repo, otherwise unique mounted match)
      const bareRepoMatches = repoSkills.filter((item) => item.skill.name.toLowerCase() === lower);
      const scopedMatch = scopedRepoSlug
        ? bareRepoMatches.find((item) => item.mountSlug === scopedRepoSlug)
        : undefined;
      const chosenRepoMatch =
        scopedMatch ?? (bareRepoMatches.length === 1 ? bareRepoMatches[0] : undefined);
      if (chosenRepoMatch) {
        const filePath = formatRepoSkillPath(chosenRepoMatch.mountSlug, chosenRepoMatch.skill);
        if (!seenPaths.has(filePath)) {
          seenPaths.add(filePath);
          resolvedLines.push(`- \`$${token}\`: \`${filePath}\``);
        }
        continue;
      }

      // 3. Exact global skill match on the target execution node
      const byGlobal = globalSkills.find((gs) => gs.name.toLowerCase() === lower);
      if (byGlobal) {
        const filePath = byGlobal.skillFilePath;
        if (!seenPaths.has(filePath)) {
          seenPaths.add(filePath);
          resolvedLines.push(`- \`$${byGlobal.name}\`: \`${filePath}\``);
        }
      }
    }

    if (resolvedLines.length === 0) return null;

    return [
      `[${BRAND.name} Referenced Skills]`,
      "The user explicitly referenced the following skill(s). Read each `SKILL.md` file before proceeding:",
      ...resolvedLines,
    ].join("\n");
  }

  buildPriorConversationContextMd(
    taskId: string,
    priorRuns: Array<typeof runs.$inferSelect>,
  ): string | null {
    const topLevelPrior = priorRuns.filter((r) => !r.parentRunId);
    if (topLevelPrior.length === 0) return null;

    const lines: string[] = [
      "[Rewound Session Context — Prior conversation before this edited turn]",
      "The user edited an earlier turn and rewound this task to this point. Use the prior turns below as accurate conversation history:",
      "",
    ];

    const transcriptMap = this.ctx.getRunTranscriptJsonMap(topLevelPrior);
    for (let i = 0; i < topLevelPrior.length; i += 1) {
      const r = topLevelPrior[i];
      if (!r) continue;
      let reply = r.summary ?? "";
      const rawTranscript = transcriptMap.get(r.id) ?? r.transcriptJson;
      const parsed = parseStoredTranscript(rawTranscript);
      if (parsed?.assistantText) reply = parsed.assistantText;
      const trimmedPrompt = r.prompt.trim().slice(0, 1200);
      const trimmedReply = reply.trim().slice(0, 2000);
      lines.push(`### Prior Turn ${i + 1} (${r.agentId}/${r.model}, ${r.status})`);
      lines.push(`User: ${trimmedPrompt}`);
      if (trimmedReply) {
        lines.push(`Assistant: ${trimmedReply}`);
      }
      lines.push("");
    }

    const activeMounts = this.ctx.db
      .select()
      .from(taskRepos)
      .where(and(eq(taskRepos.taskId, taskId), eq(taskRepos.status, "mounted")))
      .all();
    if (activeMounts.length > 0) {
      lines.push(
        `Currently mounted repositories: ${activeMounts
          .map(
            (m) =>
              `repos/${m.mountSlug} (${m.branchName}${m.baseRef ? ` based on ${m.baseRef}` : ""})`,
          )
          .join(", ")}`,
      );
    }

    return lines.join("\n").slice(0, 24_000);
  }
}
