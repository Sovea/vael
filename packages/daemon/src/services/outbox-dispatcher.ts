import type { NodeExecutor, OutboxCommandRecord, OutboxCommandType } from "@vael/shared";
import { VaelError } from "@vael/shared";
import { KeyedAsyncLock } from "@vael/shared/locks";
import { and, asc, eq, inArray, lte } from "drizzle-orm";
import { nodes, outboxCommands } from "../db/index.js";
import {
  isDispatchOverdue,
  isTransientDeliveryError,
  RUN_DISPATCH_DEADLINE_MS,
  runCommandRetryDelayMs,
} from "../run-dispatcher.js";
import { ControlPlaneService } from "./base.js";
import { parseJsonRecord } from "./support.js";

export type OutboxCommandRow = typeof outboxCommands.$inferSelect;

/** Delivers one outbox command to its node. Throwing marks the attempt failed (see retry policy). */
export type OutboxCommandHandler = (cmd: OutboxCommandRow, executor: NodeExecutor) => Promise<void>;

/**
 * Delivers `outbox_commands` to nodes with per-node ordering, retry/backoff and dead-lettering.
 * Command semantics live with their owning services, which register a handler per command type;
 * command types without a handler are dead on arrival.
 */
export class OutboxDispatcher extends ControlPlaneService {
  /** Per-node outbox delivery mutex (key: `node:<nodeId>`). */
  private readonly outboxLock = new KeyedAsyncLock();
  private readonly handlers = new Map<string, OutboxCommandHandler>();

  registerHandler(commandType: OutboxCommandType, handler: OutboxCommandHandler): void {
    if (this.handlers.has(commandType)) {
      throw new Error(`Outbox handler for '${commandType}' is already registered`);
    }
    this.handlers.set(commandType, handler);
  }

  // --- Transactional Outbox Dispatcher ---

  listOutboxCommands(status?: string): OutboxCommandRecord[] {
    const rows = status
      ? this.ctx.db
          .select()
          .from(outboxCommands)
          .where(eq(outboxCommands.status, status))
          .orderBy(asc(outboxCommands.createdAt))
          .all()
      : this.ctx.db.select().from(outboxCommands).orderBy(asc(outboxCommands.createdAt)).all();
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
    if (!this.ctx.sqlite.open) return 0;
    await this.expireOverdueRunStarts();
    const dueNodeIds = this.ctx.db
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
  recoverInFlightOutboxCommands(): number {
    const now = Date.now();
    const res = this.ctx.db
      .update(outboxCommands)
      .set({ status: "pending", nextRetryAt: now, updatedAt: now })
      .where(eq(outboxCommands.status, "in_flight"))
      .run();
    if (res.changes > 0) {
      this.ctx.logger.warn(
        { count: res.changes },
        "Re-queued in-flight outbox commands after restart",
      );
    }
    return res.changes;
  }

  /**
   * `start_run` commands that could not be delivered within the dispatch deadline (typically the
   * node went offline right after admission) fail their run instead of waiting forever.
   */
  private async expireOverdueRunStarts(): Promise<void> {
    const cutoff = Date.now() - RUN_DISPATCH_DEADLINE_MS;
    const overdue = this.ctx.db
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
    cmd: OutboxCommandRow,
    message: string,
    error: unknown,
  ): Promise<void> {
    this.ctx.db
      .update(outboxCommands)
      .set({ status: "dead", lastError: message, updatedAt: Date.now() })
      .where(eq(outboxCommands.id, cmd.id))
      .run();
    if (cmd.commandType !== "start_run" || !cmd.runId || !cmd.dispatchId) return;
    if (error !== null) {
      this.services.runs.recordDispatchError(cmd.runId, error);
    }
    await this.services.runs.failRunIfCurrent(
      cmd.runId,
      cmd.dispatchId,
      `Run dispatch failed: ${message}`,
    );
  }

  /** Run ids whose `start_run` has not been accepted by their node yet. */
  runIdsWithUndeliveredStart(): Set<string> {
    return new Set(
      this.ctx.db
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

  async flushNodeOutbox(nodeId: string): Promise<number> {
    return this.outboxLock.withLock(`node:${nodeId}`, async () => {
      if (!this.ctx.sqlite.open) return 0;
      const now = Date.now();
      // Re-query under the node lock so overlapping flushes never deliver a command twice.
      const pending = this.ctx.db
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
        if (!this.ctx.sqlite.open) break;
        const nodeRow = this.ctx.db.select().from(nodes).where(eq(nodes.id, cmd.nodeId)).get();
        const executor = this.ctx.executors.get(cmd.nodeId);
        if (!executor || !nodeRow || nodeRow.status !== "online") {
          continue;
        }

        this.ctx.db
          .update(outboxCommands)
          .set({ status: "in_flight", attempts: cmd.attempts + 1, updatedAt: Date.now() })
          .where(eq(outboxCommands.id, cmd.id))
          .run();

        try {
          await this.deliverOutboxCommand(cmd, executor);
          if (!this.ctx.sqlite.open) break;
          this.ctx.db
            .update(outboxCommands)
            .set({ status: "acked", lastError: null, updatedAt: Date.now() })
            .where(eq(outboxCommands.id, cmd.id))
            .run();
          ackedCount += 1;
        } catch (err) {
          if (!this.ctx.sqlite.open) break;
          await this.handleOutboxDeliveryFailure({ ...cmd, attempts: cmd.attempts + 1 }, err);
        }
      }

      return ackedCount;
    });
  }

  private async deliverOutboxCommand(cmd: OutboxCommandRow, executor: NodeExecutor): Promise<void> {
    const handler = this.handlers.get(cmd.commandType);
    if (!handler) {
      throw new VaelError(
        "VALIDATION_ERROR",
        `Unsupported outbox command type '${cmd.commandType}'`,
      );
    }
    return handler(cmd, executor);
  }

  private async handleOutboxDeliveryFailure(cmd: OutboxCommandRow, err: unknown): Promise<void> {
    const errMsg = err instanceof Error ? err.message : String(err);
    const transient = isTransientDeliveryError(err);
    const isRunCommand = cmd.commandType === "start_run" || cmd.commandType === "cancel_run";
    this.ctx.logger.warn(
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
    if ((isRunCommand && !transient) || !this.handlers.has(cmd.commandType)) {
      this.ctx.db
        .update(outboxCommands)
        .set({ status: "dead", lastError: errMsg, updatedAt: Date.now() })
        .where(eq(outboxCommands.id, cmd.id))
        .run();
      return;
    }

    const backoffMs = isRunCommand
      ? runCommandRetryDelayMs(cmd.attempts)
      : Math.min(60_000, 1_000 * 2 ** Math.min(cmd.attempts, 6));
    this.ctx.db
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
}
