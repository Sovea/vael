import type {
  EnqueueMessageInput,
  PermissionMode,
  QueuedMessageRecord,
  QueuePausedReason,
  RunRecord,
  SteerTaskInput,
  TaskDetail,
  UpdateQueuedMessageInput,
} from "@vael/shared";
import { createPrefixedId, isSideRunTrigger, VaelError } from "@vael/shared";
import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import { decisions, runs, taskQueuedMessages, tasks } from "../db/index.js";
import type { CancelRunCommandPayload } from "../run-dispatcher.js";
import { LIVE_RUN_STATUSES, terminalRunPatch } from "../run-lifecycle.js";
import { ControlPlaneService } from "./base.js";
import { parseJsonArray, parseStringRecord } from "./support.js";

/**
 * Owns queued follow-up messages and mid-turn steering for active Lead turns.
 * Coordinates with `RunService` for run admission, settlement transcripts, and resource cleanup.
 */
export class RunQueueService extends ControlPlaneService {
  private mapQueuedMessageRow(row: typeof taskQueuedMessages.$inferSelect): QueuedMessageRecord {
    const attachmentIds = parseJsonArray(row.attachmentIdsJson);
    return {
      id: row.id,
      taskId: row.taskId,
      position: row.position,
      prompt: row.prompt,
      attachments: this.services.attachments.getAttachmentsByIds(attachmentIds),
      profileId: row.profileId ?? null,
      agentId: row.agentId,
      model: row.model,
      cwdScope: row.cwdScope || ".",
      permissionMode: (row.permissionMode as PermissionMode) || "auto_edits",
      readOnly: row.readOnly === 1,
      providerOptions: parseStringRecord(row.providerOptionsJson),
      nodeId: row.nodeId ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  listQueuedMessages(taskId: string): QueuedMessageRecord[] {
    const rows = this.ctx.db
      .select()
      .from(taskQueuedMessages)
      .where(eq(taskQueuedMessages.taskId, taskId))
      .orderBy(asc(taskQueuedMessages.position), asc(taskQueuedMessages.createdAt))
      .all();
    return rows.map((row) => this.mapQueuedMessageRow(row));
  }

  private findActiveLeadRunInTx(taskId: string): typeof runs.$inferSelect | null {
    const rows = this.ctx.db
      .select()
      .from(runs)
      .where(
        and(
          eq(runs.taskId, taskId),
          isNull(runs.parentRunId),
          isNull(runs.supersededByRewindId),
          inArray(runs.status, [...LIVE_RUN_STATUSES, "waiting_decision", "waiting_children"]),
        ),
      )
      .orderBy(desc(runs.createdAt), desc(runs.id))
      .all();
    return rows.find((r) => !isSideRunTrigger(r.triggerKind)) ?? null;
  }

  pauseQueueIfNonEmptyInTx(taskId: string, reason: QueuePausedReason, now: number): void {
    const hasQueued = Boolean(
      this.ctx.db
        .select({ id: taskQueuedMessages.id })
        .from(taskQueuedMessages)
        .where(eq(taskQueuedMessages.taskId, taskId))
        .get(),
    );
    if (!hasQueued) return;
    this.ctx.db
      .update(tasks)
      .set({ queuePausedReason: reason, updatedAt: now })
      .where(eq(tasks.id, taskId))
      .run();
    this.ctx.insertEventInTx({
      taskId,
      type: "task.queue.updated",
      payload: { taskId, pausedReason: reason },
      now,
    });
  }

  private resolveQueuedMessageConfig(
    task: typeof tasks.$inferSelect,
    input: Pick<
      EnqueueMessageInput,
      | "profileId"
      | "agentId"
      | "model"
      | "permissionMode"
      | "readOnly"
      | "providerOptions"
      | "nodeId"
    >,
  ): {
    profileId: string | null;
    agentId: string;
    model: string;
    permissionMode: PermissionMode;
    readOnly: boolean;
    providerOptions: Record<string, string>;
  } {
    const profile = input.profileId ? this.services.agents.getProfile(input.profileId) : null;
    const settings = this.services.agents.getSettings();
    const agentId =
      input.agentId ?? profile?.agentId ?? task.defaultAgentId ?? settings.defaultLeadAgentId;
    const model =
      input.model ?? profile?.model ?? task.defaultModel ?? settings.defaultLeadModel ?? "default";
    const targetNodeId = input.nodeId ?? task.preferredNodeId ?? null;
    const agentCfg = targetNodeId
      ? this.services.agents.getAgentConfigRow(targetNodeId, agentId)
      : null;
    const readOnly = input.readOnly ?? profile?.readOnly ?? false;
    const permissionMode: PermissionMode = readOnly
      ? "ask"
      : (input.permissionMode ??
        profile?.permissionMode ??
        (agentCfg?.permissionMode as PermissionMode) ??
        "auto_edits");
    const providerOptions = {
      ...(profile?.providerOptions ?? {}),
      ...(input.providerOptions ?? {}),
    };
    return {
      profileId: profile?.id ?? null,
      agentId,
      model,
      permissionMode,
      readOnly,
      providerOptions,
    };
  }

  async enqueueMessage(
    taskId: string,
    input: EnqueueMessageInput,
  ): Promise<{
    queuedMessage: QueuedMessageRecord | null;
    run: RunRecord | null;
    task: TaskDetail;
  }> {
    const outcome = await this.ctx.withTaskLock(taskId, async () => {
      const task = this.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
      if (!task) {
        throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
      }
      if (task.status === "completed" || task.status === "killed") {
        throw new VaelError("CONFLICT", `Cannot queue message on closed task '${taskId}'`);
      }

      const activeLead = this.findActiveLeadRunInTx(taskId);
      const existingRows = this.ctx.db
        .select({ position: taskQueuedMessages.position })
        .from(taskQueuedMessages)
        .where(eq(taskQueuedMessages.taskId, taskId))
        .orderBy(desc(taskQueuedMessages.position))
        .all();

      // If the task is completely idle, unpaused, and has no backlog, start immediately.
      if (!activeLead && existingRows.length === 0 && !task.queuePausedReason) {
        return { startImmediately: true as const };
      }

      const cfg = this.resolveQueuedMessageConfig(task, input);
      const id = createPrefixedId("qmsg");
      const nextPos = (existingRows[0]?.position ?? 0) + 1;
      const now = Date.now();
      const attachmentIds = input.attachmentIds ?? [];

      this.ctx.uow.run(() => {
        this.ctx.db
          .insert(taskQueuedMessages)
          .values({
            id,
            taskId,
            position: nextPos,
            prompt: input.prompt,
            attachmentIdsJson: JSON.stringify(attachmentIds),
            profileId: cfg.profileId,
            agentId: cfg.agentId,
            model: cfg.model,
            cwdScope: input.cwdScope ?? ".",
            permissionMode: cfg.permissionMode,
            readOnly: cfg.readOnly ? 1 : 0,
            providerOptionsJson: JSON.stringify(cfg.providerOptions),
            nodeId: input.nodeId ?? null,
            createdAt: now,
            updatedAt: now,
          })
          .run();
        this.ctx.db.update(tasks).set({ updatedAt: now }).where(eq(tasks.id, taskId)).run();
        this.ctx.insertEventInTx({
          taskId,
          type: "task.queue.updated",
          payload: { taskId, queuedMessageId: id },
          now,
        });
      });

      const inserted = this.ctx.db
        .select()
        .from(taskQueuedMessages)
        .where(eq(taskQueuedMessages.id, id))
        .get();
      return {
        startImmediately: false as const,
        queuedMessage: inserted ? this.mapQueuedMessageRow(inserted) : null,
      };
    });

    if (outcome.startImmediately) {
      const run = await this.services.runs.startRun(taskId, {
        prompt: input.prompt,
        attachmentIds: input.attachmentIds,
        references: input.references,
        profileId: input.profileId,
        agentId: input.agentId,
        model: input.model,
        alias: input.profileId ?? "lead",
        role: "lead",
        cwdScope: input.cwdScope ?? ".",
        nodeId: input.nodeId,
        permissionMode: input.permissionMode,
        readOnly: input.readOnly,
        providerOptions: input.providerOptions ?? {},
        reuseSession: true,
      });
      return { queuedMessage: null, run, task: this.services.tasks.getTask(taskId) };
    }

    return {
      queuedMessage: outcome.queuedMessage,
      run: null,
      task: this.services.tasks.getTask(taskId),
    };
  }

  async updateQueuedMessage(
    taskId: string,
    itemId: string,
    input: UpdateQueuedMessageInput,
  ): Promise<TaskDetail> {
    await this.ctx.withTaskLock(taskId, async () => {
      const existing = this.ctx.db
        .select()
        .from(taskQueuedMessages)
        .where(and(eq(taskQueuedMessages.id, itemId), eq(taskQueuedMessages.taskId, taskId)))
        .get();
      if (!existing) {
        throw new VaelError("NOT_FOUND", `Queued message '${itemId}' not found`);
      }
      const now = Date.now();
      this.ctx.uow.run(() => {
        this.ctx.db
          .update(taskQueuedMessages)
          .set({
            ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
            ...(input.attachmentIds !== undefined
              ? { attachmentIdsJson: JSON.stringify(input.attachmentIds) }
              : {}),
            ...(input.profileId !== undefined ? { profileId: input.profileId } : {}),
            ...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
            ...(input.model !== undefined ? { model: input.model } : {}),
            ...(input.cwdScope !== undefined ? { cwdScope: input.cwdScope } : {}),
            ...(input.permissionMode !== undefined ? { permissionMode: input.permissionMode } : {}),
            ...(input.readOnly !== undefined ? { readOnly: input.readOnly ? 1 : 0 } : {}),
            ...(input.providerOptions !== undefined
              ? { providerOptionsJson: JSON.stringify(input.providerOptions) }
              : {}),
            updatedAt: now,
          })
          .where(eq(taskQueuedMessages.id, itemId))
          .run();
        this.ctx.db.update(tasks).set({ updatedAt: now }).where(eq(tasks.id, taskId)).run();
        this.ctx.insertEventInTx({
          taskId,
          type: "task.queue.updated",
          payload: { taskId, queuedMessageId: itemId },
          now,
        });
      });
    });
    return this.services.tasks.getTask(taskId);
  }

  async deleteQueuedMessage(taskId: string, itemId: string): Promise<TaskDetail> {
    await this.ctx.withTaskLock(taskId, async () => {
      const existing = this.ctx.db
        .select({ id: taskQueuedMessages.id })
        .from(taskQueuedMessages)
        .where(and(eq(taskQueuedMessages.id, itemId), eq(taskQueuedMessages.taskId, taskId)))
        .get();
      if (!existing) return;

      const now = Date.now();
      this.ctx.uow.run(() => {
        this.ctx.db.delete(taskQueuedMessages).where(eq(taskQueuedMessages.id, itemId)).run();
        const remaining = this.ctx.db
          .select({ id: taskQueuedMessages.id })
          .from(taskQueuedMessages)
          .where(eq(taskQueuedMessages.taskId, taskId))
          .get();
        this.ctx.db
          .update(tasks)
          .set({
            ...(remaining ? {} : { queuePausedReason: null }),
            updatedAt: now,
          })
          .where(eq(tasks.id, taskId))
          .run();
        this.ctx.insertEventInTx({
          taskId,
          type: "task.queue.updated",
          payload: { taskId, removedQueuedMessageId: itemId },
          now,
        });
      });
    });
    return this.services.tasks.getTask(taskId);
  }

  async clearQueuedMessages(taskId: string): Promise<TaskDetail> {
    await this.ctx.withTaskLock(taskId, async () => {
      const task = this.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
      if (!task) {
        throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
      }
      const now = Date.now();
      this.ctx.uow.run(() => {
        this.ctx.db.delete(taskQueuedMessages).where(eq(taskQueuedMessages.taskId, taskId)).run();
        this.ctx.db
          .update(tasks)
          .set({ queuePausedReason: null, updatedAt: now })
          .where(eq(tasks.id, taskId))
          .run();
        this.ctx.insertEventInTx({
          taskId,
          type: "task.queue.updated",
          payload: { taskId, cleared: true },
          now,
        });
      });
    });
    return this.services.tasks.getTask(taskId);
  }

  async resumeQueuedMessages(taskId: string): Promise<{ run: RunRecord | null; task: TaskDetail }> {
    await this.ctx.withTaskLock(taskId, async () => {
      const task = this.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
      if (!task) {
        throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
      }
      if (task.queuePausedReason !== null) {
        const now = Date.now();
        this.ctx.uow.run(() => {
          this.ctx.db
            .update(tasks)
            .set({ queuePausedReason: null, updatedAt: now })
            .where(eq(tasks.id, taskId))
            .run();
          this.ctx.insertEventInTx({
            taskId,
            type: "task.queue.updated",
            payload: { taskId, resumed: true },
            now,
          });
        });
      }
    });

    const run = await this.maybeDispatchNextQueuedMessage(taskId);
    return { run, task: this.services.tasks.getTask(taskId) };
  }

  async maybeDispatchNextQueuedMessage(taskId: string): Promise<RunRecord | null> {
    if (!this.ctx.sqlite.open) return null;

    const popped = await this.ctx.withTaskLock(taskId, async () => {
      const task = this.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
      if (!task || task.status === "completed" || task.status === "killed") return null;
      if (task.queuePausedReason !== null) return null;
      if (this.findActiveLeadRunInTx(taskId)) return null;

      const nextRow = this.ctx.db
        .select()
        .from(taskQueuedMessages)
        .where(eq(taskQueuedMessages.taskId, taskId))
        .orderBy(asc(taskQueuedMessages.position), asc(taskQueuedMessages.createdAt))
        .get();
      if (!nextRow) return null;

      const now = Date.now();
      this.ctx.uow.run(() => {
        this.ctx.db.delete(taskQueuedMessages).where(eq(taskQueuedMessages.id, nextRow.id)).run();
        this.ctx.db.update(tasks).set({ updatedAt: now }).where(eq(tasks.id, taskId)).run();
        this.ctx.insertEventInTx({
          taskId,
          type: "task.queue.updated",
          payload: { taskId, dispatchedQueuedMessageId: nextRow.id },
          now,
        });
      });
      return nextRow;
    });

    if (!popped) return null;

    const attachmentIds = parseJsonArray(popped.attachmentIdsJson);
    try {
      return await this.services.runs.startRun(taskId, {
        prompt: popped.prompt,
        attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
        profileId: popped.profileId ?? undefined,
        agentId: popped.agentId,
        model: popped.model,
        alias: popped.profileId ?? "lead",
        role: "lead",
        cwdScope: popped.cwdScope || ".",
        nodeId: popped.nodeId ?? undefined,
        permissionMode: (popped.permissionMode as PermissionMode) || "auto_edits",
        readOnly: popped.readOnly === 1,
        providerOptions: parseStringRecord(popped.providerOptionsJson),
        reuseSession: true,
      });
    } catch (err) {
      this.ctx.logger.warn(
        { err, taskId, queuedMessageId: popped.id },
        "Failed to dispatch queued message; restoring to front of paused queue",
      );
      // Restore item to the front of the queue and pause so the user never loses their message.
      await this.ctx.withTaskLock(taskId, async () => {
        const now = Date.now();
        this.ctx.uow.run(() => {
          this.ctx.db.insert(taskQueuedMessages).values(popped).onConflictDoNothing().run();
          this.ctx.db
            .update(tasks)
            .set({ queuePausedReason: "run_failed", updatedAt: now })
            .where(eq(tasks.id, taskId))
            .run();
          this.ctx.insertEventInTx({
            taskId,
            type: "task.queue.updated",
            payload: { taskId, pausedReason: "run_failed", restoredQueuedMessageId: popped.id },
            now,
          });
        });
      });
      return null;
    }
  }

  async steerFromQueuedMessage(
    taskId: string,
    itemId: string,
  ): Promise<{ run: RunRecord; redirectedRunId: string | null; task: TaskDetail }> {
    const existing = this.ctx.db
      .select()
      .from(taskQueuedMessages)
      .where(and(eq(taskQueuedMessages.id, itemId), eq(taskQueuedMessages.taskId, taskId)))
      .get();
    if (!existing) {
      throw new VaelError("NOT_FOUND", `Queued message '${itemId}' not found`);
    }
    const attachmentIds = parseJsonArray(existing.attachmentIdsJson);
    const res = await this.steerTask(
      taskId,
      {
        prompt: existing.prompt,
        attachmentIds: attachmentIds.length > 0 ? attachmentIds : undefined,
        profileId: existing.profileId ?? undefined,
        agentId: existing.agentId,
        model: existing.model,
        cwdScope: existing.cwdScope || ".",
        nodeId: existing.nodeId ?? undefined,
        permissionMode: (existing.permissionMode as PermissionMode) || "auto_edits",
        readOnly: existing.readOnly === 1,
        providerOptions: parseStringRecord(existing.providerOptionsJson),
      },
      { removeQueuedId: itemId },
    );
    return { ...res, task: this.services.tasks.getTask(taskId) };
  }

  /**
   * Immediately redirects the active Lead turn (if any) without rendering a failure state:
   * cancels the active Lead turn (and any delegated children) with `interruptedReason = "steered"`,
   * flushes cancellation to the node so the old turn stops cleanly, and starts the new Steer run
   * reusing the provider session.
   */
  async steerTask(
    taskId: string,
    input: SteerTaskInput,
    options?: { removeQueuedId?: string },
  ): Promise<{ run: RunRecord; redirectedRunId: string | null }> {
    const prep = await this.ctx.withTaskLock(taskId, async () => {
      const task = this.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
      if (!task) {
        throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
      }
      if (task.status === "completed" || task.status === "killed") {
        throw new VaelError("CONFLICT", `Cannot steer closed task '${taskId}'`);
      }

      const activeLead = this.findActiveLeadRunInTx(taskId);
      const activeChildren = activeLead
        ? this.ctx.db
            .select()
            .from(runs)
            .where(
              and(
                eq(runs.taskId, taskId),
                eq(runs.parentRunId, activeLead.id),
                isNull(runs.supersededByRewindId),
                inArray(runs.status, [
                  ...LIVE_RUN_STATUSES,
                  "waiting_decision",
                  "waiting_children",
                ]),
              ),
            )
            .all()
        : [];

      const runsToCancel = activeLead ? [activeLead, ...activeChildren] : [];
      const now = Date.now();
      const cancelNodeIds = new Set<string>();

      this.ctx.uow.run((tx) => {
        if (options?.removeQueuedId) {
          this.ctx.db
            .delete(taskQueuedMessages)
            .where(
              and(
                eq(taskQueuedMessages.id, options.removeQueuedId),
                eq(taskQueuedMessages.taskId, taskId),
              ),
            )
            .run();
        }
        if (task.queuePausedReason !== null) {
          this.ctx.db
            .update(tasks)
            .set({ queuePausedReason: null, updatedAt: now })
            .where(eq(tasks.id, taskId))
            .run();
        }
        if (options?.removeQueuedId || task.queuePausedReason !== null) {
          this.ctx.insertEventInTx({
            taskId,
            type: "task.queue.updated",
            payload: { taskId, steeredQueuedMessageId: options?.removeQueuedId ?? null },
            now,
          });
        }

        for (const runToCancel of runsToCancel) {
          const transcriptJson = this.services.runs.transcriptForSettlement(runToCancel);
          this.ctx.transitionRunInTx(runToCancel, "cancelled", {
            ...terminalRunPatch("cancelled", now),
            interruptedReason: "steered",
            transcriptJson,
          });
          this.ctx.db
            .update(decisions)
            .set({ resumePending: 0 })
            .where(and(eq(decisions.runId, runToCancel.id), eq(decisions.resumePending, 1)))
            .run();
          this.ctx.insertEventInTx({
            taskId,
            runId: runToCancel.id,
            nodeId: runToCancel.nodeId,
            type: "run.cancelled",
            payload: { runId: runToCancel.id, reason: "steered" },
            now,
          });
          const cancelPayload: CancelRunCommandPayload = { runId: runToCancel.id };
          tx.enqueue({
            nodeId: runToCancel.nodeId,
            taskId,
            runId: runToCancel.id,
            commandType: "cancel_run",
            payload: cancelPayload,
            now,
          });
          cancelNodeIds.add(runToCancel.nodeId);
          tx.afterCommit(() => this.services.runs.releaseRunResources(runToCancel));
        }
      });

      return {
        redirectedRunId: activeLead?.id ?? null,
        cancelNodeIds: [...cancelNodeIds],
      };
    });

    // Wait outside the task lock for the node to stop the redirected turn before launching the
    // steered turn so tool writes never collide.
    for (const nodeId of prep.cancelNodeIds) {
      await this.services.outbox.flushNodeOutbox(nodeId, { commandTypes: ["cancel_run"] });
    }

    const run = await this.services.runs.startRun(
      taskId,
      {
        prompt: input.prompt,
        attachmentIds: input.attachmentIds,
        references: input.references,
        profileId: input.profileId,
        agentId: input.agentId,
        model: input.model,
        alias: input.profileId ?? "lead",
        role: "lead",
        cwdScope: input.cwdScope ?? ".",
        nodeId: input.nodeId,
        permissionMode: input.permissionMode,
        readOnly: input.readOnly,
        providerOptions: input.providerOptions ?? {},
        reuseSession: true,
        clientRequestId: input.clientRequestId,
      },
      {
        steeredFromRunId: prep.redirectedRunId,
      },
    );

    return { run, redirectedRunId: prep.redirectedRunId };
  }
}
