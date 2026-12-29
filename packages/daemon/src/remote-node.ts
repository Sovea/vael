import {
  type AgentCatalogEntry,
  type AgentInstallResult,
  type AgentProbeResult,
  type AgentSetupProgress,
  type AuthSessionState,
  type BrowseDirectoryResult,
  type GlobalSkillRecord,
  type InspectedLocalRepo,
  type MountGitStatus,
  type NodeAckRunEventsRequest,
  type NodeCaptureCheckpointRequest,
  type NodeCaptureCheckpointResult,
  type NodeCleanupTaskRequest,
  type NodeCleanupTaskResult,
  type NodeCloneRepoRequest,
  type NodeCompleteTextRequest,
  type NodeCompleteTextResult,
  type NodeCreateRepoRequest,
  type NodeDescriptor,
  type NodeDrainRequest,
  type NodeDrainResult,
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
  type NodeReattachRunRequest,
  type NodeReattachRunResult,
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
  type NodeTerminalExitEvent,
  type NodeTerminalOutputEvent,
  type NodeUnmountRepoRequest,
  type NormalizedRunEvent,
  type PendingElicitationRequest,
  type PendingPermissionRequest,
  type PermissionMode,
  type RelayAuthCallbackResult,
  type RepoRefsResult,
  type RespondAuthElicitationInput,
  type RespondPermissionInput,
  type RespondRunElicitationInput,
  type TaskRepoDiff,
  type TerminalSessionRecord,
  VaelError,
} from "@vael/shared";
import type { Logger } from "pino";
import type { WebSocket } from "ws";

/**
 * Hub-side proxy implementing the exact same NodeExecutor interface as
 * LocalInProcessNode, multiplexing RPC calls over a remote node's outbound WebSocket.
 */
export class RemoteWsNodeExecutor implements NodeExecutor {
  readonly descriptor: NodeDescriptor;
  private readonly ws: WebSocket;
  private readonly logger?: Logger;
  private rpcSeq = 1;
  private readonly pending = new Map<
    number,
    {
      resolve: (val: unknown) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
      resetTimer: () => void;
    }
  >();
  private readonly runEventListeners = new Map<
    string,
    (event: NormalizedRunEvent) => void | Promise<void>
  >();
  private readonly permissionListeners = new Map<
    string,
    (request: PendingPermissionRequest) => void | Promise<void>
  >();
  private readonly elicitationListeners = new Map<
    string,
    (request: PendingElicitationRequest) => void | Promise<void>
  >();
  private readonly agentProgressListeners = new Map<
    string,
    (progress: AgentSetupProgress) => void
  >();
  private readonly agentProgressRpcIds = new Map<string, Set<number>>();
  private readonly authStateListeners = new Map<string, (state: AuthSessionState) => void>();
  private readonly terminalEventListeners = new Set<NodeTerminalEventListener>();

  constructor(descriptor: NodeDescriptor, ws: WebSocket, logger?: Logger) {
    this.descriptor = { ...descriptor, transport: "ws" };
    this.ws = ws;
    this.logger = logger;
  }

  handleRpcResponse(id: number, result: unknown, error?: { message?: string }): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pending.delete(id);
    if (error) {
      entry.reject(new VaelError("INTERNAL_ERROR", error.message ?? "Remote node RPC error"));
    } else {
      entry.resolve(result);
    }
  }

  hasRunEventListener(runId: string): boolean {
    return this.runEventListeners.has(runId);
  }

  hasPermissionListener(runId: string): boolean {
    return this.permissionListeners.has(runId);
  }

  hasElicitationListener(runId: string): boolean {
    return this.elicitationListeners.has(runId);
  }

  async handleRunEventNotification(runId: string, event: NormalizedRunEvent): Promise<void> {
    const listener = this.runEventListeners.get(runId);
    if (listener) {
      await listener(event);
    }
  }

  async handlePermissionRequestNotification(
    runId: string,
    request: PendingPermissionRequest,
  ): Promise<void> {
    const listener = this.permissionListeners.get(runId);
    if (listener) {
      await listener(request);
    }
  }

  async handleElicitationRequestNotification(
    runId: string,
    request: PendingElicitationRequest,
  ): Promise<void> {
    const listener = this.elicitationListeners.get(runId);
    if (listener) {
      await listener(request);
    }
  }

  handleAgentProgressNotification(progress: AgentSetupProgress): void {
    const rpcIds = this.agentProgressRpcIds.get(progress.agentId);
    if (rpcIds) {
      for (const id of rpcIds) {
        this.pending.get(id)?.resetTimer();
      }
    }
    const listener = this.agentProgressListeners.get(progress.agentId);
    if (listener) {
      listener(progress);
    }
  }

  handleAgentAuthNotification(sessionId: string, state: AuthSessionState): void {
    const listener = this.authStateListeners.get(sessionId);
    if (listener) {
      listener(state);
    }
  }

  handleTerminalOutputNotification(event: NodeTerminalOutputEvent): void {
    for (const listener of this.terminalEventListeners) {
      listener.onOutput(event);
    }
  }

  handleTerminalExitNotification(event: NodeTerminalExitEvent): void {
    for (const listener of this.terminalEventListeners) {
      listener.onExit(event);
    }
  }

  rejectAllPending(): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(
        new VaelError("NODE_OFFLINE", `Remote node '${this.descriptor.id}' disconnected`, {
          nodeId: this.descriptor.id,
        }),
      );
      this.pending.delete(id);
    }
    this.runEventListeners.clear();
    this.permissionListeners.clear();
    this.agentProgressListeners.clear();
    this.agentProgressRpcIds.clear();
    this.authStateListeners.clear();
    this.terminalEventListeners.clear();
  }

  private call<T>(
    method: string,
    params: unknown,
    timeoutMs = 120_000,
    options?: { progressAgentId?: string },
  ): Promise<T> {
    if (this.ws.readyState !== this.ws.OPEN) {
      return Promise.reject(
        new VaelError("NODE_OFFLINE", `Remote node '${this.descriptor.id}' is not connected`),
      );
    }

    const id = this.rpcSeq++;
    const startedAt = Date.now();
    const progressAgentId = options?.progressAgentId;

    const cleanupProgressLink = () => {
      if (!progressAgentId) return;
      const set = this.agentProgressRpcIds.get(progressAgentId);
      if (set) {
        set.delete(id);
        if (set.size === 0) {
          this.agentProgressRpcIds.delete(progressAgentId);
        }
      }
    };

    return new Promise<T>((resolve, reject) => {
      const armTimer = () => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          cleanupProgressLink();
          const durationMs = Date.now() - startedAt;
          this.logger?.warn(
            { nodeId: this.descriptor.id, method, durationMs, timeoutMs },
            "Remote node RPC timed out",
          );
          reject(
            new VaelError(
              "INTERNAL_ERROR",
              `Remote node RPC '${method}' timed out after ${timeoutMs}ms`,
            ),
          );
        }, timeoutMs);
        timer.unref();
        return timer;
      };

      const entry = {
        resolve: (val: unknown) => {
          cleanupProgressLink();
          const durationMs = Date.now() - startedAt;
          if (durationMs >= 1_000) {
            this.logger?.warn(
              { nodeId: this.descriptor.id, method, durationMs },
              "Slow remote node RPC",
            );
          } else {
            this.logger?.debug(
              { nodeId: this.descriptor.id, method, durationMs },
              "Remote node RPC completed",
            );
          }
          resolve(val as T);
        },
        reject: (err: Error) => {
          cleanupProgressLink();
          const durationMs = Date.now() - startedAt;
          this.logger?.warn(
            { nodeId: this.descriptor.id, method, durationMs, err: err.message },
            "Remote node RPC failed",
          );
          reject(err);
        },
        timer: armTimer(),
        resetTimer: () => {
          clearTimeout(entry.timer);
          entry.timer = armTimer();
        },
      };

      this.pending.set(id, entry);
      if (progressAgentId) {
        let set = this.agentProgressRpcIds.get(progressAgentId);
        if (!set) {
          set = new Set();
          this.agentProgressRpcIds.set(progressAgentId, set);
        }
        set.add(id);
      }

      this.ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  inspectLocalRepo(localPath: string): Promise<InspectedLocalRepo> {
    return this.call<InspectedLocalRepo>("node.inspectLocalRepo", { localPath });
  }

  browseDirectory(input?: { path?: string; showHidden?: boolean }): Promise<BrowseDirectoryResult> {
    return this.call<BrowseDirectoryResult>("node.browseDirectory", input ?? {});
  }

  cloneRepo(input: NodeCloneRepoRequest): Promise<InspectedLocalRepo> {
    return this.call<InspectedLocalRepo>("node.cloneRepo", input, 310_000);
  }

  createLocalRepo(input: NodeCreateRepoRequest): Promise<InspectedLocalRepo> {
    return this.call<InspectedLocalRepo>("node.createLocalRepo", input);
  }

  listSkills(): Promise<GlobalSkillRecord[]> {
    return this.call<GlobalSkillRecord[]>("node.listSkills", {});
  }

  listAgents(options?: {
    refreshRegistry?: boolean;
    proxy?: NodeProxyConfig;
  }): Promise<AgentCatalogEntry[]> {
    return this.call<AgentCatalogEntry[]>("node.listAgents", options ?? {});
  }

  async installAgent(
    agentId: string,
    onProgress?: (progress: AgentSetupProgress) => void,
    options?: { signal?: AbortSignal; proxy?: NodeProxyConfig },
  ): Promise<AgentInstallResult> {
    if (onProgress) {
      this.agentProgressListeners.set(agentId, onProgress);
    }
    const onAbort = () => {
      void this.cancelAgentSetup(agentId).catch(() => {});
    };
    if (options?.signal) {
      if (options.signal.aborted) {
        onAbort();
      } else {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
    }
    try {
      // Idle timeout renewed on every node.agentProgress tick so long healthy downloads never time out.
      return await this.call<AgentInstallResult>(
        "node.installAgent",
        { agentId, ...(options?.proxy ? { proxy: options.proxy } : {}) },
        90_000,
        {
          progressAgentId: agentId,
        },
      );
    } finally {
      if (options?.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }
      if (onProgress) {
        this.agentProgressListeners.delete(agentId);
      }
    }
  }

  testProxy(input?: { proxy?: NodeProxyConfig; targetUrl?: string }): Promise<NodeProxyTestResult> {
    return this.call<NodeProxyTestResult>("node.testProxy", input ?? {}, 20_000);
  }

  async cancelAgentSetup(agentId: string): Promise<void> {
    await this.call("node.cancelAgentSetup", { agentId }, 15_000);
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
    if (onProgress) {
      this.agentProgressListeners.set(agentId, onProgress);
    }
    const onAbort = () => {
      void this.cancelAgentSetup(agentId).catch(() => {});
    };
    if (options?.signal) {
      if (options.signal.aborted) {
        onAbort();
      } else {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }
    }
    try {
      return await this.call<AgentProbeResult>("node.probeAgent", { agentId, overrides }, 75_000, {
        progressAgentId: agentId,
      });
    } finally {
      if (options?.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }
      if (onProgress) {
        this.agentProgressListeners.delete(agentId);
      }
    }
  }

  async completeText(
    input: NodeCompleteTextRequest,
    _options?: { signal?: AbortSignal },
  ): Promise<NodeCompleteTextResult> {
    const rpcTimeoutMs = Math.max(15_000, (input.timeoutMs ?? 25_000) + 10_000);
    return await this.call<NodeCompleteTextResult>("node.completeText", input, rpcTimeoutMs);
  }

  async startAgentAuth(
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
    this.authStateListeners.set(input.sessionId, onUpdate);
    try {
      return await this.call<AuthSessionState>("node.startAgentAuth", input, 600_000);
    } finally {
      this.authStateListeners.delete(input.sessionId);
    }
  }

  async respondAgentAuth(sessionId: string, response: RespondAuthElicitationInput): Promise<void> {
    await this.call("node.respondAgentAuth", { sessionId, response }, 30_000);
  }

  async cancelAgentAuth(sessionId: string): Promise<void> {
    await this.call("node.cancelAgentAuth", { sessionId }, 30_000);
  }

  relayAgentAuthCallback(sessionId: string, callbackUrl: string): Promise<RelayAuthCallbackResult> {
    return this.call<RelayAuthCallbackResult>(
      "node.relayAgentAuthCallback",
      { sessionId, callbackUrl },
      30_000,
    );
  }

  async logoutAgent(
    agentId: string,
    overrides?: {
      commandOverride?: string | null;
      argsOverride?: string[] | null;
      hostEnv?: Record<string, string>;
    },
  ): Promise<void> {
    await this.call("node.logoutAgent", { agentId, overrides }, 30_000);
  }

  ensureTaskWorkspace(input: {
    taskId: string;
    specMd: string;
    portSlot: { slotId: number; portBase: number; portEnd: number };
  }): Promise<{ taskDir: string; workspaceDir: string; envFilePath: string }> {
    return this.call("node.ensureTaskWorkspace", input);
  }

  mountRepo(input: NodeMountRepoRequest): Promise<NodeMountRepoResult> {
    return this.call<NodeMountRepoResult>("node.mountRepo", input);
  }

  listRepoRefs(input: NodeListRepoRefsRequest): Promise<RepoRefsResult> {
    return this.call<RepoRefsResult>("node.listRepoRefs", input, 30_000);
  }

  retargetMount(input: NodeRetargetMountRequest): Promise<NodeRetargetMountResult> {
    return this.call<NodeRetargetMountResult>("node.retargetMount", input, 60_000);
  }

  async unmountRepo(input: NodeUnmountRepoRequest): Promise<void> {
    await this.call("node.unmountRepo", input);
  }

  getRepoDiff(input: NodeGetRepoDiffRequest): Promise<TaskRepoDiff> {
    return this.call<TaskRepoDiff>("node.getRepoDiff", input, 60_000);
  }

  getMountGitStatus(input: NodeGetMountGitStatusRequest): Promise<MountGitStatus> {
    return this.call<MountGitStatus>("node.getMountGitStatus", input, 30_000);
  }

  listTaskFiles(input: NodeListTaskFilesRequest): Promise<NodeListTaskFilesResult> {
    return this.call<NodeListTaskFilesResult>("node.listTaskFiles", input, 30_000);
  }

  readTaskFile(input: NodeReadTaskFileRequest): Promise<NodeReadTaskFileResult> {
    return this.call<NodeReadTaskFileResult>("node.readTaskFile", input, 30_000);
  }

  readTaskFileRaw(input: NodeReadTaskFileRawRequest): Promise<NodeReadTaskFileRawResult> {
    return this.call<NodeReadTaskFileRawResult>("node.readTaskFileRaw", input, 30_000);
  }

  captureCheckpoint(input: NodeCaptureCheckpointRequest): Promise<NodeCaptureCheckpointResult> {
    return this.call<NodeCaptureCheckpointResult>("node.captureCheckpoint", input, 60_000);
  }

  inspectCheckpointDiff(
    input: NodeInspectCheckpointDiffRequest,
  ): Promise<NodeInspectCheckpointDiffResult> {
    return this.call<NodeInspectCheckpointDiffResult>("node.inspectCheckpointDiff", input, 60_000);
  }

  restoreCheckpoint(input: NodeRestoreCheckpointRequest): Promise<NodeRestoreCheckpointResult> {
    return this.call<NodeRestoreCheckpointResult>("node.restoreCheckpoint", input, 60_000);
  }

  async pruneTaskCheckpoints(input: NodePruneCheckpointsRequest): Promise<void> {
    await this.call("node.pruneTaskCheckpoints", input, 30_000);
  }

  startRun(input: NodeExecuteRunRequest): Promise<{ accepted: boolean }> {
    return this.call<{ accepted: boolean }>("node.startRun", input, 30_000);
  }

  reattachRun(input: NodeReattachRunRequest): Promise<NodeReattachRunResult> {
    return this.call<NodeReattachRunResult>("node.reattachRun", input, 30_000);
  }

  async ackRunEvents(input: NodeAckRunEventsRequest): Promise<void> {
    await this.call("node.ackRunEvents", input, 15_000);
  }

  drain(input?: NodeDrainRequest): Promise<NodeDrainResult> {
    return this.call<NodeDrainResult>("node.drain", input ?? {}, 15_000);
  }

  selfUpdate(input: NodeSelfUpdateRequest): Promise<NodeSelfUpdateResult> {
    return this.call<NodeSelfUpdateResult>("node.selfUpdate", input, 30_000);
  }

  async executeRun(
    input: NodeExecuteRunRequest,
    onEvent: (event: NormalizedRunEvent) => void | Promise<void>,
    onPermissionRequest?: (request: PendingPermissionRequest) => void | Promise<void>,
    onElicitationRequest?: (request: PendingElicitationRequest) => void | Promise<void>,
  ): Promise<void> {
    this.runEventListeners.set(input.runId, onEvent);
    if (onPermissionRequest) {
      this.permissionListeners.set(input.runId, onPermissionRequest);
    }
    if (onElicitationRequest) {
      this.elicitationListeners.set(input.runId, onElicitationRequest);
    }
    try {
      await this.call("node.executeRun", input, 3_600_000);
    } finally {
      this.runEventListeners.delete(input.runId);
      this.permissionListeners.delete(input.runId);
      this.elicitationListeners.delete(input.runId);
    }
  }

  async respondRunPermission(
    runId: string,
    requestId: string,
    response: RespondPermissionInput,
  ): Promise<void> {
    await this.call("node.respondRunPermission", { runId, requestId, response }, 30_000);
  }

  async respondRunElicitation(
    runId: string,
    requestId: string,
    response: RespondRunElicitationInput,
  ): Promise<void> {
    await this.call("node.respondRunElicitation", { runId, requestId, response }, 30_000);
  }

  async updateRunPermissionMode(
    runId: string,
    permissionMode: PermissionMode,
  ): Promise<{ autoApprovedRequestIds: string[] }> {
    return this.call<{ autoApprovedRequestIds: string[] }>(
      "node.updateRunPermissionMode",
      { runId, permissionMode },
      30_000,
    );
  }

  async cancelRun(runId: string): Promise<void> {
    await this.call("node.cancelRun", { runId });
  }

  openTerminal(input: NodeOpenTerminalRequest): Promise<TerminalSessionRecord> {
    return this.call<TerminalSessionRecord>("node.openTerminal", input, 30_000);
  }

  listTerminals(taskId?: string): Promise<TerminalSessionRecord[]> {
    return this.call<TerminalSessionRecord[]>("node.listTerminals", { taskId }, 15_000);
  }

  attachTerminal(sessionId: string): Promise<NodeTerminalAttachResult> {
    return this.call<NodeTerminalAttachResult>("node.attachTerminal", { sessionId }, 15_000);
  }

  async writeTerminal(sessionId: string, dataBase64: string): Promise<void> {
    await this.call("node.writeTerminal", { sessionId, dataBase64 }, 15_000);
  }

  async resizeTerminal(sessionId: string, cols: number, rows: number): Promise<void> {
    await this.call("node.resizeTerminal", { sessionId, cols, rows }, 15_000);
  }

  async closeTerminal(sessionId: string): Promise<void> {
    await this.call("node.closeTerminal", { sessionId }, 15_000);
  }

  async closeTaskTerminals(taskId: string): Promise<void> {
    await this.call("node.closeTaskTerminals", { taskId }, 15_000);
  }

  subscribeTerminalEvents(listener: NodeTerminalEventListener): () => void {
    this.terminalEventListeners.add(listener);
    return () => {
      this.terminalEventListeners.delete(listener);
    };
  }

  cleanupTask(input: NodeCleanupTaskRequest): Promise<NodeCleanupTaskResult> {
    return this.call<NodeCleanupTaskResult>("node.cleanupTask", input);
  }

  reconcile(input: NodeReconcileRequest): Promise<NodeReconcileResult> {
    return this.call<NodeReconcileResult>("node.reconcile", input);
  }

  getStorageUsage(input: NodeStorageUsageRequest): Promise<NodeStorageUsageResult> {
    return this.call<NodeStorageUsageResult>("node.getStorageUsage", input, 60_000);
  }

  pruneMergedBranches(
    input: NodePruneMergedBranchesRequest,
  ): Promise<NodePruneMergedBranchesResult> {
    return this.call<NodePruneMergedBranchesResult>("node.pruneMergedBranches", input, 60_000);
  }
}
