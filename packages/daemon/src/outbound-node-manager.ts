import { computeReconnectDelayMs } from "@vael/node";
import { httpUrlToNodeWsUrl } from "@vael/shared";
import type { Logger } from "pino";
import WebSocket from "ws";
import type { OutboundNodeLink } from "./services/node-registry.js";

const DEFAULT_OUTBOUND_BASE_DELAY_MS = 1_500;
const DEFAULT_OUTBOUND_MAX_DELAY_MS = 30_000;

interface ManagedOutboundLink {
  nodeId: string;
  endpointUrl: string;
  outboundToken: string;
  ws: WebSocket | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  attempts: number;
  stopped: boolean;
  connectedWaiters: Array<() => void>;
}

export interface HubOutboundNodeManagerCallbacks {
  listLinks: () => OutboundNodeLink[];
  getLink: (nodeId: string) => OutboundNodeLink | null;
  attachOpenSocket: (
    ws: WebSocket,
    options: {
      nodeId: string;
      endpointUrl: string;
      onRegistered: () => void;
    },
  ) => void;
  onLinkError: (nodeId: string, errorMessage: string) => void;
  onLinkConnected: (nodeId: string) => void;
  logger: Logger;
  baseReconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
}

/**
 * Maintains persistent Hub-initiated WebSocket connections (`hub_outbound`) to remote
 * listening `vael-node` servers, with jittered exponential backoff and clean teardown.
 */
export class HubOutboundNodeManager {
  private readonly links = new Map<string, ManagedOutboundLink>();
  private readonly baseReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private disposed = false;

  constructor(private readonly callbacks: HubOutboundNodeManagerCallbacks) {
    this.baseReconnectDelayMs = callbacks.baseReconnectDelayMs ?? DEFAULT_OUTBOUND_BASE_DELAY_MS;
    this.maxReconnectDelayMs = callbacks.maxReconnectDelayMs ?? DEFAULT_OUTBOUND_MAX_DELAY_MS;
  }

  startAll(): void {
    this.disposed = false;
    for (const link of this.callbacks.listLinks()) {
      this.ensureLink(link);
    }
  }

  async connectNode(
    link: OutboundNodeLink,
    options?: { waitConnectedMs?: number },
  ): Promise<boolean> {
    if (this.disposed) return false;
    this.disconnectNode(link.nodeId);
    const entry = this.ensureLink(link);
    const waitMs = options?.waitConnectedMs ?? 0;
    if (waitMs <= 0) return false;

    return await new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (connected: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(connected);
      };
      const timer = setTimeout(() => done(false), waitMs);
      timer.unref();
      entry.connectedWaiters.push(() => done(true));
    });
  }

  async reconnectNode(nodeId: string, options?: { waitConnectedMs?: number }): Promise<boolean> {
    const link = this.callbacks.getLink(nodeId);
    if (!link) return false;
    return await this.connectNode(link, options);
  }

  disconnectNode(nodeId: string): void {
    const entry = this.links.get(nodeId);
    if (!entry) return;
    entry.stopped = true;
    this.links.delete(nodeId);
    if (entry.reconnectTimer) {
      clearTimeout(entry.reconnectTimer);
      entry.reconnectTimer = null;
    }
    entry.connectedWaiters.length = 0;
    const sock = entry.ws;
    entry.ws = null;
    if (sock && (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING)) {
      try {
        sock.close(1000, "Node unpaired");
      } catch {
        sock.terminate();
      }
    }
  }

  stopAll(): void {
    this.disposed = true;
    for (const entry of this.links.values()) {
      entry.stopped = true;
      if (entry.reconnectTimer) {
        clearTimeout(entry.reconnectTimer);
        entry.reconnectTimer = null;
      }
      entry.connectedWaiters.length = 0;
      const sock = entry.ws;
      entry.ws = null;
      if (
        sock &&
        (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING)
      ) {
        try {
          sock.close(1012, "Service Restart");
        } catch {
          sock.terminate();
        }
      }
    }
    this.links.clear();
  }

  private ensureLink(link: OutboundNodeLink): ManagedOutboundLink {
    const existing = this.links.get(link.nodeId);
    if (existing && !existing.stopped) {
      return existing;
    }
    const entry: ManagedOutboundLink = {
      nodeId: link.nodeId,
      endpointUrl: link.endpointUrl,
      outboundToken: link.outboundToken,
      ws: null,
      reconnectTimer: null,
      attempts: 0,
      stopped: false,
      connectedWaiters: [],
    };
    this.links.set(link.nodeId, entry);
    this.dial(entry);
    return entry;
  }

  private scheduleReconnect(entry: ManagedOutboundLink, closeCode?: number): void {
    if (this.disposed || entry.stopped) return;
    if (entry.reconnectTimer) return;

    const delayMs =
      closeCode === 1012
        ? Math.min(300, this.baseReconnectDelayMs)
        : computeReconnectDelayMs({
            attempt: entry.attempts++,
            baseDelayMs: this.baseReconnectDelayMs,
            maxDelayMs: this.maxReconnectDelayMs,
          });

    entry.reconnectTimer = setTimeout(() => {
      entry.reconnectTimer = null;
      if (this.disposed || entry.stopped) return;
      this.dial(entry);
    }, delayMs);
    entry.reconnectTimer.unref();
  }

  private dial(entry: ManagedOutboundLink): void {
    if (this.disposed || entry.stopped) return;

    let wsUrl: string;
    try {
      wsUrl = httpUrlToNodeWsUrl(entry.endpointUrl);
    } catch (err) {
      this.callbacks.onLinkError(
        entry.nodeId,
        err instanceof Error ? err.message : "Invalid machine endpoint URL",
      );
      return;
    }

    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl, {
        headers: {
          Authorization: `Bearer ${entry.outboundToken}`,
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.callbacks.onLinkError(entry.nodeId, `Failed to dial ${entry.endpointUrl}: ${msg}`);
      this.scheduleReconnect(entry);
      return;
    }

    entry.ws = ws;
    let closed = false;

    const onDisconnect = (closeCode?: number) => {
      if (closed) return;
      closed = true;
      const isCurrent = entry.ws === ws;
      if (isCurrent) {
        entry.ws = null;
      }
      if (!entry.stopped && isCurrent) {
        // Close code 4002 signals protocol incompatibility — pause automatic reconnects until updated/manual retry.
        if (closeCode === 4002) {
          return;
        }
        this.scheduleReconnect(entry, closeCode);
      }
    };

    ws.once("open", () => {
      if (entry.stopped || entry.ws !== ws) {
        ws.close();
        return;
      }
      entry.attempts = 0;
      this.callbacks.onLinkConnected(entry.nodeId);
      this.callbacks.attachOpenSocket(ws, {
        nodeId: entry.nodeId,
        endpointUrl: entry.endpointUrl,
        onRegistered: () => {
          const waiters = entry.connectedWaiters.splice(0, entry.connectedWaiters.length);
          for (const resolve of waiters) {
            resolve();
          }
        },
      });
    });

    ws.on("unexpected-response", (_req, res) => {
      const status = res.statusCode ?? 0;
      res.resume();
      const message =
        status === 401
          ? `Machine at ${entry.endpointUrl} rejected credentials (HTTP 401). Re-pair it with 'vael node pair'.`
          : `Machine at ${entry.endpointUrl} returned HTTP ${status} on /ws/node.`;
      this.callbacks.logger.warn({ nodeId: entry.nodeId, status }, message);
      this.callbacks.onLinkError(entry.nodeId, message);
      ws.terminate();
    });

    ws.on("error", (err) => {
      if (entry.stopped) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.callbacks.onLinkError(
        entry.nodeId,
        `Cannot reach ${entry.endpointUrl} (${msg}). Verify 'vael node serve' is running.`,
      );
      if (ws.readyState !== WebSocket.OPEN) {
        onDisconnect();
      }
    });

    ws.once("close", (code) => {
      onDisconnect(code);
    });
  }
}
