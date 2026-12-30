import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetHostBridgeForTesting } from "../host/index.js";
import {
  computeClientReconnectDelayMs,
  ManagedWsTransport,
  type WsTransportPhase,
  type WsTransportPhaseChangeMeta,
} from "./ws-transport.js";

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  readyState = MockWebSocket.CONNECTING;
  binaryType: BinaryType = "blob";
  sent: string[] = [];
  closed = false;
  events = new EventTarget();
  readonly url: string;

  constructor(url: string) {
    this.url = url;
    createdSockets.push(this);
  }

  addEventListener = this.events.addEventListener.bind(this.events);
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.closed = true;
    this.readyState = MockWebSocket.CLOSED;
  }
  simulateOpen() {
    this.readyState = MockWebSocket.OPEN;
    this.events.dispatchEvent(new Event("open"));
  }
  simulateClose(code = 1006) {
    this.readyState = MockWebSocket.CLOSED;
    this.events.dispatchEvent(new CloseEvent("close", { code }));
  }
  simulateMessage(data: string) {
    this.events.dispatchEvent(new MessageEvent("message", { data }));
  }
}

let createdSockets: MockWebSocket[] = [];
let docEvents: EventTarget;
let winEvents: EventTarget;
let visibilityState: DocumentVisibilityState = "visible";
let onlineState = true;

describe("ManagedWsTransport FSM", () => {
  beforeEach(() => {
    createdSockets = [];
    docEvents = new EventTarget();
    winEvents = new EventTarget();
    visibilityState = "visible";
    onlineState = true;

    vi.stubGlobal("document", {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener: docEvents.addEventListener.bind(docEvents),
      removeEventListener: docEvents.removeEventListener.bind(docEvents),
    });
    vi.stubGlobal("window", {
      location: new URL("http://localhost/"),
      navigator: {
        get onLine() {
          return onlineState;
        },
      },
      addEventListener: winEvents.addEventListener.bind(winEvents),
      removeEventListener: winEvents.removeEventListener.bind(winEvents),
    });
    vi.stubGlobal("WebSocket", MockWebSocket);
    resetHostBridgeForTesting();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetHostBridgeForTesting();
  });

  it("computes jittered exponential reconnect backoff with a non-zero floor and cap", () => {
    const maxDelays = [0, 1, 2, 3, 4, 5, 10].map((attempt) =>
      computeClientReconnectDelayMs({
        attempt,
        baseDelayMs: 500,
        maxDelayMs: 15_000,
        random: () => 1,
      }),
    );
    expect(maxDelays).toEqual([500, 1_000, 2_000, 4_000, 8_000, 15_000, 15_000]);

    const minDelay = computeClientReconnectDelayMs({
      attempt: 2,
      baseDelayMs: 500,
      maxDelayMs: 15_000,
      random: () => 0,
    });
    expect(minDelay).toBe(500);
  });

  it("aborts a wedged CONNECTING socket on visibility return and resets elapsed timer", async () => {
    const phaseEvents: Array<{ phase: WsTransportPhase; meta: WsTransportPhaseChangeMeta }> = [];
    const transport = new ManagedWsTransport({
      buildUrl: async () => "ws://localhost/ws/client",
      connectTimeoutMs: 60_000,
      onPhaseChange: (phase, meta) => phaseEvents.push({ phase, meta }),
      onOpen: () => {},
      onMessage: () => {},
    });

    transport.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(createdSockets).toHaveLength(1);
    const first = createdSockets[0];
    if (!first) throw new Error("Expected first socket");
    first.simulateOpen();

    // Go to background -> socket drops -> starts a reconnect that gets wedged in CONNECTING
    visibilityState = "hidden";
    docEvents.dispatchEvent(new Event("visibilitychange"));
    first.simulateClose(1006);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(createdSockets).toHaveLength(2);
    const wedged = createdSockets[1];
    if (!wedged) throw new Error("Expected wedged CONNECTING socket");
    expect(wedged.readyState).toBe(MockWebSocket.CONNECTING);

    // Stay in background for 25 minutes (simulating iOS suspension)
    await vi.advanceTimersByTimeAsync(25 * 60_000);
    phaseEvents.length = 0;

    // Return to foreground -> visibilitychange MUST abort the wedged CONNECTING socket immediately
    visibilityState = "visible";
    docEvents.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);

    expect(wedged.closed).toBe(true);
    expect(createdSockets.length).toBeGreaterThanOrEqual(3);
    expect(phaseEvents.some((e) => e.meta.resetElapsed)).toBe(true);

    transport.stop();
  });

  it("enforces ticket fetch timeout and generation fencing so stale tickets never leak sockets", async () => {
    let calls = 0;
    const abortedSignals: boolean[] = [];

    const transport = new ManagedWsTransport({
      ticketTimeoutMs: 2_000,
      baseReconnectDelayMs: 500,
      random: () => 1,
      buildUrl: (signal) =>
        new Promise<string>((resolve, reject) => {
          calls += 1;
          const myCall = calls;
          signal.addEventListener("abort", () => {
            abortedSignals.push(true);
            reject(new DOMException("Aborted", "AbortError"));
          });
          if (myCall === 2) {
            resolve("ws://localhost/ws/client?ticket=fresh");
          }
        }),
      onOpen: () => {},
      onMessage: () => {},
    });

    transport.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    expect(createdSockets).toHaveLength(0);

    // Ticket hangs past 2_000ms -> aborted cleanly
    await vi.advanceTimersByTimeAsync(2_000);
    expect(abortedSignals).toEqual([true]);

    // Backoff fires -> second attempt succeeds and creates exactly 1 socket
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toBe(2);
    expect(createdSockets).toHaveLength(1);
    expect(createdSockets[0]?.url).toBe("ws://localhost/ws/client?ticket=fresh");

    transport.stop();
  });

  it("pauses background retry spinning after maxHiddenRetries and wakes immediately on foreground return", async () => {
    let attempts = 0;
    const transport = new ManagedWsTransport({
      maxHiddenRetries: 2,
      baseReconnectDelayMs: 500,
      random: () => 1,
      buildUrl: async () => {
        attempts += 1;
        throw new Error("network unreachable");
      },
      onOpen: () => {},
      onMessage: () => {},
    });

    visibilityState = "hidden";
    transport.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toBe(1);

    // 2 hidden retries (500ms + 1000ms) then suspends instead of spinning forever
    await vi.advanceTimersByTimeAsync(60_000);
    expect(attempts).toBe(3);
    expect(transport.getPhase()).toBe("suspended");

    // Returning to foreground immediately wakes up and tries again
    visibilityState = "visible";
    docEvents.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toBe(4);

    transport.stop();
  });

  it("closes zombie sockets on offline and runs foreground idle watchdog to heal silent drops", async () => {
    let probes = 0;
    const transport = new ManagedWsTransport({
      idleWatchdogMs: 10_000,
      probeTimeoutMs: 2_000,
      buildUrl: async () => "ws://localhost/ws/client",
      onOpen: () => {},
      onMessage: () => {},
      sendProbe: (ws) => {
        probes += 1;
        ws.send('{"method":"ping"}');
        return true;
      },
    });

    transport.start();
    await vi.advanceTimersByTimeAsync(0);
    const first = createdSockets[0];
    if (!first) throw new Error("Expected initial socket");
    first.simulateOpen();

    // No inbound messages for 10s while visible -> watchdog sends silent probe
    await vi.advanceTimersByTimeAsync(10_000);
    expect(probes).toBe(1);

    // No pong within 2s -> zombie socket closed and replaced automatically
    await vi.advanceTimersByTimeAsync(2_000);
    expect(first.closed).toBe(true);
    expect(createdSockets).toHaveLength(2);

    const second = createdSockets[1];
    if (!second) throw new Error("Expected second socket");
    second.simulateOpen();

    // Browser offline closes the open socket cleanly instead of leaving a stranded zombie
    onlineState = false;
    winEvents.dispatchEvent(new Event("offline"));
    expect(second.closed).toBe(true);
    expect(transport.getPhase()).toBe("suspended");

    // Browser online recovers immediately
    onlineState = true;
    winEvents.dispatchEvent(new Event("online"));
    await vi.advanceTimersByTimeAsync(0);
    expect(createdSockets).toHaveLength(3);

    transport.stop();
  });
});
