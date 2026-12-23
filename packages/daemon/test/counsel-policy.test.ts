import { BRAND } from "@vael/shared";
import { describe, expect, it } from "vitest";
import {
  buildAdviserPrompt,
  buildWeighPrompt,
  findQuestionRun,
  selectAdvisers,
} from "../src/counsel-policy.js";
import { buildCounselContext, type HandoffRunInput } from "../src/handoff.js";

describe("selectAdvisers", () => {
  const candidate = (agentId: string, defaultModel: string | null, models: string[] = []) => ({
    agentId,
    name: agentId,
    defaultModel,
    models,
  });

  it("offers one model per family other than the Lead's, preferring default models", () => {
    const advisers = selectAdvisers(
      [
        candidate("codex-acp", "gpt-6"),
        candidate("opencode", "gpt-6", ["claude-haiku", "grok-5"]),
        candidate("antigravity-acp", null, ["gemini-4"]),
        candidate("claude-acp", "opus"),
      ],
      "openai",
    );
    expect(advisers.map((a) => [a.family, a.agentId, a.model])).toEqual([
      ["google", "antigravity-acp", "default"],
      ["anthropic", "claude-acp", "opus"],
      ["xai", "opencode", "grok-5"],
    ]);
  });

  it("never falls back to the Lead's own family", () => {
    expect(selectAdvisers([candidate("codex-acp", "gpt-6", ["gpt-5"])], "openai")).toEqual([]);
  });
});

describe("findQuestionRun", () => {
  const run = (id: string, triggerKind = "user", retriedFromRunId: string | null = null) => ({
    id,
    alias: "lead",
    triggerKind,
    retriedFromRunId,
  });

  it("walks a turn back over retries and resumed runs to the user's prompt", () => {
    const runs = [
      run("first"),
      run("asked"),
      run("retry", "user", "asked"),
      run("resumed", "decision_resume"),
      run("woken", "child_wakeup"),
    ];
    expect(findQuestionRun(runs, "woken", new Map())?.id).toBe("asked");
    expect(findQuestionRun(runs, "first", new Map())?.id).toBe("first");
    expect(findQuestionRun(runs, "missing", new Map())).toBeNull();
  });

  it("treats a turn that weighed counsel as an answer to the original question", () => {
    const runs = [run("asked"), run("weighed"), run("again")];
    expect(findQuestionRun(runs, "weighed", new Map([["weighed", "asked"]]))?.id).toBe("asked");
    // A link that points forward is ignored instead of looping
    expect(findQuestionRun(runs, "asked", new Map([["asked", "again"]]))?.id).toBe("asked");
  });
});

describe("counsel prompts", () => {
  it("quotes the question and every answer, and names the closing lines", () => {
    expect(buildAdviserPrompt("Table or log?\n\nBe brief.")).toContain(
      "> Table or log?\n>\n> Be brief.",
    );
    const prompt = buildWeighPrompt({
      question: "Table or log?",
      answers: [
        { adviser: "Google (gemini)", answer: "Table." },
        { adviser: "Anthropic (claude)", answer: "Log." },
      ],
    });
    expect(prompt).toContain("## Answer from Google (gemini)\n> Table.");
    expect(prompt).toContain("## Answer from Anthropic (claude)\n> Log.");
    expect(prompt).toContain("POSITION: kept | revised | changed");
  });

  it("gives advisers earlier turns without pointing at tools they do not have", () => {
    const prior: HandoffRunInput = {
      id: "run_1",
      parentRunId: null,
      retriedFromRunId: null,
      supersededByRewindId: null,
      alias: "lead",
      agentId: "codex",
      model: "gpt-6",
      status: "completed",
      prompt: "p".repeat(5_000),
      summary: "Earlier answer",
      errorMessage: null,
      transcriptJson: null,
      createdAt: 1,
      endedAt: 2,
    };
    const context = buildCounselContext({
      taskTitle: "Drafts",
      priorRuns: [prior],
      mounts: [{ mountSlug: "api", branchName: "vael/x", baseRef: "main" }],
      decisions: [
        { id: "d", title: "Scope", status: "answered", selectedOption: "small", answerText: null },
      ],
    });
    expect(context).toContain("Earlier answer");
    expect(context).toContain("repos/api");
    expect(context).toContain("Scope: small");
    expect(context).toContain("truncated (5000 chars total)]");
    expect(context).not.toContain("vael_");
    expect(context).not.toContain(BRAND.mcpToolPrefix);
  });
});
