import type { HostBridge } from "@vael/shared";
import {
  type ConnectionWakeupReason,
  decideForegroundAction,
  subscribeConnectionWakeup,
  toSocketLifecycleState,
} from "./connection-lifecycle.js";

export type WsTransportPhase =
  | "idle"
  | "acquiring_ticket"
  | "connecting"
  | "open"
  | "backoff_wait"
  | "suspended"
  | "closed";

export interface WsTransportPhaseChangeMeta {
  readonly hasConnectedBefore: boolean;
  /** True when transitioning into a fresh foreground/manual attempt so UI elapsed timers reset. */
  readonly resetElapsed: boolean;
  /** True when the browser reports `navigator.onLine === false`. */
  readonly browserOffline: boolean;
}

export interface ManagedWsTransportOptions {
  /** Builds the full WebSocket URL (including any short-lived auth ticket). Aborted on timeout/supersede. */
  readonly buildUrl: (signal: AbortSignal) => Promise<string>;
  readonly binaryType?: BinaryType;
  /** Optional gate checked before connecting (e.g. hub auth status). */
  readonly canConnect?: () => boolean;
  readonly onPhaseChange?: (phase: WsTransportPhase, meta: WsTransportPhaseChangeMeta) => void;
  readonly onOpen: (ws: WebSocket, meta: { isReconnect: boolean }) => void;
  readonly onMessage: (event: MessageEvent, ws: WebSocket) => void;
  /** Return `false` to suppress automatic reconnection (e.g. permanent 1008/1011 errors). */
  readonly onClose?: (event: CloseEvent) => boolean | undefined;
  /** Return `false` to suppress automatic reconnection (e.g. 401/proxy auth expiry). */
  readonly onBuildUrlError?: (err: unknown) => boolean | undefined;
  /**
   * Sends an application-level liveness probe on an open socket. Return `true` if sent;
   * the consumer must call `transport.confirmProbe()` when the matching reply arrives.
   */
  readonly sendProbe?: (ws: WebSocket) => boolean;
  readonly onOffline?: () => void;
  /** Timeout for `buildUrl()` (e.g. `POST /api/ws-tickets`). Default: 6_000 ms. */
  readonly ticketTimeoutMs?: number;
  /** Timeout for the WebSocket handshake (`CONNECTING -> OPEN`). Default: 8_000 ms. */
  readonly connectTimeoutMs?: number;
  /** Timeout for an application-level liveness probe. Default: 2_200 ms. */
  readonly probeTimeoutMs?: number;
  /**
   * Periodic foreground staleness watchdog: if the tab is visible and no inbound WS frame has
   * arrived for this duration, trigger a silent probe. Set `0` to disable. Default: 45_000 ms.
   */
  readonly idleWatchdogMs?: number;
  /** Initial reconnect backoff ceiling. Default: 500 ms. */
  readonly baseReconnectDelayMs?: number;
  /** Maximum reconnect backoff ceiling. Default: 15_000 ms. */
  readonly maxReconnectDelayMs?: number;
  /** Number of retries allowed while hidden before suspending until foreground wakeup. Default: 2. */
  readonly maxHiddenRetries?: number;
  readonly hostBridge?: HostBridge;
  readonly now?: () => number;
  readonly random?: () => number;
}

export const DEFAULT_WS_TICKET_TIMEOUT_MS = 6_000;
export const DEFAULT_WS_CONNECT_TIMEOUT_MS = 8_000;
export const DEFAULT_WS_PROBE_TIMEOUT_MS = 2_200;
export const DEFAULT_WS_IDLE_WATCHDOG_MS = 45_000;
export const DEFAULT_WS_BASE_RECONNECT_MS = 500;
export const DEFAULT_WS_MAX_RECONNECT_MS = 15_000;
export const DEFAULT_WS_FAST_RESTART_DELAY_MS = 350;
export const DEFAULT_WS_MAX_HIDDEN_RETRIES = 2;

export function computeClientReconnectDelayMs(options: {
  attempt: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  random?: () => number;
}): number {
  const base = Math.max(50, options.baseDelayMs ?? DEFAULT_WS_BASE_RECONNECT_MS);
  const max = Math.max(base, options.maxDelayMs ?? DEFAULT_WS_MAX_RECONNECT_MS);
  const exp = Math.max(0, Math.min(20, Math.floor(options.attempt)));
  const ceiling = Math.min(max, base * 2 ** exp);
  const rand = options.random ? options.random() : Math.random();
  // Keep a small floor (25% of ceiling) so jitter spreads reconnects without hammering at 0ms.
  return Math.round(ceiling * (0.25 + 0.75 * Math.max(0, Math.min(1, rand))));
}

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

function isBrowserOffline(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.navigator !== "undefined" &&
    window.navigator.onLine === false
  );
}

/**
 * Reusable, generation-fenced WebSocket transport FSM shared by `/ws/client` and `/ws/terminal`.
 *
 * Guarantees:
 * - Single-flight connection attempts fenced by monotonic `attemptId` (never leaks sockets)
 * - Hard deadlines on ticket acquisition, WS handshake, and liveness probes (never wedges)
 * - Background suspension after brief grace retries so mobile/offline tabs never spin
 * - Immediate foreground recovery with clean elapsed-time reset on wakeup or manual retry
 */
export class ManagedWsTransport {
  private phase: WsTransportPhase = "idle";
  private disposed = false;
  private attemptId = 0;
  private socket: WebSocket | null = null;
  private hasConnectedBefore = false;
  private reconnectAttempt = 0;
  private hiddenRetryCount = 0;
  private connectingStartedAt = 0;
  private lastActivityAt = 0;

  private ticketController: AbortController | null = null;
  private ticketTimer: ReturnType<typeof setTimeout> | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private probeTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubWakeup: (() => void) | null = null;

  private readonly ticketTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly probeTimeoutMs: number;
  private readonly idleWatchdogMs: number;
  private readonly baseReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly maxHiddenRetries: number;
  private readonly now: () => number;
  private readonly random: () => number;

  constructor(private readonly options: ManagedWsTransportOptions) {
    this.ticketTimeoutMs = options.ticketTimeoutMs ?? DEFAULT_WS_TICKET_TIMEOUT_MS;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_WS_CONNECT_TIMEOUT_MS;
    this.probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_WS_PROBE_TIMEOUT_MS;
    this.idleWatchdogMs = options.idleWatchdogMs ?? DEFAULT_WS_IDLE_WATCHDOG_MS;
    this.baseReconnectDelayMs = options.baseReconnectDelayMs ?? DEFAULT_WS_BASE_RECONNECT_MS;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? DEFAULT_WS_MAX_RECONNECT_MS;
    this.maxHiddenRetries = options.maxHiddenRetries ?? DEFAULT_WS_MAX_HIDDEN_RETRIES;
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
  }

  getPhase(): WsTransportPhase {
    return this.phase;
  }

  getSocket(): WebSocket | null {
    return this.socket;
  }

  getLastActivityAt(): number {
    return this.lastActivityAt;
  }

  start(): void {
    if (this.disposed) return;
    if (!this.unsubWakeup) {
      this.unsubWakeup = subscribeConnectionWakeup({
        hostBridge: this.options.hostBridge,
        now: this.now,
        onWakeup: ({ reason, awayMs }) => {
          this.handleWakeup(reason, awayMs);
        },
        onOffline: () => {
          this.handleOffline();
        },
      });
    }
    if (this.canConnect()) {
      void this.connect({ resetElapsed: false });
    }
  }

  /** Cancels any backoff or wedged attempt and initiates a fresh connection immediately. */
  reconnectNow(): void {
    if (this.disposed || !this.canConnect()) return;
    this.reconnectAttempt = 0;
    this.hiddenRetryCount = 0;
    this.teardownCurrentAttempt();
    void this.connect({ resetElapsed: true });
  }

  /** Triggers an immediate connection attempt if currently idle/suspended/waiting without dropping an open socket. */
  ensureConnected(): void {
    if (this.disposed || !this.canConnect()) return;
    if (this.phase === "open" || this.phase === "connecting" || this.phase === "acquiring_ticket") {
      return;
    }
    this.reconnectAttempt = 0;
    this.hiddenRetryCount = 0;
    this.clearRetryTimer();
    void this.connect({ resetElapsed: true });
  }

  /** Closes the active socket and halts reconnection without disposing listeners (e.g. auth revoked). */
  suspend(): void {
    if (this.disposed) return;
    this.teardownCurrentAttempt();
    this.setPhase("suspended", { resetElapsed: false });
  }

  send(data: string | Blob | BufferSource): boolean {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return false;
    try {
      this.socket.send(data);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Sends an application-level liveness probe on an open socket. If `confirmProbe()` is not
   * invoked within `probeTimeoutMs`, drops the zombie socket and reconnects immediately.
   */
  probe(): void {
    if (this.disposed || !this.options.sendProbe) return;
    const ws = this.socket;
    if (!ws || ws.readyState !== WebSocket.OPEN || this.phase !== "open") return;
    this.clearProbeTimer();
    const myAttempt = this.attemptId;
    let sent = false;
    try {
      sent = this.options.sendProbe(ws);
    } catch {
      sent = false;
    }
    if (!sent) {
      this.teardownCurrentAttempt();
      this.reconnectAttempt = 0;
      void this.connect({ resetElapsed: true });
      return;
    }
    this.probeTimer = setTimeout(() => {
      this.probeTimer = null;
      if (this.disposed || this.attemptId !== myAttempt || this.socket !== ws) return;
      this.teardownCurrentAttempt();
      this.reconnectAttempt = 0;
      void this.connect({ resetElapsed: true });
    }, this.probeTimeoutMs);
  }

  /** Marks an in-flight probe healthy and restarts the foreground idle watchdog. */
  confirmProbe(): void {
    this.clearProbeTimer();
    this.lastActivityAt = this.now();
    this.armIdleWatchdog();
  }

  stop(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubWakeup?.();
    this.unsubWakeup = null;
    this.teardownCurrentAttempt();
    this.setPhase("closed", { resetElapsed: false });
  }

  private canConnect(): boolean {
    return this.options.canConnect ? this.options.canConnect() : true;
  }

  private setPhase(phase: WsTransportPhase, opts: { resetElapsed: boolean }): void {
    this.phase = phase;
    this.options.onPhaseChange?.(phase, {
      hasConnectedBefore: this.hasConnectedBefore,
      resetElapsed: opts.resetElapsed,
      browserOffline: isBrowserOffline(),
    });
  }

  private clearTicketState(): void {
    if (this.ticketTimer) {
      clearTimeout(this.ticketTimer);
      this.ticketTimer = null;
    }
    if (this.ticketController) {
      this.ticketController.abort();
      this.ticketController = null;
    }
  }

  private clearConnectTimer(): void {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  private clearRetryTimer(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private clearProbeTimer(): void {
    if (this.probeTimer) {
      clearTimeout(this.probeTimer);
      this.probeTimer = null;
    }
  }

  private clearIdleWatchdog(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private armIdleWatchdog(): void {
    this.clearIdleWatchdog();
    if (this.disposed || this.idleWatchdogMs <= 0 || !this.options.sendProbe) return;
    if (this.phase !== "open" || !this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    const myAttempt = this.attemptId;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.disposed || this.attemptId !== myAttempt || this.phase !== "open") return;
      if (isDocumentHidden()) {
        // Re-arm quietly; visibilitychange will probe immediately upon foreground return.
        this.armIdleWatchdog();
        return;
      }
      const idleFor = this.now() - this.lastActivityAt;
      if (idleFor >= this.idleWatchdogMs) {
        this.probe();
      } else {
        this.armIdleWatchdog();
      }
    }, this.idleWatchdogMs);
  }

  /** Invalidates the active attempt generation and closes any in-flight ticket/socket/timers. */
  private teardownCurrentAttempt(): void {
    this.attemptId += 1;
    this.clearTicketState();
    this.clearConnectTimer();
    this.clearRetryTimer();
    this.clearProbeTimer();
    this.clearIdleWatchdog();
    this.connectingStartedAt = 0;
    const prevSocket = this.socket;
    this.socket = null;
    if (prevSocket && prevSocket.readyState !== WebSocket.CLOSED) {
      try {
        prevSocket.close();
      } catch {
        // Ignore close errors on already-broken sockets
      }
    }
  }

  private scheduleReconnect(opts: { fastRestart?: boolean } = {}): void {
    if (this.disposed || !this.canConnect()) return;
    this.clearRetryTimer();

    if (isBrowserOffline()) {
      this.setPhase("suspended", { resetElapsed: false });
      return;
    }

    if (isDocumentHidden()) {
      if (this.hiddenRetryCount >= this.maxHiddenRetries) {
        // Pause background retries after brief grace attempts; foreground wakeup reconnects immediately.
        this.setPhase("suspended", { resetElapsed: false });
        return;
      }
      this.hiddenRetryCount += 1;
    } else {
      this.hiddenRetryCount = 0;
    }

    const delayMs = opts.fastRestart
      ? DEFAULT_WS_FAST_RESTART_DELAY_MS
      : computeClientReconnectDelayMs({
          attempt: this.reconnectAttempt,
          baseDelayMs: this.baseReconnectDelayMs,
          maxDelayMs: this.maxReconnectDelayMs,
          random: this.random,
        });
    if (!opts.fastRestart) {
      this.reconnectAttempt += 1;
    }

    this.setPhase("backoff_wait", { resetElapsed: false });
    const myAttempt = this.attemptId;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.disposed || this.attemptId !== myAttempt) return;
      void this.connect({ resetElapsed: false });
    }, delayMs);
  }

  private async connect(opts: { resetElapsed: boolean }): Promise<void> {
    if (this.disposed || !this.canConnect()) return;
    if (
      this.phase === "acquiring_ticket" ||
      (this.socket &&
        (this.socket.readyState === WebSocket.OPEN ||
          this.socket.readyState === WebSocket.CONNECTING))
    ) {
      return;
    }

    this.clearRetryTimer();
    this.clearProbeTimer();
    this.clearIdleWatchdog();

    const myAttempt = ++this.attemptId;
    this.connectingStartedAt = this.now();
    this.setPhase("acquiring_ticket", { resetElapsed: opts.resetElapsed });

    const controller = new AbortController();
    this.ticketController = controller;
    this.ticketTimer = setTimeout(() => {
      this.ticketTimer = null;
      if (this.attemptId === myAttempt) {
        controller.abort();
      }
    }, this.ticketTimeoutMs);

    let wsUrl: string;
    try {
      wsUrl = await this.options.buildUrl(controller.signal);
    } catch (err) {
      if (this.disposed || this.attemptId !== myAttempt) return;
      this.clearTicketState();
      const shouldRetry = this.options.onBuildUrlError?.(err);
      if (shouldRetry === false) {
        this.setPhase("suspended", { resetElapsed: false });
        return;
      }
      this.scheduleReconnect();
      return;
    }

    if (this.disposed || this.attemptId !== myAttempt || !this.canConnect()) {
      this.clearTicketState();
      return;
    }
    this.clearTicketState();

    this.connectingStartedAt = this.now();
    this.setPhase("connecting", { resetElapsed: false });

    let currentSocket: WebSocket;
    try {
      currentSocket = new WebSocket(wsUrl);
    } catch {
      if (this.disposed || this.attemptId !== myAttempt) return;
      this.scheduleReconnect();
      return;
    }

    if (this.options.binaryType) {
      currentSocket.binaryType = this.options.binaryType;
    }
    this.socket = currentSocket;

    // Hard deadline on WebSocket handshake so mobile network handoffs never wedge in CONNECTING.
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (
        this.disposed ||
        this.attemptId !== myAttempt ||
        this.socket !== currentSocket ||
        currentSocket.readyState === WebSocket.OPEN
      ) {
        return;
      }
      this.teardownCurrentAttempt();
      this.scheduleReconnect();
    }, this.connectTimeoutMs);

    currentSocket.addEventListener("open", () => {
      if (this.disposed || this.attemptId !== myAttempt || this.socket !== currentSocket) {
        try {
          currentSocket.close();
        } catch {
          // Ignore close errors on superseded sockets
        }
        return;
      }
      this.clearConnectTimer();
      const isReconnect = this.hasConnectedBefore;
      this.hasConnectedBefore = true;
      this.reconnectAttempt = 0;
      this.hiddenRetryCount = 0;
      this.connectingStartedAt = 0;
      this.lastActivityAt = this.now();
      this.setPhase("open", { resetElapsed: false });
      this.armIdleWatchdog();
      this.options.onOpen(currentSocket, { isReconnect });
    });

    currentSocket.addEventListener("message", (msgEv) => {
      if (this.disposed || this.attemptId !== myAttempt || this.socket !== currentSocket) return;
      this.lastActivityAt = this.now();
      this.armIdleWatchdog();
      this.options.onMessage(msgEv, currentSocket);
    });

    currentSocket.addEventListener("close", (closeEv) => {
      if (this.disposed || this.attemptId !== myAttempt || this.socket !== currentSocket) return;
      this.clearConnectTimer();
      this.clearProbeTimer();
      this.clearIdleWatchdog();
      this.socket = null;
      this.connectingStartedAt = 0;
      const shouldRetry = this.options.onClose?.(closeEv);
      if (shouldRetry === false || !this.canConnect()) {
        this.setPhase("suspended", { resetElapsed: false });
        return;
      }
      this.scheduleReconnect({ fastRestart: closeEv.code === 1012 });
    });

    currentSocket.addEventListener("error", () => {
      if (this.disposed || this.attemptId !== myAttempt || this.socket !== currentSocket) return;
      try {
        currentSocket.close();
      } catch {
        // Close handler schedules reconnect
      }
    });
  }

  private handleOffline(): void {
    if (this.disposed || !this.canConnect()) return;
    // Close any open zombie socket immediately so returning online or foreground never sees a dead OPEN socket.
    this.teardownCurrentAttempt();
    this.setPhase("suspended", { resetElapsed: false });
    this.options.onOffline?.();
  }

  private handleWakeup(reason: Exclude<ConnectionWakeupReason, "manual">, awayMs: number): void {
    if (this.disposed || !this.canConnect()) return;

    const socketState =
      this.phase === "acquiring_ticket" ? "connecting" : toSocketLifecycleState(this.socket);
    const connection =
      this.phase === "open"
        ? "connected"
        : this.phase === "suspended" && isBrowserOffline()
          ? "offline"
          : this.hasConnectedBefore
            ? "reconnecting"
            : "connecting";
    const connectingElapsedMs =
      this.connectingStartedAt > 0 ? Math.max(0, this.now() - this.connectingStartedAt) : 0;
    const msSinceLastActivity =
      this.lastActivityAt > 0
        ? Math.max(0, this.now() - this.lastActivityAt)
        : Number.POSITIVE_INFINITY;

    const action = decideForegroundAction({
      reason,
      socketState,
      connection,
      awayMs,
      msSinceLastActivity,
      connectingElapsedMs,
    });

    if (action.kind === "noop") return;

    if (action.kind === "probe") {
      if (this.options.sendProbe) {
        this.probe();
      }
      return;
    }

    // Immediate fresh reconnect with reset elapsed timer and cleared backoff.
    this.reconnectAttempt = 0;
    this.hiddenRetryCount = 0;
    this.teardownCurrentAttempt();
    void this.connect({ resetElapsed: true });
  }
}
