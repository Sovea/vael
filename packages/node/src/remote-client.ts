import {
  isVaelError,
  type JsonRpcErrorResponse,
  JsonRpcRequestSchema,
  type JsonRpcSuccessResponse,
  type NodeCleanupTaskRequest,
  type NodeDescriptor,
  type NodeExecuteRunRequest,
  type NodeGetMountGitStatusRequest,
  type NodeGetRepoDiffRequest,
  type NodeMountRepoRequest,
  type NodeReconcileRequest,
  type NodeShipMountRequest,
  type NodeUnmountRepoRequest,
  PROTOCOL_VERSION,
  type RespondAuthElicitationInput,
  type RespondPermissionInput,
} from "@vael/shared";
import WebSocket from "ws";
import { LocalInProcessNode, type LocalNodeOptions } from "./local-node.js";

export interface VaelNodeWsClientOptions extends LocalNodeOptions {
  hubWsUrl: string;
  authToken?: string;
  heartbeatIntervalMs?: number;
  reconnectDelayMs?: number;
  autoReconnect?: boolean;
}

export class VaelNodeWsClient {
  readonly localNode: LocalInProcessNode;
  readonly descriptor: NodeDescriptor;
  private readonly hubWsUrl: string;
  private readonly authToken?: string;
  private readonly heartbeatIntervalMs: number;
  private readonly reconnectDelayMs: number;
  private readonly autoReconnect: boolean;

  private ws: WebSocket | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private rpcSeq = 1;
  private readonly pendingClientRpcs = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void }
  >();

  constructor(options: VaelNodeWsClientOptions) {
    this.localNode = new LocalInProcessNode(options);
    this.descriptor = {
      ...this.localNode.descriptor,
      transport: "ws",
    };
    this.hubWsUrl = options.hubWsUrl;
    this.authToken = options.authToken;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 15_000;
    this.reconnectDelayMs = options.reconnectDelayMs ?? 2_000;
    this.autoReconnect = options.autoReconnect ?? true;
  }

  async connect(): Promise<void> {
    this.stopped = false;
    await this.openConnection();
  }

  async disconnect(): Promise<void> {
    this.stopped = true;
    this.clearTimers();
    if (this.ws) {
      const sock = this.ws;
      this.ws = null;
      await new Promise<void>((resolve) => {
        if (sock.readyState === WebSocket.CLOSED) {
          resolve();
          return;
        }
        sock.once("close", () => resolve());
        sock.close();
      });
    }
  }

  private clearTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private openConnection(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const headers: Record<string, string> = {};
      if (this.authToken) {
        headers.Authorization = `Bearer ${this.authToken}`;
      }

      const ws = new WebSocket(this.hubWsUrl, { headers });
      this.ws = ws;

      ws.once("open", async () => {
        try {
          await this.sendHubRequest("node.register", {
            protocolVersion: PROTOCOL_VERSION,
            descriptor: this.descriptor,
          });
          this.startHeartbeat();
          if (!settled) {
            settled = true;
            resolve();
          }
        } catch (err) {
          ws.close();
          if (!settled) {
            settled = true;
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        }
      });

      ws.on("message", (raw) => {
        void this.handleIncoming(raw.toString("utf8"));
      });

      ws.once("error", (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      ws.once("close", () => {
        this.clearTimers();
        for (const pending of this.pendingClientRpcs.values()) {
          pending.reject(new Error("WebSocket connection closed"));
        }
        this.pendingClientRpcs.clear();

        if (!this.stopped && this.autoReconnect) {
          this.reconnectTimer = setTimeout(() => {
            void this.openConnection().catch(() => {
              // Retry handled on next close
            });
          }, this.reconnectDelayMs);
          this.reconnectTimer.unref();
        }
      });
    });
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      this.sendNotification("node.heartbeat", {
        nodeId: this.descriptor.id,
        ts: Date.now(),
      });
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref();
  }

  private sendHubRequest(method: string, params: unknown): Promise<unknown> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("Not connected to vaeld hub"));
    }
    const id = this.rpcSeq++;
    return new Promise((resolve, reject) => {
      this.pendingClientRpcs.set(id, { resolve, reject });
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  private sendNotification(method: string, params: unknown): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ jsonrpc: "2.0", method, params }));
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
      case "node.probeAgent": {
        const p = params as {
          agentId: string;
          overrides?: {
            commandOverride?: string | null;
            argsOverride?: string[] | null;
            hostEnv?: Record<string, string>;
          };
        };
        return await this.localNode.probeAgent(p.agentId, p.overrides);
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
      case "node.unmountRepo":
        await this.localNode.unmountRepo(params as NodeUnmountRepoRequest);
        return { ok: true };
      case "node.getRepoDiff":
        return await this.localNode.getRepoDiff(params as NodeGetRepoDiffRequest);
      case "node.getMountGitStatus":
        return await this.localNode.getMountGitStatus(params as NodeGetMountGitStatusRequest);
      case "node.shipMount":
        return await this.localNode.shipMount(params as NodeShipMountRequest);
      case "node.listTaskFiles":
        return await this.localNode.listTaskFiles(
          params as import("@vael/shared").NodeListTaskFilesRequest,
        );
      case "node.readTaskFile":
        return await this.localNode.readTaskFile(
          params as import("@vael/shared").NodeReadTaskFileRequest,
        );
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
        await this.localNode.respondRunPermission(p.runId, p.requestId, p.response);
        return { ok: true };
      }
      case "node.cancelRun": {
        const p = params as { runId: string };
        await this.localNode.cancelRun(p.runId);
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
