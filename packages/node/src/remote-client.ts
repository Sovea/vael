import {
  isVaelError,
  type JsonRpcErrorResponse,
  JsonRpcRequestSchema,
  type JsonRpcSuccessResponse,
  type NodeAckRunEventsRequest,
  type NodeBufferedRunEvent,
  type NodeCleanupTaskRequest,
  type NodeDescriptor,
  type NodeDrainRequest,
  type NodeDrainResult,
  type NodeExecuteRunRequest,
  type NodeGetMountGitStatusRequest,
  type NodeGetRepoDiffRequest,
  type NodeManagedRunSummary,
  type NodeMountRepoRequest,
  type NodeOpenTerminalRequest,
  type NodeReattachRunRequest,
  type NodeReattachRunResult,
  type NodeReconcileRequest,
  type NodeUnmountRepoRequest,
  type NormalizedRunEvent,
  type PendingPermissionRequest,
  PROTOCOL_VERSION,
  type RespondAuthElicitationInput,
  type RespondPermissionInput,
  VaelError,
} from "@vael/shared";
import WebSocket from "ws";
import { LocalInProcessNode, type LocalNodeOptions } from "./local-node.js";

const MAX_BUFFERED_EVENTS_PER_RUN = 6000;
const FINISHED_RUN_TTL_MS = 60 * 60 * 1000;

export const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
export const DEFAULT_RECONNECT_DELAY_MS = 1_500;
export const DEFAULT_MAX_RECONNECT_DELAY_MS = 30_000;
export const DEFAULT_HUB_REQUEST_TIMEOUT_MS = 30_000;

export interface ReconnectDelayOptions {
  /** Zero-based consecutive failure counter (0 for the first failure). */
  attempt: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** Injectable random source returning a number in `[0, 1)`. Default: `Math.random`. */
  random?: () => number;
}

/**
 * Computes exponential backoff with full jitter:
 * `floor(random() * min(maxDelayMs, baseDelayMs * 2^attempt))`.
 */
export function computeReconnectDelayMs(options: ReconnectDelayOptions): number {
  const attempt = Math.max(0, Math.floor(options.attempt));
  const baseDelayMs = Math.max(0, options.baseDelayMs);
  const maxDelayMs = Math.max(0, options.maxDelayMs);
  const expCeiling = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.min(attempt, 30));
  const rand = options.random ?? Math.random;
  const clampedRand = Math.min(1, Math.max(0, rand()));
  return Math.floor(clampedRand * expCeiling);
}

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
  finishedAt: number | null;
}

export interface VaelNodeWsClientOptions extends LocalNodeOptions {
  hubWsUrl: string;
  authToken?: string;
  heartbeatIntervalMs?: number;
  hubLivenessTimeoutMs?: number;
  reconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  hubRequestTimeoutMs?: number;
  autoReconnect?: boolean;
  keepProcessAlive?: boolean;
  onDrainComplete?: () => void;
}

export class VaelNodeWsClient {
  readonly localNode: LocalInProcessNode;
  readonly descriptor: NodeDescriptor;
  private readonly hubWsUrl: string;
  private readonly authToken?: string;
  private readonly heartbeatIntervalMs: number;
  private readonly hubLivenessTimeoutMs: number;
  private readonly reconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly hubRequestTimeoutMs: number;
  private readonly autoReconnect: boolean;
  private readonly keepProcessAlive: boolean;
  private readonly onDrainComplete?: () => void;

  private ws: WebSocket | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private stopped = false;
  private draining = false;
  private exitWhenIdle = false;
  private drainExitScheduled = false;
  private rpcSeq = 1;
  private readonly managedRuns = new Map<string, ManagedRunEntry>();
  private readonly unsubscribeTerminalEvents: () => void;
  private readonly pendingClientRpcs = new Map<
    number,
    {
      resolve: (val: unknown) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(options: VaelNodeWsClientOptions) {
    this.localNode = new LocalInProcessNode(options);
    this.descriptor = {
      ...this.localNode.descriptor,
      transport: "ws",
    };
    this.hubWsUrl = options.hubWsUrl;
    this.authToken = options.authToken;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.hubLivenessTimeoutMs = options.hubLivenessTimeoutMs ?? this.heartbeatIntervalMs * 3;
    this.reconnectDelayMs = options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? DEFAULT_MAX_RECONNECT_DELAY_MS;
    this.hubRequestTimeoutMs = options.hubRequestTimeoutMs ?? DEFAULT_HUB_REQUEST_TIMEOUT_MS;
    this.autoReconnect = options.autoReconnect ?? true;
    this.keepProcessAlive = options.keepProcessAlive ?? false;
    this.onDrainComplete = options.onDrainComplete;
    this.unsubscribeTerminalEvents = this.localNode.subscribeTerminalEvents({
      onOutput: (event) => {
        this.sendNotification("node.terminalOutput", event);
      },
      onExit: (event) => {
        this.sendNotification("node.terminalExit", event);
      },
    });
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
      });
    }
    return out;
  }

  requestDrain(exitWhenIdle = false): NodeDrainResult {
    this.draining = true;
    if (exitWhenIdle) {
      this.exitWhenIdle = true;
    }
    const activeRuns = this.getActiveRunCount();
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

  async connect(): Promise<void> {
    this.stopped = false;
    this.reconnectAttempts = 0;
    await this.openConnection();
  }

  async disconnect(): Promise<void> {
    this.stopped = true;
    this.clearTimers();
    this.rejectPendingClientRpcs(new Error("WebSocket client disconnected"));
    this.unsubscribeTerminalEvents();
    this.localNode.terminalManager.closeAll();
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

  private clearHeartbeatTimer(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearHeartbeatTimer();
    this.clearReconnectTimer();
  }

  private rejectPendingClientRpcs(error: Error): void {
    for (const [id, pending] of this.pendingClientRpcs.entries()) {
      clearTimeout(pending.timer);
      this.pendingClientRpcs.delete(id);
      pending.reject(error);
    }
  }

  private scheduleReconnect(closeCode?: number): void {
    if (this.stopped || !this.autoReconnect) return;
    if (this.reconnectTimer !== null) return;

    let delay: number;
    if (closeCode === 1012) {
      // Close code 1012 (Service Restart) -> fast reconnect
      delay = Math.min(300, this.reconnectDelayMs);
    } else {
      const attempt = this.reconnectAttempts;
      this.reconnectAttempts += 1;
      delay = computeReconnectDelayMs({
        attempt,
        baseDelayMs: this.reconnectDelayMs,
        maxDelayMs: this.maxReconnectDelayMs,
      });
    }

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped) return;
      void this.openConnection().catch(() => {
        // Retry already scheduled by openConnection's error/close handler
      });
    }, delay);
    if (!this.keepProcessAlive) {
      this.reconnectTimer.unref();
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
      // Wait for the hub to ACK finished runs if currently connected
      if (this.ws && this.ws.readyState === WebSocket.OPEN && entry.events.length > 0) {
        return true;
      }
    }
    return false;
  }

  private maybeTriggerDrainComplete(): boolean {
    if (!this.draining || !this.exitWhenIdle || this.drainExitScheduled) {
      return false;
    }
    if (this.hasUnsettledRuns()) {
      return false;
    }
    this.drainExitScheduled = true;
    const timer = setTimeout(() => {
      void this.disconnect().finally(() => {
        this.onDrainComplete?.();
      });
    }, 50);
    timer.unref();
    return true;
  }

  private openConnection(): Promise<void> {
    this.clearReconnectTimer();

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let closed = false;
      let lastHubActivityAt = Date.now();

      const headers: Record<string, string> = {};
      if (this.authToken) {
        headers.Authorization = `Bearer ${this.authToken}`;
      }

      let ws: WebSocket;
      try {
        ws = new WebSocket(this.hubWsUrl, { headers });
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        this.scheduleReconnect();
        reject(error);
        return;
      }

      this.ws = ws;

      const handleDisconnect = (closeCode?: number) => {
        if (closed) return;
        closed = true;

        const isActiveSocket = this.ws === ws;
        if (isActiveSocket) {
          this.ws = null;
          this.clearHeartbeatTimer();
          this.rejectPendingClientRpcs(new Error("WebSocket connection closed"));
        }
        if (!settled) {
          settled = true;
          reject(
            new Error(`WebSocket closed before registration (code ${closeCode ?? "unknown"})`),
          );
        }
        if (isActiveSocket) {
          this.scheduleReconnect(closeCode);
        }
      };

      ws.once("open", async () => {
        lastHubActivityAt = Date.now();
        try {
          await this.sendHubRequest("node.register", {
            protocolVersion: PROTOCOL_VERSION,
            descriptor: this.descriptor,
            draining: this.draining,
            activeRuns: this.getManagedRunSummaries(),
          });
          if (closed || this.ws !== ws) {
            return;
          }
          this.reconnectAttempts = 0;
          lastHubActivityAt = Date.now();
          this.startHeartbeat(ws, () => lastHubActivityAt);
          if (!settled) {
            settled = true;
            resolve();
          }
        } catch (err) {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.terminate();
          }
          if (!settled) {
            settled = true;
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        }
      });

      ws.on("message", (raw) => {
        lastHubActivityAt = Date.now();
        void this.handleIncoming(raw.toString("utf8"));
      });

      ws.on("pong", () => {
        lastHubActivityAt = Date.now();
      });

      ws.on("ping", () => {
        lastHubActivityAt = Date.now();
      });

      ws.on("unexpected-response", (_req, res) => {
        const status = res.statusCode ?? 0;
        const err =
          status === 401
            ? new VaelError(
                "UNAUTHORIZED",
                "Authentication failed (HTTP 401): hub bearer token is missing or invalid",
                { status },
              )
            : new Error(`Unexpected server response: HTTP ${status}`);
        if (!settled) {
          settled = true;
          reject(err);
        }
        if (status === 401) {
          // Do not spin-reconnect on auth failure when caller is awaiting connect()
          res.resume();
        }
        ws.terminate();
      });

      ws.on("error", (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
        if (ws.readyState !== WebSocket.OPEN) {
          handleDisconnect();
        }
      });

      ws.once("close", (code) => {
        handleDisconnect(code);
      });
    });
  }

  private startHeartbeat(ws: WebSocket, getLastHubActivityAt: () => number): void {
    this.clearHeartbeatTimer();
    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) {
        return;
      }
      if (Date.now() - getLastHubActivityAt() >= this.hubLivenessTimeoutMs) {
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
        // Socket transitioned out of OPEN; close handler drives reconnect
      }
    }, this.heartbeatIntervalMs);
    if (!this.keepProcessAlive) {
      this.heartbeatTimer.unref();
    }
  }

  private sendHubRequest(
    method: string,
    params: unknown,
    timeoutMs = this.hubRequestTimeoutMs,
  ): Promise<unknown> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("Not connected to vaeld hub"));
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

  private sendNotification(method: string, params: unknown): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify({ jsonrpc: "2.0", method, params }));
    } catch {
      // Ignore transient send errors; close handler drives reconnect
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
      // Drop oldest delta events first if buffer grows extreme during long hub outage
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
      finishedAt: null,
    };
    this.managedRuns.set(input.runId, entry);

    void this.localNode
      .executeRun(
        input,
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
      };
    }

    const events = entry.events.filter((e) => e.seq > input.afterEventSeq);
    return {
      found: true,
      status: entry.status,
      latestEventSeq: entry.nextSeq - 1,
      events,
      pendingPermissions: [...entry.pendingPermissions.values()],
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

    // Response to an outbound request we sent (e.g. node.register)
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

    try {
      const result = await this.dispatchHubCommand(req.method, req.params);
      const resp: JsonRpcSuccessResponse = {
        jsonrpc: "2.0",
        id: req.id,
        result,
      };
      this.ws?.send(JSON.stringify(resp));
    } catch (err) {
      const resp: JsonRpcErrorResponse = {
        jsonrpc: "2.0",
        id: req.id,
        error: isVaelError(err)
          ? { code: err.rpcCode, message: err.message, data: err.toJSON() }
          : { code: -32603, message: err instanceof Error ? err.message : String(err) },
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
        const p = params as import("@vael/shared").NodeCloneRepoRequest;
        return await this.localNode.cloneRepo(p);
      }
      case "node.createLocalRepo": {
        const p = params as import("@vael/shared").NodeCreateRepoRequest;
        return await this.localNode.createLocalRepo(p);
      }
      case "node.listSkills": {
        return await this.localNode.listSkills();
      }
      case "node.listAgents": {
        const p = (params ?? {}) as { refreshRegistry?: boolean };
        return await this.localNode.listAgents(p);
      }
      case "node.installAgent": {
        const p = params as { agentId: string };
        return await this.localNode.installAgent(p.agentId, (progress) => {
          this.sendNotification("node.agentProgress", {
            nodeId: this.descriptor.id,
            progress,
          });
        });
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
        return await this.localNode.listRepoRefs(
          params as import("@vael/shared").NodeListRepoRefsRequest,
        );
      case "node.retargetMount":
        return await this.localNode.retargetMount(
          params as import("@vael/shared").NodeRetargetMountRequest,
        );
      case "node.unmountRepo":
        await this.localNode.unmountRepo(params as NodeUnmountRepoRequest);
        return { ok: true };
      case "node.getRepoDiff":
        return await this.localNode.getRepoDiff(params as NodeGetRepoDiffRequest);
      case "node.getMountGitStatus":
        return await this.localNode.getMountGitStatus(params as NodeGetMountGitStatusRequest);
      case "node.listTaskFiles":
        return await this.localNode.listTaskFiles(
          params as import("@vael/shared").NodeListTaskFilesRequest,
        );
      case "node.readTaskFile":
        return await this.localNode.readTaskFile(
          params as import("@vael/shared").NodeReadTaskFileRequest,
        );
      case "node.captureCheckpoint":
        return await this.localNode.captureCheckpoint(
          params as import("@vael/shared").NodeCaptureCheckpointRequest,
        );
      case "node.inspectCheckpointDiff":
        return await this.localNode.inspectCheckpointDiff(
          params as import("@vael/shared").NodeInspectCheckpointDiffRequest,
        );
      case "node.restoreCheckpoint":
        return await this.localNode.restoreCheckpoint(
          params as import("@vael/shared").NodeRestoreCheckpointRequest,
        );
      case "node.pruneTaskCheckpoints":
        await this.localNode.pruneTaskCheckpoints(
          params as import("@vael/shared").NodePruneCheckpointsRequest,
        );
        return { ok: true };
      case "node.startRun": {
        return this.startManagedRun(params as NodeExecuteRunRequest);
      }
      case "node.reattachRun": {
        return this.reattachManagedRun(params as NodeReattachRunRequest);
      }
      case "node.ackRunEvents": {
        return this.ackManagedRunEvents(params as NodeAckRunEventsRequest);
      }
      case "node.drain": {
        const p = (params ?? {}) as NodeDrainRequest;
        return this.requestDrain(Boolean(p.exitWhenIdle));
      }
      case "node.executeRun": {
        const input = params as NodeExecuteRunRequest;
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
      default:
        throw new Error(`Unknown node RPC method '${method}'`);
    }
  }
}
