import type {
  AgentCatalogEntry,
  AgentProbeResult,
  AgentProfile,
  AgentSetupProgress,
  AuthSessionState,
  GlobalSettings,
  GlobalSkillRecord,
  NodeRecord,
  PendingPermissionRequest,
  RelayAuthCallbackResult,
  RepoEdgeRecord,
  RepoStackRecord,
  RepoWithLocations,
  RespondAuthElicitationInput,
  RespondPermissionInput,
  StartAgentAuthInput,
  TaskDetail,
  UpsertAgentProfileInput,
  VaelEvent,
} from "@vael/shared";
import { create } from "zustand";
import { getSavedAuthToken, vaelApi } from "../api/client.js";
import { getDesktopBridge } from "../bridge/desktop.js";

export type SettingsTab = "providers" | "profiles" | "repos" | "nodes" | "preferences";
export type NavSection =
  | "tasks"
  | "settings"
  | "providers"
  | "profiles"
  | "repos"
  | "nodes"
  | "preferences";

export type DiffDefaultExpand = "auto" | "expanded" | "collapsed";
export type DiffDefaultStyle = "unified" | "split";

export interface UiPreferences {
  diffDefaultExpand: DiffDefaultExpand;
  diffDefaultStyle: DiffDefaultStyle;
}

export type InspectorToolId = "brief" | "diff" | "topology" | "workspace" | "activity";

export interface InspectorTabInstance {
  id: string;
  tool: InspectorToolId;
}

const UI_PREFS_STORAGE_KEY = "vael.uiPreferences.v1";
const INSPECTOR_TABS_STORAGE_KEY = "vael.inspectorTabs.v1";
const VALID_TOOLS = new Set<InspectorToolId>([
  "brief",
  "diff",
  "topology",
  "workspace",
  "activity",
]);

function loadUiPreferences(): UiPreferences {
  const defaults: UiPreferences = {
    diffDefaultExpand: "auto",
    diffDefaultStyle: "unified",
  };
  if (typeof window === "undefined") return defaults;
  try {
    const raw = window.localStorage.getItem(UI_PREFS_STORAGE_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<UiPreferences>;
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
    window.localStorage.setItem(INSPECTOR_TABS_STORAGE_KEY, JSON.stringify({ tabs, activeTabId }));
  } catch {
    // Ignore storage quota errors
  }
}

const initialUiPreferences = loadUiPreferences();
const initialInspectorState = loadInspectorTabs();

export type ConnectionState = "connecting" | "connected" | "reconnecting" | "offline";

interface VaelStoreState {
  connection: ConnectionState;
  lastSeq: number;
  theme: "dark" | "light";
  nav: NavSection;
  settingsTab: SettingsTab;
  selectedTaskId: string | null;
  draftMode: boolean;
  draftSeedRepos: string[];
  selectedProviderNodeId: string | null;
  uiPreferences: UiPreferences;
  inspectorTabs: InspectorTabInstance[];
  activeInspectorTabId: string | null;

  settings: GlobalSettings;
  nodes: NodeRecord[];
  agents: AgentCatalogEntry[];
  profiles: AgentProfile[];
  probeResults: Record<string, AgentProbeResult>;
  agentProgress: Record<string, AgentSetupProgress>;
  authSessions: Record<string, AuthSessionState>;
  pendingPermissions: PendingPermissionRequest[];
  repos: RepoWithLocations[];
  repoEdges: RepoEdgeRecord[];
  repoStacks: RepoStackRecord[];
  globalSkills: GlobalSkillRecord[];
  tasks: TaskDetail[];
  events: VaelEvent[];
  loadedTaskEvents: Record<string, boolean>;
  errorBanner: string | null;

  setTheme: (theme: "dark" | "light") => void;
  setUiPreferences: (patch: Partial<UiPreferences>) => void;
  openInspectorTab: (tool: InspectorToolId) => void;
  closeInspectorTab: (tabId: string) => void;
  setActiveInspectorTab: (tabId: string | null) => void;
  resetInspectorTabs: () => void;
  setNav: (nav: NavSection) => void;
  openSettings: (tab?: SettingsTab) => void;
  selectTask: (taskId: string | null) => void;
  openNewTaskDraft: () => void;
  openNewTaskDraftWithRepos: (repoSlugs: string[]) => void;
  consumeDraftSeedRepos: () => void;
  setSelectedProviderNodeId: (nodeId: string | null) => Promise<void>;
  clearError: () => void;

  bootstrap: () => Promise<void>;
  loadTaskEvents: (taskId: string) => Promise<void>;
  respondRunPermission: (
    runId: string,
    requestId: string,
    input: RespondPermissionInput,
  ) => Promise<void>;
  refreshTasks: () => Promise<void>;
  refreshRepos: () => Promise<void>;
  refreshNodes: () => Promise<void>;
  refreshAgents: (forceRegistryRefresh?: boolean, nodeId?: string) => Promise<void>;
  refreshProfiles: () => Promise<void>;
  upsertProfile: (input: UpsertAgentProfileInput) => Promise<AgentProfile>;
  deleteProfile: (profileId: string) => Promise<void>;
  probeAgent: (agentId: string, nodeId?: string) => Promise<AgentProbeResult>;
  setupAgent: (agentId: string, nodeId?: string) => Promise<AgentProbeResult>;
  installAgent: (agentId: string, nodeId?: string) => Promise<void>;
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
  clearAuthSession: (agentId: string) => void;
  connectWebSocket: () => () => void;
}

function extractBriefPreview(markdown: unknown, maxLen = 140): string {
  if (typeof markdown !== "string") return "";
  const lines = markdown
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^#+\s*/, "")
        .replace(/^[-*+]\s+/, "")
        .replace(/[`*_~]/g, "")
        .trim(),
    )
    .filter((line) => line.length > 0);
  const first = lines[0] ?? "";
  if (!first) return "";
  return first.length > maxLen ? `${first.slice(0, maxLen - 1).trimEnd()}…` : first;
}

function maybeNotifyUser(ev: VaelEvent): void {
  let title: string | null = null;
  let body = "";

  if (ev.type === "decision.requested") {
    title = "Vael — Decision Needed";
    body = String(ev.payload.title ?? "An agent needs your decision");
  } else if (ev.type === "task.ready_for_review") {
    title = "Vael — Ready for Review";
    const taskTitle = String(ev.payload.title ?? "A task is ready for review");
    const preview = extractBriefPreview(ev.payload.reviewSummaryMd);
    body = preview ? `${taskTitle} — ${preview}` : taskTitle;
  } else if (ev.type === "run.failed") {
    title = "Vael — Run Failed";
    body = String(ev.payload.error ?? "An agent run encountered an error");
  }
  if (!title) return;

  const desktop = getDesktopBridge();
  if (desktop) {
    desktop.notify({ title, body, taskId: ev.taskId ?? undefined });
    return;
  }

  if (typeof window === "undefined" || !("Notification" in window)) return;
  if (Notification.permission === "granted") {
    new Notification(title, { body });
  }
}

function syncTrayBadge(tasks: TaskDetail[]): void {
  const desktop = getDesktopBridge();
  if (!desktop) return;
  desktop.setTrayBadge({
    needsDecisionCount: tasks.filter((t) => t.status === "needs_decision").length,
    readyReviewCount: tasks.filter((t) => t.status === "ready_for_review").length,
    activeCount: tasks.filter((t) => t.status === "active").length,
  });
}

export const useVaelStore = create<VaelStoreState>((set, get) => ({
  connection: "connecting",
  lastSeq: 0,
  theme: "dark",
  nav: "tasks",
  settingsTab: "providers",
  selectedTaskId: null,
  draftMode: true,
  draftSeedRepos: [],
  selectedProviderNodeId: null,
  uiPreferences: initialUiPreferences,
  inspectorTabs: initialInspectorState.tabs,
  activeInspectorTabId: initialInspectorState.activeTabId,

  settings: {
    defaultLeadAgentId: "mock",
    defaultLeadModel: "default",
    scanRoots: [],
  },
  nodes: [],
  agents: [],
  profiles: [],
  probeResults: {},
  agentProgress: {},
  authSessions: {},
  pendingPermissions: [],
  repos: [],
  repoEdges: [],
  repoStacks: [],
  globalSkills: [],
  tasks: [],
  events: [],
  loadedTaskEvents: {},
  errorBanner: null,

  setTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    set({ theme });
  },

  setUiPreferences(patch) {
    const next: UiPreferences = { ...get().uiPreferences, ...patch };
    saveUiPreferences(next);
    set({ uiPreferences: next });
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
    if (
      nav === "providers" ||
      nav === "profiles" ||
      nav === "repos" ||
      nav === "nodes" ||
      nav === "preferences"
    ) {
      set({ nav: "settings", settingsTab: nav });
    } else {
      set({ nav });
    }
  },

  openSettings(tab = "providers") {
    set({ nav: "settings", settingsTab: tab });
  },

  selectTask(taskId) {
    set({ nav: "tasks", selectedTaskId: taskId, draftMode: taskId === null });
    if (taskId) {
      void get().loadTaskEvents(taskId);
    }
  },

  openNewTaskDraft() {
    set({
      nav: "tasks",
      selectedTaskId: null,
      draftMode: true,
    });
  },

  openNewTaskDraftWithRepos(repoSlugs) {
    set({
      nav: "tasks",
      selectedTaskId: null,
      draftMode: true,
      draftSeedRepos: repoSlugs,
    });
  },

  consumeDraftSeedRepos() {
    set({ draftSeedRepos: [] });
  },

  async setSelectedProviderNodeId(nodeId) {
    set({ selectedProviderNodeId: nodeId });
    await get().refreshAgents(false, nodeId ?? undefined);
  },

  clearError() {
    set({ errorBanner: null });
  },

  async bootstrap() {
    try {
      const [
        settingsRes,
        nodesRes,
        reposRes,
        edgesRes,
        stacksRes,
        skillsRes,
        tasksRes,
        agentsRes,
        profilesRes,
        permsRes,
        eventsRes,
      ] = await Promise.all([
        vaelApi.getSettings(),
        vaelApi.listNodes(),
        vaelApi.listRepos(),
        vaelApi.listRepoEdges().catch(() => ({ edges: [] })),
        vaelApi.listRepoStacks().catch(() => ({ stacks: [] })),
        vaelApi.listSkills().catch(() => ({ skills: [] })),
        vaelApi.listTasks(),
        vaelApi.listAgents(false),
        vaelApi.listProfiles(false),
        vaelApi.listPendingPermissions().catch(() => ({ permissions: [] })),
        vaelApi.listEvents(0, undefined, 1000),
      ]);

      const maxSeq = eventsRes.events[eventsRes.events.length - 1]?.seq ?? 0;
      const tasks = tasksRes.tasks;

      const priorityTask =
        tasks.find((t) => t.status === "needs_decision") ??
        tasks.find((t) => t.status === "ready_for_review") ??
        tasks.find((t) => t.status === "active") ??
        tasks[0] ??
        null;

      const existingSelected = get().selectedTaskId;
      const nextSelected = existingSelected ?? priorityTask?.id ?? null;

      set({
        settings: settingsRes.settings,
        nodes: nodesRes.nodes,
        repos: reposRes.repos,
        repoEdges: edgesRes.edges,
        repoStacks: stacksRes.stacks,
        globalSkills: skillsRes.skills,
        tasks,
        agents: agentsRes.agents,
        profiles: profilesRes.profiles,
        pendingPermissions: permsRes.permissions,
        events: eventsRes.events,
        lastSeq: Math.max(get().lastSeq, maxSeq),
        selectedTaskId: nextSelected,
        draftMode: nextSelected === null,
        errorBanner: null,
      });
      syncTrayBadge(tasks);
      if (nextSelected) {
        void get().loadTaskEvents(nextSelected);
      }
    } catch (err) {
      set({ errorBanner: err instanceof Error ? err.message : String(err) });
    }
  },

  async loadTaskEvents(taskId) {
    if (get().loadedTaskEvents[taskId]) return;
    try {
      const { events: taskEvents } = await vaelApi.listEvents(0, taskId, 2000);
      set((s) => {
        const bySeq = new Map<number, VaelEvent>();
        for (const ev of s.events) bySeq.set(ev.seq, ev);
        for (const ev of taskEvents) bySeq.set(ev.seq, ev);
        const merged = [...bySeq.values()].sort((a, b) => a.seq - b.seq).slice(-4000);
        return {
          events: merged,
          loadedTaskEvents: { ...s.loadedTaskEvents, [taskId]: true },
        };
      });
    } catch {
      // Non-fatal: persisted run transcripts still render directly from task.runs
    }
  },

  async respondRunPermission(runId, requestId, input) {
    await vaelApi.respondRunPermission(runId, requestId, input);
    set((s) => ({
      pendingPermissions: s.pendingPermissions.filter((p) => p.requestId !== requestId),
    }));
  },

  async refreshTasks() {
    const { tasks } = await vaelApi.listTasks();
    set({ tasks });
    syncTrayBadge(tasks);
  },

  async refreshRepos() {
    const [reposRes, edgesRes, stacksRes] = await Promise.all([
      vaelApi.listRepos(),
      vaelApi.listRepoEdges().catch(() => ({ edges: [] })),
      vaelApi.listRepoStacks().catch(() => ({ stacks: [] })),
    ]);
    set({
      repos: reposRes.repos,
      repoEdges: edgesRes.edges,
      repoStacks: stacksRes.stacks,
    });
  },

  async refreshNodes() {
    const { nodes } = await vaelApi.listNodes();
    set({ nodes });
  },

  async refreshAgents(forceRegistryRefresh = false, nodeId?: string) {
    const targetNode = nodeId ?? get().selectedProviderNodeId ?? undefined;
    const { agents } = await vaelApi.listAgents(forceRegistryRefresh, targetNode);
    set({ agents });
  },

  async refreshProfiles() {
    const { profiles } = await vaelApi.listProfiles(false);
    set({ profiles });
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
    const targetNode = nodeId ?? get().selectedProviderNodeId ?? undefined;
    const { result } = await vaelApi.probeAgent(agentId, targetNode);
    set((s) => ({
      probeResults: { ...s.probeResults, [agentId]: result },
    }));
    await get().refreshAgents(false, targetNode);
    return result;
  },

  async setupAgent(agentId, nodeId) {
    const targetNode = nodeId ?? get().selectedProviderNodeId ?? undefined;
    const { result } = await vaelApi.setupAgent(agentId, targetNode);
    set((s) => ({
      probeResults: { ...s.probeResults, [agentId]: result.probe },
    }));
    await get().refreshAgents(false, targetNode);
    return result.probe;
  },

  async installAgent(agentId, nodeId) {
    const targetNode = nodeId ?? get().selectedProviderNodeId ?? undefined;
    await vaelApi.installAgent(agentId, targetNode);
    await get().refreshAgents(false, targetNode);
  },

  async unconfigureAgent(agentId, nodeId) {
    const targetNode = nodeId ?? get().selectedProviderNodeId ?? undefined;
    await vaelApi.unconfigureAgent(agentId, targetNode);
    await get().refreshAgents(false, targetNode);
  },

  async startAgentAuth(agentId, input) {
    const targetNode = input.nodeId ?? get().selectedProviderNodeId ?? undefined;
    const { session } = await vaelApi.startAgentAuth(agentId, { ...input, nodeId: targetNode });
    set((s) => ({
      authSessions: { ...s.authSessions, [agentId]: session },
    }));
    if (session.status === "completed") {
      await get().refreshAgents(false, targetNode);
    }
    return session;
  },

  async respondAgentAuth(sessionId, input) {
    const { session } = await vaelApi.respondAgentAuth(sessionId, input);
    set((s) => ({
      authSessions: { ...s.authSessions, [session.agentId]: session },
    }));
    return session;
  },

  async relayAgentAuthCallback(sessionId, callbackUrl) {
    const res = await vaelApi.relayAgentAuthCallback(sessionId, callbackUrl);
    set((s) => ({
      authSessions: { ...s.authSessions, [res.session.agentId]: res.session },
    }));
    return res;
  },

  async cancelAgentAuth(sessionId) {
    const { session } = await vaelApi.cancelAgentAuth(sessionId);
    set((s) => ({
      authSessions: { ...s.authSessions, [session.agentId]: session },
    }));
    return session;
  },

  async logoutAgent(agentId, nodeId) {
    const targetNode = nodeId ?? get().selectedProviderNodeId ?? undefined;
    const { result } = await vaelApi.logoutAgent(agentId, targetNode);
    set((s) => ({
      probeResults: { ...s.probeResults, [agentId]: result },
    }));
    await get().refreshAgents(false, targetNode);
    return result;
  },

  clearAuthSession(agentId) {
    set((s) => {
      const next = { ...s.authSessions };
      delete next[agentId];
      return { authSessions: next };
    });
  },

  connectWebSocket() {
    let closedByCleanup = false;
    let socket: WebSocket | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;

    const scheduleRefresh = () => {
      if (refreshTimer) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        void get().refreshTasks();
      }, 120);
    };

    const connect = () => {
      if (closedByCleanup) return;
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const token = getSavedAuthToken();
      const qs = token ? `?token=${encodeURIComponent(token)}` : "";
      const wsUrl = `${proto}//${window.location.host}/ws/client${qs}`;

      set({ connection: get().lastSeq > 0 ? "reconnecting" : "connecting" });
      socket = new WebSocket(wsUrl);

      socket.addEventListener("open", () => {
        set({ connection: "connected", errorBanner: null });
        socket?.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "hello",
            params: { lastSeq: get().lastSeq },
          }),
        );
      });

      socket.addEventListener("message", (msgEv) => {
        try {
          const parsed = JSON.parse(String(msgEv.data)) as {
            method?: string;
            params?: unknown;
          };
          if (parsed.method === "vael.agentProgress" && parsed.params) {
            const prog = parsed.params as AgentSetupProgress;
            set((s) => ({
              agentProgress: { ...s.agentProgress, [prog.agentId]: prog },
            }));
            if (prog.stage === "completed") {
              setTimeout(() => {
                set((s) => {
                  const cur = s.agentProgress[prog.agentId];
                  if (cur?.stage !== "completed") return s;
                  const next = { ...s.agentProgress };
                  delete next[prog.agentId];
                  return { agentProgress: next };
                });
              }, 2_200);
            }
            return;
          }
          if (parsed.method === "vael.agentAuth" && parsed.params) {
            const authState = parsed.params as AuthSessionState;
            set((s) => ({
              authSessions: { ...s.authSessions, [authState.agentId]: authState },
            }));
            if (authState.status === "completed") {
              void get().refreshAgents(false);
            }
            return;
          }
          if (parsed.method === "vael.permissionRequest" && parsed.params) {
            const perm = parsed.params as PendingPermissionRequest;
            set((s) => ({
              pendingPermissions: [
                ...s.pendingPermissions.filter((p) => p.requestId !== perm.requestId),
                perm,
              ],
            }));
            const desktop = getDesktopBridge();
            if (desktop) {
              desktop.notify({
                title: "Vael — Tool Approval Needed",
                body: perm.toolTitle,
                taskId: perm.taskId,
              });
            }
            return;
          }
          if (parsed.method === "vael.permissionResolved" && parsed.params) {
            const p = parsed.params as { requestId?: string };
            if (p.requestId) {
              set((s) => ({
                pendingPermissions: s.pendingPermissions.filter(
                  (item) => item.requestId !== p.requestId,
                ),
              }));
            }
            return;
          }
          if (parsed.method === "vael.event" && parsed.params) {
            const ev = parsed.params as VaelEvent;
            const prevSeq = get().lastSeq;
            if (ev.seq <= prevSeq) return;

            set((s) => ({
              lastSeq: ev.seq,
              events: [...s.events.slice(-1499), ev],
            }));

            maybeNotifyUser(ev);

            if (ev.type.startsWith("repo.")) {
              void get().refreshRepos();
            } else if (ev.type === "task.closed") {
              void get().refreshRepos();
              scheduleRefresh();
            } else if (ev.type.startsWith("node.")) {
              void get().refreshNodes();
            } else if (ev.type.startsWith("agent.")) {
              void get().refreshAgents(false);
            } else if (ev.type.startsWith("profile.")) {
              void get().refreshProfiles();
            } else if (ev.type === "settings.updated") {
              void vaelApi.getSettings().then((r) => set({ settings: r.settings }));
            } else if (ev.type !== "run.delta") {
              scheduleRefresh();
            }
          }
        } catch {
          // Ignore malformed frame
        }
      });

      socket.addEventListener("close", () => {
        if (closedByCleanup) return;
        set({ connection: "reconnecting" });
        retryTimer = setTimeout(connect, 2_000);
      });

      socket.addEventListener("error", () => {
        socket?.close();
      });
    };

    connect();

    return () => {
      closedByCleanup = true;
      if (retryTimer) clearTimeout(retryTimer);
      if (refreshTimer) clearTimeout(refreshTimer);
      socket?.close();
    };
  },
}));
