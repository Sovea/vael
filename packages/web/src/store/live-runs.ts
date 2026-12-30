import {
  type RunLiveSnapshot,
  type RunStreamMessage,
  type RunTranscript,
  TranscriptAccumulator,
} from "@vael/shared";

interface LiveRunEntry {
  taskId: string;
  /** Null until the snapshot arrived; stream messages are buffered meanwhile. */
  acc: TranscriptAccumulator | null;
  streamSeq: number;
  buffered: RunStreamMessage[];
  /** Bumped on every (re)load so a stale snapshot response is ignored. */
  generation: number;
}

export interface LiveRunTrackerOptions {
  fetchSnapshot: (runId: string, options?: { sinceStreamSeq?: number }) => Promise<RunLiveSnapshot>;
  /** Receives changed live transcripts; `null` removes a run's live transcript. */
  publish: (updates: Record<string, RunTranscript | null>) => void;
  /** Batches publications; defaults to one per animation frame. */
  schedule?: (flush: () => void) => void;
}

const MAX_BUFFERED_MESSAGES = 2000;

function defaultSchedule(flush: () => void): void {
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(() => flush());
  } else {
    setTimeout(flush, 16);
  }
}

/**
 * Client-side projection of live run transcripts: a `/api/runs/:id/live` snapshot plus the
 * `vael.runStream` messages after it (by `streamSeq`). Stream messages that arrive while the
 * snapshot is in flight are buffered and replayed on top of it.
 */
export class LiveRunTracker {
  private readonly entries = new Map<string, LiveRunEntry>();
  /** Runs to publish; a value overrides the tracked transcript (`null` removes it). */
  private readonly dirty = new Map<string, RunTranscript | null | undefined>();
  private flushScheduled = false;
  private readonly schedule: (flush: () => void) => void;

  constructor(private readonly options: LiveRunTrackerOptions) {
    this.schedule = options.schedule ?? defaultSchedule;
  }

  isTracking(runId: string): boolean {
    return this.entries.has(runId);
  }

  /** Returns `runId -> lastAppliedStreamSeq` for every tracked run whose initial snapshot loaded. */
  getTrackedCursors(): Record<string, number> {
    const cursors: Record<string, number> = {};
    for (const [runId, entry] of this.entries) {
      if (entry.acc && entry.streamSeq > 0) {
        cursors[runId] = entry.streamSeq;
      }
    }
    return cursors;
  }

  /**
   * Applies a snapshot or incremental ops payload delivered out-of-band (e.g. inside a protocol v3
   * `hello` delta response) without triggering an extra HTTP round-trip.
   */
  applySnapshot(snapshot: RunLiveSnapshot): void {
    const entry = this.entries.get(snapshot.runId);
    if (!snapshot.live) {
      this.entries.delete(snapshot.runId);
      this.markDirty(snapshot.runId, snapshot.transcript);
      return;
    }
    if (!entry) return;
    if (snapshot.incremental && entry.acc) {
      if (snapshot.streamSeq <= entry.streamSeq) return;
      entry.streamSeq = snapshot.streamSeq;
      const ops = snapshot.ops ?? [];
      for (const op of ops) entry.acc.applyStreamOp(op);
      if (ops.length > 0) {
        this.markDirty(snapshot.runId);
      }
      return;
    }
    entry.acc = TranscriptAccumulator.fromTranscript(snapshot.transcript);
    entry.streamSeq = snapshot.streamSeq;
    const buffered = entry.buffered;
    entry.buffered = [];
    for (const message of buffered) this.apply(entry, message);
    this.markDirty(snapshot.runId);
  }

  /**
   * Starts (or with `force`, restarts) tracking a live run. When `incremental` is true and the
   * run already has a loaded accumulator, requests only missed ops after `entry.streamSeq` and
   * keeps the live accumulator intact with zero flicker.
   */
  async load(
    taskId: string,
    runId: string,
    options?: { force?: boolean; incremental?: boolean },
  ): Promise<void> {
    const existing = this.entries.get(runId);
    if (existing && !options?.force) return;

    const canResumeIncrementally = Boolean(
      options?.incremental && existing?.acc && existing.streamSeq > 0,
    );
    const generation = (existing?.generation ?? 0) + 1;

    if (canResumeIncrementally && existing) {
      const sinceStreamSeq = existing.streamSeq;
      existing.generation = generation;
      let snapshot: RunLiveSnapshot;
      try {
        snapshot = await this.options.fetchSnapshot(runId, { sinceStreamSeq });
      } catch {
        return;
      }
      const current = this.entries.get(runId);
      if (!current || current !== existing || current.generation !== generation) return;
      this.applySnapshot(snapshot);
      return;
    }

    const entry: LiveRunEntry = {
      taskId,
      acc: null,
      streamSeq: 0,
      buffered: [],
      generation,
    };
    this.entries.set(runId, entry);
    let snapshot: RunLiveSnapshot;
    try {
      snapshot = await this.options.fetchSnapshot(runId);
    } catch {
      if (this.entries.get(runId) === entry) this.entries.delete(runId);
      return;
    }
    if (this.entries.get(runId) !== entry) return;
    if (!snapshot.live) {
      // Settled meanwhile: the run record carries the final transcript.
      this.entries.delete(runId);
      this.markDirty(runId, snapshot.transcript);
      return;
    }
    entry.acc = TranscriptAccumulator.fromTranscript(snapshot.transcript);
    entry.streamSeq = snapshot.streamSeq;
    const buffered = entry.buffered;
    entry.buffered = [];
    for (const message of buffered) this.apply(entry, message);
    this.markDirty(runId);
  }

  /** Applies a `vael.runStream` message to a tracked run; untracked runs are ignored. */
  handleStream(message: RunStreamMessage): void {
    const entry = this.entries.get(message.runId);
    if (!entry) return;
    if (!entry.acc) {
      if (entry.buffered.length < MAX_BUFFERED_MESSAGES) entry.buffered.push(message);
      return;
    }
    if (this.apply(entry, message)) this.markDirty(message.runId);
  }

  /** Re-syncs every tracked run (using incremental ops when already loaded). */
  resyncAll(options?: { incremental?: boolean }): Promise<void> {
    const incremental = options?.incremental ?? true;
    const loads: Promise<void>[] = [];
    for (const [runId, entry] of this.entries) {
      loads.push(this.load(entry.taskId, runId, { force: true, incremental }));
    }
    return Promise.all(loads).then(() => undefined);
  }

  /** Stops tracking every run of a task (its stream is no longer subscribed). */
  untrackTask(taskId: string): void {
    for (const [runId, entry] of this.entries) {
      if (entry.taskId === taskId) this.entries.delete(runId);
    }
  }

  /** Stops tracking a settled run. Its live transcript stays until `forget` (no flicker). */
  settle(runId: string): void {
    this.entries.delete(runId);
  }

  /** Drops a run's live transcript once its record carries the persisted transcript. */
  forget(runId: string): void {
    this.entries.delete(runId);
    this.markDirty(runId, null);
  }

  private apply(entry: LiveRunEntry, message: RunStreamMessage): boolean {
    if (!entry.acc || message.streamSeq <= entry.streamSeq) return false;
    entry.streamSeq = message.streamSeq;
    for (const op of message.ops) entry.acc.applyStreamOp(op);
    return true;
  }

  /** Queues a publication; without `transcript` the tracked state is rendered at flush time. */
  private markDirty(runId: string, transcript?: RunTranscript | null): void {
    this.dirty.set(runId, transcript);
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    this.schedule(() => this.flush());
  }

  private flush(): void {
    this.flushScheduled = false;
    const updates: Record<string, RunTranscript | null> = {};
    let changed = false;
    for (const [runId, override] of this.dirty) {
      if (override !== undefined) {
        updates[runId] = override;
        changed = true;
        continue;
      }
      const acc = this.entries.get(runId)?.acc;
      if (acc) {
        updates[runId] = acc.toTranscript();
        changed = true;
      }
    }
    this.dirty.clear();
    if (changed) this.options.publish(updates);
  }
}
