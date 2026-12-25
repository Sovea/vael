import type { AttachmentRecord, AttachmentSource } from "@vael/shared";
import {
  Braces,
  Check,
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
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import {
  downloadAuthenticatedAttachment,
  fetchAttachmentTextPreview,
  fetchAuthenticatedAttachmentUrl,
  getCachedOrDirectAttachmentUrl,
} from "../api/client.js";
import styles from "../styles/attachments.module.css";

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
  status: "uploading" | "ready" | "error";
  record: AttachmentRecord | null;
  error: string | null;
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
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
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
  size = 16,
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

function isTextPreviewableAttachment(att: AttachmentRecord): boolean {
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

function useAuthenticatedAttachmentUrl(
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
  onOpenInInspector,
  onClose,
}: {
  imageUrl: string;
  name: string;
  sizeBytes: number;
  attachmentId?: string | null;
  workspaceRelPath?: string | null;
  onOpenInInspector?: (path: string) => void;
  onClose: () => void;
}) {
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
      aria-label={`Preview ${name}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
    >
      <div className={styles.lightboxStage}>
        <img src={imageUrl} alt={name} className={styles.lightboxImg} />
      </div>

      <div className={styles.lightboxBar}>
        <div className={styles.lightboxInfo}>
          <span className={styles.lightboxTitle}>{name}</span>
          <span className={styles.lightboxSize}>{formatAttachmentSize(sizeBytes)}</span>
        </div>

        <div className={styles.lightboxActions}>
          {workspaceRelPath && onOpenInInspector && (
            <button
              type="button"
              className={styles.lightboxActionBtn}
              onClick={() => {
                onOpenInInspector(workspaceRelPath);
                onClose();
              }}
            >
              <ExternalLink size={12} />
              <span>Inspect</span>
            </button>
          )}
          {attachmentId && (
            <button
              type="button"
              className={styles.lightboxActionBtn}
              onClick={() => void downloadAuthenticatedAttachment(attachmentId, name)}
            >
              <Download size={12} />
              <span>Download</span>
            </button>
          )}
          <button
            type="button"
            className={styles.lightboxActionBtn}
            aria-label="Close preview"
            onClick={onClose}
          >
            <X size={13} />
            <span>Close</span>
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function AttachmentTextModal({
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
          setError(err instanceof Error ? err.message : "Failed to load attachment");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [attachmentId, localText]);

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
      aria-label={`Preview ${name}`}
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
                  <span>{lineCount.toLocaleString()} lines</span>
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
                <span>Insert inline</span>
              </button>
            )}
            {text !== null && (
              <button
                type="button"
                className={styles.textModalActionBtn}
                onClick={() => {
                  void navigator.clipboard.writeText(text).then(() => {
                    setCopied(true);
                    window.setTimeout(() => setCopied(false), 1600);
                  });
                }}
              >
                {copied ? <Check size={12} /> : <Copy size={12} />}
                <span>{copied ? "Copied" : "Copy"}</span>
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
                <span>Inspect</span>
              </button>
            )}
            {attachmentId && (
              <button
                type="button"
                className={styles.textModalActionBtn}
                onClick={() => void downloadAuthenticatedAttachment(attachmentId, name)}
              >
                <Download size={12} />
                <span>Download</span>
              </button>
            )}
            <button
              type="button"
              className={styles.textModalActionBtn}
              data-icon-only="true"
              aria-label="Close preview"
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
            <div className={styles.textModalStatus}>Loading preview…</div>
          ) : (
            <>
              {truncated && (
                <div className={styles.textModalNotice}>
                  Showing the first 512 KB. Download to view the complete file.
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

function ComposerImageSpecimen({
  item,
  onPreview,
  onRemove,
  onRetry,
}: {
  item: ComposerAttachmentItem;
  onPreview: (url: string) => void;
  onRemove: () => void;
  onRetry?: () => void;
}) {
  const { url: remoteUrl } = useAuthenticatedAttachmentUrl(
    item.record?.id ?? null,
    !item.previewUrl &&
      item.kind === "image" &&
      item.mimeType !== "image/svg+xml" &&
      item.status === "ready",
  );
  const src = item.previewUrl ?? remoteUrl;

  return (
    <div
      className={`${styles.specimen} ${styles.imageSpecimen}`}
      data-state={item.status}
      title={
        item.error
          ? `${item.name} — ${item.error} (click to retry)`
          : `${item.name} (${formatAttachmentSize(item.sizeBytes)})`
      }
    >
      <div className={styles.specimenFrame}>
        <button
          type="button"
          className={styles.imageSpecimenBtn}
          aria-label={item.status === "error" ? `Retry ${item.name}` : `Preview ${item.name}`}
          onClick={() => {
            if (item.status === "error" && onRetry) {
              onRetry();
            } else if (src) {
              onPreview(src);
            }
          }}
        >
          {src ? (
            <img src={src} alt={item.name} className={styles.imageSpecimenImg} />
          ) : (
            <span className={styles.imageSpecimenPlaceholder}>
              {item.status === "error" ? <RotateCcw size={15} /> : <ImageIcon size={16} />}
            </span>
          )}
          {src && item.status === "ready" && (
            <span className={styles.imageSpecimenHoverCue} aria-hidden="true">
              <Maximize2 size={11} />
            </span>
          )}
          {item.status === "uploading" && <span className={styles.uploadVeil} aria-hidden="true" />}
        </button>

        {item.status === "uploading" && (
          <div className={styles.uploadHairline} aria-hidden="true">
            <div className={styles.uploadHairlineBar} />
          </div>
        )}
      </div>

      <button
        type="button"
        className={styles.specimenRemoveBtn}
        aria-label={`Remove ${item.name}`}
        onClick={onRemove}
      >
        <X size={11} strokeWidth={2.2} />
      </button>
    </div>
  );
}

export function ComposerAttachmentStrip({
  items,
  onRemove,
  onExpandPastedText,
  onRetry,
}: {
  items: ComposerAttachmentItem[];
  onRemove: (localId: string) => void;
  onExpandPastedText: (localId: string) => void;
  onRetry?: (localId: string) => void;
}) {
  const [lightbox, setLightbox] = useState<{
    url: string;
    name: string;
    sizeBytes: number;
    attachmentId: string | null;
  } | null>(null);
  const [textPreview, setTextPreview] = useState<ComposerAttachmentItem | null>(null);

  if (items.length === 0) return null;

  return (
    <>
      <section className={styles.composerStrip} aria-label="Attached files">
        {items.map((item) => {
          if (item.kind === "image") {
            return (
              <ComposerImageSpecimen
                key={item.localId}
                item={item}
                onPreview={(url) =>
                  setLightbox({
                    url,
                    name: item.name,
                    sizeBytes: item.sizeBytes,
                    attachmentId: item.record?.id ?? null,
                  })
                }
                onRemove={() => onRemove(item.localId)}
                onRetry={onRetry ? () => onRetry(item.localId) : undefined}
              />
            );
          }

          if (item.source === "pasted_text") {
            const canPreview = item.rawPastedText !== null || item.record !== null;
            return (
              <div
                key={item.localId}
                className={`${styles.specimen} ${styles.clippingSpecimen}`}
                data-state={item.status}
                title={item.error ? `${item.name} — ${item.error}` : item.name}
              >
                <div className={`${styles.specimenFrame} ${styles.clippingFrame}`}>
                  <button
                    type="button"
                    className={styles.clippingPreviewBtn}
                    disabled={!canPreview && item.status !== "error"}
                    aria-label={`Preview ${item.name}`}
                    onClick={() => {
                      if (item.status === "error" && onRetry) {
                        onRetry(item.localId);
                      } else if (canPreview) {
                        setTextPreview(item);
                      }
                    }}
                  >
                    <span className={styles.clippingExcerpt}>{item.previewText || item.name}</span>
                  </button>
                  <div className={styles.clippingFoot}>
                    {item.error ? (
                      <span className={styles.fileSpecimenError}>{item.error}</span>
                    ) : (
                      <span className={styles.clippingMeta}>
                        {item.lineCount ? (
                          <span>{item.lineCount.toLocaleString()} lines</span>
                        ) : null}
                        <span>{formatAttachmentSize(item.sizeBytes)}</span>
                      </span>
                    )}
                    {item.status === "error" && onRetry ? (
                      <button
                        type="button"
                        className={styles.clippingExpandBtn}
                        onClick={() => onRetry(item.localId)}
                      >
                        Retry
                      </button>
                    ) : (
                      item.rawPastedText !== null && (
                        <button
                          type="button"
                          className={styles.clippingExpandBtn}
                          onClick={() => onExpandPastedText(item.localId)}
                        >
                          Expand
                        </button>
                      )
                    )}
                  </div>
                  {item.status === "uploading" && (
                    <div className={styles.uploadHairline} aria-hidden="true">
                      <div className={styles.uploadHairlineBar} />
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  className={styles.specimenRemoveBtn}
                  aria-label={`Remove ${item.name}`}
                  onClick={() => onRemove(item.localId)}
                >
                  <X size={11} strokeWidth={2.2} />
                </button>
              </div>
            );
          }

          const fileMeta = classifyAttachmentFile(item.name, item.mimeType, item.source);
          return (
            <div
              key={item.localId}
              className={`${styles.specimen} ${styles.fileSpecimen}`}
              data-state={item.status}
              title={item.error ? `${item.name} — ${item.error}` : item.name}
            >
              <div className={`${styles.specimenFrame} ${styles.fileFrame}`}>
                <span
                  className={styles.fileIconTile}
                  data-category={fileMeta.category}
                  aria-hidden="true"
                >
                  <FileCategoryIcon
                    category={fileMeta.category}
                    isSheet={fileMeta.isSheet}
                    isAudio={fileMeta.isAudio}
                    isVideo={fileMeta.isVideo}
                    size={16}
                  />
                </span>
                <div className={styles.fileSpecimenBody}>
                  <span className={styles.fileSpecimenName}>{item.name}</span>
                  {item.error ? (
                    <span className={styles.fileSpecimenErrorRow}>
                      <span className={styles.fileSpecimenError}>{item.error}</span>
                      {onRetry && (
                        <button
                          type="button"
                          className={styles.fileRetryBtn}
                          onClick={() => onRetry(item.localId)}
                        >
                          Retry
                        </button>
                      )}
                    </span>
                  ) : (
                    <span className={styles.fileSpecimenMeta}>
                      <span className={styles.fileSpecimenExt}>{fileMeta.ext}</span>
                      <span>{formatAttachmentSize(item.sizeBytes)}</span>
                    </span>
                  )}
                </div>
                {item.status === "uploading" && (
                  <div className={styles.uploadHairline} aria-hidden="true">
                    <div className={styles.uploadHairlineBar} />
                  </div>
                )}
              </div>

              <button
                type="button"
                className={styles.specimenRemoveBtn}
                aria-label={`Remove ${item.name}`}
                onClick={() => onRemove(item.localId)}
              >
                <X size={11} strokeWidth={2.2} />
              </button>
            </div>
          );
        })}
      </section>

      {lightbox && (
        <AttachmentLightbox
          imageUrl={lightbox.url}
          name={lightbox.name}
          sizeBytes={lightbox.sizeBytes}
          attachmentId={lightbox.attachmentId}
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

function TurnImageItem({
  attachment,
  layout,
  onOpenLightbox,
}: {
  attachment: AttachmentRecord;
  layout: "single" | "pair" | "grid";
  onOpenLightbox: (url: string) => void;
}) {
  const [retryNonce, setRetryNonce] = useState(0);
  const [imgFailed, setImgFailed] = useState(false);
  const { url, failed } = useAuthenticatedAttachmentUrl(
    attachment.id,
    attachment.kind === "image" && attachment.mimeType !== "image/svg+xml",
    retryNonce,
  );

  const showError = failed || imgFailed;

  if (showError) {
    return (
      <button
        type="button"
        className={styles.turnImageErrorCard}
        title={`Failed to load ${attachment.name} — click to retry`}
        onClick={() => {
          setImgFailed(false);
          setRetryNonce((n) => n + 1);
        }}
      >
        <span className={styles.turnImageErrorIcon} aria-hidden="true">
          <RotateCcw size={14} />
        </span>
        <span className={styles.turnFileText}>
          <span className={styles.turnFileName}>{attachment.name}</span>
          <span className={styles.turnFileMeta}>Tap to reload image</span>
        </span>
      </button>
    );
  }

  return (
    <button
      type="button"
      className={styles.turnImageTile}
      data-layout={layout}
      title={`Preview ${attachment.name} (${formatAttachmentSize(attachment.sizeBytes)})`}
      aria-label={`Preview ${attachment.name}`}
      onClick={() => {
        if (url) onOpenLightbox(url);
      }}
    >
      {url ? (
        <img
          src={url}
          alt={attachment.name}
          className={styles.turnImageImg}
          onError={() => setImgFailed(true)}
        />
      ) : (
        <span className={styles.turnImageSkeleton}>
          <ImageIcon size={18} />
        </span>
      )}

      <span className={styles.turnImageOverlay} aria-hidden="true">
        <span className={styles.turnImageOverlayName}>{attachment.name}</span>
        <span className={styles.turnImageOverlayIcon}>
          <Maximize2 size={11} />
        </span>
      </span>
    </button>
  );
}

export function RunAttachmentGallery({
  attachments,
  hasPromptText = false,
  align = "start",
  onOpenFile,
}: {
  attachments: AttachmentRecord[];
  hasPromptText?: boolean;
  align?: "start" | "end";
  onOpenFile?: (filePath: string) => void;
}) {
  const [lightbox, setLightbox] = useState<{
    url: string;
    attachment: AttachmentRecord;
  } | null>(null);
  const [textModalAttachment, setTextModalAttachment] = useState<AttachmentRecord | null>(null);

  if (attachments.length === 0) return null;

  const rasterImages: AttachmentRecord[] = [];
  const nonImages: AttachmentRecord[] = [];
  for (const att of attachments) {
    if (att.kind === "image" && att.mimeType !== "image/svg+xml") {
      rasterImages.push(att);
    } else {
      nonImages.push(att);
    }
  }

  const imageLayout: "single" | "pair" | "grid" =
    rasterImages.length === 1 ? "single" : rasterImages.length === 2 ? "pair" : "grid";

  return (
    <>
      <div
        className={styles.turnShelf}
        data-align={align}
        data-has-prompt={hasPromptText ? "true" : "false"}
      >
        {rasterImages.length > 0 && (
          <div className={styles.turnImageGrid} data-align={align} data-layout={imageLayout}>
            {rasterImages.map((att) => (
              <TurnImageItem
                key={att.id}
                attachment={att}
                layout={imageLayout}
                onOpenLightbox={(url) => setLightbox({ url, attachment: att })}
              />
            ))}
          </div>
        )}

        {nonImages.length > 0 && (
          <div className={styles.turnFileRow} data-align={align}>
            {nonImages.map((att) => {
              if (att.source === "pasted_text") {
                return (
                  <button
                    key={att.id}
                    type="button"
                    className={styles.turnClippingCard}
                    title={`Preview ${att.name}`}
                    onClick={() => setTextModalAttachment(att)}
                  >
                    <span className={styles.turnClippingExcerpt}>
                      {att.previewText || att.name}
                    </span>
                    <span className={styles.turnClippingFoot}>
                      <span className={styles.turnClippingMeta}>
                        {att.lineCount && att.lineCount > 0 ? (
                          <span>{att.lineCount.toLocaleString()} lines</span>
                        ) : null}
                        <span>{formatAttachmentSize(att.sizeBytes)}</span>
                      </span>
                      <span className={styles.turnCardCue} aria-hidden="true">
                        <Maximize2 size={11} />
                      </span>
                    </span>
                  </button>
                );
              }

              const fileMeta = classifyAttachmentFile(att.name, att.mimeType, att.source);
              const canPreviewText = isTextPreviewableAttachment(att);
              const canOpenInInspector = Boolean(att.workspaceRelPath && onOpenFile);

              return (
                <button
                  key={att.id}
                  type="button"
                  className={styles.turnFileCard}
                  title={
                    canPreviewText
                      ? `Preview ${att.name}`
                      : att.workspaceRelPath
                        ? `Open ${att.workspaceRelPath}`
                        : `Download ${att.name}`
                  }
                  onClick={() => {
                    if (canPreviewText) {
                      setTextModalAttachment(att);
                    } else if (att.workspaceRelPath && onOpenFile) {
                      onOpenFile(att.workspaceRelPath);
                    } else {
                      void downloadAuthenticatedAttachment(att.id, att.name);
                    }
                  }}
                >
                  <span
                    className={styles.turnFileIconTile}
                    data-category={fileMeta.category}
                    aria-hidden="true"
                  >
                    <FileCategoryIcon
                      category={fileMeta.category}
                      isSheet={fileMeta.isSheet}
                      isAudio={fileMeta.isAudio}
                      isVideo={fileMeta.isVideo}
                      size={15}
                    />
                  </span>
                  <span className={styles.turnFileText}>
                    <span className={styles.turnFileName}>{att.name}</span>
                    <span className={styles.turnFileMeta}>
                      <span className={styles.turnFileExt}>{fileMeta.ext}</span>
                      <span>{formatAttachmentSize(att.sizeBytes)}</span>
                    </span>
                  </span>
                  <span className={styles.turnCardCue} aria-hidden="true">
                    {canPreviewText ? (
                      <Eye size={12} />
                    ) : canOpenInInspector ? (
                      <ExternalLink size={12} />
                    ) : (
                      <Download size={12} />
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {lightbox && (
        <AttachmentLightbox
          imageUrl={lightbox.url}
          name={lightbox.attachment.name}
          sizeBytes={lightbox.attachment.sizeBytes}
          attachmentId={lightbox.attachment.id}
          workspaceRelPath={lightbox.attachment.workspaceRelPath}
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
