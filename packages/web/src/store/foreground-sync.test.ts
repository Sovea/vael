import type { TaskDetail } from "@vael/shared";
import { describe, expect, it, vi } from "vitest";
import { vaelApi } from "../api/client.js";
import { deriveRawSyncPhase, formatFrontierSyncCopy } from "../components/FrontierSyncIndicator.js";
import { useVaelStore } from "./vael-store.js";

function makeTask(id = "tsk_1"): TaskDetail {
  return {
    id,
    title: "Background task",
    titleSource: "heuristic",
    titleVersion: 0,
    specMd: "",
    status: "active",
    preferredNodeId: null,
    defaultAgentId: "mock",
    defaultModel: "default",
    queuePausedReason: null,
    createdAt: 1,
    updatedAt: 1,
    closedAt: null,
    mounts: [],
    portLeases: [],
    runs: [],
    decisions: [],
    pendingPermissions: [],
    artifacts: [],
    rewinds: [],
    reviews: [],
    counsels: [],
    queuedMessages: [],
    totalRuns: 0,
    hasMoreRuns: false,
  };
}

describe("FrontierSyncIndicator phase and copy", () => {
  it("stays idle before bootstrap and prioritizes offline > reconnecting > syncing", () => {
    expect(
      deriveRawSyncPhase({ bootstrapped: false, connection: "reconnecting", syncing: true }),
    ).toBe("idle");
    expect(deriveRawSyncPhase({ bootstrapped: true, connection: "offline", syncing: true })).toBe(
      "offline",
    );
    expect(
      deriveRawSyncPhase({ bootstrapped: true, connection: "reconnecting", syncing: true }),
    ).toBe("reconnecting");
    expect(deriveRawSyncPhase({ bootstrapped: true, connection: "connected", syncing: true })).toBe(
      "syncing",
    );
    expect(
      deriveRawSyncPhase({ bootstrapped: true, connection: "connected", syncing: false }),
    ).toBe("idle");
  });

  it("formats concise user-facing copy with elapsed seconds only after 4s of reconnecting", () => {
    expect(formatFrontierSyncCopy("syncing", "conversation", 0)).toEqual({
      label: "Updating conversation",
      actionLabel: null,
    });
    expect(formatFrontierSyncCopy("syncing", "workspace", 0)).toEqual({
      label: "Updating workspace",
      actionLabel: null,
    });
    expect(formatFrontierSyncCopy("reconnecting", "conversation", 2)).toEqual({
      label: "Reconnecting",
      actionLabel: "Retry",
    });
    expect(formatFrontierSyncCopy("reconnecting", "conversation", 6)).toEqual({
      label: "Reconnecting (6s)",
      actionLabel: "Retry",
    });
    expect(formatFrontierSyncCopy("offline", "conversation", 0)).toEqual({
      label: "Connection lost",
      actionLabel: "Reconnect",
    });
    expect(formatFrontierSyncCopy("caught_up", "conversation", 0)).toEqual({
      label: "Up to date",
      actionLabel: null,
    });
  });
});

describe("foreground resume and zombie socket probe", () => {
  it("probes an open socket after backgrounding, force-reconnects if no pong arrives, and runs parallel resync", async () => {
    const original = useVaelStore.getState();
    const t = makeTask("tsk_bg");
    const listTasks = vi.spyOn(vaelApi, "listTasks").mockResolvedValue({ tasks: [t] });
    const getTask = vi.spyOn(vaelApi, "getTask").mockResolvedValue({ task: t });
    vi.spyOn(vaelApi, "listNodes").mockResolvedValue({ nodes: [] });
    vi.spyOn(vaelApi, "getSystemUpdate").mockResolvedValue({
      update: {
        currentVersion: "1.0.0",
        latestVersion: "1.0.0",
        updateAvailable: false,
        checkedAt: 1,
        installMethod: "git",
        canSelfUpdate: false,
        inProgress: false,
        error: null,
      },
    } as never);
    vi.spyOn(vaelApi, "listPendingPermissions").mockResolvedValue({ permissions: [] });

    const createdSockets: Array<{
      sent: string[];
      closed: boolean;
      events: EventTarget;
      readyState: number;
    }> = [];

    class MockWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = MockWebSocket.OPEN;
      sent: string[] = [];
      closed = false;
      events = new EventTarget();
      constructor() {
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
    }

    const docEvents = new EventTarget();
    const winEvents = new EventTarget();
    let visibilityState: DocumentVisibilityState = "visible";

    vi.stubGlobal("document", {
      get visibilityState() {
        return visibilityState;
      },
      addEventListener: docEvents.addEventListener.bind(docEvents),
      removeEventListener: docEvents.removeEventListener.bind(docEvents),
    });
    vi.stubGlobal("window", {
      location: new URL("http://localhost/"),
      navigator: { onLine: true },
      addEventListener: winEvents.addEventListener.bind(winEvents),
      removeEventListener: winEvents.removeEventListener.bind(winEvents),
    });
    vi.stubGlobal("WebSocket", MockWebSocket);
    vi.useFakeTimers();

    useVaelStore.setState({
      bootstrapped: true,
      hubAuthStatus: "authenticated",
      tasks: [t],
      selectedTaskId: t.id,
      loadedTaskDetails: { [t.id]: true },
      lastSeq: 42,
      syncing: false,
      syncStartedAt: null,
    });

    const cleanup = useVaelStore.getState().connectWebSocket();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(createdSockets).toHaveLength(1);
      const firstSocket = createdSockets[0];
      if (!firstSocket) throw new Error("Expected initial WebSocket");
      firstSocket.events.dispatchEvent(new Event("open"));
      firstSocket.events.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({ jsonrpc: "2.0", id: 1, result: { latestSeq: 42 } }),
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(useVaelStore.getState().connection).toBe("connected");
      expect(useVaelStore.getState().syncing).toBe(false);

      listTasks.mockClear();
      getTask.mockClear();

      // Short background glance (< 3s) on a live socket does not trigger redundant HTTP churn.
      visibilityState = "hidden";
      docEvents.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(1_000);
      visibilityState = "visible";
      docEvents.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
      expect(listTasks).not.toHaveBeenCalled();

      // Long background pause (> 3s): immediately kicks parallel HTTP resync AND sends a WS ping probe.
      visibilityState = "hidden";
      docEvents.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(10_000);
      visibilityState = "visible";
      docEvents.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);

      expect(listTasks).toHaveBeenCalledTimes(1);
      expect(getTask).toHaveBeenCalledWith(
        t.id,
        expect.objectContaining({ includeRunIndex: true }),
      );
      expect(firstSocket.sent.some((frame) => frame.includes('"method":"ping"'))).toBe(true);

      // No pong arrives (zombie half-open socket) -> after 2.2s, force-close & open a fresh socket.
      await vi.advanceTimersByTimeAsync(2_200);
      expect(firstSocket.closed).toBe(true);
      expect(createdSockets).toHaveLength(2);

      // Offline / online transitions update connection state cleanly.
      winEvents.dispatchEvent(new Event("offline"));
      expect(useVaelStore.getState().connection).toBe("offline");

      // Manual reconnectNow() immediately replaces the socket and resyncs.
      useVaelStore.getState().reconnectNow();
      await vi.advanceTimersByTimeAsync(0);
      expect(createdSockets.length).toBeGreaterThanOrEqual(3);
    } finally {
      cleanup();
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      useVaelStore.setState(original, true);
    }
  });
});
