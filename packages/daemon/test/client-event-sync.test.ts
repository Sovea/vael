import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CLIENT_PROTOCOL_VERSION, type VaelEvent } from "@vael/shared";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { ClientEventSync, MAX_HELLO_REPLAY_EVENTS } from "../src/client-event-sync.js";
import { VaelControlPlane } from "../src/control-plane.js";
import { VaelServer } from "../src/server.js";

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
    expect(res.protocolVersion).toBe(CLIENT_PROTOCOL_VERSION);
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

  it("uses actual remaining row count so pruned seq gaps never trigger false resyncRequired", () => {
    // Only 2 events remain in SQLite, but autoincrement seq jumped by > MAX_HELLO_REPLAY_EVENTS.
    const log = [makeEvent(10), makeEvent(10 + MAX_HELLO_REPLAY_EVENTS + 500)];
    const source = {
      ...makeSource(log),
      countEventsSince: (sinceSeq: number) => log.filter((e) => e.seq > sinceSeq).length,
    };
    const sync = new ClientEventSync(source, { helloGraceMs: 60_000 });
    const ws = new FakeSocket();
    sync.register(ws as unknown as WebSocket);

    const res = sync.handleHello(ws as unknown as WebSocket, { lastSeq: 10 });
    expect(res.resyncRequired).toBe(false);
    expect(res.replayedCount).toBe(1);
    expect(ws.seqs()).toEqual([10 + MAX_HELLO_REPLAY_EVENTS + 500]);
  });

  it("holds live events and transient stream frames until delta hello response completes, then flushes in scope", async () => {
    const sync = new ClientEventSync(
      {
        getLatestEventSeq: () => 10,
        listEvents: () => [],
        getSyncEpoch: () => "ep_test",
        buildSyncDelta: async () => ({
          mode: "up_to_date",
          latestSeq: 10,
          syncEpoch: "ep_test",
          pendingPermissions: [],
        }),
      },
      { helloGraceMs: 60_000 },
    );
    const ws = new FakeSocket();
    sync.register(ws as unknown as WebSocket);

    // Buffered before hello completes
    sync.deliver(ws as unknown as WebSocket, {
      ...makeEvent(11),
      taskId: "a",
      type: "task.updated",
    });
    sync.deliverTransient(
      ws as unknown as WebSocket,
      JSON.stringify({
        jsonrpc: "2.0",
        method: "vael.runStream",
        params: { taskId: "a", runId: "r1" },
      }),
      "a",
    );
    sync.deliverTransient(
      ws as unknown as WebSocket,
      JSON.stringify({
        jsonrpc: "2.0",
        method: "vael.runStream",
        params: { taskId: "b", runId: "r2" },
      }),
      "b",
    );

    const { result, complete } = await sync.handleDeltaHello(ws as unknown as WebSocket, {
      lastSeq: 10,
      syncStrategy: "delta",
      syncEpoch: "ep_test",
      taskIds: ["a"],
    });
    // Nothing flushed yet so caller can transmit the hello delta response first.
    expect(result.syncMode).toBe("up_to_date");
    expect(ws.frames).toHaveLength(0);

    complete();
    // Only in-scope event + in-scope transient frame are flushed.
    expect(ws.frames).toHaveLength(2);
    expect(ws.frames[0]?.method).toBe("vael.event");
    expect(ws.frames[1]?.method).toBe("vael.runStream");
    expect((ws.frames[1]?.params as { taskId?: string })?.taskId).toBe("a");
  });
});

describe("Protocol v3 coalesced delta sync & incremental live stream (daemon integration)", () => {
  async function rpc(
    ws: WebSocket,
    id: number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return await new Promise((resolve, reject) => {
      const onMessage = (raw: WebSocket.RawData) => {
        const msg = JSON.parse(raw.toString("utf8")) as {
          id?: number;
          result?: Record<string, unknown>;
          error?: { message?: string };
        };
        if (msg.id !== id) return;
        ws.off("message", onMessage);
        if (msg.error) reject(new Error(msg.error.message ?? "RPC error"));
        else resolve(msg.result ?? {});
      };
      ws.on("message", onMessage);
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  it("returns up_to_date with permissions, surgical delta on changes, and full_resync on epoch rotation", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-delta-sync-"));
    const cp = new VaelControlPlane({
      dataDir: tmpRoot,
      enableMockAgent: true,
      outboxPollIntervalMs: 60_000,
    });
    const server = new VaelServer(cp, { host: "127.0.0.1", port: 0, webDistDir: null });

    try {
      const bound = await server.start();
      const taskA = await cp.createTask({ title: "Task A", specMd: "spec a" });
      const taskB = await cp.createTask({ title: "Task B", specMd: "spec b" });

      const ws1 = new WebSocket(bound.wsUrl);
      await new Promise<void>((resolve, reject) => {
        ws1.once("open", () => resolve());
        ws1.once("error", reject);
      });

      const firstHello = await rpc(ws1, 1, "hello", {
        lastSeq: 0,
        replay: false,
        syncStrategy: "delta",
        taskIds: [taskA.id],
      });
      const initialSeq = firstHello.latestSeq as number;
      const syncEpoch = firstHello.syncEpoch as string;
      expect(firstHello.protocolVersion).toBe(CLIENT_PROTOCOL_VERSION);
      expect(firstHello.syncMode).toBe("up_to_date");
      expect(syncEpoch).toMatch(/^ep_/);
      ws1.close();

      // 1) Reconnect with zero DB changes -> up_to_date fast path, includes pendingPermissions.
      const ws2 = new WebSocket(bound.wsUrl);
      await new Promise<void>((resolve, reject) => {
        ws2.once("open", () => resolve());
        ws2.once("error", reject);
      });
      const idleHello = await rpc(ws2, 1, "hello", {
        lastSeq: initialSeq,
        replay: true,
        syncStrategy: "delta",
        syncEpoch,
        taskIds: [taskA.id],
        selectedTaskId: taskA.id,
      });
      expect(idleHello.syncMode).toBe("up_to_date");
      expect(idleHello.resyncRequired).toBe(false);
      expect(idleHello.pendingPermissions).toEqual([]);
      expect(idleHello.delta).toBeUndefined();
      ws2.close();

      // 2) Mutate only Task A (rename) and delete Task B while disconnected -> surgical delta.
      cp.updateTask(taskA.id, { title: "Task A Updated" });
      await cp.deleteTask(taskB.id, { deleteBranches: false, force: true });

      const ws3 = new WebSocket(bound.wsUrl);
      await new Promise<void>((resolve, reject) => {
        ws3.once("open", () => resolve());
        ws3.once("error", reject);
      });
      const deltaHello = await rpc(ws3, 1, "hello", {
        lastSeq: initialSeq,
        replay: true,
        syncStrategy: "delta",
        syncEpoch,
        taskIds: [taskA.id],
        selectedTaskId: taskA.id,
      });
      expect(deltaHello.syncMode).toBe("delta");
      expect(deltaHello.resyncRequired).toBe(false);
      const delta = deltaHello.delta as {
        changedTasks: Array<{ id: string; title: string }>;
        deletedTaskIds: string[];
        selectedTask?: {
          taskId: string;
          taskSummary?: { title: string };
          detailInvalidated: boolean;
        };
        staleDomains: { repos?: boolean };
      };
      expect(delta.changedTasks.map((t) => t.id)).toEqual([taskA.id]);
      expect(delta.changedTasks[0]?.title).toBe("Task A Updated");
      expect(delta.deletedTaskIds).toEqual([taskB.id]);
      expect(delta.selectedTask?.taskId).toBe(taskA.id);
      expect(delta.selectedTask?.detailInvalidated).toBe(false);
      expect(delta.staleDomains.repos).toBe(true);
      const seqAfterDelta = deltaHello.latestSeq as number;
      ws3.close();

      // 3) Rotate syncEpoch (simulating DB replacement / bundle import) -> forces full_resync.
      const newEpoch = cp.rotateSyncEpoch();
      expect(newEpoch).not.toBe(syncEpoch);

      const ws4 = new WebSocket(bound.wsUrl);
      await new Promise<void>((resolve, reject) => {
        ws4.once("open", () => resolve());
        ws4.once("error", reject);
      });
      const epochMismatchHello = await rpc(ws4, 1, "hello", {
        lastSeq: seqAfterDelta,
        replay: true,
        syncStrategy: "delta",
        syncEpoch,
        taskIds: [taskA.id],
      });
      expect(epochMismatchHello.syncMode).toBe("full_resync");
      expect(epochMismatchHello.resyncRequired).toBe(true);
      expect(epochMismatchHello.syncEpoch).toBe(newEpoch);
      ws4.close();
    } finally {
      await server.stop();
      await rm(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
