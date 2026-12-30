import { realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type AgentCatalogEntry,
  type AgentInstallResult,
  type AgentProbeResult,
  type AgentSetupProgress,
  type AuthSessionState,
  BRAND,
  type BrowseDirectoryResult,
  detectSystemProxyFromEnv,
  type GlobalSkillRecord,
  type InspectedLocalRepo,
  MIN_PROTOCOL_VERSION,
  type MountGitStatus,
  type NodeCaptureCheckpointRequest,
  type NodeCaptureCheckpointResult,
  type NodeCleanupTaskRequest,
  type NodeCleanupTaskResult,
  type NodeCloneRepoRequest,
  type NodeCompleteTextRequest,
  type NodeCompleteTextResult,
  type NodeCreateRepoRequest,
  type NodeDescriptor,
  type NodeExecuteRunRequest,
  type NodeExecutor,
  type NodeGetMountGitStatusRequest,
  type NodeGetRepoDiffRequest,
  type NodeInspectCheckpointDiffRequest,
  type NodeInspectCheckpointDiffResult,
  type NodeListRepoRefsRequest,
  type NodeListTaskFilesRequest,
  type NodeListTaskFilesResult,
  type NodeMountRepoRequest,
  type NodeMountRepoResult,
  type NodeOpenTerminalRequest,
  type NodeProxyConfig,
  type NodeProxyTestResult,
  type NodePruneCheckpointsRequest,
  type NodePruneMergedBranchesRequest,
  type NodePruneMergedBranchesResult,
  type NodeReadTaskFileRawRequest,
  type NodeReadTaskFileRawResult,
  type NodeReadTaskFileRequest,
  type NodeReadTaskFileResult,
  type NodeReconcileRequest,
  type NodeReconcileResult,
  type NodeRestoreCheckpointRequest,
  type NodeRestoreCheckpointResult,
  type NodeRetargetMountRequest,
  type NodeRetargetMountResult,
  type NodeSelfUpdateRequest,
  type NodeSelfUpdateResult,
  type NodeStorageUsageRequest,
  type NodeStorageUsageResult,
  type NodeTerminalAttachResult,
  type NodeTerminalEventListener,
  type NodeUnmountRepoRequest,
  type NormalizedRunEvent,
  type PendingElicitationRequest,
  type PendingPermissionRequest,
  type PermissionMode,
  PROTOCOL_VERSION,
  type RelayAuthCallbackResult,
  type RepoRefsResult,
  type RespondAuthElicitationInput,
  type RespondPermissionInput,
  type RespondRunElicitationInput,
  readBrandEnv,
  type TaskRepoDiff,
  type TerminalSessionRecord,
  type UpdateStrategy,
  VaelError,
} from "@vael/shared";
import { KeyedAsyncLock } from "@vael/shared/locks";
import type { Logger } from "pino";
import { materializeRunAttachments } from "./attachments.js";
import {
  captureWorkspaceCheckpoint,
  inspectCheckpointDiff,
  pruneTaskCheckpoints,
  restoreWorkspaceCheckpoint,
} from "./checkpoints.js";
import { collectWorktreeDiff } from "./diff.js";
import { resolveOrCreateMachineIdentitySync } from "./machine-identity.js";
import { detectNodeCapabilities, readRuntimePackageMetadata } from "./package-update.js";
import {
  AcpAgentAdapter,
  AcpRegistryManager,
  type AgentRuntimeAdapter,
  MockProviderAdapter,
  resolveSafeCwdScope,
} from "./providers/index.js";
import { browseDirectory, cloneLocalRepo, createLocalRepo, inspectLocalRepo } from "./repo-fs.js";
import {
  listTaskFiles as listNodeTaskFiles,
  readTaskFile as readNodeTaskFile,
  readTaskFileRaw as readNodeTaskFileRaw,
} from "./task-files.js";
import { TerminalManager } from "./terminal-manager.js";
import { discoverGlobalSkills } from "./workspace-projection.js";
import { WorktreeManager } from "./worktree.js";

export interface LocalNodeOptions {
  nodeId?: string;
  name?: string;
  dataDir: string;
  sshHost?: string | null;
  tags?: string[];
  maxConcurrency?: number;
  registryUrl?: string;
  enableMockAgent?: boolean;
  mockAdapter?: MockProviderAdapter;
  /** Optional overrides for version/capability handshake (useful in tests). */
  appVersion?: string;
  protocolVersion?: number;
  minProtocolVersion?: number;
  capabilities?: string[];
  updateStrategy?: UpdateStrategy;
  onSelfUpdate?: (input: NodeSelfUpdateRequest) => Promise<NodeSelfUpdateResult>;
  logger?: Logger;
}

export class LocalInProcessNode implements NodeExecutor {
  readonly descriptor: NodeDescriptor;
  readonly worktreeManager: WorktreeManager;
  readonly terminalManager: TerminalManager;
  readonly acpRegistry: AcpRegistryManager;
  readonly acpAdapter: AcpAgentAdapter;
  readonly mockAdapter: MockProviderAdapter | null;
  private readonly dataDir: string;
  private readonly enableMockAgent: boolean;
  private readonly adapters: AgentRuntimeAdapter[];
  private readonly checkpointLock = new KeyedAsyncLock();
  private readonly activeAgentSetupControllers = new Map<string, Set<AbortController>>();
  private readonly selfUpdateHandler?: (
    input: NodeSelfUpdateRequest,
  ) => Promise<NodeSelfUpdateResult>;
  private fallbackHandoffResolver:
    | ((runId: string, dispatchId: string) => Promise<string | null> | string | null)
    | null = null;

  constructor(options: LocalNodeOptions) {
    this.dataDir = path.resolve(options.dataDir);
    this.enableMockAgent =
      options.enableMockAgent ??
      (Boolean(options.mockAdapter) || readBrandEnv("ENABLE_MOCK_AGENT") === "1");
    this.selfUpdateHandler = options.onSelfUpdate;
    const pkgMeta = readRuntimePackageMetadata({ fromModuleUrl: import.meta.url });
    const updateStrategy = options.updateStrategy ?? pkgMeta.updateStrategy;
    const capabilities = options.capabilities ?? detectNodeCapabilities(updateStrategy);
    const resolvedNodeId =
      options.nodeId ??
      resolveOrCreateMachineIdentitySync({
        dataDir: options.dataDir,
        hostname: options.name,
      }).nodeId;
    this.descriptor = {
      id: resolvedNodeId,
      name: options.name ?? os.hostname(),
      transport: "in_process",
      os: process.platform,
      arch: process.arch,
      sshHost: options.sshHost ?? null,
      tags: options.tags ?? [process.platform, "local"],
      agents: this.enableMockAgent ? ["mock", "acp"] : ["acp"],
      maxConcurrency: options.maxConcurrency ?? 6,
      appVersion: options.appVersion ?? pkgMeta.currentVersion,
      protocolVersion: options.protocolVersion ?? PROTOCOL_VERSION,
      minProtocolVersion: options.minProtocolVersion ?? MIN_PROTOCOL_VERSION,
      capabilities,
      updateStrategy,
      detectedSystemProxy: detectSystemProxyFromEnv(process.env).displayUrl,
    };
    this.worktreeManager = new WorktreeManager(options.dataDir, {
      logger: options.logger?.child({ component: "worktree" }),
    });
    this.terminalManager = new TerminalManager({
      nodeId: this.descriptor.id,
      getTaskDir: (taskId) => this.worktreeManager.getTaskDir(taskId),
      getWorkspaceDir: (taskId) => this.worktreeManager.getWorkspaceDir(taskId),
    });
    this.acpRegistry = new AcpRegistryManager(options.dataDir, {
      registryUrl: options.registryUrl,
      enableMockAgent: this.enableMockAgent,
    });
    this.mockAdapter = this.enableMockAgent
      ? (options.mockAdapter ?? new MockProviderAdapter())
      : null;
    this.acpAdapter = new AcpAgentAdapter(this.acpRegistry, {
      utilityCwd: path.join(options.dataDir, "tmp", "utility-cwd"),
      mcpTokenDir: path.join(options.dataDir, "tmp", "mcp-tokens"),
    });
    this.adapters = this.mockAdapter ? [this.mockAdapter, this.acpAdapter] : [this.acpAdapter];
  }

  inspectLocalRepo(localPath: string): Promise<InspectedLocalRepo> {
    return inspectLocalRepo(localPath);
  }

  browseDirectory(input?: { path?: string; showHidden?: boolean }): Promise<BrowseDirectoryResult> {
    return browseDirectory(input);
  }

  cloneRepo(input: NodeCloneRepoRequest): Promise<InspectedLocalRepo> {
    return cloneLocalRepo(input);
  }

  createLocalRepo(input: NodeCreateRepoRequest): Promise<InspectedLocalRepo> {
    return createLocalRepo(input);
  }

  listSkills(): Promise<GlobalSkillRecord[]> {
    return discoverGlobalSkills();
  }

  listAgents(options?: {
    refreshRegistry?: boolean;
    proxy?: NodeProxyConfig;
  }): Promise<AgentCatalogEntry[]> {
    return this.acpRegistry.listCatalog({
      refresh: options?.refreshRegistry,
      proxy: options?.proxy,
    });
  }

  private registerAgentSetupController(
    agentId: string,
    externalSignal?: AbortSignal,
  ): { controller: AbortController; release: () => void } {
    const controller = new AbortController();
    let set = this.activeAgentSetupControllers.get(agentId);
    if (!set) {
      set = new Set();
      this.activeAgentSetupControllers.set(agentId, set);
    }
    set.add(controller);

    const onExternalAbort = () => controller.abort();
    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort();
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    return {
      controller,
      release: () => {
        if (externalSignal) {
          externalSignal.removeEventListener("abort", onExternalAbort);
        }
        const current = this.activeAgentSetupControllers.get(agentId);
        if (current) {
          current.delete(controller);
          if (current.size === 0) {
            this.activeAgentSetupControllers.delete(agentId);
          }
        }
      },
    };
  }

  async cancelAgentSetup(agentId: string): Promise<void> {
    const controllers = this.activeAgentSetupControllers.get(agentId);
    if (!controllers) return;
    for (const c of controllers) {
      c.abort();
    }
  }

  async installAgent(
    agentId: string,
    onProgress?: (progress: AgentSetupProgress) => void,
    options?: { signal?: AbortSignal; proxy?: NodeProxyConfig },
  ): Promise<AgentInstallResult> {
    const { controller, release } = this.registerAgentSetupController(agentId, options?.signal);
    try {
      return await this.acpRegistry.installBinaryAgent(agentId, onProgress, {
        signal: controller.signal,
        proxy: options?.proxy,
      });
    } finally {
      release();
    }
  }

  testProxy(input?: { proxy?: NodeProxyConfig; targetUrl?: string }): Promise<NodeProxyTestResult> {
    return this.acpRegistry.testProxy(input);
  }

  startAgentAuth(
    input: {
      sessionId: string;
      agentId: string;
      methodId: string;
      methodName: string;
      commandOverride?: string | null;
      argsOverride?: string[] | null;
      hostEnv?: Record<string, string>;
    },
    onUpdate: (state: AuthSessionState) => void,
  ): Promise<AuthSessionState> {
    return this.acpAdapter.startAuth({ ...input, nodeId: this.descriptor.id }, onUpdate);
  }

  respondAgentAuth(sessionId: string, response: RespondAuthElicitationInput): Promise<void> {
    return this.acpAdapter.respondAuth(sessionId, response);
  }

  cancelAgentAuth(sessionId: string): Promise<void> {
    return this.acpAdapter.cancelAuth(sessionId);
  }

  relayAgentAuthCallback(sessionId: string, callbackUrl: string): Promise<RelayAuthCallbackResult> {
    return this.acpAdapter.relayAuthCallback(sessionId, callbackUrl);
  }

  logoutAgent(
    agentId: string,
    overrides?: {
      commandOverride?: string | null;
      argsOverride?: string[] | null;
      hostEnv?: Record<string, string>;
    },
  ): Promise<void> {
    if (this.enableMockAgent && (agentId === "mock" || agentId.startsWith("mock:"))) {
      return Promise.resolve();
    }
    return this.acpAdapter.logout(agentId, overrides);
  }

  async probeAgent(
    agentId: string,
    overrides?: {
      commandOverride?: string | null;
      argsOverride?: string[] | null;
      hostEnv?: Record<string, string>;
    },
    onProgress?: (progress: AgentSetupProgress) => void,
    options?: { signal?: AbortSignal },
  ): Promise<AgentProbeResult> {
    if (this.enableMockAgent && (agentId === "mock" || agentId.startsWith("mock:"))) {
      return {
        agentId,
        status: "ready",
        protocolVersion: "mock-v2",
        agentName: `${BRAND.name} Mock Agent`,
        agentVersion: "0.1.0",
        authMethods: [],
        supportsLogout: false,
        models: ["default", "claude-opus-4-6", "gpt-5.3-codex", "gemini-3-pro"],
        configOptions: [
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            description: "Agent execution mode",
            currentValue: "default",
            options: [
              { value: "default", name: "Default", description: "Autonomous execution" },
              { value: "plan", name: "Plan", description: "Propose plan before edits" },
            ],
          },
          {
            id: "thought_level",
            name: "Reasoning",
            category: "thought_level",
            description: "Reasoning depth",
            currentValue: "medium",
            options: [
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
            ],
          },
        ],
        commands: [],
        error: null,
      };
    }
    const { controller, release } = this.registerAgentSetupController(agentId, options?.signal);
    try {
      return await this.acpAdapter.probe(agentId, overrides, onProgress, {
        signal: controller.signal,
      });
    } finally {
      release();
    }
  }

  async completeText(
    input: NodeCompleteTextRequest,
    options?: { signal?: AbortSignal },
  ): Promise<NodeCompleteTextResult> {
    if (
      this.enableMockAgent &&
      this.mockAdapter &&
      (input.agentId === "mock" || input.agentId.startsWith("mock:"))
    ) {
      return this.mockAdapter.completeText(input);
    }
    return this.acpAdapter.completeText(input, options);
  }

  async dispose(): Promise<void> {
    await Promise.all([
      this.acpAdapter.disposeWarmPools(),
      this.worktreeManager.trashReaper.dispose(),
    ]);
  }

  ensureTaskWorkspace(input: {
    taskId: string;
    specMd: string;
    portSlot: { slotId: number; portBase: number; portEnd: number };
  }): Promise<{ taskDir: string; workspaceDir: string; envFilePath: string }> {
    return this.worktreeManager.ensureTaskWorkspace(input);
  }

  mountRepo(input: NodeMountRepoRequest): Promise<NodeMountRepoResult> {
    return this.worktreeManager.mountRepo(input);
  }

  listRepoRefs(input: NodeListRepoRefsRequest): Promise<RepoRefsResult> {
    return this.worktreeManager.listRepoRefs(input, this.descriptor.id);
  }

  async retargetMount(input: NodeRetargetMountRequest): Promise<NodeRetargetMountResult> {
    await this.acpAdapter.evictTaskSessions(input.taskId);
    return this.worktreeManager.retargetMount(input);
  }

  async unmountRepo(input: NodeUnmountRepoRequest): Promise<void> {
    await this.acpAdapter.evictTaskSessions(input.taskId);
    return this.worktreeManager.unmountRepo(input);
  }

  getRepoDiff(input: NodeGetRepoDiffRequest): Promise<TaskRepoDiff> {
    return collectWorktreeDiff(input);
  }

  getMountGitStatus(input: NodeGetMountGitStatusRequest): Promise<MountGitStatus> {
    return this.worktreeManager.getMountGitStatus(input);
  }

  listTaskFiles(input: NodeListTaskFilesRequest): Promise<NodeListTaskFilesResult> {
    return listNodeTaskFiles(this.worktreeManager.dataDir, input);
  }

  readTaskFile(input: NodeReadTaskFileRequest): Promise<NodeReadTaskFileResult> {
    return readNodeTaskFile(this.worktreeManager.dataDir, input);
  }

  readTaskFileRaw(
    input: NodeReadTaskFileRawRequest,
    options?: { localStreamOnly?: boolean },
  ): Promise<NodeReadTaskFileRawResult> {
    return readNodeTaskFileRaw(this.worktreeManager.dataDir, input, {
      localStreamOnly: options?.localStreamOnly ?? true,
    });
  }

  captureCheckpoint(input: NodeCaptureCheckpointRequest): Promise<NodeCaptureCheckpointResult> {
    return captureWorkspaceCheckpoint(input, this.checkpointLock);
  }

  inspectCheckpointDiff(
    input: NodeInspectCheckpointDiffRequest,
  ): Promise<NodeInspectCheckpointDiffResult> {
    return inspectCheckpointDiff(input, this.checkpointLock);
  }

  async restoreCheckpoint(
    input: NodeRestoreCheckpointRequest,
  ): Promise<NodeRestoreCheckpointResult> {
    await this.acpAdapter.evictTaskSessions(input.taskId);
    return restoreWorkspaceCheckpoint(input, this.checkpointLock);
  }

  pruneTaskCheckpoints(input: NodePruneCheckpointsRequest): Promise<void> {
    return pruneTaskCheckpoints(input, this.checkpointLock);
  }

  setFallbackHandoffResolver(
    resolver:
      | ((runId: string, dispatchId: string) => Promise<string | null> | string | null)
      | null,
  ): void {
    this.fallbackHandoffResolver = resolver;
  }

  async executeRun(
    input: NodeExecuteRunRequest,
    onEvent: (event: NormalizedRunEvent) => void | Promise<void>,
    onPermissionRequest?: (request: PendingPermissionRequest) => void | Promise<void>,
    onElicitationRequest?: (request: PendingElicitationRequest) => void | Promise<void>,
  ): Promise<void> {
    const adapter = this.adapters.find((a) => a.canHandle(input.agentId));
    if (!adapter) {
      throw new VaelError("NOT_FOUND", `No runtime adapter available for agent '${input.agentId}'`);
    }
    const workspaceDir = this.worktreeManager.getWorkspaceDir(input.taskId);
    const scopedCwd = resolveSafeCwdScope(workspaceDir, input.cwdScope);
    if (scopedCwd !== workspaceDir && !(await stat(scopedCwd).catch(() => null))?.isDirectory()) {
      throw new VaelError(
        "NOT_FOUND",
        `Run working directory '${input.cwdScope}' is unavailable on this node`,
      );
    }
    const resolvedCwd =
      scopedCwd !== workspaceDir ? await realpath(scopedCwd).catch(() => scopedCwd) : scopedCwd;
    const materializedAttachments = await materializeRunAttachments(
      workspaceDir,
      resolvedCwd,
      input,
    );
    const resolver = this.fallbackHandoffResolver;
    await adapter.execute({
      nodeId: this.descriptor.id,
      request: input,
      resolvedCwd,
      materializedAttachments,
      ...(resolver
        ? {
            resolveFallbackContext: async () =>
              (await resolver(input.runId, input.dispatchId)) ?? null,
          }
        : {}),
      onEvent,
      onPermissionRequest,
      onElicitationRequest,
    });
  }

  async respondRunPermission(
    runId: string,
    requestId: string,
    response: RespondPermissionInput,
  ): Promise<void> {
    for (const adapter of this.adapters) {
      if (adapter.respondPermission) {
        try {
          await adapter.respondPermission(runId, requestId, response);
          return;
        } catch {
          // Try next adapter
        }
      }
    }
    throw new VaelError(
      "NOT_FOUND",
      `No pending permission request '${requestId}' for run '${runId}'`,
    );
  }

  async respondRunElicitation(
    runId: string,
    requestId: string,
    response: RespondRunElicitationInput,
  ): Promise<void> {
    for (const adapter of this.adapters) {
      if (adapter.respondElicitation) {
        try {
          await adapter.respondElicitation(runId, requestId, response);
          return;
        } catch {
          // Try next adapter
        }
      }
    }
    throw new VaelError(
      "NOT_FOUND",
      `No pending elicitation request '${requestId}' for run '${runId}'`,
    );
  }

  async updateRunPermissionMode(
    runId: string,
    permissionMode: PermissionMode,
  ): Promise<{ autoApprovedRequestIds: string[] }> {
    const autoApprovedRequestIds: string[] = [];
    for (const adapter of this.adapters) {
      if (!adapter.updatePermissionMode) continue;
      const result = await adapter.updatePermissionMode(runId, permissionMode);
      autoApprovedRequestIds.push(...result.autoApprovedRequestIds);
    }
    return { autoApprovedRequestIds };
  }

  async cancelRun(runId: string): Promise<void> {
    for (const adapter of this.adapters) {
      await adapter.cancel(runId);
    }
  }

  openTerminal(input: NodeOpenTerminalRequest): Promise<TerminalSessionRecord> {
    return this.terminalManager.openTerminal(input);
  }

  listTerminals(taskId?: string): Promise<TerminalSessionRecord[]> {
    return Promise.resolve(this.terminalManager.listTerminals(taskId));
  }

  attachTerminal(sessionId: string): Promise<NodeTerminalAttachResult> {
    return Promise.resolve(this.terminalManager.attachTerminal(sessionId));
  }

  writeTerminal(sessionId: string, dataBase64: string): Promise<void> {
    this.terminalManager.writeTerminal(sessionId, dataBase64);
    return Promise.resolve();
  }

  resizeTerminal(sessionId: string, cols: number, rows: number): Promise<void> {
    this.terminalManager.resizeTerminal(sessionId, cols, rows);
    return Promise.resolve();
  }

  closeTerminal(sessionId: string): Promise<void> {
    this.terminalManager.closeTerminal(sessionId);
    return Promise.resolve();
  }

  closeTaskTerminals(taskId: string): Promise<void> {
    this.terminalManager.closeTaskTerminals(taskId);
    return Promise.resolve();
  }

  subscribeTerminalEvents(listener: NodeTerminalEventListener): () => void {
    return this.terminalManager.subscribe(listener);
  }

  async cleanupTask(input: NodeCleanupTaskRequest): Promise<NodeCleanupTaskResult> {
    this.terminalManager.closeTaskTerminals(input.taskId);
    await this.acpAdapter.evictTaskSessions(input.taskId);
    return this.worktreeManager.cleanupTask(input);
  }

  async selfUpdate(input: NodeSelfUpdateRequest): Promise<NodeSelfUpdateResult> {
    if (this.selfUpdateHandler) {
      return await this.selfUpdateHandler(input);
    }
    return {
      ok: false,
      status: "unsupported",
      currentVersion: this.descriptor.appVersion ?? "0.1.0",
      targetVersion: input.targetVersion,
      activeRuns: 0,
      message: "In-process node updates together with the hub.",
    };
  }

  reconcile(input: NodeReconcileRequest): Promise<NodeReconcileResult> {
    return this.worktreeManager.reconcile(input);
  }

  getStorageUsage(input: NodeStorageUsageRequest): Promise<NodeStorageUsageResult> {
    return this.worktreeManager.getStorageUsage(input, path.join(this.dataDir, "agents"));
  }

  pruneMergedBranches(
    input: NodePruneMergedBranchesRequest,
  ): Promise<NodePruneMergedBranchesResult> {
    return this.worktreeManager.pruneMergedBranches(input);
  }
}
