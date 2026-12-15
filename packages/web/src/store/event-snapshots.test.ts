import type { RunRecord, TaskDetail, VaelEvent } from "@vael/shared";
import { describe, expect, it } from "vitest";
import { appendEventBounded, applyEventSnapshot, replaceRun } from "./event-snapshots.js";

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
});

describe("replaceRun / appendEventBounded", () => {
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
