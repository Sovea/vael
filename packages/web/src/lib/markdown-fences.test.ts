import { describe, expect, it } from "vitest";
import { balanceNestedMarkdownFences } from "./markdown-fences.js";

describe("balanceNestedMarkdownFences", () => {
  it("upgrades outer 3-backtick markdown fence when it wraps a labeled inner fence", () => {
    const broken = [
      "Here are the release notes:",
      "",
      "```markdown",
      "## Install",
      "",
      "```bash",
      "npm install -g @sovea/vael@next",
      "```",
      "",
      "## Notes",
      "- Ready for testing",
      "```",
      "",
      "After publishing, deprecate staging versions.",
    ].join("\n");

    const balanced = balanceNestedMarkdownFences(broken);
    expect(balanced).toBe(
      [
        "Here are the release notes:",
        "",
        "````markdown",
        "## Install",
        "",
        "```bash",
        "npm install -g @sovea/vael@next",
        "```",
        "",
        "## Notes",
        "- Ready for testing",
        "````",
        "",
        "After publishing, deprecate staging versions.",
      ].join("\n"),
    );
  });

  it("handles multiple sequential inner fences and scales above 4-backtick inner blocks", () => {
    const input = [
      "```md",
      "```json",
      '{"ok":true}',
      "```",
      "",
      "````ts",
      "export const x = 1;",
      "````",
      "```",
    ].join("\n");

    const balanced = balanceNestedMarkdownFences(input);
    expect(balanced.startsWith("`````md\n")).toBe(true);
    expect(balanced.endsWith("\n`````")).toBe(true);
  });

  it("leaves already-valid 4-backtick markdown wrappers and non-markdown code blocks untouched", () => {
    const alreadyValid = ["````markdown", "```bash", "echo hi", "```", "````"].join("\n");
    expect(balanceNestedMarkdownFences(alreadyValid)).toBe(alreadyValid);

    const tsContainingMarkdownLiteral = [
      "```ts",
      "const sample = `",
      "```markdown",
      "```bash",
      "echo hi",
      "```",
      "```",
      "`;",
      "```",
    ].join("\n");
    expect(balanceNestedMarkdownFences(tsContainingMarkdownLiteral)).toBe(
      tsContainingMarkdownLiteral,
    );
  });

  it("stays conservative on unlabeled nested fences and unclosed static fences, while protecting streaming", () => {
    const unlabeled = ["```markdown", "```", "plain", "```", "```"].join("\n");
    expect(balanceNestedMarkdownFences(unlabeled)).toBe(unlabeled);

    const unclosedMidStream = [
      "```markdown",
      "## Quick Start",
      "```bash",
      "vael daemon start",
      "```",
      "More text still streaming...",
    ].join("\n");

    // Static mode does not swallow trailing prose when no outer closer exists
    expect(balanceNestedMarkdownFences(unclosedMidStream, { streaming: false })).toBe(
      unclosedMidStream,
    );

    // Streaming mode upgrades the outer opener immediately to prevent live mid-stream split
    expect(balanceNestedMarkdownFences(unclosedMidStream, { streaming: true })).toBe(
      unclosedMidStream.replace("```markdown", "````markdown"),
    );
  });

  it("preserves CRLF line endings and ignores inline triple-backtick spans", () => {
    const crlf = "```markdown\r\n```bash\r\necho 1\r\n```\r\n```";
    expect(balanceNestedMarkdownFences(crlf)).toBe(
      "````markdown\r\n```bash\r\necho 1\r\n```\r\n````",
    );

    const inlineTicks = "```not a fence``` and prose";
    expect(balanceNestedMarkdownFences(inlineTicks)).toBe(inlineTicks);
  });
});
