import { useT } from "@vael/i18n/react";
import { BRAND, type TaskAttentionTone } from "@vael/shared";
import {
  ArrowLeft,
  ArrowRightLeft,
  Bot,
  FolderGit2,
  GitBranch,
  Layers,
  MessagesSquare,
  Palette,
  PanelLeftClose,
  Search,
  Server,
  ShieldCheck,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { countConfiguredProvidersAcrossNodes } from "../lib/providers.js";
import {
  getLocalizedSettingsGroups,
  getLocalizedSettingsNavById,
  getLocalizedSettingsNavItems,
  type SettingsTab,
  searchSettings,
} from "../lib/settings-directory.js";
import { useVaelStore } from "../store/vael-store.js";
import layout from "../styles/layout.module.css";
import styles from "../styles/settings-shell.module.css";
import { ThemeMenuTrigger } from "./ThemeControls.js";

export function renderSettingsTabIcon(tab: SettingsTab, size = 14) {
  switch (tab) {
    case "providers":
      return <Bot size={size} />;
    case "profiles":
      return <Layers size={size} />;
    case "repos":
      return <FolderGit2 size={size} />;
    case "nodes":
      return <Server size={size} />;
    case "appearance":
      return <Palette size={size} />;
    case "interface":
      return <SlidersHorizontal size={size} />;
    case "workspace":
      return <GitBranch size={size} />;
    case "bots":
      return <MessagesSquare size={size} />;
    case "system":
      return <ShieldCheck size={size} />;
    case "backup":
      return <ArrowRightLeft size={size} />;
  }
}

export function SettingsSidebar({
  attentionCount = 0,
  attentionTone = null,
  onBackToTasks,
  onCollapseSidebar,
  onSelectTab,
}: {
  attentionCount?: number;
  attentionTone?: TaskAttentionTone | null;
  onBackToTasks: () => void;
  onCollapseSidebar?: () => void;
  onSelectTab: (tab: SettingsTab, settingId?: string) => void;
}) {
  const { t } = useT();
  const settingsTab = useVaelStore((s) => s.settingsTab);
  const connection = useVaelStore((s) => s.connection);
  const bootstrapped = useVaelStore((s) => s.bootstrapped);
  const agents = useVaelStore((s) => s.agents);
  const agentsByNode = useVaelStore((s) => s.agentsByNode);
  const selectedProviderNodeId = useVaelStore((s) => s.selectedProviderNodeId);
  const botRequests = useVaelStore((s) => s.botConnectionRequests.length);
  const profiles = useVaelStore((s) => s.profiles);
  const repos = useVaelStore((s) => s.repos);
  const nodes = useVaelStore((s) => s.nodes);
  const systemUpdate = useVaelStore((s) => s.systemUpdate);
  const serverVersion = useVaelStore((s) => s.serverVersion);
  const hubMigrated = useVaelStore((s) => s.hubMigrated);
  const theme = useVaelStore((s) => s.theme);
  const themePreference = useVaelStore((s) => s.themePreference);
  const systemTheme = useVaelStore((s) => s.systemTheme);
  const palettePreference = useVaelStore((s) => s.palettePreference);
  const setThemePreference = useVaelStore((s) => s.setThemePreference);
  const setPalettePreference = useVaelStore((s) => s.setPalettePreference);

  const [query, setQuery] = useState("");
  const [activeMatchIdx, setActiveMatchIdx] = useState(0);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const configuredProviders = useMemo(
    () => countConfiguredProvidersAcrossNodes(nodes, agentsByNode, agents, selectedProviderNodeId),
    [nodes, agentsByNode, agents, selectedProviderNodeId],
  );
  const enabledProfiles = useMemo(() => profiles.filter((p) => p.enabled).length, [profiles]);
  const onlineNodes = useMemo(() => nodes.filter((n) => n.status === "online").length, [nodes]);

  const settingsGroups = useMemo(() => getLocalizedSettingsGroups(t), [t]);
  const settingsNavItems = useMemo(() => getLocalizedSettingsNavItems(t), [t]);
  const settingsNavById = useMemo(() => getLocalizedSettingsNavById(t), [t]);

  const trimmedQuery = query.trim();
  const matches = useMemo(() => searchSettings(trimmedQuery, t), [trimmedQuery, t]);

  // Allow pressing "/" anywhere outside text fields to focus settings search
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      searchInputRef.current?.focus();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const badgeCountForTab = (tab: SettingsTab): string | undefined => {
    switch (tab) {
      case "providers":
        return String(configuredProviders);
      case "profiles":
        return String(enabledProfiles);
      case "repos":
        return String(repos.length);
      case "nodes":
        return `${onlineNodes}/${nodes.length}`;
      default:
        return undefined;
    }
  };

  const alertForTab = (tab: SettingsTab): { label: string; tone?: "warn" | "error" } | null => {
    if (tab === "bots" && botRequests > 0) {
      return { label: t("fleet.bots.requests"), tone: "warn" };
    }
    if (tab === "system" && systemUpdate?.updateAvailable) {
      return { label: t("settings.sidebar.alert.updateAvailable"), tone: "warn" };
    }
    if (tab === "backup" && hubMigrated) {
      return { label: t("settings.sidebar.alert.hubMigrated"), tone: "warn" };
    }
    if (tab === "providers" && bootstrapped && configuredProviders === 0) {
      return { label: t("settings.sidebar.alert.noProvider"), tone: "warn" };
    }
    return null;
  };

  const versionLabel = systemUpdate?.currentVersion ?? serverVersion;

  return (
    <>
      <div className={styles.railTopRow} data-titlebar-drag="true">
        <button
          type="button"
          className={styles.backBtn}
          onClick={onBackToTasks}
          title={t("settings.sidebar.backToTasksTitle")}
        >
          <ArrowLeft size={14} />
          <span>{t("settings.sidebar.backToTasks")}</span>
          {attentionCount > 0 && (
            <span
              className={styles.backAttentionPill}
              data-tone={attentionTone ?? undefined}
              title={t("settings.sidebar.attentionPillTitle", { count: attentionCount })}
            >
              {attentionCount}
            </span>
          )}
        </button>

        {onCollapseSidebar && (
          <button
            type="button"
            className={layout.sidebarToggleBtn}
            title={t("settings.sidebar.hideSidebarTitle")}
            aria-label={t("settings.sidebar.hideSidebar")}
            onClick={onCollapseSidebar}
          >
            <PanelLeftClose size={14.5} />
          </button>
        )}
      </div>

      <div className={styles.railSearchWrap}>
        <div className={styles.railSearchWell}>
          <Search size={13} className={styles.railSearchIcon} aria-hidden="true" />
          <input
            ref={searchInputRef}
            type="text"
            className={styles.railSearchInput}
            placeholder={t("settings.sidebar.searchPlaceholder")}
            aria-label={t("settings.sidebar.searchAria")}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveMatchIdx(0);
            }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                if (query) {
                  e.preventDefault();
                  e.stopPropagation();
                  setQuery("");
                } else {
                  searchInputRef.current?.blur();
                }
                return;
              }
              if (!trimmedQuery || matches.length === 0) return;
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActiveMatchIdx((idx) => (idx + 1) % matches.length);
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveMatchIdx((idx) => (idx - 1 + matches.length) % matches.length);
              } else if (e.key === "Enter") {
                e.preventDefault();
                const chosen = matches[activeMatchIdx] ?? matches[0];
                if (chosen) {
                  onSelectTab(chosen.entry.tab, chosen.entry.id);
                  setQuery("");
                }
              }
            }}
          />
          {query ? (
            <button
              type="button"
              className={styles.railSearchClear}
              aria-label={t("settings.sidebar.clearSearch")}
              onClick={() => {
                setQuery("");
                searchInputRef.current?.focus();
              }}
            >
              <X size={12} />
            </button>
          ) : (
            <span className={styles.railSearchHint} aria-hidden="true">
              /
            </span>
          )}
        </div>
      </div>

      <nav className={styles.railNavScroll} aria-label={t("settings.sidebar.sectionsAria")}>
        {trimmedQuery ? (
          matches.length > 0 ? (
            <div
              className={styles.searchResults}
              role="listbox"
              aria-label={t("settings.sidebar.matchingSettingsAria")}
            >
              {matches.map((match, idx) => {
                const sectionMeta = settingsNavById[match.entry.tab];
                return (
                  <button
                    key={match.entry.id}
                    type="button"
                    role="option"
                    aria-selected={idx === activeMatchIdx}
                    className={styles.searchResultItem}
                    data-active={idx === activeMatchIdx ? "true" : "false"}
                    onMouseEnter={() => setActiveMatchIdx(idx)}
                    onClick={() => {
                      onSelectTab(match.entry.tab, match.entry.id);
                      setQuery("");
                    }}
                  >
                    <span className={styles.searchResultTop}>
                      <span className={styles.searchResultTitle}>{match.entry.title}</span>
                      <span className={styles.searchResultSection}>{sectionMeta.shortLabel}</span>
                    </span>
                    <span className={styles.searchResultDesc}>{match.entry.description}</span>
                  </button>
                );
              })}
            </div>
          ) : (
            <div className={styles.searchEmpty}>
              <span>{t("settings.sidebar.noMatches", { query: trimmedQuery })}</span>
              <span>{t("settings.sidebar.noMatchesHint")}</span>
            </div>
          )
        ) : (
          settingsGroups.map((group) => {
            const items = settingsNavItems.filter((item) => item.group === group.id);
            return (
              <div key={group.id} className={styles.railGroup}>
                <div className={styles.railGroupLabel}>{group.label}</div>
                {items.map((item) => {
                  const active = settingsTab === item.id;
                  const count = badgeCountForTab(item.id);
                  const alert = alertForTab(item.id);
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className={styles.railNavItem}
                      data-active={active ? "true" : "false"}
                      aria-current={active ? "page" : undefined}
                      title={alert ? alert.label : undefined}
                      onClick={() => onSelectTab(item.id)}
                    >
                      <span className={styles.railNavItemLead}>
                        <span className={styles.railNavIcon} aria-hidden="true">
                          {renderSettingsTabIcon(item.id, 14)}
                        </span>
                        <span className={styles.railNavLabel}>{item.label}</span>
                      </span>
                      {(count !== undefined || alert) && (
                        <span className={styles.railNavTrail}>
                          {alert && (
                            <span
                              className={styles.railAlertDot}
                              data-tone={alert.tone}
                              aria-hidden="true"
                            />
                          )}
                          {count !== undefined && (
                            <span className={styles.railNavCount}>{count}</span>
                          )}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            );
          })
        )}
      </nav>

      <div className={styles.railFooter}>
        <div className={styles.railVersionMeta}>
          <span className={layout.connDot} data-state={connection} />
          <span className={styles.railVersionText}>
            {BRAND.name}
            {versionLabel ? <span className="mono"> v{versionLabel}</span> : null}
          </span>
        </div>

        <ThemeMenuTrigger
          preference={themePreference}
          systemTheme={systemTheme}
          onChange={setThemePreference}
          palettePreference={palettePreference}
          resolvedTheme={theme}
          onPaletteChange={setPalettePreference}
          triggerClassName={layout.footerIconBtn}
          side="top"
          align="end"
          iconSize={14}
        />
      </div>
    </>
  );
}
