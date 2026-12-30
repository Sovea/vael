import type { WebSocket } from "ws";

export const DEFAULT_WS_PING_INTERVAL_MS = 15_000;
export const DEFAULT_WS_PONG_TIMEOUT_MS = 30_000;
/**
 * Gentler liveness defaults for human-facing `/ws/client` and `/ws/terminal` connections so
 * mobile network handoffs and brief desktop tab throttling do not tear down healthy sockets.
 */
export const DEFAULT_CLIENT_WS_PING_INTERVAL_MS = 25_000;
export const DEFAULT_CLIENT_WS_PONG_TIMEOUT_MS = 60_000;
export const DEFAULT_NODE_HEARTBEAT_TIMEOUT_MS = 45_000;

export type WsLivenessDeadReason = "pong_timeout" | "message_timeout";

export interface WsLivenessOptions {
  /** Interval between protocol-level ping frames. Default: 15_000 ms. */
  pingIntervalMs?: number;
  /** Maximum time without a pong or inbound message before terminating. Default: 30_000 ms. */
  timeoutMs?: number;
  /**
   * Optional maximum time without any inbound application message (e.g. `node.heartbeat`)
   * before terminating, even if protocol-level pongs are still arriving.
   */
  messageTimeoutMs?: number;
  /** Optional callback invoked right before `ws.terminate()` is called. */
  onDead?: (reason: WsLivenessDeadReason) => void;
  /** Injectable clock for deterministic testing. Default: `Date.now`. */
  now?: () => number;
}

/**
 * Attaches protocol-level WebSocket ping/pong liveness checks and an optional
 * application-message staleness guard to a connected WebSocket.
 *
 * All timers are `unref()`'d so they never keep the Node event loop alive and
 * are cleared when the socket closes or the returned cleanup function is called.
 */
export function attachWsLiveness(ws: WebSocket, options: WsLivenessOptions = {}): () => void {
  if (ws.readyState === ws.CLOSING || ws.readyState === ws.CLOSED) {
    return () => {};
  }

  const pingIntervalMs = Math.max(1, options.pingIntervalMs ?? DEFAULT_WS_PING_INTERVAL_MS);
  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_WS_PONG_TIMEOUT_MS);
  const messageTimeoutMs =
    options.messageTimeoutMs !== undefined ? Math.max(1, options.messageTimeoutMs) : undefined;
  const now = options.now ?? Date.now;

  let lastAliveAt = now();
  let lastMessageAt = lastAliveAt;
  let stopped = false;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let deadlineTimer: ReturnType<typeof setTimeout> | null = null;

  const cleanup = () => {
    if (stopped) return;
    stopped = true;
    if (pingTimer !== null) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    if (deadlineTimer !== null) {
      clearTimeout(deadlineTimer);
      deadlineTimer = null;
    }
    ws.off("pong", onPong);
    ws.off("message", onMessage);
    ws.off("close", cleanup);
  };

  const onPong = () => {
    lastAliveAt = now();
  };

  const onMessage = () => {
    const ts = now();
    lastAliveAt = ts;
    lastMessageAt = ts;
  };

  const terminateDead = (reason: WsLivenessDeadReason) => {
    if (stopped) return;
    cleanup();
    try {
      options.onDead?.(reason);
    } finally {
      ws.terminate();
    }
  };

  const scheduleDeadlineCheck = () => {
    if (stopped) return;
    const current = now();
    const aliveRemaining = lastAliveAt + timeoutMs - current;
    if (aliveRemaining <= 0) {
      terminateDead("pong_timeout");
      return;
    }

    let nextDelay = aliveRemaining;
    if (messageTimeoutMs !== undefined) {
      const messageRemaining = lastMessageAt + messageTimeoutMs - current;
      if (messageRemaining <= 0) {
        terminateDead("message_timeout");
        return;
      }
      nextDelay = Math.min(nextDelay, messageRemaining);
    }

    deadlineTimer = setTimeout(
      () => {
        deadlineTimer = null;
        scheduleDeadlineCheck();
      },
      Math.max(1, nextDelay),
    );
    deadlineTimer.unref();
  };

  ws.on("pong", onPong);
  ws.on("message", onMessage);
  ws.once("close", cleanup);

  pingTimer = setInterval(() => {
    if (stopped) return;
    if (ws.readyState === ws.CLOSING || ws.readyState === ws.CLOSED) {
      cleanup();
      return;
    }
    if (ws.readyState === ws.OPEN) {
      try {
        ws.ping(() => {});
      } catch {
        // Socket transitioned to non-open state; close handler cleans up.
      }
    }
  }, pingIntervalMs);
  pingTimer.unref();

  scheduleDeadlineCheck();

  return cleanup;
}
