import path from "node:path";
import { fileURLToPath } from "node:url";
import { LocalInProcessNode } from "@vael/node";
import {
  type AttachmentRecord,
  createPrefixedId,
  type NodeExecutor,
  type NodeManagedRunSummary,
  type NodeMcpServerSpec,
  type NodeRunAttachment,
  type NormalizedRunEvent,
  type PendingPermissionRequest,
  type PermissionMode,
  type ProviderSessionRecord,
  type PushStatus,
  type PushSubscribeInput,
  type PushSubscriptionSummary,
  type PushTestResult,
  portRangeForSlot,
  type RespondPermissionInput,
  type RunIndexItem,
  type RunRecord,
  type RunRole,
  type RunStatus,
  type RunTranscript,
  type RunTriggerKind,
  type StartRunInput,
  stripMarkdownToPlainText,
  TranscriptAccumulator,
  VaelError,
  type VaelEvent,
} from "@vael/shared";
import { KeyedAsyncLock } from "@vael/shared/locks";
import type Database from "better-sqlite3";
import { and, asc, desc, eq, gt, inArray, isNull } from "drizzle-orm";
import type { Logger } from "pino";
import { buildWorkspaceAttachmentRelPath, MAX_ATTACHMENTS_PER_RUN } from "./attachments.js";
import {
  attachments,
  decisions,
  events,
  nodeAgentConfigs,
  nodeRepos,
  nodes,
  type outboxCommands,
  portSlots,
  processGroups,
  providerSessions,
  runs,
  tasks,
  type VaelDrizzleDb,
} from "./db/index.js";
import type { ProviderHandoffMetadata } from "./handoff.js";
import type { VaelPushService } from "./push.js";
import type { CancelRunCommandPayload, StartRunCommandPayload } from "./run-dispatcher.js";
import {
  canTransitionRun,
  isLiveRunStatus,
  isTerminalRunStatus,
  LIVE_RUN_STATUSES,
  taskStatusAfterRunFailure,
  terminalRunPatch,
} from "./run-lifecycle.js";
import { deriveRunToken, loadOrCreateRunTokenKey } from "./runtime-security.js";
import type { AgentCatalogService } from "./services/agent-catalog.js";
import type { AttachmentService } from "./services/attachment-service.js";
import { ControlPlaneContext } from "./services/context.js";
import type { DecisionService } from "./services/decision-service.js";
import type { NodeRegistry } from "./services/node-registry.js";
import type { OutboxDispatcher } from "./services/outbox-dispatcher.js";
import type { PromptComposer } from "./services/prompt-composer.js";
import { createServices, type ServiceRegistry } from "./services/registry.js";
import type { RepoService } from "./services/repo-service.js";
import type { RewindService } from "./services/rewind-service.js";
import {
  ACTIVE_TASK_STATUSES,
  type ControlPlaneOptions,
  hashRunToken,
  parseJsonArray,
  parseJsonRecord,
  parseStringRecord,
  type RunIngestionContext,
  type RunTokenClaims,
  type StartRunInternalOptions,
} from "./services/support.js";
import type { TaskService } from "./services/task-service.js";

export type {
  ControlPlaneOptions,
  EventListener,
  MountTaskRepoDetailedResult,
  RunTokenClaims,
  TransientListener,
} from "./services/support.js";

function defaultMcpBinPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../../mcp/dist/bin.js");
}

export class VaelControlPlane {
  readonly sqlite: Database.Database;
  readonly db: VaelDrizzleDb;
  readonly dataDir: string;
  readonly logger: Logger;
  readonly pushService: VaelPushService;

  private readonly ctx: ControlPlaneContext;

  private runTokenKey: Buffer | null = null;
  private readonly runIngestLock = new KeyedAsyncLock();

  readonly pendingPermissions = new Map<string, PendingPermissionRequest>();
  private readonly runTokens = new Map<string, RunTokenClaims>();
  readonly activeRunPromises = new Map<string, Promise<void>>();
  readonly runContexts = new Map<string, RunIngestionContext>();
  private readonly runWaiters = new Map<string, Array<() => void>>();

  private readonly autoResumedRunIds = new Set<string>();
  private outboxTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: ControlPlaneOptions) {
    this.ctx = new ControlPlaneContext({
      ...options,
      mcpBinPath: options.mcpBinPath ?? defaultMcpBinPath(),
      disableLocalNode: Boolean(options.disableLocalNode && !options.localNode),
    });
    this.ctx.bind(this, createServices(this.ctx));
    this.services.outbox.registerHandler("start_run", (cmd, ex) => this.deliverStartRun(cmd, ex));
    this.services.outbox.registerHandler("cancel_run", (cmd, ex) => this.deliverCancelRun(cmd, ex));
    this.services.outbox.registerHandler("cleanup_task", (cmd, ex) =>
      this.services.tasks.deliverCleanupTask(cmd, ex),
    );
    this.dataDir = this.ctx.dataDir;
    this.sqlite = this.ctx.sqlite;
    this.db = this.ctx.db;
    this.logger = this.ctx.logger;
    this.pushService = this.ctx.pushService;

    if (this.ctx.disableLocalNode) {
      this.ctx.localNodeId = "node_local";
      this.ctx.enableMockAgent =
        options.enableMockAgent ?? process.env.VAEL_ENABLE_MOCK_AGENT === "1";
    } else {
      const localExecutor =
        options.localNode ??
        new LocalInProcessNode({
          dataDir: this.dataDir,
          enableMockAgent: options.enableMockAgent,
        });
      this.ctx.enableMockAgent =
        options.enableMockAgent ??
        (localExecutor.descriptor.agents.includes("mock") ||
          process.env.VAEL_ENABLE_MOCK_AGENT === "1");
      this.ctx.localNodeId = localExecutor.descriptor.id;
      this.services.nodes.registerNodeExecutor(localExecutor);
    }
  }

  private get services(): ServiceRegistry {
    return this.ctx.services;
  }

  getRuntimeHealth(): {
    mode: "hub-only" | "embedded";
    draining: boolean;
    nodes: number;
    onlineNodes: number;
    activeRuns: number;
  } {
    const allNodes = this.services.nodes.listNodes();
    const onlineNodes = allNodes.filter((n) => n.status === "online").length;
    const activeRunsRow = this.sqlite
      .prepare("SELECT COUNT(*) as cnt FROM runs WHERE status IN ('queued', 'starting', 'running')")
      .get() as { cnt: number } | undefined;
    return {
      mode: this.ctx.disableLocalNode ? "hub-only" : "embedded",
      draining: this.ctx.hubDraining,
      nodes: allNodes.length,
      onlineNodes,
      activeRuns: activeRunsRow?.cnt ?? 0,
    };
  }
  setHubDraining(
    ...args: Parameters<ControlPlaneContext["setHubDraining"]>
  ): ReturnType<ControlPlaneContext["setHubDraining"]> {
    return this.ctx.setHubDraining(...args);
  }
  setHubUrl(
    ...args: Parameters<ControlPlaneContext["setHubUrl"]>
  ): ReturnType<ControlPlaneContext["setHubUrl"]> {
    return this.ctx.setHubUrl(...args);
  }
  getHubUrl(
    ...args: Parameters<ControlPlaneContext["getHubUrl"]>
  ): ReturnType<ControlPlaneContext["getHubUrl"]> {
    return this.ctx.getHubUrl(...args);
  }

  async start(): Promise<void> {
    this.services.outbox.recoverInFlightOutboxCommands();
    this.reconcileOrphanedRunsOnStartup();
    if (!this.ctx.disableLocalNode && this.ctx.executors.has(this.ctx.localNodeId)) {
      await this.reconcileNode(this.ctx.localNodeId);
    }
    await this.services.outbox.flushOutbox();

    if (!this.outboxTimer) {
      this.outboxTimer = setInterval(() => {
        void this.services.outbox.flushOutbox().catch((err) => {
          this.logger.error({ err }, "Outbox periodic flush failed");
        });
      }, this.ctx.outboxPollIntervalMs);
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
    const undelivered = this.services.outbox.runIdsWithUndeliveredStart();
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
    if (!this.sqlite.open) return;
    const row = this.db.select().from(runs).where(eq(runs.id, runId)).get();
    if (!row || !isLiveRunStatus(row.status)) return;

    const now = Date.now();
    const ctx = this.runContexts.get(runId);
    const transcriptJson = ctx ? this.buildTranscriptJson(ctx) : row.transcriptJson;

    this.ctx.uow.run((tx) => {
      this.settleFailedRunInTx(row, {
        message,
        interruptedReason: reason,
        transcriptJson,
        payloadExtra: { recoveredOnStartup: true },
        now,
      });
      tx.afterCommit(() => this.releaseRunResources(runId));
    });
    this.ctx.runDetached(() => this.services.decisions.maybeWakeWaitingParents(row.taskId));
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
    this.ctx.transitionRunInTx(row, "failed", {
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
  releaseRunResources(runId: string): void {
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
    for (const timer of this.services.nodes.reattachGraceTimers.values()) {
      clearTimeout(timer);
    }
    this.services.nodes.reattachGraceTimers.clear();
    for (const runId of [...this.runWaiters.keys()]) {
      this.resolveRunWaiters(runId);
    }
    this.runTokens.clear();
    this.runContexts.clear();
    this.ctx.dbHandle.close();
  }
  subscribe(
    ...args: Parameters<ControlPlaneContext["subscribe"]>
  ): ReturnType<ControlPlaneContext["subscribe"]> {
    return this.ctx.subscribe(...args);
  }
  subscribeTransient(
    ...args: Parameters<ControlPlaneContext["subscribeTransient"]>
  ): ReturnType<ControlPlaneContext["subscribeTransient"]> {
    return this.ctx.subscribeTransient(...args);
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
      badgeCount: this.ctx.computeAttentionBadgeCount(),
      url: "/",
    });
  }

  getLatestEventSeq(
    ...args: Parameters<ControlPlaneContext["getLatestEventSeq"]>
  ): ReturnType<ControlPlaneContext["getLatestEventSeq"]> {
    return this.ctx.getLatestEventSeq(...args);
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
  registerNodeExecutor(
    ...args: Parameters<NodeRegistry["registerNodeExecutor"]>
  ): ReturnType<NodeRegistry["registerNodeExecutor"]> {
    return this.services.nodes.registerNodeExecutor(...args);
  }
  setNodeDraining(
    ...args: Parameters<NodeRegistry["setNodeDraining"]>
  ): ReturnType<NodeRegistry["setNodeDraining"]> {
    return this.services.nodes.setNodeDraining(...args);
  }
  drainNode(...args: Parameters<NodeRegistry["drainNode"]>): ReturnType<NodeRegistry["drainNode"]> {
    return this.services.nodes.drainNode(...args);
  }
  touchNodeHeartbeat(
    ...args: Parameters<NodeRegistry["touchNodeHeartbeat"]>
  ): ReturnType<NodeRegistry["touchNodeHeartbeat"]> {
    return this.services.nodes.touchNodeHeartbeat(...args);
  }
  isCurrentExecutor(
    ...args: Parameters<NodeRegistry["isCurrentExecutor"]>
  ): ReturnType<NodeRegistry["isCurrentExecutor"]> {
    return this.services.nodes.isCurrentExecutor(...args);
  }
  setNodeOffline(
    ...args: Parameters<NodeRegistry["setNodeOffline"]>
  ): ReturnType<NodeRegistry["setNodeOffline"]> {
    return this.services.nodes.setNodeOffline(...args);
  }
  getNode(...args: Parameters<NodeRegistry["getNode"]>): ReturnType<NodeRegistry["getNode"]> {
    return this.services.nodes.getNode(...args);
  }
  listNodes(...args: Parameters<NodeRegistry["listNodes"]>): ReturnType<NodeRegistry["listNodes"]> {
    return this.services.nodes.listNodes(...args);
  }
  getSettings(
    ...args: Parameters<AgentCatalogService["getSettings"]>
  ): ReturnType<AgentCatalogService["getSettings"]> {
    return this.services.agents.getSettings(...args);
  }
  updateSettings(
    ...args: Parameters<AgentCatalogService["updateSettings"]>
  ): ReturnType<AgentCatalogService["updateSettings"]> {
    return this.services.agents.updateSettings(...args);
  }

  listAgents(
    ...args: Parameters<AgentCatalogService["listAgents"]>
  ): ReturnType<AgentCatalogService["listAgents"]> {
    return this.services.agents.listAgents(...args);
  }
  configureAgent(
    ...args: Parameters<AgentCatalogService["configureAgent"]>
  ): ReturnType<AgentCatalogService["configureAgent"]> {
    return this.services.agents.configureAgent(...args);
  }
  unconfigureAgent(
    ...args: Parameters<AgentCatalogService["unconfigureAgent"]>
  ): ReturnType<AgentCatalogService["unconfigureAgent"]> {
    return this.services.agents.unconfigureAgent(...args);
  }
  installAgent(
    ...args: Parameters<AgentCatalogService["installAgent"]>
  ): ReturnType<AgentCatalogService["installAgent"]> {
    return this.services.agents.installAgent(...args);
  }
  probeAgent(
    ...args: Parameters<AgentCatalogService["probeAgent"]>
  ): ReturnType<AgentCatalogService["probeAgent"]> {
    return this.services.agents.probeAgent(...args);
  }
  setupAgent(
    ...args: Parameters<AgentCatalogService["setupAgent"]>
  ): ReturnType<AgentCatalogService["setupAgent"]> {
    return this.services.agents.setupAgent(...args);
  }
  startAgentAuth(
    ...args: Parameters<AgentCatalogService["startAgentAuth"]>
  ): ReturnType<AgentCatalogService["startAgentAuth"]> {
    return this.services.agents.startAgentAuth(...args);
  }
  getAuthSession(
    ...args: Parameters<AgentCatalogService["getAuthSession"]>
  ): ReturnType<AgentCatalogService["getAuthSession"]> {
    return this.services.agents.getAuthSession(...args);
  }
  respondAgentAuth(
    ...args: Parameters<AgentCatalogService["respondAgentAuth"]>
  ): ReturnType<AgentCatalogService["respondAgentAuth"]> {
    return this.services.agents.respondAgentAuth(...args);
  }
  relayAgentAuthCallback(
    ...args: Parameters<AgentCatalogService["relayAgentAuthCallback"]>
  ): ReturnType<AgentCatalogService["relayAgentAuthCallback"]> {
    return this.services.agents.relayAgentAuthCallback(...args);
  }
  cancelAgentAuth(
    ...args: Parameters<AgentCatalogService["cancelAgentAuth"]>
  ): ReturnType<AgentCatalogService["cancelAgentAuth"]> {
    return this.services.agents.cancelAgentAuth(...args);
  }
  logoutAgent(
    ...args: Parameters<AgentCatalogService["logoutAgent"]>
  ): ReturnType<AgentCatalogService["logoutAgent"]> {
    return this.services.agents.logoutAgent(...args);
  }
  listGlobalSkills(
    ...args: Parameters<AgentCatalogService["listGlobalSkills"]>
  ): ReturnType<AgentCatalogService["listGlobalSkills"]> {
    return this.services.agents.listGlobalSkills(...args);
  }
  browseNodeDirectory(
    ...args: Parameters<RepoService["browseNodeDirectory"]>
  ): ReturnType<RepoService["browseNodeDirectory"]> {
    return this.services.repos.browseNodeDirectory(...args);
  }
  cloneAndRegisterRepo(
    ...args: Parameters<RepoService["cloneAndRegisterRepo"]>
  ): ReturnType<RepoService["cloneAndRegisterRepo"]> {
    return this.services.repos.cloneAndRegisterRepo(...args);
  }
  createAndRegisterRepo(
    ...args: Parameters<RepoService["createAndRegisterRepo"]>
  ): ReturnType<RepoService["createAndRegisterRepo"]> {
    return this.services.repos.createAndRegisterRepo(...args);
  }
  registerLocalOrRemoteRepo(
    ...args: Parameters<RepoService["registerLocalOrRemoteRepo"]>
  ): ReturnType<RepoService["registerLocalOrRemoteRepo"]> {
    return this.services.repos.registerLocalOrRemoteRepo(...args);
  }
  registerRepo(
    ...args: Parameters<RepoService["registerRepo"]>
  ): ReturnType<RepoService["registerRepo"]> {
    return this.services.repos.registerRepo(...args);
  }
  updateRepo(
    ...args: Parameters<RepoService["updateRepo"]>
  ): ReturnType<RepoService["updateRepo"]> {
    return this.services.repos.updateRepo(...args);
  }
  deleteRepo(
    ...args: Parameters<RepoService["deleteRepo"]>
  ): ReturnType<RepoService["deleteRepo"]> {
    return this.services.repos.deleteRepo(...args);
  }
  getRepo(...args: Parameters<RepoService["getRepo"]>): ReturnType<RepoService["getRepo"]> {
    return this.services.repos.getRepo(...args);
  }
  listRepos(...args: Parameters<RepoService["listRepos"]>): ReturnType<RepoService["listRepos"]> {
    return this.services.repos.listRepos(...args);
  }

  listRepoEdges(
    ...args: Parameters<RepoService["listRepoEdges"]>
  ): ReturnType<RepoService["listRepoEdges"]> {
    return this.services.repos.listRepoEdges(...args);
  }
  upsertRepoEdge(
    ...args: Parameters<RepoService["upsertRepoEdge"]>
  ): ReturnType<RepoService["upsertRepoEdge"]> {
    return this.services.repos.upsertRepoEdge(...args);
  }
  deleteRepoEdge(
    ...args: Parameters<RepoService["deleteRepoEdge"]>
  ): ReturnType<RepoService["deleteRepoEdge"]> {
    return this.services.repos.deleteRepoEdge(...args);
  }

  listRepoStacks(
    ...args: Parameters<RepoService["listRepoStacks"]>
  ): ReturnType<RepoService["listRepoStacks"]> {
    return this.services.repos.listRepoStacks(...args);
  }
  upsertRepoStack(
    ...args: Parameters<RepoService["upsertRepoStack"]>
  ): ReturnType<RepoService["upsertRepoStack"]> {
    return this.services.repos.upsertRepoStack(...args);
  }
  deleteRepoStack(
    ...args: Parameters<RepoService["deleteRepoStack"]>
  ): ReturnType<RepoService["deleteRepoStack"]> {
    return this.services.repos.deleteRepoStack(...args);
  }
  searchReposWithTopology(
    ...args: Parameters<RepoService["searchReposWithTopology"]>
  ): ReturnType<RepoService["searchReposWithTopology"]> {
    return this.services.repos.searchReposWithTopology(...args);
  }

  createTask(
    ...args: Parameters<TaskService["createTask"]>
  ): ReturnType<TaskService["createTask"]> {
    return this.services.tasks.createTask(...args);
  }
  updateTask(
    ...args: Parameters<TaskService["updateTask"]>
  ): ReturnType<TaskService["updateTask"]> {
    return this.services.tasks.updateTask(...args);
  }
  getTask(...args: Parameters<TaskService["getTask"]>): ReturnType<TaskService["getTask"]> {
    return this.services.tasks.getTask(...args);
  }
  listTasks(...args: Parameters<TaskService["listTasks"]>): ReturnType<TaskService["listTasks"]> {
    return this.services.tasks.listTasks(...args);
  }
  getInbox(...args: Parameters<TaskService["getInbox"]>): ReturnType<TaskService["getInbox"]> {
    return this.services.tasks.getInbox(...args);
  }
  mountTaskRepoDetailed(
    ...args: Parameters<TaskService["mountTaskRepoDetailed"]>
  ): ReturnType<TaskService["mountTaskRepoDetailed"]> {
    return this.services.tasks.mountTaskRepoDetailed(...args);
  }

  listTaskFiles(
    ...args: Parameters<TaskService["listTaskFiles"]>
  ): ReturnType<TaskService["listTaskFiles"]> {
    return this.services.tasks.listTaskFiles(...args);
  }
  readTaskFile(
    ...args: Parameters<TaskService["readTaskFile"]>
  ): ReturnType<TaskService["readTaskFile"]> {
    return this.services.tasks.readTaskFile(...args);
  }
  openTaskTerminal(
    ...args: Parameters<TaskService["openTaskTerminal"]>
  ): ReturnType<TaskService["openTaskTerminal"]> {
    return this.services.tasks.openTaskTerminal(...args);
  }
  listTaskTerminals(
    ...args: Parameters<TaskService["listTaskTerminals"]>
  ): ReturnType<TaskService["listTaskTerminals"]> {
    return this.services.tasks.listTaskTerminals(...args);
  }
  resolveTerminalExecutor(
    ...args: Parameters<TaskService["resolveTerminalExecutor"]>
  ): ReturnType<TaskService["resolveTerminalExecutor"]> {
    return this.services.tasks.resolveTerminalExecutor(...args);
  }
  attachTaskTerminal(
    ...args: Parameters<TaskService["attachTaskTerminal"]>
  ): ReturnType<TaskService["attachTaskTerminal"]> {
    return this.services.tasks.attachTaskTerminal(...args);
  }
  closeTaskTerminal(
    ...args: Parameters<TaskService["closeTaskTerminal"]>
  ): ReturnType<TaskService["closeTaskTerminal"]> {
    return this.services.tasks.closeTaskTerminal(...args);
  }
  mountTaskRepo(
    ...args: Parameters<TaskService["mountTaskRepo"]>
  ): ReturnType<TaskService["mountTaskRepo"]> {
    return this.services.tasks.mountTaskRepo(...args);
  }
  listRepoRefs(
    ...args: Parameters<TaskService["listRepoRefs"]>
  ): ReturnType<TaskService["listRepoRefs"]> {
    return this.services.tasks.listRepoRefs(...args);
  }
  retargetTaskMount(
    ...args: Parameters<TaskService["retargetTaskMount"]>
  ): ReturnType<TaskService["retargetTaskMount"]> {
    return this.services.tasks.retargetTaskMount(...args);
  }
  getTaskDiff(
    ...args: Parameters<TaskService["getTaskDiff"]>
  ): ReturnType<TaskService["getTaskDiff"]> {
    return this.services.tasks.getTaskDiff(...args);
  }
  getTaskShipStatus(
    ...args: Parameters<TaskService["getTaskShipStatus"]>
  ): ReturnType<TaskService["getTaskShipStatus"]> {
    return this.services.tasks.getTaskShipStatus(...args);
  }
  shipTaskMount(
    ...args: Parameters<TaskService["shipTaskMount"]>
  ): ReturnType<TaskService["shipTaskMount"]> {
    return this.services.tasks.shipTaskMount(...args);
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
  unmountTaskRepo(
    ...args: Parameters<TaskService["unmountTaskRepo"]>
  ): ReturnType<TaskService["unmountTaskRepo"]> {
    return this.services.tasks.unmountTaskRepo(...args);
  }

  listProfiles(
    ...args: Parameters<AgentCatalogService["listProfiles"]>
  ): ReturnType<AgentCatalogService["listProfiles"]> {
    return this.services.agents.listProfiles(...args);
  }
  getProfile(
    ...args: Parameters<AgentCatalogService["getProfile"]>
  ): ReturnType<AgentCatalogService["getProfile"]> {
    return this.services.agents.getProfile(...args);
  }
  upsertProfile(
    ...args: Parameters<AgentCatalogService["upsertProfile"]>
  ): ReturnType<AgentCatalogService["upsertProfile"]> {
    return this.services.agents.upsertProfile(...args);
  }
  deleteProfile(
    ...args: Parameters<AgentCatalogService["deleteProfile"]>
  ): ReturnType<AgentCatalogService["deleteProfile"]> {
    return this.services.agents.deleteProfile(...args);
  }

  listOrchestrationCapabilities(
    ...args: Parameters<AgentCatalogService["listOrchestrationCapabilities"]>
  ): ReturnType<AgentCatalogService["listOrchestrationCapabilities"]> {
    return this.services.agents.listOrchestrationCapabilities(...args);
  }

  getOrchestratorPreview(
    ...args: Parameters<AgentCatalogService["getOrchestratorPreview"]>
  ): ReturnType<AgentCatalogService["getOrchestratorPreview"]> {
    return this.services.agents.getOrchestratorPreview(...args);
  }

  createAttachment(
    ...args: Parameters<AttachmentService["createAttachment"]>
  ): ReturnType<AttachmentService["createAttachment"]> {
    return this.services.attachments.createAttachment(...args);
  }
  getAttachment(
    ...args: Parameters<AttachmentService["getAttachment"]>
  ): ReturnType<AttachmentService["getAttachment"]> {
    return this.services.attachments.getAttachment(...args);
  }
  readAttachmentContent(
    ...args: Parameters<AttachmentService["readAttachmentContent"]>
  ): ReturnType<AttachmentService["readAttachmentContent"]> {
    return this.services.attachments.readAttachmentContent(...args);
  }
  discardAttachment(
    ...args: Parameters<AttachmentService["discardAttachment"]>
  ): ReturnType<AttachmentService["discardAttachment"]> {
    return this.services.attachments.discardAttachment(...args);
  }
  pruneOrphanAttachments(
    ...args: Parameters<AttachmentService["pruneOrphanAttachments"]>
  ): ReturnType<AttachmentService["pruneOrphanAttachments"]> {
    return this.services.attachments.pruneOrphanAttachments(...args);
  }

  listTasksForMcp(
    ...args: Parameters<PromptComposer["listTasksForMcp"]>
  ): ReturnType<PromptComposer["listTasksForMcp"]> {
    return this.services.prompts.listTasksForMcp(...args);
  }
  readTaskHistory(
    ...args: Parameters<PromptComposer["readTaskHistory"]>
  ): ReturnType<PromptComposer["readTaskHistory"]> {
    return this.services.prompts.readTaskHistory(...args);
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
    const admission = await this.ctx.withTaskLock(taskId, async () => {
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
        settings.defaultLeadAgentId.trim() ||
        (this.ctx.enableMockAgent ? "mock" : "");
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
        ? this.services.nodes.resolveTargetNodeId(input.nodeId)
        : profile && profile.nodeTags.length > 0
          ? this.services.agents.resolveNodeForProfile(undefined, profile.nodeTags)
          : this.services.nodes.resolveTargetNodeId(parentRun?.nodeId ?? task.preferredNodeId);
      // Fail fast when the target node is offline at admission time.
      this.services.nodes.getOnlineExecutor(nodeId);
      const runId = createPrefixedId("run");
      const dispatchId = createPrefixedId("dsp");
      const alias = input.alias ?? profile?.id ?? effectiveRole;
      const now = Date.now();

      const agentCfg = this.services.agents.getAgentConfigRow(nodeId, effectiveAgentId);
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
      this.ctx.uow.run((tx) => {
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

        this.services.tasks.ensurePortLeaseInTx(nodeId, taskId, now);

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
            const delta = this.services.prompts.buildDeltaHandoffForSession(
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
            const fullHandoff = this.services.prompts.buildFullHandoffForTask(
              taskId,
              task.title,
              runId,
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
            this.db.insert(attachments).values(clonedRow).run();
            boundAttachments.push({
              record: this.services.attachments.mapAttachmentRow(clonedRow),
              storageRelPath: existingAtt.storageRelPath,
            });
          }
        }

        this.ctx.transitionTaskInTx(taskId, "active", {
          ...(effectiveRole === "lead"
            ? { defaultAgentId: effectiveAgentId, defaultModel: effectiveModel }
            : {}),
          updatedAt: now,
        });

        this.ctx.insertEventInTx({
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
    await this.services.outbox.flushNodeOutbox(admission.nodeId);
    const dispatchError = this.takeDispatchError(admission.runId);
    if (dispatchError) {
      throw dispatchError;
    }
    return this.getRun(admission.runId);
  }

  private readonly dispatchErrors = new Map<string, { error: unknown; at: number }>();

  /** Remembers a deterministic dispatch failure so a waiting `startRun` caller can rethrow it. */
  recordDispatchError(runId: string, error: unknown): void {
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
    };
    const boundAttachments = this.db
      .select()
      .from(attachments)
      .where(eq(attachments.runId, runId))
      .orderBy(asc(attachments.createdAt))
      .all()
      .map((row) => ({
        record: this.services.attachments.mapAttachmentRow(row),
        storageRelPath: row.storageRelPath,
      }));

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
    if (!input.parentRunId && !this.services.rewind.hasPreRunCheckpoint(runId)) {
      try {
        await this.services.rewind.captureTaskCheckpoint(taskId, runId, "pre_run");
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
    const claimed = this.ctx.uow.run((tx) => {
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
        this.ctx.transitionRunInTx(fresh, "starting", tokenPatch);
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
      ...(this.ctx.hubUrl ? { VAEL_HUB_URL: this.ctx.hubUrl } : {}),
    };

    const mcpServers: NodeMcpServerSpec[] = this.ctx.hubUrl
      ? [
          {
            name: "vael",
            command: process.execPath, // Absolute path required by ACP v2
            args: [this.ctx.mcpBinPath, "--hub-url", this.ctx.hubUrl, "--run-token", runToken],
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
        const caps = await this.services.agents.listOrchestrationCapabilities();
        const guidance = this.services.prompts.buildOrchestratorGuidanceFromCaps(caps, {
          agentId: effectiveAgentId,
          model: effectiveModel,
        });
        if (guidance) {
          prefixBlocks.push(guidance);
        }
      }
    }

    const referencedSkillsBlock = await this.services.prompts.buildReferencedSkillsBlock(
      taskId,
      nodeId,
      input.cwdScope ?? ".",
      input.prompt,
    );
    if (referencedSkillsBlock) {
      prefixBlocks.push(referencedSkillsBlock);
    }

    const referencedTasksBlock = this.services.prompts.buildReferencedTasksBlock(
      taskId,
      input.prompt,
    );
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
          ? { hubLocalPath: this.services.attachments.resolveAttachmentStoragePath(storageRelPath) }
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

  buildTranscriptJson(ctx: RunIngestionContext, fallbackSummary?: string): string {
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

  async failRunIfCurrent(runId: string, dispatchId: string, msg: string): Promise<void> {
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
      this.ctx.uow.run((tx) => {
        this.settleFailedRunInTx(current, { message: msg, transcriptJson, now });
        tx.afterCommit(() => this.releaseRunResources(runId));
      });
      this.ctx.runDetached(() => this.services.decisions.maybeWakeWaitingParents(current.taskId));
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
        this.ctx.uow.run(() => {
          const startedPatch = {
            providerSessionId: ev.providerSessionId,
            ...(nodeEventSeq !== undefined ? { lastNodeEventSeq: nodeEventSeq } : {}),
          };
          if (canTransitionRun(current.status, "running")) {
            this.ctx.transitionRunInTx(current, "running", startedPatch);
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
            syncedUntilSeq: this.ctx.getLatestTaskEventSeq(current.taskId),
            now,
          });

          // Cache live ACP configOptions/models on configured providers
          if (ev.configOptions && ev.configOptions.length > 0) {
            const cfgRow = this.services.agents.getAgentConfigRow(current.nodeId, current.agentId);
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
        this.ctx.uow.run(() => {
          if (nodeEventSeq !== undefined) {
            this.db
              .update(runs)
              .set({ lastNodeEventSeq: nodeEventSeq })
              .where(eq(runs.id, runId))
              .run();
          }
          this.ctx.insertEventInTx({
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
        this.ctx.uow.run(() => {
          if (nodeEventSeq !== undefined) {
            this.db
              .update(runs)
              .set({ lastNodeEventSeq: nodeEventSeq })
              .where(eq(runs.id, runId))
              .run();
          }
          this.ctx.insertEventInTx({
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
        this.ctx.uow.run((tx) => {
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
          this.ctx.transitionRunInTx(fresh, nextStatus, {
            ...(isSuspended
              ? { runTokenHash: null, endedAt: null }
              : terminalRunPatch(nextStatus === "cancelled" ? "cancelled" : "completed", now)),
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
              syncedUntilSeq: this.ctx.getLatestTaskEventSeq(current.taskId),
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
      const executor = this.ctx.executors.get(nodeId);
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
      this.ctx.runDetached(() => this.services.decisions.maybeWakeWaitingParents(taskToWake));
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
    this.ctx.emitTransient("vael.permissionRequest", req);
    this.ctx.dispatchPushAsync({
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
    const executor = this.ctx.executors.get(nodeId);
    if (!executor) return;

    const reportedMap = new Map<string, NodeManagedRunSummary>();
    for (const r of reportedRuns) {
      reportedMap.set(r.runId, r);
    }

    // Runs the node never accepted (start still queued in the outbox) are delivered by the outbox
    // after reconnect; they must not be mistaken for runs lost by a node restart.
    const undelivered = this.services.outbox.runIdsWithUndeliveredStart();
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

  getRun(runId: string): RunRecord {
    const row = this.db.select().from(runs).where(eq(runs.id, runId)).get();
    if (!row) {
      throw new VaelError("NOT_FOUND", `Run '${runId}' not found`);
    }
    const attMap = this.services.attachments.getAttachmentsByRunIds([row.id]);
    return this.mapRunRow(row, true, attMap.get(row.id) ?? []);
  }

  listRuns(taskId: string): RunRecord[] {
    const rows = this.db
      .select()
      .from(runs)
      .where(and(eq(runs.taskId, taskId), isNull(runs.supersededByRewindId)))
      .orderBy(asc(runs.createdAt), asc(runs.id))
      .all();
    const attMap = this.services.attachments.getAttachmentsByRunIds(rows.map((r) => r.id));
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
    const sliceAttMap = this.services.attachments.getAttachmentsByRunIds(
      sliceRows.map((r) => r.id),
    );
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

    const cancelled = await this.ctx.withTaskLock(initial.taskId, async () => {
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
      this.ctx.uow.run((tx) => {
        this.ctx.transitionRunInTx(run, "cancelled", {
          ...terminalRunPatch("cancelled", now),
          transcriptJson,
        });
        this.ctx.insertEventInTx({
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
      await this.services.outbox.flushNodeOutbox(cancelled.nodeId);
      this.ctx.runDetached(() => this.services.decisions.maybeWakeWaitingParents(cancelled.taskId));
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
    const originalAttachments =
      this.services.attachments.getAttachmentsByRunIds([original.id]).get(original.id) ?? [];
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

  getRunRewindPreview(
    ...args: Parameters<RewindService["getRunRewindPreview"]>
  ): ReturnType<RewindService["getRunRewindPreview"]> {
    return this.services.rewind.getRunRewindPreview(...args);
  }
  getUndoRewindPreview(
    ...args: Parameters<RewindService["getUndoRewindPreview"]>
  ): ReturnType<RewindService["getUndoRewindPreview"]> {
    return this.services.rewind.getUndoRewindPreview(...args);
  }
  rewindFromRun(
    ...args: Parameters<RewindService["rewindFromRun"]>
  ): ReturnType<RewindService["rewindFromRun"]> {
    return this.services.rewind.rewindFromRun(...args);
  }
  undoRewind(
    ...args: Parameters<RewindService["undoRewind"]>
  ): ReturnType<RewindService["undoRewind"]> {
    return this.services.rewind.undoRewind(...args);
  }
  waitForRuns(
    ...args: Parameters<DecisionService["waitForRuns"]>
  ): ReturnType<DecisionService["waitForRuns"]> {
    return this.services.decisions.waitForRuns(...args);
  }

  requestDecision(
    ...args: Parameters<DecisionService["requestDecision"]>
  ): ReturnType<DecisionService["requestDecision"]> {
    return this.services.decisions.requestDecision(...args);
  }
  getDecision(
    ...args: Parameters<DecisionService["getDecision"]>
  ): ReturnType<DecisionService["getDecision"]> {
    return this.services.decisions.getDecision(...args);
  }
  listDecisions(
    ...args: Parameters<DecisionService["listDecisions"]>
  ): ReturnType<DecisionService["listDecisions"]> {
    return this.services.decisions.listDecisions(...args);
  }
  respondDecision(
    ...args: Parameters<DecisionService["respondDecision"]>
  ): ReturnType<DecisionService["respondDecision"]> {
    return this.services.decisions.respondDecision(...args);
  }
  publishArtifact(
    ...args: Parameters<TaskService["publishArtifact"]>
  ): ReturnType<TaskService["publishArtifact"]> {
    return this.services.tasks.publishArtifact(...args);
  }
  listArtifacts(
    ...args: Parameters<TaskService["listArtifacts"]>
  ): ReturnType<TaskService["listArtifacts"]> {
    return this.services.tasks.listArtifacts(...args);
  }
  markTaskReady(
    ...args: Parameters<TaskService["markTaskReady"]>
  ): ReturnType<TaskService["markTaskReady"]> {
    return this.services.tasks.markTaskReady(...args);
  }
  closeTask(...args: Parameters<TaskService["closeTask"]>): ReturnType<TaskService["closeTask"]> {
    return this.services.tasks.closeTask(...args);
  }
  registerProcessGroup(
    ...args: Parameters<TaskService["registerProcessGroup"]>
  ): ReturnType<TaskService["registerProcessGroup"]> {
    return this.services.tasks.registerProcessGroup(...args);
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
  listOutboxCommands(
    ...args: Parameters<OutboxDispatcher["listOutboxCommands"]>
  ): ReturnType<OutboxDispatcher["listOutboxCommands"]> {
    return this.services.outbox.listOutboxCommands(...args);
  }
  flushOutbox(
    ...args: Parameters<OutboxDispatcher["flushOutbox"]>
  ): ReturnType<OutboxDispatcher["flushOutbox"]> {
    return this.services.outbox.flushOutbox(...args);
  }

  // --- Crash Recovery Reconciliation ---

  async reconcileNode(nodeId = this.ctx.localNodeId) {
    const executor = this.services.nodes.getOnlineExecutor(nodeId);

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

    this.ctx.uow.run(() => {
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

      this.ctx.insertEventInTx({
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

  mapRunIndexRow(row: typeof runs.$inferSelect, hasDecision: boolean): RunIndexItem {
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

  mapRunRow(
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
}
