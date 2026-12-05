import type {
  AgentCatalogEntry,
  AgentProbeResult,
  GlobalSettings,
  NodeRecord,
  RepoWithLocations,
  TaskDetail,
  VaelEvent,
} from "@vael/shared";
import { create } from "zustand";
import { getSavedAuthToken, vaelApi } from "../api/client.js";
import { getDesktopBridge } from "../bridge/desktop.js";

export type NavSection =
  | "needs_decision"
  | "ready_for_review"
  | "active"
  | "failed"
  | "archive"
  | "agents"
  | "repos"
  | "nodes";

export type ConnectionState = "connecting" | "connected" | "reconnecting" | "offline";

interface VaelStoreState {
  connection: ConnectionState;
  lastSeq: number;
  theme: "dark" | "light";
  nav: NavSection;
  selectedTaskId: string | null;
  delegateDialogOpen: boolean;

  settings: GlobalSettings;
  nodes: NodeRecord[];
  agents: AgentCatalogEntry[];
  probeResults: Record<string, AgentProbeResult>;
  repos: RepoWithLocations[];
  tasks: TaskDetail[];
  events: VaelEvent[];
  errorBanner: string | null;

  setTheme: (theme: "dark" | "light") => void;
  setNav: (nav: NavSection) => void;
  selectTask: (taskId: string | null) => void;
  setDelegateDialogOpen: (open: boolean) => void;
  clearError: () => void;

  bootstrap: () => Promise<void>;
  refreshTasks: () => Promise<void>;
  refreshRepos: () => Promise<void>;
  refreshNodes: () => Promise<void>;
  refreshAgents: (forceRegistryRefresh?: boolean) => Promise<void>;
  probeAgent: (agentId: string) => Promise<AgentProbeResult>;
  installAgent: (agentId: string) => Promise<void>;
  connectWebSocket: () => () => void;
}

function maybeNotifyUser(ev: VaelEvent): void {
  let title: string | null = null;
  let body = "";

  if (ev.type === "decision.requested") {
    title = "Vael — Decision Needed";
    body = String(ev.payload.title ?? "An agent needs your decision");
  } else if (ev.type === "task.ready_for_review") {
    title = "Vael — Ready for Review";
    body = String(ev.payload.title ?? "A task is ready for review");
  } else if (ev.type === "run.failed") {
    title = "Vael — Run Failed";
    body = String(ev.payload.error ?? "An agent run encountered an error");
  }
  if (!title) return;

  // Prefer native Electron click-to-focus notification when running inside Vael Desktop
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
  nav: "needs_decision",
  selectedTaskId: null,
  delegateDialogOpen: false,

  settings: {
    defaultLeadAgentId: "mock",
    defaultLeadModel: "default",
    scanRoots: [],
  },
  nodes: [],
  agents: [],
  probeResults: {},
  repos: [],
  tasks: [],
  events: [],
  errorBanner: null,

  setTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    set({ theme });
  },

  setNav(nav) {
    set({ nav });
  },

  selectTask(taskId) {
    set({ selectedTaskId: taskId });
  },

  setDelegateDialogOpen(open) {
    set({ delegateDialogOpen: open });
  },

  clearError() {
    set({ errorBanner: null });
  },

  async bootstrap() {
    try {
      const [settingsRes, nodesRes, reposRes, tasksRes, agentsRes, eventsRes] = await Promise.all([
        vaelApi.getSettings(),
        vaelApi.listNodes(),
        vaelApi.listRepos(),
        vaelApi.listTasks(),
        vaelApi.listAgents(false),
        vaelApi.listEvents(0),
      ]);

      const maxSeq = eventsRes.events[eventsRes.events.length - 1]?.seq ?? 0;
      const tasks = tasksRes.tasks;

      // Pick highest-attention task automatically on initial load
      const priorityTask =
        tasks.find((t) => t.status === "needs_decision") ??
        tasks.find((t) => t.status === "ready_for_review") ??
        tasks.find((t) => t.status === "active") ??
        tasks[0] ??
        null;

      const initialNav: NavSection = tasks.some((t) => t.status === "needs_decision")
        ? "needs_decision"
        : tasks.some((t) => t.status === "ready_for_review")
          ? "ready_for_review"
          : "active";

      set({
        settings: settingsRes.settings,
        nodes: nodesRes.nodes,
        repos: reposRes.repos,
        tasks,
        agents: agentsRes.agents,
        events: eventsRes.events,
        lastSeq: maxSeq,
        selectedTaskId: get().selectedTaskId ?? priorityTask?.id ?? null,
        nav: get().selectedTaskId ? get().nav : initialNav,
        errorBanner: null,
      });
      syncTrayBadge(tasks);
    } catch (err) {
      set({ errorBanner: err instanceof Error ? err.message : String(err) });
    }
  },

  async refreshTasks() {
    const { tasks } = await vaelApi.listTasks();
    set({ tasks });
    syncTrayBadge(tasks);
  },

  async refreshRepos() {
    const { repos } = await vaelApi.listRepos();
    set({ repos });
  },

  async refreshNodes() {
    const { nodes } = await vaelApi.listNodes();
    set({ nodes });
  },

  async refreshAgents(forceRegistryRefresh = false) {
    const { agents } = await vaelApi.listAgents(forceRegistryRefresh);
    set({ agents });
  },

  async probeAgent(agentId) {
    const { result } = await vaelApi.probeAgent(agentId);
    set((s) => ({
      probeResults: { ...s.probeResults, [agentId]: result },
    }));
    return result;
  },

  async installAgent(agentId) {
    await vaelApi.installAgent(agentId);
    await get().refreshAgents(false);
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
            params?: VaelEvent;
          };
          if (parsed.method === "vael.event" && parsed.params) {
            const ev = parsed.params;
            const prevSeq = get().lastSeq;
            if (ev.seq <= prevSeq) return;

            set((s) => ({
              lastSeq: ev.seq,
              events: [...s.events.slice(-499), ev],
            }));

            maybeNotifyUser(ev);

            if (ev.type.startsWith("repo.")) {
              void get().refreshRepos();
            } else if (ev.type.startsWith("node.")) {
              void get().refreshNodes();
            } else if (ev.type.startsWith("agent.")) {
              void get().refreshAgents(false);
            } else if (ev.type === "settings.updated") {
              void vaelApi.getSettings().then((r) => set({ settings: r.settings }));
            } else {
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
