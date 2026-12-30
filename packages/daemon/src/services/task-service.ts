import path from "node:path";
import type {
  ArtifactFreshness,
  ArtifactRecord,
  BotTaskOrigin,
  CloseTaskInput,
  CreateTaskInput,
  CreateTerminalInput,
  DeleteTaskInput,
  DiscoveredSkill,
  ForkTaskInput,
  ForkTaskResult,
  LegacyDirectMount,
  ListTaskFilesInput,
  MountGitStatus,
  MountMode,
  MountTaskRepoInput,
  NodeCleanupTaskRequest,
  NodeExecutor,
  NodeListTaskFilesResult,
  NodeReadTaskFileRawResult,
  NodeReadTaskFileResult,
  NodeRetargetMountResult,
  NodeTerminalAttachResult,
  PortLease,
  ProcessGroupRecord,
  PublishArtifactInput,
  QueuePausedReason,
  ReadTaskFileInput,
  ReopenTaskRestoredMount,
  ReopenTaskSkippedMount,
  RepoRefEntry,
  RepoRefsResult,
  RepoWithLocations,
  RetargetTaskMountInput,
  TaskDetail,
  TaskForkSummaryResult,
  TaskRecord,
  TaskRepoDiff,
  TaskRepoRecord,
  TaskStatus,
  TaskTitleSource,
  TerminalSessionRecord,
  UpdateTaskInput,
} from "@vael/shared";
import {
  createPrefixedId,
  createTaskId,
  isSideRunTrigger,
  portRangeForSlot,
  slugify,
  sortTasksByAttention,
  taskNeedsAttention,
  VaelError,
} from "@vael/shared";
import { KeyedAsyncLock } from "@vael/shared/locks";
import { and, asc, count, desc, eq, inArray, isNull, ne } from "drizzle-orm";
import { readBotOrigin } from "../bot-origin.js";
import {
  artifacts,
  attachments,
  counselRequests,
  decisions,
  events,
  idempotencyKeys,
  nodeRepos,
  nodes,
  outboxCommands,
  portSlots,
  processGroups,
  providerSessions,
  repos,
  reviews,
  runCheckpoints,
  runs,
  taskQueuedMessages,
  taskRepos,
  taskRewinds,
  tasks,
} from "../db/index.js";
import { buildFullProviderHandoff } from "../handoff.js";
import { isClosedTaskStatus, isTerminalRunStatus, terminalRunPatch } from "../run-lifecycle.js";
import { ControlPlaneService } from "./base.js";
import type { MountTaskRepoDetailedResult } from "./support.js";
import {
  ACTIVE_TASK_STATUSES,
  deriveTaskTitleFromPrompt,
  normalizeRemoteUrl,
  parseJsonArray,
  parseJsonRecord,
  parseStringRecord,
} from "./support.js";

const GIT_SHA_PREFIX_RE = /^[0-9a-f]{7,40}$/;

function sameGitSha(a: string, b: string): boolean {
  const left = a.trim().toLowerCase();
  const right = b.trim().toLowerCase();
  if (left === right) return true;
  if (GIT_SHA_PREFIX_RE.test(left) && GIT_SHA_PREFIX_RE.test(right)) {
    return left.startsWith(right) || right.startsWith(left);
  }
  return false;
}

export function computeArtifactFreshness(
  repoHeadShas: Readonly<Record<string, string>>,
  currentMountHeads: ReadonlyMap<string, string | null>,
): { freshness: ArtifactFreshness; staleRepos: string[] } {
  const entries = Object.entries(repoHeadShas);
  if (entries.length === 0) {
    return { freshness: "unanchored", staleRepos: [] };
  }
  const staleRepos: string[] = [];
  let matchedAny = false;
  for (const [mountSlug, anchoredSha] of entries) {
    const currentSha = currentMountHeads.get(mountSlug);
    if (!currentSha) continue;
    if (!sameGitSha(currentSha, anchoredSha)) {
      staleRepos.push(mountSlug);
    } else {
      matchedAny = true;
    }
  }
  if (staleRepos.length > 0) {
    return { freshness: "stale", staleRepos };
  }
  return { freshness: matchedAny ? "fresh" : "unanchored", staleRepos: [] };
}

export class TaskService extends ControlPlaneService {
  private readonly terminalSessionRoutes = new Map<string, { taskId: string; nodeId: string }>();
  private readonly directMountLock = new KeyedAsyncLock();
  private readonly inFlightTaskDiffs = new Map<string, Promise<TaskRepoDiff[]>>();
  private readonly inFlightTaskGitStatus = new Map<string, Promise<MountGitStatus[]>>();

  // --- Port Lease Helper ---

  ensurePortLeaseInTx(nodeId: string, taskId: string, now: number): PortLease {
    const existing = this.ctx.db
      .select()
      .from(portSlots)
      .where(and(eq(portSlots.nodeId, nodeId), eq(portSlots.taskId, taskId)))
      .get();
    if (existing && existing.leasedAt !== null) {
      const range = portRangeForSlot(existing.slotId);
      return {
        nodeId,
        slotId: existing.slotId,
        taskId,
        portBase: range.portBase,
        portEnd: range.portEnd,
        leasedAt: existing.leasedAt,
      };
    }

    const freeSlot = this.ctx.db
      .select()
      .from(portSlots)
      .where(and(eq(portSlots.nodeId, nodeId), isNull(portSlots.taskId)))
      .orderBy(asc(portSlots.slotId))
      .get();

    if (!freeSlot) {
      throw new VaelError("SLOT_EXHAUSTED", `No available port slots on node '${nodeId}'`, {
        nodeId,
      });
    }

    this.ctx.db
      .update(portSlots)
      .set({ taskId, leasedAt: now })
      .where(and(eq(portSlots.nodeId, nodeId), eq(portSlots.slotId, freeSlot.slotId)))
      .run();

    const range = portRangeForSlot(freeSlot.slotId);
    return {
      nodeId,
      slotId: freeSlot.slotId,
      taskId,
      portBase: range.portBase,
      portEnd: range.portEnd,
      leasedAt: now,
    };
  }

  // --- Tasks ---

  async createTask(
    input: CreateTaskInput,
    internal?: {
      taskId: string;
      botOrigin?: BotTaskOrigin;
      botInstructions?: string;
      afterTaskInsertInTx: () => void;
    },
  ): Promise<TaskDetail> {
    if (input.clientRequestId) {
      const cached = this.ctx.db
        .select()
        .from(idempotencyKeys)
        .where(eq(idempotencyKeys.key, `createTask:${input.clientRequestId}`))
        .get();
      if (cached) {
        const parsed = JSON.parse(cached.responseJson) as { taskId: string };
        return this.getTask(parsed.taskId);
      }
    }

    const rawPrompt = input.prompt?.trim() ?? "";
    const pendingAttachmentNames =
      (input.attachmentIds?.length ?? 0) > 0
        ? this.ctx.db
            .select({ id: attachments.id, name: attachments.name })
            .from(attachments)
            .where(inArray(attachments.id, input.attachmentIds ?? []))
            .all()
            .map((r) => r.name)
        : [];
    const attachmentTitleFallback =
      pendingAttachmentNames.length === 1
        ? `Attached: ${pendingAttachmentNames[0]}`
        : pendingAttachmentNames.length > 1
          ? `Attached ${pendingAttachmentNames.length} files`
          : "";
    const hasExplicitTitle = Boolean(input.title?.trim());
    const resolvedTitle =
      input.title?.trim() ||
      deriveTaskTitleFromPrompt(rawPrompt) ||
      attachmentTitleFallback ||
      "Untitled Task";
    const resolvedTitleSource: TaskTitleSource = hasExplicitTitle ? "user" : "heuristic";
    const resolvedSpecMd = input.specMd?.trim() ? input.specMd : rawPrompt;
    const launchPrompt =
      rawPrompt ||
      (pendingAttachmentNames.length > 0
        ? ""
        : resolvedSpecMd.trim().length > 0 && resolvedSpecMd.trim() !== resolvedTitle
          ? `${resolvedTitle}\n\n${resolvedSpecMd}`
          : resolvedTitle);

    const initialProfile = input.profileId
      ? this.services.agents.getProfile(input.profileId)
      : null;
    const nodeId = input.preferredNodeId
      ? this.services.nodes.resolveTargetNodeId(input.preferredNodeId)
      : initialProfile && initialProfile.nodeTags.length > 0
        ? this.services.agents.resolveNodeForProfile(undefined, initialProfile.nodeTags)
        : this.services.nodes.resolveTargetNodeId(undefined);
    const executor = this.services.nodes.getOnlineExecutor(nodeId);
    const taskId = internal?.taskId ?? createTaskId();
    const now = Date.now();
    const initialRepos = input.initialRepos ?? [];
    const effectiveCwdScope = input.cwdScope ?? ".";
    const canAsyncStart = Boolean(input.autoStart && input.asyncStart && effectiveCwdScope === ".");

    const settings = input.autoStart ? this.services.agents.getSettings() : null;
    const autoStartRunInput = input.autoStart
      ? {
          profileId: initialProfile?.id,
          role: "lead" as const,
          alias: initialProfile?.id ?? "lead",
          nodeId: effectiveCwdScope === "." ? nodeId : undefined,
          agentId:
            input.defaultAgentId ?? initialProfile?.agentId ?? settings?.defaultLeadAgentId ?? "",
          model:
            input.defaultModel ?? initialProfile?.model ?? settings?.defaultLeadModel ?? "default",
          cwdScope: effectiveCwdScope,
          prompt: launchPrompt,
          attachmentIds: input.attachmentIds,
          references: input.references,
          permissionMode: input.permissionMode,
          readOnly: input.readOnly,
          providerOptions: input.providerOptions ?? {},
          reuseSession: true,
          clientRequestId: input.clientRequestId,
        }
      : null;

    if (canAsyncStart && autoStartRunInput) {
      // Validate registry repo references synchronously before admitting the task so
      // invalid slugs fail fast instead of failing asynchronously after navigation.
      for (const repoSpec of initialRepos) {
        const repoRef = typeof repoSpec === "string" ? repoSpec : repoSpec.repoRef;
        const isRemoteUrlRef = /^(https?:\/\/|git@|ssh:\/\/|git:\/\/|file:\/\/)/i.test(repoRef);
        const isLocalPathRef =
          path.isAbsolute(repoRef) || repoRef.startsWith("~/") || /^[A-Za-z]:[\\/]/.test(repoRef);
        if (!isRemoteUrlRef && !isLocalPathRef) {
          const found =
            this.ctx.db.select({ id: repos.id }).from(repos).where(eq(repos.id, repoRef)).get() ??
            this.ctx.db.select({ id: repos.id }).from(repos).where(eq(repos.slug, repoRef)).get() ??
            this.ctx.db
              .select({ id: repos.id })
              .from(repos)
              .where(eq(repos.remoteUrl, normalizeRemoteUrl(repoRef) ?? ""))
              .get();
          if (!found) {
            throw new VaelError("NOT_FOUND", `Repo '${repoRef}' not found in registry`);
          }
        }
      }

      const draftTaskRow = {
        id: taskId,
        title: resolvedTitle,
        status: "active" as const,
        preferredNodeId: input.preferredNodeId ?? nodeId,
        defaultAgentId: input.defaultAgentId ?? initialProfile?.agentId ?? null,
        defaultModel: input.defaultModel ?? initialProfile?.model ?? null,
      };
      const preparedRun = this.services.runs.prepareRunAdmission(draftTaskRow, autoStartRunInput);

      this.ctx.uow.run((tx) => {
        this.ctx.db
          .insert(tasks)
          .values({
            id: taskId,
            title: resolvedTitle,
            titleSource: resolvedTitleSource,
            titleVersion: 0,
            titleContextHash: null,
            specMd: resolvedSpecMd,
            status: "active",
            preferredNodeId: draftTaskRow.preferredNodeId,
            defaultAgentId: draftTaskRow.defaultAgentId,
            defaultModel: draftTaskRow.defaultModel,
            createdAt: now,
            updatedAt: now,
            closedAt: null,
          })
          .run();

        const lease = this.ensurePortLeaseInTx(nodeId, taskId, now);

        if (input.clientRequestId) {
          this.ctx.db
            .insert(idempotencyKeys)
            .values({
              key: `createTask:${input.clientRequestId}`,
              responseJson: JSON.stringify({ taskId }),
              createdAt: now,
            })
            .run();
        }

        tx.event({
          taskId,
          nodeId,
          type: "task.created",
          payload: {
            taskId,
            title: resolvedTitle,
            nodeId,
            ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}),
            portSlot: {
              slotId: lease.slotId,
              portBase: lease.portBase,
              portEnd: lease.portEnd,
            },
          },
          now,
        });

        // Admit the initial queued run in the same transaction so `task.created` snapshots
        // already carry the live run (never flashing into Idle) and outbox delivery starts
        // workspace provisioning + repo mounting + agent launch asynchronously after commit.
        this.services.runs.admitRunInTx(tx, draftTaskRow, preparedRun, autoStartRunInput, {
          initialRepos,
          skipTaskTransition: true,
        });
      });

      if (resolvedTitleSource === "heuristic") {
        this.services.titles.scheduleInitialTitle(taskId);
      }

      return this.getTask(taskId);
    }

    let lease!: PortLease;

    this.ctx.uow.run(() => {
      this.ctx.db
        .insert(tasks)
        .values({
          id: taskId,
          botOriginJson: internal?.botOrigin ? JSON.stringify(internal.botOrigin) : null,
          botInstructions: internal?.botInstructions ?? "",
          title: resolvedTitle,
          titleSource: resolvedTitleSource,
          titleVersion: 0,
          titleContextHash: null,
          specMd: resolvedSpecMd,
          status: "active",
          preferredNodeId: input.preferredNodeId ?? nodeId,
          defaultAgentId: input.defaultAgentId ?? initialProfile?.agentId ?? null,
          defaultModel: input.defaultModel ?? initialProfile?.model ?? null,
          createdAt: now,
          updatedAt: now,
          closedAt: null,
        })
        .run();

      lease = this.ensurePortLeaseInTx(nodeId, taskId, now);

      internal?.afterTaskInsertInTx();
      if (input.clientRequestId) {
        this.ctx.db
          .insert(idempotencyKeys)
          .values({
            key: `createTask:${input.clientRequestId}`,
            responseJson: JSON.stringify({ taskId }),
            createdAt: now,
          })
          .run();
      }

      this.ctx.insertEventInTx({
        taskId,
        nodeId,
        type: "task.created",
        payload: {
          taskId,
          title: resolvedTitle,
          nodeId,
          ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}),
          portSlot: {
            slotId: lease.slotId,
            portBase: lease.portBase,
            portEnd: lease.portEnd,
          },
        },
        now,
      });
    });

    // Mount initial repositories in parallel; each distinct repo runs git fetch/worktree
    // concurrently while per-repo and per-task workspace projection locks preserve safety.
    let workspaceEnsuredOnPrimaryNode = false;
    if (initialRepos.length > 0) {
      const batchMountedAt = Date.now();
      const mountResults = await Promise.all(
        initialRepos.map((repoSpec, idx) =>
          this.mountTaskRepoDetailed(
            taskId,
            typeof repoSpec === "string" ? { repoRef: repoSpec } : repoSpec,
            { skipTitleRefinement: true, mountedAt: batchMountedAt + idx },
          ),
        ),
      );
      workspaceEnsuredOnPrimaryNode = mountResults.some((m) => m.mount.nodeId === nodeId);
    }

    if (!workspaceEnsuredOnPrimaryNode) {
      await executor.ensureTaskWorkspace({
        taskId,
        specMd: resolvedSpecMd,
        portSlot: {
          slotId: lease.slotId,
          portBase: lease.portBase,
          portEnd: lease.portEnd,
        },
      });
      workspaceEnsuredOnPrimaryNode = true;
    }

    if (autoStartRunInput) {
      await this.services.runs.startRun(
        taskId,
        autoStartRunInput,
        workspaceEnsuredOnPrimaryNode && effectiveCwdScope === "."
          ? { workspaceReady: true }
          : undefined,
      );
    }

    if (resolvedTitleSource === "heuristic") {
      this.services.titles.scheduleInitialTitle(taskId);
    }

    return this.getTask(taskId);
  }

  updateTask(taskId: string, input: UpdateTaskInput): TaskDetail {
    const existing = this.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!existing) {
      throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
    }
    const now = Date.now();
    const explicitTitle = input.title?.trim();
    const hasTitleUpdate = Boolean(explicitTitle);
    const nextTitle = explicitTitle || existing.title;
    const nextTitleSource = hasTitleUpdate ? "user" : existing.titleSource;
    const nextTitleVersion = hasTitleUpdate ? existing.titleVersion + 1 : existing.titleVersion;
    const nextAgentId = input.defaultAgentId ?? existing.defaultAgentId;
    const nextModel = input.defaultModel ?? existing.defaultModel;

    this.ctx.uow.run(() => {
      this.ctx.db
        .update(tasks)
        .set({
          title: nextTitle,
          titleSource: nextTitleSource,
          titleVersion: nextTitleVersion,
          defaultAgentId: nextAgentId,
          defaultModel: nextModel,
          updatedAt: now,
        })
        .where(eq(tasks.id, taskId))
        .run();

      this.ctx.insertEventInTx({
        taskId,
        type: "task.updated",
        payload: {
          taskId,
          title: nextTitle,
          titleSource: nextTitleSource,
          titleVersion: nextTitleVersion,
          defaultAgentId: nextAgentId,
          defaultModel: nextModel,
        },
        now,
      });
    });

    return this.getTask(taskId);
  }

  getTask(
    taskId: string,
    options?: {
      runLimit?: number;
      includeRunIndex?: boolean;
      summary?: boolean;
      targetRunId?: string;
      compactTools?: boolean;
    },
  ): TaskDetail {
    const row = this.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!row) {
      throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
    }
    const mounts = this.ctx.db
      .select()
      .from(taskRepos)
      .where(eq(taskRepos.taskId, taskId))
      .orderBy(asc(taskRepos.mountedAt))
      .all()
      .map((m) => this.mapTaskRepoRow(m));

    const leases = this.ctx.db
      .select()
      .from(portSlots)
      .where(eq(portSlots.taskId, taskId))
      .all()
      .map((l) => {
        const range = portRangeForSlot(l.slotId);
        return {
          nodeId: l.nodeId,
          slotId: l.slotId,
          taskId,
          portBase: range.portBase,
          portEnd: range.portEnd,
          leasedAt: l.leasedAt ?? row.createdAt,
        };
      });

    const taskDecisions = this.services.decisions.listDecisions(taskId);
    const pendingPermissions = this.services.runs.listPendingPermissions(taskId);
    const pendingElicitations = this.services.runs.listPendingElicitations(taskId);

    const countConsecutiveFailures = (
      orderedDescRows: ReadonlyArray<{
        parentRunId: string | null;
        triggerKind: string;
        status: string;
      }>,
    ): number => {
      let streak = 0;
      for (const r of orderedDescRows) {
        if (r.parentRunId || isSideRunTrigger(r.triggerKind)) continue;
        if (r.status === "failed") {
          streak += 1;
        } else {
          break;
        }
      }
      return streak;
    };

    if (options?.summary) {
      const totalRow = this.ctx.db
        .select({ total: count() })
        .from(runs)
        .where(and(eq(runs.taskId, taskId), isNull(runs.supersededByRewindId)))
        .get();
      const totalRuns = totalRow?.total ?? 0;

      const activeRunRows = this.ctx.db
        .select()
        .from(runs)
        .where(
          and(
            eq(runs.taskId, taskId),
            isNull(runs.supersededByRewindId),
            inArray(runs.status, [
              "queued",
              "running",
              "starting",
              "waiting_decision",
              "waiting_children",
              "waiting_node",
            ]),
          ),
        )
        .orderBy(asc(runs.createdAt), asc(runs.id))
        .all();

      const latestRunRow = this.ctx.db
        .select()
        .from(runs)
        .where(and(eq(runs.taskId, taskId), isNull(runs.supersededByRewindId)))
        .orderBy(desc(runs.createdAt), desc(runs.id))
        .limit(1)
        .get();

      const selectedById = new Map<string, typeof runs.$inferSelect>();
      for (const r of activeRunRows) selectedById.set(r.id, r);
      if (latestRunRow) selectedById.set(latestRunRow.id, latestRunRow);
      const selectedSummaryRows = [...selectedById.values()].sort(
        (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
      );

      const recentTopRows = this.ctx.db
        .select({
          parentRunId: runs.parentRunId,
          triggerKind: runs.triggerKind,
          status: runs.status,
        })
        .from(runs)
        .where(
          and(eq(runs.taskId, taskId), isNull(runs.supersededByRewindId), isNull(runs.parentRunId)),
        )
        .orderBy(desc(runs.createdAt), desc(runs.id))
        .limit(50)
        .all();
      const consecutiveFailures = countConsecutiveFailures(recentTopRows);

      const summaryAttMap = this.services.attachments.getAttachmentsByRunIds(
        selectedSummaryRows.map((r) => r.id),
      );
      const summaryRuns = selectedSummaryRows.map((r) =>
        this.services.runs.mapRunRow(r, false, summaryAttMap.get(r.id) ?? []),
      );

      // Include only pending actionable reviews and ready counsels in summary mode so global
      // attention triage stays accurate without hydrating historical review/counsel payloads.
      const pendingReviews = this.services.reviews
        .listReviews(taskId)
        .filter(
          (r) =>
            r.outcome === "pending" &&
            r.verdict !== null &&
            r.verdict !== "clean" &&
            Boolean(r.findings?.trim()),
        );
      const readyCounsels = this.services.counsel
        .listCounsels(taskId)
        .filter(
          (c) =>
            c.outcome === "pending" &&
            c.answers.length > 0 &&
            c.answers.some((a) => a.answer !== null) &&
            c.answers.every(
              (a) => a.answer !== null || a.status === "failed" || a.status === "cancelled",
            ),
        );

      const queuedMessages = this.services.runQueue.listQueuedMessages(taskId);
      return {
        ...this.mapTaskRow(row),
        mounts,
        portLeases: leases,
        runs: summaryRuns,
        decisions: taskDecisions.filter((d) => d.status === "pending"),
        pendingPermissions,
        pendingElicitations,
        artifacts: [],
        rewinds: [],
        reviews: pendingReviews,
        counsels: readyCounsels,
        queuedMessages,
        consecutiveFailures,
        totalRuns,
        hasMoreRuns: totalRuns > summaryRuns.length,
      };
    }

    const activeRewinds = this.services.rewind.listActiveTaskRewinds(taskId);
    const limit =
      options?.runLimit && options.runLimit > 0 ? Math.floor(options.runLimit) : undefined;
    const requestedTargetRunId = options?.targetRunId?.trim();
    const needRunIndex = Boolean(options?.includeRunIndex || limit !== undefined);

    let totalRuns: number;
    let consecutiveFailures: number;
    let selectedRunRows: Array<typeof runs.$inferSelect>;
    let runIndexSourceRows: Array<typeof runs.$inferSelect> | null = null;

    if (limit !== undefined && !needRunIndex && !requestedTargetRunId) {
      // Fast SQL-pushed window when no full run index or deep-link chain walk is needed.
      const totalRow = this.ctx.db
        .select({ total: count() })
        .from(runs)
        .where(and(eq(runs.taskId, taskId), isNull(runs.supersededByRewindId)))
        .get();
      totalRuns = totalRow?.total ?? 0;
      const latestDesc = this.ctx.db
        .select()
        .from(runs)
        .where(and(eq(runs.taskId, taskId), isNull(runs.supersededByRewindId)))
        .orderBy(desc(runs.createdAt), desc(runs.id))
        .limit(limit)
        .all();
      consecutiveFailures = countConsecutiveFailures(latestDesc);
      selectedRunRows = latestDesc.reverse();
    } else {
      // `runs` rows are compact because transcripts live in the cold `run_transcripts` table.
      const allRunRows = this.ctx.db
        .select()
        .from(runs)
        .where(and(eq(runs.taskId, taskId), isNull(runs.supersededByRewindId)))
        .orderBy(asc(runs.createdAt), asc(runs.id))
        .all();
      totalRuns = allRunRows.length;
      let streak = 0;
      for (let i = allRunRows.length - 1; i >= 0; i -= 1) {
        const r = allRunRows[i];
        if (!r || r.parentRunId || isSideRunTrigger(r.triggerKind)) continue;
        if (r.status === "failed") {
          streak += 1;
        } else {
          break;
        }
      }
      consecutiveFailures = streak;

      let startIdx = limit && totalRuns > limit ? totalRuns - limit : 0;
      if (requestedTargetRunId && startIdx > 0) {
        const idxById = new Map<string, number>();
        const rowById = new Map<string, (typeof allRunRows)[number]>();
        for (let i = 0; i < allRunRows.length; i += 1) {
          const r = allRunRows[i];
          if (!r) continue;
          idxById.set(r.id, i);
          rowById.set(r.id, r);
        }
        if (idxById.has(requestedTargetRunId)) {
          // Walk up parent and retry links so the deep-linked run's full timeline chain is included.
          let cursorId: string | null = requestedTargetRunId;
          const visited = new Set<string>();
          while (cursorId && !visited.has(cursorId)) {
            visited.add(cursorId);
            const idx = idxById.get(cursorId);
            if (idx !== undefined && idx < startIdx) {
              startIdx = idx;
            }
            const current = rowById.get(cursorId);
            cursorId = current?.parentRunId ?? current?.retriedFromRunId ?? null;
          }
        }
      }
      selectedRunRows = startIdx > 0 ? allRunRows.slice(startIdx) : allRunRows;
      if (needRunIndex) {
        runIndexSourceRows = allRunRows;
      }
    }

    const selectedAttMap = this.services.attachments.getAttachmentsByRunIds(
      selectedRunRows.map((r) => r.id),
    );
    // Batch-load transcripts ONLY for the returned run window (plus index rows missing `summary`).
    const runsNeedingTranscript = runIndexSourceRows
      ? [
          ...selectedRunRows,
          ...runIndexSourceRows.filter(
            (r) => !r.summary && !selectedRunRows.some((s) => s.id === r.id),
          ),
        ]
      : selectedRunRows;
    const transcriptMap = this.ctx.getRunTranscriptJsonMap(runsNeedingTranscript);

    const taskRuns = selectedRunRows.map((r) =>
      this.services.runs.mapRunRow(
        r,
        true,
        selectedAttMap.get(r.id) ?? [],
        transcriptMap.get(r.id) ?? null,
        options?.compactTools ? { compactTools: true } : undefined,
      ),
    );
    const hasMoreRuns = totalRuns > selectedRunRows.length;
    const taskArtifacts = this.listArtifacts(taskId);

    const decisionRunIds = new Set(taskDecisions.map((d) => d.runId));
    const runIndex = runIndexSourceRows
      ? runIndexSourceRows.map((r) =>
          this.services.runs.mapRunIndexRow(
            r,
            decisionRunIds.has(r.id),
            r.summary ? null : (transcriptMap.get(r.id) ?? null),
          ),
        )
      : undefined;

    return {
      ...this.mapTaskRow(row),
      mounts,
      portLeases: leases,
      runs: taskRuns,
      decisions: taskDecisions,
      pendingPermissions,
      pendingElicitations,
      artifacts: taskArtifacts,
      rewinds: activeRewinds,
      reviews: this.services.reviews.listReviews(taskId),
      counsels: this.services.counsel.listCounsels(taskId),
      queuedMessages: this.services.runQueue.listQueuedMessages(taskId),
      consecutiveFailures,
      totalRuns,
      hasMoreRuns,
      ...(runIndex ? { runIndex } : {}),
    };
  }

  listTasks(status?: TaskStatus, options?: { summary?: boolean }): TaskDetail[] {
    const rows = status
      ? this.ctx.db
          .select()
          .from(tasks)
          .where(eq(tasks.status, status))
          .orderBy(desc(tasks.updatedAt))
          .all()
      : this.ctx.db.select().from(tasks).orderBy(desc(tasks.updatedAt)).all();

    return rows.map((r) => this.getTask(r.id, options?.summary ? { summary: true } : undefined));
  }

  getInbox(): {
    needsAttention: TaskDetail[];
    needsDecision: TaskDetail[];
    failed: TaskDetail[];
    active: TaskDetail[];
  } {
    const all = this.listTasks(undefined, { summary: true });
    const needsAttention = sortTasksByAttention(all.filter((t) => taskNeedsAttention(t)));
    return {
      needsAttention,
      needsDecision: all.filter((t) => t.status === "needs_decision"),
      failed: all.filter((t) => t.status === "failed"),
      active: all.filter((t) => t.status === "active" && !taskNeedsAttention(t)),
    };
  }

  async mountTaskRepoDetailed(
    taskId: string,
    input: MountTaskRepoInput,
    refs: {
      runId?: string | null;
      preferredMountMode?: MountMode;
      existingBranchName?: string;
      skipTitleRefinement?: boolean;
      mountedAt?: number;
    } = {},
  ): Promise<MountTaskRepoDetailedResult> {
    // Phase 1 (short task lock): validate task state, resolve repo/node, and lease port slot.
    // Releasing the task lock before `executor.mountRepo` allows multiple large repositories on
    // the same task to fetch and check out worktrees concurrently without blocking each other.
    const prepared = await this.ctx.withTaskLock(taskId, async () => {
      const task = this.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
      if (!task) {
        throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
      }
      if (task.status === "completed" || task.status === "killed") {
        throw new VaelError("CONFLICT", `Cannot mount repo on closed task '${taskId}'`);
      }

      let repo: RepoWithLocations;
      const byIdOrSlug =
        this.ctx.db.select().from(repos).where(eq(repos.id, input.repoRef)).get() ??
        this.ctx.db.select().from(repos).where(eq(repos.slug, input.repoRef)).get() ??
        this.ctx.db
          .select()
          .from(repos)
          .where(eq(repos.remoteUrl, normalizeRemoteUrl(input.repoRef) ?? ""))
          .get();

      const isRemoteUrlRef = /^(https?:\/\/|git@|ssh:\/\/|git:\/\/|file:\/\/)/i.test(input.repoRef);
      const isLocalPathRef =
        path.isAbsolute(input.repoRef) ||
        input.repoRef.startsWith("~/") ||
        /^[A-Za-z]:[\\/]/.test(input.repoRef);

      if (byIdOrSlug) {
        repo = this.services.repos.getRepo(byIdOrSlug.id);
      } else if (isRemoteUrlRef) {
        repo = this.services.repos.registerRepo({
          remoteUrl: input.repoRef,
          nodeId: input.nodeId ?? task.preferredNodeId ?? undefined,
        });
      } else if (isLocalPathRef) {
        repo = await this.services.repos.registerLocalOrRemoteRepo({
          localPath: input.repoRef,
          nodeId: input.nodeId ?? task.preferredNodeId ?? undefined,
        });
      } else {
        throw new VaelError("NOT_FOUND", `Repo '${input.repoRef}' not found in registry`);
      }

      const localLocations = repo.locations.filter(
        (l) => l.sourceMode === "local" && l.localPath && this.ctx.executors.has(l.nodeId),
      );
      const preferredLocalLoc = task.preferredNodeId
        ? localLocations.find((l) => l.nodeId === task.preferredNodeId)
        : undefined;
      const preferredCanUseBarePool = Boolean(
        task.preferredNodeId && this.ctx.executors.has(task.preferredNodeId) && repo.remoteUrl,
      );
      const inferredNodeId =
        preferredLocalLoc?.nodeId ??
        (preferredCanUseBarePool ? task.preferredNodeId : undefined) ??
        localLocations[0]?.nodeId ??
        task.preferredNodeId;
      const targetNodeId = this.services.nodes.resolveTargetNodeId(input.nodeId ?? inferredNodeId);
      const executor = this.services.nodes.getOnlineExecutor(targetNodeId);

      const nodeLoc = repo.locations.find((l) => l.nodeId === targetNodeId);
      const sourceMode: "local" | "bare_pool" =
        nodeLoc?.sourceMode === "local" && nodeLoc.localPath ? "local" : "bare_pool";
      const mountSlug = slugify(input.mountSlug ?? repo.slug);

      const now = Date.now();
      let lease!: PortLease;
      this.ctx.uow.run(() => {
        lease = this.ensurePortLeaseInTx(targetNodeId, taskId, now);
      });

      const settings = this.services.agents.getSettings();
      const shouldFetchRemote = input.fetchRemote ?? settings.fetchRemoteOnMount;
      const requestedMode = input.mountMode;
      const preferredMode: MountMode =
        requestedMode ?? refs.preferredMountMode ?? settings.defaultMountMode;

      return {
        specMd: task.specMd,
        repo,
        targetNodeId,
        executor,
        nodeLoc,
        sourceMode,
        mountSlug,
        lease,
        settings,
        shouldFetchRemote,
        requestedMode,
        preferredMode,
      };
    });

    const {
      specMd,
      repo,
      targetNodeId,
      executor,
      nodeLoc,
      sourceMode,
      mountSlug,
      lease,
      settings,
      shouldFetchRemote,
      requestedMode,
      preferredMode,
    } = prepared;

    // Phase 2 (outside task lock): perform git fetch / worktree checkout on the target node,
    // then re-acquire the short task lock for atomic DB commit + event broadcast.
    const executeMount = async (): Promise<MountTaskRepoDetailedResult> => {
      let effectiveMountMode: MountMode = preferredMode;
      let mountModeFallbackReason: string | undefined;

      if (preferredMode === "direct") {
        const supportsDirect = this.services.nodes.hasNodeCapability(
          targetNodeId,
          "mounts.direct.v1",
        );
        const hasLocalCheckout = sourceMode === "local" && Boolean(nodeLoc?.localPath);
        const hasExplicitBaseRef = Boolean(input.baseRef?.trim());

        const conflictingDirect = this.ctx.db
          .select({
            taskId: taskRepos.taskId,
            mountSlug: taskRepos.mountSlug,
            taskTitle: tasks.title,
          })
          .from(taskRepos)
          .innerJoin(tasks, eq(taskRepos.taskId, tasks.id))
          .where(
            and(
              eq(taskRepos.nodeId, targetNodeId),
              eq(taskRepos.repoId, repo.id),
              eq(taskRepos.status, "mounted"),
              eq(taskRepos.mountMode, "direct"),
              inArray(tasks.status, ACTIVE_TASK_STATUSES),
            ),
          )
          .all()
          .find((row) => row.taskId !== taskId || row.mountSlug !== mountSlug);

        if (!supportsDirect) {
          if (requestedMode === "direct") {
            throw new VaelError(
              "CAPABILITY_UNSUPPORTED",
              `Node '${targetNodeId}' does not support direct local directory mounts. Upgrade the node or mount as a worktree.`,
            );
          }
          effectiveMountMode = "worktree";
          mountModeFallbackReason = "node_unsupported";
        } else if (!hasLocalCheckout) {
          if (requestedMode === "direct") {
            throw new VaelError(
              "VALIDATION_ERROR",
              `Repository '${repo.slug}' has no local checkout on node '${targetNodeId}'. Mount as a worktree instead.`,
            );
          }
          effectiveMountMode = "worktree";
          mountModeFallbackReason = "no_local_checkout";
        } else if (hasExplicitBaseRef) {
          if (requestedMode === "direct") {
            throw new VaelError(
              "VALIDATION_ERROR",
              `Cannot specify baseRef '${input.baseRef?.trim()}' with local directory mount mode. Omit baseRef or mount as a worktree.`,
            );
          }
          effectiveMountMode = "worktree";
          mountModeFallbackReason = "custom_base_ref";
        } else if (conflictingDirect) {
          if (requestedMode === "direct") {
            throw new VaelError(
              "CONFLICT",
              `Repository '${repo.slug}' is already mounted in local mode by active task '${conflictingDirect.taskTitle}' (${conflictingDirect.taskId}). Mount as a worktree instead.`,
              {
                conflictingTaskId: conflictingDirect.taskId,
                conflictingTaskTitle: conflictingDirect.taskTitle,
              },
            );
          }
          effectiveMountMode = "worktree";
          mountModeFallbackReason = "local_mount_in_use";
        }
      }

      const mountResult = await executor.mountRepo({
        taskId,
        specMd,
        repoId: repo.id,
        repoSlug: repo.slug,
        mountSlug,
        mountMode: effectiveMountMode,
        sourceMode,
        localPath: nodeLoc?.localPath ?? null,
        barePath: nodeLoc?.barePath ?? null,
        remoteUrl: repo.remoteUrl,
        defaultBranch: repo.defaultBranch,
        baseRef: effectiveMountMode === "direct" ? undefined : input.baseRef,
        existingBranchName: effectiveMountMode === "direct" ? undefined : refs.existingBranchName,
        baseStrategy: settings.defaultBaseStrategy,
        envCopyPatterns: repo.envCopyPatterns,
        fetchRemote: shouldFetchRemote,
        portSlot: {
          slotId: lease.slotId,
          portBase: lease.portBase,
          portEnd: lease.portEnd,
        },
      });

      const resolvedMountMode: MountMode =
        mountResult.mountMode === "direct" ? "direct" : "worktree";

      // Phase 3 (short task lock): verify task remained open during IO, then commit atomically.
      return this.ctx.withTaskLock(taskId, async () => {
        const freshTask = this.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
        if (!freshTask || freshTask.status === "completed" || freshTask.status === "killed") {
          const sourceGitDir =
            sourceMode === "local" && nodeLoc?.localPath
              ? nodeLoc.localPath
              : (mountResult.barePath ?? nodeLoc?.barePath ?? mountResult.worktreePath);
          await executor
            .unmountRepo({
              taskId,
              repoId: repo.id,
              sourceGitDir,
              worktreePath: mountResult.worktreePath,
              mountMode: resolvedMountMode,
              branchName: mountResult.branchName,
              deleteBranch: resolvedMountMode === "worktree",
            })
            .catch(() => {});
          throw new VaelError("CONFLICT", `Cannot mount repo on closed task '${taskId}'`);
        }

        let mountId = createPrefixedId("mnt");
        // Reuse the HEAD SHA already captured by `mountRepo` instead of triggering a redundant
        // full-tree `git status` scan inside the task lock right after checkout.
        const initialHeadSha: string | null = mountResult.headSha ?? null;
        const mountedAt = refs.mountedAt ?? Date.now();

        this.ctx.uow.run(() => {
          if (mountResult.barePath) {
            const existingNodeRepo = this.ctx.db
              .select()
              .from(nodeRepos)
              .where(and(eq(nodeRepos.nodeId, targetNodeId), eq(nodeRepos.repoId, repo.id)))
              .get();
            if (existingNodeRepo) {
              this.ctx.db
                .update(nodeRepos)
                .set({ barePath: mountResult.barePath })
                .where(eq(nodeRepos.id, existingNodeRepo.id))
                .run();
            } else {
              this.ctx.db
                .insert(nodeRepos)
                .values({
                  id: createPrefixedId("nrepo"),
                  nodeId: targetNodeId,
                  repoId: repo.id,
                  sourceMode: "bare_pool",
                  localPath: null,
                  barePath: mountResult.barePath,
                  lastIndexedAt: mountedAt,
                })
                .run();
            }
          }

          const existingUnmounted = this.ctx.db
            .select({ id: taskRepos.id, repoId: taskRepos.repoId })
            .from(taskRepos)
            .where(
              and(
                eq(taskRepos.taskId, taskId),
                eq(taskRepos.nodeId, targetNodeId),
                eq(taskRepos.mountSlug, mountSlug),
                eq(taskRepos.status, "unmounted"),
              ),
            )
            .get();

          if (existingUnmounted && existingUnmounted.repoId === repo.id) {
            // Re-activate the existing row in place so historical reviews referencing mountId stay intact.
            mountId = existingUnmounted.id;
            this.ctx.db
              .update(taskRepos)
              .set({
                worktreePath: mountResult.worktreePath,
                branchName: mountResult.branchName,
                baseRef: mountResult.baseRef,
                mountMode: resolvedMountMode,
                status: "mounted",
                discoveredInstructionsJson: JSON.stringify(
                  mountResult.discoveredInstructions ?? [],
                ),
                discoveredSkillsJson: JSON.stringify(mountResult.discoveredSkills ?? []),
                lastHeadSha: initialHeadSha,
                mountedAt,
                unmountedAt: null,
                pendingReviewRunId: null,
              })
              .where(eq(taskRepos.id, mountId))
              .run();
          } else {
            if (existingUnmounted) {
              this.ctx.db.delete(taskRepos).where(eq(taskRepos.id, existingUnmounted.id)).run();
            }

            this.ctx.db
              .insert(taskRepos)
              .values({
                id: mountId,
                taskId,
                nodeId: targetNodeId,
                repoId: repo.id,
                mountSlug,
                worktreePath: mountResult.worktreePath,
                branchName: mountResult.branchName,
                baseRef: mountResult.baseRef,
                mountMode: resolvedMountMode,
                status: "mounted",
                discoveredInstructionsJson: JSON.stringify(
                  mountResult.discoveredInstructions ?? [],
                ),
                discoveredSkillsJson: JSON.stringify(mountResult.discoveredSkills ?? []),
                lastHeadSha: initialHeadSha,
                mountedAt,
                unmountedAt: null,
              })
              .run();
          }

          this.ctx.db.update(tasks).set({ updatedAt: mountedAt }).where(eq(tasks.id, taskId)).run();

          this.ctx.insertEventInTx({
            taskId,
            runId: refs.runId ?? null,
            nodeId: targetNodeId,
            type: "task.repo.mounted",
            payload: {
              mountId,
              repoId: repo.id,
              mountSlug,
              worktreePath: mountResult.worktreePath,
              branchName: mountResult.branchName,
              baseRef: mountResult.baseRef,
              mountMode: resolvedMountMode,
              ...(mountModeFallbackReason ? { mountModeFallbackReason } : {}),
              sourceMode,
              discoveredInstructions: mountResult.discoveredInstructions,
              discoveredSkills: mountResult.discoveredSkills.map((s) => s.namespacedName),
            },
            now: mountedAt,
          });
        });

        const row = this.ctx.db.select().from(taskRepos).where(eq(taskRepos.id, mountId)).get();
        if (!row) {
          throw new VaelError("INTERNAL_ERROR", `Failed to load newly inserted mount '${mountId}'`);
        }
        if (!refs.skipTitleRefinement) {
          this.services.titles.scheduleRefinementCheck(taskId, "repo_mounted");
        }
        return {
          mount: this.mapTaskRepoRow(row),
          discoveredInstructions: mountResult.discoveredInstructions,
          discoveredSkills: mountResult.discoveredSkills,
          ...(mountModeFallbackReason ? { mountModeFallbackReason } : {}),
        };
      });
    };

    return preferredMode === "direct"
      ? this.directMountLock.withLock(`${targetNodeId}:${repo.id}`, executeMount)
      : executeMount();
  }

  private resolveTaskFileNodeIds(
    taskId: string,
    pathHint: string,
    explicitNodeId?: string,
  ): string[] {
    if (explicitNodeId) return [explicitNodeId];

    const task = this.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!task) {
      throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
    }

    const activeMounts = this.ctx.db
      .select()
      .from(taskRepos)
      .where(and(eq(taskRepos.taskId, taskId), eq(taskRepos.status, "mounted")))
      .all();

    const ordered: string[] = [];
    const pushUnique = (id: string | null | undefined) => {
      if (id && !ordered.includes(id)) ordered.push(id);
    };

    const normalizedHint = pathHint.trim().replace(/\\/g, "/").replace(/^\.\//, "");
    const repoPrefixMatch = /^repos\/([^/]+)(?:\/|$)/.exec(normalizedHint);
    if (repoPrefixMatch?.[1]) {
      const matchedMount = activeMounts.find((m) => m.mountSlug === repoPrefixMatch[1]);
      if (matchedMount) pushUnique(matchedMount.nodeId);
    }

    pushUnique(task.preferredNodeId);
    for (const m of activeMounts) {
      pushUnique(m.nodeId);
    }
    pushUnique(this.services.nodes.resolveTargetNodeId(undefined));
    return ordered;
  }

  async listTaskFiles(taskId: string, input: ListTaskFilesInput): Promise<NodeListTaskFilesResult> {
    const candidateNodes = this.resolveTaskFileNodeIds(
      taskId,
      input.relativeDir ?? "",
      input.nodeId,
    );
    const targetNodeId =
      candidateNodes.find((id) => this.ctx.executors.has(id)) ?? candidateNodes[0];
    if (!targetNodeId) {
      throw new VaelError(
        "NODE_OFFLINE",
        `No online execution node available for task '${taskId}'`,
      );
    }
    const executor = this.services.nodes.getOnlineExecutor(targetNodeId);
    if (!executor.listTaskFiles) {
      throw new VaelError(
        "VALIDATION_ERROR",
        `Node '${targetNodeId}' does not support task file browsing`,
      );
    }
    return executor.listTaskFiles({
      taskId,
      relativeDir: input.relativeDir ?? "",
      showHidden: Boolean(input.showHidden),
    });
  }

  async readTaskFile(taskId: string, input: ReadTaskFileInput): Promise<NodeReadTaskFileResult> {
    const candidateNodes = this.resolveTaskFileNodeIds(taskId, input.filePath, input.nodeId);
    let lastNotFoundErr: unknown = null;

    for (const nodeId of candidateNodes) {
      const executor = this.ctx.executors.get(nodeId);
      if (!executor?.readTaskFile) continue;
      try {
        return await executor.readTaskFile({
          taskId,
          filePath: input.filePath,
          maxBytes: input.maxBytes,
        });
      } catch (err) {
        if (err instanceof VaelError && err.code === "NOT_FOUND") {
          lastNotFoundErr = err;
          continue;
        }
        throw err;
      }
    }

    if (lastNotFoundErr) {
      throw lastNotFoundErr;
    }
    throw new VaelError("NOT_FOUND", `File not found in task workspace: '${input.filePath}'`);
  }

  async readTaskFileRaw(
    taskId: string,
    input: { filePath: string; nodeId?: string; maxBytes?: number; ifNoneMatch?: string },
  ): Promise<NodeReadTaskFileRawResult> {
    const candidateNodes = this.resolveTaskFileNodeIds(taskId, input.filePath, input.nodeId);
    let lastNotFoundErr: unknown = null;

    for (const nodeId of candidateNodes) {
      const executor = this.ctx.executors.get(nodeId);
      if (!executor) continue;
      if (executor.readTaskFileRaw) {
        try {
          return await executor.readTaskFileRaw({
            taskId,
            filePath: input.filePath,
            maxBytes: input.maxBytes,
            ifNoneMatch: input.ifNoneMatch,
          });
        } catch (err) {
          if (err instanceof VaelError && err.code === "NOT_FOUND") {
            lastNotFoundErr = err;
            continue;
          }
          // Graceful fallback when talking to an older remote node without `node.readTaskFileRaw`
          const msg = err instanceof Error ? err.message : String(err);
          const isUnsupportedMethod =
            /method not found|unknown method|not supported/i.test(msg) &&
            Boolean(executor.readTaskFile);
          if (!isUnsupportedMethod) {
            throw err;
          }
        }
      }

      if (!executor.readTaskFile) continue;
      try {
        const legacy = await executor.readTaskFile({
          taskId,
          filePath: input.filePath,
        });
        if (legacy.kind === "image" && legacy.content) {
          const commaIdx = legacy.content.indexOf(",");
          const base64Body = commaIdx !== -1 ? legacy.content.slice(commaIdx + 1) : legacy.content;
          return {
            taskId: legacy.taskId,
            displayPath: legacy.displayPath,
            absolutePath: legacy.absolutePath,
            mountSlug: legacy.mountSlug,
            repoRelativePath: legacy.repoRelativePath,
            mimeType: legacy.mimeType,
            sizeBytes: legacy.sizeBytes,
            etag: `W/"legacy-${legacy.sizeBytes.toString(16)}"`,
            notModified: false,
            localFilePath: null,
            contentBase64: base64Body,
          };
        }
        if (legacy.kind === "text" && legacy.content !== null) {
          return {
            taskId: legacy.taskId,
            displayPath: legacy.displayPath,
            absolutePath: legacy.absolutePath,
            mountSlug: legacy.mountSlug,
            repoRelativePath: legacy.repoRelativePath,
            mimeType: legacy.mimeType,
            sizeBytes: legacy.sizeBytes,
            etag: `W/"legacy-${legacy.sizeBytes.toString(16)}"`,
            notModified: false,
            localFilePath: null,
            contentBase64: Buffer.from(legacy.content, "utf8").toString("base64"),
          };
        }
        throw new VaelError(
          "VALIDATION_ERROR",
          `File '${legacy.displayPath}' exceeds legacy node preview limit (${legacy.mimeType}).`,
        );
      } catch (err) {
        if (err instanceof VaelError && err.code === "NOT_FOUND") {
          lastNotFoundErr = err;
          continue;
        }
        throw err;
      }
    }

    if (lastNotFoundErr) {
      throw lastNotFoundErr;
    }
    throw new VaelError("NOT_FOUND", `File not found in task workspace: '${input.filePath}'`);
  }

  async openTaskTerminal(
    taskId: string,
    input: CreateTerminalInput,
  ): Promise<TerminalSessionRecord> {
    const task = this.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!task) {
      throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
    }
    const cwdScope = input.cwdScope || ".";
    const candidateNodes = this.resolveTaskFileNodeIds(taskId, cwdScope, input.nodeId);
    const targetNodeId =
      candidateNodes.find((id) => this.ctx.executors.has(id)) ?? candidateNodes[0];
    if (!targetNodeId) {
      throw new VaelError(
        "NODE_OFFLINE",
        `No online execution node available for task '${taskId}'`,
      );
    }
    const executor = this.services.nodes.getOnlineExecutor(targetNodeId);
    this.services.nodes.assertNodeCapability(
      targetNodeId,
      "terminal.pty.v1",
      "interactive terminals",
    );
    if (!executor.openTerminal) {
      throw new VaelError(
        "CAPABILITY_UNSUPPORTED",
        `Node '${targetNodeId}' does not support interactive terminals`,
      );
    }

    const lease = this.ctx.uow.run(() =>
      this.ensurePortLeaseInTx(targetNodeId, taskId, Date.now()),
    );
    await executor.ensureTaskWorkspace({
      taskId,
      specMd: task.specMd,
      portSlot: {
        slotId: lease.slotId,
        portBase: lease.portBase,
        portEnd: lease.portEnd,
      },
    });

    const sessionId = createPrefixedId("term");
    const session = await executor.openTerminal({
      sessionId,
      taskId,
      cwdScope,
      title: input.title,
      cols: input.cols,
      rows: input.rows,
    });
    this.terminalSessionRoutes.set(session.id, { taskId, nodeId: targetNodeId });
    return session;
  }

  async listTaskTerminals(taskId: string): Promise<TerminalSessionRecord[]> {
    const task = this.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!task) {
      throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
    }
    const results: TerminalSessionRecord[] = [];
    for (const [nodeId, executor] of this.ctx.executors.entries()) {
      if (!executor.listTerminals) continue;
      try {
        const list = await executor.listTerminals(taskId);
        for (const item of list) {
          this.terminalSessionRoutes.set(item.id, { taskId, nodeId });
          results.push(item);
        }
      } catch {
        // Skip transiently unreachable remote nodes
      }
    }
    results.sort((a, b) => a.createdAt - b.createdAt);
    return results;
  }

  async resolveTerminalExecutor(
    taskId: string,
    sessionId: string,
  ): Promise<{ nodeId: string; executor: NodeExecutor }> {
    const cached = this.terminalSessionRoutes.get(sessionId);
    if (cached) {
      if (cached.taskId !== taskId) {
        throw new VaelError(
          "FORBIDDEN",
          `Terminal '${sessionId}' does not belong to task '${taskId}'`,
        );
      }
      const executor = this.ctx.executors.get(cached.nodeId);
      if (executor) {
        return { nodeId: cached.nodeId, executor };
      }
    }

    // Rediscover across online executors (handles hub restarts where vael-node kept PTYs alive)
    const discovered = await this.listTaskTerminals(taskId);
    const match = discovered.find((s) => s.id === sessionId);
    if (match) {
      const executor = this.ctx.executors.get(match.nodeId);
      if (executor) {
        return { nodeId: match.nodeId, executor };
      }
    }

    throw new VaelError(
      "NOT_FOUND",
      `Terminal session '${sessionId}' not found for task '${taskId}'`,
    );
  }

  async attachTaskTerminal(
    taskId: string,
    sessionId: string,
  ): Promise<{ attach: NodeTerminalAttachResult; executor: NodeExecutor }> {
    const { nodeId, executor } = await this.resolveTerminalExecutor(taskId, sessionId);
    if (!executor.attachTerminal) {
      throw new VaelError(
        "VALIDATION_ERROR",
        `Node '${nodeId}' does not support interactive terminals`,
      );
    }
    const attach = await executor.attachTerminal(sessionId);
    return { attach, executor };
  }

  async closeTaskTerminal(taskId: string, sessionId: string): Promise<void> {
    try {
      const { executor } = await this.resolveTerminalExecutor(taskId, sessionId);
      await executor.closeTerminal?.(sessionId);
    } catch (err) {
      if (!(err instanceof VaelError && err.code === "NOT_FOUND")) {
        throw err;
      }
    } finally {
      this.terminalSessionRoutes.delete(sessionId);
    }
  }

  async mountTaskRepo(taskId: string, input: MountTaskRepoInput): Promise<TaskRepoRecord> {
    const detailed = await this.mountTaskRepoDetailed(taskId, input);
    return detailed.mount;
  }

  async listRepoRefs(
    repoRef: string,
    options: { nodeId?: string; fetchRemote?: boolean; excludeTaskId?: string } = {},
  ): Promise<RepoRefsResult> {
    const repoRow =
      this.ctx.db.select().from(repos).where(eq(repos.id, repoRef)).get() ??
      this.ctx.db.select().from(repos).where(eq(repos.slug, repoRef)).get();
    if (!repoRow) {
      throw new VaelError("NOT_FOUND", `Repo '${repoRef}' not found in registry`);
    }
    const repo = this.services.repos.getRepo(repoRow.id);
    const localLoc = repo.locations.find(
      (l) => l.sourceMode === "local" && l.localPath && this.ctx.executors.has(l.nodeId),
    );
    const targetNodeId = this.services.nodes.resolveTargetNodeId(
      options.nodeId ?? localLoc?.nodeId,
    );
    const executor = this.services.nodes.getOnlineExecutor(targetNodeId);
    if (!executor.listRepoRefs) {
      throw new VaelError(
        "VALIDATION_ERROR",
        `Node '${targetNodeId}' does not support listing Git refs`,
      );
    }

    const nodeLoc = repo.locations.find((l) => l.nodeId === targetNodeId);
    const sourceMode = nodeLoc?.sourceMode === "local" && nodeLoc.localPath ? "local" : "bare_pool";

    const result = await executor.listRepoRefs({
      repoId: repo.id,
      repoSlug: repo.slug,
      sourceMode,
      localPath: nodeLoc?.localPath ?? null,
      barePath: nodeLoc?.barePath ?? null,
      remoteUrl: repo.remoteUrl,
      defaultBranch: repo.defaultBranch,
      fetchRemote: Boolean(options.fetchRemote),
    });

    // Enrich with active Vael task worktree branches for this repo so users and agents
    // can branch directly off another live task by readable title rather than raw branch IDs.
    const activeTaskMountRows = this.ctx.db
      .select({
        mount: taskRepos,
        taskTitle: tasks.title,
        taskStatus: tasks.status,
      })
      .from(taskRepos)
      .innerJoin(tasks, eq(taskRepos.taskId, tasks.id))
      .where(and(eq(taskRepos.repoId, repo.id), eq(taskRepos.status, "mounted")))
      .all()
      .filter(
        (row) =>
          row.taskStatus !== "completed" &&
          row.taskStatus !== "killed" &&
          row.mount.mountMode !== "direct" &&
          Boolean(row.mount.branchName) &&
          row.mount.taskId !== options.excludeTaskId,
      );

    const rawByRef = new Map<string, RepoRefEntry>();
    for (const r of result.refs) {
      rawByRef.set(r.ref, r);
    }

    const activeBranchNames = new Set<string>();
    const activeEntries: RepoRefEntry[] = await Promise.all(
      activeTaskMountRows.map(async (row) => {
        activeBranchNames.add(row.mount.branchName);
        const existing = rawByRef.get(row.mount.branchName);
        let dirtyFilesCount = 0;
        let headSha = existing?.sha ?? null;

        const mountExecutor = this.ctx.executors.get(row.mount.nodeId);
        if (mountExecutor?.getMountGitStatus) {
          try {
            const st = await mountExecutor.getMountGitStatus({
              mountId: row.mount.id,
              mountSlug: row.mount.mountSlug,
              nodeId: row.mount.nodeId,
              worktreePath: row.mount.worktreePath,
              branchName: row.mount.branchName,
              baseRef: row.mount.baseRef,
            });
            dirtyFilesCount = st.dirtyFilesCount;
            if (st.headSha) headSha = st.headSha;
          } catch {
            // Ignore transient status failures on individual task worktrees
          }
        }

        return {
          ref: row.mount.branchName,
          name: row.mount.branchName,
          kind: "active_task" as const,
          sha: headSha,
          subject: existing?.subject ?? null,
          committedAt: existing?.committedAt ?? row.mount.mountedAt,
          isDefault: false,
          isCurrentLocalHead: false,
          dirty: dirtyFilesCount > 0,
          dirtyFilesCount,
          taskId: row.mount.taskId,
          taskTitle: row.taskTitle,
          taskBaseRef: row.mount.baseRef,
        };
      }),
    );

    activeEntries.sort((a, b) => (b.committedAt ?? 0) - (a.committedAt ?? 0));

    const remainingRefs = result.refs.filter((r) => !activeBranchNames.has(r.ref));
    return {
      ...result,
      refs: [...activeEntries, ...remainingRefs],
    };
  }

  async retargetTaskMount(
    taskId: string,
    mountSlug: string,
    input: RetargetTaskMountInput,
  ): Promise<{ mount: TaskRepoRecord; result: NodeRetargetMountResult }> {
    return this.ctx.withTaskLock(taskId, async () => {
      const task = this.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
      if (!task) {
        throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
      }
      if (task.status === "completed" || task.status === "killed") {
        throw new VaelError("CONFLICT", `Cannot switch base branch on closed task '${taskId}'`);
      }

      const mount = this.ctx.db
        .select()
        .from(taskRepos)
        .where(
          and(
            eq(taskRepos.taskId, taskId),
            input.mountId ? eq(taskRepos.id, input.mountId) : eq(taskRepos.mountSlug, mountSlug),
            input.nodeId ? eq(taskRepos.nodeId, input.nodeId) : undefined,
            eq(taskRepos.status, "mounted"),
          ),
        )
        .get();
      if (!mount) {
        throw new VaelError(
          "NOT_FOUND",
          `Mounted repo '${mountSlug}' not found on task '${taskId}'`,
        );
      }
      if (mount.mountMode === "direct") {
        throw new VaelError(
          "CONFLICT",
          `Cannot switch base branch on local directory mount '${mountSlug}'. Switch branches directly in your local checkout or mount it as a worktree.`,
        );
      }

      const executor = this.services.nodes.getOnlineExecutor(mount.nodeId);
      this.services.nodes.assertNodeCapability(
        mount.nodeId,
        "repo.retarget_branch.v1",
        "worktree branch retargeting",
      );
      if (!executor.retargetMount) {
        throw new VaelError(
          "CAPABILITY_UNSUPPORTED",
          `Node '${mount.nodeId}' does not support retargeting worktree base branches`,
        );
      }

      const sourceGitDir = this.services.repos.resolveSourceGitDir(mount.nodeId, mount.repoId);
      const settings = this.services.agents.getSettings();
      const shouldFetchRemote = input.fetchRemote ?? settings.fetchRemoteOnMount;

      const now = Date.now();
      let lease!: PortLease;
      this.ctx.uow.run(() => {
        lease = this.ensurePortLeaseInTx(mount.nodeId, taskId, now);
      });

      const retargetResult = await executor.retargetMount({
        taskId,
        specMd: task.specMd,
        repoId: mount.repoId,
        mountSlug: mount.mountSlug,
        sourceGitDir,
        worktreePath: mount.worktreePath,
        branchName: mount.branchName,
        currentBaseRef: mount.baseRef,
        targetBaseRef: input.baseRef.trim(),
        mode: input.mode,
        fetchRemote: shouldFetchRemote,
        portSlot: {
          slotId: lease.slotId,
          portBase: lease.portBase,
          portEnd: lease.portEnd,
        },
      });

      const updatedAt = Date.now();
      this.ctx.uow.run(() => {
        this.ctx.db
          .update(taskRepos)
          .set({
            baseRef: retargetResult.baseRef,
            discoveredInstructionsJson: JSON.stringify(retargetResult.discoveredInstructions ?? []),
            discoveredSkillsJson: JSON.stringify(retargetResult.discoveredSkills ?? []),
            ...(retargetResult.headSha ? { lastHeadSha: retargetResult.headSha } : {}),
          })
          .where(eq(taskRepos.id, mount.id))
          .run();

        this.ctx.db.update(tasks).set({ updatedAt }).where(eq(tasks.id, taskId)).run();

        this.ctx.insertEventInTx({
          taskId,
          nodeId: mount.nodeId,
          type: "task.repo.retargeted",
          payload: {
            mountId: mount.id,
            repoId: mount.repoId,
            mountSlug: mount.mountSlug,
            branchName: mount.branchName,
            previousBaseRef: mount.baseRef,
            baseRef: retargetResult.baseRef,
            headSha: retargetResult.headSha,
            strategyUsed: retargetResult.strategyUsed,
            aheadCountBefore: retargetResult.aheadCountBefore,
          },
          now: updatedAt,
        });
      });

      const updatedRow = this.ctx.db
        .select()
        .from(taskRepos)
        .where(eq(taskRepos.id, mount.id))
        .get();
      if (!updatedRow) {
        throw new VaelError("INTERNAL_ERROR", "Mounted repo row missing after retarget");
      }
      return {
        mount: this.mapTaskRepoRow(updatedRow),
        result: retargetResult,
      };
    });
  }

  async getTaskDiff(
    taskId: string,
    options?: { includePatches?: boolean },
  ): Promise<TaskRepoDiff[]> {
    const includePatches = options?.includePatches !== false;
    const flightKey = `${taskId}:${includePatches ? "full" : "summary"}`;
    const existingFlight = this.inFlightTaskDiffs.get(flightKey);
    if (existingFlight) {
      return existingFlight;
    }

    const job = (async (): Promise<TaskRepoDiff[]> => {
      const task = this.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
      if (!task) {
        throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
      }

      const activeMounts = this.ctx.db
        .select()
        .from(taskRepos)
        .where(and(eq(taskRepos.taskId, taskId), eq(taskRepos.status, "mounted")))
        .orderBy(asc(taskRepos.mountedAt))
        .all();

      return Promise.all(
        activeMounts.map(async (mount) => {
          const executor = this.ctx.executors.get(mount.nodeId);
          const nodeRow = this.ctx.db.select().from(nodes).where(eq(nodes.id, mount.nodeId)).get();
          if (!executor || !nodeRow || nodeRow.status !== "online") {
            return {
              mountId: mount.id,
              mountSlug: mount.mountSlug,
              nodeId: mount.nodeId,
              branchName: mount.branchName,
              baseRef: mount.baseRef,
              worktreePath: mount.worktreePath,
              totalAdditions: 0,
              totalDeletions: 0,
              files: [],
              commits: [],
              error: `Execution node '${mount.nodeId}' is offline`,
            };
          }

          try {
            return await executor.getRepoDiff({
              mountId: mount.id,
              mountSlug: mount.mountSlug,
              nodeId: mount.nodeId,
              worktreePath: mount.worktreePath,
              branchName: mount.branchName,
              baseRef: mount.baseRef,
              ...(includePatches ? {} : { includePatches: false }),
            });
          } catch (err) {
            return {
              mountId: mount.id,
              mountSlug: mount.mountSlug,
              nodeId: mount.nodeId,
              branchName: mount.branchName,
              baseRef: mount.baseRef,
              worktreePath: mount.worktreePath,
              totalAdditions: 0,
              totalDeletions: 0,
              files: [],
              commits: [],
              error: err instanceof Error ? err.message : String(err),
            };
          }
        }),
      );
    })();

    this.inFlightTaskDiffs.set(flightKey, job);
    try {
      return await job;
    } finally {
      if (this.inFlightTaskDiffs.get(flightKey) === job) {
        this.inFlightTaskDiffs.delete(flightKey);
      }
    }
  }

  async getTaskGitStatus(taskId: string): Promise<MountGitStatus[]> {
    const existingFlight = this.inFlightTaskGitStatus.get(taskId);
    if (existingFlight) {
      return existingFlight;
    }

    const job = (async (): Promise<MountGitStatus[]> => {
      const task = this.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
      if (!task) {
        throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
      }

      const activeMounts = this.ctx.db
        .select()
        .from(taskRepos)
        .where(and(eq(taskRepos.taskId, taskId), eq(taskRepos.status, "mounted")))
        .orderBy(asc(taskRepos.mountedAt))
        .all();

      return Promise.all(
        activeMounts.map(async (mount) => {
          const executor = this.ctx.executors.get(mount.nodeId);
          const nodeRow = this.ctx.db.select().from(nodes).where(eq(nodes.id, mount.nodeId)).get();
          if (!executor || !nodeRow || nodeRow.status !== "online" || !executor.getMountGitStatus) {
            return {
              mountId: mount.id,
              mountSlug: mount.mountSlug,
              nodeId: mount.nodeId,
              branchName: mount.branchName,
              baseRef: mount.baseRef,
              dirtyFilesCount: 0,
              stagedCount: 0,
              untrackedCount: 0,
              aheadCount: 0,
              hasUpstream: false,
              headSha: null,
              error: `Execution node '${mount.nodeId}' is offline`,
            };
          }
          const gitStatus = await executor.getMountGitStatus({
            mountId: mount.id,
            mountSlug: mount.mountSlug,
            nodeId: mount.nodeId,
            worktreePath: mount.worktreePath,
            branchName: mount.branchName,
            baseRef: mount.baseRef,
          });
          if (gitStatus.headSha && gitStatus.headSha !== mount.lastHeadSha) {
            this.recordMountHeadShas([{ mountId: mount.id, headSha: gitStatus.headSha }]);
          }
          return gitStatus;
        }),
      );
    })();

    this.inFlightTaskGitStatus.set(taskId, job);
    try {
      return await job;
    } finally {
      if (this.inFlightTaskGitStatus.get(taskId) === job) {
        this.inFlightTaskGitStatus.delete(taskId);
      }
    }
  }

  async unmountTaskRepo(
    taskId: string,
    mountSlug: string,
    deleteBranch = false,
    options?: { mountId?: string; nodeId?: string },
  ): Promise<void> {
    // Phase 1 (short task lock): look up active mount and resolve executor.
    const prepared = await this.ctx.withTaskLock(taskId, async () => {
      const mount = this.ctx.db
        .select()
        .from(taskRepos)
        .where(
          and(
            eq(taskRepos.taskId, taskId),
            options?.mountId
              ? eq(taskRepos.id, options.mountId)
              : eq(taskRepos.mountSlug, mountSlug),
            options?.nodeId ? eq(taskRepos.nodeId, options.nodeId) : undefined,
            eq(taskRepos.status, "mounted"),
          ),
        )
        .get();
      if (!mount) {
        throw new VaelError(
          "NOT_FOUND",
          `Mounted repo '${mountSlug}' not found on task '${taskId}'`,
        );
      }
      const sourceGitDir = this.services.repos.resolveSourceGitDir(mount.nodeId, mount.repoId);
      const executor = this.services.nodes.getOnlineExecutor(mount.nodeId);
      const mountMode: MountMode = mount.mountMode === "direct" ? "direct" : "worktree";
      return { mount, sourceGitDir, executor, mountMode };
    });

    // Phase 2 (outside task lock): dispose worktree / unlink direct mount on the node.
    await prepared.executor.unmountRepo({
      taskId,
      repoId: prepared.mount.repoId,
      sourceGitDir: prepared.sourceGitDir,
      worktreePath: prepared.mount.worktreePath,
      branchName: prepared.mount.branchName,
      mountMode: prepared.mountMode,
      deleteBranch: prepared.mountMode === "direct" ? false : deleteBranch,
    });

    // Phase 3 (short task lock): record unmounted state atomically.
    await this.ctx.withTaskLock(taskId, async () => {
      const now = Date.now();
      this.ctx.uow.run(() => {
        this.ctx.db
          .update(taskRepos)
          .set({ status: "unmounted", unmountedAt: now })
          .where(eq(taskRepos.id, prepared.mount.id))
          .run();
        this.ctx.db.update(tasks).set({ updatedAt: now }).where(eq(tasks.id, taskId)).run();
        this.ctx.insertEventInTx({
          taskId,
          nodeId: prepared.mount.nodeId,
          type: "task.repo.unmounted",
          payload: { mountId: prepared.mount.id, mountSlug, branchName: prepared.mount.branchName },
          now,
        });
      });
    });
  }

  // --- Evidence Artifacts & Commit Anchoring ---

  recordMountHeadShas(updates: ReadonlyArray<{ mountId: string; headSha: string | null }>): void {
    if (!this.ctx.sqlite.open || updates.length === 0) return;
    for (const item of updates) {
      if (!item.headSha) continue;
      this.ctx.db
        .update(taskRepos)
        .set({ lastHeadSha: item.headSha })
        .where(eq(taskRepos.id, item.mountId))
        .run();
    }
  }

  hasAnchoredArtifacts(taskId: string): boolean {
    const rows = this.ctx.db
      .select({ repoHeadShasJson: artifacts.repoHeadShasJson })
      .from(artifacts)
      .where(eq(artifacts.taskId, taskId))
      .all();
    return rows.some((r) => r.repoHeadShasJson !== "{}" && r.repoHeadShasJson.trim().length > 2);
  }

  async refreshTaskMountHeadShas(taskId: string): Promise<Record<string, string>> {
    if (!this.ctx.sqlite.open) return {};
    const activeMounts = this.ctx.db
      .select()
      .from(taskRepos)
      .where(and(eq(taskRepos.taskId, taskId), eq(taskRepos.status, "mounted")))
      .orderBy(asc(taskRepos.mountedAt))
      .all();
    if (activeMounts.length === 0) return {};

    const results = await Promise.all(
      activeMounts.map(async (mount) => {
        let headSha = mount.lastHeadSha ?? null;
        const executor = this.ctx.executors.get(mount.nodeId);
        const nodeRow = this.ctx.db.select().from(nodes).where(eq(nodes.id, mount.nodeId)).get();
        if (executor?.getMountGitStatus && nodeRow?.status === "online") {
          try {
            const st = await executor.getMountGitStatus({
              mountId: mount.id,
              mountSlug: mount.mountSlug,
              nodeId: mount.nodeId,
              worktreePath: mount.worktreePath,
              branchName: mount.branchName,
              baseRef: mount.baseRef,
            });
            if (st.headSha) {
              headSha = st.headSha;
            }
          } catch {
            // Fall back to last known HEAD when transient git status inspection fails
          }
        }
        return {
          mountId: mount.id,
          mountSlug: mount.mountSlug,
          prevHeadSha: mount.lastHeadSha,
          headSha,
        };
      }),
    );

    const changed = results
      .filter((r) => r.headSha && r.headSha !== r.prevHeadSha)
      .map((r) => ({ mountId: r.mountId, headSha: r.headSha }));
    if (changed.length > 0) {
      this.recordMountHeadShas(changed);
    }

    const headMap: Record<string, string> = {};
    for (const r of results) {
      if (r.headSha) {
        headMap[r.mountSlug] = r.headSha;
      }
    }
    return headMap;
  }

  async publishArtifact(
    taskId: string,
    input: PublishArtifactInput,
    refs: { runId?: string | null; nodeId?: string | null } = {},
  ): Promise<ArtifactRecord> {
    const task = this.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!task) throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);

    const repoHeadShas = await this.refreshTaskMountHeadShas(taskId);
    const id = createPrefixedId("art");
    const now = Date.now();

    this.ctx.uow.run(() => {
      this.ctx.db
        .insert(artifacts)
        .values({
          id,
          taskId,
          runId: refs.runId ?? null,
          nodeId: refs.nodeId ?? null,
          kind: input.kind,
          title: input.title,
          status: input.status ?? null,
          pathOrUrl: input.pathOrUrl ?? null,
          metadataJson: JSON.stringify(input.metadata ?? {}),
          repoHeadShasJson: JSON.stringify(repoHeadShas),
          createdAt: now,
        })
        .run();

      this.ctx.db.update(tasks).set({ updatedAt: now }).where(eq(tasks.id, taskId)).run();

      this.ctx.insertEventInTx({
        taskId,
        runId: refs.runId ?? null,
        nodeId: refs.nodeId ?? null,
        type: "artifact.published",
        payload: {
          artifactId: id,
          kind: input.kind,
          title: input.title,
          status: input.status ?? null,
          pathOrUrl: input.pathOrUrl ?? null,
          ...(Object.keys(repoHeadShas).length > 0 ? { repoHeadShas } : {}),
        },
        now,
      });
    });

    const row = this.ctx.db.select().from(artifacts).where(eq(artifacts.id, id)).get();
    if (!row) {
      throw new VaelError("INTERNAL_ERROR", `Failed to load newly inserted artifact '${id}'`);
    }
    const currentMountHeads = new Map<string, string | null>(Object.entries(repoHeadShas));
    return this.mapArtifactRow(row, currentMountHeads);
  }

  listArtifacts(taskId: string): ArtifactRecord[] {
    const activeRunIds = new Set(
      this.ctx.db
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.taskId, taskId), isNull(runs.supersededByRewindId)))
        .all()
        .map((r) => r.id),
    );
    const currentMountHeads = new Map<string, string | null>();
    const activeMounts = this.ctx.db
      .select({ mountSlug: taskRepos.mountSlug, lastHeadSha: taskRepos.lastHeadSha })
      .from(taskRepos)
      .where(and(eq(taskRepos.taskId, taskId), eq(taskRepos.status, "mounted")))
      .all();
    for (const m of activeMounts) {
      currentMountHeads.set(m.mountSlug, m.lastHeadSha ?? null);
    }

    return this.ctx.db
      .select()
      .from(artifacts)
      .where(eq(artifacts.taskId, taskId))
      .orderBy(asc(artifacts.createdAt))
      .all()
      .filter((r) => r.runId === null || activeRunIds.has(r.runId))
      .map((r) => this.mapArtifactRow(r, currentMountHeads));
  }

  // --- Close & Burn-After-Use GC ---

  async closeTask(taskId: string, input: CloseTaskInput): Promise<TaskDetail> {
    const closeStartedAt = Date.now();
    return this.ctx.withTaskLock(taskId, async () => {
      const task = this.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
      if (!task) {
        throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
      }
      if (task.status === "completed" || task.status === "killed") {
        return this.getTask(taskId);
      }

      // Guard against silently discarding uncommitted worktree edits when completing a task.
      // Direct local mounts point to the user's own checkout and are never scanned or deleted on close.
      const dirtyCheckStartedAt = Date.now();
      let dirtyCheckMs = 0;
      let verifiedCleanAt: number | undefined;
      if (input.mode === "completed" && !input.force) {
        const mountedWorktrees = this.ctx.db
          .select()
          .from(taskRepos)
          .where(
            and(
              eq(taskRepos.taskId, taskId),
              eq(taskRepos.status, "mounted"),
              ne(taskRepos.mountMode, "direct"),
            ),
          )
          .orderBy(asc(taskRepos.mountedAt))
          .all();
        const statuses: MountGitStatus[] =
          mountedWorktrees.length > 0
            ? await Promise.all(
                mountedWorktrees.map(async (mount) => {
                  const executor = this.ctx.executors.get(mount.nodeId);
                  const nodeRow = this.ctx.db
                    .select()
                    .from(nodes)
                    .where(eq(nodes.id, mount.nodeId))
                    .get();
                  if (
                    !executor ||
                    !nodeRow ||
                    nodeRow.status !== "online" ||
                    !executor.getMountGitStatus
                  ) {
                    return {
                      mountId: mount.id,
                      mountSlug: mount.mountSlug,
                      nodeId: mount.nodeId,
                      branchName: mount.branchName,
                      baseRef: mount.baseRef,
                      dirtyFilesCount: 0,
                      stagedCount: 0,
                      untrackedCount: 0,
                      aheadCount: 0,
                      hasUpstream: false,
                      headSha: null,
                      error: `Execution node '${mount.nodeId}' is offline`,
                    };
                  }
                  return executor.getMountGitStatus({
                    mountId: mount.id,
                    mountSlug: mount.mountSlug,
                    nodeId: mount.nodeId,
                    worktreePath: mount.worktreePath,
                    branchName: mount.branchName,
                    baseRef: mount.baseRef,
                  });
                }),
              )
            : [];
        const unknownMounts = statuses.filter((s) => s.error != null);
        if (unknownMounts.length > 0) {
          const summary = unknownMounts.map((m) => `${m.mountSlug} (${m.error})`).join(", ");
          throw new VaelError(
            "CONFLICT",
            `Cannot verify worktree status for ${summary}. Verify the worktrees before completing the task.`,
            { unknownMounts },
          );
        }
        const dirtyMounts = statuses.filter((s) => s.dirtyFilesCount > 0);
        if (dirtyMounts.length > 0) {
          const summary = dirtyMounts
            .map((m) => `${m.mountSlug} (${m.dirtyFilesCount} uncommitted)`)
            .join(", ");
          throw new VaelError(
            "CONFLICT",
            `Cannot clean up completed task while worktrees have uncommitted changes: ${summary}. Ask the agent to commit them first, or pass force=true to discard.`,
            { dirtyMounts },
          );
        }
        if (mountedWorktrees.length > 0) {
          verifiedCleanAt = Date.now();
        }
        dirtyCheckMs = Date.now() - dirtyCheckStartedAt;
      }

      // Cancel any in-flight runs in parallel first
      const liveRuns = this.ctx.db
        .select()
        .from(runs)
        .where(
          and(
            eq(runs.taskId, taskId),
            inArray(runs.status, [
              "queued",
              "starting",
              "running",
              "waiting_decision",
              "waiting_children",
            ]),
          ),
        )
        .all();
      await Promise.all(
        liveRuns.map(async (r) => {
          this.services.runs.clearPendingPermissionsForRun(r.id);
          this.services.runs.clearPendingElicitationsForRun(r.id);
          this.services.runs.revokeTokensForRun(r.id);
          const exec = this.ctx.executors.get(r.nodeId);
          if (exec) {
            await exec.cancelRun(r.id);
          }
        }),
      );

      // Close active task terminals BEFORE moving/removing worktrees so shell processes release
      // directory handles cleanly (critical on Windows and prevents busy-handle retries).
      await Promise.allSettled(
        [...this.ctx.executors.values()].map((executor) => executor.closeTaskTerminals?.(taskId)),
      );
      for (const [sid, route] of this.terminalSessionRoutes.entries()) {
        if (route.taskId === taskId) {
          this.terminalSessionRoutes.delete(sid);
        }
      }

      // Best-effort parallel prune of hidden checkpoint refs before worktrees are removed
      const mountedForPrune = this.ctx.db
        .select()
        .from(taskRepos)
        .where(and(eq(taskRepos.taskId, taskId), eq(taskRepos.status, "mounted")))
        .all();
      const pruneByNode = new Map<string, string[]>();
      for (const m of mountedForPrune) {
        const list = pruneByNode.get(m.nodeId) ?? [];
        list.push(m.worktreePath);
        pruneByNode.set(m.nodeId, list);
      }
      await Promise.all(
        [...pruneByNode.entries()].map(async ([nodeId, worktreePaths]) => {
          const execForPrune = this.ctx.executors.get(nodeId);
          if (execForPrune?.pruneTaskCheckpoints && worktreePaths.length > 0) {
            await execForPrune.pruneTaskCheckpoints({ taskId, worktreePaths }).catch(() => {});
          }
        }),
      );

      const now = Date.now();

      const cleanupNodeIds = this.ctx.uow.run((tx) => {
        tx.afterCommit(() => {
          for (const liveRun of liveRuns) {
            this.services.runs.releaseRunResources(liveRun);
          }
        });
        this.ctx.transitionTaskInTx(taskId, input.mode, {
          closedAt: now,
          updatedAt: now,
          queuePausedReason: null,
        });
        this.ctx.db.delete(taskQueuedMessages).where(eq(taskQueuedMessages.taskId, taskId)).run();

        // Re-read inside the transaction: runs may have settled during the awaits above.
        for (const liveRun of liveRuns) {
          const fresh = this.ctx.db.select().from(runs).where(eq(runs.id, liveRun.id)).get();
          if (!fresh || isTerminalRunStatus(fresh.status)) continue;
          this.ctx.transitionRunInTx(fresh, "cancelled", {
            ...terminalRunPatch("cancelled", now),
            transcriptJson: this.services.runs.transcriptForSettlement(fresh),
          });
        }

        const mounts = this.ctx.db
          .select()
          .from(taskRepos)
          .where(and(eq(taskRepos.taskId, taskId), eq(taskRepos.status, "mounted")))
          .all();

        // Compounding memory: record co-change weights across repositories worked on together
        if (input.mode === "completed" && mounts.length >= 2) {
          this.services.repos.recordCoChangeEdgesInTx(
            taskId,
            mounts.map((m) => m.repoId),
            now,
          );
        }
        const leases = this.ctx.db
          .select()
          .from(portSlots)
          .where(eq(portSlots.taskId, taskId))
          .all();
        const pgs = this.ctx.db
          .select()
          .from(processGroups)
          .where(and(eq(processGroups.taskId, taskId), eq(processGroups.alive, 1)))
          .all();

        const nodeIds = new Set<string>();
        for (const m of mounts) nodeIds.add(m.nodeId);
        for (const l of leases) nodeIds.add(l.nodeId);
        for (const p of pgs) nodeIds.add(p.nodeId);

        for (const nodeId of nodeIds) {
          const nodeMounts = mounts
            .filter((m) => m.nodeId === nodeId)
            .map((m) => {
              const repoRow = this.ctx.db
                .select({ defaultBranch: repos.defaultBranch })
                .from(repos)
                .where(eq(repos.id, m.repoId))
                .get();
              return {
                repoId: m.repoId,
                sourceGitDir: this.services.repos.resolveSourceGitDir(nodeId, m.repoId),
                worktreePath: m.worktreePath,
                branchName: m.branchName,
                baseRef: m.baseRef,
                defaultBranch: repoRow?.defaultBranch ?? null,
                mountMode: m.mountMode === "direct" ? ("direct" as const) : ("worktree" as const),
              };
            });
          const nodePgids = pgs.filter((p) => p.nodeId === nodeId).map((p) => p.pgid);

          const effectiveBranchPolicy =
            input.branchCleanupPolicy ??
            (input.mode === "killed" && input.deleteBranches
              ? "delete_all"
              : input.mode === "completed"
                ? "prune_merged"
                : "keep");

          const payload: NodeCleanupTaskRequest = {
            taskId,
            mode: input.mode,
            force: input.force,
            deleteBranches: input.deleteBranches,
            branchCleanupPolicy: effectiveBranchPolicy,
            ...(verifiedCleanAt !== undefined ? { verifiedCleanAt } : {}),
            mounts: nodeMounts,
            pgids: nodePgids,
          };

          tx.enqueue({
            nodeId,
            taskId,
            commandType: "cleanup_task",
            payload,
            now,
          });
        }

        this.ctx.insertEventInTx({
          taskId,
          type: "task.closed",
          payload: {
            taskId,
            mode: input.mode,
            reason: input.reason ?? null,
            cleanupNodes: Array.from(nodeIds),
          },
          now,
        });
        return [...nodeIds];
      });

      // Flush each node's task-scoped outbox lane in parallel so unrelated tasks on the same node
      // never head-of-line block archiving, and callers see consistent unmounted/port-released state.
      const flushStartedAt = Date.now();
      await Promise.all(
        cleanupNodeIds.map((nodeId) => this.services.outbox.flushNodeOutbox(nodeId, { taskId })),
      );
      const flushMs = Date.now() - flushStartedAt;
      this.ctx.logger.info(
        {
          taskId,
          mode: input.mode,
          force: Boolean(input.force),
          cleanupNodeCount: cleanupNodeIds.length,
          dirtyCheckMs,
          flushMs,
          totalMs: Date.now() - closeStartedAt,
        },
        "Closed task",
      );
      return this.getTask(taskId);
    });
  }

  async reopenTask(taskId: string): Promise<{
    task: TaskDetail;
    restoredMounts: ReopenTaskRestoredMount[];
    skippedMounts: ReopenTaskSkippedMount[];
  }> {
    const reopenStartedAt = Date.now();
    return this.ctx.withTaskLock(taskId, async () => {
      const task = this.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
      if (!task) {
        throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
      }
      if (!isClosedTaskStatus(task.status)) {
        return {
          task: this.getTask(taskId),
          restoredMounts: [],
          skippedMounts: [],
        };
      }

      const previousStatus = task.status as "completed" | "killed";
      const allMountRows = this.ctx.db
        .select()
        .from(taskRepos)
        .where(eq(taskRepos.taskId, taskId))
        .orderBy(asc(taskRepos.mountedAt))
        .all();

      // Only restore repositories that were unmounted as part of closing the task
      // (skip repositories the user had manually unmounted earlier).
      const mountsToRestore = allMountRows.filter(
        (m) =>
          m.status === "unmounted" &&
          (task.closedAt === null || (m.unmountedAt !== null && m.unmountedAt >= task.closedAt)),
      );

      let primaryNodeId: string | null = null;
      if (task.preferredNodeId && this.ctx.executors.has(task.preferredNodeId)) {
        primaryNodeId = task.preferredNodeId;
      } else {
        try {
          primaryNodeId = this.services.nodes.resolveTargetNodeId(undefined);
        } catch {
          primaryNodeId = null;
        }
      }

      const now = Date.now();
      let primaryLease: PortLease | null = null;

      this.ctx.uow.run(() => {
        // Cancel any pending delayed cleanup commands so an offline node cannot wipe the reopened task.
        this.ctx.db
          .delete(outboxCommands)
          .where(
            and(
              eq(outboxCommands.taskId, taskId),
              eq(outboxCommands.commandType, "cleanup_task"),
              ne(outboxCommands.status, "acked"),
            ),
          )
          .run();

        this.ctx.transitionTaskInTx(taskId, "active", { closedAt: null, updatedAt: now });

        if (primaryNodeId) {
          primaryLease = this.ensurePortLeaseInTx(primaryNodeId, taskId, now);
        }

        this.ctx.insertEventInTx({
          taskId,
          nodeId: primaryNodeId,
          type: "task.reopened",
          payload: {
            taskId,
            previousStatus,
          },
          now,
        });
      });

      if (primaryNodeId && primaryLease) {
        const lease: PortLease = primaryLease;
        const primaryExec = this.ctx.executors.get(primaryNodeId);
        if (primaryExec) {
          await primaryExec
            .ensureTaskWorkspace({
              taskId,
              specMd: task.specMd,
              portSlot: {
                slotId: lease.slotId,
                portBase: lease.portBase,
                portEnd: lease.portEnd,
              },
            })
            .catch((err) => {
              this.ctx.logger.warn(
                { err, taskId, primaryNodeId },
                "Failed to recreate workspace on reopen",
              );
            });
        }
      }

      type RestoreOutcome =
        | { kind: "restored"; mount: ReopenTaskRestoredMount }
        | { kind: "skipped"; mount: ReopenTaskSkippedMount };

      const restoreOutcomes = await Promise.all(
        mountsToRestore.map(async (m): Promise<RestoreOutcome> => {
          const mountMode: MountMode = m.mountMode === "direct" ? "direct" : "worktree";
          const repoRow = this.ctx.db
            .select({ id: repos.id })
            .from(repos)
            .where(eq(repos.id, m.repoId))
            .get();
          if (!repoRow) {
            return {
              kind: "skipped",
              mount: {
                mountSlug: m.mountSlug,
                repoId: m.repoId,
                mountMode,
                branchName: m.branchName,
                reason: "repo_removed",
                message: `Repository '${m.mountSlug}' is no longer registered.`,
              },
            };
          }

          if (!this.ctx.executors.has(m.nodeId)) {
            return {
              kind: "skipped",
              mount: {
                mountSlug: m.mountSlug,
                repoId: m.repoId,
                mountMode,
                branchName: m.branchName,
                reason: "node_offline",
                message: `Machine '${m.nodeId}' is offline.`,
              },
            };
          }

          if (mountMode === "direct") {
            try {
              const detailed = await this.mountTaskRepoDetailed(
                taskId,
                {
                  repoRef: m.repoId,
                  nodeId: m.nodeId,
                  mountSlug: m.mountSlug,
                  fetchRemote: false,
                },
                { preferredMountMode: "direct", skipTitleRefinement: true },
              );
              return {
                kind: "restored",
                mount: {
                  mountSlug: detailed.mount.mountSlug,
                  repoId: detailed.mount.repoId,
                  mountMode: detailed.mount.mountMode,
                  branchName: detailed.mount.branchName,
                  fallbackReason: detailed.mountModeFallbackReason ?? null,
                },
              };
            } catch (err) {
              return {
                kind: "skipped",
                mount: {
                  mountSlug: m.mountSlug,
                  repoId: m.repoId,
                  mountMode,
                  branchName: m.branchName,
                  reason: "mount_failed",
                  message: err instanceof Error ? err.message : String(err),
                },
              };
            }
          }

          if (previousStatus === "killed") {
            return {
              kind: "skipped",
              mount: {
                mountSlug: m.mountSlug,
                repoId: m.repoId,
                mountMode,
                branchName: m.branchName,
                reason: "branch_discarded",
                message: `Temporary branch '${m.branchName}' was discarded when the task was closed.`,
              },
            };
          }

          try {
            const detailed = await this.mountTaskRepoDetailed(
              taskId,
              {
                repoRef: m.repoId,
                nodeId: m.nodeId,
                mountSlug: m.mountSlug,
                mountMode: "worktree",
                baseRef: m.baseRef,
                fetchRemote: false,
              },
              { existingBranchName: m.branchName, skipTitleRefinement: true },
            );
            return {
              kind: "restored",
              mount: {
                mountSlug: detailed.mount.mountSlug,
                repoId: detailed.mount.repoId,
                mountMode: detailed.mount.mountMode,
                branchName: detailed.mount.branchName,
                fallbackReason: null,
              },
            };
          } catch (err) {
            const isMissing = err instanceof VaelError && err.code === "NOT_FOUND";
            return {
              kind: "skipped",
              mount: {
                mountSlug: m.mountSlug,
                repoId: m.repoId,
                mountMode,
                branchName: m.branchName,
                reason: isMissing ? "branch_missing" : "mount_failed",
                message: err instanceof Error ? err.message : String(err),
              },
            };
          }
        }),
      );

      const restoredMounts: ReopenTaskRestoredMount[] = [];
      const skippedMounts: ReopenTaskSkippedMount[] = [];
      for (const outcome of restoreOutcomes) {
        if (outcome.kind === "restored") {
          restoredMounts.push(outcome.mount);
        } else {
          skippedMounts.push(outcome.mount);
        }
      }

      this.ctx.logger.info(
        {
          taskId,
          restoredCount: restoredMounts.length,
          skippedCount: skippedMounts.length,
          totalMs: Date.now() - reopenStartedAt,
        },
        "Reopened task",
      );

      return {
        task: this.getTask(taskId),
        restoredMounts,
        skippedMounts,
      };
    });
  }

  async deleteTask(
    taskId: string,
    input: DeleteTaskInput = { deleteBranches: true, force: true },
  ): Promise<{ deleted: true; taskId: string }> {
    return this.ctx.withTaskLock(taskId, async () => {
      const task = this.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
      if (!task) {
        throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
      }

      // Cancel any in-flight runs first
      const liveRuns = this.ctx.db
        .select()
        .from(runs)
        .where(
          and(
            eq(runs.taskId, taskId),
            inArray(runs.status, [
              "queued",
              "starting",
              "running",
              "waiting_decision",
              "waiting_children",
            ]),
          ),
        )
        .all();
      await Promise.all(
        liveRuns.map(async (r) => {
          this.services.runs.clearPendingPermissionsForRun(r.id);
          this.services.runs.clearPendingElicitationsForRun(r.id);
          this.services.runs.revokeTokensForRun(r.id);
          const exec = this.ctx.executors.get(r.nodeId);
          if (exec) {
            await exec.cancelRun(r.id).catch(() => {});
          }
          this.services.runs.releaseRunResources(r);
        }),
      );

      // Close terminals on every executor in parallel
      await Promise.allSettled(
        [...this.ctx.executors.values()].map((executor) => executor.closeTaskTerminals?.(taskId)),
      );
      for (const [sid, route] of this.terminalSessionRoutes.entries()) {
        if (route.taskId === taskId) {
          this.terminalSessionRoutes.delete(sid);
        }
      }

      const activeMounts = this.ctx.db
        .select()
        .from(taskRepos)
        .where(and(eq(taskRepos.taskId, taskId), eq(taskRepos.status, "mounted")))
        .all();
      const allMounts = this.ctx.db
        .select()
        .from(taskRepos)
        .where(eq(taskRepos.taskId, taskId))
        .all();
      const leases = this.ctx.db.select().from(portSlots).where(eq(portSlots.taskId, taskId)).all();
      const pgs = this.ctx.db
        .select()
        .from(processGroups)
        .where(and(eq(processGroups.taskId, taskId), eq(processGroups.alive, 1)))
        .all();

      // Best-effort parallel prune of hidden checkpoint refs before removing worktrees
      const pruneByNode = new Map<string, string[]>();
      for (const m of activeMounts) {
        const list = pruneByNode.get(m.nodeId) ?? [];
        list.push(m.worktreePath);
        pruneByNode.set(m.nodeId, list);
      }
      await Promise.all(
        [...pruneByNode.entries()].map(async ([nodeId, worktreePaths]) => {
          const execForPrune = this.ctx.executors.get(nodeId);
          if (execForPrune?.pruneTaskCheckpoints && worktreePaths.length > 0) {
            await execForPrune.pruneTaskCheckpoints({ taskId, worktreePaths }).catch(() => {});
          }
        }),
      );

      const cleanupNodeIds = new Set<string>();
      for (const m of allMounts) cleanupNodeIds.add(m.nodeId);
      for (const l of leases) cleanupNodeIds.add(l.nodeId);
      for (const p of pgs) cleanupNodeIds.add(p.nodeId);
      if (task.preferredNodeId) cleanupNodeIds.add(task.preferredNodeId);
      if (this.ctx.executors.has(this.ctx.localNodeId)) cleanupNodeIds.add(this.ctx.localNodeId);

      const offlineCleanups: Array<{ nodeId: string; payload: NodeCleanupTaskRequest }> = [];
      await Promise.all(
        [...cleanupNodeIds].map(async (nodeId) => {
          const nodeMounts = activeMounts
            .filter((m) => m.nodeId === nodeId)
            .map((m) => ({
              repoId: m.repoId,
              sourceGitDir: this.services.repos.resolveSourceGitDir(nodeId, m.repoId),
              worktreePath: m.worktreePath,
              branchName: m.branchName,
              mountMode: m.mountMode === "direct" ? ("direct" as const) : ("worktree" as const),
            }));
          const nodePgids = pgs.filter((p) => p.nodeId === nodeId).map((p) => p.pgid);
          const payload: NodeCleanupTaskRequest = {
            taskId,
            mode: "killed",
            force: input.force,
            deleteBranches: input.deleteBranches,
            removeTaskDir: true,
            mounts: nodeMounts,
            pgids: nodePgids,
          };
          const exec = this.ctx.executors.get(nodeId);
          if (exec) {
            await exec.cleanupTask(payload).catch((err) => {
              this.ctx.logger.warn(
                { err, taskId, nodeId },
                "Failed to clean up task directory during delete",
              );
            });
          } else if (nodeMounts.length > 0 || nodePgids.length > 0) {
            offlineCleanups.push({ nodeId, payload });
          }
        }),
      );

      const attachmentPaths = this.ctx.db
        .select({ storageRelPath: attachments.storageRelPath })
        .from(attachments)
        .where(eq(attachments.taskId, taskId))
        .all()
        .map((row) => row.storageRelPath);

      const now = Date.now();
      this.ctx.uow.run((tx) => {
        // Explicitly clear child tables referencing runs/tasks in FK-safe order.
        this.ctx.db.delete(decisions).where(eq(decisions.taskId, taskId)).run();
        this.ctx.db.delete(artifacts).where(eq(artifacts.taskId, taskId)).run();
        this.ctx.db.delete(processGroups).where(eq(processGroups.taskId, taskId)).run();
        this.ctx.db.delete(reviews).where(eq(reviews.taskId, taskId)).run();
        this.ctx.db.delete(counselRequests).where(eq(counselRequests.taskId, taskId)).run();
        this.ctx.db.delete(runCheckpoints).where(eq(runCheckpoints.taskId, taskId)).run();
        this.ctx.db.delete(taskRewinds).where(eq(taskRewinds.taskId, taskId)).run();
        this.ctx.db.delete(attachments).where(eq(attachments.taskId, taskId)).run();
        this.ctx.db.delete(outboxCommands).where(eq(outboxCommands.taskId, taskId)).run();
        this.ctx.db.delete(providerSessions).where(eq(providerSessions.taskId, taskId)).run();
        this.ctx.db.delete(runs).where(eq(runs.taskId, taskId)).run();
        const integrationClientId = this.services.integrations.deleteTaskTurnsInTx(taskId, now);
        this.ctx.db.delete(taskRepos).where(eq(taskRepos.taskId, taskId)).run();
        this.ctx.db
          .update(portSlots)
          .set({ taskId: null, leasedAt: null })
          .where(eq(portSlots.taskId, taskId))
          .run();
        this.ctx.db.delete(events).where(eq(events.taskId, taskId)).run();
        this.ctx.db.delete(tasks).where(eq(tasks.id, taskId)).run();

        for (const item of offlineCleanups) {
          tx.enqueue({
            nodeId: item.nodeId,
            taskId: null,
            commandType: "cleanup_task",
            payload: item.payload,
            now,
          });
        }

        this.ctx.insertEventInTx({
          taskId: null,
          type: "task.deleted",
          payload: { taskId, ...(integrationClientId && { integrationClientId }) },
          now,
        });
      });

      await this.services.attachments.deleteUnreferencedStoragePaths(attachmentPaths);

      return { deleted: true, taskId };
    });
  }

  // --- Process Groups & Dispatch Fencing ---

  registerProcessGroup(input: {
    taskId: string;
    nodeId?: string;
    runId?: string | null;
    pgid: number;
    label: string;
  }): ProcessGroupRecord {
    const nodeId = input.nodeId ?? this.ctx.localNodeId;
    const id = createPrefixedId("pg");
    const now = Date.now();
    this.ctx.db
      .insert(processGroups)
      .values({
        id,
        taskId: input.taskId,
        nodeId,
        runId: input.runId ?? null,
        pgid: input.pgid,
        label: input.label,
        alive: 1,
        startedAt: now,
        endedAt: null,
      })
      .run();
    const row = this.ctx.db.select().from(processGroups).where(eq(processGroups.id, id)).get();
    if (!row) {
      throw new VaelError("INTERNAL_ERROR", `Failed to load newly inserted process group '${id}'`);
    }
    return {
      id: row.id,
      taskId: row.taskId,
      nodeId: row.nodeId,
      runId: row.runId,
      pgid: row.pgid,
      label: row.label,
      alive: row.alive === 1,
      startedAt: row.startedAt,
      endedAt: row.endedAt,
    };
  }

  /** Delivers an outbox `cleanup_task` command and records the cleanup atomically. */
  async deliverCleanupTask(
    cmd: typeof outboxCommands.$inferSelect,
    executor: NodeExecutor,
  ): Promise<void> {
    const payload = JSON.parse(cmd.payloadJson) as NodeCleanupTaskRequest;
    const cleanupRes = await executor.cleanupTask(payload);
    const doneAt = Date.now();

    this.ctx.uow.run(() => {
      this.ctx.db
        .update(outboxCommands)
        .set({ status: "acked", lastError: null, updatedAt: doneAt })
        .where(eq(outboxCommands.id, cmd.id))
        .run();

      if (cmd.taskId) {
        this.ctx.db
          .update(taskRepos)
          .set({ status: "unmounted", unmountedAt: doneAt })
          .where(
            and(
              eq(taskRepos.taskId, cmd.taskId),
              eq(taskRepos.nodeId, cmd.nodeId),
              eq(taskRepos.status, "mounted"),
            ),
          )
          .run();

        this.ctx.db
          .update(processGroups)
          .set({ alive: 0, endedAt: doneAt })
          .where(
            and(
              eq(processGroups.taskId, cmd.taskId),
              eq(processGroups.nodeId, cmd.nodeId),
              eq(processGroups.alive, 1),
            ),
          )
          .run();

        this.ctx.db
          .update(portSlots)
          .set({ taskId: null, leasedAt: null })
          .where(and(eq(portSlots.nodeId, cmd.nodeId), eq(portSlots.taskId, cmd.taskId)))
          .run();
      }

      this.ctx.insertEventInTx({
        taskId: cmd.taskId,
        nodeId: cmd.nodeId,
        type: "task.cleaned",
        payload: {
          outboxCommandId: cmd.id,
          dispatchId: cmd.dispatchId,
          ...cleanupRes,
        },
        now: doneAt,
      });
    });
  }

  private mapTaskRow(row: typeof tasks.$inferSelect): TaskRecord {
    const botOrigin = readBotOrigin(row.botOriginJson);
    const titleSource: TaskTitleSource =
      row.titleSource === "user" || row.titleSource === "auto" ? row.titleSource : "heuristic";
    return {
      ...(botOrigin ? { botOrigin } : {}),
      id: row.id,
      title: row.title,
      titleSource,
      titleVersion: row.titleVersion ?? 0,
      specMd: row.specMd,
      status: row.status as TaskStatus,
      preferredNodeId: row.preferredNodeId,
      defaultAgentId: row.defaultAgentId,
      defaultModel: row.defaultModel,
      queuePausedReason: (row.queuePausedReason as QueuePausedReason | null) ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      closedAt: row.closedAt,
    };
  }

  private mapTaskRepoRow(row: typeof taskRepos.$inferSelect): TaskRepoRecord {
    let discoveredSkills: DiscoveredSkill[] = [];
    try {
      const parsed = JSON.parse(row.discoveredSkillsJson) as unknown;
      if (Array.isArray(parsed)) discoveredSkills = parsed as DiscoveredSkill[];
    } catch {
      discoveredSkills = [];
    }
    return {
      id: row.id,
      taskId: row.taskId,
      nodeId: row.nodeId,
      repoId: row.repoId,
      mountSlug: row.mountSlug,
      worktreePath: row.worktreePath,
      branchName: row.branchName,
      baseRef: row.baseRef,
      mountMode: row.mountMode === "direct" ? "direct" : "worktree",
      status: row.status as TaskRepoRecord["status"],
      discoveredInstructions: parseJsonArray(row.discoveredInstructionsJson),
      discoveredSkills,
      lastHeadSha: row.lastHeadSha ?? null,
      mountedAt: row.mountedAt,
      unmountedAt: row.unmountedAt,
    };
  }

  private mapArtifactRow(
    row: typeof artifacts.$inferSelect,
    currentMountHeads?: ReadonlyMap<string, string | null>,
  ): ArtifactRecord {
    const repoHeadShas = parseStringRecord(row.repoHeadShasJson);
    const { freshness, staleRepos } = currentMountHeads
      ? computeArtifactFreshness(repoHeadShas, currentMountHeads)
      : { freshness: "unanchored" as ArtifactFreshness, staleRepos: [] };
    return {
      id: row.id,
      taskId: row.taskId,
      runId: row.runId,
      nodeId: row.nodeId,
      kind: row.kind as ArtifactRecord["kind"],
      title: row.title,
      status: row.status as ArtifactRecord["status"],
      pathOrUrl: row.pathOrUrl,
      metadata: parseJsonRecord(row.metadataJson),
      repoHeadShas,
      freshness,
      staleRepos,
      createdAt: row.createdAt,
    };
  }

  // --- Crash Recovery Reconciliation ---

  async reconcileNode(nodeId = this.ctx.localNodeId) {
    const executor = this.services.nodes.getOnlineExecutor(nodeId);

    const activeTasks = this.ctx.db
      .select({ id: tasks.id })
      .from(tasks)
      .where(inArray(tasks.status, ACTIVE_TASK_STATUSES))
      .all();
    // Cleanup owns the branch retention policy. A reconnect must never collect these
    // workspaces as orphans, even while a command is retrying or awaiting intervention.
    const protectedIds = new Set(activeTasks.map((t) => t.id));
    const cleanups = this.ctx.db
      .select({ taskId: outboxCommands.taskId })
      .from(outboxCommands)
      .where(
        and(
          eq(outboxCommands.nodeId, nodeId),
          eq(outboxCommands.commandType, "cleanup_task"),
          ne(outboxCommands.status, "acked"),
        ),
      )
      .all();
    for (const cleanup of cleanups) {
      if (cleanup.taskId) protectedIds.add(cleanup.taskId);
    }

    const alivePgs = this.ctx.db
      .select()
      .from(processGroups)
      .where(and(eq(processGroups.nodeId, nodeId), eq(processGroups.alive, 1)))
      .all();

    // Migration 025 unmounted direct folders in SQLite. Only those mounts had both
    // an empty branch and an empty base. Their links live on the owning node.
    const legacyMounts = this.ctx.db
      .select({
        repoId: taskRepos.repoId,
        taskId: taskRepos.taskId,
        mountSlug: taskRepos.mountSlug,
        worktreePath: taskRepos.worktreePath,
      })
      .from(taskRepos)
      .innerJoin(tasks, eq(tasks.id, taskRepos.taskId))
      .where(
        and(
          eq(taskRepos.nodeId, nodeId),
          eq(taskRepos.status, "unmounted"),
          eq(taskRepos.branchName, ""),
          eq(taskRepos.baseRef, ""),
          inArray(tasks.status, ACTIVE_TASK_STATUSES),
        ),
      )
      .all();
    const legacyByRepo = new Map<string, LegacyDirectMount[]>();
    for (const { repoId, ...mount } of legacyMounts) {
      const mounts = legacyByRepo.get(repoId) ?? [];
      mounts.push(mount);
      legacyByRepo.set(repoId, mounts);
    }
    const knownNodeRepos = this.ctx.db
      .select()
      .from(nodeRepos)
      .where(eq(nodeRepos.nodeId, nodeId))
      .all()
      .map((nr) => ({
        repoId: nr.repoId,
        sourceGitDir: nr.localPath ?? nr.barePath ?? "",
        legacyDirectMounts:
          nr.sourceMode === "local" && nr.localPath ? legacyByRepo.get(nr.repoId) : undefined,
      }))
      .filter((r) => r.sourceGitDir.length > 0);

    const leasedBeforeReconcile = this.ctx.db
      .select()
      .from(portSlots)
      .where(eq(portSlots.nodeId, nodeId))
      .all();
    const result = await executor.reconcile({
      activeTaskIds: [...protectedIds],
      trackedPgids: alivePgs.map((p) => ({
        id: p.id,
        taskId: p.taskId,
        pgid: p.pgid,
      })),
      knownRepos: knownNodeRepos,
    });

    const now = Date.now();

    this.ctx.uow.run(() => {
      if (result.deadProcessGroupIds.length > 0) {
        this.ctx.db
          .update(processGroups)
          .set({ alive: 0, endedAt: now })
          .where(inArray(processGroups.id, result.deadProcessGroupIds))
          .run();
      }

      for (const slot of leasedBeforeReconcile) {
        if (slot.taskId && !protectedIds.has(slot.taskId)) {
          this.ctx.db
            .update(portSlots)
            .set({ taskId: null, leasedAt: null })
            .where(
              and(
                eq(portSlots.nodeId, nodeId),
                eq(portSlots.slotId, slot.slotId),
                eq(portSlots.taskId, slot.taskId),
              ),
            )
            .run();
        }
      }

      this.ctx.insertEventInTx({
        nodeId,
        type: "node.reconciled",
        payload: result,
        now,
      });
    });

    await this.services.decisions.recoverContinuations(nodeId);
    return result;
  }

  /**
   * Generates a distilled handoff brief and suggested title for continuing a long conversation in
   * a fresh task. Uses the configured utility model when available and falls back cleanly to the
   * structured `buildFullProviderHandoff` summary when utility inference is disabled or unavailable.
   */
  async previewTaskForkSummary(taskId: string): Promise<TaskForkSummaryResult> {
    const task = this.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!task) {
      throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
    }

    const allRunRows = this.ctx.db
      .select()
      .from(runs)
      .where(and(eq(runs.taskId, taskId), isNull(runs.supersededByRewindId)))
      .orderBy(asc(runs.createdAt), asc(runs.id))
      .all();
    const transcriptMap = this.ctx.getRunTranscriptJsonMap(allRunRows);
    const handoffRuns = allRunRows.map((r) => ({
      ...r,
      transcriptJson: transcriptMap.get(r.id) ?? r.transcriptJson,
    }));

    const mountedRows = this.ctx.db
      .select({
        repoId: taskRepos.repoId,
        mountSlug: taskRepos.mountSlug,
        mountMode: taskRepos.mountMode,
        branchName: taskRepos.branchName,
        baseRef: taskRepos.baseRef,
        worktreePath: taskRepos.worktreePath,
        repoSlug: repos.slug,
      })
      .from(taskRepos)
      .innerJoin(repos, eq(repos.id, taskRepos.repoId))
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

    const fullHandoff = buildFullProviderHandoff({
      taskId: task.id,
      taskTitle: task.title,
      allRuns: handoffRuns,
      mounts: mountedRows.map((m) => ({
        mountSlug: m.mountSlug,
        branchName: m.branchName,
        baseRef: m.baseRef,
        worktreePath: m.worktreePath,
      })),
      decisions: taskDecisions,
      artifacts: taskArtifacts,
      maxChars: 24_000,
    });

    const sourceRunCount = allRunRows.filter(
      (r) => !r.parentRunId && !isSideRunTrigger(r.triggerKind),
    ).length;

    const baseTitle = task.title.replace(/\s*\(cont\.?\)\s*$/i, "").trim();
    let suggestedTitle = baseTitle ? `${baseTitle} (cont.)` : "Continued task";
    let summaryMd =
      fullHandoff?.markdown?.trim() ||
      (task.specMd.trim()
        ? task.specMd.trim()
        : `Continuing work from task "${task.title}" (${task.id}).`);
    let usedUtilityModel = false;

    if (fullHandoff?.markdown) {
      const distillPrompt = [
        "Distill the following engineering task conversation into a crisp, high-signal handoff brief for continuing the work in a fresh conversation.",
        "Preserve the user's primary language (e.g., Chinese if the user wrote in Chinese, English if in English).",
        "Output EXACTLY two sections:",
        "TITLE: <concise continuation title, max 60 chars, no quotes>",
        "SUMMARY:",
        "<concise Markdown covering: 1) Goal, 2) Completed work & key decisions, 3) Relevant files / branches / state, 4) Open items & recommended next step>",
        "",
        "---",
        fullHandoff.markdown.slice(0, 20_000),
      ].join("\n");

      const distilled = await this.services.titles
        .completeUtilityText(distillPrompt, {
          preferredNodeId: task.preferredNodeId,
          preferredAgentId: task.defaultAgentId,
          maxOutputChars: 6_000,
          timeoutMs: 30_000,
          validate: (text: string) => text.trim().length >= 40,
        })
        .catch(() => null);

      if (distilled?.text) {
        const raw = distilled.text.trim();
        const titleMatch = /^TITLE:\s*(.+)$/im.exec(raw);
        const summaryMatch = /^SUMMARY:\s*([\s\S]+)$/im.exec(raw);
        if (titleMatch?.[1]?.trim()) {
          suggestedTitle = titleMatch[1]
            .trim()
            .replace(/^["'`]+|["'`]+$/g, "")
            .slice(0, 120);
        }
        if (summaryMatch?.[1]?.trim()) {
          summaryMd = summaryMatch[1].trim();
          usedUtilityModel = true;
        } else if (raw.length >= 40) {
          summaryMd = raw;
          usedUtilityModel = true;
        }
      }
    }

    return {
      sourceTaskId: task.id,
      suggestedTitle,
      summaryMd,
      sourceRunCount,
      usedUtilityModel,
      mountedRepos: mountedRows.map((m) => ({
        repoId: m.repoId,
        repoSlug: m.repoSlug,
        mountSlug: m.mountSlug,
        mountMode: m.mountMode === "direct" ? "direct" : "worktree",
        branchName: m.branchName,
      })),
    };
  }

  /**
   * Creates a fresh task seeded with a distilled handoff summary from `sourceTaskId`, optionally
   * mounting the source task's repositories and archiving the original long-running task.
   */
  async forkTask(sourceTaskId: string, input: ForkTaskInput): Promise<ForkTaskResult> {
    const sourceTask = this.ctx.db.select().from(tasks).where(eq(tasks.id, sourceTaskId)).get();
    if (!sourceTask) {
      throw new VaelError("NOT_FOUND", `Task '${sourceTaskId}' not found`);
    }

    const sourceMounts = this.ctx.db
      .select({
        repoId: taskRepos.repoId,
        nodeId: taskRepos.nodeId,
        mountSlug: taskRepos.mountSlug,
        mountMode: taskRepos.mountMode,
        branchName: taskRepos.branchName,
        repoSlug: repos.slug,
      })
      .from(taskRepos)
      .innerJoin(repos, eq(repos.id, taskRepos.repoId))
      .where(and(eq(taskRepos.taskId, sourceTaskId), eq(taskRepos.status, "mounted")))
      .all();

    const specSections = [
      `> Continued from task **${sourceTask.title}** (\`${sourceTask.id}\`).`,
      "",
      input.summaryMd.trim(),
    ].filter((part, idx, arr) => part.length > 0 || (idx > 0 && idx < arr.length - 1));

    const newTask = await this.createTask({
      title: input.title.trim(),
      specMd: specSections.join("\n"),
      defaultAgentId: input.defaultAgentId ?? sourceTask.defaultAgentId ?? undefined,
      defaultModel: input.defaultModel ?? sourceTask.defaultModel ?? undefined,
      preferredNodeId: sourceTask.preferredNodeId ?? undefined,
      providerOptions: {},
      initialRepos: [],
      autoStart: false,
      asyncStart: false,
      cwdScope: ".",
    });

    const mountedRepos: string[] = [];
    const skippedRepos: Array<{ slug: string; reason: string }> = [];

    if (input.mountStrategy !== "none" && sourceMounts.length > 0) {
      for (const m of sourceMounts) {
        try {
          const baseRef =
            input.mountStrategy === "reuse_branch" && m.branchName ? m.branchName : undefined;
          await this.mountTaskRepoDetailed(
            newTask.id,
            {
              repoRef: m.repoId,
              nodeId: m.nodeId,
              mountSlug: m.mountSlug,
              mountMode: input.mountStrategy === "reuse_branch" ? "worktree" : undefined,
              ...(baseRef ? { baseRef } : {}),
              fetchRemote: false,
            },
            { skipTitleRefinement: true },
          );
          mountedRepos.push(m.repoSlug);
        } catch (err) {
          skippedRepos.push({
            slug: m.repoSlug,
            reason: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    let sourceArchived = false;
    if (input.archiveSource && !isClosedTaskStatus(sourceTask.status)) {
      try {
        await this.closeTask(sourceTaskId, {
          mode: "completed",
          deleteBranches: false,
          force: false,
        });
        sourceArchived = true;
      } catch (err) {
        this.ctx.logger.warn(
          { err, sourceTaskId, newTaskId: newTask.id },
          "Forked task created, but archiving source task failed (dirty worktree or active run)",
        );
      }
    }

    const now = Date.now();
    this.ctx.uow.run(() => {
      this.ctx.insertEventInTx({
        taskId: newTask.id,
        type: "task.forked",
        payload: {
          sourceTaskId,
          targetTaskId: newTask.id,
          mountStrategy: input.mountStrategy,
          sourceArchived,
        },
        now,
      });
    });

    return {
      task: this.getTask(newTask.id),
      sourceTaskId,
      sourceArchived,
      mountedRepos,
      skippedRepos,
    };
  }
}
