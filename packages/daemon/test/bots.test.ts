import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import {
  BOT_API,
  type BotConnection,
  type BotList,
  BotPreferencesSchema,
  type BotScan,
  type BotWorkerConfig,
  type BotWorkerEvent,
  type BotWorkerInput,
  BRAND,
  INTEGRATION_API,
  IntegrationEventPageSchema,
  IntegrationReceiptSchema,
  type TaskDetail,
  TaskDetailSchema,
  TranscriptAccumulator,
} from "@vael/shared";
import { botActor, botInstallation } from "@vael/shared/bot-identity";
import Database from "better-sqlite3";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as processApi from "../src/bot-process.js";
import { VaelControlPlane } from "../src/control-plane.js";
import { VaelServer } from "../src/server.js";
import { hashRunToken } from "../src/services/support.js";

const admin = "hub-secret";
const connect = { clientId: "ding-app", clientSecret: "channel-secret", channel: "dingtalk" };
const owner = { tenant: "tenant", sender: "emp", name: "Alice" };
const chat = { id: "group:cid123==", name: "Engineering", kind: "group" as const };
const dm = { id: "direct", name: "Alice", kind: "direct" as const };
const origin = "http://127.0.0.1:10341";
const installation = botInstallation(connect.channel, connect.clientId, owner.tenant, owner.sender);
const actorId = botActor(installation, owner.tenant, owner.sender, chat.id);
const grantToken = "previously-created-token";

describe("Managed bot connections", () => {
  let cp: VaelControlPlane;
  let server: VaelServer;
  let root: string;
  let dataDir: string;
  let id: string;
  let callback: (value: BotWorkerEvent) => void;
  let exit: () => void;
  let config: BotWorkerConfig;
  let stop: ReturnType<typeof vi.fn<() => void>>;
  let delivery = true;
  let autoOnline = true;
  const sent: BotWorkerInput[] = [];
  const checkGroup = { action: "checkChat", chatId: chat.id } as const;
  const launch = vi.spyOn(processApi, "launchBot");

  function start(endpoint = origin, enableMockAgent = true) {
    cp = new VaelControlPlane({ dataDir, disableLocalNode: true, enableMockAgent });
    server = new VaelServer(cp, { authToken: admin });
    cp.bots.start(endpoint);
  }
  beforeEach(() => {
    vi.stubEnv(`${BRAND.envPrefix}DINGTALK_REGISTRATION_SOURCE`, "");
    root = mkdtempSync(path.join(os.tmpdir(), "managed-bots-"));
    dataDir = path.join(root, "hub");
    delivery = true;
    autoOnline = true;
    sent.length = 0;
    launch.mockClear().mockImplementation((onMessage, onExit) => {
      callback = onMessage;
      exit = onExit;
      stop = vi.fn<() => void>();
      return {
        stop,
        send: (input: BotWorkerInput) => {
          sent.push(input);
          if (input.type === "configure") {
            config = input.config;
            if (autoOnline) onMessage({ type: "status", status: "online" });
          } else if (input.type === "test") {
            onMessage({ type: "test", requestId: input.requestId, ok: delivery });
          }
        },
      };
    });
    start();
  });
  afterAll(() => launch.mockRestore());
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
    await cp.stopAsync();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  async function request(url = BOT_API as string, body?: unknown, token = admin) {
    return server.app.request(url, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }
  async function list() {
    return (await (await request()).json()) as BotList;
  }
  async function view() {
    const c = (await list()).connections.find((row) => row.id === id);
    if (!c) throw new Error("Missing connection");
    return c;
  }
  function act(body: unknown) {
    return request(`${BOT_API}/${id}`, body);
  }
  async function setup(reuse?: string) {
    const res = await request(BOT_API, { ...connect, reuse });
    expect(res.status).toBe(201);
    const { connection } = (await res.json()) as { connection: BotConnection };
    id = connection.id;
    expect(connection.pairing?.code).toMatch(/^\d{6}$/);
    return connection.pairing?.code;
  }
  async function paired(reuse?: string) {
    const code = await setup(reuse);
    callback({ type: "bind", messageId: randomUUID(), owner, chat, code });
    const requestId = (await view()).pending?.requestId;
    expect(requestId).toBeTruthy();
    expect((await act({ action: "approve", requestId })).status).toBe(200);
    return view();
  }

  function registerMock() {
    const mock = new MockProviderAdapter();
    const node = new LocalInProcessNode({
      dataDir,
      mockAdapter: mock,
      registryUrl: "http://127.0.0.1:1/offline",
    });
    cp.registerNodeExecutor(node);
    return { mock, node };
  }

  async function submit(
    prompt: string,
    taskId?: string,
    token = config.active?.token,
    actor = actorId,
  ) {
    const response = await request(
      `${INTEGRATION_API}/commands`,
      {
        kind: "submit",
        requestId: randomUUID(),
        actorId: actor,
        prompt,
        taskId,
      },
      token,
    );
    const data = await response.json();
    expect(response.status, JSON.stringify(data)).toBe(200);
    const receipt = IntegrationReceiptSchema.parse(data);
    const run = await cp.waitForRun(String(receipt.runId));
    return { ...receipt, run };
  }

  const turnsUrl = (taskId: string) => `${BOT_API}/tasks/${taskId}/turns`;

  it("defaults legacy settings and topics, and sends only response settings to the worker", async () => {
    registerMock();
    const defaults = BotPreferencesSchema.parse({});
    expect((await paired()).preferences).toEqual(defaults);
    const old = await submit("Before migration");
    cp.sqlite.exec(`
      UPDATE bot_connections SET state_json = json_remove(state_json, '$.preferences');
      ALTER TABLE tasks DROP COLUMN bot_instructions;
      DELETE FROM _vael_migrations WHERE id = '202612240917_task_bot_instructions';
    `);
    await cp.stopAsync();
    start();
    const execute = vi.spyOn(registerMock().node, "executeRun");
    expect((await view()).preferences).toEqual(defaults);
    expect(config.active?.response).toEqual(defaults.response);
    const blank = await submit("After migration");
    const preferences = {
      instructions: "Private default",
      language: "fr",
      style: "friendly",
      detail: "concise",
      response: { format: "markdown", streaming: "off", progress: false },
    };
    expect((await act({ action: "preferences", preferences })).status).toBe(200);
    expect(config.active?.response).toEqual(preferences.response);
    const override = { action: "chatInstructions", chatId: chat.id, instructions: "Private group" };
    expect((await act(override)).status).toBe(200);
    callback({ type: "bind", messageId: "dm", owner, chat: dm });
    await act({ action: "approve", requestId: (await view()).pending?.requestId });
    for (const chatId of [dm.id, "unknown"])
      expect((await act({ ...override, chatId })).status).toBe(409);
    expect((await act({ ...override, instructions: "a".repeat(4001) })).status).toBe(400);
    callback({ type: "chatHealth", chatId: chat.id, health: { state: "available" } });
    callback({ type: "cardStatus", status: "permission" });
    expect((await view()).cardStatus).toBe("permission");
    callback({ type: "cardStatus", status: "available" });
    expect((await view()).cardStatus).toBe("available");
    await submit("Continue legacy", old.taskId);
    await submit("Continue blank", blank.taskId);
    expect(execute).toHaveBeenCalledTimes(3);
    for (const [input] of execute.mock.calls) expect(input).not.toHaveProperty("botInstructions");

    await cp.stopAsync();
    start();
    const bot = await view();
    expect(bot.cardStatus).toBeUndefined();
    expect(bot.preferences).toEqual(preferences);
    expect(bot.chats[0]).toMatchObject({
      instructions: override.instructions,
      health: { state: "available" },
    });
    expect(config.active?.chats).toEqual([chat, dm]);
    expect(config.active?.response).toEqual(preferences.response);
    for (const value of [
      "preferences",
      "instructions",
      preferences.instructions,
      override.instructions,
    ])
      expect(JSON.stringify(sent)).not.toContain(value);
  });

  it("freezes instructions at reservation, isolates group overrides and keeps them out of history", async () => {
    const { node } = registerMock();
    const execute = vi.spyOn(node, "executeRun");
    await paired();
    const preferences = {
      instructions: "General rule",
      language: "ja",
      style: "professional",
      detail: "detailed",
    };
    await act({ action: "preferences", preferences });
    const override = { action: "chatInstructions", chatId: chat.id, instructions: "Group rule" };
    await act(override);
    const form = new FormData();
    form.set("file", new File(["attachment"], "topic.txt", { type: "text/plain" }));
    const token = String(config.active?.token);
    const upload = await server.app.request(`${INTEGRATION_API}/attachments?actorId=${actorId}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: form,
    });
    const file = (await upload.json()) as { id: string };
    const command = {
      kind: "submit",
      actorId,
      requestId: "retry",
      prompt: "Topic",
      attachmentIds: [file.id],
    };
    const post = (body: unknown) =>
      request(`${INTEGRATION_API}/commands`, body, config.active?.token);
    expect((await post({ ...command, botInstructions: "Untrusted" })).status).toBe(400);
    vi.spyOn(node, "ensureTaskWorkspace").mockRejectedValueOnce(new Error("offline"));
    expect((await post(command)).status).toBe(500);
    await act({ ...override, instructions: "  " });
    const { taskId, runId } = IntegrationReceiptSchema.parse(await (await post(command)).json());
    await cp.waitForRun(String(runId));
    const initial = execute.mock.calls[0]?.[0];
    expect(initial?.botReplyPhases).toBe(true);
    expect(initial?.botInstructions).toContain("Japanese");
    expect(initial?.botInstructions).toContain("professional");
    expect(initial?.botInstructions).toContain("detailed");
    expect(initial?.botInstructions).toContain(override.instructions);
    expect(initial?.botInstructions).not.toContain(preferences.instructions);
    expect(initial).toMatchObject({ readOnly: true, permissionMode: "ask" });
    expect(initial?.attachments).toMatchObject([{ id: file.id, name: "topic.txt" }]);
    expect(JSON.stringify({ ...initial, botInstructions: undefined })).not.toContain(
      override.instructions,
    );
    expect(cp.getTask(taskId)).toMatchObject({ title: "Topic", specMd: "Topic" });
    expect(
      JSON.stringify([cp.getTask(taskId), cp.listRuns(taskId), cp.listEvents({ taskId })]),
    ).not.toContain(override.instructions);
    expect(await (await request(turnsUrl(taskId))).text()).not.toContain(override.instructions);
    await submit("Inherit");
    expect(execute.mock.calls[1]?.[0].botInstructions).toContain(preferences.instructions);
    await act({ action: "preferences", preferences: {} });
    await cp.stopAsync();
    start();
    const resumed = vi.spyOn(registerMock().node, "executeRun");
    await submit("Follow up", taskId);
    expect(resumed.mock.calls[0]?.[0].botInstructions).toBe(initial?.botInstructions);
    await submit("Fresh");
    expect(resumed.mock.calls[1]?.[0]).not.toHaveProperty("botInstructions");
  });

  it("checks current chat authorization for live updates and hides drafts during decisions", async () => {
    const { mock } = registerMock();
    await paired();
    const token = config.active?.token;
    const ready = Promise.withResolvers<void>();
    const done = Promise.withResolvers<void>();
    mock.setHandler(async ({ onEvent }) => {
      await onEvent({ kind: "delta", channel: "assistant", phase: "final_answer", text: "Draft" });
      ready.resolve();
      await done.promise;
      await onEvent({ kind: "finished", stopReason: "end_turn" });
    });
    const command = { kind: "submit", actorId, requestId: "live", prompt: "Question" };
    const res = await request(`${INTEGRATION_API}/commands`, command, token);
    const { taskId, turnId, runId } = IntegrationReceiptSchema.parse(await res.json());
    const poll = async () => {
      const url = `${INTEGRATION_API}/events?after=${cp.getLatestEventSeq()}&live=1`;
      return IntegrationEventPageSchema.parse(await (await request(url, undefined, token)).json())
        .live;
    };
    try {
      await ready.promise;
      const base = {
        taskId,
        turnId,
        runId,
        actorId,
        startedAt: cp.getRun(String(runId)).startedAt,
      };
      expect(await poll()).toEqual([{ ...base, state: "writing", text: "Draft" }]);
      await act({ action: "pauseChat", chatId: chat.id });
      expect(await poll()).toEqual([]);
      await act({ action: "resumeChat", chatId: chat.id });
      cp.requestDecision(taskId, String(runId), {
        title: "Choose",
        contextMd: "private",
        options: [],
        allowFreeform: true,
      });
      expect(await poll()).toEqual([{ ...base, state: "waiting" }]);
    } finally {
      done.resolve();
      await cp.waitForRun(String(runId));
    }
  });

  it("commits the verified origin with task.created and retains it after unbind, disconnect and restart", async () => {
    const { node } = registerMock();
    const bot = await paired();
    const conversationId = bot.chats[0]?.conversationId;
    expect(conversationId).toMatch(/^[a-f0-9]{64}$/);
    expect(conversationId).not.toBe(actorId);
    const expected = {
      connectionId: id,
      channel: connect.channel,
      botLabel: bot.label,
      conversationId,
      chatName: chat.name,
      chatKind: chat.kind,
    };
    let snapshot: TaskDetail | undefined;
    const unsubscribe = cp.subscribe((event) => {
      if (event.type === "task.created") snapshot = cp.getClientEventSnapshot(event)?.task;
    });
    vi.spyOn(node, "ensureTaskWorkspace").mockRejectedValueOnce(new Error("offline"));
    const command = { kind: "submit", requestId: "first", actorId, prompt: "Question" };
    const url = `${INTEGRATION_API}/commands`;
    const token = config.active?.token;
    expect((await request(url, { ...command, botOrigin: expected }, token)).status).toBe(400);
    expect((await request(url, command, token)).status).toBe(500);
    unsubscribe();
    expect(TaskDetailSchema.parse(snapshot).botOrigin).toEqual(expected);
    const taskId = String(snapshot?.id);
    expect(cp.listTasks(undefined, { summary: true }).map((t) => t.botOrigin)).toEqual([expected]);
    expect(await (await request(turnsUrl(taskId))).json()).toEqual({ turns: [] });
    const receipt = IntegrationReceiptSchema.parse(
      await (await request(url, command, token)).json(),
    );
    expect(receipt.taskId).toBe(taskId);
    await cp.waitForRun(String(receipt.runId));
    expect((await request(turnsUrl(taskId), undefined, token)).status).toBe(401);
    expect((await new VaelServer(cp).app.request(turnsUrl(taskId))).status).toBe(403);
    const created = await request("/api/tasks", { title: "Web", botOrigin: expected });
    const { task } = (await created.json()) as { task: TaskDetail };
    expect(task).not.toHaveProperty("botOrigin");
    expect((await request(turnsUrl(task.id))).status).toBe(404);
    expect((await request(turnsUrl("missing"))).status).toBe(404);
    await act({ action: "pauseChat", chatId: chat.id });
    expect((await view()).chats[0]?.conversationId).toBe(conversationId);
    await act({ action: "unbind", chatId: chat.id });
    expect((await view()).chats).toEqual([]);
    expect(cp.getTask(taskId).botOrigin).toEqual(expected);
    await act({ action: "disconnect" });
    await cp.stopAsync();
    start();
    expect((await list()).connections).toEqual([]);
    expect(cp.getTask(taskId).botOrigin).toEqual(expected);
    expect(cp.listTasks()).toHaveLength(2);
    expect(await (await request(turnsUrl(taskId))).json()).toMatchObject({
      turns: [{ id: receipt.turnId, prompt: command.prompt }],
    });
  });

  it("upgrades only verified actors on a reused grant, including paused chats", async () => {
    registerMock();
    for (const [clientId, token] of [
      ["pilot", grantToken],
      ["other", "other-token"],
    ] as const) {
      cp.integrations.grant({
        id: clientId,
        label: "Existing",
        tokenHash: hashRunToken(token),
        readOnly: true,
        permissionMode: "ask",
        initialRepos: [],
      });
    }
    const dir = `${dataDir}-bots`;
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(path.join(dir, "pilot.token"), grantToken, { mode: 0o600 });
    const historical = await submit("Historical", undefined, grantToken);
    const other = await submit("Other grant", undefined, "other-token");
    const unrelated = await submit("Other actor", undefined, grantToken, "unrelated");
    expect(cp.listTasks().every((task) => !task.botOrigin)).toBe(true);
    expect((await request(turnsUrl(historical.taskId))).status).toBe(404);

    const bot = await paired("pilot");
    const expected = {
      connectionId: bot.id,
      channel: bot.channel,
      botLabel: bot.label,
      chatName: chat.name,
      chatKind: chat.kind,
      conversationId: bot.chats[0]?.conversationId,
    };
    expect(bot.id).not.toBe(bot.grantId);
    expect(cp.getTask(historical.taskId).botOrigin).toEqual(expected);
    const current = await submit("Managed");
    const broken = await submit("Broken first run link");
    cp.sqlite
      .prepare("UPDATE integration_turns SET first_run_id = ? WHERE id = ?")
      .run(other.run.id, broken.turnId);
    expect(cp.getTask(current.taskId).botOrigin).toEqual(expected);
    callback({ type: "bind", messageId: "dm", owner, chat: dm });
    await act({ action: "approve", requestId: (await view()).pending?.requestId });
    const directActor = botActor(installation, owner.tenant, owner.sender, dm.id);
    const removed = await submit("Removed", undefined, grantToken, directActor);
    const directOrigin = cp.getTask(removed.taskId).botOrigin;
    expect(directOrigin?.conversationId).toBe((await view()).chats[1]?.conversationId);
    expect(directOrigin?.conversationId).not.toBe(expected.conversationId);
    await act({ action: "unbind", chatId: dm.id });
    await act({ action: "pauseChat", chatId: chat.id });
    await act({ action: "pause" });
    expect(cp.getTask(removed.taskId).botOrigin).toEqual(directOrigin);

    // Reopen the real persisted pairing and turns as a v35 database.
    cp.sqlite.exec(`
      ALTER TABLE tasks DROP COLUMN bot_origin_json;
      DELETE FROM _vael_migrations WHERE id = '202612240754_task_bot_origin';
    `);
    await cp.stopAsync();
    start();
    expect((await view()).chats[0]).toMatchObject({
      paused: true,
      conversationId: expected.conversationId,
    });
    expect(cp.listTasks(undefined, { summary: true })).toHaveLength(6);
    for (const { taskId, turnId } of [historical, current]) {
      expect(cp.getTask(taskId).botOrigin).toEqual(expected);
      expect(await (await request(turnsUrl(taskId))).json()).toMatchObject({
        turns: [{ id: turnId }],
      });
    }
    for (const { taskId } of [removed, other, unrelated, broken]) {
      expect(cp.getTask(taskId)).not.toHaveProperty("botOrigin");
      expect((await request(turnsUrl(taskId))).status).toBe(404);
    }
    expect((await act({ action: "disconnect" })).status).toBe(200);
    expect(cp.getTask(historical.taskId).botOrigin).toEqual(expected);
  });

  it("keeps the same final reply before and after moving a legacy transcript out of the run row", async () => {
    registerMock();
    await paired();
    const { taskId, run } = await submit("Check logs");
    const legacy = new TranscriptAccumulator();
    legacy.pushToolUse("logs", "read");
    legacy.pushDelta("assistant", "Still checking");
    legacy.pushToolResult("logs", "completed", "private logs");
    legacy.pushDelta("assistant", "All clear");
    cp.sqlite.prepare("DELETE FROM run_transcripts WHERE run_id = ?").run(run.id);
    cp.sqlite
      .prepare("UPDATE runs SET transcript_json = ? WHERE id = ?")
      .run(JSON.stringify(legacy.toTranscript()), run.id);
    const expected = { turns: [{ prompt: "Check logs", reply: "All clear" }] };
    expect(await (await request(turnsUrl(taskId))).json()).toMatchObject(expected);

    cp.sqlite.exec(`
      DROP TABLE run_tool_blobs;
      DROP TABLE run_transcripts;
      DELETE FROM _vael_migrations WHERE id IN (
        '202612280530_add_run_transcripts_table', '202612281600_transcript_cold_storage'
      );
    `);
    await cp.stopAsync();
    start();
    expect(cp.sqlite.prepare("SELECT transcript_json FROM runs WHERE id = ?").get(run.id)).toEqual({
      transcript_json: null,
    });
    expect(await (await request(turnsUrl(taskId))).json()).toMatchObject(expected);
  });

  it("projects only original prompts and final lead replies for this task across decision resumes", async () => {
    const { mock, node } = registerMock();
    const execute = vi.spyOn(node, "executeRun");
    await paired();
    const instructions = "Keep this rule";
    await act({ action: "preferences", preferences: { instructions } });
    mock.setHandler(async ({ request: run, onEvent }) => {
      cp.requestDecision(run.taskId, run.runId, {
        title: "Private question",
        contextMd: "",
        options: [],
        allowFreeform: true,
      });
      await onEvent({ kind: "delta", channel: "assistant", text: "intermediate" });
      await onEvent({ kind: "finished", stopReason: "end_turn" });
    });
    const first = await submit("First");
    await act({ action: "preferences", preferences: { instructions: "Changed" } });
    const { taskId } = first;
    const url = turnsUrl(taskId);
    const initial = { id: first.turnId, prompt: "First", createdAt: first.run.createdAt };
    expect(await (await request(url)).json()).toEqual({
      turns: [{ ...initial, status: "waiting_decision" }],
    });
    mock.setHandler(async ({ onEvent }) => {
      await onEvent({ kind: "delta", channel: "thought", text: "private thought" });
      await onEvent({ kind: "delta", channel: "assistant", text: "working" });
      await onEvent({
        kind: "tool_use",
        toolCallId: "private",
        name: "tool",
        input: "private input",
      });
      await onEvent({ kind: "delta", channel: "assistant", text: "Still checking" });
      await onEvent({
        kind: "tool_result",
        toolCallId: "private",
        status: "completed",
        output: "private output",
      });
      await onEvent({ kind: "delta", channel: "assistant", text: "Final" });
      await onEvent({ kind: "finished", stopReason: "end_turn", summary: "private summary" });
    });
    const decision = cp.listDecisions(taskId)[0];
    const { resumedRun } = await cp.respondDecision(String(decision?.id), {
      answerText: "private answer",
    });
    const final = await cp.waitForRun(String(resumedRun?.id));
    const completed = {
      ...initial,
      status: "completed",
      completedAt: final.endedAt,
      reply: "Final",
    };
    mock.setHandler(null);
    for (const child of [true, false]) {
      const run = await cp.startRun(
        taskId,
        {
          prompt: child ? "Child" : "Web",
          agentId: "mock",
          cwdScope: ".",
          providerOptions: {},
          reuseSession: false,
          ...(child ? { role: "worker", parentRunId: first.run.id } : {}),
        },
        child ? { integrationTurnId: first.turnId } : undefined,
      );
      await cp.waitForRun(run.id);
    }
    await submit("Different task");
    const next = await submit("Second", taskId);
    expect(execute.mock.calls.map(([r]) => r.botInstructions)).toEqual([
      instructions,
      instructions,
      undefined,
      undefined,
      "Changed",
      instructions,
    ]);
    const response = await request(url);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toEqual({
      turns: [
        completed,
        {
          id: next.turnId,
          prompt: "Second",
          createdAt: next.run.createdAt,
          status: "completed",
          completedAt: next.run.endedAt,
          reply: next.run.transcript?.assistantText.trim(),
        },
      ],
    });
    cp.sqlite
      .prepare("UPDATE runs SET superseded_by_rewind_id = 'rewind' WHERE id = ?")
      .run(next.run.id);
    expect(await (await request(url)).json()).toEqual({ turns: [completed] });
    cp.sqlite
      .prepare("UPDATE runs SET superseded_by_rewind_id = 'rewind' WHERE id = ?")
      .run(final.id);
    expect(await (await request(url)).json()).toEqual({ turns: [] });
  });

  it("omits partial text and provider errors for failed turns", async () => {
    const { mock } = registerMock();
    await paired();
    mock.setHandler(async ({ onEvent }) => {
      await onEvent({ kind: "delta", channel: "assistant", text: "Partial output" });
      await onEvent({ kind: "error", message: "Private provider failure" });
    });
    const { taskId, turnId, run } = await submit("Try");
    expect(await (await request(turnsUrl(taskId))).json()).toEqual({
      turns: [
        {
          id: turnId,
          prompt: "Try",
          createdAt: run.createdAt,
          completedAt: run.endedAt,
          status: "failed",
        },
      ],
    });
  });

  it("rejects open Hubs, non-admin bearers and malformed input before launching", async () => {
    const open = new VaelServer(cp);
    expect((await open.app.request(BOT_API)).status).toBe(403);
    expect(
      (await open.app.request(BOT_API, { method: "POST", body: JSON.stringify(connect) })).status,
    ).toBe(403);
    expect((await request(BOT_API, connect, "other")).status).toBe(401);
    const bad = await request(BOT_API, { ...connect, clientFile: "/tmp/user-supplied" });
    expect(bad.status).toBe(400);
    expect(await bad.text()).not.toContain(connect.clientSecret);
    expect(launch).not.toHaveBeenCalled();
    expect((await request()).headers.get("cache-control")).toContain("no-store");
  });

  it("reports the current default lead independently of channel status", async () => {
    await cp.stopAsync();
    start(origin, false);
    expect(await paired()).toMatchObject({ status: "online", defaultLeadAgentId: "" });
    cp.updateSettings({ defaultLeadAgentId: "test-provider" });
    expect(await view()).toMatchObject({ status: "online", defaultLeadAgentId: "test-provider" });
    expect(launch).toHaveBeenCalledOnce();
  });

  it("tokens remain private, pairing is one-time and a failed approval rolls back", async () => {
    const code = await setup();
    const credential = path.join(dataDir, "bots", `${id}.json`);
    if (process.platform !== "win32") expect(statSync(credential).mode & 0o777).toBe(0o600);
    expect(config.active).toBeUndefined();
    expect((await request(BOT_API, connect)).status).toBe(409);
    expect(launch).toHaveBeenCalledOnce();
    const event = { type: "bind" as const, messageId: "A", owner, chat, code };
    for (const wrong of [undefined, "000000"]) callback({ ...event, code: wrong });
    expect((await view()).pending).toBeUndefined();
    callback(event);
    const { pending } = await view();
    callback({ ...event, messageId: "B", owner: { ...owner, sender: "different" } });
    expect((await view()).pending).toEqual(pending);
    expect(cp.integrations.list()).toEqual([]);
    const rejected = await act({ action: "reject", requestId: pending?.requestId });
    expect(rejected.status).toBe(200);
    const next = (await view()).pairing?.code;
    expect(next).not.toEqual(code);
    callback({ ...event, messageId: "C" });
    expect((await view()).pending).toBeUndefined();
    callback({ ...event, code: next, messageId: "D" });
    const requestId = (await view()).pending?.requestId;
    const approve = { action: "approve", requestId };
    expect((await act({ ...approve, requestId: pending?.requestId })).status).toBe(409);
    expect(
      (await act({ ...approve, policy: { profileId: "missing" } })).status,
    ).toBeGreaterThanOrEqual(400);
    expect(cp.integrations.list()).toHaveLength(0);
    const both = await Promise.all([act(approve), act(approve)]);
    expect(both.map((v) => v.status).sort()).toEqual([200, 409]);
    expect(config.active?.chats).toEqual([chat]);
    expect((await view()).policy).toEqual({ readOnly: true, initialRepos: [] });
    const scoped = config.active?.token ?? "";
    expect(scoped).not.toBe(admin);
    expect(cp.integrations.authenticate(scoped).id).toBe(id);
    expect((await request(BOT_API, undefined, scoped)).status).toBe(401);
    const stored =
      JSON.stringify(cp.sqlite.prepare("SELECT * FROM bot_connections").all()) +
      JSON.stringify(await list());
    for (const value of [connect.clientSecret, admin, scoped]) expect(stored).not.toContain(value);
    expect(readFileSync(credential, "utf8")).not.toContain(admin);
    expect((await act({ action: "policy", policy: { readOnly: false } })).status).toBe(200);
    expect(cp.integrations.authenticate(scoped).readOnly).toBe(false);
    expect((await act({ action: "disconnect" })).status).toBe(200);
    expect(existsSync(credential)).toBe(false);
    expect(stop).toHaveBeenCalledOnce();
    expect(() => cp.integrations.authenticate(scoped)).toThrow();
    expect((await list()).connections).toEqual([]);
  });

  const notices = () => sent.filter((item) => item.type === "pairingNotice");

  it("acknowledges valid requests only and publishes a minimal, deduplicated review list", async () => {
    const code = await setup();
    const updates: unknown[] = [];
    cp.subscribeTransient(({ method, params }) => {
      if (method === "vael.botConnectionRequests") updates.push(params);
    });
    const event = { type: "bind", messageId: "arrival", owner, chat, code } as const;
    callback({ ...event, messageId: "wrong", code: "000000" });
    expect(notices()).toEqual([]);
    callback(event);
    const { pending, pairingDelivery } = await view();
    if (!pending) throw new Error("Missing pairing");
    const { requestId, expiresAt } = pending;
    expect(Object.keys(pending).sort()).toEqual(["chat", "expiresAt", "owner", "requestId"]);
    expect(pairingDelivery).toEqual({
      requestId,
      stage: "pending",
      chatId: chat.id,
      status: "sending",
    });
    expect(updates).toEqual([[{ connectionId: id, requestId, expiresAt }]]);
    expect(cp.bots.connectionRequests()).toEqual(updates[0]);
    callback(event);
    callback({ ...event, messageId: "b", chat: dm });
    callback({ ...event, messageId: "c", code: "000000" });
    callback({ ...event, messageId: "d", owner: { ...owner, tenant: "other" } });
    callback({ ...event, messageId: "e", owner: { ...owner, sender: "other" } });
    expect(notices()).toEqual([
      {
        type: "pairingNotice",
        stage: "pending",
        owner,
        chatId: chat.id,
        requestId,
        messageId: event.messageId,
        expiresAt,
        additional: false,
      },
    ]);
    callback({ ...event, messageId: "repeat" });
    callback({ ...event, messageId: "again" });
    expect(notices().map((n) => n.stage)).toEqual(["pending", "reminder"]);
    expect((await view()).pending).toEqual(pending);
    expect(config.active).toBeUndefined();
    expect(cp.listTasks()).toHaveLength(0);
    await act({ action: "reject", requestId });
    expect(notices().at(-1)).toMatchObject({ stage: "rejected", requestId });
    expect(updates).toHaveLength(2);
    expect(updates[1]).toEqual([]);
    expect(cp.bots.connectionRequests()).toEqual([]);
    expect(cp.integrations.list()).toEqual([]);
  });

  it("waits for the activated gateway and fences stale receipt results without changing access", async () => {
    const code = await setup();
    callback({ type: "bind", messageId: "first", owner, chat, code });
    const requestId = (await view()).pending?.requestId;
    if (!requestId) throw new Error("Missing request ID");
    callback({ type: "pairingNotice", requestId, stage: "pending", ok: false });
    expect((await view()).pairingDelivery?.status).toBe("failed");
    autoOnline = false;
    expect((await act({ action: "approve", requestId })).status).toBe(200);
    expect(await view()).toMatchObject({
      status: "connecting",
      pairingDelivery: { stage: "approved", status: "waiting" },
    });
    expect(notices()).toHaveLength(1);
    callback({ type: "status", status: "online" });
    callback({ type: "status", status: "online" });
    expect(notices().map((n) => n.stage)).toEqual(["pending", "approved"]);
    callback({ type: "pairingNotice", requestId, stage: "pending", ok: false });
    callback({ type: "pairingNotice", requestId: "other", stage: "approved", ok: false });
    expect((await view()).pairingDelivery?.status).toBe("sending");
    callback({ type: "pairingNotice", requestId, stage: "approved", ok: true });
    expect((await view()).pairingDelivery?.status).toBe("sent");
    callback({ type: "bind", messageId: "next", owner, chat: dm });
    const next = (await view()).pending?.requestId;
    if (!next) throw new Error("Missing additional chat request");
    await act({ action: "approve", requestId: next });
    expect(sent.slice(-2).map((item) => item.type)).toEqual(["configure", "pairingNotice"]);
    expect(notices().at(-1)).toMatchObject({ stage: "approved", additional: true, chatId: dm.id });
    callback({ type: "pairingNotice", requestId: next, stage: "approved", ok: false });
    expect((await view()).pairingDelivery?.status).toBe("failed");
    expect((await view()).chats).toHaveLength(2);
    expect((await act({ action: "test", chatId: chat.id })).status).toBe(200);
    expect((await view()).pairingDelivery?.status).toBe("failed");
    expect((await act({ action: "test", chatId: dm.id })).status).toBe(200);
    expect((await view()).pairingDelivery).toBeUndefined();
    expect(cp.listTasks()).toHaveLength(0);
  });

  it("retiring a code ends its review and late worker replies cannot reopen it", async () => {
    const code = await setup();
    callback({ type: "bind", messageId: "first", owner, chat, code });
    const requestId = (await view()).pending?.requestId;
    if (!requestId) throw new Error("Missing request");
    await act({ action: "refresh" });
    expect(notices().at(-1)).toMatchObject({ stage: "expired", requestId });
    const next = (await view()).pairing?.code;
    expect(next).not.toEqual(code);
    callback({ type: "bind", messageId: "second", owner, chat, code: next });
    callback({ type: "pairingNotice", requestId, stage: "expired", ok: false });
    expect((await view()).pairingDelivery?.stage).toBe("pending");
    expect((await act({ action: "approve", requestId })).status).toBe(409);
    expect(cp.bots.connectionRequests()).toHaveLength(1);
  });

  it("expires pending requests without a client polling and cancels timers on pause", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const code = await setup();
    callback({ type: "bind", messageId: "first", owner, chat, code });
    vi.setSystemTime(Date.now() - 1_000);
    vi.advanceTimersByTime(5 * 60_000);
    expect(notices().map((n) => n.stage)).toEqual(["pending", "expired"]);
    expect(cp.bots.connectionRequests()).toEqual([]);
    expect((await view()).pending).toBeUndefined();
    await act({ action: "refresh" });
    callback({
      type: "bind",
      messageId: "second",
      owner,
      chat,
      code: (await view()).pairing?.code,
    });
    expect(cp.bots.connectionRequests()).toHaveLength(1);
    await act({ action: "pause" });
    vi.advanceTimersByTime(5 * 60_000);
    expect(cp.bots.connectionRequests()).toEqual([]);
    expect(notices().map((n) => n.stage)).toEqual(["pending", "expired", "pending"]);
    expect((await view()).pairingDelivery).toBeUndefined();
  });

  it("expires both setup codes and pending requests, and invalidates the code after repeated failures", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let code = await setup();
    const send = (value?: string) =>
      callback({ type: "bind", messageId: randomUUID(), code: value, owner, chat });
    for (let i = 0; i < 10; i++) send("000000");
    send(code);
    expect((await view()).pending).toBeUndefined();
    await act({ action: "refresh" });
    code = (await view()).pairing?.code;
    vi.setSystemTime(Date.now() + 301000);
    send(code);
    expect((await view()).pending).toBeUndefined();
    await act({ action: "refresh" });
    send((await view()).pairing?.code);
    const requestId = (await view()).pending?.requestId;
    expect(requestId).toBeTruthy();
    vi.setSystemTime(Date.now() + 301000);
    expect((await act({ action: "approve", requestId })).status).toBe(409);
    expect(cp.integrations.list()).toEqual([]);
  });

  it("authorizes only a paired owner, applies chat changes in place and confirms actual delivery", async () => {
    const c = await paired();
    const message = { type: "bind" as const, owner, chat: dm, messageId: "direct" };
    callback({ ...message, owner: { ...owner, tenant: "another" } });
    callback({ ...message, owner: { ...owner, sender: "different" } });
    callback({ ...message, code: "123456" });
    expect((await view()).pending).toBeUndefined();
    callback(message);
    const requestId = (await view()).pending?.requestId;
    expect((await act({ action: "approve", requestId, policy: { readOnly: false } })).status).toBe(
      409,
    );
    expect((await act({ action: "approve", requestId })).status).toBe(200);
    expect(config.active?.chats).toEqual([chat, dm]);
    expect(launch).toHaveBeenCalledOnce();
    const test = { action: "test", chatId: chat.id };
    expect((await act(test)).status).toBe(200);
    delivery = false;
    expect((await act(test)).status).toBe(409);
    expect(cp.listTasks()).toHaveLength(0);
    cp.bots.assertActor(id, actorId);
    await act({ action: "pauseChat", chatId: chat.id });
    expect(config.active?.chats).toEqual([dm]);
    expect((await act(test)).status).toBe(409);
    const r = await request(
      `${INTEGRATION_API}/commands`,
      { actorId, kind: "submit", requestId: "one", prompt: "work" },
      config.active?.token,
    );
    expect(r.status).toBe(403);
    expect(cp.listTasks()).toHaveLength(0);
    await act({ action: "resumeChat", chatId: chat.id });
    await act({ action: "unbind", chatId: dm.id });
    callback(message);
    expect((await view()).pending).toBeUndefined();
    expect((await view()).chats).toEqual(c.chats);
    expect(launch).toHaveBeenCalledOnce();
  });

  it("checks without posting and returns unverified health when the worker lacks permission", async () => {
    const before = await paired();
    sent.length = 0;
    const response = act(checkGroup);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const input = sent[0];
    expect(input).toEqual({ type: "checkChat", requestId: expect.any(String), chatId: chat.id });
    if (input?.type !== "checkChat") throw new Error("Missing group check");
    const { requestId } = input;
    callback({ type: "test", requestId, ok: false });
    callback({ type: "checkChat", requestId: "unrelated", ok: false });
    const health = { state: "unverified", checkedAt: 123, checkIssue: "permission" } as const;
    callback({ type: "chatHealth", chatId: chat.id, health });
    callback({ type: "checkChat", requestId, ok: true });
    const result = await response;
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({
      connection: { ...before, chats: [{ ...before.chats[0], health }] },
    });
    expect(sent).toEqual([input]);

    const unsafe = { state: "available" as const, detail: connect.clientSecret };
    callback({ type: "chatHealth", chatId: chat.id, health: unsafe });
    const stored = JSON.stringify(cp.sqlite.prepare("SELECT * FROM bot_connections").all());
    const listed = JSON.stringify(await list());
    for (const secret of [connect.clientSecret, admin, config.active?.token ?? ""]) {
      expect(stored).not.toContain(secret);
      expect(listed).not.toContain(secret);
    }
    await cp.stopAsync();
    start();
    expect((await view()).chats[0]?.health).toEqual(health);
    expect(config.active?.chats).toEqual([chat]);
    callback({ type: "status", status: "connecting" });
    const available = { state: "available", lastConfirmedAt: 456 } as const;
    callback({ type: "chatHealth", chatId: chat.id, health: available });
    expect((await view()).chats[0]?.health).toEqual(available);
    expect((await view()).status).toBe("connecting");
  });

  it("blocks delivery until a fresh mention but still allows manual checks", async () => {
    await paired();
    const test = { action: "test", chatId: chat.id };
    sent.length = 0;
    for (const state of ["absent", "awaiting_mention"] as const) {
      callback({ type: "chatHealth", chatId: chat.id, health: { state } });
      expect((await act(test)).status).toBe(409);
      const pending = cp.bots.act(id, checkGroup);
      const input = sent.pop();
      if (input?.type !== "checkChat") throw new Error("Missing group check");
      callback({ type: "checkChat", requestId: input.requestId, ok: true });
      expect((await pending)?.chats[0]?.health).toEqual({ state });
      expect(sent).toEqual([]);
    }
    callback({ type: "chatHealth", chatId: chat.id, health: { state: "available" } });
    expect((await act(test)).status).toBe(200);
  });

  it("restricts checks to admins and ignores reports outside the current active group", async () => {
    const before = await paired();
    const other = { ...chat, id: "group:other" };
    for (const target of [dm, other]) {
      callback({ type: "bind", owner, chat: target, messageId: target.id });
      const requestId = (await view()).pending?.requestId;
      expect((await act({ action: "approve", requestId })).status).toBe(200);
    }
    const report = { type: "chatHealth", chatId: chat.id, health: { state: "absent" } } as const;
    sent.length = 0;
    expect((await request(`${BOT_API}/${id}`, checkGroup, config.active?.token)).status).toBe(401);
    for (const chatId of [dm.id, "unknown"]) {
      expect((await act({ ...checkGroup, chatId })).status).toBe(409);
      callback({ ...report, chatId });
    }
    expect((await view()).chats[1]).not.toHaveProperty("health");
    callback({ type: "status", status: "reconnecting" });
    expect((await act(checkGroup)).status).toBe(409);
    await act({ action: "pauseChat", chatId: chat.id });
    callback(report);
    expect((await act(checkGroup)).status).toBe(409);
    await act({ action: "resumeChat", chatId: chat.id });
    const stale = callback;
    await act({ action: "pause" });
    expect((await act(checkGroup)).status).toBe(409);
    await act({ action: "resume" });
    stale(report);
    expect((await view()).chats[0]).toEqual(before.chats[0]);
    callback(report);
    expect((await view()).chats.map((c) => c.health)).toEqual([
      report.health,
      undefined,
      undefined,
    ]);
    await act({ action: "unbind", chatId: chat.id });
    callback(report);
    expect((await act(checkGroup)).status).toBe(409);
    expect((await view()).chats.map((c) => c.id)).toEqual([dm.id, other.id]);
    expect(sent.every((input) => input.type === "configure")).toBe(true);
    expect((await act({ action: "test", chatId: dm.id })).status).toBe(200);
  });

  it("cancels checks on timeout, chat pause and grant revocation and fences late replies", async () => {
    await paired();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    function startCheck() {
      const rejected = expect(cp.bots.act(id, checkGroup)).rejects.toMatchObject({
        code: "CONFLICT",
      });
      const input = sent.pop();
      if (input?.type !== "checkChat") throw new Error("Missing group check");
      return { requestId: input.requestId, rejected };
    }
    const failed = startCheck();
    callback({ type: "checkChat", requestId: failed.requestId, ok: false });
    await failed.rejected;
    const timedOut = startCheck();
    await vi.advanceTimersByTimeAsync(20_000);
    await timedOut.rejected;
    const paused = startCheck();
    callback({ type: "checkChat", requestId: timedOut.requestId, ok: true });
    await act({ action: "pauseChat", chatId: chat.id });
    await paused.rejected;
    await act({ action: "resumeChat", chatId: chat.id });
    const revoked = startCheck();
    cp.integrations.revoke(id);
    await revoked.rejected;
    callback({ type: "chatHealth", chatId: chat.id, health: { state: "available" } });
    expect((await view()).chats[0]).not.toHaveProperty("health");
    expect((await act(checkGroup)).status).toBe(409);
  });

  it("keeps the database identity across a port change, resumes and stops on external revocation", async () => {
    await paired();
    const oldConfig = config.active;
    const oldWorker = callback;
    expect((await act({ action: "pause" })).status).toBe(200);
    expect(stop).toHaveBeenCalledOnce();
    oldWorker({ type: "bind", owner, chat: dm, messageId: "stale" });
    await cp.stopAsync();
    const newPort = "http://127.0.0.1:10344";
    start(newPort);
    expect(launch).toHaveBeenCalledOnce();
    expect((await view()).status).toBe("paused");
    await act({ action: "resume" });
    expect(config.active).toEqual({ ...oldConfig, hubUrl: newPort });
    await cp.stopAsync();
    start(newPort);
    expect(launch).toHaveBeenCalledTimes(3);
    expect(config.active).toEqual({ ...oldConfig, hubUrl: newPort });
    await act({ action: "credentials", clientSecret: "replacement" });
    expect(config.clientSecret).toBe("replacement");
    expect(config.active?.token).toBe(oldConfig?.token);
    cp.integrations.revoke(id);
    expect(stop).toHaveBeenCalledOnce();
    expect((await view()).status).toBe("error");
    await act({ action: "retry" });
    expect(launch).toHaveBeenCalledTimes(4);
  });

  it("rediscovers only verified private legacy grants and reuses the exact database", async () => {
    const grant = cp.integrations.grant({
      id: "dingtalk",
      label: "Existing",
      tokenHash: hashRunToken(grantToken),
      readOnly: true,
      permissionMode: "ask",
      initialRepos: [],
    });
    const dir = `${dataDir}-bots`;
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(path.join(dir, "dingtalk.token"), "stale", { mode: 0o600 });
    const file = path.join(dir, "dingtalk-2.token");
    writeFileSync(file, grantToken, { mode: 0o600 });
    expect((await list()).reusable.map((g) => g.id)).toEqual([grant.id]);
    await setup(grant.id);
    expect((await list()).reusable).toEqual([]);
    await act({ action: "disconnect" });
    expect(cp.integrations.authenticate(grantToken).id).toBe(grant.id);
    const managed = await paired(grant.id);
    expect(config.active?.database).toEqual(`${file}.sqlite`);
    expect(config.active?.token).toEqual(grantToken);
    expect(managed.reused).toBe(true);
    expect((await act({ action: "policy", policy: { readOnly: false } })).status).toBe(409);
    expect(cp.integrations.list()).toHaveLength(1);
    expect(JSON.stringify(await list())).not.toContain(grantToken);
    await act({ action: "disconnect" });
    expect(readFileSync(file, "utf8")).toBe(grantToken);
    expect(() => cp.integrations.authenticate(grantToken)).toThrow();
  });

  it("refuses a mismatched foreground store before changing its grant", async () => {
    const grant = cp.integrations.grant({
      id: "pilot",
      label: "Existing",
      tokenHash: hashRunToken(grantToken),
      readOnly: true,
      permissionMode: "ask",
      initialRepos: [],
    });
    const dir = `${dataDir}-bots`;
    mkdirSync(dir, { mode: 0o700 });
    const file = path.join(dir, "pilot.token");
    writeFileSync(file, grantToken, { mode: 0o600 });
    const database = `${file}.sqlite`;
    writeFileSync(database, "", { mode: 0o600 });
    const old = new Database(database);
    const alias = "http://localhost:10341";
    const previousHub = JSON.stringify([alias, grant.id, grant.createdAt]);
    old.exec("CREATE TABLE checkpoint(id INTEGER PRIMARY KEY,identity TEXT NOT NULL)");
    old
      .prepare("INSERT INTO checkpoint VALUES(1,?)")
      .run(hashRunToken(JSON.stringify([previousHub, installation])));
    old.close();
    const code = await setup(grant.id);
    callback({
      type: "bind",
      code,
      owner: { ...owner, sender: "mismatch" },
      chat,
      messageId: "first",
    });
    const requestId = (await view()).pending?.requestId;
    expect((await act({ action: "approve", requestId })).status).toBe(409);
    expect((await view()).owner).toBeUndefined();
    expect(cp.integrations.authenticate(grantToken)).toEqual(grant);
    await act({ action: "reject", requestId });
    callback({
      type: "bind",
      code: (await view()).pairing?.code,
      owner,
      chat,
      messageId: "second",
    });
    const response = await act({ action: "approve", requestId: (await view()).pending?.requestId });
    expect(response.status).toBe(200);
    expect(config.active?.identityOrigin).toBe(alias);
    expect(config.active?.hubUrl).toBe(origin);
  });

  it("only offers scanning with a registration source and never serializes the resulting secret", async () => {
    const path = `${BOT_API}/scan`;
    expect((await list()).scanAvailable).toBe(false);
    expect((await request(path, {})).status).toBe(501);
    await cp.stopAsync();
    vi.stubEnv(`${BRAND.envPrefix}DINGTALK_REGISTRATION_SOURCE`, "test-source");
    start();
    expect((await list()).scanAvailable).toBe(true);
    const scan = (await (await request(path, {})).json()) as BotScan;
    const url = `${path}/${scan.id}`;
    const until = Date.now() + 10000;
    const verificationUrl = "https://open.dingtalk.com/registration";
    callback({ type: "registration", verificationUrl, expiresAt: until });
    expect(await (await request(url)).json()).toMatchObject({ status: "waiting", verificationUrl });
    const worker = stop;
    callback({
      type: "registered",
      clientId: connect.clientId,
      clientSecret: connect.clientSecret,
    });
    await vi.waitFor(() => expect(cp.bots.registration.get(scan.id).status).toBe("connected"));
    const result = await (await request(url)).text();
    expect(result).not.toContain(connect.clientSecret);
    expect(result).not.toContain(verificationUrl);
    expect(worker).toHaveBeenCalled();
    expect(config.active).toBeUndefined();
    expect((await list()).connections).toHaveLength(1);
    expect(cp.integrations.list()).toEqual([]);
    const next = (await (await request(path, {})).json()) as BotScan;
    const otherUrl = `${path}/${next.id}`;
    await server.app.request(otherUrl, {
      method: "DELETE",
      headers: { authorization: `Bearer ${admin}` },
    });
    expect(await (await request(otherUrl)).json()).toMatchObject({ status: "expired" });
    callback({ type: "registered", clientId: "unwanted", clientSecret: "test-secret" });
    expect((await list()).connections).toHaveLength(1);
  });

  it("fences stale processes and cancels crash retries after a pause", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await paired();
    const stale = callback;
    exit();
    expect((await view()).status).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(1100);
    expect(launch).toHaveBeenCalledTimes(2);
    stale({ type: "status", status: "error", issue: "old worker" });
    expect((await view()).status).toBe("online");
    exit();
    await act({ action: "pause" });
    await vi.advanceTimersByTimeAsync(180000);
    expect(launch).toHaveBeenCalledTimes(2);
  });
});
