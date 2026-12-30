import { mkdir, mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type {
  NodeAckRunEventsRequest,
  NodeDrainResult,
  NodeExecuteRunRequest,
  NodeManagedRunSummary,
  NodeReattachRunResult,
  NormalizedRunEvent,
} from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import { MockProviderAdapter } from "../src/providers/mock.js";
import { computeReconnectDelayMs, VaelNodeWsClient } from "../src/remote-client.js";
import { waitUntil } from "./helpers.js";

interface FakeHubNotification {
  method: string;
  params: Record<string, unknown>;
}

interface FakeHub {
  url: string;
  notifications: FakeHubNotification[];
  registrations: Array<{ draining?: boolean; activeRuns?: NodeManagedRunSummary[] }>;
  callNode: <T = unknown>(method: string, params?: unknown) => Promise<T>;
  dropCurrentSocket: (code?: number) => Promise<void>;
  close: () => Promise<void>;
}

async function startFakeHub(): Promise<FakeHub> {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  const notifications: FakeHubNotification[] = [];
  const registrations: Array<{ draining?: boolean; activeRuns?: NodeManagedRunSummary[] }> = [];
  let activeSocket: WebSocket | null = null;
  let nextRpcId = 100;
  const pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (err: Error & { rpcError?: unknown }) => void }
  >();

  await new Promise<void>((resolve) => {
    wss.once("listening", () => resolve());
  });

  wss.on("connection", (ws) => {
    activeSocket = ws;
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
        result?: unknown;
        error?: { code: number; message: string; data?: unknown };
      };

      if (msg.method === "node.register" && typeof msg.id === "number") {
        registrations.push({
          draining: Boolean(msg.params?.draining),
          activeRuns: (msg.params?.activeRuns as NodeManagedRunSummary[] | undefined) ?? [],
        });
        ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }));
        return;
      }

      if (msg.method) {
        notifications.push({ method: msg.method, params: msg.params ?? {} });
        return;
      }

      if (typeof msg.id === "number") {
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        if (msg.error) {
          const err = new Error(msg.error.message) as Error & { rpcError?: unknown };
          err.rpcError = msg.error;
          entry.reject(err);
        } else {
          entry.resolve(msg.result);
        }
      }
    });

    ws.on("close", () => {
      if (activeSocket === ws) {
        activeSocket = null;
      }
    });
  });

  const addr = wss.address() as AddressInfo;

  return {
    url: `ws://127.0.0.1:${addr.port}`,
    notifications,
    registrations,
    callNode<T = unknown>(method: string, params: unknown = {}): Promise<T> {
      const sock = activeSocket;
      if (!sock || sock.readyState !== sock.OPEN) {
        return Promise.reject(new Error("Fake hub has no open node socket"));
      }
      const id = nextRpcId++;
      return new Promise<T>((resolve, reject) => {
        pending.set(id, {
          resolve: (val) => resolve(val as T),
          reject,
        });
        sock.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      });
    },
    async dropCurrentSocket(code = 1012): Promise<void> {
      const sock = activeSocket;
      if (!sock) return;
      await new Promise<void>((resolve) => {
        sock.once("close", () => resolve());
        sock.close(code);
      });
    },
    async close(): Promise<void> {
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}

function createGate(): { promise: Promise<void>; release: () => void } {
  let release: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function makeRunRequest(overrides: Partial<NodeExecuteRunRequest> = {}): NodeExecuteRunRequest {
  return {
    taskId: "task_remote_1",
    runId: "run_1",
    dispatchId: "disp_1",
    agentId: "mock",
    model: "default",
    alias: "worker",
    cwdScope: ".",
    prompt: "hello from test",
    resumeProviderSessionId: null,
    deltaContextMd: null,
    permissionMode: "auto_edits",
    readOnly: false,
    providerOptions: {},
    hostEnv: {},
    mcpServers: [],
    env: {},
    ...overrides,
  };
}

describe("computeReconnectDelayMs", () => {
  it("clamps negative/fractional inputs, guards against exponent overflow, and bounds default jitter", () => {
    expect(
      computeReconnectDelayMs({
        attempt: -5,
        baseDelayMs: 1_000,
        maxDelayMs: 10_000,
        random: () => 1,
      }),
    ).toBe(1_000);

    // Fractional attempt floors down (2.9 -> 2 -> 1000 * 4 = 4000)
    expect(
      computeReconnectDelayMs({
        attempt: 2.9,
        baseDelayMs: 1_000,
        maxDelayMs: 10_000,
        random: () => 1,
      }),
    ).toBe(4_000);

    // Extreme attempt must not produce NaN or Infinity
    const extreme = computeReconnectDelayMs({
      attempt: 1_000,
      baseDelayMs: 1_500,
      maxDelayMs: 30_000,
      random: () => 1,
    });
    expect(Number.isFinite(extreme)).toBe(true);
    expect(extreme).toBe(30_000);

    // Out-of-range random values are clamped to [0, 1]
    expect(
      computeReconnectDelayMs({
        attempt: 1,
        baseDelayMs: 1_000,
        maxDelayMs: 10_000,
        random: () => -0.5,
      }),
    ).toBe(0);
    expect(
      computeReconnectDelayMs({
        attempt: 1,
        baseDelayMs: 1_000,
        maxDelayMs: 10_000,
        random: () => 5,
      }),
    ).toBe(2_000);

    // Negative base/max delays clamp to 0
    expect(
      computeReconnectDelayMs({
        attempt: 3,
        baseDelayMs: -100,
        maxDelayMs: 5_000,
        random: () => 1,
      }),
    ).toBe(0);
    expect(
      computeReconnectDelayMs({
        attempt: 3,
        baseDelayMs: 1_000,
        maxDelayMs: -50,
        random: () => 1,
      }),
    ).toBe(0);

    // Default Math.random stays within [0, ceiling)
    for (let i = 0; i < 20; i += 1) {
      const delay = computeReconnectDelayMs({ attempt: 2, baseDelayMs: 500, maxDelayMs: 4_000 });
      expect(delay).toBeGreaterThanOrEqual(0);
      expect(delay).toBeLessThanOrEqual(2_000);
    }
  });
});

describe("VaelNodeWsClient managed-run bookkeeping", () => {
  let tmpRoot: string;
  let dataDir: string;
  let hub: FakeHub;
  let client: VaelNodeWsClient | null = null;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-node-ws-"));
    dataDir = path.join(tmpRoot, "node-data");
    await mkdir(dataDir, { recursive: true });
    hub = await startFakeHub();
  });

  afterEach(async () => {
    if (client) {
      await client.disconnect();
      client = null;
    }
    await hub.close();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("deduplicates startManagedRun for identical (runId, dispatchId) and starts fresh for a new dispatchId", async () => {
    const mockAdapter = new MockProviderAdapter();
    const { promise: gate, release: releaseFirstRun } = createGate();

    mockAdapter.setHandler(async (ctx) => {
      await ctx.onEvent({
        kind: "delta",
        channel: "assistant",
        text: `run:${ctx.request.dispatchId}`,
      });
      if (ctx.request.dispatchId === "disp_1") {
        await gate;
      }
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn" });
    });

    client = new VaelNodeWsClient({
      nodeId: "node_test_1",
      dataDir,
      hubWsUrl: hub.url,
      enableMockAgent: true,
      mockAdapter,
      autoReconnect: false,
    });
    await client.connect();

    const req = makeRunRequest({ runId: "run_idem", dispatchId: "disp_1" });
    const first = await hub.callNode<{ accepted: boolean }>("node.startRun", req);
    expect(first).toEqual({ accepted: true });

    // Second startRun with the exact same (runId, dispatchId) while running is idempotent
    const second = await hub.callNode<{ accepted: boolean }>("node.startRun", req);
    expect(second).toEqual({ accepted: true });
    expect(mockAdapter.traces).toHaveLength(1);
    expect(client.getActiveRunCount()).toBe(1);

    releaseFirstRun();
    await waitUntil(() => client?.getActiveRunCount() === 0);

    // Even after finishing, same (runId, dispatchId) remains idempotent
    const third = await hub.callNode<{ accepted: boolean }>("node.startRun", req);
    expect(third).toEqual({ accepted: true });
    expect(mockAdapter.traces).toHaveLength(1);

    // A new dispatchId for the same runId starts a fresh execution
    const retry = await hub.callNode<{ accepted: boolean }>(
      "node.startRun",
      makeRunRequest({ runId: "run_idem", dispatchId: "disp_2" }),
    );
    expect(retry).toEqual({ accepted: true });
    await waitUntil(() => mockAdapter.traces.length === 2 && client?.getActiveRunCount() === 0);
  });

  it("numbers events sequentially, trims buffers monotonically on ackManagedRunEvents, and replays unacked events on reattach", async () => {
    const mockAdapter = new MockProviderAdapter();
    const { promise: gate, release: releaseRun } = createGate();

    mockAdapter.setHandler(async (ctx) => {
      // Event seq 1 is "started" emitted by MockProviderAdapter before handler
      await ctx.onEvent({ kind: "delta", channel: "assistant", text: "chunk-1" }); // seq 2
      await ctx.onEvent({ kind: "delta", channel: "assistant", text: "chunk-2" }); // seq 3
      await ctx.onPermissionRequest?.({
        requestId: "perm_1",
        taskId: ctx.request.taskId,
        runId: ctx.request.runId,
        nodeId: ctx.nodeId,
        toolTitle: "Run tests",
        toolKind: "execute",
        options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        createdAt: Date.now(),
      });
      await gate;
      await ctx.onEvent({ kind: "delta", channel: "assistant", text: "chunk-3" }); // seq 4
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn" }); // seq 5
    });

    client = new VaelNodeWsClient({
      nodeId: "node_seq",
      dataDir,
      hubWsUrl: hub.url,
      enableMockAgent: true,
      mockAdapter,
      autoReconnect: false,
    });
    await client.connect();

    await hub.callNode(
      "node.startRun",
      makeRunRequest({ runId: "run_seq", dispatchId: "disp_seq" }),
    );

    // Wait until seq 3 + permission request are emitted
    await waitUntil(() => {
      const summaries = client?.getManagedRunSummaries() ?? [];
      return summaries[0]?.latestEventSeq === 3 && summaries[0].pendingPermissions.length === 1;
    });

    // Reattach from seq 0 returns events 1, 2, 3 and pending permission
    const reattachAll = await hub.callNode<NodeReattachRunResult>("node.reattachRun", {
      runId: "run_seq",
      dispatchId: "disp_seq",
      afterEventSeq: 0,
    });
    expect(reattachAll.found).toBe(true);
    expect(reattachAll.status).toBe("running");
    expect(reattachAll.latestEventSeq).toBe(3);
    expect(reattachAll.events.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(reattachAll.pendingPermissions.map((p) => p.requestId)).toEqual(["perm_1"]);

    // Ack up to seq 2 -> trims events 1 and 2, keeps seq 3
    await hub.callNode("node.ackRunEvents", {
      runId: "run_seq",
      dispatchId: "disp_seq",
      ackedSeq: 2,
      terminalAck: false,
    } satisfies NodeAckRunEventsRequest);

    // Out-of-order lower ack (seq 1) must not regress ackedSeq
    await hub.callNode("node.ackRunEvents", {
      runId: "run_seq",
      dispatchId: "disp_seq",
      ackedSeq: 1,
      terminalAck: false,
    } satisfies NodeAckRunEventsRequest);

    // Mismatched dispatchId ack must be ignored
    await hub.callNode("node.ackRunEvents", {
      runId: "run_seq",
      dispatchId: "wrong_disp",
      ackedSeq: 999,
      terminalAck: false,
    } satisfies NodeAckRunEventsRequest);

    // terminalAck while still running must NOT delete the run
    await hub.callNode("node.ackRunEvents", {
      runId: "run_seq",
      dispatchId: "disp_seq",
      ackedSeq: 2,
      terminalAck: true,
    } satisfies NodeAckRunEventsRequest);

    const summaryMid = client.getManagedRunSummaries()[0];
    expect(summaryMid?.ackedEventSeq).toBe(2);

    // Reattach with afterEventSeq: 0 only sees unacked event seq 3 (1 and 2 were trimmed)
    const afterTrim = await hub.callNode<NodeReattachRunResult>("node.reattachRun", {
      runId: "run_seq",
      dispatchId: "disp_seq",
      afterEventSeq: 0,
    });
    expect(afterTrim.events.map((e) => e.seq)).toEqual([3]);

    // Unknown runId or mismatched dispatchId returns found: false, status: "missing"
    const missing = await hub.callNode<NodeReattachRunResult>("node.reattachRun", {
      runId: "run_seq",
      dispatchId: "wrong_disp",
      afterEventSeq: 0,
    });
    expect(missing).toEqual({
      found: false,
      status: "missing",
      latestEventSeq: 0,
      events: [],
      pendingPermissions: [],
      pendingElicitations: [],
    });

    // Finish run -> emits seq 4 and 5 and clears pendingPermissions
    releaseRun();
    await waitUntil(() => client?.getActiveRunCount() === 0);

    const reattachAfterFinish = await hub.callNode<NodeReattachRunResult>("node.reattachRun", {
      runId: "run_seq",
      dispatchId: "disp_seq",
      afterEventSeq: 3,
    });
    expect(reattachAfterFinish.found).toBe(true);
    expect(reattachAfterFinish.status).toBe("finished");
    expect(reattachAfterFinish.latestEventSeq).toBe(5);
    expect(reattachAfterFinish.events.map((e) => e.seq)).toEqual([4, 5]);
    expect(reattachAfterFinish.pendingPermissions).toEqual([]);

    // Terminal ack on finished run evicts it completely
    await hub.callNode("node.ackRunEvents", {
      runId: "run_seq",
      dispatchId: "disp_seq",
      ackedSeq: 5,
      terminalAck: true,
    } satisfies NodeAckRunEventsRequest);

    expect(client.getManagedRunSummaries()).toEqual([]);
    const afterEvict = await hub.callNode<NodeReattachRunResult>("node.reattachRun", {
      runId: "run_seq",
      dispatchId: "disp_seq",
      afterEventSeq: 0,
    });
    expect(afterEvict.found).toBe(false);
    expect(afterEvict.status).toBe("missing");
  });

  it("buffers events while disconnected and replays them after reconnect and reattach", async () => {
    const mockAdapter = new MockProviderAdapter();
    const { promise: outageGate, release: emitDuringOutage } = createGate();

    mockAdapter.setHandler(async (ctx) => {
      await ctx.onEvent({ kind: "delta", channel: "assistant", text: "before-drop" }); // seq 2
      await outageGate;
      await ctx.onEvent({ kind: "delta", channel: "assistant", text: "during-drop" }); // seq 3
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn" }); // seq 4
    });

    client = new VaelNodeWsClient({
      nodeId: "node_reconn",
      dataDir,
      hubWsUrl: hub.url,
      enableMockAgent: true,
      mockAdapter,
      reconnectDelayMs: 50,
      maxReconnectDelayMs: 100,
      autoReconnect: true,
    });
    await client.connect();

    await hub.callNode(
      "node.startRun",
      makeRunRequest({ runId: "run_drop", dispatchId: "disp_drop" }),
    );
    await waitUntil(() => client?.getManagedRunSummaries()[0]?.latestEventSeq === 2);

    // Hub acks seq 2, then drops connection with 1012 (service restart)
    await hub.callNode("node.ackRunEvents", {
      runId: "run_drop",
      dispatchId: "disp_drop",
      ackedSeq: 2,
    });

    await hub.dropCurrentSocket(1012);

    // Emit events while disconnected
    emitDuringOutage();
    await waitUntil(() => client?.getActiveRunCount() === 0);

    // Wait for automatic reconnect and second registration
    await waitUntil(() => hub.registrations.length >= 2);
    const secondReg = hub.registrations[1];
    expect(secondReg?.activeRuns).toHaveLength(1);
    expect(secondReg?.activeRuns?.[0]?.latestEventSeq).toBe(4);
    expect(secondReg?.activeRuns?.[0]?.ackedEventSeq).toBe(2);

    // Reattach replays buffered events seq 3 and 4
    const reattach = await hub.callNode<NodeReattachRunResult>("node.reattachRun", {
      runId: "run_drop",
      dispatchId: "disp_drop",
      afterEventSeq: 2,
    });
    expect(reattach.found).toBe(true);
    expect(reattach.status).toBe("finished");
    expect(reattach.events.map((e) => e.seq)).toEqual([3, 4]);
    const texts = reattach.events
      .map((e) => e.event)
      .filter((ev): ev is Extract<NormalizedRunEvent, { kind: "delta" }> => ev.kind === "delta")
      .map((ev) => ev.text);
    expect(texts).toEqual(["during-drop"]);
  });

  it("draining rejects new runs with CONFLICT while letting active runs settle and triggering onDrainComplete", async () => {
    const mockAdapter = new MockProviderAdapter();
    const { promise: activeGate, release: releaseActive } = createGate();
    let drainCompleted = false;

    mockAdapter.setHandler(async (ctx) => {
      await ctx.onEvent({ kind: "delta", channel: "assistant", text: "working" });
      await activeGate;
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn" });
    });

    client = new VaelNodeWsClient({
      nodeId: "node_drain",
      dataDir,
      hubWsUrl: hub.url,
      enableMockAgent: true,
      mockAdapter,
      autoReconnect: false,
      onDrainComplete: () => {
        drainCompleted = true;
      },
    });
    await client.connect();

    await hub.callNode(
      "node.startRun",
      makeRunRequest({ runId: "run_active", dispatchId: "disp_a" }),
    );
    await waitUntil(() => client?.getActiveRunCount() === 1);

    // Request drain with exitWhenIdle: true
    const drainRes = await hub.callNode<NodeDrainResult>("node.drain", { exitWhenIdle: true });
    expect(drainRes).toEqual({ draining: true, activeRuns: 1, exiting: false });
    expect(client.isDraining()).toBe(true);

    // Hub received node.statusUpdate notification with draining status
    await waitUntil(() =>
      hub.notifications.some(
        (n) => n.method === "node.statusUpdate" && n.params.status === "draining",
      ),
    );

    // New run must be rejected with CONFLICT while draining
    await expect(
      hub.callNode("node.startRun", makeRunRequest({ runId: "run_new", dispatchId: "disp_new" })),
    ).rejects.toMatchObject({
      message: expect.stringContaining("draining"),
      rpcError: expect.objectContaining({
        data: expect.objectContaining({ code: "CONFLICT" }),
      }),
    });

    // Existing run finishes, but buffered events are still unacked while connected -> drain waits
    releaseActive();
    await waitUntil(() => client?.getActiveRunCount() === 0);
    expect(drainCompleted).toBe(false);

    // Ack all events -> drain completes and triggers onDrainComplete
    const latestSeq = client.getManagedRunSummaries()[0]?.latestEventSeq ?? 0;
    await hub.callNode("node.ackRunEvents", {
      runId: "run_active",
      dispatchId: "disp_a",
      ackedSeq: latestSeq,
      terminalAck: true,
    });

    await waitUntil(() => drainCompleted);
    expect(drainCompleted).toBe(true);
  });
});
