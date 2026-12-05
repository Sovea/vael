import { Switch } from "@base-ui/react/switch";
import type { TaskDetail } from "@vael/shared";
import {
  AlertTriangle,
  Archive,
  Bell,
  Bot,
  CheckCircle2,
  FolderGit2,
  Inbox,
  Moon,
  Plus,
  Server,
  Sun,
  Zap,
} from "lucide-react";
import { useEffect, useState } from "react";
import { getDesktopBridge } from "./bridge/desktop.js";
import { AgentsView } from "./components/AgentsView.js";
import { DelegateDialog } from "./components/DelegateDialog.js";
import { DiffInspectorDrawer } from "./components/DiffInspectorDrawer.js";
import { NodesView } from "./components/NodesView.js";
import { ReposView } from "./components/ReposView.js";
import { TaskDetailView } from "./components/TaskDetailView.js";
import { type NavSection, useVaelStore } from "./store/vael-store.js";
import layout from "./styles/layout.module.css";
import ui from "./styles/ui.module.css";

function filterTasksByNav(tasks: TaskDetail[], nav: NavSection): TaskDetail[] {
  switch (nav) {
    case "needs_decision":
      return tasks.filter((t) => t.status === "needs_decision");
    case "ready_for_review":
      return tasks.filter((t) => t.status === "ready_for_review");
    case "active":
      return tasks.filter((t) => t.status === "active" || t.status === "idle");
    case "failed":
      return tasks.filter((t) => t.status === "failed");
    case "archive":
      return tasks.filter((t) => t.status === "completed" || t.status === "killed");
    default:
      return [];
  }
}

export function App() {
  const connection = useVaelStore((s) => s.connection);
  const theme = useVaelStore((s) => s.theme);
  const setTheme = useVaelStore((s) => s.setTheme);
  const nav = useVaelStore((s) => s.nav);
  const setNav = useVaelStore((s) => s.setNav);
  const tasks = useVaelStore((s) => s.tasks);
  const nodes = useVaelStore((s) => s.nodes);
  const repos = useVaelStore((s) => s.repos);
  const agents = useVaelStore((s) => s.agents);
  const selectedTaskId = useVaelStore((s) => s.selectedTaskId);
  const selectTask = useVaelStore((s) => s.selectTask);
  const setDelegateDialogOpen = useVaelStore((s) => s.setDelegateDialogOpen);
  const errorBanner = useVaelStore((s) => s.errorBanner);
  const clearError = useVaelStore((s) => s.clearError);
  const bootstrap = useVaelStore((s) => s.bootstrap);
  const connectWebSocket = useVaelStore((s) => s.connectWebSocket);
  const [diffInspectorOpen, setDiffInspectorOpen] = useState(false);

  useEffect(() => {
    void bootstrap().then(() => {
      // Connect WS after initial snapshot so lastSeq is accurate
    });
    const disconnect = connectWebSocket();
    return disconnect;
  }, [bootstrap, connectWebSocket]);

  // Global quick-delegate shortcut (in-browser + Electron global shortcut + notification click-to-focus)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        (e.metaKey || e.ctrlKey) &&
        (e.key.toLowerCase() === "k" || (e.shiftKey && e.key.toLowerCase() === "v"))
      ) {
        e.preventDefault();
        setDelegateDialogOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);

    const desktop = getDesktopBridge();
    const unsubQuick = desktop?.onQuickDelegate(() => {
      setDelegateDialogOpen(true);
    });
    const unsubFocus = desktop?.onFocusTask((taskId) => {
      selectTask(taskId);
      const found = useVaelStore.getState().tasks.find((t) => t.id === taskId);
      if (found) {
        if (found.status === "needs_decision") setNav("needs_decision");
        else if (found.status === "ready_for_review") setNav("ready_for_review");
        else if (found.status === "failed") setNav("failed");
        else setNav("active");
      }
    });

    return () => {
      window.removeEventListener("keydown", onKeyDown);
      unsubQuick?.();
      unsubFocus?.();
    };
  }, [selectTask, setDelegateDialogOpen, setNav]);

  const counts = {
    needs_decision: tasks.filter((t) => t.status === "needs_decision").length,
    ready_for_review: tasks.filter((t) => t.status === "ready_for_review").length,
    active: tasks.filter((t) => t.status === "active" || t.status === "idle").length,
    failed: tasks.filter((t) => t.status === "failed").length,
    archive: tasks.filter((t) => t.status === "completed" || t.status === "killed").length,
  };

  const isTaskSection =
    nav === "needs_decision" ||
    nav === "ready_for_review" ||
    nav === "active" ||
    nav === "failed" ||
    nav === "archive";

  const visibleTasks = isTaskSection ? filterTasksByNav(tasks, nav) : [];
  const selectedTask = tasks.find((t) => t.id === selectedTaskId) ?? visibleTasks[0] ?? null;

  function selectSection(next: NavSection) {
    setNav(next);
    const list = filterTasksByNav(tasks, next);
    if (list.length > 0 && (!selectedTaskId || !list.some((t) => t.id === selectedTaskId))) {
      selectTask(list[0]?.id ?? null);
    }
  }

  return (
    <div className={layout.shell}>
      <aside className={layout.rail}>
        <div className={layout.brandRow}>
          <div className={layout.brand}>
            <span className={layout.brandMark}>V</span>
            <span>Vael</span>
          </div>
          <span className={layout.connPill}>
            <span className={layout.connDot} data-state={connection} />
            {connection}
          </span>
        </div>

        <button
          type="button"
          className={`${ui.btn} ${ui.btnPrimary}`}
          style={{ width: "100%", justifyContent: "space-between" }}
          onClick={() => setDelegateDialogOpen(true)}
        >
          <span className={ui.row} style={{ gap: 6 }}>
            <Plus size={14} /> Delegate Task
          </span>
          <span className="mono" style={{ fontSize: 10.5, opacity: 0.8 }}>
            ⌘K
          </span>
        </button>

        <div className={layout.navGroup}>
          <div className={layout.navLabel}>Attention Inbox</div>
          <button
            type="button"
            className={layout.navItem}
            data-active={nav === "needs_decision"}
            onClick={() => selectSection("needs_decision")}
          >
            <span className={layout.navLeft}>
              <Bell size={14} color="var(--status-decision)" /> Needs Decision
            </span>
            <span className={ui.countPill} data-alert={counts.needs_decision > 0}>
              {counts.needs_decision}
            </span>
          </button>

          <button
            type="button"
            className={layout.navItem}
            data-active={nav === "ready_for_review"}
            onClick={() => selectSection("ready_for_review")}
          >
            <span className={layout.navLeft}>
              <CheckCircle2 size={14} color="var(--status-review)" /> Ready Review
            </span>
            <span className={ui.countPill}>{counts.ready_for_review}</span>
          </button>

          <button
            type="button"
            className={layout.navItem}
            data-active={nav === "active"}
            onClick={() => selectSection("active")}
          >
            <span className={layout.navLeft}>
              <Zap size={14} color="var(--status-active)" /> Active
            </span>
            <span className={ui.countPill}>{counts.active}</span>
          </button>

          <button
            type="button"
            className={layout.navItem}
            data-active={nav === "failed"}
            onClick={() => selectSection("failed")}
          >
            <span className={layout.navLeft}>
              <AlertTriangle size={14} color="var(--status-failed)" /> Failed
            </span>
            <span className={ui.countPill}>{counts.failed}</span>
          </button>

          <button
            type="button"
            className={layout.navItem}
            data-active={nav === "archive"}
            onClick={() => selectSection("archive")}
          >
            <span className={layout.navLeft}>
              <Archive size={14} /> Archive
            </span>
            <span className={ui.countPill}>{counts.archive}</span>
          </button>
        </div>

        <div className={layout.navGroup}>
          <div className={layout.navLabel}>Orchestrator</div>
          <button
            type="button"
            className={layout.navItem}
            data-active={nav === "agents"}
            onClick={() => setNav("agents")}
          >
            <span className={layout.navLeft}>
              <Bot size={14} /> ACP Agents
            </span>
            <span className={ui.countPill}>{agents.length}</span>
          </button>

          <button
            type="button"
            className={layout.navItem}
            data-active={nav === "repos"}
            onClick={() => setNav("repos")}
          >
            <span className={layout.navLeft}>
              <FolderGit2 size={14} /> Repositories
            </span>
            <span className={ui.countPill}>{repos.length}</span>
          </button>

          <button
            type="button"
            className={layout.navItem}
            data-active={nav === "nodes"}
            onClick={() => setNav("nodes")}
          >
            <span className={layout.navLeft}>
              <Server size={14} /> Nodes
            </span>
            <span className={ui.countPill}>
              {nodes.filter((n) => n.status === "online").length}/{nodes.length}
            </span>
          </button>
        </div>

        <div className={layout.railFooter}>
          <span className={ui.row} style={{ fontSize: 12, color: "var(--text-secondary)" }}>
            {theme === "dark" ? <Moon size={13} /> : <Sun size={13} />}
            {theme === "dark" ? "Forged Iron" : "Parchment"}
          </span>
          <Switch.Root
            className={ui.switchRoot}
            checked={theme === "light"}
            onCheckedChange={(checked) => setTheme(checked ? "light" : "dark")}
          >
            <Switch.Thumb className={ui.switchThumb} />
          </Switch.Root>
        </div>
      </aside>

      <main className={layout.main}>
        {errorBanner && (
          <div className={layout.errorBanner}>
            <span>{errorBanner}</span>
            <button type="button" className={ui.btn} onClick={clearError}>
              Dismiss
            </button>
          </div>
        )}

        {isTaskSection ? (
          <div
            className={layout.splitPane}
            data-inspector-open={Boolean(selectedTask && diffInspectorOpen)}
          >
            <section className={layout.listCol}>
              <div className={layout.listHeader}>
                <span className={layout.listTitle}>
                  {nav.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())} (
                  {visibleTasks.length})
                </span>
              </div>
              <div className={layout.listScroll}>
                {visibleTasks.length === 0 ? (
                  <div className={ui.emptyState}>
                    <Inbox size={22} />
                    <span>All clear in this queue.</span>
                  </div>
                ) : (
                  visibleTasks.map((t) => {
                    const activeMounts = t.mounts.filter((m) => m.status === "mounted");
                    return (
                      <button
                        key={t.id}
                        type="button"
                        className={layout.taskCard}
                        data-selected={selectedTask?.id === t.id}
                        onClick={() => selectTask(t.id)}
                      >
                        <div className={layout.taskCardTitle}>{t.title}</div>
                        <div className={layout.taskCardMeta}>
                          <span className="mono">{t.id.slice(-8)}</span>
                          <span>·</span>
                          <span>{t.runs.length} runs</span>
                          {activeMounts.length > 0 && (
                            <>
                              <span>·</span>
                              <span className="mono">
                                {activeMounts.map((m) => m.mountSlug).join(", ")}
                              </span>
                            </>
                          )}
                        </div>
                      </button>
                    );
                  })
                )}
              </div>
            </section>

            <section className={layout.detailCol}>
              {selectedTask ? (
                <TaskDetailView
                  task={selectedTask}
                  diffInspectorOpen={diffInspectorOpen}
                  onToggleDiffInspector={() => setDiffInspectorOpen((v) => !v)}
                />
              ) : (
                <div className={ui.emptyState} style={{ marginTop: 60 }}>
                  <Zap size={26} />
                  <strong>Delegate a task to get started</strong>
                  <span>
                    Press ⌘K or click Delegate Task to spin up a repo-less Task container.
                  </span>
                </div>
              )}
            </section>

            {selectedTask && diffInspectorOpen && (
              <DiffInspectorDrawer
                taskId={selectedTask.id}
                refreshKey={selectedTask.updatedAt}
                onClose={() => setDiffInspectorOpen(false)}
              />
            )}
          </div>
        ) : nav === "agents" ? (
          <AgentsView />
        ) : nav === "repos" ? (
          <ReposView />
        ) : (
          <NodesView />
        )}
      </main>

      <DelegateDialog />
    </div>
  );
}
