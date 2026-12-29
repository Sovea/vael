import { Dialog } from "@base-ui/react/dialog";
import { useT } from "@vael/i18n/react";
import {
  type AgentCatalogEntry,
  type AttachmentRecord,
  buildTranscriptFromEvents,
  type CounselAnswerRecord,
  type CounselRecord,
  type DecisionRecord,
  getTranscriptBlocks,
  isSideRunTrigger,
  type MountMode,
  type PendingPermissionRequest,
  type PermissionMode,
  type QueuedMessageRecord,
  type ReopenTaskSkippedMount,
  type ReviewRecord,
  type RunRecord,
  type RunRewindPreview,
  type TaskAttentionTone,
  type TaskDetail,
  type TaskRewindRecord,
  type UndoRewindPreview,
  type VaelEvent,
} from "@vael/shared";
import {
  AlertCircle,
  Archive,
  ArchiveX,
  ArrowDown,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  FolderGit2,
  FolderOpen,
  GitBranch,
  GitFork,
  History,
  Info,
  Link2,
  MoreHorizontal,
  PanelLeft,
  PanelRight,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { AnimatePresence } from "motion/react";
import * as m from "motion/react-m";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ApiError, vaelApi } from "../api/client.js";
import { deleteComposerDraft } from "../lib/composer-drafts.js";
import { counselNeedsDecision, counselTargetRunId } from "../lib/counsel.js";
import {
  dismissVirtualKeyboard,
  isCoarsePointerDevice,
  isVirtualKeyboardOpen,
  skipTouchInitialFocus,
} from "../lib/input-device.js";
import { deriveRunLiveState, fileBasename, isUserStoppedRun } from "../lib/live-activity.js";
import {
  classifyRepoForMachine,
  getMachineBeaconState,
  getMachineTopologyLabel,
  getTaskPrimaryNodeId,
  groupReposForMachine,
  nodeHasCapability,
} from "../lib/machines.js";
import { describeDirectDisabledReason, resolveRepoMountPolicy } from "../lib/mount-policy.js";
import type { PromptReferenceCatalog } from "../lib/prompt-tokens.js";
import { resolveEffectiveDefaultBaseRef, useRepoRefs } from "../lib/repo-refs-cache.js";
import { computeRelatedRepoSuggestions } from "../lib/repo-topology.js";
import { reviewNeedsDecision } from "../lib/reviews.js";
import { useTaskDiffSummary } from "../lib/task-diff-cache.js";
import {
  buildStableTimelineChunks,
  findChunkIdForItemKey,
  type TimelineChunk,
} from "../lib/timeline-chunks.js";
import {
  chainContainsRunId,
  type GroupedRunChain,
  groupRunsIntoTimelineTree,
} from "../lib/timeline-grouping.js";
import {
  captureReadingAnchor,
  computeClientHeightScrollCompensation,
  computeDampedFollowScrollTop,
  createElementTopAnchor,
  isLayoutClampScrollEvent,
  restoreReadingAnchor,
  shouldReattachToBottom,
  type TimelineScrollAnchor,
} from "../lib/timeline-scroll-anchor.js";
import { useViewport, VIEWPORT_SYNC_EVENT } from "../lib/viewport.js";
import {
  isOptimisticRunId,
  isOptimisticTaskId,
  OPTIMISTIC_RUN_ID_PREFIX,
} from "../store/event-snapshots.js";
import {
  type InspectorPreviewPayload,
  type InspectorToolId,
  useVaelStore,
} from "../store/vael-store.js";
import ambientStyles from "../styles/ambient-card.module.css";
import styles from "../styles/composer.module.css";
import layout from "../styles/layout.module.css";
import prim from "../styles/primitives.module.css";
import ui from "../styles/ui.module.css";
import ws from "../styles/workspace-strip.module.css";
import { AlertDialog, Checkbox, SegmentedControl, toast, VAEL_SPRING_SNAPPY } from "../ui/index.js";
import { AdaptiveOverlay } from "./AdaptiveOverlay.js";
import {
  BranchFetchSwitch,
  BranchPickerPanel,
  formatShortBaseRef,
  isNonDefaultBaseRef,
} from "./BranchPickerPanel.js";
import { ChatComposer, type ChatComposerSubmitPayload } from "./ChatComposer.js";
import { ChunkedTimeline } from "./ChunkedTimeline.js";
import { CounselCard, SeekCounsel } from "./CounselCard.js";
import { ForkTaskDialog } from "./ForkTaskDialog.js";
import { FrontierSyncIndicator } from "./FrontierSyncIndicator.js";
import { LiveFrontierPill } from "./LiveWorkSpine.js";
import { MarkdownView, type ParsedFileReference } from "./MarkdownView.js";
import { ComposerDock } from "./PageShell.js";
import { TimelineScrubber, type TimelineScrubberItem } from "./TimelineScrubber.js";

const EMPTY_EVENTS: VaelEvent[] = [];
const EMPTY_DECISIONS: DecisionRecord[] = [];

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * Isolated leaf subscription for the floating LiveFrontierPill so streaming
 * `liveTranscripts` updates never re-render the parent `TaskDetailView`.
 */
function ActiveRunFrontierPill({
  activeRun,
  activeEvents,
  mountEventCount,
  hasPendingPermission,
  hasPendingDecision,
  onJumpToLive,
}: {
  activeRun: RunRecord;
  activeEvents: VaelEvent[];
  mountEventCount: number;
  hasPendingPermission: boolean;
  hasPendingDecision: boolean;
  onJumpToLive: () => void;
}) {
  const { t } = useT();
  const liveTranscript = useVaelStore((s) => s.liveTranscripts[activeRun.id]);

  const frontier = useMemo(() => {
    const transcript =
      activeRun.transcript ??
      liveTranscript ??
      buildTranscriptFromEvents(activeEvents, activeRun.summary ?? undefined);
    const activeBlocks = getTranscriptBlocks(transcript, activeRun.summary ?? undefined);
    const startedEvent = activeEvents.find((ev) => ev.type === "run.started");
    return deriveRunLiveState({
      run: activeRun,
      blocks: activeBlocks,
      mountEventCount,
      hasPendingPermission,
      hasPendingDecision,
      hasDeltaContext: startedEvent?.payload.hasDeltaContext === true,
      t,
    });
  }, [
    activeRun,
    activeEvents,
    liveTranscript,
    mountEventCount,
    hasPendingPermission,
    hasPendingDecision,
    t,
  ]);

  return (
    <LiveFrontierPill
      label={frontier.frontierLabel}
      tone={frontier.tone === "blocked" ? "blocked" : "live"}
      blockedReason={frontier.blockedReason}
      startedAt={activeRun.startedAt}
      createdAt={activeRun.createdAt}
      paused={frontier.tone === "blocked"}
      onClick={onJumpToLive}
    />
  );
}

import { DecisionCard } from "./task/DecisionCard.js";
import { MountedRepoActions, MountedRepoChip } from "./task/MountedRepoActions.js";
import { PermissionApprovalCard } from "./task/PermissionApprovalCard.js";
import {
  extractRunPreviewText,
  formatScrubberHeadline,
  parseRunErrorMessage,
  RunTranscriptTimeline,
  RunTurn,
} from "./task/RunTurn.js";
import { type AmbientRepoDiffStats, TaskAmbientCard } from "./task/TaskAmbientCard.js";
import { WorkspaceMountEventCard } from "./task/WorkspaceMountEventCard.js";

export function TaskDetailView({
  task,
  sidebarCollapsed,
  hasSidebarAlert = false,
  sidebarAlertTone = null,
  onToggleSidebar,
  inspectorOpen,
  onToggleInspector,
  terminalOpen,
  onToggleTerminal,
  onOpenInspectorTool,
  onOpenPreview,
  onTaskClosed,
  mountOpen,
  setMountOpen,
}: {
  task: TaskDetail;
  sidebarCollapsed: boolean;
  hasSidebarAlert?: boolean;
  sidebarAlertTone?: TaskAttentionTone | null;
  onToggleSidebar: () => void;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  terminalOpen: boolean;
  onToggleTerminal: () => void;
  onOpenInspectorTool: (tool: InspectorToolId) => void;
  onOpenPreview: (payload: InspectorPreviewPayload, options?: { pinned?: boolean }) => void;
  onTaskClosed?: (info: {
    taskId: string;
    title: string;
    action: "archived" | "killed" | "deleted";
  }) => void;
  mountOpen: boolean;
  setMountOpen: (open: boolean) => void;
}) {
  const { t, rich } = useT();
  const { isCompact, isNarrow } = useViewport();
  const repos = useVaelStore((s) => s.repos);
  const tasks = useVaelStore((s) => s.tasks);
  const selectedTaskId = useVaelStore((s) => s.selectedTaskId);
  const targetRunId = useVaelStore((s) => s.targetRunId);
  const targetRunNonce = useVaelStore((s) => s.targetRunNonce);
  const clearTargetRunId = useVaelStore((s) => s.clearTargetRunId);
  const settings = useVaelStore((s) => s.settings);
  const nodes = useVaelStore((s) => s.nodes);
  const refreshNodes = useVaelStore((s) => s.refreshNodes);
  const openSettings = useVaelStore((s) => s.openSettings);
  const agents = useVaelStore((s) => s.agents);
  const profiles = useVaelStore((s) => s.profiles);
  const events = useVaelStore((s) => s.events);
  const refreshTasks = useVaelStore((s) => s.refreshTasks);
  const selectTask = useVaelStore((s) => s.selectTask);
  const upsertTaskDetail = useVaelStore((s) => s.upsertTaskDetail);
  const addOptimisticRun = useVaelStore((s) => s.addOptimisticRun);
  const confirmOptimisticRun = useVaelStore((s) => s.confirmOptimisticRun);
  const removeOptimisticRun = useVaelStore((s) => s.removeOptimisticRun);
  const applyTaskSnapshot = useVaelStore((s) => s.applyTaskSnapshot);
  const updateRunPermissionMode = useVaelStore((s) => s.updateRunPermissionMode);
  const timelineFocusTarget = useVaelStore((s) => s.timelineFocusTarget);
  const clearTimelineFocusTarget = useVaelStore((s) => s.clearTimelineFocusTarget);
  const openNewTaskDraft = useVaelStore((s) => s.openNewTaskDraft);
  const loadOlderRuns = useVaelStore((s) => s.loadOlderRuns);
  const hydrateTask = useVaelStore((s) => s.hydrateTask);
  const loadingOlderRuns = useVaelStore((s) => Boolean(s.loadingOlderRuns[task.id]));
  const detailLoaded = useVaelStore((s) => Boolean(s.loadedTaskDetails[task.id]));
  const detailError = useVaelStore((s) => s.taskDetailErrors[task.id] ?? null);
  const repoEdges = useVaelStore((s) => s.repoEdges);
  const globalSkills = useVaelStore((s) => s.globalSkills);
  const inspectorTabs = useVaelStore((s) => s.inspectorTabs);
  const activeInspectorTabId = useVaelStore((s) => s.activeInspectorTabId);
  const activeInspectorTool = useMemo(
    () =>
      inspectorOpen
        ? (inspectorTabs.find((t) => t.id === activeInspectorTabId)?.tool ?? null)
        : null,
    [inspectorOpen, inspectorTabs, activeInspectorTabId],
  );
  const runningTerminalCount = useVaelStore(
    (s) => (s.terminalsByTask[task.id] ?? []).filter((t) => t.status === "running").length,
  );

  const promptCatalog = useMemo<PromptReferenceCatalog>(() => {
    const slashCommands = agents.flatMap((a) => a.commands ?? []);
    return {
      mountedRepos: task.mounts,
      repos,
      tasks,
      profiles,
      globalSkills,
      slashCommands,
    };
  }, [task.mounts, repos, tasks, profiles, globalSkills, agents]);

  const [copiedTaskLink, setCopiedTaskLink] = useState(false);
  const [hostPopoverOpen, setHostPopoverOpen] = useState(false);
  const [reconnectingHost, setReconnectingHost] = useState(false);
  const [hostActionError, setHostActionError] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState(false);

  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const nodeNameById = useMemo(() => new Map(nodes.map((n) => [n.id, n.name])), [nodes]);
  const primaryNodeId = useMemo(() => getTaskPrimaryNodeId(task), [task]);
  const primaryNode = primaryNodeId ? (nodeById.get(primaryNodeId) ?? null) : null;
  const taskMachineMissing = Boolean(primaryNodeId && nodes.length > 0 && !primaryNode);
  const terminalSupported = nodeHasCapability(primaryNode, "terminal.pty.v1");
  const showHeaderHost =
    nodes.length >= 2 ||
    taskMachineMissing ||
    Boolean(primaryNode && primaryNode.status !== "online");

  async function handleReconnectPrimaryHost() {
    if (!primaryNode || reconnectingHost) return;
    setReconnectingHost(true);
    setHostActionError(null);
    try {
      await vaelApi.reconnectNode(primaryNode.id);
      await refreshNodes();
    } catch (err) {
      setHostActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setReconnectingHost(false);
    }
  }
  const [titleDraft, setTitleDraft] = useState(task.title);
  const [regeneratingTitle, setRegeneratingTitle] = useState(false);
  const titleDirtyRef = useRef(false);
  const regeneratingTitleRef = useRef(false);
  const [repoRef, setRepoRef] = useState("");
  const [mountMode, setMountMode] = useState<MountMode>(settings.defaultMountMode);
  const [mountBaseRef, setMountBaseRef] = useState("");
  const [mountFetchRemote, setMountFetchRemote] = useState(settings.fetchRemoteOnMount);
  const [mountDialogPickerOpen, setMountDialogPickerOpen] = useState(false);
  const [mountDialogError, setMountDialogError] = useState<string | null>(null);
  const [releasingDialogDirect, setReleasingDialogDirect] = useState(false);
  const [mountBusy, setMountBusy] = useState(false);
  const [mountingSlug, setMountingSlug] = useState<string | null>(null);
  const [unmountingSlug, setUnmountingSlug] = useState<string | null>(null);
  const [quickMountOpen, setQuickMountOpen] = useState(false);
  const [quickMountSearch, setQuickMountSearch] = useState("");
  const [quickMountBranchRepo, setQuickMountBranchRepo] = useState<{
    id: string;
    slug: string;
  } | null>(null);
  const [quickMountFetchRemote, setQuickMountFetchRemote] = useState(settings.fetchRemoteOnMount);
  const [mobileWorkspaceOpen, setMobileWorkspaceOpen] = useState(false);
  const [mobileWorkspaceMode, setMobileWorkspaceMode] = useState<
    "overview" | "mount" | { mountSlug: string }
  >("overview");
  const [mobileWorkspaceRetargeting, setMobileWorkspaceRetargeting] = useState(false);
  const [preferredCwdScope, setPreferredCwdScope] = useState<string | null>(null);
  const [closing, setClosing] = useState(false);
  const [reopening, setReopening] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [reopenNotice, setReopenNotice] = useState<string | null>(null);
  const [closeWarning, setCloseWarning] = useState<{ message: string; dirty: boolean } | null>(
    null,
  );
  const [menuOpen, setMenuOpen] = useState(false);
  const [killConfirmOpen, setKillConfirmOpen] = useState(false);
  const [turnsHistoryOpen, setTurnsHistoryOpen] = useState(false);
  const [highlightedRunId, setHighlightedRunId] = useState<string | null>(null);
  const [visibleRunIds, setVisibleRunIds] = useState<ReadonlySet<string>>(() => new Set());
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [hasUnreadBelow, setHasUnreadBelow] = useState(false);
  const [pinnedJumpChunkId, setPinnedJumpChunkId] = useState<string | null>(null);
  const [editingTurn, setEditingTurn] = useState<{
    run: RunRecord;
    preview: RunRewindPreview | null;
    loadingPreview: boolean;
  } | null>(null);
  const [forkDialogOpen, setForkDialogOpen] = useState(false);
  const [retractingRunId, setRetractingRunId] = useState<string | null>(null);
  const [prefillPrompt, setPrefillPrompt] = useState<string | null>(null);
  const [prefillAttachments, setPrefillAttachments] = useState<AttachmentRecord[] | null>(null);
  const [pendingRewindConfirm, setPendingRewindConfirm] = useState<{
    targetRun: RunRecord;
    preview: RunRewindPreview;
    payload: ChatComposerSubmitPayload;
    restoreCode: boolean;
  } | null>(null);
  const [pendingUndoConfirm, setPendingUndoConfirm] = useState<{
    rewindId: string;
    preview: UndoRewindPreview;
  } | null>(null);
  const [rewindBusy, setRewindBusy] = useState(false);
  const [rewindError, setRewindError] = useState<string | null>(null);
  const [undoingRewindId, setUndoingRewindId] = useState<string | null>(null);

  const timelineViewportRef = useRef<HTMLDivElement | null>(null);
  const timelineScrollRef = useRef<HTMLDivElement | null>(null);
  const rewindPreviewRequestRef = useRef<{
    runId: string;
    promise: Promise<RunRewindPreview>;
  } | null>(null);
  const timelineInnerRef = useRef<HTMLDivElement | null>(null);
  const prevTimelineCountRef = useRef<number>(0);
  const prevFirstItemKeyRef = useRef<string | null>(null);
  const prevLastItemKeyRef = useRef<string | null>(null);
  const lastScrollHeightRef = useRef<number>(0);
  const suppressUnreadOnPrependRef = useRef<boolean>(false);
  const scrollModeRef = useRef<"following_bottom" | "user_reading" | "pending_target_run">(
    (() => {
      const st = useVaelStore.getState();
      const hasDeepLink = Boolean(
        (st.targetRunId && st.selectedTaskId === task.id) ||
          (st.timelineFocusTarget && st.timelineFocusTarget.taskId === task.id),
      );
      return hasDeepLink ? "pending_target_run" : "following_bottom";
    })(),
  );
  const prevScrollTopRef = useRef(0);
  const lastInnerWidthRef = useRef(0);
  const lastClientHeightRef = useRef(0);
  const readingAnchorRef = useRef<TimelineScrollAnchor | null>(null);
  const lastTimelinePointerTargetRef = useRef<{ element: HTMLElement; at: number } | null>(null);
  const anchorOnPreviewOpenRef = useRef<() => void>(() => {});
  const isProgrammaticScrollRef = useRef(false);
  const programmaticScrollTimerRef = useRef<number | null>(null);
  const lastUserDownwardGestureAtRef = useRef(0);
  const followRafRef = useRef<number | null>(null);
  const dampedFollowRafRef = useRef<number | null>(null);
  const dampedFollowLastTsRef = useRef<number>(0);
  const visibleSyncRafRef = useRef<number | null>(null);
  const scrollToBottomRef = useRef<() => void>(() => {});
  const detailsToggleSuppressedUntilRef = useRef(0);
  const activeRunRef = useRef<boolean>(false);
  const pendingJumpRunIdRef = useRef<string | null>(null);
  const pendingDomJumpRef = useRef<{ itemKey: string; highlightId: string } | null>(null);
  const pinnedJumpClearTimerRef = useRef<number | null>(null);
  const prevLastRunIdRef = useRef<string | null>(null);
  const prevDecisionCountRef = useRef<number>(0);
  const highlightTimerRef = useRef<number | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const titleInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
      if (programmaticScrollTimerRef.current !== null) {
        window.clearTimeout(programmaticScrollTimerRef.current);
      }
      if (pinnedJumpClearTimerRef.current !== null) {
        window.clearTimeout(pinnedJumpClearTimerRef.current);
      }
      if (followRafRef.current !== null) {
        window.cancelAnimationFrame(followRafRef.current);
      }
      if (dampedFollowRafRef.current !== null) {
        window.cancelAnimationFrame(dampedFollowRafRef.current);
      }
      if (visibleSyncRafRef.current !== null) {
        window.cancelAnimationFrame(visibleSyncRafRef.current);
      }
    };
  }, []);

  const triggerRunHighlight = useCallback((runId: string) => {
    setHighlightedRunId(null);
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
    }
    window.requestAnimationFrame(() => {
      setHighlightedRunId(runId);
      highlightTimerRef.current = window.setTimeout(() => {
        setHighlightedRunId((curr) => (curr === runId ? null : curr));
        highlightTimerRef.current = null;
      }, 980);
    });
  }, []);

  const lastTitleTaskIdRef = useRef(task.id);
  useEffect(() => {
    if (lastTitleTaskIdRef.current !== task.id) {
      lastTitleTaskIdRef.current = task.id;
      titleDirtyRef.current = false;
      setEditingTitle(false);
      setTitleDraft(task.title);
      return;
    }
    if (!editingTitle || !titleDirtyRef.current) {
      titleDirtyRef.current = false;
      setTitleDraft(task.title);
    }
  }, [task.id, task.title, editingTitle]);

  useEffect(() => {
    if (editingTitle) {
      titleInputRef.current?.focus();
    }
  }, [editingTitle]);

  const activeMounts = task.mounts.filter((m) => m.status === "mounted");
  const activeMountSlugs = useMemo(() => activeMounts.map((m) => m.mountSlug), [activeMounts]);
  const [ambientPopoverOpen, setAmbientPopoverOpen] = useState(false);

  const runningWorkerBySlug = useMemo(() => {
    const map = new Map<string, string>();
    for (const r of task.runs) {
      if (r.status !== "running" && r.status !== "starting") continue;
      if (r.cwdScope.startsWith("repos/")) {
        const slug = r.cwdScope.slice("repos/".length).split("/")[0];
        if (slug && !map.has(slug)) {
          map.set(slug, r.alias);
        }
      }
    }
    return map;
  }, [task.runs]);

  const diffSummaries = useTaskDiffSummary(
    task.id,
    task.updatedAt,
    activeMounts.length > 0 && task.updatedAt >= 0,
  );

  const { diffKnownPaths, diffStatsBySlug } = useMemo(() => {
    const paths: string[] = [];
    const stats = new Map<string, AmbientRepoDiffStats>();
    for (const repo of diffSummaries) {
      stats.set(repo.mountSlug, {
        additions: repo.totalAdditions,
        deletions: repo.totalDeletions,
        filesCount: repo.files.length,
      });
      for (const f of repo.files) {
        paths.push(f.path, `repos/${repo.mountSlug}/${f.path}`);
      }
    }
    return { diffKnownPaths: paths, diffStatsBySlug: stats };
  }, [diffSummaries]);

  const skillPathByNamespacedName = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of task.mounts) {
      for (const sk of m.discoveredSkills) {
        map.set(sk.namespacedName, sk.skillFilePath);
      }
    }
    return map;
  }, [task.mounts]);

  const knownFileRefs = useMemo(() => {
    const set = new Set<string>(diffKnownPaths);
    for (const m of task.mounts) {
      for (const inst of m.discoveredInstructions) {
        set.add(inst);
      }
      for (const sk of m.discoveredSkills) {
        set.add(sk.skillFilePath);
      }
    }
    for (const art of task.artifacts) {
      if (art.pathOrUrl && !/^https?:\/\//i.test(art.pathOrUrl)) {
        set.add(art.pathOrUrl);
      }
    }
    return set;
  }, [diffKnownPaths, task.mounts, task.artifacts]);

  const handleOpenFilePreview = useCallback(
    (ref: ParsedFileReference) => {
      anchorOnPreviewOpenRef.current();
      const label = fileBasename(ref.path) || ref.path;
      onOpenPreview({
        kind: "file",
        taskId: task.id,
        filePath: ref.path,
        label,
        startLine: ref.startLine,
        endLine: ref.endLine,
      });
    },
    [onOpenPreview, task.id],
  );

  const handleOpenToolOutputPreview = useCallback(
    (payload: {
      runId?: string;
      toolId?: string;
      truncated?: boolean;
      toolName: string;
      status: "running" | "completed" | "failed";
      inputText: string | null;
      outputText: string | null;
    }) => {
      anchorOnPreviewOpenRef.current();
      onOpenPreview({
        kind: "tool_output",
        taskId: task.id,
        ...payload,
      });
    },
    [onOpenPreview, task.id],
  );
  const relatedSuggestions = useMemo(() => {
    const suggestions = computeRelatedRepoSuggestions(activeMountSlugs, repos, repoEdges, 3);
    if (nodes.length < 2 || !primaryNodeId) return suggestions;
    return suggestions.filter(
      (sug) =>
        classifyRepoForMachine(sug.repo, primaryNodeId, nodes).availability !== "other_local_only",
    );
  }, [activeMountSlugs, repos, repoEdges, nodes, primaryNodeId]);
  const normalizedQuickMountSearch = quickMountSearch.trim().toLowerCase();
  const filteredQuickMountRepos = useMemo(
    () =>
      repos.filter(
        (r) =>
          !normalizedQuickMountSearch ||
          r.slug.toLowerCase().includes(normalizedQuickMountSearch) ||
          r.name.toLowerCase().includes(normalizedQuickMountSearch) ||
          r.summary.toLowerCase().includes(normalizedQuickMountSearch),
      ),
    [repos, normalizedQuickMountSearch],
  );
  const groupedQuickMountRepos = useMemo(
    () => groupReposForMachine(filteredQuickMountRepos, primaryNodeId, nodes),
    [filteredQuickMountRepos, primaryNodeId, nodes],
  );
  const matchedDialogRepo = useMemo(
    () => repos.find((r) => r.slug === repoRef.trim() || r.id === repoRef.trim()) ?? null,
    [repos, repoRef],
  );
  const matchedDialogClassification = useMemo(
    () =>
      matchedDialogRepo ? classifyRepoForMachine(matchedDialogRepo, primaryNodeId, nodes) : null,
    [matchedDialogRepo, primaryNodeId, nodes],
  );
  const dialogRepoRefsEntry = useRepoRefs(matchedDialogRepo?.id, {
    nodeId: primaryNodeId ?? undefined,
    excludeTaskId: task.id,
    enabled: Boolean(mountOpen && matchedDialogRepo && mountMode === "worktree"),
  });
  const dialogDefaultBase = useMemo(
    () =>
      matchedDialogRepo
        ? resolveEffectiveDefaultBaseRef({
            data: dialogRepoRefsEntry.data,
            defaultBranch: matchedDialogRepo.defaultBranch,
            baseStrategy: settings.defaultBaseStrategy,
            hasLocalCheckout: matchedDialogClassification?.availability === "local",
          })
        : null,
    [
      matchedDialogRepo,
      dialogRepoRefsEntry.data,
      settings.defaultBaseStrategy,
      matchedDialogClassification?.availability,
    ],
  );
  const isDialogRemoteUrl = /^(https?:\/\/|git@|ssh:\/\/|git:\/\/|file:\/\/)/i.test(repoRef.trim());
  const dialogMountPolicy = useMemo(
    () =>
      resolveRepoMountPolicy({
        repo: matchedDialogRepo,
        targetNode: primaryNode,
        targetNodeId: primaryNodeId,
        nodes,
        tasks,
        defaultMountMode: settings.defaultMountMode,
        excludeTaskId: task.id,
        isRemoteUrlInput: isDialogRemoteUrl,
      }),
    [
      matchedDialogRepo,
      primaryNode,
      primaryNodeId,
      nodes,
      tasks,
      settings.defaultMountMode,
      task.id,
      isDialogRemoteUrl,
    ],
  );
  const canUseDirectInDialog = dialogMountPolicy.canUseDirect;
  const dialogDirectDisabledExplanation = describeDirectDisabledReason(
    dialogMountPolicy,
    primaryNode?.name,
    t,
  );
  const isDialogRepoOtherLocalOnly = Boolean(
    nodes.length >= 2 && primaryNode && dialogMountPolicy.placement === "other_machine_only",
  );
  useEffect(() => {
    if (!canUseDirectInDialog && mountMode === "direct") {
      setMountMode("worktree");
    }
  }, [canUseDirectInDialog, mountMode]);

  async function handleReleaseDialogDirectAndUseLocal() {
    const occupying = dialogMountPolicy.occupyingDirect;
    if (!occupying || releasingDialogDirect) return;
    setReleasingDialogDirect(true);
    setMountDialogError(null);
    try {
      await vaelApi.unmountRepo(occupying.task.id, occupying.mount.mountSlug);
      await refreshTasks();
      setMountMode("direct");
      setMountDialogPickerOpen(false);
    } catch (err) {
      setMountDialogError(err instanceof Error ? err.message : String(err));
    } finally {
      setReleasingDialogDirect(false);
    }
  }
  const mountEvents = useMemo(
    () =>
      events.filter(
        (ev) =>
          ev.taskId === task.id &&
          (ev.type === "task.repo.mounted" ||
            ev.type === "task.repo.retargeted" ||
            ev.type === "task.repo.unmounted"),
      ),
    [events, task.id],
  );
  const isClosed = task.status === "completed" || task.status === "killed";
  // Reviews and counsel run beside the conversation and never block the composer.
  const activeRun =
    task.runs.find(
      (r) =>
        (r.status === "queued" || r.status === "running" || r.status === "starting") &&
        !isSideRunTrigger(r.triggerKind),
    ) ?? null;
  // Mirrors the daemon's single-active rule for the Lead lane: findings wait until its turn ends.
  const leadBusy = task.runs.some(
    (r) =>
      !r.parentRunId &&
      !isSideRunTrigger(r.triggerKind) &&
      (r.status === "queued" || r.status === "starting" || r.status === "running"),
  );
  const { reviewsByRunId, reviewsByHandedRunId } = useMemo(() => {
    const byRun = new Map<string, ReviewRecord>();
    const byHandedRun = new Map<string, ReviewRecord>();
    for (const r of task.reviews ?? []) {
      byRun.set(r.runId, r);
      if (r.handedRunId) byHandedRun.set(r.handedRunId, r);
    }
    return { reviewsByRunId: byRun, reviewsByHandedRunId: byHandedRun };
  }, [task.reviews]);
  const handleHandReview = useCallback(
    async (reviewId: string) => {
      await vaelApi.handReviewToLead(reviewId);
      await refreshTasks();
    },
    [refreshTasks],
  );
  const handleDismissReview = useCallback(
    async (reviewId: string) => {
      await vaelApi.dismissReview(reviewId);
      await refreshTasks();
    },
    [refreshTasks],
  );
  const [seekingOnRunId, setSeekingOnRunId] = useState<string | null>(null);
  const counselableRunId = settings.counselEnabled ? counselTargetRunId(task) : null;
  const { counselsByTargetRunId, counselByWeighedRunId } = useMemo(() => {
    const byTarget = new Map<string, CounselRecord[]>();
    const byWeighed = new Map<string, CounselRecord>();
    for (const c of task.counsels ?? []) {
      byTarget.set(c.targetRunId, [...(byTarget.get(c.targetRunId) ?? []), c]);
      if (c.weighedRunId) byWeighed.set(c.weighedRunId, c);
    }
    return { counselsByTargetRunId: byTarget, counselByWeighedRunId: byWeighed };
  }, [task.counsels]);
  const handleCounselRequested = useCallback(async () => {
    await refreshTasks();
    setSeekingOnRunId(null);
    // The card replaces the form that held focus.
    requestAnimationFrame(() => {
      const cards =
        timelineScrollRef.current?.querySelectorAll<HTMLElement>("[data-counsel-target]");
      cards?.item(cards.length - 1)?.focus({ preventScroll: true });
    });
  }, [refreshTasks]);
  const handleWeighCounsel = useCallback(
    async (counselId: string) => {
      await vaelApi.weighCounsel(counselId);
      await refreshTasks();
    },
    [refreshTasks],
  );
  const handleDismissCounsel = useCallback(
    async (counselId: string) => {
      await vaelApi.dismissCounsel(counselId);
      await refreshTasks();
    },
    [refreshTasks],
  );
  const handleAskAdviserAgain = useCallback(
    async (runId: string) => {
      await vaelApi.retryRun(runId);
      await refreshTasks();
    },
    [refreshTasks],
  );
  const handleStopAdvisers = useCallback(
    async (runIds: string[]) => {
      await Promise.all(runIds.map((id) => vaelApi.cancelRun(id)));
      await refreshTasks();
    },
    [refreshTasks],
  );
  // The composer continues the top-level lead conversation, so delegated child runs and side runs
  // (reviews/counsel) must never hijack the composer's lead provider or model.
  const lastRun =
    task.runs.findLast((r) => !r.parentRunId && !isSideRunTrigger(r.triggerKind)) ?? null;
  const lastCompletedLeadRun =
    task.runs.findLast(
      (r) => !r.parentRunId && !isSideRunTrigger(r.triggerKind) && r.status === "completed",
    ) ?? null;
  const primaryPendingDecisionId = task.decisions.find((d) => d.status === "pending")?.id ?? null;

  const agentById = useMemo(() => {
    const map = new Map<string, AgentCatalogEntry>();
    for (const a of agents) {
      map.set(a.id, a);
    }
    return map;
  }, [agents]);

  const agentNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const a of agents) {
      map.set(a.id, a.name);
    }
    return map;
  }, [agents]);

  const profileNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of profiles) {
      map.set(p.id, p.name);
    }
    return map;
  }, [profiles]);

  const eventsByRun = useMemo(() => {
    const map = new Map<string, VaelEvent[]>();
    for (const ev of events) {
      if (ev.taskId !== task.id || !ev.runId) continue;
      const list = map.get(ev.runId) ?? [];
      list.push(ev);
      map.set(ev.runId, list);
    }
    return map;
  }, [events, task.id]);

  const decisionsByRun = useMemo(() => {
    const map = new Map<string, DecisionRecord[]>();
    for (const d of task.decisions) {
      const list = map.get(d.runId) ?? [];
      list.push(d);
      map.set(d.runId, list);
    }
    return map;
  }, [task.decisions]);

  const taskPermissions = task.pendingPermissions;
  const pendingPermissionsByRunId = useMemo(() => {
    const map = new Map<string, PendingPermissionRequest[]>();
    for (const perm of taskPermissions) {
      const list = map.get(perm.runId);
      if (list) list.push(perm);
      else map.set(perm.runId, [perm]);
    }
    return map;
  }, [taskPermissions]);

  const loadedRunsById = useMemo(() => {
    const map = new Map<string, RunRecord>();
    for (const r of task.runs) map.set(r.id, r);
    return map;
  }, [task.runs]);

  const hasMoreRuns = Boolean(task.hasMoreRuns);
  const remainingOlderCount = Math.max(0, (task.totalRuns ?? task.runs.length) - task.runs.length);

  const { scrubberItems, earlierTopLevelCount } = useMemo<{
    scrubberItems: TimelineScrubberItem[];
    earlierTopLevelCount: number;
  }>(() => {
    const supersededIds = new Set<string>();
    for (const item of task.runIndex ?? []) {
      if (item.retriedFromRunId) supersededIds.add(item.retriedFromRunId);
    }
    for (const r of task.runs) {
      if (r.retriedFromRunId) supersededIds.add(r.retriedFromRunId);
    }

    const topLevelRuns = task.runs.filter((r) => !r.parentRunId && !supersededIds.has(r.id));

    let earlierCount = 0;
    if (task.runIndex && task.runIndex.length > 0) {
      let unloadedTopLevel = 0;
      for (const entry of task.runIndex) {
        if (!entry.parentRunId && !supersededIds.has(entry.id) && !loadedRunsById.has(entry.id)) {
          unloadedTopLevel += 1;
        }
      }
      earlierCount = unloadedTopLevel;
    } else if (hasMoreRuns) {
      earlierCount = remainingOlderCount;
    }

    // Review findings that wait for "Hand to Lead" or "Dismiss" mark the turn whose commits they
    // cover, so they stay findable after the conversation moves on.
    const turnsWithPendingReview = new Set<string>();
    for (const review of task.reviews ?? []) {
      if (!reviewNeedsDecision(review)) continue;
      const parentRunId = loadedRunsById.get(review.runId)?.parentRunId;
      if (parentRunId) turnsWithPendingReview.add(parentRunId);
    }
    const turnsWithPendingCounsel = new Set(
      (task.counsels ?? [])
        .filter((c) => counselNeedsDecision(c, loadedRunsById))
        .map((c) => c.targetRunId),
    );

    const editingRunId = editingTurn?.run.id ?? null;
    const items: TimelineScrubberItem[] = topLevelRuns.map((run, idx) => {
      const runDecisions = decisionsByRun.get(run.id) ?? EMPTY_DECISIONS;
      const hasDecision = runDecisions.length > 0 || run.status === "waiting_decision";
      const hasPendingReview = turnsWithPendingReview.has(run.id);
      const hasPendingCounsel = turnsWithPendingCounsel.has(run.id);
      const isEditingThis = editingRunId !== null && run.id === editingRunId;
      const isInterrupted = Boolean(run.interruptedReason && run.interruptedReason !== "steered");
      const isUserStopped = isUserStoppedRun(run);
      const isFailed =
        (run.status === "failed" && !isInterrupted) ||
        (run.status === "cancelled" &&
          !isInterrupted &&
          !isUserStopped &&
          run.interruptedReason !== "steered");
      const isActive =
        run.status === "queued" || run.status === "running" || run.status === "starting";
      const agentName = agentNameById.get(run.agentId) ?? run.agentId;
      const profileName = run.profileId
        ? (profileNameById.get(run.profileId) ?? run.profileId)
        : null;
      const metaLabel = profileName
        ? `${profileName} · ${agentName}`
        : run.model !== "default"
          ? `${agentName} · ${run.model}`
          : agentName;

      return {
        id: run.id,
        index: earlierCount + idx + 1,
        headline: formatScrubberHeadline(run, t),
        preview: extractRunPreviewText(run, eventsByRun.get(run.id) ?? EMPTY_EVENTS, undefined, t),
        metaLabel,
        tone: isEditingThis
          ? "decision"
          : isFailed
            ? "failed"
            : isInterrupted || hasDecision || hasPendingReview || hasPendingCounsel
              ? "decision"
              : isActive
                ? "active"
                : "default",
        badgeLabel: isEditingThis
          ? t("tasks.detail.scrubber.badge.editing")
          : isFailed
            ? t("tasks.detail.scrubber.badge.failed")
            : isInterrupted
              ? t("tasks.detail.scrubber.badge.interrupted")
              : isUserStopped
                ? t("tasks.detail.scrubber.badge.stopped")
                : hasDecision
                  ? t("tasks.detail.scrubber.badge.decision")
                  : hasPendingReview
                    ? t("tasks.detail.scrubber.badge.review")
                    : hasPendingCounsel
                      ? t("tasks.detail.scrubber.badge.counsel")
                      : isActive
                        ? t("tasks.detail.scrubber.badge.working")
                        : undefined,
      };
    });

    return { scrubberItems: items, earlierTopLevelCount: earlierCount };
  }, [
    task.runIndex,
    loadedRunsById,
    task.runs,
    hasMoreRuns,
    remainingOlderCount,
    decisionsByRun,
    task.reviews,
    task.counsels,
    agentNameById,
    profileNameById,
    eventsByRun,
    editingTurn,
    t,
  ]);

  const handleRetryRun = useCallback(
    async (runId: string) => {
      scrollModeRef.current = "following_bottom";
      setShowScrollToBottom(false);
      setHasUnreadBelow(false);
      await vaelApi.retryRun(runId);
      await refreshTasks();
    },
    [refreshTasks],
  );

  function startEditingTitle() {
    titleDirtyRef.current = false;
    setTitleDraft(task.title);
    setEditingTitle(true);
  }

  async function commitTitle() {
    if (regeneratingTitleRef.current) return;
    const wasDirty = titleDirtyRef.current;
    const trimmed = titleDraft.trim();
    titleDirtyRef.current = false;
    setEditingTitle(false);
    if (!wasDirty || !trimmed || trimmed === task.title) {
      setTitleDraft(task.title);
      return;
    }
    await vaelApi.updateTask(task.id, { title: trimmed });
    await refreshTasks();
  }

  async function handleRegenerateTitle() {
    if (regeneratingTitleRef.current) return;
    regeneratingTitleRef.current = true;
    setRegeneratingTitle(true);
    try {
      const res = await vaelApi.regenerateTaskTitle(task.id);
      upsertTaskDetail(res.task);
      titleDirtyRef.current = false;
      setTitleDraft(res.task.title);
      setEditingTitle(false);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      toast.error(t("tasks.detail.header.regenerateTitleFailed"), message);
    } finally {
      regeneratingTitleRef.current = false;
      setRegeneratingTitle(false);
    }
  }

  const rewindByReplacementRunId = useMemo(() => {
    const map = new Map<string, TaskRewindRecord>();
    for (const rw of task.rewinds ?? []) {
      if (rw.replacementRunId && rw.undoneAt === null) {
        map.set(rw.replacementRunId, rw);
      }
    }
    return map;
  }, [task.rewinds]);

  const latestTopLevelRunId = useMemo(() => {
    const index = task.runIndex ?? [];
    if (index.length > 0) {
      return index.findLast((entry) => !entry.parentRunId)?.id ?? null;
    }
    return task.runs.findLast((r) => !r.parentRunId)?.id ?? null;
  }, [task.runIndex, task.runs]);

  const latestActiveRewindId = useMemo(() => {
    let latest: TaskRewindRecord | null = null;
    for (const rw of task.rewinds ?? []) {
      if (rw.undoneAt !== null) continue;
      if (
        !latest ||
        rw.createdAt > latest.createdAt ||
        (rw.createdAt === latest.createdAt && rw.id > latest.id)
      ) {
        latest = rw;
      }
    }
    return latest?.id ?? null;
  }, [task.rewinds]);

  useEffect(() => {
    if (!task.id) return;
    rewindPreviewRequestRef.current = null;
    setEditingTurn(null);
    setPendingRewindConfirm(null);
    setPendingUndoConfirm(null);
    setRewindError(null);
    setPreferredCwdScope(null);
  }, [task.id]);

  useEffect(() => {
    if (!editingTurn) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !pendingRewindConfirm) {
        rewindPreviewRequestRef.current = null;
        setEditingTurn(null);
        setRewindError(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [editingTurn, pendingRewindConfirm]);

  const loadRunRewindPreview = useCallback((runId: string): Promise<RunRewindPreview> => {
    const inflight = rewindPreviewRequestRef.current;
    if (inflight && inflight.runId === runId) {
      return inflight.promise;
    }
    const promise = vaelApi.getRunRewindPreview(runId).then(({ preview }) => preview);
    rewindPreviewRequestRef.current = { runId, promise };
    void promise.finally(() => {
      if (rewindPreviewRequestRef.current?.promise === promise) {
        rewindPreviewRequestRef.current = null;
      }
    });
    return promise;
  }, []);

  const handleStartEditFromHere = useCallback(
    (run: RunRecord) => {
      const stoppingCurrentRun = Boolean(
        activeRun && activeRun.id === run.id && !isOptimisticRunId(run.id),
      );
      if (activeRun && !stoppingCurrentRun) return;
      setRewindError(null);
      setPendingRewindConfirm(null);
      const editableRun: RunRecord = stoppingCurrentRun ? { ...run, status: "cancelled" } : run;
      setEditingTurn({ run: editableRun, preview: null, loadingPreview: true });
      setPrefillPrompt(run.prompt);
      setPrefillAttachments(run.attachments ?? []);
      const startPreview = async () => {
        if (stoppingCurrentRun) {
          await vaelApi.cancelRun(run.id);
        }
        return loadRunRewindPreview(run.id);
      };
      void startPreview()
        .then((preview) => {
          setEditingTurn((curr) =>
            curr && curr.run.id === run.id ? { ...curr, preview, loadingPreview: false } : curr,
          );
        })
        .catch((err) => {
          setEditingTurn((curr) =>
            curr && curr.run.id === run.id ? { ...curr, loadingPreview: false } : curr,
          );
          setRewindError(err instanceof Error ? err.message : String(err));
        });
    },
    [activeRun, loadRunRewindPreview],
  );

  const executeRewindSubmit = useCallback(
    async (targetRun: RunRecord, payload: ChatComposerSubmitPayload, restoreCode: boolean) => {
      setRewindBusy(true);
      setRewindError(null);
      try {
        scrollModeRef.current = "following_bottom";
        setShowScrollToBottom(false);
        setHasUnreadBelow(false);
        await vaelApi.rewindFromRun(targetRun.id, {
          prompt: payload.prompt,
          attachmentIds: payload.attachmentIds.length > 0 ? payload.attachmentIds : undefined,
          restoreCode,
          profileId: payload.profileId,
          agentId: payload.agentId,
          model: payload.model,
          cwdScope: payload.cwdScope,
          permissionMode: payload.permissionMode,
          providerOptions: payload.providerOptions,
        });
        setEditingTurn(null);
        setPendingRewindConfirm(null);
        void refreshTasks();
      } catch (err) {
        setRewindError(err instanceof Error ? err.message : String(err));
      } finally {
        setRewindBusy(false);
      }
    },
    [refreshTasks],
  );

  const executeUndoRewind = useCallback(
    async (rewindId: string) => {
      setUndoingRewindId(rewindId);
      setRewindError(null);
      try {
        await vaelApi.undoRewind(rewindId);
        setPendingUndoConfirm(null);
        await refreshTasks();
      } catch (err) {
        setRewindError(err instanceof Error ? err.message : String(err));
      } finally {
        setUndoingRewindId(null);
      }
    },
    [refreshTasks],
  );

  const handleUndoRewind = useCallback(
    async (rewindId: string) => {
      setUndoingRewindId(rewindId);
      setRewindError(null);
      try {
        const { preview } = await vaelApi.getUndoRewindPreview(rewindId);
        if (!preview.canUndo) {
          setRewindError(preview.reason ?? t("tasks.detail.rewind.cannotUndo"));
          await refreshTasks();
          return;
        }
        if (!preview.hasCodeChanges && preview.warnings.length === 0) {
          await vaelApi.undoRewind(rewindId);
          await refreshTasks();
          return;
        }
        setPendingUndoConfirm({ rewindId, preview });
      } catch (err) {
        setRewindError(err instanceof Error ? err.message : String(err));
      } finally {
        setUndoingRewindId(null);
      }
    },
    [refreshTasks, t],
  );

  async function handleSendMessage(
    payload: ChatComposerSubmitPayload,
  ): Promise<boolean | undefined> {
    if (editingTurn) {
      let preview = editingTurn.preview;
      if (!preview) {
        try {
          preview = await loadRunRewindPreview(editingTurn.run.id);
        } catch (err) {
          setRewindError(err instanceof Error ? err.message : String(err));
          return false;
        }
      }

      // Frictionless fast path: editing the latest cancelled/failed turn with zero code changes & no warnings
      const isSimpleLatestRetry =
        !preview.hasCodeChanges &&
        preview.supersededRunCount <= 1 &&
        preview.warnings.length === 0 &&
        (editingTurn.run.status === "cancelled" || editingTurn.run.status === "failed");

      if (isSimpleLatestRetry) {
        await executeRewindSubmit(editingTurn.run, payload, false);
        return true;
      }

      setPendingRewindConfirm({
        targetRun: editingTurn.run,
        preview,
        payload,
        restoreCode: Boolean(preview.checkpointId && preview.hasCodeChanges),
      });
      return false;
    }

    scrollModeRef.current = "following_bottom";
    setShowScrollToBottom(false);
    setHasUnreadBelow(false);

    const now = Date.now();
    const optimisticId = `${OPTIMISTIC_RUN_ID_PREFIX}${now}_${Math.random().toString(36).slice(2, 7)}`;
    const optimisticRun: RunRecord = {
      id: optimisticId,
      taskId: task.id,
      nodeId: payload.nodeId ?? primaryNodeId ?? "",
      parentRunId: null,
      retriedFromRunId: null,
      steeredFromRunId: null,
      profileId: payload.profileId ?? null,
      alias: payload.profileId ?? (payload.role === "lead" ? "lead" : payload.role),
      role: payload.role,
      triggerKind: "user",
      routingSource: payload.profileId ? "user_preset" : "user_selected",
      routingReason: null,
      agentId: payload.agentId,
      model: payload.model,
      cwdScope: payload.cwdScope,
      prompt: payload.prompt,
      attachments: payload.attachments,
      permissionMode: payload.permissionMode,
      readOnly: Boolean(payload.readOnly),
      providerOptions: payload.providerOptions,
      providerSessionId: null,
      providerCursorBefore: null,
      supersededByRewindId: null,
      currentDispatchId: null,
      status: "queued",
      waitingForRunIds: [],
      summary: null,
      transcript: null,
      errorMessage: null,
      interruptedReason: null,
      tokenUsage: null,
      createdAt: now,
      startedAt: null,
      endedAt: null,
    };

    scrollModeRef.current = "following_bottom";
    setShowScrollToBottom(false);
    setHasUnreadBelow(false);
    addOptimisticRun(task.id, optimisticRun);
    scrollToBottomRef.current();

    try {
      const { run } = await vaelApi.startRun(task.id, {
        prompt: payload.prompt,
        attachmentIds: payload.attachmentIds.length > 0 ? payload.attachmentIds : undefined,
        profileId: payload.profileId,
        agentId: payload.agentId,
        model: payload.model,
        alias: optimisticRun.alias,
        role: payload.role,
        cwdScope: payload.cwdScope,
        nodeId: payload.nodeId,
        permissionMode: payload.permissionMode,
        readOnly: payload.readOnly,
        providerOptions: payload.providerOptions,
        reuseSession: true,
        clientRequestId: optimisticId,
      });
      confirmOptimisticRun(task.id, optimisticId, run);
      void refreshTasks();
      return true;
    } catch (err) {
      removeOptimisticRun(task.id, optimisticId);
      throw err;
    }
  }

  async function handleCancelRun(runId: string) {
    await vaelApi.cancelRun(runId);
    await refreshTasks();
  }

  const handleRetractRun = useCallback(
    async (targetRun: RunRecord) => {
      if (retractingRunId) return;
      setRetractingRunId(targetRun.id);
      try {
        await vaelApi.retractRun(targetRun.id);
        setPrefillPrompt(targetRun.prompt);
        if (targetRun.attachments && targetRun.attachments.length > 0) {
          setPrefillAttachments(targetRun.attachments);
        }
        await refreshTasks();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : t("tasks.detail.undoSend.errorFallback"));
      } finally {
        setRetractingRunId(null);
      }
    },
    [retractingRunId, refreshTasks, t],
  );

  async function handleUpdateActiveRunPermissionMode(
    runId: string,
    nextMode: PermissionMode,
  ): Promise<{ autoApprovedCount: number }> {
    const res = await updateRunPermissionMode(runId, nextMode);
    return { autoApprovedCount: res.autoApprovedCount };
  }

  async function handleQueueMessage(payload: ChatComposerSubmitPayload): Promise<boolean> {
    const res = await vaelApi.enqueueMessage(task.id, {
      prompt: payload.prompt,
      attachmentIds: payload.attachmentIds.length > 0 ? payload.attachmentIds : undefined,
      profileId: payload.profileId,
      agentId: payload.agentId,
      model: payload.model,
      cwdScope: payload.cwdScope,
      nodeId: payload.nodeId,
      permissionMode: payload.permissionMode,
      readOnly: payload.readOnly,
      providerOptions: payload.providerOptions,
    });
    applyTaskSnapshot(res.task);
    if (res.run) {
      void refreshTasks();
    }
    return true;
  }

  async function handleSteerMessage(payload: ChatComposerSubmitPayload): Promise<boolean> {
    const now = Date.now();
    const optimisticId = `${OPTIMISTIC_RUN_ID_PREFIX}${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const redirectedId = activeRun && !isOptimisticRunId(activeRun.id) ? activeRun.id : null;
    const optimisticRun: RunRecord = {
      id: optimisticId,
      taskId: task.id,
      nodeId: payload.nodeId ?? primaryNodeId ?? "",
      parentRunId: null,
      retriedFromRunId: null,
      steeredFromRunId: redirectedId,
      profileId: payload.profileId ?? null,
      alias: payload.profileId ?? "lead",
      role: "lead",
      triggerKind: "user",
      routingSource: payload.profileId ? "user_preset" : "user_selected",
      routingReason: null,
      agentId: payload.agentId,
      model: payload.model,
      cwdScope: payload.cwdScope,
      prompt: payload.prompt,
      attachments: payload.attachments,
      permissionMode: payload.permissionMode,
      readOnly: Boolean(payload.readOnly),
      providerOptions: payload.providerOptions,
      providerSessionId: null,
      providerCursorBefore: null,
      supersededByRewindId: null,
      currentDispatchId: null,
      status: "queued",
      waitingForRunIds: [],
      summary: null,
      transcript: null,
      errorMessage: null,
      interruptedReason: null,
      tokenUsage: null,
      createdAt: now,
      startedAt: null,
      endedAt: null,
    };

    scrollModeRef.current = "following_bottom";
    setShowScrollToBottom(false);
    setHasUnreadBelow(false);
    addOptimisticRun(task.id, optimisticRun);
    scrollToBottomRef.current();

    try {
      const { run } = await vaelApi.steerTask(task.id, {
        prompt: payload.prompt,
        attachmentIds: payload.attachmentIds.length > 0 ? payload.attachmentIds : undefined,
        profileId: payload.profileId,
        agentId: payload.agentId,
        model: payload.model,
        cwdScope: payload.cwdScope,
        nodeId: payload.nodeId,
        permissionMode: payload.permissionMode,
        readOnly: payload.readOnly,
        providerOptions: payload.providerOptions,
        clientRequestId: optimisticId,
      });
      confirmOptimisticRun(task.id, optimisticId, run);
      void refreshTasks();
      return true;
    } catch (err) {
      removeOptimisticRun(task.id, optimisticId);
      throw err;
    }
  }

  async function handlePromoteQueuedToSteer(itemId: string) {
    const res = await vaelApi.steerFromQueuedMessage(task.id, itemId);
    applyTaskSnapshot(res.task);
    void refreshTasks();
    scrollToBottomRef.current();
  }

  async function handleEditQueuedMessage(item: QueuedMessageRecord) {
    const { task: updated } = await vaelApi.deleteQueuedMessage(task.id, item.id);
    applyTaskSnapshot(updated);
    setPrefillPrompt(item.prompt);
    if (item.attachments.length > 0) {
      setPrefillAttachments(item.attachments);
    }
  }

  async function handleDeleteQueuedMessage(itemId: string) {
    const { task: updated } = await vaelApi.deleteQueuedMessage(task.id, itemId);
    applyTaskSnapshot(updated);
  }

  async function handleClearQueuedMessages() {
    const { task: updated } = await vaelApi.clearQueuedMessages(task.id);
    applyTaskSnapshot(updated);
  }

  async function handleResumeQueue() {
    const res = await vaelApi.resumeQueuedMessages(task.id);
    applyTaskSnapshot(res.task);
    if (res.run) {
      void refreshTasks();
      scrollToBottomRef.current();
    }
  }

  async function handleMount(e: React.FormEvent) {
    e.preventDefault();
    if (!repoRef.trim() || isDialogRepoOtherLocalOnly) return;
    setMountBusy(true);
    setMountDialogError(null);
    try {
      const effectiveMode: MountMode = canUseDirectInDialog ? mountMode : "worktree";
      await vaelApi.mountRepo(task.id, {
        repoRef: repoRef.trim(),
        nodeId: primaryNodeId ?? undefined,
        mountMode: effectiveMode,
        baseRef: effectiveMode === "direct" ? undefined : mountBaseRef.trim() || undefined,
        fetchRemote: mountFetchRemote,
      });
      await refreshTasks();
      setRepoRef("");
      setMountBaseRef("");
      setMountDialogPickerOpen(false);
      setMountOpen(false);
    } catch (err) {
      setMountDialogError(err instanceof Error ? err.message : String(err));
    } finally {
      setMountBusy(false);
    }
  }

  async function handleQuickMountRepo(
    slug: string,
    options?: { mountMode?: MountMode; baseRef?: string; fetchRemote?: boolean },
  ) {
    if (mountingSlug) return;
    setMountingSlug(slug);
    try {
      await vaelApi.mountRepo(task.id, {
        repoRef: slug,
        nodeId: primaryNodeId ?? undefined,
        mountMode: options?.mountMode,
        baseRef: options?.baseRef,
        fetchRemote: options?.fetchRemote,
      });
      await refreshTasks();
    } finally {
      setMountingSlug(null);
    }
  }

  async function handleUnmountRepo(mountSlug: string) {
    if (unmountingSlug) return;
    setUnmountingSlug(mountSlug);
    try {
      await vaelApi.unmountRepo(task.id, mountSlug);
      await refreshTasks();
    } finally {
      setUnmountingSlug(null);
    }
  }

  const { timelineItems, mountEventsByRunId } = useMemo(() => {
    const byRun = new Map<string, VaelEvent[]>();
    const standaloneMounts: VaelEvent[] = [];

    for (const ev of mountEvents) {
      const ownerRun = ev.runId ? task.runs.find((r) => r.id === ev.runId) : undefined;
      if (ownerRun) {
        const list = byRun.get(ownerRun.id) ?? [];
        list.push(ev);
        byRun.set(ownerRun.id, list);
      } else {
        standaloneMounts.push(ev);
      }
    }

    const groupedChains = groupRunsIntoTimelineTree(task.runs);
    const items: Array<
      | {
          kind: "run";
          ts: number;
          rootRunId: string;
          run: RunRecord;
          attempts: [RunRecord, ...RunRecord[]];
          delegatedChildren: GroupedRunChain[];
          prevRun: RunRecord | null;
        }
      | { kind: "mount_event"; ts: number; event: VaelEvent }
    > = [];
    // Review runs sit between top-level turns; a change of agent or model is only
    // meaningful between top-level turns, so children never count as the previous turn.
    let prevTopLevelRun: RunRecord | null = null;
    for (const chain of groupedChains) {
      items.push({
        kind: "run",
        ts: chain.ts,
        rootRunId: chain.rootRunId,
        run: chain.run,
        attempts: chain.attempts,
        delegatedChildren: chain.delegatedChildren,
        prevRun: prevTopLevelRun,
      });
      if (!chain.run.parentRunId) prevTopLevelRun = chain.run;
    }
    for (const ev of standaloneMounts) {
      items.push({ kind: "mount_event", ts: ev.createdAt, event: ev });
    }
    items.sort((a, b) => a.ts - b.ts);
    return { timelineItems: items, mountEventsByRunId: byRun };
  }, [task.runs, mountEvents]);

  type TimelineItem = (typeof timelineItems)[number];

  const getTimelineItemKey = useCallback(
    (item: TimelineItem): string =>
      item.kind === "run" ? `run:${item.rootRunId}` : `ev:${item.event.seq}`,
    [],
  );

  const prevChunksRef = useRef<TimelineChunk<TimelineItem>[]>([]);
  const timelineChunks = useMemo(() => {
    const next = buildStableTimelineChunks(
      timelineItems,
      getTimelineItemKey,
      prevChunksRef.current,
    );
    prevChunksRef.current = next;
    return next;
  }, [timelineItems, getTimelineItemKey]);

  // Deterministically detect a true head-prepend render (older turns inserted at index 0)
  // so `useLayoutEffect` can preserve the exact viewport scroll position before paint.
  const firstTimelineItem = timelineItems[0];
  const lastTimelineItem =
    timelineItems.length > 0 ? timelineItems[timelineItems.length - 1] : undefined;
  const firstItemKey = firstTimelineItem ? getTimelineItemKey(firstTimelineItem) : null;
  const lastItemKey = lastTimelineItem ? getTimelineItemKey(lastTimelineItem) : null;
  const isPrependRender =
    prevTimelineCountRef.current > 0 &&
    timelineItems.length > prevTimelineCountRef.current &&
    firstItemKey !== null &&
    firstItemKey !== prevFirstItemKeyRef.current &&
    lastItemKey !== null &&
    lastItemKey === prevLastItemKeyRef.current;

  const syncVisibleRunIds = useCallback(() => {
    const scrollEl = timelineScrollRef.current;
    if (!scrollEl || timelineItems.length === 0) {
      setVisibleRunIds((prev) => (prev.size === 0 ? prev : new Set()));
      return;
    }
    const containerRect = scrollEl.getBoundingClientRect();
    const nodes = scrollEl.querySelectorAll<HTMLElement>("[data-timeline-run-id]");
    const next = new Set<string>();
    for (const node of nodes) {
      const rect = node.getBoundingClientRect();
      if (rect.bottom >= containerRect.top && rect.top <= containerRect.bottom) {
        const id = node.dataset.timelineRunId;
        if (id) next.add(id);
      }
    }
    setVisibleRunIds((prev) => {
      if (prev.size === next.size) {
        let identical = true;
        for (const id of next) {
          if (!prev.has(id)) {
            identical = false;
            break;
          }
        }
        if (identical) return prev;
      }
      return next;
    });
  }, [timelineItems.length]);

  const scheduleSyncVisibleRunIds = useCallback(() => {
    if (visibleSyncRafRef.current !== null) return;
    visibleSyncRafRef.current = window.requestAnimationFrame(() => {
      visibleSyncRafRef.current = null;
      syncVisibleRunIds();
    });
  }, [syncVisibleRunIds]);

  const handleLoadOlder = useCallback(
    async (upToRunId?: string) => {
      if (loadingOlderRuns) return 0;
      const scrollEl = timelineScrollRef.current;
      if (scrollEl) {
        lastScrollHeightRef.current = scrollEl.scrollHeight;
      }
      return await loadOlderRuns(task.id, upToRunId ? { upToRunId } : undefined);
    },
    [loadingOlderRuns, loadOlderRuns, task.id],
  );

  const REATTACH_BOTTOM_THRESHOLD_PX = 28;
  const SHOW_JUMP_BOTTOM_THRESHOLD_PX = 120;
  const UPWARD_DETACH_IGNORE_BOTTOM_PX = 20;
  const USER_GESTURE_REATTACH_WINDOW_MS = 400;

  activeRunRef.current = Boolean(activeRun);

  const getDistanceFromBottom = useCallback(() => {
    const el = timelineScrollRef.current;
    if (!el) return 0;
    return Math.max(0, el.scrollHeight - (el.scrollTop + el.clientHeight));
  }, []);

  const cancelPendingFollowFrames = useCallback(() => {
    if (followRafRef.current !== null) {
      window.cancelAnimationFrame(followRafRef.current);
      followRafRef.current = null;
    }
    if (dampedFollowRafRef.current !== null) {
      window.cancelAnimationFrame(dampedFollowRafRef.current);
      dampedFollowRafRef.current = null;
    }
  }, []);

  const markProgrammaticScroll = useCallback(() => {
    isProgrammaticScrollRef.current = true;
    if (programmaticScrollTimerRef.current !== null) {
      window.clearTimeout(programmaticScrollTimerRef.current);
    }
    programmaticScrollTimerRef.current = window.setTimeout(() => {
      isProgrammaticScrollRef.current = false;
      programmaticScrollTimerRef.current = null;
    }, 120);
  }, []);

  const snapToBottomSync = useCallback(() => {
    cancelPendingFollowFrames();
    const el = timelineScrollRef.current;
    if (!el) return;
    markProgrammaticScroll();
    el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
    prevScrollTopRef.current = el.scrollTop;
    lastScrollHeightRef.current = el.scrollHeight;
  }, [cancelPendingFollowFrames, markProgrammaticScroll]);

  const scheduleDampedFollowToBottom = useCallback(() => {
    if (dampedFollowRafRef.current !== null) return;
    dampedFollowLastTsRef.current = performance.now();
    const step = (now: number) => {
      dampedFollowRafRef.current = null;
      if (scrollModeRef.current !== "following_bottom") return;
      const el = timelineScrollRef.current;
      if (!el) return;
      const dtMs = now - dampedFollowLastTsRef.current;
      dampedFollowLastTsRef.current = now;
      const targetTop = Math.max(0, el.scrollHeight - el.clientHeight);
      const { nextScrollTop, settled } = computeDampedFollowScrollTop({
        currentScrollTop: el.scrollTop,
        targetScrollTop: targetTop,
        dtMs,
      });
      if (Math.abs(nextScrollTop - el.scrollTop) > 0.25) {
        markProgrammaticScroll();
        el.scrollTop = nextScrollTop;
        prevScrollTopRef.current = el.scrollTop;
        lastScrollHeightRef.current = el.scrollHeight;
      }
      if (!settled && scrollModeRef.current === "following_bottom") {
        dampedFollowRafRef.current = window.requestAnimationFrame(step);
      }
    };
    dampedFollowRafRef.current = window.requestAnimationFrame(step);
  }, [markProgrammaticScroll]);

  const scrollToBottomImmediate = useCallback(() => {
    cancelPendingFollowFrames();
    followRafRef.current = window.requestAnimationFrame(() => {
      followRafRef.current = null;
      if (scrollModeRef.current !== "following_bottom") return;
      if (timelineScrollRef.current) {
        snapToBottomSync();
      } else {
        markProgrammaticScroll();
        bottomRef.current?.scrollIntoView({ behavior: "auto", block: "end" });
      }
      syncVisibleRunIds();
    });
  }, [cancelPendingFollowFrames, markProgrammaticScroll, snapToBottomSync, syncVisibleRunIds]);

  scrollToBottomRef.current = scrollToBottomImmediate;

  // Pre-paint layout invariant:
  // 1. While `!detailLoaded`, never anchor or record heights on the loading placeholder.
  // 2. On head prepend (`Load earlier turns`), shift `scrollTop` by the exact height delta
  //    synchronously before paint so the viewport never jumps by even a pixel.
  // 3. Whenever in `following_bottom` mode (and not awaiting a deep-link jump), snap
  //    synchronously to the bottom before paint so initial load, hydration, new turns,
  //    decisions, and late layout updates are absorbed in the same frame.
  useLayoutEffect(() => {
    const el = timelineScrollRef.current;
    if (!detailLoaded) {
      prevTimelineCountRef.current = 0;
      prevFirstItemKeyRef.current = null;
      prevLastItemKeyRef.current = null;
      lastScrollHeightRef.current = 0;
      return;
    }

    prevTimelineCountRef.current = timelineItems.length;
    prevFirstItemKeyRef.current = firstItemKey;
    prevLastItemKeyRef.current = lastItemKey;

    if (!el) return;

    if (isPrependRender) {
      const delta = el.scrollHeight - lastScrollHeightRef.current;
      if (delta > 0) {
        suppressUnreadOnPrependRef.current = true;
        markProgrammaticScroll();
        el.scrollTop += delta;
        prevScrollTopRef.current = el.scrollTop;
      }
      lastScrollHeightRef.current = el.scrollHeight;
      syncVisibleRunIds();
      return;
    }

    const hasPendingDeepLink = Boolean(
      scrollModeRef.current === "pending_target_run" ||
        (targetRunId && selectedTaskId === task.id) ||
        (timelineFocusTarget && timelineFocusTarget.taskId === task.id),
    );
    if (
      !hasPendingDeepLink &&
      scrollModeRef.current === "following_bottom" &&
      performance.now() >= detailsToggleSuppressedUntilRef.current
    ) {
      snapToBottomSync();
    } else {
      lastScrollHeightRef.current = el.scrollHeight;
    }

    syncVisibleRunIds();
  }, [
    detailLoaded,
    task.id,
    selectedTaskId,
    targetRunId,
    timelineFocusTarget,
    timelineItems,
    firstItemKey,
    lastItemKey,
    isPrependRender,
    markProgrammaticScroll,
    snapToBottomSync,
    syncVisibleRunIds,
  ]);

  const enterFollowing = useCallback(() => {
    scrollModeRef.current = "following_bottom";
    readingAnchorRef.current = null;
    setShowScrollToBottom(false);
    setHasUnreadBelow(false);
    if (timelineScrollRef.current) {
      snapToBottomSync();
      syncVisibleRunIds();
    } else {
      scrollToBottomImmediate();
    }
  }, [snapToBottomSync, syncVisibleRunIds, scrollToBottomImmediate]);

  const detachFromBottom = useCallback(() => {
    scrollModeRef.current = "user_reading";
    cancelPendingFollowFrames();
    const scrollEl = timelineScrollRef.current;
    if (scrollEl) {
      readingAnchorRef.current = captureReadingAnchor(scrollEl);
    }
    const dist = getDistanceFromBottom();
    setShowScrollToBottom(dist > SHOW_JUMP_BOTTOM_THRESHOLD_PX);
  }, [cancelPendingFollowFrames, getDistanceFromBottom]);

  anchorOnPreviewOpenRef.current = () => {
    const scrollEl = timelineScrollRef.current;
    if (!scrollEl) return;
    const recent = lastTimelinePointerTargetRef.current;
    const pointerTarget =
      recent && performance.now() - recent.at < 800 && recent.element.isConnected
        ? recent.element
        : null;
    const activeTarget =
      document.activeElement instanceof HTMLElement && scrollEl.contains(document.activeElement)
        ? document.activeElement
        : null;
    const target = pointerTarget && scrollEl.contains(pointerTarget) ? pointerTarget : activeTarget;
    if (!target) return;

    if (scrollModeRef.current === "user_reading") {
      readingAnchorRef.current = captureReadingAnchor(scrollEl, target);
      return;
    }

    if (scrollModeRef.current === "following_bottom") {
      const containerRect = scrollEl.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      const overflows = scrollEl.scrollHeight > scrollEl.clientHeight + 40;
      const inUpperPortion = targetRect.top - containerRect.top < containerRect.height * 0.65;
      // When idle or when clicking a citation/tool card in the upper portion of a tall view,
      // anchor on that clicked block so opening the side preview never pushes it out of view.
      if (overflows && (!activeRunRef.current || inUpperPortion)) {
        readingAnchorRef.current = captureReadingAnchor(scrollEl, target);
        scrollModeRef.current = "user_reading";
        cancelPendingFollowFrames();
        const dist = getDistanceFromBottom();
        setShowScrollToBottom(dist > SHOW_JUMP_BOTTOM_THRESHOLD_PX);
      }
    }
  };

  const handleAboveViewportChunkShift = useCallback(
    (deltaPx: number) => {
      const el = timelineScrollRef.current;
      if (!el || deltaPx === 0) return;
      markProgrammaticScroll();
      const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
      el.scrollTop = Math.max(0, Math.min(maxTop, el.scrollTop + deltaPx));
      prevScrollTopRef.current = el.scrollTop;
      lastScrollHeightRef.current = el.scrollHeight;
    },
    [markProgrammaticScroll],
  );

  // Explicit user-intent listeners (wheel, touch, scrollbar pointer drag, keyboard nav, <details> toggle)
  useEffect(() => {
    const scrollEl = timelineScrollRef.current;
    if (!scrollEl) return;

    let touchStartY: number | null = null;
    let dismissedKeyboardThisTouch = false;

    const detachImmediately = () => {
      scrollModeRef.current = "user_reading";
      isProgrammaticScrollRef.current = false;
      cancelPendingFollowFrames();
      readingAnchorRef.current = captureReadingAnchor(scrollEl);
    };

    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0) {
        detachImmediately();
      } else if (e.deltaY > 0) {
        lastUserDownwardGestureAtRef.current = performance.now();
      }
    };

    const onTouchStart = (e: TouchEvent) => {
      touchStartY = e.touches[0]?.clientY ?? null;
      dismissedKeyboardThisTouch = false;
    };

    const onTouchMove = (e: TouchEvent) => {
      if (touchStartY === null) return;
      const currentY = e.touches[0]?.clientY ?? touchStartY;
      const deltaY = currentY - touchStartY;
      // Finger dragging down scrolls viewport upward toward earlier messages
      if (deltaY > 6) {
        detachImmediately();
      } else if (-deltaY > 6) {
        lastUserDownwardGestureAtRef.current = performance.now();
      }
      if (!dismissedKeyboardThisTouch && Math.abs(deltaY) > 12 && isVirtualKeyboardOpen()) {
        dismissedKeyboardThisTouch = true;
        dismissVirtualKeyboard();
      }
    };

    const onTouchEnd = () => {
      touchStartY = null;
      dismissedKeyboardThisTouch = false;
    };

    const onPointerDown = (e: PointerEvent) => {
      // Covers native scrollbar thumb dragging in either direction
      lastUserDownwardGestureAtRef.current = performance.now();
      if (e.target instanceof HTMLElement) {
        lastTimelinePointerTargetRef.current = {
          element: e.target,
          at: performance.now(),
        };
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "PageUp" || e.key === "Home" || e.key === "ArrowUp") {
        detachImmediately();
      } else if (
        e.key === "PageDown" ||
        e.key === "End" ||
        e.key === "ArrowDown" ||
        e.key === " "
      ) {
        lastUserDownwardGestureAtRef.current = performance.now();
      }
    };

    const onDetailsToggleCapture = (e: Event) => {
      const target = e.target;
      if (!(target instanceof HTMLDetailsElement)) return;
      const anchor = target.closest<HTMLElement>("[data-timeline-run-id]");
      const anchors = scrollEl.querySelectorAll<HTMLElement>("[data-timeline-run-id]");
      const lastAnchor = anchors.length > 0 ? anchors[anchors.length - 1] : null;
      // If user expands/collapses a historical Reasoning/Tool block (or when idle), do not yank them to bottom
      if (!activeRunRef.current || (anchor && lastAnchor && anchor !== lastAnchor)) {
        detailsToggleSuppressedUntilRef.current = performance.now() + 260;
      }
    };

    scrollEl.addEventListener("wheel", onWheel, { passive: true });
    scrollEl.addEventListener("touchstart", onTouchStart, { passive: true });
    scrollEl.addEventListener("touchmove", onTouchMove, { passive: true });
    scrollEl.addEventListener("touchend", onTouchEnd, { passive: true });
    scrollEl.addEventListener("pointerdown", onPointerDown, { capture: true, passive: true });
    scrollEl.addEventListener("keydown", onKeyDown);
    scrollEl.addEventListener("toggle", onDetailsToggleCapture, true);

    return () => {
      scrollEl.removeEventListener("wheel", onWheel);
      scrollEl.removeEventListener("touchstart", onTouchStart);
      scrollEl.removeEventListener("touchmove", onTouchMove);
      scrollEl.removeEventListener("touchend", onTouchEnd);
      scrollEl.removeEventListener("pointerdown", onPointerDown, true);
      scrollEl.removeEventListener("keydown", onKeyDown);
      scrollEl.removeEventListener("toggle", onDetailsToggleCapture, true);
    };
  }, [cancelPendingFollowFrames]);

  // Single persistent ResizeObserver keeps the bottom frontier (in `following_bottom`
  // mode), bottom-edge viewport alignment across mobile keyboard open/close, and the
  // captured block-level reading anchor (in `user_reading` mode) pinned synchronously
  // before paint during streaming growth, step collapses, inspector resizes, or reflows.
  useEffect(() => {
    const scrollEl = timelineScrollRef.current;
    const innerEl = timelineInnerRef.current;
    if (!scrollEl || !innerEl || typeof ResizeObserver === "undefined") return;

    let prevInnerHeight = innerEl.offsetHeight;
    let prevInnerWidth = innerEl.clientWidth;
    lastInnerWidthRef.current = prevInnerWidth;
    lastClientHeightRef.current = scrollEl.clientHeight;

    const reconcileClientHeight = () => {
      const nextClientHeight = scrollEl.clientHeight;
      const prevClientHeight = lastClientHeightRef.current;
      if (prevClientHeight <= 0 || Math.abs(nextClientHeight - prevClientHeight) <= 0.5) {
        lastClientHeightRef.current = nextClientHeight;
        return false;
      }
      lastClientHeightRef.current = nextClientHeight;
      lastScrollHeightRef.current = scrollEl.scrollHeight;

      if (scrollModeRef.current === "following_bottom") {
        snapToBottomSync();
        scheduleSyncVisibleRunIds();
        return true;
      }

      const compensated = computeClientHeightScrollCompensation({
        prevClientHeight,
        nextClientHeight,
        scrollTop: scrollEl.scrollTop,
        scrollHeight: scrollEl.scrollHeight,
        mode: scrollModeRef.current,
      });
      if (compensated !== null) {
        markProgrammaticScroll();
        scrollEl.scrollTop = compensated;
        prevScrollTopRef.current = scrollEl.scrollTop;
        if (scrollModeRef.current === "user_reading") {
          readingAnchorRef.current = captureReadingAnchor(scrollEl);
        }
      }
      const dist = getDistanceFromBottom();
      setShowScrollToBottom(dist > SHOW_JUMP_BOTTOM_THRESHOLD_PX);
      scheduleSyncVisibleRunIds();
      return true;
    };

    const ro = new ResizeObserver(() => {
      const nextInnerHeight = innerEl.offsetHeight;
      const nextInnerWidth = innerEl.clientWidth;
      const widthChanged = Math.abs(nextInnerWidth - prevInnerWidth) > 0.5;
      const contentHeightChanged = Math.abs(nextInnerHeight - prevInnerHeight) > 0.5;
      const contentGrew = nextInnerHeight > prevInnerHeight + 1;
      prevInnerHeight = nextInnerHeight;
      prevInnerWidth = nextInnerWidth;
      lastInnerWidthRef.current = nextInnerWidth;
      lastScrollHeightRef.current = scrollEl.scrollHeight;

      const clientHeightChanged = !widthChanged && reconcileClientHeight();
      if (widthChanged) {
        lastClientHeightRef.current = scrollEl.clientHeight;
      }

      const now = performance.now();
      if (!widthChanged && !clientHeightChanged && now < detailsToggleSuppressedUntilRef.current) {
        return;
      }

      if (suppressUnreadOnPrependRef.current) {
        suppressUnreadOnPrependRef.current = false;
        const dist = getDistanceFromBottom();
        setShowScrollToBottom(
          scrollModeRef.current !== "following_bottom" && dist > SHOW_JUMP_BOTTOM_THRESHOLD_PX,
        );
        return;
      }

      if (scrollModeRef.current === "following_bottom") {
        const dist = getDistanceFromBottom();
        if (dist > 1) {
          if (
            !widthChanged &&
            !clientHeightChanged &&
            contentGrew &&
            activeRunRef.current &&
            !prefersReducedMotion() &&
            dist <= 240
          ) {
            scheduleDampedFollowToBottom();
          } else {
            snapToBottomSync();
          }
        }
        if (widthChanged) {
          scheduleSyncVisibleRunIds();
        }
      } else {
        if (widthChanged) {
          if (!readingAnchorRef.current) {
            readingAnchorRef.current = captureReadingAnchor(scrollEl);
          }
          if (restoreReadingAnchor(scrollEl, readingAnchorRef.current)) {
            markProgrammaticScroll();
            prevScrollTopRef.current = scrollEl.scrollTop;
          }
          scheduleSyncVisibleRunIds();
        } else if (!clientHeightChanged && contentHeightChanged && readingAnchorRef.current) {
          // Same-width content collapse/expansion (e.g. LiveWorkSpine folding or settling
          // above the reading position): pin the active reading block synchronously pre-paint.
          // Changes strictly below the anchor leave its viewport top untouched (no-op).
          if (restoreReadingAnchor(scrollEl, readingAnchorRef.current)) {
            markProgrammaticScroll();
            prevScrollTopRef.current = scrollEl.scrollTop;
            scheduleSyncVisibleRunIds();
          }
        }
        const dist = getDistanceFromBottom();
        setShowScrollToBottom(dist > SHOW_JUMP_BOTTOM_THRESHOLD_PX);
        if (!widthChanged && !clientHeightChanged && contentGrew && activeRunRef.current) {
          setHasUnreadBelow(true);
        }
      }
    });

    let viewportSyncRaf: number | null = null;
    const onViewportSync = () => {
      if (viewportSyncRaf !== null) window.cancelAnimationFrame(viewportSyncRaf);
      viewportSyncRaf = window.requestAnimationFrame(() => {
        viewportSyncRaf = null;
        reconcileClientHeight();
      });
    };

    ro.observe(innerEl);
    ro.observe(scrollEl);
    window.addEventListener(VIEWPORT_SYNC_EVENT, onViewportSync);
    return () => {
      ro.disconnect();
      window.removeEventListener(VIEWPORT_SYNC_EVENT, onViewportSync);
      if (viewportSyncRaf !== null) {
        window.cancelAnimationFrame(viewportSyncRaf);
      }
    };
  }, [
    getDistanceFromBottom,
    markProgrammaticScroll,
    scheduleDampedFollowToBottom,
    scheduleSyncVisibleRunIds,
    snapToBottomSync,
  ]);

  const handleTimelineScroll = useCallback(() => {
    const el = timelineScrollRef.current;
    if (!el) return;
    const innerEl = timelineInnerRef.current;
    const currentTop = el.scrollTop;
    const dist = getDistanceFromBottom();
    const wasScrollingUp = currentTop < prevScrollTopRef.current - 1;
    const wasScrollingDown = currentTop > prevScrollTopRef.current + 1;
    prevScrollTopRef.current = currentTop;

    // If a width, container-height, or content-shrink change caused the browser to
    // clamp `scrollTop` before ResizeObserver ran, never treat it as a user scroll
    // gesture or overwrite the reading anchor.
    const widthPendingReflow = Boolean(
      innerEl &&
        lastInnerWidthRef.current > 0 &&
        Math.abs(innerEl.clientWidth - lastInnerWidthRef.current) > 0.5,
    );
    const layoutClampPending = isLayoutClampScrollEvent({
      prevClientHeight: lastClientHeightRef.current,
      nextClientHeight: el.clientHeight,
      prevScrollHeight: lastScrollHeightRef.current,
      nextScrollHeight: el.scrollHeight,
      currentScrollTop: currentTop,
    });
    const reflowPending = widthPendingReflow || layoutClampPending;

    const now = performance.now();

    if (!isProgrammaticScrollRef.current && !reflowPending) {
      if (wasScrollingUp && dist > UPWARD_DETACH_IGNORE_BOTTOM_PX) {
        scrollModeRef.current = "user_reading";
      } else if (
        shouldReattachToBottom({
          wasScrollingUp,
          wasScrollingDown,
          distanceFromBottom: dist,
          reattachThresholdPx: REATTACH_BOTTOM_THRESHOLD_PX,
          msSinceDownwardGesture: now - lastUserDownwardGestureAtRef.current,
          gestureWindowMs: USER_GESTURE_REATTACH_WINDOW_MS,
        })
      ) {
        scrollModeRef.current = "following_bottom";
        readingAnchorRef.current = null;
        setHasUnreadBelow(false);
      }

      if (scrollModeRef.current === "user_reading") {
        readingAnchorRef.current = captureReadingAnchor(el);
      }
    }

    setShowScrollToBottom(
      scrollModeRef.current !== "following_bottom" && dist > SHOW_JUMP_BOTTOM_THRESHOLD_PX,
    );
    scheduleSyncVisibleRunIds();
    if (
      currentTop <= 48 &&
      wasScrollingUp &&
      scrollModeRef.current !== "following_bottom" &&
      !isProgrammaticScrollRef.current &&
      !reflowPending &&
      detailLoaded &&
      hasMoreRuns &&
      !loadingOlderRuns
    ) {
      void handleLoadOlder();
    }
  }, [
    getDistanceFromBottom,
    scheduleSyncVisibleRunIds,
    detailLoaded,
    hasMoreRuns,
    loadingOlderRuns,
    handleLoadOlder,
  ]);

  const scrollDomItemIntoView = useCallback(
    (itemKey: string, highlightId: string): boolean => {
      const scrollEl = timelineScrollRef.current;
      if (!scrollEl) return false;
      const candidates = scrollEl.querySelectorAll<HTMLElement>("[data-timeline-item-key]");
      let targetEl: HTMLElement | null = null;
      for (const el of candidates) {
        if (el.dataset.timelineItemKey === itemKey) {
          targetEl = el;
          break;
        }
      }
      if (!targetEl) return false;
      detachFromBottom();
      markProgrammaticScroll();
      targetEl.scrollIntoView({ behavior: "auto", block: "start" });
      prevScrollTopRef.current = scrollEl.scrollTop;
      const actualOffset = Math.max(
        0,
        targetEl.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top,
      );
      readingAnchorRef.current = createElementTopAnchor(targetEl, itemKey, actualOffset);
      setShowScrollToBottom(getDistanceFromBottom() > SHOW_JUMP_BOTTOM_THRESHOLD_PX);
      syncVisibleRunIds();
      triggerRunHighlight(highlightId);
      return true;
    },
    [
      detachFromBottom,
      markProgrammaticScroll,
      getDistanceFromBottom,
      syncVisibleRunIds,
      triggerRunHighlight,
    ],
  );

  // Fulfill a jump whose target chunk was collapsed offscreen and just got force-mounted.
  useLayoutEffect(() => {
    if (!pinnedJumpChunkId) return;
    const pending = pendingDomJumpRef.current;
    if (!pending) return;
    if (scrollDomItemIntoView(pending.itemKey, pending.highlightId)) {
      pendingDomJumpRef.current = null;
      if (pinnedJumpClearTimerRef.current !== null) {
        window.clearTimeout(pinnedJumpClearTimerRef.current);
      }
      pinnedJumpClearTimerRef.current = window.setTimeout(() => {
        pinnedJumpClearTimerRef.current = null;
        setPinnedJumpChunkId(null);
      }, 300);
    }
  }, [pinnedJumpChunkId, scrollDomItemIntoView]);

  const scrollToTimelineRun = useCallback(
    (requestedRunId: string) => {
      const requested = loadedRunsById.get(requestedRunId);
      const runId =
        requested?.triggerKind === "counsel"
          ? (requested.parentRunId ?? requestedRunId)
          : requestedRunId;
      const matched = timelineItems.find(
        (it) => it.kind === "run" && chainContainsRunId(it, runId),
      );
      if (!matched) return false;
      const itemKey = getTimelineItemKey(matched);
      const highlightTarget = matched.kind === "run" ? matched.run.id : runId;

      if (scrollDomItemIntoView(itemKey, highlightTarget)) {
        return true;
      }

      // Target lives inside an offscreen collapsed chunk — pin that chunk so it mounts
      // on the next commit and `useLayoutEffect` scrolls directly to it.
      const chunkId = findChunkIdForItemKey(timelineChunks, itemKey);
      if (!chunkId) return false;
      detachFromBottom();
      pendingDomJumpRef.current = { itemKey, highlightId: highlightTarget };
      setPinnedJumpChunkId(chunkId);
      return true;
    },
    [
      timelineItems,
      timelineChunks,
      loadedRunsById,
      getTimelineItemKey,
      scrollDomItemIntoView,
      detachFromBottom,
    ],
  );

  const handleJumpToRun = useCallback(
    (runId: string) => {
      if (scrollToTimelineRun(runId)) return;
      detachFromBottom();
      pendingJumpRunIdRef.current = runId;
      void handleLoadOlder(runId);
    },
    [scrollToTimelineRun, detachFromBottom, handleLoadOlder],
  );

  // Synchronously fulfill deep-links (?task=<id>&run=<runId>), external focus jumps,
  // and pending scrubber jumps before paint once detail is hydrated.
  useLayoutEffect(() => {
    if (!detailLoaded) return;

    if (timelineFocusTarget && timelineFocusTarget.taskId === task.id) {
      const requestedId = timelineFocusTarget.runId;
      scrollModeRef.current = "pending_target_run";
      clearTimelineFocusTarget();
      if (!scrollToTimelineRun(requestedId)) {
        if (hasMoreRuns) {
          pendingJumpRunIdRef.current = requestedId;
          void handleLoadOlder(requestedId);
        } else {
          scrollModeRef.current = "following_bottom";
          snapToBottomSync();
        }
      }
      return;
    }

    if (targetRunId && selectedTaskId === task.id && targetRunNonce >= 0) {
      scrollModeRef.current = "pending_target_run";
      if (scrollToTimelineRun(targetRunId)) {
        clearTargetRunId();
      } else if (hasMoreRuns) {
        pendingJumpRunIdRef.current = targetRunId;
        clearTargetRunId();
        void handleLoadOlder(targetRunId);
      } else {
        clearTargetRunId();
        scrollModeRef.current = "following_bottom";
        snapToBottomSync();
      }
      return;
    }

    const pendingId = pendingJumpRunIdRef.current;
    if (pendingId && scrollToTimelineRun(pendingId)) {
      pendingJumpRunIdRef.current = null;
    }
  }, [
    detailLoaded,
    task.id,
    selectedTaskId,
    targetRunId,
    targetRunNonce,
    timelineFocusTarget,
    hasMoreRuns,
    clearTimelineFocusTarget,
    clearTargetRunId,
    scrollToTimelineRun,
    handleLoadOlder,
    snapToBottomSync,
  ]);

  // Track unread-below indicator when new turns/decisions append while user is reading earlier history
  useEffect(() => {
    if (!detailLoaded) {
      prevLastRunIdRef.current = null;
      prevDecisionCountRef.current = 0;
      return;
    }
    const latestRunId = task.runs[task.runs.length - 1]?.id ?? null;
    const isInitialHydrated =
      prevLastRunIdRef.current === null && prevDecisionCountRef.current === 0;
    const appendedNewRun =
      !isInitialHydrated && latestRunId !== null && latestRunId !== prevLastRunIdRef.current;
    const appendedNewDecision =
      !isInitialHydrated && task.decisions.length > prevDecisionCountRef.current;

    prevLastRunIdRef.current = latestRunId;
    prevDecisionCountRef.current = task.decisions.length;

    if (
      (appendedNewRun || appendedNewDecision) &&
      !isPrependRender &&
      scrollModeRef.current !== "following_bottom"
    ) {
      setHasUnreadBelow(true);
      setShowScrollToBottom(getDistanceFromBottom() > SHOW_JUMP_BOTTOM_THRESHOLD_PX);
    }
    scheduleSyncVisibleRunIds();
  }, [
    detailLoaded,
    task.runs,
    task.decisions.length,
    isPrependRender,
    getDistanceFromBottom,
    scheduleSyncVisibleRunIds,
  ]);

  const handleCopyTaskLink = useCallback(() => {
    if (!navigator.clipboard) return;
    const url = `${window.location.origin}/?task=${encodeURIComponent(task.id)}`;
    void navigator.clipboard.writeText(url).then(() => {
      setCopiedTaskLink(true);
      window.setTimeout(() => setCopiedTaskLink(false), 1500);
    });
  }, [task.id]);

  const describeAdviserError = useCallback(
    (answer: CounselAnswerRecord) => {
      const run = loadedRunsById.get(answer.runId);
      return parseRunErrorMessage(
        run?.errorMessage ?? answer.errorMessage,
        "failed",
        run?.interruptedReason,
        t,
      ).summary;
    },
    [loadedRunsById, t],
  );
  const renderAdviserActivity = useCallback(
    (run: RunRecord) => (
      <RunTranscriptTimeline
        run={run}
        blocks={getTranscriptBlocks(run.transcript, run.summary ?? undefined)}
        runMountEvents={EMPTY_EVENTS}
        isStreaming={false}
        idlePlaceholder=""
        taskId={run.taskId}
        baseDir={run.cwdScope}
        onOpenFile={handleOpenFilePreview}
        onOpenToolOutput={handleOpenToolOutputPreview}
        onOpenInspectorTool={onOpenInspectorTool}
        knownFileRefs={knownFileRefs}
        mountedSlugs={activeMountSlugs}
        skillPathByNamespacedName={skillPathByNamespacedName}
      />
    ),
    [
      handleOpenFilePreview,
      handleOpenToolOutputPreview,
      onOpenInspectorTool,
      knownFileRefs,
      activeMountSlugs,
      skillPathByNamespacedName,
    ],
  );
  // Pin chunks holding interactive state (open Counsel form, edited turn, or active jump target)
  // so they are never collapsed while offscreen in very long histories.
  const editingRunId = editingTurn?.run.id ?? null;
  const editingTimelineIndex = useMemo(() => {
    if (!editingRunId) return -1;
    return timelineItems.findIndex(
      (it) =>
        it.kind === "run" &&
        (it.run.id === editingRunId || it.attempts.some((a) => a.id === editingRunId)),
    );
  }, [editingRunId, timelineItems]);

  const pinnedChunkIds = useMemo(() => {
    const pinned = new Set<string>();
    if (pinnedJumpChunkId) pinned.add(pinnedJumpChunkId);
    if (seekingOnRunId) {
      const seekingItem = timelineItems.find(
        (it) => it.kind === "run" && it.run.id === seekingOnRunId,
      );
      if (seekingItem) {
        const cid = findChunkIdForItemKey(timelineChunks, getTimelineItemKey(seekingItem));
        if (cid) pinned.add(cid);
      }
    }
    if (editingTimelineIndex >= 0) {
      const editingItem = timelineItems[editingTimelineIndex];
      if (editingItem) {
        const cid = findChunkIdForItemKey(timelineChunks, getTimelineItemKey(editingItem));
        if (cid) pinned.add(cid);
      }
    }
    return pinned;
  }, [
    pinnedJumpChunkId,
    seekingOnRunId,
    editingTimelineIndex,
    timelineItems,
    timelineChunks,
    getTimelineItemKey,
  ]);

  const renderTimelineItem = useCallback(
    (item: (typeof timelineItems)[number], index: number) => {
      const isEditingThisTurn = editingTimelineIndex !== -1 && index === editingTimelineIndex;
      const isSupersededByEdit = editingTimelineIndex !== -1 && index > editingTimelineIndex;
      const showEditRewindBoundary =
        editingTimelineIndex !== -1 && index === editingTimelineIndex + 1;

      if (item.kind === "mount_event") {
        const itemKey = getTimelineItemKey(item);
        return (
          <div
            key={itemKey}
            className={styles.virtualItem}
            data-timeline-item-key={itemKey}
            data-superseded-preview={isSupersededByEdit ? "true" : undefined}
          >
            {showEditRewindBoundary && (
              <div className={styles.editRewindBoundary}>{t("tasks.detail.editing.boundary")}</div>
            )}
            <WorkspaceMountEventCard
              event={item.event}
              skillPathByNamespacedName={skillPathByNamespacedName}
              onOpenFile={handleOpenFilePreview}
              onOpenInspectorTool={onOpenInspectorTool}
            />
          </div>
        );
      }

      const run = item.run;
      const rewindRecord =
        rewindByReplacementRunId.get(item.rootRunId) ??
        rewindByReplacementRunId.get(run.id) ??
        null;
      const canUndoRewind = Boolean(
        !isClosed &&
          rewindRecord &&
          rewindRecord.id === latestActiveRewindId &&
          latestTopLevelRunId !== null &&
          item.attempts.some((attempt) => attempt.id === latestTopLevelRunId),
      );
      const itemKey = getTimelineItemKey(item);
      return (
        <div
          key={itemKey}
          className={`${styles.virtualItem} ${styles.turnAnchor}`}
          data-timeline-item-key={itemKey}
          data-timeline-run-id={!run.parentRunId ? run.id : undefined}
          data-highlighted={highlightedRunId === run.id ? "true" : "false"}
          data-superseded-preview={isSupersededByEdit ? "true" : undefined}
        >
          {showEditRewindBoundary && (
            <div className={styles.editRewindBoundary}>{t("tasks.detail.editing.boundary")}</div>
          )}
          <RunTurn
            attempts={item.attempts}
            delegatedChildren={item.delegatedChildren}
            review={reviewsByRunId.get(run.id) ?? null}
            handedReview={reviewsByHandedRunId.get(run.id) ?? null}
            weighedCounsel={counselByWeighedRunId.get(run.id) ?? null}
            canActOnReview={!isClosed}
            leadBusy={leadBusy}
            onHandReview={handleHandReview}
            onDismissReview={handleDismissReview}
            onShowRun={handleJumpToRun}
            prevRun={item.prevRun}
            rewindRecord={rewindRecord}
            canUndoRewind={canUndoRewind}
            undoingRewind={
              undoingRewindId !== null && undoingRewindId === (rewindRecord?.id ?? null)
            }
            eventsByRun={eventsByRun}
            mountEventsByRunId={mountEventsByRunId}
            decisionsByRun={decisionsByRun}
            pendingPermissionsByRunId={pendingPermissionsByRunId}
            primaryPendingDecisionId={primaryPendingDecisionId}
            agentById={agentById}
            agentNameById={agentNameById}
            profileNameById={profileNameById}
            taskPrimaryNodeId={primaryNodeId}
            nodeNameById={nodeNameById}
            skillPathByNamespacedName={skillPathByNamespacedName}
            knownFileRefs={knownFileRefs}
            mountedSlugs={activeMountSlugs}
            promptCatalog={promptCatalog}
            canRetry={!isClosed && !activeRun}
            canEditFromHere={
              !isClosed && (!activeRun || (activeRun.id === run.id && !isOptimisticRunId(run.id)))
            }
            isStopAndEdit={
              !isClosed &&
              Boolean(activeRun && activeRun.id === run.id && !isOptimisticRunId(run.id))
            }
            canRetract={
              !isClosed &&
              !isEditingThisTurn &&
              Boolean(
                activeRun &&
                  activeRun.id === run.id &&
                  !isOptimisticRunId(run.id) &&
                  !run.parentRunId &&
                  run.triggerKind === "user",
              )
            }
            retracting={retractingRunId === run.id}
            editBlockedByActiveRun={!isClosed && Boolean(activeRun && activeRun.id !== run.id)}
            isEditingThisTurn={isEditingThisTurn}
            canSeekCounsel={counselableRunId === run.id}
            seekingCounsel={seekingOnRunId === run.id}
            onToggleSeekCounsel={() =>
              setSeekingOnRunId((curr) => (curr === run.id ? null : run.id))
            }
            onRetryRun={handleRetryRun}
            onEditFromHere={handleStartEditFromHere}
            onRetractRun={handleRetractRun}
            onUndoRewind={handleUndoRewind}
            onOpenFile={handleOpenFilePreview}
            onOpenToolOutput={handleOpenToolOutputPreview}
            onOpenInspectorTool={onOpenInspectorTool}
          />
          {item.attempts
            .flatMap((attempt) => counselsByTargetRunId.get(attempt.id) ?? [])
            .map((counsel) => (
              <CounselCard
                key={counsel.id}
                counsel={counsel}
                runsById={loadedRunsById}
                agentById={agentById}
                lead={lastRun}
                leadBusy={leadBusy}
                canAct={!isClosed}
                describeError={describeAdviserError}
                renderActivity={renderAdviserActivity}
                onAskAgain={handleAskAdviserAgain}
                onStop={handleStopAdvisers}
                onWeigh={handleWeighCounsel}
                onDismiss={handleDismissCounsel}
                onShowRun={handleJumpToRun}
                onOpenFile={handleOpenFilePreview}
                knownFileRefs={knownFileRefs}
                mountedSlugs={activeMountSlugs}
              />
            ))}
          {counselableRunId === run.id && (
            <SeekCounsel
              taskId={task.id}
              targetRunId={run.id}
              open={seekingOnRunId === run.id}
              onOpenChange={(open) => setSeekingOnRunId(open ? run.id : null)}
              onRequested={handleCounselRequested}
              agentById={agentById}
            />
          )}
        </div>
      );
    },
    [
      getTimelineItemKey,
      highlightedRunId,
      reviewsByRunId,
      reviewsByHandedRunId,
      counselsByTargetRunId,
      counselByWeighedRunId,
      counselableRunId,
      seekingOnRunId,
      loadedRunsById,
      lastRun,
      primaryNodeId,
      nodeNameById,
      task.id,
      describeAdviserError,
      renderAdviserActivity,
      handleCounselRequested,
      handleAskAdviserAgain,
      handleStopAdvisers,
      handleWeighCounsel,
      handleDismissCounsel,
      leadBusy,
      handleHandReview,
      handleDismissReview,
      handleJumpToRun,
      rewindByReplacementRunId,
      latestActiveRewindId,
      latestTopLevelRunId,
      undoingRewindId,
      eventsByRun,
      mountEventsByRunId,
      decisionsByRun,
      pendingPermissionsByRunId,
      primaryPendingDecisionId,
      agentById,
      agentNameById,
      profileNameById,
      skillPathByNamespacedName,
      knownFileRefs,
      activeMountSlugs,
      promptCatalog,
      isClosed,
      activeRun,
      handleRetryRun,
      handleStartEditFromHere,
      handleRetractRun,
      retractingRunId,
      handleUndoRewind,
      handleOpenFilePreview,
      handleOpenToolOutputPreview,
      onOpenInspectorTool,
      editingTimelineIndex,
      t,
    ],
  );

  const hasActiveWorktreeMount = activeMounts.some((m) => m.mountMode !== "direct");
  const hasActiveDirectMount = activeMounts.some((m) => m.mountMode === "direct");
  const hadWorktreeMount = task.mounts.some((m) => m.mountMode !== "direct");
  const hadDirectMount = task.mounts.some((m) => m.mountMode === "direct");

  const archiveButtonTooltip = hasActiveWorktreeMount
    ? t("tasks.detail.archive.tooltipWorktree")
    : hasActiveDirectMount
      ? t("tasks.detail.archive.tooltipDirect")
      : t("tasks.detail.archive.tooltipDefault");

  const closedBannerText =
    task.status === "killed"
      ? t("tasks.detail.closed.killed")
      : hadWorktreeMount
        ? t("tasks.detail.closed.archivedWorktree")
        : hadDirectMount
          ? t("tasks.detail.closed.archivedDirect")
          : t("tasks.detail.closed.archivedDefault");

  async function handleClose(mode: "completed" | "killed", force = false) {
    setMenuOpen(false);
    setKillConfirmOpen(false);
    setClosing(true);
    setCloseWarning(null);
    setReopenNotice(null);
    try {
      await vaelApi.closeTask(task.id, mode, mode === "killed", force);
      deleteComposerDraft(task.id);
      if (onTaskClosed) {
        onTaskClosed({
          taskId: task.id,
          title: task.title,
          action: mode === "completed" ? "archived" : "killed",
        });
      } else {
        openNewTaskDraft();
      }
      await refreshTasks();
    } catch (err) {
      setCloseWarning({
        message: err instanceof Error ? err.message : String(err),
        dirty: err instanceof ApiError && Array.isArray(err.details?.dirtyMounts),
      });
    } finally {
      setClosing(false);
    }
  }

  async function handleReopen() {
    if (reopening) return;
    setMenuOpen(false);
    setReopening(true);
    setCloseWarning(null);
    setReopenNotice(null);
    try {
      const res = await vaelApi.reopenTask(task.id);
      await refreshTasks();
      const notes: string[] = [];
      for (const m of res.restoredMounts) {
        if (m.fallbackReason === "local_mount_in_use") {
          notes.push(t("tasks.detail.reopen.fallbackWorktree", { slug: m.mountSlug }));
        }
      }
      for (const s of res.skippedMounts as ReopenTaskSkippedMount[]) {
        if (s.reason === "branch_discarded") {
          notes.push(t("tasks.detail.reopen.branchDiscarded", { slug: s.mountSlug }));
        } else if (s.reason === "branch_missing") {
          notes.push(t("tasks.detail.reopen.branchMissing", { slug: s.mountSlug }));
        } else if (s.reason === "node_offline") {
          notes.push(t("tasks.detail.reopen.nodeOffline", { slug: s.mountSlug }));
        } else if (s.reason === "repo_removed") {
          notes.push(t("tasks.detail.reopen.repoRemoved", { slug: s.mountSlug }));
        } else {
          notes.push(
            t("tasks.detail.reopen.skippedReason", { slug: s.mountSlug, message: s.message }),
          );
        }
      }
      if (notes.length > 0) {
        setReopenNotice(t("tasks.detail.reopen.notice", { notes: notes.join("; ") }));
      }
    } catch (err) {
      setCloseWarning({
        message: err instanceof Error ? err.message : String(err),
        dirty: false,
      });
    } finally {
      setReopening(false);
    }
  }

  async function handleDeleteTask() {
    if (deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await vaelApi.deleteTask(task.id, { deleteBranches: true, force: true });
      deleteComposerDraft(task.id);
      setDeleteConfirmOpen(false);
      if (onTaskClosed) {
        onTaskClosed({
          taskId: task.id,
          title: task.title,
          action: "deleted",
        });
      } else {
        openNewTaskDraft();
      }
      await refreshTasks();
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeleting(false);
    }
  }

  const renderedRunIds = new Set(task.runs.map((r) => r.id));
  const knownRunIds = new Set([
    ...task.runs.map((r) => r.id),
    ...(task.runIndex ?? []).map((r) => r.id),
  ]);
  // Surface a decision in the timeline tail only when it is still pending on an off-screen run,
  // or when it truly has no owning run anywhere in the task history. Resolved decisions from
  // earlier unloaded turns stay attached to their historical turn once paged in.
  const tailDecisions = task.decisions.filter((d) => {
    if (renderedRunIds.has(d.runId)) return false;
    if (d.status === "pending") return true;
    return !knownRunIds.has(d.runId) && !task.hasMoreRuns;
  });

  const primaryNodeStatusLabel = primaryNode
    ? primaryNode.status === "online"
      ? t("tasks.detail.host.online")
      : primaryNode.status === "draining"
        ? t("tasks.detail.host.draining")
        : t("tasks.detail.host.offline")
    : t("tasks.detail.host.unlinked");

  const hostStatusControl = showHeaderHost ? (
    <AdaptiveOverlay.Root
      open={hostPopoverOpen}
      onOpenChange={(open) => {
        setHostPopoverOpen(open);
        if (open) setHostActionError(null);
      }}
    >
      <AdaptiveOverlay.Trigger
        className={
          isNarrow ? `${styles.instrumentToolBtn} ${styles.mobileHostPill}` : styles.headerHostBtn
        }
        data-state={getMachineBeaconState(primaryNode)}
        title={
          primaryNode
            ? t("tasks.detail.host.runningOnTooltip", {
                name: primaryNode.name,
                status: primaryNodeStatusLabel,
              })
            : t("tasks.detail.host.unlinkedTooltip")
        }
      >
        <span className={styles.machineDot} data-state={getMachineBeaconState(primaryNode)} />
        <span className={styles.headerHostName}>
          {primaryNode ? primaryNode.name : t("tasks.detail.host.unlinkedMachine")}
        </span>
        <ChevronDown size={11} className={styles.headerHostChevron} />
      </AdaptiveOverlay.Trigger>
      <AdaptiveOverlay.Content
        title={primaryNode ? primaryNode.name : t("tasks.detail.host.taskMachineTitle")}
        side="bottom"
        align="start"
        sideOffset={6}
        className={styles.hostStatusPopup}
        initialFocus={skipTouchInitialFocus}
      >
        <div className={styles.hostStatusHead}>
          <span className={styles.hostStatusTitle}>
            <span className={styles.machineDot} data-state={getMachineBeaconState(primaryNode)} />
            <span>{primaryNode ? primaryNode.name : t("tasks.detail.host.unlinkedMachine")}</span>
          </span>
          <span className={styles.hostStatusLabel}>{primaryNodeStatusLabel}</span>
        </div>

        {primaryNode ? (
          <div className={styles.hostStatusMeta}>
            <span>{getMachineTopologyLabel(primaryNode, t)}</span>
            <span className="mono">
              {primaryNode.os} {primaryNode.arch}
            </span>
          </div>
        ) : (
          <div className={styles.hostStatusNote}>{t("tasks.detail.host.unlinkedNote")}</div>
        )}

        {primaryNode?.endpointUrl && (
          <div className={`${styles.hostStatusEndpoint} mono`}>{primaryNode.endpointUrl}</div>
        )}

        {(hostActionError || primaryNode?.lastError) && (
          <div className={styles.hostStatusError}>{hostActionError ?? primaryNode?.lastError}</div>
        )}

        <div className={styles.hostStatusActions}>
          {primaryNode &&
            primaryNode.status === "offline" &&
            primaryNode.connectionMode === "hub_outbound" && (
              <button
                type="button"
                className={ui.btn}
                style={{ padding: "4px 10px", fontSize: 12 }}
                disabled={reconnectingHost}
                onClick={() => void handleReconnectPrimaryHost()}
              >
                <RefreshCw size={12} />
                <span>
                  {reconnectingHost
                    ? t("tasks.detail.host.reconnecting")
                    : t("tasks.detail.host.reconnect")}
                </span>
              </button>
            )}
          <button
            type="button"
            className={`${ui.btn} ${ui.btnGhost}`}
            style={{ padding: "4px 8px", fontSize: 12 }}
            onClick={() => {
              setHostPopoverOpen(false);
              openSettings("nodes");
            }}
          >
            {t("tasks.detail.host.openInMachines")}
          </button>
        </div>
      </AdaptiveOverlay.Content>
    </AdaptiveOverlay.Root>
  ) : null;

  const hasWorkspaceStrip = activeMounts.length > 0 || (!isClosed && repos.length > 0);
  const primaryMount = activeMounts[0] ?? null;
  const primaryMountRepo = primaryMount
    ? repos.find((r) => r.id === primaryMount.repoId || r.slug === primaryMount.mountSlug)
    : undefined;
  const primaryMountIsDirect = primaryMount?.mountMode === "direct";
  const primaryMountShortBase = primaryMount
    ? formatShortBaseRef(primaryMount.baseRef, primaryMountRepo?.defaultBranch)
    : "";
  const primaryMountIsCustomBase = Boolean(
    primaryMount &&
      !primaryMountIsDirect &&
      isNonDefaultBaseRef(primaryMount.baseRef, primaryMountRepo?.defaultBranch),
  );
  const mobileFocusedMount =
    typeof mobileWorkspaceMode === "object"
      ? (activeMounts.find((m) => m.mountSlug === mobileWorkspaceMode.mountSlug) ?? null)
      : activeMounts.length === 1 && mobileWorkspaceMode === "overview"
        ? (activeMounts[0] ?? null)
        : null;
  const mobileFocusedRepo = mobileFocusedMount
    ? repos.find(
        (r) => r.id === mobileFocusedMount.repoId || r.slug === mobileFocusedMount.mountSlug,
      )
    : undefined;
  const mobileShowingQuickMount =
    !isClosed && (mobileWorkspaceMode === "mount" || activeMounts.length === 0);

  function renderQuickMountContent(closePopover: () => void, onBack?: () => void) {
    if (quickMountBranchRepo) {
      return (
        <BranchPickerPanel
          repoRef={quickMountBranchRepo.id}
          repoLabel={quickMountBranchRepo.slug}
          nodeId={primaryNodeId ?? undefined}
          excludeTaskId={task.id}
          fetchRemote={quickMountFetchRemote}
          onFetchRemoteChange={setQuickMountFetchRemote}
          busy={Boolean(mountingSlug)}
          backLabel={t("tasks.detail.quickMount.backToRepos")}
          onBack={() => setQuickMountBranchRepo(null)}
          onSelect={(ref, opts) => {
            const slug = quickMountBranchRepo.slug;
            closePopover();
            setQuickMountBranchRepo(null);
            void handleQuickMountRepo(slug, {
              mountMode: "worktree",
              baseRef: ref,
              fetchRemote: opts.fetchRemote,
            });
          }}
          onClose={closePopover}
        />
      );
    }

    return (
      <>
        {onBack && (
          <div className={ws.mobileWorkspaceHead} style={{ marginBottom: 0 }}>
            <button type="button" className={ws.mobileWorkspaceBackBtn} onClick={onBack}>
              <ChevronLeft size={13} />
              <span>{t("tasks.detail.quickMount.backToWorkspace")}</span>
            </button>
          </div>
        )}
        <div className={ws.repoPickerSearch}>
          <Search size={12} color="var(--text-muted)" />
          <input
            type="text"
            className={ws.repoPickerSearchInput}
            placeholder={t("tasks.detail.quickMount.searchPlaceholder")}
            value={quickMountSearch}
            onChange={(e) => setQuickMountSearch(e.target.value)}
          />
          {quickMountSearch && (
            <button
              type="button"
              className={styles.pickerSearchClear}
              aria-label={t("tasks.detail.quickMount.clearSearch")}
              onClick={() => setQuickMountSearch("")}
            >
              <X size={11} />
            </button>
          )}
        </div>
        <div className={ws.repoPickerScroll}>
          {filteredQuickMountRepos.length === 0 ? (
            <div className={ws.repoPickerEmpty}>{t("tasks.detail.quickMount.noMatchingRepos")}</div>
          ) : nodes.length >= 2 && primaryNode ? (
            <>
              {groupedQuickMountRepos.local.length > 0 && (
                <>
                  <div className={ws.repoPickerSection}>
                    <span>
                      {t("tasks.detail.quickMount.onMachine", { machine: primaryNode.name })}
                    </span>
                    <span className="mono">{groupedQuickMountRepos.local.length}</span>
                  </div>
                  {groupedQuickMountRepos.local.map((r) => {
                    const isMounted = activeMountSlugs.includes(r.slug);
                    return (
                      <div key={r.id} className={ws.repoPickerRowWrap}>
                        <button
                          type="button"
                          className={ws.repoPickerItem}
                          style={{ flex: 1, minWidth: 0 }}
                          data-selected={isMounted ? "true" : "false"}
                          disabled={isMounted || Boolean(mountingSlug)}
                          onClick={() => {
                            closePopover();
                            void handleQuickMountRepo(r.slug);
                          }}
                        >
                          <span className={ws.repoPickerItemLeading}>
                            <span
                              className={ws.repoAvailDot}
                              data-kind="local"
                              aria-hidden="true"
                            />
                            <span className={ws.repoPickerItemText}>
                              <span className={`${ws.repoPickerItemName} mono`}>{r.slug}</span>
                              {r.summary && (
                                <span className={ws.repoPickerItemSub}>{r.summary}</span>
                              )}
                            </span>
                          </span>
                          {isMounted ? (
                            <Check size={12} color="var(--status-review)" />
                          ) : (
                            <Plus size={12} color="var(--text-muted)" />
                          )}
                        </button>
                        {!isMounted && (
                          <button
                            type="button"
                            className={ws.repoPickerBranchBtn}
                            disabled={Boolean(mountingSlug)}
                            title={t("tasks.detail.quickMount.chooseBaseBranch", { slug: r.slug })}
                            aria-label={t("tasks.detail.quickMount.chooseBaseBranch", {
                              slug: r.slug,
                            })}
                            onClick={() => setQuickMountBranchRepo({ id: r.id, slug: r.slug })}
                          >
                            <GitBranch size={12} />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </>
              )}

              {groupedQuickMountRepos.remoteClone.length > 0 && (
                <>
                  <div className={ws.repoPickerSection}>
                    <span>
                      {t("tasks.detail.quickMount.remoteCloneOn", { machine: primaryNode.name })}
                    </span>
                    <span className="mono">{groupedQuickMountRepos.remoteClone.length}</span>
                  </div>
                  {groupedQuickMountRepos.remoteClone.map((r) => {
                    const isMounted = activeMountSlugs.includes(r.slug);
                    return (
                      <div key={r.id} className={ws.repoPickerRowWrap}>
                        <button
                          type="button"
                          className={ws.repoPickerItem}
                          style={{ flex: 1, minWidth: 0 }}
                          data-selected={isMounted ? "true" : "false"}
                          disabled={isMounted || Boolean(mountingSlug)}
                          onClick={() => {
                            closePopover();
                            void handleQuickMountRepo(r.slug);
                          }}
                        >
                          <span className={ws.repoPickerItemLeading}>
                            <span
                              className={ws.repoAvailDot}
                              data-kind="remote"
                              aria-hidden="true"
                            />
                            <span className={ws.repoPickerItemText}>
                              <span className={`${ws.repoPickerItemName} mono`}>{r.slug}</span>
                              {r.summary && (
                                <span className={ws.repoPickerItemSub}>{r.summary}</span>
                              )}
                            </span>
                          </span>
                          <span className={ws.repoPickerRight}>
                            {!isMounted && (
                              <span className={ws.repoAvailHint}>
                                {t("tasks.detail.quickMount.cloneRemote")}
                              </span>
                            )}
                            {isMounted ? (
                              <Check size={12} color="var(--status-review)" />
                            ) : (
                              <Plus size={12} color="var(--text-muted)" />
                            )}
                          </span>
                        </button>
                        {!isMounted && (
                          <button
                            type="button"
                            className={ws.repoPickerBranchBtn}
                            disabled={Boolean(mountingSlug)}
                            title={t("tasks.detail.quickMount.chooseBaseBranch", { slug: r.slug })}
                            aria-label={t("tasks.detail.quickMount.chooseBaseBranch", {
                              slug: r.slug,
                            })}
                            onClick={() => setQuickMountBranchRepo({ id: r.id, slug: r.slug })}
                          >
                            <GitBranch size={12} />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </>
              )}

              {groupedQuickMountRepos.otherLocalOnly.length > 0 && (
                <>
                  <div className={ws.repoPickerSection}>
                    <span>{t("tasks.detail.quickMount.onlyOtherMachines")}</span>
                    <span className="mono">{groupedQuickMountRepos.otherLocalOnly.length}</span>
                  </div>
                  <div className={ws.repoPickerNote}>
                    {t("tasks.detail.quickMount.otherMachinesNote")}
                  </div>
                  {groupedQuickMountRepos.otherLocalOnly.map(({ repo: r, ownerNodeName }) => {
                    const isMounted = activeMountSlugs.includes(r.slug);
                    return (
                      <div key={r.id} className={ws.repoPickerItemMuted}>
                        <span className={ws.repoPickerItemLeading}>
                          <span className={ws.repoAvailDot} data-kind="other" aria-hidden="true" />
                          <span className={ws.repoPickerItemText}>
                            <span className={`${ws.repoPickerItemName} mono`}>{r.slug}</span>
                            {r.summary && <span className={ws.repoPickerItemSub}>{r.summary}</span>}
                          </span>
                        </span>
                        <span className={ws.repoPickerRight}>
                          <span className={ws.repoAvailHint}>{ownerNodeName}</span>
                          {isMounted && <Check size={12} color="var(--status-review)" />}
                        </span>
                      </div>
                    );
                  })}
                </>
              )}
            </>
          ) : (
            filteredQuickMountRepos.map((r) => {
              const isMounted = activeMountSlugs.includes(r.slug);
              return (
                <div key={r.id} className={ws.repoPickerRowWrap}>
                  <button
                    type="button"
                    className={ws.repoPickerItem}
                    style={{ flex: 1, minWidth: 0 }}
                    data-selected={isMounted ? "true" : "false"}
                    disabled={isMounted || Boolean(mountingSlug)}
                    onClick={() => {
                      closePopover();
                      void handleQuickMountRepo(r.slug);
                    }}
                  >
                    <span className={ws.repoPickerItemText}>
                      <span className={`${ws.repoPickerItemName} mono`}>{r.slug}</span>
                      {r.summary && <span className={ws.repoPickerItemSub}>{r.summary}</span>}
                    </span>
                    {isMounted ? (
                      <Check size={12} color="var(--status-review)" />
                    ) : (
                      <Plus size={12} color="var(--text-muted)" />
                    )}
                  </button>
                  {!isMounted && (
                    <button
                      type="button"
                      className={ws.repoPickerBranchBtn}
                      disabled={Boolean(mountingSlug)}
                      title={t("tasks.detail.quickMount.chooseBaseBranch", { slug: r.slug })}
                      aria-label={t("tasks.detail.quickMount.chooseBaseBranch", { slug: r.slug })}
                      onClick={() => setQuickMountBranchRepo({ id: r.id, slug: r.slug })}
                    >
                      <GitBranch size={12} />
                    </button>
                  )}
                </div>
              );
            })
          )}
        </div>

        <div className={ws.repoPickerFooter}>
          <button
            type="button"
            className={ws.repoPickerItem}
            style={{ color: "var(--text-secondary)", fontSize: 11.5 }}
            onClick={() => {
              closePopover();
              setMountFetchRemote(settings.fetchRemoteOnMount);
              setMountDialogError(null);
              setMountOpen(true);
            }}
          >
            {t("tasks.detail.quickMount.mountByUrl")}
          </button>
        </div>
      </>
    );
  }

  return (
    <div className={styles.threadShell} data-inspector-open={inspectorOpen ? "true" : "false"}>
      {/* Two-Tier Precision Instrument Header */}
      <header className={styles.threadHeader}>
        <div className={styles.threadHeaderTop} data-titlebar-drag="true">
          <div className={styles.headerIdentity}>
            {sidebarCollapsed && (
              <button
                type="button"
                className={layout.sidebarToggleBtn}
                title={t("tasks.detail.header.showSidebarTooltip")}
                aria-label={t("tasks.detail.header.showSidebarAria")}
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

            {editingTitle ? (
              <div className={styles.titleGroup}>
                <input
                  ref={titleInputRef}
                  className={ui.input}
                  style={{ maxWidth: 460, padding: "3px 8px", fontSize: 14.5, fontWeight: 600 }}
                  value={titleDraft}
                  onChange={(e) => {
                    titleDirtyRef.current = true;
                    setTitleDraft(e.target.value);
                  }}
                  onBlur={() => void commitTitle()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void commitTitle();
                    if (e.key === "Escape") {
                      titleDirtyRef.current = false;
                      setTitleDraft(task.title);
                      setEditingTitle(false);
                    }
                  }}
                />
                {settings.utilityModel.mode !== "off" && (
                  <button
                    type="button"
                    className={styles.titleActionBtn}
                    data-visible="true"
                    disabled={regeneratingTitle}
                    title={t("tasks.detail.header.regenerateTitleTooltip")}
                    aria-label={t("tasks.detail.header.regenerateTitleAria")}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => void handleRegenerateTitle()}
                  >
                    <Sparkles size={13} className={regeneratingTitle ? "spin" : undefined} />
                  </button>
                )}
              </div>
            ) : (
              <div className={styles.titleGroup}>
                <button
                  type="button"
                  className={styles.titleButton}
                  title={isNarrow ? task.title : t("tasks.detail.header.clickToRename")}
                  onClick={() => {
                    if (!isCoarsePointerDevice()) {
                      startEditingTitle();
                    }
                  }}
                >
                  {task.title}
                </button>
                {!isCompact && settings.utilityModel.mode !== "off" && (
                  <button
                    type="button"
                    className={styles.titleActionBtn}
                    data-visible={regeneratingTitle ? "true" : undefined}
                    disabled={regeneratingTitle}
                    title={t("tasks.detail.header.regenerateTitleTooltip")}
                    aria-label={t("tasks.detail.header.regenerateTitleAria")}
                    onClick={() => void handleRegenerateTitle()}
                  >
                    <Sparkles size={13} className={regeneratingTitle ? "spin" : undefined} />
                  </button>
                )}
              </div>
            )}

            {!isNarrow && <span className={styles.headerHostWrap}>{hostStatusControl}</span>}
          </div>

          <div className={styles.headerActions}>
            <AdaptiveOverlay.Root open={ambientPopoverOpen} onOpenChange={setAmbientPopoverOpen}>
              <AdaptiveOverlay.Trigger
                className={ambientStyles.headerContextBtn}
                data-inspector-open={inspectorOpen ? "true" : "false"}
                title={t("tasks.detail.header.contextTitle")}
              >
                <Info size={13} />
                <span>{t("tasks.detail.header.context")}</span>
              </AdaptiveOverlay.Trigger>
              <AdaptiveOverlay.Content
                title={t("tasks.detail.header.contextTitle")}
                side="bottom"
                align="end"
                sideOffset={6}
                className={prim.menuPopup}
                style={{ width: 280, padding: 0 }}
                initialFocus={skipTouchInitialFocus}
              >
                <TaskAmbientCard
                  task={task}
                  primaryNode={primaryNode ?? null}
                  activeMounts={activeMounts}
                  repos={repos}
                  relatedSuggestions={relatedSuggestions}
                  diffStatsBySlug={diffStatsBySlug}
                  runningWorkerBySlug={runningWorkerBySlug}
                  defaultFetchRemote={settings.fetchRemoteOnMount}
                  isClosed={isClosed}
                  mountingSlug={mountingSlug}
                  unmountingSlug={unmountingSlug}
                  inPopover
                  renderQuickMountContent={renderQuickMountContent}
                  quickMountTitle={
                    quickMountBranchRepo
                      ? t("tasks.detail.quickMount.baseBranchTitle", {
                          slug: quickMountBranchRepo.slug,
                        })
                      : t("tasks.detail.mountDialog.title")
                  }
                  onQuickMountOpenChange={(open) => {
                    if (open) {
                      setQuickMountFetchRemote(settings.fetchRemoteOnMount);
                    } else {
                      setQuickMountSearch("");
                      setQuickMountBranchRepo(null);
                    }
                  }}
                  onJumpToRun={handleJumpToRun}
                  onFocusScope={setPreferredCwdScope}
                  onOpenInspectorTool={onOpenInspectorTool}
                  onQuickMountRepo={(slug) => void handleQuickMountRepo(slug)}
                  onOpenMountPicker={() => {
                    setMountFetchRemote(settings.fetchRemoteOnMount);
                    setMountDialogError(null);
                    setMountOpen(true);
                  }}
                  onUnmountRepo={(slug) => void handleUnmountRepo(slug)}
                  onRefreshTasks={refreshTasks}
                  onCloseParentPopover={() => setAmbientPopoverOpen(false)}
                />
              </AdaptiveOverlay.Content>
            </AdaptiveOverlay.Root>

            {!isCompact && (
              <>
                <button
                  type="button"
                  className={`${styles.headerToolBtn} ${styles.headerDesktopViewBtn}`}
                  data-active={terminalOpen ? "true" : "false"}
                  disabled={!terminalSupported}
                  title={
                    terminalSupported
                      ? t("tasks.detail.header.terminalToggleTooltip")
                      : t("tasks.detail.header.terminalUnsupported", {
                          machine: primaryNode?.name ?? t("tasks.detail.header.thisMachine"),
                        })
                  }
                  onClick={onToggleTerminal}
                >
                  <Terminal size={13.5} />
                  <span className={styles.headerBtnLabel}>{t("tasks.detail.header.terminal")}</span>
                  {runningTerminalCount > 0 && (
                    <span className={styles.headerBtnCount}>{runningTerminalCount}</span>
                  )}
                </button>

                <button
                  type="button"
                  className={`${styles.headerToolBtn} ${styles.headerDesktopViewBtn}`}
                  data-active={inspectorOpen ? "true" : "false"}
                  title={
                    inspectorOpen
                      ? t("tasks.detail.header.hideSidePanel")
                      : t("tasks.detail.header.showSidePanel")
                  }
                  onClick={onToggleInspector}
                >
                  <PanelRight size={13.5} />
                  <span className={styles.headerBtnLabel}>{t("tasks.detail.header.panel")}</span>
                  {inspectorTabs.length > 0 && (
                    <span className={styles.headerBtnCount}>{inspectorTabs.length}</span>
                  )}
                </button>

                <span className={styles.headerDivider} aria-hidden="true" />
              </>
            )}

            {!isClosed ? (
              <button
                type="button"
                className={`${styles.headerToolBtn} ${styles.headerArchiveBtn}`}
                title={archiveButtonTooltip}
                aria-label={t("tasks.detail.archive.archiveTaskAria")}
                disabled={closing}
                onClick={() => void handleClose("completed")}
              >
                <Archive size={14} className={styles.headerArchiveIcon} />
                <span className={styles.headerBtnLabel}>
                  {closing
                    ? t("tasks.detail.archive.archiving")
                    : t("tasks.detail.archive.archive")}
                </span>
              </button>
            ) : (
              <button
                type="button"
                className={`${styles.headerToolBtn} ${styles.headerArchiveBtn}`}
                title={t("tasks.detail.closed.reopenTooltip")}
                aria-label={t("tasks.detail.closed.reopenTaskAria")}
                disabled={reopening}
                onClick={() => void handleReopen()}
              >
                <RotateCcw size={13.5} className={styles.headerArchiveIcon} />
                <span className={styles.headerBtnLabel}>
                  {reopening ? t("tasks.detail.closed.reopening") : t("tasks.detail.closed.reopen")}
                </span>
              </button>
            )}

            <AdaptiveOverlay.Root open={menuOpen} onOpenChange={setMenuOpen}>
              <AdaptiveOverlay.Trigger
                className={styles.headerIconBtn}
                aria-label={t("tasks.detail.header.moreActionsAria")}
              >
                <MoreHorizontal size={15} />
              </AdaptiveOverlay.Trigger>
              <AdaptiveOverlay.Content
                title={t("tasks.detail.menu.title")}
                side="bottom"
                align="end"
                sideOffset={6}
                className={prim.menuPopup}
                style={{ minWidth: 204 }}
                initialFocus={skipTouchInitialFocus}
              >
                <button
                  type="button"
                  className={prim.menuItem}
                  onClick={() => {
                    handleCopyTaskLink();
                    setMenuOpen(false);
                  }}
                >
                  <span className={ui.row} style={{ gap: 8 }}>
                    {copiedTaskLink ? (
                      <Check size={13} color="var(--accent-interactive)" />
                    ) : (
                      <Link2 size={13} />
                    )}
                    {copiedTaskLink
                      ? t("tasks.detail.menu.taskLinkCopied")
                      : t("tasks.detail.menu.copyTaskLink")}
                  </span>
                </button>
                <button
                  type="button"
                  className={prim.menuItem}
                  onClick={() => {
                    setMenuOpen(false);
                    startEditingTitle();
                  }}
                >
                  <span className={ui.row} style={{ gap: 8 }}>
                    <Pencil size={13} /> {t("tasks.detail.menu.renameTask")}
                  </span>
                </button>
                <button
                  type="button"
                  className={prim.menuItem}
                  onClick={() => {
                    setMenuOpen(false);
                    setForkDialogOpen(true);
                  }}
                >
                  <span className={ui.row} style={{ gap: 8 }}>
                    <GitFork size={13} /> {t("tasks.detail.menu.continueInNewTask")}
                  </span>
                  {(() => {
                    const turnCount = task.runs.filter(
                      (r) => !r.parentRunId && !isSideRunTrigger(r.triggerKind),
                    ).length;
                    if (turnCount < 20) return null;
                    return (
                      <span
                        className="mono"
                        style={{ fontSize: 11, color: "var(--text-muted)", marginLeft: "auto" }}
                      >
                        {t("tasks.detail.menu.turnsCount", { count: turnCount })}
                      </span>
                    );
                  })()}
                </button>
                {settings.utilityModel.mode !== "off" && (
                  <button
                    type="button"
                    className={prim.menuItem}
                    disabled={regeneratingTitle}
                    onClick={() => {
                      setMenuOpen(false);
                      void handleRegenerateTitle();
                    }}
                  >
                    <span className={ui.row} style={{ gap: 8 }}>
                      <Sparkles size={13} className={regeneratingTitle ? "spin" : undefined} />
                      {regeneratingTitle
                        ? t("tasks.detail.menu.regeneratingTitle")
                        : t("tasks.detail.menu.regenerateTitle")}
                    </span>
                  </button>
                )}
                {!isClosed ? (
                  <button
                    type="button"
                    className={prim.menuItem}
                    onClick={() => {
                      setMenuOpen(false);
                      setMountOpen(true);
                    }}
                  >
                    <span className={ui.row} style={{ gap: 8 }}>
                      <Plus size={13} /> {t("tasks.detail.menu.mountRepo")}
                    </span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className={prim.menuItem}
                    disabled={reopening}
                    onClick={() => void handleReopen()}
                  >
                    <span className={ui.row} style={{ gap: 8 }}>
                      <RotateCcw size={13} />{" "}
                      {reopening
                        ? t("tasks.detail.closed.reopening")
                        : t("tasks.detail.menu.reopenTask")}
                    </span>
                  </button>
                )}
                <div
                  style={{
                    height: 1,
                    background: "var(--border-hairline)",
                    margin: "4px 6px",
                  }}
                />
                {!isClosed && hasActiveWorktreeMount && (
                  <button
                    type="button"
                    className={prim.menuItem}
                    style={{ color: "var(--status-failed)" }}
                    disabled={closing}
                    onClick={() => {
                      setMenuOpen(false);
                      setKillConfirmOpen(true);
                    }}
                  >
                    <span className={ui.row} style={{ gap: 8 }}>
                      <ArchiveX size={13} /> {t("tasks.detail.menu.discardAndArchive")}
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  className={prim.menuItem}
                  style={{ color: "var(--status-failed)" }}
                  onClick={() => {
                    setMenuOpen(false);
                    setDeleteError(null);
                    setDeleteConfirmOpen(true);
                  }}
                >
                  <span className={ui.row} style={{ gap: 8 }}>
                    <Trash2 size={13} /> {t("tasks.detail.menu.deleteTask")}
                  </span>
                </button>
              </AdaptiveOverlay.Content>
            </AdaptiveOverlay.Root>
          </div>
        </div>

        {/* Hairline Instrument Bar: Unified Workspace Context + Workbench Views */}
        <div
          className={styles.threadInstrumentBar}
          data-mobile-only={hasWorkspaceStrip ? "false" : "true"}
        >
          {/* Mobile Unified Workspace Context Anchor */}
          {hasWorkspaceStrip && (
            <>
              <AdaptiveOverlay.Root
                open={mobileWorkspaceOpen}
                onOpenChange={(open) => {
                  setMobileWorkspaceOpen(open);
                  if (open) {
                    setQuickMountFetchRemote(settings.fetchRemoteOnMount);
                    setMobileWorkspaceMode(activeMounts.length === 0 ? "mount" : "overview");
                    setMobileWorkspaceRetargeting(false);
                  } else {
                    setQuickMountSearch("");
                    setQuickMountBranchRepo(null);
                    setMobileWorkspaceMode("overview");
                    setMobileWorkspaceRetargeting(false);
                  }
                }}
              >
                <AdaptiveOverlay.Trigger
                  className={ws.mobileWorkspaceAnchor}
                  data-empty={activeMounts.length === 0 ? "true" : "false"}
                  title={
                    primaryMount
                      ? activeMounts.length > 1
                        ? t("tasks.detail.workspace.mountedCountTooltip", {
                            count: activeMounts.length,
                          })
                        : primaryMountIsDirect
                          ? t("tasks.mount.actions.directTooltip", {
                              path: primaryMount.worktreePath,
                              branch: primaryMount.branchName,
                            })
                          : t("tasks.mount.actions.worktreeTooltip", {
                              branch: primaryMount.branchName,
                              baseRef: primaryMount.baseRef,
                            })
                      : t("tasks.detail.mountDialog.title")
                  }
                >
                  {primaryMount ? (
                    <>
                      <span className={ws.mountLiveDot} aria-hidden="true" />
                      <span className={`${ws.mountSlugGroup} mono`}>
                        <span>{primaryMount.mountSlug}</span>
                        {primaryMountIsDirect ? (
                          <span className={ws.mountBaseTag} data-custom-base="false">
                            <span className={ws.mountSlash}>/</span>
                            {primaryMount.branchName && primaryMount.branchName !== "HEAD"
                              ? primaryMount.branchName
                              : t("tasks.mount.event.localChip")}
                          </span>
                        ) : (
                          primaryMountShortBase && (
                            <span
                              className={ws.mountBaseTag}
                              data-custom-base={primaryMountIsCustomBase ? "true" : "false"}
                            >
                              <span className={ws.mountSlash}>/</span>
                              {primaryMountShortBase}
                            </span>
                          )
                        )}
                      </span>
                      {activeMounts.length > 1 && (
                        <span className={ws.mobileWorkspaceMore}>+{activeMounts.length - 1}</span>
                      )}
                      <ChevronDown size={11} className={ws.mobileWorkspaceChevron} />
                    </>
                  ) : (
                    <>
                      <Plus size={12} />
                      <span>{t("tasks.detail.workspace.mount")}</span>
                    </>
                  )}
                </AdaptiveOverlay.Trigger>
                <AdaptiveOverlay.Content
                  title={
                    mobileShowingQuickMount
                      ? quickMountBranchRepo
                        ? t("tasks.detail.quickMount.baseBranchTitle", {
                            slug: quickMountBranchRepo.slug,
                          })
                        : t("tasks.detail.mountDialog.title")
                      : mobileFocusedMount
                        ? mobileWorkspaceRetargeting
                          ? t("tasks.mount.actions.switchBranchTitle", {
                              slug: mobileFocusedMount.mountSlug,
                            })
                          : mobileFocusedMount.mountSlug
                        : t("tasks.detail.workspace.title")
                  }
                  side="bottom"
                  align="start"
                  sideOffset={6}
                  className={
                    mobileShowingQuickMount || mobileWorkspaceRetargeting
                      ? ws.repoPickerPopup
                      : prim.menuPopup
                  }
                  initialFocus={skipTouchInitialFocus}
                  style={
                    mobileShowingQuickMount && quickMountBranchRepo
                      ? { width: "auto", maxHeight: "none" }
                      : mobileWorkspaceRetargeting
                        ? { width: "auto", maxHeight: "none" }
                        : mobileShowingQuickMount
                          ? undefined
                          : { minWidth: 268, maxWidth: 340 }
                  }
                >
                  {mobileShowingQuickMount ? (
                    renderQuickMountContent(
                      () => setMobileWorkspaceOpen(false),
                      activeMounts.length > 0
                        ? () => setMobileWorkspaceMode("overview")
                        : undefined,
                    )
                  ) : mobileFocusedMount ? (
                    <>
                      <MountedRepoActions
                        key={mobileFocusedMount.id}
                        taskId={task.id}
                        mount={mobileFocusedMount}
                        defaultBranch={mobileFocusedRepo?.defaultBranch}
                        defaultFetchRemote={settings.fetchRemoteOnMount}
                        isClosed={isClosed}
                        unmounting={unmountingSlug === mobileFocusedMount.mountSlug}
                        backLabel={
                          activeMounts.length > 1 ? t("tasks.detail.workspace.title") : undefined
                        }
                        onBack={
                          activeMounts.length > 1
                            ? () => {
                                setMobileWorkspaceRetargeting(false);
                                setMobileWorkspaceMode("overview");
                              }
                            : undefined
                        }
                        onViewChange={(v) => setMobileWorkspaceRetargeting(v === "retarget")}
                        onFocusScope={() =>
                          setPreferredCwdScope(`repos/${mobileFocusedMount.mountSlug}`)
                        }
                        onInspectDiff={() => onOpenInspectorTool("diff")}
                        onUnmount={() => void handleUnmountRepo(mobileFocusedMount.mountSlug)}
                        onRetargeted={() => void refreshTasks()}
                        onClose={() => setMobileWorkspaceOpen(false)}
                      />
                      {!mobileWorkspaceRetargeting && activeMounts.length === 1 && !isClosed && (
                        <>
                          {relatedSuggestions.length > 0 && (
                            <>
                              <div className={ws.mobileWorkspaceDivider} />
                              <div className={ws.mobileWorkspaceSection}>
                                {t("tasks.detail.workspace.relatedRepos")}
                              </div>
                              {relatedSuggestions.map((sug) => {
                                const isMounting = mountingSlug === sug.repo.slug;
                                return (
                                  <button
                                    key={sug.repo.id}
                                    type="button"
                                    className={prim.menuItem}
                                    disabled={Boolean(mountingSlug)}
                                    onClick={() => {
                                      setMobileWorkspaceOpen(false);
                                      void handleQuickMountRepo(sug.repo.slug);
                                    }}
                                  >
                                    <span className={ui.row} style={{ gap: 7 }}>
                                      <Plus size={12} color="var(--text-muted)" />
                                      <span className="mono">
                                        {isMounting
                                          ? t("tasks.detail.workspace.mounting", {
                                              slug: sug.repo.slug,
                                            })
                                          : sug.repo.slug}
                                      </span>
                                    </span>
                                    {!isMounting && (
                                      <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                                        {sug.badgeText}
                                      </span>
                                    )}
                                  </button>
                                );
                              })}
                            </>
                          )}
                          <div className={ws.mobileWorkspaceDivider} />
                          <button
                            type="button"
                            className={prim.menuItem}
                            onClick={() => setMobileWorkspaceMode("mount")}
                          >
                            <span className={ui.row} style={{ gap: 8 }}>
                              <Plus size={12} /> {t("tasks.detail.workspace.mountRepoEllipsis")}
                            </span>
                          </button>
                        </>
                      )}
                    </>
                  ) : (
                    <>
                      <div className={ws.mobileWorkspaceSection}>
                        {t("tasks.detail.workspace.mountedCount", { count: activeMounts.length })}
                      </div>
                      {activeMounts.map((m) => {
                        const repoRec = repos.find(
                          (r) => r.id === m.repoId || r.slug === m.mountSlug,
                        );
                        const mDirect = m.mountMode === "direct";
                        const mBase = formatShortBaseRef(m.baseRef, repoRec?.defaultBranch);
                        const mCustom =
                          !mDirect && isNonDefaultBaseRef(m.baseRef, repoRec?.defaultBranch);
                        const runningWorker = task.runs.find(
                          (r) =>
                            (r.status === "running" || r.status === "starting") &&
                            r.cwdScope === `repos/${m.mountSlug}`,
                        );
                        return (
                          <button
                            key={m.id}
                            type="button"
                            className={prim.menuItem}
                            onClick={() => setMobileWorkspaceMode({ mountSlug: m.mountSlug })}
                          >
                            <span className={ui.row} style={{ gap: 7, minWidth: 0 }}>
                              <span className={ws.mountLiveDot} aria-hidden="true" />
                              <span className={`${ws.mountSlugGroup} mono`}>
                                <span>{m.mountSlug}</span>
                                {mDirect ? (
                                  <span className={ws.mountBaseTag} data-custom-base="false">
                                    <span className={ws.mountSlash}>/</span>
                                    {m.branchName && m.branchName !== "HEAD"
                                      ? m.branchName
                                      : t("tasks.mount.event.localChip")}
                                  </span>
                                ) : (
                                  mBase && (
                                    <span
                                      className={ws.mountBaseTag}
                                      data-custom-base={mCustom ? "true" : "false"}
                                    >
                                      <span className={ws.mountSlash}>/</span>
                                      {mBase}
                                    </span>
                                  )
                                )}
                              </span>
                              {runningWorker?.alias && (
                                <span className={ws.mountWorkerTag}>{runningWorker.alias}</span>
                              )}
                            </span>
                            <ChevronRight size={12} color="var(--text-muted)" />
                          </button>
                        );
                      })}
                      {!isClosed && relatedSuggestions.length > 0 && (
                        <>
                          <div className={ws.mobileWorkspaceDivider} />
                          <div className={ws.mobileWorkspaceSection}>
                            {t("tasks.detail.workspace.relatedRepos")}
                          </div>
                          {relatedSuggestions.map((sug) => {
                            const isMounting = mountingSlug === sug.repo.slug;
                            return (
                              <button
                                key={sug.repo.id}
                                type="button"
                                className={prim.menuItem}
                                disabled={Boolean(mountingSlug)}
                                onClick={() => {
                                  setMobileWorkspaceOpen(false);
                                  void handleQuickMountRepo(sug.repo.slug);
                                }}
                              >
                                <span className={ui.row} style={{ gap: 7 }}>
                                  <Plus size={12} color="var(--text-muted)" />
                                  <span className="mono">
                                    {isMounting
                                      ? t("tasks.detail.workspace.mounting", {
                                          slug: sug.repo.slug,
                                        })
                                      : sug.repo.slug}
                                  </span>
                                </span>
                                {!isMounting && (
                                  <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                                    {sug.badgeText}
                                  </span>
                                )}
                              </button>
                            );
                          })}
                        </>
                      )}
                      {!isClosed && (
                        <>
                          <div className={ws.mobileWorkspaceDivider} />
                          <button
                            type="button"
                            className={prim.menuItem}
                            onClick={() => setMobileWorkspaceMode("mount")}
                          >
                            <span className={ui.row} style={{ gap: 8 }}>
                              <Plus size={12} /> {t("tasks.detail.workspace.mountRepoEllipsis")}
                            </span>
                          </button>
                        </>
                      )}
                    </>
                  )}
                </AdaptiveOverlay.Content>
              </AdaptiveOverlay.Root>
              <span className={styles.instrumentDivider} aria-hidden="true" />
            </>
          )}

          {/* Mobile Flat Workbench Tool Rail (Host / Diff / Files / Terminal / Turns) */}
          <nav className={styles.mobileQuickBar} aria-label={t("tasks.detail.quickBar.aria")}>
            {isNarrow && hostStatusControl}
            <button
              type="button"
              className={styles.instrumentToolBtn}
              data-active={activeInspectorTool === "diff" ? "true" : "false"}
              onClick={() => onOpenInspectorTool("diff")}
            >
              <span>{t("tasks.detail.quickBar.diff")}</span>
              {diffKnownPaths.length > 0 && (
                <span className={styles.instrumentCount}>{diffKnownPaths.length}</span>
              )}
            </button>
            <button
              type="button"
              className={styles.instrumentToolBtn}
              data-active={activeInspectorTool === "files" ? "true" : "false"}
              onClick={() => onOpenInspectorTool("files")}
            >
              <span>{t("tasks.detail.quickBar.files")}</span>
            </button>
            <button
              type="button"
              className={styles.instrumentToolBtn}
              data-active={terminalOpen ? "true" : "false"}
              disabled={!terminalSupported}
              title={
                terminalSupported
                  ? t("tasks.detail.quickBar.terminalToggle")
                  : t("tasks.detail.header.terminalUnsupported", {
                      machine: primaryNode?.name ?? t("tasks.detail.header.thisMachine"),
                    })
              }
              onClick={onToggleTerminal}
            >
              <span>{t("tasks.detail.quickBar.terminal")}</span>
              {runningTerminalCount > 0 && (
                <span className={styles.instrumentCount}>{runningTerminalCount}</span>
              )}
            </button>
            {(scrubberItems.length > 1 || hasMoreRuns) && (
              <button
                type="button"
                className={styles.instrumentToolBtn}
                data-active={turnsHistoryOpen ? "true" : "false"}
                onClick={() => setTurnsHistoryOpen(true)}
              >
                <span>{t("tasks.detail.quickBar.turns")}</span>
                <span className={styles.instrumentCount}>
                  {task.totalRuns ?? scrubberItems.length}
                </span>
              </button>
            )}
          </nav>

          {/* Desktop Live Multi-Repo Workspace Strip (flat inline, zero pills) */}
          {hasWorkspaceStrip && (
            <div className={ws.workspaceStrip}>
              {activeMounts.map((m) => {
                const runningWorker = task.runs.find(
                  (r) =>
                    (r.status === "running" || r.status === "starting") &&
                    r.cwdScope === `repos/${m.mountSlug}`,
                );
                const repoRecord = repos.find((r) => r.id === m.repoId || r.slug === m.mountSlug);
                return (
                  <MountedRepoChip
                    key={m.id}
                    taskId={task.id}
                    mount={m}
                    defaultBranch={repoRecord?.defaultBranch}
                    defaultFetchRemote={settings.fetchRemoteOnMount}
                    runningWorkerAlias={runningWorker?.alias ?? null}
                    isClosed={isClosed}
                    unmounting={unmountingSlug === m.mountSlug}
                    onFocusScope={() => setPreferredCwdScope(`repos/${m.mountSlug}`)}
                    onInspectDiff={() => onOpenInspectorTool("diff")}
                    onUnmount={() => void handleUnmountRepo(m.mountSlug)}
                    onRetargeted={() => void refreshTasks()}
                  />
                );
              })}

              {/* Dashed Ghost Neighbor Suggestions from Compounding Memory */}
              {!isClosed &&
                relatedSuggestions.map((sug) => {
                  const isMounting = mountingSlug === sug.repo.slug;
                  return (
                    <button
                      key={sug.repo.id}
                      type="button"
                      className={`${ws.ghostRepoChip} ${ws.workspaceGhostChip}`}
                      disabled={Boolean(mountingSlug)}
                      title={t("tasks.detail.workspace.relatedTooltip", {
                        slug: sug.repo.slug,
                        badge: sug.badgeText,
                      })}
                      onClick={() => void handleQuickMountRepo(sug.repo.slug)}
                    >
                      <Plus size={11} />
                      <span className="mono">
                        {isMounting
                          ? t("tasks.detail.workspace.mounting", { slug: sug.repo.slug })
                          : sug.repo.slug}
                      </span>
                      {!isMounting && <span className={ws.ghostRepoMeta}>{sug.badgeText}</span>}
                    </button>
                  );
                })}

              {/* Quick + Mount Adaptive Overlay */}
              {!isClosed && (
                <AdaptiveOverlay.Root
                  open={quickMountOpen}
                  onOpenChange={(open) => {
                    setQuickMountOpen(open);
                    if (open) {
                      setQuickMountFetchRemote(settings.fetchRemoteOnMount);
                    } else {
                      setQuickMountSearch("");
                      setQuickMountBranchRepo(null);
                    }
                  }}
                >
                  <AdaptiveOverlay.Trigger className={ws.stripActionBtn}>
                    <Plus size={12} />
                    <span>
                      {activeMounts.length === 0
                        ? t("tasks.detail.workspace.mountRepo")
                        : t("tasks.detail.workspace.mount")}
                    </span>
                  </AdaptiveOverlay.Trigger>
                  <AdaptiveOverlay.Content
                    title={
                      quickMountBranchRepo
                        ? t("tasks.detail.quickMount.baseBranchTitle", {
                            slug: quickMountBranchRepo.slug,
                          })
                        : t("tasks.detail.mountDialog.title")
                    }
                    side="bottom"
                    align="start"
                    sideOffset={6}
                    className={ws.repoPickerPopup}
                    initialFocus={skipTouchInitialFocus}
                    style={quickMountBranchRepo ? { width: "auto", maxHeight: "none" } : undefined}
                  >
                    {renderQuickMountContent(() => setQuickMountOpen(false))}
                  </AdaptiveOverlay.Content>
                </AdaptiveOverlay.Root>
              )}
            </div>
          )}
        </div>
        <FrontierSyncIndicator context="conversation" />
      </header>

      {/* Main Thread Stage + Responsive Ambient Margin Rail (Option B) */}
      <div className={ambientStyles.threadBodyStage}>
        <div className={ambientStyles.threadMainColumn}>
          {/* Editorial Conversation Timeline */}
          <div ref={timelineViewportRef} className={styles.timelineViewport}>
            <TimelineScrubber
              items={detailLoaded ? scrubberItems : []}
              viewportRef={timelineViewportRef}
              visibleRunIds={visibleRunIds}
              onSelectRun={handleJumpToRun}
              hasMoreEarlier={detailLoaded && hasMoreRuns}
              earlierCount={earlierTopLevelCount}
              loadingEarlier={loadingOlderRuns}
              onLoadEarlier={() => {
                void handleLoadOlder();
              }}
            />
            <div
              ref={timelineScrollRef}
              className={styles.timelineScroll}
              onScroll={handleTimelineScroll}
            >
              <div ref={timelineInnerRef} className={styles.timelineInner}>
                <div className={styles.timelineTop}>
                  {detailLoaded && hasMoreRuns && (
                    <div className={styles.loadEarlierRow}>
                      <button
                        type="button"
                        className={styles.loadEarlierBtn}
                        disabled={loadingOlderRuns}
                        onClick={() => void handleLoadOlder()}
                      >
                        <ChevronUp size={13} />
                        {loadingOlderRuns
                          ? t("tasks.detail.timeline.loadingEarlier")
                          : remainingOlderCount > 0
                            ? t("tasks.detail.timeline.loadEarlierMore", {
                                count: remainingOlderCount,
                              })
                            : t("tasks.detail.timeline.loadEarlier")}
                      </button>
                    </div>
                  )}
                </div>

                {!detailLoaded ? (
                  detailError ? (
                    <div className={styles.timelineLoadError} role="alert">
                      <div className={styles.timelineLoadErrorBody}>
                        <div className={styles.timelineLoadErrorTitle}>
                          <AlertCircle size={14} color="var(--status-failed)" />
                          <span>{t("tasks.detail.loadError.title")}</span>
                        </div>
                        <p className={styles.timelineLoadErrorDesc}>
                          {t("tasks.detail.loadError.desc")}
                        </p>
                      </div>
                      <button
                        type="button"
                        className={ui.btn}
                        onClick={() => void hydrateTask(task.id, { force: true })}
                      >
                        <RefreshCw size={12.5} />
                        <span>{t("common.actions.retry")}</span>
                      </button>
                    </div>
                  ) : (
                    <div
                      className={styles.timelineSkeleton}
                      role="status"
                      aria-live="polite"
                      aria-label={t("tasks.detail.loadingConversation")}
                    >
                      <div className={styles.timelineSkelStatus}>
                        <span className={styles.timelineSkelTrack} aria-hidden="true">
                          <span className={styles.timelineSkelSweep} />
                        </span>
                        <span>{t("tasks.detail.loadingConversation")}</span>
                      </div>

                      <div className={styles.timelineSkelCanvas} aria-hidden="true">
                        {/* Ghost Turn 1: User Prompt + Editorial Work Spine + Response Prose */}
                        <div className={styles.timelineSkelTurn}>
                          <div className={styles.timelineSkelUserCard}>
                            <span className={styles.timelineSkelBar} style={{ width: "76%" }} />
                            <span className={styles.timelineSkelBar} style={{ width: "42%" }} />
                          </div>

                          <div className={styles.timelineSkelSpine}>
                            <span className={styles.timelineSkelMetaBar} style={{ width: "38%" }} />
                            <span className={styles.timelineSkelMetaBar} style={{ width: "26%" }} />
                          </div>

                          <div className={styles.timelineSkelProse}>
                            <span className={styles.timelineSkelBar} style={{ width: "92%" }} />
                            <span className={styles.timelineSkelBar} style={{ width: "84%" }} />
                            <span className={styles.timelineSkelBar} style={{ width: "58%" }} />
                          </div>
                        </div>

                        {/* Ghost Turn 2: Fades softly into canvas */}
                        <div className={styles.timelineSkelTurn}>
                          <div className={styles.timelineSkelUserCard}>
                            <span className={styles.timelineSkelBar} style={{ width: "56%" }} />
                          </div>

                          <div className={styles.timelineSkelProse}>
                            <span className={styles.timelineSkelBar} style={{ width: "88%" }} />
                            <span className={styles.timelineSkelBar} style={{ width: "64%" }} />
                          </div>
                        </div>
                      </div>
                    </div>
                  )
                ) : timelineItems.length === 0 ? (
                  <div
                    style={{ padding: "12px 0", color: "var(--text-secondary)", fontSize: 13.5 }}
                  >
                    {task.specMd ? (
                      <MarkdownView
                        content={task.specMd}
                        taskId={task.id}
                        onOpenFile={handleOpenFilePreview}
                        knownFileRefs={knownFileRefs}
                        mountedSlugs={activeMountSlugs}
                      />
                    ) : (
                      <span>{t("tasks.detail.empty.launchPrompt")}</span>
                    )}
                  </div>
                ) : (
                  <ChunkedTimeline
                    chunks={timelineChunks}
                    scrollRef={timelineScrollRef}
                    pinnedChunkIds={pinnedChunkIds}
                    onAboveViewportHeightShift={handleAboveViewportChunkShift}
                    renderItem={renderTimelineItem}
                  />
                )}

                <div className={styles.timelineTail}>
                  {tailDecisions.map((d) => (
                    <DecisionCard
                      key={d.id}
                      decision={d}
                      isPrimaryPending={d.id === primaryPendingDecisionId}
                    />
                  ))}

                  {taskPermissions.map((perm) => {
                    const owningRun = task.runs.find((r) => r.id === perm.runId);
                    return (
                      <PermissionApprovalCard
                        key={perm.requestId}
                        request={perm}
                        canSwitchToFullAuto={!owningRun?.readOnly}
                      />
                    );
                  })}

                  {closeWarning && (
                    <div className={ui.decisionCard}>
                      <div className={ui.rowBetween}>
                        <strong style={{ fontSize: 13.5 }}>
                          {closeWarning.dirty
                            ? t("tasks.detail.archive.uncommittedDetected")
                            : t("tasks.detail.archive.actionFailed")}
                        </strong>
                        <button
                          type="button"
                          className={`${ui.btn} ${ui.btnGhost}`}
                          style={{ padding: "3px 8px", fontSize: 12 }}
                          onClick={() => setCloseWarning(null)}
                        >
                          {t("common.actions.dismiss")}
                        </button>
                      </div>
                      <span
                        style={{ fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.5 }}
                      >
                        {closeWarning.message}
                      </span>
                      {closeWarning.dirty && (
                        <div className={ui.row}>
                          <button
                            type="button"
                            className={`${ui.btn} ${ui.btnPrimary}`}
                            onClick={() => {
                              setCloseWarning(null);
                              onOpenInspectorTool("diff");
                            }}
                          >
                            {t("tasks.detail.archive.reviewDiff")}
                          </button>
                          <button
                            type="button"
                            className={`${ui.btn} ${ui.btnDanger}`}
                            disabled={closing}
                            onClick={() => void handleClose("completed", true)}
                          >
                            {t("tasks.detail.archive.discardAndArchive")}
                          </button>
                        </div>
                      )}
                    </div>
                  )}

                  {reopenNotice && (
                    <div className={styles.closedBanner} style={{ marginTop: 6 }}>
                      <span>{reopenNotice}</span>
                      <button
                        type="button"
                        className={`${ui.btn} ${ui.btnGhost}`}
                        style={{ padding: "3px 8px", fontSize: 12, flexShrink: 0 }}
                        onClick={() => setReopenNotice(null)}
                      >
                        {t("common.actions.dismiss")}
                      </button>
                    </div>
                  )}

                  <div ref={bottomRef} />
                </div>
              </div>
            </div>

            <AnimatePresence>
              {showScrollToBottom &&
                (activeRun ? (
                  <ActiveRunFrontierPill
                    key="live-frontier-pill"
                    activeRun={activeRun}
                    activeEvents={eventsByRun.get(activeRun.id) ?? EMPTY_EVENTS}
                    mountEventCount={(mountEventsByRunId.get(activeRun.id) ?? EMPTY_EVENTS).length}
                    hasPendingPermission={
                      (pendingPermissionsByRunId.get(activeRun.id)?.length ?? 0) > 0
                    }
                    hasPendingDecision={(decisionsByRun.get(activeRun.id) ?? EMPTY_DECISIONS).some(
                      (d) => d.status === "pending",
                    )}
                    onJumpToLive={() => enterFollowing()}
                  />
                ) : (
                  <div key="scroll-to-bottom-pill" className={styles.scrollToBottomAnchor}>
                    <m.button
                      type="button"
                      className={styles.scrollToBottomBtn}
                      data-unread={hasUnreadBelow ? "true" : "false"}
                      aria-label={t("tasks.detail.scrollToLatest")}
                      title={t("tasks.detail.scrollToLatest")}
                      initial={{ opacity: 0, y: 12, scale: 0.92 }}
                      animate={{ opacity: 1, y: 0, scale: 1 }}
                      exit={{ opacity: 0, y: 10, scale: 0.92 }}
                      transition={VAEL_SPRING_SNAPPY}
                      onClick={() => enterFollowing()}
                    >
                      {hasUnreadBelow && (
                        <span className={styles.scrollToBottomDot} aria-hidden="true" />
                      )}
                      <ArrowDown size={14} />
                    </m.button>
                  </div>
                ))}
            </AnimatePresence>
          </div>

          {/* Pinned Bottom Composer */}
          <ComposerDock
            editing={Boolean(editingTurn)}
            className={styles.composerDock}
            innerClassName={styles.composerDockInner}
          >
            {isClosed ? (
              <div className={styles.closedBanner}>
                <span>{closedBannerText}</span>
                <button
                  type="button"
                  className={ui.btn}
                  style={{ flexShrink: 0 }}
                  disabled={reopening}
                  onClick={() => void handleReopen()}
                >
                  <RotateCcw size={13} />
                  <span>
                    {reopening
                      ? t("tasks.detail.closed.reopening")
                      : t("tasks.detail.closed.reopen")}
                  </span>
                </button>
              </div>
            ) : (
              <>
                {editingTurn && (
                  <div className={styles.editingBanner}>
                    <div className={styles.editingBannerLeft}>
                      <History size={13} color="var(--brand-gold)" style={{ flexShrink: 0 }} />
                      <span className={styles.editingBannerTitle}>
                        {editingTurn.preview
                          ? t("tasks.detail.editing.bannerTitleTurn", {
                              turn: editingTurn.preview.turnNumber,
                            })
                          : t("tasks.detail.editing.bannerTitleFallback")}
                      </span>
                      <span className={styles.editingBannerHint}>
                        {editingTurn.loadingPreview
                          ? t("tasks.detail.editing.checkingSnapshot")
                          : editingTurn.preview?.hasCodeChanges
                            ? t("tasks.detail.editing.filesChanged", {
                                count: editingTurn.preview.repos.reduce(
                                  (sum, r) => sum + r.changedFilesCount,
                                  0,
                                ),
                              })
                            : editingTurn.preview
                              ? t("tasks.detail.editing.noCodeChanges")
                              : t("tasks.detail.editing.pressEsc")}
                      </span>
                    </div>
                    <button
                      type="button"
                      className={`${ui.btn} ${ui.btnGhost}`}
                      style={{ fontSize: 11.5, padding: "2px 8px" }}
                      onClick={() => {
                        setEditingTurn(null);
                        setRewindError(null);
                      }}
                    >
                      <X size={12} /> {t("common.actions.cancel")}
                    </button>
                  </div>
                )}
                {rewindError && (
                  <div
                    className={styles.rewindWarningBox}
                    style={{ marginBottom: 8, color: "var(--status-failed)" }}
                  >
                    {rewindError}
                  </div>
                )}
                <ChatComposer
                  key={editingTurn ? `${task.id}:edit:${editingTurn.run.id}` : task.id}
                  draftKey={editingTurn ? null : task.id}
                  optimisticClear={!editingTurn}
                  mode="reply"
                  docked={isCompact}
                  initialAgentId={
                    editingTurn?.run.agentId ?? lastRun?.agentId ?? task.defaultAgentId
                  }
                  initialModel={editingTurn?.run.model ?? lastRun?.model ?? task.defaultModel}
                  initialPermissionMode={
                    editingTurn?.run.permissionMode ?? lastRun?.permissionMode ?? null
                  }
                  initialReadOnly={editingTurn?.run.readOnly ?? lastRun?.readOnly ?? false}
                  initialProviderOptions={
                    editingTurn?.run.providerOptions ??
                    lastCompletedLeadRun?.providerOptions ??
                    null
                  }
                  mountedRepos={activeMounts}
                  preferredCwdScope={editingTurn?.run.cwdScope ?? preferredCwdScope}
                  targetNodeId={primaryNodeId}
                  taskMachineMissing={taskMachineMissing}
                  activeRunId={editingTurn ? null : (activeRun?.id ?? null)}
                  activeRunModel={editingTurn ? null : (activeRun?.model ?? null)}
                  activeRunReadOnly={editingTurn ? false : Boolean(activeRun?.readOnly)}
                  queuedMessages={editingTurn ? [] : (task.queuedMessages ?? [])}
                  queuePausedReason={editingTurn ? null : (task.queuePausedReason ?? null)}
                  busy={rewindBusy || isOptimisticTaskId(task.id)}
                  prefillPrompt={prefillPrompt}
                  prefillAttachments={prefillAttachments}
                  onPrefillConsumed={() => setPrefillPrompt(null)}
                  onPrefillAttachmentsConsumed={() => setPrefillAttachments(null)}
                  onRequestMountRepo={handleQuickMountRepo}
                  onOpenMountPicker={() => {
                    setMountFetchRemote(settings.fetchRemoteOnMount);
                    setMountDialogError(null);
                    setMountOpen(true);
                  }}
                  onToggleInspector={onToggleInspector}
                  onSubmit={handleSendMessage}
                  onQueueMessage={editingTurn ? undefined : handleQueueMessage}
                  onSteerMessage={editingTurn ? undefined : handleSteerMessage}
                  onPromoteQueuedToSteer={editingTurn ? undefined : handlePromoteQueuedToSteer}
                  onEditQueuedMessage={editingTurn ? undefined : handleEditQueuedMessage}
                  onDeleteQueuedMessage={editingTurn ? undefined : handleDeleteQueuedMessage}
                  onClearQueuedMessages={editingTurn ? undefined : handleClearQueuedMessages}
                  onResumeQueue={editingTurn ? undefined : handleResumeQueue}
                  onCancelRun={handleCancelRun}
                  onUpdateActiveRunPermissionMode={
                    editingTurn ? undefined : handleUpdateActiveRunPermissionMode
                  }
                />
              </>
            )}
          </ComposerDock>
        </div>

        {/* Floating Ambient Context Card in Right Whitespace (3-tier responsive geometry) */}
        <aside
          className={ambientStyles.ambientRail}
          data-inspector-open={inspectorOpen ? "true" : "false"}
          aria-label={t("tasks.detail.header.contextTitle")}
        >
          <TaskAmbientCard
            task={task}
            primaryNode={primaryNode ?? null}
            activeMounts={activeMounts}
            repos={repos}
            relatedSuggestions={relatedSuggestions}
            diffStatsBySlug={diffStatsBySlug}
            runningWorkerBySlug={runningWorkerBySlug}
            defaultFetchRemote={settings.fetchRemoteOnMount}
            isClosed={isClosed}
            mountingSlug={mountingSlug}
            unmountingSlug={unmountingSlug}
            renderQuickMountContent={renderQuickMountContent}
            quickMountTitle={
              quickMountBranchRepo
                ? t("tasks.detail.quickMount.baseBranchTitle", {
                    slug: quickMountBranchRepo.slug,
                  })
                : t("tasks.detail.mountDialog.title")
            }
            onQuickMountOpenChange={(open) => {
              if (open) {
                setQuickMountFetchRemote(settings.fetchRemoteOnMount);
              } else {
                setQuickMountSearch("");
                setQuickMountBranchRepo(null);
              }
            }}
            onJumpToRun={handleJumpToRun}
            onFocusScope={setPreferredCwdScope}
            onOpenInspectorTool={onOpenInspectorTool}
            onQuickMountRepo={(slug) => void handleQuickMountRepo(slug)}
            onOpenMountPicker={() => {
              setMountFetchRemote(settings.fetchRemoteOnMount);
              setMountDialogError(null);
              setMountOpen(true);
            }}
            onUnmountRepo={(slug) => void handleUnmountRepo(slug)}
            onRefreshTasks={refreshTasks}
          />
        </aside>
      </div>

      {/* Discard Worktrees Confirmation Dialog */}
      <AlertDialog
        open={killConfirmOpen}
        onOpenChange={setKillConfirmOpen}
        title={t("tasks.detail.kill.title")}
        description={
          hasActiveDirectMount
            ? t("tasks.detail.kill.descriptionWithDirect")
            : t("tasks.detail.kill.descriptionDefault")
        }
        tone="danger"
        confirmLabel={t("tasks.detail.kill.confirmLabel")}
        busy={closing}
        busyLabel={t("tasks.detail.kill.busyLabel")}
        onConfirm={() => void handleClose("killed")}
      />

      {/* Delete Task Confirmation Dialog */}
      <AlertDialog
        open={deleteConfirmOpen}
        onOpenChange={(open) => {
          setDeleteConfirmOpen(open);
          if (!open) setDeleteError(null);
        }}
        title={t("tasks.detail.delete.title")}
        description={
          hasActiveWorktreeMount && hasActiveDirectMount
            ? t("tasks.detail.delete.descBoth")
            : hasActiveWorktreeMount
              ? t("tasks.detail.delete.descWorktree")
              : hasActiveDirectMount
                ? t("tasks.detail.delete.descDirect")
                : t("tasks.detail.delete.descBase")
        }
        error={deleteError}
        tone="danger"
        confirmLabel={t("tasks.detail.delete.confirmLabel")}
        busy={deleting}
        busyLabel={t("tasks.detail.delete.busyLabel")}
        onConfirm={() => void handleDeleteTask()}
      />

      {/* Rewind & Code Snapshot Confirmation Dialog */}
      <Dialog.Root
        open={pendingRewindConfirm !== null}
        onOpenChange={(open) => {
          if (!open && !rewindBusy) setPendingRewindConfirm(null);
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className={ui.dialogBackdrop} />
          <Dialog.Popup
            className={ui.dialogPopup}
            style={{ width: "min(520px, calc(100vw - 28px))" }}
          >
            {pendingRewindConfirm && (
              <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                <div>
                  <Dialog.Title className={ui.dialogTitle}>
                    <History
                      size={15}
                      color="var(--brand-gold)"
                      style={{ marginRight: 6, verticalAlign: "text-bottom" }}
                    />
                    {t("tasks.detail.rewind.title", {
                      turn: pendingRewindConfirm.preview.turnNumber,
                    })}
                  </Dialog.Title>
                  <Dialog.Description className={ui.dialogDesc} style={{ marginBottom: 0 }}>
                    {pendingRewindConfirm.preview.supersededRunCount > 1
                      ? t("tasks.detail.rewind.descMultiple", {
                          count: pendingRewindConfirm.preview.supersededRunCount,
                          turn: pendingRewindConfirm.preview.turnNumber,
                        })
                      : t("tasks.detail.rewind.descSingle", {
                          turn: pendingRewindConfirm.preview.turnNumber,
                        })}{" "}
                    {pendingRewindConfirm.preview.sessionMode === "acp_fork"
                      ? t("tasks.detail.rewind.sessionAcpFork")
                      : pendingRewindConfirm.preview.sessionMode === "session_reuse"
                        ? t("tasks.detail.rewind.sessionReuse")
                        : t("tasks.detail.rewind.sessionFresh")}
                  </Dialog.Description>
                </div>

                {pendingRewindConfirm.preview.repos.length > 0 && (
                  <div className={styles.rewindRepoList}>
                    {pendingRewindConfirm.preview.repos.map((repo) => (
                      <div
                        key={`${repo.nodeId}:${repo.mountSlug}`}
                        className={styles.rewindRepoRow}
                      >
                        <span className="mono" style={{ color: "var(--text-primary)" }}>
                          {repo.mountSlug}
                        </span>
                        <span style={{ color: "var(--text-secondary)", fontSize: 11.5 }}>
                          {repo.mountedAfterCheckpoint
                            ? t("tasks.detail.rewind.repoMountedAfterTurn")
                            : repo.skippedReason === "non_git"
                              ? t("tasks.detail.rewind.repoNonGit")
                              : repo.skippedReason === "node_offline"
                                ? t("tasks.detail.rewind.repoNodeOffline")
                                : repo.hasChanges
                                  ? [
                                      t("tasks.detail.rewind.repoFilesChanged", {
                                        count: repo.changedFilesCount,
                                      }),
                                      repo.headChanged
                                        ? t("tasks.detail.rewind.repoHeadMoved")
                                        : null,
                                      repo.pushedAheadOfCheckpoint
                                        ? t("tasks.detail.rewind.repoPushed")
                                        : null,
                                    ]
                                      .filter(Boolean)
                                      .join(" · ")
                                  : t("tasks.detail.rewind.repoUnchanged")}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                {pendingRewindConfirm.preview.checkpointId &&
                  pendingRewindConfirm.preview.hasCodeChanges && (
                    <label htmlFor="rewind-restore-code" className={styles.rewindCheckboxRow}>
                      <Checkbox
                        id="rewind-restore-code"
                        checked={pendingRewindConfirm.restoreCode}
                        onCheckedChange={(checked) =>
                          setPendingRewindConfirm((prev) =>
                            prev ? { ...prev, restoreCode: checked } : null,
                          )
                        }
                      />
                      <span style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                        <strong style={{ fontSize: 12.5, color: "var(--text-primary)" }}>
                          {t("tasks.detail.rewind.restoreCodeTitle", {
                            turn: pendingRewindConfirm.preview.turnNumber,
                          })}
                        </strong>
                        <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                          {t("tasks.detail.rewind.restoreCodeDesc")}
                        </span>
                      </span>
                    </label>
                  )}

                {pendingRewindConfirm.preview.warnings.length > 0 && (
                  <div className={styles.rewindWarningBox}>
                    {pendingRewindConfirm.preview.warnings.map((w) => (
                      <span key={w}>{w}</span>
                    ))}
                  </div>
                )}

                <div className={ui.dialogActions}>
                  <Dialog.Close className={ui.btn} disabled={rewindBusy}>
                    {t("common.actions.cancel")}
                  </Dialog.Close>
                  <button
                    type="button"
                    className={`${ui.btn} ${ui.btnPrimary}`}
                    disabled={rewindBusy}
                    onClick={() =>
                      void executeRewindSubmit(
                        pendingRewindConfirm.targetRun,
                        pendingRewindConfirm.payload,
                        pendingRewindConfirm.restoreCode,
                      )
                    }
                  >
                    <RotateCcw size={13} />
                    {rewindBusy
                      ? t("tasks.detail.rewind.rewinding")
                      : pendingRewindConfirm.restoreCode
                        ? t("tasks.detail.rewind.restoreAndSend")
                        : t("tasks.detail.rewind.rewindAndSend")}
                  </button>
                </div>
              </div>
            )}
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Undo Rewind Confirmation Dialog (shown only when workspace code will also be restored) */}
      <Dialog.Root
        open={pendingUndoConfirm !== null}
        onOpenChange={(open) => {
          if (!open && !undoingRewindId) setPendingUndoConfirm(null);
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className={ui.dialogBackdrop} />
          <Dialog.Popup className={ui.dialogPopup} style={{ maxWidth: 480 }}>
            {pendingUndoConfirm && (
              <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                <div>
                  <Dialog.Title className={ui.dialogTitle}>
                    <RotateCcw
                      size={15}
                      color="var(--brand-gold)"
                      style={{ marginRight: 6, verticalAlign: "text-bottom" }}
                    />
                    {t("tasks.detail.rewind.undoTitle")}
                  </Dialog.Title>
                  <Dialog.Description className={ui.dialogDesc} style={{ marginBottom: 0 }}>
                    {t("tasks.detail.rewind.undoDesc")}
                  </Dialog.Description>
                </div>

                {pendingUndoConfirm.preview.repos.length > 0 && (
                  <div className={styles.rewindRepoList}>
                    {pendingUndoConfirm.preview.repos.map((repo) => (
                      <div
                        key={`${repo.nodeId}:${repo.mountSlug}`}
                        className={styles.rewindRepoRow}
                      >
                        <span className="mono" style={{ color: "var(--text-primary)" }}>
                          {repo.mountSlug}
                        </span>
                        <span style={{ color: "var(--text-secondary)", fontSize: 11.5 }}>
                          {repo.mountedAfterCheckpoint
                            ? t("tasks.detail.rewind.repoMountedAfterSnapshot")
                            : repo.skippedReason === "non_git"
                              ? t("tasks.detail.rewind.repoNonGit")
                              : repo.skippedReason === "node_offline"
                                ? t("tasks.detail.rewind.repoNodeOffline")
                                : repo.hasChanges
                                  ? [
                                      t("tasks.detail.rewind.repoFilesRevert", {
                                        count: repo.changedFilesCount,
                                      }),
                                      repo.headChanged
                                        ? t("tasks.detail.rewind.repoHeadMoved")
                                        : null,
                                      repo.pushedAheadOfCheckpoint
                                        ? t("tasks.detail.rewind.repoPushed")
                                        : null,
                                    ]
                                      .filter(Boolean)
                                      .join(" · ")
                                  : t("tasks.detail.rewind.repoUnchanged")}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                {pendingUndoConfirm.preview.warnings.length > 0 && (
                  <div className={styles.rewindWarningBox}>
                    {pendingUndoConfirm.preview.warnings.map((w) => (
                      <span key={w}>{w}</span>
                    ))}
                  </div>
                )}

                <div className={ui.dialogActions}>
                  <Dialog.Close className={ui.btn} disabled={undoingRewindId !== null}>
                    {t("common.actions.cancel")}
                  </Dialog.Close>
                  <button
                    type="button"
                    className={`${ui.btn} ${ui.btnPrimary}`}
                    disabled={undoingRewindId !== null}
                    onClick={() => void executeUndoRewind(pendingUndoConfirm.rewindId)}
                  >
                    <RotateCcw size={13} />
                    {undoingRewindId !== null
                      ? t("tasks.detail.rewind.undoRestoring")
                      : t("tasks.detail.rewind.undoRestore")}
                  </button>
                </div>
              </div>
            )}
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Mobile / Quick Turns History Sheet */}
      <Dialog.Root open={turnsHistoryOpen} onOpenChange={setTurnsHistoryOpen}>
        <Dialog.Portal>
          <Dialog.Backdrop className={ui.dialogBackdrop} />
          <Dialog.Popup className={ui.dialogPopup} style={{ maxWidth: 460 }}>
            <Dialog.Title className={ui.dialogTitle}>
              <History size={15} style={{ marginRight: 6, verticalAlign: "text-bottom" }} />
              {t("tasks.detail.turnsSheet.title")}
            </Dialog.Title>
            <Dialog.Description className={ui.dialogDesc}>
              {t("tasks.detail.turnsSheet.desc")}
            </Dialog.Description>
            {hasMoreRuns && (
              <button
                type="button"
                className={ui.btn}
                style={{ width: "100%", justifyContent: "center", marginBottom: 8 }}
                disabled={loadingOlderRuns}
                onClick={() => void handleLoadOlder()}
              >
                <ChevronUp size={13} />
                {loadingOlderRuns
                  ? t("tasks.detail.timeline.loadingEarlier")
                  : remainingOlderCount > 0
                    ? t("tasks.detail.timeline.loadEarlierMore", { count: remainingOlderCount })
                    : t("tasks.detail.timeline.loadEarlier")}
              </button>
            )}
            <div className={styles.turnsSheetList}>
              {scrubberItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={styles.turnsSheetRow}
                  data-visible={visibleRunIds.has(item.id) ? "true" : "false"}
                  onClick={() => {
                    setTurnsHistoryOpen(false);
                    handleJumpToRun(item.id);
                  }}
                >
                  <div className={styles.turnsSheetTop}>
                    <span className={ui.row} style={{ gap: 6 }}>
                      <span className="mono">#{item.index + 1}</span>
                      <span>{item.metaLabel}</span>
                    </span>
                    {item.badgeLabel && (
                      <span
                        className={ui.badge}
                        data-tone={
                          item.tone === "decision"
                            ? "decision"
                            : item.tone === "failed"
                              ? "failed"
                              : item.tone === "active"
                                ? "active"
                                : "closed"
                        }
                      >
                        {item.badgeLabel}
                      </span>
                    )}
                  </div>
                  <span className={styles.turnsSheetHeadline}>{item.headline}</span>
                </button>
              ))}
            </div>
            <div className={ui.dialogActions}>
              <Dialog.Close className={ui.btn}>{t("common.actions.close")}</Dialog.Close>
            </div>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Mount Repo Dialog */}
      <Dialog.Root
        open={mountOpen}
        onOpenChange={(open) => {
          setMountOpen(open);
          if (open) {
            setMountMode(
              dialogMountPolicy.nodeSupportsDirect ? settings.defaultMountMode : "worktree",
            );
            setMountFetchRemote(settings.fetchRemoteOnMount);
            setMountDialogError(null);
          } else {
            setMountDialogPickerOpen(false);
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className={ui.dialogBackdrop} />
          <Dialog.Popup className={ui.dialogPopup} initialFocus={skipTouchInitialFocus}>
            <Dialog.Title className={ui.dialogTitle}>
              <FolderGit2 size={15} style={{ marginRight: 6, verticalAlign: "text-bottom" }} />
              {t("tasks.detail.mountDialog.title")}
            </Dialog.Title>
            <Dialog.Description className={ui.dialogDesc}>
              {nodes.length >= 2 && primaryNode
                ? t("tasks.detail.mountDialog.descMachine", { machine: primaryNode.name })
                : t("tasks.detail.mountDialog.descGeneric")}
            </Dialog.Description>
            <form
              onSubmit={handleMount}
              style={{ display: "flex", flexDirection: "column", gap: 12 }}
            >
              <label className={ui.field}>
                <span className={ui.fieldLabel}>
                  {t("tasks.detail.mountDialog.repoInputLabel")}
                </span>
                <input
                  className={ui.input}
                  list="vael-repo-suggestions"
                  value={repoRef}
                  onChange={(e) => {
                    setRepoRef(e.target.value);
                    setMountDialogPickerOpen(false);
                  }}
                  placeholder={t("tasks.detail.mountDialog.repoInputPlaceholder")}
                  required
                />
                <datalist id="vael-repo-suggestions">
                  {repos
                    .filter(
                      (r) =>
                        nodes.length < 2 ||
                        !primaryNodeId ||
                        classifyRepoForMachine(r, primaryNodeId, nodes).availability !==
                          "other_local_only",
                    )
                    .map((r) => (
                      <option key={r.id} value={r.slug} />
                    ))}
                </datalist>
              </label>

              {isDialogRepoOtherLocalOnly && matchedDialogRepo && primaryNode && (
                <div className={`${ws.mountInlineStatus} ${ws.mountInlineError}`}>
                  {rich(
                    "tasks.detail.mountDialog.otherLocalOnly",
                    {
                      slug: matchedDialogRepo.slug,
                      owner:
                        matchedDialogClassification?.localNodes[0]?.name ??
                        t("tasks.detail.mountDialog.anotherMachine"),
                      target: primaryNode.name,
                    },
                    {
                      mono: (children) => <span className="mono">{children}</span>,
                      strong: (children) => <strong>{children}</strong>,
                    },
                  )}
                </div>
              )}

              <div className={ui.field}>
                <span className={ui.fieldLabel}>{t("tasks.detail.mountDialog.modeLabel")}</span>
                <SegmentedControl<MountMode>
                  value={mountMode}
                  fullWidth
                  onChange={(nextMode) => {
                    setMountMode(nextMode);
                    if (nextMode === "direct") {
                      setMountDialogPickerOpen(false);
                    }
                  }}
                  options={[
                    {
                      value: "direct",
                      label: t("tasks.detail.mountDialog.directOption"),
                      icon: <FolderOpen size={13} />,
                      disabled: !canUseDirectInDialog,
                      title:
                        dialogDirectDisabledExplanation ??
                        t("tasks.detail.mountDialog.directOptionTitle"),
                    },
                    {
                      value: "worktree",
                      label: t("tasks.detail.mountDialog.worktreeOption"),
                      icon: <GitBranch size={13} />,
                      disabled: isDialogRepoOtherLocalOnly,
                      title: t("tasks.detail.mountDialog.worktreeOptionTitle"),
                    },
                  ]}
                />
                {mountMode === "direct" ? (
                  <span style={{ fontSize: 11.5, color: "var(--text-secondary)", lineHeight: 1.4 }}>
                    {t("tasks.detail.mountDialog.directDesc")}
                  </span>
                ) : !canUseDirectInDialog && dialogDirectDisabledExplanation ? (
                  <div
                    className={ws.mountModeCalloutCard}
                    data-tone={
                      dialogMountPolicy.directDisabledReason === "occupied_by_task"
                        ? "lock"
                        : isDialogRepoOtherLocalOnly
                          ? "error"
                          : "default"
                    }
                  >
                    <span>{dialogDirectDisabledExplanation}</span>
                    {dialogMountPolicy.directDisabledReason === "occupied_by_task" &&
                      dialogMountPolicy.occupyingDirect && (
                        <>
                          <div className={ws.directLockTaskRow}>
                            <span className={ws.directLockTaskName}>
                              {dialogMountPolicy.occupyingDirect.task.title}
                            </span>
                            <span
                              className={ws.directLockTaskState}
                              data-running={
                                dialogMountPolicy.occupyingDirect.isRunning ? "true" : "false"
                              }
                            >
                              {dialogMountPolicy.occupyingDirect.isRunning
                                ? t("tasks.detail.mountDialog.running")
                                : t("tasks.detail.mountDialog.idle")}
                            </span>
                          </div>
                          <div className={ws.mountModeActions}>
                            <button
                              type="button"
                              className={ui.btn}
                              style={{ padding: "4px 9px", fontSize: 11.5 }}
                              onClick={() => {
                                setMountOpen(false);
                                if (dialogMountPolicy.occupyingDirect) {
                                  selectTask(dialogMountPolicy.occupyingDirect.task.id);
                                }
                              }}
                            >
                              {t("tasks.detail.mountDialog.openTask")}
                            </button>
                            {!dialogMountPolicy.occupyingDirect.isRunning && (
                              <button
                                type="button"
                                className={`${ui.btn} ${ui.btnPrimary}`}
                                style={{ padding: "4px 9px", fontSize: 11.5 }}
                                disabled={releasingDialogDirect}
                                onClick={() => void handleReleaseDialogDirectAndUseLocal()}
                              >
                                {releasingDialogDirect
                                  ? t("tasks.detail.mountDialog.releasing")
                                  : t("tasks.detail.mountDialog.releaseAndUseLocal")}
                              </button>
                            )}
                          </div>
                        </>
                      )}
                  </div>
                ) : (
                  <span style={{ fontSize: 11.5, color: "var(--text-secondary)", lineHeight: 1.4 }}>
                    {t("tasks.detail.mountDialog.worktreeDesc")}
                  </span>
                )}
              </div>

              {mountMode === "worktree" && !isDialogRepoOtherLocalOnly && (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <label className={ui.field}>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                      }}
                    >
                      <span className={ui.fieldLabel}>
                        {t("tasks.detail.mountDialog.baseRefLabel")}
                      </span>
                      {matchedDialogRepo && (
                        <button
                          type="button"
                          className={ui.btn}
                          style={{ padding: "2px 8px", fontSize: 11.5 }}
                          onClick={() => setMountDialogPickerOpen((v) => !v)}
                        >
                          <GitBranch size={11} />
                          {mountDialogPickerOpen
                            ? t("tasks.detail.mountDialog.hideBranches")
                            : t("tasks.detail.mountDialog.browseBranches")}
                        </button>
                      )}
                    </div>
                    <input
                      className={`${ui.input} mono`}
                      value={mountBaseRef}
                      onChange={(e) => setMountBaseRef(e.target.value)}
                      placeholder={
                        matchedDialogRepo && dialogDefaultBase
                          ? t("tasks.detail.mountDialog.baseRefPlaceholderDefault", {
                              branch: dialogDefaultBase.label,
                            })
                          : t("tasks.detail.mountDialog.baseRefPlaceholder")
                      }
                    />
                  </label>

                  {matchedDialogRepo && mountDialogPickerOpen && (
                    <BranchPickerPanel
                      embedded
                      repoRef={matchedDialogRepo.id}
                      nodeId={primaryNodeId ?? undefined}
                      selectedRef={mountBaseRef.trim() || undefined}
                      excludeTaskId={task.id}
                      fetchRemote={mountFetchRemote}
                      onSelect={(ref) => {
                        setMountBaseRef(ref);
                        setMountDialogPickerOpen(false);
                      }}
                    />
                  )}
                </div>
              )}

              <BranchFetchSwitch
                standalone
                checked={mountFetchRemote}
                onChange={setMountFetchRemote}
                label={
                  mountMode === "direct"
                    ? t("tasks.detail.mountDialog.fetchDirect")
                    : t("tasks.detail.mountDialog.fetchWorktree")
                }
              />

              {mountDialogError && (
                <div className={`${ws.mountInlineStatus} ${ws.mountInlineError}`}>
                  {mountDialogError}
                </div>
              )}

              <div className={ui.dialogActions}>
                <Dialog.Close className={ui.btn}>{t("common.actions.cancel")}</Dialog.Close>
                <button
                  type="submit"
                  className={`${ui.btn} ${ui.btnPrimary}`}
                  disabled={mountBusy || isDialogRepoOtherLocalOnly}
                >
                  {mountBusy
                    ? t("tasks.detail.mountDialog.mounting")
                    : mountMode === "direct"
                      ? t("tasks.detail.mountDialog.mountLocal")
                      : t("tasks.detail.mountDialog.mountWorktree")}
                </button>
              </div>
            </form>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
      <ForkTaskDialog
        taskId={task.id}
        taskTitle={task.title}
        open={forkDialogOpen}
        onOpenChange={setForkDialogOpen}
      />
    </div>
  );
}
