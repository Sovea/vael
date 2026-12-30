import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  NodeExecuteRunRequest,
  NormalizedRunEvent,
  PendingElicitationRequest,
  PendingPermissionRequest,
} from "@vael/shared";
import { afterEach, describe, expect, it } from "vitest";
import { AcpRegistryManager } from "../src/providers/acp/registry.js";
import { AcpAgentAdapter, extractRunElicitationFields } from "../src/providers/acp/runner.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function waitUntil(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function makeRunRequest(overrides: Partial<NodeExecuteRunRequest> = {}): NodeExecuteRunRequest {
  return {
    taskId: "tsk_elicit_1",
    runId: "run_elicit_1",
    dispatchId: "dsp_1",
    alias: "lead",
    role: "lead",
    agentId: "fake-elicit-acp",
    model: "default",
    cwdScope: ".",
    prompt: "form-question",
    deltaContextMd: null,
    providerOptions: {},
    readOnly: false,
    permissionMode: "full_auto",
    mcpServers: [],
    env: {},
    ...overrides,
  };
}

describe("ACP run elicitation & interactive question handling", () => {
  it("parses full ACP/MCP requestedSchema property variants", () => {
    const fields = extractRunElicitationFields({
      type: "object",
      title: "Project setup",
      required: ["framework", "features", "port"],
      properties: {
        framework: {
          type: "string",
          title: "Target framework",
          description: "Choose the primary runtime",
          oneOf: [
            { const: "vite", title: "Vite", description: "Fast ESM bundler" },
            { const: "next", title: "Next.js", description: "Full-stack React" },
          ],
          default: "vite",
        },
        features: {
          type: "array",
          title: "Optional modules",
          minItems: 1,
          maxItems: 2,
          items: {
            anyOf: [
              { const: "auth", title: "Authentication", description: "OAuth + sessions" },
              { const: "i18n", title: "Localization" },
              { const: "pwa", title: "PWA Offline" },
            ],
          },
          default: ["auth"],
        },
        tags: {
          type: "array",
          title: "Plain tags",
          items: { type: "string", enum: ["fast", "strict"] },
        },
        env: {
          type: "string",
          enum: ["dev", "prod"],
        },
        port: {
          type: "integer",
          title: "Port",
          minimum: 1024,
          maximum: 65535,
          default: 3000,
        },
        telemetry: {
          type: "boolean",
          title: "Enable telemetry",
          default: false,
        },
        notes: {
          type: "string",
          title: "Other details",
          minLength: 2,
          maxLength: 200,
          format: "email",
        },
      },
    });

    expect(fields).toHaveLength(7);
    expect(fields[0]).toMatchObject({
      name: "framework",
      title: "Target framework",
      description: "Choose the primary runtime",
      type: "enum",
      required: true,
      defaultValue: "vite",
      options: [
        { value: "vite", label: "Vite", description: "Fast ESM bundler" },
        { value: "next", label: "Next.js", description: "Full-stack React" },
      ],
    });
    expect(fields[1]).toMatchObject({
      name: "features",
      type: "multiselect",
      required: true,
      minItems: 1,
      maxItems: 2,
      defaultValue: ["auth"],
      options: [
        { value: "auth", label: "Authentication", description: "OAuth + sessions" },
        { value: "i18n", label: "Localization" },
        { value: "pwa", label: "PWA Offline" },
      ],
    });
    expect(fields[2]).toMatchObject({
      name: "tags",
      type: "multiselect",
      options: [
        { value: "fast", label: "fast" },
        { value: "strict", label: "strict" },
      ],
    });
    expect(fields[3]).toMatchObject({
      name: "env",
      type: "enum",
      options: [
        { value: "dev", label: "dev" },
        { value: "prod", label: "prod" },
      ],
    });
    expect(fields[4]).toMatchObject({
      name: "port",
      type: "integer",
      required: true,
      minimum: 1024,
      maximum: 65535,
      defaultValue: 3000,
    });
    expect(fields[5]).toMatchObject({
      name: "telemetry",
      type: "boolean",
      defaultValue: false,
    });
    expect(fields[6]).toMatchObject({
      name: "notes",
      type: "string",
      format: "email",
      minLength: 2,
      maxLength: 200,
    });
  });

  it("advertises elicitation capability, handles form/url elicitations across warm turns, cancels cleanly, and guards ask_question permissions", async () => {
    const dataDir = await makeTempDir("vael-acp-elicit-");
    const workDir = path.join(dataDir, "work");
    await mkdir(workDir, { recursive: true });
    await mkdir(path.join(dataDir, "agents"), { recursive: true });

    const fakeAgentScript = path.join(dataDir, "fake-elicit-acp.mjs");
    await writeFile(
      fakeAgentScript,
      `#!/usr/bin/env node
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let initCaps = null;
let sessionId = "sess_elicit_1";
let activePromptId = null;
let activeMode = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.method === "initialize") {
    initCaps = msg.params?.clientCapabilities ?? null;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "fake-elicit-acp", version: "1.0.0" },
        agentCapabilities: { loadSession: true },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId } });
    return;
  }

  if (msg.method === "session/cancel") {
    if (activePromptId !== null) {
      send({ jsonrpc: "2.0", id: activePromptId, result: { stopReason: "cancelled" } });
      activePromptId = null;
    }
    return;
  }

  if (msg.method === "session/prompt") {
    activePromptId = msg.id;
    const text = msg.params?.prompt?.[0]?.text ?? "";

    if (!initCaps?.elicitation?.form || !initCaps?.elicitation?.url) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "MISSING_ELICITATION_CAPABILITY" },
          },
        },
      });
      send({ jsonrpc: "2.0", id: activePromptId, result: { stopReason: "end_turn" } });
      activePromptId = null;
      return;
    }

    if (text.includes("form-question")) {
      activeMode = "form";
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc_ask_1",
            title: "ask_question",
            kind: "other",
            rawInput: { question: "Pick a deployment target" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        id: "elc_req_1",
        method: "elicitation/create",
        params: {
          sessionId,
          toolCallId: "tc_ask_1",
          mode: "form",
          message: "Which deployment strategy do you prefer?",
          requestedSchema: {
            type: "object",
            title: "Deployment strategy",
            required: ["target", "checks"],
            properties: {
              target: {
                type: "string",
                title: "Target",
                oneOf: [
                  { const: "canary", title: "Canary rollout", description: "10% traffic first" },
                  { const: "blue_green", title: "Blue/Green", description: "Instant swap" },
                ],
              },
              checks: {
                type: "array",
                title: "Pre-flight checks",
                items: {
                  anyOf: [
                    { const: "unit", title: "Unit tests" },
                    { const: "e2e", title: "E2E smoke" },
                  ],
                },
              },
            },
          },
        },
      });
      return;
    }

    if (text.includes("url-complete")) {
      activeMode = "url";
      send({
        jsonrpc: "2.0",
        id: "elc_req_url",
        method: "elicitation/create",
        params: {
          sessionId,
          mode: "url",
          elicitationId: "elc_oauth_1",
          message: "Authorize external deployment provider",
          url: "https://example.invalid/oauth/authorize",
        },
      });
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          method: "elicitation/complete",
          params: { elicitationId: "elc_oauth_1" },
        });
      }, 60);
      return;
    }

    if (text.includes("cancel-while-waiting")) {
      activeMode = "cancel";
      send({
        jsonrpc: "2.0",
        id: "elc_req_cancel",
        method: "elicitation/create",
        params: {
          sessionId,
          mode: "form",
          message: "Will be cancelled",
          requestedSchema: {
            type: "object",
            properties: { answer: { type: "string", title: "Answer" } },
          },
        },
      });
      return;
    }

    if (text.includes("fallback-permission-question")) {
      activeMode = "perm";
      send({
        jsonrpc: "2.0",
        id: "perm_ask_1",
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: {
            toolCallId: "tc_perm_ask",
            title: "ask_question",
            kind: "other",
            rawInput: { questions: [{ question: "Proceed with option A or B?" }] },
          },
          options: [
            { optionId: "opt_a", name: "Option A", kind: "allow_once" },
            { optionId: "opt_b", name: "Option B", kind: "allow_once" },
          ],
        },
      });
      return;
    }
  }

  if (msg.id === "elc_req_1" && activePromptId !== null) {
    const content = msg.result?.content ?? {};
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_ask_1",
          status: "completed",
          rawOutput: content,
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: "ANSWERS:" + JSON.stringify(content),
          },
        },
      },
    });
    send({ jsonrpc: "2.0", id: activePromptId, result: { stopReason: "end_turn" } });
    activePromptId = null;
    return;
  }

  if (msg.id === "elc_req_url" && activePromptId !== null) {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "URL_ACTION:" + (msg.result?.action ?? "none") },
        },
      },
    });
    send({ jsonrpc: "2.0", id: activePromptId, result: { stopReason: "end_turn" } });
    activePromptId = null;
    return;
  }

  if (msg.id === "perm_ask_1" && activePromptId !== null) {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: "PICKED:" + (msg.result?.outcome?.optionId ?? "none"),
          },
        },
      },
    });
    send({ jsonrpc: "2.0", id: activePromptId, result: { stopReason: "end_turn" } });
    activePromptId = null;
  }
});
`,
      "utf8",
    );
    await chmod(fakeAgentScript, 0o755);

    await writeFile(
      path.join(dataDir, "agents", "custom.json"),
      JSON.stringify({
        agents: [
          {
            id: "fake-elicit-acp",
            name: "Fake Elicitation ACP",
            version: "1.0.0",
            distribution: {
              command: { cmd: process.execPath, args: [fakeAgentScript] },
            },
          },
        ],
      }),
    );

    const registry = new AcpRegistryManager(dataDir, "http://127.0.0.1:1/unreachable.json");
    const adapter = new AcpAgentAdapter(registry, {
      interactiveIdleTtlMs: 30_000,
      interactivePoolMaxSize: 2,
    });

    try {
      // 1) Form elicitation on cold session
      const events1: NormalizedRunEvent[] = [];
      const elicitations1: PendingElicitationRequest[] = [];
      const run1Promise = adapter.execute({
        nodeId: "node_local",
        request: makeRunRequest({ runId: "run_1", prompt: "form-question" }),
        resolvedCwd: workDir,
        onEvent: (ev) => {
          events1.push(ev);
        },
        onElicitationRequest: (req) => {
          elicitations1.push(req);
        },
      });

      await waitUntil(() => elicitations1.length === 1);
      const req1 = elicitations1[0];
      expect(req1?.mode).toBe("form");
      expect(req1?.title).toBe("Deployment strategy");
      expect(req1?.toolCallId).toBe("tc_ask_1");
      expect(req1?.fields).toHaveLength(2);
      expect(req1?.fields[0]?.type).toBe("enum");
      expect(req1?.fields[1]?.type).toBe("multiselect");

      await adapter.respondElicitation("run_1", req1?.requestId as string, {
        action: "accept",
        content: { target: "canary", checks: ["unit", "e2e"] },
      });
      await run1Promise;

      const text1 = events1
        .filter((e): e is Extract<NormalizedRunEvent, { kind: "delta" }> => e.kind === "delta")
        .map((e) => e.text)
        .join("");
      expect(text1).toBe('ANSWERS:{"target":"canary","checks":["unit","e2e"]}');
      expect(adapter.getInteractivePoolSize()).toBe(1);

      // 2) Warm session reuse + URL mode auto-resolved via elicitation/complete notification
      const events2: NormalizedRunEvent[] = [];
      const elicitations2: PendingElicitationRequest[] = [];
      await adapter.execute({
        nodeId: "node_local",
        request: makeRunRequest({
          runId: "run_2",
          prompt: "url-complete",
          resumeProviderSessionId: "sess_elicit_1",
        }),
        resolvedCwd: workDir,
        onEvent: (ev) => {
          events2.push(ev);
        },
        onElicitationRequest: (req) => {
          elicitations2.push(req);
        },
      });
      expect(elicitations2).toHaveLength(1);
      expect(elicitations2[0]?.mode).toBe("url");
      expect(elicitations2[0]?.url).toBe("https://example.invalid/oauth/authorize");
      const text2 = events2
        .filter((e): e is Extract<NormalizedRunEvent, { kind: "delta" }> => e.kind === "delta")
        .map((e) => e.text)
        .join("");
      expect(text2).toBe("URL_ACTION:accept");

      // 3) Fallback session/request_permission for ask_question MUST NOT auto-approve under full_auto
      const events3: NormalizedRunEvent[] = [];
      const perms3: PendingPermissionRequest[] = [];
      const run3Promise = adapter.execute({
        nodeId: "node_local",
        request: makeRunRequest({
          runId: "run_3",
          prompt: "fallback-permission-question",
          permissionMode: "full_auto",
          resumeProviderSessionId: "sess_elicit_1",
        }),
        resolvedCwd: workDir,
        onEvent: (ev) => {
          events3.push(ev);
        },
        onPermissionRequest: (req) => {
          perms3.push(req);
        },
      });
      await waitUntil(() => perms3.length === 1);
      expect(perms3[0]?.toolTitle).toBe("ask_question");
      await adapter.respondPermission("run_3", perms3[0]?.requestId as string, {
        optionId: "opt_b",
      });
      await run3Promise;
      const text3 = events3
        .filter((e): e is Extract<NormalizedRunEvent, { kind: "delta" }> => e.kind === "delta")
        .map((e) => e.text)
        .join("");
      expect(text3).toBe("PICKED:opt_b");

      // 4) Cancelling while elicitation/create is pending resolves cleanly without deadlocking
      const elicitations4: PendingElicitationRequest[] = [];
      const run4Promise = adapter
        .execute({
          nodeId: "node_local",
          request: makeRunRequest({
            runId: "run_4",
            prompt: "cancel-while-waiting",
            resumeProviderSessionId: "sess_elicit_1",
          }),
          resolvedCwd: workDir,
          onEvent: () => {},
          onElicitationRequest: (req) => {
            elicitations4.push(req);
          },
        })
        .catch(() => {});
      await waitUntil(() => elicitations4.length === 1);
      await adapter.cancel("run_4");
      await run4Promise;
    } finally {
      await adapter.disposeWarmPools();
    }
  }, 20_000);
});
