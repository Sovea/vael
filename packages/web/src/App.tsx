import { Popover } from "@base-ui/react/popover";
import { BRAND, type TaskDetail } from "@vael/shared";
import {
  Check,
  ChevronRight,
  FolderGit2,
  FolderPlus,
  ListFilter,
  PanelLeft,
  PanelLeftClose,
  Search,
  Settings,
  SquarePen,
  X,
} from "lucide-react";
import {
  type CSSProperties,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { DraftTaskView } from "./components/DraftTaskView.js";
import { HubAuthGate } from "./components/HubAuthGate.js";
import { SplitSash } from "./components/SplitSash.js";
import { TaskDetailView } from "./components/TaskDetailView.js";
import { ThemeMenuTrigger, VaelBrandMark } from "./components/ThemeControls.js";

const AddRepoDialog = lazy(() =>
  import("./components/AddRepoDialog.js").then((m) => ({ default: m.AddRepoDialog })),
);
const CommandPalette = lazy(() =>
  import("./components/CommandPalette.js").then((m) => ({ default: m.CommandPalette })),
);
const SettingsView = lazy(() =>
  import("./components/SettingsView.js").then((m) => ({ default: m.SettingsView })),
);
const TaskInspectorDrawer = lazy(() =>
  import("./components/TaskInspectorDrawer.js").then((m) => ({ default: m.TaskInspectorDrawer })),
);
const TaskTerminalWorkbench = lazy(() =>
  import("./components/TaskTerminalWorkbench.js").then((m) => ({
    default: m.TaskTerminalWorkbench,
  })),
);

import {
  getVisibleInspectorTabs,
  shouldCloseInspectorAfterTabClose,
} from "./lib/inspector-tabs.js";
import {
  getMachineBeaconState,
  getTaskPrimaryNodeId,
  type MachineBeaconState,
  resolvePreferredNodeIdForRepos,
} from "./lib/machines.js";
import { applyPaletteToDocument, subscribePaletteStorage } from "./lib/palette.js";
import {
  clampInspectorWidth,
  clampSidebarWidth,
  computeInspectorBounds,
  INSPECTOR_MIN_WIDTH,
  INSPECTOR_STORED_MAX_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
} from "./lib/pane-sizing.js";
import { installMobileViewportSync, registerVaelServiceWorker } from "./lib/pwa.js";
import { formatCompactRelativeTime } from "./lib/sidebar-time.js";
import { applyResolvedTheme, subscribeSystemTheme, subscribeThemeStorage } from "./lib/theme.js";
import {
  type InspectorPreviewPayload,
  type InspectorToolId,
  useVaelStore,
} from "./store/vael-store.js";
import layout from "./styles/layout.module.css";
import ui from "./styles/ui.module.css";

type TaskTone = "decision" | "active" | "idle" | "failed" | "closed";

function isTaskWorking(task: TaskDetail): boolean {
  return task.runs.some((r) => r.status === "running" || r.status === "starting");
}

type SidebarScopeFilter = { kind: "all" } | { kind: "repoless" } | { kind: "repo"; slug: string };

const ARCHIVE_PAGE_SIZE = 20;
const TASK_SWITCH_GRACE_MS = 100;
const SIDEBAR_HOVER_PREFETCH_DELAY_MS = 60;

function getTaskTone(task: TaskDetail): TaskTone {
  switch (task.status) {
    case "needs_decision":
      return "decision";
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

function SidebarTaskRow({
  task,
  selected,
  tone,
  hideRepoMeta = false,
  showWorkingLabel = true,
  machineName = null,
  nowMs,
  onSelect,
  onPrefetch,
}: {
  task: TaskDetail;
  selected: boolean;
  tone: TaskTone;
  hideRepoMeta?: boolean;
  showWorkingLabel?: boolean;
  machineName?: string | null;
  nowMs: number;
  onSelect: () => void;
  onPrefetch?: () => void;
}) {
  const hoverPrefetchTimerRef = useRef<number | null>(null);
  const activeMounts = getRelevantMounts(task);
  const isWorking = isTaskWorking(task);
  const showWorking = showWorkingLabel && isWorking;
  const showMounts = !hideRepoMeta && activeMounts.length > 0;
  const showMachine = Boolean(machineName);
  const hasMetaLeft = showWorking || showMounts || showMachine;
  const relativeTime = formatCompactRelativeTime(task.updatedAt, nowMs);

  useEffect(() => {
    return () => {
      if (hoverPrefetchTimerRef.current !== null) {
        window.clearTimeout(hoverPrefetchTimerRef.current);
      }
    };
  }, []);

  const clearHoverPrefetch = () => {
    if (hoverPrefetchTimerRef.current !== null) {
      window.clearTimeout(hoverPrefetchTimerRef.current);
      hoverPrefetchTimerRef.current = null;
    }
  };

  return (
    <button
      type="button"
      className={layout.taskRow}
      data-selected={selected}
      data-decision={tone === "decision"}
      data-tone={tone}
      onClick={onSelect}
      onPointerDown={() => {
        clearHoverPrefetch();
        onPrefetch?.();
      }}
      onMouseEnter={() => {
        if (!onPrefetch || selected) return;
        clearHoverPrefetch();
        hoverPrefetchTimerRef.current = window.setTimeout(() => {
          hoverPrefetchTimerRef.current = null;
          onPrefetch();
        }, SIDEBAR_HOVER_PREFETCH_DELAY_MS);
      }}
      onMouseLeave={clearHoverPrefetch}
      onFocus={() => {
        if (!selected) onPrefetch?.();
      }}
    >
      <div className={layout.taskRowTop}>
        <span className={layout.taskDotWrap} aria-hidden="true">
          <span className={layout.taskDot} data-tone={tone} />
        </span>
        <span className={layout.taskRowTitle}>{task.title}</span>
        {!hasMetaLeft && relativeTime && <span className={layout.taskRowTime}>{relativeTime}</span>}
      </div>
      {hasMetaLeft && (
        <div className={layout.taskRowMeta}>
          <span className={layout.taskRowMetaLeft}>
            {showWorking && <span className={layout.taskRowWorking}>Running</span>}
            {showMounts && (
              <span className={`mono ${layout.taskRowRepo}`}>
                {activeMounts.map((m) => m.mountSlug).join(", ")}
              </span>
            )}
            {showMachine && <span className={layout.taskRowMachine}>{machineName}</span>}
          </span>
          {relativeTime && <span className={layout.taskRowTime}>{relativeTime}</span>}
        </div>
      )}
    </button>
  );
}

export function App() {
  const connection = useVaelStore((s) => s.connection);
  const hubAuthStatus = useVaelStore((s) => s.hubAuthStatus);
  const bootstrapped = useVaelStore((s) => s.bootstrapped);
  const theme = useVaelStore((s) => s.theme);
  const themePreference = useVaelStore((s) => s.themePreference);
  const systemTheme = useVaelStore((s) => s.systemTheme);
  const palettePreference = useVaelStore((s) => s.palettePreference);
  const setThemePreference = useVaelStore((s) => s.setThemePreference);
  const setPalettePreference = useVaelStore((s) => s.setPalettePreference);
  const syncSystemTheme = useVaelStore((s) => s.syncSystemTheme);
  const syncThemePreferenceFromStorage = useVaelStore((s) => s.syncThemePreferenceFromStorage);
  const syncPalettePreferenceFromStorage = useVaelStore((s) => s.syncPalettePreferenceFromStorage);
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
  const nodes = useVaelStore((s) => s.nodes);
  const agents = useVaelStore((s) => s.agents);
  const systemUpdate = useVaelStore((s) => s.systemUpdate);
  const serverVersion = useVaelStore((s) => s.serverVersion);
  const staleWebUi = useVaelStore((s) => s.staleWebUi);
  const selectedTaskId = useVaelStore((s) => s.selectedTaskId);
  const targetRunId = useVaelStore((s) => s.targetRunId);
  const loadedTaskDetails = useVaelStore((s) => s.loadedTaskDetails);
  const taskDetailErrors = useVaelStore((s) => s.taskDetailErrors);
  const draftMode = useVaelStore((s) => s.draftMode);
  const selectTask = useVaelStore((s) => s.selectTask);
  const prefetchTask = useVaelStore((s) => s.prefetchTask);
  const syncFromBrowserLocation = useVaelStore((s) => s.syncFromBrowserLocation);
  const openNewTaskDraft = useVaelStore((s) => s.openNewTaskDraft);
  const errorBanner = useVaelStore((s) => s.errorBanner);
  const clearError = useVaelStore((s) => s.clearError);
  const bootstrap = useVaelStore((s) => s.bootstrap);
  const connectWebSocket = useVaelStore((s) => s.connectWebSocket);

  const timelineFocusSeq = useVaelStore((s) => s.timelineFocusTarget?.seq ?? null);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [bottomTerminalOpen, setBottomTerminalOpen] = useState(false);
  const toggleTerminalRef = useRef<() => void>(() => {});
  const shellRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLElement>(null);
  const stageGridRef = useRef<HTMLDivElement>(null);
  const inspectorSlotRef = useRef<HTMLDivElement>(null);
  const [sidebarResizing, setSidebarResizing] = useState(false);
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
  const [machineFilterId, setMachineFilterId] = useState<string | null>(null);
  const [collapsedRepoGroups, setCollapsedRepoGroups] = useState<Record<string, boolean>>({});
  const [collapsedMachineGroups, setCollapsedMachineGroups] = useState<Record<string, boolean>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    void bootstrap();
    void registerVaelServiceWorker();
  }, [bootstrap]);

  useEffect(() => {
    if (hubAuthStatus !== "authenticated") return;
    return connectWebSocket();
  }, [hubAuthStatus, connectWebSocket]);

  useEffect(() => {
    applyResolvedTheme(theme);
    applyPaletteToDocument(palettePreference, theme);
  }, [theme, palettePreference]);

  useEffect(() => {
    const unsubSystem = subscribeSystemTheme(syncSystemTheme);
    const unsubStorage = subscribeThemeStorage(syncThemePreferenceFromStorage);
    const unsubPalette = subscribePaletteStorage(syncPalettePreferenceFromStorage);
    return () => {
      unsubSystem();
      unsubStorage();
      unsubPalette();
    };
  }, [syncSystemTheme, syncThemePreferenceFromStorage, syncPalettePreferenceFromStorage]);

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

  // Reset scope / machine filters if the selected repo or machine was removed
  useEffect(() => {
    if (scopeFilter.kind === "repo" && !repos.some((r) => r.slug === scopeFilter.slug)) {
      setScopeFilter({ kind: "all" });
    }
  }, [repos, scopeFilter]);

  useEffect(() => {
    if (machineFilterId && !nodes.some((n) => n.id === machineFilterId)) {
      setMachineFilterId(null);
    }
  }, [nodes, machineFilterId]);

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

  // On narrow screens the side panel covers the timeline, so a jump into the timeline closes it.
  useEffect(() => {
    if (timelineFocusSeq !== null && isNarrowViewport) setInspectorOpen(false);
  }, [timelineFocusSeq, isNarrowViewport]);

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
      const seededRepos = scopeFilter.kind === "repo" ? [scopeFilter.slug] : undefined;
      const resolvedNodeId =
        machineFilterId ??
        (seededRepos ? resolvePreferredNodeIdForRepos(seededRepos, repos, nodes) : undefined);
      openNewTaskDraft({
        repos: seededRepos,
        nodeId: resolvedNodeId ?? undefined,
      });
    };
  }, [openNewTaskDraft, scopeFilter, machineFilterId, repos, nodes, isNarrowViewport]);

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

    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [handleNewTaskClick, toggleSidebar]);

  const allNeedsDecisionTasks = useMemo(
    () => tasks.filter((t) => t.status === "needs_decision"),
    [tasks],
  );

  // Scope counts across open (non-archived) tasks for the filter popover
  const openTasksAll = useMemo(
    () => tasks.filter((t) => t.status !== "completed" && t.status !== "killed"),
    [tasks],
  );

  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const hasMultipleMachines = nodes.length >= 2;
  const effectiveGroupBy =
    uiPreferences.sidebarGroupBy === "machine" && !hasMultipleMachines
      ? "status"
      : uiPreferences.sidebarGroupBy;

  const sortedNodesForFilter = useMemo(() => {
    const rank = (status: string) => (status === "online" ? 0 : status === "draining" ? 1 : 2);
    return [...nodes].sort((a, b) => {
      const diff = rank(a.status) - rank(b.status);
      if (diff !== 0) return diff;
      return a.name.localeCompare(b.name);
    });
  }, [nodes]);

  const machineTaskCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const t of openTasksAll) {
      const nid = getTaskPrimaryNodeId(t);
      if (nid) {
        map.set(nid, (map.get(nid) ?? 0) + 1);
      }
    }
    return map;
  }, [openTasksAll]);

  const repoTaskCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const t of openTasksAll) {
      for (const slug of getTaskMountSlugs(t)) {
        map.set(slug, (map.get(slug) ?? 0) + 1);
      }
    }
    return map;
  }, [openTasksAll]);

  const repolessOpenCount = useMemo(
    () => openTasksAll.filter((t) => getTaskMountSlugs(t).length === 0).length,
    [openTasksAll],
  );

  // Filter tasks by search query + machine filter + workspace scope filter
  const normalizedSearch = taskSearch.trim().toLowerCase();
  const hasActiveFilter =
    scopeFilter.kind !== "all" || machineFilterId !== null || normalizedSearch.length > 0;

  const filteredTasks = useMemo(() => {
    return tasks.filter((t) => {
      const primaryNodeId = getTaskPrimaryNodeId(t);
      if (machineFilterId && primaryNodeId !== machineFilterId) {
        return false;
      }

      const slugs = getTaskMountSlugs(t);
      if (scopeFilter.kind === "repoless" && slugs.length > 0) {
        return false;
      }
      if (scopeFilter.kind === "repo" && !slugs.includes(scopeFilter.slug)) {
        return false;
      }

      if (normalizedSearch) {
        const titleMatch = t.title.toLowerCase().includes(normalizedSearch);
        const slugMatch = slugs.some((s) => s.toLowerCase().includes(normalizedSearch));
        const node = primaryNodeId ? nodeById.get(primaryNodeId) : undefined;
        const machineMatch = Boolean(
          node &&
            (node.name.toLowerCase().includes(normalizedSearch) ||
              node.tags.some((tag) => tag.toLowerCase().includes(normalizedSearch))),
        );
        if (!titleMatch && !slugMatch && !machineMatch) return false;
      }

      return true;
    });
  }, [tasks, machineFilterId, scopeFilter, normalizedSearch, nodeById]);

  const needsDecisionTasks = useMemo(
    () => filteredTasks.filter((t) => t.status === "needs_decision"),
    [filteredTasks],
  );
  const activeTasks = useMemo(
    () => filteredTasks.filter((t) => t.status === "active"),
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
    const attention = [...needsDecisionTasks];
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
  }, [needsDecisionTasks, activeTasks, failedTasks]);

  const machineGroupedView = useMemo(() => {
    const attention = [...needsDecisionTasks];
    const restOpen = [...activeTasks, ...failedTasks];

    type MachineGroupBucket = {
      key: string;
      label: string;
      nodeId: string | null;
      beaconState: MachineBeaconState;
      tasks: TaskDetail[];
      latestUpdatedAt: number;
    };

    const buckets = new Map<string, MachineGroupBucket>();
    for (const t of restOpen) {
      const nid = getTaskPrimaryNodeId(t);
      const node = nid ? nodeById.get(nid) : undefined;
      const key = node ? `node:${node.id}` : "unlinked";
      const existing = buckets.get(key);
      if (existing) {
        existing.tasks.push(t);
        if (t.updatedAt > existing.latestUpdatedAt) {
          existing.latestUpdatedAt = t.updatedAt;
        }
      } else {
        buckets.set(key, {
          key,
          label: node?.name ?? "Unlinked machine",
          nodeId: node?.id ?? null,
          beaconState: getMachineBeaconState(node),
          tasks: [t],
          latestUpdatedAt: t.updatedAt,
        });
      }
    }

    const sortedBuckets = Array.from(buckets.values()).sort((a, b) => {
      if (a.nodeId === null && b.nodeId !== null) return 1;
      if (b.nodeId === null && a.nodeId !== null) return -1;
      return b.latestUpdatedAt - a.latestUpdatedAt;
    });

    return { attention, buckets: sortedBuckets };
  }, [needsDecisionTasks, activeTasks, failedTasks, nodeById]);

  const activeScopeChipLabel = useMemo(() => {
    if (scopeFilter.kind === "repoless") return "Repo-less";
    if (scopeFilter.kind === "repo") return scopeFilter.slug;
    return null;
  }, [scopeFilter]);

  const activeMachineNode = useMemo(
    () => (machineFilterId ? (nodeById.get(machineFilterId) ?? null) : null),
    [machineFilterId, nodeById],
  );

  const showRowMachineMeta =
    hasMultipleMachines && machineFilterId === null && effectiveGroupBy !== "machine";

  const getRowMachineName = useCallback(
    (task: TaskDetail): string | null => {
      if (!showRowMachineMeta) return null;
      const nid = getTaskPrimaryNodeId(task);
      if (!nid) return null;
      return nodeById.get(nid)?.name ?? null;
    },
    [showRowMachineMeta, nodeById],
  );

  const configuredProviderCount = agents.filter((a) => a.configured && a.enabled).length;
  const onlineNodeCount = nodes.filter((n) => n.status === "online").length;

  const isSettingsView =
    nav === "settings" ||
    nav === "providers" ||
    nav === "profiles" ||
    nav === "repos" ||
    nav === "nodes" ||
    nav === "general" ||
    nav === "preferences";
  const selectedTask =
    isSettingsView || draftMode ? null : (tasks.find((t) => t.id === selectedTaskId) ?? null);

  // Hold the previous hydrated task briefly (<= TASK_SWITCH_GRACE_MS) while a newly selected
  // unhydrated task fetches its detail+events, eliminating loading flashes on fast local/LAN switches.
  const [committedTaskId, setCommittedTaskId] = useState<string | null>(null);
  const targetRunReady =
    !targetRunId ||
    !selectedTask ||
    selectedTask.runs.some((r) => r.id === targetRunId) ||
    selectedTask.hasMoreRuns === false;
  const selectedTaskReady = Boolean(
    selectedTask &&
      ((loadedTaskDetails[selectedTask.id] && targetRunReady) || taskDetailErrors[selectedTask.id]),
  );
  const previousHydratedTask =
    selectedTask &&
    !selectedTaskReady &&
    committedTaskId &&
    committedTaskId !== selectedTask.id &&
    loadedTaskDetails[committedTaskId]
      ? (tasks.find((t) => t.id === committedTaskId) ?? null)
      : null;
  const isHoldingOutgoingTask = Boolean(previousHydratedTask);
  const stageTask = isHoldingOutgoingTask ? previousHydratedTask : selectedTask;

  useEffect(() => {
    if (!selectedTask) {
      setCommittedTaskId(null);
      return;
    }
    if (selectedTaskReady) {
      setCommittedTaskId(selectedTask.id);
      return;
    }
    if (!previousHydratedTask) {
      setCommittedTaskId(selectedTask.id);
      return;
    }
    const timer = window.setTimeout(() => {
      setCommittedTaskId(selectedTask.id);
    }, TASK_SWITCH_GRACE_MS);
    return () => window.clearTimeout(timer);
  }, [selectedTask, selectedTaskReady, previousHydratedTask]);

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

  const visibleInspectorTabs = stageTask
    ? getVisibleInspectorTabs(inspectorTabs, stageTask.id)
    : [];
  const activeRightTab =
    visibleInspectorTabs.find((t) => t.id === activeInspectorTabId) ??
    visibleInspectorTabs[0] ??
    null;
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
      const shouldCloseDrawer = termTab
        ? shouldCloseInspectorAfterTabClose(inspectorTabs, selectedTask?.id ?? "", termTab.id)
        : visibleInspectorTabs.length === 0;
      if (termTab) {
        closeInspectorTab(termTab.id);
      }
      if (shouldCloseDrawer) {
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

  const inspectorShowing = Boolean(stageTask && inspectorOpen && !isNarrowViewport);

  useEffect(() => {
    if (!inspectorShowing && autoCollapsedForInspector) {
      setAutoCollapsedForInspector(false);
    }
  }, [inspectorShowing, autoCollapsedForInspector]);

  const handleSidebarDragStart = useCallback(() => {
    const shellWidth = shellRef.current?.getBoundingClientRect().width ?? window.innerWidth;
    const currentWidth = Math.round(
      railRef.current?.getBoundingClientRect().width ?? uiPreferences.sidebarWidth,
    );
    const availableForSidebar = inspectorShowing ? shellWidth - INSPECTOR_MIN_WIDTH : shellWidth;
    const max = clampSidebarWidth(SIDEBAR_MAX_WIDTH, availableForSidebar);
    return {
      startWidth: Math.max(SIDEBAR_MIN_WIDTH, Math.min(max, currentWidth)),
      min: SIDEBAR_MIN_WIDTH,
      max,
    };
  }, [uiPreferences.sidebarWidth, inspectorShowing]);

  const handleSidebarDrag = useCallback((nextWidth: number) => {
    shellRef.current?.style.setProperty("--sidebar-width", `${nextWidth}px`);
  }, []);

  const handleSidebarDragEnd = useCallback(
    (finalWidth: number) => {
      setUiPreferences({ sidebarWidth: finalWidth });
    },
    [setUiPreferences],
  );

  const handleSidebarStep = useCallback(
    (delta: number) => {
      const shellWidth = shellRef.current?.getBoundingClientRect().width ?? window.innerWidth;
      const currentWidth = Math.round(
        railRef.current?.getBoundingClientRect().width ?? uiPreferences.sidebarWidth,
      );
      const availableForSidebar = inspectorShowing ? shellWidth - INSPECTOR_MIN_WIDTH : shellWidth;
      const next = clampSidebarWidth(currentWidth + delta, availableForSidebar);
      shellRef.current?.style.setProperty("--sidebar-width", `${next}px`);
      setUiPreferences({ sidebarWidth: next });
    },
    [uiPreferences.sidebarWidth, inspectorShowing, setUiPreferences],
  );

  const handleSidebarReset = useCallback(() => {
    shellRef.current?.style.setProperty("--sidebar-width", `${SIDEBAR_DEFAULT_WIDTH}px`);
    setUiPreferences({ sidebarWidth: SIDEBAR_DEFAULT_WIDTH });
  }, [setUiPreferences]);

  const handleInspectorDragStart = useCallback(() => {
    const stageWidth = stageGridRef.current?.getBoundingClientRect().width ?? window.innerWidth;
    const bounds = computeInspectorBounds(stageWidth);
    const measured = Math.round(
      inspectorSlotRef.current?.getBoundingClientRect().width ??
        clampInspectorWidth(uiPreferences.inspectorWidth, stageWidth),
    );
    return {
      startWidth: Math.max(bounds.min, Math.min(bounds.max, measured)),
      min: bounds.min,
      max: bounds.max,
    };
  }, [uiPreferences.inspectorWidth]);

  const handleInspectorDrag = useCallback((nextWidth: number) => {
    stageGridRef.current?.style.setProperty("--inspector-width", `${nextWidth}px`);
  }, []);

  const handleInspectorDragEnd = useCallback(
    (finalWidth: number) => {
      setUiPreferences({ inspectorWidth: finalWidth });
    },
    [setUiPreferences],
  );

  const handleInspectorStep = useCallback(
    (delta: number) => {
      const stageWidth = stageGridRef.current?.getBoundingClientRect().width ?? window.innerWidth;
      const measured = Math.round(
        inspectorSlotRef.current?.getBoundingClientRect().width ??
          clampInspectorWidth(uiPreferences.inspectorWidth, stageWidth),
      );
      const next = clampInspectorWidth(measured + delta, stageWidth);
      stageGridRef.current?.style.setProperty("--inspector-width", `${next}px`);
      setUiPreferences({ inspectorWidth: next });
    },
    [uiPreferences.inspectorWidth, setUiPreferences],
  );

  const handleInspectorReset = useCallback(() => {
    stageGridRef.current?.style.removeProperty("--inspector-width");
    setUiPreferences({ inspectorWidth: null });
  }, [setUiPreferences]);

  const shellStyle = useMemo(
    () => ({ "--sidebar-width": `${uiPreferences.sidebarWidth}px` }) as CSSProperties,
    [uiPreferences.sidebarWidth],
  );

  const stageGridStyle = useMemo(
    () =>
      uiPreferences.inspectorWidth !== null
        ? ({ "--inspector-width": `${uiPreferences.inspectorWidth}px` } as CSSProperties)
        : undefined,
    [uiPreferences.inspectorWidth],
  );

  if (hubAuthStatus === "required" || hubAuthStatus === "mismatch") {
    return <HubAuthGate />;
  }

  return (
    <div
      ref={shellRef}
      className={layout.shell}
      style={shellStyle}
      data-resizing={sidebarResizing ? "true" : "false"}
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
      <aside ref={railRef} className={layout.rail} aria-hidden={effectiveSidebarCollapsed}>
        <div className={layout.railClip}>
          <div className={layout.railInner}>
            <div className={layout.brandRow}>
              <div className={layout.brand}>
                <VaelBrandMark size={20} className={layout.brandMark} />
                <span>{BRAND.name}</span>
              </div>
              <div className={layout.brandActions}>
                <button
                  type="button"
                  className={layout.commandKeyBtn}
                  title="Command palette (⌘K)"
                  aria-label="Open command palette"
                  onClick={() => setPaletteOpen(true)}
                >
                  ⌘K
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

            {/* Layered Top Controls: Tactile Primary Action + Recessed Filter Well */}
            <div className={layout.railControls}>
              <div className={layout.railActionStrip}>
                <button
                  type="button"
                  className={layout.newTaskBtn}
                  data-active={!isSettingsView && draftMode ? "true" : "false"}
                  title={
                    scopeFilter.kind === "repo" && activeMachineNode
                      ? `New task in ${scopeFilter.slug} on ${activeMachineNode.name} (⌘N)`
                      : scopeFilter.kind === "repo"
                        ? `New task in ${scopeFilter.slug} (⌘N)`
                        : activeMachineNode
                          ? `New task on ${activeMachineNode.name} (⌘N)`
                          : "New task (⌘N)"
                  }
                  onClick={handleNewTaskClick}
                >
                  <span className={layout.newTaskLabel}>
                    <SquarePen size={13.5} className={layout.newTaskIcon} />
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
                  <FolderPlus size={14.5} />
                </button>
              </div>

              <div className={layout.railSearchWell}>
                <Search size={12.5} className={layout.railSearchIcon} />
                <input
                  type="text"
                  className={layout.railSearchInput}
                  placeholder="Filter tasks…"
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

                <Popover.Root open={filterPopoverOpen} onOpenChange={setFilterPopoverOpen}>
                  <Popover.Trigger
                    className={layout.railFilterBtn}
                    data-active={
                      scopeFilter.kind !== "all" || machineFilterId !== null || filterPopoverOpen
                        ? "true"
                        : "false"
                    }
                    title="Filter & group tasks"
                    aria-label="Filter and group tasks"
                  >
                    <ListFilter size={12.5} />
                    {(scopeFilter.kind !== "all" || machineFilterId !== null) && (
                      <span className={layout.railFilterDot} />
                    )}
                  </Popover.Trigger>
                  <Popover.Portal>
                    <Popover.Positioner side="bottom" align="end" sideOffset={6}>
                      <Popover.Popup className={layout.filterPopup}>
                        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                          <span className={layout.filterSectionLabel}>Group by</span>
                          <div
                            className={layout.segmentedGroup}
                            data-cols={hasMultipleMachines ? "3" : "2"}
                          >
                            <button
                              type="button"
                              className={layout.segmentedBtn}
                              data-active={effectiveGroupBy === "status" ? "true" : "false"}
                              onClick={() => setUiPreferences({ sidebarGroupBy: "status" })}
                            >
                              Status
                            </button>
                            <button
                              type="button"
                              className={layout.segmentedBtn}
                              data-active={effectiveGroupBy === "repo" ? "true" : "false"}
                              onClick={() => setUiPreferences({ sidebarGroupBy: "repo" })}
                            >
                              {hasMultipleMachines ? "Repo" : "Repository"}
                            </button>
                            {hasMultipleMachines && (
                              <button
                                type="button"
                                className={layout.segmentedBtn}
                                data-active={effectiveGroupBy === "machine" ? "true" : "false"}
                                onClick={() => setUiPreferences({ sidebarGroupBy: "machine" })}
                              >
                                Machine
                              </button>
                            )}
                          </div>
                        </div>

                        {hasMultipleMachines && (
                          <div
                            style={{
                              borderTop: "1px solid var(--border-hairline)",
                              paddingTop: 6,
                              display: "flex",
                              flexDirection: "column",
                              gap: 4,
                            }}
                          >
                            <span className={layout.filterSectionLabel}>Machine</span>
                            <div className={layout.filterScopeScroll} style={{ maxHeight: 136 }}>
                              <button
                                type="button"
                                className={layout.filterScopeItem}
                                data-active={machineFilterId === null ? "true" : "false"}
                                onClick={() => setMachineFilterId(null)}
                              >
                                <span className={layout.filterScopeItemLabel}>
                                  {machineFilterId === null && (
                                    <Check size={12} color="var(--accent-interactive)" />
                                  )}
                                  <span>All machines</span>
                                </span>
                                <span className={ui.countPill}>{openTasksAll.length}</span>
                              </button>

                              {sortedNodesForFilter.map((node) => {
                                const active = machineFilterId === node.id;
                                return (
                                  <button
                                    key={node.id}
                                    type="button"
                                    className={layout.filterScopeItem}
                                    data-active={active ? "true" : "false"}
                                    onClick={() => setMachineFilterId(active ? null : node.id)}
                                  >
                                    <span className={layout.filterScopeItemLabel}>
                                      <span
                                        className={layout.machineBeaconSm}
                                        data-state={getMachineBeaconState(node)}
                                      />
                                      <span>{node.name}</span>
                                    </span>
                                    <span className={ui.countPill}>
                                      {machineTaskCounts.get(node.id) ?? 0}
                                    </span>
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        )}

                        <div
                          style={{
                            borderTop: "1px solid var(--border-hairline)",
                            paddingTop: 6,
                            display: "flex",
                            flexDirection: "column",
                            gap: 4,
                          }}
                        >
                          <span className={layout.filterSectionLabel}>Workspace</span>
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
                                  <Check size={12} color="var(--accent-interactive)" />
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
                                  <Check size={12} color="var(--accent-interactive)" />
                                )}
                                <span>Repo-less</span>
                              </span>
                              <span className={ui.countPill}>{repolessOpenCount}</span>
                            </button>

                            {repos.length > 0 && (
                              <>
                                <span
                                  className={layout.filterSectionLabel}
                                  style={{ marginTop: 6 }}
                                >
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
                                        <FolderGit2
                                          size={11}
                                          color="var(--text-secondary)"
                                          style={{ flexShrink: 0 }}
                                        />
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
            </div>

            {(activeMachineNode || activeScopeChipLabel) && (
              <div className={layout.activeFilterRow}>
                <div className={layout.activeFilterChips}>
                  {activeMachineNode && (
                    <span className={layout.activeFilterChip}>
                      <span
                        className={layout.machineBeaconSm}
                        data-state={getMachineBeaconState(activeMachineNode)}
                      />
                      <span className={layout.activeFilterLabel}>{activeMachineNode.name}</span>
                      <button
                        type="button"
                        className={layout.activeFilterClear}
                        aria-label={`Clear ${activeMachineNode.name} filter`}
                        onClick={() => setMachineFilterId(null)}
                      >
                        <X size={11} />
                      </button>
                    </span>
                  )}
                  {activeScopeChipLabel && (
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
                  )}
                </div>
                <span className={ui.countPill}>{filteredTasks.length}</span>
              </div>
            )}

            {/* Task List (Status Triage, Repository Grouped, or Machine Grouped) */}
            <div className={layout.sidebarScroll}>
              {!bootstrapped ? (
                <div className={layout.sidebarSkeleton} aria-hidden="true">
                  <div className={layout.skelGroupLabel} />
                  <div className={layout.skelTaskRow}>
                    <span className={layout.skelDot} />
                    <span className={layout.skelBar} style={{ width: "74%" }} />
                  </div>
                  <div className={layout.skelTaskRow} style={{ opacity: 0.72 }}>
                    <span className={layout.skelDot} />
                    <span className={layout.skelBar} style={{ width: "56%" }} />
                  </div>
                  <div className={layout.skelTaskRow} style={{ opacity: 0.44 }}>
                    <span className={layout.skelDot} />
                    <span className={layout.skelBar} style={{ width: "64%" }} />
                  </div>
                </div>
              ) : hasActiveFilter && filteredTasks.length === 0 ? (
                <div className={layout.emptyFilterState}>
                  <span>
                    {activeMachineNode && !normalizedSearch && scopeFilter.kind === "all"
                      ? `No tasks on ${activeMachineNode.name} yet.`
                      : "No matching tasks"}
                  </span>
                  <div className={ui.row} style={{ gap: 6, justifyContent: "center" }}>
                    {activeMachineNode && (
                      <button
                        type="button"
                        className={ui.btn}
                        style={{ padding: "4px 8px", fontSize: 11.5 }}
                        onClick={handleNewTaskClick}
                      >
                        New task on {activeMachineNode.name}
                      </button>
                    )}
                    <button
                      type="button"
                      className={`${ui.btn} ${ui.btnGhost}`}
                      style={{ padding: "4px 8px", fontSize: 11.5 }}
                      onClick={() => {
                        setTaskSearch("");
                        setScopeFilter({ kind: "all" });
                        setMachineFilterId(null);
                      }}
                    >
                      Clear filters
                    </button>
                  </div>
                </div>
              ) : effectiveGroupBy === "machine" ? (
                <>
                  {machineGroupedView.attention.length > 0 && (
                    <div className={layout.groupSection}>
                      <div className={layout.groupHeader}>
                        <span style={{ color: "var(--status-decision)" }}>Needs attention</span>
                        <span className={layout.groupCount} data-alert="true">
                          {machineGroupedView.attention.length}
                        </span>
                      </div>
                      {machineGroupedView.attention.map((t) => {
                        const nid = getTaskPrimaryNodeId(t);
                        const mName = nid ? (nodeById.get(nid)?.name ?? null) : null;
                        return (
                          <SidebarTaskRow
                            key={t.id}
                            task={t}
                            tone={getTaskTone(t)}
                            machineName={hasMultipleMachines ? mName : null}
                            nowMs={nowMs}
                            selected={!isSettingsView && selectedTask?.id === t.id}
                            onSelect={() => selectTaskAndCloseDrawer(t.id)}
                            onPrefetch={() => prefetchTask(t.id)}
                          />
                        );
                      })}
                    </div>
                  )}

                  {machineGroupedView.buckets.length === 0 &&
                  machineGroupedView.attention.length === 0 ? (
                    <div className={layout.emptyGroupNote}>No active tasks</div>
                  ) : (
                    machineGroupedView.buckets.map((bucket) => {
                      const collapsed = Boolean(collapsedMachineGroups[bucket.key]);
                      return (
                        <div key={bucket.key} className={layout.groupSection}>
                          <div className={layout.repoGroupHeaderRow}>
                            <button
                              type="button"
                              className={layout.groupHeaderBtn}
                              style={{ flex: 1, minWidth: 0 }}
                              onClick={() =>
                                setCollapsedMachineGroups((prev) => ({
                                  ...prev,
                                  [bucket.key]: !prev[bucket.key],
                                }))
                              }
                            >
                              <span
                                className={ui.row}
                                style={{ gap: 6, flexWrap: "nowrap", minWidth: 0 }}
                              >
                                <ChevronRight
                                  size={12}
                                  className={layout.groupChevron}
                                  data-open={!collapsed}
                                />
                                <span
                                  className={layout.machineBeaconSm}
                                  data-state={bucket.beaconState}
                                />
                                <span
                                  style={{
                                    overflow: "hidden",
                                    textOverflow: "ellipsis",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  {bucket.label}
                                </span>
                              </span>
                              <span className={layout.groupCount}>{bucket.tasks.length}</span>
                            </button>
                            {bucket.nodeId && (
                              <button
                                type="button"
                                className={layout.repoGroupNewBtn}
                                title={`New task on ${bucket.label}`}
                                aria-label={`New task on ${bucket.label}`}
                                onClick={() => {
                                  if (isNarrowViewport) setMobileDrawerOpen(false);
                                  openNewTaskDraft({
                                    nodeId: bucket.nodeId,
                                    repos:
                                      scopeFilter.kind === "repo" ? [scopeFilter.slug] : undefined,
                                  });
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
                                nowMs={nowMs}
                                selected={!isSettingsView && selectedTask?.id === t.id}
                                onSelect={() => selectTaskAndCloseDrawer(t.id)}
                                onPrefetch={() => prefetchTask(t.id)}
                              />
                            ))}
                        </div>
                      );
                    })
                  )}
                </>
              ) : effectiveGroupBy === "repo" ? (
                <>
                  {repoGroupedView.attention.length > 0 && (
                    <div className={layout.groupSection}>
                      <div className={layout.groupHeader}>
                        <span style={{ color: "var(--status-decision)" }}>Needs attention</span>
                        <span className={layout.groupCount} data-alert="true">
                          {repoGroupedView.attention.length}
                        </span>
                      </div>
                      {repoGroupedView.attention.map((t) => (
                        <SidebarTaskRow
                          key={t.id}
                          task={t}
                          tone={getTaskTone(t)}
                          machineName={getRowMachineName(t)}
                          nowMs={nowMs}
                          selected={!isSettingsView && selectedTask?.id === t.id}
                          onSelect={() => selectTaskAndCloseDrawer(t.id)}
                          onPrefetch={() => prefetchTask(t.id)}
                        />
                      ))}
                    </div>
                  )}

                  {repoGroupedView.buckets.length === 0 &&
                  repoGroupedView.attention.length === 0 ? (
                    <div className={layout.emptyGroupNote}>No active tasks</div>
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
                                <ChevronRight
                                  size={12}
                                  className={layout.groupChevron}
                                  data-open={!collapsed}
                                />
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
                              <span className={layout.groupCount}>{bucket.tasks.length}</span>
                            </button>
                            {bucket.repoSlug && (
                              <button
                                type="button"
                                className={layout.repoGroupNewBtn}
                                title={`New task in ${bucket.repoSlug}`}
                                aria-label={`New task in ${bucket.repoSlug}`}
                                onClick={() => {
                                  if (bucket.repoSlug) {
                                    if (isNarrowViewport) setMobileDrawerOpen(false);
                                    openNewTaskDraft({
                                      repos: [bucket.repoSlug],
                                      nodeId:
                                        machineFilterId ??
                                        resolvePreferredNodeIdForRepos(
                                          [bucket.repoSlug],
                                          repos,
                                          nodes,
                                        ) ??
                                        undefined,
                                    });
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
                                machineName={getRowMachineName(t)}
                                nowMs={nowMs}
                                selected={!isSettingsView && selectedTask?.id === t.id}
                                onSelect={() => selectTaskAndCloseDrawer(t.id)}
                                onPrefetch={() => prefetchTask(t.id)}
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
                        <span className={layout.groupCount} data-alert="true">
                          {needsDecisionTasks.length}
                        </span>
                      </div>
                      {needsDecisionTasks.map((t) => (
                        <SidebarTaskRow
                          key={t.id}
                          task={t}
                          tone="decision"
                          machineName={getRowMachineName(t)}
                          nowMs={nowMs}
                          selected={!isSettingsView && selectedTask?.id === t.id}
                          onSelect={() => selectTaskAndCloseDrawer(t.id)}
                          onPrefetch={() => prefetchTask(t.id)}
                        />
                      ))}
                    </div>
                  )}

                  {runningTasks.length > 0 && (
                    <div className={layout.groupSection}>
                      <div className={layout.groupHeader}>
                        <span>Running</span>
                        <span className={layout.groupCount}>{runningTasks.length}</span>
                      </div>
                      {runningTasks.map((t) => (
                        <SidebarTaskRow
                          key={t.id}
                          task={t}
                          tone="active"
                          showWorkingLabel={false}
                          machineName={getRowMachineName(t)}
                          nowMs={nowMs}
                          selected={!isSettingsView && selectedTask?.id === t.id}
                          onSelect={() => selectTaskAndCloseDrawer(t.id)}
                          onPrefetch={() => prefetchTask(t.id)}
                        />
                      ))}
                    </div>
                  )}

                  {(idleTasks.length > 0 ||
                    (runningTasks.length === 0 &&
                      needsDecisionTasks.length === 0 &&
                      failedTasks.length === 0)) && (
                    <div className={layout.groupSection}>
                      <div className={layout.groupHeader}>
                        <span>Idle</span>
                        <span className={layout.groupCount}>{idleTasks.length}</span>
                      </div>
                      {idleTasks.length === 0 ? (
                        <div className={layout.emptyGroupNote}>No open tasks</div>
                      ) : (
                        idleTasks.map((t) => (
                          <SidebarTaskRow
                            key={t.id}
                            task={t}
                            tone="idle"
                            showWorkingLabel={false}
                            machineName={getRowMachineName(t)}
                            nowMs={nowMs}
                            selected={!isSettingsView && selectedTask?.id === t.id}
                            onSelect={() => selectTaskAndCloseDrawer(t.id)}
                            onPrefetch={() => prefetchTask(t.id)}
                          />
                        ))
                      )}
                    </div>
                  )}

                  {failedTasks.length > 0 && (
                    <div className={layout.groupSection}>
                      <div className={layout.groupHeader}>
                        <span style={{ color: "var(--status-failed)" }}>Failed</span>
                        <span className={layout.groupCount}>{failedTasks.length}</span>
                      </div>
                      {failedTasks.map((t) => (
                        <SidebarTaskRow
                          key={t.id}
                          task={t}
                          tone="failed"
                          showWorkingLabel={false}
                          machineName={getRowMachineName(t)}
                          nowMs={nowMs}
                          selected={!isSettingsView && selectedTask?.id === t.id}
                          onSelect={() => selectTaskAndCloseDrawer(t.id)}
                          onPrefetch={() => prefetchTask(t.id)}
                        />
                      ))}
                    </div>
                  )}
                </>
              )}

              {archivedTasks.length > 0 && (
                <div className={layout.groupSection} data-archive="true">
                  <button
                    type="button"
                    className={layout.groupHeaderBtn}
                    onClick={() => setArchiveOpen((v) => !v)}
                  >
                    <span className={ui.row} style={{ gap: 5 }}>
                      <ChevronRight
                        size={12}
                        className={layout.groupChevron}
                        data-open={effectiveArchiveOpen}
                      />
                      <span>Archive</span>
                    </span>
                    <span className={layout.groupCount}>{archivedTasks.length}</span>
                  </button>
                  {effectiveArchiveOpen && (
                    <>
                      {visibleArchivedTasks.map((t) => (
                        <SidebarTaskRow
                          key={t.id}
                          task={t}
                          tone="closed"
                          showWorkingLabel={false}
                          machineName={getRowMachineName(t)}
                          nowMs={nowMs}
                          selected={!isSettingsView && selectedTask?.id === t.id}
                          onSelect={() => selectTaskAndCloseDrawer(t.id)}
                          onPrefetch={() => prefetchTask(t.id)}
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

            {/* Grounded Utility Footer: Machine Status Left + Settings & Theme Right */}
            <div className={layout.railFooter}>
              <button
                type="button"
                className={layout.meshPill}
                title="Connected machines"
                onClick={() => openSettingsAndCloseDrawer("nodes")}
              >
                <span className={layout.connDot} data-state={connection} />
                <span className={layout.meshPillLabel}>
                  {bootstrapped ? `${onlineNodeCount} online` : "Connecting"}
                </span>
              </button>

              <div className={layout.footerActions}>
                <button
                  type="button"
                  className={layout.footerBtn}
                  data-active={isSettingsView}
                  title={
                    systemUpdate?.updateAvailable && systemUpdate.latestVersion
                      ? `Update available (v${systemUpdate.latestVersion})`
                      : "Settings"
                  }
                  aria-label="Settings"
                  onClick={() =>
                    openSettingsAndCloseDrawer(
                      systemUpdate?.updateAvailable ? "general" : "providers",
                    )
                  }
                >
                  <Settings size={13.5} />
                  <span className={layout.footerSettingsLabel}>Settings</span>
                  {bootstrapped &&
                    (configuredProviderCount === 0 || systemUpdate?.updateAvailable) && (
                      <span className={layout.footerAlertDot} aria-hidden="true" />
                    )}
                </button>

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
            </div>
          </div>
        </div>
        {!isNarrowViewport && !effectiveSidebarCollapsed && (
          <SplitSash
            edge="right"
            ariaLabel="Resize sidebar"
            valueNow={uiPreferences.sidebarWidth}
            valueMin={SIDEBAR_MIN_WIDTH}
            valueMax={SIDEBAR_MAX_WIDTH}
            onDragStart={handleSidebarDragStart}
            onDrag={handleSidebarDrag}
            onDragEnd={handleSidebarDragEnd}
            onDraggingChange={setSidebarResizing}
            onStep={handleSidebarStep}
            onReset={handleSidebarReset}
          />
        )}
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

        {staleWebUi && (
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
                {BRAND.name} updated{serverVersion ? ` to v${serverVersion}` : ""}
              </strong>
              <span style={{ color: "var(--text-secondary)" }}>
                Reload to switch to the latest interface.
              </span>
            </span>
            <button
              type="button"
              className={`${ui.btn} ${ui.btnPrimary}`}
              style={{ padding: "4px 10px", fontSize: 12 }}
              onClick={() => {
                if ("serviceWorker" in window.navigator) {
                  void window.navigator.serviceWorker
                    .getRegistrations()
                    .then((regs) => Promise.all(regs.map((r) => r.update().catch(() => {}))))
                    .finally(() => window.location.reload());
                } else {
                  window.location.reload();
                }
              }}
            >
              Reload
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
          <Suspense
            fallback={
              <div className={layout.stageSkeleton} role="status" aria-live="polite">
                <div className={layout.stageBootstrapCenter}>
                  <div className={layout.stageBootstrapTrack} aria-hidden="true">
                    <span className={layout.stageBootstrapBar} />
                  </div>
                </div>
              </div>
            }
          >
            <SettingsView
              sidebarCollapsed={effectiveSidebarCollapsed}
              hasSidebarAlert={allNeedsDecisionTasks.length > 0}
              onToggleSidebar={toggleSidebar}
            />
          </Suspense>
        ) : (
          <div
            ref={stageGridRef}
            className={layout.stageGrid}
            style={stageGridStyle}
            data-inspector-open={Boolean(stageTask && inspectorOpen)}
          >
            <section className={layout.detailCol}>
              {stageTask ? (
                <>
                  <div
                    style={{
                      flex: 1,
                      minHeight: 0,
                      display: "flex",
                      flexDirection: "column",
                      overflow: "hidden",
                      pointerEvents: isHoldingOutgoingTask ? "none" : undefined,
                    }}
                    aria-busy={isHoldingOutgoingTask || undefined}
                  >
                    <TaskDetailView
                      key={stageTask.id}
                      task={stageTask}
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
                      <Suspense fallback={null}>
                        <TaskTerminalWorkbench
                          task={stageTask}
                          dock="bottom"
                          allowDockToggle={!isNarrowViewport}
                          onToggleDock={toggleTerminalDock}
                          onCloseBottomDock={() => setBottomTerminalOpen(false)}
                          onResizeBottomHeight={(nextH) =>
                            setUiPreferences({ terminalBottomHeight: nextH })
                          }
                        />
                      </Suspense>
                    </div>
                  )}
                </>
              ) : !bootstrapped ? (
                <div className={layout.stageSkeleton} role="status" aria-live="polite">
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
                  <div className={layout.stageBootstrapCenter}>
                    <div className={layout.stageBootstrapMark}>
                      <VaelBrandMark size={22} />
                    </div>
                    <div className={layout.stageBootstrapStatus}>
                      <span className={layout.connDot} data-state={connection} />
                      <span>
                        {connection === "reconnecting"
                          ? `Reconnecting to ${BRAND.name}…`
                          : connection === "connecting"
                            ? `Connecting to ${BRAND.name}…`
                            : "Loading workspace…"}
                      </span>
                    </div>
                    <div className={layout.stageBootstrapTrack} aria-hidden="true">
                      <span className={layout.stageBootstrapBar} />
                    </div>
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

            {stageTask && inspectorOpen && (
              <div ref={inspectorSlotRef} className={layout.inspectorSlot}>
                {!isNarrowViewport && (
                  <SplitSash
                    edge="left"
                    ariaLabel="Resize inspector panel"
                    valueNow={uiPreferences.inspectorWidth ?? 480}
                    valueMin={INSPECTOR_MIN_WIDTH}
                    valueMax={INSPECTOR_STORED_MAX_WIDTH}
                    onDragStart={handleInspectorDragStart}
                    onDrag={handleInspectorDrag}
                    onDragEnd={handleInspectorDragEnd}
                    onStep={handleInspectorStep}
                    onReset={handleInspectorReset}
                  />
                )}
                <Suspense
                  fallback={
                    <div className={layout.stageSkeleton} role="status" aria-live="polite">
                      <div className={layout.stageBootstrapCenter}>
                        <div className={layout.stageBootstrapTrack} aria-hidden="true">
                          <span className={layout.stageBootstrapBar} />
                        </div>
                      </div>
                    </div>
                  }
                >
                  <TaskInspectorDrawer
                    task={stageTask}
                    onClose={closeInspector}
                    onOpenMountDialog={() => setMountOpen(true)}
                    onToggleTerminalDock={toggleTerminalDock}
                    onOpenTerminalInScope={openTerminalInScope}
                  />
                </Suspense>
              </div>
            )}
          </div>
        )}
      </main>

      {paletteOpen && (
        <Suspense fallback={null}>
          <CommandPalette
            open={paletteOpen}
            onOpenChange={setPaletteOpen}
            onOpenAddRepo={() => setAddRepoOpen(true)}
            sidebarCollapsed={effectiveSidebarCollapsed}
            onToggleSidebar={toggleSidebar}
            onToggleTerminal={selectedTask ? toggleTerminal : undefined}
            onToggleTerminalDock={
              selectedTask && !isNarrowViewport ? toggleTerminalDock : undefined
            }
          />
        </Suspense>
      )}

      {addRepoOpen && (
        <Suspense fallback={null}>
          <AddRepoDialog
            open={addRepoOpen}
            onOpenChange={setAddRepoOpen}
            defaultNodeId={machineFilterId}
          />
        </Suspense>
      )}
    </div>
  );
}
