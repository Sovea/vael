import type { TaskAttentionTone } from "@vael/shared";
import {
  ArrowLeft,
  Bot,
  FolderGit2,
  Layers,
  MessagesSquare,
  PanelLeft,
  Server,
  SlidersHorizontal,
} from "lucide-react";
import { useEffect, useMemo } from "react";
import { countConfiguredProvidersAcrossNodes } from "../lib/providers.js";
import { type SettingsTab, useVaelStore } from "../store/vael-store.js";
import layout from "../styles/layout.module.css";
import ui from "../styles/ui.module.css";
import { BotsView } from "./bots/BotsView.js";
import { FrontierSyncIndicator } from "./FrontierSyncIndicator.js";
import { GeneralView } from "./GeneralView.js";
import { NodesView } from "./NodesView.js";
import { ProfilesView } from "./ProfilesView.js";
import { ProvidersView } from "./ProvidersView.js";
import { ReposView } from "./ReposView.js";

// Keep a deep-linked or resized tab visible without scrolling the settings content.
function followTab(button: HTMLButtonElement | null) {
  const nav = button?.parentElement;
  if (!button || !nav) return;
  const reveal = () => {
    const tab = button.getBoundingClientRect();
    const rail = nav.getBoundingClientRect();
    if (tab.left < rail.left || tab.right > rail.right) {
      nav.scrollLeft += (tab.left + tab.right - rail.left - rail.right) / 2;
    }
  };
  reveal();
  const observer = new ResizeObserver(reveal);
  observer.observe(nav);
  observer.observe(button);
  return () => observer.disconnect();
}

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
  const settingsTab = useVaelStore((s) => s.settingsTab);
  const openSettings = useVaelStore((s) => s.openSettings);
  const setNav = useVaelStore((s) => s.setNav);
  const agents = useVaelStore((s) => s.agents);
  const agentsByNode = useVaelStore((s) => s.agentsByNode);
  const selectedProviderNodeId = useVaelStore((s) => s.selectedProviderNodeId);
  const loadAgentsForNode = useVaelStore((s) => s.loadAgentsForNode);
  const profiles = useVaelStore((s) => s.profiles);
  const repos = useVaelStore((s) => s.repos);
  const nodes = useVaelStore((s) => s.nodes);
  const systemUpdate = useVaelStore((s) => s.systemUpdate);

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

  const configuredProviders = useMemo(
    () => countConfiguredProvidersAcrossNodes(nodes, agentsByNode, agents, selectedProviderNodeId),
    [nodes, agentsByNode, agents, selectedProviderNodeId],
  );
  const enabledProfiles = profiles.filter((p) => p.enabled).length;
  const onlineNodes = nodes.filter((n) => n.status === "online").length;

  const tabs: Array<{
    id: SettingsTab;
    label: string;
    count?: string;
    alert?: boolean;
    icon: React.ReactNode;
  }> = [
    {
      id: "providers",
      label: "Providers",
      count: String(configuredProviders),
      icon: <Bot size={14} />,
    },
    {
      id: "profiles",
      label: "Orchestrator",
      count: String(enabledProfiles),
      icon: <Layers size={14} />,
    },
    {
      id: "repos",
      label: "Repositories",
      count: String(repos.length),
      icon: <FolderGit2 size={14} />,
    },
    {
      id: "nodes",
      label: "Machines",
      count: `${onlineNodes}/${nodes.length}`,
      icon: <Server size={14} />,
    },
    {
      id: "bots",
      label: "Bots",
      icon: <MessagesSquare size={14} />,
    },
    {
      id: "general",
      label: "General",
      alert: Boolean(systemUpdate?.updateAvailable),
      icon: <SlidersHorizontal size={14} />,
    },
  ];

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0 }}>
      <header className={layout.settingsHeader}>
        <div className={layout.settingsHeaderInner}>
          <div className={layout.settingsHeaderLead}>
            {sidebarCollapsed && onToggleSidebar && (
              <button
                type="button"
                className={layout.sidebarToggleBtn}
                title="Show sidebar (⌘B)"
                aria-label="Show sidebar"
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
              <ArrowLeft size={14} /> Tasks
            </button>
          </div>

          <nav className={layout.settingsTabs}>
            {tabs.map((tab) => {
              const active = settingsTab === tab.id;
              return (
                <button
                  key={tab.id}
                  ref={active ? followTab : undefined}
                  aria-current={active ? "page" : undefined}
                  type="button"
                  title={tab.alert ? "Update available" : undefined}
                  onClick={() => openSettings(tab.id)}
                  className={layout.settingsTabBtn}
                  data-active={active ? "true" : "false"}
                >
                  {tab.icon}
                  <span>{tab.label}</span>
                  {tab.count !== undefined && <span className={ui.countPill}>{tab.count}</span>}
                  {tab.alert && <span className={layout.settingsTabAlertDot} aria-hidden="true" />}
                </button>
              );
            })}
          </nav>
        </div>
        <FrontierSyncIndicator context="workspace" />
      </header>

      <div style={{ flex: 1, minHeight: 0, overflow: "hidden" }}>
        {settingsTab === "providers" ? (
          <ProvidersView />
        ) : settingsTab === "profiles" ? (
          <ProfilesView />
        ) : settingsTab === "repos" ? (
          <ReposView />
        ) : settingsTab === "bots" ? (
          <BotsView />
        ) : settingsTab === "general" ? (
          <GeneralView />
        ) : (
          <NodesView />
        )}
      </div>
    </div>
  );
}
