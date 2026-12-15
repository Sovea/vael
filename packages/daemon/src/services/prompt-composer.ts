import path from "node:path";
import type {
  AgentProfile,
  DelegationPolicy,
  DiscoveredSkill,
  OrchestratorReadyAgent,
  RunTranscript,
} from "@vael/shared";
import { VaelError } from "@vael/shared";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import { artifacts, decisions, runs, taskRepos, tasks } from "../db/index.js";
import type { BuiltProviderHandoff, HistoryReadField } from "../handoff.js";
import {
  buildDeltaProviderHandoff,
  buildFullProviderHandoff,
  formatTurnHistoryForRead,
  indexActiveTopLevelTurns,
  paginateHistoryText,
} from "../handoff.js";
import { ControlPlaneService } from "./base.js";

export class PromptComposer extends ControlPlaneService {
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

    const lines: string[] = [`[Vael Orchestrator — Policy: ${caps.delegationPolicy}]`];
    const multiNode = caps.onlineNodeCount > 1;

    if (caps.delegationPolicy === "same_model") {
      lines.push(
        "Delegation is restricted to your current provider and model (cross-model switching is disabled).",
      );
      const matchingPresets = currentLead
        ? caps.profiles.filter(
            (p) => p.agentId === currentLead.agentId && p.model === currentLead.model,
          )
        : caps.profiles;
      if (matchingPresets.length > 0) {
        lines.push("Matching Execution Presets:");
        for (const p of matchingPresets) {
          const opts = Object.entries(p.providerOptions)
            .map(([k, v]) => `${k}=${v}`)
            .join(", ");
          const specParts = [
            `${p.agentId}/${p.model}`,
            opts || null,
            p.readOnly ? "read-only" : p.permissionMode,
            multiNode && p.nodeTags.length > 0 ? `tags:${p.nodeTags.join(",")}` : null,
          ].filter(Boolean);
          const useFor = p.description.trim();
          lines.push(
            `- \`${p.id}\` (${p.name} | ${specParts.join(" | ")})${useFor ? ` — useFor: ${useFor}` : ""}`,
          );
        }
      }
      lines.push(
        "Routing rules:",
        "- Handle simple linear edits yourself.",
        '- Delegate via `vael_spawn_run` for context isolation, single-repo scope (`cwdScope: "repos/<slug>"`), or parallel read-only inspection; omit `profileId`/`agentId`/`model` to inherit your current model.',
        "- Pass `readOnly: true` for exploration, search, and review subtasks (Vael enforces hard read-only permission denial).",
        "- Call `vael_wait_runs({ runIds })` after spawning parallel children so Vael resumes your session automatically once they finish.",
      );
      return lines.join("\n");
    }

    // Policy: auto
    if (caps.profiles.length > 0) {
      lines.push(
        "Execution Presets (routing hints for delegation — omit profileId to inherit your current model):",
      );
      for (const p of caps.profiles) {
        const opts = Object.entries(p.providerOptions)
          .map(([k, v]) => `${k}=${v}`)
          .join(", ");
        const specParts = [
          `${p.agentId}/${p.model}`,
          opts || null,
          p.readOnly ? "read-only" : p.permissionMode,
          multiNode && p.nodeTags.length > 0 ? `tags:${p.nodeTags.join(",")}` : null,
        ].filter(Boolean);
        const useFor = p.description.trim();
        lines.push(
          `- \`${p.id}\` (${p.name} | ${specParts.join(" | ")})${useFor ? ` — useFor: ${useFor}` : ""}`,
        );
      }
    }

    if (caps.readyAgents.length > 0) {
      lines.push("Ready Providers & Models:");
      for (const a of caps.readyAgents) {
        const modelList =
          a.models.length > 0
            ? a.models.slice(0, 6).join(", ") + (a.models.length > 6 ? ", …" : "")
            : (a.defaultModel ?? "default");
        const optSummary = a.configOptions
          .slice(0, 3)
          .map((opt) => {
            const vals = opt.options
              .map((o) => o.value)
              .slice(0, 5)
              .join("|");
            return vals ? `${opt.id}(${vals})` : opt.id;
          })
          .join(", ");
        const details = [
          `models: ${modelList}`,
          optSummary ? `options: ${optSummary}` : null,
          multiNode
            ? `node: ${a.nodeName}${a.nodeTags.length > 0 ? ` [${a.nodeTags.join(",")}]` : ""}`
            : null,
        ].filter(Boolean);
        lines.push(`- \`${a.agentId}\` (${a.name}; ${details.join("; ")})`);
      }
    }

    lines.push(
      "Routing rules:",
      '- Default: handle simple linear edits yourself. When delegating purely for context isolation or single-repo parallelism (`cwdScope: "repos/<slug>"`), omit `profileId`/`agentId`/`model` to inherit your current model.',
      "- Honor explicit user requests for a specific model, preset, or node first.",
      "- Pass `readOnly: true` (or choose a read-only preset) for exploration, search, and review subtasks — Vael hard-blocks mutating tool permissions on read-only runs.",
      "- Match effort/speed to task complexity (use a fast/low-effort preset or lower `providerOptions` effort for parallel read-only scans; use high effort for hard debugging or architecture).",
      "- For independent second-opinion reviews of substantial changes, prefer a read-only preset or ready model from a different provider family (`agentId` different from yours), or match a preset's `useFor` hint / `nodeTags` when applicable.",
      "- After spawning parallel children via `vael_spawn_run`, call `vael_wait_runs({ runIds })` and end your turn cleanly — Vael resumes your session automatically once all children finish.",
    );

    return lines.join("\n");
  }

  // --- Runs & Dual-Layer Provider Context Handoff ---

  private enrichRunsWithAttachmentsForHandoff(taskRunRows: Array<typeof runs.$inferSelect>) {
    const attMap = this.services.attachments.getAttachmentsByRunIds(taskRunRows.map((r) => r.id));
    return taskRunRows.map((r) => ({
      ...r,
      attachments: attMap.get(r.id) ?? [],
    }));
  }

  buildFullHandoffForTask(
    taskId: string,
    taskTitle: string,
    excludeRunId: string,
  ): BuiltProviderHandoff | null {
    const taskRunRows = this.ctx.db.select().from(runs).where(eq(runs.taskId, taskId)).all();
    const enrichedRuns = this.enrichRunsWithAttachmentsForHandoff(taskRunRows);
    const activeMounts = this.ctx.db
      .select()
      .from(taskRepos)
      .where(and(eq(taskRepos.taskId, taskId), eq(taskRepos.status, "mounted")))
      .all();
    const taskDecisions = this.ctx.db
      .select()
      .from(decisions)
      .where(eq(decisions.taskId, taskId))
      .orderBy(asc(decisions.createdAt))
      .all();
    const taskArtifacts = this.ctx.db
      .select()
      .from(artifacts)
      .where(eq(artifacts.taskId, taskId))
      .orderBy(asc(artifacts.createdAt))
      .all();

    return buildFullProviderHandoff({
      taskId,
      taskTitle,
      allRuns: enrichedRuns,
      excludeRunId,
      mounts: activeMounts,
      decisions: taskDecisions,
      artifacts: taskArtifacts,
      maxChars: this.ctx.handoffMaxChars,
    });
  }

  buildDeltaHandoffForSession(
    taskId: string,
    taskTitle: string,
    syncedUntilSeq: number,
    excludeRunId: string,
  ): BuiltProviderHandoff | null {
    const missedEvents = this.ctx.listEvents({ sinceSeq: syncedUntilSeq, taskId, limit: 200 });
    if (missedEvents.length === 0) return null;
    const taskRunRows = this.ctx.db.select().from(runs).where(eq(runs.taskId, taskId)).all();
    const enrichedRuns = this.enrichRunsWithAttachmentsForHandoff(taskRunRows);
    return buildDeltaProviderHandoff({
      taskId,
      taskTitle,
      syncedUntilSeq,
      missedEvents,
      allRuns: enrichedRuns,
      excludeRunId,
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
        (t.reviewSummaryMd?.toLowerCase().includes(q) ?? false) ||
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
          reviewSummaryPreview: t.reviewSummaryMd
            ? t.reviewSummaryMd.length > 320
              ? `${t.reviewSummaryMd.slice(0, 317)}...`
              : t.reviewSummaryMd
            : null,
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
      reviewSummaryMd: taskRow.reviewSummaryMd ?? null,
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
  buildReferencedTasksBlock(currentTaskId: string, prompt: string): string | null {
    if (!prompt.includes("tsk_")) return null;
    const matches = prompt.match(/(?<![a-zA-Z0-9_])tsk_\d{8}_[a-z0-9]{6,16}\b/g);
    if (!matches || matches.length === 0) return null;

    const uniqueIds = [...new Set(matches)].filter((id) => id !== currentTaskId).slice(0, 8);
    if (uniqueIds.length === 0) return null;

    const rows = this.ctx.db.select().from(tasks).where(inArray(tasks.id, uniqueIds)).all();
    if (rows.length === 0) return null;

    const lines = [
      "[Vael Referenced Tasks]",
      "The user referenced the following other Vael tasks. Inspect them on demand via MCP tool `vael_read_task_history`:",
    ];
    for (const row of rows) {
      const urlPath = `/?task=${encodeURIComponent(row.id)}`;
      const safeTitle = row.title.replace(/[[\]]/g, "");
      lines.push(
        `- \`${row.id}\` ("${row.title}", status=${row.status}) — call \`vael_read_task_history(taskId="${row.id}")\`; cite in replies as \`[${safeTitle || row.id}](${urlPath})\``,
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
  ): Promise<string | null> {
    if (!prompt.includes("$")) return null;

    const tokenRegex = /(?<![a-zA-Z0-9_\\])\$([a-zA-Z0-9][a-zA-Z0-9._-]*)/g;
    const referencedTokens: string[] = [];
    const seenTokens = new Set<string>();
    for (const match of prompt.matchAll(tokenRegex)) {
      const token = match[1];
      if (!token) continue;
      // Trim trailing punctuation like "." that may end a sentence ("Use $frontend-design.")
      const cleaned = token.replace(/[._-]+$/, "");
      if (!cleaned || seenTokens.has(cleaned)) continue;
      seenTokens.add(cleaned);
      referencedTokens.push(cleaned);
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
      "[Vael Referenced Skills]",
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

    for (let i = 0; i < topLevelPrior.length; i += 1) {
      const r = topLevelPrior[i];
      if (!r) continue;
      let reply = r.summary ?? "";
      if (r.transcriptJson) {
        try {
          const parsed = JSON.parse(r.transcriptJson) as Partial<RunTranscript>;
          if (parsed.assistantText) reply = parsed.assistantText;
        } catch {
          // Keep summary fallback
        }
      }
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
          .map((m) =>
            m.mountKind === "direct"
              ? `repos/${m.mountSlug} (direct folder)`
              : `repos/${m.mountSlug} (${m.branchName}${m.baseRef ? ` based on ${m.baseRef}` : ""})`,
          )
          .join(", ")}`,
      );
    }

    return lines.join("\n").slice(0, 24_000);
  }
}
