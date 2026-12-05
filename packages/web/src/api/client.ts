import type {
  AgentCatalogEntry,
  AgentConfigInput,
  AgentInstallResult,
  AgentProbeResult,
  GlobalSettings,
  NodeRecord,
  RepoWithLocations,
  RunRecord,
  TaskDetail,
  TaskRepoDiff,
  VaelEvent,
} from "@vael/shared";

const TOKEN_STORAGE_KEY = "vael_auth_token";

export function getSavedAuthToken(): string {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

export function setSavedAuthToken(token: string): void {
  try {
    if (token.trim()) {
      localStorage.setItem(TOKEN_STORAGE_KEY, token.trim());
    } else {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors
  }
}

async function apiFetch<T>(method: string, path: string, body?: unknown): Promise<T> {
  const token = getSavedAuthToken();
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const res = await fetch(path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const payload = (await res.json()) as T & { error?: { code?: string; message?: string } };
  if (!res.ok) {
    throw new Error(payload.error?.message ?? `HTTP ${res.status}`);
  }
  return payload;
}

export const vaelApi = {
  getSettings: () => apiFetch<{ settings: GlobalSettings }>("GET", "/api/settings"),
  updateSettings: (patch: Partial<GlobalSettings>) =>
    apiFetch<{ settings: GlobalSettings }>("PUT", "/api/settings", patch),

  listNodes: () => apiFetch<{ nodes: NodeRecord[] }>("GET", "/api/nodes"),

  listAgents: (refresh = false) =>
    apiFetch<{ agents: AgentCatalogEntry[] }>(
      "GET",
      `/api/agents${refresh ? "?refresh=true" : ""}`,
    ),
  installAgent: (agentId: string) =>
    apiFetch<{ result: AgentInstallResult }>(
      "POST",
      `/api/agents/${encodeURIComponent(agentId)}/install`,
    ),
  probeAgent: (agentId: string) =>
    apiFetch<{ result: AgentProbeResult }>(
      "POST",
      `/api/agents/${encodeURIComponent(agentId)}/probe`,
    ),
  configureAgent: (agentId: string, input: AgentConfigInput) =>
    apiFetch<{ result: { nodeId: string; agentId: string } }>(
      "PUT",
      `/api/agents/${encodeURIComponent(agentId)}/config`,
      input,
    ),

  listRepos: (q?: string) =>
    apiFetch<{ repos: RepoWithLocations[] }>(
      "GET",
      `/api/repos${q ? `?q=${encodeURIComponent(q)}` : ""}`,
    ),
  scanRepos: (roots: string[], maxDepth = 2) =>
    apiFetch<{ repos: RepoWithLocations[] }>("POST", "/api/repos/scan", { roots, maxDepth }),
  registerRepo: (input: {
    localPath?: string;
    remoteUrl?: string;
    slug?: string;
    defaultBranch?: string;
    envCopyPatterns?: string[];
  }) => apiFetch<{ repo: RepoWithLocations }>("POST", "/api/repos", input),

  listTasks: () => apiFetch<{ tasks: TaskDetail[] }>("GET", "/api/tasks"),
  getTaskDiff: (taskId: string) =>
    apiFetch<{ diffs: TaskRepoDiff[] }>("GET", `/api/tasks/${encodeURIComponent(taskId)}/diff`),
  createTask: (input: {
    title: string;
    specMd: string;
    defaultAgentId?: string;
    defaultModel?: string;
    autoStart?: boolean;
    cwdScope?: string;
  }) => apiFetch<{ task: TaskDetail }>("POST", "/api/tasks", input),
  mountRepo: (
    taskId: string,
    input: { repoRef: string; baseRef?: string; fetchRemote?: boolean },
  ) =>
    apiFetch<{
      mount: unknown;
      discoveredInstructions: string[];
      discoveredSkills: Array<{ namespacedName: string }>;
    }>("POST", `/api/tasks/${encodeURIComponent(taskId)}/mounts`, input),
  startRun: (
    taskId: string,
    input: {
      prompt: string;
      agentId: string;
      model: string;
      alias: string;
      role: "lead" | "worker" | "reviewer" | "researcher";
      cwdScope: string;
      reuseSession?: boolean;
    },
  ) => apiFetch<{ run: RunRecord }>("POST", `/api/tasks/${encodeURIComponent(taskId)}/runs`, input),
  respondDecision: (decisionId: string, input: { selectedOption?: string; answerText?: string }) =>
    apiFetch<{ decision: unknown; resumedRun: RunRecord | null }>(
      "POST",
      `/api/decisions/${encodeURIComponent(decisionId)}/respond`,
      input,
    ),
  closeTask: (taskId: string, mode: "completed" | "killed", deleteBranches = true) =>
    apiFetch<{ task: TaskDetail }>("POST", `/api/tasks/${encodeURIComponent(taskId)}/close`, {
      mode,
      deleteBranches,
    }),

  listEvents: (sinceSeq = 0) =>
    apiFetch<{ events: VaelEvent[] }>("GET", `/api/events?sinceSeq=${sinceSeq}&limit=300`),
};
