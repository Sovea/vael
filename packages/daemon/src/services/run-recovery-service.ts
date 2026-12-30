import type { NodeManagedRunSummary } from "@vael/shared";
import { and, eq, inArray } from "drizzle-orm";
import { nodes, runs } from "../db/index.js";
import { isLiveRunStatus, LIVE_RUN_STATUSES } from "../run-lifecycle.js";
import { ControlPlaneService } from "./base.js";

/**
 * Owns crash recovery, startup orphan reconciliation, remote-node run reattachment,
 * and optional auto-resume of interrupted runs.
 */
export class RunRecoveryService extends ControlPlaneService {
  private readonly autoResumedRunIds = new Set<string>();

  dispose(): void {
    this.autoResumedRunIds.clear();
  }

  /**
   * Reconciles in-flight runs left behind by a prior crash or daemon restart:
   * - In-process local runs cannot survive a daemon restart and are marked interrupted immediately.
   * - External WS node runs (including standalone local vael-node.service) enter a grace window
   *   so the node can reconnect and reattach seamlessly without interrupting active agents.
   */
  reconcileOrphanedRunsOnStartup(): void {
    // Runs whose start was never accepted by a node are still owned by the outbox: it re-delivers
    // them after restart, so they are not orphans.
    const undelivered = this.services.outbox.runIdsWithUndeliveredStart();
    const staleRuns = this.ctx.db
      .select()
      .from(runs)
      .where(inArray(runs.status, [...LIVE_RUN_STATUSES]))
      .all()
      .filter((r) => !this.services.runs.activeRunPromises.has(r.id) && !undelivered.has(r.id));

    if (staleRuns.length === 0) return;

    const externalNodeIds = new Set<string>();
    const immediateInterruptRunIds: string[] = [];

    for (const r of staleRuns) {
      const nodeRow = this.ctx.db.select().from(nodes).where(eq(nodes.id, r.nodeId)).get();
      const isEmbeddedLocal =
        !this.ctx.disableLocalNode &&
        (nodeRow?.transport === "in_process" || this.ctx.executors.has(r.nodeId));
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
      this.services.nodes.scheduleNodeReattachGrace(nodeId, "daemon_restart");
    }
  }

  markRunInterrupted(runId: string, reason: string, message: string): void {
    if (!this.ctx.sqlite.open) return;
    const row = this.ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
    if (!row || !isLiveRunStatus(row.status)) return;

    const now = Date.now();
    const transcriptJson = this.services.runs.transcriptForSettlement(row);

    this.ctx.uow.run((tx) => {
      this.services.runs.settleFailedRunInTx(row, {
        message,
        interruptedReason: reason,
        transcriptJson,
        payloadExtra: { recoveredOnStartup: true },
        now,
      });
      tx.afterCommit(() => this.services.runs.releaseRunResources(row));
    });
    this.ctx.runDetached(() => this.services.decisions.maybeWakeWaitingParents(row.taskId));
  }

  async reattachRunsForNode(
    nodeId: string,
    reportedRuns: NodeManagedRunSummary[],
    options?: { draining?: boolean },
  ): Promise<void> {
    const executor = this.ctx.executors.get(nodeId);
    if (!executor) return;

    const reportedMap = new Map<string, NodeManagedRunSummary>();
    for (const r of reportedRuns) {
      reportedMap.set(r.runId, r);
    }

    // Runs the node never accepted (start still queued in the outbox) are delivered by the outbox
    // after reconnect; they must not be mistaken for runs lost by a node restart.
    const undelivered = this.services.outbox.runIdsWithUndeliveredStart();
    const dbActiveRuns = this.ctx.db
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
          this.services.runs.getOrRehydrateRunContext(dbRun);

          for (const buffered of res.events) {
            await this.services.runs.handleNodeRunEvent(
              nodeId,
              dbRun.id,
              dbRun.currentDispatchId,
              buffered.event,
              buffered.seq,
            );
          }

          for (const perm of res.pendingPermissions) {
            this.services.runs.handleNodePermissionRequest(
              nodeId,
              dbRun.id,
              dbRun.currentDispatchId,
              perm,
            );
          }

          for (const elicitation of res.pendingElicitations ?? []) {
            this.services.runs.handleNodeElicitationRequest(
              nodeId,
              dbRun.id,
              dbRun.currentDispatchId,
              elicitation,
            );
          }

          // Re-send any lost ACK, capped at the committed cursor. Trailing text may still
          // be buffered in memory and will be acknowledged by the journal flush.
          if (executor.ackRunEvents && res.latestEventSeq > 0) {
            const refreshed = this.ctx.db.select().from(runs).where(eq(runs.id, dbRun.id)).get();
            if (!refreshed) continue;
            const terminalAck = !isLiveRunStatus(refreshed.status);
            if (!terminalAck && refreshed.currentDispatchId !== dbRun.currentDispatchId) continue;
            const ackedSeq = Math.min(res.latestEventSeq, refreshed.lastNodeEventSeq);
            if (!terminalAck && ackedSeq <= reported.ackedEventSeq) continue;
            await executor
              .ackRunEvents({
                runId: dbRun.id,
                dispatchId: dbRun.currentDispatchId,
                ackedSeq,
                terminalAck,
              })
              .catch(() => {});
          }
        } catch (err) {
          this.ctx.logger.warn(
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
        const dbRun = this.ctx.db.select().from(runs).where(eq(runs.id, reported.runId)).get();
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
      this.services.agents.getSettings().autoResumeInterruptedRuns
    ) {
      for (const runId of interruptedRunIds) {
        this.ctx.runDetached(() => this.maybeAutoResumeInterruptedRun(runId));
      }
    }
  }

  private async maybeAutoResumeInterruptedRun(runId: string): Promise<void> {
    if (this.autoResumedRunIds.has(runId)) return;
    this.autoResumedRunIds.add(runId);
    const row = this.ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
    if (!row?.interruptedReason || row.integrationTurnId) return;
    // Avoid infinite auto-resume loops: do not auto-resume a run that was itself already an auto-retry of an interrupted run
    if (row.retriedFromRunId) {
      const prev = this.ctx.db.select().from(runs).where(eq(runs.id, row.retriedFromRunId)).get();
      if (prev?.interruptedReason) {
        this.ctx.logger.warn(
          { runId, prevRunId: prev.id },
          "Skipping auto-resume to prevent retry loop on repeatedly interrupted run",
        );
        return;
      }
    }
    try {
      this.ctx.logger.info({ runId, taskId: row.taskId }, "Auto-resuming interrupted run");
      await this.services.runs.retryRun(runId);
    } catch (err) {
      this.ctx.logger.warn({ err, runId }, "Auto-resume of interrupted run failed");
    }
  }
}
