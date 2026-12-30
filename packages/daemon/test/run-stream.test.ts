import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import type { NodeAckRunEventsRequest, NodeExecutor, RunStreamMessage } from "@vael/shared";
import { BRAND, CreateTaskInputSchema, TranscriptAccumulator } from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { VaelControlPlane } from "../src/control-plane.js";
import { openVaelDatabase } from "../src/db/index.js";
import { VaelServer } from "../src/server.js";

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error("waitUntil timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

function createGate(): { promise: Promise<void>; open: () => void } {
  let open = () => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

function journalOps(cp: VaelControlPlane, runId: string): Array<Record<string, unknown>> {
  const rows = cp.sqlite
    .prepare("SELECT op_json FROM run_journal WHERE run_id = ? ORDER BY id")
    .all(runId) as Array<{ op_json: string }>;
  return rows.map((row) => JSON.parse(row.op_json) as Record<string, unknown>);
}

function insertLegacyDelta(cp: VaelControlPlane, taskId: string, runId: string): void {
  cp.sqlite
    .prepare(
      `INSERT INTO events (task_id, run_id, node_id, type, payload_json, created_at)
       VALUES (?, ?, 'node_local', 'run.delta', '{"channel":"assistant","text":"old"}', ?)`,
    )
    .run(taskId, runId, Date.now());
}

function countDeltaEvents(sqlite: VaelControlPlane["sqlite"], runId: string): number {
  const row = sqlite
    .prepare("SELECT COUNT(*) AS n FROM events WHERE run_id = ? AND type = 'run.delta'")
    .get(runId) as { n: number };
  return row.n;
}

function lastNodeEventSeq(cp: VaelControlPlane, runId: string): number {
  const row = cp.sqlite
    .prepare("SELECT last_node_event_seq AS seq FROM runs WHERE id = ?")
    .get(runId) as { seq: number };
  return row.seq;
}

describe("Live run stream + run journal", () => {
  let tmpRoot: string;
  let dataDir: string;
  let mockAdapter: MockProviderAdapter;
  let localNode: LocalInProcessNode;
  let cp: VaelControlPlane;
  const extraPlanes: VaelControlPlane[] = [];

  function buildControlPlane(): VaelControlPlane {
    mockAdapter = new MockProviderAdapter();
    localNode = new LocalInProcessNode({
      dataDir,
      mockAdapter,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
    });
    return new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
  }

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-run-stream-"));
    dataDir = path.join(tmpRoot, "vael-data");
    cp = buildControlPlane();
    await cp.start();
  });

  afterEach(async () => {
    for (const plane of extraPlanes.splice(0)) await plane.stopAsync();
    await cp.stopAsync();
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("streams coalesced ops instead of persisting delta events, and snapshots stay consistent", async () => {
    const task = await cp.createTask({ title: "Stream", defaultAgentId: "mock" });
    const midRun = createGate();
    const reachedMid = createGate();
    mockAdapter.setHandler(async (ctx) => {
      await ctx.onEvent({ kind: "delta", channel: "assistant", text: "Hello " });
      await ctx.onEvent({ kind: "delta", channel: "assistant", text: "world" });
      await ctx.onEvent({ kind: "tool_use", toolCallId: "t1", name: "read", input: { p: 1 } });
      await ctx.onEvent({
        kind: "tool_result",
        toolCallId: "t1",
        status: "completed",
        output: "ok",
      });
      await ctx.onEvent({ kind: "delta", channel: "assistant", text: "Done" });
      reachedMid.open();
      await midRun.promise;
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn" });
    });

    const messages: RunStreamMessage[] = [];
    const unsubscribe = cp.subscribeTransient((msg) => {
      if (msg.method === "vael.runStream") messages.push(msg.params as RunStreamMessage);
    });

    const run = await cp.startRun(task.id, {
      agentId: "mock",
      prompt: "go",
      cwdScope: ".",
      providerOptions: {},
    });
    await reachedMid.promise;

    // The snapshot flushes pending stream ops first, so it covers every message so far.
    const snapshot = await cp.getRunLiveSnapshot(run.id);
    expect(snapshot.live).toBe(true);
    expect(messages.length).toBeGreaterThan(0);
    const lastMessage = messages[messages.length - 1];
    expect(lastMessage?.streamSeq).toBe(snapshot.streamSeq);
    expect(snapshot.transcript?.tools.map((t) => t.id)).toEqual(["t1"]);

    // Folding every stream message reproduces the snapshot exactly.
    const folded = new TranscriptAccumulator();
    for (const message of messages) {
      expect(message.runId).toBe(run.id);
      expect(message.taskId).toBe(task.id);
      for (const op of message.ops) folded.applyStreamOp(op);
    }
    expect(folded.toTranscript()).toEqual(snapshot.transcript);
    // Stream sequence numbers are strictly increasing.
    for (let i = 1; i < messages.length; i += 1) {
      expect(messages[i]?.streamSeq).toBeGreaterThan(messages[i - 1]?.streamSeq ?? 0);
    }

    // While live, tool_use is recorded in events while deltas stay out of the events table.
    const liveTypes = cp.listEvents({ runId: run.id, limit: 100 }).map((e) => e.type);
    expect(liveTypes).not.toContain("run.delta");
    expect(liveTypes).toContain("run.tool_use");

    midRun.open();
    const finished = await cp.waitForRun(run.id);
    unsubscribe();
    expect(finished.status).toBe("completed");
    expect(finished.transcript?.assistantText).toContain("Hello world");
    expect(finished.transcript?.assistantText).toContain("Done");

    // Once settled into run_transcripts, redundant delta/tool events are pruned from events.
    const types = cp.listEvents({ runId: run.id, limit: 100 }).map((e) => e.type);
    expect(types).not.toContain("run.delta");
    expect(types).not.toContain("run.tool_use");
    expect(types).not.toContain("run.tool_result");
    // Settling persists the transcript and drops the journal.
    expect(journalOps(cp, run.id)).toEqual([]);

    const settled = await cp.getRunLiveSnapshot(run.id);
    expect(settled.live).toBe(false);
    expect(settled.transcript?.assistantText).toBe(finished.transcript?.assistantText);
  });

  it("journals node deltas before acking them and dedupes replays of buffered events", async () => {
    const task = await cp.createTask({ title: "Journal", defaultAgentId: "mock" });
    const hold = createGate();
    mockAdapter.setHandler(async () => {
      await hold.promise;
    });
    const acks: NodeAckRunEventsRequest[] = [];
    (
      localNode as unknown as { ackRunEvents: (input: NodeAckRunEventsRequest) => Promise<void> }
    ).ackRunEvents = async (input) => {
      acks.push(input);
    };

    const run = await cp.startRun(task.id, {
      agentId: "mock",
      prompt: "go",
      cwdScope: ".",
      providerOptions: {},
    });
    await waitUntil(() => cp.getRun(run.id).status === "running");
    const dispatchId = cp.getRun(run.id).currentDispatchId ?? "";
    expect(dispatchId).not.toBe("");
    const baseSeq = lastNodeEventSeq(cp, run.id);

    const send = (seq: number, text: string) =>
      cp.handleNodeRunEvent(
        cp.localNodeId,
        run.id,
        dispatchId,
        { kind: "delta", channel: "assistant", text },
        baseSeq + seq,
      );

    await send(1, "alpha ");
    await send(2, "beta ");
    // A replay of a buffered (not yet durable) delta must not be applied twice.
    await send(1, "alpha ");
    expect(acks).toEqual([]);
    expect(journalOps(cp, run.id)).toEqual([]);
    expect(lastNodeEventSeq(cp, run.id)).toBe(baseSeq);

    // The periodic flush journals the coalesced text, then acks the covered seq.
    await waitUntil(() => acks.length > 0, 3_000);
    expect(acks[0]).toMatchObject({ runId: run.id, dispatchId, ackedSeq: baseSeq + 2 });
    expect(journalOps(cp, run.id)).toEqual([
      { kind: "delta", channel: "assistant", text: "alpha beta " },
    ]);
    expect(lastNodeEventSeq(cp, run.id)).toBe(baseSeq + 2);

    // Tool events are journaled and acked immediately, after the deltas before them.
    await send(3, "gamma ");
    await cp.handleNodeRunEvent(
      cp.localNodeId,
      run.id,
      dispatchId,
      { kind: "tool_use", toolCallId: "t9", name: "bash", input: { cmd: "ls" } },
      baseSeq + 4,
    );
    expect(acks[acks.length - 1]?.ackedSeq).toBe(baseSeq + 4);
    expect(journalOps(cp, run.id).map((op) => op.kind)).toEqual(["delta", "delta", "tool_use"]);

    // A large burst is journaled right away instead of waiting for the timer.
    await send(5, "x".repeat(9_000));
    expect(acks[acks.length - 1]?.ackedSeq).toBe(baseSeq + 5);

    // Simulate a hub restart: drop the in-memory context, rehydrate from the journal.
    const services = (
      cp as unknown as {
        services: { runs: { runContexts: Map<string, unknown>; releaseRunResources: unknown } };
      }
    ).services;
    services.runs.runContexts.delete(run.id);
    await send(2, "beta "); // durable already: ignored
    const snapshot = await cp.getRunLiveSnapshot(run.id);
    expect(snapshot.transcript?.assistantText.startsWith("alpha beta gamma")).toBe(true);
    expect(snapshot.transcript?.tools.map((t) => t.id)).toEqual(["t9"]);

    hold.open();
    await cp.waitForRun(run.id);
  });

  it("keeps the journaled partial transcript of runs interrupted by a hub crash", async () => {
    const task = await cp.createTask({ title: "Crash", defaultAgentId: "mock" });
    const hold = createGate();
    mockAdapter.setHandler(async (ctx) => {
      await ctx.onEvent({ kind: "delta", channel: "assistant", text: "Partial work" });
      await hold.promise;
    });
    const run = await cp.startRun(task.id, {
      agentId: "mock",
      prompt: "go",
      cwdScope: ".",
      providerOptions: {},
    });
    await waitUntil(() => journalOps(cp, run.id).length > 0, 3_000);

    // A second hub on the same database sees an in-process run it does not own: it marks the
    // run interrupted, recovering the partial transcript from the journal.
    const recovered = new VaelControlPlane({
      dataDir,
      localNode: new LocalInProcessNode({
        dataDir,
        mockAdapter: new MockProviderAdapter(),
        registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
      }),
      outboxPollIntervalMs: 60_000,
    });
    extraPlanes.push(recovered);
    await recovered.start();
    await waitUntil(() => recovered.getRun(run.id).status === "failed");
    const interrupted = recovered.getRun(run.id);
    expect(interrupted.transcript?.assistantText).toBe("Partial work");
    expect(journalOps(recovered, run.id)).toEqual([]);
    hold.open();
  });

  it("caps live persisted tool event payloads, prunes them on settle, and keeps full output in transcript", async () => {
    const task = await cp.createTask({ title: "Big tool output", defaultAgentId: "mock" });
    const bigOutput = "line of tool output\n".repeat(1_000);
    const reachedAfterTools = createGate();
    const finishGate = createGate();
    mockAdapter.setHandler(async (ctx) => {
      await ctx.onEvent({ kind: "tool_use", toolCallId: "t1", name: "bash", input: { cmd: "ls" } });
      await ctx.onEvent({
        kind: "tool_result",
        toolCallId: "t1",
        status: "completed",
        output: bigOutput,
      });
      reachedAfterTools.open();
      await finishGate.promise;
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn" });
    });
    const run = await cp.startRun(task.id, {
      agentId: "mock",
      prompt: "go",
      cwdScope: ".",
      providerOptions: {},
    });
    await reachedAfterTools.promise;

    const liveEvents = cp.listEvents({ runId: run.id, limit: 100 });
    const toolUse = liveEvents.find((e) => e.type === "run.tool_use");
    expect(toolUse?.payload.truncated).toBeUndefined();
    expect(toolUse?.payload.input).toEqual({ cmd: "ls" });
    const toolResult = liveEvents.find((e) => e.type === "run.tool_result");
    expect(toolResult?.payload.truncated).toBe(true);
    expect(JSON.stringify(toolResult?.payload).length).toBeLessThanOrEqual(4_096);
    expect(String(toolResult?.payload.output).startsWith("line of tool output")).toBe(true);

    finishGate.open();
    const finished = await cp.waitForRun(run.id);

    // Settled runs prune redundant tool events from `events` while hydrating full output from cold storage.
    const settledEventTypes = cp.listEvents({ runId: run.id, limit: 100 }).map((e) => e.type);
    expect(settledEventTypes).not.toContain("run.tool_use");
    expect(settledEventTypes).not.toContain("run.tool_result");
    expect(finished.transcript?.tools[0]?.output).toBe(bigOutput);
    expect(cp.getRunToolCall(run.id, "t1").output).toBe(bigOutput);
  });

  it("prunes legacy delta events once a run's transcript is persisted", async () => {
    const task = await cp.createTask({ title: "Prune", defaultAgentId: "mock" });
    const hold = createGate();
    const reached = createGate();
    mockAdapter.setHandler(async (ctx) => {
      await ctx.onEvent({ kind: "delta", channel: "assistant", text: "fresh" });
      reached.open();
      await hold.promise;
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn" });
    });
    const run = await cp.startRun(task.id, {
      agentId: "mock",
      prompt: "go",
      cwdScope: ".",
      providerOptions: {},
    });
    await reached.promise;
    // A run that was live across the upgrade still has delta rows from the old hub.
    insertLegacyDelta(cp, task.id, run.id);
    expect(countDeltaEvents(cp.sqlite, run.id)).toBe(1);
    hold.open();
    await cp.waitForRun(run.id);
    expect(countDeltaEvents(cp.sqlite, run.id)).toBe(0);

    // Migration 021 removes the delta rows of legacy runs that settled with inline transcript_json before the upgrade.
    insertLegacyDelta(cp, task.id, run.id);
    cp.sqlite
      .prepare(
        'UPDATE runs SET transcript_json = \'{"assistantText":"fresh","tools":[]}\' WHERE id = ?',
      )
      .run(run.id);
    cp.sqlite.prepare("DELETE FROM _vael_migrations WHERE version = 21").run();
    cp.stop();
    const reopened = openVaelDatabase(path.join(dataDir, `${BRAND.cli}.db`));
    try {
      expect(countDeltaEvents(reopened.sqlite, run.id)).toBe(0);
    } finally {
      reopened.close();
    }
    cp = buildControlPlane();
    await cp.start();
  });

  it("sends tool events and run streams only to clients subscribed to the task", async () => {
    const server = new VaelServer(cp, { host: "127.0.0.1", port: 0, webDistDir: null });
    const bound = await server.start();
    const sockets: WebSocket[] = [];
    try {
      const task = await cp.createTask({ title: "Scoped", defaultAgentId: "mock" });
      const other = await cp.createTask({ title: "Other", defaultAgentId: "mock" });

      type Frame = {
        id?: number;
        method?: string;
        params?: {
          type?: string;
          taskId?: string;
          snapshot?: {
            task?: { id: string };
            run?: { id: string; status: string; transcript: unknown };
          };
        };
      };
      async function connect(taskIds: string[] | undefined): Promise<Frame[]> {
        const ws = new WebSocket(bound.wsUrl);
        sockets.push(ws);
        const frames: Frame[] = [];
        ws.on("message", (raw) => frames.push(JSON.parse(raw.toString("utf8")) as Frame));
        await new Promise<void>((resolve, reject) => {
          ws.once("open", () => resolve());
          ws.once("error", reject);
        });
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "hello",
            params: { lastSeq: 0, replay: false, ...(taskIds ? { taskIds } : {}) },
          }),
        );
        await waitUntil(() => frames.some((f) => f.id === 1));
        return frames;
      }
      const watching = await connect([task.id]);
      const elsewhere = await connect([other.id]);
      const legacy = await connect(undefined);

      mockAdapter.setHandler(async (ctx) => {
        await ctx.onEvent({ kind: "delta", channel: "assistant", text: "visible to subscribers" });
        await ctx.onEvent({ kind: "tool_use", toolCallId: "t1", name: "read", input: {} });
        await ctx.onEvent({ kind: "finished", stopReason: "end_turn" });
      });
      const run = await cp.startRun(task.id, {
        agentId: "mock",
        prompt: "go",
        cwdScope: ".",
        providerOptions: {},
      });
      await cp.waitForRun(run.id);
      const isCompleted = (f: Frame) => f.params?.type === "run.completed";
      await waitUntil(() =>
        [watching, elsewhere, legacy].every((frames) => frames.some(isCompleted)),
      );

      const summarize = (frames: Frame[]) => ({
        stream: frames.some((f) => f.method === "vael.runStream"),
        tool: frames.some((f) => f.params?.type === "run.tool_use"),
        completed: frames.some(isCompleted),
      });
      expect(summarize(watching)).toEqual({ stream: true, tool: true, completed: true });
      expect(summarize(elsewhere)).toEqual({ stream: false, tool: false, completed: true });
      expect(summarize(legacy)).toEqual({ stream: true, tool: true, completed: true });

      // Live summary events carry the current records (run without transcript); detail ones don't.
      const completed = watching.find(isCompleted)?.params?.snapshot;
      expect(completed?.task?.id).toBe(task.id);
      expect(completed?.run).toMatchObject({ id: run.id, status: "completed", transcript: null });
      expect(watching.find((f) => f.params?.type === "run.tool_use")?.params?.snapshot).toBe(
        undefined,
      );
      // ...and the settled run with its transcript is one request away.
      const res = await fetch(`${bound.url}/api/runs/${run.id}`);
      const body = (await res.json()) as { run: { transcript: { assistantText: string } } };
      expect(body.run.transcript.assistantText).toBe("visible to subscribers");
    } finally {
      for (const ws of sockets) ws.close();
      await server.stop();
    }
  });

  async function startDetachedRun() {
    // Use the node RPC interface without starting an agent process.
    const executor: NodeExecutor = localNode;
    executor.startRun = async () => ({ accepted: true });
    const task = await cp.createTask(
      CreateTaskInputSchema.parse({ title: "Detached run", defaultAgentId: "mock" }),
    );
    const run = await cp.startRun(task.id, {
      agentId: "mock",
      prompt: "go",
      cwdScope: ".",
      providerOptions: {},
      reuseSession: true,
    });
    const dispatchId = run.currentDispatchId;
    if (!dispatchId) throw new Error("Missing dispatch id");
    await cp.handleNodeRunEvent(
      run.nodeId,
      run.id,
      dispatchId,
      {
        kind: "started",
        providerSessionId: "session_1",
      },
      1,
    );
    return { executor, task, run, dispatchId };
  }

  it("does not acknowledge replayed text before it is durable", async () => {
    const { executor, task, run, dispatchId } = await startDetachedRun();
    const acknowledgements: Array<{ acked: number; durable: number }> = [];
    executor.ackRunEvents = async ({ ackedSeq }) => {
      acknowledgements.push({ acked: ackedSeq, durable: lastNodeEventSeq(cp, run.id) });
    };
    executor.reattachRun = async () => ({
      found: true,
      status: "running",
      latestEventSeq: 2,
      pendingPermissions: [],
      events: [
        {
          seq: 2,
          ts: Date.now(),
          event: { kind: "delta", channel: "assistant", text: "Offline work" },
        },
      ],
    });
    await cp.reattachRunsForNode(run.nodeId, [
      {
        taskId: task.id,
        runId: run.id,
        dispatchId,
        status: "running",
        latestEventSeq: 2,
        ackedEventSeq: 0,
        pendingPermissions: [],
      },
    ]);
    expect(acknowledgements).toEqual([{ acked: 1, durable: 1 }]);
    await waitUntil(() => acknowledgements.some((a) => a.acked === 2));
    expect(acknowledgements.filter((a) => a.acked > a.durable)).toEqual([]);
    expect(journalOps(cp, run.id)).toMatchObject([{ kind: "delta", text: "Offline work" }]);
  });

  it.each(["completed", "killed"] as const)(
    "keeps the journaled transcript when closing as %s before a node reconnects",
    async (mode) => {
      const { task, run, dispatchId } = await startDetachedRun();
      await cp.handleNodeRunEvent(
        run.nodeId,
        run.id,
        dispatchId,
        {
          kind: "delta",
          channel: "assistant",
          text: "Already durable",
        },
        2,
      );
      cp.stop();
      cp = new VaelControlPlane({ dataDir, disableLocalNode: true, reattachGraceMs: 60_000 });
      await cp.start();
      expect(journalOps(cp, run.id)).toHaveLength(1);
      expect(cp.getRun(run.id).status).toBe("running");
      await cp.closeTask(task.id, { mode, deleteBranches: false, force: false });
      expect(cp.getRun(run.id).status).toBe("cancelled");
      expect(cp.getRun(run.id).transcript?.assistantText).toBe("Already durable");
      expect(journalOps(cp, run.id)).toEqual([]);
    },
  );
});
