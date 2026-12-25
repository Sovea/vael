import {
  ArrowLeft,
  Bot,
  FolderGit2,
  Layers,
  PanelLeft,
  Server,
  SlidersHorizontal,
} from "lucide-react";
import { useEffect, useMemo } from "react";
import { countConfiguredProvidersAcrossNodes } from "../lib/providers.js";
import { type SettingsTab, useVaelStore } from "../store/vael-store.js";
import layout from "../styles/layout.module.css";
import ui from "../styles/ui.module.css";
import { FrontierSyncIndicator } from "./FrontierSyncIndicator.js";
import { GeneralView } from "./GeneralView.js";
import { NodesView } from "./NodesView.js";
import { ProfilesView } from "./ProfilesView.js";
import { ProvidersView } from "./ProvidersView.js";
import { ReposView } from "./ReposView.js";

export function SettingsView({
  sidebarCollapsed = false,
  hasSidebarAlert = false,
  onToggleSidebar,
}: {
  sidebarCollapsed?: boolean;
  hasSidebarAlert?: boolean;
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
      id: "general",
      label: "General",
      alert: Boolean(systemUpdate?.updateAvailable),
      icon: <SlidersHorizontal size={14} />,
    },
  ];

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0 }}>
      <header
        style={{
          position: "relative",
          zIndex: 6,
          padding: "10px 14px 0",
          borderBottom: "1px solid var(--border-hairline)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          flexShrink: 0,
          minWidth: 0,
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 10,
            minWidth: 0,
            flex: 1,
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 4,
              marginBottom: 8,
              flexShrink: 0,
            }}
          >
            {sidebarCollapsed && onToggleSidebar && (
              <button
                type="button"
                className={layout.sidebarToggleBtn}
                title="Show sidebar (⌘B)"
                aria-label="Show sidebar"
                onClick={onToggleSidebar}
              >
                <PanelLeft size={15} />
                {hasSidebarAlert && <span className={layout.sidebarToggleDot} aria-hidden="true" />}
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

          <nav
            style={{
              display: "flex",
              gap: 4,
              overflowX: "auto",
              scrollbarWidth: "none",
              minWidth: 0,
              flex: 1,
              WebkitOverflowScrolling: "touch",
            }}
          >
            {tabs.map((tab) => {
              const active = settingsTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  title={tab.alert ? "Update available" : undefined}
                  onClick={() => openSettings(tab.id)}
                  style={{
                    border: 0,
                    background: "transparent",
                    color: active ? "var(--text-primary)" : "var(--text-secondary)",
                    borderBottom: active
                      ? "2px solid var(--accent-interactive)"
                      : "2px solid transparent",
                    whiteSpace: "nowrap",
                    flexShrink: 0,
                    padding: "8px 12px 10px",
                    fontSize: 13,
                    fontWeight: active ? 600 : 500,
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 7,
                    marginBottom: -1,
                  }}
                >
                  {tab.icon}
                  <span>{tab.label}</span>
                  {tab.count !== undefined && <span className={ui.countPill}>{tab.count}</span>}
                  {tab.alert && (
                    <span
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: "50%",
                        background: "var(--brand-gold)",
                      }}
                      aria-hidden="true"
                    />
                  )}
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
        ) : settingsTab === "general" ? (
          <GeneralView />
        ) : (
          <NodesView />
        )}
      </div>
    </div>
  );
}
