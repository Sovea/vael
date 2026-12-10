import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execGit, LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { VaelServer } from "../src/server.js";

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function initTempGitRepo(dir: string, files: Record<string, string>): Promise<void> {
  await mkdir(dir, { recursive: true });
  await execGit(["init", "-b", "main"], dir);
  await execGit(["config", "user.email", "test@vael.dev"], dir);
  await execGit(["config", "user.name", "Vael Test"], dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }
  await execGit(["add", "."], dir);
  await execGit(["commit", "-m", "initial commit"], dir);
}

async function callMcp(
  hubUrl: string,
  token: string,
  method: "GET" | "POST",
  endpoint: string,
  body?: unknown,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await fetch(`${hubUrl}${endpoint}`, {
    method,
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = (await res.json()) as Record<string, unknown>;
  return { status: res.status, data };
}

describe("Vael M1 Orchestration, Multi-Repo Skills & Dual-Layer Delta Sync", () => {
  let tmpRoot: string;
  let dataDir: string;
  let reposRoot: string;
  let mockAdapter: MockProviderAdapter;
  let cp: VaelControlPlane;
  let server: VaelServer;
  let hubUrl: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-m1-"));
    dataDir = path.join(tmpRoot, "vael-data");
    reposRoot = path.join(tmpRoot, "dev");
    await mkdir(reposRoot, { recursive: true });

    mockAdapter = new MockProviderAdapter();
    const localNode = new LocalInProcessNode({
      dataDir,
      mockAdapter,
      // Point to an offline stub URL so tests never depend on external network
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
    });

    cp = new VaelControlPlane({
      dataDir,
      localNode,
      outboxPollIntervalMs: 60_000,
    });
    server = new VaelServer(cp, { host: "127.0.0.1", port: 0 });
    const bound = await server.start();
    hubUrl = bound.url;
  });

  afterEach(async () => {
    await server.stop();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("discovers per-repo instructions & skills and projects collision-free namespaced symlinks", async () => {
    const webDir = path.join(reposRoot, "web-app");
    const sdkDir = path.join(reposRoot, "shared-sdk");

    await initTempGitRepo(webDir, {
      "CLAUDE.md": "# Web App Rules\nUse React 19 + Base UI\n",
      ".claude/skills/deploy/SKILL.md":
        "---\ndescription: Deploy web frontend\n---\n# Deploy Web\n",
      "package.json": JSON.stringify({ name: "web-app" }),
    });
    await initTempGitRepo(sdkDir, {
      "AGENTS.md": "# Shared SDK Rules\nKeep zero runtime deps\n",
      ".agents/skills/deploy/SKILL.md":
        "---\ndescription: Publish SDK package\n---\n# Deploy SDK\n",
      "go.mod": "module example.com/sdk\n",
    });

    await cp.registerLocalOrRemoteRepo({ localPath: webDir });
    await cp.registerLocalOrRemoteRepo({ localPath: sdkDir });
    const task = await cp.createTask({ title: "Cross-repo feature", specMd: "Update web + sdk" });

    const webRes = await cp.mountTaskRepoDetailed(task.id, {
      repoRef: "web-app",
      fetchRemote: false,
    });
    const sdkRes = await cp.mountTaskRepoDetailed(task.id, {
      repoRef: "shared-sdk",
      fetchRemote: false,
    });

    expect(webRes.discoveredInstructions).toEqual(["repos/web-app/CLAUDE.md"]);
    expect(webRes.discoveredSkills.map((s) => s.namespacedName)).toEqual(["web-app--deploy"]);
    expect(sdkRes.discoveredInstructions).toEqual(["repos/shared-sdk/AGENTS.md"]);
    expect(sdkRes.discoveredSkills.map((s) => s.namespacedName)).toEqual(["shared-sdk--deploy"]);

    const workspaceDir = path.join(dataDir, "tasks", task.id, "workspace");
    // Both identically named `deploy` skills coexist cleanly under namespaced symlinks
    expect(
      await exists(path.join(workspaceDir, ".agents", "skills", "web-app--deploy", "SKILL.md")),
    ).toBe(true);
    expect(
      await exists(path.join(workspaceDir, ".agents", "skills", "shared-sdk--deploy", "SKILL.md")),
    ).toBe(true);
    expect(
      await exists(path.join(workspaceDir, ".claude", "skills", "web-app--deploy", "SKILL.md")),
    ).toBe(true);

    // Root AGENTS.md & CLAUDE.md index both mounted repos and guide worker cwdScope delegation
    const rootAgentsMd = await readFile(path.join(workspaceDir, "AGENTS.md"), "utf8");
    expect(rootAgentsMd).toContain("repos/web-app/CLAUDE.md");
    expect(rootAgentsMd).toContain("repos/shared-sdk/AGENTS.md");
    expect(rootAgentsMd).toContain("web-app--deploy");
    expect(rootAgentsMd).toContain("shared-sdk--deploy");
    expect(rootAgentsMd).toContain('cwdScope: "repos/<slug>"');
  });

  it("runs full repo-less autonomous loop: MCP search -> mount -> suspend decision -> human resume -> repo-scoped worker -> ready_for_review", async () => {
    const webDir = path.join(reposRoot, "web-app");
    await initTempGitRepo(webDir, {
      "CLAUDE.md": "# Web Rules\n",
      "package.json": JSON.stringify({ name: "web-app", description: "Main web app" }),
    });
    await cp.registerLocalOrRemoteRepo({ localPath: webDir });

    let capturedWorkerCwd = "";
    let spawnedWorkerRunId = "";
    let leadTurnCount = 0;

    mockAdapter.setHandler(async (ctx) => {
      const token = ctx.request.env.VAEL_RUN_TOKEN ?? "";
      const hub = ctx.request.env.VAEL_HUB_URL ?? hubUrl;

      if (ctx.request.alias === "lead") {
        leadTurnCount += 1;
        if (leadTurnCount === 1) {
          // 1. Repo-less search via MCP endpoint
          const search = await callMcp(hub, token, "GET", "/api/mcp/repos?q=web");
          expect(search.status).toBe(200);
          const foundRepos = search.data.repos as Array<{ slug: string }>;
          expect(foundRepos.some((r) => r.slug === "web-app")).toBe(true);

          // 2. Dynamic mount via MCP endpoint
          const mounted = await callMcp(hub, token, "POST", "/api/mcp/mount-repo", {
            repoRef: "web-app",
          });
          expect(mounted.status).toBe(200);
          expect(mounted.data.discoveredInstructions).toEqual(["repos/web-app/CLAUDE.md"]);

          // 3. Submit decision card & cleanly end turn (async suspend)
          const dec = await callMcp(hub, token, "POST", "/api/mcp/request-decision", {
            title: "Choose auth storage strategy",
            contextMd: "Should tokens live in HttpOnly cookie or memory?",
            options: [
              { id: "cookie", label: "HttpOnly Cookie", recommended: true },
              { id: "memory", label: "In-Memory + Refresh" },
            ],
          });
          expect(dec.status).toBe(201);
          expect(dec.data.status).toBe("pending");

          await ctx.onEvent({
            kind: "finished",
            stopReason: "waiting_decision",
            summary: "Awaiting human decision on auth storage",
          });
          return;
        }

        // Turn 2: automatically resumed after human answered decision!
        expect(ctx.request.resumeProviderSessionId).not.toBeNull();
        expect(ctx.request.prompt).toContain("Selected option: cookie");

        // Spawn repo-scoped worker on a different model/agent with cwdScope = "repos/web-app"
        const spawn = await callMcp(hub, token, "POST", "/api/mcp/spawn-run", {
          alias: "web-worker",
          role: "worker",
          agentId: "mock:codex",
          model: "gpt-5.3-codex",
          cwdScope: "repos/web-app",
          prompt: "Implement HttpOnly cookie auth inside web-app",
        });
        expect(spawn.status).toBe(201);
        const childRun = spawn.data.run as { id: string };
        spawnedWorkerRunId = childRun.id;
        await cp.waitForRun(spawnedWorkerRunId);

        // Publish check artifact & mark ready for review
        const art = await callMcp(hub, token, "POST", "/api/mcp/artifacts", {
          kind: "check",
          title: "pnpm test",
          status: "pass",
          metadata: { passed: 12 },
        });
        expect(art.status).toBe(201);

        const ready = await callMcp(hub, token, "POST", "/api/mcp/mark-ready", {
          reviewSummaryMd: "## Decision Brief\nImplemented HttpOnly cookie auth in `web-app`.",
        });
        expect(ready.status).toBe(200);

        await ctx.onEvent({
          kind: "finished",
          stopReason: "end_turn",
          summary: "Completed implementation and submitted Decision Brief",
        });
        return;
      }

      if (ctx.request.alias === "web-worker") {
        capturedWorkerCwd = ctx.resolvedCwd;
        await ctx.onEvent({
          kind: "delta",
          channel: "assistant",
          text: "Implemented cookie auth in web-app worktree",
        });
        await ctx.onEvent({
          kind: "finished",
          stopReason: "end_turn",
          summary: "Implemented cookie auth in web-app worktree",
        });
      }
    });

    // Launch repo-less task with autoStart
    const created = await cp.createTask({
      title: "Add cross-device refresh token auth",
      specMd: "Find the web repo and implement refresh token auth",
      defaultAgentId: "mock:claude",
      defaultModel: "claude-opus-4-6",
      autoStart: true,
    });
    const firstLeadRun = created.runs[0];
    expect(firstLeadRun).toBeDefined();
    await cp.waitForRun(firstLeadRun?.id ?? "");

    // Verify task is suspended in Attention Inbox (needs_decision)
    const inboxPending = cp.getInbox();
    expect(inboxPending.needsDecision).toHaveLength(1);
    const pendingDecision = inboxPending.needsDecision[0]?.decisions[0];
    expect(pendingDecision?.status).toBe("pending");
    expect(cp.getRun(firstLeadRun?.id ?? "").status).toBe("waiting_decision");

    // Human answers decision -> automatically resumes Lead session!
    const responded = await cp.respondDecision(pendingDecision?.id ?? "", {
      selectedOption: "cookie",
      answerText: "Use SameSite=Lax",
    });
    expect(responded.decision.status).toBe("answered");
    expect(responded.resumedRun).not.toBeNull();
    await cp.waitForRun(responded.resumedRun?.id ?? "");

    // Verify repo-scoped worker ran directly inside workspace/repos/web-app!
    expect(capturedWorkerCwd).toBe(
      path.join(dataDir, "tasks", created.id, "workspace", "repos", "web-app"),
    );

    // Verify task landed in ready_for_review with Decision Brief & check artifact
    const finalTask = cp.getTask(created.id);
    expect(finalTask.status).toBe("ready_for_review");
    expect(finalTask.reviewSummaryMd).toContain("HttpOnly cookie auth");
    expect(finalTask.artifacts.some((a) => a.kind === "check" && a.status === "pass")).toBe(true);
    expect(finalTask.artifacts.some((a) => a.kind === "brief")).toBe(true);
    expect(cp.getInbox().readyForReview.map((t) => t.id)).toContain(created.id);
  });

  it("preserves provider session and injects only cross-model delta events when switching models back and forth", async () => {
    const task = await cp.createTask({ title: "Multi-model handoff", specMd: "" });

    // Turn 1: Claude Lead runs
    const run1 = await cp.startRun(task.id, {
      alias: "lead",
      role: "lead",
      agentId: "mock:claude",
      model: "claude-opus-4-6",
      cwdScope: ".",
      prompt: "Plan architecture",
      reuseSession: true,
    });
    await cp.waitForRun(run1.id);

    // Turn 2: Switch to Codex Worker for implementation
    const run2 = await cp.startRun(task.id, {
      alias: "codex-worker",
      role: "worker",
      agentId: "mock:codex",
      model: "gpt-5.3-codex",
      cwdScope: ".",
      prompt: "Implement feature",
      reuseSession: true,
    });
    await cp.waitForRun(run2.id);

    // Turn 3: Switch BACK to Claude Lead -> should reuse Turn 1 session + receive ONLY Codex delta!
    const run3 = await cp.startRun(task.id, {
      alias: "lead",
      role: "lead",
      agentId: "mock:claude",
      model: "claude-opus-4-6",
      cwdScope: ".",
      prompt: "Review Codex work and finalize",
      reuseSession: true,
    });
    await cp.waitForRun(run3.id);

    expect(mockAdapter.traces).toHaveLength(3);
    const trace1 = mockAdapter.traces[0];
    const trace3 = mockAdapter.traces[2];
    expect(trace1?.resumed).toBe(false);
    expect(trace3?.resumed).toBe(true);
    // Exact same underlying providerSessionId preserved (keeps prompt cache!)
    expect(trace3?.providerSessionId).toBe(trace1?.providerSessionId);
    // Delta context contains Turn 2's Codex run completion, NOT Turn 1
    expect(trace3?.deltaContextMd).toContain("codex-worker");
    expect(trace3?.deltaContextMd).toContain("mock:codex");
    expect(trace3?.deltaContextMd).not.toContain("Plan architecture");
  });

  it("enforces run-scoped MCP token isolation and rejects unauthorized or expired tokens", async () => {
    const t1 = await cp.createTask({ title: "Task 1", specMd: "" });
    const t2 = await cp.createTask({ title: "Task 2", specMd: "" });

    const r2 = await cp.startRun(t2.id, {
      alias: "lead",
      role: "lead",
      agentId: "mock",
      model: "default",
      cwdScope: ".",
      prompt: "Task 2 run",
      reuseSession: false,
    });
    await cp.waitForRun(r2.id);

    let capturedToken = "";
    mockAdapter.setHandler(async (ctx) => {
      capturedToken = ctx.request.env.VAEL_RUN_TOKEN ?? "";
      // Attempt to read a run belonging to Task 2 from Task 1's token -> MUST fail 401
      const crossTask = await callMcp(hubUrl, capturedToken, "GET", `/api/mcp/runs/${r2.id}`);
      expect(crossTask.status).toBe(401);

      await ctx.onEvent({ kind: "finished", stopReason: "end_turn" });
    });

    const r1 = await cp.startRun(t1.id, {
      alias: "lead",
      role: "lead",
      agentId: "mock",
      model: "default",
      cwdScope: ".",
      prompt: "Task 1 run",
      reuseSession: false,
    });
    await cp.waitForRun(r1.id);

    // After run completes, ephemeral token is revoked immediately
    const afterDone = await callMcp(hubUrl, capturedToken, "GET", "/api/mcp/nodes");
    expect(afterDone.status).toBe(401);
  });

  it("loads custom ACP agent definitions alongside builtin mock in agent catalog", async () => {
    const agentsDir = path.join(dataDir, "agents");
    await mkdir(agentsDir, { recursive: true });
    await writeFile(
      path.join(agentsDir, "custom.json"),
      JSON.stringify({
        agents: [
          {
            id: "my-local-claude",
            name: "Local Claude ACP",
            version: "1.0.0",
            description: "Custom local wrapper",
            distribution: {
              command: { cmd: "/usr/local/bin/claude-agent-acp", args: [] },
            },
          },
        ],
      }),
      "utf8",
    );

    const catalog = await cp.listAgents();
    expect(catalog.some((a) => a.id === "mock" && a.source === "builtin")).toBe(true);
    expect(catalog.some((a) => a.id === "my-local-claude" && a.source === "custom")).toBe(true);
  });
});
