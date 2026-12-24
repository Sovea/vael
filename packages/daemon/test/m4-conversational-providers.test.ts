import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import type { AgentSetupProgress, AuthSessionState } from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { VaelServer } from "../src/server.js";

describe("Vael M4 Configured Providers Isolation, ACP Options & Conversational Tasks", () => {
  let tmpRoot: string;
  let dataDir: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-m4-"));
    dataDir = path.join(tmpRoot, "vael-data");
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("isolates unconfigured catalog entries from enabled providers and caches probe configOptions", async () => {
    const localNode = new LocalInProcessNode({
      dataDir,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
      enableMockAgent: true,
    });
    const cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    await cp.start();

    try {
      // Fresh node: builtin mock is NOT configured/enabled by default
      const initialAgents = await cp.listAgents();
      const mockInitial = initialAgents.find((a) => a.id === "mock");
      expect(mockInitial?.configured).toBe(false);
      expect(mockInitial?.enabled).toBe(false);

      // Explicitly configure & enable mock with custom models and default ACP options
      cp.configureAgent("mock", {
        enabled: true,
        defaultModel: "claude-opus-4-6",
        customModels: ["my-custom-model"],
        defaultOptions: { mode: "plan", thought_level: "high" },
      });

      const probe = await cp.probeAgent("mock");
      expect(probe.status).toBe("ready");
      expect(probe.configOptions.some((o) => o.id === "mode")).toBe(true);
      expect(probe.configOptions.some((o) => o.id === "thought_level")).toBe(true);

      const configuredAgents = await cp.listAgents();
      const mockConfigured = configuredAgents.find((a) => a.id === "mock");
      expect(mockConfigured?.configured).toBe(true);
      expect(mockConfigured?.enabled).toBe(true);
      expect(mockConfigured?.models).toContain("my-custom-model");
      expect(mockConfigured?.models).toContain("claude-opus-4-6");
      expect(mockConfigured?.defaultOptions).toEqual({ mode: "plan", thought_level: "high" });
      expect(mockConfigured?.configOptions.length).toBeGreaterThanOrEqual(2);
      expect(mockConfigured?.lastProbeStatus).toBe("ready");

      // Unconfiguring removes it cleanly from configured providers
      cp.unconfigureAgent("mock");
      const afterRemove = await cp.listAgents();
      const mockRemoved = afterRemove.find((a) => a.id === "mock");
      expect(mockRemoved?.configured).toBe(false);
      expect(mockRemoved?.enabled).toBe(false);
    } finally {
      cp.stop();
    }
  });

  it("creates conversational tasks from prompt-only input, merges providerOptions, and renames via PATCH", async () => {
    const mockAdapter = new MockProviderAdapter();
    const localNode = new LocalInProcessNode({
      dataDir,
      mockAdapter,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
    });
    const cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    const server = new VaelServer(cp, { host: "127.0.0.1", port: 0, webDistDir: null });
    const bound = await server.start();

    try {
      // Configure provider default options
      cp.configureAgent("mock", {
        enabled: true,
        defaultModel: "gpt-5.3-codex",
        defaultOptions: { mode: "plan", thought_level: "medium" },
      });

      // Create task with prompt-only (no title!) and per-turn option override
      const createRes = await fetch(`${bound.url}/api/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          prompt: "Audit authentication flow across api and web\nInclude token rotation edge cases",
          defaultAgentId: "mock",
          defaultModel: "gpt-5.3-codex",
          providerOptions: { thought_level: "high" },
          autoStart: true,
        }),
      });
      expect(createRes.status).toBe(201);
      const { task } = (await createRes.json()) as {
        task: {
          id: string;
          title: string;
          runs: Array<{ id: string; providerOptions: Record<string, string> }>;
        };
      };

      expect(task.title).toBe("Audit authentication flow across api and web");
      expect(task.runs.length).toBe(1);
      // Merged: mode=plan (provider default) + thought_level=high (per-run override)
      expect(task.runs[0]?.providerOptions).toEqual({ mode: "plan", thought_level: "high" });

      await cp.waitForRun(task.runs[0]?.id ?? "");
      expect(mockAdapter.traces[0]?.providerOptions).toEqual({
        mode: "plan",
        thought_level: "high",
      });

      // Rename task inline via PATCH /api/tasks/:id
      const patchRes = await fetch(`${bound.url}/api/tasks/${encodeURIComponent(task.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Auth Flow & Token Rotation Audit" }),
      });
      expect(patchRes.status).toBe(200);
      const patched = (await patchRes.json()) as { task: { title: string } };
      expect(patched.task.title).toBe("Auth Flow & Token Rotation Audit");

      // Unconfigure via DELETE /api/agents/:id/config
      const delRes = await fetch(`${bound.url}/api/agents/mock/config`, { method: "DELETE" });
      expect(delRes.status).toBe(200);
      const agentsRes = await fetch(`${bound.url}/api/agents`);
      const { agents } = (await agentsRes.json()) as {
        agents: Array<{ id: string; configured: boolean; enabled: boolean }>;
      };
      const mockRow = agents.find((a) => a.id === "mock");
      expect(mockRow?.configured).toBe(false);
      expect(mockRow?.enabled).toBe(false);

      // Guided one-step setup via POST /api/agents/:id/setup auto-enables, probes, and sets defaultModel
      const setupRes = await fetch(`${bound.url}/api/agents/mock/setup`, { method: "POST" });
      expect(setupRes.status).toBe(200);
      const { result } = (await setupRes.json()) as {
        result: {
          probe: { status: string; configOptions: Array<{ id: string }> };
          agent: {
            configured: boolean;
            enabled: boolean;
            defaultModel: string | null;
            permissionMode: string;
          };
        };
      };
      expect(result.probe.status).toBe("ready");
      expect(result.probe.configOptions.length).toBeGreaterThanOrEqual(2);
      expect(result.agent.configured).toBe(true);
      expect(result.agent.enabled).toBe(true);
      expect(result.agent.defaultModel).toBeTruthy();
      expect(result.agent.permissionMode).toBe("auto_edits");

      // Provider permissionMode persists and can be overridden per run
      cp.configureAgent("mock", { permissionMode: "ask" });
      const runWithDefaultPerm = await cp.startRun(task.id, {
        prompt: "Check permission inheritance",
        agentId: "mock",
        model: "default",
        role: "lead",
        cwdScope: ".",
        providerOptions: {},
        reuseSession: true,
      });
      expect(runWithDefaultPerm.permissionMode).toBe("ask");
      await cp.waitForRun(runWithDefaultPerm.id);

      const runWithOverridePerm = await cp.startRun(task.id, {
        prompt: "Override permission for unattended turn",
        agentId: "mock",
        model: "default",
        role: "lead",
        cwdScope: ".",
        permissionMode: "full_auto",
        providerOptions: {},
        reuseSession: true,
      });
      expect(runWithOverridePerm.permissionMode).toBe("full_auto");
      await cp.waitForRun(runWithOverridePerm.id);
    } finally {
      await server.stop();
    }
  });

  it("persists ACP authMethods, runs interactive elicitation auth, and streams setup progress", async () => {
    // Write a tiny deterministic fake ACP adapter script that requires auth via form elicitation
    const stateFile = path.join(tmpRoot, "fake-acp-auth.json");
    const fakeAgentScript = path.join(tmpRoot, "fake-acp-auth.mjs");
    await writeFile(
      fakeAgentScript,
      `#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";

const stateFile = ${JSON.stringify(stateFile)};
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let pendingAuthReqId = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "fake-auth-acp", version: "1.0.0" },
        agentCapabilities: { auth: { logout: {} } },
        authMethods: [
          { id: "oauth-web", name: "Sign in with Browser", description: "OAuth flow" },
          { id: "api-token", name: "API Token", description: "Interactive form token" },
        ],
      },
    });
    return;
  }
  if (msg.method === "session/new") {
    if (!fs.existsSync(stateFile)) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } });
    } else {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "sess_1",
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              currentValue: "fake-pro",
              options: [
                { value: "fake-pro", name: "Fake Pro" },
                { value: "fake-flash", name: "Fake Flash" },
              ],
            },
          ],
        },
      });
    }
    return;
  }
  if (msg.method === "authenticate") {
    pendingAuthReqId = msg.id;
    send({
      jsonrpc: "2.0",
      id: "elc_req_1",
      method: "elicitation/create",
      params: {
        mode: "form",
        message: "Enter your API token to sign in",
        requestedSchema: {
          type: "object",
          required: ["apiKey"],
          properties: {
            apiKey: { type: "string", title: "API Key", format: "password" },
          },
        },
      },
    });
    return;
  }
  if (msg.id === "elc_req_1" && pendingAuthReqId !== null) {
    if (msg.result?.action === "accept" && msg.result?.content?.apiKey === "tok_valid") {
      fs.writeFileSync(stateFile, JSON.stringify({ authed: true }));
      send({ jsonrpc: "2.0", id: pendingAuthReqId, result: {} });
    } else {
      send({ jsonrpc: "2.0", id: pendingAuthReqId, error: { code: -32000, message: "Invalid key" } });
    }
    pendingAuthReqId = null;
    return;
  }
  if (msg.method === "auth/logout") {
    if (fs.existsSync(stateFile)) fs.unlinkSync(stateFile);
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`,
      "utf8",
    );
    await chmod(fakeAgentScript, 0o755);

    // Register custom agent entry
    await mkdir(path.join(dataDir, "agents"), { recursive: true });
    await writeFile(
      path.join(dataDir, "agents", "custom.json"),
      JSON.stringify({
        agents: [
          {
            id: "fake-auth-acp",
            name: "Fake Auth ACP",
            version: "1.0.0",
            description: "Fake ACP agent with interactive elicitation",
            distribution: {
              command: { cmd: process.execPath, args: [fakeAgentScript] },
            },
          },
        ],
      }),
    );

    const localNode = new LocalInProcessNode({
      dataDir,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
      enableMockAgent: true,
    });
    const cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    await cp.start();

    const progressEvents: AgentSetupProgress[] = [];
    const authEvents: AuthSessionState[] = [];
    const unsub = cp.subscribeTransient((msg) => {
      if (msg.method === "vael.agentProgress") {
        progressEvents.push(msg.params as AgentSetupProgress);
      } else if (msg.method === "vael.agentAuth") {
        authEvents.push(msg.params as AuthSessionState);
      }
    });

    try {
      // Initial setup discovers auth_required + persists authMethods + supportsLogout
      const setup = await cp.setupAgent("fake-auth-acp");
      expect(cp.getSettings().defaultLeadAgentId).toBe("");
      expect(setup.probe.status).toBe("auth_required");
      expect(setup.probe.authMethods.map((m) => m.id)).toEqual(["oauth-web", "api-token"]);
      expect(setup.probe.supportsLogout).toBe(true);
      expect(progressEvents.some((p) => p.stage === "probing")).toBe(true);

      const listedBefore = (await cp.listAgents()).find((a) => a.id === "fake-auth-acp");
      expect(listedBefore?.authMethods.length).toBe(2);
      expect(listedBefore?.supportsLogout).toBe(true);

      // Start interactive ACP auth -> wait for elicitation/create prompt
      const session = await cp.startAgentAuth("fake-auth-acp", {
        methodId: "api-token",
        methodName: "API Token",
      });

      const waitUntil = async (pred: () => boolean | Promise<boolean>, timeoutMs = 8_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (await pred()) return;
          await new Promise((r) => setTimeout(r, 40));
        }
        throw new Error("Timed out waiting for auth state");
      };

      await waitUntil(() => cp.getAuthSession(session.sessionId).status === "awaiting_input");

      const awaiting = cp.getAuthSession(session.sessionId);
      expect(awaiting.elicitation?.mode).toBe("form");
      expect(awaiting.elicitation?.fields[0]?.name).toBe("apiKey");
      expect(awaiting.elicitation?.fields[0]?.secret).toBe(true);

      // Submit credentials -> agent authenticates -> control plane auto-reprobes and discovers models!
      await cp.respondAgentAuth(session.sessionId, {
        action: "accept",
        content: { apiKey: "tok_valid" },
      });

      await waitUntil(() => cp.getAuthSession(session.sessionId).status === "completed");
      await waitUntil(async () => {
        const a = (await cp.listAgents()).find((x) => x.id === "fake-auth-acp");
        return a?.lastProbeStatus === "ready";
      });

      const listedAfter = (await cp.listAgents()).find((a) => a.id === "fake-auth-acp");
      expect(listedAfter?.lastProbeStatus).toBe("ready");
      expect(listedAfter?.models).toContain("fake-pro");
      expect(listedAfter?.models).toContain("fake-flash");
      expect(cp.getSettings().defaultLeadAgentId).toBe("fake-auth-acp");
      expect(authEvents.some((e) => e.status === "completed")).toBe(true);

      // Logout flips status back to auth_required
      const afterLogout = await cp.logoutAgent("fake-auth-acp");
      expect(afterLogout.status).toBe("auth_required");
    } finally {
      unsub();
      cp.stop();
    }
  });

  it("relays remote loopback OAuth callbacks safely with strict SSRF validation", async () => {
    await mkdir(dataDir, { recursive: true });
    const stateFile = path.join(dataDir, "fake-oauth-state.json");
    const fakeOAuthAgentScript = path.join(dataDir, "fake-oauth-acp.mjs");

    await writeFile(
      fakeOAuthAgentScript,
      `#!/usr/bin/env node
import fs from "node:fs";
import http from "node:http";
import readline from "node:readline";

const stateFile = ${JSON.stringify(stateFile)};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "Fake OAuth ACP", version: "1.0.0" },
        authMethods: [
          { id: "oauth-web", name: "Log in with OAuth", description: "Browser PKCE loopback sign-in" },
        ],
      },
    });
    return;
  }
  if (msg.method === "session/new") {
    if (!fs.existsSync(stateFile)) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } });
    } else {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          sessionId: "sess_oauth",
          configOptions: [
            {
              id: "model",
              name: "Model",
              category: "model",
              currentValue: "oauth-pro",
              options: [{ value: "oauth-pro", name: "OAuth Pro" }],
            },
          ],
        },
      });
    }
    return;
  }
  if (msg.method === "authenticate") {
    const server = http.createServer((req, res) => {
      const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
      if (parsed.pathname === "/oauth/callback" && parsed.searchParams.get("code") === "pkce_code_999" && parsed.searchParams.get("state") === "st_abc") {
        fs.writeFileSync(stateFile, JSON.stringify({ authed: true, code: "pkce_code_999" }));
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html><body><h1>Signed in!</h1></body></html>");
        server.close(() => {
          send({ jsonrpc: "2.0", id: msg.id, result: {} });
        });
      } else {
        res.writeHead(400, { "content-type": "text/plain" });
        res.end("Invalid OAuth callback parameters");
      }
    });
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      const redirectUri = encodeURIComponent(\`http://127.0.0.1:\${port}/oauth/callback\`);
      process.stderr.write(\`Open this URL to sign in: https://idp.example.test/oauth/authorize?response_type=code&redirect_uri=\${redirectUri}&state=st_abc\\n\`);
    });
  }
});
`,
      "utf8",
    );
    await chmod(fakeOAuthAgentScript, 0o755);

    await mkdir(path.join(dataDir, "agents"), { recursive: true });
    await writeFile(
      path.join(dataDir, "agents", "custom.json"),
      JSON.stringify({
        agents: [
          {
            id: "fake-oauth-acp",
            name: "Fake OAuth ACP",
            version: "1.0.0",
            description: "Fake ACP agent with RFC 8252 loopback OAuth",
            distribution: {
              command: { cmd: process.execPath, args: [fakeOAuthAgentScript] },
            },
          },
        ],
      }),
    );

    const localNode = new LocalInProcessNode({
      dataDir,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
      enableMockAgent: true,
    });
    const cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    await cp.start();
    const server = new VaelServer(cp, { host: "127.0.0.1", port: 0, webDistDir: null });
    const listening = await server.start();

    try {
      const setup = await cp.setupAgent("fake-oauth-acp");
      expect(setup.probe.status).toBe("auth_required");

      const session = await cp.startAgentAuth("fake-oauth-acp", {
        methodId: "oauth-web",
        methodName: "Log in with OAuth",
      });

      const waitUntil = async (pred: () => boolean | Promise<boolean>, timeoutMs = 8_000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (await pred()) return;
          await new Promise((r) => setTimeout(r, 40));
        }
        throw new Error("Timed out waiting for loopback OAuth state");
      };

      await waitUntil(() => Boolean(cp.getAuthSession(session.sessionId).loopbackTarget));
      const awaiting = cp.getAuthSession(session.sessionId);
      expect(awaiting.status).toBe("awaiting_input");
      expect(awaiting.loopbackTarget?.host).toBe("127.0.0.1");
      expect(awaiting.loopbackTarget?.pathname).toBe("/oauth/callback");
      const port = awaiting.loopbackTarget?.port ?? 0;
      expect(port).toBeGreaterThan(0);

      // SSRF guard: reject non-loopback host, wrong port, and wrong pathname
      const badHostRes = await fetch(
        `${listening.url}/api/agents/auth/${session.sessionId}/relay-callback`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            callbackUrl: `http://169.254.169.254:${port}/oauth/callback?code=pkce_code_999`,
          }),
        },
      );
      expect(badHostRes.status).toBe(400);

      const badPortRes = await fetch(
        `${listening.url}/api/agents/auth/${session.sessionId}/relay-callback`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            callbackUrl: `http://127.0.0.1:${port === 65535 ? port - 1 : port + 1}/oauth/callback?code=pkce_code_999`,
          }),
        },
      );
      expect(badPortRes.status).toBe(400);

      const badPathRes = await fetch(
        `${listening.url}/api/agents/auth/${session.sessionId}/relay-callback`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            callbackUrl: `http://127.0.0.1:${port}/wrong-path?code=pkce_code_999`,
          }),
        },
      );
      expect(badPathRes.status).toBe(400);

      // Valid callback URL (using localhost alias) relays cleanly and completes authentication
      const okRes = await fetch(
        `${listening.url}/api/agents/auth/${session.sessionId}/relay-callback`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            callbackUrl: `http://localhost:${port}/oauth/callback?code=pkce_code_999&state=st_abc`,
          }),
        },
      );
      expect(okRes.status).toBe(200);
      const okJson = (await okRes.json()) as { result: { relayed: boolean; status: number } };
      expect(okJson.result.relayed).toBe(true);
      expect(okJson.result.status).toBe(200);

      await waitUntil(() => cp.getAuthSession(session.sessionId).status === "completed");
      await waitUntil(async () => {
        const a = (await cp.listAgents()).find((x) => x.id === "fake-oauth-acp");
        return a?.lastProbeStatus === "ready";
      });

      const listedAfter = (await cp.listAgents()).find((a) => a.id === "fake-oauth-acp");
      expect(listedAfter?.lastProbeStatus).toBe("ready");
      expect(listedAfter?.models).toContain("oauth-pro");
    } finally {
      await server.stop();
      cp.stop();
    }
  });

  it("reconciles deprecated ACP options on startRun while refusing to silently downgrade explicit restrictive modes", async () => {
    const mockAdapter = new MockProviderAdapter();
    const localNode = new LocalInProcessNode({
      dataDir,
      mockAdapter,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
    });
    const cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    await cp.start();

    try {
      cp.configureAgent("mock", {
        enabled: true,
        defaultModel: "gpt-5.3-codex",
        defaultOptions: { mode: "default", thought_level: "high", stale_key: "legacy" },
      });

      // Probe discovers mock's real configOptions (`mode` allows default/plan, `thought_level` allows low/medium/high)
      await cp.probeAgent("mock");

      // Stale default key is pruned from catalog read & persisted defaults
      const listed = (await cp.listAgents()).find((a) => a.id === "mock");
      expect(listed?.defaultOptions).toEqual({ mode: "default", thought_level: "high" });

      // Stale permissive mode ("yolo") from an old client falls back cleanly to agent's valid default ("default")
      const task = await cp.createTask({
        prompt: "Check option reconciliation",
        defaultAgentId: "mock",
        defaultModel: "gpt-5.3-codex",
        providerOptions: { mode: "yolo", thought_level: "medium", "fast-mode": "fast" },
        autoStart: true,
      });
      const firstRunId = task.runs[0]?.id ?? "";
      await cp.waitForRun(firstRunId);
      expect(task.runs[0]?.providerOptions).toEqual({ mode: "default", thought_level: "medium" });
      expect(mockAdapter.traces[0]?.providerOptions).toEqual({
        mode: "default",
        thought_level: "medium",
      });

      // Explicit deprecated restrictive mode ("read-only") is rejected rather than silently escalated to "default"
      await expect(
        cp.startRun(task.id, {
          prompt: "Do not modify files",
          agentId: "mock",
          model: "gpt-5.3-codex",
          providerOptions: { mode: "read-only" },
        }),
      ).rejects.toThrow(/mode.*read-only.*restrictive mode cannot be silently downgraded/i);
    } finally {
      cp.stop();
    }
  });
});
