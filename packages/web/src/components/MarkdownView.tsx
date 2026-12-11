import "@pierre/words/styles.css";
import { everforestDark, everforestLight } from "@pierre/highlights/themes";
import { createHighlightsPlugin } from "@pierre/words/highlights";
import { Markdown } from "@pierre/words/react";
import { useEffect, useMemo, useRef } from "react";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/markdown.module.css";

export interface ParsedFileReference {
  path: string;
  startLine?: number;
  endLine?: number;
}

export interface MarkdownViewProps {
  content: string;
  mode?: "static" | "streaming";
  className?: string;
  onOpenFile?: (ref: ParsedFileReference) => void;
  onOpenSnippet?: (snippet: { content: string; language: string; title: string }) => void;
  /** Exact known workspace/diff/instruction/skill file paths that inline code spans may link to */
  knownFileRefs?: ReadonlySet<string>;
  /** Active mount slugs for explicit `repos/<slug>/...` inline code references */
  mountedSlugs?: readonly string[];
}

function isExternalHref(raw: string): boolean {
  return /^(https?:|mailto:|tel:)/i.test(raw.trim());
}

function safeMarkdownUrlTransform(url: string, key: "href" | "src"): string | null {
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (/^(javascript|vbscript|data):/i.test(trimmed)) {
    return null;
  }
  if (key === "src" && /^file:/i.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export function parseFileReference(rawInput: string): ParsedFileReference | null {
  let raw = rawInput.trim();
  if (!raw || isExternalHref(raw) || raw.startsWith("#")) return null;

  let startLine: number | undefined;
  let endLine: number | undefined;

  // Match #L10 or #L10-L25 or #L10-25
  const hashLineMatch = /#L(\d+)(?:-L?(\d+))?$/i.exec(raw);
  if (hashLineMatch?.[1]) {
    startLine = Number.parseInt(hashLineMatch[1], 10);
    if (hashLineMatch[2]) {
      endLine = Number.parseInt(hashLineMatch[2], 10);
    }
    raw = raw.slice(0, hashLineMatch.index);
  } else {
    // Strip any non-line hash fragment
    const hashIdx = raw.indexOf("#");
    if (hashIdx !== -1) {
      raw = raw.slice(0, hashIdx);
    }
    // Match trailing :42 or :42-58 (avoiding Windows drive letter like C:\)
    const colonLineMatch = /:(\d+)(?:-(\d+))?$/.exec(raw);
    if (colonLineMatch?.[1] && colonLineMatch.index > 1) {
      startLine = Number.parseInt(colonLineMatch[1], 10);
      if (colonLineMatch[2]) {
        endLine = Number.parseInt(colonLineMatch[2], 10);
      }
      raw = raw.slice(0, colonLineMatch.index);
    }
  }

  if (raw.startsWith("file://")) {
    try {
      raw = decodeURIComponent(raw.replace(/^file:\/\//i, ""));
    } catch {
      raw = raw.replace(/^file:\/\//i, "");
    }
  }

  raw = raw.trim();
  if (!raw) return null;

  if (startLine !== undefined && endLine !== undefined && endLine < startLine) {
    const tmp = startLine;
    startLine = endLine;
    endLine = tmp;
  }

  return { path: raw, startLine, endLine };
}

function isVerifiedInlineFileRef(
  rawText: string,
  knownFileRefs?: ReadonlySet<string>,
  mountedSlugs?: readonly string[],
): ParsedFileReference | null {
  const parsed = parseFileReference(rawText);
  if (!parsed) return null;
  const cleanPath = parsed.path.replace(/^\.\//, "");

  if (knownFileRefs?.has(cleanPath)) {
    return { ...parsed, path: cleanPath };
  }
  if (mountedSlugs && mountedSlugs.length > 0) {
    for (const slug of mountedSlugs) {
      if (cleanPath.startsWith(`repos/${slug}/`) && cleanPath.length > `repos/${slug}/`.length) {
        return { ...parsed, path: cleanPath };
      }
    }
  }
  return null;
}

function extractCodeBlockInfo(blockEl: HTMLElement): { content: string; language: string } {
  const codeEl = blockEl.querySelector("code");
  const content = (codeEl?.textContent ?? blockEl.textContent ?? "").replace(/\n$/, "");
  const dataLang =
    blockEl.getAttribute("data-language") ?? codeEl?.getAttribute("data-language") ?? "";
  if (dataLang.trim()) {
    return { content, language: dataLang.trim() };
  }
  const className = codeEl?.className ?? blockEl.className ?? "";
  const match = /language-([a-z0-9_+-]+)/i.exec(className);
  return { content, language: match?.[1] ?? "text" };
}

/**
 * Isolated Markdown renderer wrapping @pierre/words (WASM incremental parser)
 * with native CJK support, shared @pierre/highlights syntax highlighting,
 * and optional Side Panel linkage for file links, verified file refs, and code blocks.
 */
export function MarkdownView({
  content,
  mode = "static",
  className,
  onOpenFile,
  onOpenSnippet,
  knownFileRefs,
  mountedSlugs,
}: MarkdownViewProps) {
  const theme = useVaelStore((s) => s.theme);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const onOpenFileRef = useRef(onOpenFile);
  const onOpenSnippetRef = useRef(onOpenSnippet);
  onOpenFileRef.current = onOpenFile;
  onOpenSnippetRef.current = onOpenSnippet;

  const plugins = useMemo(
    () => ({
      code: createHighlightsPlugin({
        theme: theme === "dark" ? everforestDark : everforestLight,
      }),
    }),
    [theme],
  );

  // Enhance rendered DOM: mark file links, verified inline file refs, and code block hover actions
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-enhance rendered DOM whenever markdown content or known refs change
  useEffect(() => {
    const root = containerRef.current;
    if (!root) return;

    const canOpenFile = Boolean(onOpenFileRef.current);
    const canOpenSnippet = Boolean(onOpenSnippetRef.current);

    // 1. Tag file links vs external links
    const links = root.querySelectorAll<HTMLAnchorElement>('a[data-markdown="a"], a[href]');
    for (const a of links) {
      const href = a.getAttribute("href") ?? "";
      if (isExternalHref(href)) {
        a.setAttribute("target", "_blank");
        a.setAttribute("rel", "noopener noreferrer");
        a.removeAttribute("data-vael-file-link");
      } else if (canOpenFile && parseFileReference(href)) {
        a.setAttribute("data-vael-file-link", "true");
        a.setAttribute("title", `Open in side panel: ${href}`);
      }
    }

    // 2. Tag strictly verified inline code file references (outside fenced code blocks)
    const codeEls = root.querySelectorAll<HTMLElement>('[data-markdown="code"]');
    for (const el of codeEls) {
      if (el.closest('[data-markdown="code-block"], pre, a')) continue;
      const text = (el.textContent ?? "").trim();
      const verified =
        canOpenFile && text.length > 0 && text.length < 240
          ? isVerifiedInlineFileRef(text, knownFileRefs, mountedSlugs)
          : null;
      if (verified) {
        el.setAttribute("data-vael-file-ref", text);
        el.setAttribute("role", "button");
        el.setAttribute("tabindex", "0");
        el.setAttribute("title", `Preview ${verified.path} in side panel`);
      } else {
        el.removeAttribute("data-vael-file-ref");
        el.removeAttribute("role");
        el.removeAttribute("tabindex");
      }
    }

    // 3. Inject subtle hover action buttons (Copy + Open in panel) onto fenced code blocks
    if (canOpenSnippet) {
      const blocks = root.querySelectorAll<HTMLElement>('[data-markdown="code-block"]');
      let blockIdx = 0;
      for (const block of blocks) {
        blockIdx += 1;
        if (block.querySelector(".vael-code-actions")) continue;
        const idxSnapshot = blockIdx;
        const bar = document.createElement("div");
        bar.className = "vael-code-actions";

        const copyBtn = document.createElement("button");
        copyBtn.type = "button";
        copyBtn.className = "vael-code-action-btn";
        copyBtn.textContent = "Copy";
        copyBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          const { content: codeText } = extractCodeBlockInfo(block);
          void navigator.clipboard.writeText(codeText).then(() => {
            copyBtn.textContent = "Copied";
            window.setTimeout(() => {
              copyBtn.textContent = "Copy";
            }, 1400);
          });
        });

        const openBtn = document.createElement("button");
        openBtn.type = "button";
        openBtn.className = "vael-code-action-btn";
        openBtn.textContent = "Open in panel";
        openBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          const { content: codeText, language } = extractCodeBlockInfo(block);
          onOpenSnippetRef.current?.({
            content: codeText,
            language,
            title: language !== "text" ? `Snippet (${language})` : `Snippet #${idxSnapshot}`,
          });
        });

        bar.appendChild(copyBtn);
        bar.appendChild(openBtn);
        block.appendChild(bar);
      }
    }
  }, [content, knownFileRefs, mountedSlugs, mode]);

  // Delegated click & keyboard handler for file links and verified inline file refs
  useEffect(() => {
    const root = containerRef.current;
    if (!root) return;

    const onClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;

      const anchor = target.closest<HTMLAnchorElement>("a[href]");
      if (anchor) {
        const href = anchor.getAttribute("href") ?? "";
        if (!isExternalHref(href) && onOpenFileRef.current) {
          const parsed = parseFileReference(href);
          if (parsed) {
            e.preventDefault();
            e.stopPropagation();
            onOpenFileRef.current(parsed);
          }
        }
        return;
      }

      const fileCode = target.closest<HTMLElement>("[data-vael-file-ref]");
      if (fileCode && onOpenFileRef.current) {
        const refRaw = fileCode.getAttribute("data-vael-file-ref") ?? "";
        const parsed = parseFileReference(refRaw);
        if (parsed) {
          e.preventDefault();
          e.stopPropagation();
          onOpenFileRef.current(parsed);
        }
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      const target = e.target as HTMLElement | null;
      const fileCode = target?.closest<HTMLElement>("[data-vael-file-ref]");
      if (fileCode && onOpenFileRef.current) {
        const parsed = parseFileReference(fileCode.getAttribute("data-vael-file-ref") ?? "");
        if (parsed) {
          e.preventDefault();
          onOpenFileRef.current(parsed);
        }
      }
    };

    root.addEventListener("click", onClick);
    root.addEventListener("keydown", onKeyDown);
    return () => {
      root.removeEventListener("click", onClick);
      root.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  return (
    <div
      ref={containerRef}
      className={className ? `${styles.markdown} ${className}` : styles.markdown}
    >
      <Markdown mode={mode} cjk={true} plugins={plugins} urlTransform={safeMarkdownUrlTransform}>
        {content}
      </Markdown>
    </div>
  );
}
