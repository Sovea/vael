import path from "node:path";
import { fileURLToPath } from "node:url";
import { LocalInProcessNode } from "@vael/node";
import type {
  PushStatus,
  PushSubscribeInput,
  PushSubscriptionSummary,
  PushTestResult,
} from "@vael/shared";
import type Database from "better-sqlite3";
import type { Logger } from "pino";
import type { VaelDrizzleDb } from "./db/index.js";
import type { VaelPushService } from "./push.js";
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
import type { RunService } from "./services/run-service.js";
import type { ControlPlaneOptions } from "./services/support.js";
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

  private outboxTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: ControlPlaneOptions) {
    this.ctx = new ControlPlaneContext({
      ...options,
      mcpBinPath: options.mcpBinPath ?? defaultMcpBinPath(),
      disableLocalNode: Boolean(options.disableLocalNode && !options.localNode),
    });
    this.ctx.bind(this, createServices(this.ctx));
    this.services.outbox.registerHandler("start_run", (cmd, ex) =>
      this.services.runs.deliverStartRun(cmd, ex),
    );
    this.services.outbox.registerHandler("cancel_run", (cmd, ex) =>
      this.services.runs.deliverCancelRun(cmd, ex),
    );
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
    this.services.runs.reconcileOrphanedRunsOnStartup();
    if (!this.ctx.disableLocalNode && this.ctx.executors.has(this.ctx.localNodeId)) {
      await this.services.tasks.reconcileNode(this.ctx.localNodeId);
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

  stop(): void {
    if (this.outboxTimer) {
      clearInterval(this.outboxTimer);
      this.outboxTimer = null;
    }
    for (const timer of this.services.nodes.reattachGraceTimers.values()) {
      clearTimeout(timer);
    }
    this.services.nodes.reattachGraceTimers.clear();
    for (const runId of [...this.services.runs.runWaiters.keys()]) {
      this.services.runs.resolveRunWaiters(runId);
    }
    this.services.runs.runTokens.clear();
    this.services.runs.runContexts.clear();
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

  issueRunToken(
    ...args: Parameters<RunService["issueRunToken"]>
  ): ReturnType<RunService["issueRunToken"]> {
    return this.services.runs.issueRunToken(...args);
  }
  revokeTokensForRun(
    ...args: Parameters<RunService["revokeTokensForRun"]>
  ): ReturnType<RunService["revokeTokensForRun"]> {
    return this.services.runs.revokeTokensForRun(...args);
  }
  authenticateRunToken(
    ...args: Parameters<RunService["authenticateRunToken"]>
  ): ReturnType<RunService["authenticateRunToken"]> {
    return this.services.runs.authenticateRunToken(...args);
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
  listPendingPermissions(
    ...args: Parameters<RunService["listPendingPermissions"]>
  ): ReturnType<RunService["listPendingPermissions"]> {
    return this.services.runs.listPendingPermissions(...args);
  }
  respondRunPermission(
    ...args: Parameters<RunService["respondRunPermission"]>
  ): ReturnType<RunService["respondRunPermission"]> {
    return this.services.runs.respondRunPermission(...args);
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
  listProviderSessions(
    ...args: Parameters<RunService["listProviderSessions"]>
  ): ReturnType<RunService["listProviderSessions"]> {
    return this.services.runs.listProviderSessions(...args);
  }
  startRun(...args: Parameters<RunService["startRun"]>): ReturnType<RunService["startRun"]> {
    return this.services.runs.startRun(...args);
  }

  handleNodeRunEvent(
    ...args: Parameters<RunService["handleNodeRunEvent"]>
  ): ReturnType<RunService["handleNodeRunEvent"]> {
    return this.services.runs.handleNodeRunEvent(...args);
  }
  handleNodePermissionRequest(
    ...args: Parameters<RunService["handleNodePermissionRequest"]>
  ): ReturnType<RunService["handleNodePermissionRequest"]> {
    return this.services.runs.handleNodePermissionRequest(...args);
  }
  reattachRunsForNode(
    ...args: Parameters<RunService["reattachRunsForNode"]>
  ): ReturnType<RunService["reattachRunsForNode"]> {
    return this.services.runs.reattachRunsForNode(...args);
  }

  waitForRun(...args: Parameters<RunService["waitForRun"]>): ReturnType<RunService["waitForRun"]> {
    return this.services.runs.waitForRun(...args);
  }
  getRun(...args: Parameters<RunService["getRun"]>): ReturnType<RunService["getRun"]> {
    return this.services.runs.getRun(...args);
  }
  listRuns(...args: Parameters<RunService["listRuns"]>): ReturnType<RunService["listRuns"]> {
    return this.services.runs.listRuns(...args);
  }
  listRunsPage(
    ...args: Parameters<RunService["listRunsPage"]>
  ): ReturnType<RunService["listRunsPage"]> {
    return this.services.runs.listRunsPage(...args);
  }
  cancelRun(...args: Parameters<RunService["cancelRun"]>): ReturnType<RunService["cancelRun"]> {
    return this.services.runs.cancelRun(...args);
  }
  retryRun(...args: Parameters<RunService["retryRun"]>): ReturnType<RunService["retryRun"]> {
    return this.services.runs.retryRun(...args);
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
  verifyDispatchFence(
    ...args: Parameters<RunService["verifyDispatchFence"]>
  ): ReturnType<RunService["verifyDispatchFence"]> {
    return this.services.runs.verifyDispatchFence(...args);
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
  reconcileNode(
    ...args: Parameters<TaskService["reconcileNode"]>
  ): ReturnType<TaskService["reconcileNode"]> {
    return this.services.tasks.reconcileNode(...args);
  }
  listEvents(
    ...args: Parameters<ControlPlaneContext["listEvents"]>
  ): ReturnType<ControlPlaneContext["listEvents"]> {
    return this.ctx.listEvents(...args);
  }
}
