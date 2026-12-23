import type { CounselAnswerRecord, CounselRecord, RunRecord } from "@vael/shared";
import { describe, expect, it } from "vitest";
import {
  adviserState,
  counselNeedsDecision,
  counselProgress,
  counselTargetRunId,
  joinNames,
} from "./counsel.js";

function answer(patch: Partial<CounselAnswerRecord>): CounselAnswerRecord {
  return {
    id: "cna_1",
    runId: "run_a",
    agentId: "claude-acp",
    model: "opus",
    family: "anthropic",
    status: "running",
    errorMessage: null,
    answer: null,
    completedAt: null,
    ...patch,
  };
}

function counsel(patch: Partial<CounselRecord>): CounselRecord {
  return {
    id: "cns_1",
    taskId: "tsk_1",
    targetRunId: "run_lead",
    question: "Table or log?",
    outcome: "pending",
    outcomeAt: null,
    weighedRunId: null,
    weighedRunStatus: null,
    position: null,
    conclusion: null,
    createdAt: 1,
    answers: [],
    ...patch,
  };
}

const run = (patch: Partial<RunRecord>) =>
  ({
    id: "run_lead",
    parentRunId: null,
    triggerKind: "user",
    status: "completed",
    ...patch,
  }) as RunRecord;

describe("counsel state", () => {
  it("follows the live run until the answer is recorded", () => {
    const runs = new Map([["run_a", run({ id: "run_a", status: "failed" })]]);
    expect(adviserState(answer({}), new Map())).toBe("working");
    expect(adviserState(answer({}), runs)).toBe("failed");
    expect(adviserState(answer({ status: "cancelled" }), new Map())).toBe("stopped");
    // Completed, but the record with its answer has not been fetched yet
    expect(adviserState(answer({ status: "completed" }), new Map())).toBe("working");
    expect(adviserState(answer({ answer: "Table" }), runs)).toBe("answered");
  });

  it("waits for the user only when no adviser is working and one answered", () => {
    const done = answer({ id: "cna_2", runId: "run_b", status: "completed", answer: "Table" });
    const half = counsel({ answers: [done, answer({})] });
    expect(counselProgress(half, new Map())).toEqual({ answered: 1, working: 1 });
    expect(counselNeedsDecision(half, new Map())).toBe(false);
    const partial = counsel({ answers: [done, answer({ status: "failed" })] });
    expect(counselNeedsDecision(partial, new Map())).toBe(true);
    expect(counselNeedsDecision({ ...partial, outcome: "dismissed" }, new Map())).toBe(false);
    expect(
      counselNeedsDecision(counsel({ answers: [answer({ status: "failed" })] }), new Map()),
    ).toBe(false);
  });

  it("offers counsel on the latest Lead answer only, once per answer", () => {
    const review = run({ id: "run_rev", parentRunId: "run_lead", triggerKind: "review" });
    const base = { status: "active" as const, runs: [run({}), review], counsels: [] };
    expect(counselTargetRunId(base)).toBe("run_lead");
    expect(counselTargetRunId({ ...base, status: "completed" })).toBeNull();
    expect(counselTargetRunId({ ...base, runs: [run({ status: "running" })] })).toBeNull();
    expect(counselTargetRunId({ ...base, counsels: [counsel({})] })).toBeNull();
    expect(counselTargetRunId({ ...base, counsels: [counsel({ outcome: "dismissed" })] })).toBe(
      "run_lead",
    );
  });

  it("joins names for buttons", () => {
    expect(joinNames(["Claude"])).toBe("Claude");
    expect(joinNames(["Claude", "Gemini"])).toBe("Claude and Gemini");
  });
});
