import crypto from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LocalInProcessNode } from "@vael/node";
import {
  type AgentAuthMethod,
  type AgentCatalogEntry,
  type AgentConfigInput,
  type AgentConfigOption,
  type AgentInstallResult,
  type AgentProbeResult,
  type AgentProbeStatus,
  type AgentProfile,
  type AgentSetupProgress,
  type AgentSlashCommand,
  type ArtifactRecord,
  type AttachmentKind,
  type AttachmentRecord,
  type AttachmentSource,
  type AuthSessionState,
  type BrowseDirectoryInput,
  type BrowseDirectoryResult,
  type CloneRepoInput,
  type CloseTaskInput,
  type CreateRepoInput,
  type CreateTaskInput,
  type CreateTerminalInput,
  type CrossRepoContractHint,
  createPrefixedId,
  createTaskId,
  DEFAULT_MAX_PORT_SLOTS,
  type DecisionOption,
  type DecisionRecord,
  type DelegationPolicy,
  type DiscoveredSkill,
  type GlobalSettings,
  GlobalSettingsSchema,
  type GlobalSkillRecord,
  type ListTaskFilesInput,
  type MarkTaskReadyInput,
  type MountGitStatus,
  type MountTaskRepoInput,
  type NodeCheckpointMountSpec,
  type NodeCleanupTaskRequest,
  type NodeDrainRequest,
  type NodeDrainResult,
  type NodeExecutor,
  type NodeListTaskFilesResult,
  type NodeManagedRunSummary,
  type NodeMcpServerSpec,
  type NodeReadTaskFileResult,
  type NodeRecord,
  type NodeRepoRecord,
  type NodeRetargetMountResult,
  type NodeRunAttachment,
  type NodeShipMountResult,
  type NodeTerminalAttachResult,
  type NormalizedRunEvent,
  type OrchestratorPreview,
  type OrchestratorReadyAgent,
  type OutboxCommandRecord,
  type PendingPermissionRequest,
  type PermissionMode,
  type PortLease,
  type ProcessGroupRecord,
  type ProviderSessionRecord,
  type PublishArtifactInput,
  type PushStatus,
  type PushSubscribeInput,
  type PushSubscriptionSummary,
  type PushTestResult,
  portRangeForSlot,
  type ReadTaskFileInput,
  type RegisterRepoInput,
  type RelayAuthCallbackInput,
  type RelayAuthCallbackResult,
  type RepoEdgeOrigin,
  type RepoEdgeRecord,
  type RepoMountKind,
  type RepoRecord,
  type RepoRefEntry,
  type RepoRefsResult,
  type RepoRelationKind,
  type RepoStackRecord,
  type RepoVcsKind,
  type RepoWithLocations,
  type RequestDecisionInput,
  type RespondAuthElicitationInput,
  type RespondDecisionInput,
  type RespondPermissionInput,
  type RetargetTaskMountInput,
  type RewindRepoPreview,
  type RewindRunInput,
  type RunCheckpointKind,
  type RunCheckpointRecord,
  type RunCheckpointRepoSnapshot,
  type RunIndexItem,
  type RunRecord,
  type RunRewindPreview,
  type RunRole,
  type RunStatus,
  type RunTranscript,
  type RunTriggerKind,
  type ShipMountInput,
  type StartAgentAuthInput,
  type StartRunInput,
  slugify,
  stripMarkdownToPlainText,
  type TaskDetail,
  type TaskRecord,
  type TaskRepoDiff,
  type TaskRepoRecord,
  type TaskRewindRecord,
  type TaskRewindSessionMode,
  type TaskStatus,
  type TerminalSessionRecord,
  TranscriptAccumulator,
  type UndoRewindPreview,
  type UpdateRepoInput,
  type UpdateTaskInput,
  type UpsertAgentProfileInput,
  type UpsertRepoEdgeInput,
  type UpsertRepoStackInput,
  VaelError,
  type VaelEvent,
  type WaitRunsInput,
} from "@vael/shared";
import { KeyedAsyncLock } from "@vael/shared/locks";
import type Database from "better-sqlite3";
import { and, asc, desc, eq, gt, inArray, isNull, lte } from "drizzle-orm";
import pino, { type Logger } from "pino";
import {
  buildWorkspaceAttachmentRelPath,
  classifyAttachmentKind,
  extractTextAttachmentStats,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_RUN,
  normalizeAttachmentMimeType,
  ORPHAN_ATTACHMENT_TTL_MS,
  sanitizeAttachmentFilename,
} from "./attachments.js";
import {
  agentProfiles,
  artifacts,
  attachments,
  decisions,
  events,
  idempotencyKeys,
  nodeAgentConfigs,
  nodeRepos,
  nodes,
  openVaelDatabase,
  outboxCommands,
  portSlots,
  processGroups,
  providerSessions,
  repoEdges,
  repoStacks,
  repos,
  runCheckpoints,
  runs,
  taskRepos,
  taskRewinds,
  tasks,
  type VaelDatabaseHandle,
  type VaelDrizzleDb,
  vaelSettings,
} from "./db/index.js";
import {
  type BuiltProviderHandoff,
  buildDeltaProviderHandoff,
  buildFullProviderHandoff,
  DEFAULT_HANDOFF_MAX_CHARS,
  formatTurnHistoryForRead,
  type HistoryReadField,
  indexActiveTopLevelTurns,
  type ProviderHandoffMetadata,
  paginateHistoryText,
} from "./handoff.js";
import { type PushNotificationPayload, type PushSender, VaelPushService } from "./push.js";
import {
  type CancelRunCommandPayload,
  isDispatchOverdue,
  isTransientDeliveryError,
  RUN_DISPATCH_DEADLINE_MS,
  runCommandRetryDelayMs,
  type StartRunCommandPayload,
} from "./run-dispatcher.js";
import {
  assertRunTransition,
  assertTaskTransition,
  canTransitionRun,
  isClosedTaskStatus,
  isLiveRunStatus,
  isTerminalRunStatus,
  LIVE_RUN_STATUSES,
  taskStatusAfterRunFailure,
  terminalRunPatch,
} from "./run-lifecycle.js";
import { deriveRunToken, loadOrCreateRunTokenKey } from "./runtime-security.js";
import { UnitOfWork, type UowEventInput } from "./uow.js";

export type EventListener = (event: VaelEvent) => void;
export type TransientListener = (msg: { method: string; params: unknown }) => void;

export interface RunTokenClaims {
  taskId: string;
  runId: string;
  dispatchId: string;
  nodeId: string;
}

export interface ControlPlaneOptions {
  dataDir: string;
  dbPath?: string;
  localNode?: NodeExecutor;
  disableLocalNode?: boolean;
  reattachGraceMs?: number;
  outboxPollIntervalMs?: number;
  hubUrl?: string;
  mcpBinPath?: string;
  logger?: Logger;
  enableMockAgent?: boolean;
  pushSender?: PushSender;
  handoffMaxChars?: number;
}

interface RunIngestionContext {
  runId: string;
  taskId: string;
  dispatchId: string;
  nodeId: string;
  alias: string;
  agentId: string;
  model: string;
  transcript: TranscriptAccumulator;
  unackedDeltaCount: number;
}

function hashRunToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

interface StartRunInternalOptions {
  forkFromSessionId?: string | null;
  forkCursorId?: string | null;
  forkFallbackContextMd?: string | null;
  initialDeltaContextMd?: string | null;
}

export interface MountTaskRepoDetailedResult {
  mount: TaskRepoRecord;
  discoveredInstructions: string[];
  discoveredSkills: DiscoveredSkill[];
}

/** Outbox command types this control plane knows how to deliver; anything else is dead on arrival. */
const SUPPORTED_OUTBOX_COMMAND_TYPES: ReadonlySet<string> = new Set([
  "start_run",
  "cancel_run",
  "cleanup_task",
]);

const ACTIVE_TASK_STATUSES: TaskStatus[] = [
  "active",
  "needs_decision",
  "ready_for_review",
  "idle",
  "failed",
];

function normalizeRemoteUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  return url
    .trim()
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "");
}

function parseJsonArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function parseJsonRecord(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseStringRecord(raw: string): Record<string, string> {
  const rec = parseJsonRecord(raw);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function parseConfigOptions(raw: string): AgentConfigOption[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as AgentConfigOption[]) : [];
  } catch {
    return [];
  }
}

function parseSlashCommands(raw: string): AgentSlashCommand[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as AgentSlashCommand[]) : [];
  } catch {
    return [];
  }
}

function parseAuthMethods(raw: string): AgentAuthMethod[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as AgentAuthMethod[]) : [];
  } catch {
    return [];
  }
}

function deriveTaskTitleFromPrompt(prompt: string): string {
  const firstLine = prompt
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, "").trim())
    .find((line) => line.length > 0);
  if (!firstLine) return "";
  return firstLine.length > 72 ? `${firstLine.slice(0, 69).trimEnd()}...` : firstLine;
}

function defaultMcpBinPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../../mcp/dist/bin.js");
}

export class VaelControlPlane {
  private readonly dbHandle: VaelDatabaseHandle;
  readonly sqlite: Database.Database;
  private readonly uow: UnitOfWork;
  readonly db: VaelDrizzleDb;
  readonly dataDir: string;
  readonly logger: Logger;
  readonly pushService: VaelPushService;

  /**
   * Per-task lifecycle mutex. Every task-scoped state mutation goes through `withTaskLock` so the
   * lock key is always `task:<taskId>`. Re-entrant so lifecycle operations can compose
   * (e.g. rewind -> cancelRun -> startRun) without deadlocking.
   */
  private readonly taskLock = new KeyedAsyncLock({ reentrant: true });
  /** Per-node outbox delivery mutex (key: `node:<nodeId>`). */
  private readonly outboxLock = new KeyedAsyncLock();
  private runTokenKey: Buffer | null = null;
  private readonly runIngestLock = new KeyedAsyncLock();
  private readonly executors = new Map<string, NodeExecutor>();
  private readonly listeners = new Set<EventListener>();
  private readonly transientListeners = new Set<TransientListener>();
  private readonly authSessions = new Map<string, AuthSessionState>();
  private readonly pendingPermissions = new Map<string, PendingPermissionRequest>();
  private readonly runTokens = new Map<string, RunTokenClaims>();
  private readonly activeRunPromises = new Map<string, Promise<void>>();
  private readonly runContexts = new Map<string, RunIngestionContext>();
  private readonly runWaiters = new Map<string, Array<() => void>>();
  private readonly terminalSessionRoutes = new Map<string, { taskId: string; nodeId: string }>();
  private readonly reattachGraceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly autoResumedRunIds = new Set<string>();
  private readonly localNodeId: string;
  private readonly disableLocalNode: boolean;
  private readonly reattachGraceMs: number;
  private readonly outboxPollIntervalMs: number;
  private readonly mcpBinPath: string;
  private readonly enableMockAgent: boolean;
  private readonly handoffMaxChars: number;
  private hubUrl: string | null;
  private hubDraining = false;
  private outboxTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: ControlPlaneOptions) {
    this.dataDir = options.dataDir;
    this.dbHandle = openVaelDatabase(options.dbPath ?? `${options.dataDir}/vael.db`);
    this.sqlite = this.dbHandle.sqlite;
    this.db = this.dbHandle.db;
    this.outboxPollIntervalMs = options.outboxPollIntervalMs ?? 2_000;
    this.reattachGraceMs = options.reattachGraceMs ?? 25_000;
    this.disableLocalNode = Boolean(options.disableLocalNode && !options.localNode);
    this.hubUrl = options.hubUrl ?? null;
    this.mcpBinPath = options.mcpBinPath ?? defaultMcpBinPath();
    this.handoffMaxChars = options.handoffMaxChars ?? DEFAULT_HANDOFF_MAX_CHARS;
    this.logger =
      options.logger ??
      pino({
        name: "vaeld",
        level: process.env.VAEL_LOG_LEVEL ?? "silent",
      });
    this.uow = new UnitOfWork(this.sqlite, {
      logger: this.logger,
      publish: (committed) => this.emitEvents(committed),
      kickOutbox: (nodeIds) => {
        for (const nodeId of nodeIds) {
          this.runDetached(() => this.flushNodeOutbox(nodeId));
        }
      },
    });
    this.pushService = new VaelPushService({
      db: this.db,
      sqlite: this.sqlite,
      logger: this.logger,
      sender: options.pushSender,
    });

    if (this.disableLocalNode) {
      this.localNodeId = "node_local";
      this.enableMockAgent = options.enableMockAgent ?? process.env.VAEL_ENABLE_MOCK_AGENT === "1";
    } else {
      const localExecutor =
        options.localNode ??
        new LocalInProcessNode({
          dataDir: this.dataDir,
          enableMockAgent: options.enableMockAgent,
        });
      this.enableMockAgent =
        options.enableMockAgent ??
        (localExecutor.descriptor.agents.includes("mock") ||
          process.env.VAEL_ENABLE_MOCK_AGENT === "1");
      this.localNodeId = localExecutor.descriptor.id;
      this.registerNodeExecutor(localExecutor);
    }
  }

  getRuntimeHealth(): {
    mode: "hub-only" | "embedded";
    draining: boolean;
    nodes: number;
    onlineNodes: number;
    activeRuns: number;
  } {
    const allNodes = this.listNodes();
    const onlineNodes = allNodes.filter((n) => n.status === "online").length;
    const activeRunsRow = this.sqlite
      .prepare("SELECT COUNT(*) as cnt FROM runs WHERE status IN ('queued', 'starting', 'running')")
      .get() as { cnt: number } | undefined;
    return {
      mode: this.disableLocalNode ? "hub-only" : "embedded",
      draining: this.hubDraining,
      nodes: allNodes.length,
      onlineNodes,
      activeRuns: activeRunsRow?.cnt ?? 0,
    };
  }

  setHubDraining(draining: boolean): void {
    this.hubDraining = draining;
  }

  setHubUrl(url: string): void {
    this.hubUrl = url;
  }

  getHubUrl(): string | null {
    return this.hubUrl;
  }

  private withTaskLock<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    return this.taskLock.withLock(`task:${taskId}`, fn);
  }

  /**
   * Fire-and-forget background work that must not inherit the caller's lock ownership
   * (it may need the same task lock and has to queue behind the current critical section).
   */
  private runDetached(fn: () => Promise<unknown>): void {
    void KeyedAsyncLock.detached(fn).catch((err: unknown) => {
      this.logger.warn({ err }, "Detached control-plane background work failed");
    });
  }

  async start(): Promise<void> {
    this.recoverInFlightOutboxCommands();
    this.reconcileOrphanedRunsOnStartup();
    if (!this.disableLocalNode && this.executors.has(this.localNodeId)) {
      await this.reconcileNode(this.localNodeId);
    }
    await this.flushOutbox();

    if (!this.outboxTimer) {
      this.outboxTimer = setInterval(() => {
        void this.flushOutbox().catch((err) => {
          this.logger.error({ err }, "Outbox periodic flush failed");
        });
      }, this.outboxPollIntervalMs);
      this.outboxTimer.unref();
    }
  }

  /**
   * Reconciles in-flight runs left behind by a prior crash or daemon restart:
   * - In-process local runs cannot survive a daemon restart and are marked interrupted immediately.
   * - External WS node runs (including standalone local vael-node.service) enter a grace window
   *   so the node can reconnect and reattach seamlessly without interrupting active agents.
   */
  private reconcileOrphanedRunsOnStartup(): void {
    // Runs whose start was never accepted by a node are still owned by the outbox: it re-delivers
    // them after restart, so they are not orphans.
    const undelivered = this.runIdsWithUndeliveredStart();
    const staleRuns = this.db
      .select()
      .from(runs)
      .where(inArray(runs.status, [...LIVE_RUN_STATUSES]))
      .all()
      .filter((r) => !this.activeRunPromises.has(r.id) && !undelivered.has(r.id));

    if (staleRuns.length === 0) return;

    const externalNodeIds = new Set<string>();
    const immediateInterruptRunIds: string[] = [];

    for (const r of staleRuns) {
      const nodeRow = this.db.select().from(nodes).where(eq(nodes.id, r.nodeId)).get();
      const isEmbeddedLocal =
        !this.disableLocalNode &&
        (nodeRow?.transport === "in_process" || this.executors.has(r.nodeId));
      if (isEmbeddedLocal) {
        immediateInterruptRunIds.push(r.id);
      } else {
        externalNodeIds.add(r.nodeId);
      }
    }

    for (const runId of immediateInterruptRunIds) {
      this.markRunInterrupted(
        runId,
        "daemon_restart",
        "Interrupted by daemon restart — click Resume to continue.",
      );
    }

    for (const nodeId of externalNodeIds) {
      this.scheduleNodeReattachGrace(nodeId, "daemon_restart");
    }
  }

  private scheduleNodeReattachGrace(nodeId: string, reason: string): void {
    if (this.reattachGraceTimers.has(nodeId)) return;
    const timer = setTimeout(() => {
      this.reattachGraceTimers.delete(nodeId);
      // If node reconnected before grace expired, reattach already handled it
      if (this.executors.has(nodeId)) return;

      const undelivered = this.runIdsWithUndeliveredStart();
      const orphaned = this.db
        .select()
        .from(runs)
        .where(and(eq(runs.nodeId, nodeId), inArray(runs.status, [...LIVE_RUN_STATUSES])))
        .all()
        .filter((r) => !undelivered.has(r.id));
      for (const r of orphaned) {
        this.markRunInterrupted(
          r.id,
          reason,
          reason === "node_disconnected"
            ? "Execution node disconnected before completing — click Resume to continue."
            : "Execution node did not reconnect after restart — click Resume to continue.",
        );
      }
    }, this.reattachGraceMs);
    timer.unref();
    this.reattachGraceTimers.set(nodeId, timer);
  }

  private clearNodeReattachGrace(nodeId: string): void {
    const existing = this.reattachGraceTimers.get(nodeId);
    if (existing) {
      clearTimeout(existing);
      this.reattachGraceTimers.delete(nodeId);
    }
  }

  private markRunInterrupted(runId: string, reason: string, message: string): void {
    if (!this.sqlite.open) return;
    const row = this.db.select().from(runs).where(eq(runs.id, runId)).get();
    if (!row || !isLiveRunStatus(row.status)) return;

    const now = Date.now();
    const ctx = this.runContexts.get(runId);
    const transcriptJson = ctx ? this.buildTranscriptJson(ctx) : row.transcriptJson;

    this.uow.run((tx) => {
      this.settleFailedRunInTx(row, {
        message,
        interruptedReason: reason,
        transcriptJson,
        payloadExtra: { recoveredOnStartup: true },
        now,
      });
      tx.afterCommit(() => this.releaseRunResources(runId));
    });
    this.runDetached(() => this.maybeWakeWaitingParents(row.taskId));
  }

  /**
   * The only way to change `runs.status`: enforces the run state machine and compare-and-sets on
   * the status the caller observed, so a concurrent transition can never be silently overwritten.
   */
  private transitionRunInTx(
    run: { id: string; status: string },
    to: RunStatus,
    patch: Partial<typeof runs.$inferInsert> = {},
  ): void {
    assertRunTransition(run.id, run.status, to);
    const res = this.db
      .update(runs)
      .set({ ...patch, status: to })
      .where(and(eq(runs.id, run.id), eq(runs.status, run.status)))
      .run();
    if (res.changes !== 1) {
      throw new VaelError(
        "CONFLICT",
        `Run '${run.id}' is no longer '${run.status}'; refusing transition to '${to}'`,
        { runId: run.id, expected: run.status, to },
      );
    }
  }

  /** The only way to change `tasks.status`: enforces the task state machine. */
  private transitionTaskInTx(
    taskId: string,
    to: TaskStatus,
    patch: Partial<typeof tasks.$inferInsert> = {},
  ): void {
    const current = this.db
      .select({ status: tasks.status })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .get();
    if (!current) {
      throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
    }
    assertTaskTransition(taskId, current.status, to);
    this.db
      .update(tasks)
      .set({ updatedAt: Date.now(), ...patch, status: to })
      .where(eq(tasks.id, taskId))
      .run();
  }

  /**
   * Settles a run as `failed` inside the caller's transaction: applies the shared terminal patch,
   * the shared task-failure rule, and records `run.failed`. Callers emit the returned event and
   * call `releaseRunResources` after the transaction commits.
   */
  private settleFailedRunInTx(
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
    this.transitionRunInTx(row, "failed", {
      ...terminalRunPatch("failed", input.now),
      errorMessage: input.message,
      transcriptJson: input.transcriptJson,
      ...(input.interruptedReason ? { interruptedReason: input.interruptedReason } : {}),
      ...(input.lastNodeEventSeq !== undefined ? { lastNodeEventSeq: input.lastNodeEventSeq } : {}),
    });

    const taskRow = this.db
      .select({ status: tasks.status })
      .from(tasks)
      .where(eq(tasks.id, row.taskId))
      .get();
    const nextTaskStatus = taskRow
      ? taskStatusAfterRunFailure({ role: row.role, taskStatus: taskRow.status })
      : null;
    if (nextTaskStatus) {
      this.transitionTaskInTx(row.taskId, nextTaskStatus, { updatedAt: input.now });
    }

    return this.insertEventInTx({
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
  private releaseRunResources(runId: string): void {
    this.clearPendingPermissionsForRun(runId);
    this.revokeTokensForRun(runId);
    this.runContexts.delete(runId);
    this.resolveRunWaiters(runId);
  }

  stop(): void {
    if (this.outboxTimer) {
      clearInterval(this.outboxTimer);
      this.outboxTimer = null;
    }
    for (const timer of this.reattachGraceTimers.values()) {
      clearTimeout(timer);
    }
    this.reattachGraceTimers.clear();
    for (const runId of [...this.runWaiters.keys()]) {
      this.resolveRunWaiters(runId);
    }
    this.runTokens.clear();
    this.runContexts.clear();
    this.dbHandle.close();
  }

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  subscribeTransient(listener: TransientListener): () => void {
    this.transientListeners.add(listener);
    return () => {
      this.transientListeners.delete(listener);
    };
  }

  private emitTransient(method: string, params: unknown): void {
    for (const listener of this.transientListeners) {
      try {
        listener({ method, params });
      } catch (err) {
        this.logger.error({ err, method }, "Transient listener failed");
      }
    }
  }

  private emitEvents(emitted: VaelEvent[]): void {
    for (const ev of emitted) {
      for (const listener of this.listeners) {
        try {
          listener(ev);
        } catch (err) {
          this.logger.error({ err, seq: ev.seq, type: ev.type }, "Event listener failed");
        }
      }
      this.maybeDispatchWebPushForEvent(ev);
    }
  }

  private computeAttentionBadgeCount(): number {
    if (!this.sqlite.open) return 0;
    const decisionRow = this.sqlite
      .prepare("SELECT COUNT(*) as cnt FROM tasks WHERE status = 'needs_decision'")
      .get() as { cnt: number } | undefined;
    return (decisionRow?.cnt ?? 0) + this.pendingPermissions.size;
  }

  private dispatchPushAsync(payload: PushNotificationPayload): void {
    void this.pushService
      .sendNotification({
        ...payload,
        badgeCount: payload.badgeCount ?? this.computeAttentionBadgeCount(),
      })
      .catch((err) => {
        this.logger.warn({ err, title: payload.title }, "Web Push dispatch failed");
      });
  }

  private maybeDispatchWebPushForEvent(ev: VaelEvent): void {
    let title: string | null = null;
    let body = "";
    let tag: string | undefined;

    if (ev.type === "decision.requested") {
      title = "Vael — Decision needed";
      body = String(ev.payload.title ?? "An agent is waiting for your decision.");
      tag = `vael-decision-${ev.taskId ?? ev.seq}`;
    } else if (ev.type === "task.ready_for_review") {
      title = "Vael — Ready for review";
      const taskTitle = String(ev.payload.title ?? "Task ready for review");
      const rawSummary =
        typeof ev.payload.reviewSummaryMd === "string"
          ? stripMarkdownToPlainText(ev.payload.reviewSummaryMd, 120)
          : "";
      body = rawSummary ? `${taskTitle} — ${rawSummary}` : taskTitle;
      tag = `vael-review-${ev.taskId ?? ev.seq}`;
    } else if (ev.type === "run.failed") {
      title = "Vael — Run failed";
      body = String(ev.payload.error ?? "An agent run encountered an error.");
      tag = `vael-failed-${ev.taskId ?? ev.seq}`;
    }

    if (!title) return;
    this.dispatchPushAsync({
      title,
      body,
      taskId: ev.taskId ?? null,
      tag,
    });
  }

  // --- Web Push Subscriptions ---

  getPushStatus(currentEndpoint?: string): PushStatus {
    return this.pushService.getStatus(currentEndpoint);
  }

  subscribePush(input: PushSubscribeInput, userAgent?: string): PushSubscriptionSummary {
    return this.pushService.upsertSubscription(input, userAgent ?? "");
  }

  unsubscribePush(endpoint: string): { removed: boolean } {
    return { removed: this.pushService.removeSubscription(endpoint) };
  }

  sendTestPush(): Promise<PushTestResult> {
    return this.pushService.sendNotification({
      title: "Vael — Push notifications active",
      body: "Background alerts are connected. Tap to return to Vael.",
      tag: "vael-test",
      badgeCount: this.computeAttentionBadgeCount(),
      url: "/",
    });
  }

  /**
   * Appends an event to the log as part of the current unit of work (or a single-statement one).
   * The event is broadcast automatically once that unit of work commits.
   */
  private insertEventInTx(input: UowEventInput): VaelEvent {
    return this.uow.inTransaction
      ? this.uow.requireTx().event(input)
      : this.uow.run((tx) => tx.event(input));
  }

  /** Highest committed event seq across the whole log (0 when empty). */
  getLatestEventSeq(): number {
    const row = this.sqlite.prepare("SELECT MAX(seq) as maxSeq FROM events").get() as
      | { maxSeq: number | null }
      | undefined;
    return row?.maxSeq ?? 0;
  }

  private getLatestTaskEventSeq(taskId: string): number {
    const row = this.sqlite
      .prepare("SELECT MAX(seq) as maxSeq FROM events WHERE task_id = ?")
      .get(taskId) as { maxSeq: number | null } | undefined;
    return row?.maxSeq ?? 0;
  }

  // --- Ephemeral Run-Scoped MCP Token Security ---

  /**
   * Returns the run token for a dispatch (deterministic per `(runId, dispatchId)`). It is only
   * usable once registered via `issueRunToken` or persisted as the run's `run_token_hash`.
   */
  private runTokenFor(runId: string, dispatchId: string): string {
    this.runTokenKey ??= loadOrCreateRunTokenKey(this.dataDir);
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
      const row = this.db.select().from(runs).where(eq(runs.runTokenHash, tokenHash)).get();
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

  // --- Node & Agent Catalog Management ---

  registerNodeExecutor(
    executor: NodeExecutor,
    options?: { draining?: boolean; activeRuns?: NodeManagedRunSummary[] },
  ): NodeRecord {
    const desc = executor.descriptor;
    const now = Date.now();
    const nextStatus = options?.draining ? "draining" : "online";
    this.executors.set(desc.id, executor);
    this.clearNodeReattachGrace(desc.id);

    this.uow.run(() => {
      const existing = this.db.select().from(nodes).where(eq(nodes.id, desc.id)).get();
      if (existing) {
        this.db
          .update(nodes)
          .set({
            name: desc.name,
            transport: desc.transport,
            os: desc.os,
            arch: desc.arch,
            sshHost: desc.sshHost,
            tagsJson: JSON.stringify(desc.tags),
            agentsJson: JSON.stringify(desc.agents),
            maxConcurrency: desc.maxConcurrency,
            status: nextStatus,
            lastHeartbeatAt: now,
            updatedAt: now,
          })
          .where(eq(nodes.id, desc.id))
          .run();
      } else {
        this.db
          .insert(nodes)
          .values({
            id: desc.id,
            name: desc.name,
            transport: desc.transport,
            os: desc.os,
            arch: desc.arch,
            sshHost: desc.sshHost,
            tagsJson: JSON.stringify(desc.tags),
            agentsJson: JSON.stringify(desc.agents),
            maxConcurrency: desc.maxConcurrency,
            status: nextStatus,
            lastHeartbeatAt: now,
            createdAt: now,
            updatedAt: now,
          })
          .run();
      }

      const insertSlot = this.sqlite.prepare(
        `INSERT OR IGNORE INTO port_slots (node_id, slot_id, task_id, leased_at) VALUES (?, ?, NULL, NULL)`,
      );
      for (let slot = 1; slot <= DEFAULT_MAX_PORT_SLOTS; slot += 1) {
        insertSlot.run(desc.id, slot);
      }

      this.insertEventInTx({
        nodeId: desc.id,
        type: nextStatus === "draining" ? "node.draining" : "node.online",
        payload: { nodeId: desc.id, name: desc.name, transport: desc.transport },
        now,
      });
    });

    return this.getNode(desc.id);
  }

  setNodeDraining(nodeId: string): NodeRecord {
    const now = Date.now();
    this.uow.run(() => {
      const existing = this.db.select().from(nodes).where(eq(nodes.id, nodeId)).get();
      if (!existing) {
        throw new VaelError("NOT_FOUND", `Node '${nodeId}' not found`);
      }
      this.db
        .update(nodes)
        .set({ status: "draining", updatedAt: now })
        .where(eq(nodes.id, nodeId))
        .run();
      this.insertEventInTx({
        nodeId,
        type: "node.draining",
        payload: { nodeId },
        now,
      });
    });
    return this.getNode(nodeId);
  }

  async drainNode(nodeId: string, input?: NodeDrainRequest): Promise<NodeDrainResult> {
    const executor = this.executors.get(nodeId);
    if (!executor) {
      throw new VaelError("NODE_OFFLINE", `Node '${nodeId}' is offline`, { nodeId });
    }
    this.setNodeDraining(nodeId);
    if (executor.drain) {
      return await executor.drain(input);
    }
    const activeRunsRow = this.sqlite
      .prepare(
        "SELECT COUNT(*) as cnt FROM runs WHERE node_id = ? AND status IN ('queued', 'starting', 'running')",
      )
      .get(nodeId) as { cnt: number } | undefined;
    return {
      draining: true,
      activeRuns: activeRunsRow?.cnt ?? 0,
      exiting: false,
    };
  }

  touchNodeHeartbeat(nodeId: string): void {
    const now = Date.now();
    this.db
      .update(nodes)
      .set({ lastHeartbeatAt: now, updatedAt: now })
      .where(eq(nodes.id, nodeId))
      .run();
  }

  isCurrentExecutor(nodeId: string, executor: NodeExecutor): boolean {
    return this.executors.get(nodeId) === executor;
  }

  setNodeOffline(nodeId: string): NodeRecord {
    const now = Date.now();
    this.uow.run((tx) => {
      const existing = this.db.select().from(nodes).where(eq(nodes.id, nodeId)).get();
      if (!existing) {
        throw new VaelError("NOT_FOUND", `Node '${nodeId}' not found`);
      }
      this.db
        .update(nodes)
        .set({ status: "offline", updatedAt: now })
        .where(eq(nodes.id, nodeId))
        .run();
      this.insertEventInTx({
        nodeId,
        type: "node.offline",
        payload: { nodeId },
        now,
      });
      tx.afterCommit(() => this.executors.delete(nodeId));
    });

    // Give disconnected WS nodes a grace window to reconnect and reattach active runs
    const activeOnNode = this.db
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.nodeId, nodeId), inArray(runs.status, [...LIVE_RUN_STATUSES])))
      .all();
    if (activeOnNode.length > 0) {
      this.scheduleNodeReattachGrace(nodeId, "node_disconnected");
    }

    return this.getNode(nodeId);
  }

  getNode(nodeId: string): NodeRecord {
    const row = this.db.select().from(nodes).where(eq(nodes.id, nodeId)).get();
    if (!row) {
      throw new VaelError("NOT_FOUND", `Node '${nodeId}' not found`);
    }
    return this.mapNodeRow(row);
  }

  listNodes(): NodeRecord[] {
    return this.db
      .select()
      .from(nodes)
      .orderBy(asc(nodes.createdAt))
      .all()
      .map((r) => this.mapNodeRow(r));
  }

  // --- Global & Per-Node Agent Settings ---

  getSettings(): GlobalSettings {
    const row = this.db.select().from(vaelSettings).where(eq(vaelSettings.key, "global")).get();
    if (!row) {
      return GlobalSettingsSchema.parse({});
    }
    try {
      return GlobalSettingsSchema.parse(JSON.parse(row.valueJson));
    } catch {
      return GlobalSettingsSchema.parse({});
    }
  }

  updateSettings(patch: Partial<GlobalSettings>): GlobalSettings {
    const merged = GlobalSettingsSchema.parse({
      ...this.getSettings(),
      ...patch,
    });
    const now = Date.now();
    this.uow.run(() => {
      const existing = this.db
        .select()
        .from(vaelSettings)
        .where(eq(vaelSettings.key, "global"))
        .get();
      if (existing) {
        this.db
          .update(vaelSettings)
          .set({ valueJson: JSON.stringify(merged), updatedAt: now })
          .where(eq(vaelSettings.key, "global"))
          .run();
      } else {
        this.db
          .insert(vaelSettings)
          .values({ key: "global", valueJson: JSON.stringify(merged), updatedAt: now })
          .run();
      }
      this.insertEventInTx({
        type: "settings.updated",
        payload: merged,
        now,
      });
    });
    return merged;
  }

  private getAgentConfigRow(nodeId: string, agentId: string) {
    return this.db
      .select()
      .from(nodeAgentConfigs)
      .where(and(eq(nodeAgentConfigs.nodeId, nodeId), eq(nodeAgentConfigs.agentId, agentId)))
      .get();
  }

  async listAgents(options?: {
    nodeId?: string;
    refreshRegistry?: boolean;
  }): Promise<AgentCatalogEntry[]> {
    const nodeId = this.resolveTargetNodeId(options?.nodeId);
    const executor = this.getOnlineExecutor(nodeId);
    const baseCatalog = await executor.listAgents({ refreshRegistry: options?.refreshRegistry });
    const configs = this.db
      .select()
      .from(nodeAgentConfigs)
      .where(eq(nodeAgentConfigs.nodeId, nodeId))
      .all();
    const configMap = new Map(configs.map((c) => [c.agentId, c]));

    return baseCatalog.map((entry) => {
      const cfg = configMap.get(entry.id);
      if (!cfg) {
        return {
          ...entry,
          configured: false,
          enabled: false,
        };
      }
      const envObj = parseJsonRecord(cfg.envJson);
      const argsOverride = cfg.argsOverrideJson ? parseJsonArray(cfg.argsOverrideJson) : null;
      const customModels = parseJsonArray(cfg.customModelsJson);
      const discoveredModels = parseJsonArray(cfg.discoveredModelsJson);
      const defaultOptions = parseStringRecord(cfg.defaultOptionsJson);
      const configOptions = parseConfigOptions(cfg.discoveredOptionsJson);
      const commands = parseSlashCommands(cfg.commandsJson);
      const mergedModels: string[] = [];
      for (const m of [...discoveredModels, ...customModels, ...entry.models]) {
        if (m && !mergedModels.includes(m)) mergedModels.push(m);
      }
      if (cfg.defaultModel && !mergedModels.includes(cfg.defaultModel)) {
        mergedModels.unshift(cfg.defaultModel);
      }
      return {
        ...entry,
        configured: true,
        enabled: cfg.enabled === 1,
        permissionMode: (cfg.permissionMode as PermissionMode) || "auto_edits",
        defaultModel: cfg.defaultModel ?? entry.defaultModel,
        models: mergedModels,
        customModels,
        configOptions,
        commands,
        defaultOptions,
        authMethods: parseAuthMethods(cfg.authMethodsJson),
        supportsLogout: cfg.supportsLogout === 1,
        lastProbeStatus: (cfg.lastProbeStatus as AgentProbeStatus | null) ?? null,
        lastProbeError: cfg.lastProbeError ?? null,
        lastProbedAt: cfg.lastProbedAt ?? null,
        commandOverride: cfg.commandOverride,
        argsOverride,
        envKeys: Object.keys(envObj),
        installed: entry.installed || Boolean(cfg.commandOverride),
      };
    });
  }

  configureAgent(agentId: string, input: AgentConfigInput): { nodeId: string; agentId: string } {
    const nodeId = this.resolveTargetNodeId(input.nodeId);
    const now = Date.now();

    this.uow.run(() => {
      const existing = this.getAgentConfigRow(nodeId, agentId);
      const existingEnv = existing ? parseJsonRecord(existing.envJson) : {};
      const nextEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(existingEnv)) {
        if (typeof v === "string") nextEnv[k] = v;
      }
      if (input.envVars) {
        for (const [k, v] of Object.entries(input.envVars)) {
          if (v === "") {
            delete nextEnv[k];
          } else {
            nextEnv[k] = v;
          }
        }
      }

      const enabled =
        input.enabled !== undefined ? (input.enabled ? 1 : 0) : (existing?.enabled ?? 1);
      const permissionMode =
        input.permissionMode !== undefined
          ? input.permissionMode
          : (existing?.permissionMode ?? "auto_edits");
      const defaultModel =
        input.defaultModel !== undefined ? input.defaultModel : (existing?.defaultModel ?? null);
      const customModelsJson =
        input.customModels !== undefined
          ? JSON.stringify(
              Array.from(new Set(input.customModels.map((m) => m.trim()).filter(Boolean))),
            )
          : (existing?.customModelsJson ?? "[]");
      const defaultOptionsJson =
        input.defaultOptions !== undefined
          ? JSON.stringify(input.defaultOptions)
          : (existing?.defaultOptionsJson ?? "{}");
      const commandOverride =
        input.commandOverride !== undefined
          ? input.commandOverride
          : (existing?.commandOverride ?? null);
      const argsOverrideJson =
        input.argsOverride !== undefined
          ? input.argsOverride
            ? JSON.stringify(input.argsOverride)
            : null
          : (existing?.argsOverrideJson ?? null);

      if (existing) {
        this.db
          .update(nodeAgentConfigs)
          .set({
            enabled,
            permissionMode,
            defaultModel,
            customModelsJson,
            defaultOptionsJson,
            commandOverride,
            argsOverrideJson,
            envJson: JSON.stringify(nextEnv),
            updatedAt: now,
          })
          .where(and(eq(nodeAgentConfigs.nodeId, nodeId), eq(nodeAgentConfigs.agentId, agentId)))
          .run();
      } else {
        this.db
          .insert(nodeAgentConfigs)
          .values({
            nodeId,
            agentId,
            enabled,
            permissionMode,
            defaultModel,
            customModelsJson,
            defaultOptionsJson,
            discoveredModelsJson: "[]",
            discoveredOptionsJson: "[]",
            commandsJson: "[]",
            authMethodsJson: "[]",
            supportsLogout: 0,
            lastProbeStatus: null,
            lastProbeError: null,
            lastProbedAt: null,
            commandOverride,
            argsOverrideJson,
            envJson: JSON.stringify(nextEnv),
            updatedAt: now,
          })
          .run();
      }

      this.insertEventInTx({
        nodeId,
        type: "agent.configured",
        payload: {
          nodeId,
          agentId,
          enabled: enabled === 1,
          defaultModel,
          envKeys: Object.keys(nextEnv),
        },
        now,
      });
    });

    return { nodeId, agentId };
  }

  unconfigureAgent(agentId: string, nodeId?: string): { nodeId: string; agentId: string } {
    const resolvedNodeId = this.resolveTargetNodeId(nodeId);
    const now = Date.now();

    this.uow.run(() => {
      this.db
        .delete(nodeAgentConfigs)
        .where(
          and(eq(nodeAgentConfigs.nodeId, resolvedNodeId), eq(nodeAgentConfigs.agentId, agentId)),
        )
        .run();

      this.insertEventInTx({
        nodeId: resolvedNodeId,
        type: "agent.unconfigured",
        payload: { nodeId: resolvedNodeId, agentId },
        now,
      });
    });

    return { nodeId: resolvedNodeId, agentId };
  }

  async installAgent(agentId: string, nodeId?: string): Promise<AgentInstallResult> {
    const resolvedNodeId = this.resolveTargetNodeId(nodeId);
    const executor = this.getOnlineExecutor(resolvedNodeId);
    const emitProgress = (progress: AgentSetupProgress) => {
      this.emitTransient("vael.agentProgress", { ...progress, nodeId: resolvedNodeId });
    };
    let result: AgentInstallResult;
    try {
      result = await executor.installAgent(agentId, emitProgress);
    } catch (err) {
      emitProgress({
        agentId,
        stage: "error",
        message: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
    const now = Date.now();
    this.uow.run(() => {
      this.insertEventInTx({
        nodeId: resolvedNodeId,
        type: "agent.installed",
        payload: {
          nodeId: resolvedNodeId,
          agentId,
          version: result.version,
          binaryPath: result.binaryPath,
          sha256Verified: result.sha256Verified,
        },
        now,
      });
    });
    return result;
  }

  async probeAgent(agentId: string, nodeId?: string): Promise<AgentProbeResult> {
    const resolvedNodeId = this.resolveTargetNodeId(nodeId);
    const executor = this.getOnlineExecutor(resolvedNodeId);
    const cfg = this.getAgentConfigRow(resolvedNodeId, agentId);
    const hostEnv: Record<string, string> = {};
    if (cfg) {
      for (const [k, v] of Object.entries(parseJsonRecord(cfg.envJson))) {
        if (typeof v === "string") hostEnv[k] = v;
      }
    }
    this.emitTransient("vael.agentProgress", {
      agentId,
      nodeId: resolvedNodeId,
      stage: "probing",
      message: `Connecting to ${agentId} via ACP and discovering capabilities...`,
    });
    const result = await executor.probeAgent(agentId, {
      commandOverride: cfg?.commandOverride ?? null,
      argsOverride: cfg?.argsOverrideJson ? parseJsonArray(cfg.argsOverrideJson) : null,
      hostEnv,
    });

    if (cfg) {
      const now = Date.now();
      this.uow.run(() => {
        this.db
          .update(nodeAgentConfigs)
          .set({
            discoveredModelsJson:
              result.models.length > 0 ? JSON.stringify(result.models) : cfg.discoveredModelsJson,
            discoveredOptionsJson:
              result.configOptions && result.configOptions.length > 0
                ? JSON.stringify(result.configOptions)
                : cfg.discoveredOptionsJson,
            commandsJson:
              result.commands && result.commands.length > 0
                ? JSON.stringify(result.commands)
                : cfg.commandsJson,
            authMethodsJson: JSON.stringify(result.authMethods ?? []),
            supportsLogout: result.supportsLogout ? 1 : 0,
            lastProbeStatus: result.status,
            lastProbeError: result.error,
            lastProbedAt: now,
            updatedAt: now,
          })
          .where(
            and(eq(nodeAgentConfigs.nodeId, resolvedNodeId), eq(nodeAgentConfigs.agentId, agentId)),
          )
          .run();

        this.insertEventInTx({
          nodeId: resolvedNodeId,
          type: "agent.probed",
          payload: {
            nodeId: resolvedNodeId,
            agentId,
            status: result.status,
            modelsCount: result.models.length,
          },
          now,
        });
      });
    }

    this.emitTransient("vael.agentProgress", {
      agentId,
      nodeId: resolvedNodeId,
      stage: result.status === "error" ? "error" : "completed",
      message:
        result.status === "ready"
          ? `Connected (${result.models.length} models discovered)`
          : result.status === "auth_required"
            ? "Authentication required"
            : (result.error ?? result.status),
      percent: 100,
    });

    return result;
  }

  /**
   * One-step guided provider onboarding:
   * 1) Auto-install binary archive if the agent ships one and isn't installed yet
   * 2) Mark configured & enabled in node_agent_configs
   * 3) Live ACP probe to discover real models, configOptions & authMethods
   */
  async setupAgent(
    agentId: string,
    nodeId?: string,
  ): Promise<{
    installed: AgentInstallResult | null;
    probe: AgentProbeResult;
    agent: AgentCatalogEntry | null;
  }> {
    const resolvedNodeId = this.resolveTargetNodeId(nodeId);
    const catalog = await this.listAgents({ nodeId: resolvedNodeId });
    const entry = catalog.find((a) => a.id === agentId);

    let installedResult: AgentInstallResult | null = null;
    if (entry?.distributionKinds.includes("binary") && !entry.installed) {
      installedResult = await this.installAgent(agentId, resolvedNodeId);
    }

    this.configureAgent(agentId, {
      nodeId: resolvedNodeId,
      enabled: true,
    });

    const probe = await this.probeAgent(agentId, resolvedNodeId);

    // Auto-select first discovered model as defaultModel if none configured yet
    const cfg = this.getAgentConfigRow(resolvedNodeId, agentId);
    if (cfg && !cfg.defaultModel && probe.models.length > 0) {
      const modelOpt = probe.configOptions.find((o) => o.category === "model" || o.id === "model");
      const picked = modelOpt?.currentValue || probe.models[0] || null;
      if (picked) {
        this.configureAgent(agentId, { nodeId: resolvedNodeId, defaultModel: picked });
      }
    }

    const refreshed = await this.listAgents({ nodeId: resolvedNodeId });
    return {
      installed: installedResult,
      probe,
      agent: refreshed.find((a) => a.id === agentId) ?? null,
    };
  }

  async startAgentAuth(agentId: string, input: StartAgentAuthInput): Promise<AuthSessionState> {
    const resolvedNodeId = this.resolveTargetNodeId(input.nodeId);
    const executor = this.getOnlineExecutor(resolvedNodeId);

    // If caller supplied envVars (e.g. for an env_var auth method), store host-only & re-probe immediately
    if (input.envVars && Object.keys(input.envVars).length > 0) {
      this.configureAgent(agentId, {
        nodeId: resolvedNodeId,
        enabled: true,
        envVars: input.envVars,
      });
      const probe = await this.probeAgent(agentId, resolvedNodeId);
      const sessionId = createPrefixedId("auth");
      const doneState: AuthSessionState = {
        sessionId,
        agentId,
        nodeId: resolvedNodeId,
        methodId: input.methodId,
        methodName: input.methodName ?? input.methodId,
        status: probe.status === "ready" ? "completed" : "error",
        message:
          probe.status === "ready"
            ? "Credentials saved and verified."
            : (probe.error ?? "Credentials saved, but probe still requires authentication."),
        elicitation: null,
        detectedUrl: null,
        error: probe.status === "ready" ? null : probe.error,
      };
      this.authSessions.set(sessionId, doneState);
      this.emitTransient("vael.agentAuth", doneState);
      return doneState;
    }

    if (!executor.startAgentAuth) {
      throw new VaelError(
        "VALIDATION_ERROR",
        `Node '${resolvedNodeId}' does not support interactive ACP authentication yet`,
      );
    }

    const cfg = this.getAgentConfigRow(resolvedNodeId, agentId);
    const hostEnv: Record<string, string> = {};
    if (cfg) {
      for (const [k, v] of Object.entries(parseJsonRecord(cfg.envJson))) {
        if (typeof v === "string") hostEnv[k] = v;
      }
    }

    const sessionId = createPrefixedId("auth");
    const methodName = input.methodName ?? input.methodId;
    const initialState: AuthSessionState = {
      sessionId,
      agentId,
      nodeId: resolvedNodeId,
      methodId: input.methodId,
      methodName,
      status: "starting",
      message: `Launching ${methodName}...`,
      elicitation: null,
      detectedUrl: null,
      error: null,
    };
    this.authSessions.set(sessionId, initialState);
    this.emitTransient("vael.agentAuth", initialState);

    void executor
      .startAgentAuth(
        {
          sessionId,
          agentId,
          methodId: input.methodId,
          methodName,
          commandOverride: cfg?.commandOverride ?? null,
          argsOverride: cfg?.argsOverrideJson ? parseJsonArray(cfg.argsOverrideJson) : null,
          hostEnv,
        },
        (nextState) => {
          this.authSessions.set(sessionId, nextState);
          this.emitTransient("vael.agentAuth", nextState);
        },
      )
      .then(async (finalState) => {
        if (finalState.status === "completed") {
          const probe = await this.probeAgent(agentId, resolvedNodeId);
          if (probe.status !== "ready") {
            const followUp: AuthSessionState = {
              ...finalState,
              status: probe.status === "auth_required" ? "awaiting_input" : "error",
              message:
                probe.error ??
                "Authentication step finished, but the agent still requires credentials.",
              error: probe.status === "auth_required" ? null : probe.error,
            };
            this.authSessions.set(sessionId, followUp);
            this.emitTransient("vael.agentAuth", followUp);
            return;
          }
        }
        this.authSessions.set(sessionId, finalState);
        this.emitTransient("vael.agentAuth", finalState);
      })
      .catch((err) => {
        const errState: AuthSessionState = {
          ...(this.authSessions.get(sessionId) ?? initialState),
          status: "error",
          elicitation: null,
          error: err instanceof Error ? err.message : String(err),
        };
        this.authSessions.set(sessionId, errState);
        this.emitTransient("vael.agentAuth", errState);
      });

    return initialState;
  }

  getAuthSession(sessionId: string): AuthSessionState {
    const state = this.authSessions.get(sessionId);
    if (!state) {
      throw new VaelError("NOT_FOUND", `Auth session '${sessionId}' not found`);
    }
    return state;
  }

  async respondAgentAuth(
    sessionId: string,
    input: RespondAuthElicitationInput,
  ): Promise<AuthSessionState> {
    const state = this.getAuthSession(sessionId);
    const executor = this.getOnlineExecutor(state.nodeId);
    if (!executor.respondAgentAuth) {
      throw new VaelError("VALIDATION_ERROR", `Node '${state.nodeId}' cannot respond to auth`);
    }
    await executor.respondAgentAuth(sessionId, input);
    return this.authSessions.get(sessionId) ?? state;
  }

  async relayAgentAuthCallback(
    sessionId: string,
    input: RelayAuthCallbackInput,
  ): Promise<{ result: RelayAuthCallbackResult; session: AuthSessionState }> {
    const state = this.getAuthSession(sessionId);
    const executor = this.getOnlineExecutor(state.nodeId);
    if (!executor.relayAgentAuthCallback) {
      throw new VaelError(
        "VALIDATION_ERROR",
        `Node '${state.nodeId}' does not support OAuth loopback callback relay`,
      );
    }
    const result = await executor.relayAgentAuthCallback(sessionId, input.callbackUrl);
    return {
      result,
      session: this.authSessions.get(sessionId) ?? state,
    };
  }

  async cancelAgentAuth(sessionId: string): Promise<AuthSessionState> {
    const state = this.getAuthSession(sessionId);
    const executor = this.getOnlineExecutor(state.nodeId);
    if (executor.cancelAgentAuth) {
      await executor.cancelAgentAuth(sessionId);
    }
    const cancelled: AuthSessionState = {
      ...state,
      status: "cancelled",
      elicitation: null,
    };
    this.authSessions.set(sessionId, cancelled);
    this.emitTransient("vael.agentAuth", cancelled);
    return cancelled;
  }

  async logoutAgent(agentId: string, nodeId?: string): Promise<AgentProbeResult> {
    const resolvedNodeId = this.resolveTargetNodeId(nodeId);
    const executor = this.getOnlineExecutor(resolvedNodeId);
    const cfg = this.getAgentConfigRow(resolvedNodeId, agentId);
    const hostEnv: Record<string, string> = {};
    if (cfg) {
      for (const [k, v] of Object.entries(parseJsonRecord(cfg.envJson))) {
        if (typeof v === "string") hostEnv[k] = v;
      }
    }
    if (executor.logoutAgent) {
      await executor.logoutAgent(agentId, {
        commandOverride: cfg?.commandOverride ?? null,
        argsOverride: cfg?.argsOverrideJson ? parseJsonArray(cfg.argsOverrideJson) : null,
        hostEnv,
      });
    }
    return this.probeAgent(agentId, resolvedNodeId);
  }

  private getOnlineExecutor(nodeId: string): NodeExecutor {
    const executor = this.executors.get(nodeId);
    const node = this.db.select().from(nodes).where(eq(nodes.id, nodeId)).get();
    if (!executor || !node || node.status !== "online") {
      throw new VaelError("NODE_OFFLINE", `Node '${nodeId}' is offline or unavailable`, {
        nodeId,
      });
    }
    return executor;
  }

  private resolveTargetNodeId(preferredNodeId?: string | null): string {
    if (preferredNodeId) {
      this.getOnlineExecutor(preferredNodeId);
      return preferredNodeId;
    }
    if (this.executors.has(this.localNodeId)) {
      const local = this.db.select().from(nodes).where(eq(nodes.id, this.localNodeId)).get();
      if (local && local.status === "online") return this.localNodeId;
    }
    const online = this.db.select().from(nodes).where(eq(nodes.status, "online")).get();
    if (!online || !this.executors.has(online.id)) {
      throw new VaelError("NODE_OFFLINE", "No online execution node available");
    }
    return online.id;
  }

  async listGlobalSkills(nodeId?: string): Promise<GlobalSkillRecord[]> {
    try {
      const targetNodeId = this.resolveTargetNodeId(nodeId);
      const executor = this.getOnlineExecutor(targetNodeId);
      if (!executor.listSkills) return [];
      return await executor.listSkills();
    } catch {
      return [];
    }
  }

  // --- Repo Registry & Filesystem Browser ---

  async browseNodeDirectory(input: BrowseDirectoryInput): Promise<BrowseDirectoryResult> {
    const nodeId = this.resolveTargetNodeId(input.nodeId);
    const executor = this.getOnlineExecutor(nodeId);
    return executor.browseDirectory({
      path: input.path,
      showHidden: input.showHidden,
    });
  }

  async cloneAndRegisterRepo(input: CloneRepoInput): Promise<RepoWithLocations> {
    const nodeId = this.resolveTargetNodeId(input.nodeId);
    const executor = this.getOnlineExecutor(nodeId);
    const inspected = await executor.cloneRepo({
      remoteUrl: input.remoteUrl,
      parentDir: input.parentDir,
      folderName: input.folderName,
    });
    return this.registerRepo({
      nodeId,
      localPath: inspected.localPath,
      name: inspected.name,
      slug: input.slug ?? inspected.slug,
      vcsKind: inspected.vcsKind,
      remoteUrl: inspected.remoteUrl ?? input.remoteUrl,
      defaultBranch: inspected.defaultBranch,
      summary: inspected.summary,
    });
  }

  async createAndRegisterRepo(input: CreateRepoInput): Promise<RepoWithLocations> {
    const nodeId = this.resolveTargetNodeId(input.nodeId);
    const executor = this.getOnlineExecutor(nodeId);
    const inspected = await executor.createLocalRepo({
      parentDir: input.parentDir,
      name: input.name,
      initGit: input.initGit,
    });
    return this.registerRepo({
      nodeId,
      localPath: inspected.localPath,
      name: inspected.name,
      slug: input.slug ?? inspected.slug,
      vcsKind: inspected.vcsKind,
      remoteUrl: inspected.remoteUrl ?? undefined,
      defaultBranch: inspected.defaultBranch,
      summary: inspected.summary,
    });
  }

  async registerLocalOrRemoteRepo(input: RegisterRepoInput): Promise<RepoWithLocations> {
    if (input.localPath) {
      const nodeId = this.resolveTargetNodeId(input.nodeId);
      const executor = this.getOnlineExecutor(nodeId);
      const inspected = await executor.inspectLocalRepo(input.localPath);
      return this.registerRepo({
        ...input,
        nodeId,
        localPath: inspected.localPath,
        name: input.name ?? inspected.name,
        slug: input.slug ?? inspected.slug,
        vcsKind: input.vcsKind ?? inspected.vcsKind,
        remoteUrl: input.remoteUrl ?? inspected.remoteUrl ?? undefined,
        defaultBranch: input.defaultBranch ?? inspected.defaultBranch,
        summary: input.summary ?? inspected.summary,
      });
    }
    return this.registerRepo(input);
  }

  registerRepo(input: RegisterRepoInput): RepoWithLocations {
    if (!input.localPath && !input.remoteUrl) {
      throw new VaelError(
        "VALIDATION_ERROR",
        "Either localPath or remoteUrl must be provided to register a repo",
      );
    }

    const nodeId = this.resolveTargetNodeId(input.nodeId);
    const vcsKind: RepoVcsKind = input.vcsKind ?? "git";
    const normRemote = normalizeRemoteUrl(input.remoteUrl);
    const deriveBasename = (raw: string): string | undefined => {
      const normalized = raw.replace(/[\\/]+$/, "");
      const colonIdx = normalized.indexOf(":");
      const tail =
        colonIdx !== -1 && !normalized.includes("://") && !/^[A-Za-z]:/.test(normalized)
          ? normalized.slice(colonIdx + 1)
          : normalized;
      const segment = tail.split(/[\\/]/).filter(Boolean).pop();
      return segment ? segment.replace(/\.git$/i, "") : undefined;
    };
    const derivedName =
      input.name ??
      (input.localPath
        ? deriveBasename(input.localPath)
        : normRemote
          ? deriveBasename(normRemote)
          : undefined) ??
      "repo";
    const slug = slugify(input.slug ?? derivedName);
    const resolvedDefaultBranch =
      input.defaultBranch !== undefined ? input.defaultBranch : vcsKind === "git" ? "main" : "";
    const now = Date.now();

    let repoId!: string;

    this.uow.run(() => {
      const existing =
        (normRemote
          ? this.db.select().from(repos).where(eq(repos.remoteUrl, normRemote)).get()
          : undefined) ?? this.db.select().from(repos).where(eq(repos.slug, slug)).get();

      if (existing) {
        repoId = existing.id;
        this.db
          .update(repos)
          .set({
            name: input.name ?? existing.name,
            vcsKind: input.vcsKind ?? existing.vcsKind,
            remoteUrl: normRemote ?? existing.remoteUrl,
            defaultBranch:
              input.defaultBranch !== undefined ? input.defaultBranch : existing.defaultBranch,
            summary: input.summary ?? existing.summary,
            envCopyPatterns: input.envCopyPatterns
              ? JSON.stringify(input.envCopyPatterns)
              : existing.envCopyPatterns,
            updatedAt: now,
          })
          .where(eq(repos.id, repoId))
          .run();
      } else {
        repoId = createPrefixedId("repo");
        this.db
          .insert(repos)
          .values({
            id: repoId,
            slug,
            name: derivedName,
            vcsKind,
            remoteUrl: normRemote,
            defaultBranch: resolvedDefaultBranch,
            stackJson: "[]",
            summary: input.summary ?? "",
            envCopyPatterns: JSON.stringify(input.envCopyPatterns ?? []),
            createdAt: now,
            updatedAt: now,
          })
          .run();
      }

      const sourceMode = input.localPath ? "local" : "bare_pool";
      const existingLoc = this.db
        .select()
        .from(nodeRepos)
        .where(and(eq(nodeRepos.nodeId, nodeId), eq(nodeRepos.repoId, repoId)))
        .get();

      if (existingLoc) {
        this.db
          .update(nodeRepos)
          .set({
            sourceMode,
            localPath: input.localPath ?? existingLoc.localPath,
            lastIndexedAt: now,
          })
          .where(eq(nodeRepos.id, existingLoc.id))
          .run();
      } else {
        this.db
          .insert(nodeRepos)
          .values({
            id: createPrefixedId("nrepo"),
            nodeId,
            repoId,
            sourceMode,
            localPath: input.localPath ?? null,
            barePath: null,
            lastIndexedAt: now,
          })
          .run();
      }

      this.insertEventInTx({
        nodeId,
        type: "repo.registered",
        payload: { repoId, slug, sourceMode },
        now,
      });
    });

    return this.getRepo(repoId);
  }

  updateRepo(repoIdOrSlug: string, input: UpdateRepoInput): RepoWithLocations {
    const existing = this.getRepo(repoIdOrSlug);
    const now = Date.now();

    this.uow.run(() => {
      this.db
        .update(repos)
        .set({
          name: input.name?.trim() ?? existing.name,
          defaultBranch: input.defaultBranch?.trim() ?? existing.defaultBranch,
          summary: input.summary !== undefined ? input.summary.trim() : existing.summary,
          stackJson:
            input.stack !== undefined
              ? JSON.stringify(input.stack)
              : JSON.stringify(existing.stack),
          envCopyPatterns:
            input.envCopyPatterns !== undefined
              ? JSON.stringify(input.envCopyPatterns.map((p) => p.trim()).filter(Boolean))
              : JSON.stringify(existing.envCopyPatterns),
          updatedAt: now,
        })
        .where(eq(repos.id, existing.id))
        .run();

      this.insertEventInTx({
        type: "repo.updated",
        payload: { repoId: existing.id, slug: existing.slug },
        now,
      });
    });

    return this.getRepo(existing.id);
  }

  deleteRepo(repoIdOrSlug: string): { deleted: boolean; id: string } {
    const existing = this.getRepo(repoIdOrSlug);
    const activeMounts = this.db
      .select()
      .from(taskRepos)
      .where(and(eq(taskRepos.repoId, existing.id), eq(taskRepos.status, "mounted")))
      .all();
    if (activeMounts.length > 0) {
      throw new VaelError(
        "CONFLICT",
        `Cannot remove repository '${existing.slug}' while it is mounted on ${activeMounts.length} active task(s). Unmount or close those tasks first.`,
      );
    }

    const now = Date.now();
    this.uow.run(() => {
      // Remove historical unmounted/cleaned mount records so FK constraints do not block repo removal
      this.db.delete(taskRepos).where(eq(taskRepos.repoId, existing.id)).run();
      this.db.delete(repos).where(eq(repos.id, existing.id)).run();
      this.insertEventInTx({
        type: "repo.deleted",
        payload: { repoId: existing.id, slug: existing.slug },
        now,
      });
    });

    return { deleted: true, id: existing.id };
  }

  getRepo(repoIdOrSlug: string): RepoWithLocations {
    const row =
      this.db.select().from(repos).where(eq(repos.id, repoIdOrSlug)).get() ??
      this.db.select().from(repos).where(eq(repos.slug, repoIdOrSlug)).get();
    if (!row) {
      throw new VaelError("NOT_FOUND", `Repo '${repoIdOrSlug}' not found`);
    }
    const locs = this.db.select().from(nodeRepos).where(eq(nodeRepos.repoId, row.id)).all();
    return {
      ...this.mapRepoRow(row),
      locations: locs.map((l) => this.mapNodeRepoRow(l)),
    };
  }

  listRepos(query?: string): RepoWithLocations[] {
    const allRepos = this.db.select().from(repos).orderBy(asc(repos.slug)).all();
    const allLocs = this.db.select().from(nodeRepos).all();
    const locsByRepo = new Map<string, NodeRepoRecord[]>();
    for (const loc of allLocs) {
      const mapped = this.mapNodeRepoRow(loc);
      const list = locsByRepo.get(loc.repoId) ?? [];
      list.push(mapped);
      locsByRepo.set(loc.repoId, list);
    }

    const q = query?.trim().toLowerCase();
    return allRepos
      .map((r) => ({
        ...this.mapRepoRow(r),
        locations: locsByRepo.get(r.id) ?? [],
      }))
      .filter((r) => {
        if (!q) return true;
        return (
          r.slug.toLowerCase().includes(q) ||
          r.name.toLowerCase().includes(q) ||
          r.summary.toLowerCase().includes(q) ||
          r.stack.some((s) => s.toLowerCase().includes(q))
        );
      });
  }

  // --- M8: Repo Topology Edges & Reusable Repo Stacks ---

  private resolveRepoByRef(repoRef: string): typeof repos.$inferSelect {
    const trimmed = repoRef.trim();
    const row =
      this.db.select().from(repos).where(eq(repos.id, trimmed)).get() ??
      this.db.select().from(repos).where(eq(repos.slug, trimmed)).get() ??
      this.db.select().from(repos).where(eq(repos.name, trimmed)).get();
    if (!row) {
      throw new VaelError("NOT_FOUND", `Repository '${repoRef}' not found`);
    }
    return row;
  }

  listRepoEdges(repoIdOrSlug?: string): RepoEdgeRecord[] {
    const allRepos = this.db.select().from(repos).all();
    const slugById = new Map(allRepos.map((r) => [r.id, r.slug]));
    const filterRepoId = repoIdOrSlug ? this.resolveRepoByRef(repoIdOrSlug).id : null;

    const rows = this.db
      .select()
      .from(repoEdges)
      .orderBy(desc(repoEdges.weight), desc(repoEdges.updatedAt))
      .all();

    return rows
      .filter((row) =>
        filterRepoId
          ? row.sourceRepoId === filterRepoId || row.targetRepoId === filterRepoId
          : true,
      )
      .map((row) => ({
        id: row.id,
        sourceRepoId: row.sourceRepoId,
        targetRepoId: row.targetRepoId,
        sourceSlug: slugById.get(row.sourceRepoId) ?? row.sourceRepoId,
        targetSlug: slugById.get(row.targetRepoId) ?? row.targetRepoId,
        relation: row.relation as RepoRelationKind,
        origin: row.origin as RepoEdgeOrigin,
        weight: row.weight,
        note: row.note,
        lastSeenTaskId: row.lastSeenTaskId ?? null,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      }));
  }

  upsertRepoEdge(input: UpsertRepoEdgeInput, context?: { taskId?: string }): RepoEdgeRecord {
    const source = this.resolveRepoByRef(input.sourceRepoRef);
    const target = this.resolveRepoByRef(input.targetRepoRef);
    if (source.id === target.id) {
      throw new VaelError("VALIDATION_ERROR", "Source and target repositories must be different");
    }

    // Canonicalize symmetric co_changes_with ordering so (A, B) never duplicates (B, A)
    let src = source;
    let tgt = target;
    if (input.relation === "co_changes_with" && src.slug.localeCompare(tgt.slug) > 0) {
      [src, tgt] = [tgt, src];
    }

    const now = Date.now();
    const origin: RepoEdgeOrigin = input.origin ?? "manual";
    const note = input.note.trim();
    let edgeId = "";

    this.uow.run(() => {
      const existing = this.db
        .select()
        .from(repoEdges)
        .where(
          and(
            eq(repoEdges.sourceRepoId, src.id),
            eq(repoEdges.targetRepoId, tgt.id),
            eq(repoEdges.relation, input.relation),
          ),
        )
        .get();

      if (existing) {
        edgeId = existing.id;
        this.db
          .update(repoEdges)
          .set({
            origin: origin === "manual" ? "manual" : existing.origin,
            weight: existing.weight + (origin === "co_change" ? 1 : 0),
            note: note || existing.note,
            lastSeenTaskId: context?.taskId ?? existing.lastSeenTaskId,
            updatedAt: now,
          })
          .where(eq(repoEdges.id, existing.id))
          .run();
      } else {
        edgeId = createPrefixedId("redge");
        this.db
          .insert(repoEdges)
          .values({
            id: edgeId,
            sourceRepoId: src.id,
            targetRepoId: tgt.id,
            relation: input.relation,
            origin,
            weight: 1,
            note,
            lastSeenTaskId: context?.taskId ?? null,
            createdAt: now,
            updatedAt: now,
          })
          .run();
      }

      this.insertEventInTx({
        taskId: context?.taskId,
        type: "repo.edge.upserted",
        payload: {
          edgeId,
          sourceSlug: src.slug,
          targetSlug: tgt.slug,
          relation: input.relation,
          origin,
          note,
        },
        now,
      });
    });

    const saved = this.listRepoEdges().find((e) => e.id === edgeId);
    if (!saved) {
      throw new VaelError("INTERNAL_ERROR", `Failed to load repo edge '${edgeId}'`);
    }
    return saved;
  }

  deleteRepoEdge(edgeId: string): { deleted: boolean; id: string } {
    const existing = this.db.select().from(repoEdges).where(eq(repoEdges.id, edgeId)).get();
    if (!existing) {
      throw new VaelError("NOT_FOUND", `Repo relation '${edgeId}' not found`);
    }
    const now = Date.now();
    this.uow.run(() => {
      this.db.delete(repoEdges).where(eq(repoEdges.id, edgeId)).run();
      this.insertEventInTx({
        type: "repo.edge.deleted",
        payload: { edgeId },
        now,
      });
    });
    return { deleted: true, id: edgeId };
  }

  private recordCoChangeEdgesInTx(taskId: string, repoIds: string[], now: number): void {
    const uniqueIds = Array.from(new Set(repoIds));
    if (uniqueIds.length < 2) return;

    const repoRows = this.db
      .select()
      .from(repos)
      .where(inArray(repos.id, uniqueIds))
      .all()
      .sort((a, b) => a.slug.localeCompare(b.slug));

    for (let i = 0; i < repoRows.length; i++) {
      const left = repoRows[i];
      if (!left) continue;
      for (let j = i + 1; j < repoRows.length; j++) {
        const right = repoRows[j];
        if (!right) continue;
        const existing = this.db
          .select()
          .from(repoEdges)
          .where(
            and(
              eq(repoEdges.sourceRepoId, left.id),
              eq(repoEdges.targetRepoId, right.id),
              eq(repoEdges.relation, "co_changes_with"),
            ),
          )
          .get();

        if (existing) {
          this.db
            .update(repoEdges)
            .set({
              weight: existing.weight + 1,
              lastSeenTaskId: taskId,
              updatedAt: now,
            })
            .where(eq(repoEdges.id, existing.id))
            .run();
        } else {
          this.db
            .insert(repoEdges)
            .values({
              id: createPrefixedId("redge"),
              sourceRepoId: left.id,
              targetRepoId: right.id,
              relation: "co_changes_with",
              origin: "co_change",
              weight: 1,
              note: "",
              lastSeenTaskId: taskId,
              createdAt: now,
              updatedAt: now,
            })
            .run();
        }
      }
    }
  }

  private collectCrossRepoContractsForRepos(repoIds: string[]): CrossRepoContractHint[] {
    const idSet = new Set(repoIds);
    if (idSet.size < 2) return [];
    const allEdges = this.listRepoEdges();
    return allEdges
      .filter((edge) => idSet.has(edge.sourceRepoId) && idSet.has(edge.targetRepoId))
      .map((edge) => ({
        sourceSlug: edge.sourceSlug,
        targetSlug: edge.targetSlug,
        relation: edge.relation,
        weight: edge.weight,
        note: edge.note,
      }));
  }

  listRepoStacks(): RepoStackRecord[] {
    const allRepos = this.db.select().from(repos).all();
    const slugById = new Map(allRepos.map((r) => [r.id, r.slug]));
    const rows = this.db.select().from(repoStacks).orderBy(asc(repoStacks.name)).all();

    return rows.map((row) => {
      const repoIds = parseJsonArray(row.repoIdsJson).filter((id) => slugById.has(id));
      const repoSlugs = repoIds
        .map((id) => slugById.get(id))
        .filter((s): s is string => Boolean(s));
      return {
        id: row.id,
        slug: row.slug,
        name: row.name,
        description: row.description,
        repoIds,
        repoSlugs,
        sourceTaskId: row.sourceTaskId ?? null,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      };
    });
  }

  upsertRepoStack(input: UpsertRepoStackInput, stackId?: string): RepoStackRecord {
    const resolvedRepos = input.repoRefs.map((ref) => this.resolveRepoByRef(ref));
    const uniqueRepoIds = Array.from(new Set(resolvedRepos.map((r) => r.id)));
    if (uniqueRepoIds.length === 0) {
      throw new VaelError(
        "VALIDATION_ERROR",
        "A repo stack requires at least one valid repository",
      );
    }

    const now = Date.now();
    const baseSlug = slugify(input.slug ?? input.name);
    let targetId = stackId ?? "";

    this.uow.run(() => {
      if (stackId) {
        const existing = this.db.select().from(repoStacks).where(eq(repoStacks.id, stackId)).get();
        if (!existing) {
          throw new VaelError("NOT_FOUND", `Repo stack '${stackId}' not found`);
        }
        this.db
          .update(repoStacks)
          .set({
            slug: baseSlug,
            name: input.name.trim(),
            description: input.description.trim(),
            repoIdsJson: JSON.stringify(uniqueRepoIds),
            updatedAt: now,
          })
          .where(eq(repoStacks.id, stackId))
          .run();
      } else {
        let candidateSlug = baseSlug;
        let suffix = 2;
        while (this.db.select().from(repoStacks).where(eq(repoStacks.slug, candidateSlug)).get()) {
          candidateSlug = `${baseSlug}-${suffix}`;
          suffix += 1;
        }
        targetId = createPrefixedId("stk");
        this.db
          .insert(repoStacks)
          .values({
            id: targetId,
            slug: candidateSlug,
            name: input.name.trim(),
            description: input.description.trim(),
            repoIdsJson: JSON.stringify(uniqueRepoIds),
            sourceTaskId: input.sourceTaskId ?? null,
            createdAt: now,
            updatedAt: now,
          })
          .run();
      }

      this.insertEventInTx({
        taskId: input.sourceTaskId,
        type: "repo.stack.upserted",
        payload: { stackId: targetId, name: input.name.trim(), repoCount: uniqueRepoIds.length },
        now,
      });
    });

    const saved = this.listRepoStacks().find((s) => s.id === targetId);
    if (!saved) {
      throw new VaelError("INTERNAL_ERROR", `Failed to load repo stack '${targetId}'`);
    }
    return saved;
  }

  deleteRepoStack(stackId: string): { deleted: boolean; id: string } {
    const existing = this.db.select().from(repoStacks).where(eq(repoStacks.id, stackId)).get();
    if (!existing) {
      throw new VaelError("NOT_FOUND", `Repo stack '${stackId}' not found`);
    }
    const now = Date.now();
    this.uow.run(() => {
      this.db.delete(repoStacks).where(eq(repoStacks.id, stackId)).run();
      this.insertEventInTx({
        type: "repo.stack.deleted",
        payload: { stackId, slug: existing.slug },
        now,
      });
    });
    return { deleted: true, id: stackId };
  }

  searchReposWithTopology(query?: string): {
    repos: Array<
      RepoWithLocations & {
        relatedRepos: Array<{
          repoId: string;
          slug: string;
          relation: RepoRelationKind;
          direction: "outbound" | "inbound" | "bidirectional";
          weight: number;
          note: string;
        }>;
      }
    >;
    stacks: RepoStackRecord[];
  } {
    const repoList = this.listRepos(query);
    const allEdges = this.listRepoEdges();
    const stacks = this.listRepoStacks();

    const enriched = repoList.map((repo) => {
      const relatedRepos = allEdges
        .filter((e) => e.sourceRepoId === repo.id || e.targetRepoId === repo.id)
        .map((e) => {
          const isSource = e.sourceRepoId === repo.id;
          return {
            repoId: isSource ? e.targetRepoId : e.sourceRepoId,
            slug: isSource ? e.targetSlug : e.sourceSlug,
            relation: e.relation,
            direction:
              e.relation === "co_changes_with"
                ? ("bidirectional" as const)
                : isSource
                  ? ("outbound" as const)
                  : ("inbound" as const),
            weight: e.weight,
            note: e.note,
          };
        });
      return {
        ...repo,
        relatedRepos,
      };
    });

    return { repos: enriched, stacks };
  }

  // --- Port Lease Helper ---

  private ensurePortLeaseInTx(nodeId: string, taskId: string, now: number): PortLease {
    const existing = this.db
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

    const freeSlot = this.db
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

    this.db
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

  async createTask(input: CreateTaskInput): Promise<TaskDetail> {
    if (input.clientRequestId) {
      const cached = this.db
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
        ? this.db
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
    const resolvedTitle =
      input.title?.trim() ||
      deriveTaskTitleFromPrompt(rawPrompt) ||
      attachmentTitleFallback ||
      "Untitled Task";
    const resolvedSpecMd = input.specMd?.trim() ? input.specMd : rawPrompt;
    const launchPrompt =
      rawPrompt ||
      (pendingAttachmentNames.length > 0
        ? ""
        : resolvedSpecMd.trim().length > 0 && resolvedSpecMd.trim() !== resolvedTitle
          ? `${resolvedTitle}\n\n${resolvedSpecMd}`
          : resolvedTitle);

    const initialProfile = input.profileId ? this.getProfile(input.profileId) : null;
    const nodeId = input.preferredNodeId
      ? this.resolveTargetNodeId(input.preferredNodeId)
      : initialProfile && initialProfile.nodeTags.length > 0
        ? this.resolveNodeForProfile(undefined, initialProfile.nodeTags)
        : this.resolveTargetNodeId(undefined);
    const executor = this.getOnlineExecutor(nodeId);
    const taskId = createTaskId();
    const now = Date.now();

    let lease!: PortLease;

    this.uow.run(() => {
      this.db
        .insert(tasks)
        .values({
          id: taskId,
          title: resolvedTitle,
          specMd: resolvedSpecMd,
          status: "active",
          preferredNodeId: input.preferredNodeId ?? nodeId,
          defaultAgentId: input.defaultAgentId ?? initialProfile?.agentId ?? null,
          defaultModel: input.defaultModel ?? initialProfile?.model ?? null,
          reviewSummaryMd: null,
          createdAt: now,
          updatedAt: now,
          closedAt: null,
        })
        .run();

      lease = this.ensurePortLeaseInTx(nodeId, taskId, now);

      if (input.clientRequestId) {
        this.db
          .insert(idempotencyKeys)
          .values({
            key: `createTask:${input.clientRequestId}`,
            responseJson: JSON.stringify({ taskId }),
            createdAt: now,
          })
          .run();
      }

      this.insertEventInTx({
        taskId,
        nodeId,
        type: "task.created",
        payload: {
          taskId,
          title: resolvedTitle,
          nodeId,
          portSlot: {
            slotId: lease.slotId,
            portBase: lease.portBase,
            portEnd: lease.portEnd,
          },
        },
        now,
      });
    });

    await executor.ensureTaskWorkspace({
      taskId,
      specMd: resolvedSpecMd,
      portSlot: {
        slotId: lease.slotId,
        portBase: lease.portBase,
        portEnd: lease.portEnd,
      },
    });

    // Mount any optional initial repositories chosen in the draft composer
    for (const repoSpec of input.initialRepos ?? []) {
      if (typeof repoSpec === "string") {
        await this.mountTaskRepo(taskId, { repoRef: repoSpec, nodeId });
      } else {
        await this.mountTaskRepo(taskId, {
          repoRef: repoSpec.repoRef,
          nodeId,
          baseRef: repoSpec.baseRef,
          mountSlug: repoSpec.mountSlug,
          fetchRemote: repoSpec.fetchRemote,
        });
      }
    }

    if (input.autoStart) {
      const settings = this.getSettings();
      await this.startRun(taskId, {
        profileId: initialProfile?.id,
        role: "lead",
        alias: initialProfile?.id ?? "lead",
        nodeId,
        agentId: input.defaultAgentId ?? initialProfile?.agentId ?? settings.defaultLeadAgentId,
        model: input.defaultModel ?? initialProfile?.model ?? settings.defaultLeadModel,
        cwdScope: input.cwdScope ?? ".",
        prompt: launchPrompt,
        attachmentIds: input.attachmentIds,
        permissionMode: input.permissionMode,
        providerOptions: input.providerOptions ?? {},
        reuseSession: true,
      });
    }

    return this.getTask(taskId);
  }

  updateTask(taskId: string, input: UpdateTaskInput): TaskDetail {
    const existing = this.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!existing) {
      throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
    }
    const now = Date.now();
    const nextTitle = input.title?.trim() || existing.title;
    const nextAgentId = input.defaultAgentId ?? existing.defaultAgentId;
    const nextModel = input.defaultModel ?? existing.defaultModel;

    this.uow.run(() => {
      this.db
        .update(tasks)
        .set({
          title: nextTitle,
          defaultAgentId: nextAgentId,
          defaultModel: nextModel,
          updatedAt: now,
        })
        .where(eq(tasks.id, taskId))
        .run();

      this.insertEventInTx({
        taskId,
        type: "task.updated",
        payload: {
          taskId,
          title: nextTitle,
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
    },
  ): TaskDetail {
    const row = this.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!row) {
      throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
    }
    const mounts = this.db
      .select()
      .from(taskRepos)
      .where(eq(taskRepos.taskId, taskId))
      .orderBy(asc(taskRepos.mountedAt))
      .all()
      .map((m) => this.mapTaskRepoRow(m));

    const leases = this.db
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

    const allRunRows = this.db
      .select()
      .from(runs)
      .where(and(eq(runs.taskId, taskId), isNull(runs.supersededByRewindId)))
      .orderBy(asc(runs.createdAt), asc(runs.id))
      .all();
    const totalRuns = allRunRows.length;
    const taskDecisions = this.listDecisions(taskId);
    const activeRewinds = options?.summary ? [] : this.listActiveTaskRewinds(taskId);

    if (options?.summary) {
      const activeOrLatestIds = new Set<string>();
      for (const r of allRunRows) {
        if (r.status === "running" || r.status === "starting" || r.status === "waiting_decision") {
          activeOrLatestIds.add(r.id);
        }
      }
      const lastRow = allRunRows[allRunRows.length - 1];
      if (lastRow) activeOrLatestIds.add(lastRow.id);
      const selectedSummaryRows = allRunRows.filter((r) => activeOrLatestIds.has(r.id));
      const summaryAttMap = this.getAttachmentsByRunIds(selectedSummaryRows.map((r) => r.id));
      const summaryRuns = selectedSummaryRows.map((r) =>
        this.mapRunRow(r, false, summaryAttMap.get(r.id) ?? []),
      );

      return {
        ...this.mapTaskRow(row),
        mounts,
        portLeases: leases,
        runs: summaryRuns,
        decisions: taskDecisions.filter((d) => d.status === "pending"),
        artifacts: [],
        rewinds: [],
        totalRuns,
        hasMoreRuns: totalRuns > summaryRuns.length,
      };
    }

    const limit =
      options?.runLimit && options.runLimit > 0 ? Math.floor(options.runLimit) : undefined;
    const selectedRunRows = limit && totalRuns > limit ? allRunRows.slice(-limit) : allRunRows;
    const selectedAttMap = this.getAttachmentsByRunIds(selectedRunRows.map((r) => r.id));
    const taskRuns = selectedRunRows.map((r) =>
      this.mapRunRow(r, true, selectedAttMap.get(r.id) ?? []),
    );
    const hasMoreRuns = totalRuns > selectedRunRows.length;
    const taskArtifacts = this.listArtifacts(taskId);

    const decisionRunIds = new Set(taskDecisions.map((d) => d.runId));
    const runIndex =
      options?.includeRunIndex || limit !== undefined
        ? allRunRows.map((r) => this.mapRunIndexRow(r, decisionRunIds.has(r.id)))
        : undefined;

    return {
      ...this.mapTaskRow(row),
      mounts,
      portLeases: leases,
      runs: taskRuns,
      decisions: taskDecisions,
      artifacts: taskArtifacts,
      rewinds: activeRewinds,
      totalRuns,
      hasMoreRuns,
      ...(runIndex ? { runIndex } : {}),
    };
  }

  listTasks(status?: TaskStatus, options?: { summary?: boolean }): TaskDetail[] {
    const rows = status
      ? this.db
          .select()
          .from(tasks)
          .where(eq(tasks.status, status))
          .orderBy(desc(tasks.updatedAt))
          .all()
      : this.db.select().from(tasks).orderBy(desc(tasks.updatedAt)).all();

    return rows.map((r) => this.getTask(r.id, options?.summary ? { summary: true } : undefined));
  }

  getInbox(): {
    needsDecision: TaskDetail[];
    readyForReview: TaskDetail[];
    failed: TaskDetail[];
    active: TaskDetail[];
    idle: TaskDetail[];
  } {
    const all = this.listTasks();
    return {
      needsDecision: all.filter((t) => t.status === "needs_decision"),
      readyForReview: all.filter((t) => t.status === "ready_for_review"),
      failed: all.filter((t) => t.status === "failed"),
      active: all.filter((t) => t.status === "active"),
      idle: all.filter((t) => t.status === "idle"),
    };
  }

  async mountTaskRepoDetailed(
    taskId: string,
    input: MountTaskRepoInput,
    refs: { runId?: string | null } = {},
  ): Promise<MountTaskRepoDetailedResult> {
    return this.withTaskLock(taskId, async () => {
      const task = this.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
      if (!task) {
        throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
      }
      if (task.status === "completed" || task.status === "killed") {
        throw new VaelError("CONFLICT", `Cannot mount repo on closed task '${taskId}'`);
      }

      let repo: RepoWithLocations;
      const byIdOrSlug =
        this.db.select().from(repos).where(eq(repos.id, input.repoRef)).get() ??
        this.db.select().from(repos).where(eq(repos.slug, input.repoRef)).get() ??
        this.db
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
        repo = this.getRepo(byIdOrSlug.id);
      } else if (isRemoteUrlRef) {
        repo = this.registerRepo({
          remoteUrl: input.repoRef,
          nodeId: input.nodeId ?? task.preferredNodeId ?? undefined,
        });
      } else if (isLocalPathRef) {
        repo = await this.registerLocalOrRemoteRepo({
          localPath: input.repoRef,
          nodeId: input.nodeId ?? task.preferredNodeId ?? undefined,
        });
      } else {
        throw new VaelError("NOT_FOUND", `Repo '${input.repoRef}' not found in registry`);
      }

      const localLoc = repo.locations.find(
        (l) => l.sourceMode === "local" && l.localPath && this.executors.has(l.nodeId),
      );
      const targetNodeId = this.resolveTargetNodeId(
        input.nodeId ?? localLoc?.nodeId ?? task.preferredNodeId,
      );
      const executor = this.getOnlineExecutor(targetNodeId);

      const nodeLoc = repo.locations.find((l) => l.nodeId === targetNodeId);
      const sourceMode =
        nodeLoc?.sourceMode === "local" && nodeLoc.localPath ? "local" : "bare_pool";
      const mountSlug = slugify(input.mountSlug ?? repo.slug);

      const now = Date.now();
      let lease!: PortLease;
      this.uow.run(() => {
        lease = this.ensurePortLeaseInTx(targetNodeId, taskId, now);
      });

      const existingTaskMounts = this.db
        .select()
        .from(taskRepos)
        .where(and(eq(taskRepos.taskId, taskId), eq(taskRepos.status, "mounted")))
        .all();
      const crossRepoContracts = this.collectCrossRepoContractsForRepos([
        ...existingTaskMounts.map((m) => m.repoId),
        repo.id,
      ]);

      const settings = this.getSettings();
      const shouldFetchRemote = input.fetchRemote ?? settings.fetchRemoteOnMount;

      const mountResult = await executor.mountRepo({
        taskId,
        specMd: task.specMd,
        repoId: repo.id,
        repoSlug: repo.slug,
        mountSlug,
        vcsKind: repo.vcsKind,
        sourceMode,
        localPath: nodeLoc?.localPath ?? null,
        barePath: nodeLoc?.barePath ?? null,
        remoteUrl: repo.remoteUrl,
        defaultBranch: repo.defaultBranch,
        baseRef: input.baseRef,
        baseStrategy: settings.defaultBaseStrategy,
        envCopyPatterns: repo.envCopyPatterns,
        fetchRemote: shouldFetchRemote,
        crossRepoContracts,
        portSlot: {
          slotId: lease.slotId,
          portBase: lease.portBase,
          portEnd: lease.portEnd,
        },
      });

      const mountId = createPrefixedId("mnt");
      const mountedAt = Date.now();

      this.uow.run(() => {
        if (mountResult.barePath) {
          const existingNodeRepo = this.db
            .select()
            .from(nodeRepos)
            .where(and(eq(nodeRepos.nodeId, targetNodeId), eq(nodeRepos.repoId, repo.id)))
            .get();
          if (existingNodeRepo) {
            this.db
              .update(nodeRepos)
              .set({ barePath: mountResult.barePath })
              .where(eq(nodeRepos.id, existingNodeRepo.id))
              .run();
          } else {
            this.db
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

        // Clear any previous unmounted row for the same (task, node, slug) so re-mounting succeeds cleanly
        this.db
          .delete(taskRepos)
          .where(
            and(
              eq(taskRepos.taskId, taskId),
              eq(taskRepos.nodeId, targetNodeId),
              eq(taskRepos.mountSlug, mountSlug),
              eq(taskRepos.status, "unmounted"),
            ),
          )
          .run();

        const resolvedMountKind: RepoMountKind = mountResult.mountKind ?? "worktree";
        if (resolvedMountKind === "worktree" && repo.vcsKind === "none") {
          this.db
            .update(repos)
            .set({
              vcsKind: "git",
              defaultBranch: mountResult.baseRef || "main",
              updatedAt: mountedAt,
            })
            .where(eq(repos.id, repo.id))
            .run();
        } else if (resolvedMountKind === "direct" && repo.vcsKind === "git") {
          this.db
            .update(repos)
            .set({ vcsKind: "none", updatedAt: mountedAt })
            .where(eq(repos.id, repo.id))
            .run();
        }

        this.db
          .insert(taskRepos)
          .values({
            id: mountId,
            taskId,
            nodeId: targetNodeId,
            repoId: repo.id,
            mountSlug,
            mountKind: resolvedMountKind,
            worktreePath: mountResult.worktreePath,
            branchName: mountResult.branchName,
            baseRef: mountResult.baseRef,
            status: "mounted",
            discoveredInstructionsJson: JSON.stringify(mountResult.discoveredInstructions ?? []),
            discoveredSkillsJson: JSON.stringify(mountResult.discoveredSkills ?? []),
            mountedAt,
            unmountedAt: null,
          })
          .run();

        this.db.update(tasks).set({ updatedAt: mountedAt }).where(eq(tasks.id, taskId)).run();

        this.insertEventInTx({
          taskId,
          runId: refs.runId ?? null,
          nodeId: targetNodeId,
          type: "task.repo.mounted",
          payload: {
            mountId,
            repoId: repo.id,
            mountSlug,
            mountKind: resolvedMountKind,
            worktreePath: mountResult.worktreePath,
            branchName: mountResult.branchName,
            baseRef: mountResult.baseRef,
            sourceMode,
            discoveredInstructions: mountResult.discoveredInstructions,
            discoveredSkills: mountResult.discoveredSkills.map((s) => s.namespacedName),
            injectedContracts: crossRepoContracts,
          },
          now: mountedAt,
        });
      });

      const row = this.db.select().from(taskRepos).where(eq(taskRepos.id, mountId)).get();
      if (!row) {
        throw new VaelError("INTERNAL_ERROR", `Failed to load newly inserted mount '${mountId}'`);
      }
      return {
        mount: this.mapTaskRepoRow(row),
        discoveredInstructions: mountResult.discoveredInstructions,
        discoveredSkills: mountResult.discoveredSkills,
      };
    });
  }

  private resolveTaskFileNodeIds(
    taskId: string,
    pathHint: string,
    explicitNodeId?: string,
  ): string[] {
    if (explicitNodeId) return [explicitNodeId];

    const task = this.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!task) {
      throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
    }

    const activeMounts = this.db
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
    pushUnique(this.resolveTargetNodeId(undefined));
    return ordered;
  }

  async listTaskFiles(taskId: string, input: ListTaskFilesInput): Promise<NodeListTaskFilesResult> {
    const candidateNodes = this.resolveTaskFileNodeIds(
      taskId,
      input.relativeDir ?? "",
      input.nodeId,
    );
    const targetNodeId = candidateNodes.find((id) => this.executors.has(id)) ?? candidateNodes[0];
    if (!targetNodeId) {
      throw new VaelError(
        "NODE_OFFLINE",
        `No online execution node available for task '${taskId}'`,
      );
    }
    const executor = this.getOnlineExecutor(targetNodeId);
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
      const executor = this.executors.get(nodeId);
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

  async openTaskTerminal(
    taskId: string,
    input: CreateTerminalInput,
  ): Promise<TerminalSessionRecord> {
    const task = this.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!task) {
      throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
    }
    const cwdScope = input.cwdScope || ".";
    const candidateNodes = this.resolveTaskFileNodeIds(taskId, cwdScope, input.nodeId);
    const targetNodeId = candidateNodes.find((id) => this.executors.has(id)) ?? candidateNodes[0];
    if (!targetNodeId) {
      throw new VaelError(
        "NODE_OFFLINE",
        `No online execution node available for task '${taskId}'`,
      );
    }
    const executor = this.getOnlineExecutor(targetNodeId);
    if (!executor.openTerminal) {
      throw new VaelError(
        "VALIDATION_ERROR",
        `Node '${targetNodeId}' does not support interactive terminals`,
      );
    }

    const lease = this.uow.run(() => this.ensurePortLeaseInTx(targetNodeId, taskId, Date.now()));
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
    const task = this.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!task) {
      throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
    }
    const results: TerminalSessionRecord[] = [];
    for (const [nodeId, executor] of this.executors.entries()) {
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
      const executor = this.executors.get(cached.nodeId);
      if (executor) {
        return { nodeId: cached.nodeId, executor };
      }
    }

    // Rediscover across online executors (handles hub restarts where vael-node kept PTYs alive)
    const discovered = await this.listTaskTerminals(taskId);
    const match = discovered.find((s) => s.id === sessionId);
    if (match) {
      const executor = this.executors.get(match.nodeId);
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
      this.db.select().from(repos).where(eq(repos.id, repoRef)).get() ??
      this.db.select().from(repos).where(eq(repos.slug, repoRef)).get();
    if (!repoRow) {
      throw new VaelError("NOT_FOUND", `Repo '${repoRef}' not found in registry`);
    }
    const repo = this.getRepo(repoRow.id);
    const localLoc = repo.locations.find(
      (l) => l.sourceMode === "local" && l.localPath && this.executors.has(l.nodeId),
    );
    const targetNodeId = this.resolveTargetNodeId(options.nodeId ?? localLoc?.nodeId);
    const executor = this.getOnlineExecutor(targetNodeId);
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
      vcsKind: repo.vcsKind,
      sourceMode,
      localPath: nodeLoc?.localPath ?? null,
      barePath: nodeLoc?.barePath ?? null,
      remoteUrl: repo.remoteUrl,
      defaultBranch: repo.defaultBranch,
      fetchRemote: Boolean(options.fetchRemote),
    });

    if (result.vcsKind === "none") {
      return result;
    }

    // Enrich with active Vael task worktree branches for this repo so users and agents
    // can branch directly off another live task by readable title rather than raw branch IDs.
    const activeTaskMountRows = this.db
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
          row.mount.mountKind !== "direct" &&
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

        const mountExecutor = this.executors.get(row.mount.nodeId);
        if (mountExecutor?.getMountGitStatus) {
          try {
            const st = await mountExecutor.getMountGitStatus({
              mountId: row.mount.id,
              mountSlug: row.mount.mountSlug,
              nodeId: row.mount.nodeId,
              mountKind: "worktree",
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
    return this.withTaskLock(taskId, async () => {
      const task = this.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
      if (!task) {
        throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
      }
      if (task.status === "completed" || task.status === "killed") {
        throw new VaelError("CONFLICT", `Cannot switch base branch on closed task '${taskId}'`);
      }

      const mount = this.db
        .select()
        .from(taskRepos)
        .where(
          and(
            eq(taskRepos.taskId, taskId),
            eq(taskRepos.mountSlug, mountSlug),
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

      const executor = this.getOnlineExecutor(mount.nodeId);
      if (!executor.retargetMount) {
        throw new VaelError(
          "VALIDATION_ERROR",
          `Node '${mount.nodeId}' does not support retargeting worktree base branches`,
        );
      }

      const sourceGitDir = this.resolveSourceGitDir(mount.nodeId, mount.repoId);
      const settings = this.getSettings();
      const shouldFetchRemote = input.fetchRemote ?? settings.fetchRemoteOnMount;

      const now = Date.now();
      let lease!: PortLease;
      this.uow.run(() => {
        lease = this.ensurePortLeaseInTx(mount.nodeId, taskId, now);
      });

      const activeMounts = this.db
        .select()
        .from(taskRepos)
        .where(and(eq(taskRepos.taskId, taskId), eq(taskRepos.status, "mounted")))
        .all();
      const crossRepoContracts = this.collectCrossRepoContractsForRepos(
        activeMounts.map((m) => m.repoId),
      );

      const retargetResult = await executor.retargetMount({
        taskId,
        specMd: task.specMd,
        repoId: mount.repoId,
        mountSlug: mount.mountSlug,
        mountKind: (mount.mountKind as RepoMountKind) || "worktree",
        sourceGitDir,
        worktreePath: mount.worktreePath,
        branchName: mount.branchName,
        currentBaseRef: mount.baseRef,
        targetBaseRef: input.baseRef.trim(),
        mode: input.mode,
        fetchRemote: shouldFetchRemote,
        crossRepoContracts,
        portSlot: {
          slotId: lease.slotId,
          portBase: lease.portBase,
          portEnd: lease.portEnd,
        },
      });

      const updatedAt = Date.now();
      this.uow.run(() => {
        this.db
          .update(taskRepos)
          .set({
            baseRef: retargetResult.baseRef,
            discoveredInstructionsJson: JSON.stringify(retargetResult.discoveredInstructions ?? []),
            discoveredSkillsJson: JSON.stringify(retargetResult.discoveredSkills ?? []),
          })
          .where(eq(taskRepos.id, mount.id))
          .run();

        this.db.update(tasks).set({ updatedAt }).where(eq(tasks.id, taskId)).run();

        this.insertEventInTx({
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

      const updatedRow = this.db.select().from(taskRepos).where(eq(taskRepos.id, mount.id)).get();
      if (!updatedRow) {
        throw new VaelError("INTERNAL_ERROR", "Mounted repo row missing after retarget");
      }
      return {
        mount: this.mapTaskRepoRow(updatedRow),
        result: retargetResult,
      };
    });
  }

  async getTaskDiff(taskId: string): Promise<TaskRepoDiff[]> {
    const task = this.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!task) {
      throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
    }

    const activeMounts = this.db
      .select()
      .from(taskRepos)
      .where(and(eq(taskRepos.taskId, taskId), eq(taskRepos.status, "mounted")))
      .orderBy(asc(taskRepos.mountedAt))
      .all();

    return Promise.all(
      activeMounts.map(async (mount) => {
        const mountKind = (mount.mountKind as RepoMountKind) || "worktree";
        const executor = this.executors.get(mount.nodeId);
        const nodeRow = this.db.select().from(nodes).where(eq(nodes.id, mount.nodeId)).get();
        if (!executor || !nodeRow || nodeRow.status !== "online") {
          return {
            mountId: mount.id,
            mountSlug: mount.mountSlug,
            nodeId: mount.nodeId,
            mountKind,
            branchName: mount.branchName,
            baseRef: mount.baseRef,
            worktreePath: mount.worktreePath,
            totalAdditions: 0,
            totalDeletions: 0,
            files: [],
            error: `Execution node '${mount.nodeId}' is offline`,
          };
        }

        try {
          return await executor.getRepoDiff({
            mountId: mount.id,
            mountSlug: mount.mountSlug,
            nodeId: mount.nodeId,
            mountKind,
            worktreePath: mount.worktreePath,
            branchName: mount.branchName,
            baseRef: mount.baseRef,
          });
        } catch (err) {
          return {
            mountId: mount.id,
            mountSlug: mount.mountSlug,
            nodeId: mount.nodeId,
            mountKind,
            branchName: mount.branchName,
            baseRef: mount.baseRef,
            worktreePath: mount.worktreePath,
            totalAdditions: 0,
            totalDeletions: 0,
            files: [],
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    );
  }

  async getTaskShipStatus(taskId: string): Promise<MountGitStatus[]> {
    const task = this.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!task) {
      throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
    }

    const activeMounts = this.db
      .select()
      .from(taskRepos)
      .where(and(eq(taskRepos.taskId, taskId), eq(taskRepos.status, "mounted")))
      .orderBy(asc(taskRepos.mountedAt))
      .all();

    return Promise.all(
      activeMounts.map(async (mount) => {
        const mountKind = (mount.mountKind as RepoMountKind) || "worktree";
        const executor = this.executors.get(mount.nodeId);
        const nodeRow = this.db.select().from(nodes).where(eq(nodes.id, mount.nodeId)).get();
        if (!executor || !nodeRow || nodeRow.status !== "online" || !executor.getMountGitStatus) {
          return {
            mountId: mount.id,
            mountSlug: mount.mountSlug,
            nodeId: mount.nodeId,
            mountKind,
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
          mountKind,
          worktreePath: mount.worktreePath,
          branchName: mount.branchName,
          baseRef: mount.baseRef,
        });
      }),
    );
  }

  async shipTaskMount(
    taskId: string,
    mountId: string,
    input: ShipMountInput,
  ): Promise<NodeShipMountResult> {
    const mount = this.db
      .select()
      .from(taskRepos)
      .where(and(eq(taskRepos.taskId, taskId), eq(taskRepos.id, mountId)))
      .get();
    if (mount?.status !== "mounted") {
      throw new VaelError("NOT_FOUND", `Mounted repository '${mountId}' not found on task`);
    }
    const executor = this.getOnlineExecutor(mount.nodeId);
    if (!executor.shipMount) {
      throw new VaelError(
        "VALIDATION_ERROR",
        `Node '${mount.nodeId}' does not support Git shipping`,
      );
    }

    const result = await executor.shipMount({
      repoId: mount.repoId,
      mountId: mount.id,
      mountSlug: mount.mountSlug,
      mountKind: (mount.mountKind as RepoMountKind) || "worktree",
      worktreePath: mount.worktreePath,
      branchName: mount.branchName,
      baseRef: mount.baseRef,
      action: input.action,
      commitMessage: input.commitMessage,
      prTitle: input.prTitle,
      prBody: input.prBody,
      draft: input.draft,
    });

    const now = Date.now();
    this.uow.run(() => {
      this.insertEventInTx({
        taskId,
        nodeId: mount.nodeId,
        type: "task.repo.shipped",
        payload: {
          mountId: mount.id,
          mountSlug: mount.mountSlug,
          action: result.action,
          branchName: result.branchName,
          committed: result.committed,
          commitSha: result.commitSha,
          pushed: result.pushed,
          prUrl: result.prUrl,
          message: result.message,
        },
        now,
      });
    });

    if (result.prUrl) {
      this.publishArtifact(
        taskId,
        {
          kind: "pr",
          title: input.prTitle?.trim() || `PR: ${mount.mountSlug} (${mount.branchName})`,
          status: "info",
          pathOrUrl: result.prUrl,
          metadata: {
            mountId: mount.id,
            mountSlug: mount.mountSlug,
            branchName: mount.branchName,
            commitSha: result.commitSha,
          },
        },
        { nodeId: mount.nodeId },
      );
    }

    return result;
  }

  listPendingPermissions(taskId?: string): PendingPermissionRequest[] {
    const all = [...this.pendingPermissions.values()];
    return taskId ? all.filter((p) => p.taskId === taskId) : all;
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
    const executor = this.getOnlineExecutor(pending.nodeId);
    if (!executor.respondRunPermission) {
      throw new VaelError(
        "VALIDATION_ERROR",
        `Node '${pending.nodeId}' does not support interactive permission responses`,
      );
    }
    this.pendingPermissions.delete(requestId);
    this.emitTransient("vael.permissionResolved", {
      requestId,
      taskId: pending.taskId,
      runId,
    });
    await executor.respondRunPermission(runId, requestId, response);
    return { ok: true };
  }

  private clearPendingPermissionsForRun(runId: string): void {
    for (const [reqId, req] of this.pendingPermissions.entries()) {
      if (req.runId !== runId) continue;
      this.pendingPermissions.delete(reqId);
      this.emitTransient("vael.permissionResolved", {
        requestId: reqId,
        taskId: req.taskId,
        runId,
      });
    }
  }

  async unmountTaskRepo(taskId: string, mountSlug: string, deleteBranch = false): Promise<void> {
    return this.withTaskLock(taskId, async () => {
      const mount = this.db
        .select()
        .from(taskRepos)
        .where(
          and(
            eq(taskRepos.taskId, taskId),
            eq(taskRepos.mountSlug, mountSlug),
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

      const sourceGitDir = this.resolveSourceGitDir(mount.nodeId, mount.repoId);
      const executor = this.getOnlineExecutor(mount.nodeId);
      await executor.unmountRepo({
        taskId,
        repoId: mount.repoId,
        mountKind: (mount.mountKind as RepoMountKind) || "worktree",
        sourceGitDir,
        worktreePath: mount.worktreePath,
        branchName: mount.branchName,
        deleteBranch,
      });

      const now = Date.now();
      this.uow.run(() => {
        this.db
          .update(taskRepos)
          .set({ status: "unmounted", unmountedAt: now })
          .where(eq(taskRepos.id, mount.id))
          .run();
        this.db.update(tasks).set({ updatedAt: now }).where(eq(tasks.id, taskId)).run();
        this.insertEventInTx({
          taskId,
          nodeId: mount.nodeId,
          type: "task.repo.unmounted",
          payload: { mountId: mount.id, mountSlug, branchName: mount.branchName },
          now,
        });
      });
    });
  }

  // --- Agent Profiles & Universal Models Orchestrator ---

  private mapProfileRow(row: typeof agentProfiles.$inferSelect): AgentProfile {
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      role: (row.role as RunRole) || "worker",
      agentId: row.agentId,
      model: row.model,
      providerOptions: parseStringRecord(row.providerOptionsJson),
      permissionMode: (row.permissionMode as PermissionMode) || "auto_edits",
      readOnly: row.readOnly === 1,
      nodeTags: parseJsonArray(row.nodeTagsJson),
      instructions: row.instructions,
      enabled: row.enabled === 1,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  listProfiles(options?: { enabledOnly?: boolean }): AgentProfile[] {
    const rows = this.db
      .select()
      .from(agentProfiles)
      .orderBy(asc(agentProfiles.name))
      .all()
      .map((r) => this.mapProfileRow(r));
    return options?.enabledOnly ? rows.filter((p) => p.enabled) : rows;
  }

  getProfile(profileId: string): AgentProfile {
    const row = this.db.select().from(agentProfiles).where(eq(agentProfiles.id, profileId)).get();
    if (!row) {
      throw new VaelError("NOT_FOUND", `Agent profile '${profileId}' not found`);
    }
    return this.mapProfileRow(row);
  }

  upsertProfile(input: UpsertAgentProfileInput): AgentProfile {
    const id = slugify(input.id?.trim() || input.name);
    const now = Date.now();
    const existing = this.db.select().from(agentProfiles).where(eq(agentProfiles.id, id)).get();

    this.uow.run(() => {
      if (existing) {
        this.db
          .update(agentProfiles)
          .set({
            name: input.name.trim(),
            description: input.description.trim(),
            role: input.role,
            agentId: input.agentId,
            model: input.model,
            providerOptionsJson: JSON.stringify(input.providerOptions ?? {}),
            permissionMode: input.permissionMode,
            readOnly: input.readOnly ? 1 : 0,
            nodeTagsJson: JSON.stringify(
              (input.nodeTags ?? []).map((t) => t.trim()).filter(Boolean),
            ),
            instructions: input.instructions.trim(),
            enabled: input.enabled ? 1 : 0,
            updatedAt: now,
          })
          .where(eq(agentProfiles.id, id))
          .run();
      } else {
        this.db
          .insert(agentProfiles)
          .values({
            id,
            name: input.name.trim(),
            description: input.description.trim(),
            role: input.role,
            agentId: input.agentId,
            model: input.model,
            providerOptionsJson: JSON.stringify(input.providerOptions ?? {}),
            permissionMode: input.permissionMode,
            readOnly: input.readOnly ? 1 : 0,
            nodeTagsJson: JSON.stringify(
              (input.nodeTags ?? []).map((t) => t.trim()).filter(Boolean),
            ),
            instructions: input.instructions.trim(),
            enabled: input.enabled ? 1 : 0,
            createdAt: now,
            updatedAt: now,
          })
          .run();
      }

      this.insertEventInTx({
        type: "profile.upserted",
        payload: { id, name: input.name.trim(), role: input.role, agentId: input.agentId },
        now,
      });
    });

    return this.getProfile(id);
  }

  deleteProfile(profileId: string): { deleted: boolean; id: string } {
    const existing = this.db
      .select()
      .from(agentProfiles)
      .where(eq(agentProfiles.id, profileId))
      .get();
    if (!existing) {
      throw new VaelError("NOT_FOUND", `Agent profile '${profileId}' not found`);
    }
    const now = Date.now();
    this.uow.run(() => {
      this.db.delete(agentProfiles).where(eq(agentProfiles.id, profileId)).run();
      this.insertEventInTx({
        type: "profile.deleted",
        payload: { id: profileId },
        now,
      });
    });
    return { deleted: true, id: profileId };
  }

  private resolveNodeForProfile(preferredNodeId: string | undefined, nodeTags: string[]): string {
    if (preferredNodeId) {
      return this.resolveTargetNodeId(preferredNodeId);
    }
    if (nodeTags.length > 0) {
      const required = nodeTags.map((t) => t.toLowerCase());
      for (const [id, executor] of this.executors.entries()) {
        const have = new Set(executor.descriptor.tags.map((t) => t.toLowerCase()));
        if (required.every((tag) => have.has(tag))) {
          return id;
        }
      }
      throw new VaelError(
        "NODE_OFFLINE",
        `No online execution node matches required profile tags: ${nodeTags.join(", ")}`,
      );
    }
    return this.resolveTargetNodeId(undefined);
  }

  async listOrchestrationCapabilities(): Promise<{
    delegationPolicy: DelegationPolicy;
    onlineNodeCount: number;
    profiles: AgentProfile[];
    readyAgents: OrchestratorReadyAgent[];
  }> {
    const settings = this.getSettings();
    const profiles = this.listProfiles({ enabledOnly: true });
    const readyAgents: OrchestratorReadyAgent[] = [];

    for (const [nodeId, executor] of this.executors.entries()) {
      try {
        const catalog = await this.listAgents({ nodeId });
        for (const a of catalog) {
          if (!a.configured || !a.enabled) continue;
          const nonModelOptions = a.configOptions.filter(
            (opt) => opt.category !== "model" && opt.id.toLowerCase() !== "model",
          );
          readyAgents.push({
            nodeId,
            nodeName: executor.descriptor.name,
            nodeTags: executor.descriptor.tags,
            agentId: a.id,
            name: a.name,
            defaultModel: a.defaultModel ?? null,
            models: [...new Set([...a.models, ...a.customModels])],
            permissionMode: a.permissionMode,
            status: a.lastProbeStatus ?? null,
            configOptions: nonModelOptions,
          });
        }
      } catch {
        // Skip unreachable node during capability aggregation
      }
    }

    return {
      delegationPolicy: settings.delegationPolicy,
      onlineNodeCount: this.executors.size,
      profiles,
      readyAgents,
    };
  }

  private buildOrchestratorGuidanceFromCaps(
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

  async getOrchestratorPreview(): Promise<OrchestratorPreview> {
    const caps = await this.listOrchestrationCapabilities();
    const promptPreview = this.buildOrchestratorGuidanceFromCaps(caps);
    return {
      delegationPolicy: caps.delegationPolicy,
      onlineNodeCount: caps.onlineNodeCount,
      readyAgents: caps.readyAgents,
      presets: caps.profiles,
      promptPreview,
    };
  }

  // --- Attachments (Two-Stage Binary Upload + Workspace Materialization) ---

  private getAttachmentsStorageDir(): string {
    return path.resolve(this.dataDir, "attachments");
  }

  private resolveAttachmentStoragePath(storageRelPath: string): string {
    const baseDir = this.getAttachmentsStorageDir();
    const resolved = path.resolve(baseDir, storageRelPath);
    if (resolved !== baseDir && !resolved.startsWith(`${baseDir}${path.sep}`)) {
      throw new VaelError("VALIDATION_ERROR", "Invalid attachment storage path");
    }
    return resolved;
  }

  private mapAttachmentRow(row: typeof attachments.$inferSelect): AttachmentRecord {
    return {
      id: row.id,
      taskId: row.taskId ?? null,
      runId: row.runId ?? null,
      kind: (row.kind as AttachmentKind) || "file",
      source: (row.source as AttachmentSource) || "upload",
      name: row.name,
      mimeType: row.mimeType,
      sizeBytes: row.sizeBytes,
      sha256: row.sha256,
      workspaceRelPath: row.workspaceRelPath ?? null,
      lineCount: row.lineCount ?? null,
      previewText: row.previewText ?? null,
      createdAt: row.createdAt,
    };
  }

  private getAttachmentsByRunIds(runIds: readonly string[]): Map<string, AttachmentRecord[]> {
    const map = new Map<string, AttachmentRecord[]>();
    if (runIds.length === 0) return map;
    const rows = this.db
      .select()
      .from(attachments)
      .where(inArray(attachments.runId, [...runIds]))
      .orderBy(asc(attachments.createdAt), asc(attachments.id))
      .all();
    for (const row of rows) {
      if (!row.runId) continue;
      const list = map.get(row.runId) ?? [];
      list.push(this.mapAttachmentRow(row));
      map.set(row.runId, list);
    }
    return map;
  }

  async createAttachment(input: {
    buffer: Buffer;
    name?: string;
    mimeType?: string;
    source?: AttachmentSource;
  }): Promise<AttachmentRecord> {
    if (input.buffer.byteLength === 0) {
      throw new VaelError("VALIDATION_ERROR", "Attachment cannot be empty");
    }
    if (input.buffer.byteLength > MAX_ATTACHMENT_BYTES) {
      const limitMb = Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024));
      throw new VaelError(
        "VALIDATION_ERROR",
        `Attachment exceeds maximum size of ${limitMb} MB (${(input.buffer.byteLength / (1024 * 1024)).toFixed(1)} MB provided)`,
      );
    }

    const source: AttachmentSource = input.source ?? "upload";
    const mimeType = normalizeAttachmentMimeType(input.mimeType, input.name ?? "");
    const safeName = sanitizeAttachmentFilename(input.name, mimeType, source);
    const kind = classifyAttachmentKind(mimeType);
    const id = createPrefixedId("att");
    const sha256 = crypto.createHash("sha256").update(input.buffer).digest("hex");
    const { lineCount, previewText } = extractTextAttachmentStats(input.buffer, mimeType, source);
    const storageRelPath = id;
    const storageDir = this.getAttachmentsStorageDir();
    await mkdir(storageDir, { recursive: true });
    const fullPath = this.resolveAttachmentStoragePath(storageRelPath);
    await writeFile(fullPath, input.buffer);

    const now = Date.now();
    this.db
      .insert(attachments)
      .values({
        id,
        taskId: null,
        runId: null,
        kind,
        source,
        name: safeName,
        mimeType,
        sizeBytes: input.buffer.byteLength,
        sha256,
        storageRelPath,
        workspaceRelPath: null,
        lineCount,
        previewText,
        createdAt: now,
      })
      .run();

    // Opportunistically clean up expired abandoned uploads in the background
    void this.pruneOrphanAttachments().catch(() => {});

    return this.getAttachment(id);
  }

  getAttachment(attachmentId: string): AttachmentRecord {
    const row = this.db.select().from(attachments).where(eq(attachments.id, attachmentId)).get();
    if (!row) {
      throw new VaelError("NOT_FOUND", `Attachment '${attachmentId}' not found`);
    }
    return this.mapAttachmentRow(row);
  }

  async readAttachmentContent(
    attachmentId: string,
    options?: { requiredTaskId?: string },
  ): Promise<{ record: AttachmentRecord; buffer: Buffer }> {
    const row = this.db.select().from(attachments).where(eq(attachments.id, attachmentId)).get();
    if (!row) {
      throw new VaelError("NOT_FOUND", `Attachment '${attachmentId}' not found`);
    }
    if (options?.requiredTaskId && row.taskId !== options.requiredTaskId) {
      throw new VaelError("UNAUTHORIZED", "Cannot access an attachment belonging to another task");
    }
    const fullPath = this.resolveAttachmentStoragePath(row.storageRelPath);
    try {
      const buffer = await readFile(fullPath);
      return { record: this.mapAttachmentRow(row), buffer };
    } catch {
      throw new VaelError("NOT_FOUND", `Attachment file for '${attachmentId}' is missing on disk`);
    }
  }

  async discardAttachment(attachmentId: string): Promise<{ removed: boolean }> {
    const row = this.db.select().from(attachments).where(eq(attachments.id, attachmentId)).get();
    if (!row) {
      return { removed: false };
    }
    if (row.taskId !== null || row.runId !== null) {
      throw new VaelError(
        "CONFLICT",
        `Attachment '${attachmentId}' is already bound to a run and cannot be discarded`,
      );
    }
    this.db.delete(attachments).where(eq(attachments.id, attachmentId)).run();
    const fullPath = this.resolveAttachmentStoragePath(row.storageRelPath);
    await unlink(fullPath).catch(() => {});
    return { removed: true };
  }

  async pruneOrphanAttachments(maxAgeMs = ORPHAN_ATTACHMENT_TTL_MS): Promise<number> {
    const cutoff = Date.now() - maxAgeMs;
    const orphans = this.db
      .select()
      .from(attachments)
      .where(
        and(
          isNull(attachments.taskId),
          isNull(attachments.runId),
          lte(attachments.createdAt, cutoff),
        ),
      )
      .all();
    if (orphans.length === 0) return 0;

    const ids = orphans.map((o) => o.id);
    this.db.delete(attachments).where(inArray(attachments.id, ids)).run();
    for (const orphan of orphans) {
      const fullPath = this.resolveAttachmentStoragePath(orphan.storageRelPath);
      await unlink(fullPath).catch(() => {});
    }
    return orphans.length;
  }

  // --- Runs & Dual-Layer Provider Context Handoff ---

  private enrichRunsWithAttachmentsForHandoff(taskRunRows: Array<typeof runs.$inferSelect>) {
    const attMap = this.getAttachmentsByRunIds(taskRunRows.map((r) => r.id));
    return taskRunRows.map((r) => ({
      ...r,
      attachments: attMap.get(r.id) ?? [],
    }));
  }

  private buildFullHandoffForTask(
    taskId: string,
    taskTitle: string,
    excludeRunId: string,
  ): BuiltProviderHandoff | null {
    const taskRunRows = this.db.select().from(runs).where(eq(runs.taskId, taskId)).all();
    const enrichedRuns = this.enrichRunsWithAttachmentsForHandoff(taskRunRows);
    const activeMounts = this.db
      .select()
      .from(taskRepos)
      .where(and(eq(taskRepos.taskId, taskId), eq(taskRepos.status, "mounted")))
      .all();
    const taskDecisions = this.db
      .select()
      .from(decisions)
      .where(eq(decisions.taskId, taskId))
      .orderBy(asc(decisions.createdAt))
      .all();
    const taskArtifacts = this.db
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
      maxChars: this.handoffMaxChars,
    });
  }

  private buildDeltaHandoffForSession(
    taskId: string,
    taskTitle: string,
    syncedUntilSeq: number,
    excludeRunId: string,
  ): BuiltProviderHandoff | null {
    const missedEvents = this.listEvents({ sinceSeq: syncedUntilSeq, taskId, limit: 200 });
    if (missedEvents.length === 0) return null;
    const taskRunRows = this.db.select().from(runs).where(eq(runs.taskId, taskId)).all();
    const enrichedRuns = this.enrichRunsWithAttachmentsForHandoff(taskRunRows);
    return buildDeltaProviderHandoff({
      taskId,
      taskTitle,
      syncedUntilSeq,
      missedEvents,
      allRuns: enrichedRuns,
      excludeRunId,
      maxChars: this.handoffMaxChars,
    });
  }

  listTasksForMcp(
    options: { query?: string; repoSlug?: string; status?: string; limit?: number } = {},
  ) {
    const allTasks = this.db.select().from(tasks).orderBy(desc(tasks.updatedAt)).all();
    const allMounts = this.db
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

    const allTopLevelRuns = this.db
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
    const taskRow = this.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!taskRow) {
      throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
    }

    const taskRunRows = this.db.select().from(runs).where(eq(runs.taskId, taskId)).all();
    const enrichedRuns = this.enrichRunsWithAttachmentsForHandoff(taskRunRows);
    const indexed = indexActiveTopLevelTurns(enrichedRuns);
    const taskUrlPath = `/?task=${encodeURIComponent(taskId)}`;
    const safeTitle = taskRow.title.replace(/[[\]]/g, "");
    const taskLink = `[${safeTitle || taskId}](${taskUrlPath})`;

    if (options.runId) {
      const targetRow = this.db.select().from(runs).where(eq(runs.id, options.runId)).get();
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
        this.db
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
  private buildReferencedTasksBlock(currentTaskId: string, prompt: string): string | null {
    if (!prompt.includes("tsk_")) return null;
    const matches = prompt.match(/(?<![a-zA-Z0-9_])tsk_\d{8}_[a-z0-9]{6,16}\b/g);
    if (!matches || matches.length === 0) return null;

    const uniqueIds = [...new Set(matches)].filter((id) => id !== currentTaskId).slice(0, 8);
    if (uniqueIds.length === 0) return null;

    const rows = this.db.select().from(tasks).where(inArray(tasks.id, uniqueIds)).all();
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
  private async buildReferencedSkillsBlock(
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

    const mountRows = this.db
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

    const globalSkills = await this.listGlobalSkills(nodeId);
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

  listProviderSessions(taskId: string): ProviderSessionRecord[] {
    return this.db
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

  async startRun(
    taskId: string,
    input: StartRunInput,
    internalOptions?: StartRunInternalOptions,
  ): Promise<RunRecord> {
    // Admission (validation + run row + event) is serialized with every other task lifecycle
    // mutation, so a task being closed or rewound can never admit a new run concurrently.
    const admission = await this.withTaskLock(taskId, async () => {
      const task = this.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
      if (!task) {
        throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
      }
      if (task.status === "completed" || task.status === "killed") {
        throw new VaelError("CONFLICT", `Cannot start run on closed task '${taskId}'`);
      }

      const parentRun = input.parentRunId
        ? this.db.select().from(runs).where(eq(runs.id, input.parentRunId)).get()
        : null;
      const profile = input.profileId ? this.getProfile(input.profileId) : null;
      const effectiveRole: RunRole =
        input.role ?? (input.parentRunId ? "worker" : (profile?.role ?? "lead"));
      const effectiveTriggerKind: RunTriggerKind =
        input.triggerKind ?? (input.parentRunId ? "delegation" : "user");
      const settings = this.getSettings();
      const resolvedAgentId =
        input.agentId?.trim() ||
        profile?.agentId?.trim() ||
        parentRun?.agentId?.trim() ||
        task.defaultAgentId?.trim() ||
        settings.defaultLeadAgentId.trim() ||
        (this.enableMockAgent ? "mock" : "");
      if (!resolvedAgentId) {
        throw new VaelError(
          "VALIDATION_ERROR",
          "No agent configured. Configure an ACP provider in Settings → Providers or specify agentId.",
        );
      }
      const effectiveAgentId = resolvedAgentId;
      const effectiveModel =
        input.model ??
        profile?.model ??
        (parentRun && parentRun.agentId === effectiveAgentId ? parentRun.model : undefined) ??
        task.defaultModel ??
        "default";

      if (parentRun && settings.delegationPolicy === "same_model") {
        if (effectiveAgentId !== parentRun.agentId || effectiveModel !== parentRun.model) {
          throw new VaelError(
            "CONFLICT",
            `Delegation policy is 'same_model': delegated runs must use the parent's model (${parentRun.agentId}/${parentRun.model}), not ${effectiveAgentId}/${effectiveModel}.`,
          );
        }
      }

      const nodeId = input.nodeId
        ? this.resolveTargetNodeId(input.nodeId)
        : profile && profile.nodeTags.length > 0
          ? this.resolveNodeForProfile(undefined, profile.nodeTags)
          : this.resolveTargetNodeId(parentRun?.nodeId ?? task.preferredNodeId);
      // Fail fast when the target node is offline at admission time.
      this.getOnlineExecutor(nodeId);
      const runId = createPrefixedId("run");
      const dispatchId = createPrefixedId("dsp");
      const alias = input.alias ?? profile?.id ?? effectiveRole;
      const now = Date.now();

      const agentCfg = this.getAgentConfigRow(nodeId, effectiveAgentId);
      const effectiveReadOnly = Boolean(input.readOnly ?? profile?.readOnly ?? false);
      const effectivePermissionMode: PermissionMode =
        input.permissionMode ??
        (effectiveReadOnly ? "ask" : profile?.permissionMode) ??
        (agentCfg?.permissionMode as PermissionMode) ??
        "auto_edits";
      const effectiveProviderOptions: Record<string, string> = {
        ...(agentCfg ? parseStringRecord(agentCfg.defaultOptionsJson) : {}),
        ...(profile?.providerOptions ?? {}),
        ...(input.providerOptions ?? {}),
      };

      let resumeProviderSessionId: string | null = null;
      let deltaContextMd: string | null = null;
      let handoffMeta: ProviderHandoffMetadata | null = null;
      const boundAttachments: Array<{ record: AttachmentRecord; storageRelPath: string }> = [];
      const requestedAttachmentIds = [...new Set(input.attachmentIds ?? [])];
      if (requestedAttachmentIds.length > MAX_ATTACHMENTS_PER_RUN) {
        throw new VaelError(
          "VALIDATION_ERROR",
          `Too many attachments (${requestedAttachmentIds.length}); maximum is ${MAX_ATTACHMENTS_PER_RUN} per turn`,
        );
      }
      this.uow.run((tx) => {
        // Single-active invariant: never allow concurrent in-flight runs to collide on the same
        // lead lane or shared provider session within a task.
        if (effectiveRole === "lead" || input.reuseSession) {
          const conflicting = this.db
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

        this.ensurePortLeaseInTx(nodeId, taskId, now);

        // Dual-Layer Thread lookup: reuse existing provider session + budgeted handoff / delta sync
        if (input.reuseSession && !internalOptions?.forkFromSessionId) {
          const existingSession = this.db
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

          if (existingSession) {
            resumeProviderSessionId = existingSession.providerSessionId;
            const delta = this.buildDeltaHandoffForSession(
              taskId,
              task.title,
              existingSession.syncedUntilSeq,
              runId,
            );
            if (delta) {
              deltaContextMd = delta.markdown;
              handoffMeta = delta.metadata;
            }
          } else if (!input.parentRunId && !internalOptions?.initialDeltaContextMd) {
            // Fresh provider/model joining an existing top-level conversation: inject budgeted full handoff
            const fullHandoff = this.buildFullHandoffForTask(taskId, task.title, runId);
            if (fullHandoff) {
              deltaContextMd = fullHandoff.markdown;
              handoffMeta = fullHandoff.metadata;
            }
          }
        }

        if (!deltaContextMd && internalOptions?.initialDeltaContextMd) {
          deltaContextMd = internalOptions.initialDeltaContextMd;
        }

        this.db
          .insert(runs)
          .values({
            id: runId,
            taskId,
            nodeId,
            parentRunId: input.parentRunId ?? null,
            retriedFromRunId: input.retriedFromRunId ?? null,
            profileId: profile?.id ?? null,
            alias,
            role: effectiveRole,
            triggerKind: effectiveTriggerKind,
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
            startedAt: now,
            endedAt: null,
          })
          .run();

        // Bind attachments atomically inside the same transaction as the run creation
        for (const [attIdx, attId] of requestedAttachmentIds.entries()) {
          const existingAtt = this.db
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
            this.db
              .update(attachments)
              .set({
                taskId,
                runId,
                workspaceRelPath,
              })
              .where(eq(attachments.id, existingAtt.id))
              .run();
            boundAttachments.push({
              record: this.mapAttachmentRow({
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
            this.db.insert(attachments).values(clonedRow).run();
            boundAttachments.push({
              record: this.mapAttachmentRow(clonedRow),
              storageRelPath: existingAtt.storageRelPath,
            });
          }
        }

        this.transitionTaskInTx(taskId, "active", {
          ...(effectiveRole === "lead"
            ? { defaultAgentId: effectiveAgentId, defaultModel: effectiveModel }
            : {}),
          updatedAt: now,
        });

        this.insertEventInTx({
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
            cwdScope: input.cwdScope ?? ".",
            providerOptions: effectiveProviderOptions,
            resumedSession: resumeProviderSessionId !== null,
            hasDeltaContext: deltaContextMd !== null,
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
      });

      return { runId, nodeId };
    });

    // Deliver now (the commit already kicked delivery; this waits for the first attempt) so
    // callers still see deterministic dispatch failures as errors. Transient failures (node
    // briefly unreachable) stay queued in the outbox and are retried until the dispatch deadline.
    await this.flushNodeOutbox(admission.nodeId);
    const dispatchError = this.takeDispatchError(admission.runId);
    if (dispatchError) {
      throw dispatchError;
    }
    return this.getRun(admission.runId);
  }

  private readonly dispatchErrors = new Map<string, { error: unknown; at: number }>();

  /** Remembers a deterministic dispatch failure so a waiting `startRun` caller can rethrow it. */
  private recordDispatchError(runId: string, error: unknown): void {
    const now = Date.now();
    for (const [id, entry] of this.dispatchErrors) {
      if (now - entry.at > 60_000) this.dispatchErrors.delete(id);
    }
    this.dispatchErrors.set(runId, { error, at: now });
  }

  private takeDispatchError(runId: string): unknown {
    const entry = this.dispatchErrors.get(runId);
    this.dispatchErrors.delete(runId);
    return entry?.error;
  }

  private isDispatchCurrent(runId: string, dispatchId: string): boolean {
    if (!this.sqlite.open) return false;
    const row = this.db
      .select({ currentDispatchId: runs.currentDispatchId, status: runs.status })
      .from(runs)
      .where(eq(runs.id, runId))
      .get();
    return Boolean(row && row.currentDispatchId === dispatchId && !isTerminalRunStatus(row.status));
  }

  private hasPreRunCheckpoint(runId: string): boolean {
    return Boolean(
      this.db
        .select({ id: runCheckpoints.id })
        .from(runCheckpoints)
        .where(and(eq(runCheckpoints.runId, runId), eq(runCheckpoints.kind, "pre_run")))
        .get(),
    );
  }

  /**
   * Delivers an outbox `start_run` command: prepares the workspace, composes the prompt, mints a
   * fresh run token, and hands the run to its node. Everything is rebuilt from the run row and the
   * command payload, so delivery can be retried or resumed after a daemon restart. Re-delivery is
   * idempotent: settled, superseded, or already-running runs are skipped, remote nodes de-duplicate
   * on (runId, dispatchId), and the pre-run checkpoint is captured once.
   */
  private async deliverStartRun(
    cmd: typeof outboxCommands.$inferSelect,
    executor: NodeExecutor,
  ): Promise<void> {
    const payload = JSON.parse(cmd.payloadJson) as StartRunCommandPayload;
    const { runId, dispatchId } = payload;
    const run = this.db.select().from(runs).where(eq(runs.id, runId)).get();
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
    const task = this.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!task) {
      throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
    }
    const leaseRow = this.db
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
    const settings = this.getSettings();
    const effectiveAgentId = run.agentId;
    const effectiveModel = run.model;
    const alias = run.alias;
    const agentCfg = this.getAgentConfigRow(nodeId, effectiveAgentId);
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
    };
    const boundAttachments = this.db
      .select()
      .from(attachments)
      .where(eq(attachments.runId, runId))
      .orderBy(asc(attachments.createdAt))
      .all()
      .map((row) => ({ record: this.mapAttachmentRow(row), storageRelPath: row.storageRelPath }));

    await executor.ensureTaskWorkspace({
      taskId,
      specMd: task.specMd,
      portSlot: {
        slotId: lease.slotId,
        portBase: lease.portBase,
        portEnd: lease.portEnd,
      },
    });

    // Capture a non-polluting pre-turn Git snapshot for every top-level run so the user
    // can time-travel ("Edit from here") and restore multi-repo workspace state later.
    if (!input.parentRunId && !this.hasPreRunCheckpoint(runId)) {
      try {
        await this.captureTaskCheckpoint(taskId, runId, "pre_run");
      } catch (err) {
        this.logger.warn(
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
    const claimed = this.uow.run((tx) => {
      const fresh = this.db.select().from(runs).where(eq(runs.id, runId)).get();
      if (
        !fresh ||
        fresh.currentDispatchId !== dispatchId ||
        (fresh.status !== "queued" && fresh.status !== "starting")
      ) {
        return false;
      }
      const tokenPatch = { runTokenHash: hashRunToken(runToken) };
      if (fresh.status === "queued") {
        this.transitionRunInTx(fresh, "starting", tokenPatch);
      } else {
        this.db.update(runs).set(tokenPatch).where(eq(runs.id, runId)).run();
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
      ...(this.hubUrl ? { VAEL_HUB_URL: this.hubUrl } : {}),
    };

    const mcpServers: NodeMcpServerSpec[] = this.hubUrl
      ? [
          {
            name: "vael",
            command: process.execPath, // Absolute path required by ACP v2
            args: [this.mcpBinPath, "--hub-url", this.hubUrl, "--run-token", runToken],
            env: {},
          },
        ]
      : [];

    const hostEnv: Record<string, string> = {};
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
    // without bloating resumed cache, and always resolve explicit `$skill` references.
    const prefixBlocks: string[] = [];
    if (!resumeProviderSessionId) {
      if (effectiveReadOnly) {
        prefixBlocks.push(
          "[Vael Read-Only Mode] Non-mutating run: Vael hard-blocks mutating tool permissions. Inspect, analyze, and report findings without editing files, running mutating commands, or committing changes.",
        );
      }
      if (!input.parentRunId && settings.delegationPolicy !== "manual") {
        const caps = await this.listOrchestrationCapabilities();
        const guidance = this.buildOrchestratorGuidanceFromCaps(caps, {
          agentId: effectiveAgentId,
          model: effectiveModel,
        });
        if (guidance) {
          prefixBlocks.push(guidance);
        }
      }
    }

    const referencedSkillsBlock = await this.buildReferencedSkillsBlock(
      taskId,
      nodeId,
      input.cwdScope ?? ".",
      input.prompt,
    );
    if (referencedSkillsBlock) {
      prefixBlocks.push(referencedSkillsBlock);
    }

    const referencedTasksBlock = this.buildReferencedTasksBlock(taskId, input.prompt);
    if (referencedTasksBlock) {
      prefixBlocks.push(referencedTasksBlock);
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
          ? { hubLocalPath: this.resolveAttachmentStoragePath(storageRelPath) }
          : {}),
      }),
    );

    const runRequest = {
      taskId,
      runId,
      dispatchId,
      alias,
      agentId: effectiveAgentId,
      model: effectiveModel,
      cwdScope: input.cwdScope,
      prompt: effectivePrompt,
      ...(nodeAttachments.length > 0 ? { attachments: nodeAttachments } : {}),
      permissionMode: effectivePermissionMode,
      readOnly: effectiveReadOnly,
      providerOptions: effectiveProviderOptions,
      resumeProviderSessionId,
      forkFromSessionId: internalOptions?.forkFromSessionId ?? null,
      forkCursorId: internalOptions?.forkCursorId ?? null,
      forkFallbackContextMd: internalOptions?.forkFallbackContextMd ?? null,
      deltaContextMd,
      env,
      hostEnv,
      commandOverride,
      argsOverride,
      mcpServers,
    };

    this.runContexts.set(runId, {
      runId,
      taskId,
      dispatchId,
      nodeId,
      alias,
      agentId: effectiveAgentId,
      model: effectiveModel,
      transcript: new TranscriptAccumulator(),
      unackedDeltaCount: 0,
    });

    if (executor.startRun) {
      // Detached asynchronous execution on WS execution node (survives hub restarts)
      await executor.startRun(runRequest);
      if (!this.isDispatchCurrent(runId, dispatchId)) {
        // Cancelled while the node was accepting the run: stop the freshly started agent.
        await executor.cancelRun(runId).catch((err: unknown) => {
          this.logger.warn({ err, runId }, "Failed to stop run cancelled during dispatch");
        });
      }
    } else if (!this.activeRunPromises.has(runId)) {
      const execPromise = KeyedAsyncLock.detached(() =>
        this.driveInProcessRunExecution(executor, runRequest),
      );
      this.activeRunPromises.set(runId, execPromise);
      void execPromise.finally(() => {
        this.activeRunPromises.delete(runId);
        this.runDetached(() => this.maybeWakeWaitingParents(taskId));
      });
    }
  }

  /** Delivers an outbox `cancel_run` command: stops the agent process on its node. */
  private async deliverCancelRun(
    cmd: typeof outboxCommands.$inferSelect,
    executor: NodeExecutor,
  ): Promise<void> {
    const payload = JSON.parse(cmd.payloadJson) as CancelRunCommandPayload;
    await executor.cancelRun(payload.runId);
  }

  private buildTranscriptJson(ctx: RunIngestionContext, fallbackSummary?: string): string {
    return JSON.stringify(ctx.transcript.toTranscript(fallbackSummary));
  }

  private resolveRunWaiters(runId: string): void {
    const waiters = this.runWaiters.get(runId);
    if (!waiters) return;
    this.runWaiters.delete(runId);
    for (const resolve of waiters) {
      resolve();
    }
  }

  private getOrRehydrateRunContext(row: typeof runs.$inferSelect): RunIngestionContext {
    const existing = this.runContexts.get(row.id);
    if (existing && existing.dispatchId === row.currentDispatchId) {
      return existing;
    }

    const ctx: RunIngestionContext = {
      runId: row.id,
      taskId: row.taskId,
      dispatchId: row.currentDispatchId ?? "",
      nodeId: row.nodeId,
      alias: row.alias,
      agentId: row.agentId,
      model: row.model,
      transcript: new TranscriptAccumulator(),
      unackedDeltaCount: 0,
    };

    // Rehydrate partial transcript state from persisted events (survives hub restart mid-run)
    const pastEvents = this.db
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

    this.runContexts.set(row.id, ctx);
    return ctx;
  }

  private async failRunIfCurrent(runId: string, dispatchId: string, msg: string): Promise<void> {
    await this.runIngestLock.withLock(runId, async () => {
      if (!this.sqlite.open) return;
      const current = this.db.select().from(runs).where(eq(runs.id, runId)).get();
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
      this.uow.run((tx) => {
        this.settleFailedRunInTx(current, { message: msg, transcriptJson, now });
        tx.afterCommit(() => this.releaseRunResources(runId));
      });
      this.runDetached(() => this.maybeWakeWaitingParents(current.taskId));
    });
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

    await this.runIngestLock.withLock(runId, async () => {
      if (!this.sqlite.open) return;
      const terminalStatuses = new Set<string>(["completed", "failed", "cancelled"]);
      // Dispatch fencing + terminal-state monotonicity: ignore stale, cancelled, or post-terminal events
      const current = this.db.select().from(runs).where(eq(runs.id, runId)).get();
      if (
        !current ||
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
      const now = Date.now();

      if (ev.kind === "started") {
        this.uow.run(() => {
          const startedPatch = {
            providerSessionId: ev.providerSessionId,
            ...(nodeEventSeq !== undefined ? { lastNodeEventSeq: nodeEventSeq } : {}),
          };
          if (canTransitionRun(current.status, "running")) {
            this.transitionRunInTx(current, "running", startedPatch);
          } else {
            // Late/duplicate `started` for a run that already moved on: keep its status.
            this.db.update(runs).set(startedPatch).where(eq(runs.id, runId)).run();
          }

          if (ev.pgid) {
            this.db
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

          this.upsertProviderSessionInTx({
            taskId: current.taskId,
            nodeId: current.nodeId,
            alias: current.alias,
            agentId: current.agentId,
            model: current.model,
            providerSessionId: ev.providerSessionId,
            syncedUntilSeq: this.getLatestTaskEventSeq(current.taskId),
            now,
          });

          // Cache live ACP configOptions/models on configured providers
          if (ev.configOptions && ev.configOptions.length > 0) {
            const cfgRow = this.getAgentConfigRow(current.nodeId, current.agentId);
            if (cfgRow) {
              const discoveredModels: string[] = [];
              for (const opt of ev.configOptions) {
                if (opt.category === "model" || opt.id === "model") {
                  for (const ch of opt.options) {
                    if (!discoveredModels.includes(ch.value)) discoveredModels.push(ch.value);
                  }
                }
              }
              this.db
                .update(nodeAgentConfigs)
                .set({
                  discoveredOptionsJson: JSON.stringify(ev.configOptions),
                  discoveredModelsJson:
                    discoveredModels.length > 0
                      ? JSON.stringify(discoveredModels)
                      : cfgRow.discoveredModelsJson,
                  lastProbeStatus: "ready",
                  lastProbeError: null,
                  lastProbedAt: now,
                  updatedAt: now,
                })
                .where(
                  and(
                    eq(nodeAgentConfigs.nodeId, current.nodeId),
                    eq(nodeAgentConfigs.agentId, current.agentId),
                  ),
                )
                .run();
            }
          }
        });
        if (nodeEventSeq !== undefined) {
          ackPayload = { ackedSeq: nodeEventSeq, terminalAck: false };
        }
      } else if (ev.kind === "delta") {
        ctx.transcript.pushDelta(ev.channel === "thought" ? "thought" : "assistant", ev.text);
        this.uow.run(() => {
          if (nodeEventSeq !== undefined) {
            this.db
              .update(runs)
              .set({ lastNodeEventSeq: nodeEventSeq })
              .where(eq(runs.id, runId))
              .run();
          }
          this.insertEventInTx({
            taskId: current.taskId,
            runId,
            nodeId: current.nodeId,
            type: "run.delta",
            payload: { channel: ev.channel, text: ev.text },
            now,
          });
        });
        if (nodeEventSeq !== undefined) {
          ctx.unackedDeltaCount += 1;
          if (ctx.unackedDeltaCount >= 10) {
            ctx.unackedDeltaCount = 0;
            ackPayload = { ackedSeq: nodeEventSeq, terminalAck: false };
          }
        }
      } else if (ev.kind === "tool_use" || ev.kind === "tool_result") {
        if (ev.kind === "tool_use") {
          ctx.transcript.pushToolUse(ev.toolCallId, ev.name, ev.input);
        } else {
          ctx.transcript.pushToolResult(ev.toolCallId, ev.status, ev.output);
        }
        this.uow.run(() => {
          if (nodeEventSeq !== undefined) {
            this.db
              .update(runs)
              .set({ lastNodeEventSeq: nodeEventSeq })
              .where(eq(runs.id, runId))
              .run();
          }
          this.insertEventInTx({
            taskId: current.taskId,
            runId,
            nodeId: current.nodeId,
            type: ev.kind === "tool_use" ? "run.tool_use" : "run.tool_result",
            payload: ev,
            now,
          });
        });
        if (nodeEventSeq !== undefined) {
          ctx.unackedDeltaCount = 0;
          ackPayload = { ackedSeq: nodeEventSeq, terminalAck: false };
        }
      } else if (ev.kind === "usage") {
        this.db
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
          this.db
            .update(runs)
            .set({
              providerCursorBefore: ev.cursorId,
              ...(nodeEventSeq !== undefined ? { lastNodeEventSeq: nodeEventSeq } : {}),
            })
            .where(and(eq(runs.id, runId), isNull(runs.providerCursorBefore)))
            .run();
        } else if (nodeEventSeq !== undefined) {
          this.db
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
        const transcriptJson = this.buildTranscriptJson(ctx, summary);
        this.uow.run((tx) => {
          const fresh = this.db.select().from(runs).where(eq(runs.id, runId)).get();
          if (
            !fresh ||
            fresh.currentDispatchId !== dispatchId ||
            terminalStatuses.has(fresh.status)
          ) {
            return;
          }
          tx.afterCommit(() => this.releaseRunResources(runId));

          const hasPendingDecision = Boolean(
            this.db
              .select({ id: decisions.id })
              .from(decisions)
              .where(and(eq(decisions.runId, runId), eq(decisions.status, "pending")))
              .get(),
          );
          const hasPendingChildWait = parseJsonArray(fresh.waitingForRunIdsJson).length > 0;

          // Transition to waiting_decision / waiting_children only once the ACP turn has actually exited
          const nextStatus: RunStatus =
            ev.stopReason === "cancelled"
              ? "cancelled"
              : hasPendingDecision
                ? "waiting_decision"
                : hasPendingChildWait
                  ? "waiting_children"
                  : "completed";

          const isSuspended =
            nextStatus === "waiting_decision" || nextStatus === "waiting_children";
          this.transitionRunInTx(fresh, nextStatus, {
            ...(isSuspended
              ? { runTokenHash: null, endedAt: null }
              : terminalRunPatch(nextStatus === "cancelled" ? "cancelled" : "completed", now)),
            summary: summary || fresh.summary,
            transcriptJson,
            providerSessionId: ev.providerSessionId ?? fresh.providerSessionId,
            ...(nodeEventSeq !== undefined ? { lastNodeEventSeq: nodeEventSeq } : {}),
          });

          this.insertEventInTx({
            taskId: current.taskId,
            runId,
            nodeId: current.nodeId,
            type:
              nextStatus === "waiting_decision" || nextStatus === "waiting_children"
                ? "run.suspended"
                : "run.completed",
            payload: {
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

          const finalSessionId = ev.providerSessionId ?? fresh.providerSessionId;
          if (finalSessionId) {
            this.upsertProviderSessionInTx({
              taskId: current.taskId,
              nodeId: current.nodeId,
              alias: current.alias,
              agentId: current.agentId,
              model: current.model,
              providerSessionId: finalSessionId,
              syncedUntilSeq: this.getLatestTaskEventSeq(current.taskId),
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
        this.uow.run((tx) => {
          const fresh = this.db.select().from(runs).where(eq(runs.id, runId)).get();
          if (
            !fresh ||
            fresh.currentDispatchId !== dispatchId ||
            terminalStatuses.has(fresh.status)
          ) {
            return;
          }
          tx.afterCommit(() => this.releaseRunResources(runId));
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
    });

    if (ackPayload) {
      const ack = ackPayload as { ackedSeq: number; terminalAck: boolean };
      const executor = this.executors.get(nodeId);
      if (executor?.ackRunEvents) {
        void executor
          .ackRunEvents({
            runId,
            dispatchId,
            ackedSeq: ack.ackedSeq,
            terminalAck: ack.terminalAck,
          })
          .catch(() => {
            // Node may have disconnected transiently; will re-sync on next register
          });
      }
    }

    const taskToWake: string | null = wakeTaskId;
    if (taskToWake) {
      this.runDetached(() => this.maybeWakeWaitingParents(taskToWake));
    }
  }

  handleNodePermissionRequest(
    _nodeId: string,
    runId: string,
    dispatchId: string,
    req: PendingPermissionRequest,
  ): void {
    if (!this.sqlite.open) return;
    const current = this.db.select().from(runs).where(eq(runs.id, runId)).get();
    if (!current || (dispatchId && current.currentDispatchId !== dispatchId)) {
      return;
    }
    this.pendingPermissions.set(req.requestId, req);
    this.emitTransient("vael.permissionRequest", req);
    this.dispatchPushAsync({
      title: "Vael — Permission requested",
      body: req.toolTitle || req.toolKind || "An agent requested approval to run an action.",
      taskId: req.taskId,
      tag: `vael-perm-${req.taskId}`,
    });
  }

  /**
   * Called after an external WS node connects/reconnects and reports its managed runs.
   * Reattaches live or finished-unacked runs seamlessly, and marks runs absent from the
   * node as interrupted (optionally auto-resuming via providerSessionId).
   */
  async reattachRunsForNode(
    nodeId: string,
    reportedRuns: NodeManagedRunSummary[],
    options?: { draining?: boolean },
  ): Promise<void> {
    const executor = this.executors.get(nodeId);
    if (!executor) return;

    const reportedMap = new Map<string, NodeManagedRunSummary>();
    for (const r of reportedRuns) {
      reportedMap.set(r.runId, r);
    }

    // Runs the node never accepted (start still queued in the outbox) are delivered by the outbox
    // after reconnect; they must not be mistaken for runs lost by a node restart.
    const undelivered = this.runIdsWithUndeliveredStart();
    const dbActiveRuns = this.db
      .select()
      .from(runs)
      .where(and(eq(runs.nodeId, nodeId), inArray(runs.status, [...LIVE_RUN_STATUSES])))
      .all()
      .filter((r) => !undelivered.has(r.id) || reportedMap.has(r.id));

    const interruptedRunIds: string[] = [];

    for (const dbRun of dbActiveRuns) {
      const reported = reportedMap.get(dbRun.id);
      if (reported && dbRun.currentDispatchId && reported.dispatchId === dbRun.currentDispatchId) {
        if (!executor.reattachRun) continue;
        try {
          const res = await executor.reattachRun({
            runId: dbRun.id,
            dispatchId: dbRun.currentDispatchId,
            afterEventSeq: dbRun.lastNodeEventSeq,
          });
          if (!res.found) {
            this.markRunInterrupted(
              dbRun.id,
              "node_restarted",
              "Interrupted by execution node restart — click Resume to continue.",
            );
            interruptedRunIds.push(dbRun.id);
            continue;
          }

          // Rehydrate run context before replaying buffered events
          this.getOrRehydrateRunContext(dbRun);

          for (const buffered of res.events) {
            await this.handleNodeRunEvent(
              nodeId,
              dbRun.id,
              dbRun.currentDispatchId,
              buffered.event,
              buffered.seq,
            );
          }

          for (const perm of res.pendingPermissions) {
            this.handleNodePermissionRequest(nodeId, dbRun.id, dbRun.currentDispatchId, perm);
          }

          // Ensure final ACK for finished runs or latest seq
          if (executor.ackRunEvents && res.latestEventSeq > 0) {
            const refreshed = this.db.select().from(runs).where(eq(runs.id, dbRun.id)).get();
            const isTerminal =
              res.status === "finished" || (refreshed && !isLiveRunStatus(refreshed.status));
            await executor
              .ackRunEvents({
                runId: dbRun.id,
                dispatchId: dbRun.currentDispatchId,
                ackedSeq: res.latestEventSeq,
                terminalAck: Boolean(isTerminal),
              })
              .catch(() => {});
          }
        } catch (err) {
          this.logger.warn(
            { err, nodeId, runId: dbRun.id },
            "Failed to reattach run after node reconnect",
          );
        }
      } else {
        // Node reconnected without this run in memory -> node process itself restarted
        this.markRunInterrupted(
          dbRun.id,
          "node_restarted",
          "Interrupted by execution node restart — click Resume to continue.",
        );
        interruptedRunIds.push(dbRun.id);
      }
    }

    // ACK any finished un-acked runs on the node that are already terminal in DB
    if (executor.ackRunEvents) {
      for (const reported of reportedRuns) {
        if (reported.status !== "finished") continue;
        const dbRun = this.db.select().from(runs).where(eq(runs.id, reported.runId)).get();
        if (!dbRun || !isLiveRunStatus(dbRun.status)) {
          await executor
            .ackRunEvents({
              runId: reported.runId,
              dispatchId: reported.dispatchId,
              ackedSeq: reported.latestEventSeq,
              terminalAck: true,
            })
            .catch(() => {});
        }
      }
    }

    // Optional T3-style auto-resume of interrupted runs when setting is enabled
    if (
      !options?.draining &&
      interruptedRunIds.length > 0 &&
      this.getSettings().autoResumeInterruptedRuns
    ) {
      for (const runId of interruptedRunIds) {
        this.runDetached(() => this.maybeAutoResumeInterruptedRun(runId));
      }
    }
  }

  private async maybeAutoResumeInterruptedRun(runId: string): Promise<void> {
    if (this.autoResumedRunIds.has(runId)) return;
    this.autoResumedRunIds.add(runId);
    const row = this.db.select().from(runs).where(eq(runs.id, runId)).get();
    if (!row?.interruptedReason) return;
    // Avoid infinite auto-resume loops: do not auto-resume a run that was itself already an auto-retry of an interrupted run
    if (row.retriedFromRunId) {
      const prev = this.db.select().from(runs).where(eq(runs.id, row.retriedFromRunId)).get();
      if (prev?.interruptedReason) {
        this.logger.warn(
          { runId, prevRunId: prev.id },
          "Skipping auto-resume to prevent retry loop on repeatedly interrupted run",
        );
        return;
      }
    }
    try {
      this.logger.info({ runId, taskId: row.taskId }, "Auto-resuming interrupted run");
      await this.retryRun(runId);
    } catch (err) {
      this.logger.warn({ err, runId }, "Auto-resume of interrupted run failed");
    }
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
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.failRunIfCurrent(params.runId, params.dispatchId, msg);
    } finally {
      this.clearPendingPermissionsForRun(params.runId);
      this.revokeTokensForRun(params.runId);
      this.runContexts.delete(params.runId);
      this.resolveRunWaiters(params.runId);
    }
  }

  private upsertProviderSessionInTx(input: {
    taskId: string;
    nodeId: string;
    alias: string;
    agentId: string;
    model: string;
    providerSessionId: string;
    syncedUntilSeq: number;
    now: number;
  }): void {
    const existing = this.db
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
      this.db
        .update(providerSessions)
        .set({
          providerSessionId: input.providerSessionId,
          syncedUntilSeq: input.syncedUntilSeq,
          lastActiveAt: input.now,
        })
        .where(eq(providerSessions.id, existing.id))
        .run();
    } else {
      this.db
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
    const current = this.db.select().from(runs).where(eq(runs.id, runId)).get();
    if (!current) {
      throw new VaelError("NOT_FOUND", `Run '${runId}' not found`);
    }
    if (!isLiveRunStatus(current.status)) {
      const attMap = this.getAttachmentsByRunIds([current.id]);
      return this.mapRunRow(current, true, attMap.get(current.id) ?? []);
    }
    await new Promise<void>((resolve) => {
      const list = this.runWaiters.get(runId) ?? [];
      list.push(resolve);
      this.runWaiters.set(runId, list);
    });
    return this.getRun(runId);
  }

  getRun(runId: string): RunRecord {
    const row = this.db.select().from(runs).where(eq(runs.id, runId)).get();
    if (!row) {
      throw new VaelError("NOT_FOUND", `Run '${runId}' not found`);
    }
    const attMap = this.getAttachmentsByRunIds([row.id]);
    return this.mapRunRow(row, true, attMap.get(row.id) ?? []);
  }

  listRuns(taskId: string): RunRecord[] {
    const rows = this.db
      .select()
      .from(runs)
      .where(and(eq(runs.taskId, taskId), isNull(runs.supersededByRewindId)))
      .orderBy(asc(runs.createdAt), asc(runs.id))
      .all();
    const attMap = this.getAttachmentsByRunIds(rows.map((r) => r.id));
    return rows.map((r) => this.mapRunRow(r, true, attMap.get(r.id) ?? []));
  }

  listRunsPage(
    taskId: string,
    options: { beforeRunId?: string; upToRunId?: string; limit?: number },
  ): { runs: RunRecord[]; hasMore: boolean; totalRuns: number } {
    const task = this.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!task) {
      throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
    }
    const allRows = this.db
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
    const sliceAttMap = this.getAttachmentsByRunIds(sliceRows.map((r) => r.id));
    const slice = sliceRows.map((r) => this.mapRunRow(r, true, sliceAttMap.get(r.id) ?? []));
    return {
      runs: slice,
      hasMore: startIdx > 0,
      totalRuns,
    };
  }

  async cancelRun(runId: string): Promise<RunRecord> {
    const initial = this.db.select().from(runs).where(eq(runs.id, runId)).get();
    if (!initial) {
      throw new VaelError("NOT_FOUND", `Run '${runId}' not found`);
    }

    const cancelled = await this.withTaskLock(initial.taskId, async () => {
      const run = this.db.select().from(runs).where(eq(runs.id, runId)).get();
      // Terminal runs are immutable: cancelling an already settled run is a no-op.
      if (!run || isTerminalRunStatus(run.status)) return null;

      const now = Date.now();
      const existingCtx =
        this.runContexts.get(runId) ??
        (!run.transcriptJson && (run.status === "running" || run.status === "starting")
          ? this.getOrRehydrateRunContext(run)
          : null);
      const transcriptJson = existingCtx
        ? this.buildTranscriptJson(existingCtx)
        : run.transcriptJson;
      this.uow.run((tx) => {
        this.transitionRunInTx(run, "cancelled", {
          ...terminalRunPatch("cancelled", now),
          transcriptJson,
        });
        this.insertEventInTx({
          taskId: run.taskId,
          runId,
          nodeId: run.nodeId,
          type: "run.cancelled",
          payload: { runId },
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
        tx.afterCommit(() => this.releaseRunResources(runId));
      });
      return run;
    });

    if (cancelled) {
      // Wait (outside the task lock) for the first delivery attempt so callers such as rewind can
      // rely on the agent process being stopped when the node is reachable.
      await this.flushNodeOutbox(cancelled.nodeId);
      this.runDetached(() => this.maybeWakeWaitingParents(cancelled.taskId));
    }
    return this.getRun(runId);
  }

  async retryRun(runId: string): Promise<RunRecord> {
    const original = this.db.select().from(runs).where(eq(runs.id, runId)).get();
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
    const originalAttachments = this.getAttachmentsByRunIds([original.id]).get(original.id) ?? [];
    return this.startRun(original.taskId, {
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
    });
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

  private listActiveTaskRewinds(taskId: string): TaskRewindRecord[] {
    return this.db
      .select()
      .from(taskRewinds)
      .where(and(eq(taskRewinds.taskId, taskId), isNull(taskRewinds.undoneAt)))
      .orderBy(asc(taskRewinds.createdAt))
      .all()
      .map((r) => this.mapTaskRewindRow(r));
  }

  private async captureTaskCheckpoint(
    taskId: string,
    runId: string | null,
    kind: RunCheckpointKind,
  ): Promise<RunCheckpointRecord> {
    const checkpointId = createPrefixedId("ckpt");
    const mounted = this.db
      .select()
      .from(taskRepos)
      .where(and(eq(taskRepos.taskId, taskId), eq(taskRepos.status, "mounted")))
      .all();

    const byNode = new Map<string, NodeCheckpointMountSpec[]>();
    for (const m of mounted) {
      const list = byNode.get(m.nodeId) ?? [];
      list.push({
        mountId: m.id,
        mountSlug: m.mountSlug,
        nodeId: m.nodeId,
        worktreePath: m.worktreePath,
        mountKind: (m.mountKind as RepoMountKind) || "worktree",
        branchName: m.branchName,
      });
      byNode.set(m.nodeId, list);
    }

    const snapshots: RunCheckpointRepoSnapshot[] = [];
    for (const [nodeId, mounts] of byNode.entries()) {
      const exec = this.executors.get(nodeId);
      if (exec?.captureCheckpoint) {
        const res = await exec.captureCheckpoint({ taskId, checkpointId, mounts });
        snapshots.push(...res.repos);
      } else {
        for (const m of mounts) {
          snapshots.push({
            mountId: m.mountId,
            mountSlug: m.mountSlug,
            nodeId: m.nodeId,
            worktreePath: m.worktreePath,
            mountKind: m.mountKind,
            branchName: m.branchName,
            headSha: null,
            treeSha: null,
            snapshotCommitSha: null,
            refName: null,
            skippedReason: exec ? "unsupported_node" : "node_offline",
          });
        }
      }
    }

    const now = Date.now();
    this.db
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

    return {
      id: checkpointId,
      taskId,
      runId,
      kind,
      repos: snapshots,
      createdAt: now,
    };
  }

  private async restoreCheckpointRecord(checkpoint: RunCheckpointRecord): Promise<void> {
    const byNode = new Map<string, RunCheckpointRepoSnapshot[]>();
    for (const snap of checkpoint.repos) {
      const list = byNode.get(snap.nodeId) ?? [];
      list.push(snap);
      byNode.set(snap.nodeId, list);
    }

    for (const [nodeId, snapshots] of byNode.entries()) {
      const exec = this.executors.get(nodeId);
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
      await exec.restoreCheckpoint({ taskId: checkpoint.taskId, snapshots });
    }
  }

  private findPreRunCheckpointForRun(runRow: typeof runs.$inferSelect): RunCheckpointRecord | null {
    const direct = this.db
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
      const ckpt = this.db
        .select()
        .from(runCheckpoints)
        .where(and(eq(runCheckpoints.runId, currId), eq(runCheckpoints.kind, "pre_run")))
        .orderBy(desc(runCheckpoints.createdAt))
        .get();
      if (ckpt) return this.mapCheckpointRow(ckpt);
      const parent = this.db.select().from(runs).where(eq(runs.id, currId)).get();
      currId = parent?.retriedFromRunId ?? null;
    }
    return null;
  }

  private buildPriorConversationContextMd(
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

    const activeMounts = this.db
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

  private async inspectCheckpointRecordDiff(
    taskId: string,
    checkpoint: RunCheckpointRecord,
  ): Promise<{ repos: RewindRepoPreview[]; warnings: string[]; hasCodeChanges: boolean }> {
    const warnings: string[] = [];
    const repoPreviews: RewindRepoPreview[] = [];

    const mountedNow = this.db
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
      const exec = this.executors.get(nodeId);
      if (exec?.inspectCheckpointDiff) {
        const diffRes = await exec.inspectCheckpointDiff({ taskId, snapshots });
        repoPreviews.push(...diffRes.repos);
      } else {
        for (const snap of snapshots) {
          repoPreviews.push({
            mountSlug: snap.mountSlug,
            nodeId: snap.nodeId,
            mountKind: snap.mountKind,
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
      if (!snapSlugs.has(m.mountSlug)) {
        repoPreviews.push({
          mountSlug: m.mountSlug,
          nodeId: m.nodeId,
          mountKind: (m.mountKind as RepoMountKind) || "worktree",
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
    const task = this.db.select().from(tasks).where(eq(tasks.id, row.taskId)).get();
    if (!task || task.status === "completed" || task.status === "killed") {
      return { canUndo: false, reason: "Cannot undo a rewind on a closed task." };
    }

    const activeRewinds = this.db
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

    const activeTopLevelRuns = this.db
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
    const target = this.db.select().from(runs).where(eq(runs.id, runId)).get();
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

    const activeRuns = this.db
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

    const mountedNow = this.db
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

    const existingSession = this.db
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

    const sessionMode: TaskRewindSessionMode =
      target.providerCursorBefore && existingSession ? "acp_fork" : "context_replay";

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
    const row = this.db.select().from(taskRewinds).where(eq(taskRewinds.id, rewindId)).get();
    if (!row) {
      throw new VaelError("NOT_FOUND", `Rewind '${rewindId}' not found`);
    }

    const { canUndo, reason } = this.evaluateRewindUndoEligibility(row);
    let repos: RewindRepoPreview[] = [];
    let warnings: string[] = [];
    let hasCodeChanges = false;

    if (canUndo && row.safetyCheckpointId) {
      const safetyRow = this.db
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
    const initialTarget = this.db.select().from(runs).where(eq(runs.id, runId)).get();
    if (!initialTarget) {
      throw new VaelError("NOT_FOUND", `Run '${runId}' not found`);
    }

    return this.withTaskLock(initialTarget.taskId, async () => {
      const target = this.db.select().from(runs).where(eq(runs.id, runId)).get();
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

      const task = this.db.select().from(tasks).where(eq(tasks.id, target.taskId)).get();
      if (!task) {
        throw new VaelError("NOT_FOUND", `Task '${target.taskId}' not found`);
      }
      if (task.status === "completed" || task.status === "killed") {
        throw new VaelError("CONFLICT", `Cannot rewind closed task '${task.id}'`);
      }

      // 1. Cancel any currently executing runs in this task before mutating workspace/state
      const liveRuns = this.db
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
        await this.cancelRun(live.id);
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

      const activeRuns = this.db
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
        ? this.db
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
      const sessionMode: TaskRewindSessionMode = canAcpFork ? "acp_fork" : "context_replay";
      const priorContextMd = this.buildPriorConversationContextMd(task.id, priorRuns);

      const prevSessions = this.db
        .select()
        .from(providerSessions)
        .where(eq(providerSessions.taskId, task.id))
        .all();

      const rewindId = createPrefixedId("rw");
      const now = Date.now();

      this.uow.run(() => {
        if (supersededRunIds.length > 0) {
          this.db
            .update(runs)
            .set({
              supersededByRewindId: rewindId,
              waitingForRunIdsJson: "[]",
            })
            .where(inArray(runs.id, supersededRunIds))
            .run();

          this.db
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

        // Clear stale post-rewind provider sessions for this alias when not forking directly
        if (!canAcpFork) {
          this.db
            .delete(providerSessions)
            .where(
              and(eq(providerSessions.taskId, task.id), eq(providerSessions.alias, target.alias)),
            )
            .run();
        }

        this.db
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

        this.insertEventInTx({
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
      });

      const replacementRun = await this.startRun(
        task.id,
        {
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
          permissionMode: effectivePermissionMode,
          providerOptions: effectiveProviderOptions,
          reuseSession: false,
        },
        canAcpFork && existingSession && target.providerCursorBefore
          ? {
              forkFromSessionId: existingSession.providerSessionId,
              forkCursorId: target.providerCursorBefore,
              forkFallbackContextMd: priorContextMd,
            }
          : {
              initialDeltaContextMd: priorContextMd,
            },
      );

      this.db
        .update(taskRewinds)
        .set({ replacementRunId: replacementRun.id })
        .where(eq(taskRewinds.id, rewindId))
        .run();

      const updatedRewind = this.db
        .select()
        .from(taskRewinds)
        .where(eq(taskRewinds.id, rewindId))
        .get();

      return {
        rewind: updatedRewind
          ? this.mapTaskRewindRow(updatedRewind)
          : {
              id: rewindId,
              taskId: task.id,
              targetRunId: target.id,
              replacementRunId: replacementRun.id,
              restoredCheckpointId: codeRestored && targetCheckpoint ? targetCheckpoint.id : null,
              safetyCheckpointId: safetyCheckpoint.id,
              codeRestored,
              sessionMode,
              supersededCount: supersededRunIds.length,
              undoneAt: null,
              createdAt: now,
            },
        run: replacementRun,
      };
    });
  }

  async undoRewind(rewindId: string): Promise<{ rewind: TaskRewindRecord; task: TaskDetail }> {
    const initial = this.db.select().from(taskRewinds).where(eq(taskRewinds.id, rewindId)).get();
    if (!initial) {
      throw new VaelError("NOT_FOUND", `Rewind '${rewindId}' not found`);
    }

    return this.withTaskLock(initial.taskId, async () => {
      const row = this.db.select().from(taskRewinds).where(eq(taskRewinds.id, rewindId)).get();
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
      const liveRuns = this.db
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
        await this.cancelRun(live.id);
      }

      // Restore the pre-rewind safety checkpoint if code was rolled back OR the replacement run
      // modified workspace files, ensuring code and conversation never diverge.
      let restoredCodeOnUndo = false;
      if (row.safetyCheckpointId) {
        const safetyRow = this.db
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

      this.uow.run(() => {
        // Archive runs created by or after this rewind
        const postRewindRuns = this.db
          .select()
          .from(runs)
          .where(and(eq(runs.taskId, row.taskId), isNull(runs.supersededByRewindId)))
          .all()
          .filter((r) => r.id === row.replacementRunId || r.createdAt >= row.createdAt);

        if (postRewindRuns.length > 0) {
          this.db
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
        this.db
          .update(runs)
          .set({ supersededByRewindId: null })
          .where(and(eq(runs.taskId, row.taskId), eq(runs.supersededByRewindId, rewindId)))
          .run();

        // Restore saved provider_sessions so continuing resumes the original session seamlessly
        if (savedSessions.length > 0) {
          this.db.delete(providerSessions).where(eq(providerSessions.taskId, row.taskId)).run();
          for (const s of savedSessions) {
            this.db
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
                lastActiveAt: s.lastActiveAt,
              })
              .run();
          }
        }

        this.db
          .update(taskRewinds)
          .set({ undoneAt: now })
          .where(eq(taskRewinds.id, rewindId))
          .run();

        this.insertEventInTx({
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

      const updated = this.db.select().from(taskRewinds).where(eq(taskRewinds.id, rewindId)).get();
      return {
        rewind: updated
          ? this.mapTaskRewindRow(updated)
          : this.mapTaskRewindRow({ ...row, undoneAt: now }),
        task: this.getTask(row.taskId),
      };
    });
  }

  // --- Async Suspend & Reactive Wakeup for Delegated Child Runs ---

  waitForRuns(
    taskId: string,
    parentRunId: string,
    input: WaitRunsInput,
  ): {
    status: "waiting" | "already_settled";
    runIds: string[];
    runs: Array<{
      id: string;
      alias: string;
      profileId: string | null;
      status: RunStatus;
      summary: string | null;
      errorMessage: string | null;
    }>;
    instruction: string;
  } {
    const uniqueRunIds = [...new Set(input.runIds)];
    if (uniqueRunIds.includes(parentRunId)) {
      throw new VaelError("VALIDATION_ERROR", "A run cannot wait on itself");
    }

    const parent = this.db.select().from(runs).where(eq(runs.id, parentRunId)).get();
    if (!parent || parent.taskId !== taskId) {
      throw new VaelError("NOT_FOUND", `Parent run '${parentRunId}' not found in task '${taskId}'`);
    }

    const targets = this.db
      .select()
      .from(runs)
      .where(and(eq(runs.taskId, taskId), inArray(runs.id, uniqueRunIds)))
      .all();

    if (targets.length !== uniqueRunIds.length) {
      const found = new Set(targets.map((r) => r.id));
      const missing = uniqueRunIds.filter((id) => !found.has(id));
      throw new VaelError(
        "NOT_FOUND",
        `Unknown run ID(s) in task '${taskId}': ${missing.join(", ")}`,
      );
    }

    const terminal = new Set<string>(["completed", "failed", "cancelled"]);
    const summaries = targets.map((r) => ({
      id: r.id,
      alias: r.alias,
      profileId: r.profileId ?? null,
      status: r.status as RunStatus,
      summary: r.summary,
      errorMessage: r.errorMessage,
    }));

    if (targets.every((r) => terminal.has(r.status))) {
      return {
        status: "already_settled",
        runIds: uniqueRunIds,
        runs: summaries,
        instruction: "All requested child runs have already settled. You may continue immediately.",
      };
    }

    const now = Date.now();
    this.uow.run(() => {
      // Record the wait intent without mutating status out of "running".
      // The run transitions to "waiting_children" only once its ACP turn truly exits ("finished").
      this.db
        .update(runs)
        .set({
          waitingForRunIdsJson: JSON.stringify(uniqueRunIds),
          resumeNote: input.note?.trim() || null,
        })
        .where(eq(runs.id, parentRunId))
        .run();

      this.insertEventInTx({
        taskId,
        runId: parentRunId,
        nodeId: parent.nodeId,
        type: "run.waiting_children",
        payload: {
          runId: parentRunId,
          waitingForRunIds: uniqueRunIds,
          note: input.note?.trim() || null,
        },
        now,
      });
    });

    return {
      status: "waiting",
      runIds: uniqueRunIds,
      runs: summaries,
      instruction:
        "Stop your turn cleanly now. Vael has recorded your wait set and will automatically resume your session with full results once your current turn exits and all delegated runs finish.",
    };
  }

  private async maybeWakeWaitingParents(taskId: string): Promise<void> {
    if (!this.sqlite.open) return;
    await this.withTaskLock(taskId, async () => {
      if (!this.sqlite.open) return;
      const task = this.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
      if (!task || task.status === "completed" || task.status === "killed") return;

      const waitingParents = this.db
        .select()
        .from(runs)
        .where(and(eq(runs.taskId, taskId), eq(runs.status, "waiting_children")))
        .all();

      const terminal = new Set<string>(["completed", "failed", "cancelled"]);

      for (const parent of waitingParents) {
        // Wait until the parent's own ACP turn has completely unwound
        if (this.activeRunPromises.has(parent.id)) continue;

        const waitIds = parseJsonArray(parent.waitingForRunIdsJson);
        if (waitIds.length === 0) continue;

        const children = this.db
          .select()
          .from(runs)
          .where(and(eq(runs.taskId, taskId), inArray(runs.id, waitIds)))
          .all();
        if (children.length < waitIds.length) continue;
        if (!children.every((c) => terminal.has(c.status))) continue;

        const now = Date.now();
        let claimed = false;

        this.uow.run(() => {
          const fresh = this.db.select().from(runs).where(eq(runs.id, parent.id)).get();
          if (
            fresh?.status !== "waiting_children" ||
            parseJsonArray(fresh.waitingForRunIdsJson).length === 0
          ) {
            return;
          }
          claimed = true;
          this.transitionRunInTx(
            fresh,
            "completed",
            terminalRunPatch("completed", fresh.endedAt ?? now),
          );

          this.insertEventInTx({
            taskId,
            runId: parent.id,
            nodeId: parent.nodeId,
            type: "run.children_settled",
            payload: {
              parentRunId: parent.id,
              settledRunIds: waitIds,
            },
            now,
          });
        });

        if (!claimed) continue;

        const resultLines = children.map((c) => {
          const label = c.profileId ? `${c.alias} [profile:${c.profileId}]` : c.alias;
          const detail =
            c.status === "failed"
              ? `ERROR: ${c.errorMessage ?? "unknown error"}`
              : (c.summary ?? "completed");
          return `- **${label}** (\`${c.id}\`, ${c.agentId}/${c.model}, cwd=\`${c.cwdScope}\`) → **${c.status}**:\n  ${detail}`;
        });

        const resumePrompt = [
          "All delegated child runs you were waiting on have settled:",
          "",
          ...resultLines,
          ...(parent.resumeNote ? ["", `Your continuation note: ${parent.resumeNote}`] : []),
          "",
          "Please synthesize these results and continue the task.",
        ].join("\n");

        try {
          await this.startRun(taskId, {
            parentRunId: parent.parentRunId ?? undefined,
            profileId: parent.profileId ?? undefined,
            nodeId: parent.nodeId,
            alias: parent.alias,
            role: parent.role as RunRole,
            triggerKind: "child_wakeup",
            agentId: parent.agentId,
            model: parent.model,
            cwdScope: parent.cwdScope,
            prompt: resumePrompt,
            permissionMode: (parent.permissionMode as PermissionMode) || "auto_edits",
            readOnly: parent.readOnly === 1,
            providerOptions: parseStringRecord(parent.providerOptionsJson),
            reuseSession: true,
          });
        } catch (err) {
          this.logger.warn(
            { err, taskId, parentRunId: parent.id },
            "Failed to automatically resume parent run after children settled",
          );
        }
      }
    });
  }

  // --- Async Suspend & Resume Decisions ---

  requestDecision(
    taskId: string,
    runId: string,
    input: RequestDecisionInput,
  ): { decision: DecisionRecord; status: "pending"; instruction: string } {
    const task = this.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!task) throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
    const run = this.db.select().from(runs).where(eq(runs.id, runId)).get();
    if (!run || run.taskId !== taskId) {
      throw new VaelError("NOT_FOUND", `Run '${runId}' not found in task '${taskId}'`);
    }

    const decisionId = createPrefixedId("dec");
    const now = Date.now();

    this.uow.run(() => {
      this.db
        .insert(decisions)
        .values({
          id: decisionId,
          taskId,
          runId,
          title: input.title,
          contextMd: input.contextMd,
          optionsJson: JSON.stringify(input.options),
          allowFreeform: input.allowFreeform ? 1 : 0,
          status: "pending",
          selectedOption: null,
          answerText: null,
          createdAt: now,
          answeredAt: null,
        })
        .run();

      // Leave runs.status as "running" while the turn is still executing; it will transition
      // cleanly to "waiting_decision" when the ACP turn emits "finished".
      this.transitionTaskInTx(taskId, "needs_decision", { updatedAt: now });

      this.insertEventInTx({
        taskId,
        runId,
        nodeId: run.nodeId,
        type: "decision.requested",
        payload: {
          decisionId,
          title: input.title,
          options: input.options,
        },
        now,
      });
    });

    return {
      decision: this.getDecision(decisionId),
      status: "pending",
      instruction:
        "Decision card submitted to the human Decision Inbox. End your current turn cleanly; Vael will automatically resume your session with the user's decision.",
    };
  }

  getDecision(decisionId: string): DecisionRecord {
    const row = this.db.select().from(decisions).where(eq(decisions.id, decisionId)).get();
    if (!row) throw new VaelError("NOT_FOUND", `Decision '${decisionId}' not found`);
    return this.mapDecisionRow(row);
  }

  listDecisions(taskId: string): DecisionRecord[] {
    const activeRunIds = new Set(
      this.db
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.taskId, taskId), isNull(runs.supersededByRewindId)))
        .all()
        .map((r) => r.id),
    );
    return this.db
      .select()
      .from(decisions)
      .where(eq(decisions.taskId, taskId))
      .orderBy(asc(decisions.createdAt))
      .all()
      .filter((r) => activeRunIds.has(r.runId))
      .map((r) => this.mapDecisionRow(r));
  }

  async respondDecision(
    decisionId: string,
    input: RespondDecisionInput,
  ): Promise<{ decision: DecisionRecord; resumedRun: RunRecord | null }> {
    const initialDecision = this.db
      .select({ taskId: decisions.taskId })
      .from(decisions)
      .where(eq(decisions.id, decisionId))
      .get();
    if (!initialDecision) {
      throw new VaelError("NOT_FOUND", `Decision '${decisionId}' not found`);
    }

    // Answer atomically under the task lock so concurrent answers cannot both resume the run.
    const { existing, originalRun } = await this.withTaskLock(initialDecision.taskId, async () => {
      const existing = this.db.select().from(decisions).where(eq(decisions.id, decisionId)).get();
      if (!existing) {
        throw new VaelError("NOT_FOUND", `Decision '${decisionId}' not found`);
      }
      if (existing.status !== "pending") {
        throw new VaelError("CONFLICT", `Decision '${decisionId}' is already '${existing.status}'`);
      }
      if (!input.selectedOption && !input.answerText) {
        throw new VaelError(
          "VALIDATION_ERROR",
          "Either selectedOption or answerText must be provided",
        );
      }

      const originalRun = this.db.select().from(runs).where(eq(runs.id, existing.runId)).get();
      const now = Date.now();

      this.uow.run(() => {
        this.db
          .update(decisions)
          .set({
            status: "answered",
            selectedOption: input.selectedOption ?? null,
            answerText: input.answerText ?? null,
            answeredAt: now,
          })
          .where(eq(decisions.id, decisionId))
          .run();

        const remainingPending = this.db
          .select()
          .from(decisions)
          .where(and(eq(decisions.taskId, existing.taskId), eq(decisions.status, "pending")))
          .all();

        const taskStatusRow = this.db
          .select({ status: tasks.status })
          .from(tasks)
          .where(eq(tasks.id, existing.taskId))
          .get();
        if (
          remainingPending.length === 0 &&
          taskStatusRow &&
          !isClosedTaskStatus(taskStatusRow.status)
        ) {
          this.transitionTaskInTx(existing.taskId, "active", { updatedAt: now });
        }

        if (originalRun && originalRun.status === "waiting_decision") {
          this.transitionRunInTx(originalRun, "completed", terminalRunPatch("completed", now));
        }

        this.insertEventInTx({
          taskId: existing.taskId,
          runId: existing.runId,
          nodeId: originalRun?.nodeId ?? null,
          type: "decision.answered",
          payload: {
            decisionId,
            title: existing.title,
            selectedOption: input.selectedOption ?? null,
            answerText: input.answerText ?? null,
          },
          now,
        });
      });

      return { existing, originalRun };
    });

    // If the original turn is still winding down (in-process or remote WS node), wait briefly
    // for graceful exit and cancel it if it stayed open so the resumed run never races it.
    if (originalRun && isLiveRunStatus(originalRun.status)) {
      await Promise.race([
        this.waitForRun(existing.runId).catch(() => undefined),
        new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
      ]);
      const latestOriginal = this.db.select().from(runs).where(eq(runs.id, existing.runId)).get();
      if (latestOriginal && isLiveRunStatus(latestOriginal.status)) {
        await this.cancelRun(existing.runId);
      }
    } else {
      const pendingPromise = this.activeRunPromises.get(existing.runId);
      if (pendingPromise) {
        await pendingPromise;
      }
    }

    let resumedRun: RunRecord | null = null;
    if (originalRun) {
      const answerLines = [
        `Human decision for "${existing.title}" (${decisionId}):`,
        input.selectedOption ? `- Selected option: ${input.selectedOption}` : null,
        input.answerText ? `- Additional guidance: ${input.answerText}` : null,
        "",
        "Please continue the task based on this decision.",
      ].filter((line): line is string => line !== null);

      resumedRun = await this.startRun(existing.taskId, {
        parentRunId: originalRun.parentRunId ?? undefined,
        nodeId: originalRun.nodeId,
        alias: originalRun.alias,
        role: originalRun.role as StartRunInput["role"],
        triggerKind: "decision_resume",
        agentId: originalRun.agentId,
        model: originalRun.model,
        cwdScope: originalRun.cwdScope,
        prompt: answerLines.join("\n"),
        permissionMode: (originalRun.permissionMode as PermissionMode) || "auto_edits",
        providerOptions: parseStringRecord(originalRun.providerOptionsJson),
        reuseSession: true,
      });
    }

    return {
      decision: this.getDecision(decisionId),
      resumedRun,
    };
  }

  // --- Evidence Artifacts & Ready-for-Review ---

  publishArtifact(
    taskId: string,
    input: PublishArtifactInput,
    refs: { runId?: string | null; nodeId?: string | null } = {},
  ): ArtifactRecord {
    const task = this.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!task) throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);

    const id = createPrefixedId("art");
    const now = Date.now();

    this.uow.run(() => {
      this.db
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
          createdAt: now,
        })
        .run();

      this.db.update(tasks).set({ updatedAt: now }).where(eq(tasks.id, taskId)).run();

      this.insertEventInTx({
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
        },
        now,
      });
    });

    const row = this.db.select().from(artifacts).where(eq(artifacts.id, id)).get();
    if (!row) {
      throw new VaelError("INTERNAL_ERROR", `Failed to load newly inserted artifact '${id}'`);
    }
    return this.mapArtifactRow(row);
  }

  listArtifacts(taskId: string): ArtifactRecord[] {
    return this.db
      .select()
      .from(artifacts)
      .where(eq(artifacts.taskId, taskId))
      .orderBy(asc(artifacts.createdAt))
      .all()
      .map((r) => this.mapArtifactRow(r));
  }

  markTaskReady(
    taskId: string,
    input: MarkTaskReadyInput,
    refs: { runId?: string | null; nodeId?: string | null } = {},
  ): TaskDetail {
    const task = this.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!task) throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
    if (task.status === "completed" || task.status === "killed") {
      throw new VaelError("CONFLICT", `Task '${taskId}' is already closed`);
    }

    const now = Date.now();

    this.uow.run(() => {
      this.transitionTaskInTx(taskId, "ready_for_review", {
        reviewSummaryMd: input.reviewSummaryMd,
        updatedAt: now,
      });

      this.db
        .insert(artifacts)
        .values({
          id: createPrefixedId("art"),
          taskId,
          runId: refs.runId ?? null,
          nodeId: refs.nodeId ?? null,
          kind: "brief",
          title: "Decision Brief",
          status: "info",
          pathOrUrl: null,
          metadataJson: JSON.stringify({ markdown: input.reviewSummaryMd }),
          createdAt: now,
        })
        .run();

      this.insertEventInTx({
        taskId,
        runId: refs.runId ?? null,
        nodeId: refs.nodeId ?? null,
        type: "task.ready_for_review",
        payload: {
          taskId,
          title: task.title,
          reviewSummaryMd: input.reviewSummaryMd,
        },
        now,
      });
    });

    return this.getTask(taskId);
  }

  // --- Close & Burn-After-Use GC ---

  async closeTask(taskId: string, input: CloseTaskInput): Promise<TaskDetail> {
    return this.withTaskLock(taskId, async () => {
      const task = this.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
      if (!task) {
        throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
      }
      if (task.status === "completed" || task.status === "killed") {
        return this.getTask(taskId);
      }

      // Guard against silently discarding uncommitted worktree edits when completing a task
      if (input.mode === "completed" && !input.force) {
        const statuses = await this.getTaskShipStatus(taskId);
        const dirtyMounts = statuses.filter((s) => s.dirtyFilesCount > 0);
        if (dirtyMounts.length > 0) {
          const summary = dirtyMounts
            .map((m) => `${m.mountSlug} (${m.dirtyFilesCount} uncommitted)`)
            .join(", ");
          throw new VaelError(
            "CONFLICT",
            `Cannot clean up completed task while worktrees have uncommitted changes: ${summary}. Commit/push in Diff Inspector first, or pass force=true to discard.`,
            { dirtyMounts },
          );
        }
      }

      // Cancel any in-flight runs first
      const liveRuns = this.db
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
      for (const r of liveRuns) {
        this.clearPendingPermissionsForRun(r.id);
        this.revokeTokensForRun(r.id);
        const exec = this.executors.get(r.nodeId);
        if (exec) {
          await exec.cancelRun(r.id);
        }
      }

      // Best-effort prune of hidden checkpoint refs before worktrees are removed
      const mountedForPrune = this.db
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
      for (const [nodeId, worktreePaths] of pruneByNode.entries()) {
        const execForPrune = this.executors.get(nodeId);
        if (execForPrune?.pruneTaskCheckpoints && worktreePaths.length > 0) {
          await execForPrune.pruneTaskCheckpoints({ taskId, worktreePaths }).catch(() => {});
        }
      }

      const now = Date.now();

      const cleanupNodeIds = this.uow.run((tx) => {
        tx.afterCommit(() => {
          for (const liveRun of liveRuns) {
            this.releaseRunResources(liveRun.id);
          }
        });
        this.transitionTaskInTx(taskId, input.mode, { closedAt: now, updatedAt: now });

        // Re-read inside the transaction: runs may have settled during the awaits above.
        for (const liveRun of liveRuns) {
          const fresh = this.db.select().from(runs).where(eq(runs.id, liveRun.id)).get();
          if (!fresh || isTerminalRunStatus(fresh.status)) continue;
          const existingCtx = this.runContexts.get(fresh.id);
          const transcriptJson = existingCtx
            ? this.buildTranscriptJson(existingCtx)
            : fresh.transcriptJson;
          this.transitionRunInTx(fresh, "cancelled", {
            ...terminalRunPatch("cancelled", now),
            transcriptJson,
          });
        }

        const mounts = this.db
          .select()
          .from(taskRepos)
          .where(and(eq(taskRepos.taskId, taskId), eq(taskRepos.status, "mounted")))
          .all();

        // Compounding memory: record co-change weights across repositories worked on together
        if (input.mode === "completed" && mounts.length >= 2) {
          this.recordCoChangeEdgesInTx(
            taskId,
            mounts.map((m) => m.repoId),
            now,
          );
        }
        const leases = this.db.select().from(portSlots).where(eq(portSlots.taskId, taskId)).all();
        const pgs = this.db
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
            .map((m) => ({
              repoId: m.repoId,
              mountKind: (m.mountKind as RepoMountKind) || "worktree",
              sourceGitDir: this.resolveSourceGitDir(nodeId, m.repoId),
              worktreePath: m.worktreePath,
              branchName: m.branchName,
            }));
          const nodePgids = pgs.filter((p) => p.nodeId === nodeId).map((p) => p.pgid);

          const payload: NodeCleanupTaskRequest = {
            taskId,
            mode: input.mode,
            deleteBranches: input.deleteBranches,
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

        this.insertEventInTx({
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

      // Flush under each node's outbox lock: a post-commit kick may already be delivering the
      // cleanup command, and callers expect cleanup to have been attempted when this returns.
      for (const nodeId of cleanupNodeIds) {
        await this.flushNodeOutbox(nodeId);
      }
      for (const executor of this.executors.values()) {
        try {
          await executor.closeTaskTerminals?.(taskId);
        } catch {
          // Non-fatal: task cleanup also reaps terminal processes
        }
      }
      for (const [sid, route] of this.terminalSessionRoutes.entries()) {
        if (route.taskId === taskId) {
          this.terminalSessionRoutes.delete(sid);
        }
      }
      return this.getTask(taskId);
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
    const nodeId = input.nodeId ?? this.localNodeId;
    const id = createPrefixedId("pg");
    const now = Date.now();
    this.db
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
    const row = this.db.select().from(processGroups).where(eq(processGroups.id, id)).get();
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

  verifyDispatchFence(runId: string, dispatchId: string): void {
    const run = this.db.select().from(runs).where(eq(runs.id, runId)).get();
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

  // --- Transactional Outbox Dispatcher ---

  listOutboxCommands(status?: string): OutboxCommandRecord[] {
    const rows = status
      ? this.db
          .select()
          .from(outboxCommands)
          .where(eq(outboxCommands.status, status))
          .orderBy(asc(outboxCommands.createdAt))
          .all()
      : this.db.select().from(outboxCommands).orderBy(asc(outboxCommands.createdAt)).all();
    return rows.map((r) => ({
      id: r.id,
      nodeId: r.nodeId,
      taskId: r.taskId,
      runId: r.runId,
      dispatchId: r.dispatchId,
      commandType: r.commandType as OutboxCommandRecord["commandType"],
      payload: parseJsonRecord(r.payloadJson),
      status: r.status as OutboxCommandRecord["status"],
      attempts: r.attempts,
      nextRetryAt: r.nextRetryAt,
      lastError: r.lastError,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    }));
  }

  /**
   * Delivers due outbox commands. Each node has its own delivery lock, so a slow or hung node never
   * blocks command delivery to other nodes; commands for the same node stay strictly ordered.
   */
  async flushOutbox(): Promise<number> {
    if (!this.sqlite.open) return 0;
    await this.expireOverdueRunStarts();
    const dueNodeIds = this.db
      .selectDistinct({ nodeId: outboxCommands.nodeId })
      .from(outboxCommands)
      .where(
        and(
          inArray(outboxCommands.status, ["pending", "failed"]),
          lte(outboxCommands.nextRetryAt, Date.now()),
        ),
      )
      .all()
      .map((r) => r.nodeId);
    const acked = await Promise.all(dueNodeIds.map((nodeId) => this.flushNodeOutbox(nodeId)));
    return acked.reduce((sum, n) => sum + n, 0);
  }

  /**
   * Commands left `in_flight` by a crashed or killed daemon would never be retried, because only
   * `pending`/`failed` commands are picked up. On startup no delivery can be in progress, so they are
   * safely re-queued (delivery is at-least-once; node commands are idempotent).
   */
  private recoverInFlightOutboxCommands(): number {
    const now = Date.now();
    const res = this.db
      .update(outboxCommands)
      .set({ status: "pending", nextRetryAt: now, updatedAt: now })
      .where(eq(outboxCommands.status, "in_flight"))
      .run();
    if (res.changes > 0) {
      this.logger.warn({ count: res.changes }, "Re-queued in-flight outbox commands after restart");
    }
    return res.changes;
  }

  /**
   * `start_run` commands that could not be delivered within the dispatch deadline (typically the
   * node went offline right after admission) fail their run instead of waiting forever.
   */
  private async expireOverdueRunStarts(): Promise<void> {
    const cutoff = Date.now() - RUN_DISPATCH_DEADLINE_MS;
    const overdue = this.db
      .select()
      .from(outboxCommands)
      .where(
        and(
          eq(outboxCommands.commandType, "start_run"),
          inArray(outboxCommands.status, ["pending", "failed"]),
          lte(outboxCommands.createdAt, cutoff),
        ),
      )
      .all();
    for (const cmd of overdue) {
      const reason = `Run could not be dispatched to node '${cmd.nodeId}' within ${Math.round(
        RUN_DISPATCH_DEADLINE_MS / 1000,
      )}s${cmd.lastError ? ` (last error: ${cmd.lastError})` : ""}`;
      await this.failRunCommand(cmd, reason, null);
    }
  }

  /** Marks a run command dead and fails its run (if that dispatch is still current). */
  private async failRunCommand(
    cmd: typeof outboxCommands.$inferSelect,
    message: string,
    error: unknown,
  ): Promise<void> {
    this.db
      .update(outboxCommands)
      .set({ status: "dead", lastError: message, updatedAt: Date.now() })
      .where(eq(outboxCommands.id, cmd.id))
      .run();
    if (cmd.commandType !== "start_run" || !cmd.runId || !cmd.dispatchId) return;
    if (error !== null) {
      this.recordDispatchError(cmd.runId, error);
    }
    await this.failRunIfCurrent(cmd.runId, cmd.dispatchId, `Run dispatch failed: ${message}`);
  }

  /** Run ids whose `start_run` has not been accepted by their node yet. */
  private runIdsWithUndeliveredStart(): Set<string> {
    return new Set(
      this.db
        .select({ runId: outboxCommands.runId })
        .from(outboxCommands)
        .where(
          and(
            eq(outboxCommands.commandType, "start_run"),
            inArray(outboxCommands.status, ["pending", "in_flight", "failed"]),
          ),
        )
        .all()
        .flatMap((r) => (r.runId ? [r.runId] : [])),
    );
  }

  private async flushNodeOutbox(nodeId: string): Promise<number> {
    return this.outboxLock.withLock(`node:${nodeId}`, async () => {
      if (!this.sqlite.open) return 0;
      const now = Date.now();
      // Re-query under the node lock so overlapping flushes never deliver a command twice.
      const pending = this.db
        .select()
        .from(outboxCommands)
        .where(
          and(
            eq(outboxCommands.nodeId, nodeId),
            inArray(outboxCommands.status, ["pending", "failed"]),
            lte(outboxCommands.nextRetryAt, now),
          ),
        )
        .orderBy(asc(outboxCommands.createdAt))
        .all();

      let ackedCount = 0;

      for (const cmd of pending) {
        if (!this.sqlite.open) break;
        const nodeRow = this.db.select().from(nodes).where(eq(nodes.id, cmd.nodeId)).get();
        const executor = this.executors.get(cmd.nodeId);
        if (!executor || !nodeRow || nodeRow.status !== "online") {
          continue;
        }

        this.db
          .update(outboxCommands)
          .set({ status: "in_flight", attempts: cmd.attempts + 1, updatedAt: Date.now() })
          .where(eq(outboxCommands.id, cmd.id))
          .run();

        try {
          await this.deliverOutboxCommand(cmd, executor);
          if (!this.sqlite.open) break;
          this.db
            .update(outboxCommands)
            .set({ status: "acked", lastError: null, updatedAt: Date.now() })
            .where(eq(outboxCommands.id, cmd.id))
            .run();
          ackedCount += 1;
        } catch (err) {
          if (!this.sqlite.open) break;
          await this.handleOutboxDeliveryFailure({ ...cmd, attempts: cmd.attempts + 1 }, err);
        }
      }

      return ackedCount;
    });
  }

  private async deliverOutboxCommand(
    cmd: typeof outboxCommands.$inferSelect,
    executor: NodeExecutor,
  ): Promise<void> {
    switch (cmd.commandType) {
      case "start_run":
        return this.deliverStartRun(cmd, executor);
      case "cancel_run":
        return this.deliverCancelRun(cmd, executor);
      case "cleanup_task":
        return this.deliverCleanupTask(cmd, executor);
      default:
        throw new VaelError(
          "VALIDATION_ERROR",
          `Unsupported outbox command type '${cmd.commandType}'`,
        );
    }
  }

  private async handleOutboxDeliveryFailure(
    cmd: typeof outboxCommands.$inferSelect,
    err: unknown,
  ): Promise<void> {
    const errMsg = err instanceof Error ? err.message : String(err);
    const transient = isTransientDeliveryError(err);
    const isRunCommand = cmd.commandType === "start_run" || cmd.commandType === "cancel_run";
    this.logger.warn(
      { err, commandId: cmd.id, commandType: cmd.commandType, nodeId: cmd.nodeId, transient },
      "Outbox command delivery failed",
    );

    if (
      cmd.commandType === "start_run" &&
      (!transient || isDispatchOverdue(cmd.createdAt, Date.now()))
    ) {
      await this.failRunCommand(cmd, errMsg, err);
      return;
    }
    if ((isRunCommand && !transient) || !SUPPORTED_OUTBOX_COMMAND_TYPES.has(cmd.commandType)) {
      this.db
        .update(outboxCommands)
        .set({ status: "dead", lastError: errMsg, updatedAt: Date.now() })
        .where(eq(outboxCommands.id, cmd.id))
        .run();
      return;
    }

    const backoffMs = isRunCommand
      ? runCommandRetryDelayMs(cmd.attempts)
      : Math.min(60_000, 1_000 * 2 ** Math.min(cmd.attempts, 6));
    this.db
      .update(outboxCommands)
      .set({
        status: !isRunCommand && cmd.attempts >= 10 ? "dead" : "failed",
        lastError: errMsg,
        nextRetryAt: Date.now() + backoffMs,
        updatedAt: Date.now(),
      })
      .where(eq(outboxCommands.id, cmd.id))
      .run();
  }

  /** Delivers an outbox `cleanup_task` command and records the cleanup atomically. */
  private async deliverCleanupTask(
    cmd: typeof outboxCommands.$inferSelect,
    executor: NodeExecutor,
  ): Promise<void> {
    const payload = JSON.parse(cmd.payloadJson) as NodeCleanupTaskRequest;
    const cleanupRes = await executor.cleanupTask(payload);
    const doneAt = Date.now();

    this.uow.run(() => {
      this.db
        .update(outboxCommands)
        .set({ status: "acked", lastError: null, updatedAt: doneAt })
        .where(eq(outboxCommands.id, cmd.id))
        .run();

      if (cmd.taskId) {
        this.db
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

        this.db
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

        this.db
          .update(portSlots)
          .set({ taskId: null, leasedAt: null })
          .where(and(eq(portSlots.nodeId, cmd.nodeId), eq(portSlots.taskId, cmd.taskId)))
          .run();
      }

      this.insertEventInTx({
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

  // --- Crash Recovery Reconciliation ---

  async reconcileNode(nodeId = this.localNodeId) {
    const executor = this.getOnlineExecutor(nodeId);

    const activeTasks = this.db
      .select({ id: tasks.id })
      .from(tasks)
      .where(inArray(tasks.status, ACTIVE_TASK_STATUSES))
      .all();
    const activeTaskIds = activeTasks.map((t) => t.id);

    const alivePgs = this.db
      .select()
      .from(processGroups)
      .where(and(eq(processGroups.nodeId, nodeId), eq(processGroups.alive, 1)))
      .all();

    const knownNodeRepos = this.db
      .select()
      .from(nodeRepos)
      .where(eq(nodeRepos.nodeId, nodeId))
      .all()
      .map((nr) => ({
        repoId: nr.repoId,
        sourceGitDir: nr.localPath ?? nr.barePath ?? "",
      }))
      .filter((r) => r.sourceGitDir.length > 0);

    const result = await executor.reconcile({
      activeTaskIds,
      trackedPgids: alivePgs.map((p) => ({
        id: p.id,
        taskId: p.taskId,
        pgid: p.pgid,
      })),
      knownRepos: knownNodeRepos,
    });

    const now = Date.now();

    this.uow.run(() => {
      if (result.deadProcessGroupIds.length > 0) {
        this.db
          .update(processGroups)
          .set({ alive: 0, endedAt: now })
          .where(inArray(processGroups.id, result.deadProcessGroupIds))
          .run();
      }

      const allLeased = this.db
        .select()
        .from(portSlots)
        .where(eq(portSlots.nodeId, nodeId))
        .all()
        .filter((s) => s.taskId !== null);
      const activeSet = new Set(activeTaskIds);
      for (const slot of allLeased) {
        if (slot.taskId && !activeSet.has(slot.taskId)) {
          this.db
            .update(portSlots)
            .set({ taskId: null, leasedAt: null })
            .where(and(eq(portSlots.nodeId, nodeId), eq(portSlots.slotId, slot.slotId)))
            .run();
        }
      }

      this.insertEventInTx({
        nodeId,
        type: "node.reconciled",
        payload: result,
        now,
      });
    });

    return result;
  }

  // --- Event Log Query ---

  listEvents(
    opts: {
      sinceSeq?: number;
      taskId?: string;
      runId?: string;
      tail?: boolean;
      limit?: number;
    } = {},
  ): VaelEvent[] {
    const sinceSeq = opts.sinceSeq ?? 0;
    const maxLimit = opts.runId ? 2000 : 1000;
    const limit = Math.max(1, Math.min(opts.limit ?? 200, maxLimit));
    const conditions = [gt(events.seq, sinceSeq)];
    if (opts.taskId) {
      conditions.push(eq(events.taskId, opts.taskId));
    }
    if (opts.runId) {
      conditions.push(eq(events.runId, opts.runId));
    }

    const rows = this.db
      .select()
      .from(events)
      .where(and(...conditions))
      .orderBy(opts.tail ? desc(events.seq) : asc(events.seq))
      .limit(limit)
      .all();

    if (opts.tail) {
      rows.reverse();
    }

    return rows.map((row) => ({
      seq: row.seq,
      taskId: row.taskId,
      runId: row.runId,
      nodeId: row.nodeId,
      type: row.type,
      payload: parseJsonRecord(row.payloadJson),
      createdAt: row.createdAt,
    }));
  }

  // --- Internal Mappers ---

  private resolveSourceGitDir(nodeId: string, repoId: string): string {
    const loc = this.db
      .select()
      .from(nodeRepos)
      .where(and(eq(nodeRepos.nodeId, nodeId), eq(nodeRepos.repoId, repoId)))
      .get();
    return loc?.localPath ?? loc?.barePath ?? "";
  }

  private mapNodeRow(row: typeof nodes.$inferSelect): NodeRecord {
    return {
      id: row.id,
      name: row.name,
      transport: row.transport as NodeRecord["transport"],
      os: row.os,
      arch: row.arch,
      sshHost: row.sshHost,
      tags: parseJsonArray(row.tagsJson),
      agents: parseJsonArray(row.agentsJson),
      maxConcurrency: row.maxConcurrency,
      status: row.status as NodeRecord["status"],
      lastHeartbeatAt: row.lastHeartbeatAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private mapRepoRow(row: typeof repos.$inferSelect): RepoRecord {
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      vcsKind: (row.vcsKind as RepoVcsKind) || "git",
      remoteUrl: row.remoteUrl,
      defaultBranch: row.defaultBranch,
      stack: parseJsonArray(row.stackJson),
      summary: row.summary,
      envCopyPatterns: parseJsonArray(row.envCopyPatterns),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private mapNodeRepoRow(row: typeof nodeRepos.$inferSelect): NodeRepoRecord {
    return {
      id: row.id,
      nodeId: row.nodeId,
      repoId: row.repoId,
      sourceMode: row.sourceMode as NodeRepoRecord["sourceMode"],
      localPath: row.localPath,
      barePath: row.barePath,
      lastIndexedAt: row.lastIndexedAt,
    };
  }

  private mapTaskRow(row: typeof tasks.$inferSelect): TaskRecord {
    return {
      id: row.id,
      title: row.title,
      specMd: row.specMd,
      status: row.status as TaskStatus,
      preferredNodeId: row.preferredNodeId,
      defaultAgentId: row.defaultAgentId,
      defaultModel: row.defaultModel,
      reviewSummaryMd: row.reviewSummaryMd,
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
      mountKind: (row.mountKind as RepoMountKind) || "worktree",
      worktreePath: row.worktreePath,
      branchName: row.branchName,
      baseRef: row.baseRef,
      status: row.status as TaskRepoRecord["status"],
      discoveredInstructions: parseJsonArray(row.discoveredInstructionsJson),
      discoveredSkills,
      mountedAt: row.mountedAt,
      unmountedAt: row.unmountedAt,
    };
  }

  private mapRunIndexRow(row: typeof runs.$inferSelect, hasDecision: boolean): RunIndexItem {
    let replyRaw = row.summary ?? "";
    if (!replyRaw && row.transcriptJson) {
      try {
        const parsed = JSON.parse(row.transcriptJson) as Partial<RunTranscript>;
        if (typeof parsed.assistantText === "string") {
          replyRaw = parsed.assistantText;
        }
      } catch {
        // ignore malformed transcript
      }
    }
    const promptPreview = row.prompt.replace(/\s+/g, " ").trim().slice(0, 180);
    const replyPreview = stripMarkdownToPlainText(replyRaw, 180);

    return {
      id: row.id,
      parentRunId: row.parentRunId,
      retriedFromRunId: row.retriedFromRunId ?? null,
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

  private mapRunRow(
    row: typeof runs.$inferSelect,
    includeTranscript = true,
    runAttachments: AttachmentRecord[] = [],
  ): RunRecord {
    let transcript: RunTranscript | null = null;
    if (includeTranscript && row.transcriptJson) {
      try {
        transcript = JSON.parse(row.transcriptJson) as RunTranscript;
      } catch {
        transcript = null;
      }
    }
    return {
      id: row.id,
      taskId: row.taskId,
      nodeId: row.nodeId,
      parentRunId: row.parentRunId,
      retriedFromRunId: row.retriedFromRunId ?? null,
      profileId: row.profileId ?? null,
      alias: row.alias,
      role: row.role as RunRecord["role"],
      triggerKind: (row.triggerKind as RunTriggerKind) || "user",
      agentId: row.agentId,
      model: row.model,
      cwdScope: row.cwdScope,
      prompt: row.prompt,
      attachments: runAttachments,
      permissionMode: (row.permissionMode as PermissionMode) || "auto_edits",
      readOnly: row.readOnly === 1,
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

  private mapDecisionRow(row: typeof decisions.$inferSelect): DecisionRecord {
    let options: DecisionOption[] = [];
    try {
      const parsed = JSON.parse(row.optionsJson) as unknown;
      if (Array.isArray(parsed)) options = parsed as DecisionOption[];
    } catch {
      options = [];
    }
    return {
      id: row.id,
      taskId: row.taskId,
      runId: row.runId,
      title: row.title,
      contextMd: row.contextMd,
      options,
      allowFreeform: row.allowFreeform === 1,
      status: row.status as DecisionRecord["status"],
      selectedOption: row.selectedOption,
      answerText: row.answerText,
      createdAt: row.createdAt,
      answeredAt: row.answeredAt,
    };
  }

  private mapArtifactRow(row: typeof artifacts.$inferSelect): ArtifactRecord {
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
      createdAt: row.createdAt,
    };
  }
}
