import crypto from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { createSyncTranslator } from "@vael/i18n/sync";
import { DEFAULT_LOG_REDACT_PATHS } from "@vael/node";
import type {
  ColdToolPayloadsMap,
  HubDrainStatus,
  NodeExecutor,
  PendingHubRestart,
  RunStatus,
  TaskStatus,
  VaelEvent,
} from "@vael/shared";
import {
  BRAND,
  parseStoredTranscript,
  readBrandEnv,
  splitTranscriptForColdStorage,
  VaelError,
} from "@vael/shared";
import { KeyedAsyncLock } from "@vael/shared/locks";
import type Database from "better-sqlite3";
import { and, asc, desc, eq, gt, inArray } from "drizzle-orm";
import pino, { type Logger } from "pino";
import {
  events,
  openVaelDatabase,
  processGroups,
  runJournal,
  runs,
  runToolBlobs,
  runTranscripts,
  tasks,
  type VaelDatabaseHandle,
  type VaelDrizzleDb,
  vaelSettings,
} from "../db/index.js";
import { DEFAULT_HANDOFF_MAX_CHARS } from "../handoff.js";
import type { PushNotificationPayload } from "../push.js";
import { VaelPushService } from "../push.js";
import { assertRunTransition, assertTaskTransition, isLiveRunStatus } from "../run-lifecycle.js";
import type { UowEventInput } from "../uow.js";
import { UnitOfWork } from "../uow.js";
import type { ServiceRegistry } from "./registry.js";
import type { ControlPlaneOptions, EventListener, TransientListener } from "./support.js";
import { parseJsonRecord } from "./support.js";

export interface ControlPlaneContextOptions extends ControlPlaneOptions {
  mcpBinPath: string;
  disableLocalNode: boolean;
}

/**
 * Shared infrastructure for every control-plane service: storage, the UnitOfWork, event
 * publication, the per-task lifecycle lock, node executors, and hub-wide settings. Services reach
 * each other through `services` (late-bound, so construction order never matters).
 */
export class ControlPlaneContext {
  readonly dataDir: string;
  readonly dbHandle: VaelDatabaseHandle;
  readonly sqlite: Database.Database;
  readonly db: VaelDrizzleDb;
  readonly logger: Logger;
  readonly uow: UnitOfWork;
  readonly pushService: VaelPushService;

  /**
   * Per-task lifecycle mutex. Every task-scoped state mutation goes through `withTaskLock` so the
   * lock key is always `task:<taskId>`. Re-entrant so lifecycle operations can compose
   * (e.g. rewind -> cancelRun -> startRun) without deadlocking.
   */
  private readonly taskLock = new KeyedAsyncLock({ reentrant: true });
  readonly executors = new Map<string, NodeExecutor>();
  private readonly listeners = new Set<EventListener>();
  private readonly transientListeners = new Set<TransientListener>();

  localNodeId = "node_local";
  enableMockAgent = false;
  readonly disableLocalNode: boolean;
  readonly reattachGraceMs: number;
  readonly outboxPollIntervalMs: number;
  readonly mcpBinPath: string;
  readonly handoffMaxChars: number;
  hubUrl: string | null;
  hubDraining = false;
  pendingHubRestart: PendingHubRestart | null = null;
  private pendingHubRestartAction: (() => void) | null = null;
  private hubDrainRestartHandler:
    | ((info: { reason: "restart" | "update"; targetVersion: string | null }) => void)
    | null = null;
  private hubDrainTriggerTimer: ReturnType<typeof setTimeout> | null = null;

  private servicesRef: ServiceRegistry | null = null;
  private cachedSyncEpoch: string | null = null;

  constructor(options: ControlPlaneContextOptions) {
    this.dataDir = options.dataDir;
    this.dbHandle = openVaelDatabase(options.dbPath ?? `${options.dataDir}/${BRAND.cli}.db`);
    this.sqlite = this.dbHandle.sqlite;
    this.db = this.dbHandle.db;
    this.outboxPollIntervalMs = options.outboxPollIntervalMs ?? 2_000;
    this.reattachGraceMs = options.reattachGraceMs ?? 25_000;
    this.disableLocalNode = options.disableLocalNode;
    this.hubUrl = options.hubUrl ?? null;
    this.mcpBinPath = options.mcpBinPath;
    this.handoffMaxChars = options.handoffMaxChars ?? DEFAULT_HANDOFF_MAX_CHARS;
    this.logger =
      options.logger ??
      pino({
        name: BRAND.daemonBin,
        level: readBrandEnv("LOG_LEVEL") ?? "silent",
        redact: {
          paths: [...DEFAULT_LOG_REDACT_PATHS],
          censor: "[REDACTED]",
        },
      });
    this.uow = new UnitOfWork(this.sqlite, {
      logger: this.logger,
      publish: (committed) => this.emitEvents(committed),
      kickOutbox: (nodeIds) => {
        for (const nodeId of nodeIds) {
          this.runDetached(() => this.services.outbox.flushNodeOutbox(nodeId));
        }
      },
    });
    this.pushService = new VaelPushService({
      db: this.db,
      sqlite: this.sqlite,
      logger: this.logger,
      sender: options.pushSender,
    });
  }

  bind(services: ServiceRegistry): void {
    this.servicesRef = services;
  }

  get services(): ServiceRegistry {
    if (!this.servicesRef) throw new Error("Control-plane services are not bound yet");
    return this.servicesRef;
  }

  setHubDraining(draining: boolean): void {
    this.hubDraining = draining;
  }

  setHubDrainRestartHandler(
    handler:
      | ((info: { reason: "restart" | "update"; targetVersion: string | null }) => void)
      | null,
  ): void {
    this.hubDrainRestartHandler = handler;
  }

  countActiveRuns(): number {
    if (!this.sqlite.open) return 0;
    const row = this.sqlite
      .prepare("SELECT COUNT(*) as cnt FROM runs WHERE status IN ('queued', 'starting', 'running')")
      .get() as { cnt: number } | undefined;
    return row?.cnt ?? 0;
  }

  getHubDrainStatus(): HubDrainStatus {
    return {
      draining: this.hubDraining,
      activeRuns: this.countActiveRuns(),
      mode: this.disableLocalNode ? "hub-only" : "embedded",
      pendingRestart: this.pendingHubRestart,
    };
  }

  scheduleHubDrainRestart(options: {
    reason: "restart" | "update";
    targetVersion?: string | null;
    waitForIdle?: boolean;
    triggerExit?: boolean;
    onReady?: () => void;
  }): HubDrainStatus {
    if (this.hubDrainTriggerTimer) {
      clearTimeout(this.hubDrainTriggerTimer);
      this.hubDrainTriggerTimer = null;
    }
    this.hubDraining = true;
    this.pendingHubRestart = {
      reason: options.reason,
      requestedAt: Date.now(),
      targetVersion: options.targetVersion ?? null,
      waitForIdle: options.waitForIdle ?? true,
    };
    const triggerExit = options.triggerExit ?? true;
    this.pendingHubRestartAction =
      options.onReady ??
      (triggerExit
        ? () => {
            this.hubDrainRestartHandler?.({
              reason: options.reason,
              targetVersion: options.targetVersion ?? null,
            });
          }
        : null);

    // Release idle warm ACP pools on the local node right away while draining.
    const localExec = this.executors.get(this.localNodeId);
    if (localExec && "acpAdapter" in localExec) {
      const adapter = (localExec as { acpAdapter?: { disposeWarmPools?: () => Promise<void> } })
        .acpAdapter;
      void adapter?.disposeWarmPools?.().catch(() => {});
    }

    const status = this.getHubDrainStatus();
    this.emitTransient("vael.hubDrainUpdated", status);
    this.maybeCompleteHubDrain();
    return status;
  }

  cancelHubDrainRestart(): HubDrainStatus {
    if (this.hubDrainTriggerTimer) {
      clearTimeout(this.hubDrainTriggerTimer);
      this.hubDrainTriggerTimer = null;
    }
    this.hubDraining = false;
    this.pendingHubRestart = null;
    this.pendingHubRestartAction = null;
    const status = this.getHubDrainStatus();
    this.emitTransient("vael.hubDrainUpdated", status);
    return status;
  }

  maybeCompleteHubDrain(): void {
    if (!this.hubDraining || !this.pendingHubRestart || !this.pendingHubRestartAction) return;
    if (this.hubDrainTriggerTimer) return;
    const activeRuns = this.countActiveRuns();
    if (this.pendingHubRestart.waitForIdle && activeRuns > 0) return;

    const action = this.pendingHubRestartAction;
    this.pendingHubRestartAction = null;
    // Allow in-flight HTTP responses and final run settlement events to flush before restarting.
    this.hubDrainTriggerTimer = setTimeout(() => {
      this.hubDrainTriggerTimer = null;
      try {
        action();
      } catch (err) {
        this.logger.error({ err }, "Scheduled hub drain restart action failed");
      }
    }, 150);
    this.hubDrainTriggerTimer.unref();
  }

  setHubUrl(url: string): void {
    this.hubUrl = url;
  }

  getHubUrl(): string | null {
    return this.hubUrl;
  }

  withTaskLock<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
    return this.taskLock.withLock(`task:${taskId}`, fn);
  }

  /**
   * Fire-and-forget background work that must not inherit the caller's lock ownership
   * (it may need the same task lock and has to queue behind the current critical section).
   */
  runDetached(fn: () => Promise<unknown>): void {
    void KeyedAsyncLock.detached(fn).catch((err: unknown) => {
      this.logger.warn({ err }, "Detached control-plane background work failed");
    });
  }

  decodeHotTranscriptRow(
    row: { transcriptJson: string; compactBlob: Buffer | Uint8Array | null } | undefined,
  ): string | null {
    if (!row) return null;
    if (row.compactBlob && row.compactBlob.byteLength > 0) {
      try {
        return gunzipSync(row.compactBlob).toString("utf8");
      } catch {
        // Fall back to plain transcript_json if present.
      }
    }
    return row.transcriptJson || null;
  }

  /**
   * Reads a single run's hot (compact) persisted transcript JSON from `run_transcripts`,
   * transparently decompressing `compact_blob` or falling back to legacy `transcript_json`.
   */
  getRunTranscriptJson(runId: string, legacyInline?: string | null): string | null {
    const row = this.db
      .select({
        transcriptJson: runTranscripts.transcriptJson,
        compactBlob: runTranscripts.compactBlob,
      })
      .from(runTranscripts)
      .where(eq(runTranscripts.runId, runId))
      .get();
    return this.decodeHotTranscriptRow(row) ?? legacyInline ?? null;
  }

  /**
   * Batch-loads hot persisted transcript JSON for a page of runs in a single `IN (...)` query,
   * transparently decompressing `compact_blob` without ever reading cold `run_tool_blobs`.
   */
  getRunTranscriptJsonMap(
    runRows: ReadonlyArray<{ id: string; transcriptJson?: string | null }>,
  ): Map<string, string> {
    const result = new Map<string, string>();
    if (runRows.length === 0) return result;

    const ids = [...new Set(runRows.map((r) => r.id))];
    const CHUNK_SIZE = 500;
    for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
      const chunk = ids.slice(i, i + CHUNK_SIZE);
      const found = this.db
        .select({
          runId: runTranscripts.runId,
          transcriptJson: runTranscripts.transcriptJson,
          compactBlob: runTranscripts.compactBlob,
        })
        .from(runTranscripts)
        .where(inArray(runTranscripts.runId, chunk))
        .all();
      for (const row of found) {
        const decoded = this.decodeHotTranscriptRow(row);
        if (decoded !== null) {
          result.set(row.runId, decoded);
        }
      }
    }

    for (const r of runRows) {
      if (!result.has(r.id) && r.transcriptJson) {
        result.set(r.id, r.transcriptJson);
      }
    }
    return result;
  }

  /**
   * Reads and decompresses the cold overflowing tool payload map for a single run on demand.
   */
  getRunColdToolPayloads(runId: string): ColdToolPayloadsMap | null {
    const row = this.db
      .select({ payloadGz: runToolBlobs.payloadGz })
      .from(runToolBlobs)
      .where(eq(runToolBlobs.runId, runId))
      .get();
    if (!row?.payloadGz || row.payloadGz.byteLength === 0) return null;
    try {
      const parsed = JSON.parse(gunzipSync(row.payloadGz).toString("utf8")) as unknown;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as ColdToolPayloadsMap)
        : null;
    } catch {
      return null;
    }
  }

  /**
   * Persists a settled run transcript using hot/cold split storage:
   * - `run_transcripts.compact_blob` holds gzip-compressed compact JSON (<=1 KB tool previews)
   * - `run_tool_blobs.payload_gz` holds gzip-compressed overflowing tool inputs/outputs (1 row/run)
   */
  private writeRunTranscriptInTx(runId: string, transcriptJson: string, now: number): void {
    const parsed = parseStoredTranscript(transcriptJson);
    if (!parsed) {
      this.db
        .insert(runTranscripts)
        .values({ runId, transcriptJson, compactBlob: null, updatedAt: now })
        .onConflictDoUpdate({
          target: runTranscripts.runId,
          set: { transcriptJson, compactBlob: null, updatedAt: now },
        })
        .run();
      this.db.delete(runToolBlobs).where(eq(runToolBlobs.runId, runId)).run();
      return;
    }

    const { hotJson, coldPayloads } = splitTranscriptForColdStorage(parsed);
    const compactBlob = gzipSync(Buffer.from(hotJson, "utf8"), { level: 6 });
    this.db
      .insert(runTranscripts)
      .values({
        runId,
        transcriptJson: "",
        compactBlob,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: runTranscripts.runId,
        set: { transcriptJson: "", compactBlob, updatedAt: now },
      })
      .run();

    if (coldPayloads) {
      const payloadGz = gzipSync(Buffer.from(JSON.stringify(coldPayloads), "utf8"), { level: 6 });
      this.db
        .insert(runToolBlobs)
        .values({ runId, payloadGz, updatedAt: now })
        .onConflictDoUpdate({
          target: runToolBlobs.runId,
          set: { payloadGz, updatedAt: now },
        })
        .run();
    } else {
      this.db.delete(runToolBlobs).where(eq(runToolBlobs.runId, runId)).run();
    }
  }

  /**
   * The only way to change `runs.status`: enforces the run state machine and compare-and-sets on
   * the status the caller observed, so a concurrent transition can never be silently overwritten.
   */
  transitionRunInTx(
    run: { id: string; status: string },
    to: RunStatus,
    patch: Partial<typeof runs.$inferInsert> = {},
  ): void {
    assertRunTransition(run.id, run.status, to);
    const { transcriptJson, ...runPatch } = patch;
    const updateSet: Partial<typeof runs.$inferInsert> = {
      ...runPatch,
      status: to,
      ...(transcriptJson !== undefined ? { transcriptJson: null } : {}),
    };
    const res = this.db
      .update(runs)
      .set(updateSet)
      .where(and(eq(runs.id, run.id), eq(runs.status, run.status)))
      .run();
    if (res.changes !== 1) {
      throw new VaelError(
        "CONFLICT",
        `Run '${run.id}' is no longer '${run.status}'; refusing transition to '${to}'`,
        { runId: run.id, expected: run.status, to },
      );
    }
    if (transcriptJson !== undefined) {
      if (transcriptJson !== null) {
        this.writeRunTranscriptInTx(run.id, transcriptJson, Date.now());
      } else {
        this.db.delete(runTranscripts).where(eq(runTranscripts.runId, run.id)).run();
        this.db.delete(runToolBlobs).where(eq(runToolBlobs.runId, run.id)).run();
      }
    }
    if (!isLiveRunStatus(to)) {
      // Mark run-scoped agent process groups dead so historical PGIDs never accumulate as alive
      // and risk targeting recycled PIDs during later task cleanup.
      this.db
        .update(processGroups)
        .set({ alive: 0, endedAt: Date.now() })
        .where(and(eq(processGroups.runId, run.id), eq(processGroups.alive, 1)))
        .run();
      // The run's transcript is now persisted canonically in `run_transcripts` (+ `run_tool_blobs`),
      // so the streaming journal and redundant per-tool / delta event rows are obsolete.
      this.db.delete(runJournal).where(eq(runJournal.runId, run.id)).run();
      this.sqlite
        .prepare(
          `DELETE FROM events WHERE run_id = ? AND type IN ('run.delta', 'run.tool_use', 'run.tool_result')
             AND (
               EXISTS (SELECT 1 FROM run_transcripts WHERE run_id = ?)
               OR EXISTS (SELECT 1 FROM runs WHERE id = ? AND transcript_json IS NOT NULL)
             )`,
        )
        .run(run.id, run.id, run.id);
      if (this.pendingHubRestart) {
        queueMicrotask(() => {
          const status = this.getHubDrainStatus();
          this.emitTransient("vael.hubDrainUpdated", status);
          this.maybeCompleteHubDrain();
        });
      }
    }
  }

  /** The only way to change `tasks.status`: enforces the task state machine. */
  transitionTaskInTx(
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
      throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`, undefined, {
        key: "errors.task.notFound",
      });
    }
    assertTaskTransition(taskId, current.status, to);
    this.db
      .update(tasks)
      .set({ updatedAt: Date.now(), ...patch, status: to })
      .where(eq(tasks.id, taskId))
      .run();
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

  emitTransient(method: string, params: unknown): void {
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

  computeAttentionBadgeCount(): number {
    if (!this.sqlite.open) return 0;
    const decisionRow = this.sqlite
      .prepare("SELECT COUNT(*) as cnt FROM tasks WHERE status = 'needs_decision'")
      .get() as { cnt: number } | undefined;
    return (
      (decisionRow?.cnt ?? 0) +
      this.services.runs.pendingPermissions.size +
      this.services.runs.pendingElicitations.size
    );
  }

  dispatchPushAsync(payload: PushNotificationPayload): void {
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
    if (ev.type !== "decision.requested" && ev.type !== "run.failed") return;
    const botTask =
      ev.taskId &&
      this.db
        .select({ origin: tasks.botOriginJson })
        .from(tasks)
        .where(eq(tasks.id, ev.taskId))
        .get()?.origin;
    const url =
      botTask && ev.taskId
        ? `/?view=settings&tab=bots&inbox=1&topic=${encodeURIComponent(ev.taskId)}`
        : undefined;
    if (ev.type === "decision.requested") {
      const enTr = createSyncTranslator("en", BRAND);
      const decisionTitle = ev.payload.title ? String(ev.payload.title) : null;
      this.dispatchPushAsync({
        url,
        title: enTr.t("push.decisionNeeded.title"),
        body: decisionTitle ?? enTr.t("push.decisionNeeded.bodyFallback"),
        localize: (locale) => {
          const tr = createSyncTranslator(locale, BRAND);
          return {
            title: tr.t("push.decisionNeeded.title"),
            body: decisionTitle ?? tr.t("push.decisionNeeded.bodyFallback"),
          };
        },
        taskId: ev.taskId ?? null,
        tag: `${BRAND.cli}-decision-${ev.taskId ?? ev.seq}`,
      });
    } else if (ev.type === "run.failed") {
      const enTr = createSyncTranslator("en", BRAND);
      const errText = ev.payload.error ? String(ev.payload.error) : null;
      this.dispatchPushAsync({
        url,
        title: enTr.t("push.runFailed.title"),
        body: errText ?? enTr.t("push.runFailed.bodyFallback"),
        localize: (locale) => {
          const tr = createSyncTranslator(locale, BRAND);
          return {
            title: tr.t("push.runFailed.title"),
            body: errText ?? tr.t("push.runFailed.bodyFallback"),
          };
        },
        taskId: ev.taskId ?? null,
        tag: `${BRAND.cli}-failed-${ev.taskId ?? ev.seq}`,
      });
    }
  }

  /**
   * Appends an event to the log as part of the current unit of work (or a single-statement one).
   * The event is broadcast automatically once that unit of work commits.
   */
  insertEventInTx(input: UowEventInput): VaelEvent {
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

  /**
   * Persistent database sync epoch used by clients to detect DB resets, handoffs, or bundle
   * imports where `events.seq` is no longer continuous with their cached cursor.
   */
  getSyncEpoch(): string {
    if (this.cachedSyncEpoch) return this.cachedSyncEpoch;
    const row = this.db
      .select({ valueJson: vaelSettings.valueJson })
      .from(vaelSettings)
      .where(eq(vaelSettings.key, "hub_sync_epoch"))
      .get();
    if (row) {
      try {
        const parsed = JSON.parse(row.valueJson) as unknown;
        if (typeof parsed === "string" && parsed.trim().length > 0) {
          this.cachedSyncEpoch = parsed.trim();
          return this.cachedSyncEpoch;
        }
      } catch {
        // Fall through and mint a fresh epoch
      }
    }
    return this.rotateSyncEpoch();
  }

  /** Mints and persists a fresh sync epoch (e.g. after importing a Hub bundle). */
  rotateSyncEpoch(): string {
    const next = `ep_${crypto.randomUUID()}`;
    const now = Date.now();
    this.db
      .insert(vaelSettings)
      .values({ key: "hub_sync_epoch", valueJson: JSON.stringify(next), updatedAt: now })
      .onConflictDoUpdate({
        target: vaelSettings.key,
        set: { valueJson: JSON.stringify(next), updatedAt: now },
      })
      .run();
    this.cachedSyncEpoch = next;
    return next;
  }

  /**
   * Summarizes distinct entities and event types committed after `sinceSeq` using the primary-key
   * index on `events.seq`. Immune to pruned detail rows and sparse autoincrement gaps.
   */
  listEventChangesSince(sinceSeq: number): Array<{
    taskId: string | null;
    runId: string | null;
    type: string;
    deletedTaskId: string | null;
  }> {
    const rows = this.sqlite
      .prepare(
        `SELECT DISTINCT
           task_id AS taskId,
           run_id AS runId,
           type,
           CASE WHEN type = 'task.deleted' THEN payload_json ELSE NULL END AS payloadJson
         FROM events
         WHERE seq > ?`,
      )
      .all(sinceSeq) as Array<{
      taskId: string | null;
      runId: string | null;
      type: string;
      payloadJson: string | null;
    }>;
    return rows.map((row) => {
      let deletedTaskId: string | null = null;
      if (row.type === "task.deleted" && row.payloadJson) {
        const parsed = parseJsonRecord(row.payloadJson);
        if (typeof parsed.taskId === "string" && parsed.taskId.trim()) {
          deletedTaskId = parsed.taskId.trim();
        }
      }
      return {
        taskId: row.taskId,
        runId: row.runId,
        type: row.type,
        deletedTaskId,
      };
    });
  }

  /** Counts actual rows remaining in `events` after `sinceSeq` (immune to pruned seq gaps). */
  countEventsSince(sinceSeq: number): number {
    const row = this.sqlite
      .prepare("SELECT COUNT(*) as total FROM events WHERE seq > ?")
      .get(sinceSeq) as { total: number } | undefined;
    return row?.total ?? 0;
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
}
