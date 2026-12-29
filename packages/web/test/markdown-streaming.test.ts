import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderToHtml } from "@pierre/words";
import { describe, expect, it } from "vitest";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const markdownViewPath = path.resolve(testDir, "../src/components/MarkdownView.tsx");
const decoder = new TextDecoder();

function renderIncomplete(source: string): string {
  return decoder.decode(renderToHtml(source, { cjk: true, incomplete: true })).trim();
}

describe("Markdown streaming incomplete-syntax handling", () => {
  it("wires isAnimating, animated fadeIn, inline caret, and parseIncompleteMarkdown when MarkdownView is in streaming mode", () => {
    const source = readFileSync(markdownViewPath, "utf8");
    expect(source).toMatch(/isAnimating=\{isStreamingMode\}/);
    expect(source).toMatch(/animated=\{streamingAnimation\}/);
    expect(source).toMatch(/caret=\{isStreamingMode && showCaret \? "circle" : undefined\}/);
    expect(source).toMatch(/parseIncompleteMarkdown=\{isStreamingMode\}/);
  });

  it("completes unclosed inline formatting and links cleanly during streaming", () => {
    expect(renderIncomplete("Hello **bold in progress")).toBe(
      "<p>Hello <strong>bold in progress</strong></p>",
    );
    expect(renderIncomplete("Hello `inline code")).toBe("<p>Hello <code>inline code</code></p>");
    expect(renderIncomplete("Hello ~~struck text")).toBe("<p>Hello <del>struck text</del></p>");
    expect(renderIncomplete("Open [ActionMenu.tsx](file:///home/ubuntu/ActionMenu.tsx")).toBe(
      "<p>Open <a data-markdown-incomplete>ActionMenu.tsx</a></p>",
    );
    expect(renderIncomplete("![preview](demo/screenshot.png")).toBe("");
  });
});
