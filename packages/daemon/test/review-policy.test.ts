import type { RunTranscript, TaskRepoDiff } from "@vael/shared";
import { describe, expect, it } from "vitest";
import {
  buildHandToLeadPrompt,
  buildReviewPrompt,
  extractFinalAssistantText,
  MAX_REVIEW_DIFF_CHARS,
  parseReviewResult,
  selectReviewer,
} from "../src/review-policy.js";

const codex = { agentId: "codex-acp", name: "Codex", defaultModel: "gpt-6", models: ["gpt-6"] };
const gemini = {
  agentId: "antigravity-acp",
  name: "Antigravity",
  defaultModel: "gemini-4-neon",
  models: ["gemini-4-neon", "gemini-4-flash"],
};

describe("selectReviewer", () => {
  it("prefers a ready model from a family no implementer used", () => {
    const pick = selectReviewer({
      candidates: [gemini, codex],
      implementerFamilies: new Set(["google"]),
      implementerModels: new Set(["antigravity-acp/gemini-4-neon"]),
    });
    expect(pick).toMatchObject({ agentId: "codex-acp", model: "gpt-6", crossFamily: true });
  });

  it("uses a non-default model of a multi-family agent before giving up on other families", () => {
    const opencode = {
      agentId: "opencode",
      name: "OpenCode",
      defaultModel: "gpt-6",
      models: ["gpt-6", "claude-opus-5"],
    };
    const pick = selectReviewer({
      candidates: [opencode],
      implementerFamilies: new Set(["openai"]),
      implementerModels: new Set(["opencode/gpt-6"]),
    });
    expect(pick).toMatchObject({ model: "claude-opus-5", family: "anthropic", crossFamily: true });
  });

  it("falls back to another model of the same family, and returns null without one", () => {
    const sameFamily = selectReviewer({
      candidates: [gemini],
      implementerFamilies: new Set(["google"]),
      implementerModels: new Set(["antigravity-acp/gemini-4-neon"]),
    });
    expect(sameFamily).toMatchObject({ model: "gemini-4-flash", crossFamily: false });

    expect(
      selectReviewer({
        candidates: [codex],
        implementerFamilies: new Set(["openai"]),
        implementerModels: new Set(["codex-acp/gpt-6"]),
      }),
    ).toBeNull();
  });
});

describe("review results", () => {
  it("parses the last verdict line and strips it from the findings", () => {
    expect(parseReviewResult("1. `a.ts:3` drops errors.\n\n**VERDICT: issues**")).toEqual({
      verdict: "issues",
      findings: "1. `a.ts:3` drops errors.",
    });
    expect(
      parseReviewResult("Looks fine.\nVERDICT: clean | issues | blocking\nverdict: Blocking"),
    ).toMatchObject({ verdict: "blocking" });
    expect(parseReviewResult("No verdict here")).toEqual({
      verdict: "unknown",
      findings: "No verdict here",
    });
  });

  it("extracts the text after the reviewer's last tool call", () => {
    const transcript: RunTranscript = {
      assistantText: "",
      thoughtText: "",
      tools: [],
      blocks: [
        { kind: "text", text: "Let me read the file." },
        { kind: "tool", tool: { id: "t1", name: "read", status: "completed" } },
        { kind: "text", text: "Found one bug." },
        { kind: "text", text: "VERDICT: issues" },
      ],
    };
    expect(extractFinalAssistantText(transcript)).toBe("Found one bug.\n\nVERDICT: issues");
    expect(
      extractFinalAssistantText({ assistantText: "All good.", thoughtText: "", tools: [] }),
    ).toBe("All good.");
  });
});

describe("review prompts", () => {
  const diff: TaskRepoDiff = {
    mountId: "mnt_1",
    mountSlug: "api",
    nodeId: "node_local",
    branchName: "vael/1/api",
    baseRef: "main",
    worktreePath: "/w/api",
    totalAdditions: 2,
    totalDeletions: 0,
    files: [
      {
        path: "a.ts",
        status: "modified",
        additions: 1,
        deletions: 0,
        isBinary: false,
        truncated: false,
        patch: "diff --git a/a.ts b/a.ts\n+one\n",
      },
      {
        path: "big.ts",
        status: "added",
        additions: 1,
        deletions: 0,
        isBinary: false,
        truncated: false,
        patch: `diff --git a/big.ts b/big.ts\n+${"x".repeat(MAX_REVIEW_DIFF_CHARS)}\n`,
      },
    ],
    commits: [{ sha: "0123456789abcdef0123", subject: "Add a" }],
    error: null,
  };

  it("builds a self-contained review prompt that lists files left out of the diff", () => {
    const prompt = buildReviewPrompt({
      taskTitle: "Add a",
      latestRequest: "Please add a",
      mountSlug: "api",
      implementers: ["codex-acp · gpt-6"],
      baseRef: "main",
      headSha: "0123456789abcdef0123",
      diff,
    });
    expect(prompt).toContain("committed in the `api` repository");
    expect(prompt).toContain("> Please add a");
    expect(prompt).toContain("- `01234567` Add a");
    expect(prompt).toContain("+one");
    expect(prompt).toContain("Read these changed files directly: `big.ts`");
    expect(prompt).not.toContain("x".repeat(100));
    expect(prompt.trimEnd().split("\n").slice(-2)[0]).toBe("VERDICT: clean | issues | blocking");
  });

  it("quotes findings when handing them to the Lead", () => {
    const prompt = buildHandToLeadPrompt({
      reviewer: "mock · claude-opus-5",
      mountSlug: "api",
      commitCount: 1,
      baseRef: "main",
      headSha: "0123456789abcdef0123",
      findings: "1. `a.ts:3` drops errors.",
    });
    expect(prompt).toContain(
      "Review findings from mock · claude-opus-5 on `api` (1 commit, `main..01234567`)",
    );
    expect(prompt).toContain("1. `a.ts:3` drops errors.");
  });
});
