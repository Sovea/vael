import { describe, expect, it } from "vitest";
import {
  extractBareTaskIds,
  findMarkdownCodeRanges,
  resolvePlainTextAtReferences,
  scanPromptSigilTokens,
} from "./prompt-references.js";

describe("prompt-references", () => {
  it("detects fenced code blocks and inline code spans without letting unclosed backticks swallow text", () => {
    const text = [
      "Check @studio-mac before reading `@dev` and ``@build-win``.",
      "```ts",
      "const x = '@gpu-box';",
      "import { a } from '@dev/core';",
      "```",
      "Also ignore a stray ` backtick before @studio-mac.",
    ].join("\n");

    const ranges = findMarkdownCodeRanges(text);
    expect(ranges.length).toBe(3);

    const tokens = scanPromptSigilTokens(text, { sigils: ["@"] });
    expect(tokens.map((t) => t.body)).toEqual(["studio-mac", "studio-mac"]);
  });

  it("enforces left and right boundaries against emails, scoped npm packages, and paths", () => {
    const text =
      "Email ops@dev.com, install @dev/shared, check @dev-team/ui, and ping @dev. Also $HOME/bin vs $frontend-design.";
    const atTokens = scanPromptSigilTokens(text, { sigils: ["@"] });
    expect(atTokens.map((t) => t.body)).toEqual(["dev"]);

    const dollarTokens = scanPromptSigilTokens(text, { sigils: ["$"] });
    expect(dollarTokens.map((t) => t.body)).toEqual(["frontend-design"]);
  });

  it("handles triple-backtick inline code spans on a single line without opening a multiline fence", () => {
    const text = "```@dev``` and then delegate to @studio-mac";
    const tokens = scanPromptSigilTokens(text, { sigils: ["@"] });
    expect(tokens.map((t) => t.body)).toEqual(["studio-mac"]);
  });

  it("skips bare task IDs inside fenced and inline code spans", () => {
    const text =
      "See tsk_20261229_real1234 and `@tsk_20261229_inline99` and:\n```\ntsk_20261229_fence999\n```";
    expect(extractBareTaskIds(text)).toEqual(["tsk_20261229_real1234"]);
  });

  it("disambiguates @tokens by priority repo > task > preset > machine in a single pass", () => {
    const catalog = {
      repoSlugs: ["shared-name"],
      profiles: [
        { id: "shared-name", name: "Shared Name" },
        { id: "reviewer", name: "Reviewer" },
      ],
      nodes: [
        { id: "node_local", name: "devbox" },
        { id: "node_mac", name: "reviewer" },
        { id: "node_win", name: "build-win" },
      ],
      currentNodeId: "node_local",
    };

    const resolved = resolvePlainTextAtReferences(
      "Check @shared-name, ask @reviewer, run on @build-win, ignore `@build-win` and @build-win/pkg.",
      catalog,
    );

    // `@shared-name` consumed by repo; `@reviewer` consumed by preset (not also machine);
    // `@build-win` matched once as machine (code span and scoped path ignored).
    expect(resolved.profileIds).toEqual(["reviewer"]);
    expect(resolved.nodeIds).toEqual(["node_win"]);
    expect(resolved.taskIds).toEqual([]);
  });

  it("does not match machines when fewer than 2 nodes exist or when targeting currentNodeId", () => {
    const singleNode = resolvePlainTextAtReferences("Run on @devbox", {
      nodes: [{ id: "node_local", name: "devbox" }],
      currentNodeId: "node_local",
    });
    expect(singleNode.nodeIds).toEqual([]);

    const selfMention = resolvePlainTextAtReferences("Run on @devbox", {
      nodes: [
        { id: "node_local", name: "devbox" },
        { id: "node_mac", name: "studio-mac" },
      ],
      currentNodeId: "node_local",
    });
    expect(selfMention.nodeIds).toEqual([]);
  });
});
