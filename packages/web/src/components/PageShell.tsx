import { useT } from "@vael/i18n/react";
import type { TaskAttentionTone } from "@vael/shared";
import { PanelLeft } from "lucide-react";
import type { ReactNode } from "react";
import layout from "../styles/layout.module.css";
import styles from "../styles/page-shell.module.css";
import { type FrontierSyncContext, FrontierSyncIndicator } from "./FrontierSyncIndicator.js";

export function StageTopBar({
  sidebarCollapsed = false,
  hasSidebarAlert = false,
  sidebarAlertTone = null,
  onToggleSidebar,
  leading,
  trailing,
  bordered = false,
  syncContext = "workspace",
  className,
}: {
  sidebarCollapsed?: boolean;
  hasSidebarAlert?: boolean;
  sidebarAlertTone?: TaskAttentionTone | null;
  onToggleSidebar?: () => void;
  leading?: ReactNode;
  trailing?: ReactNode;
  bordered?: boolean;
  syncContext?: FrontierSyncContext;
  className?: string;
}) {
  const { t } = useT();
  const showToggle = sidebarCollapsed && Boolean(onToggleSidebar);
  if (!showToggle && !leading && !trailing) {
    return (
      <div className={styles.stageTopBarAnchor} data-titlebar-drag="true">
        <FrontierSyncIndicator context={syncContext} />
      </div>
    );
  }

  return (
    <header
      className={className ? `${styles.stageTopBar} ${className}` : styles.stageTopBar}
      data-bordered={bordered ? "true" : undefined}
      data-titlebar-drag="true"
    >
      <div className={styles.stageTopBarLeft}>
        {showToggle && onToggleSidebar && (
          <button
            type="button"
            className={layout.sidebarToggleBtn}
            title={t("settings.sidebar.showSidebarTitle")}
            aria-label={t("settings.sidebar.showSidebar")}
            onClick={onToggleSidebar}
          >
            <PanelLeft size={15} />
            {hasSidebarAlert && (
              <span
                className={layout.sidebarToggleDot}
                data-tone={sidebarAlertTone ?? undefined}
                aria-hidden="true"
              />
            )}
          </button>
        )}
        {leading}
      </div>
      {trailing && <div className={styles.stageTopBarRight}>{trailing}</div>}
      <FrontierSyncIndicator context={syncContext} />
    </header>
  );
}

/**
 * Shared bottom dock container for docked composers across both Task Detail and
 * compact Draft Task views. Owns safe-area bottom spacing and gradient fade.
 */
export function ComposerDock({
  editing = false,
  className,
  innerClassName,
  children,
}: {
  editing?: boolean;
  className?: string;
  innerClassName?: string;
  children: ReactNode;
}) {
  return (
    <div className={className ? `${styles.composerDock} ${className}` : styles.composerDock}>
      <div
        className={
          innerClassName
            ? `${styles.composerDockInner} ${innerClassName}`
            : styles.composerDockInner
        }
        data-editing={editing ? "true" : undefined}
      >
        {children}
      </div>
    </div>
  );
}
