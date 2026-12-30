import {
  CLIENT_PROTOCOL_VERSION,
  type ClientSyncDelta,
  type ClientSyncMode,
  type PendingElicitationRequest,
  type PendingPermissionRequest,
  type VaelEvent,
} from "@vael/shared";
import type { WebSocket } from "ws";

/** Above this many missed events a legacy replay client must fully resync instead of replaying. */
export const MAX_HELLO_REPLAY_EVENTS = 2_000;
/** Live events buffered per client while it is still syncing; beyond this it must resync. */
const MAX_BUFFERED_LIVE_EVENTS = 5_000;
/** Transient frames (e.g. `vael.runStream`) buffered while `hello` is in flight. */
const MAX_BUFFERED_TRANSIENT_FRAMES = 500;
/** Legacy clients that never send `hello` start receiving live events after this grace period. */
const DEFAULT_HELLO_GRACE_MS = 3_000;
const REPLAY_PAGE_SIZE = 1_000;

export interface HelloParams {
  /** Highest event seq the client has applied (0 when it has none). */
  lastSeq?: number;
  /** Set to false to skip replay/delta catch-up and just join the live stream (e.g. first connect). */
  replay?: boolean;
  /**
   * Catch-up strategy requested by the client:
   * - `"delta"`: coalesced entity-level state diff + live pending permissions/elicitations
   * - `"replay"` (default): raw event replay
   */
  syncStrategy?: "delta" | "replay";
  /** Previously observed Hub sync epoch; mismatch forces `full_resync` on delta clients. */
  syncEpoch?: string | null;
  /** Detail-event scope, applied before the catch-up (see {@link ClientEventSync.subscribe}). */
  taskIds?: string[] | null;
  /** Selected task ID whose detail is already hydrated on the client (for surgical run deltas). */
  selectedTaskId?: string | null;
  /** Currently tracked live runs mapped to their last applied `streamSeq`. */
  liveRunCursors?: Record<string, number> | null;
}

export interface HelloResult {
  protocolVersion: typeof CLIENT_PROTOCOL_VERSION;
  /** Persistent DB sync epoch so clients detect DB resets/imports across reconnects. */
  syncEpoch?: string;
  replayedCount: number;
  /** Seq the client is now caught up to. Every later event arrives live, in order. */
  latestSeq: number;
  /** True when the gap was too large to replay: the client must refetch its state. */
  resyncRequired: boolean;
  /** Present for `syncStrategy: "delta"` clients. */
  syncMode?: ClientSyncMode;
  /** Present for `syncStrategy: "delta"` clients (even on `up_to_date`). */
  pendingPermissions?: PendingPermissionRequest[];
  /** Present for `syncStrategy: "delta"` clients (even on `up_to_date`). */
  pendingElicitations?: PendingElicitationRequest[];
  /** Present for `syncStrategy: "delta"` clients when entity or live-stream updates exist. */
  delta?: ClientSyncDelta;
}

/**
 * High-volume, per-run detail events. A client that subscribed to a task scope only receives
 * these for its subscribed tasks; every other (summary) event goes to all clients.
 */
const DETAIL_EVENT_TYPES = new Set(["run.tool_use", "run.tool_result", "run.delta"]);

export function isDetailEvent(event: Pick<VaelEvent, "type">): boolean {
  return DETAIL_EVENT_TYPES.has(event.type);
}

interface ClientSyncState {
  /** Tasks whose detail events the client wants; null (never subscribed) means all of them. */
  taskScope: Set<string> | null;
  synced: boolean;
  /** Highest event seq delivered (or confirmed via hello) on this specific connection. */
  lastDeliveredSeq: number;
  buffer: VaelEvent[];
  transientBuffer: Array<{ frame: string; taskId?: string | null }>;
  overflowed: boolean;
  graceTimer: ReturnType<typeof setTimeout> | null;
}

export interface ClientEventSyncSource {
  getLatestEventSeq(): number;
  listEvents(opts: { sinceSeq: number; limit: number }): VaelEvent[];
  /** Optional row count of remaining events after `sinceSeq` (avoids false resync on pruned seq gaps). */
  countEventsSince?(sinceSeq: number): number;
  /** Optional persistent DB sync epoch for detecting DB resets / bundle imports. */
  getSyncEpoch?(): string;
  /** Optional coalesced entity-level delta builder for `syncStrategy: "delta"` clients. */
  buildSyncDelta?(input: {
    lastSeq: number;
    syncEpoch?: string | null;
    selectedTaskId?: string | null;
    liveRunCursors?: Readonly<Record<string, number>> | null;
  }): Promise<{
    mode: ClientSyncMode;
    latestSeq: number;
    syncEpoch: string;
    pendingPermissions: PendingPermissionRequest[];
    pendingElicitations?: PendingElicitationRequest[];
    delta?: ClientSyncDelta;
  }>;
}

function eventFrame(event: VaelEvent): string {
  return JSON.stringify({ jsonrpc: "2.0", method: "vael.event", params: event });
}

/**
 * Gap-free, ordered event delivery for `/ws/client` connections.
 *
 * Until a client completes `hello`, live events are buffered instead of sent, so a live event can
 * never overtake the replay of older ones (the client drops anything at or below its `lastSeq`).
 * `hello` replays the missed range in pages, then flushes the buffer without duplicates. When the
 * client is too far behind, it is told to resync instead of receiving a truncated replay.
 */
export class ClientEventSync {
  private readonly states = new Map<WebSocket, ClientSyncState>();
  private readonly helloGraceMs: number;

  constructor(
    private readonly source: ClientEventSyncSource,
    options: { helloGraceMs?: number } = {},
  ) {
    this.helloGraceMs = options.helloGraceMs ?? DEFAULT_HELLO_GRACE_MS;
  }

  register(ws: WebSocket): void {
    const state: ClientSyncState = {
      taskScope: null,
      synced: false,
      lastDeliveredSeq: 0,
      buffer: [],
      transientBuffer: [],
      overflowed: false,
      graceTimer: null,
    };
    state.graceTimer = setTimeout(() => {
      state.graceTimer = null;
      if (!state.synced) this.flushBuffered(ws, state, 0);
    }, this.helloGraceMs);
    state.graceTimer.unref();
    this.states.set(ws, state);
  }

  unregister(ws: WebSocket): void {
    const state = this.states.get(ws);
    if (state?.graceTimer) clearTimeout(state.graceTimer);
    this.states.delete(ws);
  }

  /** Scopes the client's detail events (and run streams) to `taskIds`; null restores all. */
  subscribe(ws: WebSocket, taskIds: readonly string[] | null): void {
    const state = this.states.get(ws);
    if (state) state.taskScope = taskIds ? new Set(taskIds) : null;
  }

  /** Returns the highest event seq delivered or confirmed via `hello` for this connection. */
  getLastDeliveredSeq(ws: WebSocket): number {
    return this.states.get(ws)?.lastDeliveredSeq ?? 0;
  }

  /** Whether the client wants detail traffic (detail events, run streams) of a task. */
  wantsTaskDetail(ws: WebSocket, taskId: string | null | undefined): boolean {
    const scope = this.states.get(ws)?.taskScope;
    return !scope || (typeof taskId === "string" && scope.has(taskId));
  }

  private wantsEvent(ws: WebSocket, event: VaelEvent): boolean {
    return !isDetailEvent(event) || this.wantsTaskDetail(ws, event.taskId);
  }

  /** Delivers a committed event to one client, buffering it while the client is still syncing. */
  deliver(ws: WebSocket, event: VaelEvent, frame?: string): void {
    if (!this.wantsEvent(ws, event)) return;
    const state = this.states.get(ws);
    if (state && !state.synced) {
      if (state.overflowed) return;
      state.buffer.push(event);
      if (state.buffer.length > MAX_BUFFERED_LIVE_EVENTS) {
        state.overflowed = true;
        state.buffer = [];
      }
      return;
    }
    if (send(ws, frame ?? eventFrame(event)) && state) {
      state.lastDeliveredSeq = Math.max(state.lastDeliveredSeq, event.seq);
    }
  }

  /**
   * Delivers a pre-serialized transient JSON-RPC frame (e.g. `vael.runStream`,
   * `vael.permissionRequest`), buffering it while the connection's `hello` is still in flight
   * so transient frames never overtake the `hello` delta response on the wire.
   */
  deliverTransient(ws: WebSocket, frame: string, taskId?: string | null): void {
    const state = this.states.get(ws);
    if (state && !state.synced) {
      if (state.transientBuffer.length < MAX_BUFFERED_TRANSIENT_FRAMES) {
        state.transientBuffer.push({ frame, taskId });
      }
      return;
    }
    send(ws, frame);
  }

  handleHello(ws: WebSocket, params: HelloParams): HelloResult {
    const state = this.states.get(ws);
    const latestSeq = this.source.getLatestEventSeq();
    const lastSeq =
      typeof params.lastSeq === "number" && Number.isFinite(params.lastSeq)
        ? Math.max(0, Math.floor(params.lastSeq))
        : 0;

    if (params.taskIds !== undefined) {
      this.subscribe(ws, Array.isArray(params.taskIds) ? params.taskIds : null);
    }

    let cursor = lastSeq;
    let replayedCount = 0;
    let resyncRequired = false;
    const syncEpoch = this.source.getSyncEpoch?.();

    if (params.replay === false) {
      cursor = Math.max(lastSeq, latestSeq);
    } else {
      const remainingCount = this.source.countEventsSince
        ? this.source.countEventsSince(lastSeq)
        : latestSeq - lastSeq;
      if (state?.overflowed || remainingCount > MAX_HELLO_REPLAY_EVENTS) {
        resyncRequired = true;
        cursor = Math.max(lastSeq, latestSeq);
      } else {
        while (cursor < latestSeq) {
          const page = this.source.listEvents({ sinceSeq: cursor, limit: REPLAY_PAGE_SIZE });
          if (page.length === 0) break;
          for (const ev of page) {
            cursor = ev.seq;
            if (!this.wantsEvent(ws, ev)) continue;
            send(ws, eventFrame(ev));
            replayedCount += 1;
          }
        }
      }
    }

    if (state) {
      cursor = this.flushBuffered(ws, state, cursor);
      state.lastDeliveredSeq = Math.max(state.lastDeliveredSeq, cursor);
    }

    return {
      protocolVersion: CLIENT_PROTOCOL_VERSION,
      ...(syncEpoch ? { syncEpoch } : {}),
      replayedCount,
      latestSeq: cursor,
      resyncRequired,
    };
  }

  /**
   * Protocol v3 coalesced delta handshake.
   *
   * Returns `{ result, complete }` so the caller sends the `hello` JSON-RPC response containing
   * `result.delta` FIRST and invokes `complete()` immediately afterward. That guarantees buffered
   * live events newer than `result.latestSeq` never overtake the delta snapshot on the wire.
   */
  async handleDeltaHello(
    ws: WebSocket,
    params: HelloParams,
  ): Promise<{ result: HelloResult; complete: () => void }> {
    const state = this.states.get(ws);
    if (params.taskIds !== undefined) {
      this.subscribe(ws, Array.isArray(params.taskIds) ? params.taskIds : null);
    }

    if (!this.source.buildSyncDelta) {
      const fallback = this.handleHello(ws, params);
      return { result: fallback, complete: () => {} };
    }

    const lastSeq =
      typeof params.lastSeq === "number" && Number.isFinite(params.lastSeq)
        ? Math.max(0, Math.floor(params.lastSeq))
        : 0;

    // First connect (`replay: false`) skips delta computation and simply joins the live stream.
    if (params.replay === false) {
      const latestSeq = Math.max(lastSeq, this.source.getLatestEventSeq());
      const syncEpoch = this.source.getSyncEpoch?.();
      const result: HelloResult = {
        protocolVersion: CLIENT_PROTOCOL_VERSION,
        ...(syncEpoch ? { syncEpoch } : {}),
        replayedCount: 0,
        latestSeq,
        resyncRequired: false,
        syncMode: "up_to_date",
      };
      return {
        result,
        complete: () => {
          if (!state || this.states.get(ws) !== state) return;
          const next = this.flushBuffered(ws, state, latestSeq);
          state.lastDeliveredSeq = Math.max(state.lastDeliveredSeq, next);
        },
      };
    }

    const built = await this.source.buildSyncDelta({
      lastSeq,
      syncEpoch: params.syncEpoch,
      selectedTaskId: params.selectedTaskId,
      liveRunCursors: params.liveRunCursors,
    });

    const effectiveMode: ClientSyncMode = state?.overflowed ? "full_resync" : built.mode;
    const latestSeq = Math.max(lastSeq, built.latestSeq);
    const result: HelloResult = {
      protocolVersion: CLIENT_PROTOCOL_VERSION,
      syncEpoch: built.syncEpoch,
      replayedCount: 0,
      latestSeq,
      resyncRequired: effectiveMode === "full_resync",
      syncMode: effectiveMode,
      pendingPermissions: built.pendingPermissions,
      pendingElicitations: built.pendingElicitations ?? [],
      ...(effectiveMode !== "full_resync" && built.delta ? { delta: built.delta } : {}),
    };

    return {
      result,
      complete: () => {
        if (!state || this.states.get(ws) !== state) return;
        const next = this.flushBuffered(ws, state, latestSeq);
        state.lastDeliveredSeq = Math.max(state.lastDeliveredSeq, next);
      },
    };
  }

  /** Sends buffered live events newer than `cursor` in seq order and marks the client synced. */
  private flushBuffered(ws: WebSocket, state: ClientSyncState, cursor: number): number {
    if (state.graceTimer) {
      clearTimeout(state.graceTimer);
      state.graceTimer = null;
    }
    let next = cursor;
    const buffered = state.buffer.sort((a, b) => a.seq - b.seq);
    const transient = state.transientBuffer;
    state.buffer = [];
    state.transientBuffer = [];
    state.overflowed = false;
    state.synced = true;
    for (const ev of buffered) {
      if (ev.seq <= next) continue;
      next = ev.seq;
      // The scope may have narrowed (hello) since the event was buffered.
      if (!this.wantsEvent(ws, ev)) continue;
      if (send(ws, eventFrame(ev))) {
        state.lastDeliveredSeq = Math.max(state.lastDeliveredSeq, ev.seq);
      }
    }
    for (const item of transient) {
      if (item.taskId !== undefined && !this.wantsTaskDetail(ws, item.taskId)) continue;
      send(ws, item.frame);
    }
    return next;
  }
}

function send(ws: WebSocket, frame: string): boolean {
  if (ws.readyState === ws.OPEN) {
    ws.send(frame);
    return true;
  }
  return false;
}
