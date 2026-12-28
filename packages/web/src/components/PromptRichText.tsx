import { useT } from "@vael/i18n/react";
import type { AttachmentRecord } from "@vael/shared";
import { useMemo, useState } from "react";
import {
  downloadAuthenticatedAttachment,
  fetchAuthenticatedAttachmentUrl,
  getCachedOrDirectAttachmentUrl,
} from "../api/client.js";
import { type PromptReferenceCatalog, tokenizePromptReferences } from "../lib/prompt-tokens.js";
import { useVaelStore } from "../store/vael-store.js";
import attStyles from "../styles/attachments.module.css";
import {
  AttachmentLightbox,
  AttachmentTextModal,
  formatAttachmentSize,
  isRasterImageAttachment,
  isTextPreviewableAttachment,
  type LightboxImageItem,
  useAuthenticatedAttachmentUrl,
} from "./AttachmentGallery.js";
import { ReferenceToken } from "./ReferenceToken.js";

function InlineImageAttachmentToken({
  attachment,
  tooltip,
  onOpenLightbox,
}: {
  attachment: AttachmentRecord;
  tooltip: string;
  onOpenLightbox: (url: string) => void;
}) {
  const { t } = useT();
  const { url } = useAuthenticatedAttachmentUrl(attachment.id, isRasterImageAttachment(attachment));
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);

  return (
    <span className={attStyles.inlinePeekHost}>
      <ReferenceToken
        kind="attachment"
        name={attachment.name}
        tooltip={tooltip}
        attachmentKind="image"
        attachmentMimeType={attachment.mimeType}
        onClick={() => {
          if (url) {
            onOpenLightbox(url);
          } else {
            void fetchAuthenticatedAttachmentUrl(attachment.id).then(onOpenLightbox);
          }
        }}
      />
      {url && (
        <span className={attStyles.peekCard} aria-hidden="true">
          <span className={`${attStyles.peekStage} ${attStyles.matteWell}`}>
            <img
              src={url}
              alt=""
              className={attStyles.peekStageImg}
              onLoad={(e) => {
                const img = e.currentTarget;
                if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                  setDims({ w: img.naturalWidth, h: img.naturalHeight });
                }
              }}
            />
          </span>
          <span className={attStyles.peekFoot}>
            <span>
              {dims ? `${dims.w}×${dims.h} · ` : ""}
              {formatAttachmentSize(attachment.sizeBytes)}
            </span>
            <span>
              {dims && dims.w <= 480 && dims.h <= 360 ? "1:1" : t("composer.richText.fit")}
            </span>
          </span>
        </span>
      )}
    </span>
  );
}

export function PromptRichText({
  text,
  catalog,
  attachments,
  onOpenFile,
  onOpenRepoFiles,
  onOpenTask,
}: {
  text: string;
  catalog: PromptReferenceCatalog;
  /** Attachments bound to this turn (enables inline attachment citations with hover peek & lightbox) */
  attachments?: AttachmentRecord[];
  onOpenFile?: (filePath: string) => void;
  onOpenRepoFiles?: (mountSlug: string) => void;
  onOpenTask?: (taskId: string) => void;
}) {
  const { t } = useT();
  const [lightbox, setLightbox] = useState<{ items: LightboxImageItem[]; index: number } | null>(
    null,
  );
  const [textModalAttachment, setTextModalAttachment] = useState<AttachmentRecord | null>(null);

  const effectiveCatalog = useMemo<PromptReferenceCatalog>(() => {
    if (!attachments || attachments.length === 0) return catalog;
    return {
      ...catalog,
      attachments: attachments.map((att) => ({
        id: att.id,
        name: att.name,
        kind: att.kind,
        mimeType: att.mimeType,
        sizeBytes: att.sizeBytes,
        workspaceRelPath: att.workspaceRelPath,
      })),
    };
  }, [catalog, attachments]);

  const attachmentById = useMemo(() => {
    const map = new Map<string, AttachmentRecord>();
    for (const att of attachments ?? []) {
      map.set(att.id.toLowerCase(), att);
    }
    return map;
  }, [attachments]);

  const segments = useMemo(
    () => tokenizePromptReferences(text, effectiveCatalog),
    [text, effectiveCatalog],
  );

  const openInlineImageLightbox = async (clicked: AttachmentRecord, resolvedUrl: string) => {
    const pool = (attachments ?? []).filter(isRasterImageAttachment);
    const items: LightboxImageItem[] = [];
    let targetIndex = 0;
    for (const att of pool) {
      const url = att.id === clicked.id ? resolvedUrl : getCachedOrDirectAttachmentUrl(att.id);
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

  return (
    <>
      {segments.map((seg) => {
        if (seg.kind === "text") {
          return <span key={`t-${seg.start}`}>{seg.raw}</span>;
        }

        if (seg.kind === "attachment" && seg.attachmentId) {
          const matchedAtt = attachmentById.get(seg.attachmentId.toLowerCase());
          if (matchedAtt && isRasterImageAttachment(matchedAtt)) {
            return (
              <InlineImageAttachmentToken
                key={`a-${seg.start}`}
                attachment={matchedAtt}
                tooltip={`${matchedAtt.name} (${formatAttachmentSize(matchedAtt.sizeBytes)})`}
                onOpenLightbox={(url) => void openInlineImageLightbox(matchedAtt, url)}
              />
            );
          }

          return (
            <ReferenceToken
              key={`a-${seg.start}`}
              kind="attachment"
              name={seg.name}
              tooltip={
                matchedAtt
                  ? `${matchedAtt.name} (${formatAttachmentSize(matchedAtt.sizeBytes)})`
                  : seg.tooltip
              }
              attachmentKind={seg.attachmentKind}
              attachmentMimeType={seg.attachmentMimeType}
              onClick={
                matchedAtt
                  ? () => {
                      if (isTextPreviewableAttachment(matchedAtt)) {
                        setTextModalAttachment(matchedAtt);
                      } else if (matchedAtt.workspaceRelPath && onOpenFile) {
                        onOpenFile(matchedAtt.workspaceRelPath);
                      } else {
                        void downloadAuthenticatedAttachment(matchedAtt.id, matchedAtt.name);
                      }
                    }
                  : undefined
              }
            />
          );
        }

        const isClickableFile = Boolean(seg.workspaceFilePath && onOpenFile);
        const isClickableRepo = Boolean(seg.mountedRepoSlug && onOpenRepoFiles);
        const isClickableTask = Boolean(seg.kind === "task" && seg.taskId);
        const isClickablePreset = Boolean(seg.kind === "preset" && seg.presetId);

        const handleClick =
          isClickableFile || isClickableRepo || isClickableTask || isClickablePreset
            ? () => {
                if (seg.workspaceFilePath && onOpenFile) {
                  onOpenFile(seg.workspaceFilePath);
                } else if (seg.mountedRepoSlug && onOpenRepoFiles) {
                  onOpenRepoFiles(seg.mountedRepoSlug);
                } else if (seg.taskId) {
                  if (onOpenTask) {
                    onOpenTask(seg.taskId);
                  } else {
                    useVaelStore.getState().selectTask(seg.taskId);
                  }
                } else if (seg.presetId) {
                  useVaelStore.getState().openSettings("profiles");
                }
              }
            : undefined;

        const tooltip = isClickableFile
          ? t("composer.richText.tooltipPreviewSkill", { tooltip: seg.tooltip })
          : isClickableRepo
            ? t("composer.richText.tooltipBrowseFiles", { tooltip: seg.tooltip })
            : isClickableTask
              ? t("composer.richText.tooltipOpenTask", { tooltip: seg.tooltip })
              : isClickablePreset
                ? t("composer.richText.tooltipInspectPresets", { tooltip: seg.tooltip })
                : seg.tooltip;

        return (
          <ReferenceToken
            key={`r-${seg.start}`}
            kind={seg.kind}
            name={seg.name}
            tooltip={tooltip}
            onClick={handleClick}
          />
        );
      })}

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
