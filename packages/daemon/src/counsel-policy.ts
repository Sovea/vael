import { BRAND, COUNSEL_SECTIONS, type CounselAdviser, modelFamilyOf } from "@vael/shared";
import type { ReviewerCandidate } from "./review-policy.js";

/**
 * One adviser per ready model family other than the Lead's: an agent whose default model belongs
 * to the family wins over one that merely lists such a model. There is no same-family fallback,
 * because an answer with the Lead's own blind spots is not independent.
 */
export function selectAdvisers(
  candidates: readonly ReviewerCandidate[],
  leadFamily: string,
): CounselAdviser[] {
  const byFamily = new Map<string, CounselAdviser>();
  const offer = (c: ReviewerCandidate, model: string) => {
    const family = modelFamilyOf(c.agentId, model);
    if (family === leadFamily || byFamily.has(family)) return;
    byFamily.set(family, { agentId: c.agentId, agentName: c.name, model, family });
  };
  for (const c of candidates) offer(c, c.defaultModel?.trim() || "default");
  for (const c of candidates) {
    for (const model of c.models) offer(c, model);
  }
  return [...byFamily.values()];
}

export interface CounselTurnRun {
  id: string;
  alias: string;
  triggerKind: string;
  retriedFromRunId: string | null;
}

/**
 * The run that asked the question `targetId` answers. A turn can span several runs (retries, a
 * resumed decision, finished child runs), and a turn that weighed counsel still answers the
 * question the counsel was about. Everything from the returned run on is hidden from advisers.
 *
 * @param runs Active top-level runs, oldest first.
 * @param weighedTargets Target run of the counsel each weighing run received.
 */
export function findQuestionRun<T extends CounselTurnRun>(
  runs: readonly T[],
  targetId: string,
  weighedTargets: ReadonlyMap<string, string>,
): T | null {
  const indexById = new Map(runs.map((r, i) => [r.id, i]));
  let index = indexById.get(targetId);
  while (index !== undefined) {
    const run: T | undefined = runs[index];
    if (!run) return null;
    let previous = indexById.get(weighedTargets.get(run.id) ?? run.retriedFromRunId ?? "");
    if (
      previous === undefined &&
      (run.triggerKind === "decision_resume" || run.triggerKind === "child_wakeup")
    ) {
      const earlier = runs.slice(0, index).findLastIndex((r) => r.alias === run.alias);
      previous = earlier >= 0 ? earlier : undefined;
    }
    // Links only ever point backwards; anything else would loop.
    if (previous === undefined || previous >= index) return run;
    index = previous;
  }
  return null;
}

function quote(text: string): string {
  return text
    .trim()
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");
}

const SECTION_GUIDANCE = {
  recommendation: "What to do, in one or two sentences.",
  reasons: "The few facts that settle it. Name the files or sources you checked.",
  against: "The best argument against your own recommendation.",
  unverified: "What you assumed or could not check.",
} as const;

/** Prompt for an adviser. It says that another answer exists, but never what that answer is. */
export function buildAdviserPrompt(question: string): string {
  return [
    "You are an independent adviser. Another coding agent has already answered the question below. You are not shown its answer, so do not guess at it: reach your own position.",
    `Check your reasoning against the workspace where that helps. Do not modify files, run mutating commands, or commit. ${BRAND.name}'s \`${BRAND.mcpToolPrefix}*\` tools are not available in this run. Recent or uncommitted changes in the workspace may come from the other agent: treat them as one proposal, not as the right answer.`,
    ["## Question", quote(question)].join("\n"),
    [
      "## How to answer",
      "Take a position and keep it short. Write in the language of the question, but use exactly these four headings, in this order and in English:",
      "",
      ...COUNSEL_SECTIONS.flatMap((s) => [`### ${s.heading}`, SECTION_GUIDANCE[s.key], ""]),
    ]
      .join("\n")
      .trimEnd(),
  ].join("\n\n");
}

/** Prompt of the user turn that asks the Lead to weigh the answers against its own. */
export function buildWeighPrompt(input: {
  question: string;
  answers: ReadonlyArray<{ adviser: string; answer: string }>;
}): string {
  const several = input.answers.length > 1;
  return [
    `Weigh independent counsel on a question you already answered. ${several ? "These models" : "This model"} answered it without seeing your answer${several ? " or each other's" : ""}.`,
    ["## Question", quote(input.question)].join("\n"),
    ...input.answers.map((a) => `## Answer from ${a.adviser}\n${quote(a.answer)}`),
    [
      "## What to do",
      "Compare the reasons with yours. Judge them on their merits, not by which model gave them or how many agree, and check the claims that would change the outcome. Then tell the user what you recommend now, what changed your mind or why nothing did, and which points you reject. Do not implement anything in this turn.",
      "",
      "End your reply with exactly these two lines:",
      "RECOMMENDATION: <your recommendation in one sentence>",
      "POSITION: kept | revised | changed",
      "(kept: your answer stands; revised: same direction, adjusted; changed: you now recommend something else)",
    ].join("\n"),
  ].join("\n\n");
}
