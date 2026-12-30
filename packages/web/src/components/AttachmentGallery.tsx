import { useT } from "@vael/i18n/react";
import type { AttachmentRecord, AttachmentSource } from "@vael/shared";
import {
  AlertCircle,
  AtSign,
  Braces,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  Download,
  ExternalLink,
  Eye,
  File,
  FileArchive,
  FileCode2,
  FileSpreadsheet,
  FileText,
  Film,
  Image as ImageIcon,
  Maximize2,
  Music,
  RotateCcw,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import {
  downloadAuthenticatedAttachment,
  fetchAttachmentTextPreview,
  fetchAuthenticatedAttachmentUrl,
  getCachedOrDirectAttachmentUrl,
} from "../api/client.js";
import { copyTextToClipboard } from "../lib/clipboard.js";
import styles from "../styles/attachments.module.css";
import { Button, Checkbox, Dialog, Input, SegmentedControl } from "../ui/index.js";

export interface ComposerAttachmentItem {
  localId: string;
  name: string;
  mimeType: string;
  sizeBytes: number;
  kind: "image" | "file";
  source: AttachmentSource;
  previewUrl: string | null;
  rawPastedText: string | null;
  lineCount: number | null;
  previewText: string | null;
  status: "queued" | "uploading" | "ready" | "error";
  progress?: number;
  record: AttachmentRecord | null;
  error: string | null;
}

export interface LightboxImageItem {
  url: string;
  name: string;
  sizeBytes: number;
  attachmentId?: string | null;
  workspaceRelPath?: string | null;
}

type FileCategory = "code" | "data" | "doc" | "archive" | "media" | "generic";

const CODE_EXTENSIONS = new Set([
  "TS",
  "TSX",
  "JS",
  "JSX",
  "MJS",
  "CJS",
  "PY",
  "RS",
  "GO",
  "JAVA",
  "KT",
  "SWIFT",
  "C",
  "CPP",
  "CC",
  "H",
  "HPP",
  "CS",
  "RB",
  "PHP",
  "SH",
  "BASH",
  "ZSH",
  "CSS",
  "SCSS",
  "LESS",
  "HTML",
  "HTM",
  "XML",
  "SQL",
  "GQL",
  "VUE",
  "SVELTE",
  "DIFF",
  "PATCH",
]);

const DATA_EXTENSIONS = new Set([
  "JSON",
  "JSONL",
  "YAML",
  "YML",
  "TOML",
  "CSV",
  "TSV",
  "XLS",
  "XLSX",
  "ENV",
  "INI",
]);

const DOC_EXTENSIONS = new Set(["PDF", "DOC", "DOCX", "RTF", "MD", "MDX", "TXT", "LOG"]);

const ARCHIVE_EXTENSIONS = new Set(["ZIP", "TAR", "GZ", "TGZ", "7Z", "RAR", "BZ2", "XZ"]);

export function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function fileExtensionLabel(name: string, mimeType: string, source: AttachmentSource): string {
  if (source === "pasted_text") return "TEXT";
  const dot = name.lastIndexOf(".");
  if (dot > 0 && dot < name.length - 1) {
    const ext = name.slice(dot + 1).toUpperCase();
    if (ext.length <= 5) return ext;
  }
  if (mimeType === "application/pdf") return "PDF";
  if (mimeType === "application/json") return "JSON";
  if (mimeType === "image/svg+xml") return "SVG";
  if (mimeType.startsWith("text/")) return "TXT";
  return "FILE";
}

function classifyAttachmentFile(
  name: string,
  mimeType: string,
  source: AttachmentSource,
): { category: FileCategory; ext: string; isSheet: boolean; isAudio: boolean; isVideo: boolean } {
  const ext = fileExtensionLabel(name, mimeType, source);
  const isSheet = ext === "CSV" || ext === "TSV" || ext === "XLS" || ext === "XLSX";
  const isAudio = mimeType.startsWith("audio/");
  const isVideo = mimeType.startsWith("video/");

  if (CODE_EXTENSIONS.has(ext)) {
    return { category: "code", ext, isSheet, isAudio, isVideo };
  }
  if (
    DATA_EXTENSIONS.has(ext) ||
    mimeType === "application/json" ||
    mimeType === "application/yaml" ||
    mimeType === "application/x-yaml"
  ) {
    return { category: "data", ext, isSheet, isAudio, isVideo };
  }
  if (DOC_EXTENSIONS.has(ext) || mimeType === "application/pdf" || mimeType.startsWith("text/")) {
    return { category: "doc", ext, isSheet, isAudio, isVideo };
  }
  if (ARCHIVE_EXTENSIONS.has(ext) || mimeType.includes("zip") || mimeType.includes("tar")) {
    return { category: "archive", ext, isSheet, isAudio, isVideo };
  }
  if (isAudio || isVideo || mimeType === "image/svg+xml") {
    return { category: "media", ext, isSheet, isAudio, isVideo };
  }
  return { category: "generic", ext, isSheet, isAudio, isVideo };
}

function FileCategoryIcon({
  category,
  isSheet,
  isAudio,
  isVideo,
  size = 14,
}: {
  category: FileCategory;
  isSheet: boolean;
  isAudio: boolean;
  isVideo: boolean;
  size?: number;
}) {
  if (category === "code") return <FileCode2 size={size} strokeWidth={1.75} />;
  if (category === "data") {
    return isSheet ? (
      <FileSpreadsheet size={size} strokeWidth={1.75} />
    ) : (
      <Braces size={size} strokeWidth={1.75} />
    );
  }
  if (category === "doc") return <FileText size={size} strokeWidth={1.75} />;
  if (category === "archive") return <FileArchive size={size} strokeWidth={1.75} />;
  if (category === "media") {
    if (isVideo) return <Film size={size} strokeWidth={1.75} />;
    if (isAudio) return <Music size={size} strokeWidth={1.75} />;
    return <ImageIcon size={size} strokeWidth={1.75} />;
  }
  return <File size={size} strokeWidth={1.75} />;
}

export function isTextPreviewableAttachment(att: AttachmentRecord): boolean {
  if (att.source === "pasted_text") return true;
  if (att.mimeType.startsWith("text/")) return true;
  return (
    att.mimeType === "application/json" ||
    att.mimeType === "application/xml" ||
    att.mimeType === "application/yaml" ||
    att.mimeType === "application/x-yaml" ||
    att.mimeType === "image/svg+xml"
  );
}

export function isRasterImageAttachment(att: { kind: string; mimeType: string }): boolean {
  return att.kind === "image" && att.mimeType !== "image/svg+xml";
}

export function useAuthenticatedAttachmentUrl(
  attachmentId: string | null,
  enabled: boolean,
  retryNonce = 0,
): { url: string | null; failed: boolean } {
  const [url, setUrl] = useState<string | null>(() =>
    attachmentId && enabled ? getCachedOrDirectAttachmentUrl(attachmentId) : null,
  );
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!attachmentId || !enabled) {
      setUrl(null);
      setFailed(false);
      return;
    }
    const immediate = getCachedOrDirectAttachmentUrl(attachmentId);
    if (immediate) {
      setUrl(
        retryNonce > 0 && immediate.startsWith("/api/")
          ? `${immediate}?r=${retryNonce}`
          : immediate,
      );
      setFailed(false);
      return;
    }

    let cancelled = false;
    setFailed(false);
    void fetchAuthenticatedAttachmentUrl(attachmentId)
      .then((resolved) => {
        if (!cancelled) {
          setUrl(resolved);
          setFailed(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setUrl(null);
          setFailed(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [attachmentId, enabled, retryNonce]);

  return { url, failed };
}

export function AttachmentLightbox({
  imageUrl,
  name,
  sizeBytes,
  attachmentId,
  workspaceRelPath,
  items,
  initialIndex = 0,
  onOpenInInspector,
  onClose,
}: {
  imageUrl: string;
  name: string;
  sizeBytes: number;
  attachmentId?: string | null;
  workspaceRelPath?: string | null;
  items?: LightboxImageItem[];
  initialIndex?: number;
  onOpenInInspector?: (path: string) => void;
  onClose: () => void;
}) {
  const { t } = useT();
  const gallery = useMemo<LightboxImageItem[]>(
    () =>
      items && items.length > 0
        ? items
        : [{ url: imageUrl, name, sizeBytes, attachmentId, workspaceRelPath }],
    [items, imageUrl, name, sizeBytes, attachmentId, workspaceRelPath],
  );
  const [index, setIndex] = useState(() =>
    Math.max(0, Math.min(initialIndex, Math.max(0, gallery.length - 1))),
  );
  const [zoomMode, setZoomMode] = useState<"native" | "fit">("fit");
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);

  const active = gallery[index] ?? gallery[0];
  const hasMultiple = gallery.length > 1;

  useEffect(() => {
    setIndex(Math.max(0, Math.min(initialIndex, Math.max(0, gallery.length - 1))));
  }, [initialIndex, gallery.length]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (hasMultiple && e.key === "ArrowLeft") {
        e.preventDefault();
        setIndex((i) => (i - 1 + gallery.length) % gallery.length);
      } else if (hasMultiple && e.key === "ArrowRight") {
        e.preventDefault();
        setIndex((i) => (i + 1) % gallery.length);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, hasMultiple, gallery.length]);

  if (!active) return null;

  return createPortal(
    <div
      className={styles.lightboxBackdrop}
      role="dialog"
      aria-modal="true"
      aria-label={t("composer.attachments.previewAria", { name: active.name })}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
    >
      <div className={styles.lightboxStage} data-zoom={zoomMode}>
        <img
          key={active.url}
          src={active.url}
          alt={active.name}
          className={styles.lightboxImg}
          onLoad={(e) => {
            const img = e.currentTarget;
            const w = img.naturalWidth;
            const h = img.naturalHeight;
            setDims(w > 0 && h > 0 ? { w, h } : null);
            // Default small captures (like icons / UI strips) to crisp 1:1 native scale
            setZoomMode(w > 0 && h > 0 && w <= 480 && h <= 360 ? "native" : "fit");
          }}
        />
      </div>

      {hasMultiple && (
        <nav
          className={styles.lightboxStrip}
          aria-label={t("composer.attachments.lightbox.galleryAria")}
        >
          {gallery.map((item, i) => (
            <button
              key={item.attachmentId ?? item.url}
              type="button"
              className={styles.lightboxThumbBtn}
              aria-current={i === index ? "true" : undefined}
              title={item.name}
              onClick={() => setIndex(i)}
            >
              <img src={item.url} alt="" className={styles.lightboxThumbImg} />
            </button>
          ))}
        </nav>
      )}

      <div className={styles.lightboxBar}>
        <div className={styles.lightboxInfo}>
          <span className={styles.lightboxTitle}>{active.name}</span>
          <span className={styles.lightboxSize}>
            {dims ? `${dims.w}×${dims.h} · ` : ""}
            {formatAttachmentSize(active.sizeBytes)}
          </span>
          {hasMultiple && (
            <span className={styles.lightboxCounter}>
              {index + 1} / {gallery.length}
            </span>
          )}
        </div>

        <div className={styles.lightboxActions}>
          {hasMultiple && (
            <>
              <button
                type="button"
                className={styles.lightboxActionBtn}
                aria-label={t("composer.attachments.lightbox.previousAria")}
                onClick={() => setIndex((i) => (i - 1 + gallery.length) % gallery.length)}
              >
                <ChevronLeft size={13} />
              </button>
              <button
                type="button"
                className={styles.lightboxActionBtn}
                aria-label={t("composer.attachments.lightbox.nextAria")}
                onClick={() => setIndex((i) => (i + 1) % gallery.length)}
              >
                <ChevronRight size={13} />
              </button>
            </>
          )}
          <button
            type="button"
            className={styles.lightboxActionBtn}
            aria-pressed={zoomMode === "native"}
            onClick={() => setZoomMode("native")}
          >
            <span>1:1</span>
          </button>
          <button
            type="button"
            className={styles.lightboxActionBtn}
            aria-pressed={zoomMode === "fit"}
            onClick={() => setZoomMode("fit")}
          >
            <span>{t("composer.attachments.lightbox.fit")}</span>
          </button>
          {active.workspaceRelPath && onOpenInInspector && (
            <button
              type="button"
              className={styles.lightboxActionBtn}
              onClick={() => {
                if (active.workspaceRelPath) onOpenInInspector(active.workspaceRelPath);
                onClose();
              }}
            >
              <ExternalLink size={12} />
              <span>{t("composer.attachments.actions.inspect")}</span>
            </button>
          )}
          {active.attachmentId && (
            <button
              type="button"
              className={styles.lightboxActionBtn}
              onClick={() => {
                if (active.attachmentId) {
                  void downloadAuthenticatedAttachment(active.attachmentId, active.name);
                }
              }}
            >
              <Download size={12} />
              <span>{t("composer.attachments.actions.download")}</span>
            </button>
          )}
          <button
            type="button"
            className={styles.lightboxActionBtn}
            aria-label={t("composer.attachments.closePreviewAria")}
            onClick={onClose}
          >
            <X size={13} />
            <span>{t("common.actions.close")}</span>
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export function AttachmentTextModal({
  name,
  sizeBytes,
  lineCount,
  attachmentId,
  workspaceRelPath,
  localText,
  onExpandLocal,
  onOpenInInspector,
  onClose,
}: {
  name: string;
  sizeBytes: number;
  lineCount?: number | null;
  attachmentId?: string | null;
  workspaceRelPath?: string | null;
  localText?: string | null;
  onExpandLocal?: () => void;
  onOpenInInspector?: (path: string) => void;
  onClose: () => void;
}) {
  const { t } = useT();
  const [text, setText] = useState<string | null>(localText ?? null);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (localText !== undefined && localText !== null) {
      setText(localText);
      setTruncated(false);
      setError(null);
      return;
    }
    if (!attachmentId) return;
    let cancelled = false;
    setText(null);
    setError(null);
    void fetchAttachmentTextPreview(attachmentId)
      .then((res) => {
        if (!cancelled) {
          setText(res.text);
          setTruncated(res.truncated);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : t("composer.attachments.loadFailed"));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [attachmentId, localText, t]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return createPortal(
    <div
      className={styles.lightboxBackdrop}
      role="dialog"
      aria-modal="true"
      aria-label={t("composer.attachments.previewAria", { name })}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
    >
      <div className={styles.textModalCard}>
        <div className={styles.textModalHeader}>
          <div className={styles.textModalInfo}>
            <span className={styles.textModalTitle}>{name}</span>
            <span className={styles.textModalMeta}>
              {lineCount && lineCount > 0 ? (
                <>
                  <span>{t("common.units.lines", { count: lineCount })}</span>
                  <span>{formatAttachmentSize(sizeBytes)}</span>
                </>
              ) : (
                <span>{formatAttachmentSize(sizeBytes)}</span>
              )}
            </span>
          </div>
          <div className={styles.textModalActions}>
            {onExpandLocal && (
              <button
                type="button"
                className={styles.textModalActionBtn}
                onClick={() => {
                  onExpandLocal();
                  onClose();
                }}
              >
                <span>{t("composer.attachments.actions.insertInline")}</span>
              </button>
            )}
            {text !== null && (
              <button
                type="button"
                className={styles.textModalActionBtn}
                onClick={() => {
                  void copyTextToClipboard(text).then((copied) => {
                    if (!copied) return;
                    setCopied(true);
                    window.setTimeout(() => setCopied(false), 1600);
                  });
                }}
              >
                {copied ? <Check size={12} /> : <Copy size={12} />}
                <span>{copied ? t("common.actions.copied") : t("common.actions.copy")}</span>
              </button>
            )}
            {workspaceRelPath && onOpenInInspector && (
              <button
                type="button"
                className={styles.textModalActionBtn}
                onClick={() => {
                  onOpenInInspector(workspaceRelPath);
                  onClose();
                }}
              >
                <ExternalLink size={12} />
                <span>{t("composer.attachments.actions.inspect")}</span>
              </button>
            )}
            {attachmentId && (
              <button
                type="button"
                className={styles.textModalActionBtn}
                onClick={() => void downloadAuthenticatedAttachment(attachmentId, name)}
              >
                <Download size={12} />
                <span>{t("composer.attachments.actions.download")}</span>
              </button>
            )}
            <button
              type="button"
              className={styles.textModalActionBtn}
              data-icon-only="true"
              aria-label={t("composer.attachments.closePreviewAria")}
              onClick={onClose}
            >
              <X size={13} />
            </button>
          </div>
        </div>

        <div className={styles.textModalBody}>
          {error ? (
            <div className={styles.textModalStatus} data-error="true">
              {error}
            </div>
          ) : text === null ? (
            <div className={styles.textModalStatus}>{t("composer.attachments.loadingPreview")}</div>
          ) : (
            <>
              {truncated && (
                <div className={styles.textModalNotice}>
                  {t("composer.attachments.truncatedNotice")}
                </div>
              )}
              <pre className={styles.textModalPre}>{text}</pre>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/* --- Composer Ordered Compact Chip --- */

function ComposerStageChip({
  item,
  cited,
  onPreviewImage,
  onPreviewText,
  onCite,
  onRetry,
  onRemove,
}: {
  item: ComposerAttachmentItem;
  cited: boolean;
  onPreviewImage: (url: string) => void;
  onPreviewText: () => void;
  onCite?: () => void;
  onRetry?: () => void;
  onRemove: () => void;
}) {
  const { t } = useT();
  const isRaster = isRasterImageAttachment(item);
  const { url: remoteUrl } = useAuthenticatedAttachmentUrl(
    item.record?.id ?? null,
    !item.previewUrl && isRaster && item.status === "ready",
  );
  const src = item.previewUrl ?? remoteUrl;
  const fileMeta = classifyAttachmentFile(item.name, item.mimeType, item.source);
  const canPreviewText =
    item.source === "pasted_text" && (item.rawPastedText !== null || item.record !== null);

  const handlePrimaryClick = () => {
    if (item.status === "error" && onRetry) {
      onRetry();
    } else if (isRaster && src) {
      onPreviewImage(src);
    } else if (canPreviewText) {
      onPreviewText();
    }
  };

  const readout =
    item.status === "uploading"
      ? typeof item.progress === "number"
        ? `${item.progress}%`
        : "…"
      : item.status === "queued"
        ? t("composer.attachments.status.queued")
        : item.status === "error"
          ? t("common.status.failed")
          : formatAttachmentSize(item.sizeBytes);

  const sizeLabel = formatAttachmentSize(item.sizeBytes);
  const title = item.error
    ? `${item.name} — ${item.error}`
    : cited
      ? t("composer.attachments.chipTitleCited", { name: item.name, size: sizeLabel })
      : t("composer.attachments.chipTitle", { name: item.name, size: sizeLabel });

  return (
    <div className={styles.stageChip} data-state={item.status} title={title}>
      {item.status === "uploading" &&
        (typeof item.progress === "number" ? (
          <div className={styles.stageProgressLine} style={{ width: `${item.progress}%` }} />
        ) : (
          <div className={styles.stageProgressIndeterminate} />
        ))}

      <button
        type="button"
        className={`${styles.stageWellBtn} ${isRaster && src && item.status !== "error" ? styles.matteWell : ""}`}
        data-state={item.status}
        aria-label={
          item.status === "error"
            ? t("composer.attachments.retryAria", { name: item.name })
            : t("composer.attachments.previewAria", { name: item.name })
        }
        onClick={handlePrimaryClick}
      >
        {item.status === "error" ? (
          <AlertCircle size={12} strokeWidth={2} />
        ) : item.status === "queued" ? (
          <Clock size={12} strokeWidth={1.8} />
        ) : isRaster && src ? (
          <img src={src} alt="" className={styles.stageWellImg} />
        ) : (
          <FileCategoryIcon
            category={fileMeta.category}
            isSheet={fileMeta.isSheet}
            isAudio={fileMeta.isAudio}
            isVideo={fileMeta.isVideo}
            size={12}
          />
        )}
      </button>

      {cited && (
        <span className={styles.citedDot} title={t("composer.attachments.citedInlineTitle")} />
      )}

      <button type="button" className={styles.stageNameBtn} onClick={handlePrimaryClick}>
        {item.name}
      </button>

      <span className={styles.stageRight}>
        <span className={styles.stageMetaReadout}>{readout}</span>
        <span className={styles.stageHoverActions}>
          {item.status === "error" && onRetry && (
            <button
              type="button"
              className={styles.stageIconAct}
              data-tone="accent"
              aria-label={t("composer.attachments.retryAria", { name: item.name })}
              title={t("composer.attachments.retryUploadTitle")}
              onClick={onRetry}
            >
              <RotateCcw size={11} strokeWidth={2} />
            </button>
          )}
          {onCite && (item.status === "ready" || item.status === "uploading") && !cited && (
            <button
              type="button"
              className={styles.stageIconAct}
              data-tone="accent"
              aria-label={t("composer.attachments.citeInlineAria", { name: item.name })}
              title={t("composer.attachments.citeInlineTitle")}
              onClick={onCite}
            >
              <AtSign size={11} strokeWidth={2} />
            </button>
          )}
          <button
            type="button"
            className={styles.stageIconAct}
            data-tone="danger"
            aria-label={
              item.status === "uploading"
                ? t("composer.attachments.cancelAria", { name: item.name })
                : t("composer.attachments.removeAria", { name: item.name })
            }
            title={
              item.status === "uploading"
                ? t("composer.attachments.cancelUploadTitle")
                : t("common.actions.remove")
            }
            onClick={onRemove}
          >
            <X size={11} strokeWidth={2.2} />
          </button>
        </span>
      </span>
    </div>
  );
}

type BatchFilter = "all" | "image" | "file" | "error";

export function ComposerAttachmentStrip({
  items,
  citedIds,
  onRemove,
  onRemoveMany,
  onExpandPastedText,
  onRetry,
  onRetryFailed,
  onCancelActive,
  onCite,
}: {
  items: ComposerAttachmentItem[];
  citedIds?: ReadonlySet<string>;
  onRemove: (localId: string) => void;
  onRemoveMany?: (localIds: string[]) => void;
  onExpandPastedText: (localId: string) => void;
  onRetry?: (localId: string) => void;
  onRetryFailed?: () => void;
  onCancelActive?: () => void;
  onCite?: (item: ComposerAttachmentItem) => void;
}) {
  const { t } = useT();
  const [lightbox, setLightbox] = useState<{ items: LightboxImageItem[]; index: number } | null>(
    null,
  );
  const [textPreview, setTextPreview] = useState<ComposerAttachmentItem | null>(null);
  const [manageOpen, setManageOpen] = useState(false);
  const [filter, setFilter] = useState<BatchFilter>("all");
  const [query, setQuery] = useState("");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());

  const sortedItems = useMemo(() => {
    const rank: Record<ComposerAttachmentItem["status"], number> = {
      error: 0,
      uploading: 1,
      queued: 2,
      ready: 3,
    };
    return [...items].sort((a, b) => rank[a.status] - rank[b.status]);
  }, [items]);

  const filteredManageItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    return sortedItems.filter((item) => {
      if (filter === "image" && !isRasterImageAttachment(item)) return false;
      if (filter === "file" && isRasterImageAttachment(item)) return false;
      if (filter === "error" && item.status !== "error") return false;
      if (q && !item.name.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [sortedItems, filter, query]);

  if (items.length === 0) return null;

  const uploadingItems = items.filter((i) => i.status === "uploading");
  const queuedItems = items.filter((i) => i.status === "queued");
  const failedItems = items.filter((i) => i.status === "error");
  const totalBytes = items.reduce((sum, i) => sum + i.sizeBytes, 0);

  const validForProgress = items.filter((i) => i.status !== "error");
  const validBytes = validForProgress.reduce((sum, i) => sum + Math.max(1, i.sizeBytes), 0);
  const completedBytes = validForProgress.reduce((sum, i) => {
    const pct = i.status === "ready" ? 100 : i.status === "uploading" ? (i.progress ?? 0) : 0;
    return sum + (Math.max(1, i.sizeBytes) * pct) / 100;
  }, 0);
  const aggregatePct =
    validBytes > 0 ? Math.min(100, Math.round((completedBytes / validBytes) * 100)) : 0;

  const showBatchStrip = items.length >= 5 || failedItems.length > 0 || queuedItems.length > 0;

  const openImageGallery = (clickedLocalId: string, clickedUrl: string) => {
    const gallery: LightboxImageItem[] = [];
    let targetIndex = 0;
    for (const candidate of items) {
      if (!isRasterImageAttachment(candidate)) continue;
      const url =
        candidate.localId === clickedLocalId
          ? clickedUrl
          : (candidate.previewUrl ??
            (candidate.record ? getCachedOrDirectAttachmentUrl(candidate.record.id) : null));
      if (!url) continue;
      if (candidate.localId === clickedLocalId) targetIndex = gallery.length;
      gallery.push({
        url,
        name: candidate.name,
        sizeBytes: candidate.sizeBytes,
        attachmentId: candidate.record?.id ?? null,
      });
    }
    if (gallery.length > 0) {
      setLightbox({ items: gallery, index: targetIndex });
    }
  };

  const handleBulkRemove = (ids: string[]) => {
    if (ids.length === 0) return;
    if (onRemoveMany) {
      onRemoveMany(ids);
    } else {
      for (const id of ids) onRemove(id);
    }
  };

  return (
    <>
      <section className={styles.composerStaging} aria-label={t("composer.attachments.stagedAria")}>
        {showBatchStrip && (
          <div className={styles.batchStrip}>
            <div className={styles.batchStripLeft}>
              <span className={styles.batchStripCount}>
                {t("common.units.files", { count: items.length })}
              </span>
              <span>{formatAttachmentSize(totalBytes)}</span>
              {uploadingItems.length > 0 || queuedItems.length > 0 ? (
                <span className={styles.batchStripStatus} data-tone="uploading">
                  {queuedItems.length > 0
                    ? t("composer.attachments.batch.uploadingWithQueued", {
                        uploading: uploadingItems.length,
                        queued: queuedItems.length,
                        percent: aggregatePct,
                      })
                    : t("composer.attachments.batch.uploading", {
                        uploading: uploadingItems.length,
                        percent: aggregatePct,
                      })}
                </span>
              ) : null}
              {failedItems.length > 0 ? (
                <span className={styles.batchStripStatus} data-tone="error">
                  {t("composer.attachments.batch.failed", { count: failedItems.length })}
                </span>
              ) : null}
            </div>
            <div className={styles.batchStripActions}>
              {failedItems.length > 0 && onRetryFailed && (
                <button
                  type="button"
                  className={styles.quietStripBtn}
                  data-tone="accent"
                  onClick={onRetryFailed}
                >
                  {t("composer.attachments.actions.retryFailed")}
                </button>
              )}
              {failedItems.length > 0 && (
                <button
                  type="button"
                  className={styles.quietStripBtn}
                  data-tone="danger"
                  onClick={() => handleBulkRemove(failedItems.map((i) => i.localId))}
                >
                  {t("composer.attachments.actions.removeFailed")}
                </button>
              )}
              {(uploadingItems.length > 0 || queuedItems.length > 0) && onCancelActive && (
                <button
                  type="button"
                  className={styles.quietStripBtn}
                  data-tone="danger"
                  onClick={onCancelActive}
                >
                  {t("composer.attachments.actions.cancelActive")}
                </button>
              )}
              {items.length >= 5 && (
                <button
                  type="button"
                  className={styles.quietStripBtn}
                  onClick={() => {
                    setSelectedIds(new Set());
                    setFilter("all");
                    setQuery("");
                    setManageOpen(true);
                  }}
                >
                  {t("composer.attachments.actions.manage")}
                </button>
              )}
              <button
                type="button"
                className={styles.quietStripBtn}
                onClick={() => handleBulkRemove(items.map((i) => i.localId))}
              >
                {t("composer.attachments.actions.clearAll")}
              </button>
            </div>
          </div>
        )}

        <div className={styles.composerStrip}>
          {sortedItems.map((item) => {
            const isCited = Boolean(
              citedIds &&
                (citedIds.has(item.localId) || (item.record && citedIds.has(item.record.id))),
            );
            return (
              <ComposerStageChip
                key={item.localId}
                item={item}
                cited={isCited}
                onPreviewImage={(url) => openImageGallery(item.localId, url)}
                onPreviewText={() => setTextPreview(item)}
                onCite={onCite ? () => onCite(item) : undefined}
                onRetry={onRetry ? () => onRetry(item.localId) : undefined}
                onRemove={() => onRemove(item.localId)}
              />
            );
          })}
        </div>
      </section>

      <Dialog
        open={manageOpen}
        onOpenChange={setManageOpen}
        title={t("composer.attachments.manageDialog.title", { count: items.length })}
        description={t("composer.attachments.manageDialog.description", {
          size: formatAttachmentSize(totalBytes),
        })}
        maxWidth={580}
        footer={
          <div className={styles.batchDialogFooter}>
            <span className={styles.batchDialogFooterInfo}>
              {selectedIds.size > 0
                ? t("composer.attachments.manageDialog.selectedCount", { count: selectedIds.size })
                : t("composer.attachments.manageDialog.shownCount", {
                    shown: filteredManageItems.length,
                    total: items.length,
                  })}
            </span>
            <div className={styles.batchDialogFooterBtns}>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  if (
                    filteredManageItems.length > 0 &&
                    selectedIds.size === filteredManageItems.length
                  ) {
                    setSelectedIds(new Set());
                  } else {
                    setSelectedIds(new Set(filteredManageItems.map((i) => i.localId)));
                  }
                }}
              >
                {filteredManageItems.length > 0 && selectedIds.size === filteredManageItems.length
                  ? t("composer.attachments.actions.deselectAll")
                  : t("composer.attachments.actions.selectVisible")}
              </Button>
              {selectedIds.size > 0 && (
                <Button
                  variant="danger"
                  size="sm"
                  onClick={() => {
                    const ids = [...selectedIds];
                    setSelectedIds(new Set());
                    handleBulkRemove(ids);
                  }}
                >
                  {t("composer.attachments.actions.removeCount", { count: selectedIds.size })}
                </Button>
              )}
            </div>
          </div>
        }
      >
        <div className={styles.batchDialogControls}>
          <SegmentedControl<BatchFilter>
            value={filter}
            onChange={setFilter}
            options={[
              { value: "all", label: t("composer.attachments.filter.all") },
              { value: "image", label: t("composer.attachments.filter.images") },
              { value: "file", label: t("composer.attachments.filter.files") },
              { value: "error", label: t("common.status.failed") },
            ]}
          />
          <Input
            size="sm"
            wrapperClassName={styles.batchDialogSearch}
            placeholder={t("composer.attachments.filterPlaceholder")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <div className={styles.batchDialogList}>
          {filteredManageItems.length === 0 ? (
            <div className={styles.batchDialogEmpty}>{t("composer.attachments.empty")}</div>
          ) : (
            filteredManageItems.map((item) => {
              const checked = selectedIds.has(item.localId);
              const isCited = Boolean(
                citedIds &&
                  (citedIds.has(item.localId) || (item.record && citedIds.has(item.record.id))),
              );
              const meta = classifyAttachmentFile(item.name, item.mimeType, item.source);
              return (
                <div
                  key={item.localId}
                  className={styles.batchDialogRow}
                  data-selected={checked ? "true" : undefined}
                >
                  <Checkbox
                    checked={checked}
                    ariaLabel={t("composer.attachments.selectAria", { name: item.name })}
                    onCheckedChange={(next) => {
                      setSelectedIds((prev) => {
                        const copy = new Set(prev);
                        if (next) copy.add(item.localId);
                        else copy.delete(item.localId);
                        return copy;
                      });
                    }}
                  />
                  <span
                    className={`${styles.stageWellBtn} ${isRasterImageAttachment(item) && item.previewUrl ? styles.matteWell : ""}`}
                    data-state={item.status}
                  >
                    {item.status === "error" ? (
                      <AlertCircle size={12} />
                    ) : isRasterImageAttachment(item) && item.previewUrl ? (
                      <img src={item.previewUrl} alt="" className={styles.stageWellImg} />
                    ) : (
                      <FileCategoryIcon
                        category={meta.category}
                        isSheet={meta.isSheet}
                        isAudio={meta.isAudio}
                        isVideo={meta.isVideo}
                        size={12}
                      />
                    )}
                  </span>
                  <div className={styles.batchDialogRowMain}>
                    <span className={styles.batchDialogRowName}>{item.name}</span>
                    <span
                      className={styles.batchDialogRowMeta}
                      data-error={item.error ? "true" : undefined}
                    >
                      {item.error
                        ? item.error
                        : isCited
                          ? t("composer.attachments.sizeWithCited", {
                              size: formatAttachmentSize(item.sizeBytes),
                            })
                          : formatAttachmentSize(item.sizeBytes)}
                    </span>
                  </div>
                  {onCite &&
                    (item.status === "ready" || item.status === "uploading") &&
                    !isCited && (
                      <Button variant="ghost" size="sm" onClick={() => onCite(item)}>
                        {t("composer.attachments.actions.cite")}
                      </Button>
                    )}
                  <Button variant="ghost" size="sm" onClick={() => onRemove(item.localId)}>
                    {t("common.actions.remove")}
                  </Button>
                </div>
              );
            })
          )}
        </div>
      </Dialog>

      {lightbox && (
        <AttachmentLightbox
          imageUrl={lightbox.items[lightbox.index]?.url ?? ""}
          name={lightbox.items[lightbox.index]?.name ?? ""}
          sizeBytes={lightbox.items[lightbox.index]?.sizeBytes ?? 0}
          items={lightbox.items}
          initialIndex={lightbox.index}
          onClose={() => setLightbox(null)}
        />
      )}

      {textPreview && (
        <AttachmentTextModal
          name={textPreview.name}
          sizeBytes={textPreview.sizeBytes}
          lineCount={textPreview.lineCount}
          attachmentId={textPreview.record?.id ?? null}
          localText={textPreview.rawPastedText}
          onExpandLocal={
            textPreview.rawPastedText !== null
              ? () => onExpandPastedText(textPreview.localId)
              : undefined
          }
          onClose={() => setTextPreview(null)}
        />
      )}
    </>
  );
}

/* --- Sent Turn Vertical Compact Chip --- */

function TurnImageChip({
  attachment,
  onOpenLightbox,
}: {
  attachment: AttachmentRecord;
  onOpenLightbox: (url: string) => void;
}) {
  const { t } = useT();
  const [retryNonce, setRetryNonce] = useState(0);
  const [imgFailed, setImgFailed] = useState(false);
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);
  const { url, failed } = useAuthenticatedAttachmentUrl(
    attachment.id,
    isRasterImageAttachment(attachment),
    retryNonce,
  );

  const showError = failed || imgFailed;

  if (showError) {
    return (
      <div className={styles.turnChipWrap}>
        <button
          type="button"
          className={styles.turnChip}
          title={t("composer.attachments.imageLoadFailedTitle", { name: attachment.name })}
          onClick={() => {
            setImgFailed(false);
            setRetryNonce((n) => n + 1);
          }}
        >
          <span className={styles.turnChipIconWell} data-category="error" aria-hidden="true">
            <RotateCcw size={13} />
          </span>
          <span className={styles.turnChipText}>
            <span className={styles.turnChipName}>{attachment.name}</span>
            <span className={styles.turnChipMeta}>{t("composer.attachments.tapToReload")}</span>
          </span>
        </button>
      </div>
    );
  }

  return (
    <div className={styles.turnChipWrap}>
      <button
        type="button"
        className={styles.turnChip}
        title={t("composer.attachments.previewWithSizeTitle", {
          name: attachment.name,
          size: formatAttachmentSize(attachment.sizeBytes),
        })}
        aria-label={t("composer.attachments.previewAria", { name: attachment.name })}
        onClick={() => {
          if (url) onOpenLightbox(url);
        }}
      >
        <span className={`${styles.turnChipWell} ${styles.matteWell}`} aria-hidden="true">
          {url ? (
            <img
              src={url}
              alt=""
              className={styles.turnChipWellImg}
              onLoad={(e) => {
                const img = e.currentTarget;
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                  setDims({ w: img.naturalWidth, h: img.naturalHeight });
                }
              }}
              onError={() => setImgFailed(true)}
            />
          ) : (
            <ImageIcon size={14} />
          )}
        </span>
        <span className={styles.turnChipText}>
          <span className={styles.turnChipName}>{attachment.name}</span>
          <span className={styles.turnChipMeta}>
            {dims ? <span>{`${dims.w}×${dims.h}`}</span> : null}
            <span>{formatAttachmentSize(attachment.sizeBytes)}</span>
          </span>
        </span>
        <span className={styles.turnChipCue} aria-hidden="true">
          <Maximize2 size={11} />
        </span>
      </button>

      {url && (
        <div className={styles.peekCard} aria-hidden="true">
          <div className={`${styles.peekStage} ${styles.matteWell}`}>
            <img src={url} alt="" className={styles.peekStageImg} />
          </div>
          <div className={styles.peekFoot}>
            <span>
              {dims ? `${dims.w}×${dims.h} · ` : ""}
              {formatAttachmentSize(attachment.sizeBytes)}
            </span>
            <span>
              {dims && dims.w <= 480 && dims.h <= 360
                ? "1:1"
                : t("composer.attachments.lightbox.fit")}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}

const TURN_FOLD_THRESHOLD = 4;
const TURN_FOLD_VISIBLE_COUNT = 3;

export function RunAttachmentGallery({
  attachments,
  allTurnAttachments,
  hasPromptText = false,
  align = "start",
  onOpenFile,
}: {
  attachments: AttachmentRecord[];
  /** Optional full turn attachment list so Lightbox gallery can navigate across inline + shelf images */
  allTurnAttachments?: AttachmentRecord[];
  hasPromptText?: boolean;
  align?: "start" | "end";
  onOpenFile?: (filePath: string) => void;
}) {
  const { t } = useT();
  const [expanded, setExpanded] = useState(false);
  const [listModalOpen, setListModalOpen] = useState(false);
  const [listQuery, setListQuery] = useState("");
  const [listFilter, setListFilter] = useState<"all" | "image" | "file">("all");
  const [lightbox, setLightbox] = useState<{ items: LightboxImageItem[]; index: number } | null>(
    null,
  );
  const [textModalAttachment, setTextModalAttachment] = useState<AttachmentRecord | null>(null);

  const filteredModalAttachments = useMemo(() => {
    const q = listQuery.trim().toLowerCase();
    return attachments.filter((att) => {
      if (listFilter === "image" && !isRasterImageAttachment(att)) return false;
      if (listFilter === "file" && isRasterImageAttachment(att)) return false;
      if (q && !att.name.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [attachments, listFilter, listQuery]);

  if (attachments.length === 0) return null;

  const shouldFold = !expanded && attachments.length > TURN_FOLD_THRESHOLD;
  const visibleAttachments = shouldFold
    ? attachments.slice(0, TURN_FOLD_VISIBLE_COUNT)
    : attachments;
  const hiddenCount = attachments.length - visibleAttachments.length;
  const totalBytes = attachments.reduce((sum, a) => sum + a.sizeBytes, 0);

  const openImageLightbox = async (clicked: AttachmentRecord, resolvedUrl?: string) => {
    const pool = (allTurnAttachments ?? attachments).filter(isRasterImageAttachment);
    const items: LightboxImageItem[] = [];
    let targetIndex = 0;
    for (const att of pool) {
      let url =
        att.id === clicked.id && resolvedUrl ? resolvedUrl : getCachedOrDirectAttachmentUrl(att.id);
      if (!url && att.id === clicked.id) {
        try {
          url = await fetchAuthenticatedAttachmentUrl(att.id);
        } catch {
          continue;
        }
      }
      if (!url) continue;
      if (att.id === clicked.id) targetIndex = items.length;
      items.push({
        url,
        name: att.name,
        sizeBytes: att.sizeBytes,
        attachmentId: att.id,
        workspaceRelPath: att.workspaceRelPath,
      });
    }
    if (items.length > 0) {
      setLightbox({ items, index: targetIndex });
    }
  };

  const handleOpenNonImage = (att: AttachmentRecord) => {
    if (isTextPreviewableAttachment(att)) {
      setTextModalAttachment(att);
    } else if (att.workspaceRelPath && onOpenFile) {
      onOpenFile(att.workspaceRelPath);
    } else {
      void downloadAuthenticatedAttachment(att.id, att.name);
    }
  };

  return (
    <>
      <div
        className={styles.turnShelf}
        data-align={align}
        data-has-prompt={hasPromptText ? "true" : "false"}
      >
        {visibleAttachments.map((att) => {
          if (isRasterImageAttachment(att)) {
            return (
              <TurnImageChip
                key={att.id}
                attachment={att}
                onOpenLightbox={(url) => void openImageLightbox(att, url)}
              />
            );
          }

          const fileMeta = classifyAttachmentFile(att.name, att.mimeType, att.source);
          const canPreviewText = isTextPreviewableAttachment(att);
          const canOpenInInspector = Boolean(att.workspaceRelPath && onOpenFile);

          return (
            <div key={att.id} className={styles.turnChipWrap}>
              <button
                type="button"
                className={styles.turnChip}
                title={
                  canPreviewText
                    ? t("composer.attachments.previewAria", { name: att.name })
                    : att.workspaceRelPath
                      ? t("composer.attachments.openPathTitle", { path: att.workspaceRelPath })
                      : t("composer.attachments.downloadTitle", { name: att.name })
                }
                onClick={() => handleOpenNonImage(att)}
              >
                <span
                  className={styles.turnChipIconWell}
                  data-category={fileMeta.category}
                  aria-hidden="true"
                >
                  <FileCategoryIcon
                    category={fileMeta.category}
                    isSheet={fileMeta.isSheet}
                    isAudio={fileMeta.isAudio}
                    isVideo={fileMeta.isVideo}
                    size={14}
                  />
                </span>
                <span className={styles.turnChipText}>
                  <span className={styles.turnChipName}>{att.name}</span>
                  <span className={styles.turnChipMeta}>
                    {att.source === "pasted_text" && att.lineCount && att.lineCount > 0 ? (
                      <span>{t("common.units.lines", { count: att.lineCount })}</span>
                    ) : (
                      <span>{fileMeta.ext}</span>
                    )}
                    <span>{formatAttachmentSize(att.sizeBytes)}</span>
                  </span>
                </span>
                <span className={styles.turnChipCue} aria-hidden="true">
                  {canPreviewText ? (
                    <Eye size={12} />
                  ) : canOpenInInspector ? (
                    <ExternalLink size={12} />
                  ) : (
                    <Download size={12} />
                  )}
                </span>
              </button>
            </div>
          );
        })}

        {hiddenCount > 0 && (
          <div className={styles.turnChipWrap}>
            <button
              type="button"
              className={`${styles.turnChip} ${styles.turnChipOverflow}`}
              onClick={() => {
                if (attachments.length > 24) {
                  setListQuery("");
                  setListFilter("all");
                  setListModalOpen(true);
                } else {
                  setExpanded(true);
                }
              }}
            >
              <span className={styles.turnChipText}>
                <span className={`${styles.turnChipName} ${styles.turnChipOverflowName}`}>
                  {t("composer.attachments.moreFiles", { count: hiddenCount })}
                </span>
                <span className={styles.turnChipMeta}>
                  <span>{t("common.units.files", { count: attachments.length })}</span>
                  <span>{formatAttachmentSize(totalBytes)}</span>
                </span>
              </span>
            </button>
          </div>
        )}

        {expanded && attachments.length > TURN_FOLD_THRESHOLD && (
          <div className={styles.turnOverflowActions}>
            <button
              type="button"
              className={styles.quietStripBtn}
              onClick={() => {
                setListQuery("");
                setListFilter("all");
                setListModalOpen(true);
              }}
            >
              {t("composer.attachments.actions.searchAll", { count: attachments.length })}
            </button>
            <button
              type="button"
              className={styles.quietStripBtn}
              onClick={() => setExpanded(false)}
            >
              {t("composer.attachments.actions.collapse")}
            </button>
          </div>
        )}
      </div>

      <Dialog
        open={listModalOpen}
        onOpenChange={setListModalOpen}
        title={t("composer.attachments.turnDialog.title", { count: attachments.length })}
        description={t("composer.attachments.turnDialog.description", {
          size: formatAttachmentSize(totalBytes),
        })}
        maxWidth={560}
      >
        <div className={styles.batchDialogControls}>
          <SegmentedControl<"all" | "image" | "file">
            value={listFilter}
            onChange={setListFilter}
            options={[
              { value: "all", label: t("composer.attachments.filter.all") },
              { value: "image", label: t("composer.attachments.filter.images") },
              { value: "file", label: t("composer.attachments.filter.files") },
            ]}
          />
          <Input
            size="sm"
            wrapperClassName={styles.batchDialogSearch}
            placeholder={t("composer.attachments.filterPlaceholder")}
            value={listQuery}
            onChange={(e) => setListQuery(e.target.value)}
          />
        </div>
        <div className={styles.batchDialogList}>
          {filteredModalAttachments.length === 0 ? (
            <div className={styles.batchDialogEmpty}>{t("composer.attachments.empty")}</div>
          ) : (
            filteredModalAttachments.map((att) => {
              const meta = classifyAttachmentFile(att.name, att.mimeType, att.source);
              return (
                <div key={att.id} className={styles.batchDialogRow}>
                  <span
                    className={styles.turnChipIconWell}
                    data-category={meta.category}
                    aria-hidden="true"
                  >
                    <FileCategoryIcon
                      category={meta.category}
                      isSheet={meta.isSheet}
                      isAudio={meta.isAudio}
                      isVideo={meta.isVideo}
                      size={13}
                    />
                  </span>
                  <div className={styles.batchDialogRowMain}>
                    <span className={styles.batchDialogRowName}>{att.name}</span>
                    <span className={styles.batchDialogRowMeta}>
                      {meta.ext} · {formatAttachmentSize(att.sizeBytes)}
                    </span>
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      if (isRasterImageAttachment(att)) {
                        void openImageLightbox(att);
                      } else {
                        handleOpenNonImage(att);
                      }
                    }}
                  >
                    {t("common.actions.open")}
                  </Button>
                </div>
              );
            })
          )}
        </div>
      </Dialog>

      {lightbox && (
        <AttachmentLightbox
          imageUrl={lightbox.items[lightbox.index]?.url ?? ""}
          name={lightbox.items[lightbox.index]?.name ?? ""}
          sizeBytes={lightbox.items[lightbox.index]?.sizeBytes ?? 0}
          items={lightbox.items}
          initialIndex={lightbox.index}
          onOpenInInspector={onOpenFile}
          onClose={() => setLightbox(null)}
        />
      )}

      {textModalAttachment && (
        <AttachmentTextModal
          name={textModalAttachment.name}
          sizeBytes={textModalAttachment.sizeBytes}
          lineCount={textModalAttachment.lineCount}
          attachmentId={textModalAttachment.id}
          workspaceRelPath={textModalAttachment.workspaceRelPath}
          onOpenInInspector={onOpenFile}
          onClose={() => setTextModalAttachment(null)}
        />
      )}
    </>
  );
}
