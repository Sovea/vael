import type { RunLiveSnapshot, RunStreamMessage, RunTranscript } from "@vael/shared";
import { TranscriptAccumulator } from "@vael/shared";
import { describe, expect, it } from "vitest";
import { LiveRunTracker } from "./live-runs.js";

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function transcriptOf(text: string): RunTranscript {
  const acc = new TranscriptAccumulator();
  acc.pushDelta("assistant", text);
  return acc.toTranscript();
}

function message(streamSeq: number, text: string, runId = "run_1"): RunStreamMessage {
  return {
    taskId: "tsk_1",
    runId,
    streamSeq,
    ops: [{ kind: "delta", channel: "assistant", text }],
  };
}

function setup() {
  const snapshots = new Map<string, ReturnType<typeof deferred<RunLiveSnapshot>>>();
  const published: Record<string, RunTranscript | null> = {};
  let pendingFlush: (() => void) | null = null;
  const tracker = new LiveRunTracker({
    fetchSnapshot: (runId) => {
      const d = deferred<RunLiveSnapshot>();
      snapshots.set(runId, d);
      return d.promise;
    },
    publish: (updates) => Object.assign(published, updates),
    schedule: (flush) => {
      pendingFlush = flush;
    },
  });
  const flush = () => {
    const fn = pendingFlush;
    pendingFlush = null;
    fn?.();
  };
  return { tracker, snapshots, published, flush };
}

describe("LiveRunTracker", () => {
  it("replays messages buffered during the snapshot fetch, skipping ones it already covers", async () => {
    const { tracker, snapshots, published, flush } = setup();
    const loading = tracker.load("tsk_1", "run_1");
    tracker.handleStream(message(10, "covered "));
    tracker.handleStream(message(12, "after"));
    snapshots.get("run_1")?.resolve({
      runId: "run_1",
      live: true,
      streamSeq: 10,
      transcript: transcriptOf("snapshot covered "),
    });
    await loading;
    flush();
    expect(published.run_1?.assistantText).toBe("snapshot covered after");

    tracker.handleStream(message(12, "dup"));
    tracker.handleStream(message(13, "!"));
    flush();
    expect(published.run_1?.assistantText).toBe("snapshot covered after!");
  });

  it("ignores streams of untracked runs and publishes final transcripts of settled ones", async () => {
    const { tracker, snapshots, published, flush } = setup();
    tracker.handleStream(message(1, "nobody listens", "run_x"));
    expect(tracker.isTracking("run_x")).toBe(false);

    const loading = tracker.load("tsk_1", "run_2");
    snapshots.get("run_2")?.resolve({
      runId: "run_2",
      live: false,
      streamSeq: 5,
      transcript: transcriptOf("final"),
    });
    await loading;
    flush();
    expect(tracker.isTracking("run_2")).toBe(false);
    expect(published.run_2?.assistantText).toBe("final");

    tracker.forget("run_2");
    flush();
    expect(published.run_2).toBeNull();
  });

  it("re-snapshots on resync and drops the stale in-flight response", async () => {
    const { tracker, snapshots, published, flush } = setup();
    const first = tracker.load("tsk_1", "run_1");
    const firstSnapshot = snapshots.get("run_1");
    tracker.resyncAll();
    const second = snapshots.get("run_1");
    expect(second).not.toBe(firstSnapshot);

    firstSnapshot?.resolve({
      runId: "run_1",
      live: true,
      streamSeq: 1,
      transcript: transcriptOf("stale"),
    });
    await first;
    second?.resolve({
      runId: "run_1",
      live: true,
      streamSeq: 7,
      transcript: transcriptOf("fresh"),
    });
    await Promise.resolve();
    await Promise.resolve();
    flush();
    expect(published.run_1?.assistantText).toBe("fresh");

    tracker.settle("run_1");
    tracker.handleStream(message(8, " ignored"));
    flush();
    expect(published.run_1?.assistantText).toBe("fresh");
  });

  it("exposes tracked cursors and applies incremental ops from hello delta or resyncAll without rebuilding", async () => {
    const fetchCalls: Array<{ runId: string; sinceStreamSeq?: number }> = [];
    const snapshots = new Map<string, ReturnType<typeof deferred<RunLiveSnapshot>>>();
    const published: Record<string, RunTranscript | null> = {};
    let pendingFlush: (() => void) | null = null;
    const tracker = new LiveRunTracker({
      fetchSnapshot: (runId, options) => {
        fetchCalls.push({ runId, sinceStreamSeq: options?.sinceStreamSeq });
        const d = deferred<RunLiveSnapshot>();
        snapshots.set(`${runId}:${fetchCalls.length}`, d);
        return d.promise;
      },
      publish: (updates) => Object.assign(published, updates),
      schedule: (flush) => {
        pendingFlush = flush;
      },
    });
    const flush = () => {
      const fn = pendingFlush;
      pendingFlush = null;
      fn?.();
    };

    const initial = tracker.load("tsk_1", "run_1");
    snapshots.get("run_1:1")?.resolve({
      runId: "run_1",
      live: true,
      streamSeq: 100,
      transcript: transcriptOf("hello"),
    });
    await initial;
    flush();
    expect(tracker.getTrackedCursors()).toEqual({ run_1: 100 });
    expect(published.run_1?.assistantText).toBe("hello");

    // Apply incremental ops delivered inside a protocol v3 hello delta (0 extra HTTP calls).
    tracker.applySnapshot({
      runId: "run_1",
      live: true,
      streamSeq: 105,
      transcript: null,
      incremental: true,
      ops: [{ kind: "delta", channel: "assistant", text: " world" }],
    });
    flush();
    expect(tracker.getTrackedCursors()).toEqual({ run_1: 105 });
    expect(published.run_1?.assistantText).toBe("hello world");
    expect(fetchCalls).toHaveLength(1);

    // resyncAll() passes sinceStreamSeq=105 and applies incremental ops cleanly.
    const resyncPromise = tracker.resyncAll({ incremental: true });
    expect(fetchCalls[1]).toEqual({ runId: "run_1", sinceStreamSeq: 105 });
    snapshots.get("run_1:2")?.resolve({
      runId: "run_1",
      live: true,
      streamSeq: 108,
      transcript: null,
      incremental: true,
      ops: [{ kind: "delta", channel: "assistant", text: "!" }],
    });
    await resyncPromise;
    flush();
    expect(tracker.getTrackedCursors()).toEqual({ run_1: 108 });
    expect(published.run_1?.assistantText).toBe("hello world!");
  });
});
