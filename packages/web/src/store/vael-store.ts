import {
  createTranslator,
  isLocalePreference,
  type LocalePreference,
  type MessageCatalog,
  PSEUDO_LOCALE,
  type RuntimeLocale,
} from "@vael/i18n";
import { getCachedWebLocaleCatalog, loadWebLocaleCatalog, webEnMessages } from "@vael/i18n/web";
import {
  type AgentCatalogEntry,
  type AgentProbeResult,
  type AgentProfile,
  type AgentSetupProgress,
  type AuthSessionState,
  type BotConnectionRequest,
  BotConnectionRequestsSchema,
  BRAND,
  type ClientSyncDelta,
  type ClientSyncMode,
  countAttentionBadge,
  type GlobalSettings,
  type GlobalSettingsPatch,
  type GlobalSkillRecord,
  type HubMigrationState,
  type NodeRecord,
  type PendingElicitationRequest,
  type PendingPermissionRequest,
  type RelayAuthCallbackResult,
  type RepoEdgeRecord,
  type RepoWithLocations,
  type RespondAuthElicitationInput,
  type RespondPermissionInput,
  type RespondRunElicitationInput,
  type RunRecord,
  type RunStreamMessage,
  type RunTranscript,
  type StartAgentAuthInput,
  type SyncedUiPreferences,
  type SystemUpdateStatus,
  type TaskDetail,
  type TerminalSessionRecord,
  type UpsertAgentProfileInput,
  type VaelEvent,
} from "@vael/shared";
import { create } from "zustand";
import {
  buildWsAuthParams,
  getSavedAuthToken,
  isProxyAuthError,
  isUnauthorizedError,
  setApiErrorTranslator,
  setSavedAuthToken,
  subscribeProxyAuthRequired,
  vaelApi,
} from "../api/client.js";
import { getHostBridge } from "../host/index.js";
import { type BotInbox, defaultPersonalTask } from "../lib/bot-conversations.js";
import { deleteComposerDraft } from "../lib/composer-drafts.js";
import { shouldResyncAfterPong } from "../lib/connection-lifecycle.js";
import type { SendShortcutMode } from "../lib/input-device.js";
import {
  applyResolvedLocale,
  loadLocalePreference,
  readUrlLocaleOverride,
  resolveBrowserLocale,
  saveLocalePreference,
} from "../lib/locale.js";
import { resolveDefaultOnlineNodeId } from "../lib/machines.js";
import {
  applyPaletteToDocument,
  loadPalettePreference,
  type PalettePreference,
  savePalettePreference,
} from "../lib/palette.js";
import {
  SIDEBAR_DEFAULT_WIDTH,
  sanitizeStoredInspectorWidth,
  sanitizeStoredSidebarWidth,
} from "../lib/pane-sizing.js";
import { getExistingPushSubscription } from "../lib/pwa.js";
import { normalizeSettingsTab, type SettingsTab } from "../lib/settings-directory.js";
import {
  applyResolvedTheme,
  getSystemTheme,
  loadThemePreference,
  type ResolvedTheme,
  resolveTheme,
  saveThemePreference,
  type ThemePreference,
} from "../lib/theme.js";
import {
  arePalettePreferencesEqual,
  extractSyncedUiPreferencePatch,
  readExplicitLocalSyncedPreferences,
  reconcileHubUiPreferences,
  UI_PREFS_STORAGE_KEY,
} from "../lib/ui-preferences-sync.js";
import { ManagedWsTransport } from "../lib/ws-transport.js";
import {
  appendEventBounded,
  appendOptimisticRun,
  appendOptimisticTask,
  applyClientSyncDelta,
  applyEventSnapshot,
  applyRunUpdate,
  isDetailEventType,
  isOptimisticRunId,
  isOptimisticTaskId,
  mergeTaskSnapshot,
  preserveOptimisticRuns,
  reconcileOptimisticRun,
  reconcileOptimisticTask,
  removeOptimisticRun,
  removeOptimisticTask,
  removeTaskElicitation,
  removeTaskPermission,
  replaceRun,
  type TaskDetailCache,
  upsertTaskElicitation,
  upsertTaskPermission,
} from "./event-snapshots.js";
import { LiveRunTracker } from "./live-runs.js";

export type { SettingsTab };

export function agentProgressKey(nodeId: string | null | undefined, agentId: string): string {
  return `${nodeId || "default"}::${agentId}`;
}
export type NavSection = "tasks" | "settings" | SettingsTab | "general" | "preferences";

export type DiffDefaultExpand = "auto" | "expanded" | "collapsed";
export type DiffDefaultStyle = "unified" | "split";
export type SidebarGroupBy = "status" | "repo" | "machine";
export type TerminalDockMode = "right" | "bottom";
export type { SendShortcutMode };

export interface UiPreferences {
  diffDefaultExpand: DiffDefaultExpand;
  diffDefaultStyle: DiffDefaultStyle;
  sendShortcut: SendShortcutMode;
  sidebarGroupBy: SidebarGroupBy;
  sidebarCollapsed: boolean;
  sidebarWidth: number;
  inspectorWidth: number | null;
  terminalDock: TerminalDockMode;
  terminalBottomHeight: number;
}

export type InspectorToolId = "diff" | "files" | "topology" | "workspace" | "activity" | "terminal";

export type InspectorPreviewPayload =
  | {
      kind: "file";
      taskId: string;
      filePath: string;
      label: string;
      nodeId?: string;
      startLine?: number;
      endLine?: number;
    }
  | {
      kind: "tool_output";
      taskId: string;
      runId?: string;
      toolId?: string;
      truncated?: boolean;
      toolName: string;
      status: "running" | "completed" | "failed";
      inputText: string | null;
      outputText: string | null;
    };

export interface InspectorTabInstance {
  id: string;
  tool: InspectorToolId | "preview";
  preview?: InspectorPreviewPayload;
  /** VS Code-style transient preview tab reused on single-click until pinned */
  isPreviewSlot?: boolean;
}

export interface DiffFocusTarget {
  taskId: string;
  mountSlug: string | null;
  filePath: string;
  seq: number;
}

/** A run the task timeline should scroll to, requested from outside the timeline. */
export interface TimelineFocusTarget {
  taskId: string;
  runId: string;
  seq: number;
}

const INSPECTOR_TABS_STORAGE_KEY = "vael.inspectorTabs.v1";
const LAST_ROUTE_STORAGE_KEY = "vael.lastRoute.v1";
const VALID_TOOLS = new Set<InspectorToolId>([
  "diff",
  "files",
  "topology",
  "workspace",
  "activity",
  "terminal",
]);

function loadUiPreferences(): UiPreferences {
  const defaults: UiPreferences = {
    diffDefaultExpand: "auto",
    diffDefaultStyle: "unified",
    sendShortcut: "mod_enter",
    sidebarGroupBy: "status",
    sidebarCollapsed: false,
    sidebarWidth: SIDEBAR_DEFAULT_WIDTH,
    inspectorWidth: null,
    terminalDock: "right",
    terminalBottomHeight: 260,
  };
  if (typeof window === "undefined") return defaults;
  try {
    const raw = window.localStorage.getItem(UI_PREFS_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<UiPreferences>;
    const rawBottomH =
      typeof parsed.terminalBottomHeight === "number" &&
      Number.isFinite(parsed.terminalBottomHeight)
        ? Math.max(140, Math.min(640, Math.round(parsed.terminalBottomHeight)))
        : defaults.terminalBottomHeight;
    return {
      diffDefaultExpand:
        parsed.diffDefaultExpand === "expanded" ||
        parsed.diffDefaultExpand === "collapsed" ||
        parsed.diffDefaultExpand === "auto"
          ? parsed.diffDefaultExpand
          : defaults.diffDefaultExpand,
      diffDefaultStyle:
        parsed.diffDefaultStyle === "split" || parsed.diffDefaultStyle === "unified"
          ? parsed.diffDefaultStyle
          : defaults.diffDefaultStyle,
      sendShortcut:
        parsed.sendShortcut === "enter" || parsed.sendShortcut === "mod_enter"
          ? parsed.sendShortcut
          : defaults.sendShortcut,
      sidebarGroupBy:
        parsed.sidebarGroupBy === "repo" ||
        parsed.sidebarGroupBy === "status" ||
        parsed.sidebarGroupBy === "machine"
          ? parsed.sidebarGroupBy
          : defaults.sidebarGroupBy,
      sidebarCollapsed:
        typeof parsed.sidebarCollapsed === "boolean"
          ? parsed.sidebarCollapsed
          : defaults.sidebarCollapsed,
      sidebarWidth: sanitizeStoredSidebarWidth(parsed.sidebarWidth),
      inspectorWidth: sanitizeStoredInspectorWidth(parsed.inspectorWidth),
      terminalDock:
        parsed.terminalDock === "bottom" || parsed.terminalDock === "right"
          ? parsed.terminalDock
          : defaults.terminalDock,
      terminalBottomHeight: rawBottomH,
    };
  } catch {
    return defaults;
  }
}

function saveUiPreferences(prefs: UiPreferences): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(UI_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota errors
  }
}

function loadInspectorTabs(): {
  tabs: InspectorTabInstance[];
  activeTabId: string | null;
} {
  if (typeof window === "undefined") return { tabs: [], activeTabId: null };
  try {
    const raw = window.localStorage.getItem(INSPECTOR_TABS_STORAGE_KEY);
    if (!raw) return { tabs: [], activeTabId: null };
    const parsed = JSON.parse(raw) as {
      tabs?: Array<{ id?: unknown; tool?: unknown }>;
      activeTabId?: unknown;
    };
    const seen = new Set<InspectorToolId>();
    const tabs: InspectorTabInstance[] = [];
    for (const item of parsed.tabs ?? []) {
      if (
        typeof item.id === "string" &&
        typeof item.tool === "string" &&
        VALID_TOOLS.has(item.tool as InspectorToolId) &&
        !seen.has(item.tool as InspectorToolId)
      ) {
        const tool = item.tool as InspectorToolId;
        seen.add(tool);
        tabs.push({ id: item.id, tool });
      }
    }
    const activeTabId =
      typeof parsed.activeTabId === "string" && tabs.some((t) => t.id === parsed.activeTabId)
        ? parsed.activeTabId
        : (tabs[0]?.id ?? null);
    return { tabs, activeTabId };
  } catch {
    return { tabs: [], activeTabId: null };
  }
}

function saveInspectorTabs(tabs: InspectorTabInstance[], activeTabId: string | null): void {
  if (typeof window === "undefined") return;
  try {
    const persistentTabs = tabs
      .filter((t) => t.tool !== "preview")
      .map((t) => ({ id: t.id, tool: t.tool }));
    const persistentActive =
      activeTabId && persistentTabs.some((t) => t.id === activeTabId)
        ? activeTabId
        : (persistentTabs[0]?.id ?? null);
    window.localStorage.setItem(
      INSPECTOR_TABS_STORAGE_KEY,
      JSON.stringify({ tabs: persistentTabs, activeTabId: persistentActive }),
    );
  } catch {
    // Ignore storage quota errors
  }
}

function previewIdentityKey(payload: InspectorPreviewPayload): string {
  switch (payload.kind) {
    case "file":
      return `file:${payload.taskId}:${payload.filePath}`;
    case "tool_output":
      return `tool:${payload.taskId}:${payload.toolName}:${(payload.inputText ?? "").slice(0, 64)}`;
  }
}

interface PersistedRoute {
  botInbox?: BotInbox;
  nav: "tasks" | "settings";
  settingsTab: SettingsTab;
  selectedTaskId: string | null;
  draftMode: boolean;
  runId?: string | null;
}

function parseRouteFromSearch(search: string): PersistedRoute | null {
  const params = new URLSearchParams(search);
  const view = params.get("view");
  const taskParam = (params.get("task") ?? params.get("taskId") ?? "").trim() || null;
  const runParam = (params.get("run") ?? params.get("runId") ?? "").trim() || null;
  const tabParam = params.get("tab");

  if (view === "settings") {
    const settingsTab: SettingsTab = normalizeSettingsTab(tabParam) ?? "providers";
    const topicId = params.get("topic") || undefined;
    const botInbox =
      settingsTab === "bots" && params.has("inbox")
        ? {
            topicId,
            pending: params.has("pending"),
            detail: !!topicId,
            scope: params.get("scope") || undefined,
          }
        : undefined;
    return {
      nav: "settings",
      settingsTab,
      botInbox,
      selectedTaskId: taskParam,
      draftMode: false,
      runId: null,
    };
  }
  if (view === "new") {
    return {
      nav: "tasks",
      settingsTab: "providers",
      selectedTaskId: null,
      draftMode: true,
      runId: null,
    };
  }
  if (taskParam) {
    return {
      nav: "tasks",
      settingsTab: "providers",
      selectedTaskId: taskParam,
      draftMode: false,
      runId: runParam,
    };
  }
  return null;
}

function loadInitialSharedPrompt(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const params = new URLSearchParams(window.location.search);
    const parts = [params.get("shareTitle"), params.get("shareText"), params.get("shareUrl")]
      .map((v) => v?.trim() ?? "")
      .filter(Boolean);
    if (parts.length === 0) return null;
    // Strip share query params from address bar so reloads don't re-seed
    const url = new URL(window.location.href);
    url.searchParams.delete("shareTitle");
    url.searchParams.delete("shareText");
    url.searchParams.delete("shareUrl");
    window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    return parts.join("\n");
  } catch {
    return null;
  }
}

const initialSharedPrompt = loadInitialSharedPrompt();

function loadInitialRoute(): PersistedRoute {
  const fallback: PersistedRoute = {
    nav: "tasks",
    settingsTab: "providers",
    selectedTaskId: null,
    draftMode: false,
  };
  if (typeof window === "undefined") return fallback;

  try {
    if (initialSharedPrompt) {
      return {
        nav: "tasks",
        settingsTab: "providers",
        selectedTaskId: null,
        draftMode: true,
        runId: null,
      };
    }
    const fromUrl = parseRouteFromSearch(window.location.search);
    if (fromUrl) {
      return fromUrl;
    }

    const raw = window.localStorage.getItem(LAST_ROUTE_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<PersistedRoute>;
    const nav = parsed.nav === "settings" ? "settings" : "tasks";
    const settingsTab: SettingsTab = normalizeSettingsTab(parsed.settingsTab) ?? "providers";
    const selectedTaskId =
      typeof parsed.selectedTaskId === "string" && parsed.selectedTaskId.trim().length > 0
        ? parsed.selectedTaskId.trim()
        : null;
    const draftMode = nav === "tasks" && !selectedTaskId && Boolean(parsed.draftMode);
    return { nav, settingsTab, selectedTaskId, draftMode, runId: null };
  } catch {
    return fallback;
  }
}

function syncRoute(route: PersistedRoute, historyMode: "push" | "replace" = "push"): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(
      LAST_ROUTE_STORAGE_KEY,
      JSON.stringify({
        nav: route.nav,
        settingsTab: route.settingsTab,
        selectedTaskId: route.selectedTaskId,
        draftMode: route.draftMode,
      }),
    );
  } catch {
    // Ignore storage quota errors
  }
  try {
    const url = new URL(window.location.href);
    const prevFull = `${url.pathname}${url.search}${url.hash}`;
    url.searchParams.delete("task");
    url.searchParams.delete("taskId");
    url.searchParams.delete("run");
    url.searchParams.delete("runId");
    url.searchParams.delete("view");
    url.searchParams.delete("tab");
    for (const key of ["inbox", "topic", "pending", "scope"]) url.searchParams.delete(key);
    if (route.nav === "settings") {
      url.searchParams.set("view", "settings");
      if (route.settingsTab === "bots" && route.botInbox) {
        const inbox = route.botInbox;
        url.searchParams.set("inbox", "1");
        if (inbox.topicId && inbox.detail) url.searchParams.set("topic", inbox.topicId);
        if (inbox.pending) url.searchParams.set("pending", "1");
        if (inbox.scope) url.searchParams.set("scope", inbox.scope);
      }
      if (route.settingsTab !== "providers") {
        url.searchParams.set("tab", route.settingsTab);
      }
      if (route.selectedTaskId) {
        url.searchParams.set("task", route.selectedTaskId);
      }
    } else if (route.draftMode || !route.selectedTaskId) {
      url.searchParams.set("view", "new");
    } else {
      url.searchParams.set("task", route.selectedTaskId);
      if (route.runId) {
        url.searchParams.set("run", route.runId);
      }
    }
    const nextSearch = url.searchParams.toString();
    const nextUrl = `${url.pathname}${nextSearch ? `?${nextSearch}` : ""}${url.hash}`;
    if (nextUrl === prevFull) return;
    if (historyMode === "push") {
      window.history.pushState(null, "", nextUrl);
    } else {
      window.history.replaceState(null, "", nextUrl);
    }
  } catch {
    // Ignore history restrictions in embedded environments
  }
}

const initialUiPreferences = loadUiPreferences();
const initialThemePreference = loadThemePreference();
const initialSystemTheme = getSystemTheme();
const initialResolvedTheme = resolveTheme(initialThemePreference, initialSystemTheme);
const initialPalettePreference = loadPalettePreference();
const initialLocalePreference = loadLocalePreference();
const initialResolvedLocale = resolveBrowserLocale(initialLocalePreference);
const initialLocaleMessages: MessageCatalog =
  getCachedWebLocaleCatalog(initialResolvedLocale) ?? webEnMessages;

function syncActiveStoreTranslator(locale: RuntimeLocale, messages: MessageCatalog): void {
  const tr = createTranslator({
    locale,
    messages,
    fallbackMessages: webEnMessages,
    brand: BRAND,
  });
  setApiErrorTranslator(tr.tDynamic);
}

syncActiveStoreTranslator(initialResolvedLocale, initialLocaleMessages);
applyResolvedTheme(initialResolvedTheme);
applyPaletteToDocument(initialPalettePreference, initialResolvedTheme);
applyResolvedLocale(initialResolvedLocale, initialLocaleMessages);
const initialInspectorState = loadInspectorTabs();
const initialRoute = loadInitialRoute();
const INITIAL_RUN_PAGE_SIZE = 20;
const OLDER_RUN_PAGE_SIZE = 20;
const MAX_STORED_EVENTS = 6000;
const MAX_STORED_EVENTS_PER_TASK = 2000;
const HELLO_RPC_ID = 1;
const SUBSCRIBE_RPC_ID = 2;
const PING_RPC_ID_START = 1000;
const RESYNC_COALESCE_COOLDOWN_MS = 500;
const TASK_TAIL_EVENTS_LIMIT = 500;
const RUN_EVENTS_PAGE_SIZE = 2000;
const RUN_EVENTS_MAX_PAGES = 5;

interface InFlightTaskHydration {
  taskId: string;
  key: string;
  priority: "navigation" | "prefetch";
  controller: AbortController;
  promise: Promise<void>;
}

const inFlightRunEventLoads = new Set<string>();
const inFlightTaskHydrations = new Map<string, InFlightTaskHydration>();

function abortHydrations(predicate: (entry: InFlightTaskHydration) => boolean): void {
  for (const [key, entry] of inFlightTaskHydrations.entries()) {
    if (!predicate(entry)) continue;
    inFlightTaskHydrations.delete(key);
    entry.controller.abort();
  }
}

const RUN_SETTLED_EVENT_TYPES = new Set([
  "run.completed",
  "run.failed",
  "run.cancelled",
  "run.suspended",
]);

function isLiveRun(run: Pick<RunRecord, "status">): boolean {
  return run.status === "queued" || run.status === "starting" || run.status === "running";
}

/** Live run transcripts: `/api/runs/:id/live` snapshots/deltas plus `vael.runStream` messages. */
const liveRuns = new LiveRunTracker({
  fetchSnapshot: async (runId, options) =>
    (await vaelApi.getRunLiveSnapshot(runId, options)).snapshot,
  publish: (updates) => {
    useVaelStore.setState((s) => {
      const next = { ...s.liveTranscripts };
      for (const [runId, transcript] of Object.entries(updates)) {
        if (transcript) next[runId] = transcript;
        else delete next[runId];
      }
      return { liveTranscripts: next };
    });
  },
});

/** Drops live transcripts of runs whose record now carries the persisted transcript. */
function pruneLiveTranscripts(tasks: TaskDetail[], live: Record<string, RunTranscript>): void {
  if (Object.keys(live).length === 0) return;
  for (const task of tasks) {
    for (const run of task.runs) {
      if (run.transcript && live[run.id]) liveRuns.forget(run.id);
    }
  }
}

function mergeEventsBySeq(existing: VaelEvent[], incoming: VaelEvent[]): VaelEvent[] {
  if (incoming.length === 0) return existing;
  const bySeq = new Map<number, VaelEvent>();
  for (const ev of existing) bySeq.set(ev.seq, ev);
  for (const ev of incoming) bySeq.set(ev.seq, ev);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq).slice(-MAX_STORED_EVENTS);
}

function mergeTaskRunsAscending(
  existing: TaskDetail["runs"],
  incoming: TaskDetail["runs"],
): TaskDetail["runs"] {
  const byId = new Map<string, TaskDetail["runs"][number]>();
  for (const r of existing) byId.set(r.id, r);
  for (const r of incoming) byId.set(r.id, r);
  return [...byId.values()].sort((a, b) =>
    a.createdAt !== b.createdAt ? a.createdAt - b.createdAt : a.id.localeCompare(b.id),
  );
}

export type ConnectionState = "connecting" | "connected" | "reconnecting" | "offline";
export type HubAuthStatusState = "checking" | "authenticated" | "required" | "mismatch";

interface VaelStoreState {
  botInbox?: BotInbox;
  hasBotConnections: boolean;
  botConnectionRequests: BotConnectionRequest[];
  botReviewTarget?: BotConnectionRequest | "all";
  openBotInbox: (inbox: BotInbox, replace?: boolean) => void;
  connection: ConnectionState;
  /** True while catching up state after foreground resume or WebSocket reconnect. */
  syncing: boolean;
  /** Timestamp (ms) when the current syncing/reconnecting episode began, for anti-flicker timing. */
  syncStartedAt: number | null;
  hubAuthStatus: HubAuthStatusState;
  hubAuthRequired: boolean;
  bootstrapped: boolean;
  lastSeq: number;
  syncEpoch: string | null;
  themePreference: ThemePreference;
  systemTheme: ResolvedTheme;
  theme: ResolvedTheme;
  palettePreference: PalettePreference;
  localePreference: LocalePreference;
  locale: RuntimeLocale;
  localeMessages: MessageCatalog;
  nav: NavSection;
  settingsTab: SettingsTab;
  focusedSettingId: string | null;
  focusedSettingSeq: number;
  selectedTaskId: string | null;
  draftMode: boolean;
  draftSeedRepos: string[];
  draftSeedNodeId: string | null;
  draftSeedPrompt: string | null;
  selectedProviderNodeId: string | null;
  pendingMachineEditNodeId: string | null;
  uiPreferences: UiPreferences;
  inspectorTabs: InspectorTabInstance[];
  activeInspectorTabId: string | null;
  diffFocusTarget: DiffFocusTarget | null;
  timelineFocusTarget: TimelineFocusTarget | null;

  settings: GlobalSettings;
  /** True once authoritative Hub settings have been loaded at least once in this session. */
  settingsHydrated: boolean;
  systemUpdate: SystemUpdateStatus | null;
  serverVersion: string | null;
  initialWebBuildHash: string | null;
  staleWebUi: boolean;
  hubMigrated: HubMigrationState | null;
  proxyAuthRequired: boolean;
  reauthenticatingProxy: boolean;
  nodes: NodeRecord[];
  agents: AgentCatalogEntry[];
  agentsByNode: Record<string, AgentCatalogEntry[]>;
  loadingAgentsByNode: Record<string, boolean>;
  profiles: AgentProfile[];
  probeResults: Record<string, AgentProbeResult>;
  agentProgress: Record<string, AgentSetupProgress>;
  authSessions: Record<string, AuthSessionState>;
  repos: RepoWithLocations[];
  repoEdges: RepoEdgeRecord[];
  globalSkills: GlobalSkillRecord[];
  tasks: TaskDetail[];
  events: VaelEvent[];
  loadedTaskEvents: Record<string, boolean>;
  loadedRunEvents: Record<string, boolean>;
  /** Transcripts of live runs (snapshot + stream), keyed by run id. */
  liveTranscripts: Record<string, RunTranscript>;
  loadedTaskDetails: TaskDetailCache;
  taskDetailErrors: Record<string, string>;
  loadingOlderRuns: Record<string, boolean>;
  targetRunId: string | null;
  targetRunNonce: number;
  terminalsByTask: Record<string, TerminalSessionRecord[]>;
  activeTerminalIdByTask: Record<string, string | null>;
  errorBanner: string | null;

  setThemePreference: (preference: ThemePreference) => void;
  setTheme: (theme: ResolvedTheme) => void;
  syncSystemTheme: (systemTheme: ResolvedTheme) => void;
  syncThemePreferenceFromStorage: (preference: ThemePreference) => void;
  setPalettePreference: (preference: PalettePreference) => void;
  syncPalettePreferenceFromStorage: (preference: PalettePreference) => void;
  setLocalePreference: (preference: LocalePreference) => void;
  syncLocalePreferenceFromExternal: (preference: LocalePreference) => void;
  syncSystemLocale: () => void;
  ensureLocaleCatalogLoaded: () => Promise<void>;
  setUiPreferences: (patch: Partial<UiPreferences>) => void;
  openInspectorTab: (tool: InspectorToolId) => void;
  openPreviewTab: (payload: InspectorPreviewPayload, options?: { pinned?: boolean }) => void;
  pinInspectorTab: (tabId: string) => void;
  openDiffForFile: (taskId: string, filePath: string, mountSlug?: string | null) => void;
  clearDiffFocusTarget: () => void;
  focusTimelineRun: (taskId: string, runId: string) => void;
  clearTimelineFocusTarget: () => void;
  closeInspectorTab: (tabId: string) => void;
  setActiveInspectorTab: (tabId: string | null) => void;
  resetInspectorTabs: () => void;
  setNav: (nav: NavSection) => void;
  openSettings: (
    tab?: SettingsTab,
    options?: {
      providerNodeId?: string | null;
      machineNodeId?: string | null;
      botReviewTarget?: BotConnectionRequest | "all";
      settingId?: string | null;
    },
  ) => void;
  clearFocusedSetting: () => void;
  consumePendingMachineEditNodeId: () => void;
  selectTask: (
    taskId: string | null,
    options?: { runId?: string | null; replace?: boolean },
  ) => void;
  clearTargetRunId: () => void;
  syncFromBrowserLocation: () => void;
  openNewTaskDraft: (options?: { repos?: string[]; nodeId?: string | null }) => void;
  openNewTaskDraftWithRepos: (repoSlugs: string[]) => void;
  consumeDraftSeedRepos: () => void;
  consumeDraftSeedNodeId: () => void;
  consumeDraftSeedPrompt: () => void;
  setSelectedProviderNodeId: (nodeId: string | null) => Promise<void>;
  loadAgentsForNode: (
    nodeId: string,
    options?: { force?: boolean; refreshRegistry?: boolean },
  ) => Promise<AgentCatalogEntry[]>;
  clearError: () => void;

  bootstrap: () => Promise<void>;
  verifyAndSaveHubToken: (token: string) => Promise<{ ok: boolean; error?: string }>;
  clearSavedHubToken: () => void;
  signOutHub: () => void;
  hydrateTask: (
    taskId: string,
    options?: {
      force?: boolean;
      targetRunId?: string | null;
      priority?: "navigation" | "prefetch";
    },
  ) => Promise<void>;
  prefetchTask: (taskId: string) => void;
  cancelPrefetch: (taskId: string) => void;
  loadTaskDetail: (
    taskId: string,
    options?: { force?: boolean; targetRunId?: string | null },
  ) => Promise<void>;
  loadOlderRuns: (taskId: string, options?: { upToRunId?: string }) => Promise<number>;
  loadTaskEvents: (taskId: string) => Promise<void>;
  loadRunEvents: (taskId: string, runId: string, options?: { force?: boolean }) => Promise<void>;
  /** Loads a run's run-scoped events and, while it is live, tracks its streamed transcript. */
  loadRunDetail: (taskId: string, run: RunRecord, options?: { force?: boolean }) => void;
  /** Refetches one run with its transcript (after it settled). */
  loadRunRecord: (runId: string) => Promise<void>;
  /** Inserts an optimistic task + selects it immediately at 0ms when launching from New Task. */
  startOptimisticTask: (task: TaskDetail) => void;
  /** Reconciles an optimistic task placeholder with the real server TaskDetail. */
  confirmOptimisticTask: (optimisticTaskId: string, realTask: TaskDetail) => void;
  /** Removes an optimistic task placeholder if creation failed and returns to New Task draft. */
  cancelOptimisticTask: (optimisticTaskId: string) => void;
  /** Inserts a client-side optimistic run immediately on send so the timeline updates at 0ms. */
  addOptimisticRun: (taskId: string, run: RunRecord) => void;
  /** Reconciles an optimistic run with the server's created RunRecord and starts live tracking. */
  confirmOptimisticRun: (taskId: string, optimisticId: string, realRun: RunRecord) => void;
  /** Removes an optimistic run if sending failed so the composer can restore the draft. */
  removeOptimisticRun: (taskId: string, optimisticId: string) => void;
  /** Folds a server TaskDetail snapshot (e.g. from queue mutations) without dropping loaded detail. */
  applyTaskSnapshot: (task: TaskDetail) => void;
  /** Immediately caches a newly created or fetched TaskDetail in the store. */
  upsertTaskDetail: (task: TaskDetail) => void;
  loadTaskTerminals: (taskId: string) => Promise<TerminalSessionRecord[]>;
  createTaskTerminal: (
    taskId: string,
    input?: { cwdScope?: string; title?: string; cols?: number; rows?: number; nodeId?: string },
  ) => Promise<TerminalSessionRecord>;
  closeTaskTerminal: (taskId: string, sessionId: string) => Promise<void>;
  setActiveTaskTerminal: (taskId: string, sessionId: string | null) => void;
  markTerminalExited: (
    taskId: string,
    sessionId: string,
    exitCode: number | null,
    exitedAt: number,
  ) => void;
  respondRunPermission: (
    runId: string,
    requestId: string,
    input: RespondPermissionInput,
  ) => Promise<void>;
  respondRunElicitation: (
    runId: string,
    requestId: string,
    input: RespondRunElicitationInput,
  ) => Promise<void>;
  updateRunPermissionMode: (
    runId: string,
    permissionMode: "ask" | "auto_edits" | "full_auto",
  ) => Promise<{ run: RunRecord; autoApprovedCount: number }>;
  refreshTasks: () => Promise<void>;
  refreshRepos: () => Promise<void>;
  refreshNodes: () => Promise<void>;
  refreshSystemUpdate: () => Promise<void>;
  reauthenticateProxySession: () => Promise<void>;
  checkSystemUpdate: () => Promise<SystemUpdateStatus | null>;
  refreshAgents: (forceRegistryRefresh?: boolean, nodeId?: string) => Promise<void>;
  refreshProfiles: () => Promise<void>;
  refreshSettings: () => Promise<GlobalSettings | null>;
  updateSettings: (patch: GlobalSettingsPatch) => Promise<GlobalSettings>;
  upsertProfile: (input: UpsertAgentProfileInput) => Promise<AgentProfile>;
  deleteProfile: (profileId: string) => Promise<void>;
  probeAgent: (agentId: string, nodeId?: string) => Promise<AgentProbeResult>;
  setupAgent: (agentId: string, nodeId?: string) => Promise<AgentProbeResult>;
  startAgentSetup: (agentId: string, nodeId?: string) => Promise<void>;
  installAgent: (agentId: string, nodeId?: string) => Promise<void>;
  startAgentInstall: (agentId: string, nodeId?: string) => Promise<void>;
  cancelAgentSetup: (agentId: string, nodeId?: string) => Promise<void>;
  clearAgentProgress: (agentId: string, nodeId?: string) => void;
  unconfigureAgent: (agentId: string, nodeId?: string) => Promise<void>;
  startAgentAuth: (agentId: string, input: StartAgentAuthInput) => Promise<AuthSessionState>;
  respondAgentAuth: (
    sessionId: string,
    input: RespondAuthElicitationInput,
  ) => Promise<AuthSessionState>;
  relayAgentAuthCallback: (
    sessionId: string,
    callbackUrl: string,
  ) => Promise<{ result: RelayAuthCallbackResult; session: AuthSessionState }>;
  cancelAgentAuth: (sessionId: string) => Promise<AuthSessionState>;
  logoutAgent: (agentId: string, nodeId?: string) => Promise<AgentProbeResult>;
  clearAuthSession: (agentId: string, nodeId?: string) => void;
  setHubMigrated: (state: HubMigrationState | null) => void;
  connectWebSocket: () => () => void;
  /** Cancels any reconnect backoff and immediately revives WebSocket + resyncs live state. */
  reconnectNow: () => void;
}

function maybeNotifyUser(ev: VaelEvent): void {
  const { locale, localeMessages } = useVaelStore.getState();
  const tr = createTranslator({
    locale,
    messages: localeMessages,
    fallbackMessages: webEnMessages,
    brand: BRAND,
  });

  let title: string | null = null;
  let body = "";

  if (ev.type === "decision.requested") {
    title = tr.t("push.decisionNeeded.title");
    body = String(ev.payload.title ?? tr.t("push.decisionNeeded.bodyFallback"));
  } else if (ev.type === "run.failed") {
    title = tr.t("push.runFailed.title");
    body = String(ev.payload.error ?? tr.t("push.runFailed.bodyFallback"));
  }
  if (!title) return;

  void getHostBridge().notify({
    title,
    body,
    ...(ev.taskId ? { taskId: ev.taskId } : {}),
  });
}

function syncAppBadge(tasks: readonly TaskDetail[]): void {
  void getHostBridge().setBadgeCount(countAttentionBadge(tasks));
}

let pendingHubUiPrefsPatch: SyncedUiPreferences = {};
let hubUiPrefsSyncTimer: ReturnType<typeof setTimeout> | null = null;
let hubUiPrefsSyncGeneration = 0;
let hubUiPrefsBackfillInFlight = false;

function scheduleHubUiPreferencesPush(patch: SyncedUiPreferences, debounceMs = 150): void {
  if (useVaelStore.getState().hubAuthStatus !== "authenticated") return;
  pendingHubUiPrefsPatch = { ...pendingHubUiPrefsPatch, ...patch };
  hubUiPrefsSyncGeneration += 1;
  const gen = hubUiPrefsSyncGeneration;
  if (hubUiPrefsSyncTimer) {
    clearTimeout(hubUiPrefsSyncTimer);
  }
  hubUiPrefsSyncTimer = setTimeout(() => {
    hubUiPrefsSyncTimer = null;
    const toSend = pendingHubUiPrefsPatch;
    pendingHubUiPrefsPatch = {};
    if (Object.keys(toSend).length === 0) return;
    if (useVaelStore.getState().hubAuthStatus !== "authenticated") return;
    void vaelApi
      .updateSettings({ uiPreferences: toSend })
      .then((res) => {
        if (hubUiPrefsSyncGeneration === gen) {
          useVaelStore.setState({ settings: res.settings, settingsHydrated: true });
        }
      })
      .catch(() => {
        // Offline or auth error: localStorage boot cache keeps the preference active locally.
      });
  }, debounceMs);
}

function applyLocaleFromHub(preference: LocalePreference): void {
  const current = useVaelStore.getState();
  if (current.localePreference === preference) return;
  saveLocalePreference(preference);
  const resolved = resolveBrowserLocale(preference);
  const cached = getCachedWebLocaleCatalog(resolved);
  if (cached) {
    applyResolvedLocale(resolved, cached);
    syncActiveStoreTranslator(resolved, cached);
    useVaelStore.setState({
      localePreference: preference,
      locale: resolved,
      localeMessages: cached,
    });
  } else {
    useVaelStore.setState({ localePreference: preference, locale: resolved });
    void loadWebLocaleCatalog(resolved).then((messages) => {
      if (useVaelStore.getState().locale !== resolved) return;
      applyResolvedLocale(resolved, messages);
      syncActiveStoreTranslator(resolved, messages);
      useVaelStore.setState({ localeMessages: messages });
    });
  }
  const host = getHostBridge();
  if (host.setLocale) {
    void host.setLocale(preference);
  }
  void getExistingPushSubscription().then((sub) => {
    if (sub?.endpoint) {
      void vaelApi.updatePushLocale(sub.endpoint, resolved).catch(() => undefined);
    }
  });
}

function applyHubSettings(settings: GlobalSettings): void {
  useVaelStore.setState({ settings, settingsHydrated: true });

  const pendingKeys = new Set(
    Object.keys(pendingHubUiPrefsPatch) as Array<keyof SyncedUiPreferences>,
  );
  const localExplicit = readExplicitLocalSyncedPreferences();
  const { toApply, backfillPatch } = reconcileHubUiPreferences(
    settings.uiPreferences,
    localExplicit,
    {
      hasUrlLocaleOverride: Boolean(readUrlLocaleOverride()),
      pendingKeys,
    },
  );

  const state = useVaelStore.getState();

  if (toApply.theme && toApply.theme !== state.themePreference) {
    saveThemePreference(toApply.theme);
    const resolved = resolveTheme(toApply.theme, state.systemTheme);
    applyResolvedTheme(resolved);
    applyPaletteToDocument(toApply.palette ?? state.palettePreference, resolved);
    useVaelStore.setState({ themePreference: toApply.theme, theme: resolved });
  }

  if (toApply.palette && !arePalettePreferencesEqual(toApply.palette, state.palettePreference)) {
    savePalettePreference(toApply.palette);
    applyPaletteToDocument(toApply.palette, useVaelStore.getState().theme);
    useVaelStore.setState({ palettePreference: toApply.palette });
  }

  if (toApply.locale) {
    applyLocaleFromHub(toApply.locale);
  }

  if (toApply.uiPatch) {
    const curUi = useVaelStore.getState().uiPreferences;
    const nextUi: UiPreferences = { ...curUi, ...toApply.uiPatch };
    const changed =
      nextUi.sendShortcut !== curUi.sendShortcut ||
      nextUi.diffDefaultExpand !== curUi.diffDefaultExpand ||
      nextUi.diffDefaultStyle !== curUi.diffDefaultStyle ||
      nextUi.sidebarGroupBy !== curUi.sidebarGroupBy ||
      nextUi.terminalDock !== curUi.terminalDock;
    if (changed) {
      saveUiPreferences(nextUi);
      useVaelStore.setState({ uiPreferences: nextUi });
    }
  }

  if (
    backfillPatch &&
    !hubUiPrefsBackfillInFlight &&
    useVaelStore.getState().hubAuthStatus === "authenticated"
  ) {
    hubUiPrefsBackfillInFlight = true;
    void vaelApi
      .updateSettings({ uiPreferences: backfillPatch })
      .then((res) => {
        useVaelStore.setState({ settings: res.settings, settingsHydrated: true });
      })
      .catch(() => {
        // Retry naturally on next settings hydration if offline.
      })
      .finally(() => {
        hubUiPrefsBackfillInFlight = false;
      });
  }
}

type LivePermissionDelta =
  | { kind: "add_perm"; perm: PendingPermissionRequest; at: number }
  | { kind: "remove_perm"; requestId: string; taskId?: string; at: number }
  | { kind: "add_elicit"; elicitation: PendingElicitationRequest; at: number }
  | { kind: "remove_elicit"; requestId: string; taskId?: string; at: number };

const PERMISSION_DELTA_WINDOW_MS = 30_000;
const recentPermissionDeltas: LivePermissionDelta[] = [];

function recordPermissionDelta(delta: LivePermissionDelta): void {
  const cutoff = delta.at - PERMISSION_DELTA_WINDOW_MS;
  while (recentPermissionDeltas.length > 0 && (recentPermissionDeltas[0]?.at ?? 0) < cutoff) {
    recentPermissionDeltas.shift();
  }
  recentPermissionDeltas.push(delta);
}

/**
 * Replays any live WebSocket permission/elicitation events observed since an HTTP task fetch began
 * so a slower `listTasks` / `getTask` response can never overwrite fresher transient requests.
 */
function replayPermissionDeltasSince(tasks: TaskDetail[], sinceMs: number): TaskDetail[] {
  let next = tasks;
  for (const delta of recentPermissionDeltas) {
    if (delta.at < sinceMs) continue;
    switch (delta.kind) {
      case "add_perm":
        next = upsertTaskPermission(next, delta.perm);
        break;
      case "remove_perm":
        next = removeTaskPermission(next, delta.requestId, delta.taskId);
        break;
      case "add_elicit":
        next = upsertTaskElicitation(next, delta.elicitation);
        break;
      case "remove_elicit":
        next = removeTaskElicitation(next, delta.requestId, delta.taskId);
        break;
    }
  }
  return next;
}

export const useVaelStore = create<VaelStoreState>((set, get) => ({
  connection: "connecting",
  syncing: false,
  syncStartedAt: null,
  hubAuthStatus: "checking",
  hubAuthRequired: false,
  bootstrapped: false,
  lastSeq: 0,
  syncEpoch: null,
  themePreference: initialThemePreference,
  systemTheme: initialSystemTheme,
  theme: initialResolvedTheme,
  palettePreference: initialPalettePreference,
  localePreference: initialLocalePreference,
  locale: initialResolvedLocale,
  localeMessages: initialLocaleMessages,
  nav: initialRoute.nav,
  settingsTab: initialRoute.settingsTab,
  botInbox: initialRoute.botInbox,
  hasBotConnections: false,
  botConnectionRequests: [],
  focusedSettingId: null,
  focusedSettingSeq: 0,
  selectedTaskId: initialRoute.selectedTaskId,
  draftMode: initialRoute.draftMode,
  draftSeedRepos: [],
  draftSeedNodeId: null,
  draftSeedPrompt: initialSharedPrompt,
  selectedProviderNodeId: null,
  pendingMachineEditNodeId: null,
  uiPreferences: initialUiPreferences,
  inspectorTabs: initialInspectorState.tabs,
  activeInspectorTabId: initialInspectorState.activeTabId,
  diffFocusTarget: null,
  timelineFocusTarget: null,

  settings: {
    defaultLeadAgentId: "",
    defaultLeadModel: "default",
    autoResumeInterruptedRuns: false,
    delegationPolicy: "auto",
    defaultMountMode: "direct",
    defaultBaseStrategy: "local_head",
    fetchRemoteOnMount: true,
    counselEnabled: false,
    utilityModel: {
      mode: "auto",
      nodeId: null,
      agentId: null,
      model: null,
    },
    maxAttachmentSizeMb: 100,
    maxAttachmentsPerTurn: 50,
    maxFileDownloadSizeMb: 100,
    uiPreferences: {},
  },
  settingsHydrated: false,
  systemUpdate: null,
  serverVersion: null,
  initialWebBuildHash: null,
  staleWebUi: false,
  hubMigrated: null,
  proxyAuthRequired: false,
  reauthenticatingProxy: false,
  nodes: [],
  agents: [],
  agentsByNode: {},
  loadingAgentsByNode: {},
  profiles: [],
  probeResults: {},
  agentProgress: {},
  authSessions: {},
  repos: [],
  repoEdges: [],
  globalSkills: [],
  tasks: [],
  events: [],
  loadedTaskEvents: {},
  loadedRunEvents: {},
  liveTranscripts: {},
  loadedTaskDetails: {},
  taskDetailErrors: {},
  loadingOlderRuns: {},
  targetRunId: initialRoute.runId ?? null,
  targetRunNonce: initialRoute.runId ? 1 : 0,
  terminalsByTask: {},
  activeTerminalIdByTask: {},
  errorBanner: null,

  setThemePreference(preference) {
    saveThemePreference(preference);
    const resolved = resolveTheme(preference, get().systemTheme);
    applyResolvedTheme(resolved);
    applyPaletteToDocument(get().palettePreference, resolved);
    set({ themePreference: preference, theme: resolved });
    scheduleHubUiPreferencesPush({ theme: preference }, 120);
  },

  setTheme(theme) {
    get().setThemePreference(theme);
  },

  syncSystemTheme(systemTheme) {
    const resolved = resolveTheme(get().themePreference, systemTheme);
    applyResolvedTheme(resolved);
    applyPaletteToDocument(get().palettePreference, resolved);
    set({ systemTheme, theme: resolved });
  },

  syncThemePreferenceFromStorage(preference) {
    const resolved = resolveTheme(preference, get().systemTheme);
    applyResolvedTheme(resolved);
    applyPaletteToDocument(get().palettePreference, resolved);
    set({ themePreference: preference, theme: resolved });
  },

  setPalettePreference(preference) {
    savePalettePreference(preference);
    applyPaletteToDocument(preference, get().theme);
    set({ palettePreference: preference });
    scheduleHubUiPreferencesPush({ palette: preference }, 250);
  },

  syncPalettePreferenceFromStorage(preference) {
    applyPaletteToDocument(preference, get().theme);
    set({ palettePreference: preference });
  },

  setLocalePreference(preference) {
    if (!isLocalePreference(preference)) return;
    saveLocalePreference(preference);
    const resolved = resolveBrowserLocale(preference);
    const cached = getCachedWebLocaleCatalog(resolved);
    if (cached) {
      applyResolvedLocale(resolved, cached);
      syncActiveStoreTranslator(resolved, cached);
      set({ localePreference: preference, locale: resolved, localeMessages: cached });
    } else {
      set({ localePreference: preference, locale: resolved });
      void loadWebLocaleCatalog(resolved).then((messages) => {
        if (get().locale !== resolved) return;
        applyResolvedLocale(resolved, messages);
        syncActiveStoreTranslator(resolved, messages);
        set({ localeMessages: messages });
      });
    }
    const host = getHostBridge();
    if (host.setLocale) {
      void host.setLocale(preference);
    }
    void getExistingPushSubscription().then((sub) => {
      if (sub?.endpoint) {
        void vaelApi.updatePushLocale(sub.endpoint, resolved).catch(() => undefined);
      }
    });
    if (preference !== PSEUDO_LOCALE) {
      scheduleHubUiPreferencesPush({ locale: preference }, 120);
    }
  },

  syncLocalePreferenceFromExternal(preference) {
    if (!isLocalePreference(preference)) return;
    saveLocalePreference(preference);
    const resolved = resolveBrowserLocale(preference);
    const cached = getCachedWebLocaleCatalog(resolved);
    if (cached) {
      applyResolvedLocale(resolved, cached);
      syncActiveStoreTranslator(resolved, cached);
      set({ localePreference: preference, locale: resolved, localeMessages: cached });
      return;
    }
    set({ localePreference: preference, locale: resolved });
    void loadWebLocaleCatalog(resolved).then((messages) => {
      if (get().locale !== resolved) return;
      applyResolvedLocale(resolved, messages);
      syncActiveStoreTranslator(resolved, messages);
      set({ localeMessages: messages });
    });
  },

  syncSystemLocale() {
    const preference = get().localePreference;
    if (preference !== "system") return;
    const resolved = resolveBrowserLocale(preference);
    if (resolved === get().locale) return;
    const cached = getCachedWebLocaleCatalog(resolved);
    if (cached) {
      applyResolvedLocale(resolved, cached);
      syncActiveStoreTranslator(resolved, cached);
      set({ locale: resolved, localeMessages: cached });
      return;
    }
    set({ locale: resolved });
    void loadWebLocaleCatalog(resolved).then((messages) => {
      if (get().locale !== resolved) return;
      applyResolvedLocale(resolved, messages);
      syncActiveStoreTranslator(resolved, messages);
      set({ localeMessages: messages });
    });
  },

  async ensureLocaleCatalogLoaded() {
    const resolved = get().locale;
    const messages = await loadWebLocaleCatalog(resolved);
    if (get().locale !== resolved) return;
    applyResolvedLocale(resolved, messages);
    syncActiveStoreTranslator(resolved, messages);
    set({ localeMessages: messages });
  },

  setUiPreferences(patch) {
    const next: UiPreferences = { ...get().uiPreferences, ...patch };
    saveUiPreferences(next);
    set({ uiPreferences: next });
    const syncedPatch = extractSyncedUiPreferencePatch(patch);
    if (syncedPatch) {
      scheduleHubUiPreferencesPush(syncedPatch, 150);
    }
  },

  openInspectorTab(tool) {
    const { inspectorTabs } = get();
    const existing = inspectorTabs.find((t) => t.tool === tool);
    if (existing) {
      saveInspectorTabs(inspectorTabs, existing.id);
      set({ activeInspectorTabId: existing.id });
      return;
    }
    const tab: InspectorTabInstance = { id: `tab_${tool}`, tool };
    const nextTabs = [...inspectorTabs, tab];
    saveInspectorTabs(nextTabs, tab.id);
    set({ inspectorTabs: nextTabs, activeInspectorTabId: tab.id });
  },

  openPreviewTab(payload, options) {
    const { inspectorTabs } = get();
    const targetKey = previewIdentityKey(payload);
    const existing = inspectorTabs.find(
      (t) => t.tool === "preview" && t.preview && previewIdentityKey(t.preview) === targetKey,
    );
    if (existing) {
      const nextTabs = inspectorTabs.map((t) =>
        t.id === existing.id
          ? {
              ...t,
              preview: payload,
              isPreviewSlot: options?.pinned ? false : t.isPreviewSlot,
            }
          : t,
      );
      set({ inspectorTabs: nextTabs, activeInspectorTabId: existing.id });
      return;
    }

    if (!options?.pinned) {
      const previewSlot = inspectorTabs.find(
        (t) => t.tool === "preview" && t.isPreviewSlot && t.preview?.taskId === payload.taskId,
      );
      if (previewSlot) {
        const nextTabs = inspectorTabs.map((t) =>
          t.id === previewSlot.id ? { ...t, preview: payload, isPreviewSlot: true } : t,
        );
        set({ inspectorTabs: nextTabs, activeInspectorTabId: previewSlot.id });
        return;
      }
    }

    const newId = `tab_prev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const newTab: InspectorTabInstance = {
      id: newId,
      tool: "preview",
      preview: payload,
      isPreviewSlot: !options?.pinned,
    };
    set({ inspectorTabs: [...inspectorTabs, newTab], activeInspectorTabId: newId });
  },

  pinInspectorTab(tabId) {
    const { inspectorTabs } = get();
    set({
      inspectorTabs: inspectorTabs.map((t) =>
        t.id === tabId ? { ...t, isPreviewSlot: false } : t,
      ),
    });
  },

  openDiffForFile(taskId, filePath, mountSlug = null) {
    get().openInspectorTab("diff");
    set((s) => ({
      diffFocusTarget: {
        taskId,
        mountSlug,
        filePath,
        seq: (s.diffFocusTarget?.seq ?? 0) + 1,
      },
    }));
  },

  clearDiffFocusTarget() {
    set({ diffFocusTarget: null });
  },

  focusTimelineRun(taskId, runId) {
    set((s) => ({
      timelineFocusTarget: { taskId, runId, seq: (s.timelineFocusTarget?.seq ?? 0) + 1 },
    }));
  },

  clearTimelineFocusTarget() {
    set({ timelineFocusTarget: null });
  },

  closeInspectorTab(tabId) {
    const { inspectorTabs, activeInspectorTabId } = get();
    const idx = inspectorTabs.findIndex((t) => t.id === tabId);
    if (idx === -1) return;
    const nextTabs = inspectorTabs.filter((t) => t.id !== tabId);
    let nextActive = activeInspectorTabId;
    if (activeInspectorTabId === tabId) {
      nextActive = nextTabs[Math.min(idx, nextTabs.length - 1)]?.id ?? null;
    }
    saveInspectorTabs(nextTabs, nextActive);
    set({ inspectorTabs: nextTabs, activeInspectorTabId: nextActive });
  },

  setActiveInspectorTab(tabId) {
    const { inspectorTabs } = get();
    const resolved = tabId && inspectorTabs.some((t) => t.id === tabId) ? tabId : null;
    saveInspectorTabs(inspectorTabs, resolved);
    set({ activeInspectorTabId: resolved });
  },

  resetInspectorTabs() {
    saveInspectorTabs([], null);
    set({ inspectorTabs: [], activeInspectorTabId: null });
  },

  setNav(nav) {
    const resolvedTab = normalizeSettingsTab(nav);
    if (resolvedTab) {
      const next: PersistedRoute = {
        nav: "settings",
        settingsTab: resolvedTab,
        selectedTaskId: get().selectedTaskId,
        draftMode: false,
      };
      syncRoute(next);
      set({
        nav: "settings",
        settingsTab: resolvedTab,
        focusedSettingId: null,
        botInbox: undefined,
        botReviewTarget: undefined,
      });
    } else {
      const curr = get();
      const next: PersistedRoute = {
        nav: nav === "settings" ? "settings" : "tasks",
        settingsTab: curr.settingsTab,
        selectedTaskId: curr.selectedTaskId,
        draftMode: nav === "tasks" ? curr.draftMode : false,
      };
      syncRoute(next);
      set({ nav, focusedSettingId: null });
    }
  },

  openBotInbox(botInbox, replace = false) {
    const state = get();
    const selectedTaskId = state.tasks.some((t) => t.id === state.selectedTaskId && t.botOrigin)
      ? (state.botInbox?.returnTaskId ?? defaultPersonalTask(state.tasks)?.id ?? null)
      : state.selectedTaskId;
    const route = {
      nav: "settings",
      settingsTab: "bots",
      selectedTaskId,
      botInbox: { ...botInbox, returnTaskId: selectedTaskId },
    } as const;
    syncRoute({ ...route, draftMode: false }, replace ? "replace" : "push");
    set(route);
  },

  openSettings(tab = "providers", options) {
    syncRoute({
      nav: "settings",
      settingsTab: tab,
      selectedTaskId: get().selectedTaskId,
      draftMode: false,
    });
    const nextSettingId = options?.settingId ?? null;
    const nextSeq = nextSettingId ? get().focusedSettingSeq + 1 : get().focusedSettingSeq;
    if (tab === "providers" && options && options.providerNodeId !== undefined) {
      set({
        nav: "settings",
        settingsTab: tab,
        selectedProviderNodeId: options.providerNodeId,
        focusedSettingId: nextSettingId,
        focusedSettingSeq: nextSeq,
      });
      void get().refreshAgents(false, options.providerNodeId ?? undefined);
      return;
    }
    if (tab === "nodes" && options?.machineNodeId) {
      set({
        nav: "settings",
        settingsTab: tab,
        pendingMachineEditNodeId: options.machineNodeId,
        focusedSettingId: nextSettingId,
        focusedSettingSeq: nextSeq,
      });
      return;
    }
    set({
      nav: "settings",
      settingsTab: tab,
      botInbox: undefined,
      botReviewTarget: tab === "bots" ? options?.botReviewTarget : undefined,
      focusedSettingId: nextSettingId,
      focusedSettingSeq: nextSeq,
    });
  },

  clearFocusedSetting() {
    set({ focusedSettingId: null });
  },

  consumePendingMachineEditNodeId() {
    set({ pendingMachineEditNodeId: null });
  },

  selectTask(taskId, options) {
    const runId = options?.runId ?? null;
    if (!taskId || !isOptimisticTaskId(taskId)) {
      syncRoute(
        {
          nav: "tasks",
          settingsTab: get().settingsTab,
          selectedTaskId: taskId,
          draftMode: taskId === null,
          runId,
        },
        options?.replace ? "replace" : "push",
      );
    }
    set((s) => ({
      nav: "tasks",
      selectedTaskId: taskId,
      draftMode: taskId === null,
      targetRunId: runId,
      targetRunNonce: runId ? s.targetRunNonce + 1 : s.targetRunNonce,
    }));
    if (taskId && !isOptimisticTaskId(taskId)) {
      void get().hydrateTask(taskId, { targetRunId: runId });
    }
  },

  clearTargetRunId() {
    set({ targetRunId: null });
  },

  syncFromBrowserLocation() {
    if (typeof window === "undefined") return;
    const parsed = parseRouteFromSearch(window.location.search);
    if (!parsed) return;
    set((s) => ({
      nav: parsed.nav,
      settingsTab: parsed.settingsTab,
      botInbox:
        parsed.botInbox &&
        s.botInbox?.topicId === parsed.botInbox.topicId &&
        s.botInbox?.scope === parsed.botInbox.scope
          ? { ...s.botInbox, ...parsed.botInbox }
          : parsed.nav === "tasks" && parsed.selectedTaskId === s.botInbox?.topicId
            ? s.botInbox
            : parsed.botInbox,
      selectedTaskId: parsed.selectedTaskId,
      draftMode: parsed.draftMode,
      targetRunId: parsed.runId ?? null,
      targetRunNonce: parsed.runId ? s.targetRunNonce + 1 : s.targetRunNonce,
    }));
    if (parsed.nav === "tasks" && parsed.selectedTaskId) {
      void get().hydrateTask(parsed.selectedTaskId, { targetRunId: parsed.runId ?? null });
    }
  },

  openNewTaskDraft(options) {
    syncRoute({
      nav: "tasks",
      settingsTab: get().settingsTab,
      selectedTaskId: null,
      draftMode: true,
    });
    set({
      nav: "tasks",
      selectedTaskId: null,
      draftMode: true,
      ...(options?.repos ? { draftSeedRepos: options.repos } : {}),
      ...(options?.nodeId !== undefined ? { draftSeedNodeId: options.nodeId } : {}),
    });
  },

  openNewTaskDraftWithRepos(repoSlugs) {
    get().openNewTaskDraft({ repos: repoSlugs });
  },

  consumeDraftSeedRepos() {
    set({ draftSeedRepos: [] });
  },

  consumeDraftSeedNodeId() {
    set({ draftSeedNodeId: null });
  },

  consumeDraftSeedPrompt() {
    set({ draftSeedPrompt: null });
  },

  async setSelectedProviderNodeId(nodeId) {
    set((s) => {
      const cached = nodeId ? s.agentsByNode[nodeId] : undefined;
      return {
        selectedProviderNodeId: nodeId,
        ...(cached ? { agents: cached } : {}),
      };
    });
    const targetNode = nodeId ? get().nodes.find((n) => n.id === nodeId) : null;
    if (targetNode && targetNode.status !== "online") {
      return;
    }
    await get().refreshAgents(false, nodeId ?? undefined);
  },

  async loadAgentsForNode(nodeId, options) {
    const existing = get().agentsByNode[nodeId];
    if (existing && !options?.force && !options?.refreshRegistry) {
      return existing;
    }
    const targetNode = get().nodes.find((n) => n.id === nodeId);
    if (targetNode && targetNode.status !== "online") {
      return existing ?? [];
    }
    set((s) => ({
      loadingAgentsByNode: { ...s.loadingAgentsByNode, [nodeId]: true },
    }));
    try {
      const { agents } = await vaelApi.listAgents(Boolean(options?.refreshRegistry), nodeId);
      set((s) => {
        const nextByNode = { ...s.agentsByNode, [nodeId]: agents };
        const nextLoading = { ...s.loadingAgentsByNode };
        delete nextLoading[nodeId];
        const activeProviderNode = s.selectedProviderNodeId ?? resolveDefaultOnlineNodeId(s.nodes);
        return {
          agentsByNode: nextByNode,
          loadingAgentsByNode: nextLoading,
          ...(activeProviderNode === nodeId ? { agents } : {}),
        };
      });
      return agents;
    } catch {
      set((s) => {
        const nextLoading = { ...s.loadingAgentsByNode };
        delete nextLoading[nodeId];
        return { loadingAgentsByNode: nextLoading };
      });
      return get().agentsByNode[nodeId] ?? [];
    }
  },

  clearError() {
    set({ errorBanner: null });
  },

  async verifyAndSaveHubToken(token) {
    const trimmed = token.trim();
    if (!trimmed) {
      return { ok: false, error: `Enter a bearer token from the ${BRAND.daemonBin} host.` };
    }
    try {
      const status = await vaelApi.getAuthStatus(trimmed);
      if (status.authRequired && !status.authenticated) {
        return {
          ok: false,
          error: `Token rejected by hub (HTTP 401). Check for trailing spaces or verify ~/${BRAND.dataDirName}/auth.token on the host.`,
        };
      }
      setSavedAuthToken(trimmed);
      set({
        hubAuthRequired: status.authRequired,
        hubAuthStatus: "authenticated",
        errorBanner: null,
      });
      await get().bootstrap();
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error:
          err instanceof Error
            ? `Cannot reach hub: ${err.message}`
            : `Cannot reach hub — confirm ${BRAND.daemonBin} is running.`,
      };
    }
  },

  clearSavedHubToken() {
    setSavedAuthToken("");
    set((s) => ({
      hubAuthStatus: s.hubAuthRequired ? "required" : s.hubAuthStatus,
      errorBanner: null,
    }));
  },

  signOutHub() {
    setSavedAuthToken("");
    set((s) => ({
      hubAuthStatus: s.hubAuthRequired ? "required" : "authenticated",
      connection: s.hubAuthRequired ? "offline" : s.connection,
      errorBanner: null,
    }));
  },

  async bootstrap() {
    try {
      // Probe auth state first so remote deployments show the Auth Gate cleanly without 401 noise.
      const authStatus = await vaelApi.getAuthStatus().catch(() => null);
      if (authStatus) {
        if (authStatus.authRequired && !authStatus.authenticated) {
          set({
            hubAuthRequired: true,
            hubAuthStatus: getSavedAuthToken() ? "mismatch" : "required",
            connection: "offline",
            bootstrapped: true,
            errorBanner: null,
          });
          return;
        }
        set({
          hubAuthRequired: authStatus.authRequired,
          hubAuthStatus: "authenticated",
        });
      }

      const requestedTaskId = get().selectedTaskId;
      const requestedTargetRunId = get().targetRunId ?? undefined;
      const requestedDraft = get().draftMode;
      const requestedNav = get().nav;
      const requestedSettingsTab = get().settingsTab;

      // Critical path: minimal lightweight payload for instant first paint (no 1MB global event dump),
      // including fast SQLite layout metadata so header/counsel/profile labels never shift after paint.
      // `listAgents(false)` is hydrated in the background so cold-start registry fetches never stall first paint.
      const bootstrapFetchStartedAt = Date.now();
      const agentsHydrationPromise = vaelApi.listAgents(false).catch(() => null);
      const [
        tasksRes,
        nodesRes,
        settingsRes,
        reposRes,
        edgesRes,
        profilesRes,
        preloadedDetailRes,
        preloadedEventsRes,
      ] = await Promise.all([
        vaelApi.listTasks({ summary: true }),
        vaelApi.listNodes(),
        vaelApi.getSettings().catch(() => null),
        vaelApi.listRepos().catch(() => null),
        vaelApi.listRepoEdges().catch(() => ({ edges: [] })),
        vaelApi.listProfiles(false).catch(() => null),
        requestedTaskId
          ? vaelApi
              .getTask(requestedTaskId, {
                runLimit: INITIAL_RUN_PAGE_SIZE,
                includeRunIndex: true,
                ...(requestedTargetRunId ? { targetRunId: requestedTargetRunId } : {}),
              })
              .catch(() => null)
          : Promise.resolve(null),
        requestedTaskId
          ? vaelApi
              .listEvents(0, requestedTaskId, TASK_TAIL_EVENTS_LIMIT, { tail: true })
              .catch(() => null)
          : Promise.resolve(null),
      ]);

      const summaryTasks = tasksRes.tasks;
      const priorityTask = defaultPersonalTask(summaryTasks);
      // Preserve explicit task deep links; the last stored route alone must not
      // make a bot topic the default personal task on a new visit.
      const explicitTask =
        typeof window !== "undefined" &&
        parseRouteFromSearch(window.location.search)?.selectedTaskId === requestedTaskId;
      const requestedStillExists = Boolean(
        requestedTaskId &&
          summaryTasks.some((t) => t.id === requestedTaskId && (!t.botOrigin || explicitTask)),
      );
      const nextSelected = requestedDraft
        ? null
        : requestedStillExists
          ? requestedTaskId
          : (priorityTask?.id ?? null);
      const nextDraftMode = requestedNav === "tasks" && nextSelected === null;

      let preloadedTask =
        preloadedDetailRes?.task && preloadedDetailRes.task.id === nextSelected
          ? preloadedDetailRes.task
          : null;
      let preloadedEvents =
        preloadedEventsRes && requestedTaskId === nextSelected ? preloadedEventsRes.events : null;

      // Ensure the initial active conversation lands with full detail and tail events atomically
      // before bootstrapped flips true, eliminating summary-to-detail flashes on first render.
      if (nextSelected && requestedNav !== "settings" && (!preloadedTask || !preloadedEvents)) {
        const fallbackTargetRunId =
          requestedStillExists && nextSelected === requestedTaskId
            ? requestedTargetRunId
            : undefined;
        const [fallbackDetailRes, fallbackEventsRes] = await Promise.all([
          preloadedTask
            ? Promise.resolve(null)
            : vaelApi
                .getTask(nextSelected, {
                  runLimit: INITIAL_RUN_PAGE_SIZE,
                  includeRunIndex: true,
                  ...(fallbackTargetRunId ? { targetRunId: fallbackTargetRunId } : {}),
                })
                .catch(() => null),
          preloadedEvents
            ? Promise.resolve(null)
            : vaelApi
                .listEvents(0, nextSelected, TASK_TAIL_EVENTS_LIMIT, { tail: true })
                .catch(() => null),
        ]);
        if (!preloadedTask && fallbackDetailRes?.task) {
          preloadedTask = fallbackDetailRes.task;
        }
        if (!preloadedEvents && fallbackEventsRes) {
          preloadedEvents = fallbackEventsRes.events;
        }
      }

      const loadedTaskDetails: TaskDetailCache = {};
      const mergedTasks = summaryTasks.map((t) => {
        if (preloadedTask && t.id === preloadedTask.id) {
          loadedTaskDetails[preloadedTask.id] = true;
          const totalRuns = preloadedTask.totalRuns ?? preloadedTask.runs.length;
          return {
            ...preloadedTask,
            totalRuns,
            hasMoreRuns: totalRuns > preloadedTask.runs.length,
          };
        }
        return t;
      });

      const requestedRunId = requestedStillExists ? (get().targetRunId ?? null) : null;
      syncRoute(
        {
          nav: requestedNav === "settings" ? "settings" : "tasks",
          settingsTab: requestedSettingsTab,
          botInbox: get().botInbox,
          selectedTaskId: nextSelected,
          draftMode: nextDraftMode,
          runId: requestedRunId,
        },
        "replace",
      );

      const defaultOnlineNodeId = resolveDefaultOnlineNodeId(nodesRes.nodes);

      const prevState = get();
      const mergedInitialEvents = preloadedEvents
        ? mergeEventsBySeq(prevState.events, preloadedEvents)
        : prevState.events;
      const maxPreloadedSeq = preloadedEvents?.[preloadedEvents.length - 1]?.seq ?? 0;
      const loadedTaskEvents: Record<string, boolean> =
        nextSelected && preloadedEvents
          ? { ...prevState.loadedTaskEvents, [nextSelected]: true }
          : prevState.loadedTaskEvents;

      const hydratedTasks = replayPermissionDeltasSince(mergedTasks, bootstrapFetchStartedAt);
      set({
        tasks: hydratedTasks,
        hasBotConnections: !!tasksRes.hasBotConnections,
        nodes: nodesRes.nodes,
        settings: settingsRes?.settings ?? prevState.settings,
        settingsHydrated: Boolean(settingsRes) || prevState.settingsHydrated,
        repos: reposRes?.repos ?? prevState.repos,
        repoEdges: edgesRes.edges,
        profiles: profilesRes?.profiles ?? prevState.profiles,
        selectedTaskId: nextSelected,
        draftMode: nextDraftMode,
        targetRunId: requestedRunId,
        loadedTaskDetails,
        loadedTaskEvents,
        taskDetailErrors: {},
        events: mergedInitialEvents,
        lastSeq: Math.max(prevState.lastSeq, maxPreloadedSeq),
        bootstrapped: true,
        errorBanner: null,
      });
      if (settingsRes?.settings) {
        applyHubSettings(settingsRes.settings);
      }
      syncAppBadge(hydratedTasks);

      // Hydrate default-node agent catalog non-blockingly so slow registry refreshes never stall first paint.
      void agentsHydrationPromise.then((agentsRes) => {
        if (!agentsRes) return;
        set((s) => ({
          agents: agentsRes.agents,
          agentsByNode: defaultOnlineNodeId
            ? { ...s.agentsByNode, [defaultOnlineNodeId]: agentsRes.agents }
            : s.agentsByNode,
        }));
      });

      // Silently hydrate per-node agent catalogs for other online machines so Draft switching is instant
      for (const n of nodesRes.nodes) {
        if (n.status === "online" && n.id !== defaultOnlineNodeId) {
          void get().loadAgentsForNode(n.id);
        }
      }

      // Hydrate live runs missing persisted transcripts, plus fallback hydration if preload failed
      if (nextSelected) {
        const activeTask = mergedTasks.find((t) => t.id === nextSelected);
        if (activeTask && loadedTaskDetails[nextSelected]) {
          for (const run of activeTask.runs) {
            if (!run.transcript) {
              get().loadRunDetail(nextSelected, run);
            }
          }
        }
        if (!loadedTaskDetails[nextSelected] || !loadedTaskEvents[nextSelected]) {
          void get().hydrateTask(nextSelected, {
            force: !loadedTaskDetails[nextSelected],
            targetRunId: requestedRunId,
          });
        }
      }

      // Secondary workspace metadata hydrates silently in the background without blocking first paint
      void Promise.all([
        vaelApi.listSkills().catch(() => ({ skills: [] })),
        vaelApi.getAgentSetupProgress().catch(() => ({ progress: [] })),
        vaelApi.getSystemUpdate().catch(() => null),
      ]).then(([skillsRes, progressRes, updateRes]) => {
        set((s) => {
          const hydratedProgress: Record<string, AgentSetupProgress> = { ...s.agentProgress };
          const fallbackNodeId = resolveDefaultOnlineNodeId(s.nodes);
          for (const prog of progressRes.progress) {
            const resolvedNode = prog.nodeId ?? fallbackNodeId;
            const key = agentProgressKey(resolvedNode, prog.agentId);
            hydratedProgress[key] = {
              ...prog,
              ...(resolvedNode ? { nodeId: resolvedNode } : {}),
            };
          }
          const nextUpdate = updateRes?.update ?? s.systemUpdate;
          const nextBuildHash = nextUpdate?.webBuildHash ?? null;
          const initialHash = s.initialWebBuildHash ?? nextBuildHash;
          const stale =
            Boolean(
              s.initialWebBuildHash &&
                nextBuildHash &&
                s.initialWebBuildHash !== "dev" &&
                nextBuildHash !== "dev" &&
                s.initialWebBuildHash !== nextBuildHash,
            ) || s.staleWebUi;
          return {
            systemUpdate: nextUpdate,
            serverVersion: nextUpdate?.currentVersion ?? s.serverVersion,
            initialWebBuildHash: initialHash,
            staleWebUi: stale,
            globalSkills: skillsRes.skills,
            agentProgress: hydratedProgress,
          };
        });
      });
    } catch (err) {
      if (isProxyAuthError(err)) {
        set({
          proxyAuthRequired: true,
          connection: "offline",
          bootstrapped: true,
          errorBanner: null,
        });
        return;
      }
      if (isUnauthorizedError(err)) {
        set({
          hubAuthRequired: true,
          hubAuthStatus: getSavedAuthToken() ? "mismatch" : "required",
          connection: "offline",
          bootstrapped: true,
          errorBanner: null,
        });
        return;
      }
      set({
        bootstrapped: true,
        errorBanner: err instanceof Error ? err.message : String(err),
      });
    }
  },

  async reauthenticateProxySession() {
    if (get().reauthenticatingProxy) return;
    const host = getHostBridge();
    if (host.reauthenticate) {
      set({ reauthenticatingProxy: true, errorBanner: null });
      try {
        const ok = await host.reauthenticate();
        if (ok) {
          set({ proxyAuthRequired: false, reauthenticatingProxy: false });
          await get().bootstrap();
          get().reconnectNow();
        } else {
          set({ reauthenticatingProxy: false });
        }
      } catch (err) {
        set({
          reauthenticatingProxy: false,
          errorBanner: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }
    // Plain browser / PWA: reloading triggers the upstream reverse proxy's native SSO redirect.
    window.location.reload();
  },

  async hydrateTask(taskId, options) {
    if (isOptimisticTaskId(taskId)) return;
    const priority = options?.priority ?? "navigation";
    const targetRunId = options?.targetRunId?.trim() || undefined;
    const state = get();
    const existing = state.tasks.find((t) => t.id === taskId);
    const hasTargetRun = !targetRunId || Boolean(existing?.runs.some((r) => r.id === targetRunId));
    const needDetail = Boolean(
      options?.force || state.loadedTaskDetails[taskId] !== true || !hasTargetRun,
    );
    const needEvents = Boolean(!state.loadedTaskEvents[taskId]);
    if (!needDetail && !needEvents) return;

    const inflightKey = `${taskId}::${targetRunId ?? ""}`;
    const existingInflight = inFlightTaskHydrations.get(inflightKey);

    if (priority === "navigation") {
      // High-priority navigation aborts speculative prefetches and superseded navigations for
      // other tasks immediately so the active task never stalls behind background traffic.
      abortHydrations((entry) => entry.taskId !== taskId);
      if (existingInflight && !options?.force) {
        // Promote an in-flight prefetch for the clicked task instead of aborting and restarting it.
        existingInflight.priority = "navigation";
        return existingInflight.promise;
      }
      if (existingInflight && options?.force) {
        inFlightTaskHydrations.delete(inflightKey);
        existingInflight.controller.abort();
      }
    } else {
      // Speculative prefetch: allow at most 1 in-flight prefetch at a time and never preempt navigation.
      if (existingInflight) {
        return existingInflight.promise;
      }
      abortHydrations((entry) => entry.priority === "prefetch" && entry.taskId !== taskId);
    }

    if (options?.force && state.taskDetailErrors[taskId]) {
      set((s) => {
        if (!(taskId in s.taskDetailErrors)) return s;
        const nextErrors = { ...s.taskDetailErrors };
        delete nextErrors[taskId];
        return { taskDetailErrors: nextErrors };
      });
    }

    const controller = new AbortController();
    const job = (async () => {
      const latestState = get();
      const currentTask = latestState.tasks.find((t) => t.id === taskId);
      const runLimit = Math.max(
        INITIAL_RUN_PAGE_SIZE,
        latestState.loadedTaskDetails[taskId]
          ? (currentTask?.runs.length ?? 0)
          : INITIAL_RUN_PAGE_SIZE,
      );

      const hydrateFetchStartedAt = Date.now();
      const [detailRes, eventsRes] = await Promise.all([
        needDetail
          ? vaelApi
              .getTask(taskId, {
                runLimit,
                includeRunIndex: true,
                ...(targetRunId ? { targetRunId } : {}),
                signal: controller.signal,
              })
              .then((res) => ({ ok: true as const, task: res.task }))
              .catch((err: unknown) => {
                if (controller.signal.aborted) {
                  return null;
                }
                return {
                  ok: false as const,
                  error: err instanceof Error ? err.message : String(err),
                };
              })
          : Promise.resolve(null),
        needEvents
          ? vaelApi
              .listEvents(0, taskId, TASK_TAIL_EVENTS_LIMIT, {
                tail: true,
                signal: controller.signal,
              })
              .catch(() => null)
          : Promise.resolve(null),
      ]);

      if (controller.signal.aborted) {
        return;
      }

      // Commit detail and tail events in a single atomic state update so the timeline
      // never flashes summary-only runs or intermediate event-less renders.
      set((s) => {
        const patch: Partial<VaelStoreState> = {};

        if (detailRes?.ok) {
          const detailed = detailRes.task;
          const idx = s.tasks.findIndex((t) => t.id === taskId);
          const prev = idx >= 0 ? s.tasks[idx] : undefined;
          const activeIds = detailed.runIndex ? new Set(detailed.runIndex.map((r) => r.id)) : null;
          const retainedPrevRuns =
            prev && s.loadedTaskDetails[taskId]
              ? activeIds
                ? prev.runs.filter((r) => activeIds.has(r.id))
                : prev.runs
              : null;
          const mergedRuns = preserveOptimisticRuns(
            prev?.runs,
            retainedPrevRuns
              ? mergeTaskRunsAscending(retainedPrevRuns, detailed.runs)
              : detailed.runs,
          );
          const totalRuns = Math.max(detailed.totalRuns ?? mergedRuns.length, mergedRuns.length);
          const baseNextTask: TaskDetail = {
            ...detailed,
            runs: mergedRuns,
            totalRuns,
            hasMoreRuns: totalRuns > mergedRuns.length,
          };
          const nextTask: TaskDetail =
            replayPermissionDeltasSince([baseNextTask], hydrateFetchStartedAt)[0] ?? baseNextTask;
          patch.tasks =
            idx >= 0
              ? s.tasks.map((t) => (t.id === taskId ? nextTask : t))
              : [nextTask, ...s.tasks];
          patch.loadedTaskDetails = { ...s.loadedTaskDetails, [taskId]: true };
          if (taskId in s.taskDetailErrors) {
            const nextErrors = { ...s.taskDetailErrors };
            delete nextErrors[taskId];
            patch.taskDetailErrors = nextErrors;
          }
        } else if (detailRes && !detailRes.ok && !s.loadedTaskDetails[taskId]) {
          patch.taskDetailErrors = { ...s.taskDetailErrors, [taskId]: detailRes.error };
        }

        if (eventsRes) {
          const maxTaskSeq = eventsRes.events[eventsRes.events.length - 1]?.seq ?? 0;
          patch.events = mergeEventsBySeq(s.events, eventsRes.events);
          patch.lastSeq = Math.max(s.lastSeq, maxTaskSeq);
          patch.loadedTaskEvents = { ...s.loadedTaskEvents, [taskId]: true };
        }

        return Object.keys(patch).length > 0 ? patch : s;
      });

      const updatedTask = get().tasks.find((t) => t.id === taskId);
      if (updatedTask && get().loadedTaskDetails[taskId]) {
        pruneLiveTranscripts([updatedTask], get().liveTranscripts);
        for (const run of updatedTask.runs) {
          if (!run.transcript) {
            get().loadRunDetail(taskId, run);
          }
        }
      }
    })();

    const entry: InFlightTaskHydration = {
      taskId,
      key: inflightKey,
      priority,
      controller,
      promise: job,
    };
    inFlightTaskHydrations.set(inflightKey, entry);
    try {
      await job;
    } finally {
      if (inFlightTaskHydrations.get(inflightKey) === entry) {
        inFlightTaskHydrations.delete(inflightKey);
      }
    }
  },

  prefetchTask(taskId) {
    if (!taskId) return;
    const state = get();
    if (state.loadedTaskDetails[taskId] === true && state.loadedTaskEvents[taskId] === true) {
      return;
    }
    void state.hydrateTask(taskId, { priority: "prefetch" });
  },

  cancelPrefetch(taskId) {
    if (!taskId) return;
    abortHydrations((entry) => entry.taskId === taskId && entry.priority === "prefetch");
  },

  async loadTaskDetail(taskId, options) {
    await get().hydrateTask(taskId, options);
  },

  async loadOlderRuns(taskId, options) {
    if (get().loadingOlderRuns[taskId]) return 0;
    const task = get().tasks.find((t) => t.id === taskId);
    if (!task) return 0;
    const oldestRun = task.runs[0];
    if (!oldestRun) return 0;
    if (task.hasMoreRuns === false && !options?.upToRunId) return 0;
    if (options?.upToRunId && task.runs.some((r) => r.id === options.upToRunId)) return 0;

    set((s) => ({ loadingOlderRuns: { ...s.loadingOlderRuns, [taskId]: true } }));
    try {
      const page = await vaelApi.listTaskRunsPage(taskId, {
        beforeRunId: oldestRun.id,
        upToRunId: options?.upToRunId,
        limit: OLDER_RUN_PAGE_SIZE,
      });
      let prependedCount = 0;
      set((s) => {
        const nextTasks = s.tasks.map((t) => {
          if (t.id !== taskId) return t;
          const existingIds = new Set(t.runs.map((r) => r.id));
          const freshOlder = page.runs.filter((r) => !existingIds.has(r.id));
          prependedCount = freshOlder.length;
          const mergedRuns = mergeTaskRunsAscending(freshOlder, t.runs);
          return {
            ...t,
            runs: mergedRuns,
            totalRuns: page.totalRuns,
            hasMoreRuns: page.hasMore && page.totalRuns > mergedRuns.length,
          };
        });
        return { tasks: nextTasks };
      });
      return prependedCount;
    } finally {
      set((s) => ({ loadingOlderRuns: { ...s.loadingOlderRuns, [taskId]: false } }));
    }
  },

  async loadRunRecord(runId) {
    try {
      const { run } = await vaelApi.getRun(runId);
      set((s) => ({ tasks: replaceRun(s.tasks, run) }));
      pruneLiveTranscripts(get().tasks, get().liveTranscripts);
    } catch {
      // Non-fatal: the next task refresh brings the run back in sync
    }
  },

  startOptimisticTask(task) {
    set((s) => ({
      nav: "tasks",
      draftMode: false,
      selectedTaskId: task.id,
      targetRunId: null,
      tasks: appendOptimisticTask(s.tasks, task),
      loadedTaskDetails: { ...s.loadedTaskDetails, [task.id]: true },
    }));
  },

  confirmOptimisticTask(optimisticTaskId, realTask) {
    let shouldSyncRoute = false;
    set((s) => {
      const nextLoaded = { ...s.loadedTaskDetails, [realTask.id]: true as const };
      delete nextLoaded[optimisticTaskId];
      const nextErrors =
        realTask.id in s.taskDetailErrors
          ? (() => {
              const copy = { ...s.taskDetailErrors };
              delete copy[realTask.id];
              return copy;
            })()
          : s.taskDetailErrors;
      const wasSelected = s.selectedTaskId === optimisticTaskId;
      shouldSyncRoute = wasSelected;
      return {
        tasks: reconcileOptimisticTask(s.tasks, optimisticTaskId, realTask),
        loadedTaskDetails: nextLoaded,
        taskDetailErrors: nextErrors,
        ...(wasSelected ? { selectedTaskId: realTask.id, draftMode: false } : {}),
      };
    });
    if (shouldSyncRoute) {
      syncRoute(
        {
          nav: "tasks",
          settingsTab: get().settingsTab,
          selectedTaskId: realTask.id,
          draftMode: false,
          runId: null,
        },
        "push",
      );
    }
    for (const run of realTask.runs) {
      if (!run.transcript) {
        get().loadRunDetail(realTask.id, run);
      }
    }
  },

  cancelOptimisticTask(optimisticTaskId) {
    set((s) => {
      const nextLoaded = { ...s.loadedTaskDetails };
      delete nextLoaded[optimisticTaskId];
      const wasSelected = s.selectedTaskId === optimisticTaskId;
      return {
        tasks: removeOptimisticTask(s.tasks, optimisticTaskId),
        loadedTaskDetails: nextLoaded,
        ...(wasSelected ? { selectedTaskId: null, draftMode: true } : {}),
      };
    });
  },

  addOptimisticRun(_taskId, run) {
    set((s) => ({ tasks: appendOptimisticRun(s.tasks, run) }));
  },

  confirmOptimisticRun(taskId, optimisticId, realRun) {
    set((s) => ({
      tasks: reconcileOptimisticRun(s.tasks, taskId, optimisticId, realRun),
    }));
    get().loadRunDetail(taskId, realRun);
  },

  removeOptimisticRun(taskId, optimisticId) {
    set((s) => ({
      tasks: removeOptimisticRun(s.tasks, taskId, optimisticId),
    }));
  },

  applyTaskSnapshot(task) {
    set((s) => ({
      tasks: mergeTaskSnapshot(s.tasks, task, Boolean(s.loadedTaskDetails[task.id])),
    }));
  },

  upsertTaskDetail(task) {
    set((s) => {
      const idx = s.tasks.findIndex((t) => t.id === task.id);
      const nextTasks =
        idx >= 0 ? s.tasks.map((t) => (t.id === task.id ? task : t)) : [task, ...s.tasks];
      const nextErrors =
        task.id in s.taskDetailErrors
          ? (() => {
              const copy = { ...s.taskDetailErrors };
              delete copy[task.id];
              return copy;
            })()
          : s.taskDetailErrors;
      return {
        tasks: nextTasks,
        loadedTaskDetails: { ...s.loadedTaskDetails, [task.id]: true },
        taskDetailErrors: nextErrors,
      };
    });
    for (const run of task.runs) {
      if (!run.transcript) {
        get().loadRunDetail(task.id, run);
      }
    }
  },

  loadRunDetail(taskId, run, options) {
    if (isOptimisticRunId(run.id)) return;
    if (isLiveRun(run)) {
      void liveRuns.load(taskId, run.id, options);
    } else {
      void get().loadRunEvents(taskId, run.id, options);
    }
  },

  async loadRunEvents(taskId, runId, options) {
    if (!options?.force && (get().loadedRunEvents[runId] || inFlightRunEventLoads.has(runId))) {
      return;
    }
    inFlightRunEventLoads.add(runId);
    try {
      const collected: VaelEvent[] = [];
      let sinceSeq = 0;
      for (let page = 0; page < RUN_EVENTS_MAX_PAGES; page++) {
        const { events: chunk } = await vaelApi.listEvents(sinceSeq, taskId, RUN_EVENTS_PAGE_SIZE, {
          runId,
        });
        if (chunk.length === 0) break;
        collected.push(...chunk);
        const lastInChunk = chunk[chunk.length - 1];
        if (!lastInChunk || chunk.length < RUN_EVENTS_PAGE_SIZE) break;
        sinceSeq = lastInChunk.seq;
      }
      set((s) => {
        const maxSeq = collected[collected.length - 1]?.seq ?? 0;
        return {
          events: mergeEventsBySeq(s.events, collected),
          lastSeq: Math.max(s.lastSeq, maxSeq),
          loadedRunEvents: { ...s.loadedRunEvents, [runId]: true },
        };
      });
    } catch {
      // Non-fatal: live WS frames continue arriving
    } finally {
      inFlightRunEventLoads.delete(runId);
    }
  },

  async loadTaskEvents(taskId) {
    const task = get().tasks.find((t) => t.id === taskId);
    // Only request per-run fallback events when full detail is hydrated; summary stubs intentionally omit transcripts.
    if (task && get().loadedTaskDetails[taskId]) {
      for (const run of task.runs) {
        if (!run.transcript) {
          get().loadRunDetail(taskId, run);
        }
      }
    }
    if (get().loadedTaskEvents[taskId]) return;
    try {
      const { events: taskEvents } = await vaelApi.listEvents(0, taskId, TASK_TAIL_EVENTS_LIMIT, {
        tail: true,
      });
      set((s) => {
        const maxTaskSeq = taskEvents[taskEvents.length - 1]?.seq ?? 0;
        return {
          events: mergeEventsBySeq(s.events, taskEvents),
          lastSeq: Math.max(s.lastSeq, maxTaskSeq),
          loadedTaskEvents: { ...s.loadedTaskEvents, [taskId]: true },
        };
      });
    } catch {
      // Non-fatal: persisted run transcripts still render directly from task.runs
    }
  },

  async loadTaskTerminals(taskId) {
    if (isOptimisticTaskId(taskId)) return [];
    try {
      const { terminals } = await vaelApi.listTaskTerminals(taskId);
      set((s) => {
        const currentActive = s.activeTerminalIdByTask[taskId] ?? null;
        const stillValid = currentActive && terminals.some((t) => t.id === currentActive);
        const fallbackActive =
          terminals.find((t) => t.status === "running")?.id ?? terminals[0]?.id ?? null;
        return {
          terminalsByTask: { ...s.terminalsByTask, [taskId]: terminals },
          activeTerminalIdByTask: {
            ...s.activeTerminalIdByTask,
            [taskId]: stillValid ? currentActive : fallbackActive,
          },
        };
      });
      return terminals;
    } catch {
      return get().terminalsByTask[taskId] ?? [];
    }
  },

  async createTaskTerminal(taskId, input) {
    const { terminal } = await vaelApi.createTaskTerminal(taskId, input);
    set((s) => {
      const existing = s.terminalsByTask[taskId] ?? [];
      const nextList = [...existing.filter((t) => t.id !== terminal.id), terminal];
      return {
        terminalsByTask: { ...s.terminalsByTask, [taskId]: nextList },
        activeTerminalIdByTask: { ...s.activeTerminalIdByTask, [taskId]: terminal.id },
      };
    });
    return terminal;
  },

  async closeTaskTerminal(taskId, sessionId) {
    await vaelApi.closeTaskTerminal(taskId, sessionId);
    set((s) => {
      const existing = s.terminalsByTask[taskId] ?? [];
      const nextList = existing.filter((t) => t.id !== sessionId);
      const currentActive = s.activeTerminalIdByTask[taskId] ?? null;
      const nextActive =
        currentActive === sessionId ? (nextList[nextList.length - 1]?.id ?? null) : currentActive;
      return {
        terminalsByTask: { ...s.terminalsByTask, [taskId]: nextList },
        activeTerminalIdByTask: { ...s.activeTerminalIdByTask, [taskId]: nextActive },
      };
    });
  },

  setActiveTaskTerminal(taskId, sessionId) {
    set((s) => ({
      activeTerminalIdByTask: { ...s.activeTerminalIdByTask, [taskId]: sessionId },
    }));
  },

  markTerminalExited(taskId, sessionId, exitCode, exitedAt) {
    set((s) => {
      const existing = s.terminalsByTask[taskId];
      if (!existing) return s;
      return {
        terminalsByTask: {
          ...s.terminalsByTask,
          [taskId]: existing.map((t) =>
            t.id === sessionId ? { ...t, status: "exited", exitCode, exitedAt } : t,
          ),
        },
      };
    });
  },

  async respondRunPermission(runId, requestId, input) {
    await vaelApi.respondRunPermission(runId, requestId, input);
    recordPermissionDelta({ kind: "remove_perm", requestId, at: Date.now() });
    set((s) => ({
      tasks: removeTaskPermission(s.tasks, requestId),
    }));
    syncAppBadge(get().tasks);
  },

  async respondRunElicitation(runId, requestId, input) {
    await vaelApi.respondRunElicitation(runId, requestId, input);
    recordPermissionDelta({ kind: "remove_elicit", requestId, at: Date.now() });
    set((s) => ({
      tasks: removeTaskElicitation(s.tasks, requestId),
    }));
    syncAppBadge(get().tasks);
  },

  async updateRunPermissionMode(runId, permissionMode) {
    const result = await vaelApi.updateRunPermissionMode(runId, permissionMode);
    set((s) => {
      let nextTasks = applyRunUpdate(s.tasks, result.run);
      if (permissionMode === "full_auto") {
        // Optimistically clear pending permissions for this run while WS events arrive.
        const owningTask = nextTasks.find((t) => t.id === result.run.taskId);
        const matchingPerms = owningTask?.pendingPermissions.filter((p) => p.runId === runId) ?? [];
        for (const perm of matchingPerms) {
          recordPermissionDelta({
            kind: "remove_perm",
            requestId: perm.requestId,
            at: Date.now(),
          });
          nextTasks = removeTaskPermission(nextTasks, perm.requestId);
        }
      }
      return { tasks: nextTasks };
    });
    syncAppBadge(get().tasks);
    return result;
  },

  async refreshTasks() {
    const fetchStartedAt = Date.now();
    const selectedTaskId = get().selectedTaskId;
    const realSelectedTaskId =
      selectedTaskId && !isOptimisticTaskId(selectedTaskId) ? selectedTaskId : null;
    const existingSelected = realSelectedTaskId
      ? get().tasks.find((t) => t.id === realSelectedTaskId)
      : undefined;
    const selectedRunLimit = Math.max(
      INITIAL_RUN_PAGE_SIZE,
      realSelectedTaskId && get().loadedTaskDetails[realSelectedTaskId]
        ? (existingSelected?.runs.length ?? 0)
        : INITIAL_RUN_PAGE_SIZE,
    );

    const [summaryRes, selectedDetailRes] = await Promise.all([
      vaelApi.listTasks({ summary: true }),
      realSelectedTaskId
        ? vaelApi
            .getTask(realSelectedTaskId, { runLimit: selectedRunLimit, includeRunIndex: true })
            .catch(() => null)
        : Promise.resolve(null),
    ]);

    set((s) => {
      const prevById = new Map(s.tasks.map((t) => [t.id, t]));
      const nextLoadedDetails = { ...s.loadedTaskDetails };

      const mergedTasks = summaryRes.tasks.map((summaryTask) => {
        if (selectedDetailRes && summaryTask.id === selectedDetailRes.task.id) {
          const detailed = selectedDetailRes.task;
          const prev = prevById.get(detailed.id);
          const activeIds = detailed.runIndex ? new Set(detailed.runIndex.map((r) => r.id)) : null;
          const retainedPrevRuns =
            prev && s.loadedTaskDetails[detailed.id]
              ? activeIds
                ? prev.runs.filter((r) => activeIds.has(r.id))
                : prev.runs
              : null;
          const mergedRuns = preserveOptimisticRuns(
            prev?.runs,
            retainedPrevRuns
              ? mergeTaskRunsAscending(retainedPrevRuns, detailed.runs)
              : detailed.runs,
          );
          const totalRuns = Math.max(detailed.totalRuns ?? mergedRuns.length, mergedRuns.length);
          nextLoadedDetails[detailed.id] = true;
          return {
            ...detailed,
            runs: mergedRuns,
            totalRuns,
            hasMoreRuns: totalRuns > mergedRuns.length,
          };
        }
        const prev = prevById.get(summaryTask.id);
        if (prev && s.loadedTaskDetails[summaryTask.id]) {
          const mergedFromSummary = mergeTaskSnapshot([prev], summaryTask, true)[0] ?? prev;
          if (
            s.loadedTaskDetails[summaryTask.id] === true &&
            prev.updatedAt === summaryTask.updatedAt &&
            prev.totalRuns === summaryTask.totalRuns &&
            prev.botOrigin?.conversationId === summaryTask.botOrigin?.conversationId &&
            (!summaryTask.botOrigin ||
              prev.decisions
                .filter((d) => d.status === "pending")
                .map((d) => d.id)
                .join(",") === summaryTask.decisions.map((d) => d.id).join(","))
          ) {
            return mergedFromSummary;
          }
          // Keep cached full detail visible (SWR) while marking it stale so re-selecting
          // refreshes in the background without ever downgrading back to a 1-run summary.
          nextLoadedDetails[summaryTask.id] = "stale";
          return mergedFromSummary;
        }
        return summaryTask;
      });

      const pendingOptimisticTasks = s.tasks.filter((t) => isOptimisticTaskId(t.id));
      const combinedTasks =
        pendingOptimisticTasks.length > 0
          ? [...pendingOptimisticTasks, ...mergedTasks]
          : mergedTasks;
      const finalTasks = replayPermissionDeltasSince(combinedTasks, fetchStartedAt);

      return {
        tasks: finalTasks,
        loadedTaskDetails: nextLoadedDetails,
        hasBotConnections: summaryRes.hasBotConnections ?? s.hasBotConnections,
      };
    });
    pruneLiveTranscripts(get().tasks, get().liveTranscripts);
    syncAppBadge(get().tasks);
  },

  async refreshRepos() {
    const [reposRes, edgesRes] = await Promise.all([
      vaelApi.listRepos(),
      vaelApi.listRepoEdges().catch(() => ({ edges: [] })),
    ]);
    set({
      repos: reposRes.repos,
      repoEdges: edgesRes.edges,
    });
  },

  async refreshNodes() {
    const { nodes } = await vaelApi.listNodes();
    set({ nodes });
  },

  async refreshSystemUpdate() {
    try {
      const { update } = await vaelApi.getSystemUpdate();
      set((s) => {
        const nextHash = update.webBuildHash ?? null;
        const becameStale = Boolean(
          s.initialWebBuildHash &&
            nextHash &&
            s.initialWebBuildHash !== "dev" &&
            nextHash !== "dev" &&
            s.initialWebBuildHash !== nextHash,
        );
        return {
          systemUpdate: update,
          serverVersion: update.currentVersion,
          initialWebBuildHash: s.initialWebBuildHash ?? nextHash,
          staleWebUi: s.staleWebUi || becameStale,
        };
      });
    } catch {
      // Non-critical
    }
  },

  async checkSystemUpdate() {
    try {
      const { update } = await vaelApi.checkSystemUpdate();
      set((s) => {
        const nextHash = update.webBuildHash ?? null;
        const becameStale = Boolean(
          s.initialWebBuildHash &&
            nextHash &&
            s.initialWebBuildHash !== "dev" &&
            nextHash !== "dev" &&
            s.initialWebBuildHash !== nextHash,
        );
        return {
          systemUpdate: update,
          serverVersion: update.currentVersion,
          initialWebBuildHash: s.initialWebBuildHash ?? nextHash,
          staleWebUi: s.staleWebUi || becameStale,
        };
      });
      return update;
    } catch {
      return null;
    }
  },

  async refreshAgents(forceRegistryRefresh = false, nodeId?: string) {
    const targetNode = nodeId ?? get().selectedProviderNodeId ?? undefined;
    const { agents } = await vaelApi.listAgents(forceRegistryRefresh, targetNode);
    const cacheNodeId = targetNode ?? resolveDefaultOnlineNodeId(get().nodes);
    set((s) => {
      const activeProviderNode = s.selectedProviderNodeId ?? resolveDefaultOnlineNodeId(s.nodes);
      const shouldUpdateActiveAgents =
        !cacheNodeId || !activeProviderNode || cacheNodeId === activeProviderNode;
      return {
        ...(shouldUpdateActiveAgents ? { agents } : {}),
        ...(cacheNodeId ? { agentsByNode: { ...s.agentsByNode, [cacheNodeId]: agents } } : {}),
      };
    });
  },

  async refreshProfiles() {
    const { profiles } = await vaelApi.listProfiles(false);
    set({ profiles });
  },

  async refreshSettings() {
    try {
      const { settings } = await vaelApi.getSettings();
      applyHubSettings(settings);
      return settings;
    } catch {
      return null;
    }
  },

  async updateSettings(patch) {
    const { settings } = await vaelApi.updateSettings(patch);
    applyHubSettings(settings);
    return settings;
  },

  async upsertProfile(input) {
    const { profile } = await vaelApi.upsertProfile(input);
    await get().refreshProfiles();
    return profile;
  },

  async deleteProfile(profileId) {
    await vaelApi.deleteProfile(profileId);
    await get().refreshProfiles();
  },

  async probeAgent(agentId, nodeId) {
    const targetNode =
      nodeId ??
      get().selectedProviderNodeId ??
      resolveDefaultOnlineNodeId(get().nodes) ??
      undefined;
    const { result } = await vaelApi.probeAgent(agentId, targetNode);
    const key = agentProgressKey(targetNode, agentId);
    set((s) => ({
      probeResults: { ...s.probeResults, [key]: result },
    }));
    await get().refreshAgents(false, targetNode);
    return result;
  },

  async setupAgent(agentId, nodeId) {
    const targetNode =
      nodeId ??
      get().selectedProviderNodeId ??
      resolveDefaultOnlineNodeId(get().nodes) ??
      undefined;
    const { result } = await vaelApi.setupAgent(agentId, targetNode);
    const key = agentProgressKey(targetNode, agentId);
    set((s) => ({
      probeResults: { ...s.probeResults, [key]: result.probe },
    }));
    await get().refreshAgents(false, targetNode);
    return result.probe;
  },

  async startAgentSetup(agentId, nodeId) {
    const targetNode =
      nodeId ??
      get().selectedProviderNodeId ??
      resolveDefaultOnlineNodeId(get().nodes) ??
      undefined;
    const key = agentProgressKey(targetNode, agentId);
    const setupTr = createTranslator({
      locale: get().locale,
      messages: get().localeMessages,
      fallbackMessages: webEnMessages,
      brand: BRAND,
    });
    set((s) => ({
      agentProgress: {
        ...s.agentProgress,
        [key]: {
          agentId,
          nodeId: targetNode,
          stage: "queued",
          message: setupTr.t("fleet.providers.progress.startingSetup", { agentId }),
          detail: setupTr.t("fleet.providers.progress.preparingDownload"),
          cancellable: true,
        },
      },
    }));
    try {
      await vaelApi.startAgentSetupAsync(agentId, targetNode);
    } catch (err) {
      set((s) => ({
        agentProgress: {
          ...s.agentProgress,
          [key]: {
            agentId,
            nodeId: targetNode,
            stage: "error",
            message: err instanceof Error ? err.message : String(err),
            cancellable: false,
          },
        },
      }));
      throw err;
    }
  },

  async installAgent(agentId, nodeId) {
    const targetNode = nodeId ?? get().selectedProviderNodeId ?? undefined;
    await vaelApi.installAgent(agentId, targetNode);
    await get().refreshAgents(false, targetNode);
  },

  async startAgentInstall(agentId, nodeId) {
    const targetNode =
      nodeId ??
      get().selectedProviderNodeId ??
      resolveDefaultOnlineNodeId(get().nodes) ??
      undefined;
    const key = agentProgressKey(targetNode, agentId);
    const installTr = createTranslator({
      locale: get().locale,
      messages: get().localeMessages,
      fallbackMessages: webEnMessages,
      brand: BRAND,
    });
    set((s) => ({
      agentProgress: {
        ...s.agentProgress,
        [key]: {
          agentId,
          nodeId: targetNode,
          stage: "queued",
          message: installTr.t("fleet.providers.progress.startingUpdate", { agentId }),
          detail: installTr.t("fleet.providers.progress.connectingDownload"),
          cancellable: true,
        },
      },
    }));
    try {
      await vaelApi.startAgentInstallAsync(agentId, targetNode);
    } catch (err) {
      set((s) => ({
        agentProgress: {
          ...s.agentProgress,
          [key]: {
            agentId,
            nodeId: targetNode,
            stage: "error",
            message: err instanceof Error ? err.message : String(err),
            cancellable: false,
          },
        },
      }));
      throw err;
    }
  },

  async cancelAgentSetup(agentId, nodeId) {
    const targetNode =
      nodeId ??
      get().selectedProviderNodeId ??
      resolveDefaultOnlineNodeId(get().nodes) ??
      undefined;
    await vaelApi.cancelAgentSetup(agentId, targetNode);
  },

  clearAgentProgress(agentId, nodeId) {
    const targetNode =
      nodeId ??
      get().selectedProviderNodeId ??
      resolveDefaultOnlineNodeId(get().nodes) ??
      undefined;
    const key = agentProgressKey(targetNode, agentId);
    set((s) => {
      if (!(key in s.agentProgress)) return s;
      const next = { ...s.agentProgress };
      delete next[key];
      return { agentProgress: next };
    });
  },

  async unconfigureAgent(agentId, nodeId) {
    const targetNode = nodeId ?? get().selectedProviderNodeId ?? undefined;
    await vaelApi.unconfigureAgent(agentId, targetNode);
    await get().refreshAgents(false, targetNode);
  },

  async startAgentAuth(agentId, input) {
    const targetNode =
      input.nodeId ??
      get().selectedProviderNodeId ??
      resolveDefaultOnlineNodeId(get().nodes) ??
      undefined;
    const { session } = await vaelApi.startAgentAuth(agentId, { ...input, nodeId: targetNode });
    const key = agentProgressKey(session.nodeId ?? targetNode, session.agentId);
    set((s) => ({
      authSessions: { ...s.authSessions, [key]: session },
    }));
    if (session.status === "completed") {
      await get().refreshAgents(false, session.nodeId ?? targetNode);
    }
    return session;
  },

  async respondAgentAuth(sessionId, input) {
    const { session } = await vaelApi.respondAgentAuth(sessionId, input);
    const key = agentProgressKey(
      session.nodeId ??
        get().selectedProviderNodeId ??
        resolveDefaultOnlineNodeId(get().nodes) ??
        undefined,
      session.agentId,
    );
    set((s) => ({
      authSessions: { ...s.authSessions, [key]: session },
    }));
    return session;
  },

  async relayAgentAuthCallback(sessionId, callbackUrl) {
    const res = await vaelApi.relayAgentAuthCallback(sessionId, callbackUrl);
    const key = agentProgressKey(
      res.session.nodeId ??
        get().selectedProviderNodeId ??
        resolveDefaultOnlineNodeId(get().nodes) ??
        undefined,
      res.session.agentId,
    );
    set((s) => ({
      authSessions: { ...s.authSessions, [key]: res.session },
    }));
    return res;
  },

  async cancelAgentAuth(sessionId) {
    const { session } = await vaelApi.cancelAgentAuth(sessionId);
    const key = agentProgressKey(
      session.nodeId ??
        get().selectedProviderNodeId ??
        resolveDefaultOnlineNodeId(get().nodes) ??
        undefined,
      session.agentId,
    );
    set((s) => ({
      authSessions: { ...s.authSessions, [key]: session },
    }));
    return session;
  },

  async logoutAgent(agentId, nodeId) {
    const targetNode =
      nodeId ??
      get().selectedProviderNodeId ??
      resolveDefaultOnlineNodeId(get().nodes) ??
      undefined;
    const { result } = await vaelApi.logoutAgent(agentId, targetNode);
    const key = agentProgressKey(targetNode, agentId);
    set((s) => ({
      probeResults: { ...s.probeResults, [key]: result },
    }));
    await get().refreshAgents(false, targetNode);
    return result;
  },

  clearAuthSession(agentId, nodeId) {
    const targetNode =
      nodeId ??
      get().selectedProviderNodeId ??
      resolveDefaultOnlineNodeId(get().nodes) ??
      undefined;
    const key = agentProgressKey(targetNode, agentId);
    set((s) => {
      const next = { ...s.authSessions };
      delete next[key];
      delete next[agentId];
      return { authSessions: next };
    });
  },

  setHubMigrated(state) {
    set({ hubMigrated: state });
  },

  connectWebSocket() {
    let closedByCleanup = false;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingPingId: number | null = null;
    let nextPingId = PING_RPC_ID_START;
    let awaitingHello = false;
    let inFlightResync: Promise<void> | null = null;
    let lastResyncCompletedAt = 0;

    // Detail traffic (tool events, run streams) is scoped to the selected task.
    const desiredScope = (): string[] => {
      const id = get().selectedTaskId;
      return id && !isOptimisticTaskId(id) ? [id] : [];
    };
    let scope = desiredScope();
    let tasksAwaitingResync = new Set<string>();

    /** Re-snapshots live runs of tasks whose stream was not subscribed until now. */
    const resyncTasks = (taskIds: Iterable<string>) => {
      for (const taskId of taskIds) {
        const task = get().tasks.find((t) => t.id === taskId);
        for (const run of task?.runs ?? []) {
          if (!run.transcript && isLiveRun(run)) {
            get().loadRunDetail(taskId, run, { force: true });
          }
        }
      }
    };

    const scheduleRefresh = () => {
      if (refreshTimer) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        void get().refreshTasks();
      }, 120);
    };

    const isAuthBlocked = () => {
      const s = get().hubAuthStatus;
      return s === "required" || s === "mismatch";
    };

    const maybeClearSyncing = () => {
      if (inFlightResync || awaitingHello) return;
      if (get().connection !== "connected") return;
      if (get().syncing || get().syncStartedAt !== null) {
        set({ syncing: false, syncStartedAt: null });
      }
    };

    /**
     * Full-state fallback resync triggered ONLY when protocol v3 `hello` returns
     * `syncMode: "full_resync"` (e.g. DB epoch change, >100 changed tasks, cold cursor)
     * or when a liveness `pong` detects a per-socket sequence gap.
     */
    const runResync = (options?: { force?: boolean }): Promise<void> => {
      if (closedByCleanup || isAuthBlocked()) return Promise.resolve();
      if (inFlightResync) return inFlightResync;
      if (!options?.force && Date.now() - lastResyncCompletedAt < RESYNC_COALESCE_COOLDOWN_MS) {
        return Promise.resolve();
      }
      set((s) => ({
        syncing: true,
        syncStartedAt: s.syncStartedAt ?? Date.now(),
      }));

      const job = (async () => {
        const resyncLivePromise = liveRuns.resyncAll({ incremental: true }).catch(() => {});
        const tasksPromise = get()
          .refreshTasks()
          .then(async () => {
            const activeId = get().selectedTaskId;
            const activeTask = activeId ? get().tasks.find((t) => t.id === activeId) : undefined;
            if (!activeTask) return;
            const extraLoads: Promise<void>[] = [];
            for (const run of activeTask.runs) {
              if (!run.transcript && isLiveRun(run) && !isOptimisticRunId(run.id)) {
                if (!liveRuns.isTracking(run.id)) {
                  extraLoads.push(
                    liveRuns.load(activeTask.id, run.id, { force: true, incremental: true }),
                  );
                }
              }
            }
            if (extraLoads.length > 0) {
              await Promise.allSettled(extraLoads);
            }
          })
          .catch(() => {});
        const nodesPromise = get()
          .refreshNodes()
          .catch(() => {});
        const settingsPromise = get()
          .refreshSettings()
          .catch(() => {});
        const profilesPromise = get()
          .refreshProfiles()
          .catch(() => {});
        const reposPromise = get()
          .refreshRepos()
          .catch(() => {});
        const agentsPromise = get()
          .refreshAgents()
          .catch(() => {});
        const updatePromise = get()
          .refreshSystemUpdate()
          .catch(() => {});

        await Promise.allSettled([
          resyncLivePromise,
          tasksPromise,
          nodesPromise,
          settingsPromise,
          profilesPromise,
          reposPromise,
          agentsPromise,
          updatePromise,
        ]);
      })().finally(() => {
        inFlightResync = null;
        lastResyncCompletedAt = Date.now();
        maybeClearSyncing();
      });

      inFlightResync = job;
      return job;
    };

    const transport = new ManagedWsTransport({
      canConnect: () => !isAuthBlocked(),
      buildUrl: async (signal) => {
        const authParams = await buildWsAuthParams({ signal });
        const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
        const qs = new URLSearchParams(authParams).toString();
        return `${proto}//${window.location.host}/ws/client${qs ? `?${qs}` : ""}`;
      },
      onBuildUrlError: (err) => {
        if (isProxyAuthError(err)) {
          set({
            proxyAuthRequired: true,
            connection: "offline",
            syncing: false,
            syncStartedAt: null,
          });
          return false;
        }
        if (isUnauthorizedError(err)) {
          set({
            hubAuthRequired: true,
            hubAuthStatus: getSavedAuthToken() ? "mismatch" : "required",
            connection: "offline",
            syncing: false,
            syncStartedAt: null,
          });
          return false;
        }
        return true;
      },
      onPhaseChange: (phase, meta) => {
        if (closedByCleanup) return;
        if (phase === "open") {
          set({
            connection: "connected",
            proxyAuthRequired: false,
            errorBanner: null,
          });
          return;
        }
        if (phase === "closed") return;
        if (isAuthBlocked() || get().proxyAuthRequired) return;

        const isReconnecting = meta.hasConnectedBefore || get().lastSeq > 0;
        if (meta.browserOffline) {
          set((s) => ({
            connection: "offline",
            syncing: false,
            syncStartedAt: meta.resetElapsed ? Date.now() : (s.syncStartedAt ?? Date.now()),
          }));
          return;
        }
        set((s) => ({
          connection: isReconnecting ? "reconnecting" : "connecting",
          syncing: false,
          syncStartedAt: isReconnecting
            ? meta.resetElapsed
              ? Date.now()
              : (s.syncStartedAt ?? Date.now())
            : s.syncStartedAt,
        }));
      },
      onOpen: (currentSocket, { isReconnect }) => {
        const state = get();
        const wasReconnect = isReconnect || state.lastSeq > 0;
        awaitingHello = wasReconnect;
        set((s) => ({
          connection: "connected",
          proxyAuthRequired: false,
          errorBanner: null,
          ...(wasReconnect
            ? { syncing: true, syncStartedAt: s.syncStartedAt ?? Date.now() }
            : { syncing: false, syncStartedAt: null }),
        }));

        const selectedId = state.selectedTaskId;
        const selectedDetailLoaded = Boolean(
          selectedId &&
            !isOptimisticTaskId(selectedId) &&
            state.loadedTaskDetails[selectedId] === true,
        );
        const liveRunCursors = wasReconnect ? liveRuns.getTrackedCursors() : {};
        const hasLiveCursors = Object.keys(liveRunCursors).length > 0;

        // Always handshake with protocol v3 coalesced delta strategy: the hub holds live events
        // back until the delta response is written, then flushes strictly newer live events.
        currentSocket.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: HELLO_RPC_ID,
            method: "hello",
            params: {
              lastSeq: state.lastSeq,
              replay: wasReconnect,
              syncStrategy: "delta",
              ...(state.syncEpoch ? { syncEpoch: state.syncEpoch } : {}),
              taskIds: scope,
              ...(selectedDetailLoaded && selectedId ? { selectedTaskId: selectedId } : {}),
              ...(hasLiveCursors ? { liveRunCursors } : {}),
            },
          }),
        );
      },
      sendProbe: (ws) => {
        const pingId = nextPingId++;
        pendingPingId = pingId;
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: pingId,
            method: "ping",
            params: {},
          }),
        );
        return true;
      },
      onMessage: (msgEv) => {
        try {
          const parsed = JSON.parse(String(msgEv.data)) as {
            id?: number | string | null;
            method?: string;
            params?: unknown;
            result?: unknown;
          };
          if (pendingPingId !== null && parsed.id === pendingPingId && !parsed.method) {
            pendingPingId = null;
            transport.confirmProbe();
            if (
              shouldResyncAfterPong({
                pongResult: parsed.result,
                clientLastSeq: get().lastSeq,
              })
            ) {
              void runResync();
            }
            return;
          }
          if (parsed.id === SUBSCRIBE_RPC_ID && !parsed.method) {
            const pending = tasksAwaitingResync;
            tasksAwaitingResync = new Set();
            resyncTasks(pending);
            return;
          }
          if (parsed.method === "vael.botConnectionRequests") {
            const snapshot = BotConnectionRequestsSchema.safeParse(parsed.params);
            if (snapshot.success) set({ botConnectionRequests: snapshot.data });
            return;
          }
          if (parsed.id === HELLO_RPC_ID && !parsed.method) {
            awaitingHello = false;
            tasksAwaitingResync = new Set();
            const hello = parsed.result as
              | {
                  latestSeq?: number;
                  botConnectionRequests?: unknown;
                  syncEpoch?: string;
                  syncMode?: ClientSyncMode;
                  resyncRequired?: boolean;
                  pendingPermissions?: PendingPermissionRequest[];
                  pendingElicitations?: PendingElicitationRequest[];
                  delta?: ClientSyncDelta;
                  serverVersion?: string;
                  webBuildHash?: string;
                  migrated?: HubMigrationState | null;
                }
              | undefined;
            const requests = BotConnectionRequestsSchema.safeParse(hello?.botConnectionRequests);
            set({ botConnectionRequests: requests.data ?? [] });
            if (hello && "migrated" in hello) {
              set({ hubMigrated: hello.migrated ?? null });
            }
            if (typeof hello?.syncEpoch === "string" && hello.syncEpoch.length > 0) {
              const epoch = hello.syncEpoch;
              set({ syncEpoch: epoch });
            }
            if (typeof hello?.latestSeq === "number") {
              const helloSeq = hello.latestSeq;
              set((s) => ({ lastSeq: Math.max(s.lastSeq, helloSeq) }));
            }
            if (hello?.serverVersion || hello?.webBuildHash) {
              const prevServerVersion = get().serverVersion;
              set((s) => {
                const nextHash = hello.webBuildHash ?? null;
                const initialHash = s.initialWebBuildHash ?? nextHash;
                const becameStale = Boolean(
                  s.initialWebBuildHash &&
                    nextHash &&
                    s.initialWebBuildHash !== "dev" &&
                    nextHash !== "dev" &&
                    s.initialWebBuildHash !== nextHash,
                );
                return {
                  serverVersion: hello.serverVersion ?? s.serverVersion,
                  initialWebBuildHash: initialHash,
                  staleWebUi: s.staleWebUi || becameStale,
                };
              });
              if (
                hello.serverVersion &&
                prevServerVersion &&
                hello.serverVersion !== prevServerVersion
              ) {
                void get().refreshSystemUpdate();
              }
            }

            if (hello?.syncMode === "up_to_date" || hello?.syncMode === "delta") {
              // Apply incremental live-stream ops or settled live snapshots directly from hello.
              if (hello.delta?.liveRuns) {
                for (const snap of hello.delta.liveRuns) {
                  liveRuns.applySnapshot(snap);
                }
              }

              const deltaResult = applyClientSyncDelta({
                tasks: get().tasks,
                loadedTaskDetails: get().loadedTaskDetails,
                selectedTaskId: get().selectedTaskId,
                pendingPermissions: hello.pendingPermissions,
                pendingElicitations: hello.pendingElicitations,
                delta: hello.delta,
              });

              if (
                deltaResult.tasks !== get().tasks ||
                deltaResult.loadedTaskDetails !== get().loadedTaskDetails ||
                deltaResult.deletedTaskIds.length > 0
              ) {
                for (const deletedId of deltaResult.deletedTaskIds) {
                  deleteComposerDraft(deletedId);
                }
                set((s) => {
                  let nextLoadedEvents = s.loadedTaskEvents;
                  let nextDetailErrors = s.taskDetailErrors;
                  let nextTerminals = s.terminalsByTask;
                  let nextActiveTerm = s.activeTerminalIdByTask;
                  if (deltaResult.deletedTaskIds.length > 0) {
                    nextLoadedEvents = { ...s.loadedTaskEvents };
                    nextDetailErrors = { ...s.taskDetailErrors };
                    nextTerminals = { ...s.terminalsByTask };
                    nextActiveTerm = { ...s.activeTerminalIdByTask };
                    for (const deletedId of deltaResult.deletedTaskIds) {
                      delete nextLoadedEvents[deletedId];
                      delete nextDetailErrors[deletedId];
                      delete nextTerminals[deletedId];
                      delete nextActiveTerm[deletedId];
                    }
                  }
                  return {
                    tasks: deltaResult.tasks,
                    loadedTaskDetails: deltaResult.loadedTaskDetails,
                    ...(deltaResult.deletedTaskIds.length > 0
                      ? {
                          loadedTaskEvents: nextLoadedEvents,
                          taskDetailErrors: nextDetailErrors,
                          terminalsByTask: nextTerminals,
                          activeTerminalIdByTask: nextActiveTerm,
                        }
                      : {}),
                    ...(deltaResult.selectedTaskDeleted
                      ? { selectedTaskId: null, draftMode: true }
                      : {}),
                  };
                });
              }

              const currentTasks = get().tasks;
              pruneLiveTranscripts(currentTasks, get().liveTranscripts);
              syncAppBadge(currentTasks);

              // Ensure any newly started live run on the active task begins live-stream tracking.
              const activeId = get().selectedTaskId;
              const activeTask = activeId ? currentTasks.find((t) => t.id === activeId) : undefined;
              if (activeTask && get().loadedTaskDetails[activeTask.id]) {
                for (const run of activeTask.runs) {
                  if (
                    !run.transcript &&
                    isLiveRun(run) &&
                    !isOptimisticRunId(run.id) &&
                    !liveRuns.isTracking(run.id)
                  ) {
                    void liveRuns.load(activeTask.id, run.id);
                  }
                }
              }

              if (
                deltaResult.needSelectedDetailRefresh &&
                activeId &&
                !deltaResult.selectedTaskDeleted
              ) {
                void get().hydrateTask(activeId, { force: true });
              }

              const staleDomains = hello.delta?.staleDomains;
              if (staleDomains?.nodes) void get().refreshNodes();
              if (staleDomains?.repos) void get().refreshRepos();
              if (staleDomains?.agents) void get().refreshAgents();
              if (staleDomains?.profiles) void get().refreshProfiles();
              if (staleDomains?.settings || !get().settingsHydrated) {
                void get().refreshSettings();
              }

              maybeClearSyncing();
              return;
            }

            if (hello?.syncMode === "full_resync" || hello?.resyncRequired) {
              void runResync({ force: true });
            } else {
              // Legacy protocol v2 daemon without `syncMode`: re-sync live runs incrementally.
              if (!inFlightResync) {
                void liveRuns.resyncAll({ incremental: true });
              }
              maybeClearSyncing();
            }
            return;
          }
          if (parsed.method === "vael.agentProgress" && parsed.params) {
            const prog = parsed.params as AgentSetupProgress;
            const resolvedNode =
              prog.nodeId ??
              get().selectedProviderNodeId ??
              resolveDefaultOnlineNodeId(get().nodes) ??
              undefined;
            const key = agentProgressKey(resolvedNode, prog.agentId);
            const normalizedProg: AgentSetupProgress = {
              ...prog,
              ...(resolvedNode ? { nodeId: resolvedNode } : {}),
            };
            set((s) => ({
              agentProgress: { ...s.agentProgress, [key]: normalizedProg },
            }));
            if (prog.stage === "completed") {
              void get().refreshAgents(false, resolvedNode);
              setTimeout(() => {
                set((s) => {
                  const cur = s.agentProgress[key];
                  if (cur?.stage !== "completed") return s;
                  const next = { ...s.agentProgress };
                  delete next[key];
                  return { agentProgress: next };
                });
              }, 2_200);
            } else if (prog.stage === "cancelled") {
              setTimeout(() => {
                set((s) => {
                  const cur = s.agentProgress[key];
                  if (cur?.stage !== "cancelled") return s;
                  const next = { ...s.agentProgress };
                  delete next[key];
                  return { agentProgress: next };
                });
              }, 2_000);
            }
            return;
          }
          if (parsed.method === "vael.agentAuth" && parsed.params) {
            const authState = parsed.params as AuthSessionState;
            const resolvedNode =
              authState.nodeId ??
              get().selectedProviderNodeId ??
              resolveDefaultOnlineNodeId(get().nodes) ??
              undefined;
            const key = agentProgressKey(resolvedNode, authState.agentId);
            set((s) => ({
              authSessions: { ...s.authSessions, [key]: authState },
            }));
            if (authState.status === "completed") {
              void get().refreshAgents(false, resolvedNode);
            }
            return;
          }
          if (parsed.method === "vael.permissionRequest" && parsed.params) {
            const perm = parsed.params as PendingPermissionRequest;
            recordPermissionDelta({ kind: "add_perm", perm, at: Date.now() });
            set((s) => ({
              tasks: upsertTaskPermission(s.tasks, perm),
            }));
            syncAppBadge(get().tasks);
            return;
          }
          if (parsed.method === "vael.permissionResolved" && parsed.params) {
            const p = parsed.params as { requestId?: string; taskId?: string };
            if (p.requestId) {
              const requestId = p.requestId;
              recordPermissionDelta({
                kind: "remove_perm",
                requestId,
                ...(p.taskId ? { taskId: p.taskId } : {}),
                at: Date.now(),
              });
              set((s) => ({
                tasks: removeTaskPermission(s.tasks, requestId, p.taskId),
              }));
              syncAppBadge(get().tasks);
            }
            return;
          }
          if (parsed.method === "vael.elicitationRequest" && parsed.params) {
            const elicitation = parsed.params as PendingElicitationRequest;
            recordPermissionDelta({ kind: "add_elicit", elicitation, at: Date.now() });
            set((s) => ({
              tasks: upsertTaskElicitation(s.tasks, elicitation),
            }));
            syncAppBadge(get().tasks);
            return;
          }
          if (parsed.method === "vael.elicitationResolved" && parsed.params) {
            const p = parsed.params as { requestId?: string; taskId?: string };
            if (p.requestId) {
              const requestId = p.requestId;
              recordPermissionDelta({
                kind: "remove_elicit",
                requestId,
                ...(p.taskId ? { taskId: p.taskId } : {}),
                at: Date.now(),
              });
              set((s) => ({
                tasks: removeTaskElicitation(s.tasks, requestId, p.taskId),
              }));
              syncAppBadge(get().tasks);
            }
            return;
          }
          if (parsed.method === "vael.runUpdated" && parsed.params) {
            const p = parsed.params as { run?: RunRecord };
            if (p.run) {
              const updatedRun = p.run;
              set((s) => {
                const nextTasks = applyRunUpdate(s.tasks, updatedRun);
                return nextTasks === s.tasks ? s : { tasks: nextTasks };
              });
            }
            return;
          }
          if (parsed.method === "vael.hubMigrated" && parsed.params) {
            const payload = parsed.params as { migrated?: HubMigrationState | null };
            set({ hubMigrated: payload.migrated ?? null });
            return;
          }
          if (parsed.method === "vael.runStream" && parsed.params) {
            const message = parsed.params as RunStreamMessage;
            if (!liveRuns.isTracking(message.runId) && get().loadedTaskDetails[message.taskId]) {
              // A run we have not snapshotted yet (e.g. just started): the snapshot covers this
              // message, later ones apply on top of it.
              void liveRuns.load(message.taskId, message.runId);
            }
            liveRuns.handleStream(message);
            return;
          }
          if (parsed.method === "vael.event" && parsed.params) {
            const ev = parsed.params as VaelEvent;
            const prevSeq = get().lastSeq;
            if (ev.seq <= prevSeq) return;

            // Live events carry the records they touched: apply them instead of refetching.
            const applied = applyEventSnapshot(get().tasks, get().loadedTaskDetails, ev);
            // A summary can advance updatedAt and totalRuns without supplying the new
            // run index, decisions or reviews. The next refresh must not reuse that detail.
            const needsRefresh = !isDetailEventType(ev.type) && !applied.complete;
            let syncReconciledRealId: string | null = null;
            set((s) => {
              let nextLoaded = s.loadedTaskDetails;
              let nextSelectedTaskId = s.selectedTaskId;
              if (applied.reconciledTask) {
                const { optimisticId, realId } = applied.reconciledTask;
                nextLoaded = { ...nextLoaded, [realId]: true as const };
                delete nextLoaded[optimisticId];
                if (s.selectedTaskId === optimisticId) {
                  nextSelectedTaskId = realId;
                  syncReconciledRealId = realId;
                }
              } else if (needsRefresh && ev.taskId && nextLoaded[ev.taskId] === true) {
                nextLoaded = { ...nextLoaded, [ev.taskId]: "stale" as const };
              }
              return {
                lastSeq: ev.seq,
                ...(nextLoaded !== s.loadedTaskDetails ? { loadedTaskDetails: nextLoaded } : {}),
                ...(nextSelectedTaskId !== s.selectedTaskId
                  ? { selectedTaskId: nextSelectedTaskId, draftMode: false }
                  : {}),
                events: appendEventBounded(s.events, ev, {
                  maxEvents: MAX_STORED_EVENTS,
                  maxEventsPerTask: MAX_STORED_EVENTS_PER_TASK,
                }),
                ...(applied.tasks !== s.tasks ? { tasks: applied.tasks } : {}),
              };
            });
            if (syncReconciledRealId) {
              syncRoute(
                {
                  nav: "tasks",
                  settingsTab: get().settingsTab,
                  selectedTaskId: syncReconciledRealId,
                  draftMode: false,
                  runId: null,
                },
                "push",
              );
            }
            if (ev.snapshot?.task) {
              syncAppBadge(get().tasks);
            }

            maybeNotifyUser(ev);
            if (ev.runId && RUN_SETTLED_EVENT_TYPES.has(ev.type)) {
              liveRuns.settle(ev.runId);
              // Snapshots omit transcripts: fetch the settled run's one if its task is shown.
              if (ev.taskId && get().loadedTaskDetails[ev.taskId]) {
                void get().loadRunRecord(ev.runId);
              }
            }

            if (ev.type.startsWith("repo.")) {
              void get().refreshRepos();
            } else if (ev.type === "task.closed" || ev.type === "task.reopened") {
              void get().refreshRepos();
              scheduleRefresh();
            } else if (ev.type === "task.deleted") {
              const deletedId = typeof ev.payload.taskId === "string" ? ev.payload.taskId : null;
              if (deletedId) {
                deleteComposerDraft(deletedId);
                set((s) => {
                  const nextTasks = s.tasks.filter((t) => t.id !== deletedId);
                  const nextLoaded = { ...s.loadedTaskDetails };
                  delete nextLoaded[deletedId];
                  const nextLoadedEvents = { ...s.loadedTaskEvents };
                  delete nextLoadedEvents[deletedId];
                  const nextDetailErrors = { ...s.taskDetailErrors };
                  delete nextDetailErrors[deletedId];
                  const nextTerminals = { ...s.terminalsByTask };
                  delete nextTerminals[deletedId];
                  const nextActiveTerm = { ...s.activeTerminalIdByTask };
                  delete nextActiveTerm[deletedId];
                  const wasSelected = s.selectedTaskId === deletedId;
                  return {
                    tasks: nextTasks,
                    loadedTaskDetails: nextLoaded,
                    loadedTaskEvents: nextLoadedEvents,
                    taskDetailErrors: nextDetailErrors,
                    terminalsByTask: nextTerminals,
                    activeTerminalIdByTask: nextActiveTerm,
                    ...(wasSelected ? { selectedTaskId: null, draftMode: true } : {}),
                  };
                });
                syncAppBadge(get().tasks);
              }
              void get().refreshRepos();
            } else if (ev.type.startsWith("node.")) {
              void get().refreshNodes();
              if (ev.nodeId && (ev.type === "node.online" || ev.type === "node.registered")) {
                void get().loadAgentsForNode(ev.nodeId, { force: true });
              }
            } else if (ev.type.startsWith("agent.")) {
              void get().refreshAgents(false, ev.nodeId ?? undefined);
            } else if (ev.type.startsWith("profile.")) {
              void get().refreshProfiles();
            } else if (ev.type === "settings.updated") {
              void get().refreshSettings();
            } else if (needsRefresh) {
              // Fallback for events whose effects the snapshots do not cover.
              scheduleRefresh();
            }
          }
        } catch {
          // Ignore malformed frame
        }
      },
      onClose: () => {
        awaitingHello = false;
        pendingPingId = null;
        set({ botConnectionRequests: [] });
        if (isAuthBlocked()) {
          set({ connection: "offline", syncing: false, syncStartedAt: null });
          return false;
        }
        return true;
      },
      onOffline: () => {
        awaitingHello = false;
        pendingPingId = null;
        set((s) => ({
          connection: "offline",
          syncing: false,
          syncStartedAt: s.syncStartedAt ?? Date.now(),
        }));
      },
    });

    const updateSubscription = () => {
      const next = desiredScope();
      if (next.length === scope.length && next.every((id) => scope.includes(id))) return;
      for (const id of scope) {
        if (!next.includes(id)) liveRuns.untrackTask(id);
      }
      for (const id of next) {
        if (!scope.includes(id)) tasksAwaitingResync.add(id);
      }
      scope = next;
      // Snapshots are taken once the hub confirms the subscription (see the response handler),
      // so no stream message can fall between the snapshot and the first delivered one.
      transport.send(
        JSON.stringify({
          jsonrpc: "2.0",
          id: SUBSCRIBE_RPC_ID,
          method: "subscribe",
          params: { taskIds: scope },
        }),
      );
    };
    const unsubscribeSelection = useVaelStore.subscribe((state, prev) => {
      if (state.selectedTaskId !== prev.selectedTaskId) updateSubscription();
    });

    set({
      reconnectNow: () => {
        transport.reconnectNow();
      },
    });

    const unsubscribeAuth = useVaelStore.subscribe((state, prev) => {
      if (state.hubAuthStatus === prev.hubAuthStatus) return;
      if (state.hubAuthStatus === "authenticated") {
        transport.ensureConnected();
      } else if (state.hubAuthStatus === "required" || state.hubAuthStatus === "mismatch") {
        set({ botConnectionRequests: [], botReviewTarget: undefined });
        awaitingHello = false;
        pendingPingId = null;
        transport.suspend();
      }
    });

    transport.start();

    return () => {
      closedByCleanup = true;
      unsubscribeSelection();
      unsubscribeAuth();
      if (refreshTimer) clearTimeout(refreshTimer);
      transport.stop();
      set({ reconnectNow: () => {}, syncing: false, syncStartedAt: null });
    };
  },

  reconnectNow() {},
}));

subscribeProxyAuthRequired(() => {
  useVaelStore.setState({
    proxyAuthRequired: true,
    connection: "offline",
  });
});
