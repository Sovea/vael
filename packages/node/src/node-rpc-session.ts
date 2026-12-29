import {
  BRAND,
  isVaelError,
  isValidUpdateVersionTarget,
  type JsonRpcErrorResponse,
  JsonRpcRequestSchema,
  type JsonRpcSuccessResponse,
  MIN_PROTOCOL_VERSION,
  type NodeAckRunEventsRequest,
  type NodeBufferedRunEvent,
  type NodeCaptureCheckpointRequest,
  type NodeCleanupTaskRequest,
  type NodeCloneRepoRequest,
  type NodeCreateRepoRequest,
  type NodeDescriptor,
  type NodeDrainRequest,
  type NodeDrainResult,
  type NodeExecuteRunRequest,
  type NodeGetMountGitStatusRequest,
  type NodeGetRepoDiffRequest,
  type NodeInspectCheckpointDiffRequest,
  type NodeListRepoRefsRequest,
  type NodeListTaskFilesRequest,
  type NodeManagedRunSummary,
  type NodeMcpProxyRequest,
  type NodeMcpProxyResponse,
  type NodeMountRepoRequest,
  type NodeOpenTerminalRequest,
  type NodeProxyConfig,
  type NodePruneCheckpointsRequest,
  type NodePruneMergedBranchesRequest,
  type NodeReadTaskFileRawRequest,
  type NodeReadTaskFileRequest,
  type NodeReattachRunRequest,
  type NodeReattachRunResult,
  type NodeReconcileRequest,
  type NodeRestoreCheckpointRequest,
  type NodeRetargetMountRequest,
  NodeSelfUpdateRequestSchema,
  type NodeSelfUpdateResult,
  type NodeStorageUsageRequest,
  type NodeUnmountRepoRequest,
  type NormalizedRunEvent,
  type PendingElicitationRequest,
  type PendingPermissionRequest,
  type PermissionMode,
  PROTOCOL_VERSION,
  type RespondAuthElicitationInput,
  type RespondPermissionInput,
  type RespondRunElicitationInput,
  VaelError,
} from "@vael/shared";
import type { Logger } from "pino";
import WebSocket from "ws";
import { LocalInProcessNode, type LocalNodeOptions } from "./local-node.js";
import {
  defaultNodeMcpBinPath,
  NodeMcpTunnelBridge,
  rewriteRunRequestForRemoteTunnel,
} from "./mcp-bridge.js";
import { readRuntimePackageMetadata, spawnDetachedPackageUpdater } from "./package-update.js";
import {
  isStrippedPosixEnv,
  primeToolchainEnvIfStripped,
  probeLoginShellEnv,
} from "./platform/toolchain-env.js";

const MAX_BUFFERED_EVENTS_PER_RUN = 6000;
const FINISHED_RUN_TTL_MS = 60 * 60 * 1000;

export const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
export const DEFAULT_HUB_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_SELF_UPDATE_WATCHDOG_MS = 180_000;

interface ManagedRunEntry {
  runId: string;
  taskId: string;
  dispatchId: string;
  status: "running" | "finished";
  nextSeq: number;
  ackedSeq: number;
  hasTerminalEvent: boolean;
  events: NodeBufferedRunEvent[];
  pendingPermissions: Map<string, PendingPermissionRequest>;
  pendingElicitations: Map<string, PendingElicitationRequest>;
  finishedAt: number | null;
}

export interface NodeDrainCompleteInfo {
  restartOnExit: boolean;
}

export interface NodeRpcSessionOptions extends LocalNodeOptions {
  heartbeatIntervalMs?: number;
  hubLivenessTimeoutMs?: number;
  hubRequestTimeoutMs?: number;
  selfUpdateWatchdogMs?: number;
  keepProcessAlive?: boolean;
  mcpBinPath?: string;
  onDrainComplete?: (info: NodeDrainCompleteInfo) => void;
  spawnUpdaterFn?: typeof spawnDetachedPackageUpdater;
}

/**
 * Transport-agnostic JSON-RPC 2.0 session for a remote Vael execution node.
 * Works identically whether the underlying WebSocket was dialed outbound by the node
 * (`VaelNodeWsClient`) or accepted inbound from the hub (`VaelNodeServer`).
 */
export class NodeRpcSession {
  readonly localNode: LocalInProcessNode;
  readonly descriptor: NodeDescriptor;
  private readonly heartbeatIntervalMs: number;
  private readonly hubLivenessTimeoutMs: number;
  private readonly hubRequestTimeoutMs: number;
  private readonly selfUpdateWatchdogMs: number;
  private readonly keepProcessAlive: boolean;
  private readonly mcpBinPath: string;
  private readonly dataDir: string;
  private readonly logger?: Logger;
  private readonly onDrainComplete?: (info: NodeDrainCompleteInfo) => void;
  private readonly customSelfUpdateHandler?: (input: {
    targetVersion: string;
    registryUrl?: string;
    waitForIdle: boolean;
    proxy?: NodeProxyConfig;
  }) => Promise<NodeSelfUpdateResult>;
  private readonly spawnUpdaterFn: typeof spawnDetachedPackageUpdater;
  private selfUpdateWatchdog: ReturnType<typeof setTimeout> | null = null;
  private hubCapabilities = new Set<string>();
  private pendingSelfUpdate: {
    targetVersion: string;
    registryUrl: string;
    packageName: string;
    updateStrategy: "npm" | "pnpm";
    proxy?: NodeProxyConfig;
  } | null = null;

  private ws: WebSocket | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private lastHubActivityAt = Date.now();
  private draining = false;
  private exitWhenIdle = false;
  private restartOnExit = false;
  private drainExitScheduled = false;
  private rpcSeq = 1;
  private readonly managedRuns = new Map<string, ManagedRunEntry>();
  private readonly unsubscribeTerminalEvents: () => void;
  private readonly mcpBridge: NodeMcpTunnelBridge;
  private readonly pendingClientRpcs = new Map<
    number,
    {
      resolve: (val: unknown) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(options: NodeRpcSessionOptions) {
    this.localNode = new LocalInProcessNode(options);
    this.descriptor = {
      ...this.localNode.descriptor,
      transport: "ws",
    };
    this.logger = options.logger?.child({ component: "rpc-session" });
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.hubLivenessTimeoutMs = options.hubLivenessTimeoutMs ?? this.heartbeatIntervalMs * 3;
    this.hubRequestTimeoutMs = options.hubRequestTimeoutMs ?? DEFAULT_HUB_REQUEST_TIMEOUT_MS;
    this.selfUpdateWatchdogMs = options.selfUpdateWatchdogMs ?? DEFAULT_SELF_UPDATE_WATCHDOG_MS;
    this.keepProcessAlive = options.keepProcessAlive ?? false;
    this.mcpBinPath = options.mcpBinPath ?? defaultNodeMcpBinPath();
    this.dataDir = options.dataDir;
    this.onDrainComplete = options.onDrainComplete;
    this.customSelfUpdateHandler = options.onSelfUpdate;
    this.spawnUpdaterFn = options.spawnUpdaterFn ?? spawnDetachedPackageUpdater;
    this.mcpBridge = new NodeMcpTunnelBridge((req) => this.proxyMcpRequestToHub(req));
    this.localNode.setFallbackHandoffResolver(async (runId, dispatchId) => {
      try {
        const res = (await this.sendHubRequest(
          "hub.getRunFallbackHandoff",
          { runId, dispatchId },
          15_000,
        )) as { markdown?: string | null } | null;
        return typeof res?.markdown === "string" ? res.markdown : null;
      } catch {
        return null;
      }
    });
    primeToolchainEnvIfStripped();
    this.unsubscribeTerminalEvents = this.localNode.subscribeTerminalEvents({
      onOutput: (event) => {
        this.sendNotification("node.terminalOutput", event);
      },
      onExit: (event) => {
        this.sendNotification("node.terminalExit", event);
      },
    });
  }

  isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  isDraining(): boolean {
    return this.draining;
  }

  getActiveRunCount(): number {
    let count = 0;
    for (const entry of this.managedRuns.values()) {
      if (entry.status === "running") count += 1;
    }
    return count;
  }

  getManagedRunSummaries(): NodeManagedRunSummary[] {
    this.pruneExpiredFinishedRuns();
    const out: NodeManagedRunSummary[] = [];
    for (const entry of this.managedRuns.values()) {
      out.push({
        runId: entry.runId,
        taskId: entry.taskId,
        dispatchId: entry.dispatchId,
        status: entry.status,
        latestEventSeq: entry.nextSeq - 1,
        ackedEventSeq: entry.ackedSeq,
        pendingPermissions: [...entry.pendingPermissions.values()],
        pendingElicitations: [...entry.pendingElicitations.values()],
      });
    }
    return out;
  }

  requestDrain(exitWhenIdle = false, restartOnExit = false): NodeDrainResult {
    this.draining = true;
    if (exitWhenIdle) {
      this.exitWhenIdle = true;
    }
    if (restartOnExit) {
      this.restartOnExit = true;
    }
    const activeRuns = this.getActiveRunCount();
    // Immediately release idle warm ACP processes so draining nodes drop memory and exit cleanly.
    void this.localNode.acpAdapter.disposeWarmPools().catch(() => {});
    this.sendNotification("node.statusUpdate", {
      nodeId: this.descriptor.id,
      status: "draining",
      activeRuns,
    });
    const exiting = this.maybeTriggerDrainComplete();
    return {
      draining: true,
      activeRuns,
      exiting,
    };
  }

  cancelDrain(): NodeDrainResult {
    this.clearSelfUpdateWatchdog();
    this.pendingSelfUpdate = null;
    this.draining = false;
    this.exitWhenIdle = false;
    this.restartOnExit = false;
    this.drainExitScheduled = false;
    const activeRuns = this.getActiveRunCount();
    this.sendNotification("node.statusUpdate", {
      nodeId: this.descriptor.id,
      status: "online",
      activeRuns,
    });
    return {
      draining: false,
      activeRuns,
      exiting: false,
    };
  }

  private clearSelfUpdateWatchdog(): void {
    if (this.selfUpdateWatchdog) {
      clearTimeout(this.selfUpdateWatchdog);
      this.selfUpdateWatchdog = null;
    }
  }

  private armSelfUpdateWatchdog(targetVersion: string): void {
    this.clearSelfUpdateWatchdog();
    this.selfUpdateWatchdog = setTimeout(() => {
      this.selfUpdateWatchdog = null;
      if (!this.draining || this.pendingSelfUpdate) return;
      console.error(
        `[${BRAND.nodeBin}] Self-update to ${targetVersion} did not restart this node within ${Math.round(this.selfUpdateWatchdogMs / 1000)}s; clearing draining state. Inspect updater.log in ${this.dataDir}.`,
      );
      this.cancelDrain();
    }, this.selfUpdateWatchdogMs);
    this.selfUpdateWatchdog.unref();
  }

  /**
   * Binds a freshly opened WebSocket to this session, wires message/ping/pong handlers,
   * completes the `node.register` handshake, and starts heartbeats.
   */
  async attachOpenSocket(ws: WebSocket, onSocketClosed?: (code?: number) => void): Promise<void> {
    if (this.ws && this.ws !== ws) {
      const prev = this.ws;
      this.detachSocket(prev, new Error("Superseded by a newer hub connection"));
      if (prev.readyState === WebSocket.OPEN || prev.readyState === WebSocket.CONNECTING) {
        try {
          prev.close(1000, "Replaced by newer connection");
        } catch {
          prev.terminate();
        }
      }
    }

    this.ws = ws;
    this.lastHubActivityAt = Date.now();
    let closed = false;

    const handleClose = (code?: number) => {
      if (closed) return;
      closed = true;
      const wasActive = this.ws === ws;
      if (wasActive) {
        this.detachSocket(ws, new Error("WebSocket connection closed"));
      }
      onSocketClosed?.(code);
    };

    ws.on("message", (raw) => {
      this.lastHubActivityAt = Date.now();
      void this.handleIncoming(raw.toString("utf8"));
    });

    ws.on("pong", () => {
      this.lastHubActivityAt = Date.now();
    });

    ws.on("ping", () => {
      this.lastHubActivityAt = Date.now();
    });

    ws.once("close", (code) => {
      handleClose(code);
    });

    ws.on("error", () => {
      if (ws.readyState !== WebSocket.OPEN) {
        handleClose();
      }
    });

    const registerResult = (await this.sendHubRequest("node.register", {
      protocolVersion: this.descriptor.protocolVersion ?? PROTOCOL_VERSION,
      minProtocolVersion: this.descriptor.minProtocolVersion ?? MIN_PROTOCOL_VERSION,
      appVersion: this.descriptor.appVersion ?? null,
      capabilities: this.descriptor.capabilities ?? [],
      updateStrategy: this.descriptor.updateStrategy ?? "manual",
      descriptor: this.descriptor,
      draining: this.draining,
      activeRuns: this.getManagedRunSummaries(),
    })) as { hubCapabilities?: unknown } | undefined;

    if (Array.isArray(registerResult?.hubCapabilities)) {
      this.hubCapabilities = new Set(
        registerResult.hubCapabilities.filter((c): c is string => typeof c === "string"),
      );
    }

    if (closed || this.ws !== ws) {
      return;
    }

    this.lastHubActivityAt = Date.now();
    this.startHeartbeat(ws);
  }

  detachSocket(ws: WebSocket, reason = new Error("WebSocket detached")): void {
    if (this.ws !== ws) return;
    this.ws = null;
    this.clearHeartbeatTimer();
    this.rejectPendingClientRpcs(reason);
  }

  async closeSocket(): Promise<void> {
    this.clearHeartbeatTimer();
    this.rejectPendingClientRpcs(new Error("WebSocket session disconnected"));
    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      await new Promise<void>((resolve) => {
        if (sock.readyState === WebSocket.CLOSED) {
          resolve();
          return;
        }
        sock.once("close", () => resolve());
        if (sock.readyState === WebSocket.CONNECTING) {
          sock.terminate();
        } else {
          sock.close();
        }
      });
    }
  }

  async dispose(): Promise<void> {
    this.clearSelfUpdateWatchdog();
    await this.closeSocket();
    this.unsubscribeTerminalEvents();
    this.localNode.terminalManager.closeAll();
    await this.localNode.dispose();
    await this.mcpBridge.close();
  }

  private clearHeartbeatTimer(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private rejectPendingClientRpcs(error: Error): void {
    for (const [id, pending] of this.pendingClientRpcs.entries()) {
      clearTimeout(pending.timer);
      this.pendingClientRpcs.delete(id);
      pending.reject(error);
    }
  }

  private pruneExpiredFinishedRuns(): void {
    const now = Date.now();
    for (const [runId, entry] of this.managedRuns.entries()) {
      if (
        entry.status === "finished" &&
        entry.finishedAt !== null &&
        now - entry.finishedAt > FINISHED_RUN_TTL_MS
      ) {
        this.managedRuns.delete(runId);
      }
    }
  }

  private hasUnsettledRuns(): boolean {
    this.pruneExpiredFinishedRuns();
    for (const entry of this.managedRuns.values()) {
      if (entry.status === "running") return true;
      if (entry.events.length > 0) {
        return true;
      }
    }
    return false;
  }

  getHubCapabilities(): string[] {
    return [...this.hubCapabilities];
  }

  private async handleSelfUpdate(input: {
    targetVersion: string;
    registryUrl?: string;
    waitForIdle: boolean;
    proxy?: NodeProxyConfig;
  }): Promise<NodeSelfUpdateResult> {
    if (!isValidUpdateVersionTarget(input.targetVersion)) {
      throw new VaelError("VALIDATION_ERROR", `Invalid target version '${input.targetVersion}'`);
    }
    if (this.customSelfUpdateHandler) {
      return await this.customSelfUpdateHandler(input);
    }
    const meta = readRuntimePackageMetadata({ fromModuleUrl: import.meta.url });
    const strategy = this.descriptor.updateStrategy ?? meta.updateStrategy;
    const currentVersion = this.descriptor.appVersion ?? meta.currentVersion;
    if (strategy === "manual") {
      return {
        ok: false,
        status: "unsupported",
        currentVersion,
        targetVersion: input.targetVersion,
        activeRuns: this.getActiveRunCount(),
        message:
          "This machine was not installed from an npm/pnpm global package. Update it manually.",
      };
    }

    const normalizedTarget = input.targetVersion.trim().replace(/^v/i, "");
    const normalizedCurrent = currentVersion.trim().replace(/^v/i, "");
    if (normalizedTarget !== "latest" && normalizedTarget === normalizedCurrent) {
      return {
        ok: true,
        status: "up_to_date",
        currentVersion,
        targetVersion: input.targetVersion,
        activeRuns: this.getActiveRunCount(),
        message: `Machine is already on v${currentVersion}.`,
      };
    }

    // Warm login-shell PATH cache before either deferred or immediate detached update
    // so stripped POSIX service environments (launchd/systemd) can resolve pnpm/npm/vael.
    if (isStrippedPosixEnv()) {
      await probeLoginShellEnv();
    }

    const registryUrl = input.registryUrl ?? meta.registryUrl;
    const activeRuns = this.getActiveRunCount();

    if (input.waitForIdle && activeRuns > 0) {
      this.pendingSelfUpdate = {
        targetVersion: input.targetVersion,
        registryUrl,
        packageName: meta.packageName,
        updateStrategy: strategy,
        proxy: input.proxy,
      };
      this.requestDrain(true);
      return {
        ok: true,
        status: "draining",
        currentVersion,
        targetVersion: input.targetVersion,
        activeRuns,
        message: `Draining ${activeRuns} active run(s); will install ${meta.packageName}@${input.targetVersion} and restart once idle.`,
      };
    }

    // Mark draining immediately so the Hub stops dispatching new runs during package installation.
    this.requestDrain(false);
    try {
      this.spawnUpdaterFn({
        kind: "node",
        packageName: meta.packageName,
        targetVersion: input.targetVersion,
        registryUrl,
        updateStrategy: strategy,
        dataDir: this.dataDir,
        proxy: input.proxy,
      });
    } catch (err) {
      this.cancelDrain();
      throw err;
    }
    this.armSelfUpdateWatchdog(input.targetVersion);
    return {
      ok: true,
      status: "scheduled",
      currentVersion,
      targetVersion: input.targetVersion,
      activeRuns,
      message: `Scheduled update to ${meta.packageName}@${input.targetVersion} from ${registryUrl}.`,
    };
  }

  private maybeTriggerDrainComplete(): boolean {
    if (!this.draining || !this.exitWhenIdle || this.drainExitScheduled) {
      return false;
    }
    if (this.hasUnsettledRuns()) {
      return false;
    }
    this.drainExitScheduled = true;
    const pendingUpdate = this.pendingSelfUpdate;
    this.pendingSelfUpdate = null;
    if (pendingUpdate) {
      // Keep the drained node process alive while the detached updater installs the new package
      // and invokes `<cli> node restart` (so a transient install failure never strands the node).
      try {
        this.spawnUpdaterFn({
          kind: "node",
          packageName: pendingUpdate.packageName,
          targetVersion: pendingUpdate.targetVersion,
          registryUrl: pendingUpdate.registryUrl,
          updateStrategy: pendingUpdate.updateStrategy,
          dataDir: this.dataDir,
          proxy: pendingUpdate.proxy,
        });
        this.armSelfUpdateWatchdog(pendingUpdate.targetVersion);
      } catch (err) {
        console.error(
          `[${BRAND.nodeBin}] Failed to launch deferred updater for ${pendingUpdate.targetVersion}: ${err instanceof Error ? err.message : String(err)}`,
        );
        this.cancelDrain();
        return false;
      }
      return true;
    }
    const restartOnExit = this.restartOnExit;
    const timer = setTimeout(() => {
      void this.dispose().finally(() => {
        this.onDrainComplete?.({ restartOnExit });
      });
    }, 50);
    timer.unref();
    return true;
  }

  private startHeartbeat(ws: WebSocket): void {
    this.clearHeartbeatTimer();
    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) {
        return;
      }
      if (Date.now() - this.lastHubActivityAt >= this.hubLivenessTimeoutMs) {
        ws.terminate();
        return;
      }
      this.sendNotification("node.heartbeat", {
        nodeId: this.descriptor.id,
        ts: Date.now(),
        draining: this.draining,
        activeRuns: this.getActiveRunCount(),
      });
      try {
        ws.ping(() => {});
      } catch {
        // Socket transitioned out of OPEN; close handler drives cleanup/reconnect
      }
    }, this.heartbeatIntervalMs);
    if (!this.keepProcessAlive) {
      this.heartbeatTimer.unref();
    }
  }

  sendHubRequest(
    method: string,
    params: unknown,
    timeoutMs = this.hubRequestTimeoutMs,
  ): Promise<unknown> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`Not connected to ${BRAND.daemonBin} hub`));
    }
    const id = this.rpcSeq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pendingClientRpcs.delete(id)) return;
        reject(new Error(`Hub RPC '${method}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref();

      this.pendingClientRpcs.set(id, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pendingClientRpcs.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async proxyMcpRequestToHub(req: NodeMcpProxyRequest): Promise<NodeMcpProxyResponse> {
    const res = (await this.sendHubRequest("hub.mcpProxy", req, 120_000)) as NodeMcpProxyResponse;
    return res;
  }

  private sendNotification(method: string, params: unknown): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify({ jsonrpc: "2.0", method, params }));
    } catch {
      // Ignore transient send errors; close handler drives cleanup/reconnect
    }
  }

  private pushBufferedRunEvent(entry: ManagedRunEntry, event: NormalizedRunEvent): void {
    if (event.kind === "finished" || event.kind === "error") {
      entry.hasTerminalEvent = true;
    }
    const buffered: NodeBufferedRunEvent = {
      seq: entry.nextSeq++,
      ts: Date.now(),
      event,
    };
    entry.events.push(buffered);
    if (entry.events.length > MAX_BUFFERED_EVENTS_PER_RUN) {
      const dropIdx = entry.events.findIndex((item) => item.event.kind === "delta");
      if (dropIdx >= 0) {
        entry.events.splice(dropIdx, 1);
      } else {
        entry.events.shift();
      }
    }
    this.sendNotification("node.runEvent", {
      runId: entry.runId,
      dispatchId: entry.dispatchId,
      seq: buffered.seq,
      event,
    });
  }

  private async prepareRemoteRunInput(
    input: NodeExecuteRunRequest,
  ): Promise<NodeExecuteRunRequest> {
    const needsTunnel =
      Boolean(input.env.VAEL_RUN_TOKEN) &&
      (input.enableVaelMcp === true ||
        input.mcpServers.some((s) => s.name === BRAND.mcpServerName || s.name === "vael") ||
        (input.attachments?.length ?? 0) > 0);
    if (!needsTunnel) return input;
    const tunnelUrl = await this.mcpBridge.ensureStarted();
    return rewriteRunRequestForRemoteTunnel(input, tunnelUrl, this.mcpBinPath);
  }

  private startManagedRun(input: NodeExecuteRunRequest): { accepted: boolean } {
    if (this.draining) {
      throw new VaelError("CONFLICT", `Node '${this.descriptor.id}' is draining for upgrade`);
    }

    const existing = this.managedRuns.get(input.runId);
    if (existing && existing.dispatchId === input.dispatchId) {
      return { accepted: true };
    }

    const entry: ManagedRunEntry = {
      runId: input.runId,
      taskId: input.taskId,
      dispatchId: input.dispatchId,
      status: "running",
      nextSeq: 1,
      ackedSeq: 0,
      hasTerminalEvent: false,
      events: [],
      pendingPermissions: new Map(),
      pendingElicitations: new Map(),
      finishedAt: null,
    };
    this.managedRuns.set(input.runId, entry);

    void this.prepareRemoteRunInput(input)
      .then((preparedInput) =>
        this.localNode.executeRun(
          preparedInput,
          (event) => {
            this.pushBufferedRunEvent(entry, event);
          },
          (request) => {
            entry.pendingPermissions.set(request.requestId, request);
            this.sendNotification("node.permissionRequest", {
              runId: input.runId,
              dispatchId: input.dispatchId,
              request,
            });
          },
          (request) => {
            entry.pendingElicitations.set(request.requestId, request);
            this.sendNotification("node.elicitationRequest", {
              runId: input.runId,
              dispatchId: input.dispatchId,
              request,
            });
          },
        ),
      )
      .catch((err) => {
        if (!entry.hasTerminalEvent) {
          this.pushBufferedRunEvent(entry, {
            kind: "error",
            message: err instanceof Error ? err.message : String(err),
          });
        }
      })
      .finally(() => {
        entry.status = "finished";
        entry.finishedAt = Date.now();
        entry.pendingPermissions.clear();
        entry.pendingElicitations.clear();
        if (!entry.hasTerminalEvent) {
          this.pushBufferedRunEvent(entry, {
            kind: "finished",
            stopReason: "end_turn",
          });
        }
        this.maybeTriggerDrainComplete();
      });

    return { accepted: true };
  }

  private reattachManagedRun(input: NodeReattachRunRequest): NodeReattachRunResult {
    this.pruneExpiredFinishedRuns();
    const entry = this.managedRuns.get(input.runId);
    if (!entry || entry.dispatchId !== input.dispatchId) {
      return {
        found: false,
        status: "missing",
        latestEventSeq: 0,
        events: [],
        pendingPermissions: [],
        pendingElicitations: [],
      };
    }

    const events = entry.events.filter((e) => e.seq > input.afterEventSeq);
    return {
      found: true,
      status: entry.status,
      latestEventSeq: entry.nextSeq - 1,
      events,
      pendingPermissions: [...entry.pendingPermissions.values()],
      pendingElicitations: [...entry.pendingElicitations.values()],
    };
  }

  private ackManagedRunEvents(input: NodeAckRunEventsRequest): { ok: boolean } {
    const entry = this.managedRuns.get(input.runId);
    if (!entry || entry.dispatchId !== input.dispatchId) {
      return { ok: true };
    }
    entry.ackedSeq = Math.max(entry.ackedSeq, input.ackedSeq);
    entry.events = entry.events.filter((e) => e.seq > entry.ackedSeq);
    if (input.terminalAck && entry.status === "finished") {
      this.managedRuns.delete(input.runId);
    }
    this.maybeTriggerDrainComplete();
    return { ok: true };
  }

  private async handleIncoming(text: string): Promise<void> {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }

    // Response to a node-initiated request (e.g. node.register, hub.mcpProxy)
    if (!("method" in parsed) && typeof parsed.id === "number") {
      const pending = this.pendingClientRpcs.get(parsed.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingClientRpcs.delete(parsed.id);
      if ("error" in parsed && parsed.error && typeof parsed.error === "object") {
        const errObj = parsed.error as { message?: string };
        pending.reject(new Error(errObj.message ?? "RPC error"));
      } else {
        pending.resolve(parsed.result);
      }
      return;
    }

    // Inbound Hub-initiated RPC request
    const reqResult = JsonRpcRequestSchema.safeParse(parsed);
    if (!reqResult.success) return;
    const req = reqResult.data;

    const rpcStartedAt = Date.now();
    try {
      const result = await this.dispatchHubCommand(req.method, req.params);
      const durationMs = Date.now() - rpcStartedAt;
      if (durationMs >= 1_000) {
        this.logger?.warn({ method: req.method, durationMs }, "Slow incoming node RPC");
      } else {
        this.logger?.debug({ method: req.method, durationMs }, "Handled incoming node RPC");
      }
      const resp: JsonRpcSuccessResponse = {
        jsonrpc: "2.0",
        id: req.id,
        result,
      };
      this.ws?.send(JSON.stringify(resp));
    } catch (err) {
      const durationMs = Date.now() - rpcStartedAt;
      const errMsg = err instanceof Error ? err.message : String(err);
      this.logger?.warn(
        { method: req.method, durationMs, err: errMsg },
        "Incoming node RPC failed",
      );
      const resp: JsonRpcErrorResponse = {
        jsonrpc: "2.0",
        id: req.id,
        error: isVaelError(err)
          ? { code: err.rpcCode, message: err.message, data: err.toJSON() }
          : { code: -32603, message: errMsg },
      };
      this.ws?.send(JSON.stringify(resp));
    }
  }

  private async dispatchHubCommand(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case "node.inspectLocalRepo": {
        const p = params as { localPath: string };
        return await this.localNode.inspectLocalRepo(p.localPath);
      }
      case "node.browseDirectory": {
        const p = (params ?? {}) as { path?: string; showHidden?: boolean };
        return await this.localNode.browseDirectory(p);
      }
      case "node.cloneRepo": {
        return await this.localNode.cloneRepo(params as NodeCloneRepoRequest);
      }
      case "node.createLocalRepo": {
        return await this.localNode.createLocalRepo(params as NodeCreateRepoRequest);
      }
      case "node.listSkills": {
        return await this.localNode.listSkills();
      }
      case "node.listAgents": {
        const p = (params ?? {}) as { refreshRegistry?: boolean; proxy?: NodeProxyConfig };
        return await this.localNode.listAgents(p);
      }
      case "node.installAgent": {
        const p = params as { agentId: string; proxy?: NodeProxyConfig };
        return await this.localNode.installAgent(
          p.agentId,
          (progress) => {
            this.sendNotification("node.agentProgress", {
              nodeId: this.descriptor.id,
              progress,
            });
          },
          { proxy: p.proxy },
        );
      }
      case "node.testProxy": {
        const p = (params ?? {}) as { proxy?: NodeProxyConfig; targetUrl?: string };
        return await this.localNode.testProxy(p);
      }
      case "node.cancelAgentSetup": {
        const p = params as { agentId: string };
        await this.localNode.cancelAgentSetup(p.agentId);
        return { ok: true };
      }
      case "node.probeAgent": {
        const p = params as {
          agentId: string;
          overrides?: {
            commandOverride?: string | null;
            argsOverride?: string[] | null;
            hostEnv?: Record<string, string>;
          };
        };
        return await this.localNode.probeAgent(p.agentId, p.overrides, (progress) => {
          this.sendNotification("node.agentProgress", {
            nodeId: this.descriptor.id,
            progress,
          });
        });
      }
      case "node.completeText": {
        const p = params as Parameters<LocalInProcessNode["completeText"]>[0];
        return await this.localNode.completeText(p);
      }
      case "node.startAgentAuth": {
        const p = params as {
          sessionId: string;
          agentId: string;
          methodId: string;
          methodName: string;
          commandOverride?: string | null;
          argsOverride?: string[] | null;
          hostEnv?: Record<string, string>;
        };
        return await this.localNode.startAgentAuth(p, (state) => {
          this.sendNotification("node.agentAuth", {
            sessionId: p.sessionId,
            state,
          });
        });
      }
      case "node.respondAgentAuth": {
        const p = params as { sessionId: string; response: RespondAuthElicitationInput };
        await this.localNode.respondAgentAuth(p.sessionId, p.response);
        return { ok: true };
      }
      case "node.cancelAgentAuth": {
        const p = params as { sessionId: string };
        await this.localNode.cancelAgentAuth(p.sessionId);
        return { ok: true };
      }
      case "node.relayAgentAuthCallback": {
        const p = params as { sessionId: string; callbackUrl: string };
        return await this.localNode.relayAgentAuthCallback(p.sessionId, p.callbackUrl);
      }
      case "node.logoutAgent": {
        const p = params as {
          agentId: string;
          overrides?: {
            commandOverride?: string | null;
            argsOverride?: string[] | null;
            hostEnv?: Record<string, string>;
          };
        };
        await this.localNode.logoutAgent(p.agentId, p.overrides);
        return { ok: true };
      }
      case "node.ensureTaskWorkspace": {
        const p = params as {
          taskId: string;
          specMd: string;
          portSlot: { slotId: number; portBase: number; portEnd: number };
        };
        return await this.localNode.ensureTaskWorkspace(p);
      }
      case "node.mountRepo":
        return await this.localNode.mountRepo(params as NodeMountRepoRequest);
      case "node.listRepoRefs":
        return await this.localNode.listRepoRefs(params as NodeListRepoRefsRequest);
      case "node.retargetMount":
        return await this.localNode.retargetMount(params as NodeRetargetMountRequest);
      case "node.unmountRepo":
        await this.localNode.unmountRepo(params as NodeUnmountRepoRequest);
        return { ok: true };
      case "node.getRepoDiff":
        return await this.localNode.getRepoDiff(params as NodeGetRepoDiffRequest);
      case "node.getMountGitStatus":
        return await this.localNode.getMountGitStatus(params as NodeGetMountGitStatusRequest);
      case "node.listTaskFiles":
        return await this.localNode.listTaskFiles(params as NodeListTaskFilesRequest);
      case "node.readTaskFile":
        return await this.localNode.readTaskFile(params as NodeReadTaskFileRequest);

      case "node.readTaskFileRaw":
        return await this.localNode.readTaskFileRaw(params as NodeReadTaskFileRawRequest, {
          localStreamOnly: false,
        });
      case "node.captureCheckpoint":
        return await this.localNode.captureCheckpoint(params as NodeCaptureCheckpointRequest);
      case "node.inspectCheckpointDiff":
        return await this.localNode.inspectCheckpointDiff(
          params as NodeInspectCheckpointDiffRequest,
        );
      case "node.restoreCheckpoint":
        return await this.localNode.restoreCheckpoint(params as NodeRestoreCheckpointRequest);
      case "node.pruneTaskCheckpoints":
        await this.localNode.pruneTaskCheckpoints(params as NodePruneCheckpointsRequest);
        return { ok: true };
      case "node.startRun":
        return this.startManagedRun(params as NodeExecuteRunRequest);
      case "node.reattachRun":
        return this.reattachManagedRun(params as NodeReattachRunRequest);
      case "node.ackRunEvents":
        return this.ackManagedRunEvents(params as NodeAckRunEventsRequest);
      case "node.drain": {
        const p = (params ?? {}) as NodeDrainRequest;
        return this.requestDrain(Boolean(p.exitWhenIdle), Boolean(p.restartOnExit));
      }
      case "node.selfUpdate": {
        const parsed = NodeSelfUpdateRequestSchema.parse(params ?? {});
        return await this.handleSelfUpdate(parsed);
      }
      case "node.executeRun": {
        const rawInput = params as NodeExecuteRunRequest;
        const input = await this.prepareRemoteRunInput(rawInput);
        await this.localNode.executeRun(
          input,
          (event) => {
            this.sendNotification("node.runEvent", {
              runId: input.runId,
              dispatchId: input.dispatchId,
              event,
            });
          },
          (request) => {
            this.sendNotification("node.permissionRequest", {
              runId: input.runId,
              dispatchId: input.dispatchId,
              request,
            });
          },
          (request) => {
            this.sendNotification("node.elicitationRequest", {
              runId: input.runId,
              dispatchId: input.dispatchId,
              request,
            });
          },
        );
        return { ok: true };
      }
      case "node.respondRunPermission": {
        const p = params as {
          runId: string;
          requestId: string;
          response: RespondPermissionInput;
        };
        const managed = this.managedRuns.get(p.runId);
        managed?.pendingPermissions.delete(p.requestId);
        await this.localNode.respondRunPermission(p.runId, p.requestId, p.response);
        return { ok: true };
      }
      case "node.respondRunElicitation": {
        const p = params as {
          runId: string;
          requestId: string;
          response: RespondRunElicitationInput;
        };
        const managed = this.managedRuns.get(p.runId);
        managed?.pendingElicitations.delete(p.requestId);
        await this.localNode.respondRunElicitation(p.runId, p.requestId, p.response);
        return { ok: true };
      }
      case "node.updateRunPermissionMode": {
        const p = params as {
          runId: string;
          permissionMode: PermissionMode;
        };
        const result = await this.localNode.updateRunPermissionMode(p.runId, p.permissionMode);
        const managed = this.managedRuns.get(p.runId);
        if (managed) {
          for (const reqId of result.autoApprovedRequestIds) {
            managed.pendingPermissions.delete(reqId);
          }
        }
        return result;
      }
      case "node.cancelRun": {
        const p = params as { runId: string };
        await this.localNode.cancelRun(p.runId);
        return { ok: true };
      }
      case "node.openTerminal":
        return await this.localNode.openTerminal(params as NodeOpenTerminalRequest);
      case "node.listTerminals": {
        const p = (params ?? {}) as { taskId?: string };
        return await this.localNode.listTerminals(p.taskId);
      }
      case "node.attachTerminal": {
        const p = params as { sessionId: string };
        return await this.localNode.attachTerminal(p.sessionId);
      }
      case "node.writeTerminal": {
        const p = params as { sessionId: string; dataBase64: string };
        await this.localNode.writeTerminal(p.sessionId, p.dataBase64);
        return { ok: true };
      }
      case "node.resizeTerminal": {
        const p = params as { sessionId: string; cols: number; rows: number };
        await this.localNode.resizeTerminal(p.sessionId, p.cols, p.rows);
        return { ok: true };
      }
      case "node.closeTerminal": {
        const p = params as { sessionId: string };
        await this.localNode.closeTerminal(p.sessionId);
        return { ok: true };
      }
      case "node.closeTaskTerminals": {
        const p = params as { taskId: string };
        await this.localNode.closeTaskTerminals(p.taskId);
        return { ok: true };
      }
      case "node.cleanupTask":
        return await this.localNode.cleanupTask(params as NodeCleanupTaskRequest);
      case "node.reconcile":
        return await this.localNode.reconcile(params as NodeReconcileRequest);
      case "node.getStorageUsage":
        return await this.localNode.getStorageUsage(params as NodeStorageUsageRequest);
      case "node.pruneMergedBranches":
        return await this.localNode.pruneMergedBranches(params as NodePruneMergedBranchesRequest);
      default:
        throw new Error(`Unknown node RPC method '${method}'`);
    }
  }
}
