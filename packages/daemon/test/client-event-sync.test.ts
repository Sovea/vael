import type { VaelEvent } from "@vael/shared";
import { describe, expect, it } from "vitest";
import type { WebSocket } from "ws";
import { ClientEventSync, MAX_HELLO_REPLAY_EVENTS } from "../src/client-event-sync.js";

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("waitUntil timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("ClientEventSync (gap-free hello replay)", () => {
  class FakeSocket {
    readonly OPEN = 1;
    readyState = 1;
    readonly frames: Array<{ method?: string; params?: VaelEvent }> = [];
    send(frame: string): void {
      this.frames.push(JSON.parse(frame) as { method?: string; params?: VaelEvent });
    }
    seqs(): number[] {
      return this.frames.map((f) => f.params?.seq ?? -1);
    }
  }

  function makeEvent(seq: number): VaelEvent {
    return {
      seq,
      taskId: null,
      runId: null,
      nodeId: null,
      type: "test.event",
      payload: {},
      createdAt: seq,
    };
  }

  function makeSource(log: VaelEvent[]) {
    return {
      getLatestEventSeq: () => log[log.length - 1]?.seq ?? 0,
      listEvents: (opts: { sinceSeq: number; limit: number }) =>
        log.filter((e) => e.seq > opts.sinceSeq).slice(0, opts.limit),
    };
  }

  it("holds live events until hello, replays the gap in order, then flushes without duplicates", () => {
    const log = Array.from({ length: 1_500 }, (_, i) => makeEvent(i + 1));
    const sync = new ClientEventSync(makeSource(log), { helloGraceMs: 60_000 });
    const ws = new FakeSocket();
    sync.register(ws as unknown as WebSocket);

    // Live events arrive before the client says hello: they must be held back
    const live1 = makeEvent(1_501);
    const live2 = makeEvent(1_502);
    log.push(live1, live2);
    sync.deliver(ws as unknown as WebSocket, live1);
    sync.deliver(ws as unknown as WebSocket, live2);
    expect(ws.frames).toHaveLength(0);

    const res = sync.handleHello(ws as unknown as WebSocket, { lastSeq: 100 });
    expect(res.resyncRequired).toBe(false);
    expect(res.latestSeq).toBe(1_502);
    const seqs = ws.seqs();
    expect(seqs[0]).toBe(101);
    expect(seqs[seqs.length - 1]).toBe(1_502);
    expect(new Set(seqs).size).toBe(seqs.length);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(seqs).toHaveLength(1_402);

    // After hello, live events flow straight through
    sync.deliver(ws as unknown as WebSocket, makeEvent(1_503));
    expect(ws.seqs().at(-1)).toBe(1_503);
  });

  it("asks clients that are too far behind to resync instead of truncating the replay", () => {
    const log = Array.from({ length: MAX_HELLO_REPLAY_EVENTS + 10 }, (_, i) => makeEvent(i + 1));
    const sync = new ClientEventSync(makeSource(log), { helloGraceMs: 60_000 });
    const ws = new FakeSocket();
    sync.register(ws as unknown as WebSocket);
    const res = sync.handleHello(ws as unknown as WebSocket, { lastSeq: 1 });
    expect(res.resyncRequired).toBe(true);
    expect(res.latestSeq).toBe(MAX_HELLO_REPLAY_EVENTS + 10);
    expect(ws.frames).toHaveLength(0);
  });

  it("joins the live stream without replay on first connect", () => {
    const log = Array.from({ length: 50 }, (_, i) => makeEvent(i + 1));
    const sync = new ClientEventSync(makeSource(log), { helloGraceMs: 60_000 });
    const ws = new FakeSocket();
    sync.register(ws as unknown as WebSocket);
    const res = sync.handleHello(ws as unknown as WebSocket, { lastSeq: 0, replay: false });
    expect(res).toMatchObject({ latestSeq: 50, replayedCount: 0, resyncRequired: false });
    expect(ws.frames).toHaveLength(0);
  });

  it("falls back to live delivery for legacy clients that never send hello", async () => {
    const sync = new ClientEventSync(makeSource([]), { helloGraceMs: 20 });
    const ws = new FakeSocket();
    sync.register(ws as unknown as WebSocket);
    sync.deliver(ws as unknown as WebSocket, makeEvent(1));
    expect(ws.frames).toHaveLength(0);
    await waitUntil(() => ws.frames.length === 1, 1_000);
    sync.deliver(ws as unknown as WebSocket, makeEvent(2));
    expect(ws.seqs()).toEqual([1, 2]);
    sync.unregister(ws as unknown as WebSocket);
  });

  it("scopes detail events to subscribed tasks while summary events reach every client", () => {
    const detail = (seq: number, taskId: string): VaelEvent => ({
      ...makeEvent(seq),
      taskId,
      runId: `run_${taskId}`,
      type: "run.tool_result",
    });
    const summary = (seq: number, taskId: string): VaelEvent => ({
      ...makeEvent(seq),
      taskId,
      type: "run.completed",
    });
    const log = [detail(1, "a"), detail(2, "b"), summary(3, "b")];
    const sync = new ClientEventSync(makeSource(log), { helloGraceMs: 60_000 });
    const scoped = new FakeSocket();
    const legacy = new FakeSocket();
    sync.register(scoped as unknown as WebSocket);
    sync.register(legacy as unknown as WebSocket);

    // Buffered before hello: filtered at flush time by the scope hello installs.
    const live = detail(4, "b");
    log.push(live);
    sync.deliver(scoped as unknown as WebSocket, live);

    const res = sync.handleHello(scoped as unknown as WebSocket, { lastSeq: 0, taskIds: ["a"] });
    expect(res.protocolVersion).toBe(2);
    expect(res.latestSeq).toBe(4);
    expect(scoped.seqs()).toEqual([1, 3]);
    sync.handleHello(legacy as unknown as WebSocket, { lastSeq: 0 });
    expect(legacy.seqs()).toEqual([1, 2, 3, 4]);

    sync.deliver(scoped as unknown as WebSocket, detail(5, "b"));
    sync.deliver(scoped as unknown as WebSocket, summary(6, "b"));
    sync.subscribe(scoped as unknown as WebSocket, ["b"]);
    sync.deliver(scoped as unknown as WebSocket, detail(7, "b"));
    sync.deliver(scoped as unknown as WebSocket, detail(8, "a"));
    expect(scoped.seqs()).toEqual([1, 3, 6, 7]);
    expect(sync.wantsTaskDetail(scoped as unknown as WebSocket, "b")).toBe(true);
    expect(sync.wantsTaskDetail(scoped as unknown as WebSocket, "a")).toBe(false);
    expect(sync.wantsTaskDetail(legacy as unknown as WebSocket, "a")).toBe(true);

    sync.subscribe(scoped as unknown as WebSocket, null);
    sync.deliver(scoped as unknown as WebSocket, detail(9, "a"));
    expect(scoped.seqs().at(-1)).toBe(9);
  });

  it("tracks per-socket lastDeliveredSeq without bumping on filtered-out detail events", () => {
    const detail = (seq: number, taskId: string): VaelEvent => ({
      ...makeEvent(seq),
      taskId,
      runId: `run_${taskId}`,
      type: "run.delta",
    });
    const summary = (seq: number, taskId: string): VaelEvent => ({
      ...makeEvent(seq),
      taskId,
      type: "run.completed",
    });
    const log = [summary(1, "a"), detail(2, "a")];
    const sync = new ClientEventSync(makeSource(log), { helloGraceMs: 60_000 });
    const scoped = new FakeSocket();
    sync.register(scoped as unknown as WebSocket);

    sync.handleHello(scoped as unknown as WebSocket, { lastSeq: 0, taskIds: ["a"] });
    expect(sync.getLastDeliveredSeq(scoped as unknown as WebSocket)).toBe(2);

    // Background detail events for another task are filtered out and must NOT advance lastDeliveredSeq.
    sync.deliver(scoped as unknown as WebSocket, detail(3, "b"));
    sync.deliver(scoped as unknown as WebSocket, detail(4, "b"));
    expect(sync.getLastDeliveredSeq(scoped as unknown as WebSocket)).toBe(2);

    // An in-scope detail event and any summary event DO advance lastDeliveredSeq.
    sync.deliver(scoped as unknown as WebSocket, detail(5, "a"));
    expect(sync.getLastDeliveredSeq(scoped as unknown as WebSocket)).toBe(5);
    sync.deliver(scoped as unknown as WebSocket, summary(6, "b"));
    expect(sync.getLastDeliveredSeq(scoped as unknown as WebSocket)).toBe(6);
  });
});
