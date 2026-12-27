import { type ReactNode, useEffect, useState } from "react";
import { useVaelStore } from "../../store/vael-store.js";
import styles from "../../styles/settings-shell.module.css";

/**
 * Watches `focusedSettingId` in the store, smoothly scrolls the matching
 * `[data-setting-id]` row into view, and returns the temporarily highlighted ID.
 */
export function useSettingHighlight(): string | null {
  const focusedSettingId = useVaelStore((s) => s.focusedSettingId);
  const focusedSettingSeq = useVaelStore((s) => s.focusedSettingSeq);
  const clearFocusedSetting = useVaelStore((s) => s.clearFocusedSetting);
  const [highlightedId, setHighlightedId] = useState<string | null>(null);

  useEffect(() => {
    if (!focusedSettingId || focusedSettingSeq === 0) return;
    setHighlightedId(focusedSettingId);

    const rafId = window.requestAnimationFrame(() => {
      const target = document.querySelector<HTMLElement>(
        `[data-setting-id="${CSS.escape(focusedSettingId)}"]`,
      );
      if (target) {
        const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
        target.scrollIntoView({
          behavior: reducedMotion ? "auto" : "smooth",
          block: "center",
        });
      }
    });

    const clearTimer = window.setTimeout(() => {
      setHighlightedId((curr) => (curr === focusedSettingId ? null : curr));
      clearFocusedSetting();
    }, 1500);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.clearTimeout(clearTimer);
    };
  }, [focusedSettingId, focusedSettingSeq, clearFocusedSetting]);

  return highlightedId;
}

export function SettingsPage({
  title,
  subtitle,
  scopeLabel,
  headerAction,
  children,
}: {
  title: string;
  subtitle: string;
  scopeLabel?: string;
  headerAction?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className={styles.pageScroll}>
      <div className={styles.pageInner}>
        <header className={styles.pageHeader}>
          <div className={styles.pageHeaderCopy}>
            <div className={styles.pageTitleRow}>
              <h2 className={styles.pageTitle}>{title}</h2>
              {scopeLabel && <span className={styles.scopeTag}>{scopeLabel}</span>}
            </div>
            <p className={styles.pageSubtitle}>{subtitle}</p>
          </div>
          {headerAction}
        </header>

        <div className={styles.sectionList}>{children}</div>
      </div>
    </div>
  );
}

export function SettingsSection({
  title,
  hint,
  children,
}: {
  title?: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <section className={styles.section}>
      {(title || hint) && (
        <div className={styles.sectionHeader}>
          {title && <h3 className={styles.sectionTitle}>{title}</h3>}
          {hint && <span className={styles.sectionHint}>{hint}</span>}
        </div>
      )}
      {children}
    </section>
  );
}

export function SettingsSheet({ children }: { children: ReactNode }) {
  return <div className={styles.sheet}>{children}</div>;
}

export function SettingsRow({
  settingId,
  highlightedId,
  icon,
  title,
  badge,
  description,
  dynamicNote,
  control,
}: {
  settingId?: string;
  highlightedId?: string | null;
  icon?: ReactNode;
  title: ReactNode;
  badge?: ReactNode;
  description?: ReactNode;
  dynamicNote?: ReactNode;
  control?: ReactNode;
}) {
  const highlighted = Boolean(settingId && highlightedId === settingId);
  return (
    <div
      className={styles.sheetRow}
      data-setting-id={settingId}
      data-highlighted={highlighted ? "true" : undefined}
    >
      <div className={styles.rowCopy}>
        <div className={styles.rowTitleLine}>
          {icon && (
            <span className={styles.rowIcon} aria-hidden="true">
              {icon}
            </span>
          )}
          <strong className={styles.rowTitle}>{title}</strong>
          {badge}
        </div>
        {description && <span className={styles.rowDesc}>{description}</span>}
        {dynamicNote && <span className={styles.rowDynamicNote}>{dynamicNote}</span>}
      </div>
      {control && <div className={styles.rowControl}>{control}</div>}
    </div>
  );
}

export function SettingsRowStack({
  settingId,
  highlightedId,
  icon,
  title,
  badge,
  description,
  headerAction,
  children,
}: {
  settingId?: string;
  highlightedId?: string | null;
  icon?: ReactNode;
  title?: ReactNode;
  badge?: ReactNode;
  description?: ReactNode;
  headerAction?: ReactNode;
  children: ReactNode;
}) {
  const highlighted = Boolean(settingId && highlightedId === settingId);
  return (
    <div
      className={styles.sheetRowStack}
      data-setting-id={settingId}
      data-highlighted={highlighted ? "true" : undefined}
    >
      {(title || description || headerAction) && (
        <div className={styles.rowTop}>
          <div className={styles.rowCopy}>
            {title && (
              <div className={styles.rowTitleLine}>
                {icon && (
                  <span className={styles.rowIcon} aria-hidden="true">
                    {icon}
                  </span>
                )}
                <strong className={styles.rowTitle}>{title}</strong>
                {badge}
              </div>
            )}
            {description && <span className={styles.rowDesc}>{description}</span>}
          </div>
          {headerAction && <div className={styles.rowControl}>{headerAction}</div>}
        </div>
      )}
      {children}
    </div>
  );
}
