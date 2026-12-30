import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { NodeExecuteRunRequest, NormalizedRunEvent } from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isProcessGroupAlive } from "../src/process-groups.js";
import { AcpRegistryManager } from "../src/providers/acp/registry.js";
import { AcpAgentAdapter } from "../src/providers/acp/runner.js";

/**
 * Fake stdio ACP v2 agent designed to verify interactive warm-session pooling:
 * - Tracks spawn PID, session/new vs session/resume calls, prompt turn count per process,
 *   set_config_option calls, and dynamic `--run-token-file` contents read during each prompt.
 * - Supports FAIL_SECOND_PROMPT=1 to verify transparent cold fallback when a provider rejects
 *   reusing a warm session.
 */
const FAKE_WARM_ACP_SCRIPT = `
import { readFileSync } from "node:fs";
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let currentModel = "fake-fast";
let tokenFilePath = null;
let promptCount = 0;

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

function modelConfigOption() {
  return {
    id: "model",
    name: "Model",
    category: "model",
    currentValue: currentModel,
    options: [
      { value: "fake-fast", name: "Fake Fast" },
      { value: "fake-pro", name: "Fake Pro" },
    ],
  };
}

function captureTokenFile(mcpServers) {
  if (!Array.isArray(mcpServers)) return;
  for (const s of mcpServers) {
    if (!s || !Array.isArray(s.args)) continue;
    const idx = s.args.indexOf("--run-token-file");
    if (idx !== -1 && typeof s.args[idx + 1] === "string") {
      tokenFilePath = s.args[idx + 1];
    }
  }
}

rl.on("line", async (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = req;

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2",
        agentInfo: { name: "WarmFakeAgent", version: "1.0.0" },
      },
    });
    return;
  }

  if (method === "session/new") {
    captureTokenFile(params?.mcpServers);
    send({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId: "sess_warm_1",
        configOptions: [modelConfigOption()],
      },
    });
    return;
  }

  if (method === "session/resume") {
    captureTokenFile(params?.mcpServers);
    send({
      jsonrpc: "2.0",
      id,
      result: {
        sessionId: params?.sessionId || "sess_warm_1",
        configOptions: [modelConfigOption()],
      },
    });
    return;
  }

  if (method === "session/set_config_option") {
    if (params?.configId === "model" && (params.value === "fake-fast" || params.value === "fake-pro")) {
      currentModel = params.value;
    }
    send({
      jsonrpc: "2.0",
      id,
      result: {
        configOptions: [modelConfigOption()],
      },
    });
    return;
  }

  if (method === "session/prompt") {
    promptCount += 1;
    const text = params?.prompt?.[0]?.text ?? "";
    if (process.env.FAIL_SECOND_PROMPT === "1" && promptCount >= 2) {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32099, message: "Warm session does not support second prompt" },
      });
      return;
    }

    if (text.includes("ASK_PERM")) {
      const permReqId = 900 + promptCount;
      send({
        jsonrpc: "2.0",
        id: permReqId,
        method: "session/request_permission",
        params: {
          sessionId: params.sessionId,
          toolCall: { toolCallId: "tc_1", title: "Run command", kind: "execute" },
          options: [
            { optionId: "opt_allow", name: "Allow", kind: "allow_once" },
            { optionId: "opt_reject", name: "Reject", kind: "reject_once" },
          ],
        },
      });
      const permResp = await new Promise((resolve) => {
        const onLine = (respLine) => {
          try {
            const parsed = JSON.parse(respLine);
            if (parsed.id === permReqId) {
              rl.off("line", onLine);
              resolve(parsed.result);
            }
          } catch {}
        };
        rl.on("line", onLine);
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "perm=" + (permResp?.outcome?.optionId ?? "none") },
          },
        },
      });
    }

    if (text.includes("HOLD_UNTIL_CANCEL")) {
      return;
    }

    let tokenNow = "none";
    if (tokenFilePath) {
      try {
        tokenNow = readFileSync(tokenFilePath, "utf8").trim() || "empty";
      } catch {
        tokenNow = "missing";
      }
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: JSON.stringify({
              pid: process.pid,
              promptCount,
              prompt: text,
              model: currentModel,
              token: tokenNow,
              tokenFilePath,
              hasEnvToken: Boolean(process.env.VAEL_RUN_TOKEN),
            }),
          },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id,
      result: { stopReason: "end_turn" },
    });
    return;
  }

  if (method === "session/cancel") {
    return;
  }

  if (id !== undefined) {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
  }
});
`;

async function waitUntil(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("AcpAgentAdapter interactive short-TTL warm session pool", () => {
  let tmpRoot: string;
  let dataDir: string;
  let fakeAgentPath: string;
  const adaptersToDispose: AcpAgentAdapter[] = [];

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-warm-acp-"));
    dataDir = path.join(tmpRoot, "data");
    await writeFile(path.join(tmpRoot, "keep"), "ok", "utf8");
    fakeAgentPath = path.join(tmpRoot, "fake-warm-acp.mjs");
    await writeFile(fakeAgentPath, FAKE_WARM_ACP_SCRIPT, "utf8");
  });

  afterEach(async () => {
    while (adaptersToDispose.length > 0) {
      await adaptersToDispose.pop()?.disposeWarmPools();
    }
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  function createAdapter(options?: {
    interactiveIdleTtlMs?: number;
    interactivePoolMaxSize?: number;
  }): AcpAgentAdapter {
    const registry = new AcpRegistryManager(dataDir, {
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
    });
    const adapter = new AcpAgentAdapter(registry, {
      utilityCwd: path.join(tmpRoot, "utility-cwd"),
      mcpTokenDir: path.join(tmpRoot, "mcp-tokens"),
      interactiveIdleTtlMs: options?.interactiveIdleTtlMs ?? 60_000,
      interactivePoolMaxSize: options?.interactivePoolMaxSize ?? 4,
    });
    adaptersToDispose.push(adapter);
    return adapter;
  }

  function makeRequest(overrides: Partial<NodeExecuteRunRequest> = {}): NodeExecuteRunRequest {
    const runToken = overrides.env?.VAEL_RUN_TOKEN ?? "tok_turn_1";
    return {
      taskId: "tsk_warm_1",
      runId: "run_1",
      dispatchId: "disp_1",
      alias: "lead",
      agentId: "fake-warm",
      model: "fake-fast",
      cwdScope: ".",
      prompt: "Turn 1",
      permissionMode: "auto_edits",
      readOnly: false,
      providerOptions: {},
      resumeProviderSessionId: null,
      forkFromSessionId: null,
      forkCursorId: null,
      forkFallbackContextMd: null,
      deltaContextMd: null,
      env: {
        VAEL_TASK_ID: overrides.taskId ?? "tsk_warm_1",
        VAEL_RUN_ID: overrides.runId ?? "run_1",
        VAEL_DISPATCH_ID: overrides.dispatchId ?? "disp_1",
        VAEL_RUN_TOKEN: runToken,
      },
      hostEnv: {},
      commandOverride: process.execPath,
      argsOverride: [fakeAgentPath],
      mcpServers: [
        {
          name: "vael",
          command: process.execPath,
          args: [
            "/fake/vael-mcp.js",
            "--hub-url",
            "http://127.0.0.1:4319",
            "--run-token",
            runToken,
          ],
          env: {},
        },
      ],
      ...overrides,
    };
  }

  function parseAgentPayload(events: NormalizedRunEvent[]): {
    pid: number;
    promptCount: number;
    prompt: string;
    model: string;
    token: string;
    tokenFilePath: string | null;
    hasEnvToken: boolean;
  } {
    const chunk = events.find(
      (e): e is Extract<NormalizedRunEvent, { kind: "delta" }> =>
        e.kind === "delta" && e.channel === "assistant" && e.text.startsWith("{"),
    );
    if (!chunk) {
      throw new Error(`Expected JSON delta event, got: ${JSON.stringify(events)}`);
    }
    return JSON.parse(chunk.text);
  }

  it.each([
    ["fake-warm", "unphased"],
    ["codex-acp", "phased"],
  ])("keeps %s bot instructions and reply mode on a warm turn", async (agentId, replyMode) => {
    const adapter = createAdapter();
    async function turn(index: number, botInstructions: string) {
      const events: NormalizedRunEvent[] = [];
      await adapter.execute({
        nodeId: "node_local",
        request: makeRequest({
          agentId,
          runId: `run_${index}`,
          dispatchId: `disp_${index}`,
          prompt: `Turn ${index}`,
          botReplyPhases: true,
          botInstructions,
          resumeProviderSessionId: index === 1 ? null : "sess_warm_1",
        }),
        resolvedCwd: tmpRoot,
        onEvent: (event) => {
          events.push(event);
        },
      });
      expect(events.find((event) => event.kind === "started")).toMatchObject({ replyMode });
      const payload = parseAgentPayload(events);
      expect(payload.prompt).toContain(
        `<bot_instructions>\n${botInstructions}\n</bot_instructions>`,
      );
      return payload;
    }
    const first = await turn(1, "Be concise.");
    expect(await turn(2, "Be concise.")).toMatchObject({ pid: first.pid, promptCount: 2 });
    expect((await turn(3, "Show details.")).pid).not.toBe(first.pid);
  });

  it("reuses warm ACP process across turns, rotates dynamic MCP token file, truncates while idle, and handles model & permission changes", async () => {
    const adapter = createAdapter();

    // Turn 1: cold spawn
    const ev1: NormalizedRunEvent[] = [];
    await adapter.execute({
      nodeId: "node_local",
      request: makeRequest({
        runId: "run_1",
        dispatchId: "disp_1",
        env: { VAEL_TASK_ID: "tsk_warm_1", VAEL_RUN_TOKEN: "tok_turn_1" },
      }),
      resolvedCwd: tmpRoot,
      onEvent: (e) => {
        ev1.push(e);
      },
    });
    const p1 = parseAgentPayload(ev1);
    expect(p1.promptCount).toBe(1);
    expect(p1.model).toBe("fake-fast");
    expect(p1.token).toBe("tok_turn_1");
    expect(p1.hasEnvToken).toBe(false);
    expect(p1.tokenFilePath).toBeTruthy();
    expect(adapter.getInteractivePoolSize()).toBe(1);

    // While parked idle, the token file MUST be truncated to empty so MCP calls fail closed.
    const idleContent = await readFile(p1.tokenFilePath as string, "utf8");
    expect(idleContent).toBe("");

    // Turn 2: warm hit with rotated run token + model switch
    const ev2: NormalizedRunEvent[] = [];
    await adapter.execute({
      nodeId: "node_local",
      request: makeRequest({
        runId: "run_2",
        dispatchId: "disp_2",
        model: "fake-pro",
        resumeProviderSessionId: "sess_warm_1",
        env: { VAEL_TASK_ID: "tsk_warm_1", VAEL_RUN_TOKEN: "tok_turn_2" },
      }),
      resolvedCwd: tmpRoot,
      onEvent: (e) => {
        ev2.push(e);
      },
    });
    const p2 = parseAgentPayload(ev2);
    expect(p2.pid).toBe(p1.pid);
    expect(p2.promptCount).toBe(2);
    expect(p2.model).toBe("fake-pro");
    expect(p2.token).toBe("tok_turn_2");
    expect(ev2.find((e) => e.kind === "started")).toMatchObject({
      providerSessionId: "sess_warm_1",
      sessionContinuity: "resumed",
    });
    expect(await readFile(p1.tokenFilePath as string, "utf8")).toBe("");

    // Turn 3: warm hit with permissionMode changed to full_auto -> auto-approves without prompting
    const ev3: NormalizedRunEvent[] = [];
    let permissionPrompted = false;
    await adapter.execute({
      nodeId: "node_local",
      request: makeRequest({
        runId: "run_3",
        dispatchId: "disp_3",
        model: "fake-pro",
        prompt: "ASK_PERM run now",
        permissionMode: "full_auto",
        resumeProviderSessionId: "sess_warm_1",
        env: { VAEL_TASK_ID: "tsk_warm_1", VAEL_RUN_TOKEN: "tok_turn_3" },
      }),
      resolvedCwd: tmpRoot,
      onEvent: (e) => {
        ev3.push(e);
      },
      onPermissionRequest: () => {
        permissionPrompted = true;
      },
    });
    const p3 = parseAgentPayload(ev3);
    expect(p3.pid).toBe(p1.pid);
    expect(p3.promptCount).toBe(3);
    expect(permissionPrompted).toBe(false);
    expect(ev3.some((e) => e.kind === "delta" && e.text === "perm=opt_allow")).toBe(true);

    // Evicting the task disposes the warm child process and removes its token file
    await adapter.evictTaskSessions("tsk_warm_1");
    expect(adapter.getInteractivePoolSize()).toBe(0);
    expect(isProcessGroupAlive(p1.pid)).toBe(false);
    await expect(readFile(p1.tokenFilePath as string, "utf8")).rejects.toThrow();
  });

  it("enforces LRU max pool size and short TTL eviction automatically", async () => {
    const adapter = createAdapter({ interactiveIdleTtlMs: 60_000, interactivePoolMaxSize: 2 });

    const runTask = async (taskId: string) => {
      const events: NormalizedRunEvent[] = [];
      await adapter.execute({
        nodeId: "node_local",
        request: makeRequest({
          taskId,
          runId: `run_${taskId}`,
          dispatchId: `disp_${taskId}`,
          env: { VAEL_TASK_ID: taskId, VAEL_RUN_TOKEN: `tok_${taskId}` },
        }),
        resolvedCwd: tmpRoot,
        onEvent: (e) => {
          events.push(e);
        },
      });
      return parseAgentPayload(events).pid;
    };

    const pid1 = await runTask("tsk_lru_1");
    await new Promise((r) => setTimeout(r, 15));
    const pid2 = await runTask("tsk_lru_2");
    await new Promise((r) => setTimeout(r, 15));
    expect(adapter.getInteractivePoolSize()).toBe(2);

    // Parking a 3rd task evicts the least-recently-used task (tsk_lru_1)
    const pid3 = await runTask("tsk_lru_3");
    expect(adapter.getInteractivePoolSize()).toBe(2);
    expect(pid3).not.toBe(pid1);
    expect(pid3).not.toBe(pid2);
    await waitUntil(() => !isProcessGroupAlive(pid1), 4_000);
    expect(isProcessGroupAlive(pid2)).toBe(true);
    expect(isProcessGroupAlive(pid3)).toBe(true);

    // Short TTL adapter evicts automatically after idle expiry
    const shortTtlAdapter = createAdapter({ interactiveIdleTtlMs: 120, interactivePoolMaxSize: 2 });
    const evTtl: NormalizedRunEvent[] = [];
    await shortTtlAdapter.execute({
      nodeId: "node_local",
      request: makeRequest({ taskId: "tsk_ttl", runId: "run_ttl", dispatchId: "disp_ttl" }),
      resolvedCwd: tmpRoot,
      onEvent: (e) => {
        evTtl.push(e);
      },
    });
    const ttlPid = parseAgentPayload(evTtl).pid;
    expect(shortTtlAdapter.getInteractivePoolSize()).toBe(1);
    await waitUntil(
      () => shortTtlAdapter.getInteractivePoolSize() === 0 && !isProcessGroupAlive(ttlPid),
      4_000,
    );
  });

  it("transparently falls back to a cold spawn if a warm session rejects a second prompt before streaming", async () => {
    const adapter = createAdapter();

    const ev1: NormalizedRunEvent[] = [];
    await adapter.execute({
      nodeId: "node_local",
      request: makeRequest({
        runId: "run_fb_1",
        dispatchId: "disp_fb_1",
        hostEnv: { FAIL_SECOND_PROMPT: "1" },
      }),
      resolvedCwd: tmpRoot,
      onEvent: (e) => {
        ev1.push(e);
      },
    });
    const p1 = parseAgentPayload(ev1);
    expect(adapter.getInteractivePoolSize()).toBe(1);

    // Turn 2 tries the warm process, gets rejected before any body events, and self-heals via cold resume
    const ev2: NormalizedRunEvent[] = [];
    await adapter.execute({
      nodeId: "node_local",
      request: makeRequest({
        runId: "run_fb_2",
        dispatchId: "disp_fb_2",
        resumeProviderSessionId: "sess_warm_1",
        hostEnv: { FAIL_SECOND_PROMPT: "1" },
        env: { VAEL_TASK_ID: "tsk_warm_1", VAEL_RUN_TOKEN: "tok_fb_2" },
      }),
      resolvedCwd: tmpRoot,
      onEvent: (e) => {
        ev2.push(e);
      },
    });
    const p2 = parseAgentPayload(ev2);
    expect(p2.pid).not.toBe(p1.pid);
    expect(p2.promptCount).toBe(1);
    expect(p2.token).toBe("tok_fb_2");
    expect(ev2.at(-1)?.kind).toBe("finished");
    await waitUntil(() => !isProcessGroupAlive(p1.pid), 4_000);
  });

  it("never parks cancelled runs", async () => {
    const adapter = createAdapter();
    let startedPgid = 0;
    const runPromise = adapter.execute({
      nodeId: "node_local",
      request: makeRequest({
        runId: "run_cancel",
        dispatchId: "disp_cancel",
        prompt: "HOLD_UNTIL_CANCEL",
      }),
      resolvedCwd: tmpRoot,
      onEvent: (e) => {
        if (e.kind === "started" && e.pgid) startedPgid = e.pgid;
      },
    });

    await waitUntil(() => startedPgid > 0, 4_000);
    await adapter.cancel("run_cancel");
    await expect(runPromise).rejects.toThrow();
    expect(adapter.getInteractivePoolSize()).toBe(0);
    await waitUntil(() => !isProcessGroupAlive(startedPgid), 4_000);
  });
});
