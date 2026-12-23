import type {
  CounselAnswerRecord,
  CounselPosition,
  CounselRecord,
  RunRecord,
  TaskDetail,
} from "@vael/shared";
import { isSideRunTrigger } from "@vael/shared";

export type AdviserState = "working" | "answered" | "failed" | "stopped";

type RunsById = ReadonlyMap<string, RunRecord>;

/** State of one adviser. Its run updates live, ahead of the counsel record. */
export function adviserState(answer: CounselAnswerRecord, runsById: RunsById): AdviserState {
  if (answer.answer !== null) return "answered";
  const status = runsById.get(answer.runId)?.status ?? answer.status;
  if (status === "failed") return "failed";
  if (status === "cancelled") return "stopped";
  return "working";
}

export interface CounselProgress {
  answered: number;
  working: number;
}

export function counselProgress(counsel: CounselRecord, runsById: RunsById): CounselProgress {
  const states = counsel.answers.map((a) => adviserState(a, runsById));
  return {
    answered: states.filter((s) => s === "answered").length,
    working: states.filter((s) => s === "working").length,
  };
}

/** Answers are in and wait for the user to have the Lead weigh them or to dismiss them. */
export function counselNeedsDecision(counsel: CounselRecord, runsById: RunsById): boolean {
  if (counsel.outcome !== "pending") return false;
  const { answered, working } = counselProgress(counsel, runsById);
  return answered > 0 && working === 0;
}

/**
 * The Lead run counsel can be sought on: the latest one, once it has answered, unless counsel on
 * it is already open. Mirrors the daemon's rule.
 */
export function counselTargetRunId(
  task: Pick<TaskDetail, "status" | "runs" | "counsels">,
): string | null {
  if (task.status === "completed" || task.status === "killed") return null;
  const latest = task.runs.findLast((r) => !r.parentRunId && !isSideRunTrigger(r.triggerKind));
  if (latest?.status !== "completed") return null;
  const open = (task.counsels ?? []).some(
    (c) => c.targetRunId === latest.id && c.outcome !== "dismissed",
  );
  return open ? null : latest.id;
}

export const COUNSEL_POSITION_LABELS: Record<CounselPosition, string> = {
  kept: "Kept its answer",
  revised: "Revised its answer",
  changed: "Changed its answer",
  unknown: "Weighed the answers",
};

/** "Claude", "Claude and Gemini". */
export function joinNames(names: readonly string[]): string {
  if (names.length < 2) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}
