import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BOT_API,
  type BotConnection,
  type BotList,
  type BotScan,
  type BotWorkerConfig,
  type BotWorkerEvent,
  type BotWorkerInput,
  BRAND,
  INTEGRATION_API,
} from "@vael/shared";
import { botActor, botInstallation } from "@vael/shared/bot-identity";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  let stop: ReturnType<typeof vi.fn>;
  let delivery = true;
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
    launch.mockClear().mockImplementation((onMessage, onExit) => {
      callback = onMessage;
      exit = onExit;
      stop = vi.fn();
      return {
        stop,
        send: (input: BotWorkerInput) => {
          if (input.type === "configure") {
            config = input.config;
            onMessage({ type: "status", status: "online" });
          } else if (input.type === "test") {
            onMessage({ type: "test", requestId: input.requestId, ok: delivery });
          }
        },
      };
    });
    start();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
    cp.stop();
    rmSync(root, { recursive: true, force: true });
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
    cp.stop();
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

  it("keeps the database identity across a port change, resumes and stops on external revocation", async () => {
    await paired();
    const oldConfig = config.active;
    const oldWorker = callback;
    expect((await act({ action: "pause" })).status).toBe(200);
    expect(stop).toHaveBeenCalledOnce();
    oldWorker({ type: "bind", owner, chat: dm, messageId: "stale" });
    cp.stop();
    const newPort = "http://127.0.0.1:10344";
    start(newPort);
    expect(launch).toHaveBeenCalledOnce();
    expect((await view()).status).toBe("paused");
    await act({ action: "resume" });
    expect(config.active).toEqual({ ...oldConfig, hubUrl: newPort });
    cp.stop();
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
    cp.stop();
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
