import type { HostBridge } from "@vael/shared";
import { getHostBridge } from "../host/index.js";

export type ConnectionWakeupReason =
  | "visibility"
  | "pageshow"
  | "page-resume"
  | "focus"
  | "online"
  | "host-resume"
  | "manual";

export type SocketLifecycleState = "open" | "connecting" | "closed";

export type ForegroundAction =
  | { readonly kind: "noop" }
  | { readonly kind: "probe" }
  | { readonly kind: "reconnect"; readonly resync: boolean };

export interface ForegroundDecisionInput {
  readonly reason: ConnectionWakeupReason;
  readonly socketState: SocketLifecycleState;
  readonly connection: "connecting" | "connected" | "reconnecting" | "offline";
  readonly awayMs: number;
  readonly msSinceLastActivity: number;
  /** How long the current socket has been stuck in `connecting` state (if known). */
  readonly connectingElapsedMs?: number;
  /** Ignore sub-second focus/visibility flickers. Default: 1_000 ms. */
  readonly minProbeAwayMs?: number;
  /** Skip probing when an inbound WS frame arrived very recently. Default: 5_000 ms. */
  readonly recentActivityGraceMs?: number;
  /** Re-create a `connecting` socket on visibility return once it has stalled this long. Default: 1_500 ms. */
  readonly staleConnectingMs?: number;
}

export const DEFAULT_MIN_PROBE_AWAY_MS = 1_000;
export const DEFAULT_RECENT_ACTIVITY_GRACE_MS = 5_000;
export const DEFAULT_STALE_CONNECTING_MS = 1_500;

/**
 * Decides how a WebSocket client should react to a foreground, network, or OS-resume wakeup.
 *
 * Principle: decouple transport liveness verification from full HTTP state resync.
 * On an unbroken TCP/WebSocket stream, a silent `ping -> pong` confirms both socket liveness
 * and in-order delivery of every prior event and transient frame without triggering redundant
 * HTTP churn or "Updating..." UI indicators.
 */
export function decideForegroundAction(input: ForegroundDecisionInput): ForegroundAction {
  const minProbeAwayMs = input.minProbeAwayMs ?? DEFAULT_MIN_PROBE_AWAY_MS;
  const recentActivityGraceMs = input.recentActivityGraceMs ?? DEFAULT_RECENT_ACTIVITY_GRACE_MS;
  const staleConnectingMs = input.staleConnectingMs ?? DEFAULT_STALE_CONNECTING_MS;

  if (input.reason === "manual") {
    return { kind: "reconnect", resync: true };
  }

  if (input.socketState === "closed") {
    return { kind: "reconnect", resync: true };
  }

  if (input.socketState === "connecting") {
    if (
      input.reason === "online" ||
      input.reason === "host-resume" ||
      input.reason === "pageshow" ||
      input.reason === "page-resume"
    ) {
      return { kind: "reconnect", resync: false };
    }
    // On mobile (iOS Safari / PWA), a WebSocket created right before suspension frequently wedges
    // in `CONNECTING` until OS TCP timeout. Abort and replace it when returning from background
    // or once the handshake has stalled.
    if (
      input.reason === "visibility" &&
      (input.awayMs >= minProbeAwayMs || (input.connectingElapsedMs ?? 0) >= staleConnectingMs)
    ) {
      return { kind: "reconnect", resync: false };
    }
    if (input.reason === "focus" && (input.connectingElapsedMs ?? 0) >= staleConnectingMs) {
      return { kind: "reconnect", resync: false };
    }
    return { kind: "noop" };
  }

  // socketState === "open"
  if (input.connection !== "connected") {
    // Never leave an open zombie socket stranded in `offline`/`reconnecting` on foreground return.
    return { kind: "probe" };
  }

  if (input.reason === "visibility") {
    if (input.awayMs < minProbeAwayMs || input.msSinceLastActivity < recentActivityGraceMs) {
      return { kind: "noop" };
    }
    return { kind: "probe" };
  }

  if (input.reason === "focus") {
    if (input.msSinceLastActivity < recentActivityGraceMs) {
      return { kind: "noop" };
    }
    return { kind: "probe" };
  }

  // `pageshow`, `page-resume`, `online`, or `host-resume`: silently verify whether the socket survived.
  // If dead, probe timeout triggers reconnect + delta catch-up automatically.
  return { kind: "probe" };
}

/**
 * Checks whether a `ping` response indicates the client missed an event that the server
 * actually delivered on this connection (per-socket `lastDeliveredSeq`, immune to other tasks'
 * filtered-out detail events).
 */
export function shouldResyncAfterPong(input: {
  readonly pongResult: unknown;
  readonly clientLastSeq: number;
}): boolean {
  if (!input.pongResult || typeof input.pongResult !== "object") return false;
  const seq = (input.pongResult as { lastDeliveredSeq?: unknown }).lastDeliveredSeq;
  return typeof seq === "number" && Number.isFinite(seq) && seq > input.clientLastSeq;
}

export function toSocketLifecycleState(
  socket: Pick<WebSocket, "readyState"> | null,
): SocketLifecycleState {
  if (!socket) return "closed";
  if (socket.readyState === WebSocket.OPEN) return "open";
  if (socket.readyState === WebSocket.CONNECTING) return "connecting";
  return "closed";
}

export interface ConnectionWakeupEvent {
  readonly reason: Exclude<ConnectionWakeupReason, "manual">;
  readonly awayMs: number;
}

export interface SubscribeConnectionWakeupOptions {
  readonly onWakeup: (event: ConnectionWakeupEvent) => void;
  readonly onOffline?: () => void;
  readonly hostBridge?: HostBridge;
  readonly now?: () => number;
}

/**
 * Subscribes to all runtime wakeup and connectivity signals (Page Visibility, bfcache `pageshow`,
 * browser `online`/`offline`, and `HostBridge.subscribeLifecycle` such as Electron `powerMonitor`
 * sleep resume) behind a single platform-agnostic listener.
 */
export function subscribeConnectionWakeup(options: SubscribeConnectionWakeupOptions): () => void {
  const now = options.now ?? Date.now;
  let hiddenAt: number | null =
    typeof document !== "undefined" && document.visibilityState === "hidden" ? now() : null;

  const handleVisibilityChange = () => {
    if (typeof document === "undefined") return;
    if (document.visibilityState === "hidden") {
      hiddenAt = now();
      return;
    }
    if (document.visibilityState === "visible") {
      const awayMs = hiddenAt !== null ? Math.max(0, now() - hiddenAt) : Number.POSITIVE_INFINITY;
      hiddenAt = null;
      options.onWakeup({ reason: "visibility", awayMs });
    }
  };

  const handlePageShow = (ev: PageTransitionEvent) => {
    if (!ev.persisted) return;
    hiddenAt = null;
    options.onWakeup({ reason: "pageshow", awayMs: Number.POSITIVE_INFINITY });
  };

  const handlePageResume = () => {
    hiddenAt = null;
    options.onWakeup({ reason: "page-resume", awayMs: Number.POSITIVE_INFINITY });
  };

  const handleFocus = () => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    options.onWakeup({ reason: "focus", awayMs: Number.POSITIVE_INFINITY });
  };

  const handleOnline = () => {
    hiddenAt = null;
    options.onWakeup({ reason: "online", awayMs: Number.POSITIVE_INFINITY });
  };

  const handleOffline = () => {
    options.onOffline?.();
  };

  const hasDocListener =
    typeof document !== "undefined" && typeof document.addEventListener === "function";
  const hasWinListener =
    typeof window !== "undefined" && typeof window.addEventListener === "function";

  if (hasDocListener) {
    document.addEventListener("visibilitychange", handleVisibilityChange);
    document.addEventListener("resume", handlePageResume);
  }
  if (hasWinListener) {
    window.addEventListener("pageshow", handlePageShow);
    window.addEventListener("focus", handleFocus);
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
  }

  const bridge = options.hostBridge ?? getHostBridge();
  const unsubLifecycle = bridge.subscribeLifecycle?.((event) => {
    if (event.type === "resume") {
      hiddenAt = null;
      options.onWakeup({ reason: "host-resume", awayMs: Number.POSITIVE_INFINITY });
    }
  });

  return () => {
    if (hasDocListener) {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      document.removeEventListener("resume", handlePageResume);
    }
    if (hasWinListener) {
      window.removeEventListener("pageshow", handlePageShow);
      window.removeEventListener("focus", handleFocus);
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    }
    unsubLifecycle?.();
  };
}
