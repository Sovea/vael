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
  it("builds structured JSON initial and refine prompts", () => {
    const initialPrompt = buildTaskTitlePrompt({
      mode: "initial",
      currentTitle: "help me check...",
      mountedRepos: ["vael"],
      turns: [{ userPrompt: "现在的实现，task的命名，不是动态摘要，分析一下" }],
    });
    expect(initialPrompt).toContain("Mounted repositories: vael");
    expect(initialPrompt).toContain('{"title":"<concise title>"}');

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
    expect(refinePrompt).toContain('{"action":"keep"}');
    expect(refinePrompt).toContain('{"action":"replace","title":"<concise title>"}');
  });

  it("parses valid JSON envelopes even when wrapped in fences or preceded by provider notices", () => {
    expect(parseTaskTitleResponse('{"action":"keep"}', "refine")).toEqual({ action: "keep" });
    expect(parseTaskTitleResponse('```json\n{"action": "KEEP"}\n```', "refine")).toEqual({
      action: "keep",
    });
    expect(parseTaskTitleResponse('{"action":"keep"}', "initial")).toEqual({ action: "invalid" });
    expect(
      parseTaskTitleResponse(
        '{"action":"replace","title":"Title: \\"实现 Task 动态摘要命名方案\\"。"}',
        "refine",
      ),
    ).toEqual({
      action: "replace",
      title: "实现 Task 动态摘要命名方案",
    });
    expect(
      parseTaskTitleResponse(
        '> **Auto mode unavailable:** {unbalanced brace notice\n\n```json\n{"title":"动态标题报错分析"}\n```',
        "initial",
      ),
    ).toEqual({
      action: "replace",
      title: "动态标题报错分析",
    });
    expect(sanitizeGeneratedTitle("**Fix OAuth token refresh race.**")).toBe(
      "Fix OAuth token refresh race",
    );
  });

  it("fails closed on free-form notices, prose, and non-envelope JSON objects", () => {
    expect(
      parseTaskTitleResponse(
        "> **Auto mode unavailable:** the selected model does not support Auto mode; using Accept edits instead.",
        "initial",
      ),
    ).toEqual({ action: "invalid" });
    expect(
      parseTaskTitleResponse(
        "Auto mode unavailable: the selected model does not support Auto mode",
        "refine",
      ),
    ).toEqual({ action: "invalid" });
    expect(parseTaskTitleResponse("KEEP", "refine")).toEqual({ action: "invalid" });
    expect(
      parseTaskTitleResponse('{"severity":"warning","title":"Auto mode unavailable"}', "initial"),
    ).toEqual({ action: "invalid" });
    expect(
      parseTaskTitleResponse('{"error":"rate_limit","title":"Retry later"}', "refine"),
    ).toEqual({ action: "invalid" });
    expect(parseTaskTitleResponse('{"action":"keep","title":"Should not pass"}', "refine")).toEqual(
      { action: "invalid" },
    );
    expect(parseTaskTitleResponse('{"title":"KEEP"}', "initial")).toEqual({ action: "invalid" });
  });
});
