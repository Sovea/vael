import type { AttachmentRecord, AttachmentSource } from "@vael/shared";
import {
  Check,
  Copy,
  Download,
  ExternalLink,
  Image as ImageIcon,
  Maximize2,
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

export function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function fileExtensionBadge(name: string, mimeType: string, source: AttachmentSource): string {
  if (source === "pasted_text") return "TXT";
  const dot = name.lastIndexOf(".");
  if (dot > 0 && dot < name.length - 1) {
    const ext = name.slice(dot + 1).toUpperCase();
    if (ext.length <= 4) return ext;
  }
  if (mimeType === "application/pdf") return "PDF";
  if (mimeType === "application/json") return "JSON";
  if (mimeType.startsWith("text/")) return "TXT";
  return "FILE";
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
          ? `${item.name} — ${item.error}`
          : `${item.name} (${formatAttachmentSize(item.sizeBytes)})`
      }
    >
      <button
        type="button"
        className={styles.imageSpecimenBtn}
        aria-label={`Preview ${item.name}`}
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
      </button>

      <button
        type="button"
        className={styles.specimenRemoveBtn}
        aria-label={`Remove ${item.name}`}
        onClick={onRemove}
      >
        <X size={11} />
      </button>

      {item.status === "uploading" && (
        <div className={styles.uploadHairline} aria-hidden="true">
          <div className={styles.uploadHairlineBar} />
        </div>
      )}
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
            const metaText = item.lineCount
              ? `${item.lineCount.toLocaleString()} lines  ${formatAttachmentSize(item.sizeBytes)}`
              : formatAttachmentSize(item.sizeBytes);
            return (
              <div
                key={item.localId}
                className={`${styles.specimen} ${styles.clippingSpecimen}`}
                data-state={item.status}
                title={item.error ?? item.name}
              >
                <div className={styles.clippingExcerpt}>{item.previewText || item.name}</div>
                <div className={styles.clippingFoot}>
                  {item.error ? (
                    <span className={styles.fileSpecimenError}>{item.error}</span>
                  ) : (
                    <span className={styles.clippingMeta}>{metaText}</span>
                  )}
                  {item.rawPastedText !== null && (
                    <button
                      type="button"
                      className={styles.clippingExpandBtn}
                      onClick={() => onExpandPastedText(item.localId)}
                    >
                      Expand
                    </button>
                  )}
                </div>
                <button
                  type="button"
                  className={styles.specimenRemoveBtn}
                  aria-label={`Remove ${item.name}`}
                  onClick={() => onRemove(item.localId)}
                >
                  <X size={11} />
                </button>
                {item.status === "uploading" && (
                  <div className={styles.uploadHairline} aria-hidden="true">
                    <div className={styles.uploadHairlineBar} />
                  </div>
                )}
              </div>
            );
          }

          const badge = fileExtensionBadge(item.name, item.mimeType, item.source);
          return (
            <div
              key={item.localId}
              className={`${styles.specimen} ${styles.fileSpecimen}`}
              data-state={item.status}
              title={item.error ? `${item.name} — ${item.error}` : item.name}
            >
              <span className={styles.fileTypeBadge} aria-hidden="true">
                {badge}
              </span>
              <div className={styles.fileSpecimenBody}>
                <span className={styles.fileSpecimenName}>{item.name}</span>
                {item.error ? (
                  <span className={styles.fileSpecimenError}>{item.error}</span>
                ) : (
                  <span className={styles.fileSpecimenSize}>
                    {formatAttachmentSize(item.sizeBytes)}
                  </span>
                )}
              </div>
              <button
                type="button"
                className={styles.specimenRemoveBtn}
                aria-label={`Remove ${item.name}`}
                onClick={() => onRemove(item.localId)}
              >
                <X size={11} />
              </button>
              {item.status === "uploading" && (
                <div className={styles.uploadHairline} aria-hidden="true">
                  <div className={styles.uploadHairlineBar} />
                </div>
              )}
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
    </>
  );
}

function AttachmentTextModal({
  attachment,
  onOpenInInspector,
  onClose,
}: {
  attachment: AttachmentRecord;
  onOpenInInspector?: (path: string) => void;
  onClose: () => void;
}) {
  const [text, setText] = useState<string | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setText(null);
    setError(null);
    void fetchAttachmentTextPreview(attachment.id)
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
  }, [attachment.id]);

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

  const meta =
    attachment.lineCount && attachment.lineCount > 0
      ? `${attachment.lineCount.toLocaleString()} lines  ${formatAttachmentSize(attachment.sizeBytes)}`
      : formatAttachmentSize(attachment.sizeBytes);

  return createPortal(
    <div
      className={styles.lightboxBackdrop}
      role="dialog"
      aria-modal="true"
      aria-label={`Preview ${attachment.name}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") onClose();
      }}
    >
      <div className={styles.textModalCard}>
        <div className={styles.textModalHeader}>
          <div className={styles.lightboxInfo}>
            <span className={styles.lightboxTitle}>{attachment.name}</span>
            <span className={styles.lightboxSize}>{meta}</span>
          </div>
          <div className={styles.lightboxActions}>
            {text !== null && (
              <button
                type="button"
                className={styles.lightboxActionBtn}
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
            {attachment.workspaceRelPath && onOpenInInspector && (
              <button
                type="button"
                className={styles.lightboxActionBtn}
                onClick={() => {
                  onOpenInInspector(attachment.workspaceRelPath ?? "");
                  onClose();
                }}
              >
                <ExternalLink size={12} />
                <span>Inspect</span>
              </button>
            )}
            <button
              type="button"
              className={styles.lightboxActionBtn}
              onClick={() => void downloadAuthenticatedAttachment(attachment.id, attachment.name)}
            >
              <Download size={12} />
              <span>Download</span>
            </button>
            <button
              type="button"
              className={styles.lightboxActionBtn}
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

function TurnImageItem({
  attachment,
  single,
  onOpenLightbox,
}: {
  attachment: AttachmentRecord;
  single: boolean;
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

  return (
    <button
      type="button"
      className={styles.turnSpecimenCard}
      data-kind="image"
      data-single={single ? "true" : "false"}
      data-error={showError ? "true" : "false"}
      title={
        showError
          ? `Failed to load ${attachment.name} — click to retry`
          : `Preview ${attachment.name} (${formatAttachmentSize(attachment.sizeBytes)})`
      }
      onClick={() => {
        if (showError) {
          setImgFailed(false);
          setRetryNonce((n) => n + 1);
          return;
        }
        if (url) onOpenLightbox(url);
      }}
    >
      <span className={styles.turnThumbFrame}>
        {url && !imgFailed ? (
          <img
            src={url}
            alt={attachment.name}
            className={styles.turnThumbImg}
            onError={() => setImgFailed(true)}
          />
        ) : (
          <span className={styles.turnThumbPlaceholder}>
            {showError ? <RotateCcw size={14} /> : <ImageIcon size={15} />}
          </span>
        )}
      </span>

      <span className={styles.turnFileText}>
        <span className={styles.turnFileName}>{attachment.name}</span>
        <span className={styles.turnFileMeta}>
          {showError ? "Tap to retry" : formatAttachmentSize(attachment.sizeBytes)}
        </span>
      </span>

      <span className={styles.turnCardCue} aria-hidden="true">
        {showError ? <RotateCcw size={12} /> : <Maximize2 size={12} />}
      </span>
    </button>
  );
}

export function RunAttachmentGallery({
  attachments,
  hasPromptText,
  onOpenFile,
}: {
  attachments: AttachmentRecord[];
  hasPromptText: boolean;
  onOpenFile?: (filePath: string) => void;
}) {
  const [lightbox, setLightbox] = useState<{
    url: string;
    attachment: AttachmentRecord;
  } | null>(null);
  const [textModalAttachment, setTextModalAttachment] = useState<AttachmentRecord | null>(null);

  if (attachments.length === 0) return null;

  const isSingle = attachments.length === 1;

  return (
    <>
      <div className={styles.turnShelf} data-has-prompt={hasPromptText ? "true" : "false"}>
        {attachments.map((att) => {
          const isRasterImage = att.kind === "image" && att.mimeType !== "image/svg+xml";
          if (isRasterImage) {
            return (
              <TurnImageItem
                key={att.id}
                attachment={att}
                single={isSingle}
                onOpenLightbox={(url) => setLightbox({ url, attachment: att })}
              />
            );
          }

          const badge = fileExtensionBadge(att.name, att.mimeType, att.source);
          const meta =
            att.lineCount && att.lineCount > 0
              ? `${att.lineCount.toLocaleString()} lines  ${formatAttachmentSize(att.sizeBytes)}`
              : formatAttachmentSize(att.sizeBytes);
          const canPreviewText = isTextPreviewableAttachment(att);

          return (
            <button
              key={att.id}
              type="button"
              className={styles.turnSpecimenCard}
              data-kind="file"
              data-single={isSingle ? "true" : "false"}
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
              <span className={styles.turnFileBadge} aria-hidden="true">
                {badge}
              </span>
              <span className={styles.turnFileText}>
                <span className={styles.turnFileName}>{att.name}</span>
                <span className={styles.turnFileMeta}>{meta}</span>
              </span>
            </button>
          );
        })}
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
          attachment={textModalAttachment}
          onOpenInInspector={onOpenFile}
          onClose={() => setTextModalAttachment(null)}
        />
      )}
    </>
  );
}
