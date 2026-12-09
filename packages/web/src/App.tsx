import type { TaskDetail } from "@vael/shared";
import {
  ChevronDown,
  ChevronRight,
  Moon,
  PanelLeft,
  Plus,
  Search,
  Settings,
  Sun,
} from "lucide-react";
import { useEffect, useState } from "react";
import { getDesktopBridge } from "./bridge/desktop.js";
import { CommandPalette } from "./components/CommandPalette.js";
import { DraftTaskView } from "./components/DraftTaskView.js";
import { SettingsView } from "./components/SettingsView.js";
import { TaskDetailView } from "./components/TaskDetailView.js";
import { TaskInspectorDrawer } from "./components/TaskInspectorDrawer.js";
import { type InspectorToolId, useVaelStore } from "./store/vael-store.js";
import layout from "./styles/layout.module.css";
import ui from "./styles/ui.module.css";

function SidebarTaskRow({
  task,
  selected,
  tone,
  onSelect,
}: {
  task: TaskDetail;
  selected: boolean;
  tone: "decision" | "review" | "active" | "failed" | "closed";
  onSelect: () => void;
}) {
  const activeMounts = task.mounts.filter((m) => m.status === "mounted");
  const isWorking = task.runs.some((r) => r.status === "running" || r.status === "starting");
  const reviewTooltip =
    tone === "review" && task.reviewSummaryMd
      ? task.reviewSummaryMd
          .split(/\r?\n/)
          .map((l) =>
            l
              .replace(/^#+\s*/, "")
              .replace(/^[-*+]\s+/, "")
              .replace(/[`*_~]/g, "")
              .trim(),
          )
          .find((l) => l.length > 0)
      : undefined;

  return (
    <button
      type="button"
      className={layout.taskRow}
      data-selected={selected}
      data-decision={tone === "decision"}
      title={reviewTooltip}
      onClick={onSelect}
    >
      <div className={layout.taskRowTop}>
        <span className={layout.taskDot} data-tone={tone} />
        <span className={layout.taskRowTitle}>{task.title}</span>
      </div>
      {(isWorking || activeMounts.length > 0) && (
        <div className={layout.taskRowMeta}>
          {isWorking && <span>Working</span>}
          {activeMounts.length > 0 && (
            <span className="mono">{activeMounts.map((m) => m.mountSlug).join(", ")}</span>
          )}
        </div>
      )}
    </button>
  );
}

export function App() {
  const connection = useVaelStore((s) => s.connection);
  const theme = useVaelStore((s) => s.theme);
  const setTheme = useVaelStore((s) => s.setTheme);
  const nav = useVaelStore((s) => s.nav);
  const openSettings = useVaelStore((s) => s.openSettings);
  const openInspectorTab = useVaelStore((s) => s.openInspectorTab);
  const tasks = useVaelStore((s) => s.tasks);
  const nodes = useVaelStore((s) => s.nodes);
  const agents = useVaelStore((s) => s.agents);
  const selectedTaskId = useVaelStore((s) => s.selectedTaskId);
  const draftMode = useVaelStore((s) => s.draftMode);
  const selectTask = useVaelStore((s) => s.selectTask);
  const openNewTaskDraft = useVaelStore((s) => s.openNewTaskDraft);
  const errorBanner = useVaelStore((s) => s.errorBanner);
  const clearError = useVaelStore((s) => s.clearError);
  const bootstrap = useVaelStore((s) => s.bootstrap);
  const connectWebSocket = useVaelStore((s) => s.connectWebSocket);

  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mountOpen, setMountOpen] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);

  useEffect(() => {
    void bootstrap();
    const disconnect = connectWebSocket();
    return disconnect;
  }, [bootstrap, connectWebSocket]);

  // Global keyboard shortcuts: Cmd/Ctrl+K -> Command Palette, Cmd/Ctrl+N -> New task
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      } else if (
        (e.metaKey || e.ctrlKey) &&
        (e.key.toLowerCase() === "n" || (e.shiftKey && e.key.toLowerCase() === "v"))
      ) {
        e.preventDefault();
        openNewTaskDraft();
      }
    };
    window.addEventListener("keydown", onKeyDown);

    const desktop = getDesktopBridge();
    const unsubQuick = desktop?.onQuickDelegate(() => {
      openNewTaskDraft();
    });
    const unsubFocus = desktop?.onFocusTask((taskId) => {
      selectTask(taskId);
    });

    return () => {
      window.removeEventListener("keydown", onKeyDown);
      unsubQuick?.();
      unsubFocus?.();
    };
  }, [openNewTaskDraft, selectTask]);

  const needsDecisionTasks = tasks.filter((t) => t.status === "needs_decision");
  const readyReviewTasks = tasks.filter((t) => t.status === "ready_for_review");
  const activeTasks = tasks.filter((t) => t.status === "active" || t.status === "idle");
  const failedTasks = tasks.filter((t) => t.status === "failed");
  const archivedTasks = tasks.filter((t) => t.status === "completed" || t.status === "killed");

  const configuredProviderCount = agents.filter((a) => a.configured && a.enabled).length;
  const onlineNodeCount = nodes.filter((n) => n.status === "online").length;

  const isSettingsView =
    nav === "settings" ||
    nav === "providers" ||
    nav === "profiles" ||
    nav === "repos" ||
    nav === "nodes" ||
    nav === "preferences";
  const selectedTask =
    isSettingsView || draftMode ? null : (tasks.find((t) => t.id === selectedTaskId) ?? null);

  function toggleInspector() {
    setInspectorOpen((prev) => {
      const next = !prev;
      // Auto-collapse sidebar when opening Diff Inspector for spacious side-by-side review
      setSidebarCollapsed(next);
      return next;
    });
  }

  function closeInspector() {
    setInspectorOpen(false);
    setSidebarCollapsed(false);
  }

  function openInspectorTool(tool: InspectorToolId) {
    openInspectorTab(tool);
    setInspectorOpen(true);
    setSidebarCollapsed(true);
  }

  const nextAttentionTask =
    needsDecisionTasks.find((t) => t.id !== selectedTask?.id) ?? needsDecisionTasks[0] ?? null;
  const showAttentionBar =
    needsDecisionTasks.length > 0 &&
    (needsDecisionTasks.length > 1 || selectedTask?.id !== nextAttentionTask?.id);

  return (
    <div className={layout.shell} data-sidebar-collapsed={sidebarCollapsed}>
      {/* Clean Single Left Rail */}
      <aside className={layout.rail}>
        <div className={layout.brandRow}>
          <div className={layout.brand}>
            <span className={layout.brandMark}>V</span>
            <span>Vael</span>
          </div>
          <button
            type="button"
            className={layout.meshPill}
            title="Connected machines"
            onClick={() => openSettings("nodes")}
          >
            <span className={layout.connDot} data-state={connection} />
            <span>{onlineNodeCount} online</span>
          </button>
        </div>

        <button
          type="button"
          className={`${ui.btn} ${ui.btnPrimary}`}
          style={{ width: "100%", justifyContent: "space-between", flexShrink: 0 }}
          onClick={openNewTaskDraft}
        >
          <span className={ui.row} style={{ gap: 6 }}>
            <Plus size={14} /> New task
          </span>
          <span className="mono" style={{ fontSize: 10.5, opacity: 0.72 }}>
            ⌘N
          </span>
        </button>

        {/* Attention-Sorted Task List */}
        <div className={layout.sidebarScroll}>
          {needsDecisionTasks.length > 0 && (
            <div className={layout.groupSection}>
              <div className={layout.groupHeader}>
                <span style={{ color: "var(--status-decision)" }}>Needs decision</span>
                <span className={ui.countPill} data-alert="true">
                  {needsDecisionTasks.length}
                </span>
              </div>
              {needsDecisionTasks.map((t) => (
                <SidebarTaskRow
                  key={t.id}
                  task={t}
                  tone="decision"
                  selected={!isSettingsView && selectedTask?.id === t.id}
                  onSelect={() => selectTask(t.id)}
                />
              ))}
            </div>
          )}

          {readyReviewTasks.length > 0 && (
            <div className={layout.groupSection}>
              <div className={layout.groupHeader}>
                <span>Ready to review</span>
                <span className={ui.countPill}>{readyReviewTasks.length}</span>
              </div>
              {readyReviewTasks.map((t) => (
                <SidebarTaskRow
                  key={t.id}
                  task={t}
                  tone="review"
                  selected={!isSettingsView && selectedTask?.id === t.id}
                  onSelect={() => selectTask(t.id)}
                />
              ))}
            </div>
          )}

          <div className={layout.groupSection}>
            <div className={layout.groupHeader}>
              <span>Running</span>
              <span className={ui.countPill}>{activeTasks.length}</span>
            </div>
            {activeTasks.length === 0 ? (
              <div style={{ padding: "6px 8px", fontSize: 12, color: "var(--text-muted)" }}>
                No active tasks
              </div>
            ) : (
              activeTasks.map((t) => (
                <SidebarTaskRow
                  key={t.id}
                  task={t}
                  tone="active"
                  selected={!isSettingsView && selectedTask?.id === t.id}
                  onSelect={() => selectTask(t.id)}
                />
              ))
            )}
          </div>

          {failedTasks.length > 0 && (
            <div className={layout.groupSection}>
              <div className={layout.groupHeader}>
                <span style={{ color: "var(--status-failed)" }}>Failed</span>
                <span className={ui.countPill}>{failedTasks.length}</span>
              </div>
              {failedTasks.map((t) => (
                <SidebarTaskRow
                  key={t.id}
                  task={t}
                  tone="failed"
                  selected={!isSettingsView && selectedTask?.id === t.id}
                  onSelect={() => selectTask(t.id)}
                />
              ))}
            </div>
          )}

          {archivedTasks.length > 0 && (
            <div className={layout.groupSection}>
              <button
                type="button"
                className={layout.groupHeaderBtn}
                onClick={() => setArchiveOpen((v) => !v)}
              >
                <span className={ui.row} style={{ gap: 4 }}>
                  {archiveOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                  Archive
                </span>
                <span className={ui.countPill}>{archivedTasks.length}</span>
              </button>
              {archiveOpen &&
                archivedTasks.map((t) => (
                  <SidebarTaskRow
                    key={t.id}
                    task={t}
                    tone="closed"
                    selected={!isSettingsView && selectedTask?.id === t.id}
                    onSelect={() => selectTask(t.id)}
                  />
                ))}
            </div>
          )}
        </div>

        {/* Minimal Footer: Command Palette + Unified Settings + Theme */}
        <div className={layout.railFooter}>
          <button
            type="button"
            className={layout.footerBtn}
            title="Command palette (⌘K)"
            onClick={() => setPaletteOpen(true)}
          >
            <Search size={13} />
            <span>⌘K</span>
          </button>

          <button
            type="button"
            className={layout.footerBtn}
            data-active={isSettingsView}
            onClick={() => openSettings("providers")}
          >
            <Settings size={13} />
            <span>Settings</span>
            {configuredProviderCount === 0 && (
              <span
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: "50%",
                  background: "var(--brand-gold)",
                }}
              />
            )}
          </button>

          <button
            type="button"
            className={layout.footerBtn}
            title={
              theme === "dark"
                ? "Switch to Archival Paper (light)"
                : "Switch to Forged Obsidian (dark)"
            }
            onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
          >
            {theme === "dark" ? <Sun size={14} /> : <Moon size={14} />}
          </button>
        </div>
      </aside>

      {/* Main Stage */}
      <main className={layout.main}>
        {errorBanner && (
          <div className={layout.errorBanner}>
            <span>{errorBanner}</span>
            <button type="button" className={ui.btn} onClick={clearError}>
              Dismiss
            </button>
          </div>
        )}

        {showAttentionBar && nextAttentionTask && (
          <div className={layout.attentionBar}>
            <span className={ui.row} style={{ gap: 8 }}>
              <span
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: "50%",
                  background: "var(--brand-gold)",
                }}
              />
              <strong>
                {needsDecisionTasks.length} decision{needsDecisionTasks.length > 1 ? "s" : ""}{" "}
                pending
              </strong>
              <span style={{ color: "var(--text-secondary)" }}>{nextAttentionTask.title}</span>
            </span>
            <button
              type="button"
              className={`${ui.btn} ${ui.btnPrimary}`}
              style={{ padding: "4px 10px", fontSize: 12 }}
              onClick={() => selectTask(nextAttentionTask.id)}
            >
              Review decision
            </button>
          </div>
        )}

        {isSettingsView ? (
          <SettingsView />
        ) : (
          <div
            className={layout.stageGrid}
            data-inspector-open={Boolean(selectedTask && inspectorOpen)}
          >
            <section className={layout.detailCol}>
              {selectedTask ? (
                <TaskDetailView
                  task={selectedTask}
                  sidebarCollapsed={sidebarCollapsed}
                  onToggleSidebar={() => setSidebarCollapsed((v) => !v)}
                  inspectorOpen={inspectorOpen}
                  onToggleInspector={toggleInspector}
                  onOpenInspectorTool={openInspectorTool}
                  mountOpen={mountOpen}
                  setMountOpen={setMountOpen}
                />
              ) : (
                <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
                  {sidebarCollapsed && (
                    <div style={{ padding: "12px 18px 0" }}>
                      <button
                        type="button"
                        className={`${ui.btn} ${ui.btnGhost}`}
                        style={{ padding: 6 }}
                        title="Show sidebar"
                        onClick={() => setSidebarCollapsed(false)}
                      >
                        <PanelLeft size={15} />
                      </button>
                    </div>
                  )}
                  <DraftTaskView />
                </div>
              )}
            </section>

            {selectedTask && inspectorOpen && (
              <TaskInspectorDrawer
                task={selectedTask}
                onClose={closeInspector}
                onOpenMountDialog={() => setMountOpen(true)}
              />
            )}
          </div>
        )}
      </main>

      <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} />
    </div>
  );
}
