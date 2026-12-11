import { File as PierreFile } from "@pierre/diffs/react";
import type { NodeReadTaskFileResult, TaskDetail, TaskRepoDiff } from "@vael/shared";
import {
  Check,
  Code2,
  Copy,
  ExternalLink,
  FileCode2,
  FileDiff,
  FileText,
  Image as ImageIcon,
  RefreshCw,
  Wrench,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { vaelApi } from "../api/client.js";
import { getDesktopBridge } from "../bridge/desktop.js";
import { type InspectorPreviewPayload, useVaelStore } from "../store/vael-store.js";
import styles from "../styles/file-preview.module.css";
import ui from "../styles/ui.module.css";
import { MarkdownView } from "./MarkdownView.js";

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function isMarkdownPath(p: string): boolean {
  const lower = p.toLowerCase();
  return lower.endsWith(".md") || lower.endsWith(".markdown") || lower.endsWith(".mdx");
}

function extensionForLanguage(lang: string): string {
  const clean = lang.trim().toLowerCase();
  const map: Record<string, string> = {
    typescript: "ts",
    ts: "ts",
    tsx: "tsx",
    javascript: "js",
    js: "js",
    jsx: "jsx",
    python: "py",
    py: "py",
    rust: "rs",
    go: "go",
    json: "json",
    yaml: "yaml",
    yml: "yml",
    bash: "sh",
    sh: "sh",
    shell: "sh",
    zsh: "sh",
    sql: "sql",
    html: "html",
    css: "css",
    markdown: "md",
    md: "md",
    toml: "toml",
  };
  return map[clean] ?? (clean || "txt");
}

export function FilePreviewPane({
  task,
  payload,
  taskDiffs,
  onOpenFile,
  onOpenSnippet,
}: {
  task: TaskDetail;
  payload: InspectorPreviewPayload;
  taskDiffs: TaskRepoDiff[];
  onOpenFile?: (ref: { path: string; startLine?: number; endLine?: number }) => void;
  onOpenSnippet?: (snippet: { content: string; language: string; title: string }) => void;
}) {
  const theme = useVaelStore((s) => s.theme);
  const nodes = useVaelStore((s) => s.nodes);
  const preferredEditor = useVaelStore((s) => s.uiPreferences.preferredEditor);
  const openDiffForFile = useVaelStore((s) => s.openDiffForFile);
  const desktop = getDesktopBridge();

  const [fileData, setFileData] = useState<NodeReadTaskFileResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mdViewMode, setMdViewMode] = useState<"preview" | "source">("preview");
  const [copied, setCopied] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const scrolledLineRef = useRef<string | null>(null);

  const filePayload = payload.kind === "file" ? payload : null;

  const loadFile = useCallback(async () => {
    if (!filePayload) return;
    setLoading(true);
    setError(null);
    try {
      const res = await vaelApi.readTaskFile(filePayload.taskId, {
        filePath: filePayload.filePath,
      });
      setFileData(res.file);
    } catch (err) {
      setFileData(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [filePayload]);

  useEffect(() => {
    if (filePayload) {
      // If user explicitly jumped to a line in a markdown file, open in source mode so the line highlight is visible
      if (isMarkdownPath(filePayload.filePath)) {
        setMdViewMode(filePayload.startLine ? "source" : "preview");
      }
      scrolledLineRef.current = null;
      void loadFile();
    } else {
      setFileData(null);
      setError(null);
    }
  }, [filePayload, loadFile]);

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

  async function handleCopyText(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Ignore clipboard failure
    }
  }

  // --- Snippet Preview ---
  if (payload.kind === "snippet") {
    const ext = extensionForLanguage(payload.language);
    const virtualName = payload.title.includes(".") ? payload.title : `snippet.${ext}`;
    return (
      <div className={styles.pane}>
        <div className={styles.header}>
          <div className={styles.pathMeta}>
            <Code2 size={13} color="var(--brand-gold)" style={{ flexShrink: 0 }} />
            <span className={styles.breadcrumb}>{payload.title}</span>
            {payload.language && (
              <span className={ui.monoChip} style={{ fontSize: 10.5 }}>
                {payload.language}
              </span>
            )}
          </div>
          <div className={styles.headerActions}>
            <button
              type="button"
              className={`${ui.btn} ${ui.btnGhost}`}
              style={{ padding: "4px 8px", fontSize: 11.5 }}
              onClick={() => void handleCopyText(payload.content)}
            >
              {copied ? <Check size={12} /> : <Copy size={12} />}
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
        </div>
        <div className={styles.scroll}>
          <div className={styles.codeFrame}>
            <PierreFile
              file={{ name: virtualName, contents: payload.content }}
              disableWorkerPool={true}
              options={{
                themeType: theme,
                disableFileHeader: true,
                overflow: "scroll",
              }}
            />
          </div>
        </div>
      </div>
    );
  }

  // --- Tool Output Preview ---
  if (payload.kind === "tool_output") {
    const combinedCopy = [
      payload.inputText ? `Input:\n${payload.inputText}` : null,
      payload.outputText ? `Output:\n${payload.outputText}` : null,
    ]
      .filter(Boolean)
      .join("\n\n");

    return (
      <div className={styles.pane}>
        <div className={styles.header}>
          <div className={styles.pathMeta}>
            <Wrench size={13} color="var(--brand-gold)" style={{ flexShrink: 0 }} />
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
            {payload.inputText && (
              <div className={styles.toolBlock}>
                <div className={styles.toolBlockHeader}>
                  <span>Input</span>
                </div>
                <pre className={styles.toolPre}>{payload.inputText}</pre>
              </div>
            )}
            {payload.outputText && (
              <div className={styles.toolBlock}>
                <div className={styles.toolBlockHeader}>
                  <span>Output</span>
                </div>
                <pre className={styles.toolPre}>{payload.outputText}</pre>
              </div>
            )}
            {!payload.inputText && !payload.outputText && (
              <div className={ui.emptyState}>No input or output recorded for this tool call.</div>
            )}
          </div>
        </div>
      </div>
    );
  }

  // --- File Preview ---
  const showMarkdownToggle = Boolean(
    fileData && fileData.kind === "text" && isMarkdownPath(fileData.displayPath),
  );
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

  const mountForIde = fileData?.mountSlug
    ? task.mounts.find((m) => m.mountSlug === fileData.mountSlug && m.status === "mounted")
    : undefined;
  const sshHost = mountForIde
    ? (nodes.find((n) => n.id === mountForIde.nodeId)?.sshHost ?? null)
    : null;

  return (
    <div className={styles.pane}>
      <div className={styles.header}>
        <div className={styles.pathMeta}>
          {fileData?.kind === "image" ? (
            <ImageIcon size={13} color="var(--brand-gold)" style={{ flexShrink: 0 }} />
          ) : showMarkdownToggle ? (
            <FileText size={13} color="var(--brand-gold)" style={{ flexShrink: 0 }} />
          ) : (
            <FileCode2 size={13} color="var(--brand-gold)" style={{ flexShrink: 0 }} />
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

          {showMarkdownToggle && (
            <div className={styles.segmented}>
              <button
                type="button"
                className={styles.segBtn}
                data-active={mdViewMode === "preview" ? "true" : "false"}
                onClick={() => setMdViewMode("preview")}
              >
                Preview
              </button>
              <button
                type="button"
                className={styles.segBtn}
                data-active={mdViewMode === "source" ? "true" : "false"}
                onClick={() => setMdViewMode("source")}
              >
                Source
              </button>
            </div>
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

          {desktop && fileData?.absolutePath && (
            <button
              type="button"
              className={`${ui.btn} ${ui.btnGhost}`}
              style={{ padding: "4px 6px", fontSize: 11.5 }}
              title="Open in IDE"
              onClick={() =>
                void desktop.openIde({
                  worktreePath: fileData.absolutePath,
                  sshHost,
                  editor: preferredEditor,
                })
              }
            >
              <ExternalLink size={12} />
            </button>
          )}

          <button
            type="button"
            className={`${ui.btn} ${ui.btnGhost}`}
            style={{ padding: "4px 6px" }}
            title="Reload file"
            disabled={loading}
            onClick={() => void loadFile()}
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

      <div ref={scrollRef} className={styles.scroll}>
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
            <img src={fileData.content} alt={fileData.displayPath} className={styles.imageCanvas} />
            <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
              {fileData.mimeType} · {formatByteSize(fileData.sizeBytes)}
            </span>
          </div>
        ) : fileData.kind === "binary" ? (
          <div className={ui.emptyState}>
            <FileCode2 size={20} />
            <span>
              Binary file ({fileData.mimeType}, {formatByteSize(fileData.sizeBytes)}) cannot be
              previewed as text.
            </span>
          </div>
        ) : showMarkdownToggle && mdViewMode === "preview" ? (
          <div className={styles.markdownFrame}>
            <MarkdownView
              content={fileData.content ?? ""}
              onOpenFile={onOpenFile}
              onOpenSnippet={onOpenSnippet}
            />
          </div>
        ) : (
          <div className={styles.codeFrame}>
            <PierreFile
              key={`${fileData.displayPath}:${theme}`}
              file={{
                name: fileData.displayPath,
                contents: fileData.content ?? "",
              }}
              selectedLines={selectedLines}
              disableWorkerPool={true}
              options={{
                themeType: theme,
                disableFileHeader: true,
                overflow: "scroll",
                onPostRender: (node) => scrollToHighlightedLine(node),
              }}
            />
          </div>
        )}
      </div>
    </div>
  );
}
