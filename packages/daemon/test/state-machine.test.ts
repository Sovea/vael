import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import { RunStatusSchema, TaskStatusSchema, VaelError } from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import {
  assertRunTransition,
  canTransitionRun,
  canTransitionTask,
  RUN_TRANSITIONS,
  TASK_TRANSITIONS,
  TERMINAL_RUN_STATUSES,
} from "../src/run-lifecycle.js";

describe("run / task state machine tables", () => {
  it("covers every declared status", () => {
    expect(Object.keys(RUN_TRANSITIONS).sort()).toEqual([...RunStatusSchema.options].sort());
    expect(Object.keys(TASK_TRANSITIONS).sort()).toEqual([...TaskStatusSchema.options].sort());
  });

  it("makes terminal run statuses final and restricts closed tasks to explicit reopen", () => {
    for (const from of TERMINAL_RUN_STATUSES) {
      for (const to of RunStatusSchema.options) {
        expect(canTransitionRun(from, to)).toBe(false);
      }
    }
    for (const from of ["completed", "killed"] as const) {
      for (const to of TaskStatusSchema.options) {
        expect(canTransitionTask(from, to)).toBe(to === "active");
      }
    }
  });

  it("allows the lifecycle edges the control plane relies on", () => {
    expect(canTransitionRun("starting", "running")).toBe(true);
    expect(canTransitionRun("running", "running")).toBe(true);
    expect(canTransitionRun("running", "waiting_decision")).toBe(true);
    expect(canTransitionRun("waiting_decision", "completed")).toBe(true);
    expect(canTransitionRun("waiting_children", "completed")).toBe(true);
    expect(canTransitionRun("waiting_decision", "running")).toBe(false);
    expect(canTransitionRun("queued", "completed")).toBe(false);
    expect(canTransitionTask("needs_decision", "active")).toBe(true);
    expect(canTransitionTask("failed", "active")).toBe(true);
  });

  it("throws a typed INVALID_TRANSITION error", () => {
    try {
      assertRunTransition("run_x", "completed", "cancelled");
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(VaelError);
      expect((err as VaelError).code).toBe("INVALID_TRANSITION");
      expect((err as VaelError).httpStatus).toBe(409);
    }
  });
});

describe("state machine enforcement in the control plane", () => {
  let tmpRoot: string;
  let cp: VaelControlPlane;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-sm-"));
    const dataDir = path.join(tmpRoot, "vael-data");
    const localNode = new LocalInProcessNode({
      dataDir,
      mockAdapter: new MockProviderAdapter(),
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
    });
    cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    await cp.start();
  });

  afterEach(async () => {
    await cp.stopAsync();
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("refuses to reopen a closed task and rolls back the whole mutation", async () => {
    const task = await cp.createTask({ title: "Closed is final", defaultAgentId: "mock" });
    const run = await cp.startRun(task.id, {
      agentId: "mock",
      prompt: "work",
      cwdScope: ".",
      providerOptions: {},
    });
    await cp.waitForRun(run.id);
    await cp.closeTask(task.id, { mode: "killed", deleteBranches: false });
    const eventsBefore = cp.listEvents({ taskId: task.id, limit: 500 }).length;

    expect(() =>
      cp.requestDecision(task.id, run.id, {
        title: "Too late",
        contextMd: "",
        options: [],
        allowFreeform: true,
      }),
    ).toThrow(/cannot transition from 'killed' to 'needs_decision'/);

    expect(cp.getTask(task.id).status).toBe("killed");
    expect(cp.listDecisions(task.id)).toHaveLength(0);
    expect(cp.listEvents({ taskId: task.id, limit: 500 })).toHaveLength(eventsBefore);
  });
});
