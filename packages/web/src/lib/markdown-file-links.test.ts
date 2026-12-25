import { createHtmlRenderer } from "@pierre/words/html";
import { describe, expect, it } from "vitest";
import {
  getParentDirectory,
  isVaelTaskId,
  parseFileReference,
  parseVaelTaskLink,
  resolveMarkdownImageCandidates,
  resolveRelativeFileReference,
  resolveRunScopedFileReference,
  safeMarkdownUrlTransform,
  transformMarkdownImageTag,
  VAEL_FILE_HASH_PREFIX,
  VAEL_TASK_HASH_PREFIX,
} from "./markdown-file-links.js";

describe("markdown file link encoding and @pierre/words compatibility", () => {
  it("preserves file://, line-numbered, and Windows file links through @pierre/words html renderer", () => {
    const renderer = createHtmlRenderer({
      urlTransform: (url, key) => safeMarkdownUrlTransform(url, key, true),
    });
    try {
      const md = [
        "Updated [AGENTS.md](file:///home/ubuntu/.vael/tasks/tsk_1/workspace/repos/app/AGENTS.md).",
        "Line ref [AGENTS.md:12-20](AGENTS.md:12-20) and [hash](file:///tmp/my%20file.ts#L5-L9).",
        "Windows [win](file:///C:/repo/src/index.ts).",
        "External [GitHub](https://github.com/org/repo) and [anchor](#section-1).",
        "Blocked [xss](javascript:alert(1)) and [unknown](vscode://file/tmp/a.ts).",
      ].join("\n");

      const { html } = renderer.render(md, false, false);

      // Extract all rendered href values
      const hrefs = [...html.matchAll(/<a data-markdown="a"(?: href="([^"]*)")?/g)].map(
        (m) => m[1] ?? null,
      );

      // 1. file:// AGENTS.md survives as #vael-file=... and decodes back cleanly
      expect(hrefs[0]?.startsWith(VAEL_FILE_HASH_PREFIX)).toBe(true);
      expect(parseFileReference(hrefs[0] ?? "")).toEqual({
        path: "/home/ubuntu/.vael/tasks/tsk_1/workspace/repos/app/AGENTS.md",
        startLine: undefined,
        endLine: undefined,
      });

      // 2. AGENTS.md:12-20 survives and decodes startLine/endLine
      expect(hrefs[1]?.startsWith(VAEL_FILE_HASH_PREFIX)).toBe(true);
      expect(parseFileReference(hrefs[1] ?? "")).toEqual({
        path: "AGENTS.md",
        startLine: 12,
        endLine: 20,
      });

      // 3. file:// with spaces & #L5-L9 survives and decodes
      expect(hrefs[2]?.startsWith(VAEL_FILE_HASH_PREFIX)).toBe(true);
      expect(parseFileReference(hrefs[2] ?? "")).toEqual({
        path: "/tmp/my file.ts",
        startLine: 5,
        endLine: 9,
      });

      // 4. Windows file:///C:/... normalizes drive letter
      expect(hrefs[3]?.startsWith(VAEL_FILE_HASH_PREFIX)).toBe(true);
      expect(parseFileReference(hrefs[3] ?? "")).toEqual({
        path: "C:/repo/src/index.ts",
        startLine: undefined,
        endLine: undefined,
      });

      // 5. External https and normal #anchor stay untouched
      expect(hrefs[4]).toBe("https://github.com/org/repo");
      expect(hrefs[5]).toBe("#section-1");

      // 6. Dangerous javascript: and unknown vscode:// schemes are stripped (null href)
      expect(hrefs[6]).toBeNull();
      expect(hrefs[7]).toBeNull();
    } finally {
      renderer.dispose();
    }
  });

  it("does not rewrite file links when onOpenFile is unavailable", () => {
    expect(safeMarkdownUrlTransform("file:///tmp/AGENTS.md", "href", false)).toBeNull();
    expect(safeMarkdownUrlTransform("sandbox:/mnt/data/demo.html", "href", false)).toBeNull();
    expect(safeMarkdownUrlTransform("https://example.com", "href", false)).toBe(
      "https://example.com",
    );
    expect(safeMarkdownUrlTransform("#heading", "href", false)).toBe("#heading");
  });

  it("normalizes sandbox: and sandbox:// file links and encodes local image srcs through @pierre/words", () => {
    const renderer = createHtmlRenderer({
      urlTransform: (url, key) => safeMarkdownUrlTransform(url, key, true),
    });
    try {
      const md = [
        "Try [Prototype](sandbox:/mnt/data/vael-bot.html) or [Spec](sandbox:vael-bot/design.md#L12).",
        "Windows [Win](sandbox:///C:/demo/index.html) and [Double](sandbox://vael-bot/app.html).",
        "![Workspace shot](vael-bot/connect-desktop.png)",
        "![External shot](https://example.com/banner.png)",
        "![Sandbox shot](sandbox:/mnt/data/pic.png)",
        "![Blocked data](data:image/svg+xml;base64,PHN2Zz4=)",
      ].join("\n\n");

      const { html } = renderer.render(md, false, false);
      const hrefs = [...html.matchAll(/<a data-markdown="a"(?: href="([^"]*)")?/g)].map(
        (m) => m[1] ?? null,
      );

      expect(hrefs[0]?.startsWith(VAEL_FILE_HASH_PREFIX)).toBe(true);
      expect(parseFileReference(hrefs[0] ?? "")).toEqual({
        path: "/mnt/data/vael-bot.html",
        startLine: undefined,
        endLine: undefined,
      });

      expect(hrefs[1]?.startsWith(VAEL_FILE_HASH_PREFIX)).toBe(true);
      expect(parseFileReference(hrefs[1] ?? "")).toEqual({
        path: "vael-bot/design.md",
        startLine: 12,
        endLine: undefined,
      });

      expect(hrefs[2]?.startsWith(VAEL_FILE_HASH_PREFIX)).toBe(true);
      expect(parseFileReference(hrefs[2] ?? "")).toEqual({
        path: "C:/demo/index.html",
        startLine: undefined,
        endLine: undefined,
      });

      expect(hrefs[3]?.startsWith(VAEL_FILE_HASH_PREFIX)).toBe(true);
      expect(parseFileReference(hrefs[3] ?? "")).toEqual({
        path: "vael-bot/app.html",
        startLine: undefined,
        endLine: undefined,
      });

      const imgSrcs = [...html.matchAll(/<img data-markdown="img"(?: src="([^"]*)")?/g)].map(
        (m) => m[1] ?? null,
      );
      expect(imgSrcs[0]?.startsWith(VAEL_FILE_HASH_PREFIX)).toBe(true);
      expect(parseFileReference(imgSrcs[0] ?? "")).toEqual({
        path: "vael-bot/connect-desktop.png",
        startLine: undefined,
        endLine: undefined,
      });
      expect(imgSrcs[1]).toBe("https://example.com/banner.png");
      expect(imgSrcs[2]?.startsWith(VAEL_FILE_HASH_PREFIX)).toBe(true);
      expect(parseFileReference(imgSrcs[2] ?? "")).toEqual({
        path: "/mnt/data/pic.png",
        startLine: undefined,
        endLine: undefined,
      });
      // data: URI image is stripped completely
      expect(imgSrcs).toHaveLength(3);

      // Local images are blocked when file resolution is disabled
      expect(safeMarkdownUrlTransform("vael-bot/connect-desktop.png", "src", false)).toBeNull();
      expect(safeMarkdownUrlTransform("sandbox:/mnt/data/pic.png", "src", false)).toBeNull();
      expect(safeMarkdownUrlTransform("https://example.com/a.png", "src", false)).toBe(
        "https://example.com/a.png",
      );
    } finally {
      renderer.dispose();
    }
  });

  it("resolves workspace, file-relative, parent-relative, and URI-encoded markdown image candidates", () => {
    expect(getParentDirectory("vael-bot/connect.md")).toBe("vael-bot");
    expect(getParentDirectory("README.md")).toBe("");
    expect(getParentDirectory("repos/vael/docs/guide.md")).toBe("repos/vael/docs");

    expect(resolveMarkdownImageCandidates("connect-desktop.png", "vael-bot")).toEqual([
      "vael-bot/connect-desktop.png",
      "connect-desktop.png",
    ]);
    expect(resolveMarkdownImageCandidates("../shared/hero.png?v=2", "vael-bot/docs")).toEqual([
      "vael-bot/shared/hero.png",
      "../shared/hero.png",
    ]);
    expect(resolveMarkdownImageCandidates("vael-bot/my%20shot.png")).toEqual([
      "vael-bot/my%20shot.png",
      "vael-bot/my shot.png",
    ]);
    expect(resolveMarkdownImageCandidates("/home/ubuntu/workspace/pic.png", "repos/vael")).toEqual([
      "/home/ubuntu/workspace/pic.png",
    ]);

    expect(resolveRelativeFileReference({ path: "connect.html" }, "vael-bot")).toEqual({
      path: "vael-bot/connect.html",
    });
    expect(
      resolveRelativeFileReference({ path: "../README.md", startLine: 5 }, "vael-bot"),
    ).toEqual({
      path: "README.md",
      startLine: 5,
    });
  });

  it("prefixes relative links with run cwdScope without touching absolute or workspace-qualified paths", () => {
    expect(
      resolveRunScopedFileReference({ path: "AGENTS.md", startLine: 3 }, "repos/zustron"),
    ).toEqual({ path: "repos/zustron/AGENTS.md", startLine: 3 });

    expect(resolveRunScopedFileReference({ path: "./docs/api.md" }, "repos/zustron")).toEqual({
      path: "repos/zustron/docs/api.md",
    });

    expect(
      resolveRunScopedFileReference(
        { path: "/home/ubuntu/.vael/tasks/tsk_1/workspace/repos/zustron/AGENTS.md" },
        "repos/zustron",
      ),
    ).toEqual({
      path: "/home/ubuntu/.vael/tasks/tsk_1/workspace/repos/zustron/AGENTS.md",
    });

    expect(
      resolveRunScopedFileReference({ path: "repos/other/README.md" }, "repos/zustron"),
    ).toEqual({ path: "repos/other/README.md" });

    expect(resolveRunScopedFileReference({ path: "AGENTS.md" }, ".")).toEqual({
      path: "AGENTS.md",
    });
  });

  it("validates task IDs and parses relative, same-origin, and encoded Vael task deep links", () => {
    expect(isVaelTaskId("tsk_20261215_ab12cd34")).toBe(true);
    expect(isVaelTaskId("tsk_bad")).toBe(false);
    expect(isVaelTaskId("run_20261215_ab12cd34")).toBe(false);

    expect(parseVaelTaskLink("/?task=tsk_20261215_ab12cd34")).toEqual({
      taskId: "tsk_20261215_ab12cd34",
      runId: undefined,
    });
    expect(parseVaelTaskLink("/?task=tsk_20261215_ab12cd34&run=run_20261215_99887766")).toEqual({
      taskId: "tsk_20261215_ab12cd34",
      runId: "run_20261215_99887766",
    });
    expect(
      parseVaelTaskLink(
        "https://vael.local/?task=tsk_20261215_ab12cd34&run=run_20261215_99887766",
        "https://vael.local",
      ),
    ).toEqual({
      taskId: "tsk_20261215_ab12cd34",
      runId: "run_20261215_99887766",
    });
    // Cross-origin URLs are NOT treated as internal Vael deep links
    expect(
      parseVaelTaskLink("https://evil.example/?task=tsk_20261215_ab12cd34", "https://vael.local"),
    ).toBeNull();
    expect(parseVaelTaskLink("/?task=not-a-task")).toBeNull();
  });

  it("preserves Vael task deep links through @pierre/words html renderer even when file links are disabled", () => {
    const renderer = createHtmlRenderer({
      urlTransform: (url, key) => safeMarkdownUrlTransform(url, key, false),
    });
    try {
      const md = [
        "See [Auth refactor](/?task=tsk_20261215_ab12cd34).",
        "Jump to [Turn 3](/?task=tsk_20261215_ab12cd34&run=run_20261215_11223344).",
      ].join("\n");

      const { html } = renderer.render(md, false, false);
      const hrefs = [...html.matchAll(/<a data-markdown="a"(?: href="([^"]*)")?/g)].map(
        (m) => m[1] ?? null,
      );

      expect(hrefs[0]?.startsWith(VAEL_TASK_HASH_PREFIX)).toBe(true);
      expect(parseVaelTaskLink(hrefs[0] ?? "")).toEqual({
        taskId: "tsk_20261215_ab12cd34",
        runId: undefined,
      });

      expect(hrefs[1]?.startsWith(VAEL_TASK_HASH_PREFIX)).toBe(true);
      expect(parseVaelTaskLink(hrefs[1] ?? "")).toEqual({
        taskId: "tsk_20261215_ab12cd34",
        runId: "run_20261215_11223344",
      });
    } finally {
      renderer.dispose();
    }
  });

  it("rewrites workspace images to non-fetching loading slots on cache miss and blob imgs on cache hit", () => {
    const cache = new Map<string, { src: string; resolvedPath: string }>([
      [
        "vael-bot/cached.png",
        { src: "blob:https://vael.local/abc-123", resolvedPath: "vael-bot/cached.png" },
      ],
    ]);
    const renderer = createHtmlRenderer({
      urlTransform: (url, key) => safeMarkdownUrlTransform(url, key, true),
      components: {
        img: (imgHtml) =>
          transformMarkdownImageTag(imgHtml, {
            baseDir: "vael-bot",
            lookupCached: (candidates) => {
              for (const c of candidates) {
                const hit = cache.get(c);
                if (hit) return hit;
              }
              return null;
            },
          }),
      },
    });
    try {
      const md = [
        "![Pending shot](connect-desktop.png)",
        "![Cached shot](cached.png)",
        "![External](https://example.com/logo.png)",
      ].join("\n\n");

      const { html } = renderer.render(md, false, false);

      // Uncached workspace image becomes a loading slot without any broken <img src>
      expect(html).toContain('data-vael-image-slot="loading"');
      expect(html).toContain('data-vael-image-raw="connect-desktop.png"');
      expect(html).toContain('data-vael-image-alt="Pending shot"');
      expect(html).not.toContain('src="connect-desktop.png"');
      expect(html).not.toContain('src="#vael-file=');

      // Cached workspace image renders directly with blob URL and resolved path
      expect(html).toContain('src="blob:https://vael.local/abc-123"');
      expect(html).toContain('data-vael-image-path="vael-bot/cached.png"');
      expect(html).toContain('data-vael-image-state="loaded"');

      // External image remains untouched with lazy loading
      expect(html).toContain('src="https://example.com/logo.png"');
      expect(html).toContain('loading="lazy"');
    } finally {
      renderer.dispose();
    }
  });

  it("reserves known image dimensions on cached imgs and uncached loading slots", () => {
    const renderer = createHtmlRenderer({
      urlTransform: (url, key) => safeMarkdownUrlTransform(url, key, true),
      components: {
        img: (imgHtml) =>
          transformMarkdownImageTag(imgHtml, {
            baseDir: "shots",
            lookupCached: (candidates) =>
              candidates.includes("shots/cached.png")
                ? {
                    src: "blob:https://vael.local/sized",
                    resolvedPath: "shots/cached.png",
                    width: 1200,
                    height: 800,
                  }
                : null,
            lookupDimensions: (candidates) =>
              candidates.includes("shots/evicted.png") ? { width: 640, height: 360 } : null,
          }),
      },
    });
    try {
      const { html } = renderer.render(
        "![Cached](cached.png)\n\n![Evicted](evicted.png)",
        false,
        false,
      );
      expect(html).toContain('width="1200" height="800"');
      expect(html).toContain('data-vael-image-sized="true"');
      expect(html).toContain("aspect-ratio: 640 / 360");
    } finally {
      renderer.dispose();
    }
  });
});
