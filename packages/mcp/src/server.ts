import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ArtifactKindSchema,
  ArtifactStatusSchema,
  DecisionOptionSchema,
  RunRoleSchema,
} from "@vael/shared";
import { z } from "zod";

export interface VaelMcpBridgeOptions {
  hubUrl: string;
  runToken: string;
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

  const res = await fetch(`${base}${endpoint}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  const payload = (await res.json()) as { error?: { code?: string; message?: string } };
  if (!res.ok) {
    throw new Error(
      `[${payload.error?.code ?? `HTTP_${res.status}`}] ${payload.error?.message ?? "Hub request failed"}`,
    );
  }
  return payload;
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

  // 2. vael_search_repos
  server.registerTool(
    "vael_search_repos",
    {
      title: "Search Registered Repositories",
      description:
        "Search the cross-device local & remote repository registry for repo-less planning.",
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
        "Spawn a child agent run inside this task (can use a different ACP agent, model, node, or repo-scoped cwdScope like 'repos/web-app' to inherit that repo's native CLAUDE.md/AGENTS.md & skills).",
      inputSchema: {
        prompt: z.string().min(1).describe("Clear task prompt for the child run"),
        agentId: z
          .string()
          .optional()
          .describe("ACP agent ID (e.g. claude-acp, codex-acp, gemini, mock)"),
        model: z.string().optional().describe("Target model name"),
        nodeId: z
          .string()
          .optional()
          .describe("Optional target node ID for cross-device execution"),
        alias: z
          .string()
          .optional()
          .describe("Logical role handle inside this task (e.g. web-worker, reviewer)"),
        role: RunRoleSchema.optional().describe("Role: worker | reviewer | researcher | lead"),
        cwdScope: z
          .string()
          .optional()
          .describe(
            "Working directory scope: '.' (task workspace root) or 'repos/<slug>' (single-repo native context)",
          ),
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

  return server;
}

export async function runVaelMcpStdio(options: VaelMcpBridgeOptions): Promise<void> {
  const server = createVaelMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
