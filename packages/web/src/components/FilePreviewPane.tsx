import { File as PierreFile } from "@pierre/diffs/react";
import type { NodeReadTaskFileResult, TaskDetail, TaskRepoDiff } from "@vael/shared";
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  FileCode2,
  FileDiff,
  FileText,
  FolderOpen,
  Globe,
  Image as ImageIcon,
  Maximize2,
  Minimize2,
  RefreshCw,
  Terminal,
  Wrench,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type CachedTaskImageEntry,
  downloadTaskFile,
  fetchTaskImage,
  getCachedTaskImage,
  invalidateTaskImageCache,
  isPreviewableImagePath,
  vaelApi,
} from "../api/client.js";
import { useHost } from "../host/index.js";
import { getParentDirectory, resolveRelativeFileReference } from "../lib/markdown-file-links.js";
import { isLocalMachine } from "../lib/providers.js";
import { type InspectorPreviewPayload, useVaelStore } from "../store/vael-store.js";
import styles from "../styles/file-preview.module.css";
import ui from "../styles/ui.module.css";
import { toast } from "../ui/index.js";
import { MarkdownView } from "./MarkdownView.js";

function formatFullToolText(val: unknown): string | null {
  if (val === undefined || val === null) return null;
  if (typeof val === "string") return val || null;
  try {
    return JSON.stringify(val, null, 2);
  } catch {
    return String(val);
  }
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

type RichPreviewKind = "markdown" | "html";

function getRichPreviewKind(p: string): RichPreviewKind | null {
  const lower = p.toLowerCase();
  if (lower.endsWith(".md") || lower.endsWith(".markdown") || lower.endsWith(".mdx")) {
    return "markdown";
  }
  if (lower.endsWith(".html") || lower.endsWith(".htm")) {
    return "html";
  }
  return null;
}

function fileBasename(filePath: string): string {
  return filePath.split(/[\\/]/).filter(Boolean).pop() ?? filePath;
}

function fileExtensionMonogram(filePath: string): string {
  const base = fileBasename(filePath);
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx > 0 && dotIdx < base.length - 1) {
    const ext = base.slice(dotIdx).toLowerCase();
    return ext.length <= 6 ? ext : ext.slice(0, 6);
  }
  return ".bin";
}

function cachedImageToFileResult(
  taskId: string,
  entry: CachedTaskImageEntry,
): NodeReadTaskFileResult {
  return {
    taskId,
    displayPath: entry.resolvedPath,
    absolutePath: entry.resolvedPath,
    mountSlug: entry.mountSlug ?? null,
    repoRelativePath: entry.repoRelativePath ?? null,
    kind: "image",
    mimeType: entry.mimeType,
    sizeBytes: entry.sizeBytes,
    truncated: false,
    content: entry.blobUrl,
  };
}

export function FilePreviewPane({
  task,
  payload,
  taskDiffs,
  onOpenFile,
}: {
  task: TaskDetail;
  payload: InspectorPreviewPayload;
  taskDiffs: TaskRepoDiff[];
  onOpenFile?: (ref: { path: string; startLine?: number; endLine?: number }) => void;
}) {
  const theme = useVaelStore((s) => s.theme);
  const openDiffForFile = useVaelStore((s) => s.openDiffForFile);
  const nodes = useVaelStore((s) => s.nodes);
  const host = useHost();

  const [fileData, setFileData] = useState<NodeReadTaskFileResult | null>(null);
  const canOpenExternally = useMemo(() => {
    if (!host.capabilities.openInExternalApp || !fileData?.absolutePath) return false;
    const mount = fileData.mountSlug
      ? task.mounts.find((m) => m.mountSlug === fileData.mountSlug)
      : undefined;
    const targetNodeId = mount?.nodeId ?? task.preferredNodeId;
    if (!targetNodeId) return true;
    const node = nodes.find((n) => n.id === targetNodeId);
    return !node || isLocalMachine(node);
  }, [host.capabilities.openInExternalApp, fileData, task.mounts, task.preferredNodeId, nodes]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"preview" | "source">("preview");
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [downloadedRecently, setDownloadedRecently] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const scrolledLineRef = useRef<string | null>(null);
  const loadSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const filePayload = payload.kind === "file" ? payload : null;

  const loadFile = useCallback(
    async (options?: { forceReload?: boolean }) => {
      if (!filePayload) return;
      const forceReload = Boolean(options?.forceReload);
      const isImage = isPreviewableImagePath(filePayload.filePath);

      if (isImage && !forceReload) {
        const cached = getCachedTaskImage(filePayload.taskId, [filePayload.filePath]);
        if (cached) {
          abortRef.current?.abort();
          abortRef.current = null;
          loadSeqRef.current += 1;
          setError(null);
          setLoading(false);
          setFileData(cachedImageToFileResult(filePayload.taskId, cached));
          return;
        }
      }

      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const seq = ++loadSeqRef.current;

      setLoading(true);
      setError(null);
      if (!forceReload) {
        setFileData(null);
      }

      try {
        if (isImage) {
          const entry = await fetchTaskImage(filePayload.taskId, [filePayload.filePath], {
            forceReload,
          });
          if (loadSeqRef.current !== seq) return;
          setFileData(cachedImageToFileResult(filePayload.taskId, entry));
          return;
        }

        const res = await vaelApi.readTaskFile(
          filePayload.taskId,
          { filePath: filePayload.filePath },
          { signal: controller.signal },
        );
        if (loadSeqRef.current !== seq) return;
        setFileData(res.file);
      } catch (err) {
        if (loadSeqRef.current !== seq || controller.signal.aborted) return;
        setFileData(null);
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (loadSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [filePayload],
  );

  useEffect(() => {
    if (filePayload) {
      // If user explicitly jumped to a line in a rich-previewable file, open in source mode so the line highlight is visible
      if (getRichPreviewKind(filePayload.filePath)) {
        setViewMode(filePayload.startLine ? "source" : "preview");
      }
      setExpanded(false);
      scrolledLineRef.current = null;
      void loadFile();
    } else {
      abortRef.current?.abort();
      abortRef.current = null;
      loadSeqRef.current += 1;
      setFileData(null);
      setError(null);
      setLoading(false);
      setExpanded(false);
    }
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [filePayload, loadFile]);

  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setExpanded(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [expanded]);

  const markdownBaseDir = useMemo(
    () => (fileData?.displayPath ? getParentDirectory(fileData.displayPath) : undefined),
    [fileData?.displayPath],
  );
  const handleMarkdownOpenFile = useMemo(
    () =>
      onOpenFile
        ? (ref: { path: string; startLine?: number; endLine?: number }) =>
            onOpenFile(resolveRelativeFileReference(ref, markdownBaseDir))
        : undefined,
    [onOpenFile, markdownBaseDir],
  );

  const matchingDiff = useMemo(() => {
    if (!fileData?.repoRelativePath) return null;
    for (const repo of taskDiffs) {
      if (fileData.mountSlug && repo.mountSlug !== fileData.mountSlug) continue;
      if (repo.files.some((f) => f.path === fileData.repoRelativePath)) {
        return { mountSlug: repo.mountSlug, filePath: fileData.repoRelativePath };
      }
    }
    return null;
  }, [fileData, taskDiffs]);

  const scrollTargetKey =
    filePayload?.startLine && fileData
      ? `${fileData.displayPath}:${filePayload.startLine}:${filePayload.endLine ?? filePayload.startLine}`
      : null;

  const scrollToHighlightedLine = useCallback(
    (rootNode: HTMLElement) => {
      if (!filePayload?.startLine || !scrollTargetKey) return;
      if (scrolledLineRef.current === scrollTargetKey) return;
      const targetLine = filePayload.startLine;
      const lineEl =
        rootNode.shadowRoot?.querySelector<HTMLElement>(`[data-line="${targetLine}"]`) ??
        rootNode.querySelector<HTMLElement>(`[data-line="${targetLine}"]`);
      if (lineEl) {
        scrolledLineRef.current = scrollTargetKey;
        lineEl.scrollIntoView({ block: "center", behavior: "auto" });
      }
    },
    [filePayload?.startLine, scrollTargetKey],
  );

  const scrollToHighlightedLineRef = useRef(scrollToHighlightedLine);
  scrollToHighlightedLineRef.current = scrollToHighlightedLine;

  const pierreFile = useMemo(
    () =>
      fileData && fileData.kind === "text"
        ? {
            name: fileData.displayPath,
            contents: fileData.content ?? "",
          }
        : null,
    [fileData],
  );

  const pierreOptions = useMemo(
    () => ({
      preferredHighlighter: "highlights" as const,
      themeType: theme,
      disableFileHeader: true,
      overflow: "scroll" as const,
      onPostRender: (node: HTMLElement) => scrollToHighlightedLineRef.current(node),
    }),
    [theme],
  );

  async function handleCopyText(text: string, label?: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      if (label) {
        toast.success(label);
      }
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Ignore clipboard failure
    }
  }

  async function handleDownloadFile() {
    if (!filePayload || downloading) return;
    const targetPath = fileData?.displayPath ?? filePayload.filePath;
    setDownloading(true);
    try {
      const result = await downloadTaskFile(filePayload.taskId, targetPath, {
        sizeBytes: fileData?.sizeBytes ?? null,
      });
      setDownloadedRecently(true);
      toast.success(
        `Downloaded ${result.filename}`,
        result.sizeBytes !== null ? formatByteSize(result.sizeBytes) : undefined,
      );
      window.setTimeout(() => setDownloadedRecently(false), 1600);
    } catch (err) {
      toast.error("Failed to download file", err instanceof Error ? err.message : String(err));
    } finally {
      setDownloading(false);
    }
  }

  const [hydratedToolOutput, setHydratedToolOutput] = useState<{
    key: string;
    inputText: string | null;
    outputText: string | null;
  } | null>(null);
  const [loadingFullTool, setLoadingFullTool] = useState(false);

  const toolHydrationKey =
    payload.kind === "tool_output" && payload.truncated && payload.runId && payload.toolId
      ? `${payload.runId}:${payload.toolId}`
      : null;

  useEffect(() => {
    if (
      payload.kind !== "tool_output" ||
      !payload.truncated ||
      !payload.runId ||
      !payload.toolId ||
      !toolHydrationKey
    ) {
      setLoadingFullTool(false);
      return;
    }
    const controller = new AbortController();
    setLoadingFullTool(true);
    void vaelApi
      .getRunToolCall(payload.runId, payload.toolId, { signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted) return;
        setHydratedToolOutput({
          key: toolHydrationKey,
          inputText: formatFullToolText(res.tool.input),
          outputText: formatFullToolText(res.tool.output),
        });
      })
      .catch(() => {
        // Keep truncated preview text if full fetch fails or aborts
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoadingFullTool(false);
        }
      });
    return () => {
      controller.abort();
    };
  }, [payload, toolHydrationKey]);

  // --- Tool Output Preview ---
  if (payload.kind === "tool_output") {
    const resolvedToolInput =
      hydratedToolOutput && hydratedToolOutput.key === toolHydrationKey
        ? hydratedToolOutput.inputText
        : payload.inputText;
    const resolvedToolOutput =
      hydratedToolOutput && hydratedToolOutput.key === toolHydrationKey
        ? hydratedToolOutput.outputText
        : payload.outputText;
    const combinedCopy = [
      resolvedToolInput ? `Input:\n${resolvedToolInput}` : null,
      resolvedToolOutput ? `Output:\n${resolvedToolOutput}` : null,
    ]
      .filter(Boolean)
      .join("\n\n");

    return (
      <div className={styles.pane}>
        <div className={styles.header}>
          <div className={styles.pathMeta}>
            <Wrench size={13} color="var(--text-muted)" style={{ flexShrink: 0 }} />
            <span className={styles.breadcrumb}>{payload.toolName}</span>
            <span
              className={ui.badge}
              data-tone={
                payload.status === "completed"
                  ? "review"
                  : payload.status === "failed"
                    ? "failed"
                    : "active"
              }
            >
              {payload.status}
            </span>
          </div>
          <div className={styles.headerActions}>
            {combinedCopy && (
              <button
                type="button"
                className={`${ui.btn} ${ui.btnGhost}`}
                style={{ padding: "4px 8px", fontSize: 11.5 }}
                onClick={() => void handleCopyText(combinedCopy)}
              >
                {copied ? <Check size={12} /> : <Copy size={12} />}
                {copied ? "Copied" : "Copy"}
              </button>
            )}
          </div>
        </div>
        <div className={styles.scroll}>
          <div className={styles.toolSection}>
            {loadingFullTool && (
              <div style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                Loading full tool payload…
              </div>
            )}
            {resolvedToolInput && (
              <div className={styles.toolBlock}>
                <div className={styles.toolBlockHeader}>
                  <span>Input</span>
                </div>
                <pre className={styles.toolPre}>{resolvedToolInput}</pre>
              </div>
            )}
            {resolvedToolOutput && (
              <div className={styles.toolBlock}>
                <div className={styles.toolBlockHeader}>
                  <span>Output</span>
                </div>
                <pre className={styles.toolPre}>{resolvedToolOutput}</pre>
              </div>
            )}
            {!resolvedToolInput && !resolvedToolOutput && !loadingFullTool && (
              <div className={ui.emptyState}>No input or output recorded for this tool call.</div>
            )}
          </div>
        </div>
      </div>
    );
  }

  // --- File Preview ---
  const richPreviewKind =
    fileData && fileData.kind === "text" ? getRichPreviewKind(fileData.displayPath) : null;
  const showRichToggle = richPreviewKind !== null;
  const isHtmlPreviewActive = richPreviewKind === "html" && viewMode === "preview";
  const selectedLines =
    filePayload?.startLine !== undefined
      ? {
          start: filePayload.startLine,
          end: filePayload.endLine ?? filePayload.startLine,
        }
      : null;

  const lineLabel =
    selectedLines !== null
      ? selectedLines.end > selectedLines.start
        ? `L${selectedLines.start}–${selectedLines.end}`
        : `L${selectedLines.start}`
      : null;

  return (
    <div className={styles.pane} data-expanded={expanded ? "true" : undefined}>
      <div className={styles.header}>
        <div className={styles.pathMeta}>
          {fileData?.kind === "image" ? (
            <ImageIcon size={13} color="var(--text-muted)" style={{ flexShrink: 0 }} />
          ) : richPreviewKind === "html" ? (
            <Globe size={13} color="var(--text-muted)" style={{ flexShrink: 0 }} />
          ) : richPreviewKind === "markdown" ? (
            <FileText size={13} color="var(--text-muted)" style={{ flexShrink: 0 }} />
          ) : (
            <FileCode2 size={13} color="var(--text-muted)" style={{ flexShrink: 0 }} />
          )}
          <span
            className={styles.breadcrumb}
            title={fileData?.displayPath ?? filePayload?.filePath}
          >
            {fileData?.displayPath ?? filePayload?.filePath}
          </span>
          {lineLabel && <span className={styles.linePill}>{lineLabel}</span>}
        </div>

        <div className={styles.headerActions}>
          {matchingDiff && (
            <button
              type="button"
              className={ui.btn}
              style={{ padding: "3px 8px", fontSize: 11.5 }}
              onClick={() =>
                openDiffForFile(task.id, matchingDiff.filePath, matchingDiff.mountSlug)
              }
            >
              <FileDiff size={12} /> View diff
            </button>
          )}

          {showRichToggle && (
            <div className={styles.segmented}>
              <button
                type="button"
                className={styles.segBtn}
                data-active={viewMode === "preview" ? "true" : "false"}
                onClick={() => setViewMode("preview")}
              >
                Preview
              </button>
              <button
                type="button"
                className={styles.segBtn}
                data-active={viewMode === "source" ? "true" : "false"}
                onClick={() => setViewMode("source")}
              >
                Source
              </button>
            </div>
          )}

          {isHtmlPreviewActive && (
            <button
              type="button"
              className={
                expanded ? `${ui.btn} ${styles.exitFullscreenBtn}` : `${ui.btn} ${ui.btnGhost}`
              }
              style={expanded ? undefined : { padding: "4px 6px" }}
              title={expanded ? "Exit full screen (Esc)" : "Expand preview"}
              aria-label={expanded ? "Exit full screen" : "Expand preview"}
              onClick={() => setExpanded((prev) => !prev)}
            >
              {expanded ? (
                <>
                  <Minimize2 size={12} />
                  <span>Exit</span>
                </>
              ) : (
                <Maximize2 size={12} />
              )}
            </button>
          )}

          {fileData?.kind === "text" && fileData.content !== null && (
            <button
              type="button"
              className={`${ui.btn} ${ui.btnGhost}`}
              style={{ padding: "4px 6px", fontSize: 11.5 }}
              title="Copy file contents"
              onClick={() => void handleCopyText(fileData.content ?? "")}
            >
              {copied ? <Check size={12} /> : <Copy size={12} />}
            </button>
          )}

          {fileData && canOpenExternally && (
            <>
              {host.openInEditor && (
                <button
                  type="button"
                  className={`${ui.btn} ${ui.btnGhost}`}
                  style={{ padding: "4px 6px" }}
                  title="Open in external editor"
                  aria-label="Open in external editor"
                  onClick={() => {
                    void host
                      .openInEditor?.({
                        path: fileData.absolutePath,
                        ...(selectedLines ? { line: selectedLines.start } : {}),
                      })
                      .catch((err: unknown) => {
                        toast.error(
                          "Unable to open editor",
                          err instanceof Error ? err.message : String(err),
                        );
                      });
                  }}
                >
                  <ExternalLink size={12} />
                </button>
              )}
              {host.revealInFileManager && (
                <button
                  type="button"
                  className={`${ui.btn} ${ui.btnGhost}`}
                  style={{ padding: "4px 6px" }}
                  title={
                    host.capabilities.platform === "macos"
                      ? "Reveal in Finder"
                      : "Reveal in File Explorer"
                  }
                  aria-label="Reveal in file manager"
                  onClick={() => {
                    void host.revealInFileManager?.(fileData.absolutePath).catch((err: unknown) => {
                      toast.error(
                        "Unable to reveal file",
                        err instanceof Error ? err.message : String(err),
                      );
                    });
                  }}
                >
                  <FolderOpen size={12} />
                </button>
              )}
              {host.openInTerminal && (
                <button
                  type="button"
                  className={`${ui.btn} ${ui.btnGhost}`}
                  style={{ padding: "4px 6px" }}
                  title="Open folder in terminal"
                  aria-label="Open folder in terminal"
                  onClick={() => {
                    void host.openInTerminal?.(fileData.absolutePath).catch((err: unknown) => {
                      toast.error(
                        "Unable to open terminal",
                        err instanceof Error ? err.message : String(err),
                      );
                    });
                  }}
                >
                  <Terminal size={12} />
                </button>
              )}
            </>
          )}

          {fileData && (
            <button
              type="button"
              className={`${ui.btn} ${ui.btnGhost} ${downloadedRecently ? styles.downloadDoneBtn : ""}`}
              style={{ padding: "4px 6px" }}
              title="Download file"
              aria-label="Download file"
              disabled={downloading}
              onClick={() => void handleDownloadFile()}
            >
              {downloadedRecently ? <Check size={12} /> : <Download size={12} />}
            </button>
          )}

          <button
            type="button"
            className={`${ui.btn} ${ui.btnGhost}`}
            style={{ padding: "4px 6px" }}
            title="Reload file"
            disabled={loading}
            onClick={() => {
              if (filePayload) {
                if (isPreviewableImagePath(filePayload.filePath)) {
                  invalidateTaskImageCache(filePayload.taskId, filePayload.filePath);
                  if (fileData?.displayPath && fileData.displayPath !== filePayload.filePath) {
                    invalidateTaskImageCache(filePayload.taskId, fileData.displayPath);
                  }
                } else {
                  invalidateTaskImageCache(filePayload.taskId);
                }
              }
              void loadFile({ forceReload: true });
            }}
          >
            <RefreshCw size={12} />
          </button>
        </div>
      </div>

      {fileData?.truncated && (
        <div className={styles.noticeBanner}>
          File exceeds preview limit ({formatByteSize(fileData.sizeBytes)}). Showing the first slice
          only.
        </div>
      )}

      <div
        ref={scrollRef}
        className={styles.scroll}
        data-fill={isHtmlPreviewActive ? "true" : undefined}
      >
        {loading && !fileData ? (
          <div className={ui.emptyState}>Loading file...</div>
        ) : error ? (
          <div className={ui.emptyState} style={{ color: "var(--status-failed)" }}>
            <span>{error}</span>
          </div>
        ) : !fileData ? (
          <div className={ui.emptyState}>Select a file to preview.</div>
        ) : fileData.kind === "image" && fileData.content ? (
          <div className={styles.imageFrame}>
            <img
              src={fileData.content}
              alt={fileData.displayPath}
              decoding="async"
              className={styles.imageCanvas}
            />
            <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
              {fileData.mimeType} · {formatByteSize(fileData.sizeBytes)}
            </span>
          </div>
        ) : fileData.kind === "binary" ? (
          <div className={styles.binaryStage}>
            <div className={styles.specimenCard}>
              <div className={styles.specimenTop}>
                <div className={styles.extMonogram}>
                  {fileExtensionMonogram(fileData.displayPath)}
                </div>
                <div className={styles.specimenIdentity}>
                  <h3 className={styles.specimenTitle}>{fileBasename(fileData.displayPath)}</h3>
                  <p className={styles.specimenPath}>{fileData.displayPath}</p>
                </div>
              </div>
              <div className={styles.specimenLedger}>
                <span className={styles.specimenKey}>Format</span>
                <span className={`${styles.specimenVal} mono`}>{fileData.mimeType}</span>
                <span className={styles.specimenKey}>Size</span>
                <span className={`${styles.specimenVal} mono`}>
                  {formatByteSize(fileData.sizeBytes)}
                </span>
                <span className={styles.specimenKey}>Preview</span>
                <span className={styles.specimenVal}>
                  {fileData.truncated
                    ? "Exceeds inline preview limit"
                    : "Binary file cannot be rendered inline"}
                </span>
              </div>
              <div className={styles.specimenActions}>
                <button
                  type="button"
                  className={`${ui.btn} ${ui.btnPrimary}`}
                  disabled={downloading}
                  onClick={() => void handleDownloadFile()}
                >
                  {downloadedRecently ? <Check size={13} /> : <Download size={13} />}
                  {downloading
                    ? "Downloading…"
                    : downloadedRecently
                      ? "Downloaded"
                      : "Download file"}
                </button>
                <button
                  type="button"
                  className={ui.btn}
                  onClick={() =>
                    void handleCopyText(fileData.displayPath, `Copied ${fileData.displayPath}`)
                  }
                >
                  <Copy size={13} />
                  Copy path
                </button>
              </div>
            </div>
          </div>
        ) : richPreviewKind === "markdown" && viewMode === "preview" ? (
          <div className={styles.markdownFrame}>
            <MarkdownView
              content={fileData.content ?? ""}
              taskId={task.id}
              baseDir={markdownBaseDir}
              onOpenFile={handleMarkdownOpenFile}
            />
          </div>
        ) : richPreviewKind === "html" && viewMode === "preview" ? (
          <div className={styles.htmlFrame}>
            <iframe
              key={fileData.displayPath}
              title={`Preview: ${fileData.displayPath}`}
              className={styles.htmlIframe}
              sandbox="allow-scripts allow-forms"
              srcDoc={fileData.content ?? ""}
            />
          </div>
        ) : pierreFile ? (
          <div className={styles.codeFrame}>
            <PierreFile
              key={`${fileData.displayPath}:${theme}`}
              file={pierreFile}
              selectedLines={selectedLines}
              disableWorkerPool={true}
              options={pierreOptions}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}
