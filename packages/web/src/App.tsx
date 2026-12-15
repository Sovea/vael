import { Popover } from "@base-ui/react/popover";
import { stripMarkdownToPlainText, type TaskDetail } from "@vael/shared";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderGit2,
  FolderPlus,
  Layers,
  ListFilter,
  Moon,
  PanelLeft,
  PanelLeftClose,
  Search,
  Settings,
  SquarePen,
  Sun,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getDesktopBridge } from "./bridge/desktop.js";
import { AddRepoDialog } from "./components/AddRepoDialog.js";
import { CommandPalette } from "./components/CommandPalette.js";
import { DraftTaskView } from "./components/DraftTaskView.js";
import { SettingsView } from "./components/SettingsView.js";
import { TaskDetailView } from "./components/TaskDetailView.js";
import { TaskInspectorDrawer } from "./components/TaskInspectorDrawer.js";
import { TaskTerminalWorkbench } from "./components/TaskTerminalWorkbench.js";
import {
  installMobileViewportSync,
  registerVaelServiceWorker,
  syncThemeColorMeta,
} from "./lib/pwa.js";
import {
  type InspectorPreviewPayload,
  type InspectorToolId,
  useVaelStore,
} from "./store/vael-store.js";
import layout from "./styles/layout.module.css";
import ui from "./styles/ui.module.css";

type TaskTone = "decision" | "review" | "active" | "idle" | "failed" | "closed";

function isTaskWorking(task: TaskDetail): boolean {
  return task.runs.some((r) => r.status === "running" || r.status === "starting");
}

type SidebarScopeFilter =
  | { kind: "all" }
  | { kind: "repoless" }
  | { kind: "repo"; slug: string }
  | { kind: "stack"; stackId: string };

const ARCHIVE_PAGE_SIZE = 20;

function getTaskTone(task: TaskDetail): TaskTone {
  switch (task.status) {
    case "needs_decision":
      return "decision";
    case "ready_for_review":
      return "review";
    case "failed":
      return "failed";
    case "completed":
    case "killed":
      return "closed";
    default:
      return isTaskWorking(task) ? "active" : "idle";
  }
}

function getRelevantMounts(task: TaskDetail) {
  const isArchived = task.status === "completed" || task.status === "killed";
  const active = task.mounts.filter((m) => m.status === "mounted");
  if (!isArchived) return active;
  return active.length > 0 ? active : task.mounts;
}

function getTaskMountSlugs(task: TaskDetail): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of getRelevantMounts(task)) {
    if (!seen.has(m.mountSlug)) {
      seen.add(m.mountSlug);
      out.push(m.mountSlug);
    }
  }
  return out;
}

function getTaskRepoIds(task: TaskDetail): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of getRelevantMounts(task)) {
    if (!seen.has(m.repoId)) {
      seen.add(m.repoId);
      out.push(m.repoId);
    }
  }
  return out;
}

function SidebarTaskRow({
  task,
  selected,
  tone,
  hideRepoMeta = false,
  onSelect,
}: {
  task: TaskDetail;
  selected: boolean;
  tone: TaskTone;
  hideRepoMeta?: boolean;
  onSelect: () => void;
}) {
  const activeMounts = task.mounts.filter((m) => m.status === "mounted");
  const isWorking = isTaskWorking(task);
  const reviewTooltip =
    tone === "review" && task.reviewSummaryMd
      ? stripMarkdownToPlainText(task.reviewSummaryMd, 160) || undefined
      : undefined;
  const showMounts = !hideRepoMeta && activeMounts.length > 0;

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
      {(isWorking || showMounts) && (
        <div className={layout.taskRowMeta}>
          {isWorking && <span>Working</span>}
          {showMounts && (
            <span className="mono">{activeMounts.map((m) => m.mountSlug).join(", ")}</span>
          )}
        </div>
      )}
    </button>
  );
}

export function App() {
  const connection = useVaelStore((s) => s.connection);
  const bootstrapped = useVaelStore((s) => s.bootstrapped);
  const theme = useVaelStore((s) => s.theme);
  const setTheme = useVaelStore((s) => s.setTheme);
  const nav = useVaelStore((s) => s.nav);
  const openSettings = useVaelStore((s) => s.openSettings);
  const openInspectorTab = useVaelStore((s) => s.openInspectorTab);
  const closeInspectorTab = useVaelStore((s) => s.closeInspectorTab);
  const openPreviewTab = useVaelStore((s) => s.openPreviewTab);
  const inspectorTabs = useVaelStore((s) => s.inspectorTabs);
  const activeInspectorTabId = useVaelStore((s) => s.activeInspectorTabId);
  const loadTaskTerminals = useVaelStore((s) => s.loadTaskTerminals);
  const createTaskTerminal = useVaelStore((s) => s.createTaskTerminal);
  const uiPreferences = useVaelStore((s) => s.uiPreferences);
  const setUiPreferences = useVaelStore((s) => s.setUiPreferences);
  const tasks = useVaelStore((s) => s.tasks);
  const repos = useVaelStore((s) => s.repos);
  const repoStacks = useVaelStore((s) => s.repoStacks);
  const nodes = useVaelStore((s) => s.nodes);
  const agents = useVaelStore((s) => s.agents);
  const selectedTaskId = useVaelStore((s) => s.selectedTaskId);
  const draftMode = useVaelStore((s) => s.draftMode);
  const selectTask = useVaelStore((s) => s.selectTask);
  const syncFromBrowserLocation = useVaelStore((s) => s.syncFromBrowserLocation);
  const openNewTaskDraft = useVaelStore((s) => s.openNewTaskDraft);
  const openNewTaskDraftWithRepos = useVaelStore((s) => s.openNewTaskDraftWithRepos);
  const errorBanner = useVaelStore((s) => s.errorBanner);
  const clearError = useVaelStore((s) => s.clearError);
  const bootstrap = useVaelStore((s) => s.bootstrap);
  const connectWebSocket = useVaelStore((s) => s.connectWebSocket);

  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [bottomTerminalOpen, setBottomTerminalOpen] = useState(false);
  const toggleTerminalRef = useRef<() => void>(() => {});
  const [autoCollapsedForInspector, setAutoCollapsedForInspector] = useState(false);
  const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.matchMedia("(max-width: 900px)").matches : false,
  );
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [mountOpen, setMountOpen] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archiveLimit, setArchiveLimit] = useState(ARCHIVE_PAGE_SIZE);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [addRepoOpen, setAddRepoOpen] = useState(false);
  const [filterPopoverOpen, setFilterPopoverOpen] = useState(false);
  const [taskSearch, setTaskSearch] = useState("");
  const [scopeFilter, setScopeFilter] = useState<SidebarScopeFilter>({ kind: "all" });
  const [collapsedRepoGroups, setCollapsedRepoGroups] = useState<Record<string, boolean>>({});

  useEffect(() => {
    void bootstrap();
    const disconnect = connectWebSocket();
    void registerVaelServiceWorker();
    return disconnect;
  }, [bootstrap, connectWebSocket]);

  useEffect(() => {
    syncThemeColorMeta(theme);
  }, [theme]);

  useEffect(() => installMobileViewportSync(), []);

  // Listen for Service Worker notification click deep-links (focus existing PWA window -> open task)
  useEffect(() => {
    if (typeof window === "undefined" || !("serviceWorker" in window.navigator)) return;
    const onSwMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; taskId?: string } | null;
      if (data?.type === "vael:open-task" && typeof data.taskId === "string" && data.taskId) {
        selectTask(data.taskId);
        setMobileDrawerOpen(false);
        setInspectorOpen(false);
      }
    };
    window.navigator.serviceWorker.addEventListener("message", onSwMessage);
    return () => window.navigator.serviceWorker.removeEventListener("message", onSwMessage);
  }, [selectTask]);

  // Reset scope filter if the selected repo or stack was removed
  useEffect(() => {
    if (scopeFilter.kind === "repo" && !repos.some((r) => r.slug === scopeFilter.slug)) {
      setScopeFilter({ kind: "all" });
    } else if (
      scopeFilter.kind === "stack" &&
      !repoStacks.some((st) => st.id === scopeFilter.stackId)
    ) {
      setScopeFilter({ kind: "all" });
    }
  }, [repos, repoStacks, scopeFilter]);

  const userSidebarCollapsed = uiPreferences.sidebarCollapsed;
  const desktopSidebarCollapsed = userSidebarCollapsed || autoCollapsedForInspector;
  const effectiveSidebarCollapsed = isNarrowViewport ? !mobileDrawerOpen : desktopSidebarCollapsed;

  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(max-width: 900px)");
    const onChange = (e: MediaQueryListEvent) => {
      setIsNarrowViewport(e.matches);
      if (!e.matches) {
        setMobileDrawerOpen(false);
      }
    };
    setIsNarrowViewport(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    if (!mobileDrawerOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setMobileDrawerOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mobileDrawerOpen]);

  const toggleSidebar = useCallback(() => {
    if (isNarrowViewport) {
      setMobileDrawerOpen((v) => !v);
      return;
    }
    if (desktopSidebarCollapsed) {
      setAutoCollapsedForInspector(false);
      setUiPreferences({ sidebarCollapsed: false });
    } else {
      setAutoCollapsedForInspector(false);
      setUiPreferences({ sidebarCollapsed: true });
    }
  }, [isNarrowViewport, desktopSidebarCollapsed, setUiPreferences]);

  const selectTaskAndCloseDrawer = useCallback(
    (taskId: string) => {
      selectTask(taskId);
      if (isNarrowViewport) {
        setMobileDrawerOpen(false);
      }
    },
    [selectTask, isNarrowViewport],
  );

  const openSettingsAndCloseDrawer = useCallback(
    (tab: Parameters<typeof openSettings>[0]) => {
      openSettings(tab);
      if (isNarrowViewport) {
        setMobileDrawerOpen(false);
      }
    },
    [openSettings, isNarrowViewport],
  );

  const handleNewTaskClick = useMemo(() => {
    return () => {
      if (isNarrowViewport) {
        setMobileDrawerOpen(false);
      }
      if (scopeFilter.kind === "repo") {
        openNewTaskDraftWithRepos([scopeFilter.slug]);
        return;
      }
      if (scopeFilter.kind === "stack") {
        const stack = repoStacks.find((st) => st.id === scopeFilter.stackId);
        if (stack && stack.repoSlugs.length > 0) {
          openNewTaskDraftWithRepos(stack.repoSlugs);
          return;
        }
      }
      openNewTaskDraft();
    };
  }, [openNewTaskDraft, openNewTaskDraftWithRepos, repoStacks, scopeFilter, isNarrowViewport]);

  // Global keyboard shortcuts: Cmd/Ctrl+K -> Command Palette, Cmd/Ctrl+B -> Toggle sidebar, Cmd/Ctrl+N -> New task
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      } else if (
        (e.metaKey || e.ctrlKey) &&
        !e.shiftKey &&
        !e.altKey &&
        e.key.toLowerCase() === "b"
      ) {
        e.preventDefault();
        toggleSidebar();
      } else if (
        (e.metaKey || e.ctrlKey) &&
        (e.key.toLowerCase() === "n" || (e.shiftKey && e.key.toLowerCase() === "v"))
      ) {
        e.preventDefault();
        handleNewTaskClick();
      } else if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === "`") {
        e.preventDefault();
        toggleTerminalRef.current();
      }
    };
    window.addEventListener("keydown", onKeyDown);

    const desktop = getDesktopBridge();
    const unsubQuick = desktop?.onQuickDelegate(() => {
      handleNewTaskClick();
    });
    const unsubFocus = desktop?.onFocusTask((taskId) => {
      selectTask(taskId);
    });

    return () => {
      window.removeEventListener("keydown", onKeyDown);
      unsubQuick?.();
      unsubFocus?.();
    };
  }, [handleNewTaskClick, selectTask, toggleSidebar]);

  const allNeedsDecisionTasks = useMemo(
    () => tasks.filter((t) => t.status === "needs_decision"),
    [tasks],
  );

  // Scope counts across open (non-archived) tasks for the filter popover
  const openTasksAll = useMemo(
    () => tasks.filter((t) => t.status !== "completed" && t.status !== "killed"),
    [tasks],
  );

  const repoTaskCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const t of openTasksAll) {
      for (const slug of getTaskMountSlugs(t)) {
        map.set(slug, (map.get(slug) ?? 0) + 1);
      }
    }
    return map;
  }, [openTasksAll]);

  const stackTaskCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const stack of repoStacks) {
      const idSet = new Set(stack.repoIds);
      let count = 0;
      for (const t of openTasksAll) {
        if (getTaskRepoIds(t).some((id) => idSet.has(id))) {
          count += 1;
        }
      }
      map.set(stack.id, count);
    }
    return map;
  }, [openTasksAll, repoStacks]);

  const repolessOpenCount = useMemo(
    () => openTasksAll.filter((t) => getTaskMountSlugs(t).length === 0).length,
    [openTasksAll],
  );

  // Filter tasks by search query + scope filter
  const normalizedSearch = taskSearch.trim().toLowerCase();
  const hasActiveFilter = scopeFilter.kind !== "all" || normalizedSearch.length > 0;

  const filteredTasks = useMemo(() => {
    const activeStack =
      scopeFilter.kind === "stack"
        ? repoStacks.find((st) => st.id === scopeFilter.stackId)
        : undefined;
    const activeStackRepoIds = activeStack ? new Set(activeStack.repoIds) : null;

    return tasks.filter((t) => {
      const slugs = getTaskMountSlugs(t);
      if (scopeFilter.kind === "repoless" && slugs.length > 0) {
        return false;
      }
      if (scopeFilter.kind === "repo" && !slugs.includes(scopeFilter.slug)) {
        return false;
      }
      if (activeStackRepoIds && !getTaskRepoIds(t).some((id) => activeStackRepoIds.has(id))) {
        return false;
      }

      if (normalizedSearch) {
        const titleMatch = t.title.toLowerCase().includes(normalizedSearch);
        const slugMatch = slugs.some((s) => s.toLowerCase().includes(normalizedSearch));
        if (!titleMatch && !slugMatch) return false;
      }

      return true;
    });
  }, [tasks, scopeFilter, repoStacks, normalizedSearch]);

  const needsDecisionTasks = useMemo(
    () => filteredTasks.filter((t) => t.status === "needs_decision"),
    [filteredTasks],
  );
  const readyReviewTasks = useMemo(
    () => filteredTasks.filter((t) => t.status === "ready_for_review"),
    [filteredTasks],
  );
  const activeTasks = useMemo(
    () => filteredTasks.filter((t) => t.status === "active" || t.status === "idle"),
    [filteredTasks],
  );
  const runningTasks = useMemo(() => activeTasks.filter((t) => isTaskWorking(t)), [activeTasks]);
  const idleTasks = useMemo(() => activeTasks.filter((t) => !isTaskWorking(t)), [activeTasks]);
  const failedTasks = useMemo(
    () => filteredTasks.filter((t) => t.status === "failed"),
    [filteredTasks],
  );
  const archivedTasks = useMemo(
    () => filteredTasks.filter((t) => t.status === "completed" || t.status === "killed"),
    [filteredTasks],
  );

  // Repository-grouped view sections (pinned attention + single-occurrence repo groups)
  const repoGroupedView = useMemo(() => {
    const attention = [...needsDecisionTasks, ...readyReviewTasks];
    const restOpen = [...activeTasks, ...failedTasks];

    type RepoGroupBucket = {
      key: string;
      label: string;
      repoSlug: string | null;
      kind: "repo" | "multi" | "general";
      tasks: TaskDetail[];
      latestUpdatedAt: number;
    };

    const buckets = new Map<string, RepoGroupBucket>();
    const addToBucket = (
      key: string,
      label: string,
      kind: "repo" | "multi" | "general",
      repoSlug: string | null,
      task: TaskDetail,
    ) => {
      const existing = buckets.get(key);
      if (existing) {
        existing.tasks.push(task);
        if (task.updatedAt > existing.latestUpdatedAt) {
          existing.latestUpdatedAt = task.updatedAt;
        }
      } else {
        buckets.set(key, {
          key,
          label,
          repoSlug,
          kind,
          tasks: [task],
          latestUpdatedAt: task.updatedAt,
        });
      }
    };

    for (const t of restOpen) {
      const slugs = getTaskMountSlugs(t);
      if (slugs.length === 0) {
        addToBucket("general", "General", "general", null, t);
      } else if (slugs.length === 1) {
        const onlySlug = slugs[0] ?? "repo";
        addToBucket(`repo:${onlySlug}`, onlySlug, "repo", onlySlug, t);
      } else {
        addToBucket("multi", "Multi-repo", "multi", null, t);
      }
    }

    const sortedBuckets = Array.from(buckets.values()).sort((a, b) => {
      if (a.kind === "general" && b.kind !== "general") return 1;
      if (b.kind === "general" && a.kind !== "general") return -1;
      return b.latestUpdatedAt - a.latestUpdatedAt;
    });

    return { attention, buckets: sortedBuckets };
  }, [needsDecisionTasks, readyReviewTasks, activeTasks, failedTasks]);

  const activeScopeChipLabel = useMemo(() => {
    if (scopeFilter.kind === "repoless") return "Repo-less";
    if (scopeFilter.kind === "repo") return scopeFilter.slug;
    if (scopeFilter.kind === "stack") {
      const stack = repoStacks.find((s) => s.id === scopeFilter.stackId);
      return stack ? `Stack: ${stack.name}` : "Stack";
    }
    return null;
  }, [scopeFilter, repoStacks]);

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

  // Sync browser Back/Forward navigation (popstate) with in-app SPA routes
  useEffect(() => {
    const onPopState = () => {
      syncFromBrowserLocation();
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [syncFromBrowserLocation]);

  // Discover any live PTY terminals on vael-node whenever the active task changes
  useEffect(() => {
    if (!selectedTask?.id) return;
    void loadTaskTerminals(selectedTask.id);
  }, [selectedTask?.id, loadTaskTerminals]);

  const activeRightTab =
    inspectorTabs.find((t) => t.id === activeInspectorTabId) ?? inspectorTabs[0] ?? null;
  const effectiveTerminalDock = isNarrowViewport ? "bottom" : uiPreferences.terminalDock;
  const terminalDockedRightOpen =
    effectiveTerminalDock === "right" && inspectorOpen && activeRightTab?.tool === "terminal";
  const terminalDockedBottomOpen = effectiveTerminalDock === "bottom" && bottomTerminalOpen;
  const isTerminalVisible = terminalDockedRightOpen || terminalDockedBottomOpen;

  function maybeAutoCollapseSidebarForInspector() {
    const compactDesktop =
      typeof window !== "undefined" && !isNarrowViewport && window.innerWidth < 1280;
    if (compactDesktop && !userSidebarCollapsed) {
      setAutoCollapsedForInspector(true);
    }
  }

  function toggleInspector() {
    setInspectorOpen((prev) => {
      const next = !prev;
      if (next) {
        if (isNarrowViewport) {
          setBottomTerminalOpen(false);
        }
        maybeAutoCollapseSidebarForInspector();
      } else {
        setAutoCollapsedForInspector(false);
      }
      return next;
    });
  }

  function closeInspector() {
    setInspectorOpen(false);
    setAutoCollapsedForInspector(false);
  }

  function openInspectorTool(tool: InspectorToolId) {
    if (tool === "terminal" && effectiveTerminalDock === "bottom") {
      if (isNarrowViewport) closeInspector();
      setBottomTerminalOpen(true);
      return;
    }
    if (isNarrowViewport) {
      setBottomTerminalOpen(false);
    }
    openInspectorTab(tool);
    setInspectorOpen(true);
    maybeAutoCollapseSidebarForInspector();
  }

  function toggleTerminal() {
    if (!selectedTask) return;
    if (effectiveTerminalDock === "bottom") {
      setBottomTerminalOpen((v) => {
        const next = !v;
        if (next && isNarrowViewport) {
          closeInspector();
        }
        return next;
      });
      return;
    }
    if (inspectorOpen && activeRightTab?.tool === "terminal") {
      closeInspector();
    } else {
      openInspectorTab("terminal");
      setInspectorOpen(true);
      maybeAutoCollapseSidebarForInspector();
    }
  }

  function toggleTerminalDock() {
    if (isNarrowViewport) {
      closeInspector();
      setBottomTerminalOpen(true);
      return;
    }
    if (uiPreferences.terminalDock === "right") {
      setUiPreferences({ terminalDock: "bottom" });
      const termTab = inspectorTabs.find((t) => t.tool === "terminal");
      const otherTabsCount = inspectorTabs.filter((t) => t.tool !== "terminal").length;
      if (termTab) {
        closeInspectorTab(termTab.id);
      }
      if (otherTabsCount === 0) {
        closeInspector();
      }
      setBottomTerminalOpen(true);
    } else {
      setUiPreferences({ terminalDock: "right" });
      setBottomTerminalOpen(false);
      openInspectorTab("terminal");
      setInspectorOpen(true);
      maybeAutoCollapseSidebarForInspector();
    }
  }

  function openTerminalInScope(cwdScope: string, title?: string) {
    if (!selectedTask) return;
    const isNarrow = typeof window !== "undefined" && window.innerWidth <= 900;
    const estCols = isNarrow ? Math.max(24, Math.floor((window.innerWidth - 20) / 6.95)) : 100;
    void createTaskTerminal(selectedTask.id, { cwdScope, title, cols: estCols, rows: 24 }).catch(
      () => {},
    );
    if (effectiveTerminalDock === "bottom") {
      if (isNarrowViewport) closeInspector();
      setBottomTerminalOpen(true);
    } else {
      openInspectorTab("terminal");
      setInspectorOpen(true);
      maybeAutoCollapseSidebarForInspector();
    }
  }

  toggleTerminalRef.current = toggleTerminal;

  function openPreviewInInspector(
    payload: InspectorPreviewPayload,
    options?: { pinned?: boolean },
  ) {
    openPreviewTab(payload, options);
    setInspectorOpen(true);
    maybeAutoCollapseSidebarForInspector();
  }

  const nextAttentionTask =
    allNeedsDecisionTasks.find((t) => t.id !== selectedTask?.id) ??
    allNeedsDecisionTasks[0] ??
    null;
  const showAttentionBar =
    allNeedsDecisionTasks.length > 0 &&
    (allNeedsDecisionTasks.length > 1 || selectedTask?.id !== nextAttentionTask?.id);

  const effectiveArchiveOpen =
    archiveOpen || (normalizedSearch.length > 0 && archivedTasks.length > 0);
  const visibleArchivedTasks = archivedTasks.slice(0, archiveLimit);
  const remainingArchivedCount = Math.max(0, archivedTasks.length - visibleArchivedTasks.length);

  return (
    <div
      className={layout.shell}
      data-sidebar-collapsed={desktopSidebarCollapsed}
      data-mobile-drawer-open={isNarrowViewport && mobileDrawerOpen}
    >
      {isNarrowViewport && mobileDrawerOpen && (
        <div
          className={layout.drawerBackdrop}
          aria-hidden="true"
          onClick={() => setMobileDrawerOpen(false)}
        />
      )}

      {/* Clean Single Left Rail */}
      <aside className={layout.rail} aria-hidden={effectiveSidebarCollapsed}>
        <div className={layout.railInner}>
          <div className={layout.brandRow}>
            <div className={layout.brand}>
              <img
                src="/icons/icon.svg?v=3"
                alt=""
                className={layout.brandMark}
                width={22}
                height={22}
              />
              <span>Vael</span>
            </div>
            <div className={layout.brandActions}>
              <button
                type="button"
                className={layout.meshPill}
                title="Connected machines"
                onClick={() => openSettingsAndCloseDrawer("nodes")}
              >
                <span className={layout.connDot} data-state={connection} />
                <span>{bootstrapped ? `${onlineNodeCount} online` : "Connecting"}</span>
              </button>
              <button
                type="button"
                className={layout.sidebarToggleBtn}
                title="Hide sidebar (⌘B)"
                aria-label="Hide sidebar"
                onClick={toggleSidebar}
              >
                <PanelLeftClose size={14} />
              </button>
            </div>
          </div>

          {/* Compact Split Action Strip: Quiet New Task + Subordinate Add Repo */}
          <div className={layout.railActionStrip}>
            <button
              type="button"
              className={layout.newTaskBtn}
              data-active={!isSettingsView && draftMode ? "true" : "false"}
              title={
                scopeFilter.kind === "repo"
                  ? `New task in ${scopeFilter.slug} (⌘N)`
                  : "New task (⌘N)"
              }
              onClick={handleNewTaskClick}
            >
              <span className={ui.row} style={{ gap: 6, flexWrap: "nowrap" }}>
                <SquarePen size={13} />
                <span>New task</span>
              </span>
              <span className={layout.newTaskShortcut}>⌘N</span>
            </button>

            <button
              type="button"
              className={layout.addRepoIconBtn}
              title="Add repository"
              aria-label="Add repository"
              onClick={() => setAddRepoOpen(true)}
            >
              <FolderPlus size={14} />
            </button>
          </div>

          {/* Compact Filter & Grouping Bar */}
          <div className={layout.railFilterStrip}>
            <div className={layout.railSearchBox}>
              <Search size={12} color="var(--text-muted)" style={{ flexShrink: 0 }} />
              <input
                type="text"
                className={layout.railSearchInput}
                placeholder="Filter tasks..."
                aria-label="Filter tasks"
                value={taskSearch}
                onChange={(e) => setTaskSearch(e.target.value)}
              />
              {taskSearch && (
                <button
                  type="button"
                  className={layout.railSearchClear}
                  aria-label="Clear search"
                  onClick={() => setTaskSearch("")}
                >
                  <X size={11} />
                </button>
              )}
            </div>

            <Popover.Root open={filterPopoverOpen} onOpenChange={setFilterPopoverOpen}>
              <Popover.Trigger
                className={layout.railFilterBtn}
                data-active={scopeFilter.kind !== "all" || filterPopoverOpen ? "true" : "false"}
                title="Filter & group tasks"
                aria-label="Filter and group tasks"
              >
                <ListFilter size={13} />
                {scopeFilter.kind !== "all" && <span className={layout.railFilterDot} />}
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Positioner side="bottom" align="end" sideOffset={6}>
                  <Popover.Popup className={layout.filterPopup}>
                    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                      <span className={layout.filterSectionLabel}>Group by</span>
                      <div className={layout.segmentedGroup}>
                        <button
                          type="button"
                          className={layout.segmentedBtn}
                          data-active={uiPreferences.sidebarGroupBy === "status" ? "true" : "false"}
                          onClick={() => setUiPreferences({ sidebarGroupBy: "status" })}
                        >
                          Status
                        </button>
                        <button
                          type="button"
                          className={layout.segmentedBtn}
                          data-active={uiPreferences.sidebarGroupBy === "repo" ? "true" : "false"}
                          onClick={() => setUiPreferences({ sidebarGroupBy: "repo" })}
                        >
                          Repository
                        </button>
                      </div>
                    </div>

                    <div
                      style={{
                        borderTop: "1px solid var(--border-hairline)",
                        paddingTop: 6,
                        display: "flex",
                        flexDirection: "column",
                        gap: 4,
                      }}
                    >
                      <span className={layout.filterSectionLabel}>Scope</span>
                      <div className={layout.filterScopeScroll}>
                        <button
                          type="button"
                          className={layout.filterScopeItem}
                          data-active={scopeFilter.kind === "all" ? "true" : "false"}
                          onClick={() => {
                            setScopeFilter({ kind: "all" });
                            setFilterPopoverOpen(false);
                          }}
                        >
                          <span className={layout.filterScopeItemLabel}>
                            {scopeFilter.kind === "all" && (
                              <Check size={12} color="var(--brand-gold)" />
                            )}
                            <span>All workspaces</span>
                          </span>
                          <span className={ui.countPill}>{openTasksAll.length}</span>
                        </button>

                        <button
                          type="button"
                          className={layout.filterScopeItem}
                          data-active={scopeFilter.kind === "repoless" ? "true" : "false"}
                          onClick={() => {
                            setScopeFilter({ kind: "repoless" });
                            setFilterPopoverOpen(false);
                          }}
                        >
                          <span className={layout.filterScopeItemLabel}>
                            {scopeFilter.kind === "repoless" && (
                              <Check size={12} color="var(--brand-gold)" />
                            )}
                            <span>Repo-less</span>
                          </span>
                          <span className={ui.countPill}>{repolessOpenCount}</span>
                        </button>

                        {repoStacks.length > 0 && (
                          <>
                            <span className={layout.filterSectionLabel} style={{ marginTop: 6 }}>
                              Stacks
                            </span>
                            {repoStacks.map((st) => {
                              const active =
                                scopeFilter.kind === "stack" && scopeFilter.stackId === st.id;
                              return (
                                <button
                                  key={st.id}
                                  type="button"
                                  className={layout.filterScopeItem}
                                  data-active={active ? "true" : "false"}
                                  onClick={() => {
                                    setScopeFilter({ kind: "stack", stackId: st.id });
                                    setFilterPopoverOpen(false);
                                  }}
                                >
                                  <span className={layout.filterScopeItemLabel}>
                                    <Layers
                                      size={11}
                                      color="var(--brand-gold)"
                                      style={{ flexShrink: 0 }}
                                    />
                                    <span>{st.name}</span>
                                  </span>
                                  <span className={ui.countPill}>
                                    {stackTaskCounts.get(st.id) ?? 0}
                                  </span>
                                </button>
                              );
                            })}
                          </>
                        )}

                        {repos.length > 0 && (
                          <>
                            <span className={layout.filterSectionLabel} style={{ marginTop: 6 }}>
                              Repositories
                            </span>
                            {repos.map((r) => {
                              const active =
                                scopeFilter.kind === "repo" && scopeFilter.slug === r.slug;
                              return (
                                <button
                                  key={r.id}
                                  type="button"
                                  className={layout.filterScopeItem}
                                  data-active={active ? "true" : "false"}
                                  onClick={() => {
                                    setScopeFilter({ kind: "repo", slug: r.slug });
                                    setFilterPopoverOpen(false);
                                  }}
                                >
                                  <span className={`${layout.filterScopeItemLabel} mono`}>
                                    {r.vcsKind === "none" ? (
                                      <Folder
                                        size={11}
                                        color="var(--text-muted)"
                                        style={{ flexShrink: 0 }}
                                      />
                                    ) : (
                                      <FolderGit2
                                        size={11}
                                        color="var(--text-secondary)"
                                        style={{ flexShrink: 0 }}
                                      />
                                    )}
                                    <span>{r.slug}</span>
                                  </span>
                                  <span className={ui.countPill}>
                                    {repoTaskCounts.get(r.slug) ?? 0}
                                  </span>
                                </button>
                              );
                            })}
                          </>
                        )}
                      </div>
                    </div>
                  </Popover.Popup>
                </Popover.Positioner>
              </Popover.Portal>
            </Popover.Root>
          </div>

          {activeScopeChipLabel && (
            <div className={layout.activeFilterRow}>
              <span className={layout.activeFilterChip}>
                <span
                  className={
                    scopeFilter.kind === "repo"
                      ? `${layout.activeFilterLabel} mono`
                      : layout.activeFilterLabel
                  }
                >
                  {activeScopeChipLabel}
                </span>
                <button
                  type="button"
                  className={layout.activeFilterClear}
                  aria-label="Clear scope filter"
                  onClick={() => setScopeFilter({ kind: "all" })}
                >
                  <X size={11} />
                </button>
              </span>
              <span className={ui.countPill}>{filteredTasks.length}</span>
            </div>
          )}

          {/* Task List (Status Triage or Repository Grouped) */}
          <div className={layout.sidebarScroll}>
            {!bootstrapped ? (
              <div className={layout.sidebarSkeleton} aria-hidden="true">
                <div className={layout.skelLine} style={{ width: "36%", height: 10 }} />
                <div className={layout.skelRow} />
                <div className={layout.skelRow} style={{ opacity: 0.7 }} />
                <div className={layout.skelRow} style={{ opacity: 0.45 }} />
              </div>
            ) : hasActiveFilter && filteredTasks.length === 0 ? (
              <div className={layout.emptyFilterState}>
                <span>No matching tasks</span>
                <button
                  type="button"
                  className={`${ui.btn} ${ui.btnGhost}`}
                  style={{ padding: "4px 8px", fontSize: 11.5 }}
                  onClick={() => {
                    setTaskSearch("");
                    setScopeFilter({ kind: "all" });
                  }}
                >
                  Clear filters
                </button>
              </div>
            ) : uiPreferences.sidebarGroupBy === "repo" ? (
              <>
                {repoGroupedView.attention.length > 0 && (
                  <div className={layout.groupSection}>
                    <div className={layout.groupHeader}>
                      <span style={{ color: "var(--status-decision)" }}>Needs attention</span>
                      <span className={ui.countPill} data-alert="true">
                        {repoGroupedView.attention.length}
                      </span>
                    </div>
                    {repoGroupedView.attention.map((t) => (
                      <SidebarTaskRow
                        key={t.id}
                        task={t}
                        tone={getTaskTone(t)}
                        selected={!isSettingsView && selectedTask?.id === t.id}
                        onSelect={() => selectTaskAndCloseDrawer(t.id)}
                      />
                    ))}
                  </div>
                )}

                {repoGroupedView.buckets.length === 0 && repoGroupedView.attention.length === 0 ? (
                  <div style={{ padding: "6px 8px", fontSize: 12, color: "var(--text-muted)" }}>
                    No active tasks
                  </div>
                ) : (
                  repoGroupedView.buckets.map((bucket) => {
                    const collapsed = Boolean(collapsedRepoGroups[bucket.key]);
                    return (
                      <div key={bucket.key} className={layout.groupSection}>
                        <div className={layout.repoGroupHeaderRow}>
                          <button
                            type="button"
                            className={layout.groupHeaderBtn}
                            style={{ flex: 1, minWidth: 0 }}
                            onClick={() =>
                              setCollapsedRepoGroups((prev) => ({
                                ...prev,
                                [bucket.key]: !prev[bucket.key],
                              }))
                            }
                          >
                            <span
                              className={ui.row}
                              style={{ gap: 5, flexWrap: "nowrap", minWidth: 0 }}
                            >
                              {collapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                              <span
                                className={bucket.kind === "repo" ? "mono" : undefined}
                                style={{
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                {bucket.label}
                              </span>
                            </span>
                            <span className={ui.countPill}>{bucket.tasks.length}</span>
                          </button>
                          {bucket.repoSlug && (
                            <button
                              type="button"
                              className={layout.repoGroupNewBtn}
                              title={`New task in ${bucket.repoSlug}`}
                              aria-label={`New task in ${bucket.repoSlug}`}
                              onClick={() => {
                                if (bucket.repoSlug) {
                                  openNewTaskDraftWithRepos([bucket.repoSlug]);
                                }
                              }}
                            >
                              <SquarePen size={11} />
                            </button>
                          )}
                        </div>

                        {!collapsed &&
                          bucket.tasks.map((t) => (
                            <SidebarTaskRow
                              key={t.id}
                              task={t}
                              tone={getTaskTone(t)}
                              hideRepoMeta={bucket.kind === "repo"}
                              selected={!isSettingsView && selectedTask?.id === t.id}
                              onSelect={() => selectTaskAndCloseDrawer(t.id)}
                            />
                          ))}
                      </div>
                    );
                  })
                )}
              </>
            ) : (
              <>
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
                        onSelect={() => selectTaskAndCloseDrawer(t.id)}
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
                        onSelect={() => selectTaskAndCloseDrawer(t.id)}
                      />
                    ))}
                  </div>
                )}

                {runningTasks.length > 0 && (
                  <div className={layout.groupSection}>
                    <div className={layout.groupHeader}>
                      <span>Running</span>
                      <span className={ui.countPill}>{runningTasks.length}</span>
                    </div>
                    {runningTasks.map((t) => (
                      <SidebarTaskRow
                        key={t.id}
                        task={t}
                        tone="active"
                        selected={!isSettingsView && selectedTask?.id === t.id}
                        onSelect={() => selectTaskAndCloseDrawer(t.id)}
                      />
                    ))}
                  </div>
                )}

                {(idleTasks.length > 0 ||
                  (runningTasks.length === 0 &&
                    needsDecisionTasks.length === 0 &&
                    readyReviewTasks.length === 0 &&
                    failedTasks.length === 0)) && (
                  <div className={layout.groupSection}>
                    <div className={layout.groupHeader}>
                      <span>Idle</span>
                      <span className={ui.countPill}>{idleTasks.length}</span>
                    </div>
                    {idleTasks.length === 0 ? (
                      <div style={{ padding: "6px 8px", fontSize: 12, color: "var(--text-muted)" }}>
                        No open tasks
                      </div>
                    ) : (
                      idleTasks.map((t) => (
                        <SidebarTaskRow
                          key={t.id}
                          task={t}
                          tone="idle"
                          selected={!isSettingsView && selectedTask?.id === t.id}
                          onSelect={() => selectTaskAndCloseDrawer(t.id)}
                        />
                      ))
                    )}
                  </div>
                )}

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
                        onSelect={() => selectTaskAndCloseDrawer(t.id)}
                      />
                    ))}
                  </div>
                )}
              </>
            )}

            {archivedTasks.length > 0 && (
              <div className={layout.groupSection}>
                <button
                  type="button"
                  className={layout.groupHeaderBtn}
                  onClick={() => setArchiveOpen((v) => !v)}
                >
                  <span className={ui.row} style={{ gap: 4 }}>
                    {effectiveArchiveOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                    Archive
                  </span>
                  <span className={ui.countPill}>{archivedTasks.length}</span>
                </button>
                {effectiveArchiveOpen && (
                  <>
                    {visibleArchivedTasks.map((t) => (
                      <SidebarTaskRow
                        key={t.id}
                        task={t}
                        tone="closed"
                        selected={!isSettingsView && selectedTask?.id === t.id}
                        onSelect={() => selectTaskAndCloseDrawer(t.id)}
                      />
                    ))}
                    {remainingArchivedCount > 0 && (
                      <button
                        type="button"
                        className={layout.showMoreBtn}
                        onClick={() => setArchiveLimit((prev) => prev + ARCHIVE_PAGE_SIZE)}
                      >
                        Show more ({remainingArchivedCount} remaining)
                      </button>
                    )}
                  </>
                )}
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
              onClick={() => openSettingsAndCloseDrawer("providers")}
            >
              <Settings size={13} />
              <span>Settings</span>
              {bootstrapped && configuredProviderCount === 0 && (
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
                {allNeedsDecisionTasks.length} decision
                {allNeedsDecisionTasks.length > 1 ? "s" : ""} pending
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
          <SettingsView
            sidebarCollapsed={effectiveSidebarCollapsed}
            hasSidebarAlert={allNeedsDecisionTasks.length > 0}
            onToggleSidebar={toggleSidebar}
          />
        ) : (
          <div
            className={layout.stageGrid}
            data-inspector-open={Boolean(selectedTask && inspectorOpen)}
          >
            <section className={layout.detailCol}>
              {selectedTask ? (
                <>
                  <div
                    style={{
                      flex: 1,
                      minHeight: 0,
                      display: "flex",
                      flexDirection: "column",
                      overflow: "hidden",
                    }}
                  >
                    <TaskDetailView
                      task={selectedTask}
                      sidebarCollapsed={effectiveSidebarCollapsed}
                      hasSidebarAlert={allNeedsDecisionTasks.length > 0}
                      onToggleSidebar={toggleSidebar}
                      inspectorOpen={inspectorOpen}
                      onToggleInspector={toggleInspector}
                      terminalOpen={isTerminalVisible}
                      onToggleTerminal={toggleTerminal}
                      onOpenInspectorTool={openInspectorTool}
                      onOpenPreview={openPreviewInInspector}
                      onTaskClosed={() => {
                        setInspectorOpen(false);
                        setBottomTerminalOpen(false);
                      }}
                      mountOpen={mountOpen}
                      setMountOpen={setMountOpen}
                    />
                  </div>
                  {terminalDockedBottomOpen && (
                    <div
                      style={{
                        height: isNarrowViewport
                          ? "min(44vh, 320px)"
                          : uiPreferences.terminalBottomHeight,
                        flexShrink: 0,
                        display: "flex",
                        flexDirection: "column",
                      }}
                    >
                      <TaskTerminalWorkbench
                        task={selectedTask}
                        dock="bottom"
                        allowDockToggle={!isNarrowViewport}
                        onToggleDock={toggleTerminalDock}
                        onCloseBottomDock={() => setBottomTerminalOpen(false)}
                        onResizeBottomHeight={(nextH) =>
                          setUiPreferences({ terminalBottomHeight: nextH })
                        }
                      />
                    </div>
                  )}
                </>
              ) : !bootstrapped ? (
                <div className={layout.stageSkeleton} aria-hidden="true">
                  {effectiveSidebarCollapsed && (
                    <div className={layout.draftTopBar}>
                      <button
                        type="button"
                        className={layout.sidebarToggleBtn}
                        title="Show sidebar (⌘B)"
                        aria-label="Show sidebar"
                        onClick={toggleSidebar}
                      >
                        <PanelLeft size={15} />
                      </button>
                    </div>
                  )}
                  <div className={layout.stageSkeletonInner}>
                    <div className={layout.skelLine} style={{ width: "42%", height: 18 }} />
                    <div
                      className={layout.skelLine}
                      style={{ width: "26%", height: 12, opacity: 0.65 }}
                    />
                    <div className={layout.skelBlock} style={{ height: 120, marginTop: 18 }} />
                    <div
                      className={layout.skelBlock}
                      style={{ height: 84, opacity: 0.65, marginTop: 10 }}
                    />
                  </div>
                </div>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
                  {effectiveSidebarCollapsed && (
                    <div className={layout.draftTopBar}>
                      <button
                        type="button"
                        className={layout.sidebarToggleBtn}
                        title="Show sidebar (⌘B)"
                        aria-label="Show sidebar"
                        onClick={toggleSidebar}
                      >
                        <PanelLeft size={15} />
                        {allNeedsDecisionTasks.length > 0 && (
                          <span className={layout.sidebarToggleDot} aria-hidden="true" />
                        )}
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
                onToggleTerminalDock={toggleTerminalDock}
                onOpenTerminalInScope={openTerminalInScope}
              />
            )}
          </div>
        )}
      </main>

      <CommandPalette
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
        onOpenAddRepo={() => setAddRepoOpen(true)}
        sidebarCollapsed={effectiveSidebarCollapsed}
        onToggleSidebar={toggleSidebar}
        onToggleTerminal={selectedTask ? toggleTerminal : undefined}
        onToggleTerminalDock={selectedTask && !isNarrowViewport ? toggleTerminalDock : undefined}
      />

      <AddRepoDialog open={addRepoOpen} onOpenChange={setAddRepoOpen} />
    </div>
  );
}
