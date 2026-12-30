import type { PromptReferenceKind } from "../lib/prompt-tokens.js";
import styles from "../styles/composer.module.css";

function AttachmentInlineGlyph({
  attachmentKind,
  mimeType,
}: {
  attachmentKind?: "image" | "file";
  mimeType?: string;
}) {
  if (attachmentKind === "image") {
    return (
      <svg
        className={styles.vrefAttachmentGlyph}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <rect x="2" y="2.5" width="12" height="11" rx="1.8" />
        <circle cx="5.7" cy="6.1" r="1" />
        <path d="M14 10.7 10.9 7.6a1 1 0 0 0-1.4 0L4.4 13.5" />
      </svg>
    );
  }
  if (mimeType?.startsWith("video/")) {
    return (
      <svg
        className={styles.vrefAttachmentGlyph}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <rect x="1.8" y="3.5" width="8.8" height="9" rx="1.5" />
        <path d="m14.2 5-3.6 2.3v1.4L14.2 11V5Z" />
      </svg>
    );
  }
  return (
    <svg
      className={styles.vrefAttachmentGlyph}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M3.5 2h6l3 3v9h-9z" />
      <path d="M9.5 2v3h3" />
    </svg>
  );
}

export function ReferenceGlyph({ kind }: { kind: PromptReferenceKind }) {
  if (kind === "skill") {
    return (
      <svg
        className={styles.vrefIcon}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M8 1.6 9.8 6.2 14.4 8 9.8 9.8 8 14.4 6.2 9.8 1.6 8 6.2 6.2Z" />
      </svg>
    );
  }
  if (kind === "repo") {
    return (
      <svg
        className={styles.vrefIcon}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <circle cx="4.5" cy="3.5" r="1.6" />
        <circle cx="4.5" cy="12.5" r="1.6" />
        <circle cx="11.5" cy="6" r="1.6" />
        <path d="M4.5 5.2v5.6M11.5 7.6c0 2.6-2 3.2-7 3.2" />
      </svg>
    );
  }
  if (kind === "task") {
    return (
      <svg
        className={styles.vrefIcon}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M3 3.2h10a1.3 1.3 0 0 1 1.3 1.3v6.2A1.3 1.3 0 0 1 13 12H6.4L3 14.3V4.5A1.3 1.3 0 0 1 4.3 3.2Z" />
      </svg>
    );
  }
  if (kind === "preset") {
    return (
      <svg
        className={styles.vrefIcon}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M8 2.2 2.2 5.2 8 8.2l5.8-3L8 2.2Z" />
        <path d="m2.2 8.2 5.8 3 5.8-3" />
        <path d="m2.2 11.1 5.8 3 5.8-3" />
      </svg>
    );
  }
  if (kind === "machine") {
    return (
      <svg
        className={styles.vrefIcon}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <rect x="2.2" y="2.6" width="11.6" height="4.4" rx="1.2" />
        <rect x="2.2" y="9" width="11.6" height="4.4" rx="1.2" />
        <circle cx="4.8" cy="4.8" r="0.6" fill="currentColor" stroke="none" />
        <circle cx="4.8" cy="11.2" r="0.6" fill="currentColor" stroke="none" />
      </svg>
    );
  }
  return null;
}

export function ReferenceToken({
  kind,
  name,
  tooltip,
  selected = false,
  attachmentKind,
  attachmentMimeType,
  onClick,
}: {
  kind: PromptReferenceKind;
  name: string;
  tooltip?: string;
  selected?: boolean;
  attachmentKind?: "image" | "file";
  attachmentMimeType?: string;
  onClick?: () => void;
}) {
  if (kind === "attachment") {
    const inner = (
      <>
        <AttachmentInlineGlyph attachmentKind={attachmentKind} mimeType={attachmentMimeType} />
        <span className={styles.vrefAttachmentLabel}>{name}</span>
      </>
    );
    if (onClick) {
      return (
        <button
          type="button"
          className={`${styles.vrefAttachment} ${styles.vrefClickable}`}
          data-selected={selected ? "true" : undefined}
          title={tooltip}
          onClick={onClick}
        >
          {inner}
        </button>
      );
    }
    return (
      <span
        className={styles.vrefAttachment}
        data-selected={selected ? "true" : undefined}
        title={tooltip}
      >
        {inner}
      </span>
    );
  }

  const content =
    kind === "command" ? (
      <>
        <span className={styles.vrefSlash}>/</span>
        <span className={styles.vrefLabel}>{name}</span>
      </>
    ) : (
      <>
        <ReferenceGlyph kind={kind} />
        <span className={styles.vrefLabel}>{name}</span>
      </>
    );

  if (onClick) {
    return (
      <button
        type="button"
        className={`${styles.vref} ${styles.vrefClickable}`}
        data-kind={kind}
        data-selected={selected ? "true" : undefined}
        title={tooltip}
        onClick={onClick}
      >
        {content}
      </button>
    );
  }

  return (
    <span
      className={styles.vref}
      data-kind={kind}
      data-selected={selected ? "true" : undefined}
      title={tooltip}
    >
      {content}
    </span>
  );
}
