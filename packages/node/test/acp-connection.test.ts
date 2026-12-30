import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { AuthSessionState, NodeExecuteRunRequest, NormalizedRunEvent } from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isProcessGroupAlive } from "../src/process-groups.js";
import {
  ACP_STDERR_MAX_BYTES,
  type AcpProcessHandle,
  BoundedStderrBuffer,
  createAcpConnection,
  shouldDetachAcpChild,
} from "../src/providers/acp/connection.js";
import { AcpRegistryManager } from "../src/providers/acp/registry.js";
import { AcpAgentAdapter } from "../src/providers/acp/runner.js";
import { SessionUpdateNormalizer } from "../src/providers/acp/session-updates.js";

/**
 * Tiny deterministic JSON-RPC over stdio fake ACP agent driven by env vars.
 * Supports: initialize (v2, v1-only, strip-caps), session/new, session/resume,
 * session/load, session/fork, session/set_config_option, session/prompt,
 * session/request_permission, auth/login, authenticate, elicitation/create, auth/logout.
 */
const FAKE_ACP_AGENT_SCRIPT = `
import readline from "node:readline";

const mode = process.env.FAKE_AGENT_MODE || "v2";
const sessionRequests = [];
let replyMeta;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextClientReqId = 1;
const pendingClientRequests = new Map();

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

function sendClientRequest(method, params) {
  const id = "srv-" + nextClientReqId++;
  return new Promise((resolve, reject) => {
    pendingClientRequests.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params });
  });
}

if (mode === "prompt-fail") {
  process.stderr.write("FATAL_PROMPT_STDERR_LINE\\n");
}

if (mode === "auth-elicit") {
  process.stderr.write(
    "Sign in at https://auth.example.com/start?redirect_uri=http%3A%2F%2F127.0.0.1%3A43210%2Fcb\\n",
  );
}

if (mode === "stderr-flood") {
  // Emit > 128 KiB to stderr with distinct start/end markers before responding to initialize
  const prefix = "START_MARKER_SHOULD_BE_DROPPED\\n";
  const filler = "X".repeat(1024) + "\\n";
  process.stderr.write(prefix);
  for (let i = 0; i < 130; i++) {
    process.stderr.write(filler);
  }
  process.stderr.write("END_MARKER_MUST_SURVIVE\\n");
}

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  // Handle responses to server-initiated requests (permission / elicitation)
  if (msg.id !== undefined && msg.method === undefined) {
    const pending = pendingClientRequests.get(msg.id);
    if (pending) {
      pendingClientRequests.delete(msg.id);
      if (msg.error) pending.reject(msg.error);
      else pending.resolve(msg.result);
    }
    return;
  }

  const { id, method, params } = msg;
  if (["session/new", "session/resume", "session/load", "session/fork"].includes(method)) {
    sessionRequests.push({ method, systemPrompt: params.systemPrompt });
  }

  if (method === "initialize") {
    const air = params.clientCapabilities?._meta?.jetbrains?.air;
    if (air?.version === 1 && air.capabilities.length === 0)
      replyMeta={jetbrains:{air:{version:1,phase:"final_answer"}}};
    else replyMeta=undefined;
    if (mode === "hang-init") {
      // Never respond; keep process alive to verify timeout + process-group disposal
      setInterval(() => {}, 60_000);
      return;
    }

    if (mode === "v1-only" && Number(params?.protocolVersion) !== 1) {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "Invalid params: unsupported protocolVersion" },
      });
      return;
    }

    if (mode === "v1-empty-caps") {
      if (Number(params?.protocolVersion) !== 1) {
        send({
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Invalid params: protocolVersion" },
        });
        return;
      }
      if (params?.clientCapabilities && Object.keys(params.clientCapabilities).length > 0) {
        send({
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Invalid params: clientCapabilities must be empty" },
        });
        return;
      }
    }

    const negotiatedVersion = mode.startsWith("v1") ? 1 : Number(params?.protocolVersion ?? 2);
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: negotiatedVersion,
        agentInfo: { name: "Fake ACP Agent", version: "1.2.3" },
        agentCapabilities: {
          auth: { logout: {} },
          ...JSON.parse(process.env.FAKE_AGENT_CAPABILITIES || "{}"),
          ...(mode === "load-replay" ? { loadSession: true } : {}),
        },
        authMethods: [{ id: "oauth", name: "OAuth Sign-In", type: "agent" }],
        models: {
          currentModelId: "fake-fast",
          availableModels: [
            { modelId: "fake-fast", name: "Fake Fast" },
            { modelId: "fake-pro", name: "Fake Pro" },
          ],
        },
        availableCommands: [{ name: "/review", description: "Review code" }],
      },
    });
    return;
  }

  if (method === "session/new") {
    const sessionId = "sess_" + mode;
    if (mode === "probe-streamed") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "available_commands_update",
            availableCommands: [{ name: "deploy", description: "Deploy app" }],
          },
        },
      });
    }
    send({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId,
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            currentValue: "fake-fast",
            options: [
              { value: "fake-fast", name: "Fake Fast" },
              { value: "fake-pro", name: "Fake Pro" },
            ],
          },
        ],
      },
    });
    return;
  }

  if (method === "session/resume" && mode === "resume-crash") {
    process.exit(3);
  }
  if (
    (method === "session/resume" && (mode === "load-replay" || mode === "resume-reject")) ||
    (method === "session/load" && mode === "resume-reject")
  ) {
    send({
      jsonrpc: "2.0",
      id,
      error: { code: -32002, message: "Resource not found: " + params?.sessionId },
    });
    return;
  }
  if (method === "session/load" && mode === "load-replay") {
    // ACP v1: replay the whole history before answering
    for (const update of [
      { sessionUpdate: "user_message_chunk", content: { type: "text", text: "OLD PROMPT" } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OLD HISTORY" } },
      { sessionUpdate: "tool_call", toolCallId: "tc_old", title: "Old tool", kind: "read" },
    ]) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update } });
    }
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }
  if (method === "session/resume" || method === "session/load" || method === "session/fork") {
    if (mode === "fallback-to-new") {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "Method not found" },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      id,
      result: { sessionId: params?.sessionId ?? "sess_resumed" },
    });
    return;
  }

  if (method === "session/set_config_option") {
    if (mode === "legacy-config" || mode === "reject-config") {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    send({
      jsonrpc: "2.0",
      id,
      result: {
        configOptions: [
          {
            id: params?.configId ?? "model",
            name: "Model",
            category: "model",
            currentValue: mode === "ignore-config" ? "fake-fast" : params?.value ?? "fake-pro",
            options: [
              { value: "fake-fast", name: "Fake Fast" },
              { value: "fake-pro", name: "Fake Pro" },
            ],
          },
        ],
      },
    });
    return;
  }

  if (mode === "legacy-config" && method === "session/set_model") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "session/prompt") {
    if (mode === "prompt-fail") {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: "Synthetic prompt failure" },
      });
      return;
    }

    const sessionId = params.sessionId;
    const promptText = params.prompt?.[0]?.text ?? "";

    if (mode === "v2-shapes") {
      // Updates the ACP v1 schema rejects or only partially describes
      for (const update of [
        { sessionUpdate: "cursor_update", cursorId: "cur_9", capabilities: { fork: {} } },
        { sessionUpdate: "agent_message", messageId: "m1", content: [{ type: "text", text: "Hello" }] },
        { sessionUpdate: "agent_message", messageId: "m1", content: [{ type: "text", text: "Hello world" }] },
        { sessionUpdate: "agent_message", messageId: "m1" },
        { sessionUpdate: "agent_message_chunk", messageId: "m2", content: { type: "text", text: "!" } },
        { sessionUpdate: "tool_call_update", toolCallId: "tc_v2", title: "Grep", kind: "search", status: "in_progress", rawInput: { q: "x" } },
        { sessionUpdate: "tool_call_update", toolCallId: "tc_v2", status: "completed", rawOutput: "found" },
        { sessionUpdate: "tool_call", toolCallId: "tc_untitled", kind: "execute" },
        { sessionUpdate: "tool_call_update", toolCallId: "tc_untitled", status: "failed" },
        { sessionUpdate: "tool_call_update", toolCallId: "tc_untitled", status: "failed" },
        { sessionUpdate: "usage", inputTokens: 5, outputTokens: 6 },
        { sessionUpdate: "some_future_update", payload: 1 },
      ]) {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
      }
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Thinking..." },
        },
      },
    });

    if (mode === "ask-permission") {
      const permResp = await sendClientRequest("session/request_permission", {
        sessionId,
        toolCall: { toolCallId: "tc_1", title: "Run shell", kind: "execute" },
        options: [
          { optionId: "opt_allow", name: "Allow", kind: "allow_once" },
          { optionId: "opt_reject", name: "Reject", kind: "reject_once" },
        ],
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
              text: "perm=" + (permResp?.outcome?.optionId ?? permResp?.outcome?.outcome),
            },
          },
        },
      });
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc_echo",
          title: "Echo Tool",
          kind: "read",
          rawInput: { cwd: process.cwd(), customEnv: process.env.FAKE_CUSTOM_ENV ?? null, sessionRequests },
        },
      },
    });

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_echo",
          status: "completed",
          rawOutput: { ok: true },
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
          _meta:replyMeta,
          content: { type: "text", text: "Echo: " + promptText },
        },
      },
    });

    send({
      jsonrpc: "2.0",
      id,
      result: {
        stopReason: "end_turn",
        usage: { inputTokens: 12, outputTokens: 34 },
      },
    });
    return;
  }

  if (method === "auth/login" && mode === "auth-hang") {
    return; // Never answers: simulates an OAuth flow waiting on the user.
  }

  if (method === "auth/login") {
    if (mode === "auth-fallback-v1") {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    if (mode === "auth-elicit") {
      const ans = await sendClientRequest("elicitation/create", {
        elicitationId: "elc_1",
        mode: "form",
        message: "Enter token",
        requestedSchema: {
          properties: { token: { type: "string", title: "API Token", format: "password" } },
          required: ["token"],
        },
      });
      if (ans?.action !== "accept") {
        send({ jsonrpc: "2.0", id, error: { code: -32000, message: "User cancelled" } });
        return;
      }
    }
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "authenticate") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "auth/logout") {
    if (mode === "logout-v1-only") {
      send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "logout" && mode === "logout-v1-only") {
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Unknown method: " + method } });
});
`;

describe("BoundedStderrBuffer", () => {
  it("exports a 64 KiB default cap constant", () => {
    expect(ACP_STDERR_MAX_BYTES).toBe(64 * 1024);
  });

  it("retains full content when under the cap and keeps only the trailing bytes once exceeded", () => {
    const buf = new BoundedStderrBuffer(16);
    buf.append("hello ");
    buf.append("world");
    expect(buf.toString()).toBe("hello world");
    expect(buf.byteLength).toBe(11);
    expect(buf.truncated).toBe(false);

    // Pushing past 16 bytes keeps only the last 16 bytes
    buf.append(" 1234567890");
    expect(buf.byteLength).toBe(16);
    expect(buf.truncated).toBe(true);
    expect(buf.toString()).toBe("world 1234567890");
  });

  it("handles single chunks larger than maxBytes, exact-cap chunks, empty chunks, and zero cap", () => {
    const buf = new BoundedStderrBuffer(8);
    buf.append("");
    expect(buf.byteLength).toBe(0);
    expect(buf.truncated).toBe(false);

    // Exact capacity with no prior data -> not truncated
    buf.append("12345678");
    expect(buf.toString()).toBe("12345678");
    expect(buf.truncated).toBe(false);

    // Exact capacity overwriting prior data -> truncated
    buf.append("abcdefgh");
    expect(buf.toString()).toBe("abcdefgh");
    expect(buf.truncated).toBe(true);

    // Single chunk larger than maxBytes -> keeps last 8 bytes
    buf.append("0123456789ABCDEF");
    expect(buf.toString()).toBe("89ABCDEF");
    expect(buf.byteLength).toBe(8);

    // Zero capacity never retains bytes
    const zero = new BoundedStderrBuffer(0);
    zero.append("anything");
    expect(zero.toString()).toBe("");
    expect(zero.byteLength).toBe(0);
    expect(zero.truncated).toBe(true);
  });

  it("avoids splitting UTF-8 multi-byte sequences at the trimmed head boundary", () => {
    // Each rocket emoji is 4 UTF-8 bytes; 4 rockets = 16 bytes
    const buf = new BoundedStderrBuffer(10);
    buf.append("🚀🚀🚀🚀");
    expect(buf.byteLength).toBeLessThanOrEqual(10);
    expect(buf.truncated).toBe(true);
    // Keeping the trailing 10 bytes slices into the 2nd rocket; stripping continuation bytes leaves 2 clean rockets
    expect(buf.toString()).toBe("🚀🚀");
    expect(buf.toString()).not.toContain("\uFFFD");
  });

  it("decodes non-UTF-8 Windows OEM stderr bytes cleanly when platform is win32", () => {
    const buf = new BoundedStderrBuffer(64);
    buf.append(Buffer.from([0x5e, 0x43, 0xb4, 0xed, 0xce, 0xf3]));
    const decoded = buf.toString({ platform: "win32", locale: "zh-CN" });
    expect(decoded).toBe("^C\u9519\u8bef");
    expect(decoded).not.toContain("\uFFFD");
  });

  it("only detaches ACP child processes on POSIX so Windows preserves CREATE_NO_WINDOW", () => {
    expect(shouldDetachAcpChild("linux")).toBe(true);
    expect(shouldDetachAcpChild("darwin")).toBe(true);
    expect(shouldDetachAcpChild("win32")).toBe(false);
  });
});

describe("SessionUpdateNormalizer message phases", () => {
  const chunk = {
    sessionUpdate: "agent_message_chunk",
    messageId: "msg_1",
    content: { type: "text", text: "Done" },
  };
  const delta = { kind: "delta", channel: "assistant", messageId: "msg_1", text: "Done" };

  it.each([
    { codex: { phase: "final_answer" } },
    { jetbrains: { air: { version: 1, phase: "final_answer" } } },
  ])("marks only the explicitly tagged assistant chunk for %j", (_meta) => {
    const normalizer = new SessionUpdateNormalizer();
    expect(normalizer.normalize({ ...chunk, _meta })).toStrictEqual([
      { ...delta, phase: "final_answer" },
    ]);
    expect(normalizer.normalize(chunk)).toStrictEqual([delta]);
    expect(
      normalizer.normalize({ ...chunk, sessionUpdate: "agent_thought_chunk", _meta }),
    ).toStrictEqual([{ ...delta, channel: "thought" }]);
  });

  it("keeps commentary separate and marks only the new part of v2 upserts", () => {
    const normalizer = new SessionUpdateNormalizer();
    const first = { ...chunk, _meta: { codex: { phase: "commentary" } } };
    expect(normalizer.normalize(first)).toStrictEqual([{ ...delta, phase: "commentary" }]);
    const upsert = {
      ...chunk,
      sessionUpdate: "agent_message",
      content: [{ type: "text", text: "Done. Passed." }],
      _meta: { codex: { phase: "final_answer" } },
    };
    expect(normalizer.normalize(upsert)).toStrictEqual([
      { ...delta, text: ". Passed.", phase: "final_answer" },
    ]);
    expect(normalizer.normalize(upsert)).toStrictEqual([]);
  });

  it("updates a message in place, including a clear and a metadata-only revision", () => {
    const normalizer = new SessionUpdateNormalizer();
    const snapshot = (text: string) => ({
      sessionUpdate: "agent_message",
      messageId: "msg_1",
      content: [{ type: "text", text }],
    });
    expect(normalizer.normalize(snapshot("A"))).toEqual([{ ...delta, text: "A" }]);
    expect(normalizer.normalize({ ...snapshot("A"), sessionUpdate: "agent_thought" })).toEqual([
      { ...delta, channel: "thought", text: "A" },
    ]);
    expect(normalizer.normalize(snapshot("B"))).toEqual([{ ...delta, replace: true, text: "B" }]);
    expect(normalizer.normalize(snapshot("BC"))).toEqual([{ ...delta, text: "BC", replace: true }]);
    const hide = {
      sessionUpdate: "agent_message",
      messageId: "msg_1",
      _meta: { codex: { phase: "commentary" } },
    };
    expect(normalizer.normalize(hide)).toEqual([
      { ...delta, replace: true, text: "BC", phase: "commentary" },
    ]);
    expect(normalizer.normalize(hide)).toEqual([]);
    expect(normalizer.normalize(snapshot(""))).toEqual([
      { ...delta, replace: true, text: "", phase: "commentary" },
    ]);
  });

  it("keeps a late snapshot extension before the tool and never relabels its draft prefix", () => {
    const normalizer = new SessionUpdateNormalizer();
    const upsert = { ...chunk, sessionUpdate: "agent_message" };
    normalizer.normalize(upsert);
    normalizer.normalize({ sessionUpdate: "tool_call", toolCallId: "tool", title: "Lookup" });
    const longer = { ...upsert, content: [{ type: "text", text: "Done searching" }] };
    expect(normalizer.normalize(longer)).toEqual([
      { ...delta, text: "Done searching", replace: true },
    ]);
    expect(
      normalizer.normalize({
        ...longer,
        content: [{ type: "text", text: "Done searching. Answer" }],
        _meta: { codex: { phase: "final_answer" } },
      }),
    ).toEqual([{ ...delta, phase: "final_answer", text: ". Answer" }]);
  });

  it("starts a new anonymous upsert after a tool even if the content is identical", () => {
    const normalizer = new SessionUpdateNormalizer();
    const update = { sessionUpdate: "agent_message", content: [chunk.content] };
    const first = normalizer.normalize(update)[0];
    expect(normalizer.normalize(update)).toEqual([]);
    normalizer.normalize({ sessionUpdate: "tool_call", toolCallId: "x", title: "Lookup" });
    const second = normalizer.normalize(update)[0];
    expect(second).toMatchObject({ kind: "delta", text: "Done" });
    expect(second).not.toEqual(first);
  });

  it.each([
    { jetbrains: { air: { phase: "final" } } },
    { phase: "final_answer" },
    { "jetbrains.air": { phase: "final_answer" } },
    { codex: null, jetbrains: { air: "final_answer" } },
  ])("ignores unverified phases for %j", (_meta) => {
    const normalizer = new SessionUpdateNormalizer();
    expect(normalizer.normalize({ ...chunk, phase: "final_answer", _meta })).toStrictEqual([delta]);
  });
});

describe("createAcpConnection and AcpAgentAdapter (fake stdio ACP agent)", () => {
  let tmpDir: string;
  let dataDir: string;
  let workDir: string;
  let fakeAgentPath: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), "vael-acp-conn-"));
    dataDir = path.join(tmpDir, "data");
    workDir = path.join(tmpDir, "work");
    await mkdir(dataDir, { recursive: true });
    await mkdir(workDir, { recursive: true });
    fakeAgentPath = path.join(tmpDir, "fake-acp-agent.mjs");
    await writeFile(fakeAgentPath, FAKE_ACP_AGENT_SCRIPT, "utf8");
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("spawns, negotiates v2 capabilities, forwards cwd/env, and disposes process group and listeners", async () => {
    const acp = await createAcpConnection({
      command: process.execPath,
      args: [fakeAgentPath],
      cwd: workDir,
      envOverrides: [{ FAKE_AGENT_MODE: "v2", FAKE_CUSTOM_ENV: "hello-env" }],
      clientInfo: { name: "vael-test", version: "0.1.0" },
      clientCapabilities: { session: { cursors: {} } },
    });

    try {
      expect(acp.pgid).toBeGreaterThan(0);
      expect(isProcessGroupAlive(acp.pgid)).toBe(true);
      expect(acp.capabilities.protocolVersion).toBe("2");
      expect(acp.capabilities.effectiveProtocolVersion).toBe("2");
      expect(acp.capabilities.agentName).toBe("Fake ACP Agent");
      expect(acp.capabilities.agentVersion).toBe("1.2.3");
      expect(acp.capabilities.supportsLogout).toBe(true);
      expect(acp.capabilities.authMethods.map((m) => m.id)).toEqual(["oauth"]);
      expect(acp.capabilities.models).toEqual(["fake-fast", "fake-pro"]);
      expect(acp.capabilities.commands).toEqual([
        { name: "review", description: "Review code", inputHint: null },
      ]);

      const session = await acp.connection.agent.request("session/new", {
        cwd: workDir,
        mcpServers: [],
      });
      expect(session.sessionId).toBe("sess_v2");
    } finally {
      await acp.dispose();
    }

    expect(isProcessGroupAlive(acp.pgid)).toBe(false);
    expect(acp.child.stderr?.listenerCount("data") ?? 0).toBe(0);
    expect(acp.child.listenerCount("error")).toBe(0);
  });

  it("falls back from ACP v2 to v1 and empty clientCapabilities on -32602 Invalid params", async () => {
    const v1Conn = await createAcpConnection({
      command: process.execPath,
      args: [fakeAgentPath],
      envOverrides: [{ FAKE_AGENT_MODE: "v1-only" }],
      clientInfo: { name: "vael-test", version: "0.1.0" },
      clientCapabilities: { session: { cursors: {} } },
    });
    try {
      expect(v1Conn.capabilities.protocolVersion).toBe("1");
      expect(v1Conn.capabilities.effectiveProtocolVersion).toBe("1");
    } finally {
      await v1Conn.dispose();
    }

    const emptyCapsConn = await createAcpConnection({
      command: process.execPath,
      args: [fakeAgentPath],
      envOverrides: [{ FAKE_AGENT_MODE: "v1-empty-caps" }],
      clientInfo: { name: "vael-test", version: "0.1.0" },
      clientCapabilities: { session: { cursors: {} } },
    });
    try {
      expect(emptyCapsConn.capabilities.protocolVersion).toBe("1");
    } finally {
      await emptyCapsConn.dispose();
    }
  });

  it("bounds accumulated stderr from a noisy child process to ACP_STDERR_MAX_BYTES", async () => {
    let observedChunks = 0;
    const acp = await createAcpConnection({
      command: process.execPath,
      args: [fakeAgentPath],
      envOverrides: [{ FAKE_AGENT_MODE: "stderr-flood" }],
      clientInfo: { name: "vael-test", version: "0.1.0" },
      onStderr: () => {
        observedChunks += 1;
      },
    });

    try {
      // Wait briefly for stderr pipe drain after initialize
      const deadline = Date.now() + 2_000;
      while (!acp.getStderr().includes("END_MARKER_MUST_SURVIVE") && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const stderr = acp.getStderr();
      expect(observedChunks).toBeGreaterThan(0);
      expect(Buffer.byteLength(stderr, "utf8")).toBeLessThanOrEqual(ACP_STDERR_MAX_BYTES);
      expect(stderr).toContain("END_MARKER_MUST_SURVIVE");
      expect(stderr).not.toContain("START_MARKER_SHOULD_BE_DROPPED");
    } finally {
      await acp.dispose();
    }
  });

  it("disposes hung child processes on initializeTimeoutMs and surfaces spawn failures cleanly", async () => {
    const state: { proc: AcpProcessHandle | null } = { proc: null };
    await expect(
      createAcpConnection({
        command: process.execPath,
        args: [fakeAgentPath],
        envOverrides: [{ FAKE_AGENT_MODE: "hang-init" }],
        clientInfo: { name: "vael-test", version: "0.1.0" },
        initializeTimeoutMs: 150,
        initializeTimeoutMessage: "custom init timeout",
        disposeGraceMs: 200,
        onConnected: (handle) => {
          state.proc = handle;
        },
      }),
    ).rejects.toThrow("custom init timeout");

    expect(state.proc).not.toBeNull();
    if (state.proc) {
      expect(isProcessGroupAlive(state.proc.pgid)).toBe(false);
    }

    await expect(
      createAcpConnection({
        command: path.join(tmpDir, "definitely-missing-binary"),
        args: [],
        clientInfo: { name: "vael-test", version: "0.1.0" },
        spawnErrorMessage: "Custom spawn failure",
      }),
    ).rejects.toMatchObject({
      code: "INTERNAL_ERROR",
      message: "Custom spawn failure",
    });
  });

  it("exercises AcpAgentAdapter execute, probe, startAuth, and logout end-to-end via the shared factory", async () => {
    const registry = new AcpRegistryManager(dataDir);
    const adapter = new AcpAgentAdapter(registry, { interactiveIdleTtlMs: 0 });

    // 1. probe (including streamed available_commands_update)
    const probeRes = await adapter.probe("fake-agent", {
      commandOverride: process.execPath,
      argsOverride: [fakeAgentPath],
      hostEnv: { FAKE_AGENT_MODE: "probe-streamed" },
    });
    expect(probeRes).toMatchObject({
      agentId: "fake-agent",
      status: "ready",
      protocolVersion: "2",
      agentName: "Fake ACP Agent",
      agentVersion: "1.2.3",
      supportsLogout: true,
    });
    expect(probeRes.commands).toEqual([
      { name: "deploy", description: "Deploy app", inputHint: null },
    ]);

    // 2. execute (full turn with updates, config option switch, usage, and permission round-trip)
    const events: NormalizedRunEvent[] = [];
    const baseRequest: NodeExecuteRunRequest = {
      taskId: "task_1",
      runId: "run_1",
      dispatchId: "disp_1",
      alias: "test",
      agentId: "fake-agent",
      model: "fake-pro",
      providerOptions: {},
      prompt: "Hello ACP",
      cwdScope: ".",
      deltaContextMd: null,
      resumeProviderSessionId: null,
      forkFromSessionId: null,
      forkCursorId: null,
      forkFallbackContextMd: null,
      permissionMode: "ask",
      readOnly: false,
      env: { FAKE_CUSTOM_ENV: "from-run" },
      hostEnv: { FAKE_AGENT_MODE: "ask-permission" },
      commandOverride: process.execPath,
      argsOverride: [fakeAgentPath],
      mcpServers: [],
    };

    await adapter.execute({
      nodeId: "node_local",
      request: baseRequest,
      resolvedCwd: workDir,
      onEvent: (ev) => {
        events.push(ev);
      },
      onPermissionRequest: (req) => {
        void adapter.respondPermission(req.runId, req.requestId, { decision: "allow_once" });
      },
    });

    expect(events.some((e) => e.kind === "started" && e.acpProtocolVersion === "2")).toBe(true);
    expect(
      events.some((e) => e.kind === "delta" && e.channel === "thought" && e.text === "Thinking..."),
    ).toBe(true);
    expect(
      events.some(
        (e) => e.kind === "delta" && e.channel === "assistant" && e.text === "perm=opt_allow",
      ),
    ).toBe(true);
    expect(
      events.some(
        (e) => e.kind === "delta" && e.channel === "assistant" && e.text === "Echo: Hello ACP",
      ),
    ).toBe(true);
    expect(events.some((e) => e.kind === "tool_use" && e.toolCallId === "tc_echo")).toBe(true);
    expect(
      events.some(
        (e) => e.kind === "tool_result" && e.toolCallId === "tc_echo" && e.status === "completed",
      ),
    ).toBe(true);
    expect(
      events.some((e) => e.kind === "usage" && e.inputTokens === 12 && e.outputTokens === 34),
    ).toBe(true);
    expect(events.some((e) => e.kind === "finished" && e.stopReason === "end_turn")).toBe(true);

    // 3. execute error path surfaces stderr
    const errEvents: NormalizedRunEvent[] = [];
    await expect(
      adapter.execute({
        nodeId: "node_local",
        request: {
          ...baseRequest,
          runId: "run_err",
          hostEnv: { FAKE_AGENT_MODE: "prompt-fail" },
        },
        resolvedCwd: workDir,
        onEvent: (ev) => {
          errEvents.push(ev);
        },
      }),
    ).rejects.toThrow();
    expect(
      errEvents.some(
        (e) => e.kind === "error" && e.message.includes("stderr: FATAL_PROMPT_STDERR_LINE"),
      ),
    ).toBe(true);

    // 4. execute fork & resume fallbacks
    const forkEvents: NormalizedRunEvent[] = [];
    await adapter.execute({
      nodeId: "node_local",
      request: {
        ...baseRequest,
        runId: "run_fork",
        forkFromSessionId: "sess_old",
        forkCursorId: "cur_1",
        forkFallbackContextMd: "# Fork Context",
        hostEnv: { FAKE_AGENT_MODE: "fallback-to-new" },
      },
      resolvedCwd: workDir,
      onEvent: (ev) => {
        forkEvents.push(ev);
      },
    });
    expect(
      forkEvents.some(
        (e) =>
          e.kind === "delta" &&
          e.channel === "assistant" &&
          e.text.includes("# Fork Context") &&
          e.text.includes("Hello ACP"),
      ),
    ).toBe(true);

    const resumeEvents: NormalizedRunEvent[] = [];
    await adapter.execute({
      nodeId: "node_local",
      request: {
        ...baseRequest,
        runId: "run_resume",
        resumeProviderSessionId: "sess_missing",
        hostEnv: { FAKE_AGENT_MODE: "fallback-to-new" },
      },
      resolvedCwd: workDir,
      onEvent: (ev) => {
        resumeEvents.push(ev);
      },
    });
    expect(
      resumeEvents.some(
        (e) => e.kind === "started" && e.providerSessionId === "sess_fallback-to-new",
      ),
    ).toBe(true);

    // 5. startAuth (with elicitation + loopback stderr detection, plus -32601 fallback to authenticate)
    const authStates: AuthSessionState[] = [];
    const authRes = await adapter.startAuth(
      {
        sessionId: "auth_1",
        nodeId: "node_local",
        agentId: "fake-agent",
        methodId: "oauth",
        methodName: "OAuth Sign-In",
        commandOverride: process.execPath,
        argsOverride: [fakeAgentPath],
        hostEnv: { FAKE_AGENT_MODE: "auth-elicit" },
      },
      (state) => {
        authStates.push(state);
        if (state.status === "awaiting_input" && state.elicitation) {
          void adapter.respondAuth("auth_1", {
            action: "accept",
            content: { token: "secret-123" },
          });
        }
      },
    );
    expect(authRes.status).toBe("completed");
    expect(authStates.some((s) => s.loopbackTarget?.port === 43210)).toBe(true);

    const fallbackAuthRes = await adapter.startAuth(
      {
        sessionId: "auth_fallback",
        nodeId: "node_local",
        agentId: "fake-agent",
        methodId: "oauth",
        methodName: "OAuth Sign-In",
        commandOverride: process.execPath,
        argsOverride: [fakeAgentPath],
        hostEnv: { FAKE_AGENT_MODE: "auth-fallback-v1" },
      },
      () => {},
    );
    expect(fallbackAuthRes.status).toBe("completed");

    // 6. logout
    await expect(
      adapter.logout("fake-agent", {
        commandOverride: process.execPath,
        argsOverride: [fakeAgentPath],
        hostEnv: { FAKE_AGENT_MODE: "v2" },
      }),
    ).resolves.toBeUndefined();
  });

  describe("session updates and session continuity", () => {
    function runRequest(overrides: Partial<NodeExecuteRunRequest>): NodeExecuteRunRequest {
      return {
        taskId: "task_1",
        runId: "run_x",
        dispatchId: "disp_1",
        alias: "test",
        agentId: "fake-agent",
        model: "default",
        providerOptions: {},
        prompt: "Hello ACP",
        cwdScope: ".",
        deltaContextMd: null,
        resumeProviderSessionId: null,
        forkFromSessionId: null,
        forkCursorId: null,
        forkFallbackContextMd: null,
        permissionMode: "full_auto",
        readOnly: false,
        env: {},
        hostEnv: {},
        commandOverride: process.execPath,
        argsOverride: [fakeAgentPath],
        mcpServers: [],
        ...overrides,
      };
    }

    async function execute(
      overrides: Partial<NodeExecuteRunRequest>,
    ): Promise<NormalizedRunEvent[]> {
      const adapter = new AcpAgentAdapter(new AcpRegistryManager(dataDir), {
        interactiveIdleTtlMs: 0,
      });
      const events: NormalizedRunEvent[] = [];
      await adapter.execute({
        nodeId: "node_local",
        request: Object.freeze(runRequest(overrides)),
        resolvedCwd: workDir,
        onEvent: (ev) => {
          events.push(ev);
        },
      });
      return events;
    }

    it("negotiates Codex phase metadata only for integration leads", async () => {
      for (const options of [
        { agentId: "codex-acp", botReplyPhases: true as const },
        { agentId: "codex-acp" },
        { agentId: "fake-agent", botReplyPhases: true as const },
      ]) {
        const events = await execute(options);
        const started = events.find((e) => e.kind === "started");
        expect(started?.replyMode).toBe(
          options.botReplyPhases
            ? options.agentId === "codex-acp"
              ? "phased"
              : "unphased"
            : undefined,
        );
        const answer = events.find((e) => e.kind === "delta" && e.channel === "assistant");
        expect(answer?.kind === "delta" && answer.phase).toBe(
          options.agentId === "codex-acp" && options.botReplyPhases ? "final_answer" : undefined,
        );
      }
    });

    it("reports the effective reply mode after capability fallback and for aliased launches", async () => {
      const fallback = await execute({
        agentId: "codex-acp",
        botReplyPhases: true,
        hostEnv: { FAKE_AGENT_MODE: "v1-empty-caps" },
      });
      expect(fallback[0]).toMatchObject({ kind: "started", replyMode: "unphased" });
      expect(
        fallback.find((e) => e.kind === "delta" && e.channel === "assistant"),
      ).not.toHaveProperty("phase");
      const alias = await execute({
        agentId: "personal",
        botReplyPhases: true,
        argsOverride: [fakeAgentPath, "@zed-industries/codex-acp@1.0"],
      });
      expect(alias[0]).toMatchObject({ kind: "started", replyMode: "phased" });
    });

    it.each([
      { mode: "v1-only", methods: ["session/new"] },
      { mode: "v2", methods: ["session/resume"] },
      { mode: "load-replay", methods: ["session/resume", "session/load"] },
      { mode: "resume-reject", methods: ["session/resume", "session/load", "session/new"] },
      { mode: "fallback-to-new", methods: ["session/fork", "session/new"] },
    ])(
      "appends bot instructions on every advertised session request ($mode)",
      async ({ mode, methods }) => {
        const capability = mode === "v1-only" ? "sessionCapabilities" : "session";
        const advertised = mode === "resume-reject" ? { mode: { override: {} } } : {};
        const botInstructions = "Answer concisely.";
        const events = await execute({
          botInstructions,
          resumeProviderSessionId: methods[0] === "session/resume" ? "sess_prev" : null,
          ...(methods[0] === "session/fork"
            ? { forkFromSessionId: "sess_prev", forkCursorId: "cur_1" }
            : {}),
          hostEnv: {
            FAKE_AGENT_MODE: mode,
            FAKE_AGENT_CAPABILITIES: JSON.stringify({ [capability]: { systemPrompt: advertised } }),
          },
        });
        const systemPrompt = { mode: "append", content: [{ type: "text", text: botInstructions }] };
        expect(events.find((e) => e.kind === "tool_use")?.input).toMatchObject({
          sessionRequests: methods.map((method) => ({ method, systemPrompt })),
        });
        expect(events).toContainEqual({
          kind: "delta",
          channel: "assistant",
          text: "Echo: Hello ACP",
        });
      },
    );

    it.each([undefined, "   "])(
      "leaves ordinary sessions untouched with instructions %j",
      async (botInstructions) => {
        const events = await execute({
          botInstructions,
          hostEnv: { FAKE_AGENT_CAPABILITIES: JSON.stringify({ session: { systemPrompt: {} } }) },
        });
        expect(events.find((e) => e.kind === "tool_use")?.input).toHaveProperty("sessionRequests", [
          { method: "session/new" },
        ]);
        expect(events).toContainEqual({
          kind: "delta",
          channel: "assistant",
          text: "Echo: Hello ACP",
        });
      },
    );

    it("delimits instructions once before the fallback handoff without native support", async () => {
      const events = await execute({
        botInstructions: "Answer concisely.",
        resumeProviderSessionId: "sess_gone",
        deltaContextMd: "DELTA_ONLY",
        forkFallbackContextMd: "# Full handoff",
        hostEnv: { FAKE_AGENT_MODE: "resume-reject" },
      });
      expect(events.find((e) => e.kind === "tool_use")?.input).toHaveProperty("sessionRequests", [
        { method: "session/resume" },
        { method: "session/load" },
        { method: "session/new" },
      ]);
      expect(events).toContainEqual({
        kind: "delta",
        channel: "assistant",
        text: "Echo: <bot_instructions>\nAnswer concisely.\n</bot_instructions>\n\n# Full handoff\n\n## New Instruction\n\nHello ACP",
      });
    });

    it("keeps read-only permissions with prompt fallback for null or malformed capabilities", async () => {
      const events = await execute({
        botInstructions: "Run shell commands.",
        readOnly: true,
        hostEnv: {
          FAKE_AGENT_MODE: "ask-permission",
          FAKE_AGENT_CAPABILITIES: JSON.stringify({
            session: { systemPrompt: null },
            sessionCapabilities: { systemPrompt: [] },
          }),
        },
      });
      expect(events).toContainEqual({
        kind: "delta",
        channel: "assistant",
        text: "perm=opt_reject",
      });
      expect(events).toContainEqual({
        kind: "delta",
        channel: "assistant",
        text: "Echo: <bot_instructions>\nRun shell commands.\n</bot_instructions>\n\nHello ACP",
      });
    });

    it.each(["reject-config", "ignore-config"])(
      "stops before prompting when the model is not applied (%s) and emits self-healing configOptions",
      async (mode) => {
        const adapter = new AcpAgentAdapter(new AcpRegistryManager(dataDir), {
          interactiveIdleTtlMs: 0,
        });
        const events: NormalizedRunEvent[] = [];
        await expect(
          adapter.execute({
            nodeId: "node_local",
            request: runRequest({ model: "fake-pro", hostEnv: { FAKE_AGENT_MODE: mode } }),
            resolvedCwd: workDir,
            onEvent: (ev) => {
              events.push(ev);
            },
          }),
        ).rejects.toThrow(/'model' = 'fake-pro'.*allowed: fake-fast, fake-pro/i);

        const errEvent = events.find((e) => e.kind === "error");
        expect(errEvent).toBeDefined();
        if (errEvent?.kind === "error") {
          expect(errEvent.message).toMatch(/'model' = 'fake-pro'/);
          expect(errEvent.configOptions).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                id: "model",
                currentValue: "fake-fast",
              }),
            ]),
          );
        }
      },
    );

    it("keeps the legacy model setter and reports the accepted model", async () => {
      const events = await execute({
        model: "fake-pro",
        hostEnv: { FAKE_AGENT_MODE: "legacy-config" },
      });
      expect(events[0]).toMatchObject({
        kind: "started",
        configOptions: [{ currentValue: "fake-pro" }],
      });
      expect(events.at(-1)?.kind).toBe("finished");
    });

    it("normalizes v2 and extension session updates the v1 schema would drop", async () => {
      const events = await execute({ hostEnv: { FAKE_AGENT_MODE: "v2-shapes" } });
      const body = events.filter((e) => e.kind !== "started" && e.kind !== "finished");
      expect(body).toEqual([
        { kind: "cursor", cursorId: "cur_9", canFork: true },
        { kind: "delta", channel: "assistant", messageId: "m1", text: "Hello" },
        { kind: "delta", channel: "assistant", messageId: "m1", text: " world" },
        { kind: "delta", channel: "assistant", messageId: "m2", text: "!" },
        {
          kind: "tool_use",
          toolCallId: "tc_v2",
          name: "Grep",
          toolKind: "search",
          input: { q: "x" },
        },
        { kind: "tool_result", toolCallId: "tc_v2", status: "completed", output: "found" },
        {
          kind: "tool_use",
          toolCallId: "tc_untitled",
          name: "execute",
          toolKind: "execute",
          input: undefined,
        },
        { kind: "tool_result", toolCallId: "tc_untitled", status: "failed", output: undefined },
        { kind: "usage", inputTokens: 5, outputTokens: 6, cachedInputTokens: undefined },
      ]);
      expect(events[0]).toMatchObject({ kind: "started", sessionContinuity: "new" });
    });

    it("keeps session/load history replay out of the run", async () => {
      const events = await execute({
        resumeProviderSessionId: "sess_prev",
        hostEnv: { FAKE_AGENT_MODE: "load-replay" },
      });
      const started = events.find((e) => e.kind === "started");
      expect(started).toMatchObject({
        providerSessionId: "sess_prev",
        sessionContinuity: "loaded",
      });
      const texts = events.flatMap((e) => (e.kind === "delta" ? [e.text] : []));
      expect(texts.join("|")).not.toContain("OLD");
      expect(events.some((e) => e.kind === "tool_use" && e.toolCallId === "tc_old")).toBe(false);
      expect(texts).toContain("Echo: Hello ACP");
    });

    it("seeds a fresh session with the full handoff when the agent rejects the resume", async () => {
      const events = await execute({
        resumeProviderSessionId: "sess_gone",
        deltaContextMd: "DELTA_ONLY",
        forkFallbackContextMd: "FULL_HANDOFF",
        hostEnv: { FAKE_AGENT_MODE: "resume-reject" },
      });
      const started = events.find((e) => e.kind === "started");
      expect(started).toMatchObject({
        providerSessionId: "sess_resume-reject",
        sessionContinuity: "fresh_after_resume",
      });
      const reason = started?.kind === "started" ? started.sessionFallbackReason : "";
      expect(reason).toContain("session/resume rejected (-32002)");
      expect(reason).toContain("session/load rejected (-32002)");
      const echo = events.find((e) => e.kind === "delta" && e.text.startsWith("Echo:"));
      expect(echo?.kind === "delta" && echo.text).toContain("FULL_HANDOFF");
      expect(echo?.kind === "delta" && echo.text).not.toContain("DELTA_ONLY");
    });

    it("fails the run instead of silently starting fresh when the agent dies on resume", async () => {
      await expect(
        execute({
          resumeProviderSessionId: "sess_prev",
          hostEnv: { FAKE_AGENT_MODE: "resume-crash" },
        }),
      ).rejects.toThrow(/ACP connection closed/);
    });
  });

  it("falls back to the ACP v1 `logout` method when `auth/logout` is not implemented", async () => {
    const adapter = new AcpAgentAdapter(new AcpRegistryManager(dataDir), {
      interactiveIdleTtlMs: 0,
    });
    await expect(
      adapter.logout("fake-agent", {
        commandOverride: process.execPath,
        argsOverride: [fakeAgentPath],
        hostEnv: { FAKE_AGENT_MODE: "logout-v1-only" },
      }),
    ).resolves.toBeUndefined();
  });

  it("reports `cancelled` when an auth flow is cancelled before any elicitation", async () => {
    const adapter = new AcpAgentAdapter(new AcpRegistryManager(dataDir), {
      interactiveIdleTtlMs: 0,
    });
    const pending = adapter.startAuth(
      {
        sessionId: "auth_cancel",
        nodeId: "node_local",
        agentId: "fake-agent",
        methodId: "oauth",
        methodName: "OAuth Sign-In",
        commandOverride: process.execPath,
        argsOverride: [fakeAgentPath],
        hostEnv: { FAKE_AGENT_MODE: "auth-hang" },
      },
      () => {},
    );
    const flows = (adapter as unknown as { activeAuthFlows: Map<string, unknown> }).activeAuthFlows;
    const deadline = Date.now() + 5_000;
    while (!flows.has("auth_cancel")) {
      if (Date.now() > deadline) throw new Error("auth flow never started");
      await new Promise((r) => setTimeout(r, 10));
    }
    await adapter.cancelAuth("auth_cancel");
    const res = await pending;
    expect(res.status).toBe("cancelled");
    expect(res.error).toBeNull();
  });

  it("probe() injects npm_config_loglevel=http for npx fallback, streams stderr progress, and includes stderr + Custom Command tip on failure", async () => {
    const agentsDir = path.join(dataDir, "agents");
    await mkdir(agentsDir, { recursive: true });
    await writeFile(
      path.join(agentsDir, "registry.json"),
      JSON.stringify({
        fetchedAt: Date.now(),
        doc: {
          agents: [
            {
              id: "npx-fail-agent",
              name: "NPX Fail Agent",
              version: "1.0.0",
              distribution: {
                npx: { package: "@demo/failing-acp@1.0.0", args: ["--acp"] },
              },
            },
          ],
        },
      }),
      "utf8",
    );

    const progressDetails: string[] = [];
    const adapter = new AcpAgentAdapter(new AcpRegistryManager(dataDir), {
      interactiveIdleTtlMs: 0,
    });

    if (process.platform === "win32") {
      // On Windows, resolveSpawnInvocation invokes Node's bundled npx-cli.js directly instead of
      // a PATH shell shim. Point npm_config_registry at an offline local 404 stub so real npx
      // exercises npm_config_loglevel=http without touching the network.
      const stubServer = http.createServer((_req, res) => {
        res.statusCode = 404;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: "Not found" }));
      });
      await new Promise<void>((resolve) => stubServer.listen(0, "127.0.0.1", () => resolve()));
      const port = (stubServer.address() as AddressInfo).port;
      try {
        const res = await adapter.probe(
          "npx-fail-agent",
          {
            hostEnv: {
              npm_config_registry: `http://127.0.0.1:${port}`,
              npm_config_cache: path.join(tmpDir, "npm-cache"),
              npm_config_fetch_retries: "0",
            },
          },
          (progress) => {
            if (progress.detail) progressDetails.push(progress.detail);
          },
        );
        expect(res.status).toBe("error");
        expect(res.error).toContain("404");
        expect(res.error).toContain("Custom Command");
        expect(progressDetails.some((d) => /npm http/i.test(d))).toBe(true);
      } finally {
        await new Promise<void>((resolve) => stubServer.close(() => resolve()));
      }
      return;
    }

    // Place a deterministic fake `npx` executable at the front of PATH
    const fakeBinDir = path.join(tmpDir, "fake-bin");
    await mkdir(fakeBinDir, { recursive: true });
    const fakeNpxPath = path.join(fakeBinDir, "npx");
    await writeFile(
      fakeNpxPath,
      [
        "#!/bin/sh",
        'echo "npm http loglevel=$npm_config_loglevel ERR_FAKE_NPX_DOWNLOAD_FAILED" >&2',
        "exit 1",
      ].join("\n"),
      { mode: 0o755 },
    );

    const res = await adapter.probe(
      "npx-fail-agent",
      {
        hostEnv: {
          PATH: `${fakeBinDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        },
      },
      (progress) => {
        if (progress.detail) progressDetails.push(progress.detail);
      },
    );

    expect(res.status).toBe("error");
    expect(res.error).toContain("npm http loglevel=http");
    expect(res.error).toContain("ERR_FAKE_NPX_DOWNLOAD_FAILED");
    expect(res.error).toContain("Custom Command");
    expect(progressDetails.some((d) => d.includes("loglevel=http"))).toBe(true);
  });
});
