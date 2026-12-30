import { useT } from "@vael/i18n/react";
import type { TaskAttentionTone } from "@vael/shared";
import { ArrowLeft, PanelLeft } from "lucide-react";
import { useEffect, useMemo } from "react";
import {
  getLocalizedSettingsNavById,
  getLocalizedSettingsNavItems,
} from "../lib/settings-directory.js";
import { useVaelStore } from "../store/vael-store.js";
import layout from "../styles/layout.module.css";
import styles from "../styles/settings-shell.module.css";
import ui from "../styles/ui.module.css";
import { BotsView } from "./bots/BotsView.js";
import { FrontierSyncIndicator } from "./FrontierSyncIndicator.js";
import { NodesView } from "./NodesView.js";
import { ProfilesView } from "./ProfilesView.js";
import { ProvidersView } from "./ProvidersView.js";
import { ReposView } from "./ReposView.js";
import { renderSettingsTabIcon } from "./SettingsSidebar.js";
import { AppearanceSettings } from "./settings/AppearanceSettings.js";
import { BackupMigrationSettings } from "./settings/BackupMigrationSettings.js";
import { InterfaceSettings } from "./settings/InterfaceSettings.js";
import { SystemSecuritySettings } from "./settings/SystemSecuritySettings.js";
import { WorkspaceSettings } from "./settings/WorkspaceSettings.js";

export function SettingsView({
  sidebarCollapsed = false,
  hasSidebarAlert = false,
  sidebarAlertTone = null,
  onToggleSidebar,
}: {
  sidebarCollapsed?: boolean;
  hasSidebarAlert?: boolean;
  sidebarAlertTone?: TaskAttentionTone | null;
  onToggleSidebar?: () => void;
}) {
  const { t } = useT();
  const settingsTab = useVaelStore((s) => s.settingsTab);
  const openSettings = useVaelStore((s) => s.openSettings);
  const setNav = useVaelStore((s) => s.setNav);
  const loadAgentsForNode = useVaelStore((s) => s.loadAgentsForNode);
  const nodes = useVaelStore((s) => s.nodes);
  const systemUpdate = useVaelStore((s) => s.systemUpdate);
  const botRequests = useVaelStore((s) => s.botConnectionRequests.length);
  const hubMigrated = useVaelStore((s) => s.hubMigrated);

  const onlineNodeIdsKey = useMemo(
    () =>
      nodes
        .filter((n) => n.status === "online")
        .map((n) => n.id)
        .join(","),
    [nodes],
  );

  useEffect(() => {
    if (!onlineNodeIdsKey) return;
    const ids = onlineNodeIdsKey.split(",");
    if (ids.length <= 1) return;
    for (const id of ids) {
      void loadAgentsForNode(id);
    }
  }, [onlineNodeIdsKey, loadAgentsForNode]);

  const settingsNavItems = useMemo(() => getLocalizedSettingsNavItems(t), [t]);
  const settingsNavById = useMemo(() => getLocalizedSettingsNavById(t), [t]);
  const activeNav = settingsNavById[settingsTab];
  const showDesktopBar = sidebarCollapsed;

  return (
    <div className={styles.stageWrap}>
      <header
        className={styles.stageBar}
        data-desktop-hidden={showDesktopBar ? "false" : "true"}
        data-titlebar-drag="true"
      >
        <div className={styles.stageBarLead}>
          {onToggleSidebar && (
            <button
              type="button"
              className={layout.sidebarToggleBtn}
              title={t("settings.sidebar.showMenuTitle")}
              aria-label={t("settings.sidebar.showMenu")}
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
          <button
            type="button"
            className={`${ui.btn} ${ui.btnGhost}`}
            onClick={() => setNav("tasks")}
          >
            <ArrowLeft size={14} /> {t("settings.sidebar.backToTasks")}
          </button>
          <span className={styles.stageBarCrumb}>{activeNav.label}</span>
        </div>
        <FrontierSyncIndicator context="workspace" />
      </header>

      {!showDesktopBar && (
        <div className={styles.stageAnchor}>
          <FrontierSyncIndicator context="workspace" />
        </div>
      )}

      {/* Mobile quick category strip */}
      <nav className={styles.mobileStrip} aria-label={t("settings.sidebar.sectionsAria")}>
        {settingsNavItems.map((item) => {
          const active = settingsTab === item.id;
          const hasAlert =
            (item.id === "bots" && botRequests > 0) ||
            (item.id === "system" && Boolean(systemUpdate?.updateAvailable)) ||
            (item.id === "backup" && Boolean(hubMigrated));
          return (
            <button
              key={item.id}
              type="button"
              className={styles.mobilePill}
              data-active={active ? "true" : "false"}
              aria-current={active ? "page" : undefined}
              onClick={() => openSettings(item.id)}
            >
              {renderSettingsTabIcon(item.id, 13)}
              <span>{item.shortLabel}</span>
              {hasAlert && <span className={styles.railAlertDot} aria-hidden="true" />}
            </button>
          );
        })}
      </nav>

      <div className={styles.stageBody}>
        {settingsTab === "providers" ? (
          <ProvidersView />
        ) : settingsTab === "profiles" ? (
          <ProfilesView />
        ) : settingsTab === "repos" ? (
          <ReposView />
        ) : settingsTab === "nodes" ? (
          <NodesView />
        ) : settingsTab === "appearance" ? (
          <AppearanceSettings />
        ) : settingsTab === "interface" ? (
          <InterfaceSettings />
        ) : settingsTab === "workspace" ? (
          <WorkspaceSettings />
        ) : settingsTab === "bots" ? (
          <BotsView />
        ) : settingsTab === "backup" ? (
          <BackupMigrationSettings />
        ) : (
          <SystemSecuritySettings />
        )}
      </div>
    </div>
  );
}
