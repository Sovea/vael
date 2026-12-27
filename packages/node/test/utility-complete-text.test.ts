import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isProcessGroupAlive } from "../src/process-groups.js";
import { AcpRegistryManager } from "../src/providers/acp/registry.js";
import { AcpAgentAdapter } from "../src/providers/acp/runner.js";

/**
 * Tiny fake ACP agent script to test `AcpAgentAdapter.completeText` end-to-end:
 * - Reports its PID, cwd, mcpServers count, and permission refusal outcome
 * - Streams both thought and assistant chunks so we verify only assistant text is collected
 * - Supports warm process reuse across multiple `session/new` + `session/prompt` calls
 * - Supports hang/timeout simulation for eviction tests
 */
const FAKE_UTILITY_ACP_SCRIPT = `
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextReqId = 1;
const pending = new Map();
let sessionSeq = 0;

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

function requestClient(method, params) {
  const id = "u-" + nextReqId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params });
  });
}

const sessionMeta = new Map();
let receivedClientCapabilities = null;
const closedSessions = [];

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (msg.id !== undefined && msg.method === undefined) {
    const entry = pending.get(msg.id);
    if (entry) {
      pending.delete(msg.id);
      if (msg.error) entry.reject(msg.error);
      else entry.resolve(msg.result);
    }
    return;
  }

  const { id, method, params } = msg;

  if (method === "initialize") {
    receivedClientCapabilities = params?.clientCapabilities ?? null;
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion ?? 1,
        agentInfo: { name: "fake-utility-acp", version: "1.0.0" },
        agentCapabilities: {
          sessionCapabilities: {
            close: {},
          },
        },
      },
    });
    return;
  }

  if (method === "session/new") {
    const sessionId = "usess-" + ++sessionSeq;
    sessionMeta.set(sessionId, {
      cwd: params?.cwd ?? "",
      mcpCount: Array.isArray(params?.mcpServers) ? params.mcpServers.length : -1,
      options: {},
    });
    send({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId,
        configOptions: [
          {
            id: "thought_level",
            name: "Reasoning",
            category: "thought_level",
            currentValue: "high",
            options: [
              { value: "low", name: "Low" },
              { value: "high", name: "High" },
            ],
          },
        ],
      },
    });
    return;
  }

  if (method === "session/set_config_option") {
    const meta = sessionMeta.get(params?.sessionId);
    if (meta && params?.configId) {
      meta.options[params.configId] = params.value;
    }
    // Simulate a v1 agent emitting a setup-phase fallback notice as an assistant chunk
    // during model/option switching — completeText must ignore setup-phase updates.
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: params?.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: "\\n\\n> **Auto mode unavailable:** setup notice should not leak\\n\\n",
          },
        },
      },
    });
    send({ jsonrpc: "2.0", id, result: { configOptions: [] } });
    return;
  }

  if (method === "session/close") {
    if (params?.sessionId) {
      closedSessions.push(params.sessionId);
    }
    send({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "session/prompt") {
    const sessionId = params?.sessionId;
    const meta = sessionMeta.get(sessionId) ?? { cwd: "", mcpCount: -1, options: {} };
    const text = params?.prompt?.[0]?.text ?? "";

    if (text.includes("SIMULATE_TIMEOUT")) {
      // Never reply so the adapter timeout + eviction path triggers
      return;
    }

    let permOutcome = "none";
    if (text.includes("TRY_TOOL")) {
      const resp = await requestClient("session/request_permission", {
        sessionId,
        toolCall: { toolCallId: "tc-1", title: "Run shell", kind: "execute" },
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" },
          { optionId: "reject", name: "Reject", kind: "reject_once" },
        ],
      });
      permOutcome = resp?.outcome?.optionId ?? resp?.outcome?.outcome ?? "unknown";
    }

    // Late update from another pooled session must be ignored by sessionId filtering
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "usess-stale-other",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "STALE_SESSION_SHOULD_NOT_LEAK" },
        },
      },
    });

    // Structured notice update must also be ignored
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "notice",
          severity: "warning",
          title: "Auto mode unavailable",
        },
      },
    });

    // Thought chunk must be ignored by completeText
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "INTERNAL_THOUGHT_SHOULD_NOT_LEAK" },
        },
      },
    });

    const reply = JSON.stringify({
      pid: process.pid,
      sessionId,
      cwd: meta.cwd,
      mcpCount: meta.mcpCount,
      options: meta.options,
      permOutcome,
      clientCapabilities: receivedClientCapabilities,
      closedSessions: [...closedSessions],
    });

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: reply },
        },
      },
    });

    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
  }
});
`;

describe("AcpAgentAdapter.completeText & warm utility pool", () => {
  let tmpRoot: string;
  let dataDir: string;
  let utilityCwd: string;
  let fakeScriptPath: string;
  let adapter: AcpAgentAdapter;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-util-acp-"));
    dataDir = path.join(tmpRoot, "data");
    utilityCwd = path.join(tmpRoot, "empty-utility-cwd");
    fakeScriptPath = path.join(tmpRoot, "fake-utility-acp.mjs");
    await writeFile(fakeScriptPath, FAKE_UTILITY_ACP_SCRIPT, "utf8");

    const registry = new AcpRegistryManager(dataDir, {
      registryUrl: "http://127.0.0.1:1/unreachable.json",
    });
    adapter = new AcpAgentAdapter(registry, { utilityCwd, utilityIdleTtlMs: 30_000 });
  });

  afterEach(async () => {
    await adapter.disposeUtilityPool();
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("runs in an isolated empty cwd with zero MCP servers, denies tools, filters thoughts, and reuses the warm process", async () => {
    const first = await adapter.completeText({
      agentId: "custom-fake-util",
      model: "gemini-2.5-flash-lite",
      prompt: "TRY_TOOL summarize this task",
      providerOptions: { thought_level: "low" },
      commandOverride: process.execPath,
      argsOverride: [fakeScriptPath],
    });

    expect(first.text).not.toContain("INTERNAL_THOUGHT_SHOULD_NOT_LEAK");
    expect(first.text).not.toContain("Auto mode unavailable");
    expect(first.text).not.toContain("STALE_SESSION_SHOULD_NOT_LEAK");
    const parsed1 = JSON.parse(first.text) as {
      pid: number;
      sessionId: string;
      cwd: string;
      mcpCount: number;
      options: Record<string, string>;
      permOutcome: string;
      clientCapabilities: { session?: { notices?: Record<string, unknown> } } | null;
      closedSessions: string[];
    };
    expect(parsed1.cwd).toBe(utilityCwd);
    expect(parsed1.mcpCount).toBe(0);
    expect(parsed1.permOutcome).toBe("reject");
    expect(parsed1.options.thought_level).toBe("low");
    expect(parsed1.clientCapabilities?.session?.notices).toEqual({});
    expect(await readdir(utilityCwd)).toEqual([]);

    // Second call with same agent/env should reuse the warm ACP child process (same PID, new session)
    // and observe that the previous utility session was closed cleanly.
    const second = await adapter.completeText({
      agentId: "custom-fake-util",
      model: "gemini-2.5-flash-lite",
      prompt: "second summary",
      providerOptions: { thought_level: "low" },
      commandOverride: process.execPath,
      argsOverride: [fakeScriptPath],
    });
    const parsed2 = JSON.parse(second.text) as {
      pid: number;
      sessionId: string;
      closedSessions: string[];
    };
    expect(parsed2.pid).toBe(parsed1.pid);
    expect(parsed2.sessionId).not.toBe(parsed1.sessionId);
    expect(parsed2.closedSessions).toContain(parsed1.sessionId);

    // Disposing the utility pool tears down the warm child process cleanly
    await adapter.disposeUtilityPool();
    expect(isProcessGroupAlive(parsed1.pid)).toBe(false);
  });

  it("evicts and disposes the warm process when a completion times out", async () => {
    const warmup = await adapter.completeText({
      agentId: "custom-fake-util",
      prompt: "warmup",
      commandOverride: process.execPath,
      argsOverride: [fakeScriptPath],
    });
    const warmPid = (JSON.parse(warmup.text) as { pid: number }).pid;

    await expect(
      adapter.completeText({
        agentId: "custom-fake-util",
        prompt: "SIMULATE_TIMEOUT",
        commandOverride: process.execPath,
        argsOverride: [fakeScriptPath],
        timeoutMs: 2_000,
      }),
    ).rejects.toThrow(/timed out/i);

    // The timed-out process must have been evicted and replaced on the next call
    const afterRecovery = await adapter.completeText({
      agentId: "custom-fake-util",
      prompt: "fresh after timeout",
      commandOverride: process.execPath,
      argsOverride: [fakeScriptPath],
    });
    const nextPid = (JSON.parse(afterRecovery.text) as { pid: number }).pid;
    expect(nextPid).not.toBe(warmPid);
  });
});
