import type {
  NodeCheckpointMountSpec,
  PermissionMode,
  RewindRepoPreview,
  RewindRunInput,
  RunCheckpointKind,
  RunCheckpointRecord,
  RunCheckpointRepoSnapshot,
  RunRecord,
  RunRewindPreview,
  RunRole,
  StartRunInput,
  TaskDetail,
  TaskRewindRecord,
  TaskRewindSessionMode,
  UndoRewindPreview,
} from "@vael/shared";
import { createPrefixedId, VaelError } from "@vael/shared";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import {
  decisions,
  providerSessions,
  runCheckpoints,
  runs,
  taskRepos,
  taskRewinds,
  tasks,
} from "../db/index.js";
import { LIVE_RUN_STATUSES } from "../run-lifecycle.js";
import { ControlPlaneService } from "./base.js";
import { parseStringRecord, type StartRunInternalOptions } from "./support.js";

function hasSubstantiveTranscript(raw: string | null): boolean {
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw) as { blocks?: unknown[]; summary?: unknown };
    if (Array.isArray(parsed.blocks) && parsed.blocks.length > 0) return true;
    if (typeof parsed.summary === "string" && parsed.summary.trim().length > 0) return true;
    return false;
  } catch {
    return raw.trim().length > 0;
  }
}

function isSettledOrSubstantiveRun(
  run: typeof runs.$inferSelect,
  transcriptJson: string | null,
): boolean {
  if (
    run.status === "completed" ||
    run.status === "waiting_decision" ||
    run.status === "waiting_children"
  ) {
    return true;
  }
  return Boolean(run.summary?.trim()) || hasSubstantiveTranscript(transcriptJson);
}

export class RewindService extends ControlPlaneService {
  hasPreRunCheckpoint(runId: string): boolean {
    return Boolean(
      this.ctx.db
        .select({ id: runCheckpoints.id })
        .from(runCheckpoints)
        .where(and(eq(runCheckpoints.runId, runId), eq(runCheckpoints.kind, "pre_run")))
        .get(),
    );
  }

  // --- Turn Checkpoints & Time-Travel ("Edit from here" + Multi-Repo Code Rollback) ---

  private mapCheckpointRow(row: typeof runCheckpoints.$inferSelect): RunCheckpointRecord {
    let reposList: RunCheckpointRepoSnapshot[] = [];
    try {
      const parsed = JSON.parse(row.reposJson) as unknown;
      if (Array.isArray(parsed)) reposList = parsed as RunCheckpointRepoSnapshot[];
    } catch {
      reposList = [];
    }
    return {
      id: row.id,
      taskId: row.taskId,
      runId: row.runId ?? null,
      kind: (row.kind as RunCheckpointKind) || "pre_run",
      repos: reposList,
      createdAt: row.createdAt,
    };
  }

  private mapTaskRewindRow(row: typeof taskRewinds.$inferSelect): TaskRewindRecord {
    return {
      id: row.id,
      taskId: row.taskId,
      targetRunId: row.targetRunId,
      replacementRunId: row.replacementRunId ?? null,
      restoredCheckpointId: row.restoredCheckpointId ?? null,
      safetyCheckpointId: row.safetyCheckpointId ?? null,
      codeRestored: row.codeRestored === 1,
      sessionMode: (row.sessionMode as TaskRewindSessionMode) || "context_replay",
      supersededCount: row.supersededCount ?? 0,
      undoneAt: row.undoneAt ?? null,
      createdAt: row.createdAt,
    };
  }

  listActiveTaskRewinds(taskId: string): TaskRewindRecord[] {
    return this.ctx.db
      .select()
      .from(taskRewinds)
      .where(and(eq(taskRewinds.taskId, taskId), isNull(taskRewinds.undoneAt)))
      .orderBy(asc(taskRewinds.createdAt))
      .all()
      .map((r) => this.mapTaskRewindRow(r));
  }

  async captureTaskCheckpoint(
    taskId: string,
    runId: string | null,
    kind: RunCheckpointKind,
    options?: { shouldPersist?: () => boolean },
  ): Promise<RunCheckpointRecord> {
    const checkpointId = createPrefixedId("ckpt");
    const mounted = this.ctx.db
      .select()
      .from(taskRepos)
      .where(and(eq(taskRepos.taskId, taskId), eq(taskRepos.status, "mounted")))
      .all();

    // Load the latest checkpoint for this task so unchanged mounts can reuse their previous
    // snapshot commit & ref idempotently instead of creating duplicate Git refs every turn.
    const latestCkptRow = this.ctx.db
      .select()
      .from(runCheckpoints)
      .where(eq(runCheckpoints.taskId, taskId))
      .orderBy(desc(runCheckpoints.createdAt), desc(runCheckpoints.id))
      .get();
    const prevByMountId = new Map<string, RunCheckpointRepoSnapshot>();
    if (latestCkptRow) {
      for (const snap of this.mapCheckpointRow(latestCkptRow).repos) {
        if (!snap.skippedReason && snap.treeSha && snap.snapshotCommitSha && snap.refName) {
          prevByMountId.set(snap.mountId, snap);
        }
      }
    }

    const byNode = new Map<string, NodeCheckpointMountSpec[]>();
    for (const m of mounted) {
      const list = byNode.get(m.nodeId) ?? [];
      const prev = prevByMountId.get(m.id);
      list.push({
        mountId: m.id,
        mountSlug: m.mountSlug,
        nodeId: m.nodeId,
        worktreePath: m.worktreePath,
        branchName: m.branchName,
        ...(prev?.treeSha && prev.snapshotCommitSha && prev.refName
          ? {
              previousSnapshot: {
                headSha: prev.headSha,
                treeSha: prev.treeSha,
                snapshotCommitSha: prev.snapshotCommitSha,
                refName: prev.refName,
                ...(prev.submodules && prev.submodules.length > 0
                  ? { submodules: prev.submodules }
                  : {}),
              },
            }
          : {}),
      });
      byNode.set(m.nodeId, list);
    }

    if (options?.shouldPersist && !options.shouldPersist()) {
      return {
        id: checkpointId,
        taskId,
        runId,
        kind,
        repos: [],
        createdAt: Date.now(),
      };
    }

    const perNodeSnapshots = await Promise.all(
      [...byNode.entries()].map(async ([nodeId, mounts]): Promise<RunCheckpointRepoSnapshot[]> => {
        if (options?.shouldPersist && !options.shouldPersist()) {
          return [];
        }
        const exec = this.ctx.executors.get(nodeId);
        const supportsCheckpoints =
          Boolean(exec?.captureCheckpoint) &&
          this.services.nodes.hasNodeCapability(nodeId, "checkpoints.rewind.v1");
        if (exec?.captureCheckpoint && supportsCheckpoints) {
          const res = await exec.captureCheckpoint({ taskId, checkpointId, mounts });
          return res.repos;
        }
        return mounts.map((m) => ({
          mountId: m.mountId,
          mountSlug: m.mountSlug,
          nodeId: m.nodeId,
          worktreePath: m.worktreePath,
          branchName: m.branchName,
          headSha: null,
          treeSha: null,
          snapshotCommitSha: null,
          refName: null,
          skippedReason: exec ? "unsupported_node" : "node_offline",
        }));
      }),
    );
    const snapshots = perNodeSnapshots.flat();

    this.services.tasks.recordMountHeadShas(
      snapshots.map((s) => ({ mountId: s.mountId, headSha: s.headSha })),
    );

    const now = Date.now();
    if (!options?.shouldPersist || options.shouldPersist()) {
      this.ctx.db
        .insert(runCheckpoints)
        .values({
          id: checkpointId,
          taskId,
          runId,
          kind,
          reposJson: JSON.stringify(snapshots),
          createdAt: now,
        })
        .run();
    }

    return {
      id: checkpointId,
      taskId,
      runId,
      kind,
      repos: snapshots,
      createdAt: now,
    };
  }

  /**
   * Returns true only when every superseded run never started executing a prompt turn on the
   * provider, guaranteeing that the existing warm ACP session on the node is completely untouched
   * and safe to reuse (e.g. cancelled before dispatch/start, or failed during ACP option validation
   * before `session/prompt`).
   */
  private areSupersededRunsUndispatched(
    syncedUntilSeq: number,
    supersededRuns: readonly (typeof runs.$inferSelect)[],
  ): boolean {
    if (supersededRuns.length === 0) return false;
    const transcriptMap = this.ctx.getRunTranscriptJsonMap(supersededRuns);
    for (const r of supersededRuns) {
      if (r.startedAt !== null) return false;
      if (r.lastNodeEventSeq > 0) return false;
      if (r.status !== "cancelled" && r.status !== "failed") return false;
      if (r.providerCursorBefore) return false;
      if (
        r.summary?.trim() ||
        hasSubstantiveTranscript(transcriptMap.get(r.id) ?? r.transcriptJson)
      ) {
        return false;
      }
      const startSeq = this.services.runs.admissionSeq(r.id);
      if (startSeq > 0 && syncedUntilSeq >= startSeq) return false;
    }
    return true;
  }

  private async restoreCheckpointRecord(checkpoint: RunCheckpointRecord): Promise<void> {
    const byNode = new Map<string, RunCheckpointRepoSnapshot[]>();
    for (const snap of checkpoint.repos) {
      const list = byNode.get(snap.nodeId) ?? [];
      list.push(snap);
      byNode.set(snap.nodeId, list);
    }

    for (const [nodeId, snapshots] of byNode.entries()) {
      const exec = this.ctx.executors.get(nodeId);
      if (!exec?.restoreCheckpoint) {
        const hasGitSnap = snapshots.some((s) => !s.skippedReason && s.treeSha);
        if (hasGitSnap) {
          throw new VaelError(
            "NODE_OFFLINE",
            `Execution node '${nodeId}' must be online to restore workspace code snapshots`,
          );
        }
        continue;
      }
      if (snapshots.some((s) => !s.skippedReason && s.treeSha)) {
        this.services.nodes.assertNodeCapability(
          nodeId,
          "checkpoints.rewind.v1",
          "workspace checkpoint restore",
        );
      }
      await exec.restoreCheckpoint({ taskId: checkpoint.taskId, snapshots });
    }
    this.services.tasks.recordMountHeadShas(
      checkpoint.repos.map((s) => ({ mountId: s.mountId, headSha: s.headSha })),
    );
  }

  private findPreRunCheckpointForRun(runRow: typeof runs.$inferSelect): RunCheckpointRecord | null {
    const direct = this.ctx.db
      .select()
      .from(runCheckpoints)
      .where(and(eq(runCheckpoints.runId, runRow.id), eq(runCheckpoints.kind, "pre_run")))
      .orderBy(desc(runCheckpoints.createdAt))
      .get();
    if (direct) return this.mapCheckpointRow(direct);

    // Walk retry chain back to root in case target was an attempt inheriting the original turn's checkpoint
    let currId = runRow.retriedFromRunId;
    const seen = new Set<string>([runRow.id]);
    while (currId && !seen.has(currId)) {
      seen.add(currId);
      const ckpt = this.ctx.db
        .select()
        .from(runCheckpoints)
        .where(and(eq(runCheckpoints.runId, currId), eq(runCheckpoints.kind, "pre_run")))
        .orderBy(desc(runCheckpoints.createdAt))
        .get();
      if (ckpt) return this.mapCheckpointRow(ckpt);
      const parent = this.ctx.db.select().from(runs).where(eq(runs.id, currId)).get();
      currId = parent?.retriedFromRunId ?? null;
    }
    return null;
  }

  private async inspectCheckpointRecordDiff(
    taskId: string,
    checkpoint: RunCheckpointRecord,
  ): Promise<{ repos: RewindRepoPreview[]; warnings: string[]; hasCodeChanges: boolean }> {
    const warnings: string[] = [];
    const repoPreviews: RewindRepoPreview[] = [];

    const mountedNow = this.ctx.db
      .select()
      .from(taskRepos)
      .where(and(eq(taskRepos.taskId, taskId), eq(taskRepos.status, "mounted")))
      .all();

    const byNode = new Map<string, RunCheckpointRepoSnapshot[]>();
    for (const snap of checkpoint.repos) {
      const list = byNode.get(snap.nodeId) ?? [];
      list.push(snap);
      byNode.set(snap.nodeId, list);
    }

    for (const [nodeId, snapshots] of byNode.entries()) {
      const exec = this.ctx.executors.get(nodeId);
      if (exec?.inspectCheckpointDiff) {
        const diffRes = await exec.inspectCheckpointDiff({ taskId, snapshots });
        repoPreviews.push(...diffRes.repos);
      } else {
        for (const snap of snapshots) {
          repoPreviews.push({
            mountSlug: snap.mountSlug,
            nodeId: snap.nodeId,
            hasChanges: false,
            changedFilesCount: 0,
            headChanged: false,
            pushedAheadOfCheckpoint: false,
            skippedReason: exec ? "unsupported_node" : "node_offline",
            mountedAfterCheckpoint: false,
          });
        }
      }
    }

    const snapSlugs = new Set(checkpoint.repos.map((s) => s.mountSlug));
    for (const m of mountedNow) {
      if (m.mountMode === "direct") {
        warnings.push(
          `Repository '${m.mountSlug}' is mounted directly to your local checkout; restoring code will overwrite local files in that directory.`,
        );
      }
      if (!snapSlugs.has(m.mountSlug)) {
        repoPreviews.push({
          mountSlug: m.mountSlug,
          nodeId: m.nodeId,
          hasChanges: false,
          changedFilesCount: 0,
          headChanged: false,
          pushedAheadOfCheckpoint: false,
          skippedReason: null,
          mountedAfterCheckpoint: true,
        });
        warnings.push(
          `Repository '${m.mountSlug}' was mounted after this snapshot; it will remain mounted.`,
        );
      }
    }

    for (const r of repoPreviews) {
      if (r.pushedAheadOfCheckpoint) {
        warnings.push(
          `Repository '${r.mountSlug}' has commits already pushed to remote after this snapshot. Rolling back will move your local branch behind remote.`,
        );
      }
      if (r.skippedReason === "non_git") {
        warnings.push(
          `Directory '${r.mountSlug}' is not a Git repository; its files cannot be automatically rolled back.`,
        );
      } else if (r.skippedReason === "node_offline") {
        warnings.push(
          `Node '${r.nodeId}' is currently offline; repository '${r.mountSlug}' cannot be inspected or restored until it reconnects.`,
        );
      }
    }

    return {
      repos: repoPreviews,
      warnings,
      hasCodeChanges: repoPreviews.some((r) => r.hasChanges),
    };
  }

  private evaluateRewindUndoEligibility(row: typeof taskRewinds.$inferSelect): {
    canUndo: boolean;
    reason: string | null;
  } {
    if (row.undoneAt !== null) {
      return { canUndo: false, reason: `Rewind '${row.id}' has already been undone.` };
    }
    const task = this.ctx.db.select().from(tasks).where(eq(tasks.id, row.taskId)).get();
    if (!task || task.status === "completed" || task.status === "killed") {
      return { canUndo: false, reason: "Cannot undo a rewind on a closed task." };
    }

    const activeRewinds = this.ctx.db
      .select()
      .from(taskRewinds)
      .where(and(eq(taskRewinds.taskId, row.taskId), isNull(taskRewinds.undoneAt)))
      .orderBy(asc(taskRewinds.createdAt), asc(taskRewinds.id))
      .all();
    const latestActiveRewind = activeRewinds.at(-1);
    if (latestActiveRewind && latestActiveRewind.id !== row.id) {
      return {
        canUndo: false,
        reason: "A newer rewind has already occurred on this task.",
      };
    }

    const activeTopLevelRuns = this.ctx.db
      .select()
      .from(runs)
      .where(
        and(
          eq(runs.taskId, row.taskId),
          isNull(runs.supersededByRewindId),
          isNull(runs.parentRunId),
        ),
      )
      .orderBy(asc(runs.createdAt), asc(runs.id))
      .all();

    const latestTopLevel = activeTopLevelRuns.at(-1);
    if (row.replacementRunId) {
      if (!latestTopLevel) {
        return {
          canUndo: false,
          reason: "The replacement turn for this rewind is no longer on the active timeline.",
        };
      }
      const runById = new Map(activeTopLevelRuns.map((r) => [r.id, r]));
      let cursor: typeof latestTopLevel | undefined = latestTopLevel;
      let matchesReplacementChain = false;
      const visited = new Set<string>();
      while (cursor && !visited.has(cursor.id)) {
        visited.add(cursor.id);
        if (cursor.id === row.replacementRunId) {
          matchesReplacementChain = true;
          break;
        }
        cursor = cursor.retriedFromRunId ? runById.get(cursor.retriedFromRunId) : undefined;
      }
      if (!matchesReplacementChain) {
        return {
          canUndo: false,
          reason: "Cannot undo because newer turns have been added after this rewind.",
        };
      }
    } else if (latestTopLevel && latestTopLevel.createdAt >= row.createdAt) {
      return {
        canUndo: false,
        reason: "Cannot undo because newer turns have been added after this rewind.",
      };
    }

    return { canUndo: true, reason: null };
  }

  async getRunRewindPreview(runId: string): Promise<RunRewindPreview> {
    const target = this.ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
    if (!target) {
      throw new VaelError("NOT_FOUND", `Run '${runId}' not found`);
    }
    if (target.supersededByRewindId) {
      throw new VaelError("CONFLICT", `Run '${runId}' has already been superseded by a rewind`);
    }
    if (target.parentRunId) {
      throw new VaelError(
        "VALIDATION_ERROR",
        "Edit from here is supported on top-level turns only",
      );
    }

    const activeRuns = this.ctx.db
      .select()
      .from(runs)
      .where(and(eq(runs.taskId, target.taskId), isNull(runs.supersededByRewindId)))
      .orderBy(asc(runs.createdAt), asc(runs.id))
      .all();

    const targetIndex = activeRuns.findIndex((r) => r.id === target.id);
    const supersededRuns = targetIndex >= 0 ? activeRuns.slice(targetIndex) : [target];
    const topLevelUpToTarget = activeRuns
      .slice(0, targetIndex >= 0 ? targetIndex + 1 : 1)
      .filter((r) => !r.parentRunId && !r.retriedFromRunId);
    const turnNumber = Math.max(1, topLevelUpToTarget.length);

    const checkpoint = this.findPreRunCheckpointForRun(target);
    let warnings: string[] = [];
    let repoPreviews: RewindRepoPreview[] = [];
    let hasCodeChanges = false;

    const mountedNow = this.ctx.db
      .select()
      .from(taskRepos)
      .where(and(eq(taskRepos.taskId, target.taskId), eq(taskRepos.status, "mounted")))
      .all();

    if (checkpoint) {
      const inspected = await this.inspectCheckpointRecordDiff(target.taskId, checkpoint);
      repoPreviews = inspected.repos;
      warnings = inspected.warnings;
      hasCodeChanges = inspected.hasCodeChanges;
    } else if (mountedNow.length > 0) {
      warnings.push(
        "No pre-turn code snapshot was recorded for this legacy turn; code files cannot be rolled back automatically.",
      );
    }

    const existingSession = this.ctx.db
      .select()
      .from(providerSessions)
      .where(
        and(
          eq(providerSessions.taskId, target.taskId),
          eq(providerSessions.nodeId, target.nodeId),
          eq(providerSessions.alias, target.alias),
          eq(providerSessions.agentId, target.agentId),
          eq(providerSessions.model, target.model),
        ),
      )
      .get();

    const canAcpFork = Boolean(target.providerCursorBefore && existingSession);
    const canReuseWarmSession = Boolean(
      !canAcpFork &&
        existingSession &&
        this.areSupersededRunsUndispatched(existingSession.syncedUntilSeq, supersededRuns),
    );
    const sessionMode: TaskRewindSessionMode = canAcpFork
      ? "acp_fork"
      : canReuseWarmSession
        ? "session_reuse"
        : "context_replay";

    return {
      runId: target.id,
      taskId: target.taskId,
      turnNumber,
      checkpointId: checkpoint?.id ?? null,
      hasCodeChanges,
      supersededRunCount: supersededRuns.length,
      sessionMode,
      repos: repoPreviews,
      warnings,
    };
  }

  async getUndoRewindPreview(rewindId: string): Promise<UndoRewindPreview> {
    const row = this.ctx.db.select().from(taskRewinds).where(eq(taskRewinds.id, rewindId)).get();
    if (!row) {
      throw new VaelError("NOT_FOUND", `Rewind '${rewindId}' not found`);
    }

    const { canUndo, reason } = this.evaluateRewindUndoEligibility(row);
    let repos: RewindRepoPreview[] = [];
    let warnings: string[] = [];
    let hasCodeChanges = false;

    if (canUndo && row.safetyCheckpointId) {
      const safetyRow = this.ctx.db
        .select()
        .from(runCheckpoints)
        .where(eq(runCheckpoints.id, row.safetyCheckpointId))
        .get();
      if (safetyRow) {
        const inspected = await this.inspectCheckpointRecordDiff(
          row.taskId,
          this.mapCheckpointRow(safetyRow),
        );
        repos = inspected.repos;
        warnings = inspected.warnings;
        hasCodeChanges = inspected.hasCodeChanges;
      }
    }

    return {
      rewindId: row.id,
      taskId: row.taskId,
      canUndo,
      reason,
      codeRestored: row.codeRestored === 1,
      hasCodeChanges,
      repos,
      warnings,
    };
  }

  async rewindFromRun(
    runId: string,
    input: RewindRunInput,
  ): Promise<{ rewind: TaskRewindRecord; run: RunRecord }> {
    const initialTarget = this.ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
    if (!initialTarget) {
      throw new VaelError("NOT_FOUND", `Run '${runId}' not found`);
    }

    const committed = await this.ctx.withTaskLock(initialTarget.taskId, async () => {
      const target = this.ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
      if (!target) {
        throw new VaelError("NOT_FOUND", `Run '${runId}' not found`);
      }
      if (target.supersededByRewindId) {
        throw new VaelError("CONFLICT", `Run '${runId}' has already been superseded by a rewind`);
      }
      if (target.parentRunId) {
        throw new VaelError(
          "VALIDATION_ERROR",
          "Edit from here is supported on top-level turns only",
        );
      }

      const task = this.ctx.db.select().from(tasks).where(eq(tasks.id, target.taskId)).get();
      if (!task) {
        throw new VaelError("NOT_FOUND", `Task '${target.taskId}' not found`);
      }
      if (task.status === "completed" || task.status === "killed") {
        throw new VaelError("CONFLICT", `Cannot rewind closed task '${task.id}'`);
      }

      // 1. Cancel any currently executing runs in this task before mutating workspace/state
      const liveRuns = this.ctx.db
        .select()
        .from(runs)
        .where(
          and(
            eq(runs.taskId, task.id),
            isNull(runs.supersededByRewindId),
            inArray(runs.status, [...LIVE_RUN_STATUSES]),
          ),
        )
        .all();
      for (const live of liveRuns) {
        await this.services.runs.cancelRun(live.id);
      }

      // 2. Snapshot current state as a safety net so this rewind is always undoable
      const safetyCheckpoint = await this.captureTaskCheckpoint(task.id, null, "pre_rewind");

      // 3. Optionally restore the target turn's pre-run multi-repo checkpoint
      const targetCheckpoint = this.findPreRunCheckpointForRun(target);
      let codeRestored = false;
      if (input.restoreCode && targetCheckpoint) {
        await this.restoreCheckpointRecord(targetCheckpoint);
        codeRestored = true;
      }

      // Reuse the exact workspace state already known right now as the replacement run's
      // `pre_run` checkpoint so `deliverStartRun` does not re-snapshot identical trees 150ms later.
      const preRunReposForReplacement: RunCheckpointRepoSnapshot[] =
        codeRestored && targetCheckpoint
          ? safetyCheckpoint.repos.map((safetySnap) => {
              const restoredSnap = targetCheckpoint.repos.find(
                (t) =>
                  t.mountSlug === safetySnap.mountSlug &&
                  t.nodeId === safetySnap.nodeId &&
                  !t.skippedReason &&
                  Boolean(t.treeSha),
              );
              return restoredSnap ?? safetySnap;
            })
          : safetyCheckpoint.repos;

      const activeRuns = this.ctx.db
        .select()
        .from(runs)
        .where(and(eq(runs.taskId, task.id), isNull(runs.supersededByRewindId)))
        .orderBy(asc(runs.createdAt), asc(runs.id))
        .all();
      const targetIndex = activeRuns.findIndex((r) => r.id === target.id);
      const priorRuns = targetIndex > 0 ? activeRuns.slice(0, targetIndex) : [];
      const supersededRuns = targetIndex >= 0 ? activeRuns.slice(targetIndex) : [target];
      const supersededRunIds = supersededRuns.map((r) => r.id);

      const effectiveAgentId = input.agentId?.trim() || target.agentId;
      const effectiveModel = input.model?.trim() || target.model;
      const effectiveProfileId = input.profileId ?? target.profileId ?? undefined;
      const effectivePermissionMode =
        input.permissionMode ?? ((target.permissionMode as PermissionMode) || "auto_edits");
      const effectiveProviderOptions =
        input.providerOptions ?? parseStringRecord(target.providerOptionsJson);
      const effectiveCwdScope = input.cwdScope ?? target.cwdScope;

      const sameBrain = effectiveAgentId === target.agentId && effectiveModel === target.model;
      const existingSession = sameBrain
        ? this.ctx.db
            .select()
            .from(providerSessions)
            .where(
              and(
                eq(providerSessions.taskId, task.id),
                eq(providerSessions.nodeId, target.nodeId),
                eq(providerSessions.alias, target.alias),
                eq(providerSessions.agentId, effectiveAgentId),
                eq(providerSessions.model, effectiveModel),
              ),
            )
            .get()
        : undefined;

      const canAcpFork = Boolean(sameBrain && target.providerCursorBefore && existingSession);
      const canReuseWarmSession = Boolean(
        !canAcpFork &&
          sameBrain &&
          existingSession &&
          this.areSupersededRunsUndispatched(existingSession.syncedUntilSeq, supersededRuns),
      );
      const sessionMode: TaskRewindSessionMode = canAcpFork
        ? "acp_fork"
        : canReuseWarmSession
          ? "session_reuse"
          : "context_replay";
      const priorContextMd = canReuseWarmSession
        ? null
        : this.services.prompts.buildPriorConversationContextMd(task.id, priorRuns);

      const prevSessions = this.ctx.db
        .select()
        .from(providerSessions)
        .where(eq(providerSessions.taskId, task.id))
        .all();

      const replacementInput: StartRunInput = {
        profileId: effectiveProfileId,
        nodeId: target.nodeId,
        alias: target.alias,
        role: target.role as RunRole,
        triggerKind: "user",
        agentId: effectiveAgentId,
        model: effectiveModel,
        cwdScope: effectiveCwdScope,
        prompt: input.prompt,
        attachmentIds: input.attachmentIds,
        references: input.references,
        permissionMode: effectivePermissionMode,
        readOnly: target.readOnly === 1,
        providerOptions: effectiveProviderOptions,
        reuseSession: canReuseWarmSession,
      };

      const rewindId = createPrefixedId("rw");
      const now = Date.now();
      const replacementInternalOptions: StartRunInternalOptions = {
        ...(canAcpFork && existingSession && target.providerCursorBefore
          ? {
              forkFromSessionId: existingSession.providerSessionId,
              forkCursorId: target.providerCursorBefore,
              forkFallbackContextMd: priorContextMd,
            }
          : canReuseWarmSession
            ? {}
            : {
                initialDeltaContextMd: priorContextMd,
              }),
        afterRunInsertInTx: (replacementRunId, insertedAt) => {
          this.ctx.db
            .update(taskRewinds)
            .set({ replacementRunId })
            .where(eq(taskRewinds.id, rewindId))
            .run();
          this.ctx.db
            .update(tasks)
            .set({ titleOriginLocked: 0 })
            .where(eq(tasks.id, task.id))
            .run();

          if (!target.parentRunId) {
            this.ctx.db
              .insert(runCheckpoints)
              .values({
                id: createPrefixedId("ckpt"),
                taskId: task.id,
                runId: replacementRunId,
                kind: "pre_run",
                reposJson: JSON.stringify(preRunReposForReplacement),
                createdAt: insertedAt,
              })
              .run();
          }
        },
      };

      const prepared = this.services.runs.prepareRunAdmission(
        task,
        replacementInput,
        replacementInternalOptions,
      );

      const admission = this.ctx.uow.run((tx) => {
        if (supersededRunIds.length > 0) {
          this.ctx.db
            .update(runs)
            .set({
              supersededByRewindId: rewindId,
              waitingForRunIdsJson: "[]",
            })
            .where(inArray(runs.id, supersededRunIds))
            .run();

          this.ctx.db
            .update(decisions)
            .set({ status: "dismissed", answeredAt: now })
            .where(
              and(
                eq(decisions.taskId, task.id),
                eq(decisions.status, "pending"),
                inArray(decisions.runId, supersededRunIds),
              ),
            )
            .run();
        }

        // Clear stale post-rewind provider sessions for this alias when neither forking nor reusing
        if (!canAcpFork && !canReuseWarmSession) {
          this.ctx.db
            .delete(providerSessions)
            .where(
              and(eq(providerSessions.taskId, task.id), eq(providerSessions.alias, target.alias)),
            )
            .run();
        }

        this.ctx.db
          .insert(taskRewinds)
          .values({
            id: rewindId,
            taskId: task.id,
            targetRunId: target.id,
            replacementRunId: null,
            restoredCheckpointId: codeRestored && targetCheckpoint ? targetCheckpoint.id : null,
            safetyCheckpointId: safetyCheckpoint.id,
            codeRestored: codeRestored ? 1 : 0,
            sessionMode,
            supersededCount: supersededRunIds.length,
            prevSessionsJson: JSON.stringify(prevSessions),
            undoneAt: null,
            createdAt: now,
          })
          .run();

        tx.event({
          taskId: task.id,
          runId: target.id,
          nodeId: target.nodeId,
          type: "task.rewound",
          payload: {
            rewindId,
            targetRunId: target.id,
            supersededCount: supersededRunIds.length,
            codeRestored,
            sessionMode,
          },
          now,
        });

        return this.services.runs.admitRunInTx(
          tx,
          task,
          prepared,
          replacementInput,
          replacementInternalOptions,
        );
      });

      const updatedRewind = this.ctx.db
        .select()
        .from(taskRewinds)
        .where(eq(taskRewinds.id, rewindId))
        .get();

      const transcriptMap = this.ctx.getRunTranscriptJsonMap(supersededRuns);
      const shouldRefineTitle = supersededRuns.some((r) =>
        isSettledOrSubstantiveRun(r, transcriptMap.get(r.id) ?? r.transcriptJson),
      );

      return {
        taskId: task.id,
        nodeId: admission.nodeId,
        runId: admission.runId,
        shouldRefineTitle,
        rewind: updatedRewind
          ? this.mapTaskRewindRow(updatedRewind)
          : {
              id: rewindId,
              taskId: task.id,
              targetRunId: target.id,
              replacementRunId: admission.runId,
              restoredCheckpointId: codeRestored && targetCheckpoint ? targetCheckpoint.id : null,
              safetyCheckpointId: safetyCheckpoint.id,
              codeRestored,
              sessionMode,
              supersededCount: supersededRunIds.length,
              undoneAt: null,
              createdAt: now,
            },
      };
    });

    // Deliver outside the task lock so concurrent Stop or task actions are never blocked by
    // outbox delivery of the replacement run.
    await this.services.outbox.flushNodeOutbox(committed.nodeId, { taskId: committed.taskId });
    const dispatchError = this.services.runs.takeDispatchError(committed.runId);
    if (dispatchError) {
      throw dispatchError;
    }

    if (committed.shouldRefineTitle) {
      this.services.titles.scheduleRefinementCheck(committed.taskId, "rewind");
    }

    return {
      rewind: committed.rewind,
      run: this.services.runs.getRun(committed.runId),
    };
  }

  async undoRewind(rewindId: string): Promise<{ rewind: TaskRewindRecord; task: TaskDetail }> {
    const initial = this.ctx.db
      .select()
      .from(taskRewinds)
      .where(eq(taskRewinds.id, rewindId))
      .get();
    if (!initial) {
      throw new VaelError("NOT_FOUND", `Rewind '${rewindId}' not found`);
    }

    return this.ctx.withTaskLock(initial.taskId, async () => {
      const row = this.ctx.db.select().from(taskRewinds).where(eq(taskRewinds.id, rewindId)).get();
      if (!row) {
        throw new VaelError("NOT_FOUND", `Rewind '${rewindId}' not found`);
      }
      const eligibility = this.evaluateRewindUndoEligibility(row);
      if (!eligibility.canUndo) {
        throw new VaelError(
          "CONFLICT",
          eligibility.reason ?? `Rewind '${rewindId}' cannot be undone`,
        );
      }

      // Cancel any currently active runs on this task
      const liveRuns = this.ctx.db
        .select()
        .from(runs)
        .where(
          and(
            eq(runs.taskId, row.taskId),
            isNull(runs.supersededByRewindId),
            inArray(runs.status, [...LIVE_RUN_STATUSES]),
          ),
        )
        .all();
      for (const live of liveRuns) {
        await this.services.runs.cancelRun(live.id);
      }

      // Restore the pre-rewind safety checkpoint if code was rolled back OR the replacement run
      // modified workspace files, ensuring code and conversation never diverge.
      let restoredCodeOnUndo = false;
      if (row.safetyCheckpointId) {
        const safetyRow = this.ctx.db
          .select()
          .from(runCheckpoints)
          .where(eq(runCheckpoints.id, row.safetyCheckpointId))
          .get();
        if (safetyRow) {
          const safetyCheckpoint = this.mapCheckpointRow(safetyRow);
          if (row.codeRestored === 1) {
            await this.restoreCheckpointRecord(safetyCheckpoint);
            restoredCodeOnUndo = true;
          } else {
            const diff = await this.inspectCheckpointRecordDiff(row.taskId, safetyCheckpoint);
            if (diff.hasCodeChanges) {
              await this.restoreCheckpointRecord(safetyCheckpoint);
              restoredCodeOnUndo = true;
            }
          }
        }
      }

      const now = Date.now();
      const undoMarker = `undo_${rewindId}`;

      let savedSessions: Array<typeof providerSessions.$inferSelect> = [];
      try {
        const parsed = JSON.parse(row.prevSessionsJson) as unknown;
        if (Array.isArray(parsed)) {
          savedSessions = parsed as Array<typeof providerSessions.$inferSelect>;
        }
      } catch {
        savedSessions = [];
      }

      this.ctx.uow.run(() => {
        // Archive runs created by or after this rewind
        const postRewindRuns = this.ctx.db
          .select()
          .from(runs)
          .where(and(eq(runs.taskId, row.taskId), isNull(runs.supersededByRewindId)))
          .all()
          .filter((r) => r.id === row.replacementRunId || r.createdAt >= row.createdAt);

        if (postRewindRuns.length > 0) {
          this.ctx.db
            .update(runs)
            .set({ supersededByRewindId: undoMarker })
            .where(
              inArray(
                runs.id,
                postRewindRuns.map((r) => r.id),
              ),
            )
            .run();
        }

        // Restore all runs superseded by this rewind back to the active timeline
        this.ctx.db
          .update(runs)
          .set({ supersededByRewindId: null })
          .where(and(eq(runs.taskId, row.taskId), eq(runs.supersededByRewindId, rewindId)))
          .run();

        // Restore saved provider_sessions so continuing resumes the original session seamlessly
        if (savedSessions.length > 0) {
          this.ctx.db.delete(providerSessions).where(eq(providerSessions.taskId, row.taskId)).run();
          for (const s of savedSessions) {
            this.ctx.db
              .insert(providerSessions)
              .values({
                id: s.id,
                taskId: s.taskId,
                nodeId: s.nodeId,
                alias: s.alias,
                agentId: s.agentId,
                model: s.model,
                providerSessionId: s.providerSessionId,
                syncedUntilSeq: s.syncedUntilSeq,
                profilesFingerprint: s.profilesFingerprint ?? null,
                lastActiveAt: s.lastActiveAt,
              })
              .run();
          }
        }

        this.ctx.db
          .update(taskRewinds)
          .set({ undoneAt: now })
          .where(eq(taskRewinds.id, rewindId))
          .run();
        this.ctx.db
          .update(tasks)
          .set({ titleOriginLocked: 0 })
          .where(eq(tasks.id, row.taskId))
          .run();

        this.ctx.insertEventInTx({
          taskId: row.taskId,
          runId: row.targetRunId,
          nodeId: null,
          type: "task.rewind_undone",
          payload: {
            rewindId,
            targetRunId: row.targetRunId,
            codeRestored: restoredCodeOnUndo,
          },
          now,
        });
      });

      const updated = this.ctx.db
        .select()
        .from(taskRewinds)
        .where(eq(taskRewinds.id, rewindId))
        .get();
      this.services.titles.scheduleRefinementCheck(row.taskId, "rewind");
      return {
        rewind: updated
          ? this.mapTaskRewindRow(updated)
          : this.mapTaskRewindRow({ ...row, undoneAt: now }),
        task: this.services.tasks.getTask(row.taskId),
      };
    });
  }
}
