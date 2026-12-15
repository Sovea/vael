import { PROTOCOL_VERSION, type VaelEvent } from "@vael/shared";
import type { WebSocket } from "ws";

/** Above this many missed events a reconnecting client must fully resync instead of replaying. */
export const MAX_HELLO_REPLAY_EVENTS = 2_000;
/** Live events buffered per client while it is still syncing; beyond this it must resync. */
const MAX_BUFFERED_LIVE_EVENTS = 5_000;
/** Legacy clients that never send `hello` start receiving live events after this grace period. */
const DEFAULT_HELLO_GRACE_MS = 3_000;
const REPLAY_PAGE_SIZE = 1_000;

export interface HelloParams {
  /** Highest event seq the client has applied (0 when it has none). */
  lastSeq?: number;
  /** Set to false to skip replay and just join the live stream (e.g. on first connect). */
  replay?: boolean;
}

export interface HelloResult {
  protocolVersion: typeof PROTOCOL_VERSION;
  replayedCount: number;
  /** Seq the client is now caught up to. Every later event arrives live, in order. */
  latestSeq: number;
  /** True when the gap was too large to replay: the client must refetch its state. */
  resyncRequired: boolean;
}

interface ClientSyncState {
  synced: boolean;
  buffer: VaelEvent[];
  overflowed: boolean;
  graceTimer: ReturnType<typeof setTimeout> | null;
}

export interface ClientEventSyncSource {
  getLatestEventSeq(): number;
  listEvents(opts: { sinceSeq: number; limit: number }): VaelEvent[];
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
      synced: false,
      buffer: [],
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

  /** Delivers a committed event to one client, buffering it while the client is still syncing. */
  deliver(ws: WebSocket, event: VaelEvent, frame?: string): void {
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
    send(ws, frame ?? eventFrame(event));
  }

  handleHello(ws: WebSocket, params: HelloParams): HelloResult {
    const state = this.states.get(ws);
    const latestSeq = this.source.getLatestEventSeq();
    const lastSeq =
      typeof params.lastSeq === "number" && Number.isFinite(params.lastSeq)
        ? Math.max(0, Math.floor(params.lastSeq))
        : 0;

    let cursor = lastSeq;
    let replayedCount = 0;
    let resyncRequired = false;

    if (params.replay === false) {
      cursor = Math.max(lastSeq, latestSeq);
    } else if (state?.overflowed || latestSeq - lastSeq > MAX_HELLO_REPLAY_EVENTS) {
      resyncRequired = true;
      cursor = Math.max(lastSeq, latestSeq);
    } else {
      while (cursor < latestSeq) {
        const page = this.source.listEvents({ sinceSeq: cursor, limit: REPLAY_PAGE_SIZE });
        if (page.length === 0) break;
        for (const ev of page) {
          send(ws, eventFrame(ev));
          cursor = ev.seq;
          replayedCount += 1;
        }
      }
    }

    if (state) {
      cursor = this.flushBuffered(ws, state, cursor);
    }

    return { protocolVersion: PROTOCOL_VERSION, replayedCount, latestSeq: cursor, resyncRequired };
  }

  /** Sends buffered live events newer than `cursor` in seq order and marks the client synced. */
  private flushBuffered(ws: WebSocket, state: ClientSyncState, cursor: number): number {
    if (state.graceTimer) {
      clearTimeout(state.graceTimer);
      state.graceTimer = null;
    }
    let next = cursor;
    const buffered = state.buffer.sort((a, b) => a.seq - b.seq);
    state.buffer = [];
    state.overflowed = false;
    state.synced = true;
    for (const ev of buffered) {
      if (ev.seq <= next) continue;
      send(ws, eventFrame(ev));
      next = ev.seq;
    }
    return next;
  }
}

function send(ws: WebSocket, frame: string): void {
  if (ws.readyState === ws.OPEN) {
    ws.send(frame);
  }
}
