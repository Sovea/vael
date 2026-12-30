import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execGit, LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import {
  BRAND,
  CreateTaskInputSchema,
  EnqueueMessageInputSchema,
  INTEGRATION_API,
  IntegrationEventPageSchema,
  IntegrationReceiptSchema,
  type NodeExecuteRunRequest,
  type NormalizedRunEvent,
  type ReplyMode,
  UpsertAgentProfileInputSchema,
} from "@vael/shared";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { exportHubBundle, writeHubMigrationState } from "../src/hub-migration.js";
import { VaelServer } from "../src/server.js";

const hub = "owner-secret";
const bearer = "scoped-secret";
const actorId = "origin";
const admin = "/api/integration-clients";
const grant = {
  id: "pilot",
  label: "Pilot",
  tokenHash: createHash("sha256").update(bearer).digest("hex"),
};
const submit = { kind: "submit", actorId, requestId: "one", prompt: "First question" };

describe("Scoped integration HTTP API", () => {
  let dataDir: string;
  let cp: VaelControlPlane;
  let server: VaelServer;
  let mock: MockProviderAdapter;
  let node: LocalInProcessNode;

  async function start(enableMockAgent = true) {
    mock = new MockProviderAdapter();
    node = new LocalInProcessNode({
      dataDir,
      mockAdapter: mock,
      registryUrl: "http://127.0.0.1:1/offline",
    });
    cp = new VaelControlPlane({ dataDir, localNode: node, enableMockAgent });
    await cp.start();
    server = new VaelServer(cp, { authToken: hub });
  }

  async function request(
    url: string,
    token = bearer,
    body?: unknown,
    method = body ? "POST" : "GET",
  ) {
    return server.app.request(url, {
      method,
      headers: { Authorization: `Bearer ${token}` },
      body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
    });
  }
  const command = (input: unknown, token = bearer) =>
    request(`${INTEGRATION_API}/commands`, token, input);
  async function accepted(input: unknown, token = bearer) {
    const res = await command(input, token);
    const data = await res.json();
    expect(res.status, JSON.stringify(data)).toBe(200);
    return IntegrationReceiptSchema.parse(data);
  }
  async function poll(after = 0, token = bearer) {
    const res = await request(`${INTEGRATION_API}/events?after=${after}`, token);
    return IntegrationEventPageSchema.parse(await res.json());
  }
  async function livePage(after = cp.getLatestEventSeq(), token = bearer) {
    const res = await request(`${INTEGRATION_API}/events?after=${after}&live=1`, token);
    expect(res.status).toBe(200);
    return IntegrationEventPageSchema.parse(await res.json());
  }
  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(os.tmpdir(), "integration-"));
    await start();
    const res = await request(admin, hub, grant);
    expect(res.status).toBe(201);
    expect(await res.text()).not.toContain(grant.tokenHash);
  });
  afterEach(async () => {
    await cp.stopAsync();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("separates credentials, requires Hub auth, rejects extra fields and checks revocation", async () => {
    const disabled = new VaelServer(cp, {});
    for (const url of [admin, `${INTEGRATION_API}/me`])
      expect((await disabled.app.request(url)).status).toBe(401);
    for (const url of [admin, "/api/tasks", `${INTEGRATION_API}/events/other`])
      expect((await request(url)).status).toBe(401);
    expect((await request("/api/ws-tickets", bearer, {})).status).toBe(401);
    expect((await request(`${INTEGRATION_API}/me`, hub)).status).toBe(401);
    expect((await request(`${INTEGRATION_API}/me`)).status).toBe(200);
    expect(
      (await request(admin, hub, { ...grant, initialRepos: ["https://example.org"] })).status,
    ).toBe(400);
    expect((await command({ ...submit, nodeId: "other" })).status).toBe(400);
    await expect((await request(admin, hub)).text()).resolves.not.toContain("tokenHash");
    expect((await request(`${admin}/pilot`, hub, undefined, "DELETE")).status).toBe(200);
    expect((await command(submit)).status).toBe(401);
    expect((await request(`${INTEGRATION_API}/events`)).status).toBe(401);
  });

  it("selects a ready provider once and preserves it through unrelated preference updates", async () => {
    await cp.stopAsync();
    await start(false);
    const patch = (value: unknown) => request("/api/settings", hub, value, "PUT");
    expect((await patch({ counselEnabled: true })).status).toBe(200);
    cp.configureAgent("mock", { enabled: false, defaultModel: "chosen" });
    await cp.probeAgent("mock");
    expect(cp.getSettings().defaultLeadAgentId).toBe("");
    cp.configureAgent("mock", { enabled: true });
    await cp.probeAgent("mock");
    expect(cp.getSettings()).toMatchObject({
      defaultLeadAgentId: "mock",
      defaultLeadModel: "chosen",
      leadOnboarding: { state: "automatic" },
      counselEnabled: true,
    });
    expect((await patch({ fetchRemoteOnMount: false })).status).toBe(200);
    const first = await accepted(submit);
    expect(await cp.waitForRun(String(first.runId))).toMatchObject({
      agentId: "mock",
      model: "chosen",
    });
    expect(cp.getSettings()).toMatchObject({ fetchRemoteOnMount: false, counselEnabled: true });
    const url = "/api/settings/undo-auto-lead";
    expect((await request(url, bearer, {})).status).not.toBe(200);
    expect((await request(url, hub, {})).status).toBe(200);
    expect(cp.getSettings()).toMatchObject({
      defaultLeadAgentId: "",
      defaultLeadModel: "default",
      fetchRemoteOnMount: false,
    });
    await cp.stopAsync();
    await start(false);
    await patch({ leadOnboarding: { state: "pending" } });
    await cp.probeAgent("mock");
    expect(cp.getSettings().defaultLeadAgentId).toBe("");
    expect((await request(url, hub, {})).status).toBe(409);
  });

  it("does not reset an explicit choice made during a probe or accept a stale undo", async () => {
    cp.configureAgent("mock", { enabled: true });
    const probing = cp.probeAgent("mock");
    cp.updateSettings({ defaultLeadAgentId: "manual", defaultLeadModel: "v1" });
    await probing;
    expect(cp.getSettings().defaultLeadAgentId).toBe("manual");
    expect((await request("/api/settings/undo-auto-lead", hub, {})).status).toBe(409);
    expect(cp.getSettings().defaultLeadModel).toBe("v1");
    cp.updateSettings({ defaultLeadAgentId: "" });
    await cp.probeAgent("mock");
    expect(cp.getSettings().defaultLeadAgentId).toBe("");
  });

  it("leaves legacy Hubs without saved defaults alone even after a successful probe", async () => {
    await cp.stopAsync();
    const db = new Database(path.join(dataDir, `${BRAND.cli}.db`));
    db.exec("DELETE FROM vael_settings WHERE key='global'");
    db.close();
    await start(false);
    cp.configureAgent("mock", { enabled: true });
    await cp.probeAgent("mock");
    expect(cp.getSettings().defaultLeadAgentId).toBe("");
    expect(cp.getSettings().leadOnboarding).toBeUndefined();
  });

  it("never routes new bot tasks to a disabled automatic lead or its replacement", async () => {
    cp.configureAgent("mock", { enabled: true });
    await cp.probeAgent("mock");
    cp.configureAgent("mock", { enabled: false });
    cp.configureAgent("mock:replacement", { enabled: true });
    await cp.probeAgent("mock:replacement");
    expect(cp.getSettings().defaultLeadAgentId).toBe("mock");
    const rejected = await command(submit);
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toMatchObject({
      error: { details: { reason: "lead_unavailable" } },
    });
    expect(cp.listTasks()).toHaveLength(0);
  });

  it("requires a manual choice when several providers are configured before probing", async () => {
    cp.configureAgent("mock", { enabled: true });
    cp.configureAgent("mock:other", { enabled: true });
    await cp.probeAgent("mock");
    cp.unconfigureAgent("mock:other");
    await cp.probeAgent("mock");
    expect(cp.getSettings().defaultLeadAgentId).toBe("");
  });

  it("rejects a missing default lead before allocating a task and picks up a saved default without reconnecting", async () => {
    await cp.stopAsync();
    await start(false);
    const workspace = vi.spyOn(node, "ensureTaskWorkspace");
    const res = await command(submit);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: { code: "VALIDATION_ERROR", details: { reason: "lead_unconfigured" } },
    });
    expect(cp.listTasks()).toHaveLength(0);
    expect(workspace).not.toHaveBeenCalled();
    cp.updateSettings({ defaultLeadAgentId: "mock", defaultLeadModel: "configured" });
    const receipt = await accepted(submit);
    const run = await cp.waitForRun(String(receipt.runId));
    expect(run).toMatchObject({ agentId: "mock", model: "configured", readOnly: true });
    expect(cp.listTasks()).toHaveLength(1);
    cp.updateSettings({ defaultLeadAgentId: "" });
    expect(await accepted(submit)).toEqual(receipt);
    const next = await accepted({ ...submit, requestId: "two", taskId: receipt.taskId });
    await cp.waitForRun(String(next.runId));
    expect(mock.traces).toHaveLength(2);
  });

  it("keeps turn ownership across archive and reopen and removes it on task deletion", async () => {
    const other = "other-client";
    await request(admin, hub, {
      ...grant,
      id: "other",
      tokenHash: createHash("sha256").update(other).digest("hex"),
    });
    const first = await accepted(submit);
    const { taskId } = first;
    await cp.waitForRun(String(first.runId));
    await cp.closeTask(taskId, { mode: "completed", deleteBranches: false, force: false });
    await cp.reopenTask(taskId);
    const next = await accepted({ ...submit, taskId, requestId: "two" });
    await cp.waitForRun(String(next.runId));

    expect(await cp.deleteTask(taskId)).toEqual({ deleted: true, taskId });
    expect((await command({ ...submit, taskId, requestId: "three" })).status).toBe(404);
    const legacy = await poll();
    expect(legacy.events).toEqual([]);
    expect(legacy).not.toHaveProperty("deletedTaskIds");
    const url = `${INTEGRATION_API}/events?deleted=1&after=0`;
    expect(await (await request(url, other)).json()).not.toHaveProperty("deletedTaskIds");
    const page = IntegrationEventPageSchema.parse(await (await request(url)).json());
    expect(page.deletedTaskIds).toEqual([taskId]);
    expect(page.cursor).toBe(legacy.cursor);
    const watched = await request(
      `${INTEGRATION_API}/events?deleted=1&live=1&watch=&after=${page.cursor}`,
    );
    expect(await watched.json()).not.toHaveProperty("deletedTaskIds");
    await cp.stopAsync();
    await start();
    expect((await command(submit)).status).toBe(404);
    expect(cp.listTasks()).toEqual([]);
    const independent = await accepted(submit, other);
    await cp.waitForRun(String(independent.runId));
  });

  it("blocks scoped writes on a retired Hub and preserves deletion markers on hot import", async () => {
    const first = await accepted(submit);
    await cp.waitForRun(String(first.runId));
    await cp.deleteTask(first.taskId);
    const bundle = exportHubBundle({ dataDir, sqlite: cp.sqlite });

    writeHubMigrationState(dataDir, {
      migratedToUrl: "https://new-hub.invalid",
      targetNodeId: null,
      migratedAt: Date.now(),
      reattachPairingCode: null,
      reattachCodeExpiresAt: null,
    });
    server = new VaelServer(cp, { authToken: hub });
    expect((await command({ ...submit, requestId: "new" })).status).toBe(409);
    expect(
      (await request(`${INTEGRATION_API}/attachments?actorId=origin`, bearer, new FormData()))
        .status,
    ).toBe(409);
    expect(cp.listTasks()).toEqual([]);

    const target = new VaelServer(
      new VaelControlPlane({ dataDir: path.join(dataDir, "target"), disableLocalNode: true }),
      { authToken: hub, host: "127.0.0.1", port: 0, disableAutoUpdateCheck: true },
    );
    await target.start();
    try {
      const imported = await target.app.request("/api/system/hub-bundle/import?force=1", {
        method: "POST",
        headers: { Authorization: `Bearer ${hub}` },
        body: new Uint8Array(bundle.buffer),
      });
      expect(imported.status).toBe(201);
      server = target;
      expect((await request(`${INTEGRATION_API}/me`)).status).toBe(200);
      expect((await request("/api/bots", hub)).status).toBe(200);
      expect(await (await request(admin, hub)).json()).toMatchObject({
        clients: [{ id: grant.id }],
      });
      expect((await command(submit)).status).toBe(404);
      expect(target.controlPlane.listTasks()).toEqual([]);
    } finally {
      await target.stop();
    }
  });

  it("rechecks the grant if it is revoked between admission and node dispatch", async () => {
    const first = await accepted(submit);
    await cp.waitForRun(String(first.runId));
    const workspace = node.ensureTaskWorkspace.bind(node);
    const preparing = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    vi.spyOn(node, "ensureTaskWorkspace").mockImplementationOnce(async (input) => {
      preparing.resolve();
      await resume.promise;
      return workspace(input);
    });
    const second = await accepted({ ...submit, requestId: "next", taskId: first.taskId });
    await preparing.promise;
    try {
      expect((await request(`${admin}/pilot`, hub, undefined, "DELETE")).status).toBe(200);
    } finally {
      resume.resolve();
    }
    await vi.waitFor(() => expect(cp.getRun(String(second.runId)).status).toBe("failed"));
    expect(mock.traces).toHaveLength(1);
  });

  it("recovers setup and replays one committed admission across races and restarts", async () => {
    vi.spyOn(node, "ensureTaskWorkspace").mockRejectedValueOnce(new Error("interrupted"));
    const failure = await command(submit);
    expect(failure.status).toBe(500);
    expect(await failure.text()).not.toContain("interrupted");
    expect(cp.listTasks()).toHaveLength(1);
    await cp.stopAsync();
    await start();
    const [first, second] = await Promise.all([accepted(submit), accepted(submit)]);
    expect(first).toEqual(second);
    await cp.waitForRun(String(first.runId));
    expect(cp.listTasks()).toHaveLength(1);
    expect(cp.listRuns(first.taskId)).toHaveLength(1);
    expect((await command({ ...submit, prompt: "changed" })).status).toBe(409);
    await cp.stopAsync();
    await start();
    expect(await accepted(submit)).toEqual(first);
    expect(
      (await command({ ...submit, taskId: first.taskId, requestId: "two", actorId: "other" }))
        .status,
    ).toBe(404);
    const secondToken = "another";
    await request(admin, hub, {
      ...grant,
      id: "second",
      tokenHash: createHash("sha256").update(secondToken).digest("hex"),
    });
    expect((await command({ ...submit, taskId: first.taskId }, secondToken)).status).toBe(404);
    expect((await poll(0, secondToken)).events).toEqual([]);
    const web = await cp.createTask(CreateTaskInputSchema.parse({ title: "Another task" }));
    expect((await command({ ...submit, taskId: web.id, requestId: "web" })).status).toBe(404);
  });

  it("pins registered repo, node and profile while overriding automatic permissions", async () => {
    await cp.stopAsync();
    await start(false);
    const localPath = path.join(dataDir, "source");
    await mkdir(localPath);
    await execGit(["init", "-b", "main"], localPath);
    await execGit(
      [
        "-c",
        "user.email=test@example.com",
        "-c",
        "user.name=Test",
        "commit",
        "--allow-empty",
        "-m",
        "Initial",
      ],
      localPath,
    );
    const repo = await cp.registerLocalOrRemoteRepo({ localPath, slug: "source" });
    const profile = cp.upsertProfile(
      UpsertAgentProfileInputSchema.parse({
        name: "Test",
        agentId: "mock",
        model: "pilot-model",
        permissionMode: "full_auto",
      }),
    );
    const token = "limited";
    const nodeId = node.descriptor.id;
    const res = await request(admin, hub, {
      ...grant,
      id: "repo",
      initialRepos: [repo.slug],
      profileId: profile.id,
      nodeId,
      tokenHash: createHash("sha256").update(token).digest("hex"),
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ client: { initialRepos: [repo.id] } });
    mock.setHandler(async ({ onEvent }) => {
      await onEvent({ kind: "error", message: "private provider failure" });
    });
    const receipt = IntegrationReceiptSchema.parse(await (await command(submit, token)).json());
    const run = await cp.waitForRun(String(receipt.runId));
    expect(run).toMatchObject({
      nodeId,
      profileId: profile.id,
      model: "pilot-model",
      permissionMode: "ask",
      readOnly: true,
    });
    expect(cp.getTask(receipt.taskId).mounts).toMatchObject([
      { repoId: repo.id, nodeId, mountMode: "worktree" },
    ]);
    expect((await poll(0, token)).events.at(-1)).toMatchObject({ kind: "turn.failed", text: "" });
  });

  it("keeps adjacent commentary and provider summaries out of the completed reply", async () => {
    mock.setHandler(async ({ onEvent }) => {
      await onEvent({
        kind: "delta",
        channel: "assistant",
        phase: "commentary",
        text: "internal progress",
      });
      await onEvent({ kind: "delta", channel: "assistant", text: "unmarked progress" });
      await onEvent({
        kind: "delta",
        channel: "assistant",
        phase: "final_answer",
        text: "**Complete",
      });
      await onEvent({ kind: "delta", channel: "assistant", phase: "final_answer", text: "**" });
      await onEvent({ kind: "finished", stopReason: "end_turn", summary: "diagnostics" });
    });
    const first = await accepted(submit);
    await cp.waitForRun(String(first.runId));
    const page = await poll();
    expect(page.events.at(-1)).toMatchObject({ kind: "turn.completed", text: "**Complete**" });
    mock.setHandler(async ({ onEvent }) => {
      await onEvent({ kind: "finished", stopReason: "end_turn", summary: "diagnostics" });
    });
    const second = await accepted({ ...submit, requestId: "two", taskId: first.taskId });
    await cp.waitForRun(String(second.runId));
    expect((await poll(page.cursor)).events.at(-1)).toMatchObject({
      kind: "turn.completed",
      text: "",
    });
  });

  it("binds multipart uploads to client and actor and returns only final text across event pages", async () => {
    const form = new FormData();
    form.set("file", new File(["secret upload"], "data.txt", { type: "text/plain" }));
    const res = await request(`${INTEGRATION_API}/attachments?actorId=${actorId}`, bearer, form);
    const { id } = (await res.json()) as { id: string };
    const input = { ...submit, attachmentIds: [id] };
    expect((await command({ ...input, actorId: "other" })).status).toBe(404);
    const toolsReady = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    mock.setHandler(async ({ onEvent }) => {
      await onEvent({ kind: "delta", channel: "thought", text: "private" });
      await onEvent({ kind: "delta", channel: "assistant", text: "working" });
      for (let n = 0; n < 201; n++)
        await onEvent({
          kind: "tool_use",
          toolCallId: String(n),
          name: "test",
          input: { raw: "private" },
        });
      toolsReady.resolve();
      await finish.promise;
      await onEvent({ kind: "delta", channel: "assistant", text: "final" });
      await onEvent({ kind: "finished", stopReason: "end_turn", summary: "private" });
    });
    const first = await accepted(input);
    // Tool events occupy a page only while the turn is live. Settlement compacts them.
    const a = await toolsReady.promise.then(() => poll()).finally(() => finish.resolve());
    await cp.waitForRun(String(first.runId));
    expect(cp.getAttachment(id).runId).toBe(first.runId);
    expect(a.hasMore).toBe(true);
    const b = await poll(a.cursor);
    expect(a.events.map((e) => e.kind)).toEqual(["turn.started"]);
    expect(b.events).toEqual([
      expect.objectContaining({ kind: "turn.completed", text: "final", turnId: first.turnId }),
    ]);
    expect(b.cursor).toBe(cp.getLatestEventSeq());
    mock.setHandler(null);
    const web = await cp.startRun(first.taskId, {
      agentId: "mock",
      prompt: "private Web question",
      cwdScope: ".",
      providerOptions: {},
      reuseSession: true,
    });
    await cp.waitForRun(web.id);
    expect((await poll(b.cursor)).events).toEqual([]);
    const next = await accepted({ ...submit, requestId: "two", taskId: first.taskId });
    await cp.waitForRun(String(next.runId));
    expect(cp.getRun(String(next.runId))).toMatchObject({ readOnly: true, permissionMode: "ask" });
  });

  async function startLiveRun(agentId: string, mode: ReplyMode | null = "unphased") {
    cp.updateSettings({ defaultLeadAgentId: agentId });
    vi.spyOn(node.acpAdapter, "execute").mockImplementation((ctx) =>
      mock.execute({
        ...ctx,
        onEvent: (event) =>
          ctx.onEvent(
            event.kind === "started" ? { ...event, replyMode: mode ?? undefined } : event,
          ),
      }),
    );
    const ready = Promise.withResolvers<NodeExecuteRunRequest>();
    const done = Promise.withResolvers<void>();
    mock.setHandler(async ({ request, onEvent }) => {
      ready.resolve(request);
      await done.promise;
      await onEvent({ kind: "finished", stopReason: "end_turn" });
    });
    const turn = await accepted(submit);
    const r = await ready.promise;
    expect(r.agentId).toBe(agentId);
    const emit = (event: NormalizedRunEvent, dispatchId = r.dispatchId) =>
      cp.handleNodeRunEvent(node.descriptor.id, r.runId, dispatchId, event);
    const base = {
      actorId,
      taskId: turn.taskId,
      turnId: turn.turnId,
      runId: r.runId,
      startedAt: cp.getRun(r.runId).startedAt,
    };
    const finish = async () => {
      done.resolve();
      await cp.waitForRun(r.runId);
    };
    return { base, emit, finish };
  }

  it("preserves the grant's approval policy during a writable integration run", async () => {
    cp.integrations.updatePolicy("pilot", { readOnly: false, initialRepos: [] });
    const { base, finish } = await startLiveRun("antigravity-acp");
    try {
      expect(cp.getRun(base.runId)).toMatchObject({ readOnly: false, permissionModeLocked: true });
      await expect(
        cp.updateRunPermissionMode(base.runId, { permissionMode: "full_auto" }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(cp.getRun(base.runId).permissionMode).toBe("ask");
    } finally {
      await finish();
    }
  });

  it("reports waiting without exposing an ACP input request to the bot", async () => {
    const { base, emit, finish } = await startLiveRun("fixture-acp");
    try {
      await emit({ kind: "delta", channel: "assistant", text: "Working draft" });
      const { runId, taskId } = base;
      const { nodeId, currentDispatchId } = cp.getRun(runId);
      const request = {
        requestId: "input",
        nodeId,
        runId,
        taskId,
        mode: "url" as const,
        message: "Private sign-in",
        url: "https://example.org/private",
        fields: [],
        createdAt: Date.now(),
      };
      cp.handleNodeElicitationRequest(nodeId, runId, "stale", request);
      expect(cp.listPendingElicitations(taskId)).toEqual([]);
      cp.handleNodeElicitationRequest(nodeId, runId, currentDispatchId ?? "", request);
      expect(cp.listPendingElicitations(taskId)).toEqual([request]);
      const page = await livePage();
      expect(page.live).toEqual([{ ...base, state: "waiting" }]);
      expect(JSON.stringify(page)).not.toContain(request.url);
      expect(JSON.stringify(page)).not.toContain(request.message);
    } finally {
      await finish();
    }
    expect(cp.listPendingElicitations(base.taskId)).toEqual([]);
  });

  it("limits opt-in activity to recent public categories and states on live and completed replies", async () => {
    const { emit, finish } = await startLiveRun("antigravity-acp");
    const read = async () =>
      IntegrationEventPageSchema.parse(
        await (
          await request(`${INTEGRATION_API}/events?after=0&live=1&activity=1&watch=`, bearer)
        ).json(),
      );
    try {
      await emit({
        kind: "tool_use",
        toolCallId: "opaque",
        name: "private command",
        toolKind: "execute",
        input: { value: "private input" },
      });
      expect((await livePage()).live?.[0]).not.toHaveProperty("activity");
      expect((await read()).live?.[0]?.activity).toEqual([{ kind: "execute", status: "running" }]);
      await emit({
        kind: "tool_result",
        toolCallId: "opaque",
        status: "completed",
        output: "private output",
      });
      await emit({ kind: "delta", channel: "assistant", text: "Finished" });
      const snapshot = await read();
      expect(snapshot.live?.[0]?.activity).toEqual([{ kind: "execute", status: "completed" }]);
      expect(JSON.stringify(snapshot)).not.toContain("private");
    } finally {
      await finish();
    }
    expect((await poll()).events.at(-1)).not.toHaveProperty("activity");
    expect((await read()).events.at(-1)).toMatchObject({
      kind: "turn.completed",
      text: "Finished",
      activity: [{ kind: "execute", status: "completed" }],
    });
  });

  it("streams assistant chunks without phase labels and replaces the draft after tools", async () => {
    const { base, emit, finish } = await startLiveRun("antigravity-acp");
    const delta = { kind: "delta", channel: "assistant" } as const;
    try {
      await emit({ ...delta, text: "stale", phase: "commentary" }, "stale");
      await emit({ kind: "delta", channel: "thought", text: "private" });
      expect((await livePage()).live).toEqual([{ ...base, state: "working" }]);
      await emit({ ...delta, text: "Checking" });
      expect((await livePage()).live).toEqual([{ ...base, state: "writing", text: "Checking" }]);
      await emit({ kind: "tool_use", toolCallId: "call", name: "private" });
      expect((await livePage()).live).toEqual([{ ...base, state: "tools" }]);
      await emit({
        kind: "tool_result",
        toolCallId: "call",
        status: "completed",
        output: "private",
      });
      expect((await livePage()).live).toEqual([{ ...base, state: "tools" }]);
      await emit({ ...delta, text: "**Hello" });
      expect((await livePage()).live).toEqual([{ ...base, state: "writing", text: "**Hello" }]);
      await emit({ kind: "usage", outputTokens: 3 });
      await emit({ ...delta, text: " world**" });
      expect((await livePage()).live).toEqual([
        { ...base, state: "writing", text: "**Hello world**" },
      ]);
    } finally {
      await finish();
    }
    expect((await poll()).events.at(-1)).toMatchObject({
      kind: "turn.completed",
      text: "**Hello world**",
    });
  });

  it.each(["Answer", ""])(
    "keeps text from overlapping tools out of the final reply %j",
    async (answer) => {
      const { base, emit, finish } = await startLiveRun("fixture-acp");
      const delta = { kind: "delta", channel: "assistant" } as const;
      try {
        for (const toolCallId of ["a", "b"]) {
          await emit({ kind: "tool_use", toolCallId, name: "lookup" });
        }
        await emit({ ...delta, text: "Searching" });
        await emit({
          kind: "tool_result",
          toolCallId: "b",
          status: "completed",
          output: "private".repeat(2048),
        });
        await emit({ ...delta, text: "Checking" });
        await emit({ kind: "tool_result", toolCallId: "a", status: "failed" });
        expect((await livePage()).live).toEqual([{ ...base, state: "tools" }]);
        if (answer) {
          await emit({ ...delta, text: answer });
          expect((await livePage()).live).toEqual([{ ...base, state: "writing", text: answer }]);
        }
      } finally {
        await finish();
      }
      // The full transcript rehydrates large tool payloads. The gateway uses the compact copy.
      const full = cp.getRun(base.runId).transcript;
      expect(full?.tools.find((tool) => tool.id === "b")?.output).toBe("private".repeat(2048));
      expect(full?.lastToolBoundary).toBe(4);
      expect((await poll()).events.at(-1)).toMatchObject({ kind: "turn.completed", text: answer });
    },
  );

  it("keeps both parts of a reply across private thoughts and journal recovery", async () => {
    const { base, emit, finish } = await startLiveRun("fixture-acp");
    try {
      await emit({ kind: "delta", channel: "assistant", text: "First" });
      await emit({ kind: "delta", channel: "thought", text: "private" });
      expect((await livePage()).live).toEqual([{ ...base, state: "writing", text: "First" }]);
      // biome-ignore lint/complexity/useLiteralKeys: Drop private run state without stopping the test node.
      cp["services"].runs.dispose();
      await cp.getRunLiveSnapshot(base.runId);
      expect((await livePage()).live).toEqual([{ ...base, state: "working" }]);
      await emit({ kind: "delta", channel: "assistant", text: "Second" });
      expect((await livePage()).live).toEqual([
        { ...base, state: "writing", text: "First\n\nSecond" },
      ]);
    } finally {
      await finish();
    }
    expect((await poll()).events.at(-1)).toMatchObject({
      kind: "turn.completed",
      text: "First\n\nSecond",
    });
  });

  it.each(["commentary", "final_answer"] as const)(
    "requires explicit answers after a late %s label, even after tools and recovery",
    async (phase) => {
      const { base, emit, finish } = await startLiveRun("other-acp");
      const delta = { kind: "delta", channel: "assistant" } as const;
      try {
        await emit({ ...delta, text: "Draft" });
        await emit({ ...delta, text: "Answer", phase });
        expect((await livePage()).live).toEqual([
          phase === "final_answer"
            ? { ...base, state: "writing", text: "Answer" }
            : { ...base, state: "working" },
        ]);
        await emit({ kind: "tool_use", toolCallId: "call", name: "private" });
        await emit({ ...delta, text: "private" });
        expect((await livePage()).live).toEqual([{ ...base, state: "tools" }]);
        await emit({ ...delta, text: "Revised", phase: "final_answer" });
        expect((await livePage()).live).toEqual([{ ...base, state: "writing", text: "Revised" }]);
        // biome-ignore lint/complexity/useLiteralKeys: Drop private run state without stopping the test node.
        cp["services"].runs.dispose();
        await cp.getRunLiveSnapshot(base.runId);
        expect((await livePage()).live).toEqual([{ ...base, state: "working" }]);
        await emit({ ...delta, text: "private" });
        expect((await livePage()).live).toEqual([{ ...base, state: "working" }]);
      } finally {
        await finish();
      }
    },
  );

  it("defers unmarked drafts from older nodes but keeps the completed answer", async () => {
    const { base, emit, finish } = await startLiveRun("older-node", null);
    try {
      await emit({ kind: "delta", channel: "assistant", text: "Answer" });
      expect((await livePage()).live).toEqual([{ ...base, state: "working" }]);
    } finally {
      await finish();
    }
    expect((await poll()).events.at(-1)).toMatchObject({ kind: "turn.completed", text: "Answer" });
  });

  it("wakes a scoped watcher on text without moving its durable cursor and rechecks revocation", async () => {
    const { base, emit, finish } = await startLiveRun("fixture-acp");
    const cursor = cp.getLatestEventSeq();
    const url = `${INTEGRATION_API}/events?after=${cursor}&live=1&watch=`;
    const read = async (res: Response) => {
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      return IntegrationEventPageSchema.parse(await res.json());
    };
    try {
      const initial = await read(await request(url));
      expect(initial.liveRevision).toBeTruthy();
      const watch = vi.spyOn(cp.integrations, "watchReplies");
      const changed = request(url + initial.liveRevision);
      await vi.waitFor(() => expect(watch).toHaveBeenCalledTimes(1));
      const wake = vi.spyOn(cp.integrations, "replyChanged");
      await emit({ kind: "delta", channel: "thought", text: "private" });
      await emit({ kind: "delta", channel: "assistant", phase: "commentary", text: "private" });
      expect(wake).not.toHaveBeenCalled();
      await emit({ kind: "delta", channel: "assistant", phase: "final_answer", text: "First" });
      expect(wake).toHaveBeenCalledOnce();
      const next = await read(await changed);
      expect(next).toMatchObject({
        cursor,
        events: [],
        live: [{ ...base, state: "writing", text: "First" }],
      });
      expect(next.liveRevision).not.toEqual(initial.liveRevision);
      const revoked = request(url + next.liveRevision);
      await vi.waitFor(() => expect(watch).toHaveBeenCalledTimes(2));
      await request(`${admin}/pilot`, hub, undefined, "DELETE");
      await emit({ kind: "delta", channel: "assistant", phase: "final_answer", text: "private" });
      const response = await revoked;
      expect(response.status).toBe(401);
      expect(await response.text()).not.toContain("private");
    } finally {
      await finish();
    }
  });

  it("keeps message revisions ordered through coalescing, replay and settlement", async () => {
    const { base, emit, finish } = await startLiveRun("snapshot-acp");
    const delta = { kind: "delta", channel: "assistant", messageId: "m" } as const;
    try {
      await emit({ ...delta, text: "A" });
      await emit({ ...delta, text: "B", replace: true });
      await emit({ ...delta, text: "C" });
      await emit({ ...delta, text: "private", channel: "thought" });
      await emit({ ...delta, messageId: "after", text: "D" });
      expect((await livePage()).live?.[0]?.text).toBe("BC\n\nD");
      // biome-ignore lint/complexity/useLiteralKeys: Simulate a restart while the node is active.
      cp["services"].runs.dispose();
      const recovered = await cp.getRunLiveSnapshot(base.runId);
      expect(recovered.transcript).toMatchObject({
        assistantText: "BC\n\nD",
        thoughtText: "private",
      });
      await emit({ ...delta, text: "Updated", replace: true });
      expect((await livePage()).live?.[0]?.text).toBe("Updated\n\nD");
      await emit({ ...delta, text: "", replace: true });
      expect((await livePage()).live?.[0]?.text).toBe("D");
      await emit({ ...delta, messageId: "after", text: "D", phase: "commentary", replace: true });
      expect((await livePage()).live).toEqual([{ ...base, state: "working" }]);
    } finally {
      await finish();
    }
    expect((await poll()).events.at(-1)).toMatchObject({ kind: "turn.completed", text: "" });
  });

  it("opts in to bounded, dispatch-scoped phased previews without advancing the durable cursor", async () => {
    const other = "second-bearer";
    await request(admin, hub, {
      ...grant,
      id: "second",
      tokenHash: createHash("sha256").update(other).digest("hex"),
    });
    const { base, emit, finish } = await startLiveRun("custom-alias", "phased");
    const delta = {
      kind: "delta",
      channel: "assistant",
      phase: "final_answer",
      text: "Hello",
    } as const;
    try {
      const page = await poll();
      expect(page).not.toHaveProperty("live");
      expect(await livePage(0)).toEqual({ ...page, live: [{ ...base, state: "working" }] });
      await emit({ ...delta, text: "private" }, "stale");
      await emit({ ...delta, channel: "thought", text: "private" });
      await emit({ kind: "delta", channel: "assistant", text: "intermediate" });
      expect((await livePage()).live).toEqual([{ ...base, state: "working" }]);
      await emit({ ...delta, phase: "commentary", text: "private" });
      expect((await livePage()).live).toEqual([{ ...base, state: "working" }]);
      await emit(delta);
      await emit({ ...delta, text: " world" });
      expect(await livePage(page.cursor)).toEqual({
        cursor: page.cursor,
        hasMore: false,
        events: [],
        permissions: [],
        live: [{ ...base, state: "writing", text: "Hello world" }],
      });
      expect((await livePage(0, other)).live).toEqual([]);
      expect(await poll()).toEqual(page);
      await emit({ kind: "tool_use", toolCallId: "private", name: "private", input: "private" });
      expect((await livePage()).live).toEqual([{ ...base, state: "tools" }]);
      await emit(delta);
      await emit({
        kind: "tool_result",
        toolCallId: "private",
        status: "completed",
        output: "private",
      });
      expect((await livePage()).live).toEqual([{ ...base, state: "tools" }]);
      await emit(delta);
      await emit({ kind: "delta", channel: "assistant", text: "private" });
      expect((await livePage()).live).toEqual([{ ...base, state: "writing", text: "Hello" }]);
      await emit({ ...delta, phase: "commentary", text: "private" });
      expect((await livePage()).live).toEqual([{ ...base, state: "writing", text: "Hello" }]);
      await emit({ ...delta, text: "x".repeat(65_000) });
      const bounded = `Hello\n\n${"x".repeat(63_993)}`;
      expect((await livePage()).live?.[0]?.text).toBe(bounded);
      await emit({ ...delta, channel: "thought", text: "private" });
      expect((await livePage()).live?.[0]?.text).toBe(bounded);
    } finally {
      await finish();
    }
    expect((await livePage()).live).toEqual([]);
  });

  it("keeps a decision resume on the same turn and cancels only the requested current turn", async () => {
    const gate = Promise.withResolvers<void>();
    let count = 0;
    mock.setHandler(async ({ request: r, onEvent }) => {
      if (++count === 1) {
        cp.requestDecision(r.taskId, r.runId, {
          title: "Choose",
          contextMd: "private",
          options: [{ id: "ok", label: "Yes", description: "private" }],
          allowFreeform: false,
        });
      } else await gate.promise;
      await onEvent({ kind: "finished", stopReason: "end_turn" });
    });
    const { taskId, turnId, runId } = await accepted(submit);
    await cp.waitForRun(String(runId));
    expect((await command({ ...submit, taskId, requestId: "two" })).status).toBe(409);
    expect((await livePage()).live).toEqual([
      {
        actorId,
        taskId,
        runId,
        turnId,
        state: "waiting",
        startedAt: cp.getRun(String(runId)).startedAt,
      },
    ]);
    const decision = (await poll()).events.find((e) => e.kind === "decision.requested");
    expect(decision?.options).toEqual([{ id: "ok", label: "Yes" }]);
    const decide = {
      kind: "decide",
      taskId,
      actorId,
      requestId: "answer",
      decisionId: decision?.decisionId,
    };
    expect((await command({ ...decide, answerText: "no" })).status).toBe(400);
    expect((await command({ ...decide, optionId: "bad" })).status).toBe(400);
    const resumed = await accepted({ ...decide, optionId: "ok" });
    expect(resumed.turnId).toBe(turnId);
    expect(resumed.runId).not.toBe(runId);
    expect((await command({ ...decide, optionId: "ok" })).status).toBe(409);
    await vi.waitFor(() => expect(count).toBe(2));
    expect((await livePage()).live).toMatchObject([
      { runId: resumed.runId, turnId, state: "working" },
    ]);
    const cancel = { kind: "cancel", actorId, taskId, turnId, requestId: "cancel" };
    const queued = await cp.enqueueMessage(
      taskId,
      EnqueueMessageInputSchema.parse({ prompt: "Hub follow-up", agentId: "mock" }),
    );
    expect(queued.queuedMessage).not.toBeNull();
    expect((await command({ ...cancel, turnId: "stale" })).status).toBe(409);
    expect(cp.getTask(taskId).queuePausedReason).toBeNull();
    expect((await accepted(cancel)).runId).toBe(resumed.runId);
    gate.resolve();
    await cp.waitForRun(String(resumed.runId));
    expect(cp.getTask(taskId)).toMatchObject({
      queuePausedReason: "run_cancelled",
      queuedMessages: [{ prompt: "Hub follow-up" }],
    });
    expect((await poll()).events.map((e) => e.kind)).toEqual([
      "turn.started",
      "decision.answered",
      "turn.cancelled",
    ]);
  });

  it("dismisses a cancelled decision and rejects stale stops after a new turn begins", async () => {
    mock.setHandler(async ({ request: r, onEvent }) => {
      cp.requestDecision(r.taskId, r.runId, {
        title: "Choose",
        contextMd: "",
        options: [],
        allowFreeform: true,
      });
      await onEvent({ kind: "finished", stopReason: "end_turn" });
    });
    const { taskId, turnId, runId } = await accepted(submit);
    await cp.waitForRun(String(runId));
    const stop = { kind: "cancel", actorId, taskId, turnId, requestId: "stop" };
    expect((await accepted(stop)).status).toBe("cancelled");
    expect((await poll()).events.map((e) => e.kind)).toEqual(["turn.started", "turn.cancelled"]);
    const next = await accepted({ ...submit, taskId, requestId: "next" });
    await cp.waitForRun(String(next.runId));
    expect((await command(stop)).status).toBe(409);
    expect(cp.getRun(String(next.runId)).status).toBe("waiting_decision");
    const decision = (await poll()).events.find((e) => e.kind === "decision.requested");
    mock.setHandler(null);
    const resumed = await accepted({
      kind: "decide",
      taskId,
      actorId,
      requestId: "answer",
      decisionId: decision?.decisionId,
      answerText: "continue",
    });
    await cp.waitForRun(String(resumed.runId));
    expect((await poll()).events.at(-1)).toMatchObject({
      turnId: next.turnId,
      kind: "turn.completed",
    });
  });

  it("fences MCP, scopes live one-time permissions and propagates ownership through child wakeup", async () => {
    const web = await cp.createTask(CreateTaskInputSchema.parse({ title: "private title" }));
    const lead = Promise.withResolvers<NodeExecuteRunRequest>();
    const worker = Promise.withResolvers<NodeExecuteRunRequest>();
    const leadDone = Promise.withResolvers<void>();
    const workerDone = Promise.withResolvers<void>();
    mock.setHandler(async ({ request: r, onEvent }) => {
      if (r.prompt.includes(web.id)) {
        lead.resolve(r);
        await leadDone.promise;
      }
      if (r.prompt.endsWith("delegate")) {
        await onEvent({
          kind: "delta",
          channel: "assistant",
          phase: "final_answer",
          text: "private child",
        });
        worker.resolve(r);
        await workerDone.promise;
      }
      await onEvent({
        kind: "delta",
        channel: "assistant",
        text: r.prompt.endsWith("delegate") ? "private child" : "final",
      });
      await onEvent({ kind: "finished", stopReason: "end_turn" });
    });
    const first = await accepted({ ...submit, prompt: `see @${web.id}` });
    const r = await lead.promise;
    expect(r.prompt).not.toContain("private title");
    const token = String(r.env.VAEL_RUN_TOKEN);
    for (const name of ["tasks", "task/history", "repos", "nodes", "profiles", "events"])
      expect((await request(`/api/mcp/${name}`, token)).status).toBe(403);
    expect((await request("/api/mcp/mount-repo", token, { repoRef: "other" })).status).toBe(403);
    for (const override of [
      { agentId: "other" },
      { cwdScope: "../" },
      { nodeId: "other" },
      { providerOptions: { mode: "unsafe" } },
    ])
      expect(
        (await request("/api/mcp/spawn-run", token, { prompt: "delegate", ...override })).status,
      ).toBe(403);
    expect((await request("/api/mcp/spawn-run", token, { prompt: "delegate" })).status).toBe(201);
    const child = await worker.promise;
    expect((await livePage()).live).toEqual([
      {
        actorId,
        taskId: r.taskId,
        turnId: first.turnId,
        runId: r.runId,
        startedAt: cp.getRun(r.runId).startedAt,
        state: "working",
      },
    ]);
    expect(child).toMatchObject({ permissionMode: "ask", readOnly: true, agentId: r.agentId });
    expect((await request("/api/mcp/wait-runs", token, { runIds: [child.runId] })).status).toBe(
      200,
    );
    leadDone.resolve();
    await cp.waitForRun(r.runId);
    expect((await command({ ...submit, taskId: r.taskId, requestId: "two" })).status).toBe(409);
    const nodeId = node.descriptor.id;
    const respond = vi.spyOn(node, "respondRunPermission").mockResolvedValue(undefined);
    cp.handleNodePermissionRequest(nodeId, child.runId, child.dispatchId, {
      requestId: "permission",
      nodeId,
      runId: child.runId,
      taskId: r.taskId,
      toolTitle: "Check",
      rawInput: "private",
      createdAt: Date.now(),
      options: [
        { optionId: "once", name: "Once", kind: "allow_once" },
        { optionId: "always", name: "Always", kind: "allow_always" },
      ],
    });
    const page = await poll();
    expect(page.permissions[0]).toMatchObject({
      turnId: first.turnId,
      options: [{ id: "once", label: "Once", kind: "allow_once" }],
    });
    const answer = {
      kind: "permission",
      actorId,
      requestId: "answer",
      permissionId: "permission",
      taskId: r.taskId,
      runId: child.runId,
    };
    expect((await command({ ...answer, optionId: "always" })).status).toBe(400);
    await accepted({ ...answer, optionId: "once" });
    expect(respond).toHaveBeenCalledWith(child.runId, "permission", { optionId: "once" });
    expect((await poll()).permissions).toEqual([]);
    const childDecision = await request(
      "/api/mcp/request-decision",
      String(child.env.VAEL_RUN_TOKEN),
      { title: "Proceed?" },
    );
    expect(childDecision.status).toBe(201);
    workerDone.resolve();
    await cp.waitForRun(child.runId);
    const decision = (await poll()).events.find((e) => e.kind === "decision.requested");
    expect(decision?.turnId).toBe(first.turnId);
    const resumed = await accepted({
      kind: "decide",
      taskId: r.taskId,
      actorId,
      requestId: "resume-worker",
      decisionId: decision?.decisionId,
      answerText: "continue",
    });
    await cp.waitForRun(String(resumed.runId));
    await vi.waitFor(async () =>
      expect((await poll()).events.map((e) => e.kind)).toEqual([
        "turn.started",
        "decision.answered",
        "turn.completed",
      ]),
    );
    expect((await poll()).events.at(-1)).toMatchObject({ turnId: first.turnId, text: "final" });
  });
});
