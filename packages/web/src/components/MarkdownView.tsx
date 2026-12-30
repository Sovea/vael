import "@pierre/words/styles.css";
import { everforestDark, githubLight } from "@pierre/highlights/themes";
import { createHighlightsPlugin } from "@pierre/words/highlights";
import { type Components, Markdown } from "@pierre/words/react";
import { useT } from "@vael/i18n/react";
import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import {
  fetchTaskImage,
  getCachedTaskImage,
  getCachedTaskImageDimensions,
  recordTaskImageDimensions,
} from "../api/client.js";
import { balanceNestedMarkdownFences } from "../lib/markdown-fences.js";
import {
  isExternalHref,
  isVaelTaskId,
  type ParsedFileReference,
  parseFileReference,
  parseVaelTaskLink,
  resolveMarkdownImageCandidates,
  safeMarkdownUrlTransform,
  transformMarkdownImageTag,
  VAEL_FILE_HASH_PREFIX,
  VAEL_TASK_HASH_PREFIX,
} from "../lib/markdown-file-links.js";
import { useSmoothedStreamingState } from "../lib/streaming-smoother.js";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/markdown.module.css";

export type { ParsedFileReference };
export { parseFileReference };

export interface MarkdownViewProps {
  content: string;
  mode?: "static" | "streaming";
  /** Show the inline vertical bar caret at the active streaming edge. */
  showCaret?: boolean;
  className?: string;
  /** Task ID used to authenticate and resolve inline workspace images */
  taskId?: string | null;
  /** Optional relative base directory (e.g. run cwdScope or previewed Markdown parent dir) */
  baseDir?: string;
  onOpenFile?: (ref: ParsedFileReference) => void;
  /** Exact known workspace/diff/instruction/skill file paths that inline code spans may link to */
  knownFileRefs?: ReadonlySet<string>;
  /** Active mount slugs for explicit `repos/<slug>/...` inline code references */
  mountedSlugs?: readonly string[];
}

function createImageFallbackNode(
  filePath: string,
  alt: string,
  reason: string | null,
  clickable: boolean,
  openInSidePanelTitle: string,
): HTMLSpanElement {
  const el = document.createElement("span");
  el.setAttribute("data-vael-image-fallback", "true");
  el.setAttribute("data-vael-image-path", filePath);
  if (clickable) {
    el.setAttribute("role", "button");
    el.setAttribute("tabindex", "0");
    el.setAttribute("title", openInSidePanelTitle);
  } else if (reason) {
    el.setAttribute("title", reason);
  }

  const labelEl = document.createElement("span");
  labelEl.setAttribute("data-vael-image-fallback-title", "true");
  labelEl.textContent = alt || filePath;
  el.appendChild(labelEl);

  if (alt && alt !== filePath) {
    const pathEl = document.createElement("span");
    pathEl.setAttribute("data-vael-image-fallback-path", "true");
    pathEl.textContent = filePath;
    el.appendChild(pathEl);
  }

  if (reason) {
    const metaEl = document.createElement("span");
    metaEl.setAttribute("data-vael-image-fallback-meta", "true");
    metaEl.textContent = reason;
    el.appendChild(metaEl);
  }

  return el;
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
 * authenticated inline workspace image loading, and Side Panel linkage for
 * file links and verified inline file refs.
 */
export function MarkdownView({
  content,
  mode = "static",
  showCaret = false,
  className,
  taskId,
  baseDir,
  onOpenFile,
  knownFileRefs,
  mountedSlugs,
}: MarkdownViewProps) {
  const { t } = useT();
  const theme = useVaelStore((s) => s.theme);
  const selectedTaskId = useVaelStore((s) => s.selectedTaskId);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const onOpenFileRef = useRef(onOpenFile);
  onOpenFileRef.current = onOpenFile;
  const canOpenFile = Boolean(onOpenFile);
  const effectiveTaskId = taskId !== undefined ? taskId : canOpenFile ? selectedTaskId : null;
  const canResolveLocalImages = Boolean(effectiveTaskId);
  const isStreamingMode = mode === "streaming";
  const { text: renderedContent, isDraining } = useSmoothedStreamingState(content, isStreamingMode);
  const effectiveStreaming = isStreamingMode || isDraining;
  const effectiveMode: "static" | "streaming" = effectiveStreaming ? "streaming" : "static";
  const balancedContent = useMemo(
    () => balanceNestedMarkdownFences(renderedContent, { streaming: effectiveStreaming }),
    [renderedContent, effectiveStreaming],
  );
  const hasMarkdownImage = canResolveLocalImages && balancedContent.includes("![");

  const plugins = useMemo(
    () => ({
      code: createHighlightsPlugin({
        theme: theme === "dark" ? everforestDark : githubLight,
      }),
    }),
    [theme],
  );

  const urlTransform = useMemo(
    () => (url: string, key: "href" | "src") =>
      safeMarkdownUrlTransform(url, key, key === "src" ? canResolveLocalImages : canOpenFile),
    [canOpenFile, canResolveLocalImages],
  );

  const components = useMemo<Components | undefined>(() => {
    if (!hasMarkdownImage || !effectiveTaskId) return undefined;
    return {
      img: (imgHtml: string) =>
        transformMarkdownImageTag(imgHtml, {
          baseDir,
          lookupCached: (candidates) => {
            const hit = getCachedTaskImage(effectiveTaskId, candidates);
            return hit
              ? {
                  src: hit.blobUrl,
                  resolvedPath: hit.resolvedPath,
                  width: hit.width,
                  height: hit.height,
                }
              : null;
          },
          lookupDimensions: (candidates) =>
            getCachedTaskImageDimensions(effectiveTaskId, candidates),
        }),
    };
  }, [hasMarkdownImage, effectiveTaskId, baseDir]);

  // Static-mode DOM enhancement (runs synchronously pre-paint in useLayoutEffect ONLY when
  // settled so streaming never mutates attributes that @pierre/words strips during patchChildren,
  // eliminating the 60fps reflow/scrollTop clamp ping-pong). Visual styling for `#vael-file=` and
  // `#vael-task=` links is driven purely by CSS href selectors during both streaming and static.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-enhance settled DOM when content or refs change
  useLayoutEffect(() => {
    if (effectiveStreaming) return;
    const root = containerRef.current;
    if (!root) return;

    // 1. Tag in-app task deep links, file links, and external links
    const links = root.querySelectorAll<HTMLAnchorElement>('a[data-markdown="a"], a[href]');
    for (const a of links) {
      if (a.hasAttribute("data-markdown-incomplete")) {
        a.removeAttribute("target");
        a.removeAttribute("rel");
        a.removeAttribute("data-vael-file-link");
        a.removeAttribute("data-vael-task-link");
        a.removeAttribute("title");
        continue;
      }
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
            ? t("inspector.markdown.openTaskAtTurn", {
                taskId: taskLink.taskId,
                runId: taskLink.runId,
              })
            : t("inspector.markdown.openTask", { taskId: taskLink.taskId }),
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
          a.setAttribute(
            "title",
            t("inspector.markdown.openInSidePanel", { path: `${parsed.path}${lineSuffix}` }),
          );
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
        el.setAttribute("title", t("inspector.markdown.openTask", { taskId: text }));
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
        el.setAttribute(
          "title",
          t("inspector.markdown.previewInSidePanel", { path: verified.path }),
        );
      } else {
        el.removeAttribute("data-vael-file-ref");
        el.removeAttribute("role");
        el.removeAttribute("tabindex");
      }
    }
  }, [renderedContent, knownFileRefs, mountedSlugs, effectiveStreaming, canOpenFile, t]);

  // Hydrate authenticated inline workspace images (only runs when markdown actually contains images)
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-hydrate image slots when markdown content updates
  useEffect(() => {
    if (!hasMarkdownImage || !effectiveTaskId) return;
    const root = containerRef.current;
    if (!root) return;
    let cancelled = false;

    // 1. Enhance already-hydrated workspace images (from sync cache hits)
    const wireImageDimensions = (img: HTMLImageElement, keys: readonly string[]) => {
      const capture = () => {
        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
          recordTaskImageDimensions(effectiveTaskId, keys, img.naturalWidth, img.naturalHeight);
        }
      };
      if (img.complete && img.naturalWidth > 0) {
        capture();
      } else {
        img.addEventListener("load", capture, { once: true });
      }
    };

    const wireLoadedImage = (
      img: HTMLImageElement,
      resolvedPath: string,
      alt: string,
      candidateKeys: readonly string[] = [resolvedPath],
    ) => {
      wireImageDimensions(img, candidateKeys);
      const clickable = canOpenFile && !img.closest("a");
      if (clickable) {
        img.setAttribute("data-vael-image-clickable", "true");
        img.setAttribute("role", "button");
        img.setAttribute("tabindex", "0");
        if (!img.getAttribute("title")) {
          img.setAttribute(
            "title",
            t("inspector.markdown.inspectInSidePanel", { path: resolvedPath }),
          );
        }
      } else {
        img.removeAttribute("data-vael-image-clickable");
        img.removeAttribute("role");
        img.removeAttribute("tabindex");
      }
      img.onerror = () => {
        if (!img.isConnected) return;
        img.replaceWith(
          createImageFallbackNode(
            resolvedPath,
            alt,
            t("inspector.markdown.previewUnavailable"),
            clickable,
            t("inspector.markdown.openInSidePanel", { path: resolvedPath }),
          ),
        );
      };
    };

    const hydratedImgs = root.querySelectorAll<HTMLImageElement>("img[data-vael-image-path]");
    for (const img of hydratedImgs) {
      const resolvedPath = img.getAttribute("data-vael-image-path") ?? "";
      if (resolvedPath) {
        wireLoadedImage(img, resolvedPath, img.getAttribute("alt") ?? "", [resolvedPath]);
      }
    }

    // 2. Hydrate pending workspace image slots via authenticated task file API
    const slots = root.querySelectorAll<HTMLElement>('[data-vael-image-slot="loading"]');
    for (const slot of slots) {
      const rawPath = slot.getAttribute("data-vael-image-raw") ?? "";
      const alt = slot.getAttribute("data-vael-image-alt") ?? "";
      const customTitle = slot.getAttribute("data-vael-image-title");
      const candidates = resolveMarkdownImageCandidates(rawPath, baseDir);
      if (candidates.length === 0) continue;

      void fetchTaskImage(effectiveTaskId, candidates)
        .then((entry) => {
          if (cancelled || !slot.isConnected) return;
          const img = document.createElement("img");
          img.setAttribute("data-markdown", "img");
          img.setAttribute("src", entry.blobUrl);
          img.setAttribute("alt", alt);
          if (customTitle) {
            img.setAttribute("title", customTitle);
          }
          const knownDims =
            entry.width && entry.height
              ? { width: entry.width, height: entry.height }
              : getCachedTaskImageDimensions(effectiveTaskId, [...candidates, entry.resolvedPath]);
          if (knownDims && knownDims.width > 0 && knownDims.height > 0) {
            img.setAttribute("width", String(knownDims.width));
            img.setAttribute("height", String(knownDims.height));
          }
          img.setAttribute("data-vael-image-path", entry.resolvedPath);
          img.setAttribute("data-vael-image-state", "loaded");
          img.setAttribute("loading", "lazy");
          const dimKeys = [candidates.join("|"), ...candidates, entry.resolvedPath];
          const parentLink = slot.closest("a");
          slot.replaceWith(img);
          if (!parentLink) {
            wireLoadedImage(img, entry.resolvedPath, alt, dimKeys);
          } else {
            wireImageDimensions(img, dimKeys);
            img.onerror = () => {
              if (!img.isConnected) return;
              img.replaceWith(
                createImageFallbackNode(
                  entry.resolvedPath,
                  alt,
                  t("inspector.markdown.previewUnavailable"),
                  false,
                  t("inspector.markdown.openInSidePanel", { path: entry.resolvedPath }),
                ),
              );
            };
          }
        })
        .catch((err: unknown) => {
          if (cancelled || !slot.isConnected) return;
          // While streaming, the file may still be written; retry automatically once static
          if (effectiveStreaming) return;
          const fallbackPath = candidates[0] ?? rawPath;
          const message = err instanceof Error ? err.message : "Image unavailable";
          const shortReason = /not found/i.test(message)
            ? t("inspector.markdown.imageNotFound")
            : /limit/i.test(message)
              ? t("inspector.markdown.imageTooLarge")
              : t("inspector.markdown.imageUnavailable");
          const clickable = canOpenFile && !slot.closest("a");
          slot.replaceWith(
            createImageFallbackNode(
              fallbackPath,
              alt,
              shortReason,
              clickable,
              t("inspector.markdown.openInSidePanel", { path: fallbackPath }),
            ),
          );
        });
    }

    return () => {
      cancelled = true;
    };
  }, [
    renderedContent,
    hasMarkdownImage,
    effectiveStreaming,
    canOpenFile,
    effectiveTaskId,
    baseDir,
    t,
  ]);

  // Delegated click & keyboard handler for file links, inline refs, and workspace images
  useEffect(() => {
    const root = containerRef.current;
    if (!root) return;

    const onClick = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;

      const anchor = target.closest<HTMLAnchorElement>("a[href]");
      if (anchor) {
        if (anchor.hasAttribute("data-markdown-incomplete")) {
          e.preventDefault();
          return;
        }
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
        if (isExternalHref(href) && anchor.getAttribute("target") !== "_blank") {
          e.preventDefault();
          e.stopPropagation();
          window.open(href, "_blank", "noopener,noreferrer");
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

      const imageEl = target.closest<HTMLElement>(
        'img[data-vael-image-clickable="true"], [data-vael-image-fallback="true"][role="button"]',
      );
      if (imageEl && onOpenFileRef.current) {
        const imagePath = imageEl.getAttribute("data-vael-image-path") ?? "";
        if (imagePath) {
          e.preventDefault();
          e.stopPropagation();
          onOpenFileRef.current({ path: imagePath });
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
      const imageEl = target?.closest<HTMLElement>(
        'img[data-vael-image-clickable="true"], [data-vael-image-fallback="true"][role="button"]',
      );
      if (imageEl && onOpenFileRef.current) {
        const imagePath = imageEl.getAttribute("data-vael-image-path") ?? "";
        if (imagePath) {
          e.preventDefault();
          onOpenFileRef.current({ path: imagePath });
        }
        return;
      }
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

  const streamingAnimation = useMemo(
    () => (effectiveStreaming ? { animation: "fadeIn" as const, duration: 120 } : false),
    [effectiveStreaming],
  );

  return (
    <div
      ref={containerRef}
      className={className ? `${styles.markdown} ${className}` : styles.markdown}
    >
      <Markdown
        mode={effectiveMode}
        isAnimating={effectiveStreaming}
        animated={streamingAnimation}
        caret={isStreamingMode && showCaret ? "block" : undefined}
        parseIncompleteMarkdown={effectiveStreaming}
        cjk={true}
        plugins={plugins}
        components={components}
        controls={{ code: { copy: true, download: false } }}
        urlTransform={urlTransform}
      >
        {balancedContent}
      </Markdown>
    </div>
  );
}
