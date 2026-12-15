import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ArtifactKindSchema,
  ArtifactStatusSchema,
  DecisionOptionSchema,
  PermissionModeSchema,
} from "@vael/shared";
import { z } from "zod";

export interface VaelMcpBridgeOptions {
  hubUrl: string;
  runToken: string;
}

const RETRYABLE_HTTP_STATUSES = new Set([502, 503, 504]);
const MCP_FETCH_RETRY_DELAYS_MS = [250, 500, 1000, 1500, 2000, 3000, 3500];

function isRetryableNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();
  if (
    msg.includes("fetch failed") ||
    msg.includes("econnrefused") ||
    msg.includes("econnreset") ||
    msg.includes("etimedout") ||
    msg.includes("socket hang up") ||
    msg.includes("other side closed")
  ) {
    return true;
  }
  const cause = (err as { cause?: { code?: string } }).cause;
  if (
    cause &&
    typeof cause.code === "string" &&
    [
      "ECONNREFUSED",
      "ECONNRESET",
      "ETIMEDOUT",
      "UND_ERR_SOCKET",
      "UND_ERR_CONNECT_TIMEOUT",
    ].includes(cause.code)
  ) {
    return true;
  }
  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function callHubMcpEndpoint(
  options: VaelMcpBridgeOptions,
  method: "GET" | "POST",
  endpoint: string,
  body?: unknown,
): Promise<unknown> {
  const base = options.hubUrl.replace(/\/+$/, "");
  const headers: Record<string, string> = {
    Accept: "application/json",
    Authorization: `Bearer ${options.runToken}`,
  };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  let lastError: Error | null = null;
  const maxAttempts = MCP_FETCH_RETRY_DELAYS_MS.length + 1;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const res = await fetch(`${base}${endpoint}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });

      if (RETRYABLE_HTTP_STATUSES.has(res.status) && attempt < maxAttempts - 1) {
        const delayMs = MCP_FETCH_RETRY_DELAYS_MS[attempt] ?? 1000;
        await sleep(delayMs);
        continue;
      }

      const payload = (await res.json()) as { error?: { code?: string; message?: string } };
      if (!res.ok) {
        throw new Error(
          `[${payload.error?.code ?? `HTTP_${res.status}`}] ${payload.error?.message ?? "Hub request failed"}`,
        );
      }
      return payload;
    } catch (err) {
      if (isRetryableNetworkError(err) && attempt < maxAttempts - 1) {
        lastError = err instanceof Error ? err : new Error(String(err));
        const delayMs = MCP_FETCH_RETRY_DELAYS_MS[attempt] ?? 1000;
        await sleep(delayMs);
        continue;
      }
      throw err;
    }
  }

  throw lastError ?? new Error("Hub request failed after retries");
}

function asTextResult(data: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

export function createVaelMcpServer(options: VaelMcpBridgeOptions): McpServer {
  const server = new McpServer({
    name: "vael-orchestrator",
    version: "0.1.0",
  });

  // 1. vael_list_nodes
  server.registerTool(
    "vael_list_nodes",
    {
      title: "List Vael Execution Nodes",
      description:
        "List all registered execution nodes across devices (OS, arch, tags, available agents, online status).",
      inputSchema: {},
    },
    async () => {
      const data = await callHubMcpEndpoint(options, "GET", "/api/mcp/nodes");
      return asTextResult(data);
    },
  );

  // 1b. vael_list_profiles
  server.registerTool(
    "vael_list_profiles",
    {
      title: "List Orchestrator Presets & Ready Models",
      description:
        "Discover the current delegation policy, configured Execution Presets (id, bound agent/model, reasoning options, readOnly, nodeTags, useFor routing hint), and all ready providers/models across online nodes.",
      inputSchema: {},
    },
    async () => {
      const data = await callHubMcpEndpoint(options, "GET", "/api/mcp/profiles");
      return asTextResult(data);
    },
  );

  // 2. vael_search_repos
  server.registerTool(
    "vael_search_repos",
    {
      title: "Search Registered Repositories & Topology",
      description:
        "Search the cross-device repository registry. Returns repo summaries, tech stacks, related repository edges (dependencies, API contracts, historical co-changes), and saved reusable Repo Stacks.",
      inputSchema: {
        query: z.string().optional().describe("Optional keyword, repo slug, or tech stack filter"),
      },
    },
    async ({ query }) => {
      const qs = query ? `?q=${encodeURIComponent(query)}` : "";
      const data = await callHubMcpEndpoint(options, "GET", `/api/mcp/repos${qs}`);
      return asTextResult(data);
    },
  );

  // 2b. vael_record_repo_relation
  server.registerTool(
    "vael_record_repo_relation",
    {
      title: "Record Cross-Repo Relationship & Contract",
      description:
        "Persist a discovered cross-repository dependency, API contract, or shared schema relationship so future tasks automatically know which repos relate and inherit the contract note.",
      inputSchema: {
        sourceRepoRef: z.string().min(1).describe("Source repository slug or ID (e.g. 'web')"),
        targetRepoRef: z.string().min(1).describe("Target repository slug or ID (e.g. 'backend')"),
        relation: z
          .enum(["depends_on", "consumes_api", "shares_contract", "co_changes_with"])
          .default("shares_contract")
          .describe("Semantic relationship between source and target"),
        note: z
          .string()
          .max(600)
          .default("")
          .describe("Concise cross-repo contract or coordination note for future runs"),
      },
    },
    async (args) => {
      const data = await callHubMcpEndpoint(options, "POST", "/api/mcp/repo-relations", args);
      return asTextResult(data);
    },
  );

  // 2c. vael_list_repo_refs
  server.registerTool(
    "vael_list_repo_refs",
    {
      title: "List Repository Branches & Active Task Refs",
      description:
        "Inspect available Git branches (default branch, local HEAD, active Vael task branches, local and remote branches) for a registered repository before calling vael_mount_repo with a specific baseRef.",
      inputSchema: {
        repoRef: z.string().min(1).describe("Repository ID or slug from vael_search_repos"),
        fetchRemote: z
          .boolean()
          .optional()
          .describe("Set true to fetch latest remote refs before listing"),
        nodeId: z.string().optional().describe("Optional target execution node ID"),
      },
    },
    async ({ repoRef, fetchRemote, nodeId }) => {
      const params = new URLSearchParams({ repoRef });
      if (fetchRemote) params.set("fetch", "true");
      if (nodeId) params.set("nodeId", nodeId);
      const data = await callHubMcpEndpoint(
        options,
        "GET",
        `/api/mcp/repos/refs?${params.toString()}`,
      );
      return asTextResult(data);
    },
  );

  // 3. vael_mount_repo
  server.registerTool(
    "vael_mount_repo",
    {
      title: "Mount Repository Worktree",
      description:
        "Dynamically mount a repository worktree into workspace/repos/<slug>. Returns local path, branch, and discovered instruction/skill files.",
      inputSchema: {
        repoRef: z.string().min(1).describe("Repository ID, slug, or git remote URL"),
        nodeId: z.string().optional().describe("Optional target execution node ID"),
        baseRef: z
          .string()
          .optional()
          .describe("Optional git base ref (default: origin/<default>)"),
        mountSlug: z.string().optional().describe("Optional custom folder name under repos/"),
        fetchRemote: z
          .boolean()
          .optional()
          .describe("Whether to fetch origin before creating worktree"),
      },
    },
    async (args) => {
      const data = await callHubMcpEndpoint(options, "POST", "/api/mcp/mount-repo", args);
      return asTextResult(data);
    },
  );

  // 4. vael_spawn_run
  server.registerTool(
    "vael_spawn_run",
    {
      title: "Spawn Child Agent Run",
      description:
        "Delegate a subtask to an isolated child run. Omit profileId/agentId/model to inherit your current model, or target an Execution Preset (profileId) or explicit agent/model/options. Use cwdScope='repos/<slug>' for single-repo native context, readOnly=true for hard read-only exploration/review, and vael_wait_runs to suspend until parallel children finish.",
      inputSchema: {
        prompt: z.string().min(1).describe("Clear task brief for the child run"),
        profileId: z
          .string()
          .optional()
          .describe(
            "Optional Execution Preset ID from vael_list_profiles (resolves agent, model, reasoning options, permissions, and nodeTags)",
          ),
        agentId: z
          .string()
          .optional()
          .describe("Optional explicit ACP agent ID override (e.g. claude-acp, codex-acp, gemini)"),
        model: z.string().optional().describe("Optional explicit model override"),
        nodeId: z
          .string()
          .optional()
          .describe("Optional explicit target node ID override for cross-device execution"),
        alias: z
          .string()
          .optional()
          .describe("Short descriptive handle for this subtask (e.g. 'auth-review', 'ipc-tests')"),
        cwdScope: z
          .string()
          .optional()
          .describe(
            "Working directory scope: '.' (task workspace root) or 'repos/<slug>' (single-repo native context)",
          ),
        readOnly: z
          .boolean()
          .optional()
          .describe(
            "When true, Vael enforces hard read-only permission denial (blocks file edits and mutating commands)",
          ),
        permissionMode: PermissionModeSchema.optional().describe(
          "Optional permission override: ask | auto_edits | full_auto",
        ),
        providerOptions: z
          .record(z.string(), z.string())
          .optional()
          .describe("Optional ACP provider config overrides (e.g. reasoning effort)"),
        reuseSession: z
          .boolean()
          .optional()
          .describe("Reuse existing provider session with delta sync if available (default true)"),
      },
    },
    async (args) => {
      const data = await callHubMcpEndpoint(options, "POST", "/api/mcp/spawn-run", args);
      return asTextResult(data);
    },
  );

  // 4b. vael_wait_runs
  server.registerTool(
    "vael_wait_runs",
    {
      title: "Suspend Until Child Runs Settle",
      description:
        "Register a set of spawned child run IDs and suspend this run cleanly (releasing your process without polling). Once all waited runs finish, Vael automatically resumes your session with their summaries via Delta Sync.",
      inputSchema: {
        runIds: z
          .array(z.string().min(1))
          .min(1)
          .describe("Child run IDs returned by vael_spawn_run"),
        note: z
          .string()
          .optional()
          .describe("Optional reminder note echoed back to you when your session resumes"),
      },
    },
    async (args) => {
      const data = await callHubMcpEndpoint(options, "POST", "/api/mcp/wait-runs", args);
      return asTextResult(data);
    },
  );

  // 5. vael_get_run
  server.registerTool(
    "vael_get_run",
    {
      title: "Get Run Status & Summary",
      description: "Inspect status, output summary, and metadata of a run in this task.",
      inputSchema: {
        runId: z.string().min(1).describe("Run ID returned by vael_spawn_run"),
      },
    },
    async ({ runId }) => {
      const data = await callHubMcpEndpoint(
        options,
        "GET",
        `/api/mcp/runs/${encodeURIComponent(runId)}`,
      );
      return asTextResult(data);
    },
  );

  // 6. vael_get_task_events
  server.registerTool(
    "vael_get_task_events",
    {
      title: "Read Task Event Log Slice",
      description:
        "Query positional slices of the control plane's durable event log for this task (cross-brain context recovery).",
      inputSchema: {
        sinceSeq: z.number().int().min(0).optional().describe("Return events with seq > sinceSeq"),
        limit: z.number().int().min(1).max(500).optional().describe("Max events to return"),
      },
    },
    async ({ sinceSeq, limit }) => {
      const params = new URLSearchParams();
      if (sinceSeq !== undefined) params.set("sinceSeq", String(sinceSeq));
      if (limit !== undefined) params.set("limit", String(limit));
      const qs = params.toString() ? `?${params.toString()}` : "";
      const data = await callHubMcpEndpoint(options, "GET", `/api/mcp/events${qs}`);
      return asTextResult(data);
    },
  );

  // 7. vael_request_decision
  server.registerTool(
    "vael_request_decision",
    {
      title: "Request Human Decision (Async Suspend)",
      description:
        "Submit a structured Decision Card to the human Decision Inbox and suspend this run cleanly. After calling this tool, stop your turn; Vael will automatically resume your session with the user's answer.",
      inputSchema: {
        title: z.string().min(1).describe("Concise decision title"),
        contextMd: z.string().describe("Background, trade-offs, and impact in Markdown"),
        options: z
          .array(DecisionOptionSchema)
          .optional()
          .describe("Structured options to choose from"),
        allowFreeform: z.boolean().optional().describe("Whether freeform text input is allowed"),
      },
    },
    async (args) => {
      const data = await callHubMcpEndpoint(options, "POST", "/api/mcp/request-decision", args);
      return asTextResult(data);
    },
  );

  // 8. vael_publish_artifact
  server.registerTool(
    "vael_publish_artifact",
    {
      title: "Publish Evidence Artifact",
      description:
        "Attach a verifiable artifact (check summary, PR link, diff, log, screenshot, or brief) to this task's evidence slot.",
      inputSchema: {
        kind: ArtifactKindSchema,
        title: z.string().min(1),
        status: ArtifactStatusSchema.optional(),
        pathOrUrl: z.string().optional(),
        metadata: z.record(z.string(), z.unknown()).optional(),
      },
    },
    async (args) => {
      const data = await callHubMcpEndpoint(options, "POST", "/api/mcp/artifacts", args);
      return asTextResult(data);
    },
  );

  // 9. vael_mark_ready
  server.registerTool(
    "vael_mark_ready",
    {
      title: "Mark Task Ready for Human Review",
      description:
        "Submit a concise Decision Brief and move the task to ready_for_review in the human Decision Inbox.",
      inputSchema: {
        reviewSummaryMd: z
          .string()
          .min(1)
          .describe("Decision Brief markdown summarizing changes, trade-offs, and checks"),
      },
    },
    async (args) => {
      const data = await callHubMcpEndpoint(options, "POST", "/api/mcp/mark-ready", args);
      return asTextResult(data);
    },
  );

  // 10. vael_list_tasks
  server.registerTool(
    "vael_list_tasks",
    {
      title: "Search & List Vael Tasks (Read-Only)",
      description:
        "Search or list Vael tasks (active, ready for review, or completed) by keyword, repo slug, or status. Returns lightweight summaries and clickable in-app markdown links. Use vael_read_task_history(taskId=...) to read a task's turns.",
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe("Optional keyword filter across task ID, title, spec, summary, and repo slugs"),
        repo: z.string().optional().describe("Optional mounted repo slug filter (e.g. 'vael')"),
        status: z
          .enum([
            "active",
            "needs_decision",
            "ready_for_review",
            "idle",
            "failed",
            "completed",
            "killed",
          ])
          .optional()
          .describe("Optional task status filter"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Max tasks to return (default: 20)"),
      },
    },
    async ({ query, repo, status, limit }) => {
      const params = new URLSearchParams();
      if (query) params.set("q", query);
      if (repo) params.set("repo", repo);
      if (status) params.set("status", status);
      if (limit !== undefined) params.set("limit", String(limit));
      const qs = params.toString() ? `?${params.toString()}` : "";
      const data = await callHubMcpEndpoint(options, "GET", `/api/mcp/tasks${qs}`);
      return asTextResult(data);
    },
  );

  // 11. vael_read_task_history
  server.registerTool(
    "vael_read_task_history",
    {
      title: "Read Task Turns (Current or Cross-Task Read-Only)",
      description:
        "List turns in the current task or another Vael task (pass optional taskId) when runId is omitted, or recover the full prompt, assistant reply, and optional tool inputs/outputs of a specific runId. Paginate long responses with textOffset=nextTextOffset until null. When referencing another task in your reply, cite it using its returned markdown `link` verbatim.",
      inputSchema: {
        taskId: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Optional Vael taskId (e.g. 'tsk_20261213_gnudpbtl') to inspect another task read-only; omit for the current task",
          ),
        runId: z
          .string()
          .min(1)
          .optional()
          .describe(
            "Specific runId from a Provider Context Handoff or turn index; omit to list turns",
          ),
        field: z
          .enum(["all", "prompt", "assistant", "tools"])
          .optional()
          .describe("Which slice of the run to read (default: 'all')"),
        includeTools: z
          .boolean()
          .optional()
          .describe("When field='all', include full tool call inputs and outputs"),
        textOffset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Character offset for reading the next chunk of a long turn"),
        maxChars: z
          .number()
          .int()
          .min(500)
          .max(24000)
          .optional()
          .describe("Max characters to return per call (default: 8000)"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Max turns to list when runId is omitted (default: 50)"),
      },
    },
    async ({ taskId, runId, field, includeTools, textOffset, maxChars, limit }) => {
      const params = new URLSearchParams();
      if (taskId) params.set("taskId", taskId);
      if (runId) params.set("runId", runId);
      if (field) params.set("field", field);
      if (includeTools) params.set("includeTools", "1");
      if (textOffset !== undefined) params.set("textOffset", String(textOffset));
      if (maxChars !== undefined) params.set("maxChars", String(maxChars));
      if (limit !== undefined) params.set("limit", String(limit));
      const qs = params.toString() ? `?${params.toString()}` : "";
      const data = await callHubMcpEndpoint(options, "GET", `/api/mcp/task/history${qs}`);
      return asTextResult(data);
    },
  );

  return server;
}

export async function runVaelMcpStdio(options: VaelMcpBridgeOptions): Promise<void> {
  const server = createVaelMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
