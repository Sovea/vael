import {
  type NodeDescriptor,
  type NodeDrainResult,
  type NodeManagedRunSummary,
  sanitizeCustomHttpHeaders,
  VaelError,
} from "@vael/shared";
import WebSocket from "ws";
import type { LocalInProcessNode } from "./local-node.js";
import {
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_HUB_REQUEST_TIMEOUT_MS,
  NodeRpcSession,
  type NodeRpcSessionOptions,
} from "./node-rpc-session.js";

export { DEFAULT_HEARTBEAT_INTERVAL_MS, DEFAULT_HUB_REQUEST_TIMEOUT_MS };
export const DEFAULT_RECONNECT_DELAY_MS = 1_500;
export const DEFAULT_MAX_RECONNECT_DELAY_MS = 30_000;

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

export interface VaelNodeWsClientOptions extends NodeRpcSessionOptions {
  hubWsUrl: string;
  authToken?: string;
  /** Optional custom HTTP headers (e.g. Cloudflare Access Service Token) sent on WS handshake. */
  extraHeaders?: Record<string, string>;
  reconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  autoReconnect?: boolean;
}

export class VaelNodeWsClient {
  readonly session: NodeRpcSession;
  readonly localNode: LocalInProcessNode;
  readonly descriptor: NodeDescriptor;
  private readonly hubWsUrl: string;
  private readonly authToken?: string;
  private readonly extraHeaders: Record<string, string>;
  private readonly reconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly autoReconnect: boolean;
  private readonly keepProcessAlive: boolean;

  private activeSocket: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private stopped = false;

  constructor(options: VaelNodeWsClientOptions) {
    this.session = new NodeRpcSession({
      ...options,
      onDrainComplete: (info) => {
        this.stopped = true;
        this.clearReconnectTimer();
        options.onDrainComplete?.(info);
      },
    });
    this.localNode = this.session.localNode;
    this.descriptor = this.session.descriptor;
    this.hubWsUrl = options.hubWsUrl;
    this.authToken = options.authToken;
    this.extraHeaders = sanitizeCustomHttpHeaders(options.extraHeaders);
    this.reconnectDelayMs = options.reconnectDelayMs ?? DEFAULT_RECONNECT_DELAY_MS;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? DEFAULT_MAX_RECONNECT_DELAY_MS;
    this.autoReconnect = options.autoReconnect ?? true;
    this.keepProcessAlive = options.keepProcessAlive ?? false;
  }

  isDraining(): boolean {
    return this.session.isDraining();
  }

  getActiveRunCount(): number {
    return this.session.getActiveRunCount();
  }

  getManagedRunSummaries(): NodeManagedRunSummary[] {
    return this.session.getManagedRunSummaries();
  }

  requestDrain(exitWhenIdle = false, restartOnExit = false): NodeDrainResult {
    return this.session.requestDrain(exitWhenIdle, restartOnExit);
  }

  cancelDrain(): NodeDrainResult {
    return this.session.cancelDrain();
  }

  async connect(): Promise<void> {
    this.stopped = false;
    this.reconnectAttempts = 0;
    await this.openConnection();
  }

  async disconnect(): Promise<void> {
    this.stopped = true;
    this.clearReconnectTimer();
    const pendingSocket = this.activeSocket;
    this.activeSocket = null;
    if (pendingSocket && pendingSocket.readyState === WebSocket.CONNECTING) {
      pendingSocket.terminate();
    }
    await this.session.dispose();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(closeCode?: number): void {
    if (this.stopped || !this.autoReconnect) return;
    // 4002 = Protocol incompatible, 4003 = Node unpaired / credentials revoked
    if (closeCode === 4002 || closeCode === 4003) return;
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

  private openConnection(): Promise<void> {
    this.clearReconnectTimer();

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let closed = false;

      const headers: Record<string, string> = { ...this.extraHeaders };
      if (this.authToken) {
        // Node bearer token takes precedence for Vael Hub auth while preserving proxy headers
        // such as `CF-Access-Client-Id` / `CF-Access-Client-Secret`.
        for (const existingKey of Object.keys(headers)) {
          if (existingKey.toLowerCase() === "authorization") {
            delete headers[existingKey];
          }
        }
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

      this.activeSocket = ws;

      const handleDisconnect = (closeCode?: number) => {
        if (closed) return;
        closed = true;

        const isActive = this.activeSocket === ws;
        if (isActive) {
          this.activeSocket = null;
          this.session.detachSocket(ws, new Error("WebSocket connection closed"));
        }
        if (!settled) {
          settled = true;
          reject(
            new Error(`WebSocket closed before registration (code ${closeCode ?? "unknown"})`),
          );
        }
        if (isActive) {
          this.scheduleReconnect(closeCode);
        }
      };

      ws.once("open", async () => {
        try {
          await this.session.attachOpenSocket(ws, (code) => {
            handleDisconnect(code);
          });
          if (closed || this.activeSocket !== ws) {
            return;
          }
          this.reconnectAttempts = 0;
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
}
