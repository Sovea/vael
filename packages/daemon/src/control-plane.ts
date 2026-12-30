import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSyncTranslator } from "@vael/i18n/sync";
import {
  LEGACY_LOCAL_NODE_ID,
  LocalInProcessNode,
  resolveOrCreateMachineIdentitySync,
} from "@vael/node";
import type {
  AgentCatalogEntry,
  AgentConfigInput,
  AgentInstallResult,
  AgentProbeResult,
  AgentProfile,
  ArtifactRecord,
  AttachmentRecord,
  AttachmentSource,
  AuthSessionState,
  BrowseDirectoryInput,
  BrowseDirectoryResult,
  ClientSyncDelta,
  ClientSyncMode,
  ClientSyncSelectedTaskDelta,
  ClientSyncStaleDomains,
  CloneRepoInput,
  CloseTaskInput,
  ConnectNodeInput,
  CounselOptions,
  CounselRecord,
  CreateRepoInput,
  CreateTaskInput,
  CreateTerminalInput,
  DecisionRecord,
  DeleteTaskInput,
  EnqueueMessageInput,
  ExchangeHubPairingCodeInput,
  ExchangeHubPairingCodeResult,
  ForkTaskInput,
  ForkTaskResult,
  GlobalSettings,
  GlobalSettingsPatch,
  GlobalSkillRecord,
  HubDrainStatus,
  HubPairingCodeRecord,
  ListTaskFilesInput,
  MountGitStatus,
  MountTaskRepoInput,
  NodeCapability,
  NodeConnectionMode,
  NodeDescriptor,
  NodeDrainRequest,
  NodeDrainResult,
  NodeExecutor,
  NodeListTaskFilesResult,
  NodeManagedRunSummary,
  NodeProxyConfig,
  NodeProxyTestInput,
  NodeProxyTestResult,
  NodePruneMergedBranchesResult,
  NodeReadTaskFileRawResult,
  NodeReadTaskFileResult,
  NodeRecord,
  NodeRetargetMountResult,
  NodeSelfUpdateRequest,
  NodeSelfUpdateResult,
  NodeTerminalAttachResult,
  NormalizedRunEvent,
  OrchestratorPreview,
  OrchestratorStats,
  OutboxCommandRecord,
  PendingElicitationRequest,
  PendingPermissionRequest,
  ProbeNodeEndpointsInput,
  ProbeNodeEndpointsResponse,
  ProcessGroupRecord,
  ProviderSessionRecord,
  PublishArtifactInput,
  PushStatus,
  PushSubscribeInput,
  PushSubscriptionSummary,
  PushTestResult,
  QueuedMessageRecord,
  ReadTaskFileInput,
  RegisterRepoInput,
  RelayAuthCallbackInput,
  RelayAuthCallbackResult,
  ReopenTaskRestoredMount,
  ReopenTaskSkippedMount,
  RepoCoChangeNeighbor,
  RepoEdgeRecord,
  RepoRefsResult,
  RepoWithLocations,
  RequestDecisionInput,
  RespondAuthElicitationInput,
  RespondDecisionInput,
  RespondPermissionInput,
  RespondRunElicitationInput,
  RetargetTaskMountInput,
  ReviewRecord,
  RewindRunInput,
  RunLiveSnapshot,
  RunRecord,
  RunRewindPreview,
  RunStatus,
  SeekCounselInput,
  StartAgentAuthInput,
  StartReviewInput,
  StartRunInput,
  SteerTaskInput,
  SupersedeDecisionInput,
  SystemStorageReport,
  TaskDetail,
  TaskForkSummaryResult,
  TaskRepoDiff,
  TaskRepoRecord,
  TaskRewindRecord,
  TaskStatus,
  TerminalSessionRecord,
  UndoRewindPreview,
  UpdateNodeInput,
  UpdateQueuedMessageInput,
  UpdateRepoInput,
  UpdateRunPermissionModeInput,
  UpdateRunPermissionModeResult,
  UpdateTaskInput,
  UpsertAgentProfileInput,
  VaelEvent,
  WaitRunsInput,
} from "@vael/shared";
import { BRAND, readBrandEnv, VaelError } from "@vael/shared";
import type Database from "better-sqlite3";
import type { Logger } from "pino";
import {
  type CompactVaelDatabaseOptions,
  type CompactVaelDatabaseResult,
  findExistingInProcessNodeId,
  getSchemaStatus,
  type RemapNodeIdResult,
  remapNodeIdInDatabase,
  type VaelDrizzleDb,
} from "./db/index.js";
import type { HistoryReadField } from "./handoff.js";
import type { VaelPushService } from "./push.js";
import { ControlPlaneContext } from "./services/context.js";
import type {
  ConnectRemoteNodeResult,
  OutboundNodeLink,
  UnpairNodeResult,
} from "./services/node-registry.js";
import { createServices, type ServiceRegistry } from "./services/registry.js";
import type {
  ControlPlaneOptions,
  EventListener,
  MountTaskRepoDetailedResult,
  RunTokenClaims,
  StartRunInternalOptions,
  TransientListener,
} from "./services/support.js";

export type {
  ControlPlaneOptions,
  EventListener,
  MountTaskRepoDetailedResult,
  RunTokenClaims,
  TransientListener,
} from "./services/support.js";

function defaultMcpBinPath(): string {
  const override = readBrandEnv("MCP_BIN")?.trim();
  if (override) return path.resolve(override);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const bundledCandidate = path.join(here, "mcp.js");
  if (existsSync(bundledCandidate)) {
    return bundledCandidate;
  }
  return path.resolve(here, "../../mcp/dist/bin.js");
}

export class VaelControlPlane {
  readonly sqlite: Database.Database;
  readonly db: VaelDrizzleDb;
  readonly dataDir: string;
  readonly logger: Logger;
  readonly pushService: VaelPushService;

  private readonly ctx: ControlPlaneContext;
  private readonly initOptions: ControlPlaneOptions;

  private outboxTimer: ReturnType<typeof setInterval> | null = null;
  private dbMaintenanceTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: ControlPlaneOptions) {
    this.initOptions = { ...options };
    this.ctx = new ControlPlaneContext({
      ...options,
      mcpBinPath: options.mcpBinPath ?? defaultMcpBinPath(),
      disableLocalNode: Boolean(options.disableLocalNode && !options.localNode),
    });
    this.ctx.bind(createServices(this.ctx));
    // Outbox command semantics live with their owning services.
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
      const existingLocalId = findExistingInProcessNodeId(this.sqlite);
      this.ctx.localNodeId =
        options.localNodeId ??
        existingLocalId ??
        resolveOrCreateMachineIdentitySync({ dataDir: this.dataDir }).nodeId;
      this.ctx.enableMockAgent =
        options.enableMockAgent ?? readBrandEnv("ENABLE_MOCK_AGENT") === "1";
    } else {
      let localExecutor: NodeExecutor;
      if (options.localNode) {
        localExecutor = options.localNode;
      } else {
        const existingLocalId = findExistingInProcessNodeId(this.sqlite);
        const resolvedLocalNodeId =
          options.localNodeId ??
          existingLocalId ??
          resolveOrCreateMachineIdentitySync({ dataDir: this.dataDir }).nodeId;
        if (resolvedLocalNodeId !== LEGACY_LOCAL_NODE_ID) {
          resolveOrCreateMachineIdentitySync({
            dataDir: this.dataDir,
            preferredNodeId: resolvedLocalNodeId,
          });
        }
        localExecutor = new LocalInProcessNode({
          nodeId: resolvedLocalNodeId,
          dataDir: this.dataDir,
          enableMockAgent: options.enableMockAgent,
          logger: this.ctx.logger.child({ component: "local-node" }),
        });
      }
      this.ctx.enableMockAgent =
        options.enableMockAgent ??
        (localExecutor.descriptor.agents.includes("mock") ||
          readBrandEnv("ENABLE_MOCK_AGENT") === "1");
      this.ctx.localNodeId = localExecutor.descriptor.id;
      if (
        "setFallbackHandoffResolver" in localExecutor &&
        typeof localExecutor.setFallbackHandoffResolver === "function"
      ) {
        (
          localExecutor as {
            setFallbackHandoffResolver: (
              fn: (runId: string, dispatchId: string) => string | null,
            ) => void;
          }
        ).setFallbackHandoffResolver((runId, dispatchId) =>
          this.getRunFallbackHandoff(runId, dispatchId),
        );
      }
      this.services.nodes.registerNodeExecutor(localExecutor, { preserveHubMetadata: true });
    }
  }

  get localNodeId(): string {
    return this.ctx.localNodeId;
  }

  private get services(): ServiceRegistry {
    return this.ctx.services;
  }

  get integrations() {
    return this.services.integrations;
  }

  get bots() {
    return this.services.bots;
  }

  getRunFallbackHandoff(runId: string, dispatchId: string): string | null {
    return this.services.runs.getRunFallbackHandoff(runId, dispatchId);
  }

  remapNodeId(fromNodeId: string, toNodeId: string): RemapNodeIdResult {
    const trimmedFrom = fromNodeId.trim();
    if (this.ctx.executors.has(trimmedFrom)) {
      throw new VaelError(
        "CONFLICT",
        `Cannot remap active online node '${trimmedFrom}'; disconnect or stop it first.`,
      );
    }
    const result = remapNodeIdInDatabase(this.sqlite, fromNodeId, toNodeId);
    if (this.ctx.localNodeId === result.fromNodeId) {
      this.ctx.localNodeId = result.toNodeId;
    }
    return result;
  }

  getRuntimeHealth(): {
    mode: "hub-only" | "embedded";
    localNodeId: string | null;
    draining: boolean;
    nodes: number;
    onlineNodes: number;
    activeRuns: number;
    schemaEpoch: number;
    appliedMigrations: number;
  } {
    const allNodes = this.services.nodes.listNodes();
    const onlineNodes = allNodes.filter((n) => n.status === "online").length;
    const activeRunsRow = this.sqlite
      .prepare("SELECT COUNT(*) as cnt FROM runs WHERE status IN ('queued', 'starting', 'running')")
      .get() as { cnt: number } | undefined;
    const schemaStatus = getSchemaStatus(this.sqlite);
    return {
      mode: this.ctx.disableLocalNode ? "hub-only" : "embedded",
      localNodeId: this.ctx.disableLocalNode ? null : this.ctx.localNodeId,
      draining: this.ctx.hubDraining,
      nodes: allNodes.length,
      onlineNodes,
      activeRuns: activeRunsRow?.cnt ?? 0,
      schemaEpoch: schemaStatus.breakingEpoch,
      appliedMigrations: schemaStatus.appliedCount,
    };
  }

  setHubDraining(draining: boolean): void {
    this.ctx.setHubDraining(draining);
  }

  setHubDrainRestartHandler(
    handler:
      | ((info: { reason: "restart" | "update"; targetVersion: string | null }) => void)
      | null,
  ): void {
    this.ctx.setHubDrainRestartHandler(handler);
  }

  getHubDrainStatus(): HubDrainStatus {
    return this.ctx.getHubDrainStatus();
  }

  scheduleHubDrainRestart(options: {
    reason: "restart" | "update";
    targetVersion?: string | null;
    waitForIdle?: boolean;
    triggerExit?: boolean;
    onReady?: () => void;
  }): HubDrainStatus {
    return this.ctx.scheduleHubDrainRestart(options);
  }

  cancelHubDrainRestart(): HubDrainStatus {
    return this.ctx.cancelHubDrainRestart();
  }

  setHubUrl(url: string): void {
    this.ctx.setHubUrl(url);
  }

  getHubUrl(): string | null {
    return this.ctx.getHubUrl();
  }

  async start(): Promise<void> {
    this.services.outbox.recoverInFlightOutboxCommands();
    this.services.runRecovery.reconcileOrphanedRunsOnStartup();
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

    if (!this.dbMaintenanceTimer) {
      this.dbMaintenanceTimer = setInterval(() => {
        if (!this.sqlite.open) return;
        try {
          this.sqlite.pragma("wal_checkpoint(PASSIVE)");
          this.sqlite.pragma("incremental_vacuum(256)");
        } catch {
          // Best-effort background maintenance.
        }
      }, 15 * 60_000);
      this.dbMaintenanceTimer.unref();
    }
  }

  private stopBackgroundServices(): void {
    if (this.outboxTimer) {
      clearInterval(this.outboxTimer);
      this.outboxTimer = null;
    }
    if (this.dbMaintenanceTimer) {
      clearInterval(this.dbMaintenanceTimer);
      this.dbMaintenanceTimer = null;
    }
    this.services.bots.stop();
    this.services.titles.dispose();
  }

  stop(): void {
    this.stopBackgroundServices();
    void this.services.nodes.dispose().catch(() => {});
    this.services.runRecovery.dispose();
    this.services.runs.dispose();
    this.ctx.dbHandle.close();
  }

  /**
   * Gracefully shuts down the control plane and waits for local/remote node executors
   * (including warm ACP interactive & utility child process pools) to exit before closing SQLite.
   */
  async stopAsync(): Promise<void> {
    this.stopBackgroundServices();
    await this.services.nodes.dispose();
    this.services.runRecovery.dispose();
    this.services.runs.dispose();
    this.ctx.dbHandle.close();
  }

  /**
   * Creates a fresh `VaelControlPlane` bound to the same `dataDir` and runtime configuration
   * after an in-place Hub bundle import. Intentionally drops any pinned `localNode` / `localNodeId`
   * so the reloaded instance adopts the imported database and persistent `machine-identity.json`.
   */
  recreateForReload(): VaelControlPlane {
    const { localNode: _ignoredNode, localNodeId: _ignoredNodeId, ...rest } = this.initOptions;
    return new VaelControlPlane({
      ...rest,
      hubUrl: this.getHubUrl() ?? rest.hubUrl,
    });
  }

  subscribe(listener: EventListener): () => void {
    return this.ctx.subscribe(listener);
  }

  subscribeTransient(listener: TransientListener): () => void {
    return this.ctx.subscribeTransient(listener);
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

  updatePushLocale(endpoint: string, locale: string): { updated: boolean } {
    return { updated: this.pushService.updateSubscriptionLocale(endpoint, locale) };
  }

  sendTestPush(): Promise<PushTestResult> {
    const enTr = createSyncTranslator("en", BRAND);
    return this.pushService.sendNotification({
      title: enTr.t("push.test.title"),
      body: enTr.t("push.test.body"),
      localize: (locale) => {
        const tr = createSyncTranslator(locale, BRAND);
        return {
          title: tr.t("push.test.title"),
          body: tr.t("push.test.body"),
        };
      },
      tag: `${BRAND.cli}-test`,
      badgeCount: this.ctx.computeAttentionBadgeCount(),
      url: "/",
    });
  }

  getLatestEventSeq(): number {
    return this.ctx.getLatestEventSeq();
  }

  getSyncEpoch(): string {
    return this.ctx.getSyncEpoch();
  }

  rotateSyncEpoch(): string {
    return this.ctx.rotateSyncEpoch();
  }

  countEventsSince(sinceSeq: number): number {
    return this.ctx.countEventsSince(sinceSeq);
  }

  issueRunToken(claims: RunTokenClaims, token?: string): string {
    return this.services.runs.issueRunToken(claims, token);
  }

  revokeTokensForRun(runId: string): void {
    this.services.runs.revokeTokensForRun(runId);
  }

  authenticateRunToken(token: string): RunTokenClaims {
    return this.services.runs.authenticateRunToken(token);
  }

  registerNodeExecutor(
    executor: NodeExecutor,
    options?: {
      draining?: boolean;
      activeRuns?: NodeManagedRunSummary[];
      connectionMode?: NodeConnectionMode;
      endpointUrl?: string | null;
      preserveHubMetadata?: boolean;
    },
  ): NodeRecord {
    return this.services.nodes.registerNodeExecutor(executor, options);
  }

  markNodeIncompatible(
    desc: NodeDescriptor,
    reason: string,
    options?: {
      connectionMode?: NodeConnectionMode;
      endpointUrl?: string | null;
    },
  ): NodeRecord {
    return this.services.nodes.markNodeIncompatible(desc, reason, options);
  }

  hasNodeCapability(nodeId: string, capability: NodeCapability | string): boolean {
    return this.services.nodes.hasNodeCapability(nodeId, capability);
  }

  assertNodeCapability(
    nodeId: string,
    capability: NodeCapability | string,
    featureLabel: string,
  ): void {
    this.services.nodes.assertNodeCapability(nodeId, capability, featureLabel);
  }

  updateRemoteNode(nodeId: string, input: NodeSelfUpdateRequest): Promise<NodeSelfUpdateResult> {
    return this.services.nodes.updateRemoteNode(nodeId, input);
  }

  probeNodeEndpoints(input: ProbeNodeEndpointsInput): Promise<ProbeNodeEndpointsResponse> {
    return this.services.nodes.probeNodeEndpoints(input.urls);
  }

  connectRemoteNode(input: ConnectNodeInput): Promise<ConnectRemoteNodeResult> {
    return this.services.nodes.connectRemoteNode(input);
  }

  updateNode(
    nodeId: string,
    input: UpdateNodeInput,
  ): { node: NodeRecord; endpointChanged: boolean } {
    return this.services.nodes.updateNode(nodeId, input);
  }

  testNodeProxy(nodeId: string, input?: NodeProxyTestInput): Promise<NodeProxyTestResult> {
    return this.services.nodes.testNodeProxy(nodeId, input);
  }

  getLocalNodeProxyConfig(): NodeProxyConfig {
    return this.services.nodes.getNodeProxyConfig(this.ctx.localNodeId);
  }

  unpairNode(nodeId: string): UnpairNodeResult {
    return this.services.nodes.unpairNode(nodeId);
  }

  issueHubPairingCode(ttlSeconds?: number): HubPairingCodeRecord {
    return this.services.nodes.issueHubPairingCode(ttlSeconds);
  }

  exchangeHubPairingCode(input: ExchangeHubPairingCodeInput): ExchangeHubPairingCodeResult {
    return this.services.nodes.exchangeHubPairingCode(input);
  }

  authenticateInboundNodeToken(token: string | null | undefined): string | null {
    return this.services.nodes.authenticateInboundNodeToken(token);
  }

  listOutboundNodeLinks(): OutboundNodeLink[] {
    return this.services.nodes.listOutboundNodeLinks();
  }

  getOutboundNodeLink(nodeId: string): OutboundNodeLink | null {
    return this.services.nodes.getOutboundNodeLink(nodeId);
  }

  setNodeLastError(nodeId: string, errorMessage: string | null): void {
    this.services.nodes.setNodeLastError(nodeId, errorMessage);
  }

  setNodeDraining(nodeId: string): NodeRecord {
    return this.services.nodes.setNodeDraining(nodeId);
  }

  setNodeOnline(nodeId: string): NodeRecord {
    return this.services.nodes.setNodeOnline(nodeId);
  }

  drainNode(nodeId: string, input?: NodeDrainRequest): Promise<NodeDrainResult> {
    return this.services.nodes.drainNode(nodeId, input);
  }

  touchNodeHeartbeat(nodeId: string): void {
    this.services.nodes.touchNodeHeartbeat(nodeId);
  }

  isCurrentExecutor(nodeId: string, executor: NodeExecutor): boolean {
    return this.services.nodes.isCurrentExecutor(nodeId, executor);
  }

  setNodeOffline(nodeId: string): NodeRecord {
    return this.services.nodes.setNodeOffline(nodeId);
  }

  getNode(nodeId: string): NodeRecord {
    return this.services.nodes.getNode(nodeId);
  }

  listNodes(): NodeRecord[] {
    return this.services.nodes.listNodes();
  }

  getSettings(): GlobalSettings {
    return this.services.agents.getSettings();
  }

  undoAutomaticLead(): GlobalSettings {
    return this.services.agents.undoAutomaticLead();
  }

  updateSettings(patch: GlobalSettingsPatch): GlobalSettings {
    return this.services.agents.updateSettings(patch);
  }

  listAgents(options?: {
    nodeId?: string;
    refreshRegistry?: boolean;
  }): Promise<AgentCatalogEntry[]> {
    return this.services.agents.listAgents(options);
  }

  configureAgent(
    agentId: string,
    input: AgentConfigInput,
  ): {
    nodeId: string;
    agentId: string;
  } {
    return this.services.agents.configureAgent(agentId, input);
  }

  unconfigureAgent(
    agentId: string,
    nodeId?: string,
  ): {
    nodeId: string;
    agentId: string;
  } {
    return this.services.agents.unconfigureAgent(agentId, nodeId);
  }

  installAgent(agentId: string, nodeId?: string): Promise<AgentInstallResult> {
    return this.services.agents.installAgent(agentId, nodeId);
  }

  probeAgent(agentId: string, nodeId?: string): Promise<AgentProbeResult> {
    return this.services.agents.probeAgent(agentId, nodeId);
  }

  setupAgent(
    agentId: string,
    nodeId?: string,
  ): Promise<{
    installed: AgentInstallResult | null;
    probe: AgentProbeResult;
    agent: AgentCatalogEntry | null;
  }> {
    return this.services.agents.setupAgent(agentId, nodeId);
  }

  cancelAgentSetup(agentId: string, nodeId?: string): Promise<{ cancelled: boolean }> {
    return this.services.agents.cancelAgentSetup(agentId, nodeId);
  }

  listActiveAgentSetupProgress(nodeId?: string) {
    return this.services.agents.listActiveSetupProgress(nodeId);
  }

  startAgentAuth(agentId: string, input: StartAgentAuthInput): Promise<AuthSessionState> {
    return this.services.agents.startAgentAuth(agentId, input);
  }

  getAuthSession(sessionId: string): AuthSessionState {
    return this.services.agents.getAuthSession(sessionId);
  }

  respondAgentAuth(
    sessionId: string,
    input: RespondAuthElicitationInput,
  ): Promise<AuthSessionState> {
    return this.services.agents.respondAgentAuth(sessionId, input);
  }

  relayAgentAuthCallback(
    sessionId: string,
    input: RelayAuthCallbackInput,
  ): Promise<{
    result: RelayAuthCallbackResult;
    session: AuthSessionState;
  }> {
    return this.services.agents.relayAgentAuthCallback(sessionId, input);
  }

  cancelAgentAuth(sessionId: string): Promise<AuthSessionState> {
    return this.services.agents.cancelAgentAuth(sessionId);
  }

  logoutAgent(agentId: string, nodeId?: string): Promise<AgentProbeResult> {
    return this.services.agents.logoutAgent(agentId, nodeId);
  }

  listGlobalSkills(nodeId?: string): Promise<GlobalSkillRecord[]> {
    return this.services.agents.listGlobalSkills(nodeId);
  }

  browseNodeDirectory(input: BrowseDirectoryInput): Promise<BrowseDirectoryResult> {
    return this.services.repos.browseNodeDirectory(input);
  }

  cloneAndRegisterRepo(input: CloneRepoInput): Promise<RepoWithLocations> {
    return this.services.repos.cloneAndRegisterRepo(input);
  }

  createAndRegisterRepo(input: CreateRepoInput): Promise<RepoWithLocations> {
    return this.services.repos.createAndRegisterRepo(input);
  }

  registerLocalOrRemoteRepo(input: RegisterRepoInput): Promise<RepoWithLocations> {
    return this.services.repos.registerLocalOrRemoteRepo(input);
  }

  registerRepo(input: RegisterRepoInput): RepoWithLocations {
    return this.services.repos.registerRepo(input);
  }

  updateRepo(repoIdOrSlug: string, input: UpdateRepoInput): RepoWithLocations {
    return this.services.repos.updateRepo(repoIdOrSlug, input);
  }

  deleteRepo(repoIdOrSlug: string): {
    deleted: boolean;
    id: string;
  } {
    return this.services.repos.deleteRepo(repoIdOrSlug);
  }

  removeRepoLocation(repoIdOrSlug: string, nodeId: string): RepoWithLocations {
    return this.services.repos.removeRepoLocation(repoIdOrSlug, nodeId);
  }

  getRepo(repoIdOrSlug: string): RepoWithLocations {
    return this.services.repos.getRepo(repoIdOrSlug);
  }

  listRepos(query?: string): RepoWithLocations[] {
    return this.services.repos.listRepos(query);
  }

  listRepoEdges(repoIdOrSlug?: string): RepoEdgeRecord[] {
    return this.services.repos.listRepoEdges(repoIdOrSlug);
  }

  searchReposWithTopology(query?: string): {
    repos: Array<RepoWithLocations & { coChangedWith: RepoCoChangeNeighbor[] }>;
  } {
    return this.services.repos.searchReposWithTopology(query);
  }

  createTask(input: CreateTaskInput): Promise<TaskDetail> {
    return this.services.tasks.createTask(input);
  }

  updateTask(taskId: string, input: UpdateTaskInput): TaskDetail {
    return this.services.tasks.updateTask(taskId, input);
  }

  regenerateTaskTitle(taskId: string): Promise<{ task: TaskDetail; updated: boolean }> {
    return this.services.titles.regenerateTaskTitle(taskId);
  }

  getTask(
    taskId: string,
    options?: {
      runLimit?: number;
      includeRunIndex?: boolean;
      summary?: boolean;
      targetRunId?: string;
      compactTools?: boolean;
    },
  ): TaskDetail {
    return this.services.tasks.getTask(taskId, options);
  }

  listTasks(
    status?: TaskStatus,
    options?: {
      summary?: boolean;
    },
  ): TaskDetail[] {
    return this.services.tasks.listTasks(status, options);
  }

  getInbox(): {
    needsAttention: TaskDetail[];
    needsDecision: TaskDetail[];
    failed: TaskDetail[];
    active: TaskDetail[];
  } {
    return this.services.tasks.getInbox();
  }

  mountTaskRepoDetailed(
    taskId: string,
    input: MountTaskRepoInput,
    refs?: {
      runId?: string | null;
    },
  ): Promise<MountTaskRepoDetailedResult> {
    return this.services.tasks.mountTaskRepoDetailed(taskId, input, refs);
  }

  listTaskFiles(taskId: string, input: ListTaskFilesInput): Promise<NodeListTaskFilesResult> {
    return this.services.tasks.listTaskFiles(taskId, input);
  }

  readTaskFile(taskId: string, input: ReadTaskFileInput): Promise<NodeReadTaskFileResult> {
    return this.services.tasks.readTaskFile(taskId, input);
  }

  readTaskFileRaw(
    taskId: string,
    input: { filePath: string; nodeId?: string; maxBytes?: number; ifNoneMatch?: string },
  ): Promise<NodeReadTaskFileRawResult> {
    return this.services.tasks.readTaskFileRaw(taskId, input);
  }

  openTaskTerminal(taskId: string, input: CreateTerminalInput): Promise<TerminalSessionRecord> {
    return this.services.tasks.openTaskTerminal(taskId, input);
  }

  listTaskTerminals(taskId: string): Promise<TerminalSessionRecord[]> {
    return this.services.tasks.listTaskTerminals(taskId);
  }

  resolveTerminalExecutor(
    taskId: string,
    sessionId: string,
  ): Promise<{
    nodeId: string;
    executor: NodeExecutor;
  }> {
    return this.services.tasks.resolveTerminalExecutor(taskId, sessionId);
  }

  attachTaskTerminal(
    taskId: string,
    sessionId: string,
  ): Promise<{
    attach: NodeTerminalAttachResult;
    executor: NodeExecutor;
  }> {
    return this.services.tasks.attachTaskTerminal(taskId, sessionId);
  }

  closeTaskTerminal(taskId: string, sessionId: string): Promise<void> {
    return this.services.tasks.closeTaskTerminal(taskId, sessionId);
  }

  mountTaskRepo(taskId: string, input: MountTaskRepoInput): Promise<TaskRepoRecord> {
    return this.services.tasks.mountTaskRepo(taskId, input);
  }

  listRepoRefs(
    repoRef: string,
    options?: {
      nodeId?: string;
      fetchRemote?: boolean;
      excludeTaskId?: string;
    },
  ): Promise<RepoRefsResult> {
    return this.services.tasks.listRepoRefs(repoRef, options);
  }

  retargetTaskMount(
    taskId: string,
    mountSlug: string,
    input: RetargetTaskMountInput,
  ): Promise<{
    mount: TaskRepoRecord;
    result: NodeRetargetMountResult;
  }> {
    return this.services.tasks.retargetTaskMount(taskId, mountSlug, input);
  }

  getTaskDiff(taskId: string, options?: { includePatches?: boolean }): Promise<TaskRepoDiff[]> {
    return this.services.tasks.getTaskDiff(taskId, options);
  }

  getTaskGitStatus(taskId: string): Promise<MountGitStatus[]> {
    return this.services.tasks.getTaskGitStatus(taskId);
  }

  listPendingPermissions(taskId?: string): PendingPermissionRequest[] {
    return this.services.runs.listPendingPermissions(taskId);
  }

  respondRunPermission(
    runId: string,
    requestId: string,
    response: RespondPermissionInput,
  ): Promise<{
    ok: boolean;
  }> {
    return this.services.runs.respondRunPermission(runId, requestId, response);
  }

  listPendingElicitations(taskId?: string): PendingElicitationRequest[] {
    return this.services.runs.listPendingElicitations(taskId);
  }

  respondRunElicitation(
    runId: string,
    requestId: string,
    response: RespondRunElicitationInput,
  ): Promise<{
    ok: boolean;
  }> {
    return this.services.runs.respondRunElicitation(runId, requestId, response);
  }

  updateRunPermissionMode(
    runId: string,
    input: UpdateRunPermissionModeInput,
  ): Promise<UpdateRunPermissionModeResult> {
    return this.services.runs.updateRunPermissionMode(runId, input);
  }

  unmountTaskRepo(
    taskId: string,
    mountSlug: string,
    deleteBranch?: boolean,
    options?: { mountId?: string; nodeId?: string },
  ): Promise<void> {
    return this.services.tasks.unmountTaskRepo(taskId, mountSlug, deleteBranch, options);
  }

  listProfiles(options?: { enabledOnly?: boolean }): AgentProfile[] {
    return this.services.agents.listProfiles(options);
  }

  getProfile(profileId: string): AgentProfile {
    return this.services.agents.getProfile(profileId);
  }

  upsertProfile(input: UpsertAgentProfileInput): AgentProfile {
    return this.services.agents.upsertProfile(input);
  }

  deleteProfile(profileId: string): {
    deleted: boolean;
    id: string;
  } {
    return this.services.agents.deleteProfile(profileId);
  }

  listOrchestrationCapabilities() {
    return this.services.agents.listOrchestrationCapabilities();
  }

  getOrchestratorPreview(): Promise<OrchestratorPreview> {
    return this.services.agents.getOrchestratorPreview();
  }

  getOrchestratorStats(windowDays?: number): OrchestratorStats {
    return this.services.stats.getStats(windowDays);
  }

  startReview(taskId: string, input: StartReviewInput): Promise<ReviewRecord> {
    return this.services.reviews.startManualReview(taskId, input.mountSlug, input.mountId);
  }

  handReviewToLead(reviewId: string): Promise<ReviewRecord> {
    return this.services.reviews.handToLead(reviewId);
  }

  dismissReview(reviewId: string): ReviewRecord {
    return this.services.reviews.dismiss(reviewId);
  }

  isAdviserRun(runId: string): boolean {
    return this.services.runs.getRunSummary(runId)?.triggerKind === "counsel";
  }

  getCounselOptions(taskId: string): Promise<CounselOptions> {
    return this.services.counsel.getOptions(taskId);
  }

  seekCounsel(taskId: string, input: SeekCounselInput): Promise<CounselRecord> {
    return this.services.counsel.seek(taskId, input);
  }

  weighCounsel(counselId: string): Promise<CounselRecord> {
    return this.services.counsel.weigh(counselId);
  }

  dismissCounsel(counselId: string): CounselRecord {
    return this.services.counsel.dismiss(counselId);
  }

  createAttachment(input: {
    buffer: Buffer;
    name?: string;
    mimeType?: string;
    source?: AttachmentSource;
    maxBytes?: number;
  }): Promise<AttachmentRecord> {
    return this.services.attachments.createAttachment(input);
  }

  createAttachmentFromStream(input: {
    stream: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>;
    name?: string;
    mimeType?: string;
    source?: AttachmentSource;
    maxBytes?: number;
  }): Promise<AttachmentRecord> {
    return this.services.attachments.createAttachmentFromStream(input);
  }

  getAttachment(attachmentId: string): AttachmentRecord {
    return this.services.attachments.getAttachment(attachmentId);
  }

  openAttachmentFile(
    attachmentId: string,
    options?: {
      requiredTaskId?: string;
    },
  ): Promise<{
    record: AttachmentRecord;
    filePath: string;
    sizeBytes: number;
  }> {
    return this.services.attachments.openAttachmentFile(attachmentId, options);
  }

  readAttachmentContent(
    attachmentId: string,
    options?: {
      requiredTaskId?: string;
    },
  ): Promise<{
    record: AttachmentRecord;
    buffer: Buffer;
  }> {
    return this.services.attachments.readAttachmentContent(attachmentId, options);
  }

  discardAttachment(attachmentId: string): Promise<{
    removed: boolean;
  }> {
    return this.services.attachments.discardAttachment(attachmentId);
  }

  discardAttachmentsBatch(ids: readonly string[]): Promise<{
    removedIds: string[];
    skippedIds: string[];
  }> {
    return this.services.attachments.discardAttachmentsBatch(ids);
  }

  pruneOrphanAttachments(maxAgeMs?: number): Promise<number> {
    return this.services.attachments.pruneOrphanAttachments(maxAgeMs);
  }

  listTasksForMcp(options?: {
    query?: string;
    repoSlug?: string;
    status?: string;
    limit?: number;
  }): {
    totalMatching: number;
    tasks: {
      id: string;
      title: string;
      status: string;
      urlPath: string;
      link: string;
      repos: string[];
      turnCount: number;
      createdAt: number;
      updatedAt: number;
    }[];
  } {
    return this.services.prompts.listTasksForMcp(options);
  }

  readTaskHistory(
    taskId: string,
    options?: {
      runId?: string;
      field?: HistoryReadField;
      includeTools?: boolean;
      textOffset?: number;
      maxChars?: number;
      limit?: number;
    },
  ):
    | {
        totalChars: number;
        textOffset: number;
        nextTextOffset: number | null;
        text: string;
        taskId: string;
        taskTitle: string;
        taskStatus: string;
        link: string;
        runUrlPath: string;
        runLink: string;
        runId: string;
        turnNumber: number;
        agentId: string;
        model: string;
        status: string;
        field: HistoryReadField;
        urlPath?: undefined;
        repos?: undefined;
        totalTurns?: undefined;
        turns?: undefined;
      }
    | {
        taskId: string;
        taskTitle: string;
        taskStatus: string;
        urlPath: string;
        link: string;
        repos: string[];
        totalTurns: number;
        turns: {
          turnNumber: number;
          runId: string;
          urlPath: string;
          agentId: string;
          model: string;
          status: string;
          promptPreview: string;
          promptChars: number;
          assistantChars: number;
          toolCount: number;
          createdAt: number;
          endedAt: number | null;
        }[];
      } {
    return this.services.prompts.readTaskHistory(taskId, options);
  }

  listProviderSessions(taskId: string): ProviderSessionRecord[] {
    return this.services.runs.listProviderSessions(taskId);
  }

  startRun(
    taskId: string,
    input: StartRunInput,
    internalOptions?: StartRunInternalOptions,
  ): Promise<RunRecord> {
    return this.services.runs.startRun(taskId, input, internalOptions);
  }

  handleNodeRunEvent(
    nodeId: string,
    runId: string,
    dispatchId: string,
    ev: NormalizedRunEvent,
    nodeEventSeq?: number,
  ): Promise<void> {
    return this.services.runs.handleNodeRunEvent(nodeId, runId, dispatchId, ev, nodeEventSeq);
  }

  handleNodePermissionRequest(
    _nodeId: string,
    runId: string,
    dispatchId: string,
    req: PendingPermissionRequest,
  ): void {
    this.services.runs.handleNodePermissionRequest(_nodeId, runId, dispatchId, req);
  }

  handleNodeElicitationRequest(
    _nodeId: string,
    runId: string,
    dispatchId: string,
    req: PendingElicitationRequest,
  ): void {
    this.services.runs.handleNodeElicitationRequest(_nodeId, runId, dispatchId, req);
  }

  reattachRunsForNode(
    nodeId: string,
    reportedRuns: NodeManagedRunSummary[],
    options?: {
      draining?: boolean;
    },
  ): Promise<void> {
    return this.services.runRecovery.reattachRunsForNode(nodeId, reportedRuns, options);
  }

  waitForRun(runId: string): Promise<RunRecord> {
    return this.services.runs.waitForRun(runId);
  }

  getRun(runId: string): RunRecord {
    return this.services.runs.getRun(runId);
  }

  getRunToolCall(runId: string, toolId: string) {
    return this.services.runs.getRunToolCall(runId, toolId);
  }

  getRunLiveSnapshot(
    runId: string,
    options?: { sinceStreamSeq?: number },
  ): Promise<RunLiveSnapshot> {
    return this.services.runs.getRunLiveSnapshot(runId, options);
  }

  /**
   * Builds a coalesced, entity-level catch-up delta from `lastSeq` to the current committed
   * frontier plus live in-memory state (`pendingPermissions` and incremental `liveRuns` ops).
   *
   * Immune to pruned detail events and sparse `seq` gaps because it summarizes distinct changed
   * entities directly from SQLite rather than replaying every intermediate event frame.
   */
  async buildClientSyncDelta(input: {
    lastSeq: number;
    syncEpoch?: string | null;
    selectedTaskId?: string | null;
    liveRunCursors?: Readonly<Record<string, number>> | null;
  }): Promise<{
    mode: ClientSyncMode;
    latestSeq: number;
    syncEpoch: string;
    pendingPermissions: PendingPermissionRequest[];
    pendingElicitations: PendingElicitationRequest[];
    delta?: ClientSyncDelta;
  }> {
    const syncEpoch = this.ctx.getSyncEpoch();
    const latestSeq = this.ctx.getLatestEventSeq();
    const pendingPermissions = this.services.runs.listPendingPermissions();
    const pendingElicitations = this.services.runs.listPendingElicitations();

    const lastSeq =
      typeof input.lastSeq === "number" && Number.isFinite(input.lastSeq)
        ? Math.max(0, Math.floor(input.lastSeq))
        : 0;

    // Cold start, epoch mismatch (e.g. Hub bundle import), or cursor ahead of DB -> full resync.
    if (
      lastSeq <= 0 ||
      lastSeq > latestSeq ||
      (typeof input.syncEpoch === "string" &&
        input.syncEpoch.length > 0 &&
        input.syncEpoch !== syncEpoch)
    ) {
      return { mode: "full_resync", latestSeq, syncEpoch, pendingPermissions, pendingElicitations };
    }

    const changes = lastSeq < latestSeq ? this.ctx.listEventChangesSince(lastSeq) : [];

    const DETAIL_TYPES = new Set(["run.tool_use", "run.tool_result", "run.delta"]);
    const SELECTED_TASK_RUN_ONLY_EVENTS = new Set([
      "task.created",
      "task.updated",
      "task.queue.updated",
      "run.started",
      "run.completed",
      "run.failed",
      "run.cancelled",
      "run.suspended",
      "run.waiting_children",
      "run.children_settled",
      "run.permission_mode_updated",
    ]);
    const MAX_DELTA_CHANGED_TASKS = 100;

    const deletedTaskIds = new Set<string>();
    const changedTaskIds = new Set<string>();
    const selectedTaskId = input.selectedTaskId?.trim() || null;
    const selectedTaskChangedRunIds = new Set<string>();
    let selectedTaskDetailInvalidated = false;
    const staleDomains: ClientSyncStaleDomains = {};

    for (const row of changes) {
      if (row.type === "task.deleted") {
        const deletedId = row.deletedTaskId ?? row.taskId;
        if (deletedId) deletedTaskIds.add(deletedId);
        staleDomains.repos = true;
        continue;
      }

      if (row.type.startsWith("repo.")) {
        staleDomains.repos = true;
      } else if (row.type === "task.closed" || row.type === "task.reopened") {
        staleDomains.repos = true;
      } else if (row.type.startsWith("node.")) {
        staleDomains.nodes = true;
      } else if (row.type.startsWith("agent.")) {
        staleDomains.agents = true;
      } else if (row.type.startsWith("profile.")) {
        staleDomains.profiles = true;
      } else if (row.type === "settings.updated") {
        staleDomains.settings = true;
      }

      if (DETAIL_TYPES.has(row.type)) continue;

      if (row.taskId) {
        changedTaskIds.add(row.taskId);
        if (selectedTaskId && row.taskId === selectedTaskId) {
          if (row.runId) {
            selectedTaskChangedRunIds.add(row.runId);
          }
          if (!SELECTED_TASK_RUN_ONLY_EVENTS.has(row.type)) {
            selectedTaskDetailInvalidated = true;
          }
        }
      }
    }

    for (const deletedId of deletedTaskIds) {
      changedTaskIds.delete(deletedId);
    }

    if (changedTaskIds.size > MAX_DELTA_CHANGED_TASKS) {
      return { mode: "full_resync", latestSeq, syncEpoch, pendingPermissions, pendingElicitations };
    }

    const liveRuns: RunLiveSnapshot[] = [];
    if (input.liveRunCursors && typeof input.liveRunCursors === "object") {
      const entries = Object.entries(input.liveRunCursors).slice(0, 16);
      for (const [runId, cursor] of entries) {
        if (!runId || typeof cursor !== "number" || !Number.isFinite(cursor)) continue;
        try {
          const snap = await this.services.runs.getRunLiveSnapshot(runId, {
            sinceStreamSeq: cursor,
          });
          // Omit no-op incremental acks so idle reconnects transfer minimal bytes.
          if (snap.live && snap.incremental && (snap.ops?.length ?? 0) === 0) {
            continue;
          }
          liveRuns.push(snap);
        } catch {
          // Run may have been deleted or retracted while disconnected
        }
      }
    }

    const hasStaleDomains = Object.values(staleDomains).some(Boolean);
    const hasEntityChanges = changedTaskIds.size > 0 || deletedTaskIds.size > 0 || hasStaleDomains;

    if (!hasEntityChanges) {
      return {
        mode: "up_to_date",
        latestSeq,
        syncEpoch,
        pendingPermissions,
        pendingElicitations,
        ...(liveRuns.length > 0
          ? {
              delta: {
                changedTasks: [],
                deletedTaskIds: [],
                staleDomains: {},
                liveRuns,
              },
            }
          : {}),
      };
    }

    const changedTasks: TaskDetail[] = [];
    const summaryById = new Map<string, TaskDetail>();
    for (const taskId of changedTaskIds) {
      try {
        const summary = this.services.tasks.getTask(taskId, { summary: true });
        changedTasks.push(summary);
        summaryById.set(taskId, summary);
      } catch {
        // Task was deleted between queries
        deletedTaskIds.add(taskId);
      }
    }

    let selectedTask: ClientSyncSelectedTaskDelta | undefined;
    if (
      selectedTaskId &&
      !deletedTaskIds.has(selectedTaskId) &&
      (changedTaskIds.has(selectedTaskId) || selectedTaskChangedRunIds.size > 0)
    ) {
      const updatedRuns = this.services.runs.getRunsByIds([...selectedTaskChangedRunIds], {
        compactTools: true,
      });
      selectedTask = {
        taskId: selectedTaskId,
        taskSummary: summaryById.get(selectedTaskId),
        updatedRuns,
        detailInvalidated: selectedTaskDetailInvalidated,
      };
    }

    return {
      mode: "delta",
      latestSeq,
      syncEpoch,
      pendingPermissions,
      pendingElicitations,
      delta: {
        changedTasks,
        deletedTaskIds: [...deletedTaskIds],
        ...(selectedTask ? { selectedTask } : {}),
        staleDomains,
        ...(liveRuns.length > 0 ? { liveRuns } : {}),
      },
    };
  }

  /**
   * Current task (summary form) and run (without transcript) touched by an event, for live
   * client broadcasts. Records that no longer exist are simply omitted.
   */
  getClientEventSnapshot(event: VaelEvent): VaelEvent["snapshot"] {
    if (!this.sqlite.open) return undefined;
    const snapshot: NonNullable<VaelEvent["snapshot"]> = {};
    if (event.taskId) {
      try {
        snapshot.task = this.services.tasks.getTask(event.taskId, { summary: true });
      } catch {
        // Task deleted meanwhile
      }
    }
    if (event.runId) {
      const run = this.services.runs.getRunSummary(event.runId);
      if (run) snapshot.run = run;
    }
    return snapshot.task || snapshot.run ? snapshot : undefined;
  }

  listRuns(taskId: string, options?: { compactTools?: boolean }): RunRecord[] {
    return this.services.runs.listRuns(taskId, options);
  }

  listRunsPage(
    taskId: string,
    options: {
      beforeRunId?: string;
      upToRunId?: string;
      limit?: number;
      compactTools?: boolean;
    },
  ): {
    runs: RunRecord[];
    hasMore: boolean;
    totalRuns: number;
  } {
    return this.services.runs.listRunsPage(taskId, options);
  }

  cancelRun(runId: string): Promise<RunRecord> {
    return this.services.runs.cancelRun(runId);
  }

  retryRun(runId: string): Promise<RunRecord> {
    return this.services.runs.retryRun(runId);
  }

  listQueuedMessages(taskId: string): QueuedMessageRecord[] {
    return this.services.runQueue.listQueuedMessages(taskId);
  }

  enqueueMessage(
    taskId: string,
    input: EnqueueMessageInput,
  ): Promise<{
    queuedMessage: QueuedMessageRecord | null;
    run: RunRecord | null;
    task: TaskDetail;
  }> {
    return this.services.runQueue.enqueueMessage(taskId, input);
  }

  updateQueuedMessage(
    taskId: string,
    itemId: string,
    input: UpdateQueuedMessageInput,
  ): Promise<TaskDetail> {
    return this.services.runQueue.updateQueuedMessage(taskId, itemId, input);
  }

  deleteQueuedMessage(taskId: string, itemId: string): Promise<TaskDetail> {
    return this.services.runQueue.deleteQueuedMessage(taskId, itemId);
  }

  clearQueuedMessages(taskId: string): Promise<TaskDetail> {
    return this.services.runQueue.clearQueuedMessages(taskId);
  }

  resumeQueuedMessages(taskId: string): Promise<{ run: RunRecord | null; task: TaskDetail }> {
    return this.services.runQueue.resumeQueuedMessages(taskId);
  }

  steerFromQueuedMessage(
    taskId: string,
    itemId: string,
  ): Promise<{ run: RunRecord; redirectedRunId: string | null; task: TaskDetail }> {
    return this.services.runQueue.steerFromQueuedMessage(taskId, itemId);
  }

  steerTask(
    taskId: string,
    input: SteerTaskInput,
  ): Promise<{ run: RunRecord; redirectedRunId: string | null }> {
    return this.services.runQueue.steerTask(taskId, input);
  }

  getRunRewindPreview(runId: string): Promise<RunRewindPreview> {
    return this.services.rewind.getRunRewindPreview(runId);
  }

  getUndoRewindPreview(rewindId: string): Promise<UndoRewindPreview> {
    return this.services.rewind.getUndoRewindPreview(rewindId);
  }

  rewindFromRun(
    runId: string,
    input: RewindRunInput,
  ): Promise<{
    rewind: TaskRewindRecord;
    run: RunRecord;
  }> {
    return this.services.rewind.rewindFromRun(runId, input);
  }

  undoRewind(rewindId: string): Promise<{
    rewind: TaskRewindRecord;
    task: TaskDetail;
  }> {
    return this.services.rewind.undoRewind(rewindId);
  }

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
    return this.services.decisions.waitForRuns(taskId, parentRunId, input);
  }

  requestDecision(
    taskId: string,
    runId: string,
    input: RequestDecisionInput,
  ): {
    decision: DecisionRecord;
    status: "pending";
    instruction: string;
  } {
    return this.services.decisions.requestDecision(taskId, runId, input);
  }

  getDecision(decisionId: string): DecisionRecord {
    return this.services.decisions.getDecision(decisionId);
  }

  listDecisions(taskId: string): DecisionRecord[] {
    return this.services.decisions.listDecisions(taskId);
  }

  respondDecision(
    decisionId: string,
    input: RespondDecisionInput,
  ): Promise<{
    decision: DecisionRecord;
    resumedRun: RunRecord | null;
  }> {
    return this.services.decisions.respondDecision(decisionId, input);
  }

  supersedeDecision(decisionId: string, input?: SupersedeDecisionInput): DecisionRecord {
    return this.services.decisions.supersedeDecision(decisionId, input);
  }

  restoreDecision(decisionId: string): DecisionRecord {
    return this.services.decisions.restoreDecision(decisionId);
  }

  publishArtifact(
    taskId: string,
    input: PublishArtifactInput,
    refs?: {
      runId?: string | null;
      nodeId?: string | null;
    },
  ): Promise<ArtifactRecord> {
    return this.services.tasks.publishArtifact(taskId, input, refs);
  }

  listArtifacts(taskId: string): ArtifactRecord[] {
    return this.services.tasks.listArtifacts(taskId);
  }

  closeTask(taskId: string, input: CloseTaskInput): Promise<TaskDetail> {
    return this.services.tasks.closeTask(taskId, input);
  }

  reopenTask(taskId: string): Promise<{
    task: TaskDetail;
    restoredMounts: ReopenTaskRestoredMount[];
    skippedMounts: ReopenTaskSkippedMount[];
  }> {
    return this.services.tasks.reopenTask(taskId);
  }

  deleteTask(taskId: string, input?: DeleteTaskInput): Promise<{ deleted: true; taskId: string }> {
    return this.services.tasks.deleteTask(taskId, input);
  }

  previewTaskForkSummary(taskId: string): Promise<TaskForkSummaryResult> {
    return this.services.tasks.previewTaskForkSummary(taskId);
  }

  forkTask(taskId: string, input: ForkTaskInput): Promise<ForkTaskResult> {
    return this.services.tasks.forkTask(taskId, input);
  }

  retractRun(runId: string): Promise<{ retracted: true; task: TaskDetail }> {
    return this.services.runs.retractRun(runId);
  }

  registerProcessGroup(input: {
    taskId: string;
    nodeId?: string;
    runId?: string | null;
    pgid: number;
    label: string;
  }): ProcessGroupRecord {
    return this.services.tasks.registerProcessGroup(input);
  }

  verifyDispatchFence(runId: string, dispatchId: string): void {
    this.services.runs.verifyDispatchFence(runId, dispatchId);
  }

  listOutboxCommands(status?: string): OutboxCommandRecord[] {
    return this.services.outbox.listOutboxCommands(status);
  }

  flushOutbox(): Promise<number> {
    return this.services.outbox.flushOutbox();
  }

  reconcileNode(nodeId?: string): Promise<{
    deadProcessGroupIds: string[];
    killedOrphanPgids: number[];
    prunedWorktrees: string[];
    removedOrphanTaskDirs: string[];
  }> {
    return this.services.tasks.reconcileNode(nodeId);
  }

  listEvents(opts?: {
    sinceSeq?: number;
    taskId?: string;
    runId?: string;
    tail?: boolean;
    limit?: number;
  }): VaelEvent[] {
    return this.ctx.listEvents(opts);
  }

  getSystemStorageReport(): Promise<SystemStorageReport> {
    return this.services.storage.getSystemStorageReport();
  }

  compactDatabase(options?: CompactVaelDatabaseOptions): CompactVaelDatabaseResult {
    return this.services.storage.compactDatabase(options);
  }

  pruneNodeMergedBranches(nodeId: string): Promise<NodePruneMergedBranchesResult> {
    return this.services.storage.pruneNodeMergedBranches(nodeId);
  }
}
