import path from "node:path";
import type {
  AgentConfigOption,
  AttachmentRecord,
  NodeExecutor,
  NodeMcpServerSpec,
  NodeRunAttachment,
  NormalizedRunEvent,
  PendingElicitationRequest,
  PendingPermissionRequest,
  PermissionMode,
  ProviderSessionRecord,
  RespondPermissionInput,
  RespondRunElicitationInput,
  RunIndexItem,
  RunLiveSnapshot,
  RunRecord,
  RunRole,
  RunRoutingSource,
  RunStatus,
  RunStreamMessage,
  RunStreamOp,
  RunToolCallRecord,
  RunTranscript,
  RunTriggerKind,
  StartRunInput,
  TaskDetail,
  UpdateRunPermissionModeInput,
  UpdateRunPermissionModeResult,
  VaelEvent,
} from "@vael/shared";
import {
  appendDeltaOp,
  BRAND,
  compactTranscriptForResponse,
  createPrefixedId,
  formatAcpOptionError,
  getTranscriptTools,
  hydrateToolCallWithColdPayload,
  hydrateTranscriptWithColdPayloads,
  isSideRunTrigger,
  parseStoredTranscript,
  portRangeForSlot,
  reconcileAcpConfigOptions,
  sanitizeStoredAcpOptions,
  serializeTranscriptForStorage,
  slugify,
  stripMarkdownToPlainText,
  TranscriptAccumulator,
  VaelError,
} from "@vael/shared";
import { KeyedAsyncLock } from "@vael/shared/locks";
import { and, asc, desc, eq, inArray, isNull, or } from "drizzle-orm";
import { buildWorkspaceAttachmentRelPath } from "../attachments.js";
import type { outboxCommands } from "../db/index.js";
import {
  attachments,
  decisions,
  events,
  nodeAgentConfigs,
  portSlots,
  processGroups,
  providerSessions,
  repos,
  runCheckpoints,
  runJournal,
  runs,
  taskRepos,
  tasks,
} from "../db/index.js";
import type { ProviderHandoffMetadata } from "../handoff.js";
import { integrationActivity, type RunJournalOp } from "../integration-reply.js";
import { deriveRunRouting } from "../routing.js";
import type { CancelRunCommandPayload, StartRunCommandPayload } from "../run-dispatcher.js";
import {
  canTransitionRun,
  isLiveRunStatus,
  isTerminalRunStatus,
  LIVE_RUN_STATUSES,
  taskStatusAfterRunFailure,
  terminalRunPatch,
} from "../run-lifecycle.js";
import { deriveRunToken, loadOrCreateRunTokenKey } from "../runtime-security.js";
import type { UnitOfWorkTx } from "../uow.js";
import { ControlPlaneService } from "./base.js";
import type { RunIngestionContext, RunTokenClaims, StartRunInternalOptions } from "./support.js";
import {
  capToolEventPayload,
  createRunIngestionContext,
  hashRunToken,
  parseConfigOptions,
  parseJsonArray,
  parseJsonRecord,
  parseStringRecord,
} from "./support.js";

/** Live stream ops are coalesced per run for this long before a `vael.runStream` broadcast. */
const STREAM_COALESCE_MS = 28;
/** Bounded per-run stream history retained in memory for incremental client resume. */
const MAX_STREAM_HISTORY_MESSAGES = 256;
const MAX_STREAM_HISTORY_CHARS = 256_000;
/** Buffered text deltas are journaled (and acked to the node) at least this often... */
const JOURNAL_FLUSH_MS = 1_000;
/** ...or as soon as this many characters are buffered. */
const JOURNAL_FLUSH_CHARS = 8_000;

type CancelRunOptions = { preserveDecisionResume?: boolean; interruptedReason?: string };

function isIntegrationLead(run: typeof runs.$inferSelect) {
  return run.integrationTurnId && run.role === "lead" && run.parentRunId === null;
}

function estimateStreamOpsChars(ops: readonly RunStreamOp[]): number {
  let total = 0;
  for (const op of ops) {
    if (op.kind === "delta") {
      total += op.text.length;
    } else if (op.kind === "tool_use") {
      total += op.name.length + op.toolCallId.length;
      if (typeof op.input === "string") {
        total += op.input.length;
      } else if (op.input !== undefined) {
        try {
          total += JSON.stringify(op.input).length;
        } catch {
          total += 128;
        }
      }
    } else {
      total += op.toolCallId.length;
      if (typeof op.output === "string") {
        total += op.output.length;
      } else if (op.output !== undefined) {
        try {
          total += JSON.stringify(op.output).length;
        } catch {
          total += 128;
        }
      }
    }
  }
  return total;
}

export class RunService extends ControlPlaneService {
  private runTokenKey: Buffer | null = null;
  /**
   * Hub-wide `vael.runStream` sequence. Seeded from the clock so it keeps increasing across hub
   * restarts, which lets clients compare it against snapshots taken before a restart.
   */
  private streamSeq = Date.now() * 1000;
  private readonly runIngestLock = new KeyedAsyncLock();

  readonly pendingPermissions = new Map<string, PendingPermissionRequest>();
  readonly pendingElicitations = new Map<string, PendingElicitationRequest>();
  readonly runTokens = new Map<string, RunTokenClaims>();
  readonly activeRunPromises = new Map<string, Promise<void>>();
  private readonly runContexts = new Map<string, RunIngestionContext>();
  private readonly runWaiters = new Map<string, Array<() => void>>();

  /** Releases waiters and drops in-memory run state (hub shutdown). */
  dispose(): void {
    for (const runId of [...this.runWaiters.keys()]) {
      this.resolveRunWaiters(runId);
    }
    this.runTokens.clear();
    for (const ctx of this.runContexts.values()) {
      this.clearRunTimers(ctx);
      if (this.ctx.sqlite.open) {
        try {
          this.flushRunJournal(ctx);
        } catch (err) {
          this.ctx.logger.warn({ err, runId: ctx.runId }, "Failed to flush run journal on stop");
        }
      }
    }
    this.runContexts.clear();
  }

  /**
   * Settles a run as `failed` inside the caller's transaction: applies the shared terminal patch,
   * the shared task-failure rule, and records `run.failed`. Callers emit the returned event and
   * call `releaseRunResources` after the transaction commits.
   */
  settleFailedRunInTx(
    row: typeof runs.$inferSelect,
    input: {
      message: string;
      transcriptJson: string | null;
      interruptedReason?: string;
      lastNodeEventSeq?: number;
      payloadExtra?: Record<string, unknown>;
      now: number;
    },
  ): VaelEvent {
    this.ctx.transitionRunInTx(row, "failed", {
      ...terminalRunPatch("failed", input.now),
      errorMessage: input.message,
      transcriptJson: input.transcriptJson,
      ...(input.interruptedReason ? { interruptedReason: input.interruptedReason } : {}),
      ...(input.lastNodeEventSeq !== undefined ? { lastNodeEventSeq: input.lastNodeEventSeq } : {}),
    });
    if (!row.parentRunId && !isSideRunTrigger(row.triggerKind)) {
      this.services.runQueue.pauseQueueIfNonEmptyInTx(row.taskId, "run_failed", input.now);
    }

    if (row.integrationTurnId) this.dismissPendingDecisionsInTx(row, input.now);
    const taskRow = this.ctx.db
      .select({ status: tasks.status })
      .from(tasks)
      .where(eq(tasks.id, row.taskId))
      .get();
    const nextTaskStatus = taskRow
      ? taskStatusAfterRunFailure({ role: row.role, taskStatus: taskRow.status })
      : null;
    if (nextTaskStatus) {
      this.ctx.transitionTaskInTx(row.taskId, nextTaskStatus, { updatedAt: input.now });
    }

    return this.ctx.insertEventInTx({
      taskId: row.taskId,
      runId: row.id,
      nodeId: row.nodeId,
      type: "run.failed",
      payload: {
        runId: row.id,
        alias: row.alias,
        error: input.message,
        ...(input.interruptedReason ? { interruptedReason: input.interruptedReason } : {}),
        ...(input.payloadExtra ?? {}),
      },
      now: input.now,
    });
  }

  /** Drops every in-memory handle of a settled run (permissions, tokens, context, waiters). */
  releaseRunResources(run: Pick<typeof runs.$inferSelect, "id">): void {
    const runId = run.id;
    this.clearPendingPermissionsForRun(runId);
    this.clearPendingElicitationsForRun(runId);
    this.revokeTokensForRun(runId);
    this.dropRunContext(runId);
    this.resolveRunWaiters(runId);
  }

  private dropRunContext(runId: string): void {
    const ctx = this.runContexts.get(runId);
    if (!ctx) return;
    this.clearRunTimers(ctx);
    this.runContexts.delete(runId);
  }

  private clearRunTimers(ctx: RunIngestionContext): void {
    if (ctx.streamTimer) clearTimeout(ctx.streamTimer);
    if (ctx.journalTimer) clearTimeout(ctx.journalTimer);
    ctx.streamTimer = null;
    ctx.journalTimer = null;
  }

  // --- Live transcript stream + crash-recovery journal ---

  /** Folds a transcript op into the run and queues it for the client stream and the journal. */
  private recordRunOp(ctx: RunIngestionContext, op: RunStreamOp, nodeEventSeq?: number) {
    ctx.transcript.applyStreamOp(op);
    if (op.kind === "delta") {
      appendDeltaOp(ctx.streamPending, op);
      appendDeltaOp(ctx.journalPending, op);
      ctx.journalPendingChars += op.text.length;
    } else {
      ctx.streamPending.push(op);
      ctx.journalPending.push(op);
    }
    if (nodeEventSeq !== undefined) {
      ctx.journalPendingSeq = nodeEventSeq;
    }
    return ctx.reply?.apply(op);
  }

  /** Broadcasts buffered ops on `vael.runStream` and retains a bounded tail for incremental resume. */
  private flushRunStream(ctx: RunIngestionContext): void {
    if (ctx.streamTimer) {
      clearTimeout(ctx.streamTimer);
      ctx.streamTimer = null;
    }
    if (ctx.streamPending.length === 0) return;
    const ops = ctx.streamPending;
    ctx.streamPending = [];
    this.streamSeq += 1;
    const message: RunStreamMessage = {
      taskId: ctx.taskId,
      runId: ctx.runId,
      streamSeq: this.streamSeq,
      ops,
    };
    const msgChars = estimateStreamOpsChars(ops);
    ctx.streamHistory.push(message);
    ctx.streamHistoryChars += msgChars;
    while (
      ctx.streamHistory.length > MAX_STREAM_HISTORY_MESSAGES ||
      (ctx.streamHistory.length > 0 && ctx.streamHistoryChars > MAX_STREAM_HISTORY_CHARS)
    ) {
      const evicted = ctx.streamHistory.shift();
      if (!evicted) break;
      ctx.streamHistoryChars = Math.max(
        0,
        ctx.streamHistoryChars - estimateStreamOpsChars(evicted.ops),
      );
      ctx.streamHistoryBaseSeq = evicted.streamSeq;
    }
    this.ctx.emitTransient("vael.runStream", message);
  }

  private scheduleRunStreamFlush(ctx: RunIngestionContext): void {
    if (ctx.streamTimer) return;
    ctx.streamTimer = setTimeout(() => {
      ctx.streamTimer = null;
      if (this.runContexts.get(ctx.runId) === ctx) this.flushRunStream(ctx);
    }, STREAM_COALESCE_MS);
    ctx.streamTimer.unref?.();
  }

  /**
   * Writes buffered ops to `run_journal` and advances `last_node_event_seq` in the caller's
   * transaction. Returns the node seq that is now durable (safe to ack), if any.
   */
  private writeRunJournalInTx(ctx: RunIngestionContext, now: number): number | null {
    if (ctx.journalTimer) {
      clearTimeout(ctx.journalTimer);
      ctx.journalTimer = null;
    }
    const durableSeq = ctx.journalPendingSeq;
    if (ctx.journalPending.length > 0) {
      this.ctx.db
        .insert(runJournal)
        .values(
          ctx.journalPending.map((op) => ({
            runId: ctx.runId,
            dispatchId: ctx.dispatchId,
            opJson: JSON.stringify(op),
            createdAt: now,
          })),
        )
        .run();
    }
    if (durableSeq !== null) {
      this.ctx.db
        .update(runs)
        .set({ lastNodeEventSeq: durableSeq })
        .where(eq(runs.id, ctx.runId))
        .run();
    }
    this.discardRunJournal(ctx);
    return durableSeq;
  }

  /** Drops buffered journal ops whose content is persisted elsewhere (e.g. the final transcript). */
  private discardRunJournal(ctx: RunIngestionContext): void {
    ctx.journalPending = [];
    ctx.journalPendingChars = 0;
    ctx.journalPendingSeq = null;
  }

  /** Flushes the journal in its own transaction; returns the node seq that became durable. */
  private flushRunJournal(ctx: RunIngestionContext): number | null {
    if (ctx.journalPending.length === 0 && ctx.journalPendingSeq === null) {
      if (ctx.journalTimer) {
        clearTimeout(ctx.journalTimer);
        ctx.journalTimer = null;
      }
      return null;
    }
    let durableSeq: number | null = null;
    this.ctx.uow.run(() => {
      durableSeq = this.writeRunJournalInTx(ctx, Date.now());
    });
    return durableSeq;
  }

  private scheduleRunJournalFlush(ctx: RunIngestionContext): void {
    if (ctx.journalTimer) return;
    ctx.journalTimer = setTimeout(() => {
      ctx.journalTimer = null;
      void this.runIngestLock
        .withLock(ctx.runId, async () => {
          if (!this.ctx.sqlite.open || this.runContexts.get(ctx.runId) !== ctx) return null;
          return this.flushRunJournal(ctx);
        })
        .then((durableSeq) => {
          if (durableSeq !== null) {
            this.sendRunAck(ctx.nodeId, ctx.runId, ctx.dispatchId, durableSeq, false);
          }
        })
        .catch((err: unknown) => {
          this.ctx.logger.warn({ err, runId: ctx.runId }, "Failed to flush run journal");
        });
    }, JOURNAL_FLUSH_MS);
    ctx.journalTimer.unref?.();
  }

  private sendRunAck(
    nodeId: string,
    runId: string,
    dispatchId: string,
    ackedSeq: number,
    terminalAck: boolean,
  ): void {
    const executor = this.ctx.executors.get(nodeId);
    if (!executor?.ackRunEvents) return;
    void executor.ackRunEvents({ runId, dispatchId, ackedSeq, terminalAck }).catch(() => {
      // Node may have disconnected transiently; will re-sync on next register
    });
  }

  /**
   * Current transcript of a run plus the `vael.runStream` position it includes. When
   * `sinceStreamSeq` falls within the run's retained in-memory stream history, returns only the
   * missed incremental ops (`incremental: true`) instead of serializing the entire transcript.
   */
  async getRunLiveSnapshot(
    runId: string,
    options?: { sinceStreamSeq?: number },
  ): Promise<RunLiveSnapshot> {
    return this.runIngestLock.withLock(runId, async () => {
      const row = this.ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
      if (!row) {
        throw new VaelError("NOT_FOUND", `Run '${runId}' not found`);
      }
      if (isLiveRunStatus(row.status)) {
        const ctx =
          this.runContexts.get(runId) ??
          (row.currentDispatchId && (row.status === "running" || row.status === "starting")
            ? this.getOrRehydrateRunContext(row)
            : null);
        if (ctx) {
          this.flushRunStream(ctx);
          const since = options?.sinceStreamSeq;
          if (
            typeof since === "number" &&
            Number.isFinite(since) &&
            since > 0 &&
            since >= ctx.streamHistoryBaseSeq &&
            since <= this.streamSeq
          ) {
            const ops: RunStreamOp[] = [];
            for (const msg of ctx.streamHistory) {
              if (msg.streamSeq <= since) continue;
              for (const op of msg.ops) {
                if (op.kind === "delta") {
                  appendDeltaOp(ops, op);
                } else {
                  ops.push(op);
                }
              }
            }
            return {
              runId,
              live: true,
              streamSeq: this.streamSeq,
              transcript: null,
              incremental: true,
              ops,
            };
          }
        }
        return {
          runId,
          live: true,
          streamSeq: this.streamSeq,
          transcript: ctx ? ctx.transcript.toTranscript() : null,
        };
      }
      const persistedTranscriptJson = this.ctx.getRunTranscriptJson(row.id, row.transcriptJson);
      const transcript = parseStoredTranscript(persistedTranscriptJson);
      return { runId, live: false, streamSeq: this.streamSeq, transcript };
    });
  }

  // --- Ephemeral Run-Scoped MCP Token Security ---

  /**
   * Returns the run token for a dispatch (deterministic per `(runId, dispatchId)`). It is only
   * usable once registered via `issueRunToken` or persisted as the run's `run_token_hash`.
   */
  private runTokenFor(runId: string, dispatchId: string): string {
    this.runTokenKey ??= loadOrCreateRunTokenKey(this.ctx.dataDir);
    return deriveRunToken(this.runTokenKey, runId, dispatchId);
  }

  issueRunToken(
    claims: RunTokenClaims,
    token = this.runTokenFor(claims.runId, claims.dispatchId),
  ): string {
    this.runTokens.set(token, claims);
    return token;
  }

  revokeTokensForRun(runId: string): void {
    for (const [token, claims] of this.runTokens.entries()) {
      if (claims.runId === runId) {
        this.runTokens.delete(token);
      }
    }
  }

  authenticateRunToken(token: string): RunTokenClaims {
    let claims = this.runTokens.get(token);
    if (!claims) {
      const tokenHash = hashRunToken(token);
      const row = this.ctx.db.select().from(runs).where(eq(runs.runTokenHash, tokenHash)).get();
      if (
        row?.currentDispatchId &&
        ["queued", "starting", "running", "waiting_decision", "waiting_children"].includes(
          row.status,
        )
      ) {
        claims = {
          taskId: row.taskId,
          runId: row.id,
          dispatchId: row.currentDispatchId,
          nodeId: row.nodeId,
        };
        this.runTokens.set(token, claims);
      }
    }
    if (!claims) {
      throw new VaelError("UNAUTHORIZED", "Invalid or expired run token");
    }
    this.verifyDispatchFence(claims.runId, claims.dispatchId);
    return claims;
  }

  listPendingPermissions(taskId?: string): PendingPermissionRequest[] {
    const all = [...this.pendingPermissions.values()];
    return taskId ? all.filter((p) => p.taskId === taskId) : all;
  }

  listPendingElicitations(taskId?: string): PendingElicitationRequest[] {
    const all = [...this.pendingElicitations.values()];
    return taskId ? all.filter((e) => e.taskId === taskId) : all;
  }

  async respondRunElicitation(
    runId: string,
    requestId: string,
    response: RespondRunElicitationInput,
  ): Promise<{ ok: boolean }> {
    const pending = this.pendingElicitations.get(requestId);
    if (!pending || pending.runId !== runId) {
      throw new VaelError(
        "NOT_FOUND",
        `No pending elicitation request '${requestId}' for run '${runId}'`,
      );
    }
    const executor = this.services.nodes.getOnlineExecutor(pending.nodeId);
    if (!executor.respondRunElicitation) {
      throw new VaelError(
        "VALIDATION_ERROR",
        `Node '${pending.nodeId}' does not support interactive elicitation responses`,
      );
    }
    this.pendingElicitations.delete(requestId);
    if (this.runContexts.get(runId)?.reply) this.services.integrations.replyChanged(runId);
    this.ctx.emitTransient("vael.elicitationResolved", {
      requestId,
      taskId: pending.taskId,
      runId,
    });
    await executor.respondRunElicitation(runId, requestId, response);
    return { ok: true };
  }

  async respondRunPermission(
    runId: string,
    requestId: string,
    response: RespondPermissionInput,
  ): Promise<{ ok: boolean }> {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending || pending.runId !== runId) {
      throw new VaelError(
        "NOT_FOUND",
        `No pending permission request '${requestId}' for run '${runId}'`,
      );
    }
    const executor = this.services.nodes.getOnlineExecutor(pending.nodeId);
    if (!executor.respondRunPermission) {
      throw new VaelError(
        "VALIDATION_ERROR",
        `Node '${pending.nodeId}' does not support interactive permission responses`,
      );
    }
    this.pendingPermissions.delete(requestId);
    this.ctx.emitTransient("vael.permissionResolved", {
      requestId,
      taskId: pending.taskId,
      runId,
    });
    await executor.respondRunPermission(runId, requestId, response);
    return { ok: true };
  }

  async updateRunPermissionMode(
    runId: string,
    input: UpdateRunPermissionModeInput,
  ): Promise<UpdateRunPermissionModeResult> {
    const initial = this.ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
    if (!initial) {
      throw new VaelError("NOT_FOUND", `Run '${runId}' not found`);
    }

    const updated = await this.ctx.withTaskLock(initial.taskId, async () => {
      const fresh = this.ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
      if (!fresh) {
        throw new VaelError("NOT_FOUND", `Run '${runId}' not found`);
      }
      const updatableStatuses = new Set([
        "queued",
        "starting",
        "running",
        "waiting_decision",
        "waiting_children",
      ]);
      if (!updatableStatuses.has(fresh.status)) {
        throw new VaelError(
          "CONFLICT",
          `Cannot change permission mode on run '${runId}' with status '${fresh.status}'`,
        );
      }
      if (fresh.readOnly === 1) {
        throw new VaelError("CONFLICT", "Cannot change permission mode on a read-only run");
      }

      if (fresh.integrationTurnId) {
        throw new VaelError("CONFLICT", "Integration grants require approval for each action");
      }

      const previousPermissionMode = fresh.permissionMode as PermissionMode;
      const now = Date.now();
      if (previousPermissionMode !== input.permissionMode) {
        this.ctx.uow.run((tx) => {
          this.ctx.db
            .update(runs)
            .set({ permissionMode: input.permissionMode })
            .where(eq(runs.id, runId))
            .run();
          this.ctx.db.update(tasks).set({ updatedAt: now }).where(eq(tasks.id, fresh.taskId)).run();
          tx.event({
            taskId: fresh.taskId,
            runId,
            nodeId: fresh.nodeId,
            type: "run.permission_mode_updated",
            payload: {
              runId,
              previousPermissionMode,
              permissionMode: input.permissionMode,
            },
            now,
          });
        });
      }

      let autoApprovedRequestIds: string[] = [];
      const executor = this.ctx.executors.get(fresh.nodeId);
      if (executor?.updateRunPermissionMode) {
        const res = await executor.updateRunPermissionMode(runId, input.permissionMode);
        autoApprovedRequestIds = res.autoApprovedRequestIds;
      }

      for (const reqId of autoApprovedRequestIds) {
        const pending = this.pendingPermissions.get(reqId);
        if (!pending) continue;
        this.pendingPermissions.delete(reqId);
        this.ctx.emitTransient("vael.permissionResolved", {
          requestId: reqId,
          taskId: pending.taskId,
          runId,
        });
      }

      const latest = this.ctx.db.select().from(runs).where(eq(runs.id, runId)).get() ?? fresh;
      return {
        run: this.mapRunRow(latest, false),
        autoApprovedCount: autoApprovedRequestIds.length,
      };
    });

    return updated;
  }

  clearPendingPermissionsForRun(runId: string): void {
    for (const [reqId, req] of this.pendingPermissions.entries()) {
      if (req.runId !== runId) continue;
      this.pendingPermissions.delete(reqId);
      this.ctx.emitTransient("vael.permissionResolved", {
        requestId: reqId,
        taskId: req.taskId,
        runId,
      });
    }
  }

  clearPendingElicitationsForRun(runId: string): void {
    for (const [reqId, req] of this.pendingElicitations.entries()) {
      if (req.runId !== runId) continue;
      this.pendingElicitations.delete(reqId);
      this.ctx.emitTransient("vael.elicitationResolved", {
        requestId: reqId,
        taskId: req.taskId,
        runId,
      });
    }
  }

  /**
   * Transitions a run inside a unit-of-work transaction when no durable event is emitted
   * (e.g. `queued -> starting -> running`) and automatically schedules a transient
   * `vael.runUpdated` broadcast on commit so clients never stall on `queued`/`starting`.
   */
  private transitionRunAndBroadcastInTx(
    tx: UnitOfWorkTx,
    run: { id: string; status: string },
    to: RunStatus,
    patch: Partial<typeof runs.$inferInsert> = {},
  ): void {
    this.ctx.transitionRunInTx(run, to, patch);
    if (run.status !== to) {
      tx.afterCommit(() => {
        const summary = this.getRunSummary(run.id);
        if (summary) {
          this.ctx.emitTransient("vael.runUpdated", { run: summary });
        }
      });
    }
  }

  /**
   * Builds a budgeted full task handoff on demand when a node's `session/load` or `session/fork`
   * falls back to a fresh provider session. Enforces the active `dispatchId` fence.
   */
  getRunFallbackHandoff(runId: string, dispatchId: string): string | null {
    const run = this.ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
    if (!run || run.currentDispatchId !== dispatchId) {
      return null;
    }
    const task = this.ctx.db.select().from(tasks).where(eq(tasks.id, run.taskId)).get();
    if (!task) {
      return null;
    }
    return (
      this.services.prompts.buildFullHandoffForTask(run.taskId, task.title, run.id, run.nodeId)
        ?.markdown ?? null
    );
  }

  listProviderSessions(taskId: string): ProviderSessionRecord[] {
    return this.ctx.db
      .select()
      .from(providerSessions)
      .where(eq(providerSessions.taskId, taskId))
      .orderBy(asc(providerSessions.lastActiveAt))
      .all()
      .map((r) => ({
        id: r.id,
        taskId: r.taskId,
        nodeId: r.nodeId,
        alias: r.alias,
        agentId: r.agentId,
        model: r.model,
        providerSessionId: r.providerSessionId,
        syncedUntilSeq: r.syncedUntilSeq,
        lastActiveAt: r.lastActiveAt,
      }));
  }

  private resolveRunNode(
    taskId: string,
    input: StartRunInput,
    nodeTags: string[],
    fallback: string | null,
    agentId?: string,
  ): string {
    const scope = path.posix.normalize((input.cwdScope ?? ".").trim().replaceAll("\\", "/"));
    const slug = /^repos\/([^/]+)/.exec(scope)?.[1];
    if (!slug) {
      if (!input.nodeId && nodeTags.length > 0) {
        return this.services.agents.resolveNodeForProfile(undefined, nodeTags, agentId);
      }
      return this.services.nodes.resolveTargetNodeId(input.nodeId ?? fallback);
    }

    const mounts = this.ctx.db
      .select({ nodeId: taskRepos.nodeId })
      .from(taskRepos)
      .where(
        and(
          eq(taskRepos.taskId, taskId),
          eq(taskRepos.status, "mounted"),
          eq(taskRepos.mountSlug, slug),
          input.nodeId ? eq(taskRepos.nodeId, input.nodeId) : undefined,
        ),
      )
      .all();
    if (!mounts.length) {
      throw new VaelError(
        "NOT_FOUND",
        `Repository '${slug}' is not mounted ${input.nodeId ? `on node '${input.nodeId}'` : "in this task"}`,
      );
    }
    const candidates =
      nodeTags.length === 0
        ? mounts
        : mounts.filter(({ nodeId }) => {
            const tags = this.ctx.executors
              .get(nodeId)
              ?.descriptor.tags.map((tag) => tag.toLowerCase());
            return nodeTags.every((tag) => tags?.includes(tag.toLowerCase()));
          });
    const target = candidates[0];
    if (!target) {
      throw new VaelError(
        "NODE_OFFLINE",
        `No online mount of '${slug}' matches required profile tags: ${nodeTags.join(", ")}`,
      );
    }
    if (candidates.length > 1) {
      throw new VaelError(
        "CONFLICT",
        `Repository '${slug}' is mounted on multiple nodes. Specify nodeId.`,
      );
    }
    return this.services.nodes.resolveTargetNodeId(target.nodeId);
  }

  /**
   * Validates and resolves every field required to admit a run without touching the database
   * or making remote RPCs, so both `startRun` and atomic async `createTask` share one path.
   */
  prepareRunAdmission(
    task: Pick<
      typeof tasks.$inferSelect,
      "id" | "title" | "status" | "preferredNodeId" | "defaultAgentId" | "defaultModel"
    >,
    input: StartRunInput,
    internalOptions?: StartRunInternalOptions,
  ) {
    const taskId = task.id;
    if (task.status === "completed" || task.status === "killed") {
      throw new VaelError("CONFLICT", `Cannot start run on closed task '${taskId}'`);
    }

    const parentRun = input.parentRunId
      ? this.ctx.db.select().from(runs).where(eq(runs.id, input.parentRunId)).get()
      : null;
    const profile = input.profileId ? this.services.agents.getProfile(input.profileId) : null;
    const effectiveRole: RunRole =
      input.role ?? (input.parentRunId ? "worker" : (profile?.role ?? "lead"));
    const effectiveTriggerKind: RunTriggerKind =
      input.triggerKind ?? (input.parentRunId ? "delegation" : "user");
    const settings = this.services.agents.getSettings();
    const resolvedAgentId =
      input.agentId?.trim() ||
      profile?.agentId?.trim() ||
      parentRun?.agentId?.trim() ||
      task.defaultAgentId?.trim() ||
      this.services.agents.defaultLeadAgentId(settings);
    if (!resolvedAgentId) {
      throw new VaelError(
        "VALIDATION_ERROR",
        "No agent configured. Configure an ACP provider in Settings → Providers or specify agentId.",
        { reason: "lead_unconfigured" },
      );
    }
    const effectiveAgentId = resolvedAgentId;
    const effectiveModel =
      input.model ??
      profile?.model ??
      (parentRun && parentRun.agentId === effectiveAgentId ? parentRun.model : undefined) ??
      task.defaultModel ??
      "default";

    if (
      parentRun &&
      settings.delegationPolicy === "same_model" &&
      !isSideRunTrigger(effectiveTriggerKind)
    ) {
      if (effectiveAgentId !== parentRun.agentId || effectiveModel !== parentRun.model) {
        throw new VaelError(
          "CONFLICT",
          `Delegation policy is 'same_model': delegated runs must use the parent's model (${parentRun.agentId}/${parentRun.model}), not ${effectiveAgentId}/${effectiveModel}.`,
        );
      }
    }

    const nodeId = this.resolveRunNode(
      taskId,
      input,
      profile?.nodeTags ?? [],
      parentRun?.nodeId ?? task.preferredNodeId,
      profile ? effectiveAgentId : input.agentId?.trim() || undefined,
    );
    const runId = createPrefixedId("run");
    const dispatchId = createPrefixedId("dsp");
    const baseAlias = input.alias ?? profile?.id ?? effectiveRole;
    let alias = baseAlias;
    if (input.parentRunId && !input.alias && !input.reuseSession) {
      const activeAliases = new Set(
        this.ctx.db
          .select({ alias: runs.alias })
          .from(runs)
          .where(
            and(eq(runs.taskId, taskId), inArray(runs.status, ["queued", "running", "waiting"])),
          )
          .all()
          .map((r) => r.alias),
      );
      if (activeAliases.has(alias)) {
        let suffix = 2;
        while (activeAliases.has(`${baseAlias}-${suffix}`)) {
          suffix += 1;
        }
        alias = `${baseAlias}-${suffix}`;
      }
    }
    const now = Date.now();
    const routing =
      internalOptions?.routing ??
      deriveRunRouting({
        triggerKind: effectiveTriggerKind,
        retriedFromRunId: input.retriedFromRunId ?? null,
        profile: profile ? { id: profile.id, name: profile.name } : null,
        requestedAgentId: input.agentId?.trim() || null,
        requestedModel: input.model ?? null,
        agentId: effectiveAgentId,
        model: effectiveModel,
      });

    const agentCfg = this.services.agents.getAgentConfigRow(nodeId, effectiveAgentId);
    const effectiveReadOnly = Boolean(parentRun?.readOnly || profile?.readOnly || input.readOnly);
    const effectivePermissionMode: PermissionMode =
      effectiveReadOnly || parentRun?.permissionMode === "ask"
        ? "ask"
        : (input.permissionMode ??
          profile?.permissionMode ??
          (agentCfg?.permissionMode as PermissionMode) ??
          "auto_edits");
    const agentDefaultOptions = agentCfg ? parseStringRecord(agentCfg.defaultOptionsJson) : {};
    const discoveredOptions = agentCfg ? parseConfigOptions(agentCfg.discoveredOptionsJson) : [];
    const reconciledOptions = reconcileAcpConfigOptions({
      availableOptions: discoveredOptions,
      sources: [input.providerOptions, profile?.providerOptions, agentDefaultOptions],
      includeCurrentDefaults: false,
      enforceRestrictiveExplicit: true,
    });
    const rejectedRestrictive = reconciledOptions.rejectedRestrictive[0];
    if (rejectedRestrictive) {
      throw new VaelError(
        "VALIDATION_ERROR",
        formatAcpOptionError(
          "rejected",
          rejectedRestrictive.configId,
          rejectedRestrictive.value,
          rejectedRestrictive.allowedValues,
          "restrictive mode cannot be silently downgraded",
        ),
      );
    }
    const effectiveProviderOptions: Record<string, string> = reconciledOptions.options;
    const requestedAttachmentIds = [...new Set(input.attachmentIds ?? [])];
    const maxAttachmentsPerTurn = this.services.agents.getSettings().maxAttachmentsPerTurn;
    if (requestedAttachmentIds.length > maxAttachmentsPerTurn) {
      throw new VaelError(
        "VALIDATION_ERROR",
        `Too many attachments (${requestedAttachmentIds.length}); maximum is ${maxAttachmentsPerTurn} per turn`,
        undefined,
        { key: "errors.attachment.countExceeded", params: { max: maxAttachmentsPerTurn } },
      );
    }

    return {
      profile,
      effectiveRole,
      effectiveTriggerKind,
      effectiveAgentId,
      effectiveModel,
      nodeId,
      runId,
      dispatchId,
      alias,
      now,
      routing,
      effectiveReadOnly,
      effectivePermissionMode,
      effectiveProviderOptions,
      requestedAttachmentIds,
    };
  }

  /**
   * Inserts a validated run row, binds attachments, emits `run.started`, and enqueues the
   * transactional outbox `start_run` command inside the caller's unit of work.
   */
  admitRunInTx(
    tx: UnitOfWorkTx,
    task: Pick<typeof tasks.$inferSelect, "id" | "title">,
    prepared: ReturnType<RunService["prepareRunAdmission"]>,
    input: StartRunInput,
    internalOptions?: StartRunInternalOptions,
  ): { runId: string; nodeId: string; dispatchId: string } {
    const taskId = task.id;
    const {
      profile,
      effectiveRole,
      effectiveTriggerKind,
      effectiveAgentId,
      effectiveModel,
      nodeId,
      runId,
      dispatchId,
      alias,
      now,
      routing,
      effectiveReadOnly,
      effectivePermissionMode,
      effectiveProviderOptions,
      requestedAttachmentIds,
    } = prepared;

    let resumeProviderSessionId: string | null = null;
    let deltaContextMd: string | null = null;
    let handoffMeta: ProviderHandoffMetadata | null = null;
    const boundAttachments: Array<{ record: AttachmentRecord; storageRelPath: string }> = [];

    if (this.ctx.hubDraining && !input.parentRunId) {
      throw new VaelError(
        "CONFLICT",
        "Hub is draining for a scheduled restart or update and is not accepting new runs.",
      );
    }

    // Single-active invariant: never allow concurrent in-flight runs to collide on the same
    // lead lane or shared provider session within a task.
    if (effectiveRole === "lead" || input.reuseSession) {
      const conflicting = this.ctx.db
        .select({ id: runs.id, alias: runs.alias, status: runs.status })
        .from(runs)
        .where(
          and(
            eq(runs.taskId, taskId),
            eq(runs.alias, alias),
            isNull(runs.supersededByRewindId),
            inArray(runs.status, [...LIVE_RUN_STATUSES]),
          ),
        )
        .get();
      if (conflicting) {
        throw new VaelError(
          "CONFLICT",
          `Run '${conflicting.id}' (alias '${conflicting.alias}') is still '${conflicting.status}'. Wait for it to finish or cancel it before starting another run on the same session.`,
        );
      }
    }

    this.services.tasks.ensurePortLeaseInTx(nodeId, taskId, now);

    // Dual-Layer Thread lookup: reuse existing provider session + budgeted handoff / delta sync
    if (input.reuseSession && !internalOptions?.forkFromSessionId) {
      const existingSession = this.ctx.db
        .select()
        .from(providerSessions)
        .where(
          and(
            eq(providerSessions.taskId, taskId),
            eq(providerSessions.nodeId, nodeId),
            eq(providerSessions.alias, alias),
            eq(providerSessions.agentId, effectiveAgentId),
            eq(providerSessions.model, effectiveModel),
          ),
        )
        .get();

      if (existingSession && internalOptions?.suppressHandoff) {
        resumeProviderSessionId = existingSession.providerSessionId;
      } else if (existingSession) {
        resumeProviderSessionId = existingSession.providerSessionId;
        const delta = this.services.prompts.buildDeltaHandoffForSession(
          taskId,
          task.title,
          existingSession.syncedUntilSeq,
          runId,
          nodeId,
        );
        if (delta) {
          deltaContextMd = delta.markdown;
          handoffMeta = delta.metadata;
        }
      } else if (
        !input.parentRunId &&
        !internalOptions?.initialDeltaContextMd &&
        !internalOptions?.suppressHandoff
      ) {
        // Fresh provider/model joining an existing top-level conversation: inject budgeted full handoff
        const fullHandoff = this.services.prompts.buildFullHandoffForTask(
          taskId,
          task.title,
          runId,
          nodeId,
        );
        if (fullHandoff) {
          deltaContextMd = fullHandoff.markdown;
          handoffMeta = fullHandoff.metadata;
        }
      }
    }

    if (!deltaContextMd && internalOptions?.initialDeltaContextMd) {
      deltaContextMd = internalOptions.initialDeltaContextMd;
    }

    internalOptions?.beforeRunInsertInTx?.();
    this.ctx.db
      .insert(runs)
      .values({
        id: runId,
        integrationTurnId: internalOptions?.integrationTurnId,
        taskId,
        nodeId,
        parentRunId: input.parentRunId ?? null,
        retriedFromRunId: input.retriedFromRunId ?? null,
        steeredFromRunId: internalOptions?.steeredFromRunId ?? null,
        profileId: profile?.id ?? null,
        alias,
        role: effectiveRole,
        triggerKind: effectiveTriggerKind,
        routingSource: routing.source,
        routingReason: routing.reason,
        agentId: effectiveAgentId,
        model: effectiveModel,
        cwdScope: input.cwdScope ?? ".",
        prompt: input.prompt,
        permissionMode: effectivePermissionMode,
        readOnly: effectiveReadOnly ? 1 : 0,
        providerOptionsJson: JSON.stringify(effectiveProviderOptions),
        providerSessionId: resumeProviderSessionId,
        providerCursorBefore: null,
        supersededByRewindId: null,
        currentDispatchId: dispatchId,
        status: "queued",
        waitingForRunIdsJson: "[]",
        resumeNote: null,
        summary: null,
        errorMessage: null,
        interruptedReason: null,
        runTokenHash: null,
        lastNodeEventSeq: 0,
        tokenUsageJson: null,
        createdAt: now,
        startedAt: null,
        dispatchedAt: null,
        endedAt: null,
      })
      .run();
    internalOptions?.afterRunInsertInTx?.(runId, now);

    // Bind attachments atomically inside the same transaction as the run creation
    for (const [attIdx, attId] of requestedAttachmentIds.entries()) {
      const existingAtt = this.ctx.db
        .select()
        .from(attachments)
        .where(eq(attachments.id, attId))
        .get();
      if (!existingAtt) {
        throw new VaelError("NOT_FOUND", `Attachment '${attId}' not found`);
      }
      if (existingAtt.taskId !== null && existingAtt.taskId !== taskId) {
        throw new VaelError(
          "CONFLICT",
          `Attachment '${attId}' belongs to a different task and cannot be attached here`,
        );
      }

      if (existingAtt.runId === null) {
        const workspaceRelPath =
          existingAtt.workspaceRelPath ??
          buildWorkspaceAttachmentRelPath(existingAtt.id, existingAtt.name);
        this.ctx.db
          .update(attachments)
          .set({
            taskId,
            runId,
            workspaceRelPath,
          })
          .where(eq(attachments.id, existingAtt.id))
          .run();
        boundAttachments.push({
          record: this.services.attachments.mapAttachmentRow({
            ...existingAtt,
            taskId,
            runId,
            workspaceRelPath,
          }),
          storageRelPath: existingAtt.storageRelPath,
        });
      } else {
        // Reuse within the same task (e.g. retry or rewind): create a lightweight metadata reference
        // pointing at the same stored file and workspace path without duplicating bytes on disk.
        const clonedId = createPrefixedId("att");
        const workspaceRelPath =
          existingAtt.workspaceRelPath ??
          buildWorkspaceAttachmentRelPath(existingAtt.id, existingAtt.name);
        const clonedRow = {
          id: clonedId,
          taskId,
          runId,
          kind: existingAtt.kind,
          source: existingAtt.source,
          name: existingAtt.name,
          mimeType: existingAtt.mimeType,
          sizeBytes: existingAtt.sizeBytes,
          sha256: existingAtt.sha256,
          storageRelPath: existingAtt.storageRelPath,
          workspaceRelPath,
          lineCount: existingAtt.lineCount,
          previewText: existingAtt.previewText,
          createdAt: now + attIdx,
        };
        this.ctx.db.insert(attachments).values(clonedRow).run();
        boundAttachments.push({
          record: this.services.attachments.mapAttachmentRow(clonedRow),
          storageRelPath: existingAtt.storageRelPath,
        });
      }
    }

    // Side runs go on beside the conversation: they must not pull a task out of needs_decision.
    if (!internalOptions?.skipTaskTransition && !isSideRunTrigger(effectiveTriggerKind)) {
      const pending = this.ctx.db
        .select({ id: decisions.id })
        .from(decisions)
        .innerJoin(runs, eq(decisions.runId, runs.id))
        .where(
          and(
            eq(decisions.taskId, taskId),
            eq(decisions.status, "pending"),
            isNull(runs.supersededByRewindId),
          ),
        )
        .get();
      this.ctx.transitionTaskInTx(taskId, pending ? "needs_decision" : "active", {
        ...(effectiveRole === "lead"
          ? { defaultAgentId: effectiveAgentId, defaultModel: effectiveModel }
          : {}),
        updatedAt: now,
      });
    }

    tx.event({
      taskId,
      runId,
      nodeId,
      type: "run.started",
      payload: {
        runId,
        dispatchId,
        parentRunId: input.parentRunId ?? null,
        profileId: profile?.id ?? null,
        alias,
        role: effectiveRole,
        agentId: effectiveAgentId,
        model: effectiveModel,
        routingSource: routing.source,
        routingReason: routing.reason,
        cwdScope: input.cwdScope ?? ".",
        providerOptions: effectiveProviderOptions,
        resumedSession: resumeProviderSessionId !== null,
        hasDeltaContext: deltaContextMd !== null,
        ...(input.clientRequestId ? { clientRequestId: input.clientRequestId } : {}),
        ...(boundAttachments.length > 0
          ? { attachments: boundAttachments.map((a) => a.record) }
          : {}),
        ...(handoffMeta ? { handoff: handoffMeta } : {}),
      },
      now,
    });

    const startPayload: StartRunCommandPayload = {
      runId,
      dispatchId,
      deltaContextMd,
      forkFromSessionId: internalOptions?.forkFromSessionId ?? null,
      forkCursorId: internalOptions?.forkCursorId ?? null,
      forkFallbackContextMd: internalOptions?.forkFallbackContextMd ?? null,
      ...(internalOptions?.initialRepos && internalOptions.initialRepos.length > 0
        ? { initialRepos: internalOptions.initialRepos }
        : {}),
      ...(internalOptions?.workspaceReady ? { workspaceReady: true } : {}),
      ...(input.references !== undefined ? { references: input.references } : {}),
    };
    tx.enqueue({
      nodeId,
      taskId,
      runId,
      dispatchId,
      commandType: "start_run",
      payload: startPayload,
      now,
    });

    return { runId, nodeId, dispatchId };
  }

  async startRun(
    taskId: string,
    input: StartRunInput,
    internalOptions?: StartRunInternalOptions,
  ): Promise<RunRecord> {
    // Admission (validation + run row + event) is serialized with every other task lifecycle
    // mutation, so a task being closed or rewound can never admit a new run concurrently.
    const admission = await this.ctx.withTaskLock(taskId, async () => {
      const task = this.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
      if (!task) {
        throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
      }
      if (!input.parentRunId && this.services.tasks.hasAnchoredArtifacts(taskId)) {
        await this.services.tasks.refreshTaskMountHeadShas(taskId);
      }
      const prepared = this.prepareRunAdmission(task, input, internalOptions);
      return this.ctx.uow.run((tx) =>
        this.admitRunInTx(tx, task, prepared, input, internalOptions),
      );
    });

    // Scoped callers receive a durable admission receipt. Delivery failures are turn events.
    if (internalOptions?.integrationTurnId) return this.getRun(admission.runId);

    // Deliver now (the commit already kicked delivery; this waits for the first attempt) so
    // callers still see deterministic dispatch failures as errors. Transient failures (node
    // briefly unreachable) stay queued in the outbox and are retried until the dispatch deadline.
    await this.services.outbox.flushNodeOutbox(admission.nodeId, { taskId });
    const dispatchError = this.takeDispatchError(admission.runId);
    if (dispatchError) {
      throw dispatchError;
    }
    return this.getRun(admission.runId);
  }

  private readonly dispatchErrors = new Map<string, { error: unknown; at: number }>();
  private readonly runProfilesFingerprints = new Map<string, string>();

  /** Remembers a deterministic dispatch failure so a waiting `startRun` caller can rethrow it. */
  recordDispatchError(runId: string, error: unknown): void {
    const now = Date.now();
    for (const [id, entry] of this.dispatchErrors) {
      if (now - entry.at > 60_000) this.dispatchErrors.delete(id);
    }
    this.dispatchErrors.set(runId, { error, at: now });
  }

  takeDispatchError(runId: string): unknown {
    const entry = this.dispatchErrors.get(runId);
    this.dispatchErrors.delete(runId);
    return entry?.error;
  }

  private isDispatchCurrent(runId: string, dispatchId: string): boolean {
    if (!this.ctx.sqlite.open) return false;
    const row = this.ctx.db
      .select({ currentDispatchId: runs.currentDispatchId, status: runs.status })
      .from(runs)
      .where(eq(runs.id, runId))
      .get();
    return Boolean(row && row.currentDispatchId === dispatchId && !isTerminalRunStatus(row.status));
  }

  /**
   * Delivers an outbox `start_run` command: prepares the workspace, composes the prompt, mints a
   * fresh run token, and hands the run to its node. Everything is rebuilt from the run row and the
   * command payload, so delivery can be retried or resumed after a daemon restart. Re-delivery is
   * idempotent: settled, superseded, or already-running runs are skipped, remote nodes de-duplicate
   * on (runId, dispatchId), and the pre-run checkpoint is captured once.
   */
  async deliverStartRun(
    cmd: typeof outboxCommands.$inferSelect,
    executor: NodeExecutor,
  ): Promise<void> {
    const payload = JSON.parse(cmd.payloadJson) as StartRunCommandPayload;
    const { runId, dispatchId } = payload;
    const run = this.ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
    if (
      !run ||
      run.currentDispatchId !== dispatchId ||
      (run.status !== "queued" && run.status !== "starting")
    ) {
      return;
    }
    if (executor.descriptor.transport === "in_process" && this.activeRunPromises.has(runId)) {
      return;
    }

    const taskId = run.taskId;
    const nodeId = run.nodeId;
    const task = this.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!task) {
      throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
    }
    const leaseRow = this.ctx.db
      .select()
      .from(portSlots)
      .where(and(eq(portSlots.nodeId, nodeId), eq(portSlots.taskId, taskId)))
      .get();
    if (!leaseRow) {
      throw new VaelError(
        "CONFLICT",
        `Task '${taskId}' no longer holds a port slot on '${nodeId}'`,
      );
    }
    const lease = portRangeForSlot(leaseRow.slotId);
    const settings = this.services.agents.getSettings();
    const effectiveAgentId = run.agentId;
    const effectiveModel = run.model;
    const alias = run.alias;
    const agentCfg = this.services.agents.getAgentConfigRow(nodeId, effectiveAgentId);
    const effectiveReadOnly = run.readOnly === 1;
    const effectivePermissionMode = run.permissionMode as PermissionMode;
    const effectiveProviderOptions = parseStringRecord(run.providerOptionsJson);
    const resumeProviderSessionId = run.providerSessionId;
    const deltaContextMd = payload.deltaContextMd;
    const internalOptions = {
      forkFromSessionId: payload.forkFromSessionId,
      forkCursorId: payload.forkCursorId,
      forkFallbackContextMd: payload.forkFallbackContextMd,
    };
    const input = {
      parentRunId: run.parentRunId ?? undefined,
      cwdScope: run.cwdScope,
      prompt: run.prompt,
      references: payload.references,
    };
    const boundAttachments = this.ctx.db
      .select()
      .from(attachments)
      .where(eq(attachments.runId, runId))
      .orderBy(asc(attachments.createdAt))
      .all()
      .map((row) => ({
        record: this.services.attachments.mapAttachmentRow(row),
        storageRelPath: row.storageRelPath,
      }));

    let workspaceEnsuredOnRunNode = Boolean(payload.workspaceReady);

    if (payload.initialRepos && payload.initialRepos.length > 0) {
      const existingMounts = this.ctx.db
        .select({
          repoId: taskRepos.repoId,
          mountSlug: taskRepos.mountSlug,
          nodeId: taskRepos.nodeId,
        })
        .from(taskRepos)
        .where(and(eq(taskRepos.taskId, taskId), eq(taskRepos.status, "mounted")))
        .all();
      const mountedSlugs = new Set(existingMounts.map((m) => m.mountSlug));
      const mountedRepoIds = new Set(existingMounts.map((m) => m.repoId));
      if (existingMounts.some((m) => m.nodeId === nodeId)) {
        workspaceEnsuredOnRunNode = true;
      }

      const pendingSpecs: Array<Exclude<(typeof payload.initialRepos)[number], string>> = [];
      const seenKeys = new Set<string>();
      for (const repoSpec of payload.initialRepos) {
        const normalizedSpec = typeof repoSpec === "string" ? { repoRef: repoSpec } : repoSpec;
        const explicitSlug = normalizedSpec.mountSlug ? slugify(normalizedSpec.mountSlug) : null;
        if (explicitSlug && mountedSlugs.has(explicitSlug)) {
          continue;
        }
        let dedupeKey = explicitSlug ? `slug:${explicitSlug}` : `ref:${normalizedSpec.repoRef}`;
        if (!explicitSlug) {
          const repoRow =
            this.ctx.db.select().from(repos).where(eq(repos.id, normalizedSpec.repoRef)).get() ??
            this.ctx.db.select().from(repos).where(eq(repos.slug, normalizedSpec.repoRef)).get();
          if (repoRow) {
            if (mountedRepoIds.has(repoRow.id) || mountedSlugs.has(repoRow.slug)) {
              continue;
            }
            dedupeKey = `repo:${repoRow.id}`;
          }
        }
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);
        pendingSpecs.push(normalizedSpec);
      }

      if (pendingSpecs.length > 0) {
        if (!this.isDispatchCurrent(runId, dispatchId)) {
          return;
        }
        // Mount distinct initial repositories concurrently so large repos fetch & check out in parallel.
        const batchMountedAt = Date.now();
        const mountedResults = await Promise.all(
          pendingSpecs.map((spec, idx) =>
            this.services.tasks.mountTaskRepoDetailed(taskId, spec, {
              runId,
              skipTitleRefinement: true,
              mountedAt: batchMountedAt + idx,
            }),
          ),
        );
        if (mountedResults.some((m) => m.mount.nodeId === nodeId)) {
          workspaceEnsuredOnRunNode = true;
        }
      }

      if (!this.isDispatchCurrent(runId, dispatchId)) {
        return;
      }
    }

    if (!workspaceEnsuredOnRunNode) {
      await executor.ensureTaskWorkspace({
        taskId,
        specMd: task.specMd,
        portSlot: {
          slotId: lease.slotId,
          portBase: lease.portBase,
          portEnd: lease.portEnd,
        },
      });
    }

    // Re-check dispatch fence before running a potentially expensive remote Git checkpoint so a
    // run cancelled during repo mounting or workspace setup never stalls checkpoint locks.
    if (!this.isDispatchCurrent(runId, dispatchId)) {
      return;
    }

    // Capture a non-polluting pre-turn Git snapshot for every writable top-level run so the user
    // can time-travel ("Edit from here") and restore multi-repo workspace state later. Read-only
    // runs cannot modify code, so skipping their pre-run snapshot removes synchronous dispatch lag.
    if (
      !input.parentRunId &&
      !effectiveReadOnly &&
      !this.services.rewind.hasPreRunCheckpoint(runId)
    ) {
      try {
        await this.services.rewind.captureTaskCheckpoint(taskId, runId, "pre_run", {
          shouldPersist: () => this.isDispatchCurrent(runId, dispatchId),
        });
      } catch (err) {
        this.ctx.logger.warn(
          { err, taskId, runId },
          "Failed to capture pre-run workspace checkpoint; continuing run",
        );
      }
    }

    // The token is derived from the dispatch, so every delivery attempt (including retries after
    // a lost response or a hub restart) hands the node the same token. Claim the dispatch:
    // queued -> starting. A run that moved on meanwhile (cancelled, superseded, already running
    // after an earlier attempt whose response was lost) is left alone.
    const runToken = this.runTokenFor(runId, dispatchId);
    const claimed = this.ctx.uow.run((tx) => {
      const fresh = this.ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
      if (
        !fresh ||
        fresh.currentDispatchId !== dispatchId ||
        (fresh.status !== "queued" && fresh.status !== "starting")
      ) {
        return false;
      }
      const tokenPatch = {
        runTokenHash: hashRunToken(runToken),
        dispatchedAt: fresh.dispatchedAt ?? Date.now(),
      };
      if (fresh.status === "queued") {
        this.transitionRunAndBroadcastInTx(tx, fresh, "starting", tokenPatch);
      } else {
        this.ctx.db.update(runs).set(tokenPatch).where(eq(runs.id, runId)).run();
      }
      tx.afterCommit(() => {
        this.issueRunToken({ taskId, runId, dispatchId, nodeId }, runToken);
      });
      return true;
    });
    if (!claimed) {
      return;
    }

    const env: Record<string, string> = {
      VAEL_TASK_ID: taskId,
      VAEL_RUN_ID: runId,
      VAEL_DISPATCH_ID: dispatchId,
      VAEL_RUN_TOKEN: runToken,
      VAEL_SLOT_ID: String(lease.slotId),
      VAEL_PORT_BASE: String(lease.portBase),
      VAEL_PORT_END: String(lease.portEnd),
      PORT: String(lease.portBase),
      API_PORT: String(lease.portBase + 1),
      ...(this.ctx.hubUrl ? { VAEL_HUB_URL: this.ctx.hubUrl } : {}),
    };

    // Advisers answer blind, so they get no tools that could read the Lead's answer.
    const isAdviser = run.triggerKind === "counsel";
    const mcpServers: NodeMcpServerSpec[] =
      this.ctx.hubUrl && !isAdviser
        ? [
            {
              name: BRAND.mcpServerName,
              command: process.execPath, // Absolute path required by ACP v2
              args: [this.ctx.mcpBinPath, "--hub-url", this.ctx.hubUrl, "--run-token", runToken],
              env: {},
            },
          ]
        : [];

    const hostEnv: Record<string, string> = {
      ...this.services.nodes.getNodeProxyChildEnv(nodeId),
    };
    if (agentCfg) {
      for (const [k, v] of Object.entries(parseJsonRecord(agentCfg.envJson))) {
        if (typeof v === "string") hostEnv[k] = v;
      }
    }
    const commandOverride = agentCfg?.commandOverride ?? null;
    const argsOverride = agentCfg?.argsOverrideJson
      ? parseJsonArray(agentCfg.argsOverrideJson)
      : null;

    // Compose read-only constraint & policy-driven orchestrator routing guidance on fresh sessions
    // without bloating resumed cache, sync preset changes on resumed sessions only when their
    // fingerprint changes, and always resolve explicit `$skill`, `@task`, and `@preset` references.
    const prefixBlocks: string[] = [];
    if (!resumeProviderSessionId && effectiveReadOnly) {
      prefixBlocks.push(
        `[${BRAND.name} Read-Only Mode] Non-mutating run: ${BRAND.name} hard-blocks mutating tool permissions. Inspect, analyze, and report findings without editing files, running mutating commands, or committing changes.`,
      );
    }

    if (
      !run.integrationTurnId &&
      !input.parentRunId &&
      !isAdviser &&
      settings.delegationPolicy !== "manual"
    ) {
      const caps = await this.services.agents.listOrchestrationCapabilities();
      const leadIdentity = { agentId: effectiveAgentId, model: effectiveModel };
      const currentProfilesFingerprint = this.services.prompts.computeProfilesFingerprint(
        caps,
        leadIdentity,
      );
      this.runProfilesFingerprints.set(runId, currentProfilesFingerprint);

      if (!resumeProviderSessionId) {
        const guidance = this.services.prompts.buildOrchestratorGuidanceFromCaps(
          caps,
          leadIdentity,
        );
        if (guidance) {
          prefixBlocks.push(guidance);
        }
      } else {
        const sessionRow = this.ctx.db
          .select({
            id: providerSessions.id,
            profilesFingerprint: providerSessions.profilesFingerprint,
          })
          .from(providerSessions)
          .where(
            and(
              eq(providerSessions.taskId, taskId),
              eq(providerSessions.nodeId, nodeId),
              eq(providerSessions.alias, alias),
              eq(providerSessions.agentId, effectiveAgentId),
              eq(providerSessions.model, effectiveModel),
            ),
          )
          .get();

        const storedFingerprint = sessionRow?.profilesFingerprint ?? null;
        if (storedFingerprint !== currentProfilesFingerprint) {
          // For pre-migration sessions without a stored fingerprint, only inject a delta when
          // enabled presets actually exist so zero-preset sessions don't get spurious notices.
          const hasRelevantPresets =
            settings.delegationPolicy === "same_model"
              ? caps.profiles.some(
                  (p) => p.enabled && p.agentId === effectiveAgentId && p.model === effectiveModel,
                )
              : caps.profiles.some((p) => p.enabled);
          if (storedFingerprint !== null || hasRelevantPresets) {
            const syncDelta = this.services.prompts.buildProfilesSyncDeltaBlock(caps, leadIdentity);
            if (syncDelta) {
              prefixBlocks.push(syncDelta);
            }
          }
          if (sessionRow) {
            this.ctx.db
              .update(providerSessions)
              .set({ profilesFingerprint: currentProfilesFingerprint })
              .where(eq(providerSessions.id, sessionRow.id))
              .run();
          }
        }
      }
    }

    const referencedSkillsBlock = await this.services.prompts.buildReferencedSkillsBlock(
      taskId,
      nodeId,
      input.cwdScope ?? ".",
      input.prompt,
      input.references,
    );
    if (referencedSkillsBlock) {
      prefixBlocks.push(referencedSkillsBlock);
    }

    const referencedTasksBlock =
      isAdviser || run.integrationTurnId
        ? null
        : this.services.prompts.buildReferencedTasksBlock(taskId, input.prompt, input.references);
    if (referencedTasksBlock) {
      prefixBlocks.push(referencedTasksBlock);
    }

    const referencedPresetsBlock =
      !run.integrationTurnId && !input.parentRunId && !isAdviser
        ? this.services.prompts.buildReferencedPresetsBlock(input.prompt, {
            taskId,
            currentNodeId: nodeId,
            explicitReferences: input.references,
          })
        : null;
    if (referencedPresetsBlock) {
      prefixBlocks.push(referencedPresetsBlock);
    }

    const referencedMachinesBlock =
      !run.integrationTurnId && !input.parentRunId && !isAdviser
        ? this.services.prompts.buildReferencedMachinesBlock(input.prompt, nodeId, {
            taskId,
            explicitReferences: input.references,
          })
        : null;
    if (referencedMachinesBlock) {
      prefixBlocks.push(referencedMachinesBlock);
    }

    const trimmedUserPrompt = input.prompt.trim();
    const effectivePrompt =
      prefixBlocks.length > 0
        ? trimmedUserPrompt.length > 0
          ? `${prefixBlocks.join("\n\n")}\n\n---\n\n${input.prompt}`
          : prefixBlocks.join("\n\n")
        : input.prompt;

    const isInProcessNode = executor.descriptor.transport === "in_process";
    const nodeAttachments: NodeRunAttachment[] = boundAttachments.map(
      ({ record, storageRelPath }) => ({
        id: record.id,
        kind: record.kind,
        source: record.source,
        name: record.name,
        mimeType: record.mimeType,
        sizeBytes: record.sizeBytes,
        workspaceRelPath:
          record.workspaceRelPath ?? buildWorkspaceAttachmentRelPath(record.id, record.name),
        lineCount: record.lineCount ?? null,
        ...(isInProcessNode
          ? { hubLocalPath: this.services.attachments.resolveAttachmentStoragePath(storageRelPath) }
          : {}),
      }),
    );

    // Modern nodes advertising `run.lazy_fallback_handoff.v1` fetch full fallback handoff
    // on demand only if `session/load` fails. Legacy nodes without that capability receive an
    // eager fallback at delivery time (still without persisting the 48 KB blob in outbox_commands).
    let effectiveForkFallbackContextMd = internalOptions?.forkFallbackContextMd ?? null;
    if (
      !effectiveForkFallbackContextMd &&
      resumeProviderSessionId !== null &&
      !this.services.nodes.hasNodeCapability(nodeId, "run.lazy_fallback_handoff.v1")
    ) {
      effectiveForkFallbackContextMd =
        this.services.prompts.buildFullHandoffForTask(taskId, task.title, runId, nodeId)
          ?.markdown ?? null;
    }

    const runRequest = {
      taskId,
      runId,
      dispatchId,
      alias,
      agentId: effectiveAgentId,
      model: effectiveModel,
      cwdScope: input.cwdScope,
      prompt: effectivePrompt,
      ...(isIntegrationLead(run)
        ? {
            botReplyPhases: true as const,
            ...(task.botInstructions && { botInstructions: task.botInstructions }),
          }
        : {}),
      ...(nodeAttachments.length > 0 ? { attachments: nodeAttachments } : {}),
      permissionMode: effectivePermissionMode,
      readOnly: effectiveReadOnly,
      providerOptions: effectiveProviderOptions,
      resumeProviderSessionId,
      forkFromSessionId: internalOptions?.forkFromSessionId ?? null,
      forkCursorId: internalOptions?.forkCursorId ?? null,
      forkFallbackContextMd: effectiveForkFallbackContextMd,
      deltaContextMd,
      env,
      hostEnv,
      commandOverride,
      argsOverride,
      mcpServers,
      enableVaelMcp: !isAdviser,
    };

    // Redelivery after a restart resumes the same dispatch from its journal.
    this.getOrRehydrateRunContext(run, false);

    if (run.integrationTurnId) {
      this.services.integrations.assertDispatchAllowed(
        run.integrationTurnId,
        taskId,
        nodeId,
        effectiveReadOnly,
      );
      if (!this.isDispatchCurrent(runId, dispatchId)) return;
    }
    if (executor.startRun) {
      // Detached asynchronous execution on WS execution node (survives hub restarts)
      await executor.startRun(runRequest);
      if (!this.isDispatchCurrent(runId, dispatchId)) {
        // Cancelled while the node was accepting the run: stop the freshly started agent.
        await executor.cancelRun(runId).catch((err: unknown) => {
          this.ctx.logger.warn({ err, runId }, "Failed to stop run cancelled during dispatch");
        });
      }
    } else if (!this.activeRunPromises.has(runId)) {
      const execPromise = KeyedAsyncLock.detached(() =>
        this.driveInProcessRunExecution(executor, runRequest),
      );
      this.activeRunPromises.set(runId, execPromise);
      void execPromise.finally(() => {
        this.activeRunPromises.delete(runId);
        this.ctx.runDetached(() => this.services.decisions.maybeWakeWaitingParents(taskId));
      });
    }
  }

  /** Delivers an outbox `cancel_run` command: stops the agent process on its node. */
  async deliverCancelRun(
    cmd: typeof outboxCommands.$inferSelect,
    executor: NodeExecutor,
  ): Promise<void> {
    const payload = JSON.parse(cmd.payloadJson) as CancelRunCommandPayload;
    await executor.cancelRun(payload.runId);
  }

  /** Recover live output before a cancellation or interruption deletes the run journal. */
  transcriptForSettlement(row: typeof runs.$inferSelect): string | null {
    const existingTranscript = this.ctx.getRunTranscriptJson(row.id, row.transcriptJson);
    if (row.status !== "running" && row.status !== "starting") return existingTranscript;
    if (existingTranscript && !this.runContexts.has(row.id)) return existingTranscript;
    // Older runs without a dispatch id can still be rebuilt from their event history.
    return this.buildTranscriptJson(this.getOrRehydrateRunContext(row));
  }

  private buildTranscriptJson(ctx: RunIngestionContext, fallbackSummary?: string): string {
    return serializeTranscriptForStorage(ctx.transcript.toTranscript(fallbackSummary));
  }

  private resolveRunWaiters(runId: string): void {
    const waiters = this.runWaiters.get(runId);
    if (!waiters) return;
    this.runWaiters.delete(runId);
    for (const resolve of waiters) {
      resolve();
    }
  }

  getOrRehydrateRunContext(
    row: typeof runs.$inferSelect,
    allowLegacyEvents = true,
  ): RunIngestionContext {
    const existing = this.runContexts.get(row.id);
    if (existing && existing.dispatchId === row.currentDispatchId) return existing;

    this.dropRunContext(row.id);
    const dispatchId = row.currentDispatchId ?? "";
    const ctx = createRunIngestionContext(
      {
        runId: row.id,
        taskId: row.taskId,
        dispatchId,
        nodeId: row.nodeId,
        alias: row.alias,
        agentId: row.agentId,
        model: row.model,
      },
      new TranscriptAccumulator(),
      row.lastNodeEventSeq,
      Boolean(isIntegrationLead(row)),
      this.streamSeq,
    );
    const journal = this.ctx.db
      .select({ opJson: runJournal.opJson })
      .from(runJournal)
      .where(and(eq(runJournal.runId, row.id), eq(runJournal.dispatchId, dispatchId)))
      .orderBy(asc(runJournal.id))
      .all();
    for (const { opJson } of journal) {
      try {
        const op = JSON.parse(opJson) as RunJournalOp;
        if (op.kind !== "reply_mode") ctx.transcript.applyStreamOp(op);
        ctx.reply?.apply(op);
      } catch (err) {
        this.ctx.logger.warn({ err, runId: row.id }, "Skipping unreadable run journal entry");
      }
    }
    ctx.reply?.hide();
    // Runs started before journaling used durable delta and tool events.
    if (allowLegacyEvents && !journal.length) {
      const pastEvents = this.ctx.db
        .select()
        .from(events)
        .where(eq(events.runId, row.id))
        .orderBy(asc(events.seq))
        .all();
      for (const evRow of pastEvents) {
        ctx.transcript.applyVaelEvent({
          type: evRow.type,
          payload: parseJsonRecord(evRow.payloadJson),
          seq: evRow.seq,
        });
      }
    }
    this.runContexts.set(row.id, ctx);
    return ctx;
  }

  async failRunIfCurrent(runId: string, dispatchId: string, msg: string): Promise<void> {
    await this.runIngestLock.withLock(runId, async () => {
      if (!this.ctx.sqlite.open) return;
      const current = this.ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
      if (
        !current ||
        current.currentDispatchId !== dispatchId ||
        isTerminalRunStatus(current.status)
      ) {
        return;
      }
      const ctx = this.getOrRehydrateRunContext(current);
      const now = Date.now();
      const transcriptJson = this.buildTranscriptJson(ctx);
      this.ctx.uow.run((tx) => {
        this.settleFailedRunInTx(current, { message: msg, transcriptJson, now });
        tx.afterCommit(() => this.releaseRunResources(current));
      });
      this.ctx.runDetached(() => this.services.decisions.maybeWakeWaitingParents(current.taskId));
    });
  }

  integrationProgress(runId: string, dispatchId: string | null, activity = false) {
    const ctx = this.runContexts.get(runId);
    if (ctx?.dispatchId !== dispatchId || !ctx.reply) return;
    const preview = ctx.reply.snapshot(ctx.transcript);
    return activity
      ? { ...preview, ...integrationActivity(ctx.transcript.recentBlocks(128)) }
      : preview;
  }

  async handleNodeRunEvent(
    nodeId: string,
    runId: string,
    dispatchId: string,
    ev: NormalizedRunEvent,
    nodeEventSeq?: number,
  ): Promise<void> {
    let ackPayload: { ackedSeq: number; terminalAck: boolean } | null = null;
    let wakeTaskId: string | null = null;
    let dispatchQueueTaskId: string | null = null;

    await this.runIngestLock.withLock(runId, async () => {
      if (!this.ctx.sqlite.open) return;
      const terminalStatuses = new Set<string>(["completed", "failed", "cancelled"]);
      // Dispatch fencing + terminal-state monotonicity: ignore stale, cancelled, or post-terminal events
      const current = this.ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
      if (
        !current ||
        current.nodeId !== nodeId ||
        current.currentDispatchId !== dispatchId ||
        terminalStatuses.has(current.status)
      ) {
        if (nodeEventSeq !== undefined) {
          ackPayload = {
            ackedSeq: nodeEventSeq,
            terminalAck:
              ev.kind === "finished" ||
              ev.kind === "error" ||
              Boolean(current && terminalStatuses.has(current.status)),
          };
        }
        return;
      }

      if (nodeEventSeq !== undefined && nodeEventSeq <= current.lastNodeEventSeq) {
        if (ev.kind === "finished" || ev.kind === "error") {
          ackPayload = { ackedSeq: current.lastNodeEventSeq, terminalAck: true };
        }
        return;
      }

      const ctx = this.getOrRehydrateRunContext(current);
      if (nodeEventSeq !== undefined) {
        // Deltas are durable only once journaled: skip replays of ones still buffered in memory.
        if (nodeEventSeq <= ctx.lastSeenNodeSeq) return;
        ctx.lastSeenNodeSeq = nodeEventSeq;
      }
      const now = Date.now();

      const integrationLead = isIntegrationLead(current);
      if (ev.kind === "delta") {
        const replyChanged = this.recordRunOp(
          ctx,
          {
            kind: "delta",
            channel: ev.channel === "thought" ? "thought" : "assistant",
            text: ev.text,
            ...(ev.messageId !== undefined && { messageId: ev.messageId }),
            ...(ev.replace && { replace: true }),
            ...(integrationLead && ev.channel === "assistant" && ev.phase
              ? { phase: ev.phase }
              : {}),
          },
          nodeEventSeq,
        );
        this.scheduleRunStreamFlush(ctx);
        if (ctx.journalPendingChars >= JOURNAL_FLUSH_CHARS) {
          const durableSeq = this.flushRunJournal(ctx);
          if (durableSeq !== null) ackPayload = { ackedSeq: durableSeq, terminalAck: false };
        } else {
          this.scheduleRunJournalFlush(ctx);
        }
        if (replyChanged) this.services.integrations.replyChanged(runId);
        return;
      }

      // Every other event is ordered after the buffered deltas: broadcast them first. The
      // journal is written before (or with) the event, so `last_node_event_seq` never moves past
      // a delta that is not durable yet.
      this.flushRunStream(ctx);
      if (ev.kind === "finished" || ev.kind === "error") {
        // The settle patch persists the full transcript, which supersedes the journal.
        this.discardRunJournal(ctx);
      } else if (ev.kind !== "tool_use" && ev.kind !== "tool_result") {
        this.flushRunJournal(ctx);
      }

      if (ev.kind === "started") {
        this.ctx.uow.run((tx) => {
          if (ctx.reply && ev.replyMode) {
            const op = { kind: "reply_mode", mode: ev.replyMode } as const;
            ctx.reply.apply(op);
            this.ctx.db
              .insert(runJournal)
              .values({
                runId,
                dispatchId,
                opJson: JSON.stringify(op),
                createdAt: now,
              })
              .run();
          }
          const startedPatch = {
            providerSessionId: ev.providerSessionId,
            startedAt: current.startedAt ?? now,
            ...(nodeEventSeq !== undefined ? { lastNodeEventSeq: nodeEventSeq } : {}),
          };
          if (canTransitionRun(current.status, "running")) {
            this.transitionRunAndBroadcastInTx(tx, current, "running", startedPatch);
          } else {
            // Late/duplicate `started` for a run that already moved on: keep its status.
            this.ctx.db.update(runs).set(startedPatch).where(eq(runs.id, runId)).run();
          }

          if (ev.pgid) {
            this.ctx.db
              .insert(processGroups)
              .values({
                id: createPrefixedId("pg"),
                taskId: current.taskId,
                nodeId: current.nodeId,
                runId,
                pgid: ev.pgid,
                label: `agent:${current.agentId}`,
                alive: 1,
                startedAt: now,
                endedAt: null,
              })
              .run();
          }

          if (
            ev.sessionContinuity === "fresh_after_resume" ||
            ev.sessionContinuity === "fresh_after_fork"
          ) {
            // The agent could not continue the requested session: the run started a fresh one,
            // seeded with a handoff. Surface it on the run's timeline.
            this.ctx.insertEventInTx({
              taskId: current.taskId,
              runId,
              nodeId: current.nodeId,
              type: "run.session_fallback",
              payload: {
                runId,
                alias: current.alias,
                requested: ev.sessionContinuity === "fresh_after_fork" ? "fork" : "resume",
                previousSessionId: current.providerSessionId,
                providerSessionId: ev.providerSessionId,
                reason: ev.sessionFallbackReason ?? null,
              },
              now,
            });
          }

          this.upsertProviderSessionInTx({
            taskId: current.taskId,
            nodeId: current.nodeId,
            alias: current.alias,
            agentId: current.agentId,
            model: current.model,
            providerSessionId: ev.providerSessionId,
            syncedUntilSeq: this.admissionSeq(runId),
            profilesFingerprint: this.runProfilesFingerprints.get(runId),
            now,
          });

          // Cache live ACP configOptions/models on configured providers
          if (ev.configOptions && ev.configOptions.length > 0) {
            this.cacheDiscoveredConfigOptionsInTx(
              current.nodeId,
              current.agentId,
              ev.configOptions,
              now,
            );
          }
        });
        if (nodeEventSeq !== undefined) {
          ackPayload = { ackedSeq: nodeEventSeq, terminalAck: false };
        }
      } else if (ev.kind === "tool_use" || ev.kind === "tool_result") {
        const op: RunStreamOp =
          ev.kind === "tool_use"
            ? {
                kind: "tool_use",
                toolCallId: ev.toolCallId,
                name: ev.name,
                ...(ev.toolKind ? { toolKind: ev.toolKind } : {}),
                input: ev.input,
                ts: now,
              }
            : {
                kind: "tool_result",
                toolCallId: ev.toolCallId,
                status: ev.status,
                output: ev.output,
                ts: now,
              };
        this.recordRunOp(ctx, op, nodeEventSeq);
        this.flushRunStream(ctx);
        this.ctx.uow.run(() => {
          this.writeRunJournalInTx(ctx, now);
          this.ctx.insertEventInTx({
            taskId: current.taskId,
            runId,
            nodeId: current.nodeId,
            type: ev.kind === "tool_use" ? "run.tool_use" : "run.tool_result",
            payload: capToolEventPayload(ev),
            now,
          });
        });
        if (nodeEventSeq !== undefined) {
          ackPayload = { ackedSeq: nodeEventSeq, terminalAck: false };
        }
      } else if (ev.kind === "usage") {
        this.ctx.db
          .update(runs)
          .set({
            tokenUsageJson: JSON.stringify(ev),
            ...(nodeEventSeq !== undefined ? { lastNodeEventSeq: nodeEventSeq } : {}),
          })
          .where(eq(runs.id, runId))
          .run();
        if (nodeEventSeq !== undefined) {
          ackPayload = { ackedSeq: nodeEventSeq, terminalAck: false };
        }
      } else if (ev.kind === "cursor") {
        if (ev.canFork && ev.cursorId && !current.providerCursorBefore) {
          this.ctx.db
            .update(runs)
            .set({
              providerCursorBefore: ev.cursorId,
              ...(nodeEventSeq !== undefined ? { lastNodeEventSeq: nodeEventSeq } : {}),
            })
            .where(and(eq(runs.id, runId), isNull(runs.providerCursorBefore)))
            .run();
        } else if (nodeEventSeq !== undefined) {
          this.ctx.db
            .update(runs)
            .set({ lastNodeEventSeq: nodeEventSeq })
            .where(eq(runs.id, runId))
            .run();
        }
        if (nodeEventSeq !== undefined) {
          ackPayload = { ackedSeq: nodeEventSeq, terminalAck: false };
        }
      } else if (ev.kind === "finished") {
        const summary = ev.summary ?? ctx.transcript.getFallbackSummary();
        this.ctx.uow.run((tx) => {
          const fresh = this.ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
          if (
            !fresh ||
            fresh.currentDispatchId !== dispatchId ||
            terminalStatuses.has(fresh.status)
          ) {
            return;
          }
          tx.afterCommit(() => this.releaseRunResources(fresh));

          const hasPendingDecision = Boolean(
            this.ctx.db
              .select({ id: decisions.id })
              .from(decisions)
              .where(
                and(
                  eq(decisions.runId, runId),
                  or(eq(decisions.status, "pending"), eq(decisions.resumePending, 1)),
                ),
              )
              .get(),
          );
          const hasPendingChildWait = parseJsonArray(fresh.waitingForRunIdsJson).length > 0;

          ctx.transcript.settleRunningTools(
            ev.stopReason === "cancelled" ? "failed" : "completed",
            now,
          );
          // A provider summary is not a user-facing answer.
          const finalTranscript = ctx.reply
            ? ctx.reply.finalize(ctx.transcript)
            : ctx.transcript.toTranscript(summary);
          const transcriptJson = serializeTranscriptForStorage(finalTranscript);
          const counselAnswer =
            fresh.triggerKind === "counsel"
              ? this.services.counsel.extractAnswer(finalTranscript)
              : null;
          const emptyCounselReply =
            fresh.triggerKind === "counsel" &&
            ev.stopReason !== "cancelled" &&
            !hasPendingDecision &&
            !hasPendingChildWait &&
            !counselAnswer;

          // Transition to waiting_decision / waiting_children only once the ACP turn has actually exited.
          // A counsel adviser that exits without producing any reply is treated as failed so it is
          // never offered to the Lead for weighing and can be asked again.
          const nextStatus: RunStatus =
            ev.stopReason === "cancelled"
              ? "cancelled"
              : hasPendingDecision
                ? "waiting_decision"
                : hasPendingChildWait
                  ? "waiting_children"
                  : emptyCounselReply
                    ? "failed"
                    : "completed";

          if (fresh.integrationTurnId && nextStatus === "cancelled")
            this.dismissPendingDecisionsInTx(fresh, now);
          const isSuspended =
            nextStatus === "waiting_decision" || nextStatus === "waiting_children";
          const emptyCounselError = "The adviser finished without a reply.";
          this.ctx.transitionRunInTx(fresh, nextStatus, {
            ...(isSuspended
              ? { runTokenHash: null, endedAt: null }
              : terminalRunPatch(
                  nextStatus === "cancelled"
                    ? "cancelled"
                    : nextStatus === "failed"
                      ? "failed"
                      : "completed",
                  now,
                )),
            ...(emptyCounselReply ? { errorMessage: emptyCounselError } : {}),
            summary: summary || fresh.summary,
            transcriptJson,
            providerSessionId: ev.providerSessionId ?? fresh.providerSessionId,
            ...(nodeEventSeq !== undefined ? { lastNodeEventSeq: nodeEventSeq } : {}),
          });

          this.ctx.insertEventInTx({
            taskId: current.taskId,
            runId,
            nodeId: current.nodeId,
            type:
              nextStatus === "waiting_decision" || nextStatus === "waiting_children"
                ? "run.suspended"
                : nextStatus === "failed"
                  ? "run.failed"
                  : "run.completed",
            payload:
              nextStatus === "failed"
                ? {
                    runId,
                    alias: current.alias,
                    agentId: current.agentId,
                    model: current.model,
                    error: emptyCounselError,
                  }
                : {
                    runId,
                    alias: current.alias,
                    agentId: current.agentId,
                    model: current.model,
                    stopReason: ev.stopReason,
                    waitingReason:
                      nextStatus === "waiting_decision"
                        ? "decision"
                        : nextStatus === "waiting_children"
                          ? "children"
                          : null,
                    summary,
                  },
            now,
          });

          if (nextStatus === "completed") {
            if (fresh.triggerKind === "review") {
              this.services.reviews.recordReviewResultInTx(runId, finalTranscript, now);
            } else if (fresh.triggerKind === "counsel" && counselAnswer) {
              this.services.counsel.recordAnswerInTx(runId, counselAnswer, now);
            } else if (!fresh.parentRunId) {
              this.services.counsel.recordWeighingInTx(runId, finalTranscript, now);
              dispatchQueueTaskId = fresh.taskId;
              tx.afterCommit(() => {
                this.services.titles.scheduleRefinementCheck(fresh.taskId, "turn_settled");
              });
            }
            if (fresh.readOnly === 0) {
              tx.afterCommit(() => {
                this.ctx.runDetached(async () => {
                  if (this.services.tasks.hasAnchoredArtifacts(fresh.taskId)) {
                    await this.services.tasks.refreshTaskMountHeadShas(fresh.taskId);
                  }
                });
              });
            }
          } else if (!fresh.parentRunId && !isSideRunTrigger(fresh.triggerKind)) {
            if (nextStatus === "waiting_decision") {
              this.services.runQueue.pauseQueueIfNonEmptyInTx(
                fresh.taskId,
                "waiting_decision",
                now,
              );
              tx.afterCommit(() => {
                this.services.titles.scheduleRefinementCheck(fresh.taskId, "turn_settled");
              });
            } else if (nextStatus === "waiting_children") {
              this.services.runQueue.pauseQueueIfNonEmptyInTx(
                fresh.taskId,
                "waiting_children",
                now,
              );
            } else if (nextStatus === "failed") {
              this.services.runQueue.pauseQueueIfNonEmptyInTx(fresh.taskId, "run_failed", now);
            }
          }

          const finalSessionId = ev.providerSessionId ?? fresh.providerSessionId;
          const runFingerprint = this.runProfilesFingerprints.get(runId);
          this.runProfilesFingerprints.delete(runId);
          if (finalSessionId) {
            this.upsertProviderSessionInTx({
              taskId: current.taskId,
              nodeId: current.nodeId,
              alias: current.alias,
              agentId: current.agentId,
              model: current.model,
              providerSessionId: finalSessionId,
              syncedUntilSeq: this.admissionSeq(runId),
              profilesFingerprint: runFingerprint,
              now,
            });
          }
        });
        wakeTaskId = current.taskId;
        if (nodeEventSeq !== undefined) {
          ackPayload = { ackedSeq: nodeEventSeq, terminalAck: true };
        }
      } else if (ev.kind === "error") {
        const transcriptJson = this.buildTranscriptJson(ctx);
        this.ctx.uow.run((tx) => {
          const fresh = this.ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
          if (
            !fresh ||
            fresh.currentDispatchId !== dispatchId ||
            terminalStatuses.has(fresh.status)
          ) {
            return;
          }
          tx.afterCommit(() => this.releaseRunResources(fresh));
          if (ev.configOptions && ev.configOptions.length > 0) {
            this.cacheDiscoveredConfigOptionsInTx(
              current.nodeId,
              current.agentId,
              ev.configOptions,
              now,
            );
          }
          this.settleFailedRunInTx(fresh, {
            message: ev.message,
            transcriptJson,
            lastNodeEventSeq: nodeEventSeq,
            now,
          });
        });
        wakeTaskId = current.taskId;
        if (nodeEventSeq !== undefined) {
          ackPayload = { ackedSeq: nodeEventSeq, terminalAck: true };
        }
      }

      // Settled runs release their in-memory handles via afterCommit hooks (before broadcast).
      if (integrationLead && ev.kind !== "cursor" && ev.kind !== "usage") {
        this.services.integrations.replyChanged(runId);
      }
    });

    if (ackPayload) {
      const ack = ackPayload as { ackedSeq: number; terminalAck: boolean };
      this.sendRunAck(nodeId, runId, dispatchId, ack.ackedSeq, ack.terminalAck);
    }

    const taskToWake: string | null = wakeTaskId;
    if (taskToWake) {
      this.ctx.runDetached(() => this.services.decisions.maybeWakeWaitingParents(taskToWake));
    }
    const taskToDispatchQueue: string | null = dispatchQueueTaskId;
    if (taskToDispatchQueue) {
      this.ctx.runDetached(() =>
        this.services.runQueue.maybeDispatchNextQueuedMessage(taskToDispatchQueue),
      );
    }
  }

  private cacheDiscoveredConfigOptionsInTx(
    nodeId: string,
    agentId: string,
    configOptions: AgentConfigOption[],
    now: number,
  ): void {
    const cfgRow = this.services.agents.getAgentConfigRow(nodeId, agentId);
    if (!cfgRow) return;
    const discoveredModels: string[] = [];
    for (const opt of configOptions) {
      if (opt.category === "model" || opt.id === "model") {
        for (const ch of opt.options) {
          if (!discoveredModels.includes(ch.value)) discoveredModels.push(ch.value);
        }
      }
    }
    const previousOptions = parseConfigOptions(cfgRow.discoveredOptionsJson);
    const previousById = new Map(previousOptions.map((opt) => [opt.id, opt]));
    // Live runs report configOptions AFTER applying per-run overrides (e.g. a one-off `plan` mode).
    // Refresh the discovered schema/choices without overwriting the baseline `currentValue` when
    // the previously discovered baseline value is still supported.
    const mergedOptions: AgentConfigOption[] = configOptions.map((opt) => {
      const prev = previousById.get(opt.id);
      if (
        prev?.currentValue &&
        (opt.options.length === 0 || opt.options.some((ch) => ch.value === prev.currentValue))
      ) {
        return { ...opt, currentValue: prev.currentValue };
      }
      return opt;
    });
    const storedDefaults = parseStringRecord(cfgRow.defaultOptionsJson);
    const cleanedDefaults = sanitizeStoredAcpOptions(storedDefaults, mergedOptions);
    this.ctx.db
      .update(nodeAgentConfigs)
      .set({
        discoveredOptionsJson: JSON.stringify(mergedOptions),
        discoveredModelsJson:
          discoveredModels.length > 0
            ? JSON.stringify(discoveredModels)
            : cfgRow.discoveredModelsJson,
        ...(cleanedDefaults.changed
          ? { defaultOptionsJson: JSON.stringify(cleanedDefaults.options) }
          : {}),
        lastProbeStatus: "ready",
        lastProbeError: null,
        lastProbedAt: now,
        updatedAt: now,
      })
      .where(and(eq(nodeAgentConfigs.nodeId, nodeId), eq(nodeAgentConfigs.agentId, agentId)))
      .run();
  }

  private acceptInteractiveRequest(
    nodeId: string,
    runId: string,
    dispatchId: string,
    req: PendingPermissionRequest | PendingElicitationRequest,
  ): boolean {
    if (!this.ctx.sqlite.open) return false;
    const current = this.ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
    if (!current || (dispatchId && current.currentDispatchId !== dispatchId)) {
      return false;
    }
    if (
      req.runId !== runId ||
      req.taskId !== current.taskId ||
      req.nodeId !== current.nodeId ||
      current.nodeId !== nodeId ||
      !isLiveRunStatus(current.status) ||
      (current.integrationTurnId && !dispatchId)
    )
      return false;
    const ctx = this.runContexts.get(runId);
    if (ctx && ctx.dispatchId === dispatchId) ctx.reply?.hide();
    return true;
  }

  handleNodePermissionRequest(
    nodeId: string,
    runId: string,
    dispatchId: string,
    req: PendingPermissionRequest,
  ): void {
    if (!this.acceptInteractiveRequest(nodeId, runId, dispatchId, req)) return;
    this.pendingPermissions.set(req.requestId, req);
    if (this.runContexts.get(runId)?.reply) this.services.integrations.replyChanged(runId);
    this.ctx.emitTransient("vael.permissionRequest", req);
    this.ctx.dispatchPushAsync({
      title: `${BRAND.name} — Permission requested`,
      body: req.toolTitle || req.toolKind || "An agent requested approval to run an action.",
      taskId: req.taskId,
      tag: `${BRAND.cli}-perm-${req.taskId}`,
    });
  }

  handleNodeElicitationRequest(
    nodeId: string,
    runId: string,
    dispatchId: string,
    req: PendingElicitationRequest,
  ): void {
    if (!this.acceptInteractiveRequest(nodeId, runId, dispatchId, req)) return;
    this.pendingElicitations.set(req.requestId, req);
    if (this.runContexts.get(runId)?.reply) this.services.integrations.replyChanged(runId);
    this.ctx.emitTransient("vael.elicitationRequest", req);
    this.ctx.dispatchPushAsync({
      title: `${BRAND.name} — Input requested`,
      body: req.title || req.message || "An agent is waiting for your answer.",
      taskId: req.taskId,
      tag: `${BRAND.cli}-elicit-${req.taskId}`,
    });
  }

  private async driveInProcessRunExecution(
    executor: NodeExecutor,
    params: import("@vael/shared").NodeExecuteRunRequest,
  ): Promise<void> {
    try {
      await executor.executeRun(
        params,
        async (ev) => {
          await this.handleNodeRunEvent(
            executor.descriptor.id,
            params.runId,
            params.dispatchId,
            ev,
          );
        },
        (req) => {
          this.handleNodePermissionRequest(
            executor.descriptor.id,
            params.runId,
            params.dispatchId,
            req,
          );
        },
        (req) => {
          this.handleNodeElicitationRequest(
            executor.descriptor.id,
            params.runId,
            params.dispatchId,
            req,
          );
        },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.failRunIfCurrent(params.runId, params.dispatchId, msg);
    } finally {
      this.clearPendingPermissionsForRun(params.runId);
      this.clearPendingElicitationsForRun(params.runId);
      this.revokeTokensForRun(params.runId);
      this.runContexts.delete(params.runId);
      this.resolveRunWaiters(params.runId);
    }
  }

  // The prompt and run.started are committed together. Never advance a session
  // over events that arrived during dispatch, execution or reattachment.
  admissionSeq(runId: string): number {
    return (
      this.ctx.db
        .select({ seq: events.seq })
        .from(events)
        .where(and(eq(events.runId, runId), eq(events.type, "run.started")))
        .get()?.seq ?? 0
    );
  }

  private upsertProviderSessionInTx(input: {
    taskId: string;
    nodeId: string;
    alias: string;
    agentId: string;
    model: string;
    providerSessionId: string;
    syncedUntilSeq: number;
    profilesFingerprint?: string;
    now: number;
  }): void {
    const existing = this.ctx.db
      .select()
      .from(providerSessions)
      .where(
        and(
          eq(providerSessions.taskId, input.taskId),
          eq(providerSessions.nodeId, input.nodeId),
          eq(providerSessions.alias, input.alias),
          eq(providerSessions.agentId, input.agentId),
          eq(providerSessions.model, input.model),
        ),
      )
      .get();

    if (existing) {
      this.ctx.db
        .update(providerSessions)
        .set({
          providerSessionId: input.providerSessionId,
          syncedUntilSeq: input.syncedUntilSeq,
          ...(input.profilesFingerprint !== undefined
            ? { profilesFingerprint: input.profilesFingerprint }
            : {}),
          lastActiveAt: input.now,
        })
        .where(eq(providerSessions.id, existing.id))
        .run();
    } else {
      this.ctx.db
        .insert(providerSessions)
        .values({
          id: createPrefixedId("ps"),
          taskId: input.taskId,
          nodeId: input.nodeId,
          alias: input.alias,
          agentId: input.agentId,
          model: input.model,
          providerSessionId: input.providerSessionId,
          syncedUntilSeq: input.syncedUntilSeq,
          profilesFingerprint: input.profilesFingerprint ?? null,
          lastActiveAt: input.now,
        })
        .run();
    }
  }

  async waitForRun(runId: string): Promise<RunRecord> {
    const pending = this.activeRunPromises.get(runId);
    if (pending) {
      await pending;
      return this.getRun(runId);
    }
    const current = this.ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
    if (!current) {
      throw new VaelError("NOT_FOUND", `Run '${runId}' not found`);
    }
    if (!isLiveRunStatus(current.status)) {
      const attMap = this.services.attachments.getAttachmentsByRunIds([current.id]);
      return this.mapRunRow(current, true, attMap.get(current.id) ?? []);
    }
    await new Promise<void>((resolve) => {
      const list = this.runWaiters.get(runId) ?? [];
      list.push(resolve);
      this.runWaiters.set(runId, list);
    });
    return this.getRun(runId);
  }

  /** The latest run of the conversation itself: not a child, and not rewound. */
  latestTopLevelRun(taskId: string): typeof runs.$inferSelect | null {
    return (
      this.ctx.db
        .select()
        .from(runs)
        .where(
          and(eq(runs.taskId, taskId), isNull(runs.parentRunId), isNull(runs.supersededByRewindId)),
        )
        .orderBy(desc(runs.createdAt), desc(runs.id))
        .get() ?? null
    );
  }

  /** The run record without its transcript, or null if the run does not exist. */
  getRunSummary(runId: string): RunRecord | null {
    const row = this.ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
    if (!row) return null;
    const attMap = this.services.attachments.getAttachmentsByRunIds([row.id]);
    return this.mapRunRow(row, false, attMap.get(row.id) ?? []);
  }

  getRun(runId: string, options?: { compactTools?: boolean }): RunRecord {
    const row = this.ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
    if (!row) {
      throw new VaelError("NOT_FOUND", `Run '${runId}' not found`);
    }
    const attMap = this.services.attachments.getAttachmentsByRunIds([row.id]);
    return this.mapRunRow(
      row,
      true,
      attMap.get(row.id) ?? [],
      undefined,
      options?.compactTools ? { compactTools: true } : undefined,
    );
  }

  /** Batch-loads specific runs (e.g. for surgical client sync deltas) in ascending chronological order. */
  getRunsByIds(runIds: readonly string[], options?: { compactTools?: boolean }): RunRecord[] {
    const uniqueIds = [...new Set(runIds)].filter(Boolean);
    if (uniqueIds.length === 0) return [];
    const rows = this.ctx.db
      .select()
      .from(runs)
      .where(and(inArray(runs.id, uniqueIds), isNull(runs.supersededByRewindId)))
      .orderBy(asc(runs.createdAt), asc(runs.id))
      .all();
    if (rows.length === 0) return [];
    const attMap = this.services.attachments.getAttachmentsByRunIds(rows.map((r) => r.id));
    const transcriptMap = this.ctx.getRunTranscriptJsonMap(rows);
    return rows.map((row) =>
      this.mapRunRow(
        row,
        true,
        attMap.get(row.id) ?? [],
        transcriptMap.get(row.id) ?? null,
        options?.compactTools ? { compactTools: true } : undefined,
      ),
    );
  }

  /** Returns the full, untruncated tool call payload for on-demand expansion in the UI. */
  getRunToolCall(runId: string, toolId: string): RunToolCallRecord {
    const row = this.ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
    if (!row) {
      throw new VaelError("NOT_FOUND", `Run '${runId}' not found`);
    }
    const liveCtx = this.runContexts.get(runId);
    const transcript = liveCtx
      ? liveCtx.transcript.toTranscript()
      : parseStoredTranscript(this.ctx.getRunTranscriptJson(row.id, row.transcriptJson));
    const tool = getTranscriptTools(transcript).find((t) => t.id === toolId);
    if (!tool) {
      throw new VaelError("NOT_FOUND", `Tool call '${toolId}' not found on run '${runId}'`);
    }
    if (liveCtx) {
      return tool;
    }
    const coldPayloads = this.ctx.getRunColdToolPayloads(row.id);
    return hydrateToolCallWithColdPayload(tool, coldPayloads?.[toolId]);
  }

  listRuns(taskId: string, options?: { compactTools?: boolean }): RunRecord[] {
    const rows = this.ctx.db
      .select()
      .from(runs)
      .where(and(eq(runs.taskId, taskId), isNull(runs.supersededByRewindId)))
      .orderBy(asc(runs.createdAt), asc(runs.id))
      .all();
    const attMap = this.services.attachments.getAttachmentsByRunIds(rows.map((r) => r.id));
    const transcriptMap = this.ctx.getRunTranscriptJsonMap(rows);
    return rows.map((r) =>
      this.mapRunRow(
        r,
        true,
        attMap.get(r.id) ?? [],
        transcriptMap.get(r.id) ?? null,
        options?.compactTools ? { compactTools: true } : undefined,
      ),
    );
  }

  listRunsPage(
    taskId: string,
    options: { beforeRunId?: string; upToRunId?: string; limit?: number; compactTools?: boolean },
  ): { runs: RunRecord[]; hasMore: boolean; totalRuns: number } {
    const task = this.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!task) {
      throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
    }
    const allRows = this.ctx.db
      .select()
      .from(runs)
      .where(and(eq(runs.taskId, taskId), isNull(runs.supersededByRewindId)))
      .orderBy(asc(runs.createdAt), asc(runs.id))
      .all();

    const totalRuns = allRows.length;
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 20)));

    let endIdx = totalRuns;
    if (options.beforeRunId) {
      const idx = allRows.findIndex((r) => r.id === options.beforeRunId);
      if (idx === -1) {
        return { runs: [], hasMore: false, totalRuns };
      }
      endIdx = idx;
    }

    let startIdx = Math.max(0, endIdx - limit);
    if (options.upToRunId) {
      const targetIdx = allRows.findIndex((r) => r.id === options.upToRunId);
      if (targetIdx !== -1 && targetIdx < endIdx) {
        startIdx = Math.min(startIdx, targetIdx);
      }
    }

    const sliceRows = allRows.slice(startIdx, endIdx);
    const sliceAttMap = this.services.attachments.getAttachmentsByRunIds(
      sliceRows.map((r) => r.id),
    );
    const sliceTranscriptMap = this.ctx.getRunTranscriptJsonMap(sliceRows);
    const slice = sliceRows.map((r) =>
      this.mapRunRow(
        r,
        true,
        sliceAttMap.get(r.id) ?? [],
        sliceTranscriptMap.get(r.id) ?? null,
        options.compactTools ? { compactTools: true } : undefined,
      ),
    );
    return {
      runs: slice,
      hasMore: startIdx > 0,
      totalRuns,
    };
  }

  private dismissPendingDecisionsInTx(run: typeof runs.$inferSelect, now: number): void {
    const { db } = this.ctx;
    const dismissed = db
      .update(decisions)
      .set({ status: "dismissed", answeredAt: now })
      .where(and(eq(decisions.runId, run.id), eq(decisions.status, "pending")))
      .run();
    if (!dismissed.changes) return;
    const pending = db
      .select({ id: decisions.id })
      .from(decisions)
      .where(and(eq(decisions.taskId, run.taskId), eq(decisions.status, "pending")))
      .get();
    if (!pending) this.ctx.transitionTaskInTx(run.taskId, "active");
  }

  /** The caller holds the task lock. Settle all members of a scoped turn before waking any waiters. */
  cancelInTx(
    run: typeof runs.$inferSelect,
    options: CancelRunOptions = {},
    now = Date.now(),
  ): void {
    const { preserveDecisionResume, interruptedReason } = options;
    const runId = run.id;
    const transcriptJson = this.transcriptForSettlement(run);
    const tx = this.ctx.uow.requireTx();
    this.ctx.transitionRunInTx(run, "cancelled", {
      ...terminalRunPatch("cancelled", now),
      ...(interruptedReason ? { interruptedReason } : {}),
      transcriptJson,
    });
    if (interruptedReason !== "steered" && !run.parentRunId && !isSideRunTrigger(run.triggerKind)) {
      this.services.runQueue.pauseQueueIfNonEmptyInTx(run.taskId, "run_cancelled", now);
    }
    if (!preserveDecisionResume) {
      if (run.integrationTurnId) this.dismissPendingDecisionsInTx(run, now);
      this.ctx.db
        .update(decisions)
        .set({ resumePending: 0 })
        .where(and(eq(decisions.runId, runId), eq(decisions.resumePending, 1)))
        .run();
    }
    this.ctx.insertEventInTx({
      taskId: run.taskId,
      runId,
      nodeId: run.nodeId,
      type: "run.cancelled",
      payload: {
        runId,
        ...(interruptedReason ? { reason: interruptedReason } : {}),
        ...(preserveDecisionResume && run.integrationTurnId
          ? { preserveDecisionResume: true }
          : {}),
      },
      now,
    });
    // Stop the agent through the outbox: delivered right after commit, or once an
    // offline node reconnects.
    const cancelPayload: CancelRunCommandPayload = { runId };
    tx.enqueue({
      nodeId: run.nodeId,
      taskId: run.taskId,
      runId,
      commandType: "cancel_run",
      payload: cancelPayload,
      now,
    });
    tx.afterCommit(() => this.releaseRunResources(run));
  }

  async cancelRun(runId: string, options?: CancelRunOptions): Promise<RunRecord> {
    const initial = this.ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
    if (!initial) {
      throw new VaelError("NOT_FOUND", `Run '${runId}' not found`);
    }

    const cancelled = await this.ctx.withTaskLock(initial.taskId, async () => {
      const run = this.ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
      // Terminal runs are immutable: cancelling an already settled run is a no-op.
      if (!run || isTerminalRunStatus(run.status)) return null;

      this.ctx.uow.run(() => this.cancelInTx(run, options));
      return run;
    });

    if (cancelled) {
      // Wait (outside the task lock) for the first delivery attempt so callers such as rewind can
      // rely on the agent process being stopped when the node is reachable.
      await this.services.outbox.flushNodeOutbox(cancelled.nodeId, {
        commandTypes: ["cancel_run"],
      });
      this.ctx.runDetached(() => this.services.decisions.maybeWakeWaitingParents(cancelled.taskId));
    }
    return this.getRun(runId);
  }

  /**
   * Tracelessly retracts a freshly sent top-level user run (e.g. via the 5-second Undo Send
   * window) before it has invoked any tools or settled as completed. Cancels live execution on
   * the node, marks the run superseded so it disappears cleanly from the timeline and handoff
   * history, and removes any unused pre-run checkpoint row.
   */
  async retractRun(runId: string): Promise<{ retracted: true; task: TaskDetail }> {
    const initial = this.ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
    if (!initial) {
      throw new VaelError("NOT_FOUND", `Run '${runId}' not found`);
    }
    if (initial.parentRunId || initial.triggerKind !== "user" || initial.supersededByRewindId) {
      throw new VaelError(
        "CONFLICT",
        "Only active or freshly sent top-level user messages can be retracted.",
      );
    }

    const retractedLive = await this.ctx.withTaskLock(initial.taskId, async () => {
      const run = this.ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
      if (!run || run.supersededByRewindId) {
        return null;
      }
      if (run.status === "completed") {
        throw new VaelError(
          "CONFLICT",
          "This turn has already completed. Use Edit from here to rewind instead.",
        );
      }

      // Inspect live/persisted transcript: if the agent already invoked any tools, require full rewind.
      const existingTranscript = this.transcriptForSettlement(run);
      const parsed = parseStoredTranscript(existingTranscript);
      const tools = parsed ? getTranscriptTools(parsed) : [];
      if (tools.length > 0) {
        throw new VaelError(
          "CONFLICT",
          "This turn has already started invoking tools. Stop and edit from here to safely rewind.",
        );
      }

      const now = Date.now();
      const retractMarker = `retract_${run.id}`;
      const wasLive = !isTerminalRunStatus(run.status);

      this.ctx.uow.run((tx) => {
        if (wasLive) {
          this.ctx.transitionRunInTx(run, "cancelled", {
            ...terminalRunPatch("cancelled", now),
            interruptedReason: "retracted",
            supersededByRewindId: retractMarker,
            transcriptJson: null,
          });
          this.ctx.db
            .update(decisions)
            .set({ resumePending: 0 })
            .where(and(eq(decisions.runId, runId), eq(decisions.resumePending, 1)))
            .run();
          const cancelPayload: CancelRunCommandPayload = { runId };
          tx.enqueue({
            nodeId: run.nodeId,
            taskId: run.taskId,
            runId,
            commandType: "cancel_run",
            payload: cancelPayload,
            now,
          });
          tx.afterCommit(() => this.releaseRunResources(run));
        } else {
          this.ctx.db
            .update(runs)
            .set({
              interruptedReason: "retracted",
              supersededByRewindId: retractMarker,
            })
            .where(eq(runs.id, run.id))
            .run();
        }

        // Clean up unused pre-run checkpoint metadata for the retracted run.
        this.ctx.db
          .delete(runCheckpoints)
          .where(and(eq(runCheckpoints.runId, run.id), eq(runCheckpoints.kind, "pre_run")))
          .run();

        const pendingDecision = this.ctx.db
          .select({ id: decisions.id })
          .from(decisions)
          .innerJoin(runs, eq(decisions.runId, runs.id))
          .where(
            and(
              eq(decisions.taskId, run.taskId),
              eq(decisions.status, "pending"),
              isNull(runs.supersededByRewindId),
            ),
          )
          .get();
        this.ctx.transitionTaskInTx(run.taskId, pendingDecision ? "needs_decision" : "active", {
          updatedAt: now,
        });

        this.ctx.insertEventInTx({
          taskId: run.taskId,
          runId: run.id,
          nodeId: run.nodeId,
          type: "run.retracted",
          payload: { runId: run.id },
          now,
        });
      });

      return wasLive ? run : null;
    });

    if (retractedLive) {
      await this.services.outbox.flushNodeOutbox(retractedLive.nodeId, {
        commandTypes: ["cancel_run"],
      });
    }

    return { retracted: true, task: this.services.tasks.getTask(initial.taskId) };
  }

  async retryRun(runId: string): Promise<RunRecord> {
    const original = this.ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
    if (!original) {
      throw new VaelError("NOT_FOUND", `Run '${runId}' not found`);
    }
    if (
      original.status === "running" ||
      original.status === "starting" ||
      original.status === "queued"
    ) {
      throw new VaelError("CONFLICT", `Run '${runId}' is already '${original.status}'`);
    }
    if (original.triggerKind === "counsel") return this.services.counsel.askAgain(runId);
    const originalAttachments =
      this.services.attachments.getAttachmentsByRunIds([original.id]).get(original.id) ?? [];
    return this.startRun(
      original.taskId,
      {
        parentRunId: original.parentRunId ?? undefined,
        retriedFromRunId: original.id,
        profileId: original.profileId ?? undefined,
        nodeId: original.nodeId,
        alias: original.alias,
        role: original.role as RunRole,
        agentId: original.agentId,
        model: original.model,
        cwdScope: original.cwdScope,
        prompt: original.prompt,
        ...(originalAttachments.length > 0
          ? { attachmentIds: originalAttachments.map((a) => a.id) }
          : {}),
        permissionMode: (original.permissionMode as PermissionMode) || "auto_edits",
        readOnly: original.readOnly === 1,
        providerOptions: parseStringRecord(original.providerOptionsJson),
        reuseSession: true,
      },
      {
        afterRunInsertInTx: (retryId) => this.services.counsel.moveWeighingInTx(runId, retryId),
      },
    );
  }

  verifyDispatchFence(runId: string, dispatchId: string): void {
    const run = this.ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
    if (!run) {
      throw new VaelError("NOT_FOUND", `Run '${runId}' not found`);
    }
    if (run.currentDispatchId !== dispatchId) {
      throw new VaelError(
        "STALE_DISPATCH",
        `Stale dispatch '${dispatchId}' for run '${runId}' (current: '${run.currentDispatchId ?? "none"}')`,
        { runId, dispatchId, currentDispatchId: run.currentDispatchId },
      );
    }
  }

  mapRunIndexRow(
    row: typeof runs.$inferSelect,
    hasDecision: boolean,
    transcriptJsonOverride?: string | null,
  ): RunIndexItem {
    let replyRaw = row.summary ?? "";
    if (!replyRaw) {
      const rawTranscript =
        transcriptJsonOverride !== undefined
          ? transcriptJsonOverride
          : this.ctx.getRunTranscriptJson(row.id, row.transcriptJson);
      const parsed = parseStoredTranscript(rawTranscript);
      if (parsed?.assistantText) {
        replyRaw = parsed.assistantText;
      }
    }
    const promptPreview = row.prompt.replace(/\s+/g, " ").trim().slice(0, 180);
    const replyPreview = stripMarkdownToPlainText(replyRaw, 180);

    return {
      id: row.id,
      parentRunId: row.parentRunId,
      retriedFromRunId: row.retriedFromRunId ?? null,
      steeredFromRunId: row.steeredFromRunId ?? null,
      profileId: row.profileId ?? null,
      alias: row.alias,
      role: row.role as RunRecord["role"],
      triggerKind: (row.triggerKind as RunTriggerKind) || "user",
      agentId: row.agentId,
      model: row.model,
      cwdScope: row.cwdScope,
      status: row.status as RunStatus,
      promptPreview,
      replyPreview,
      hasDecision: hasDecision || row.status === "waiting_decision",
      createdAt: row.createdAt,
    };
  }

  mapRunRow(
    row: typeof runs.$inferSelect,
    includeTranscript = true,
    runAttachments: AttachmentRecord[] = [],
    transcriptJsonOverride?: string | null,
    options?: { compactTools?: boolean },
  ): RunRecord {
    let transcript: RunTranscript | null = null;
    if (includeTranscript) {
      const rawTranscript =
        transcriptJsonOverride !== undefined
          ? transcriptJsonOverride
          : this.ctx.getRunTranscriptJson(row.id, row.transcriptJson);
      const parsed = parseStoredTranscript(rawTranscript);
      if (parsed) {
        transcript = options?.compactTools
          ? compactTranscriptForResponse(parsed)
          : hydrateTranscriptWithColdPayloads(parsed, this.ctx.getRunColdToolPayloads(row.id));
      }
    }
    return {
      id: row.id,
      taskId: row.taskId,
      nodeId: row.nodeId,
      parentRunId: row.parentRunId,
      retriedFromRunId: row.retriedFromRunId ?? null,
      steeredFromRunId: row.steeredFromRunId ?? null,
      profileId: row.profileId ?? null,
      alias: row.alias,
      role: row.role as RunRecord["role"],
      triggerKind: (row.triggerKind as RunTriggerKind) || "user",
      routingSource: (row.routingSource as RunRoutingSource) || "legacy",
      routingReason: row.routingReason ?? null,
      agentId: row.agentId,
      model: row.model,
      cwdScope: row.cwdScope,
      prompt: row.prompt,
      attachments: runAttachments,
      permissionMode: (row.permissionMode as PermissionMode) || "auto_edits",
      readOnly: row.readOnly === 1,
      ...(row.integrationTurnId && { permissionModeLocked: true }),
      providerOptions: parseStringRecord(row.providerOptionsJson),
      providerSessionId: row.providerSessionId,
      providerCursorBefore: row.providerCursorBefore ?? null,
      supersededByRewindId: row.supersededByRewindId ?? null,
      currentDispatchId: row.currentDispatchId,
      status: row.status as RunStatus,
      waitingForRunIds: parseJsonArray(row.waitingForRunIdsJson),
      summary: row.summary,
      transcript,
      errorMessage: row.errorMessage,
      interruptedReason: row.interruptedReason ?? null,
      tokenUsage: row.tokenUsageJson ? parseJsonRecord(row.tokenUsageJson) : null,
      createdAt: row.createdAt,
      startedAt: row.startedAt,
      endedAt: row.endedAt,
    };
  }
}
