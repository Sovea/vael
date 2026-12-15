import type { PromptReferenceKind } from "../lib/prompt-tokens.js";
import styles from "../styles/composer.module.css";

export function ReferenceGlyph({ kind }: { kind: PromptReferenceKind }) {
  if (kind === "skill") {
    return (
      <svg
        className={styles.vrefIcon}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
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
        strokeWidth="1.5"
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
  if (kind === "stack") {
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
        <path d="M8 2.2 14 5.4 8 8.6 2 5.4Z" />
        <path d="M2 8.8 8 12l6-3.2" />
        <path d="M2 11.6 8 14.4l6-2.8" />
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
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M3 3.2h10a1.3 1.3 0 0 1 1.3 1.3v6.2A1.3 1.3 0 0 1 13 12H6.4L3 14.3V4.5A1.3 1.3 0 0 1 4.3 3.2Z" />
      </svg>
    );
  }
  return null;
}

export function ReferenceToken({
  kind,
  name,
  tooltip,
  onClick,
}: {
  kind: PromptReferenceKind;
  name: string;
  tooltip?: string;
  onClick?: () => void;
}) {
  const content =
    kind === "command" ? (
      <>
        <span className={styles.vrefSlash}>/</span>
        <span>{name}</span>
      </>
    ) : (
      <>
        <ReferenceGlyph kind={kind} />
        <span>{name}</span>
      </>
    );

  if (onClick) {
    return (
      <button
        type="button"
        className={`${styles.vref} ${styles.vrefClickable}`}
        data-kind={kind}
        title={tooltip}
        onClick={onClick}
      >
        {content}
      </button>
    );
  }

  return (
    <span className={styles.vref} data-kind={kind} title={tooltip}>
      {content}
    </span>
  );
}
