import "@pierre/words/styles.css";
import { everforestDark, everforestLight } from "@pierre/highlights/themes";
import { createHighlightsPlugin } from "@pierre/words/highlights";
import { Markdown } from "@pierre/words/react";
import { useEffect, useMemo, useRef } from "react";
import {
  isExternalHref,
  isVaelTaskId,
  type ParsedFileReference,
  parseFileReference,
  parseVaelTaskLink,
  safeMarkdownUrlTransform,
  VAEL_FILE_HASH_PREFIX,
  VAEL_TASK_HASH_PREFIX,
} from "../lib/markdown-file-links.js";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/markdown.module.css";

export type { ParsedFileReference };
export { parseFileReference };

export interface MarkdownViewProps {
  content: string;
  mode?: "static" | "streaming";
  className?: string;
  onOpenFile?: (ref: ParsedFileReference) => void;
  /** Exact known workspace/diff/instruction/skill file paths that inline code spans may link to */
  knownFileRefs?: ReadonlySet<string>;
  /** Active mount slugs for explicit `repos/<slug>/...` inline code references */
  mountedSlugs?: readonly string[];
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

/**
 * Isolated Markdown renderer wrapping @pierre/words (WASM incremental parser)
 * with native CJK support, shared @pierre/highlights syntax highlighting,
 * and optional Side Panel linkage for file links and verified inline file refs.
 */
export function MarkdownView({
  content,
  mode = "static",
  className,
  onOpenFile,
  knownFileRefs,
  mountedSlugs,
}: MarkdownViewProps) {
  const theme = useVaelStore((s) => s.theme);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const onOpenFileRef = useRef(onOpenFile);
  onOpenFileRef.current = onOpenFile;
  const canOpenFile = Boolean(onOpenFile);

  const plugins = useMemo(
    () => ({
      code: createHighlightsPlugin({
        theme: theme === "dark" ? everforestDark : everforestLight,
      }),
    }),
    [theme],
  );

  const urlTransform = useMemo(
    () => (url: string, key: "href" | "src") => safeMarkdownUrlTransform(url, key, canOpenFile),
    [canOpenFile],
  );

  // Enhance rendered DOM: mark file links and verified inline file refs
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-enhance rendered DOM whenever markdown content or known refs change
  useEffect(() => {
    const root = containerRef.current;
    if (!root) return;

    // 1. Tag in-app task deep links, file links, and external links
    const links = root.querySelectorAll<HTMLAnchorElement>('a[data-markdown="a"], a[href]');
    for (const a of links) {
      const href = a.getAttribute("href") ?? "";
      const taskLink = parseVaelTaskLink(href);
      if (taskLink) {
        a.removeAttribute("target");
        a.removeAttribute("rel");
        a.removeAttribute("data-vael-file-link");
        a.setAttribute("data-vael-task-link", "true");
        a.setAttribute(
          "title",
          taskLink.runId
            ? `Open task ${taskLink.taskId} at turn ${taskLink.runId}`
            : `Open task ${taskLink.taskId}`,
        );
      } else if (isExternalHref(href)) {
        a.setAttribute("target", "_blank");
        a.setAttribute("rel", "noopener noreferrer");
        a.removeAttribute("data-vael-file-link");
        a.removeAttribute("data-vael-task-link");
      } else if (canOpenFile) {
        a.removeAttribute("data-vael-task-link");
        const parsed = parseFileReference(href);
        if (parsed) {
          a.setAttribute("data-vael-file-link", "true");
          const lineSuffix = parsed.startLine
            ? parsed.endLine && parsed.endLine !== parsed.startLine
              ? `:${parsed.startLine}-${parsed.endLine}`
              : `:${parsed.startLine}`
            : "";
          a.setAttribute("title", `Open in side panel: ${parsed.path}${lineSuffix}`);
        } else {
          a.removeAttribute("data-vael-file-link");
        }
      } else {
        a.removeAttribute("data-vael-file-link");
        a.removeAttribute("data-vael-task-link");
      }
    }

    // 2. Tag strictly verified inline code task IDs and file references (outside fenced code blocks)
    const codeEls = root.querySelectorAll<HTMLElement>('[data-markdown="code"]');
    for (const el of codeEls) {
      if (el.closest('[data-markdown="code-block"], pre, a')) continue;
      const text = (el.textContent ?? "").trim();
      if (isVaelTaskId(text)) {
        el.removeAttribute("data-vael-file-ref");
        el.setAttribute("data-vael-task-ref", text);
        el.setAttribute("role", "button");
        el.setAttribute("tabindex", "0");
        el.setAttribute("title", `Open task ${text}`);
        continue;
      }
      el.removeAttribute("data-vael-task-ref");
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
  }, [content, knownFileRefs, mountedSlugs, mode, canOpenFile]);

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
        const taskLink =
          href.startsWith(VAEL_TASK_HASH_PREFIX) || parseVaelTaskLink(href)
            ? parseVaelTaskLink(href)
            : null;
        if (taskLink) {
          e.preventDefault();
          e.stopPropagation();
          useVaelStore.getState().selectTask(taskLink.taskId, { runId: taskLink.runId ?? null });
          return;
        }
        const isVaelFileLink =
          href.startsWith(VAEL_FILE_HASH_PREFIX) ||
          (!isExternalHref(href) && !href.startsWith("#"));
        if (isVaelFileLink && onOpenFileRef.current) {
          const parsed = parseFileReference(href);
          if (parsed) {
            e.preventDefault();
            e.stopPropagation();
            onOpenFileRef.current(parsed);
          }
        }
        return;
      }

      const taskRefEl = target.closest<HTMLElement>("[data-vael-task-ref]");
      if (taskRefEl) {
        const refTaskId = taskRefEl.getAttribute("data-vael-task-ref") ?? "";
        if (isVaelTaskId(refTaskId)) {
          e.preventDefault();
          e.stopPropagation();
          useVaelStore.getState().selectTask(refTaskId);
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
      const taskRefEl = target?.closest<HTMLElement>("[data-vael-task-ref]");
      if (taskRefEl) {
        const refTaskId = taskRefEl.getAttribute("data-vael-task-ref") ?? "";
        if (isVaelTaskId(refTaskId)) {
          e.preventDefault();
          useVaelStore.getState().selectTask(refTaskId);
        }
        return;
      }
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
      <Markdown
        mode={mode}
        cjk={true}
        plugins={plugins}
        controls={{ code: { copy: true, download: false } }}
        urlTransform={urlTransform}
      >
        {content}
      </Markdown>
    </div>
  );
}
