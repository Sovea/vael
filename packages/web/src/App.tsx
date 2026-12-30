import {
  formatLocalizedAttentionWhyNow,
  getLocalizedAttentionLabels,
  isLocalePreference,
} from "@vael/i18n";
import { useT } from "@vael/i18n/react";
import {
  BRAND,
  deriveTaskAttention,
  getHighestAttentionKind,
  pickPriorityAttentionTask,
  sortTasksByAttention,
  TASK_ATTENTION_META,
  type TaskAttentionAnchor,
  type TaskDetail,
  taskNeedsAttention,
} from "@vael/shared";
import {
  Archive,
  ArrowLeft,
  Check,
  ChevronRight,
  ExternalLink,
  FolderGit2,
  FolderPlus,
  Link2,
  ListFilter,
  MessagesSquare,
  MoreHorizontal,
  PanelLeftClose,
  Pencil,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  Square,
  SquarePen,
  Trash2,
  X,
} from "lucide-react";
import { AnimatePresence } from "motion/react";
import * as m from "motion/react-m";
import {
  Fragment,
  lazy,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ApiError, vaelApi } from "./api/client.js";
import { AdaptiveOverlay } from "./components/AdaptiveOverlay.js";
import { AttentionTriageView } from "./components/AttentionTriageView.js";
import { DraftTaskView } from "./components/DraftTaskView.js";
import { HubAuthGate } from "./components/HubAuthGate.js";
import {
  type PwaGuideTarget,
  PwaInstallGuideDialog,
  PwaInstallMobileBanner,
  PwaInstallSidebarCard,
} from "./components/PwaInstallPrompt.js";
import { SettingsSidebar } from "./components/SettingsSidebar.js";
import { TaskDetailView } from "./components/TaskDetailView.js";
import { ThemeMenuTrigger, VaelBrandMark } from "./components/ThemeControls.js";
import { WorkspaceShell } from "./components/WorkspaceShell.js";
import { copyTextToClipboard } from "./lib/clipboard.js";
import {
  type ActionMenuItem,
  AlertDialog,
  Button,
  FloatingActionMenu,
  Tooltip,
  toast,
  VAEL_SPRING_SNAPPY,
} from "./ui/index.js";

const UiKitShowcase = lazy(() =>
  import("./components/UiKitShowcase.js").then((m) => ({ default: m.UiKitShowcase })),
);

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

import { getHostBridge, installHostDocumentSync } from "./host/index.js";
import { dismissBootSplash, updateBootSplashLabel } from "./lib/boot-splash.js";
import { botConversations, botShortcut, personalTasks } from "./lib/bot-conversations.js";
import { deleteComposerDraft } from "./lib/composer-drafts.js";
import {
  getVisibleInspectorTabs,
  shouldCloseInspectorAfterTabClose,
} from "./lib/inspector-tabs.js";
import { subscribeBrowserLanguageChange, subscribeLocaleStorage } from "./lib/locale.js";
import {
  getMachineBeaconState,
  getTaskPrimaryNodeId,
  type MachineBeaconState,
  resolvePreferredNodeIdForRepos,
} from "./lib/machines.js";
import { applyPaletteToDocument, subscribePaletteStorage } from "./lib/palette.js";
import { registerVaelServiceWorker } from "./lib/pwa.js";
import { deriveSidebarTaskDisplay, isTaskWorking } from "./lib/sidebar-task-status.js";
import { formatCompactElapsedDuration, formatCompactRelativeTime } from "./lib/sidebar-time.js";
import { resolvePostCloseNavigation } from "./lib/task-close-navigation.js";
import { applyResolvedTheme, subscribeSystemTheme, subscribeThemeStorage } from "./lib/theme.js";
import {
  DESKTOP_COMPACT_SIDEBAR_MAX_PX,
  installViewportSync,
  useViewport,
} from "./lib/viewport.js";
import { isOptimisticTaskId } from "./store/event-snapshots.js";
import {
  type InspectorPreviewPayload,
  type InspectorToolId,
  useVaelStore,
} from "./store/vael-store.js";
import layout from "./styles/layout.module.css";
import ui from "./styles/ui.module.css";

type SidebarScopeFilter = { kind: "all" } | { kind: "repoless" } | { kind: "repo"; slug: string };

const ARCHIVE_PAGE_SIZE = 20;
const TASK_SWITCH_GRACE_MS = 100;
const SIDEBAR_HOVER_PREFETCH_DELAY_MS = 240;
const RELOAD_SW_UPDATE_TIMEOUT_MS = 400;
const RELOAD_STALL_FALLBACK_MS = 6000;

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

function TaskStateGlyph({ tone }: { tone: string }) {
  if (tone === "active") {
    return (
      <svg
        className={`${layout.taskGlyph} ${layout.taskGlyphSpin}`}
        viewBox="0 0 14 14"
        fill="none"
        aria-hidden="true"
      >
        <circle cx="7" cy="7" r="5" stroke="var(--border-strong)" strokeWidth="1.4" />
        <path
          d="M7 2 A5 5 0 0 1 12 7"
          stroke="var(--status-active)"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  if (tone === "approval" || tone === "decision") {
    const color = tone === "approval" ? "var(--status-approval)" : "var(--status-decision)";
    return (
      <svg className={layout.taskGlyph} viewBox="0 0 14 14" fill="none" aria-hidden="true">
        <circle cx="7" cy="7" r="5.1" stroke={color} strokeWidth="1.35" />
        <circle cx="7" cy="7" r="2.1" fill={color} />
      </svg>
    );
  }
  if (tone === "unread") {
    return (
      <svg className={layout.taskGlyph} viewBox="0 0 14 14" fill="none" aria-hidden="true">
        <circle cx="7" cy="7" r="5.1" stroke="var(--status-review)" strokeWidth="1.35" />
        <path
          d="M4.6 7.2 L6.3 8.9 L9.5 5.4"
          stroke="var(--status-review)"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  if (tone === "failed") {
    return (
      <svg className={layout.taskGlyph} viewBox="0 0 14 14" fill="none" aria-hidden="true">
        <circle cx="7" cy="7" r="5.1" stroke="var(--status-failed)" strokeWidth="1.35" />
        <path
          d="M5.1 5.1 L8.9 8.9 M8.9 5.1 L5.1 8.9"
          stroke="var(--status-failed)"
          strokeWidth="1.35"
          strokeLinecap="round"
        />
      </svg>
    );
  }
  return <span className={layout.taskDot} data-tone={tone} />;
}

function SidebarTaskRow({
  task,
  selected,
  unreadCompleted = false,
  hideRepoMeta = false,
  showWorkingLabel = true,
  showFailedLabel = true,
  machineName = null,
  nowMs,
  liveNowMs,
  busy = false,
  renaming = false,
  menuOpen = false,
  onSelect,
  onPrefetch,
  onCancelPrefetch,
  onArchive,
  onReopen,
  onOpenMenu,
  onCommitRename,
  onCancelRename,
}: {
  task: TaskDetail;
  selected: boolean;
  unreadCompleted?: boolean;
  hideRepoMeta?: boolean;
  showWorkingLabel?: boolean;
  showFailedLabel?: boolean;
  machineName?: string | null;
  nowMs: number;
  liveNowMs: number;
  busy?: boolean;
  renaming?: boolean;
  menuOpen?: boolean;
  onSelect: () => void;
  onPrefetch?: () => void;
  onCancelPrefetch?: () => void;
  onArchive?: () => void;
  onReopen?: () => void;
  onOpenMenu?: (coords: { x: number; y: number }) => void;
  onCommitRename?: (title: string) => void;
  onCancelRename?: () => void;
}) {
  const { t, tDynamic, locale } = useT();
  const hoverPrefetchTimerRef = useRef<number | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const renameSettledRef = useRef(false);
  const [renameDraft, setRenameDraft] = useState(task.title);

  const activeMounts = getRelevantMounts(task);
  const display = deriveSidebarTaskDisplay(task, {
    unreadCompleted,
    showWorkingLabel,
    showFailedLabel,
    t,
    tDynamic,
  });
  const isArchived = task.status === "completed" || task.status === "killed";
  const showStatusGlyph = !isArchived && display.tone !== "closed";
  const isOptimistic = isOptimisticTaskId(task.id);
  const showMounts = !hideRepoMeta && activeMounts.length > 0;
  const showMachine = Boolean(machineName);

  const metaParts: Array<{ key: string; node: ReactNode }> = [];
  if (display.phaseLabel && display.phaseTone) {
    metaParts.push({
      key: "phase",
      node: (
        <span className={layout.taskRowPhase} data-tone={display.phaseTone}>
          {display.phaseLabel}
        </span>
      ),
    });
  }
  if (display.activeSubagentCount > 0) {
    metaParts.push({
      key: "subagents",
      node: (
        <span className={layout.taskRowMetaSub}>
          {t("tasks.sidebar.subagentsCount", { count: display.activeSubagentCount })}
        </span>
      ),
    });
  }
  if (display.queuedCount > 0) {
    metaParts.push({
      key: "queued",
      node: (
        <span className={layout.taskRowMetaSub}>
          {t("tasks.sidebar.queuedCount", { count: display.queuedCount })}
        </span>
      ),
    });
  }
  if (showMounts) {
    metaParts.push({
      key: "mounts",
      node: (
        <span className={`mono ${layout.taskRowRepo}`}>
          {activeMounts.map((m) => m.mountSlug).join(", ")}
        </span>
      ),
    });
  }
  if (showMachine && machineName) {
    metaParts.push({
      key: "machine",
      node: <span className={layout.taskRowMachine}>{machineName}</span>,
    });
  }

  const hasMetaLeft = metaParts.length > 0;
  const isLiveClock = display.liveElapsedSinceMs !== null;
  const timeText =
    display.liveElapsedSinceMs !== null
      ? formatCompactElapsedDuration(display.liveElapsedSinceMs, liveNowMs, locale)
      : formatCompactRelativeTime(task.updatedAt, nowMs, locale);

  useEffect(() => {
    return () => {
      if (hoverPrefetchTimerRef.current !== null) {
        window.clearTimeout(hoverPrefetchTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!renaming) return;
    renameSettledRef.current = false;
    setRenameDraft(task.title);
    const frame = window.requestAnimationFrame(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [renaming, task.title]);

  const clearHoverPrefetch = () => {
    if (hoverPrefetchTimerRef.current !== null) {
      window.clearTimeout(hoverPrefetchTimerRef.current);
      hoverPrefetchTimerRef.current = null;
    }
  };

  const commitRenameOnce = () => {
    if (renameSettledRef.current) return;
    renameSettledRef.current = true;
    const trimmed = renameDraft.trim();
    if (!trimmed || trimmed === task.title) {
      onCancelRename?.();
      return;
    }
    onCommitRename?.(trimmed);
  };

  const handleContextMenu = (e: ReactMouseEvent) => {
    if (isOptimistic || renaming || !onOpenMenu) return;
    e.preventDefault();
    onOpenMenu({ x: e.clientX, y: e.clientY });
  };

  return (
    <div
      className={layout.taskRow}
      data-selected={selected}
      data-decision={display.tone === "decision" || display.tone === "approval"}
      data-tone={display.tone}
      data-no-glyph={showStatusGlyph ? undefined : "true"}
      data-menu-open={menuOpen ? "true" : undefined}
    >
      {renaming ? (
        <form
          className={layout.taskRowRenameForm}
          onSubmit={(e) => {
            e.preventDefault();
            commitRenameOnce();
          }}
        >
          {showStatusGlyph && (
            <span className={layout.taskDotWrap} aria-hidden="true">
              <TaskStateGlyph tone={display.tone} />
            </span>
          )}
          <input
            ref={renameInputRef}
            type="text"
            className={layout.taskRowRenameInput}
            aria-label={t("tasks.sidebar.actions.renameInputAria")}
            value={renameDraft}
            onChange={(e) => setRenameDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                renameSettledRef.current = true;
                onCancelRename?.();
              }
            }}
            onBlur={commitRenameOnce}
          />
        </form>
      ) : (
        <>
          <button
            type="button"
            className={layout.taskRowMain}
            onClick={onSelect}
            onContextMenu={handleContextMenu}
            onPointerDown={(e) => {
              clearHoverPrefetch();
              if (e.pointerType !== "touch") {
                onPrefetch?.();
              }
            }}
            onPointerEnter={(e) => {
              if (e.pointerType !== "mouse" || !onPrefetch || selected) return;
              clearHoverPrefetch();
              hoverPrefetchTimerRef.current = window.setTimeout(() => {
                hoverPrefetchTimerRef.current = null;
                onPrefetch();
              }, SIDEBAR_HOVER_PREFETCH_DELAY_MS);
            }}
            onPointerLeave={(e) => {
              if (e.pointerType !== "mouse") return;
              clearHoverPrefetch();
              onCancelPrefetch?.();
            }}
            onFocus={(e) => {
              if (!onPrefetch || selected) return;
              if (
                typeof e.currentTarget.matches === "function" &&
                !e.currentTarget.matches(":focus-visible")
              ) {
                return;
              }
              clearHoverPrefetch();
              hoverPrefetchTimerRef.current = window.setTimeout(() => {
                hoverPrefetchTimerRef.current = null;
                onPrefetch();
              }, SIDEBAR_HOVER_PREFETCH_DELAY_MS);
            }}
            onBlur={() => {
              clearHoverPrefetch();
              onCancelPrefetch?.();
            }}
          >
            <div className={layout.taskRowTop}>
              {showStatusGlyph && (
                <span className={layout.taskDotWrap} aria-hidden="true">
                  <TaskStateGlyph tone={display.tone} />
                </span>
              )}
              <span className={layout.taskRowTitle}>{task.title}</span>
            </div>
            {display.whyNow && (
              <div className={layout.taskRowWhy} title={display.whyNow}>
                {display.whyNow}
              </div>
            )}
            {(hasMetaLeft || timeText) && (
              <div className={layout.taskRowMeta}>
                <span className={layout.taskRowMetaLeft}>
                  {metaParts.map((part, idx) => (
                    <Fragment key={part.key}>
                      {idx > 0 && (
                        <span className={layout.taskRowMetaSep} aria-hidden="true">
                          ·
                        </span>
                      )}
                      {part.node}
                    </Fragment>
                  ))}
                </span>
                {timeText && (
                  <span className={layout.taskRowTime} data-live={isLiveClock ? "true" : undefined}>
                    {timeText}
                  </span>
                )}
              </div>
            )}
          </button>

          {!isOptimistic && (
            <div className={layout.taskRowQuickActions}>
              {isArchived ? (
                <button
                  type="button"
                  className={layout.taskRowIconBtn}
                  data-intent="archive"
                  title={t("tasks.sidebar.actions.reopenTask")}
                  aria-label={t("tasks.sidebar.actions.reopenAria", { title: task.title })}
                  disabled={busy}
                  onClick={(e) => {
                    e.stopPropagation();
                    onReopen?.();
                  }}
                >
                  <RotateCcw size={12} />
                </button>
              ) : display.activeRunIds.length === 0 ? (
                <button
                  type="button"
                  className={layout.taskRowIconBtn}
                  data-intent="archive"
                  title={t("tasks.sidebar.actions.archiveTask")}
                  aria-label={t("tasks.sidebar.actions.archiveAria", { title: task.title })}
                  disabled={busy}
                  onClick={(e) => {
                    e.stopPropagation();
                    onArchive?.();
                  }}
                >
                  <Archive size={12} />
                </button>
              ) : null}

              {onOpenMenu && (
                <button
                  type="button"
                  className={layout.taskRowIconBtn}
                  title={t("tasks.sidebar.actions.moreActions")}
                  aria-label={t("tasks.sidebar.actions.moreActionsForAria", { title: task.title })}
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  disabled={busy}
                  onClick={(e) => {
                    e.stopPropagation();
                    const rect = e.currentTarget.getBoundingClientRect();
                    onOpenMenu({ x: rect.left, y: rect.bottom + 4 });
                  }}
                >
                  <MoreHorizontal size={13} />
                </button>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

export function App() {
  const { t, tDynamic, rich } = useT();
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
  const syncLocalePreferenceFromExternal = useVaelStore((s) => s.syncLocalePreferenceFromExternal);
  const syncSystemLocale = useVaelStore((s) => s.syncSystemLocale);
  const nav = useVaelStore((s) => s.nav);
  const setNav = useVaelStore((s) => s.setNav);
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
  const allTasks = useVaelStore((s) => s.tasks);
  const tasks = useMemo(() => personalTasks(allTasks), [allTasks]);
  const botInbox = useVaelStore((s) => s.botInbox);
  const openBotInbox = useVaelStore((s) => s.openBotInbox);
  const hasBotConnections = useVaelStore((s) => s.hasBotConnections);
  const requests = useVaelStore((s) => s.botConnectionRequests);
  const inInbox = useVaelStore(
    (s) => s.nav === "settings" && s.settingsTab === "bots" && !!s.botInbox,
  );
  const { chats: botChats, count: botPending } = useMemo(
    () => botConversations(allTasks),
    [allTasks],
  );
  const repos = useVaelStore((s) => s.repos);
  const nodes = useVaelStore((s) => s.nodes);
  const agents = useVaelStore((s) => s.agents);
  const systemUpdate = useVaelStore((s) => s.systemUpdate);
  const serverVersion = useVaelStore((s) => s.serverVersion);
  const staleWebUi = useVaelStore((s) => s.staleWebUi);
  const hubMigrated = useVaelStore((s) => s.hubMigrated);
  const proxyAuthRequired = useVaelStore((s) => s.proxyAuthRequired);
  const reauthenticatingProxy = useVaelStore((s) => s.reauthenticatingProxy);
  const reauthenticateProxySession = useVaelStore((s) => s.reauthenticateProxySession);
  const selectedTaskId = useVaelStore((s) => s.selectedTaskId);
  const targetRunId = useVaelStore((s) => s.targetRunId);
  const loadedTaskDetails = useVaelStore((s) => s.loadedTaskDetails);
  const taskDetailErrors = useVaelStore((s) => s.taskDetailErrors);
  const draftMode = useVaelStore((s) => s.draftMode);
  const selectTask = useVaelStore((s) => s.selectTask);
  const focusTimelineRun = useVaelStore((s) => s.focusTimelineRun);
  const prefetchTask = useVaelStore((s) => s.prefetchTask);
  const cancelPrefetch = useVaelStore((s) => s.cancelPrefetch);
  const syncFromBrowserLocation = useVaelStore((s) => s.syncFromBrowserLocation);
  const openNewTaskDraft = useVaelStore((s) => s.openNewTaskDraft);
  const errorBanner = useVaelStore((s) => s.errorBanner);
  const clearError = useVaelStore((s) => s.clearError);
  const refreshTasks = useVaelStore((s) => s.refreshTasks);
  const bootstrap = useVaelStore((s) => s.bootstrap);
  const connectWebSocket = useVaelStore((s) => s.connectWebSocket);

  const timelineFocusSeq = useVaelStore((s) => s.timelineFocusTarget?.seq ?? null);
  const viewport = useViewport();
  const isCompactViewport = viewport.isCompact;
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [bottomTerminalOpen, setBottomTerminalOpen] = useState(false);
  const toggleTerminalRef = useRef<() => void>(() => {});
  const [autoCollapsedForInspector, setAutoCollapsedForInspector] = useState(false);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState(false);
  const [mountOpen, setMountOpen] = useState(false);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [triageOpen, setTriageOpen] = useState(false);
  const cameFromTriageRef = useRef(false);
  const [archiveLimit, setArchiveLimit] = useState(ARCHIVE_PAGE_SIZE);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [addRepoOpen, setAddRepoOpen] = useState(false);
  const [pwaGuideTarget, setPwaGuideTarget] = useState<PwaGuideTarget | null>(null);
  const [uiKitOpen, setUiKitOpen] = useState<boolean>(() =>
    typeof window !== "undefined"
      ? new URLSearchParams(window.location.search).has("ui-kit")
      : false,
  );
  const [filterPopoverOpen, setFilterPopoverOpen] = useState(false);
  const [taskSearch, setTaskSearch] = useState("");
  const [scopeFilter, setScopeFilter] = useState<SidebarScopeFilter>({ kind: "all" });
  const [machineFilterId, setMachineFilterId] = useState<string | null>(null);
  const [collapsedRepoGroups, setCollapsedRepoGroups] = useState<Record<string, boolean>>({});
  const [collapsedMachineGroups, setCollapsedMachineGroups] = useState<Record<string, boolean>>({});
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [liveNowMs, setLiveNowMs] = useState(() => Date.now());
  const [reloadUiState, setReloadUiState] = useState<"idle" | "reloading" | "stalled">("idle");
  const reloadStallTimerRef = useRef<number | null>(null);

  const [unreadCompletedTaskIds, setUnreadCompletedTaskIds] = useState<Set<string>>(
    () => new Set(),
  );
  const prevWorkingByTaskIdRef = useRef<Map<string, boolean>>(new Map());
  const [busyTaskIds, setBusyTaskIds] = useState<Set<string>>(() => new Set());
  const [renamingTaskId, setRenamingTaskId] = useState<string | null>(null);
  const [taskContextMenu, setTaskContextMenu] = useState<{
    taskId: string;
    x: number;
    y: number;
  } | null>(null);
  const [sidebarActionError, setSidebarActionError] = useState<string | null>(null);
  const [pendingSidebarDeleteTask, setPendingSidebarDeleteTask] = useState<TaskDetail | null>(null);
  const [sidebarDeleting, setSidebarDeleting] = useState(false);
  const [sidebarDeleteError, setSidebarDeleteError] = useState<string | null>(null);
  const [pendingForceArchive, setPendingForceArchive] = useState<{
    task: TaskDetail;
    message: string;
  } | null>(null);
  const [sidebarForceArchiving, setSidebarForceArchiving] = useState(false);
  const orderedVisibleOpenTaskIdsRef = useRef<string[]>([]);

  const hasAnyWorkingTask = useMemo(() => tasks.some((t) => isTaskWorking(t)), [tasks]);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!hasAnyWorkingTask) return;
    setLiveNowMs(Date.now());
    const timer = window.setInterval(() => setLiveNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasAnyWorkingTask]);

  // Background pre-warm Service Worker update when staleWebUi appears, so Reload clicks feel instant
  useEffect(() => {
    if (!staleWebUi) {
      setReloadUiState("idle");
      if (reloadStallTimerRef.current !== null) {
        window.clearTimeout(reloadStallTimerRef.current);
        reloadStallTimerRef.current = null;
      }
      return;
    }
    if ("serviceWorker" in window.navigator) {
      void window.navigator.serviceWorker
        .getRegistrations()
        .then((regs) => Promise.all(regs.map((r) => r.update().catch(() => {}))))
        .catch(() => {});
    }
  }, [staleWebUi]);

  useEffect(() => {
    return () => {
      if (reloadStallTimerRef.current !== null) {
        window.clearTimeout(reloadStallTimerRef.current);
      }
    };
  }, []);

  const handleReloadWebUi = useCallback(() => {
    if (reloadUiState === "reloading") return;
    setReloadUiState("reloading");
    if (reloadStallTimerRef.current !== null) {
      window.clearTimeout(reloadStallTimerRef.current);
    }
    reloadStallTimerRef.current = window.setTimeout(() => {
      reloadStallTimerRef.current = null;
      setReloadUiState("stalled");
    }, RELOAD_STALL_FALLBACK_MS);

    const triggerReload = () => {
      window.location.reload();
    };
    if ("serviceWorker" in window.navigator) {
      const swUpdate = window.navigator.serviceWorker
        .getRegistrations()
        .then((regs) => Promise.all(regs.map((r) => r.update().catch(() => {}))))
        .catch(() => {});
      const timeoutGuard = new Promise<void>((resolve) => {
        window.setTimeout(resolve, RELOAD_SW_UPDATE_TIMEOUT_MS);
      });
      void Promise.race([swUpdate, timeoutGuard]).finally(triggerReload);
    } else {
      triggerReload();
    }
  }, [reloadUiState]);

  // Track background tasks transitioning from working -> idle so the sidebar highlights unread completions
  const isViewingTaskDetail = nav === "tasks" && !draftMode && Boolean(selectedTaskId);
  useEffect(() => {
    const prevMap = prevWorkingByTaskIdRef.current;
    const nextMap = new Map<string, boolean>();
    const newlyUnread: string[] = [];
    const clearedIds: string[] = [];

    for (const t of tasks) {
      const workingNow = isTaskWorking(t);
      nextMap.set(t.id, workingNow);
      const wasWorking = prevMap.get(t.id) === true;
      if (
        wasWorking &&
        !workingNow &&
        t.status === "active" &&
        !taskNeedsAttention(t) &&
        (!isViewingTaskDetail || selectedTaskId !== t.id)
      ) {
        newlyUnread.push(t.id);
      } else if (workingNow || t.status !== "active" || taskNeedsAttention(t)) {
        clearedIds.push(t.id);
      }
    }
    prevWorkingByTaskIdRef.current = nextMap;

    if (newlyUnread.length > 0 || clearedIds.length > 0) {
      setUnreadCompletedTaskIds((prev) => {
        let changed = false;
        const next = new Set(prev);
        for (const id of newlyUnread) {
          if (!next.has(id)) {
            next.add(id);
            changed = true;
          }
        }
        for (const id of clearedIds) {
          if (next.delete(id)) {
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
  }, [tasks, selectedTaskId, isViewingTaskDetail]);

  // Clear unread badge once the user opens that task
  useEffect(() => {
    if (!isViewingTaskDetail || !selectedTaskId) return;
    setUnreadCompletedTaskIds((prev) => {
      if (!prev.has(selectedTaskId)) return prev;
      const next = new Set(prev);
      next.delete(selectedTaskId);
      return next;
    });
  }, [selectedTaskId, isViewingTaskDetail]);

  const setTaskBusy = useCallback((taskId: string, busy: boolean) => {
    setBusyTaskIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(taskId);
      else next.delete(taskId);
      return next;
    });
  }, []);

  const handleSidebarStopTask = useCallback(
    async (task: TaskDetail) => {
      const display = deriveSidebarTaskDisplay(task);
      if (display.activeRunIds.length === 0) return;
      setTaskContextMenu(null);
      setSidebarActionError(null);
      setTaskBusy(task.id, true);
      try {
        const results = await Promise.allSettled(
          display.activeRunIds.map((runId) => vaelApi.cancelRun(runId)),
        );
        const firstErr = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
        await refreshTasks();
        if (firstErr) {
          setSidebarActionError(
            firstErr.reason instanceof Error ? firstErr.reason.message : String(firstErr.reason),
          );
        }
      } catch (err) {
        setSidebarActionError(err instanceof Error ? err.message : String(err));
      } finally {
        setTaskBusy(task.id, false);
      }
    },
    [refreshTasks, setTaskBusy],
  );

  const navigateAfterTaskRemoved = useCallback(
    (closedTaskId: string) => {
      const decision = resolvePostCloseNavigation({
        selectedTaskId,
        closedTaskId,
        allTasks: tasks,
        orderedVisibleOpenIds: orderedVisibleOpenTaskIdsRef.current,
      });
      if (decision.kind === "stay") {
        return;
      }
      setInspectorOpen(false);
      setBottomTerminalOpen(false);
      if (decision.kind === "select_task") {
        selectTask(decision.taskId, { replace: true });
        return;
      }
      const seededRepos = scopeFilter.kind === "repo" ? [scopeFilter.slug] : undefined;
      const resolvedNodeId =
        machineFilterId ??
        (seededRepos ? resolvePreferredNodeIdForRepos(seededRepos, repos, nodes) : undefined);
      openNewTaskDraft({
        repos: seededRepos,
        nodeId: resolvedNodeId ?? undefined,
      });
    },
    [
      selectedTaskId,
      tasks,
      selectTask,
      openNewTaskDraft,
      scopeFilter,
      machineFilterId,
      repos,
      nodes,
    ],
  );

  const reopenArchivedTaskAndSelect = useCallback(
    async (taskInfo: { id: string; title: string }) => {
      setTaskBusy(taskInfo.id, true);
      try {
        await vaelApi.reopenTask(taskInfo.id);
        await refreshTasks();
        selectTask(taskInfo.id);
        toast.success(t("tasks.sidebar.toast.reopened"), taskInfo.title);
      } catch (err) {
        toast.error(
          t("tasks.detail.menu.reopenTask"),
          err instanceof Error ? err.message : String(err),
        );
      } finally {
        setTaskBusy(taskInfo.id, false);
      }
    },
    [refreshTasks, selectTask, setTaskBusy, t],
  );

  const showArchivedToastWithUndo = useCallback(
    (taskInfo: { id: string; title: string }) => {
      toast.info(t("tasks.sidebar.toast.archived"), taskInfo.title, {
        timeout: 5500,
        action: {
          label: t("tasks.detail.closed.reopen"),
          onClick: () => {
            void reopenArchivedTaskAndSelect(taskInfo);
          },
        },
      });
    },
    [reopenArchivedTaskAndSelect, t],
  );

  const handleSidebarArchiveTask = useCallback(
    async (task: TaskDetail, force = false) => {
      setTaskContextMenu(null);
      setSidebarActionError(null);
      setTaskBusy(task.id, true);
      if (force) setSidebarForceArchiving(true);
      try {
        await vaelApi.closeTask(task.id, "completed", false, force);
        deleteComposerDraft(task.id);
        setPendingForceArchive(null);
        navigateAfterTaskRemoved(task.id);
        await refreshTasks();
        showArchivedToastWithUndo({ id: task.id, title: task.title });
      } catch (err) {
        if (!force && err instanceof ApiError && Array.isArray(err.details?.dirtyMounts)) {
          setPendingForceArchive({
            task,
            message: err.message,
          });
        } else {
          setSidebarActionError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        setTaskBusy(task.id, false);
        if (force) setSidebarForceArchiving(false);
      }
    },
    [navigateAfterTaskRemoved, refreshTasks, setTaskBusy, showArchivedToastWithUndo],
  );

  const handleSidebarReopenTask = useCallback(
    async (task: TaskDetail) => {
      setTaskContextMenu(null);
      setSidebarActionError(null);
      setTaskBusy(task.id, true);
      try {
        await vaelApi.reopenTask(task.id);
        await refreshTasks();
        toast.success(t("tasks.sidebar.toast.reopened"), task.title);
      } catch (err) {
        setSidebarActionError(err instanceof Error ? err.message : String(err));
      } finally {
        setTaskBusy(task.id, false);
      }
    },
    [refreshTasks, setTaskBusy, t],
  );

  const handleSidebarRenameTask = useCallback(
    async (task: TaskDetail, nextTitle: string) => {
      setRenamingTaskId(null);
      setSidebarActionError(null);
      setTaskBusy(task.id, true);
      try {
        await vaelApi.updateTask(task.id, { title: nextTitle });
        await refreshTasks();
        toast.success(t("tasks.sidebar.toast.renamed"), nextTitle);
      } catch (err) {
        setSidebarActionError(err instanceof Error ? err.message : String(err));
      } finally {
        setTaskBusy(task.id, false);
      }
    },
    [refreshTasks, setTaskBusy, t],
  );

  const handleSidebarCopyLink = useCallback(
    (task: TaskDetail) => {
      setTaskContextMenu(null);
      const url = `${window.location.origin}/?task=${encodeURIComponent(task.id)}`;
      void copyTextToClipboard(url).then((copied) => {
        if (copied) {
          toast.success(t("tasks.sidebar.toast.linkCopied"));
          return;
        }
        if (!navigator.clipboard?.writeText) {
          toast.error(
            t("tasks.sidebar.toast.clipboardUnavailableTitle"),
            t("tasks.sidebar.toast.clipboardUnavailableBody"),
          );
          return;
        }
        toast.error(t("tasks.sidebar.toast.copyLinkFailed"));
      });
    },
    [t],
  );

  const handleConfirmSidebarDelete = useCallback(async () => {
    if (!pendingSidebarDeleteTask || sidebarDeleting) return;
    const target = pendingSidebarDeleteTask;
    setSidebarDeleting(true);
    setSidebarDeleteError(null);
    try {
      await vaelApi.deleteTask(target.id, { deleteBranches: true, force: true });
      deleteComposerDraft(target.id);
      setPendingSidebarDeleteTask(null);
      navigateAfterTaskRemoved(target.id);
      await refreshTasks();
      toast.info(t("tasks.sidebar.toast.deleted"), target.title);
    } catch (err) {
      setSidebarDeleteError(err instanceof Error ? err.message : String(err));
    } finally {
      setSidebarDeleting(false);
    }
  }, [navigateAfterTaskRemoved, pendingSidebarDeleteTask, refreshTasks, sidebarDeleting, t]);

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
    const unsubLocaleStorage = subscribeLocaleStorage(syncLocalePreferenceFromExternal);
    const unsubBrowserLang = subscribeBrowserLanguageChange(syncSystemLocale);
    const unsubHostLocale = getHostBridge().subscribeLocale?.((pref) => {
      if (isLocalePreference(pref)) {
        syncLocalePreferenceFromExternal(pref);
      }
    });
    return () => {
      unsubSystem();
      unsubStorage();
      unsubPalette();
      unsubLocaleStorage();
      unsubBrowserLang();
      unsubHostLocale?.();
    };
  }, [
    syncSystemTheme,
    syncThemePreferenceFromStorage,
    syncPalettePreferenceFromStorage,
    syncLocalePreferenceFromExternal,
    syncSystemLocale,
  ]);

  useEffect(() => installViewportSync(), []);
  useEffect(() => installHostDocumentSync(), []);

  // Listen for host notification / deep-link navigation (Service Worker on web, native shell on desktop)
  useEffect(() => {
    return getHostBridge().subscribeNavigation((event) => {
      if (event.type === "open-task" && event.taskId) {
        if (useVaelStore.getState().tasks.some((t) => t.id === event.taskId && t.botOrigin)) {
          openBotInbox({ topicId: event.taskId, detail: true });
        } else selectTask(event.taskId);
        setMobileDrawerOpen(false);
        setInspectorOpen(false);
      }
    });
  }, [selectTask, openBotInbox]);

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
  const effectiveSidebarCollapsed = isCompactViewport ? !mobileDrawerOpen : desktopSidebarCollapsed;

  useEffect(() => {
    if (!isCompactViewport) {
      setMobileDrawerOpen(false);
    }
  }, [isCompactViewport]);

  // On compact viewports the side panel covers the timeline, so a jump into the timeline closes it.
  useEffect(() => {
    if (timelineFocusSeq !== null && isCompactViewport) setInspectorOpen(false);
  }, [timelineFocusSeq, isCompactViewport]);

  const toggleSidebar = useCallback(() => {
    if (isCompactViewport) {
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
  }, [isCompactViewport, desktopSidebarCollapsed, setUiPreferences]);

  const selectTaskAndCloseDrawer = useCallback(
    (taskId: string) => {
      cameFromTriageRef.current = false;
      setTriageOpen(false);
      selectTask(taskId);
      if (isCompactViewport) {
        setMobileDrawerOpen(false);
      }
    },
    [selectTask, isCompactViewport],
  );

  const openTaskWithAnchor = useCallback(
    (taskId: string, anchor: TaskAttentionAnchor | null, fromTriage = false) => {
      cameFromTriageRef.current = fromTriage;
      setTriageOpen(false);
      selectTask(taskId);
      if (anchor?.runId) {
        focusTimelineRun(taskId, anchor.runId);
      }
      if (isCompactViewport) {
        setMobileDrawerOpen(false);
      }
    },
    [selectTask, focusTimelineRun, isCompactViewport],
  );

  const openTriageView = useCallback(() => {
    setNav("tasks");
    setTriageOpen(true);
    if (isCompactViewport) {
      setMobileDrawerOpen(false);
    }
  }, [setNav, isCompactViewport]);

  const openSettingsAndCloseDrawer = useCallback(
    (tab: Parameters<typeof openSettings>[0], options?: Parameters<typeof openSettings>[1]) => {
      openSettings(tab, options);
      if (isCompactViewport) {
        setMobileDrawerOpen(false);
      }
    },
    [openSettings, isCompactViewport],
  );

  const handleNewTaskClick = useMemo(() => {
    return () => {
      if (isCompactViewport) {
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
  }, [openNewTaskDraft, scopeFilter, machineFilterId, repos, nodes, isCompactViewport]);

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
      } else if (e.key === "Escape" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const target = e.target as HTMLElement | null;
        const isEditable =
          target !== null &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.isContentEditable);
        const hasOpenOverlay = Boolean(
          document.querySelector(
            '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"]',
          ),
        );
        if (!isEditable && !hasOpenOverlay && useVaelStore.getState().nav !== "tasks") {
          e.preventDefault();
          useVaelStore.getState().setNav("tasks");
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);

    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [handleNewTaskClick, toggleSidebar]);

  const allNeedsAttentionTasks = useMemo(
    () => sortTasksByAttention(tasks.filter((t) => taskNeedsAttention(t))),
    [tasks],
  );
  const sidebarAlertKind = useMemo(() => getHighestAttentionKind(allTasks), [allTasks]);
  const sidebarAlertTone = sidebarAlertKind ? TASK_ATTENTION_META[sidebarAlertKind].tone : null;

  const hasSidebarAlert =
    allNeedsAttentionTasks.length > 0 || botPending > 0 || requests.length > 0;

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

  const needsAttentionTasks = useMemo(
    () => sortTasksByAttention(filteredTasks.filter((t) => taskNeedsAttention(t))),
    [filteredTasks],
  );
  const attentionHeaderColor = useMemo(() => {
    const highest = getHighestAttentionKind(needsAttentionTasks);
    return highest ? TASK_ATTENTION_META[highest].cssColorVar : "var(--status-decision)";
  }, [needsAttentionTasks]);
  const activeTasks = useMemo(
    () => filteredTasks.filter((t) => t.status === "active" && !taskNeedsAttention(t)),
    [filteredTasks],
  );
  const runningTasks = useMemo(() => activeTasks.filter((t) => isTaskWorking(t)), [activeTasks]);
  const idleTasks = useMemo(() => activeTasks.filter((t) => !isTaskWorking(t)), [activeTasks]);
  const failedTasks = useMemo(
    () => filteredTasks.filter((t) => t.status === "failed" && !taskNeedsAttention(t)),
    [filteredTasks],
  );
  const archivedTasks = useMemo(
    () => filteredTasks.filter((t) => t.status === "completed" || t.status === "killed"),
    [filteredTasks],
  );

  // Repository-grouped view sections (pinned attention + single-occurrence repo groups)
  const repoGroupedView = useMemo(() => {
    const attention = [...needsAttentionTasks];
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

    for (const task of restOpen) {
      const slugs = getTaskMountSlugs(task);
      if (slugs.length === 0) {
        addToBucket("general", t("tasks.sidebar.group.general"), "general", null, task);
      } else if (slugs.length === 1) {
        const onlySlug = slugs[0] ?? "repo";
        addToBucket(`repo:${onlySlug}`, onlySlug, "repo", onlySlug, task);
      } else {
        addToBucket("multi", t("tasks.sidebar.group.multiRepo"), "multi", null, task);
      }
    }

    const sortedBuckets = Array.from(buckets.values()).sort((a, b) => {
      if (a.kind === "general" && b.kind !== "general") return 1;
      if (b.kind === "general" && a.kind !== "general") return -1;
      return b.latestUpdatedAt - a.latestUpdatedAt;
    });

    return { attention, buckets: sortedBuckets };
  }, [needsAttentionTasks, activeTasks, failedTasks, t]);

  const machineGroupedView = useMemo(() => {
    const attention = [...needsAttentionTasks];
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
    for (const task of restOpen) {
      const nid = getTaskPrimaryNodeId(task);
      const node = nid ? nodeById.get(nid) : undefined;
      const key = node ? `node:${node.id}` : "unlinked";
      const existing = buckets.get(key);
      if (existing) {
        existing.tasks.push(task);
        if (task.updatedAt > existing.latestUpdatedAt) {
          existing.latestUpdatedAt = task.updatedAt;
        }
      } else {
        buckets.set(key, {
          key,
          label: node?.name ?? t("tasks.sidebar.group.unlinkedMachine"),
          nodeId: node?.id ?? null,
          beaconState: getMachineBeaconState(node),
          tasks: [task],
          latestUpdatedAt: task.updatedAt,
        });
      }
    }

    const sortedBuckets = Array.from(buckets.values()).sort((a, b) => {
      if (a.nodeId === null && b.nodeId !== null) return 1;
      if (b.nodeId === null && a.nodeId !== null) return -1;
      return b.latestUpdatedAt - a.latestUpdatedAt;
    });

    return { attention, buckets: sortedBuckets };
  }, [needsAttentionTasks, activeTasks, failedTasks, nodeById, t]);

  // Keep a live reference to the top-to-bottom open task order currently rendered in the sidebar
  // so archiving/deleting the active task smoothly advances to its visual neighbor.
  orderedVisibleOpenTaskIdsRef.current = useMemo(() => {
    if (effectiveGroupBy === "repo") {
      return [
        ...repoGroupedView.attention.map((item) => item.id),
        ...repoGroupedView.buckets.flatMap((bucket) => bucket.tasks.map((item) => item.id)),
      ];
    }
    if (effectiveGroupBy === "machine") {
      return [
        ...machineGroupedView.attention.map((item) => item.id),
        ...machineGroupedView.buckets.flatMap((bucket) => bucket.tasks.map((item) => item.id)),
      ];
    }
    return [
      ...needsAttentionTasks.map((item) => item.id),
      ...runningTasks.map((item) => item.id),
      ...idleTasks.map((item) => item.id),
      ...failedTasks.map((item) => item.id),
    ];
  }, [
    effectiveGroupBy,
    repoGroupedView,
    machineGroupedView,
    needsAttentionTasks,
    runningTasks,
    idleTasks,
    failedTasks,
  ]);

  const activeScopeChipLabel = useMemo(() => {
    if (scopeFilter.kind === "repoless") return t("tasks.sidebar.filter.repoless");
    if (scopeFilter.kind === "repo") return scopeFilter.slug;
    return null;
  }, [scopeFilter, t]);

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

  const isSettingsView = nav !== "tasks";
  const selectedTask =
    isSettingsView || draftMode ? null : (allTasks.find((t) => t.id === selectedTaskId) ?? null);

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
      ? (allTasks.find((t) => t.id === committedTaskId) ?? null)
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
    if (!selectedTask?.id || isOptimisticTaskId(selectedTask.id)) return;
    void loadTaskTerminals(selectedTask.id);
  }, [selectedTask?.id, loadTaskTerminals]);

  const visibleInspectorTabs = stageTask
    ? getVisibleInspectorTabs(inspectorTabs, stageTask.id)
    : [];
  const activeRightTab =
    visibleInspectorTabs.find((t) => t.id === activeInspectorTabId) ??
    visibleInspectorTabs[0] ??
    null;
  const effectiveTerminalDock = isCompactViewport ? "bottom" : uiPreferences.terminalDock;
  const terminalDockedRightOpen =
    effectiveTerminalDock === "right" && inspectorOpen && activeRightTab?.tool === "terminal";
  const terminalDockedBottomOpen = effectiveTerminalDock === "bottom" && bottomTerminalOpen;
  const isTerminalVisible = terminalDockedRightOpen || terminalDockedBottomOpen;

  function maybeAutoCollapseSidebarForInspector() {
    const compactDesktop = !isCompactViewport && viewport.width < DESKTOP_COMPACT_SIDEBAR_MAX_PX;
    if (compactDesktop && !userSidebarCollapsed) {
      setAutoCollapsedForInspector(true);
    }
  }

  function toggleInspector() {
    setInspectorOpen((prev) => {
      const next = !prev;
      if (next) {
        if (isCompactViewport) {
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
      if (isCompactViewport) closeInspector();
      setBottomTerminalOpen(true);
      return;
    }
    if (isCompactViewport) {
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
        if (next && isCompactViewport) {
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
    if (isCompactViewport) {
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

  function openTerminalInScope(cwdScope: string, title?: string, nodeId?: string) {
    if (!selectedTask) return;
    const estCols = isCompactViewport
      ? Math.max(24, Math.floor((viewport.width - 20) / 6.95))
      : 100;
    void createTaskTerminal(selectedTask.id, {
      cwdScope,
      title,
      nodeId,
      cols: estCols,
      rows: 24,
    }).catch(() => {});
    if (effectiveTerminalDock === "bottom") {
      if (isCompactViewport) closeInspector();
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

  const nextAttentionTask = useMemo(
    () => pickPriorityAttentionTask(allNeedsAttentionTasks, selectedTask?.id),
    [allNeedsAttentionTasks, selectedTask?.id],
  );
  const nextAttentionSummary = useMemo(
    () => (nextAttentionTask ? deriveTaskAttention(nextAttentionTask) : null),
    [nextAttentionTask],
  );
  const nextAttentionMeta = useMemo(() => {
    const primary = nextAttentionSummary?.primaryKind;
    return primary ? TASK_ATTENTION_META[primary] : null;
  }, [nextAttentionSummary]);
  const nextAttentionLabels = useMemo(() => {
    const primary = nextAttentionSummary?.primaryKind;
    return primary
      ? getLocalizedAttentionLabels(primary, t, nextAttentionSummary?.primaryReason?.count ?? 1)
      : null;
  }, [nextAttentionSummary, t]);
  const nextAttentionWhyNow = useMemo(
    () => formatLocalizedAttentionWhyNow(nextAttentionSummary?.primaryReason, tDynamic),
    [nextAttentionSummary, tDynamic],
  );
  const isTriageActive = triageOpen && !isSettingsView && !draftMode;
  const showAttentionBar =
    !isTriageActive &&
    allNeedsAttentionTasks.length > 0 &&
    (allNeedsAttentionTasks.length > 1 || selectedTask?.id !== nextAttentionTask?.id);

  useEffect(() => {
    if (isSettingsView || draftMode) {
      setTriageOpen(false);
    }
  }, [isSettingsView, draftMode]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable ||
          target.closest("[role='dialog']"))
      ) {
        return;
      }
      if (
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        e.key.toLowerCase() === "i" &&
        allNeedsAttentionTasks.length > 0
      ) {
        e.preventDefault();
        openTriageView();
        return;
      }
      if (
        e.key === "Escape" &&
        !isTriageActive &&
        !isSettingsView &&
        !draftMode &&
        cameFromTriageRef.current &&
        allNeedsAttentionTasks.length > 0
      ) {
        cameFromTriageRef.current = false;
        setTriageOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [allNeedsAttentionTasks.length, isTriageActive, isSettingsView, draftMode, openTriageView]);

  const effectiveArchiveOpen =
    archiveOpen || (normalizedSearch.length > 0 && archivedTasks.length > 0);
  const visibleArchivedTasks = archivedTasks.slice(0, archiveLimit);
  const remainingArchivedCount = Math.max(0, archivedTasks.length - visibleArchivedTasks.length);

  const inspectorShowing = Boolean(stageTask && inspectorOpen && !isCompactViewport);

  useEffect(() => {
    if (!inspectorShowing && autoCollapsedForInspector) {
      setAutoCollapsedForInspector(false);
    }
  }, [inspectorShowing, autoCollapsedForInspector]);

  const handleCloseMobileDrawer = useCallback(() => setMobileDrawerOpen(false), []);
  const handleSidebarWidthChange = useCallback(
    (nextWidth: number) => setUiPreferences({ sidebarWidth: nextWidth }),
    [setUiPreferences],
  );
  const handleInspectorWidthChange = useCallback(
    (nextWidth: number | null) => setUiPreferences({ inspectorWidth: nextWidth }),
    [setUiPreferences],
  );

  const bootSplashReady =
    bootstrapped || uiKitOpen || hubAuthStatus === "required" || hubAuthStatus === "mismatch";

  useLayoutEffect(() => {
    if (bootSplashReady) {
      dismissBootSplash();
      return;
    }
    const label =
      connection === "reconnecting"
        ? t("tasks.banners.boot.reconnecting")
        : connection === "connecting"
          ? t("tasks.banners.boot.connecting")
          : t("tasks.banners.boot.loadingWorkspace");
    updateBootSplashLabel(label);
  }, [bootSplashReady, connection, t]);

  if (uiKitOpen) {
    return (
      <Suspense fallback={null}>
        <UiKitShowcase
          onExit={() => {
            setUiKitOpen(false);
            if (typeof window !== "undefined") {
              const url = new URL(window.location.href);
              url.searchParams.delete("ui-kit");
              window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
            }
          }}
        />
      </Suspense>
    );
  }

  if (hubAuthStatus === "required" || hubAuthStatus === "mismatch") {
    return <HubAuthGate />;
  }

  const activeMenuTask = taskContextMenu
    ? (tasks.find((t) => t.id === taskContextMenu.taskId) ?? null)
    : null;
  const activeMenuDisplay = activeMenuTask
    ? deriveSidebarTaskDisplay(activeMenuTask, { t, tDynamic })
    : null;
  const activeMenuIsArchived =
    activeMenuTask !== null &&
    (activeMenuTask.status === "completed" || activeMenuTask.status === "killed");

  const renderSidebarTaskRow = (
    t: TaskDetail,
    opts: {
      hideRepoMeta?: boolean;
      showWorkingLabel?: boolean;
      showFailedLabel?: boolean;
      machineName?: string | null;
      focusAttentionAnchor?: boolean;
    } = {},
  ) => (
    <SidebarTaskRow
      key={t.id}
      task={t}
      unreadCompleted={unreadCompletedTaskIds.has(t.id)}
      hideRepoMeta={opts.hideRepoMeta}
      showWorkingLabel={opts.showWorkingLabel}
      showFailedLabel={opts.showFailedLabel}
      machineName={opts.machineName ?? null}
      nowMs={nowMs}
      liveNowMs={liveNowMs}
      busy={busyTaskIds.has(t.id)}
      renaming={renamingTaskId === t.id}
      menuOpen={taskContextMenu?.taskId === t.id}
      selected={!isSettingsView && !isTriageActive && selectedTask?.id === t.id}
      onSelect={() => {
        if (opts.focusAttentionAnchor) {
          const anchor = deriveTaskAttention(t).primaryReason?.anchor ?? null;
          openTaskWithAnchor(t.id, anchor, false);
        } else {
          selectTaskAndCloseDrawer(t.id);
        }
      }}
      onPrefetch={() => prefetchTask(t.id)}
      onCancelPrefetch={() => cancelPrefetch(t.id)}
      onArchive={() => void handleSidebarArchiveTask(t, false)}
      onReopen={() => void handleSidebarReopenTask(t)}
      onOpenMenu={({ x, y }) =>
        setTaskContextMenu((curr) => (curr && curr.taskId === t.id ? null : { taskId: t.id, x, y }))
      }
      onCommitRename={(nextTitle) => void handleSidebarRenameTask(t, nextTitle)}
      onCancelRename={() => setRenamingTaskId((curr) => (curr === t.id ? null : curr))}
    />
  );

  const renderAttentionSection = (
    attentionList: readonly TaskDetail[],
    resolveMachineName: (t: TaskDetail) => string | null,
  ) => {
    if (attentionList.length === 0) return null;
    const blockedRows: TaskDetail[] = [];
    const resultRows: TaskDetail[] = [];
    for (const t of attentionList) {
      if (deriveTaskAttention(t).tier === "blocked") {
        blockedRows.push(t);
      } else {
        resultRows.push(t);
      }
    }
    return (
      <div className={layout.groupSection}>
        <button
          type="button"
          className={layout.attentionGroupBtn}
          data-active={isTriageActive ? "true" : "false"}
          title={t("tasks.sidebar.attention.openTriageTitle")}
          onClick={openTriageView}
        >
          <span className={ui.row} style={{ gap: 7, flexWrap: "nowrap", minWidth: 0 }}>
            <span
              style={{
                width: 7,
                height: 7,
                borderRadius: "50%",
                background: attentionHeaderColor,
                flexShrink: 0,
              }}
            />
            <span>{t("tasks.sidebar.attention.heading")}</span>
          </span>
          <span className={layout.attentionGroupMeta}>
            <span className={layout.attentionGroupCue}>
              {isTriageActive
                ? t("tasks.sidebar.attention.viewing")
                : t("tasks.sidebar.attention.triage")}
            </span>
            <span className={layout.groupCount} data-alert="true">
              {attentionList.length}
            </span>
            <span className={layout.attentionGroupKbd} aria-hidden="true">
              I
            </span>
          </span>
        </button>
        {blockedRows.map((t) =>
          renderSidebarTaskRow(t, {
            machineName: resolveMachineName(t),
            focusAttentionAnchor: true,
          }),
        )}
        {blockedRows.length > 0 && resultRows.length > 0 && (
          <div className={layout.attentionSubsplit}>
            <span>{t("tasks.sidebar.attention.resultsReady")}</span>
            <span>{t("tasks.sidebar.attention.noBadge")}</span>
          </div>
        )}
        {resultRows.map((t) =>
          renderSidebarTaskRow(t, {
            machineName: resolveMachineName(t),
            focusAttentionAnchor: true,
          }),
        )}
      </div>
    );
  };

  const sidebarContent = (
    <>
      <div className={layout.brandRow} data-titlebar-drag="true">
        <div className={layout.brand}>
          <VaelBrandMark size={20} className={layout.brandMark} />
          <span className={layout.brandName}>{BRAND.name}</span>
        </div>
        <div className={layout.brandActions}>
          <Tooltip content={t("tasks.sidebar.commandPalette")} shortcut="⌘K">
            <button
              type="button"
              className={layout.commandKeyBtn}
              aria-label={t("tasks.sidebar.openCommandPalette")}
              onClick={() => setPaletteOpen(true)}
            >
              ⌘K
            </button>
          </Tooltip>
          <Tooltip content={t("tasks.sidebar.hideSidebar")} shortcut="⌘B">
            <button
              type="button"
              className={layout.sidebarToggleBtn}
              aria-label={t("tasks.sidebar.hideSidebar")}
              onClick={toggleSidebar}
            >
              <PanelLeftClose size={14} />
            </button>
          </Tooltip>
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
                ? `${t("tasks.sidebar.newTaskInRepoOnMachine", { repo: scopeFilter.slug, machine: activeMachineNode.name })} (⌘N)`
                : scopeFilter.kind === "repo"
                  ? `${t("tasks.sidebar.newTaskInRepo", { repo: scopeFilter.slug })} (⌘N)`
                  : activeMachineNode
                    ? `${t("tasks.sidebar.newTaskOnMachine", { machine: activeMachineNode.name })} (⌘N)`
                    : `${t("tasks.sidebar.newTask")} (⌘N)`
            }
            onClick={handleNewTaskClick}
          >
            <span className={layout.newTaskLabel}>
              <SquarePen size={13.5} className={layout.newTaskIcon} />
              <span>{t("tasks.sidebar.newTask")}</span>
            </span>
            <span className={layout.newTaskShortcut}>⌘N</span>
          </button>

          <Tooltip content={t("tasks.sidebar.addRepo")}>
            <button
              type="button"
              className={layout.addRepoIconBtn}
              aria-label={t("tasks.sidebar.addRepo")}
              onClick={() => setAddRepoOpen(true)}
            >
              <FolderPlus size={14.5} />
            </button>
          </Tooltip>
        </div>

        <div className={layout.railSearchWell}>
          <Search size={12.5} className={layout.railSearchIcon} />
          <input
            type="text"
            className={layout.railSearchInput}
            placeholder={t("tasks.sidebar.filterPlaceholder")}
            aria-label={t("tasks.sidebar.filterPlaceholder")}
            value={taskSearch}
            onChange={(e) => setTaskSearch(e.target.value)}
          />
          {taskSearch && (
            <button
              type="button"
              className={layout.railSearchClear}
              aria-label={t("tasks.sidebar.clearSearch")}
              onClick={() => setTaskSearch("")}
            >
              <X size={11} />
            </button>
          )}

          <AdaptiveOverlay.Root open={filterPopoverOpen} onOpenChange={setFilterPopoverOpen}>
            <AdaptiveOverlay.Trigger
              className={layout.railFilterBtn}
              data-active={
                scopeFilter.kind !== "all" || machineFilterId !== null || filterPopoverOpen
                  ? "true"
                  : "false"
              }
              title={t("tasks.sidebar.filterAndGroup")}
              aria-label={t("tasks.sidebar.filterAndGroup")}
            >
              <ListFilter size={12.5} />
              {(scopeFilter.kind !== "all" || machineFilterId !== null) && (
                <span className={layout.railFilterDot} />
              )}
            </AdaptiveOverlay.Trigger>
            <AdaptiveOverlay.Content
              title={t("tasks.sidebar.filterAndGroup")}
              side="bottom"
              align="end"
              sideOffset={6}
              className={layout.filterPopup}
            >
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <span className={layout.filterSectionLabel}>
                  {t("tasks.sidebar.groupBy.label")}
                </span>
                <div className={layout.segmentedGroup} data-cols={hasMultipleMachines ? "3" : "2"}>
                  <button
                    type="button"
                    className={layout.segmentedBtn}
                    data-active={effectiveGroupBy === "status" ? "true" : "false"}
                    onClick={() => setUiPreferences({ sidebarGroupBy: "status" })}
                  >
                    {t("tasks.sidebar.groupBy.status")}
                  </button>
                  <button
                    type="button"
                    className={layout.segmentedBtn}
                    data-active={effectiveGroupBy === "repo" ? "true" : "false"}
                    onClick={() => setUiPreferences({ sidebarGroupBy: "repo" })}
                  >
                    {hasMultipleMachines
                      ? t("tasks.sidebar.groupBy.repoShort")
                      : t("tasks.sidebar.groupBy.repo")}
                  </button>
                  {hasMultipleMachines && (
                    <button
                      type="button"
                      className={layout.segmentedBtn}
                      data-active={effectiveGroupBy === "machine" ? "true" : "false"}
                      onClick={() => setUiPreferences({ sidebarGroupBy: "machine" })}
                    >
                      {t("tasks.sidebar.groupBy.machine")}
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
                  <span className={layout.filterSectionLabel}>
                    {t("tasks.sidebar.machineLabel")}
                  </span>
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
                        <span>{t("tasks.sidebar.allMachines")}</span>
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
                <span className={layout.filterSectionLabel}>
                  {t("tasks.sidebar.filter.workspace")}
                </span>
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
                      <span>{t("tasks.sidebar.filter.allWorkspaces")}</span>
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
                      <span>{t("tasks.sidebar.filter.repoless")}</span>
                    </span>
                    <span className={ui.countPill}>{repolessOpenCount}</span>
                  </button>

                  {repos.length > 0 && (
                    <>
                      <span className={layout.filterSectionLabel} style={{ marginTop: 6 }}>
                        {t("tasks.sidebar.filter.repositories")}
                      </span>
                      {repos.map((r) => {
                        const active = scopeFilter.kind === "repo" && scopeFilter.slug === r.slug;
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
                            <span className={ui.countPill}>{repoTaskCounts.get(r.slug) ?? 0}</span>
                          </button>
                        );
                      })}
                    </>
                  )}
                </div>
              </div>
            </AdaptiveOverlay.Content>
          </AdaptiveOverlay.Root>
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
                  aria-label={t("tasks.sidebar.filter.clearMachineAria", {
                    machine: activeMachineNode.name,
                  })}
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
                  aria-label={t("tasks.sidebar.filter.clearScopeAria")}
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
                ? t("tasks.sidebar.filter.noTasksOnMachine", { machine: activeMachineNode.name })
                : t("tasks.sidebar.filter.noMatchingTasks")}
            </span>
            <div className={ui.row} style={{ gap: 6, justifyContent: "center" }}>
              {activeMachineNode && (
                <button
                  type="button"
                  className={ui.btn}
                  style={{ padding: "4px 8px", fontSize: 11.5 }}
                  onClick={handleNewTaskClick}
                >
                  {t("tasks.sidebar.newTaskOnMachine", { machine: activeMachineNode.name })}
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
                {t("tasks.sidebar.filter.clearFilters")}
              </button>
            </div>
          </div>
        ) : effectiveGroupBy === "machine" ? (
          <>
            {renderAttentionSection(machineGroupedView.attention, (t) => {
              const nid = getTaskPrimaryNodeId(t);
              const mName = nid ? (nodeById.get(nid)?.name ?? null) : null;
              return hasMultipleMachines ? mName : null;
            })}

            {machineGroupedView.buckets.length === 0 &&
            machineGroupedView.attention.length === 0 ? (
              <div className={layout.emptyGroupNote}>{t("tasks.sidebar.noActiveTasks")}</div>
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
                          title={t("tasks.sidebar.newTaskOnMachine", { machine: bucket.label })}
                          aria-label={t("tasks.sidebar.newTaskOnMachine", {
                            machine: bucket.label,
                          })}
                          onClick={() => {
                            if (isCompactViewport) setMobileDrawerOpen(false);
                            openNewTaskDraft({
                              nodeId: bucket.nodeId,
                              repos: scopeFilter.kind === "repo" ? [scopeFilter.slug] : undefined,
                            });
                          }}
                        >
                          <SquarePen size={11} />
                        </button>
                      )}
                    </div>

                    {!collapsed && bucket.tasks.map((t) => renderSidebarTaskRow(t))}
                  </div>
                );
              })
            )}
          </>
        ) : effectiveGroupBy === "repo" ? (
          <>
            {renderAttentionSection(repoGroupedView.attention, getRowMachineName)}

            {repoGroupedView.buckets.length === 0 && repoGroupedView.attention.length === 0 ? (
              <div className={layout.emptyGroupNote}>{t("tasks.sidebar.noActiveTasks")}</div>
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
                          title={t("tasks.sidebar.newTaskInRepo", { repo: bucket.repoSlug })}
                          aria-label={t("tasks.sidebar.newTaskInRepo", { repo: bucket.repoSlug })}
                          onClick={() => {
                            if (bucket.repoSlug) {
                              if (isCompactViewport) setMobileDrawerOpen(false);
                              openNewTaskDraft({
                                repos: [bucket.repoSlug],
                                nodeId:
                                  machineFilterId ??
                                  resolvePreferredNodeIdForRepos([bucket.repoSlug], repos, nodes) ??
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
                      bucket.tasks.map((t) =>
                        renderSidebarTaskRow(t, {
                          hideRepoMeta: bucket.kind === "repo",
                          machineName: getRowMachineName(t),
                        }),
                      )}
                  </div>
                );
              })
            )}
          </>
        ) : (
          <>
            {renderAttentionSection(needsAttentionTasks, getRowMachineName)}

            {runningTasks.length > 0 && (
              <div className={layout.groupSection}>
                <div className={layout.groupHeader}>
                  <span>{t("tasks.sidebar.running")}</span>
                  <span className={layout.groupCount}>{runningTasks.length}</span>
                </div>
                {runningTasks.map((task) =>
                  renderSidebarTaskRow(task, {
                    showWorkingLabel: false,
                    machineName: getRowMachineName(task),
                  }),
                )}
              </div>
            )}

            {(idleTasks.length > 0 ||
              (runningTasks.length === 0 &&
                needsAttentionTasks.length === 0 &&
                failedTasks.length === 0)) && (
              <div className={layout.groupSection}>
                <div className={layout.groupHeader}>
                  <span>{t("tasks.sidebar.idle")}</span>
                  <span className={layout.groupCount}>{idleTasks.length}</span>
                </div>
                {idleTasks.length === 0 ? (
                  <div className={layout.emptyGroupNote}>{t("tasks.sidebar.noOpenTasks")}</div>
                ) : (
                  idleTasks.map((task) =>
                    renderSidebarTaskRow(task, {
                      showWorkingLabel: false,
                      machineName: getRowMachineName(task),
                    }),
                  )
                )}
              </div>
            )}

            {failedTasks.length > 0 && (
              <div className={layout.groupSection}>
                <div className={layout.groupHeader}>
                  <span style={{ color: "var(--status-failed)" }}>{t("tasks.sidebar.failed")}</span>
                  <span className={layout.groupCount}>{failedTasks.length}</span>
                </div>
                {failedTasks.map((task) =>
                  renderSidebarTaskRow(task, {
                    showWorkingLabel: false,
                    showFailedLabel: false,
                    machineName: getRowMachineName(task),
                  }),
                )}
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
                <span>{t("tasks.sidebar.archive")}</span>
              </span>
              <span className={layout.groupCount}>{archivedTasks.length}</span>
            </button>
            {effectiveArchiveOpen && (
              <>
                {visibleArchivedTasks.map((task) =>
                  renderSidebarTaskRow(task, {
                    showWorkingLabel: false,
                    machineName: getRowMachineName(task),
                  }),
                )}
                {remainingArchivedCount > 0 && (
                  <button
                    type="button"
                    className={layout.showMoreBtn}
                    onClick={() => setArchiveLimit((prev) => prev + ARCHIVE_PAGE_SIZE)}
                  >
                    {t("tasks.sidebar.showMoreRemaining", { count: remainingArchivedCount })}
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </div>

      {(hasBotConnections || botChats.length > 0) && (
        <button
          type="button"
          className={layout.botLink}
          aria-current={inInbox ? "page" : undefined}
          onClick={() => {
            openBotInbox(botShortcut(botChats));
            setMobileDrawerOpen(false);
          }}
        >
          <MessagesSquare size={16} />
          {t("fleet.bots.conversations")}
          {botPending > 0 && (
            <span title={t("fleet.bots.pending", { count: botPending })}>{botPending}</span>
          )}
        </button>
      )}

      {requests.length > 0 && (
        <button
          type="button"
          className={`${layout.botLink} ${layout.reviewLink}`}
          onClick={() => {
            openSettings("bots", {
              botReviewTarget: requests.length === 1 ? requests[0] : "all",
            });
            setMobileDrawerOpen(false);
          }}
        >
          <Link2 size={16} />
          {t("fleet.bots.requests")}
          <span>{requests.length}</span>
        </button>
      )}

      {/* Proactive PWA Install Card (Desktop Rail & Mobile Drawer) */}
      <PwaInstallSidebarCard
        isNarrowViewport={isCompactViewport}
        onOpenGuide={(target) => {
          setMobileDrawerOpen(false);
          setPwaGuideTarget(target);
        }}
      />

      {/* Grounded Utility Footer: Machine Status Left + Settings & Theme Right */}
      <div className={layout.railFooter}>
        <button
          type="button"
          className={layout.meshPill}
          title={t("tasks.sidebar.connectedMachines")}
          onClick={() => openSettingsAndCloseDrawer("nodes")}
        >
          <span className={layout.connDot} data-state={connection} />
          <span className={layout.meshPillLabel}>
            {bootstrapped
              ? t("tasks.sidebar.onlineCount", { count: onlineNodeCount })
              : t("tasks.sidebar.connecting")}
          </span>
        </button>

        <div className={layout.footerActions}>
          <button
            type="button"
            className={layout.footerBtn}
            data-active={isSettingsView && !inInbox}
            title={
              systemUpdate?.updateAvailable && systemUpdate.latestVersion
                ? t("tasks.sidebar.settingsUpdateAvailable", {
                    version: systemUpdate.latestVersion,
                  })
                : t("tasks.sidebar.settings")
            }
            aria-label={t("tasks.sidebar.settings")}
            onClick={() =>
              openSettingsAndCloseDrawer(systemUpdate?.updateAvailable ? "system" : "providers")
            }
          >
            <Settings size={13.5} />
            <span className={layout.footerSettingsLabel}>{t("tasks.sidebar.settings")}</span>
            {bootstrapped && (configuredProviderCount === 0 || systemUpdate?.updateAvailable) && (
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
    </>
  );

  const bannerMotion = {
    initial: { opacity: 0, y: -6, scale: 0.985 },
    animate: { opacity: 1, y: 0, scale: 1 },
    exit: { opacity: 0, y: -6, scale: 0.985 },
    transition: VAEL_SPRING_SNAPPY,
  } as const;

  const bannersContent = (
    <>
      <AnimatePresence initial={false}>
        {(errorBanner || sidebarActionError) && (
          <m.div key="banner-error" className={layout.errorBanner} role="alert" {...bannerMotion}>
            <span className={layout.bannerLead}>
              <span
                className={layout.attentionDot}
                style={{ background: "var(--status-failed)" }}
                aria-hidden="true"
              />
              <span className={layout.bannerCopy}>{errorBanner ?? sidebarActionError}</span>
            </span>
            <span className={layout.bannerActions}>
              <button
                type="button"
                className={ui.btn}
                style={{ padding: "4px 9px", fontSize: 12 }}
                onClick={() => {
                  clearError();
                  setSidebarActionError(null);
                }}
              >
                {t("common.actions.dismiss")}
              </button>
            </span>
          </m.div>
        )}

        {proxyAuthRequired && (
          <m.div
            key="banner-proxy-auth"
            className={layout.attentionBar}
            aria-live="polite"
            {...bannerMotion}
          >
            <span className={layout.bannerLead}>
              <span
                className={layout.attentionDot}
                style={{ background: "var(--status-decision)" }}
                aria-hidden="true"
              />
              <span className={layout.bannerCopy}>
                <strong>{t("tasks.banners.proxyAuth.title")}</strong>
                <span style={{ color: "var(--text-secondary)" }}>
                  {t("tasks.banners.proxyAuth.body")}
                </span>
              </span>
            </span>
            <span className={layout.bannerActions}>
              <button
                type="button"
                className={`${ui.btn} ${ui.btnPrimary}`}
                style={{ padding: "4px 10px", fontSize: 12 }}
                disabled={reauthenticatingProxy}
                onClick={() => void reauthenticateProxySession()}
              >
                {reauthenticatingProxy
                  ? t("tasks.banners.proxyAuth.signingIn")
                  : t("tasks.banners.proxyAuth.signIn")}
              </button>
            </span>
          </m.div>
        )}

        {hubMigrated && (
          <m.div
            key="banner-hub-migrated"
            className={layout.attentionBar}
            aria-live="polite"
            {...bannerMotion}
          >
            <span className={layout.bannerLead}>
              <span
                className={layout.attentionDot}
                style={{ background: "var(--status-decision)" }}
                aria-hidden="true"
              />
              <span className={layout.bannerCopy}>
                <strong>{t("tasks.banners.hubMigrated.title")}</strong>
                <span style={{ color: "var(--text-secondary)" }}>
                  {rich(
                    "tasks.banners.hubMigrated.body",
                    { url: hubMigrated.migratedToUrl },
                    { mono: (children) => <span className="mono">{children}</span> },
                  )}
                </span>
              </span>
            </span>
            <span className={layout.bannerActions}>
              <button
                type="button"
                className={ui.btn}
                style={{ padding: "4px 9px", fontSize: 12 }}
                onClick={() => openSettingsAndCloseDrawer("backup")}
              >
                {t("tasks.banners.hubMigrated.manage")}
              </button>
              <a
                href={hubMigrated.migratedToUrl}
                className={`${ui.btn} ${ui.btnPrimary}`}
                style={{ padding: "4px 10px", fontSize: 12, textDecoration: "none" }}
              >
                <ExternalLink size={12} /> {t("tasks.banners.hubMigrated.openNewHub")}
              </a>
            </span>
          </m.div>
        )}

        {staleWebUi && (
          <m.div
            key="banner-stale-ui"
            className={layout.attentionBar}
            data-reload-state={reloadUiState}
            aria-live="polite"
            {...bannerMotion}
          >
            <span className={layout.bannerLead}>
              <span className={layout.attentionDot} aria-hidden="true" />
              <span className={layout.bannerCopy}>
                <strong>
                  {reloadUiState === "reloading"
                    ? serverVersion
                      ? t("tasks.banners.staleUi.titleReloadingVersion", {
                          version: serverVersion,
                        })
                      : t("tasks.banners.staleUi.titleReloadingGeneric")
                    : reloadUiState === "stalled"
                      ? t("tasks.banners.staleUi.titleStalled")
                      : serverVersion
                        ? t("tasks.banners.staleUi.titleUpdatedVersion", {
                            version: serverVersion,
                          })
                        : t("tasks.banners.staleUi.titleUpdatedGeneric")}
                </strong>
                <span style={{ color: "var(--text-secondary)" }}>
                  {reloadUiState === "reloading"
                    ? t("tasks.banners.staleUi.bodyReloading")
                    : reloadUiState === "stalled"
                      ? t("tasks.banners.staleUi.bodyStalled")
                      : t("tasks.banners.staleUi.bodyDefault")}
                </span>
              </span>
            </span>
            <span className={layout.bannerActions}>
              <button
                type="button"
                className={`${ui.btn} ${ui.btnPrimary}`}
                style={{ padding: "4px 10px", fontSize: 12 }}
                disabled={reloadUiState === "reloading"}
                onClick={handleReloadWebUi}
              >
                <RefreshCw
                  size={12}
                  className={reloadUiState === "reloading" ? layout.spinIcon : undefined}
                />
                {reloadUiState === "reloading"
                  ? t("tasks.banners.staleUi.reloading")
                  : reloadUiState === "stalled"
                    ? t("common.actions.retry")
                    : t("common.actions.reload")}
              </button>
            </span>
            <div className={layout.reloadProgressTrack} aria-hidden="true">
              <div className={layout.reloadProgressBar} />
            </div>
          </m.div>
        )}

        {showAttentionBar && nextAttentionTask && nextAttentionMeta && nextAttentionLabels && (
          <m.div
            key="banner-task-attention"
            className={layout.attentionBar}
            aria-live="polite"
            {...bannerMotion}
          >
            <span className={layout.bannerLead}>
              <span
                className={layout.attentionDot}
                style={{ background: nextAttentionMeta.cssColorVar }}
                aria-hidden="true"
              />
              <span className={layout.bannerCopy}>
                <strong>{nextAttentionLabels.shortLabel}</strong>
                <span>{nextAttentionTask.title}</span>
                {nextAttentionWhyNow && (
                  <span style={{ color: "var(--text-secondary)" }}>— {nextAttentionWhyNow}</span>
                )}
              </span>
            </span>
            <span className={layout.bannerActions}>
              {allNeedsAttentionTasks.length > 1 && (
                <button
                  type="button"
                  className={ui.btn}
                  style={{ padding: "4px 9px", fontSize: 12 }}
                  onClick={openTriageView}
                >
                  {t("tasks.banners.attention.allCount", {
                    count: allNeedsAttentionTasks.length,
                  })}
                </button>
              )}
              <button
                type="button"
                className={`${ui.btn} ${ui.btnPrimary}`}
                style={{ padding: "4px 10px", fontSize: 12 }}
                onClick={() =>
                  openTaskWithAnchor(
                    nextAttentionTask.id,
                    nextAttentionSummary?.primaryReason?.anchor ?? null,
                    false,
                  )
                }
              >
                {nextAttentionLabels.reviewActionLabel}
              </button>
            </span>
          </m.div>
        )}
      </AnimatePresence>

      {isCompactViewport && !isSettingsView && (
        <PwaInstallMobileBanner onOpenGuide={(target) => setPwaGuideTarget(target)} />
      )}
    </>
  );

  const fullPageContent = isSettingsView ? (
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
        hasSidebarAlert={hasSidebarAlert}
        sidebarAlertTone={sidebarAlertTone}
        onToggleSidebar={toggleSidebar}
      />
    </Suspense>
  ) : undefined;

  const stageContent = isTriageActive ? (
    <AttentionTriageView
      tasks={allNeedsAttentionTasks}
      getMachineName={getRowMachineName}
      sidebarCollapsed={effectiveSidebarCollapsed}
      hasSidebarAlert={hasSidebarAlert}
      sidebarAlertTone={sidebarAlertTone}
      onToggleSidebar={toggleSidebar}
      onOpenTask={(taskId, anchor) => openTaskWithAnchor(taskId, anchor, true)}
      onRefreshTasks={refreshTasks}
    />
  ) : stageTask ? (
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
      {stageTask.botOrigin && (
        <button
          type="button"
          className={layout.backToBot}
          onClick={() =>
            openBotInbox({
              ...(botInbox?.topicId === stageTask.id ? botInbox : {}),
              topicId: stageTask.id,
              detail: true,
            })
          }
        >
          <ArrowLeft size={14} /> {t("fleet.bots.conversations")}
          <span>
            {stageTask.botOrigin.botLabel} /{" "}
            {stageTask.botOrigin.chatName || t("fleet.bots.historicalChat")}
          </span>
        </button>
      )}
      <TaskDetailView
        key={stageTask.id}
        task={stageTask}
        sidebarCollapsed={effectiveSidebarCollapsed}
        hasSidebarAlert={hasSidebarAlert}
        sidebarAlertTone={sidebarAlertTone}
        onToggleSidebar={toggleSidebar}
        inspectorOpen={inspectorOpen}
        onToggleInspector={toggleInspector}
        terminalOpen={isTerminalVisible}
        onToggleTerminal={toggleTerminal}
        onOpenInspectorTool={openInspectorTool}
        onOpenPreview={openPreviewInInspector}
        onTaskClosed={(closedInfo) => {
          navigateAfterTaskRemoved(closedInfo.taskId);
          if (closedInfo.action === "archived") {
            showArchivedToastWithUndo({ id: closedInfo.taskId, title: closedInfo.title });
          }
        }}
        mountOpen={mountOpen}
        setMountOpen={setMountOpen}
      />
    </div>
  ) : !bootstrapped ? (
    <div className={layout.stageSkeleton} aria-hidden="true" />
  ) : (
    <DraftTaskView
      sidebarCollapsed={effectiveSidebarCollapsed}
      hasSidebarAlert={hasSidebarAlert}
      sidebarAlertTone={sidebarAlertTone}
      onToggleSidebar={toggleSidebar}
    />
  );

  const bottomTerminalContent =
    stageTask && terminalDockedBottomOpen ? (
      <Suspense fallback={null}>
        <TaskTerminalWorkbench
          task={stageTask}
          dock="bottom"
          allowDockToggle={!isCompactViewport}
          onToggleDock={toggleTerminalDock}
          onCloseBottomDock={() => setBottomTerminalOpen(false)}
          onResizeBottomHeight={(nextH) => setUiPreferences({ terminalBottomHeight: nextH })}
        />
      </Suspense>
    ) : undefined;

  const inspectorContent =
    stageTask && inspectorOpen ? (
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
    ) : undefined;

  const overlaysContent = (
    <>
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
              selectedTask && !isCompactViewport ? toggleTerminalDock : undefined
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

      {pwaGuideTarget && (
        <PwaInstallGuideDialog
          open={pwaGuideTarget !== null}
          target={pwaGuideTarget}
          onOpenChange={(open) => {
            if (!open) setPwaGuideTarget(null);
          }}
        />
      )}

      <FloatingActionMenu
        open={taskContextMenu !== null && activeMenuTask !== null}
        onOpenChange={(open) => {
          if (!open) setTaskContextMenu(null);
        }}
        anchorPoint={taskContextMenu ? { x: taskContextMenu.x, y: taskContextMenu.y } : null}
        ariaLabel={
          activeMenuTask
            ? t("tasks.sidebar.actions.forTaskAria", { title: activeMenuTask.title })
            : t("tasks.sidebar.actions.menuAria")
        }
        items={
          activeMenuTask
            ? ([
                {
                  id: "rename",
                  label: t("tasks.sidebar.actions.rename"),
                  icon: <Pencil size={13} />,
                  onSelect: () => {
                    setTaskContextMenu(null);
                    setRenamingTaskId(activeMenuTask.id);
                  },
                },
                {
                  id: "copy-link",
                  label: t("tasks.sidebar.actions.copyLink"),
                  icon: <Link2 size={13} />,
                  onSelect: () => handleSidebarCopyLink(activeMenuTask),
                },
                ...(activeMenuDisplay?.tone === "active"
                  ? [
                      {
                        id: "stop",
                        label: t("tasks.sidebar.actions.stopActiveRun"),
                        icon: <Square size={11} fill="currentColor" />,
                        disabled: busyTaskIds.has(activeMenuTask.id),
                        onSelect: () => void handleSidebarStopTask(activeMenuTask),
                      } satisfies ActionMenuItem,
                    ]
                  : []),
                activeMenuIsArchived
                  ? {
                      id: "reopen",
                      label: t("tasks.sidebar.actions.reopenTask"),
                      icon: <RotateCcw size={13} />,
                      disabled: busyTaskIds.has(activeMenuTask.id),
                      onSelect: () => void handleSidebarReopenTask(activeMenuTask),
                    }
                  : {
                      id: "archive",
                      label: t("tasks.sidebar.actions.archiveTask"),
                      icon: <Archive size={13} />,
                      disabled: busyTaskIds.has(activeMenuTask.id),
                      onSelect: () => void handleSidebarArchiveTask(activeMenuTask, false),
                    },
                { type: "separator", id: "danger-sep" },
                {
                  id: "delete",
                  label: t("tasks.sidebar.actions.deleteTask"),
                  icon: <Trash2 size={13} />,
                  tone: "danger",
                  disabled: busyTaskIds.has(activeMenuTask.id),
                  onSelect: () => {
                    setTaskContextMenu(null);
                    setSidebarDeleteError(null);
                    setPendingSidebarDeleteTask(activeMenuTask);
                  },
                },
              ] satisfies ActionMenuItem[])
            : []
        }
      />

      <AlertDialog
        open={pendingForceArchive !== null}
        onOpenChange={(open) => {
          if (!open) setPendingForceArchive(null);
        }}
        title={t("tasks.sidebar.forceArchive.title")}
        description={pendingForceArchive?.message}
        tone="danger"
        confirmLabel={t("tasks.sidebar.forceArchive.confirmLabel")}
        busy={sidebarForceArchiving}
        busyLabel={t("tasks.sidebar.forceArchive.busyLabel")}
        onConfirm={() => {
          if (pendingForceArchive) {
            void handleSidebarArchiveTask(pendingForceArchive.task, true);
          }
        }}
        extraActions={
          pendingForceArchive ? (
            <Button
              variant="default"
              disabled={sidebarForceArchiving}
              onClick={() => {
                const targetId = pendingForceArchive.task.id;
                setPendingForceArchive(null);
                selectTaskAndCloseDrawer(targetId);
              }}
            >
              {t("tasks.sidebar.forceArchive.openTask")}
            </Button>
          ) : null
        }
      />

      <AlertDialog
        open={pendingSidebarDeleteTask !== null}
        onOpenChange={(open) => {
          if (!open) {
            setPendingSidebarDeleteTask(null);
            setSidebarDeleteError(null);
          }
        }}
        title={t("tasks.sidebar.deleteDialog.title")}
        description={
          pendingSidebarDeleteTask
            ? rich(
                "tasks.sidebar.deleteDialog.description",
                { title: pendingSidebarDeleteTask.title },
                { strong: (children) => <strong>{children}</strong> },
              )
            : null
        }
        error={sidebarDeleteError}
        tone="danger"
        confirmLabel={t("tasks.sidebar.deleteDialog.confirmLabel")}
        busy={sidebarDeleting}
        busyLabel={t("tasks.sidebar.deleteDialog.busyLabel")}
        onConfirm={() => void handleConfirmSidebarDelete()}
      />
    </>
  );

  const activeSidebarContent = isSettingsView ? (
    <SettingsSidebar
      attentionCount={allNeedsAttentionTasks.length}
      attentionTone={sidebarAlertTone}
      onBackToTasks={() => {
        setNav("tasks");
        if (isCompactViewport) {
          setMobileDrawerOpen(false);
        }
      }}
      onCollapseSidebar={!isCompactViewport ? toggleSidebar : undefined}
      onSelectTab={(tab, settingId) =>
        openSettingsAndCloseDrawer(tab, settingId ? { settingId } : undefined)
      }
    />
  ) : (
    sidebarContent
  );

  return (
    <WorkspaceShell
      sidebar={activeSidebarContent}
      desktopSidebarCollapsed={desktopSidebarCollapsed}
      mobileDrawerOpen={mobileDrawerOpen}
      onCloseMobileDrawer={handleCloseMobileDrawer}
      sidebarWidth={uiPreferences.sidebarWidth}
      onSidebarWidthChange={handleSidebarWidthChange}
      inspectorWidth={uiPreferences.inspectorWidth}
      onInspectorWidthChange={handleInspectorWidthChange}
      banners={bannersContent}
      fullPage={fullPageContent}
      stage={stageContent}
      bottomTerminal={bottomTerminalContent}
      terminalBottomHeight={uiPreferences.terminalBottomHeight}
      inspector={inspectorContent}
      overlays={overlaysContent}
    />
  );
}
