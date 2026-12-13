import type {
  AgentCatalogEntry,
  AgentConfigInput,
  AgentInstallResult,
  AgentProbeResult,
  AgentProfile,
  AuthSessionState,
  BrowseDirectoryResult,
  GlobalSettings,
  GlobalSkillRecord,
  InitialRepoMountSpec,
  MountGitStatus,
  NodeDrainResult,
  NodeListTaskFilesResult,
  NodeReadTaskFileResult,
  NodeRecord,
  NodeRetargetMountResult,
  NodeShipMountResult,
  OrchestratorPreview,
  PendingPermissionRequest,
  PushStatus,
  PushSubscribeInput,
  PushSubscriptionSummary,
  PushTestResult,
  RelayAuthCallbackResult,
  RepoEdgeRecord,
  RepoRefsResult,
  RepoStackRecord,
  RepoWithLocations,
  RespondAuthElicitationInput,
  RespondPermissionInput,
  RetargetMountMode,
  RewindRunInput,
  RunRecord,
  RunRewindPreview,
  ShipMountInput,
  StartAgentAuthInput,
  TaskDetail,
  TaskRepoDiff,
  TaskRepoRecord,
  TaskRewindRecord,
  TerminalSessionRecord,
  UndoRewindPreview,
  UpdateRepoInput,
  UpsertAgentProfileInput,
  UpsertRepoEdgeInput,
  UpsertRepoStackInput,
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
  getPushStatus: (endpoint?: string) =>
    apiFetch<PushStatus>(
      "GET",
      `/api/push/status${endpoint ? `?endpoint=${encodeURIComponent(endpoint)}` : ""}`,
    ),
  subscribePush: (input: PushSubscribeInput) =>
    apiFetch<{ subscription: PushSubscriptionSummary; status: PushStatus }>(
      "POST",
      "/api/push/subscribe",
      input,
    ),
  unsubscribePush: (endpoint: string) =>
    apiFetch<{ removed: boolean; status: PushStatus }>("POST", "/api/push/unsubscribe", {
      endpoint,
    }),
  sendTestPush: () => apiFetch<{ result: PushTestResult }>("POST", "/api/push/test", {}),
  getOrchestratorPreview: () =>
    apiFetch<{ preview: OrchestratorPreview }>("GET", "/api/orchestrator/preview"),

  listNodes: () => apiFetch<{ nodes: NodeRecord[] }>("GET", "/api/nodes"),
  drainNode: (nodeId: string, exitWhenIdle = false) =>
    apiFetch<{ result: NodeDrainResult }>(
      "POST",
      `/api/nodes/${encodeURIComponent(nodeId)}/drain`,
      { exitWhenIdle },
    ),

  listAgents: (refresh = false, nodeId?: string) => {
    const params = new URLSearchParams();
    if (refresh) params.set("refresh", "true");
    if (nodeId) params.set("nodeId", nodeId);
    const qs = params.toString();
    return apiFetch<{ agents: AgentCatalogEntry[] }>("GET", `/api/agents${qs ? `?${qs}` : ""}`);
  },
  installAgent: (agentId: string, nodeId?: string) =>
    apiFetch<{ result: AgentInstallResult }>(
      "POST",
      `/api/agents/${encodeURIComponent(agentId)}/install${nodeId ? `?nodeId=${encodeURIComponent(nodeId)}` : ""}`,
    ),
  probeAgent: (agentId: string, nodeId?: string) =>
    apiFetch<{ result: AgentProbeResult }>(
      "POST",
      `/api/agents/${encodeURIComponent(agentId)}/probe${nodeId ? `?nodeId=${encodeURIComponent(nodeId)}` : ""}`,
    ),
  setupAgent: (agentId: string, nodeId?: string) =>
    apiFetch<{
      result: {
        installed: AgentInstallResult | null;
        probe: AgentProbeResult;
        agent: AgentCatalogEntry | null;
      };
    }>(
      "POST",
      `/api/agents/${encodeURIComponent(agentId)}/setup${nodeId ? `?nodeId=${encodeURIComponent(nodeId)}` : ""}`,
    ),
  startAgentAuth: (agentId: string, input: StartAgentAuthInput) =>
    apiFetch<{ session: AuthSessionState }>(
      "POST",
      `/api/agents/${encodeURIComponent(agentId)}/auth/start`,
      input,
    ),
  respondAgentAuth: (sessionId: string, input: RespondAuthElicitationInput) =>
    apiFetch<{ session: AuthSessionState }>(
      "POST",
      `/api/agents/auth/${encodeURIComponent(sessionId)}/respond`,
      input,
    ),
  relayAgentAuthCallback: (sessionId: string, callbackUrl: string) =>
    apiFetch<{ result: RelayAuthCallbackResult; session: AuthSessionState }>(
      "POST",
      `/api/agents/auth/${encodeURIComponent(sessionId)}/relay-callback`,
      { callbackUrl },
    ),
  cancelAgentAuth: (sessionId: string) =>
    apiFetch<{ session: AuthSessionState }>(
      "POST",
      `/api/agents/auth/${encodeURIComponent(sessionId)}/cancel`,
    ),
  logoutAgent: (agentId: string, nodeId?: string) =>
    apiFetch<{ result: AgentProbeResult }>(
      "POST",
      `/api/agents/${encodeURIComponent(agentId)}/auth/logout${nodeId ? `?nodeId=${encodeURIComponent(nodeId)}` : ""}`,
    ),
  configureAgent: (agentId: string, input: AgentConfigInput) =>
    apiFetch<{ result: { nodeId: string; agentId: string } }>(
      "PUT",
      `/api/agents/${encodeURIComponent(agentId)}/config`,
      input,
    ),
  unconfigureAgent: (agentId: string, nodeId?: string) =>
    apiFetch<{ result: { nodeId: string; agentId: string } }>(
      "DELETE",
      `/api/agents/${encodeURIComponent(agentId)}/config${nodeId ? `?nodeId=${encodeURIComponent(nodeId)}` : ""}`,
    ),

  listProfiles: (enabledOnly = false) =>
    apiFetch<{ profiles: AgentProfile[] }>(
      "GET",
      `/api/profiles${enabledOnly ? "?enabledOnly=true" : ""}`,
    ),
  upsertProfile: (input: UpsertAgentProfileInput) =>
    apiFetch<{ profile: AgentProfile }>("POST", "/api/profiles", input),
  deleteProfile: (profileId: string) =>
    apiFetch<{ deleted: boolean; id: string }>(
      "DELETE",
      `/api/profiles/${encodeURIComponent(profileId)}`,
    ),

  listSkills: (nodeId?: string) =>
    apiFetch<{ skills: GlobalSkillRecord[] }>(
      "GET",
      `/api/skills${nodeId ? `?nodeId=${encodeURIComponent(nodeId)}` : ""}`,
    ),

  listRepos: (q?: string) =>
    apiFetch<{ repos: RepoWithLocations[] }>(
      "GET",
      `/api/repos${q ? `?q=${encodeURIComponent(q)}` : ""}`,
    ),
  listRepoEdges: (repo?: string) =>
    apiFetch<{ edges: RepoEdgeRecord[] }>(
      "GET",
      `/api/repo-edges${repo ? `?repo=${encodeURIComponent(repo)}` : ""}`,
    ),
  upsertRepoEdge: (input: UpsertRepoEdgeInput) =>
    apiFetch<{ edge: RepoEdgeRecord }>("POST", "/api/repo-edges", input),
  deleteRepoEdge: (edgeId: string) =>
    apiFetch<{ deleted: boolean; id: string }>(
      "DELETE",
      `/api/repo-edges/${encodeURIComponent(edgeId)}`,
    ),
  listRepoStacks: () => apiFetch<{ stacks: RepoStackRecord[] }>("GET", "/api/repo-stacks"),
  upsertRepoStack: (input: UpsertRepoStackInput) =>
    apiFetch<{ stack: RepoStackRecord }>("POST", "/api/repo-stacks", input),
  updateRepoStack: (stackId: string, input: UpsertRepoStackInput) =>
    apiFetch<{ stack: RepoStackRecord }>(
      "PATCH",
      `/api/repo-stacks/${encodeURIComponent(stackId)}`,
      input,
    ),
  deleteRepoStack: (stackId: string) =>
    apiFetch<{ deleted: boolean; id: string }>(
      "DELETE",
      `/api/repo-stacks/${encodeURIComponent(stackId)}`,
    ),
  browseDirectory: (input?: { nodeId?: string; path?: string; showHidden?: boolean }) =>
    apiFetch<BrowseDirectoryResult>("POST", "/api/fs/browse", input ?? {}),
  registerRepo: (input: {
    localPath?: string;
    remoteUrl?: string;
    slug?: string;
    defaultBranch?: string;
    envCopyPatterns?: string[];
    nodeId?: string;
  }) => apiFetch<{ repo: RepoWithLocations }>("POST", "/api/repos", input),
  cloneRepo: (input: {
    remoteUrl: string;
    parentDir: string;
    folderName?: string;
    slug?: string;
    nodeId?: string;
  }) => apiFetch<{ repo: RepoWithLocations }>("POST", "/api/repos/clone", input),
  createRepo: (input: {
    parentDir: string;
    name: string;
    initGit?: boolean;
    slug?: string;
    nodeId?: string;
  }) => apiFetch<{ repo: RepoWithLocations }>("POST", "/api/repos/create", input),
  updateRepo: (repoId: string, input: UpdateRepoInput) =>
    apiFetch<{ repo: RepoWithLocations }>(
      "PATCH",
      `/api/repos/${encodeURIComponent(repoId)}`,
      input,
    ),
  deleteRepo: (repoId: string) =>
    apiFetch<{ deleted: boolean; id: string }>(
      "DELETE",
      `/api/repos/${encodeURIComponent(repoId)}`,
    ),
  listRepoRefs: (
    repoIdOrSlug: string,
    options?: { fetch?: boolean; nodeId?: string; excludeTaskId?: string },
  ) => {
    const params = new URLSearchParams();
    if (options?.fetch) params.set("fetch", "true");
    if (options?.nodeId) params.set("nodeId", options.nodeId);
    if (options?.excludeTaskId) params.set("excludeTaskId", options.excludeTaskId);
    const qs = params.toString();
    return apiFetch<RepoRefsResult>(
      "GET",
      `/api/repos/${encodeURIComponent(repoIdOrSlug)}/refs${qs ? `?${qs}` : ""}`,
    );
  },

  listTasks: (options?: { summary?: boolean }) =>
    apiFetch<{ tasks: TaskDetail[] }>(
      "GET",
      `/api/tasks${options?.summary ? "?summary=true" : ""}`,
    ),
  getTask: (taskId: string, options?: { runLimit?: number; includeRunIndex?: boolean }) => {
    const params = new URLSearchParams();
    if (options?.runLimit !== undefined) params.set("runLimit", String(options.runLimit));
    if (options?.includeRunIndex) params.set("includeRunIndex", "true");
    const qs = params.toString();
    return apiFetch<{ task: TaskDetail }>(
      "GET",
      `/api/tasks/${encodeURIComponent(taskId)}${qs ? `?${qs}` : ""}`,
    );
  },
  listTaskRunsPage: (
    taskId: string,
    options: { beforeRunId?: string; upToRunId?: string; limit?: number },
  ) => {
    const params = new URLSearchParams();
    if (options.beforeRunId) params.set("beforeRunId", options.beforeRunId);
    if (options.upToRunId) params.set("upToRunId", options.upToRunId);
    if (options.limit !== undefined) params.set("limit", String(options.limit));
    const qs = params.toString();
    return apiFetch<{ runs: RunRecord[]; hasMore: boolean; totalRuns: number }>(
      "GET",
      `/api/tasks/${encodeURIComponent(taskId)}/runs${qs ? `?${qs}` : ""}`,
    );
  },
  getTaskDiff: (taskId: string) =>
    apiFetch<{ diffs: TaskRepoDiff[] }>("GET", `/api/tasks/${encodeURIComponent(taskId)}/diff`),
  listTaskFiles: (
    taskId: string,
    input?: { relativeDir?: string; showHidden?: boolean; nodeId?: string },
  ) =>
    apiFetch<NodeListTaskFilesResult>(
      "POST",
      `/api/tasks/${encodeURIComponent(taskId)}/files/list`,
      input ?? {},
    ),
  readTaskFile: (taskId: string, input: { filePath: string; maxBytes?: number; nodeId?: string }) =>
    apiFetch<{ file: NodeReadTaskFileResult }>(
      "POST",
      `/api/tasks/${encodeURIComponent(taskId)}/files/read`,
      input,
    ),
  listTaskTerminals: (taskId: string) =>
    apiFetch<{ terminals: TerminalSessionRecord[] }>(
      "GET",
      `/api/tasks/${encodeURIComponent(taskId)}/terminals`,
    ),
  createTaskTerminal: (
    taskId: string,
    input?: { cwdScope?: string; title?: string; cols?: number; rows?: number; nodeId?: string },
  ) =>
    apiFetch<{ terminal: TerminalSessionRecord }>(
      "POST",
      `/api/tasks/${encodeURIComponent(taskId)}/terminals`,
      input ?? {},
    ),
  closeTaskTerminal: (taskId: string, sessionId: string) =>
    apiFetch<{ ok: boolean }>(
      "DELETE",
      `/api/tasks/${encodeURIComponent(taskId)}/terminals/${encodeURIComponent(sessionId)}`,
    ),
  getTaskShipStatus: (taskId: string) =>
    apiFetch<{ statuses: MountGitStatus[] }>(
      "GET",
      `/api/tasks/${encodeURIComponent(taskId)}/ship-status`,
    ),
  shipTaskMount: (taskId: string, mountId: string, input: ShipMountInput) =>
    apiFetch<{ result: NodeShipMountResult }>(
      "POST",
      `/api/tasks/${encodeURIComponent(taskId)}/mounts/${encodeURIComponent(mountId)}/ship`,
      input,
    ),
  listPendingPermissions: (taskId?: string) =>
    apiFetch<{ permissions: PendingPermissionRequest[] }>(
      "GET",
      `/api/permissions${taskId ? `?taskId=${encodeURIComponent(taskId)}` : ""}`,
    ),
  respondRunPermission: (runId: string, requestId: string, input: RespondPermissionInput) =>
    apiFetch<{ ok: boolean }>(
      "POST",
      `/api/runs/${encodeURIComponent(runId)}/permissions/${encodeURIComponent(requestId)}/respond`,
      input,
    ),
  createTask: (input: {
    title?: string;
    prompt?: string;
    specMd?: string;
    preferredNodeId?: string;
    profileId?: string;
    defaultAgentId?: string;
    defaultModel?: string;
    permissionMode?: "ask" | "auto_edits" | "full_auto";
    providerOptions?: Record<string, string>;
    initialRepos?: InitialRepoMountSpec[];
    autoStart?: boolean;
    cwdScope?: string;
  }) => apiFetch<{ task: TaskDetail }>("POST", "/api/tasks", input),
  updateTask: (
    taskId: string,
    input: { title?: string; defaultAgentId?: string; defaultModel?: string },
  ) => apiFetch<{ task: TaskDetail }>("PATCH", `/api/tasks/${encodeURIComponent(taskId)}`, input),
  mountRepo: (
    taskId: string,
    input: { repoRef: string; baseRef?: string; fetchRemote?: boolean },
  ) =>
    apiFetch<{
      mount: unknown;
      discoveredInstructions: string[];
      discoveredSkills: Array<{ namespacedName: string }>;
    }>("POST", `/api/tasks/${encodeURIComponent(taskId)}/mounts`, input),
  retargetMount: (
    taskId: string,
    slug: string,
    input: { baseRef: string; mode?: RetargetMountMode; fetchRemote?: boolean },
  ) =>
    apiFetch<{ mount: TaskRepoRecord; result: NodeRetargetMountResult }>(
      "POST",
      `/api/tasks/${encodeURIComponent(taskId)}/mounts/${encodeURIComponent(slug)}/retarget`,
      input,
    ),
  unmountRepo: (taskId: string, slug: string, deleteBranch = false) =>
    apiFetch<{ ok: boolean }>(
      "DELETE",
      `/api/tasks/${encodeURIComponent(taskId)}/mounts/${encodeURIComponent(slug)}${deleteBranch ? "?deleteBranch=true" : ""}`,
    ),
  startRun: (
    taskId: string,
    input: {
      prompt: string;
      profileId?: string;
      agentId?: string;
      model?: string;
      alias?: string;
      role?: "lead" | "worker" | "reviewer" | "researcher";
      cwdScope?: string;
      nodeId?: string;
      permissionMode?: "ask" | "auto_edits" | "full_auto";
      readOnly?: boolean;
      providerOptions?: Record<string, string>;
      reuseSession?: boolean;
    },
  ) => apiFetch<{ run: RunRecord }>("POST", `/api/tasks/${encodeURIComponent(taskId)}/runs`, input),
  cancelRun: (runId: string) =>
    apiFetch<{ run: RunRecord }>("POST", `/api/runs/${encodeURIComponent(runId)}/cancel`),
  retryRun: (runId: string) =>
    apiFetch<{ run: RunRecord }>("POST", `/api/runs/${encodeURIComponent(runId)}/retry`),
  getRunRewindPreview: (runId: string) =>
    apiFetch<{ preview: RunRewindPreview }>(
      "GET",
      `/api/runs/${encodeURIComponent(runId)}/rewind-preview`,
    ),
  rewindFromRun: (runId: string, input: RewindRunInput) =>
    apiFetch<{ rewind: TaskRewindRecord; run: RunRecord }>(
      "POST",
      `/api/runs/${encodeURIComponent(runId)}/rewind`,
      input,
    ),
  getUndoRewindPreview: (rewindId: string) =>
    apiFetch<{ preview: UndoRewindPreview }>(
      "GET",
      `/api/rewinds/${encodeURIComponent(rewindId)}/undo-preview`,
    ),
  undoRewind: (rewindId: string) =>
    apiFetch<{ rewind: TaskRewindRecord; task: TaskDetail }>(
      "POST",
      `/api/rewinds/${encodeURIComponent(rewindId)}/undo`,
    ),
  respondDecision: (decisionId: string, input: { selectedOption?: string; answerText?: string }) =>
    apiFetch<{ decision: unknown; resumedRun: RunRecord | null }>(
      "POST",
      `/api/decisions/${encodeURIComponent(decisionId)}/respond`,
      input,
    ),
  closeTask: (taskId: string, mode: "completed" | "killed", deleteBranches = true, force = false) =>
    apiFetch<{ task: TaskDetail }>("POST", `/api/tasks/${encodeURIComponent(taskId)}/close`, {
      mode,
      deleteBranches,
      force,
    }),

  listEvents: (
    sinceSeq = 0,
    taskId?: string,
    limit = 1000,
    opts?: { runId?: string; tail?: boolean },
  ) => {
    const params = new URLSearchParams({ sinceSeq: String(sinceSeq), limit: String(limit) });
    if (taskId) params.set("taskId", taskId);
    if (opts?.runId) params.set("runId", opts.runId);
    if (opts?.tail) params.set("tail", "true");
    return apiFetch<{ events: VaelEvent[] }>("GET", `/api/events?${params.toString()}`);
  },
};
