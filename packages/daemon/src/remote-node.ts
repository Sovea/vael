import {
  type AgentCatalogEntry,
  type AgentInstallResult,
  type AgentProbeResult,
  type DiscoveredRepo,
  type NodeCleanupTaskRequest,
  type NodeCleanupTaskResult,
  type NodeDescriptor,
  type NodeExecuteRunRequest,
  type NodeExecutor,
  type NodeGetRepoDiffRequest,
  type NodeMountRepoRequest,
  type NodeMountRepoResult,
  type NodeReconcileRequest,
  type NodeReconcileResult,
  type NodeUnmountRepoRequest,
  type NormalizedRunEvent,
  type TaskRepoDiff,
  VaelError,
} from "@vael/shared";
import type { WebSocket } from "ws";

/**
 * Hub-side proxy implementing the exact same NodeExecutor interface as
 * LocalInProcessNode, multiplexing RPC calls over a remote node's outbound WebSocket.
 */
export class RemoteWsNodeExecutor implements NodeExecutor {
  readonly descriptor: NodeDescriptor;
  private readonly ws: WebSocket;
  private rpcSeq = 1;
  private readonly pending = new Map<
    number,
    {
      resolve: (val: unknown) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly runEventListeners = new Map<
    string,
    (event: NormalizedRunEvent) => void | Promise<void>
  >();

  constructor(descriptor: NodeDescriptor, ws: WebSocket) {
    this.descriptor = { ...descriptor, transport: "ws" };
    this.ws = ws;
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

  async handleRunEventNotification(runId: string, event: NormalizedRunEvent): Promise<void> {
    const listener = this.runEventListeners.get(runId);
    if (listener) {
      await listener(event);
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
  }

  private call<T>(method: string, params: unknown, timeoutMs = 120_000): Promise<T> {
    if (this.ws.readyState !== this.ws.OPEN) {
      return Promise.reject(
        new VaelError("NODE_OFFLINE", `Remote node '${this.descriptor.id}' is not connected`),
      );
    }

    const id = this.rpcSeq++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new VaelError(
            "INTERNAL_ERROR",
            `Remote node RPC '${method}' timed out after ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);
      timer.unref();

      this.pending.set(id, {
        resolve: resolve as (val: unknown) => void,
        reject,
        timer,
      });

      this.ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  scanRepos(roots: string[], maxDepth?: number): Promise<DiscoveredRepo[]> {
    return this.call<DiscoveredRepo[]>("node.scanRepos", { roots, maxDepth });
  }

  listAgents(options?: { refreshRegistry?: boolean }): Promise<AgentCatalogEntry[]> {
    return this.call<AgentCatalogEntry[]>("node.listAgents", options ?? {});
  }

  installAgent(agentId: string): Promise<AgentInstallResult> {
    return this.call<AgentInstallResult>("node.installAgent", { agentId }, 180_000);
  }

  probeAgent(
    agentId: string,
    overrides?: {
      commandOverride?: string | null;
      argsOverride?: string[] | null;
      hostEnv?: Record<string, string>;
    },
  ): Promise<AgentProbeResult> {
    return this.call<AgentProbeResult>("node.probeAgent", { agentId, overrides }, 30_000);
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

  async unmountRepo(input: NodeUnmountRepoRequest): Promise<void> {
    await this.call("node.unmountRepo", input);
  }

  getRepoDiff(input: NodeGetRepoDiffRequest): Promise<TaskRepoDiff> {
    return this.call<TaskRepoDiff>("node.getRepoDiff", input, 60_000);
  }

  async executeRun(
    input: NodeExecuteRunRequest,
    onEvent: (event: NormalizedRunEvent) => void | Promise<void>,
  ): Promise<void> {
    this.runEventListeners.set(input.runId, onEvent);
    try {
      await this.call("node.executeRun", input, 3_600_000);
    } finally {
      this.runEventListeners.delete(input.runId);
    }
  }

  async cancelRun(runId: string): Promise<void> {
    await this.call("node.cancelRun", { runId });
  }

  cleanupTask(input: NodeCleanupTaskRequest): Promise<NodeCleanupTaskResult> {
    return this.call<NodeCleanupTaskResult>("node.cleanupTask", input);
  }

  reconcile(input: NodeReconcileRequest): Promise<NodeReconcileResult> {
    return this.call<NodeReconcileResult>("node.reconcile", input);
  }
}
