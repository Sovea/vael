import type {
  NodeDrainRequest,
  NodeDrainResult,
  NodeExecutor,
  NodeManagedRunSummary,
  NodeRecord,
} from "@vael/shared";
import { DEFAULT_MAX_PORT_SLOTS, VaelError } from "@vael/shared";
import { and, asc, eq, inArray } from "drizzle-orm";
import { nodes, runs } from "../db/index.js";
import { LIVE_RUN_STATUSES } from "../run-lifecycle.js";
import { ControlPlaneService } from "./base.js";
import { parseJsonArray } from "./support.js";

export class NodeRegistry extends ControlPlaneService {
  private readonly reattachGraceTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /** Cancels pending reattach grace timers (hub shutdown). */
  dispose(): void {
    for (const timer of this.reattachGraceTimers.values()) {
      clearTimeout(timer);
    }
    this.reattachGraceTimers.clear();
  }

  scheduleNodeReattachGrace(nodeId: string, reason: string): void {
    if (this.reattachGraceTimers.has(nodeId)) return;
    const timer = setTimeout(() => {
      this.reattachGraceTimers.delete(nodeId);
      // If node reconnected before grace expired, reattach already handled it
      if (this.ctx.executors.has(nodeId)) return;

      const undelivered = this.services.outbox.runIdsWithUndeliveredStart();
      const orphaned = this.ctx.db
        .select()
        .from(runs)
        .where(and(eq(runs.nodeId, nodeId), inArray(runs.status, [...LIVE_RUN_STATUSES])))
        .all()
        .filter((r) => !undelivered.has(r.id));
      for (const r of orphaned) {
        this.services.runs.markRunInterrupted(
          r.id,
          reason,
          reason === "node_disconnected"
            ? "Execution node disconnected before completing — click Resume to continue."
            : "Execution node did not reconnect after restart — click Resume to continue.",
        );
      }
    }, this.ctx.reattachGraceMs);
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

  // --- Node & Agent Catalog Management ---

  registerNodeExecutor(
    executor: NodeExecutor,
    options?: { draining?: boolean; activeRuns?: NodeManagedRunSummary[] },
  ): NodeRecord {
    const desc = executor.descriptor;
    const now = Date.now();
    const nextStatus = options?.draining ? "draining" : "online";
    this.ctx.executors.set(desc.id, executor);
    this.clearNodeReattachGrace(desc.id);

    this.ctx.uow.run(() => {
      const existing = this.ctx.db.select().from(nodes).where(eq(nodes.id, desc.id)).get();
      if (existing) {
        this.ctx.db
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
        this.ctx.db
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

      const insertSlot = this.ctx.sqlite.prepare(
        `INSERT OR IGNORE INTO port_slots (node_id, slot_id, task_id, leased_at) VALUES (?, ?, NULL, NULL)`,
      );
      for (let slot = 1; slot <= DEFAULT_MAX_PORT_SLOTS; slot += 1) {
        insertSlot.run(desc.id, slot);
      }

      this.ctx.insertEventInTx({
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
    this.ctx.uow.run(() => {
      const existing = this.ctx.db.select().from(nodes).where(eq(nodes.id, nodeId)).get();
      if (!existing) {
        throw new VaelError("NOT_FOUND", `Node '${nodeId}' not found`);
      }
      this.ctx.db
        .update(nodes)
        .set({ status: "draining", updatedAt: now })
        .where(eq(nodes.id, nodeId))
        .run();
      this.ctx.insertEventInTx({
        nodeId,
        type: "node.draining",
        payload: { nodeId },
        now,
      });
    });
    return this.getNode(nodeId);
  }

  async drainNode(nodeId: string, input?: NodeDrainRequest): Promise<NodeDrainResult> {
    const executor = this.ctx.executors.get(nodeId);
    if (!executor) {
      throw new VaelError("NODE_OFFLINE", `Node '${nodeId}' is offline`, { nodeId });
    }
    this.setNodeDraining(nodeId);
    if (executor.drain) {
      return await executor.drain(input);
    }
    const activeRunsRow = this.ctx.sqlite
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
    this.ctx.db
      .update(nodes)
      .set({ lastHeartbeatAt: now, updatedAt: now })
      .where(eq(nodes.id, nodeId))
      .run();
  }

  isCurrentExecutor(nodeId: string, executor: NodeExecutor): boolean {
    return this.ctx.executors.get(nodeId) === executor;
  }

  setNodeOffline(nodeId: string): NodeRecord {
    const now = Date.now();
    this.ctx.uow.run((tx) => {
      const existing = this.ctx.db.select().from(nodes).where(eq(nodes.id, nodeId)).get();
      if (!existing) {
        throw new VaelError("NOT_FOUND", `Node '${nodeId}' not found`);
      }
      this.ctx.db
        .update(nodes)
        .set({ status: "offline", updatedAt: now })
        .where(eq(nodes.id, nodeId))
        .run();
      this.ctx.insertEventInTx({
        nodeId,
        type: "node.offline",
        payload: { nodeId },
        now,
      });
      tx.afterCommit(() => this.ctx.executors.delete(nodeId));
    });

    // Give disconnected WS nodes a grace window to reconnect and reattach active runs
    const activeOnNode = this.ctx.db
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
    const row = this.ctx.db.select().from(nodes).where(eq(nodes.id, nodeId)).get();
    if (!row) {
      throw new VaelError("NOT_FOUND", `Node '${nodeId}' not found`);
    }
    return this.mapNodeRow(row);
  }

  listNodes(): NodeRecord[] {
    return this.ctx.db
      .select()
      .from(nodes)
      .orderBy(asc(nodes.createdAt))
      .all()
      .map((r) => this.mapNodeRow(r));
  }

  getOnlineExecutor(nodeId: string): NodeExecutor {
    const executor = this.ctx.executors.get(nodeId);
    const node = this.ctx.db.select().from(nodes).where(eq(nodes.id, nodeId)).get();
    if (!executor || !node || node.status !== "online") {
      throw new VaelError("NODE_OFFLINE", `Node '${nodeId}' is offline or unavailable`, {
        nodeId,
      });
    }
    return executor;
  }

  resolveTargetNodeId(preferredNodeId?: string | null): string {
    if (preferredNodeId) {
      this.getOnlineExecutor(preferredNodeId);
      return preferredNodeId;
    }
    if (this.ctx.executors.has(this.ctx.localNodeId)) {
      const local = this.ctx.db
        .select()
        .from(nodes)
        .where(eq(nodes.id, this.ctx.localNodeId))
        .get();
      if (local && local.status === "online") return this.ctx.localNodeId;
    }
    const online = this.ctx.db.select().from(nodes).where(eq(nodes.status, "online")).get();
    if (!online || !this.ctx.executors.has(online.id)) {
      throw new VaelError("NODE_OFFLINE", "No online execution node available");
    }
    return online.id;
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
}
