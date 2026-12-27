import type { ReviewVerdict, RunTranscript, RunTranscriptBlock, TaskRepoDiff } from "@vael/shared";
import { getTranscriptBlocks, modelFamilyOf } from "@vael/shared";
import { formatActiveDecisionsBlock, type HandoffDecisionInput } from "./handoff.js";

/** Diff text included in a review prompt; larger diffs list the remaining files instead. */
export const MAX_REVIEW_DIFF_CHARS = 60_000;
const MAX_REQUEST_CHARS = 2_000;
const MAX_LISTED_COMMITS = 40;

export interface ReviewerCandidate {
  agentId: string;
  name: string;
  defaultModel: string | null;
  models: string[];
}

export interface SelectedReviewer {
  agentId: string;
  name: string;
  model: string;
  family: string;
  crossFamily: boolean;
}

/**
 * Picks a reviewer from the ready agents on the repository's node. Prefers an agent's default
 * model from a family none of the implementers used, then any listed model from such a family,
 * then a different agent or model from the same family. Returns null when only the implementers'
 * exact agent/model pairs are available.
 */
export function selectReviewer(input: {
  candidates: readonly ReviewerCandidate[];
  implementerFamilies: ReadonlySet<string>;
  /** Agent/model pairs that wrote the changes, as `agentId/model`. */
  implementerModels: ReadonlySet<string>;
}): SelectedReviewer | null {
  const pick = (c: ReviewerCandidate, model: string, crossFamily: boolean): SelectedReviewer => ({
    agentId: c.agentId,
    name: c.name,
    model,
    family: modelFamilyOf(c.agentId, model),
    crossFamily,
  });
  const defaultModelOf = (c: ReviewerCandidate) => c.defaultModel?.trim() || "default";
  const isForeign = (c: ReviewerCandidate, model: string) =>
    !input.implementerFamilies.has(modelFamilyOf(c.agentId, model));

  for (const c of input.candidates) {
    if (isForeign(c, defaultModelOf(c))) return pick(c, defaultModelOf(c), true);
  }
  for (const c of input.candidates) {
    const model = c.models.find((m) => isForeign(c, m));
    if (model) return pick(c, model, true);
  }
  const isImplementer = (c: ReviewerCandidate, model: string) =>
    input.implementerModels.has(`${c.agentId}/${model}`);
  for (const c of input.candidates) {
    if (!isImplementer(c, defaultModelOf(c))) return pick(c, defaultModelOf(c), false);
  }
  for (const c of input.candidates) {
    const model = c.models.find((m) => !isImplementer(c, m));
    if (model) return pick(c, model, false);
  }
  return null;
}

/** Text of the reviewer's final answer: the text after its last tool call, or all text. */
export function extractFinalAssistantText(transcript: RunTranscript | null): string {
  const blocks = getTranscriptBlocks(transcript);
  let lastToolIdx = -1;
  blocks.forEach((b, i) => {
    if (b.kind === "tool") lastToolIdx = i;
  });
  const texts = (list: readonly RunTranscriptBlock[]) =>
    list.flatMap((b) => (b.kind === "text" && b.text.trim() ? [b.text.trim()] : []));
  const tail = texts(blocks.slice(lastToolIdx + 1));
  return (tail.length > 0 ? tail : texts(blocks)).join("\n\n");
}

const VERDICT_LINE = /^[\s>*_`]*VERDICT\s*:\s*[*_`]*\s*(clean|issues|blocking)\b[\s*_`.]*$/gim;

/** Splits a review into its findings and the verdict stated on its `VERDICT:` line. */
export function parseReviewResult(text: string): { verdict: ReviewVerdict; findings: string } {
  const matches = [...text.matchAll(VERDICT_LINE)];
  const last = matches.at(-1);
  if (!last || last.index === undefined) {
    return { verdict: "unknown", findings: text.trim() };
  }
  const verdict = (last[1]?.toLowerCase() ?? "unknown") as ReviewVerdict;
  const findings = `${text.slice(0, last.index)}${text.slice(last.index + last[0].length)}`.trim();
  return { verdict, findings };
}

function shortSha(sha: string): string {
  return /^[0-9a-f]{12,}$/i.test(sha) ? sha.slice(0, 8) : sha;
}

export function describeRange(baseRef: string, headSha: string): string {
  return `${shortSha(baseRef)}..${shortSha(headSha)}`;
}

/** Self-contained prompt for a read-only reviewer: intent, commits, and the diff. */
export function buildReviewPrompt(input: {
  taskTitle: string;
  latestRequest: string | null;
  mountSlug: string;
  implementers: readonly string[];
  baseRef: string;
  headSha: string;
  diff: TaskRepoDiff;
  decisions?: readonly HandoffDecisionInput[];
}): string {
  const { diff } = input;
  const commitLines = diff.commits
    .slice(0, MAX_LISTED_COMMITS)
    .map((c) => `- \`${shortSha(c.sha)}\` ${c.subject}`);
  if (diff.commits.length > MAX_LISTED_COMMITS) {
    commitLines.push(`- … and ${diff.commits.length - MAX_LISTED_COMMITS} earlier commits`);
  }

  let diffText = "";
  const omittedFiles: string[] = [];
  for (const file of diff.files) {
    const patch = file.isBinary
      ? `Binary file ${file.path} (${file.status})\n`
      : file.patch || `${file.path} (${file.status}, patch too large to include)\n`;
    if (diffText.length + patch.length > MAX_REVIEW_DIFF_CHARS) {
      omittedFiles.push(file.path);
      continue;
    }
    diffText += patch.endsWith("\n") ? patch : `${patch}\n`;
  }

  const request = input.latestRequest?.trim();
  const decisionsSection = input.decisions
    ? formatActiveDecisionsBlock(input.decisions, {
        heading:
          "## Active Decisions (Binding)\nCheck that the changes respect these active human decisions (flag concrete violations as blocking; do not enforce superseded decisions):",
      })
    : null;
  const sections = [
    `You are reviewing code changes that another coding agent (${input.implementers.join(", ")}) committed in the \`${input.mountSlug}\` repository. Your working directory is that repository. Read any file you need for context, but do not modify files, run mutating commands, or commit.`,
    [
      "## What the change is for",
      `Task: ${input.taskTitle}`,
      ...(request
        ? [
            "Latest request:",
            request
              .slice(0, MAX_REQUEST_CHARS)
              .split("\n")
              .map((line) => `> ${line}`)
              .join("\n"),
          ]
        : []),
    ].join("\n"),
    ...(decisionsSection ? [decisionsSection] : []),
    [
      `## Commits under review (${diff.commits.length}, \`${describeRange(input.baseRef, input.headSha)}\`)`,
      ...commitLines,
    ].join("\n"),
    [
      `## Diff (+${diff.totalAdditions} −${diff.totalDeletions} across ${diff.files.length} file${diff.files.length === 1 ? "" : "s"})`,
      "```diff",
      diffText.trimEnd(),
      "```",
      ...(omittedFiles.length > 0
        ? [
            `The diff above stops at ${MAX_REVIEW_DIFF_CHARS} characters. Read these changed files directly: ${omittedFiles.map((f) => `\`${f}\``).join(", ")}.`,
          ]
        : []),
    ].join("\n"),
    [
      "## How to report",
      "Look for concrete correctness bugs, regressions, data loss or security problems, and clear requirement misses. Skip style preferences and speculative defensive checks unless you can show a concrete failure scenario. For each finding, give the file and line, what is wrong, and the exact scenario where it fails. If nothing is worth acting on, say so in one sentence.",
      "",
      "End your reply with exactly one line:",
      "VERDICT: clean | issues | blocking",
      "(blocking: ONLY for concrete correctness bugs, data loss/security flaws, or requirement regressions with a clear failure path; issues: non-blocking flaws or worthwhile follow-ups; clean: nothing worth acting on — never mark speculative defensive checks as blocking)",
    ].join("\n"),
  ];
  return sections.join("\n\n");
}

/** Prompt of the user turn that hands a review's findings to the Lead. */
export function buildHandToLeadPrompt(input: {
  reviewer: string;
  mountSlug: string;
  commitCount: number;
  baseRef: string;
  headSha: string;
  findings: string;
}): string {
  return [
    `Review findings from ${input.reviewer} on \`${input.mountSlug}\` (${input.commitCount} commit${input.commitCount === 1 ? "" : "s"}, \`${describeRange(input.baseRef, input.headSha)}\`):`,
    "",
    input.findings.trim() || "(The reviewer gave no details.)",
    "",
    "Address the findings you agree with, and briefly explain any you disagree with.",
  ].join("\n");
}
