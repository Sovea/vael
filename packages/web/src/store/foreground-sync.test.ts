import {
  CLIENT_PROTOCOL_VERSION,
  HOST_BRIDGE_GLOBAL_KEY,
  HOST_BRIDGE_PROTOCOL_VERSION,
  type HostBridge,
  type HostLifecycleEvent,
  type TaskDetail,
} from "@vael/shared";
import { describe, expect, it, vi } from "vitest";
import { vaelApi } from "../api/client.js";
import { deriveRawSyncPhase, formatFrontierSyncCopy } from "../components/FrontierSyncIndicator.js";
import { resetHostBridgeForTesting } from "../host/index.js";
import { decideForegroundAction, shouldResyncAfterPong } from "../lib/connection-lifecycle.js";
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
    pendingElicitations: [],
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

describe("connection lifecycle decision policy", () => {
  it("keeps healthy open sockets silent on visibility return and probes without HTTP churn", () => {
    // Sub-second focus flicker -> noop
    expect(
      decideForegroundAction({
        reason: "visibility",
        socketState: "open",
        connection: "connected",
        awayMs: 400,
        msSinceLastActivity: 30_000,
      }),
    ).toEqual({ kind: "noop" });

    // Background activity arrived very recently -> noop (no need even to ping)
    expect(
      decideForegroundAction({
        reason: "visibility",
        socketState: "open",
        connection: "connected",
        awayMs: 20_000,
        msSinceLastActivity: 1_500,
      }),
    ).toEqual({ kind: "noop" });

    // Idle open socket after leaving -> silent ping probe (no HTTP resync)
    expect(
      decideForegroundAction({
        reason: "visibility",
        socketState: "open",
        connection: "connected",
        awayMs: 12_000,
        msSinceLastActivity: 12_000,
      }),
    ).toEqual({ kind: "probe" });

    // OS sleep resume / online / bfcache on open socket -> silent probe
    expect(
      decideForegroundAction({
        reason: "host-resume",
        socketState: "open",
        connection: "connected",
        awayMs: Number.POSITIVE_INFINITY,
        msSinceLastActivity: 1_000,
      }),
    ).toEqual({ kind: "probe" });

    // Closed socket -> reconnect + resync immediately
    expect(
      decideForegroundAction({
        reason: "visibility",
        socketState: "closed",
        connection: "reconnecting",
        awayMs: 500,
        msSinceLastActivity: 10_000,
      }),
    ).toEqual({ kind: "reconnect", resync: true });

    // Manual reconnect -> always force reconnect + resync
    expect(
      decideForegroundAction({
        reason: "manual",
        socketState: "open",
        connection: "connected",
        awayMs: 0,
        msSinceLastActivity: 0,
      }),
    ).toEqual({ kind: "reconnect", resync: true });

    // Wedged CONNECTING socket on visibility return after awayMs >= 1s -> abort & reconnect!
    expect(
      decideForegroundAction({
        reason: "visibility",
        socketState: "connecting",
        connection: "reconnecting",
        awayMs: 15_000,
        msSinceLastActivity: 15_000,
        connectingElapsedMs: 10_000,
      }),
    ).toEqual({ kind: "reconnect", resync: false });

    // Open socket stranded in offline/reconnecting on visibility return -> probe immediately!
    expect(
      decideForegroundAction({
        reason: "visibility",
        socketState: "open",
        connection: "offline",
        awayMs: 5_000,
        msSinceLastActivity: 5_000,
      }),
    ).toEqual({ kind: "probe" });
  });

  it("triggers resync after pong only when per-socket lastDeliveredSeq exceeds client lastSeq", () => {
    expect(
      shouldResyncAfterPong({ pongResult: { ok: true, lastDeliveredSeq: 42 }, clientLastSeq: 42 }),
    ).toBe(false);
    expect(
      shouldResyncAfterPong({ pongResult: { ok: true, lastDeliveredSeq: 40 }, clientLastSeq: 42 }),
    ).toBe(false);
    expect(
      shouldResyncAfterPong({ pongResult: { ok: true, lastDeliveredSeq: 45 }, clientLastSeq: 42 }),
    ).toBe(true);
    // Older daemon without lastDeliveredSeq -> trust live TCP FIFO delivery
    expect(shouldResyncAfterPong({ pongResult: { ok: true }, clientLastSeq: 42 })).toBe(false);
  });
});

describe("foreground resume and silent zombie socket probe", () => {
  it("silently probes healthy sockets without HTTP resync, catches seq gaps, heals zombie sockets, and responds to host resume", async () => {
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
    const hostLifecycle: { emit: ((event: HostLifecycleEvent) => void) | null } = { emit: null };

    const fakeHostBridge: HostBridge = {
      protocolVersion: HOST_BRIDGE_PROTOCOL_VERSION,
      capabilities: {
        kind: "electron",
        platform: "macos",
        customTitlebar: true,
        nativeNotifications: true,
        nativeBadge: true,
        nativeDirectoryPicker: true,
        nativeFileDropPath: true,
        openInExternalApp: true,
        multiHubManagement: true,
        skipWebServiceWorker: true,
      },
      getChromeState: () => ({
        insetLeft: 0,
        insetRight: 0,
        insetTop: 0,
        isFullscreen: false,
        isFocused: true,
      }),
      subscribeChromeState: () => () => {},
      subscribeNavigation: () => () => {},
      subscribeLifecycle: (listener) => {
        hostLifecycle.emit = listener;
        return () => {
          hostLifecycle.emit = null;
        };
      },
      openExternalUrl: async () => {},
      notify: async () => {},
      setBadgeCount: async () => {},
    };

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
      [HOST_BRIDGE_GLOBAL_KEY]: fakeHostBridge,
    });
    vi.stubGlobal("WebSocket", MockWebSocket);
    resetHostBridgeForTesting();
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

      // 1) Long background pause (10s) on a healthy live socket:
      //    sends ONLY a silent ping — NO HTTP resync and NO syncing indicator.
      visibilityState = "hidden";
      docEvents.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(10_000);
      visibilityState = "visible";
      docEvents.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);

      const pingFrame1 = firstSocket.sent.find((frame) => frame.includes('"method":"ping"'));
      expect(pingFrame1).toBeTruthy();
      expect(listTasks).not.toHaveBeenCalled();
      expect(useVaelStore.getState().syncing).toBe(false);

      // Healthy pong with matching per-socket lastDeliveredSeq -> stays completely quiet.
      const ping1 = JSON.parse(pingFrame1 as string) as { id: number };
      firstSocket.events.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({
            jsonrpc: "2.0",
            id: ping1.id,
            result: { ok: true, serverTime: Date.now(), lastDeliveredSeq: 42 },
          }),
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(listTasks).not.toHaveBeenCalled();
      expect(getTask).not.toHaveBeenCalled();
      expect(useVaelStore.getState().syncing).toBe(false);

      // 2) Recent WS activity (< 5s): returning from background doesn't even send a ping.
      const sentBeforeRecent = firstSocket.sent.length;
      visibilityState = "hidden";
      docEvents.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(2_000);
      visibilityState = "visible";
      docEvents.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
      expect(firstSocket.sent.length).toBe(sentBeforeRecent);

      // 3) Host resume (e.g. Electron powerMonitor resume while window stays visible):
      //    probes immediately; if pong reveals a seq gap (lastDeliveredSeq > client lastSeq), resyncs.
      hostLifecycle.emit?.({ type: "resume" });
      await vi.advanceTimersByTimeAsync(0);
      const pingFrame2 = firstSocket.sent.at(-1);
      expect(pingFrame2).toContain('"method":"ping"');
      const ping2 = JSON.parse(pingFrame2 as string) as { id: number };
      firstSocket.events.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({
            jsonrpc: "2.0",
            id: ping2.id,
            result: { ok: true, serverTime: Date.now(), lastDeliveredSeq: 45 },
          }),
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(listTasks).toHaveBeenCalledTimes(1);
      expect(getTask).toHaveBeenCalledWith(
        t.id,
        expect.objectContaining({ includeRunIndex: true }),
      );

      listTasks.mockClear();
      getTask.mockClear();

      // 4) Zombie half-open socket: after idle pause, no pong arrives within 2.2s ->
      //    force-closes dead socket and opens a fresh socket.
      //    With coalesced delta sync:
      //    - `up_to_date` hello triggers ZERO listTasks/getTask HTTP requests while reconciling
      //      in-memory pendingPermissions!
      //    - `delta` hello folds changed tasks + surgical selectedTask runs with ZERO listTasks!
      //    - `full_resync` hello falls back to full listTasks + getTask!
      visibilityState = "hidden";
      docEvents.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(10_000);
      visibilityState = "visible";
      docEvents.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(0);
      expect(listTasks).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(2_200);
      expect(firstSocket.closed).toBe(true);
      expect(createdSockets).toHaveLength(2);

      const secondSocket = createdSockets[1];
      if (!secondSocket) throw new Error("Expected reconnect WebSocket");
      secondSocket.events.dispatchEvent(new Event("open"));
      await vi.advanceTimersByTimeAsync(0);
      // Must NOT fire unconditional listTasks before hello responds
      expect(listTasks).not.toHaveBeenCalled();

      const helloReq = JSON.parse(secondSocket.sent[0] as string) as {
        id: number;
        method: string;
        params: { syncStrategy?: string; selectedTaskId?: string };
      };
      expect(helloReq.method).toBe("hello");
      expect(helloReq.params.syncStrategy).toBe("delta");
      expect(helloReq.params.selectedTaskId).toBe(t.id);

      // 4a) up_to_date with a transient pending permission -> 0 HTTP requests, permission reconciled
      secondSocket.events.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({
            jsonrpc: "2.0",
            id: helloReq.id,
            result: {
              protocolVersion: CLIENT_PROTOCOL_VERSION,
              syncEpoch: "ep_1",
              syncMode: "up_to_date",
              latestSeq: 42,
              replayedCount: 0,
              resyncRequired: false,
              pendingPermissions: [
                {
                  requestId: "perm_1",
                  taskId: t.id,
                  runId: "run_1",
                  nodeId: "node_local",
                  toolTitle: "Run tests",
                  options: [],
                  createdAt: 100,
                },
              ],
            },
          }),
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(listTasks).not.toHaveBeenCalled();
      expect(getTask).not.toHaveBeenCalled();
      expect(useVaelStore.getState().syncing).toBe(false);
      expect(
        useVaelStore.getState().tasks.find((item) => item.id === t.id)?.pendingPermissions,
      ).toHaveLength(1);

      // 5) Offline / online transitions update connection state cleanly and close zombie sockets.
      winEvents.dispatchEvent(new Event("offline"));
      expect(useVaelStore.getState().connection).toBe("offline");
      expect(secondSocket.closed).toBe(true);

      // 6) Manual reconnectNow() immediately replaces the socket and supports full_resync fallback.
      useVaelStore.getState().reconnectNow();
      await vi.advanceTimersByTimeAsync(0);
      expect(createdSockets.length).toBeGreaterThanOrEqual(3);
      const thirdSocket = createdSockets[2];
      if (!thirdSocket) throw new Error("Expected third WebSocket");
      thirdSocket.events.dispatchEvent(new Event("open"));
      thirdSocket.events.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              protocolVersion: CLIENT_PROTOCOL_VERSION,
              syncEpoch: "ep_2",
              syncMode: "full_resync",
              latestSeq: 99,
              replayedCount: 0,
              resyncRequired: true,
              pendingPermissions: [],
            },
          }),
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(listTasks).toHaveBeenCalledTimes(1);
      expect(useVaelStore.getState().syncEpoch).toBe("ep_2");
    } finally {
      cleanup();
      resetHostBridgeForTesting();
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      useVaelStore.setState(original, true);
    }
  });
});
