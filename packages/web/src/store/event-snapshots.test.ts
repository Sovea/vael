import type { PendingPermissionRequest, RunRecord, TaskDetail, VaelEvent } from "@vael/shared";
import { describe, expect, it, vi } from "vitest";
import { vaelApi } from "../api/client.js";
import {
  appendEventBounded,
  appendOptimisticRun,
  appendOptimisticTask,
  applyClientSyncDelta,
  applyEventSnapshot,
  applyRunUpdate,
  buildOptimisticTaskId,
  preserveOptimisticRuns,
  reconcileOptimisticRun,
  reconcileOptimisticTask,
  removeOptimisticRun,
  removeOptimisticTask,
  removeTaskElicitation,
  removeTaskPermission,
  replaceRun,
  upsertTaskElicitation,
  upsertTaskPermission,
} from "./event-snapshots.js";
import { useVaelStore } from "./vael-store.js";

function run(id: string, patch: Partial<RunRecord> = {}): RunRecord {
  return { id, taskId: "tsk_1", status: "running", transcript: null, ...patch } as RunRecord;
}

function task(patch: Partial<TaskDetail> = {}): TaskDetail {
  return {
    id: "tsk_1",
    title: "Task",
    status: "in_progress",
    updatedAt: 1,
    mounts: [],
    portLeases: [],
    runs: [],
    decisions: [],
    pendingPermissions: [],
    pendingElicitations: [],
    artifacts: [],
    rewinds: [],
    totalRuns: 0,
    ...patch,
  } as TaskDetail;
}

function event(type: string, snapshot?: VaelEvent["snapshot"], seq = 1): VaelEvent {
  return {
    seq,
    taskId: "tsk_1",
    runId: snapshot?.run?.id ?? null,
    nodeId: null,
    type,
    payload: {},
    createdAt: seq,
    ...(snapshot ? { snapshot } : {}),
  };
}

describe("applyEventSnapshot", () => {
  it("merges task summaries into loaded details without dropping detail-only state", () => {
    const transcript = { assistantText: "kept" } as RunRecord["transcript"];
    const detailed = task({
      runs: [run("run_a", { status: "completed", transcript }), run("run_b")],
      decisions: [{ id: "dec_1" } as TaskDetail["decisions"][number]],
      totalRuns: 2,
    });
    const summary = task({ title: "Renamed", updatedAt: 5, runs: [run("run_b")], totalRuns: 3 });

    const res = applyEventSnapshot(
      [detailed],
      { tsk_1: true },
      event("task.updated", { task: summary }),
    );
    expect(res.complete).toBe(true);
    const merged = res.tasks[0];
    expect(merged?.title).toBe("Renamed");
    expect(merged?.updatedAt).toBe(5);
    expect(merged?.runs.map((r) => r.id)).toEqual(["run_a", "run_b"]);
    expect(merged?.decisions).toHaveLength(1);
    expect(merged?.totalRuns).toBe(3);
    expect(merged?.hasMoreRuns).toBe(true);
  });

  it("updates known runs in place, keeping their transcript, and inserts new tasks", () => {
    const transcript = { assistantText: "old" } as RunRecord["transcript"];
    const tasks = [task({ runs: [run("run_a", { transcript })] })];
    const res = applyEventSnapshot(
      tasks,
      { tsk_1: true },
      event("run.completed", { run: run("run_a", { status: "completed" }) }),
    );
    expect(res.complete).toBe(true);
    expect(res.tasks[0]?.runs[0]?.status).toBe("completed");
    expect(res.tasks[0]?.runs[0]?.transcript).toBe(transcript);

    const created = applyEventSnapshot(
      tasks,
      {},
      event("task.created", { task: task({ id: "tsk_2", title: "New" }) }),
    );
    expect(created.tasks.map((t) => t.id)).toEqual(["tsk_2", "tsk_1"]);
  });

  it("asks for a refetch for unknown runs, uncovered events and events without snapshots", () => {
    const tasks = [task({ runs: [run("run_a")] })];
    const newRun = applyEventSnapshot(
      tasks,
      { tsk_1: true },
      event("run.started", { run: run("run_new") }),
    );
    expect(newRun.complete).toBe(false);
    expect(newRun.tasks).toBe(tasks);

    const mount = applyEventSnapshot(
      tasks,
      { tsk_1: true },
      event("task.repo.mounted", { task: task({ title: "x" }) }),
    );
    expect(mount.complete).toBe(false);
    expect(mount.tasks[0]?.title).toBe("x");

    const replayed = applyEventSnapshot(tasks, { tsk_1: true }, event("run.completed"));
    expect(replayed).toEqual({ tasks, complete: false });
  });

  it("applies task.queue.updated snapshots cleanly without dropping loaded runs", () => {
    const detailed = task({
      runs: [run("run_a", { status: "running" })],
      queuedMessages: [],
      queuePausedReason: null,
      totalRuns: 1,
    });
    const queuedItem = {
      id: "qmsg_1",
      taskId: "tsk_1",
      position: 1,
      prompt: "Follow-up task",
      attachments: [],
      profileId: null,
      agentId: "codex",
      model: "gpt-5.4",
      cwdScope: ".",
      permissionMode: "auto_edits" as const,
      readOnly: false,
      providerOptions: {},
      nodeId: null,
      createdAt: 10,
      updatedAt: 10,
    };
    const summary = task({
      runs: [run("run_a", { status: "running" })],
      queuedMessages: [queuedItem],
      queuePausedReason: "run_failed",
      totalRuns: 1,
    });

    const res = applyEventSnapshot(
      [detailed],
      { tsk_1: true },
      event("task.queue.updated", { task: summary }),
    );
    expect(res.complete).toBe(true);
    expect(res.tasks[0]?.queuedMessages).toEqual([queuedItem]);
    expect(res.tasks[0]?.queuePausedReason).toBe("run_failed");
    expect(res.tasks[0]?.runs.map((r) => r.id)).toEqual(["run_a"]);
  });
});

describe("replaceRun / appendEventBounded", () => {
  it("supports optimistic run append, preservation across refresh, reconciliation, and rollback", () => {
    const initial = [task({ runs: [run("run_1", { status: "completed" })], totalRuns: 1 })];
    const opt = run("opt_abc", { status: "queued", prompt: "Hello", createdAt: 10 });

    const appended = appendOptimisticRun(initial, opt);
    expect(appended[0]?.runs.map((r) => r.id)).toEqual(["run_1", "opt_abc"]);
    expect(appended[0]?.totalRuns).toBe(2);

    // Concurrent server refresh that does not yet know about the new run keeps the optimistic turn.
    const preserved = preserveOptimisticRuns(appended[0]?.runs, [
      run("run_1", { status: "completed" }),
    ]);
    expect(preserved.map((r) => r.id)).toEqual(["run_1", "opt_abc"]);

    // Confirming replaces the placeholder in place with the real server run.
    const real = run("run_2", { status: "starting", prompt: "Hello", createdAt: 11 });
    const reconciled = reconcileOptimisticRun(appended, "tsk_1", "opt_abc", real);
    expect(reconciled[0]?.runs.map((r) => r.id)).toEqual(["run_1", "run_2"]);

    // Deduplicates cleanly if real run already arrived before confirmOptimisticRun ran.
    const dupState = [task({ runs: [run("run_1"), opt, real], totalRuns: 2 })];
    const deduped = reconcileOptimisticRun(dupState, "tsk_1", "opt_abc", real);
    expect(deduped[0]?.runs.map((r) => r.id)).toEqual(["run_1", "run_2"]);

    // Rollback removes the placeholder cleanly on error.
    const rolledBack = removeOptimisticRun(appended, "tsk_1", "opt_abc");
    expect(rolledBack[0]?.runs.map((r) => r.id)).toEqual(["run_1"]);
    expect(rolledBack[0]?.totalRuns).toBe(1);
  });

  it("reconciles optimistic turn in-place when WS run.started arrives before startRun HTTP response", () => {
    const baseRun = run("run_1", { status: "completed", prompt: "First", createdAt: 1000 });
    const initial = [
      task({
        runs: [baseRun],
        runIndex: [
          {
            id: "run_1",
            parentRunId: null,
            retriedFromRunId: null,
            steeredFromRunId: null,
            profileId: null,
            alias: "lead",
            role: "lead",
            triggerKind: "user",
            agentId: "mock",
            model: "mock-v1",
            cwdScope: ".",
            status: "completed",
            promptPreview: "First",
            replyPreview: "",
            hasDecision: false,
            createdAt: 1000,
          },
        ],
        totalRuns: 1,
      }),
    ];
    const opt = run("opt_send_1", { status: "queued", prompt: "Ship it", createdAt: 2000 });
    const withOpt = appendOptimisticRun(initial, opt);

    const real = run("run_2", { status: "starting", prompt: "Ship it", createdAt: 2005 });
    const wsEvent: VaelEvent = {
      ...event("run.started", {
        task: task({ runs: [real], totalRuns: 2, updatedAt: 2005 }),
        run: real,
      }),
      runId: "run_2",
      payload: { runId: "run_2", clientRequestId: "opt_send_1" },
    };

    const applied = applyEventSnapshot(withOpt, { tsk_1: true }, wsEvent);
    expect(applied.complete).toBe(true);
    expect(applied.tasks[0]?.runs.map((r) => r.id)).toEqual(["run_1", "run_2"]);
    expect(applied.tasks[0]?.runIndex?.map((e) => e.id)).toEqual(["run_1", "run_2"]);

    // Subsequent HTTP response calling confirmOptimisticRun stays idempotent with zero duplicates.
    const confirmed = reconcileOptimisticRun(applied.tasks, "tsk_1", "opt_send_1", real);
    expect(confirmed[0]?.runs.map((r) => r.id)).toEqual(["run_1", "run_2"]);
  });

  it("deduplicates optimistic turns 1-to-1 when a server task refresh overtakes POST /runs", () => {
    const oldRepeat = run("run_1", {
      status: "completed",
      triggerKind: "user",
      prompt: "continue",
      createdAt: 1000,
    });
    const opt1 = run("opt_1", {
      status: "queued",
      triggerKind: "user",
      prompt: "continue",
      createdAt: 5000,
    });
    const opt2 = run("opt_2", {
      status: "queued",
      triggerKind: "user",
      prompt: "continue",
      createdAt: 5010,
    });

    // Stale refresh with only the earlier identical prompt MUST NOT drop opt1 or opt2.
    const staleRefresh = preserveOptimisticRuns([oldRepeat, opt1, opt2], [oldRepeat]);
    expect(staleRefresh.map((r) => r.id)).toEqual(["run_1", "opt_1", "opt_2"]);

    // Refresh that includes one newly created matching server run consumes only one optimistic turn.
    const newReal = run("run_2", {
      status: "starting",
      triggerKind: "user",
      prompt: "continue",
      createdAt: 5005,
    });
    const oneArrived = preserveOptimisticRuns([oldRepeat, opt1, opt2], [oldRepeat, newReal]);
    expect(oneArrived.map((r) => r.id)).toEqual(["run_1", "run_2", "opt_2"]);

    // Single optimistic turn matched by the newly arrived real run leaves zero duplicates.
    const singleDeduped = preserveOptimisticRuns([oldRepeat, opt1], [oldRepeat, newReal]);
    expect(singleDeduped.map((r) => r.id)).toEqual(["run_1", "run_2"]);
  });

  it("replaces a listed run and leaves unknown runs alone", () => {
    const tasks = [task({ runs: [run("run_a")] })];
    const next = replaceRun(tasks, run("run_a", { status: "completed" }));
    expect(next[0]?.runs[0]?.status).toBe("completed");
    expect(replaceRun(tasks, run("run_zzz"))).toBe(tasks);
  });

  it("bounds the log globally and per task, and never stores snapshots", () => {
    const limits = { maxEvents: 5, maxEventsPerTask: 3 };
    let events: VaelEvent[] = [];
    for (let seq = 1; seq <= 4; seq += 1) {
      events = appendEventBounded(
        events,
        { ...event("x", undefined, seq), taskId: "busy" },
        limits,
      );
    }
    events = appendEventBounded(
      events,
      { ...event("y", { task: task() }, 5), taskId: "quiet" },
      limits,
    );
    expect(events.map((e) => e.seq)).toEqual([2, 3, 4, 5]);
    expect(events.at(-1)?.snapshot).toBeUndefined();

    for (let seq = 6; seq <= 8; seq += 1) {
      events = appendEventBounded(events, { ...event("z", undefined, seq), taskId: null }, limits);
    }
    expect(events.map((e) => e.seq)).toEqual([4, 5, 6, 7, 8]);
  });
});

it.each([0, 250])(
  "reloads a cached background task when selected %i ms after a new run",
  async (delay) => {
    const original = useVaelStore.getState();
    const first = task({ status: "active", reviews: [] });
    const second = task({ id: "tsk_2", status: "active", reviews: [] });
    const added = run("new");
    const summary = { ...first, updatedAt: 2, totalRuns: 1, runs: [added] };
    const getTask = vi.spyOn(vaelApi, "getTask").mockImplementation(async (id) => ({
      task: id === first.id ? summary : second,
    }));
    vi.spyOn(vaelApi, "listTasks").mockResolvedValue({ tasks: [summary, second] });
    vi.spyOn(vaelApi, "getRunLiveSnapshot").mockResolvedValue({
      snapshot: { runId: added.id, live: true, streamSeq: 0, transcript: null },
    });
    useVaelStore.setState({
      tasks: [first, second],
      selectedTaskId: second.id,
      loadedTaskDetails: { tsk_1: true, tsk_2: true },
      loadedTaskEvents: { tsk_1: true, tsk_2: true },
    });
    const events = new EventTarget();
    class MockSocket {
      static OPEN = 1;
      readyState = 1;
      addEventListener = events.addEventListener.bind(events);
      send() {}
      close() {}
    }
    vi.stubGlobal("window", { location: new URL("http://localhost/"), navigator: {} });
    vi.stubGlobal("WebSocket", MockSocket);
    vi.useFakeTimers();
    const close = useVaelStore.getState().connectWebSocket();
    try {
      await vi.advanceTimersByTimeAsync(0);
      events.dispatchEvent(new Event("open"));
      const queued = { ...added, status: "queued" as const };
      const params = event("run.started", { task: { ...summary, runs: [queued] }, run: queued });
      events.dispatchEvent(
        new MessageEvent("message", {
          data: JSON.stringify({ jsonrpc: "2.0", method: "vael.event", params }),
        }),
      );
      // Switch before or after the debounced list refresh.
      await vi.advanceTimersByTimeAsync(delay);
      expect(getTask).not.toHaveBeenCalledWith(first.id, expect.anything());
      useVaelStore.getState().selectTask(first.id);
      await vi.advanceTimersByTimeAsync(0);
      expect(getTask).toHaveBeenCalledWith(
        first.id,
        expect.objectContaining({ includeRunIndex: true }),
      );
      const reloaded = useVaelStore.getState().tasks.find((t) => t.id === first.id);
      expect(reloaded?.runs.map((r) => r.id)).toContain(added.id);
      expect(useVaelStore.getState().loadedTaskDetails[first.id]).toBe(true);
    } finally {
      close();
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      useVaelStore.setState(original, true);
    }
  },
);

describe("atomic SWR task hydration", () => {
  it("hydrates detail and tail events atomically, deduplicates in-flight calls, and avoids spurious per-run event fetches", async () => {
    const original = useVaelStore.getState();
    const summaryStub = task({
      id: "tsk_hist",
      status: "completed",
      runs: [run("run_2", { status: "completed", transcript: null, summary: "short summary" })],
      totalRuns: 2,
      hasMoreRuns: true,
    });
    const fullDetail = task({
      id: "tsk_hist",
      status: "completed",
      runs: [
        run("run_1", {
          status: "completed",
          createdAt: 1,
          transcript: { assistantText: "first" } as RunRecord["transcript"],
        }),
        run("run_2", {
          status: "completed",
          createdAt: 2,
          transcript: { assistantText: "second full" } as RunRecord["transcript"],
        }),
      ],
      totalRuns: 2,
      hasMoreRuns: false,
    });
    const tailEvent = { ...event("task.repo.mounted", undefined, 42), taskId: "tsk_hist" };

    const getTask = vi.spyOn(vaelApi, "getTask").mockResolvedValue({ task: fullDetail });
    const listEvents = vi.spyOn(vaelApi, "listEvents").mockResolvedValue({ events: [tailEvent] });

    useVaelStore.setState({
      tasks: [summaryStub],
      selectedTaskId: null,
      loadedTaskDetails: {},
      loadedTaskEvents: {},
      events: [],
    });

    const snapshots: Array<{ detailLoaded: boolean; eventsLoaded: boolean; runCount: number }> = [];
    const unsubscribe = useVaelStore.subscribe((s) => {
      const current = s.tasks.find((t) => t.id === "tsk_hist");
      snapshots.push({
        detailLoaded: Boolean(s.loadedTaskDetails.tsk_hist),
        eventsLoaded: Boolean(s.loadedTaskEvents.tsk_hist),
        runCount: current?.runs.length ?? 0,
      });
    });

    try {
      await Promise.all([
        useVaelStore.getState().hydrateTask("tsk_hist"),
        useVaelStore.getState().hydrateTask("tsk_hist"),
      ]);

      expect(getTask).toHaveBeenCalledTimes(1);
      // Only the tail events query should fire; never a spurious per-run loadRunEvents on the summary stub.
      expect(listEvents).toHaveBeenCalledTimes(1);
      expect(listEvents).toHaveBeenCalledWith(0, "tsk_hist", 500, {
        tail: true,
        signal: expect.any(AbortSignal),
      });

      // Both detail and events land in one single atomic store update.
      expect(snapshots).toEqual([{ detailLoaded: true, eventsLoaded: true, runCount: 2 }]);
    } finally {
      unsubscribe();
      vi.restoreAllMocks();
      useVaelStore.setState(original, true);
    }
  });

  it("preserves cached full details as stale (SWR) across refreshTasks instead of downgrading to a 1-run summary", async () => {
    const original = useVaelStore.getState();
    const cachedFull = task({
      id: "tsk_bg",
      title: "Original title",
      updatedAt: 10,
      runs: [
        run("run_1", {
          status: "completed",
          createdAt: 1,
          transcript: { assistantText: "first" } as RunRecord["transcript"],
        }),
        run("run_2", {
          status: "completed",
          createdAt: 2,
          transcript: { assistantText: "second" } as RunRecord["transcript"],
        }),
      ],
      totalRuns: 2,
      hasMoreRuns: false,
    });
    const activeTask = task({ id: "tsk_active", status: "active", updatedAt: 20 });
    const bgSummary = task({
      id: "tsk_bg",
      title: "Updated title",
      updatedAt: 30,
      runs: [run("run_3", { status: "completed", transcript: null })],
      totalRuns: 3,
      hasMoreRuns: true,
    });

    vi.spyOn(vaelApi, "listTasks").mockResolvedValue({ tasks: [activeTask, bgSummary] });
    vi.spyOn(vaelApi, "getTask").mockResolvedValue({ task: activeTask });

    useVaelStore.setState({
      tasks: [activeTask, cachedFull],
      selectedTaskId: activeTask.id,
      loadedTaskDetails: { tsk_active: true, tsk_bg: true },
      loadedTaskEvents: { tsk_active: true, tsk_bg: true },
    });

    try {
      await useVaelStore.getState().refreshTasks();
      const state = useVaelStore.getState();
      const bg = state.tasks.find((t) => t.id === "tsk_bg");
      expect(state.loadedTaskDetails.tsk_bg).toBe("stale");
      expect(bg?.title).toBe("Updated title");
      expect(bg?.runs.map((r) => r.id)).toEqual(["run_1", "run_2"]);
      expect(bg?.totalRuns).toBe(3);
    } finally {
      vi.restoreAllMocks();
      useVaelStore.setState(original, true);
    }
  });

  it("forwards targetRunId to getTask when a deep-linked run is outside the loaded window", async () => {
    const original = useVaelStore.getState();
    const partial = task({
      id: "tsk_deep",
      runs: [
        run("run_20", {
          status: "completed",
          transcript: { assistantText: "latest" } as RunRecord["transcript"],
        }),
      ],
      totalRuns: 20,
      hasMoreRuns: true,
    });
    const expanded = task({
      id: "tsk_deep",
      runs: [
        run("run_5", {
          status: "completed",
          createdAt: 5,
          transcript: { assistantText: "target" } as RunRecord["transcript"],
        }),
        run("run_20", {
          status: "completed",
          createdAt: 20,
          transcript: { assistantText: "latest" } as RunRecord["transcript"],
        }),
      ],
      totalRuns: 20,
      hasMoreRuns: true,
    });
    const getTask = vi.spyOn(vaelApi, "getTask").mockResolvedValue({ task: expanded });

    useVaelStore.setState({
      tasks: [partial],
      selectedTaskId: "tsk_deep",
      loadedTaskDetails: { tsk_deep: true },
      loadedTaskEvents: { tsk_deep: true },
    });

    try {
      await useVaelStore.getState().hydrateTask("tsk_deep", { targetRunId: "run_5" });
      expect(getTask).toHaveBeenCalledWith(
        "tsk_deep",
        expect.objectContaining({ targetRunId: "run_5", includeRunIndex: true }),
      );
      const updated = useVaelStore.getState().tasks.find((t) => t.id === "tsk_deep");
      expect(updated?.runs.map((r) => r.id)).toEqual(["run_5", "run_20"]);
    } finally {
      vi.restoreAllMocks();
      useVaelStore.setState(original, true);
    }
  });
});

describe("optimistic task launch and reconciliation", () => {
  it("reconciles an optimistic task in-place when WS task.created overtakes POST /api/tasks", () => {
    const clientRequestId = "req_ws_first";
    const optTaskId = buildOptimisticTaskId(clientRequestId);
    const optTask = task({
      id: optTaskId,
      title: "Ship mobile fix",
      status: "active",
      runs: [run(`opt_${clientRequestId}`, { taskId: optTaskId, status: "queued" })],
      totalRuns: 1,
    });

    const realRun = run("run_real_1", { taskId: "tsk_real_1", status: "queued" });
    const realTask = task({
      id: "tsk_real_1",
      title: "Ship mobile fix",
      status: "active",
      runs: [realRun],
      totalRuns: 1,
    });

    const createdEvent: VaelEvent = {
      seq: 10,
      taskId: "tsk_real_1",
      runId: null,
      nodeId: "node_remote",
      type: "task.created",
      payload: { taskId: "tsk_real_1", clientRequestId },
      createdAt: 10,
      snapshot: { task: realTask },
    };

    const withOpt = appendOptimisticTask([], optTask);
    const applied = applyEventSnapshot(withOpt, { [optTaskId]: true }, createdEvent);

    expect(applied.reconciledTask).toEqual({ optimisticId: optTaskId, realId: "tsk_real_1" });
    expect(applied.tasks).toHaveLength(1);
    expect(applied.tasks[0]?.id).toBe("tsk_real_1");
    expect(applied.tasks[0]?.runs.map((r) => [r.id, r.status])).toEqual([["run_real_1", "queued"]]);

    // When the slower HTTP POST /api/tasks response later arrives, reconciling again must
    // not duplicate the task or downgrade a run that already advanced to `running`.
    const runningTasks = applied.tasks.map((t) =>
      t.id === "tsk_real_1" ? { ...t, runs: [{ ...realRun, status: "running" as const }] } : t,
    );
    const afterHttp = reconcileOptimisticTask(runningTasks, optTaskId, realTask);
    expect(afterHttp).toHaveLength(1);
    expect(afterHttp[0]?.id).toBe("tsk_real_1");
    expect(afterHttp[0]?.runs[0]?.status).toBe("running");
  });

  it("removes the optimistic task and returns to draft mode when creation fails", () => {
    const original = useVaelStore.getState();
    const optTaskId = buildOptimisticTaskId("req_fail");
    const optTask = task({
      id: optTaskId,
      status: "active",
      runs: [run("opt_req_fail", { taskId: optTaskId, status: "queued" })],
      totalRuns: 1,
    });

    try {
      useVaelStore.setState({ tasks: [], selectedTaskId: null, draftMode: true });
      useVaelStore.getState().startOptimisticTask(optTask);
      expect(useVaelStore.getState().selectedTaskId).toBe(optTaskId);
      expect(useVaelStore.getState().draftMode).toBe(false);
      expect(useVaelStore.getState().tasks.map((t) => t.id)).toEqual([optTaskId]);

      useVaelStore.getState().cancelOptimisticTask(optTaskId);
      expect(useVaelStore.getState().selectedTaskId).toBeNull();
      expect(useVaelStore.getState().draftMode).toBe(true);
      expect(removeOptimisticTask(useVaelStore.getState().tasks, optTaskId)).toEqual([]);
    } finally {
      useVaelStore.setState(original, true);
    }
  });

  it("advances live run statuses monotonically via applyRunUpdate without regressing settled runs", () => {
    const queued = task({
      status: "active",
      runs: [run("run_1", { status: "queued" })],
    });
    const started = applyRunUpdate([queued], run("run_1", { status: "starting" }));
    expect(started[0]?.runs[0]?.status).toBe("starting");

    const running = applyRunUpdate(
      started,
      run("run_1", { status: "running", providerSessionId: "sess_1" }),
    );
    expect(running[0]?.runs[0]?.status).toBe("running");
    expect(running[0]?.runs[0]?.providerSessionId).toBe("sess_1");

    // Out-of-order stale `starting` update must never regress `running`.
    const stale = applyRunUpdate(running, run("run_1", { status: "starting" }));
    expect(stale[0]?.runs[0]?.status).toBe("running");
  });

  it("keeps embedded task pendingPermissions synchronized across upsert and remove", () => {
    const perm: PendingPermissionRequest = {
      requestId: "perm_1",
      taskId: "tsk_1",
      runId: "run_1",
      nodeId: "node_local",
      toolTitle: "Run command",
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
      createdAt: 100,
    };
    const initial = [
      task({ id: "tsk_1", status: "active" }),
      task({ id: "tsk_2", status: "active" }),
    ];
    const afterUpsert = upsertTaskPermission(initial, perm);
    expect(afterUpsert[0]?.pendingPermissions).toEqual([perm]);
    expect(afterUpsert[1]?.pendingPermissions).toEqual([]);

    const afterRemove = removeTaskPermission(afterUpsert, "perm_1", "tsk_1");
    expect(afterRemove[0]?.pendingPermissions).toEqual([]);
  });

  it("propagates live run permissionMode updates via applyRunUpdate and run.permission_mode_updated snapshots", () => {
    const initial = [
      task({
        id: "tsk_1",
        status: "active",
        runs: [run("run_1", { status: "running", permissionMode: "ask" })],
      }),
    ];

    const updated = applyRunUpdate(
      initial,
      run("run_1", { status: "running", permissionMode: "full_auto" }),
    );
    expect(updated[0]?.runs[0]?.permissionMode).toBe("full_auto");

    const fromEvent = applyEventSnapshot(
      initial,
      { tsk_1: true },
      event("run.permission_mode_updated", {
        run: run("run_1", { status: "running", permissionMode: "auto_edits" }),
      }),
    );
    expect(fromEvent.complete).toBe(true);
    expect(fromEvent.tasks[0]?.runs[0]?.permissionMode).toBe("auto_edits");
  });

  it("folds coalesced protocol v3 delta without dropping cached historical runs and reconciles pendingPermissions", () => {
    const oldRun = run("run_1", {
      status: "completed",
      createdAt: 1,
      prompt: "old prompt",
      transcript: { assistantText: "old transcript" } as RunRecord["transcript"],
    });
    const activeRun = run("run_2", {
      status: "running",
      createdAt: 2,
      prompt: "second prompt",
      transcript: null,
    });
    const selected = task({
      id: "tsk_1",
      title: "Selected",
      status: "active",
      runs: [oldRun, activeRun],
      totalRuns: 2,
    });
    const bgTask = task({ id: "tsk_2", title: "Background", status: "active" });
    const deletedTask = task({ id: "tsk_3", title: "To delete", status: "active" });

    // No-op delta with matching permissions preserves exact reference equality.
    const noop = applyClientSyncDelta({
      tasks: [selected, bgTask, deletedTask],
      loadedTaskDetails: { tsk_1: true, tsk_2: true },
      selectedTaskId: "tsk_1",
      pendingPermissions: [],
    });
    expect(noop.tasks).toEqual([selected, bgTask, deletedTask]);
    expect(noop.needSelectedDetailRefresh).toBe(false);

    // Surgical delta: run_2 settles with transcript, tsk_2 title changes, tsk_3 deleted, permission added.
    const settledRun2 = run("run_2", {
      status: "completed",
      createdAt: 2,
      prompt: "second prompt",
      transcript: { assistantText: "done!" } as RunRecord["transcript"],
    });
    const perm: PendingPermissionRequest = {
      requestId: "perm_delta",
      taskId: "tsk_2",
      runId: "run_bg",
      nodeId: "node_local",
      toolTitle: "Approve",
      options: [],
      createdAt: 50,
    };

    const applied = applyClientSyncDelta({
      tasks: [selected, bgTask, deletedTask],
      loadedTaskDetails: { tsk_1: true, tsk_2: true, tsk_3: true },
      selectedTaskId: "tsk_1",
      pendingPermissions: [perm],
      delta: {
        changedTasks: [
          task({ id: "tsk_2", title: "Background Updated", status: "active", updatedAt: 99 }),
        ],
        deletedTaskIds: ["tsk_3"],
        selectedTask: {
          taskId: "tsk_1",
          taskSummary: task({ id: "tsk_1", title: "Selected", status: "active", totalRuns: 2 }),
          updatedRuns: [settledRun2],
          detailInvalidated: false,
        },
        staleDomains: {},
      },
    });

    expect(applied.deletedTaskIds).toEqual(["tsk_3"]);
    expect(applied.selectedTaskDeleted).toBe(false);
    expect(applied.needSelectedDetailRefresh).toBe(false);
    expect(applied.tasks.map((t) => t.id)).toEqual(["tsk_1", "tsk_2"]);

    const updatedSelected = applied.tasks.find((t) => t.id === "tsk_1");
    expect(updatedSelected?.runs.map((r) => r.id)).toEqual(["run_1", "run_2"]);
    expect(updatedSelected?.runs[0]?.transcript?.assistantText).toBe("old transcript");
    expect(updatedSelected?.runs[1]?.status).toBe("completed");
    expect(updatedSelected?.runs[1]?.transcript?.assistantText).toBe("done!");

    const updatedBg = applied.tasks.find((t) => t.id === "tsk_2");
    expect(updatedBg?.title).toBe("Background Updated");
    expect(updatedBg?.pendingPermissions).toEqual([perm]);
    expect(applied.loadedTaskDetails.tsk_2).toBe("stale");
    expect(applied.loadedTaskDetails.tsk_3).toBeUndefined();
  });

  it("keeps embedded task pendingElicitations synchronized across upsert, remove, and delta sync", () => {
    const elicit = {
      requestId: "elc_1",
      taskId: "tsk_1",
      runId: "run_1",
      nodeId: "node_local",
      mode: "form" as const,
      title: "Select target",
      message: "Pick a target",
      fields: [],
      createdAt: 1000,
    };
    const initial = [task({ id: "tsk_1" }), task({ id: "tsk_2" })];
    const afterUpsert = upsertTaskElicitation(initial, elicit);
    expect(afterUpsert[0]?.pendingElicitations).toEqual([elicit]);
    expect(afterUpsert[1]?.pendingElicitations).toEqual([]);

    const afterRemove = removeTaskElicitation(afterUpsert, "elc_1", "tsk_1");
    expect(afterRemove[0]?.pendingElicitations).toEqual([]);

    const applied = applyClientSyncDelta({
      tasks: afterRemove,
      loadedTaskDetails: { tsk_1: true },
      selectedTaskId: "tsk_1",
      pendingPermissions: [],
      pendingElicitations: [elicit],
    });
    expect(applied.tasks[0]?.pendingElicitations).toEqual([elicit]);
  });
});
