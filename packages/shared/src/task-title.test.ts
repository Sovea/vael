import { describe, expect, it } from "vitest";
import {
  buildTaskTitlePrompt,
  deriveTaskTitleFromPrompt,
  isPromptInformativeForImmediateTitle,
  parseTaskTitleResponse,
  sanitizeGeneratedTitle,
} from "./task-title.js";

describe("deriveTaskTitleFromPrompt", () => {
  it("keeps clean prose intact and prefers prose outside fenced code blocks", () => {
    expect(
      deriveTaskTitleFromPrompt(
        "Audit authentication flow across api and web\nInclude token rotation edge cases",
      ),
    ).toBe("Audit authentication flow across api and web");

    expect(
      deriveTaskTitleFromPrompt(
        "```ts\nconst stack = new Error();\n```\nFix WebSocket reconnect loop in daemon",
      ),
    ).toBe("Fix WebSocket reconnect loop in daemon");
  });

  it("strips mention tokens, headings, and bare URLs when prose remains", () => {
    expect(deriveTaskTitleFromPrompt("## @vael $debug Fix login race condition")).toBe(
      "Fix login race condition",
    );
    expect(deriveTaskTitleFromPrompt("Investigate 500 error on https://example.com/api/v1")).toBe(
      "Investigate 500 error on",
    );
    expect(deriveTaskTitleFromPrompt("@vael")).toBe("@vael");
  });
});

describe("isPromptInformativeForImmediateTitle", () => {
  it("defers vague or empty prompts and accepts concrete English or Chinese intent", () => {
    expect(isPromptInformativeForImmediateTitle("")).toBe(false);
    expect(isPromptInformativeForImmediateTitle("看看")).toBe(false);
    expect(isPromptInformativeForImmediateTitle("check this")).toBe(false);
    expect(isPromptInformativeForImmediateTitle("帮我看看")).toBe(false);
    expect(isPromptInformativeForImmediateTitle("优化任务动态摘要命名机制")).toBe(true);
    expect(isPromptInformativeForImmediateTitle("Fix OAuth refresh token race in auth-api")).toBe(
      true,
    );
  });
});

describe("buildTaskTitlePrompt & parseTaskTitleResponse", () => {
  it("builds initial and KEEP-or-replace refine prompts and parses responses cleanly", () => {
    const initialPrompt = buildTaskTitlePrompt({
      mode: "initial",
      currentTitle: "help me check...",
      mountedRepos: ["vael"],
      turns: [{ userPrompt: "现在的实现，task的命名，不是动态摘要，分析一下" }],
    });
    expect(initialPrompt).toContain("Mounted repositories: vael");
    expect(initialPrompt).toContain("Generate a concise, high-signal title");

    const refinePrompt = buildTaskTitlePrompt({
      mode: "refine",
      currentTitle: "分析 Task 命名机制",
      mountedRepos: ["vael"],
      turns: [
        {
          userPrompt: "分析 Task 命名机制",
          assistantSummary: "Proposed a 3-layer stateless utility ACP design.",
        },
        {
          userPrompt: "直接做完这套方案吧",
          assistantSummary: "Implemented completeText, TaskTitleService, and Settings UI.",
        },
      ],
    });
    expect(refinePrompt).toContain("Current title: 分析 Task 命名机制");
    expect(refinePrompt).toContain("Output exactly KEEP");

    expect(parseTaskTitleResponse("KEEP", "refine")).toEqual({ action: "keep" });
    expect(parseTaskTitleResponse("`KEEP`.", "refine")).toEqual({ action: "keep" });
    expect(parseTaskTitleResponse("KEEP", "initial")).toEqual({ action: "invalid" });
    expect(parseTaskTitleResponse('Title: "实现 Task 动态摘要命名方案"。', "refine")).toEqual({
      action: "replace",
      title: "实现 Task 动态摘要命名方案",
    });
    expect(sanitizeGeneratedTitle("**Fix OAuth token refresh race.**")).toBe(
      "Fix OAuth token refresh race",
    );
  });
});
