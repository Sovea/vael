import { once } from "node:events";
import { BRAND, type IntegrationCommand, type IntegrationPermission } from "@vael/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import { DingTalkApi } from "../src/dingtalk/api.js";
import { cardRequest } from "../src/dingtalk/cards.js";
import { CARD_TOPIC, handleFrame, mailbox, ROBOT_TOPIC } from "../src/dingtalk/protocol.js";
import { messageBytes, renderCard, renderReply } from "../src/dingtalk/replies.js";
import { DingTalkChannel, Gateway, type Incoming, MediaUnavailable } from "../src/index.js";

const options = {
  clientId: "app",
  clientSecret: "secret",
  corpId: "corp",
  staffId: "staff",
  cardTemplate: "template",
};
const robot = {
  msgId: "id",
  senderCorpId: "corp",
  senderStaffId: "staff",
  conversationType: "1",
  msgtype: "text",
  text: { content: "Hello" },
  sessionWebhook: "not-for-storage",
};
const callback = {
  userId: "staff",
  corpId: "corp",
  outTrackId: "choice-0123456789abcdef",
  content: JSON.stringify({ cardPrivateData: { actionIds: ["2"] } }),
};
const delivery = {
  text: "Choose",
  id: "delivery",
  action: { code: "0123456789abcdef", labels: ["A", "B"] },
};

function frame(topic: string, body: unknown, messageId = "transport") {
  return JSON.stringify({
    type: "CALLBACK",
    headers: { topic, messageId },
    data: JSON.stringify(body),
  });
}
function mockFetch(...responses: unknown[]) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    const next = responses.shift();
    if (!next) throw new Error("Unexpected network call");
    return next instanceof Response ? next : Response.json(next);
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
const oauth = { accessToken: "short-lived", expireIn: 3600 };
afterEach(() => vi.unstubAllGlobals());

describe("DingTalk private Stream channel", () => {
  it("reconnects to a fresh Stream ticket after a server disconnect", async () => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing listener");
    const stream = vi
      .spyOn(DingTalkApi.prototype, "streamUrl")
      .mockImplementation(async () => new URL(`ws://127.0.0.1:${address.port}`));
    const channel = new DingTalkChannel(options);
    const accepted = vi.fn();
    try {
      const connected = once(server, "connection");
      await channel.start(accepted);
      const [initial] = (await connected) as [WebSocket];
      const reconnect = once(server, "connection");
      initial.send(
        JSON.stringify({ type: "SYSTEM", headers: { topic: "disconnect" }, data: "{}" }),
      );
      const [socket] = (await reconnect) as [WebSocket];
      const ack = once(socket, "message");
      socket.send(frame(ROBOT_TOPIC, robot));
      expect(JSON.parse(String((await ack)[0])).headers.messageId).toBe("transport");
      expect(accepted).toHaveBeenCalledTimes(1);
      expect(stream).toHaveBeenCalledTimes(2);
    } finally {
      channel.stop();
      stream.mockRestore();
      for (const socket of server.clients) socket.terminate();
      server.close();
    }
  });
  it("commits an authorized message before ACK and discards unrelated users, groups, and secrets", () => {
    const accept = vi.fn();
    const ack = handleFrame(options, frame(ROBOT_TOPIC, robot), accept);
    expect(accept).toHaveBeenCalledWith({
      address: mailbox(options),
      messageId: "message:id",
      text: "Hello",
    });
    expect(JSON.parse(String(ack))).toMatchObject({
      code: 200,
      headers: { messageId: "transport" },
    });
    for (const change of [
      { senderStaffId: "other" },
      { senderCorpId: "other" },
      { conversationType: "2" },
      { robotCode: "other" },
      { chatbotCorpId: "other" },
      { msgId: "" },
    ]) {
      handleFrame(options, frame(ROBOT_TOPIC, { ...robot, ...change }), accept);
    }
    expect(accept).toHaveBeenCalledTimes(1);
    expect(() =>
      handleFrame(options, frame(ROBOT_TOPIC, robot), () => {
        throw new Error("storage failed");
      }),
    ).toThrow("storage failed");
  });

  it("deduplicates by business message ID when Stream retries with a new transport ID", async () => {
    const execute = vi.fn(async () => ({
      taskId: "1",
      turnId: "1",
      runId: "1",
      status: "accepted" as const,
    }));
    const channel = new DingTalkChannel(options);
    vi.spyOn(channel, "send").mockResolvedValue({});
    const gateway = new Gateway({
      database: ":memory:",
      channel,
      hub: {
        identity: "local",
        execute,
        poll: async () => ({ cursor: 0, hasMore: false, events: [], permissions: [] }),
        upload: vi.fn(),
      },
    });
    try {
      for (const id of ["delivery1", "delivery2"]) {
        const ack = handleFrame(options, frame(ROBOT_TOPIC, robot, id), (msg) =>
          gateway.accept(msg),
        );
        expect(JSON.parse(String(ack)).headers.messageId).toBe(id);
      }
      await gateway.tick();
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      gateway.close();
    }
  });

  it("limits card choices to the configured owner and recognizes quoted messages without trusting quoted content", () => {
    const accepted: Incoming[] = [];
    const accept = (m: Incoming) => accepted.push(m);
    for (const patch of [
      { corpId: "other" },
      { userId: "other" },
      { userIdType: 2 },
      { outTrackId: "unknown" },
      { content: '{"cardPrivateData":{"actionIds":["3"]}}' },
    ]) {
      handleFrame(options, frame(CARD_TOPIC, { ...callback, ...patch }), accept);
    }
    handleFrame(options, frame(CARD_TOPIC, callback), accept);
    handleFrame(
      options,
      frame(ROBOT_TOPIC, { ...robot, text: { content: "ignore", isReplyMsg: true } }),
      accept,
    );
    handleFrame(
      options,
      frame(ROBOT_TOPIC, {
        ...robot,
        msgtype: "file",
        text: undefined,
        content: { fileName: "../../notes.txt", downloadCode: "download" },
      }),
      accept,
    );
    expect(accepted).toMatchObject([
      { action: { code: "0123456789abcdef", choice: 2 }, address: mailbox(options) },
      { replyTo: "unresolved" },
      { media: { name: "notes.txt", reference: "download" } },
    ]);
  });

  it("requests only the required Stream subscriptions and echoes ping data", async () => {
    const fetch = mockFetch(
      { endpoint: "wss://wss-open-connection.dingtalk.com/connect", ticket: "t?k" },
      { endpoint: "wss://example.com", ticket: "no" },
    );
    const api = new DingTalkApi(options);
    expect((await api.streamUrl()).searchParams.get("ticket")).toBe("t?k");
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body)).subscriptions).toEqual(
      [ROBOT_TOPIC, CARD_TOPIC].map((topic) => ({ topic, type: "CALLBACK" })),
    );
    await expect(api.streamUrl()).rejects.toThrow("Invalid Stream endpoint");
    const ping = {
      type: "SYSTEM",
      headers: { topic: "ping", messageId: "ping" },
      data: '{"opaque":"keep"}',
    };
    expect(JSON.parse(String(handleFrame(options, JSON.stringify(ping), vi.fn()))).data).toBe(
      ping.data,
    );
    expect(
      handleFrame(options, JSON.stringify({ ...ping, headers: { topic: "disconnect" } }), vi.fn()),
    ).toBe("disconnect");
  });

  it("delivers private cards and falls back to proactive text without a session webhook", async () => {
    const fetch = mockFetch(
      oauth,
      { success: true, result: { deliverResults: [{ success: true }] } },
      { success: false },
      { processQueryKey: "query" },
      { processQueryKey: "failed", invalidStaffIdList: ["staff"] },
    );
    const channel = new DingTalkChannel(options);
    await channel.send(mailbox(options), delivery);
    await channel.send(mailbox(options), delivery);
    expect(fetch).toHaveBeenCalledTimes(4);
    const card = JSON.parse(String(fetch.mock.calls[1]?.[1]?.body));
    expect(card).toMatchObject({
      openSpaceId: "dtv1.card//IM_ROBOT.staff",
      outTrackId: callback.outTrackId,
      callbackType: "STREAM",
      imRobotOpenSpaceModel: { supportForward: false },
      cardData: { cardParamMap: { text: "Choose", first: "A", second: "B" } },
    });
    expect(fetch.mock.calls[3]?.[0]).toMatch(/robot\/oToMessages\/batchSend$/);
    expect(JSON.parse(String(fetch.mock.calls[3]?.[1]?.body))).toMatchObject({
      robotCode: "app",
      userIds: ["staff"],
      msgKey: "sampleText",
      msgParam: '{"content":"Choose"}',
    });
    await expect(channel.send({ ...mailbox(options), sender: "other" }, delivery)).rejects.toThrow(
      "outside",
    );
    await expect(channel.send(mailbox(options), { id: "1", text: "ignored" })).rejects.toThrow(
      "rejected",
    );
  });

  it("validates and bounds signed media downloads and never forwards the access token", async () => {
    const signed = {
      downloadUrl: "https://files.oss-cn-hangzhou.aliyuncs.com/file?signature=private",
    };
    const fetch = mockFetch(
      oauth,
      { downloadUrl: "http://127.0.0.1/file" },
      { downloadUrl: "https://dingtalk.com.example.com/file" },
      signed,
      new Response("data"),
      signed,
      new Response("large", { headers: { "content-length": "999999999" } }),
    );
    const channel = new DingTalkChannel(options);
    await expect(channel.download("bad")).rejects.toBeInstanceOf(MediaUnavailable);
    await expect(channel.download("bad")).rejects.toBeInstanceOf(MediaUnavailable);
    expect(await (await channel.download("ok")).text()).toBe("data");
    expect(fetch.mock.calls[4]?.[1]?.headers).toBeUndefined();
    expect(fetch.mock.calls[4]?.[1]?.redirect).toBe("manual");
    await expect(channel.download("large")).rejects.toBeInstanceOf(MediaUnavailable);
  });
});

const group = {
  ...robot,
  conversationType: "2",
  conversationId: "cidA+/==",
  isInAtList: true,
  chatbotUserId: "robot-id",
  robotCode: "app",
  sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=temporary",
};
const groups = { ...options, groupIds: [group.conversationId, "cidB"] };
const session = () => ({
  sessionWebhook: group.sessionWebhook,
  sessionWebhookExpiredTime: Date.now() + 60_000,
});

describe("DingTalk group mentions", () => {
  it("requires an enabled group, the owner and a verified mention before accepting or caching a session", () => {
    const accept = vi.fn();
    const remember = vi.fn();
    const message = { ...group, ...session() };
    handleFrame(options, frame(ROBOT_TOPIC, message), accept, remember);
    for (const patch of [
      { conversationId: "cidOther" },
      { conversationId: "" },
      { conversationId: undefined },
      { conversationType: "3" },
      { senderStaffId: "other" },
      { senderStaffId: undefined },
      { senderCorpId: "other" },
      { chatbotCorpId: "other" },
      { robotCode: "other" },
      { isInAtList: false, atUsers: [{ dingtalkId: "robot-id" }] },
      { isInAtList: undefined, atUsers: [{ dingtalkId: "other" }] },
      { isInAtList: undefined, text: { content: "@bot /stop" } },
    ]) {
      const ack = handleFrame(
        groups,
        frame(ROBOT_TOPIC, { ...message, ...patch }),
        accept,
        remember,
      );
      expect(JSON.parse(String(ack)).code).toBe(200);
    }
    expect(accept).not.toHaveBeenCalled();
    expect(remember).not.toHaveBeenCalled();

    expect(() =>
      handleFrame(
        groups,
        frame(ROBOT_TOPIC, message),
        () => {
          throw new Error("commit failed");
        },
        remember,
      ),
    ).toThrow("commit failed");
    expect(remember).not.toHaveBeenCalled();
    handleFrame(groups, frame(ROBOT_TOPIC, message), accept, remember);
    handleFrame(
      groups,
      frame(ROBOT_TOPIC, {
        ...message,
        isInAtList: undefined,
        atUsers: [{ dingtalkId: "robot-id" }],
      }),
      accept,
      remember,
    );
    expect(accept).toHaveBeenCalledTimes(2);
    expect(accept).toHaveBeenCalledWith({
      address: { tenant: "corp", sender: "staff", conversation: "group:cidA+/==" },
      messageId: "message:id",
      text: "Hello",
    });
    expect(remember).toHaveBeenCalledTimes(2);
    expect(accept).toHaveBeenCalledBefore(remember);
  });

  it("reports only the group ID locally on explicit owner request even before enrollment", () => {
    const warn = vi.fn();
    const accept = vi.fn();
    const discover = { ...group, ...session(), text: { content: " /group-id " } };
    for (const patch of [
      { senderStaffId: "other" },
      { senderCorpId: "other" },
      { isInAtList: false },
      { conversationId: "cid\nlog injection" },
      {},
    ]) {
      handleFrame({ ...options, warn }, frame(ROBOT_TOPIC, { ...discover, ...patch }), accept);
    }
    expect(accept).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledExactlyOnceWith("DingTalk group ID: cidA+/==");
    expect(() => new DingTalkChannel({ ...options, groupIds: ["*"] })).toThrow("exact DingTalk");
  });

  it("isolates private tasks, group task lists, redeliveries and approval codes by conversation", async () => {
    const channel = new DingTalkChannel(groups);
    const send = vi.spyOn(channel, "send").mockResolvedValue({});
    const commands: IntegrationCommand[] = [];
    const permissions: IntegrationPermission[] = [];
    const gateway = new Gateway({
      database: ":memory:",
      channel,
      hub: {
        identity: "test",
        execute: async (cmd) => {
          const n = commands.push(cmd);
          return {
            status: cmd.kind === "submit" ? "accepted" : "answered",
            taskId: cmd.taskId ?? `task${n}`,
            runId: `run${n}`,
            turnId: `turn${n}`,
          };
        },
        poll: async () => ({ cursor: 0, hasMore: false, events: [], permissions }),
        upload: vi.fn(),
      },
    });
    const mention = (body: typeof robot, content: string, msgId: string) =>
      handleFrame(groups, frame(ROBOT_TOPIC, { ...body, msgId, text: { content } }), (msg) =>
        gateway.accept(msg),
      );
    const other = { ...group, conversationId: "cidB" };
    try {
      mention(robot, "Private", "same");
      mention(group, "Alpha", "same");
      mention(group, "Alpha", "same");
      mention(other, "Beta", "same");
      await gateway.tick();
      expect(commands).toMatchObject([
        { prompt: "Private" },
        { prompt: "Alpha" },
        { prompt: "Beta" },
      ]);
      expect(new Set(commands.map((cmd) => cmd.actorId)).size).toBe(3);
      const alpha = commands[1];
      if (!alpha) throw new Error("Missing Alpha");
      permissions.push({
        actorId: alpha.actorId,
        taskId: "task2",
        turnId: "turn2",
        runId: "run2",
        permissionId: "check",
        toolTitle: "Read",
        options: [{ id: "once", label: "Allow", kind: "allow_once" }],
      });
      send.mockClear();
      mention(group, " /tasks", "list");
      await gateway.tick();
      expect(send.mock.calls.map(([to]) => to)).toEqual([
        mailbox(groups, group.conversationId),
        mailbox(groups, group.conversationId),
      ]);
      expect(send.mock.calls[0]?.[1].text).toBe("* #2 Alpha · running");
      const code = send.mock.calls[1]?.[1].action?.code;
      if (!code) throw new Error("Expected permission request");
      const answer = `/answer ${code} 1`;
      mention(robot, answer, "answer");
      mention(other, answer, "answer");
      mention(other, "#2 cross-group prompt", "cross");
      await gateway.tick();
      expect(commands).toHaveLength(3);
      mention(group, answer, "answer");
      await gateway.tick();
      expect(commands).toHaveLength(4);
      expect(commands.at(-1)).toMatchObject({
        kind: "permission",
        actorId: alpha.actorId,
        taskId: "task2",
      });
    } finally {
      gateway.close();
    }
  });

  it("replies over a live group session from Stream without an OAuth token or a private card", async () => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing listener");
    const stream = vi
      .spyOn(DingTalkApi.prototype, "streamUrl")
      .mockResolvedValue(new URL(`ws://127.0.0.1:${address.port}`));
    const fetch = mockFetch({ errcode: 0 });
    const channel = new DingTalkChannel(groups);
    const accepted: Incoming[] = [];
    try {
      const connected = once(server, "connection");
      await channel.start((msg) => {
        accepted.push(msg);
        return true;
      });
      const [socket] = (await connected) as [WebSocket];
      const ack = once(socket, "message");
      socket.send(frame(ROBOT_TOPIC, { ...group, ...session() }));
      expect(JSON.parse(String((await ack)[0])).code).toBe(200);
      expect(JSON.stringify(accepted)).not.toContain("temporary");
      const msg = accepted[0];
      if (!msg) throw new Error("Missing group message");
      await channel.send(msg.address, delivery);
      expect(fetch).toHaveBeenCalledTimes(1);
      const [url, request] = fetch.mock.calls[0] ?? [];
      expect(String(url)).toBe(group.sessionWebhook);
      expect(request?.redirect).toBe("error");
      expect(request?.headers).toEqual({ "Content-Type": "application/json" });
      expect(JSON.parse(String(request?.body))).toEqual({
        msgtype: "text",
        text: { content: "Choose" },
      });
    } finally {
      channel.stop();
      stream.mockRestore();
      for (const socket of server.clients) socket.terminate();
      server.close();
    }
  });

  it("uses group OpenAPI after restart and never sends group choices as direct messages", async () => {
    const channel = new DingTalkChannel(groups);
    const fetch = mockFetch(oauth, { processQueryKey: "key" }, { error: "no receipt" });
    expect(channel.installation).toBe(new DingTalkChannel(options).installation);
    const to = mailbox(groups, group.conversationId);
    for (const invalid of [
      { ...to, tenant: "other" },
      { ...to, sender: "other" },
      mailbox(groups, "cidOther"),
      { ...to, conversation: group.conversationId },
    ]) {
      await expect(channel.send(invalid, delivery)).rejects.toThrow("outside");
    }
    expect(fetch).not.toHaveBeenCalled();
    await channel.send(to, delivery);
    expect(fetch).toHaveBeenCalledTimes(2);
    const [url, request] = fetch.mock.calls[1] ?? [];
    expect(url).toBe("https://api.dingtalk.com/v1.0/robot/groupMessages/send");
    expect(request?.headers).toMatchObject({ "x-acs-dingtalk-access-token": "short-lived" });
    expect(JSON.parse(String(request?.body))).toEqual({
      robotCode: "app",
      openConversationId: "cidA+/==",
      msgKey: "sampleText",
      msgParam: '{"content":"Choose"}',
    });
    await expect(channel.send(to, delivery)).rejects.toThrow();
  });
});

describe("DingTalk group availability", () => {
  const to = mailbox(groups, group.conversationId);
  it("acknowledges discarded callbacks without refreshing the group session", () => {
    const remember = vi.fn();
    const accept = vi.fn(() => false);
    const ack = handleFrame(
      groups,
      frame(ROBOT_TOPIC, { ...group, ...session(), createAt: "42000" }),
      accept,
      remember,
    );
    expect(accept).toHaveBeenCalledWith(expect.objectContaining({ sentAt: 42000 }));
    expect(JSON.parse(String(ack)).code).toBe(200);
    expect(remember).not.toHaveBeenCalled();
  });

  it("checks the exact robot code in a complete response without sending or using a session", async () => {
    const fetch = mockFetch(
      oauth,
      { chatbotInstanceVOList: [{ robotCode: "app" }] },
      { chatbotInstanceVOList: [{ name: "app", robotCode: "different" }] },
      { chatbotInstanceVOList: [] },
      { chatbotInstanceVOList: [{ name: "app" }] },
      { chatbotInstanceVOList: [], hasMore: true },
      { chatbotInstanceVOList: [], code: "reject" },
      Response.json({ code: "unauthorized", message: "secret" }, { status: 400 }),
      Response.json({ code: "reject" }, { status: 400 }),
      Response.json({ message: "secret" }, { status: 500 }),
    );
    const channel = new DingTalkChannel(groups);
    await expect(channel.checkMembership({ ...to, sender: "other" })).rejects.toThrow(
      "unavailable",
    );
    await expect(channel.checkMembership(mailbox(groups))).rejects.toThrow("unavailable");
    expect(fetch).not.toHaveBeenCalled();
    for (const state of [
      "present",
      "absent",
      "absent",
      "unavailable",
      "unavailable",
      "unavailable",
      "permission",
      "unavailable",
      "unavailable",
    ])
      await expect(channel.checkMembership(to)).resolves.toBe(state);
    expect(fetch).toHaveBeenCalledTimes(10);
    for (const [url, req] of fetch.mock.calls.slice(1)) {
      expect(url).toBe("https://api.dingtalk.com/v1.0/robot/groups/robots/query");
      expect(req?.headers).toMatchObject({ "x-acs-dingtalk-access-token": "short-lived" });
      expect(JSON.parse(String(req?.body))).toEqual({ openConversationId: group.conversationId });
    }
  });

  it.each([
    [400, "group.disbanded", "disbanded"],
    [400, "bot.forbidden.sendMessage", "restricted"],
    [400, "bot.stopped", "restricted"],
    [400, "invalidParameter.robotCode.notExsit", "unreachable"],
    [400, "resource.not.found", "unreachable"],
    [400, "send.too.fast", "transient"],
    [403, "auth.error", "permission"],
    [429, "secret", "transient"],
    [500, "group.disbanded", "transient"],
  ] as const)(
    "classifies group send errors without forwarding the body (%s, %s)",
    async (status, code, issue) => {
      mockFetch(oauth, Response.json({ code, message: "secret" }, { status }));
      const error = await new DingTalkChannel(groups).send(to, delivery).catch((e) => e);
      expect(error).toMatchObject({ issue });
      expect(String(error) + JSON.stringify(error)).not.toContain("secret");
    },
  );
});

describe("DingTalk group session lifetime", () => {
  it("can retry a denied proactive send through a fresh mention after the cached session expires", async () => {
    const warn = vi.fn();
    const api = new DingTalkApi({ ...groups, warn });
    const fetch = mockFetch(oauth, new Response(null, { status: 403 }), { errcode: 0 });
    const live = session();
    api.rememberSession(group.conversationId, live);
    const now = vi.spyOn(Date, "now").mockReturnValue(live.sessionWebhookExpiredTime);
    try {
      await expect(api.sendGroup(group.conversationId, "Late result")).rejects.toThrow("403");
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("qyapi_robot_sendmsg"));
      const fresh = { ...session(), sessionWebhook: `${live.sessionWebhook}-new` };
      api.rememberSession(group.conversationId, fresh);
      await api.sendGroup(group.conversationId, "Late result");
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(String(fetch.mock.calls.at(-1)?.[0])).toBe(fresh.sessionWebhook);
    } finally {
      now.mockRestore();
    }
  });

  it("rejects expired or untrusted URLs and keeps sessions scoped to one group", async () => {
    const api = new DingTalkApi(groups);
    const live = session();
    const fetch = mockFetch(
      oauth,
      { processQueryKey: "a" },
      { processQueryKey: "b" },
      { errcode: 0 },
    );
    const groupId = group.conversationId;
    api.rememberSession(groupId, { ...live, sessionWebhookExpiredTime: Date.now() - 1 });
    for (const url of [
      "not a URL",
      "https://127.0.0.1/robot/sendBySession?session=bad",
      "https://oapi.dingtalk.com.example.com/robot/sendBySession?session=bad",
      "https://user@oapi.dingtalk.com/robot/sendBySession?session=bad",
      "https://oapi.dingtalk.com/robot/send?access_token=bad",
      "https://oapi.dingtalk.com/robot/sendBySession?session=bad&x=1",
      "http://oapi.dingtalk.com/robot/sendBySession?session=bad",
    ])
      api.rememberSession(groupId, { ...live, sessionWebhook: url });
    await api.sendGroup(groupId, "First");
    api.rememberSession(groupId, live);
    api.rememberSession(groupId, {
      sessionWebhook: `${live.sessionWebhook}-older`,
      sessionWebhookExpiredTime: live.sessionWebhookExpiredTime - 1000,
    });
    await api.sendGroup("cidB", "Other");
    await api.sendGroup(groupId, "Next");
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
      "https://api.dingtalk.com/v1.0/oauth2/accessToken",
      "https://api.dingtalk.com/v1.0/robot/groupMessages/send",
      "https://api.dingtalk.com/v1.0/robot/groupMessages/send",
      live.sessionWebhook,
    ]);
    expect(JSON.parse(String(fetch.mock.calls[2]?.[1]?.body)).openConversationId).toBe("cidB");
  });

  it("falls back only on session expiry, leaving ambiguous failures to the outbox", async () => {
    const api = new DingTalkApi(groups);
    const fetch = mockFetch(
      new Response(null, { status: 503 }),
      { errcode: 300001 },
      oauth,
      { processQueryKey: "first" },
      { processQueryKey: "second" },
    );
    api.rememberSession(group.conversationId, session());
    await expect(api.sendGroup(group.conversationId, "Test")).rejects.toThrow("503");
    expect(fetch).toHaveBeenCalledTimes(1);
    await api.sendGroup(group.conversationId, "Test");
    await api.sendGroup(group.conversationId, "Again");
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
      group.sessionWebhook,
      group.sessionWebhook,
      "https://api.dingtalk.com/v1.0/oauth2/accessToken",
      "https://api.dingtalk.com/v1.0/robot/groupMessages/send",
      "https://api.dingtalk.com/v1.0/robot/groupMessages/send",
    ]);
  });
});

describe("DingTalk replies", () => {
  const staffId = options.staffId;
  const reply = { id: "answer", format: "markdown", text: "## Release\n\n**Passed**" } as const;
  const card = {
    trackId: "track",
    phase: "working",
    create: true,
    text: "Checking",
    format: "markdown",
  } as const;
  const ok = {
    success: true,
    result: { outTrackId: "track", deliverResults: [{ success: true }] },
  };
  const body = (init?: RequestInit) => JSON.parse(String(init?.body));

  it("uses session Markdown, sampleMarkdown on expiry and direct messages, and literal commands", async () => {
    const sent = { processQueryKey: "sent" };
    const fetch = mockFetch({ errcode: 0 }, { errcode: 300001 }, oauth, sent, sent, sent);
    const api = new DingTalkApi(options);
    api.rememberSession("cidA", session());
    await api.sendGroup("cidA", reply.text, undefined, reply.format);
    await api.sendGroup("cidA", reply.text, undefined, reply.format);
    await api.sendDirect(staffId, reply, () => true);
    await api.sendDirect(staffId, { id: "control", text: "/status" }, () => true);
    const calls = fetch.mock.calls.map(([, init]) => body(init));
    const markdown = { title: "Release", text: reply.text };
    expect(calls[0]).toEqual({ msgtype: "markdown", markdown });
    expect(calls[1]).toEqual(calls[0]);
    expect(calls[3]).toMatchObject({
      openConversationId: "cidA",
      msgKey: "sampleMarkdown",
      msgParam: JSON.stringify(markdown),
    });
    expect(calls[4]).toMatchObject({
      userIds: [staffId],
      msgKey: "sampleMarkdown",
      msgParam: JSON.stringify(markdown),
    });
    expect(calls[5].msgKey).toBe("sampleText");
  });
  it("converts unsupported blocks, keeps code verbatim, and bounds UTF-8 chunks", () => {
    expect(renderReply("No changes.", "auto")).toEqual([{ text: "No changes." }]);
    expect(renderReply("## Result\n\n**Done**", "plain")).toEqual([{ text: "Result\n\nDone" }]);
    expect(renderReply("## Build\n\n|Name|Result|\n|--|--|\n|Unit|Passed|", "auto")).toEqual([
      { text: "## Build\n\n- Name: Unit · Result: Passed", format: "markdown" },
    ]);
    const code = `${"📦".repeat(910)}\n  console.log('ok');`;
    const parts = renderReply(`\`\`\`js\n${code}\n\`\`\``, "auto");
    expect(parts.length).toBeGreaterThan(1);
    expect(
      parts.every((part) => !part.format && Buffer.byteLength(part.text) <= messageBytes),
    ).toBe(true);
    expect(parts.map((p) => p.text).join("")).toBe(code);
    expect(renderCard(`\`\`\`js\n${code}\n\`\`\``, "auto")?.text).toContain(code);
    expect(renderCard("x".repeat(260_000), "plain")).toBeUndefined();
  });
  it("keeps raw mentions, remote images and unsafe links out of active Markdown", () => {
    const input =
      '<a atId="staff">Bob</a> ![hidden](https://tracker.invalid) [open](javascript:alert) [docs](https://example.org/docs)';
    for (const part of [renderCard(input, "auto"), ...renderReply(input, "markdown")]) {
      expect(part?.text).not.toMatch(/<a |tracker\.invalid|javascript:/);
      expect(part?.text).toContain("[docs](https://example.org/docs)");
    }
  });
  it.each([undefined, group.conversationId])(
    "keeps conversation and fallback summaries independent of the first frame in %s",
    (groupId) => {
      const expected = groupId ? `${BRAND.name} · AI reply` : "AI reply";
      for (const [phase, text] of [
        ["working", "Working…"],
        ["tools", "Using tools…"],
        ["writing", "**Partial private answer**"],
        ["completed", "Final private answer"],
      ] as const) {
        const created = cardRequest({ ...card, phase, text }, "first", "app", staffId, groupId);
        expect(created).toMatchObject({
          summary: expected,
          [groupId ? "imGroupOpenSpaceModel" : "imRobotOpenSpaceModel"]: {
            supportForward: false,
            lastMessageI18n: { EN_US: expected, ZH_CN: expected },
          },
        });
      }
    },
  );
  it.each([undefined, group.conversationId])(
    "separates progress from the answer and settles the original surface in %s",
    async (groupId) => {
      const fetch = mockFetch(oauth, ok, {
        success: true,
        result: { outTrackId: "track", outUpdateId: "answer", flowStatus: "FINISH" },
      });
      const channel = new DingTalkChannel(groups);
      const to = mailbox(groups, groupId);
      await channel.send(to, { ...reply, card });
      await channel.send(to, {
        ...reply,
        card: { ...card, create: false, text: reply.text, phase: "completed" },
      });
      const [, post, put] = fetch.mock.calls;
      expect(post?.[0]).toBe("https://api.dingtalk.com/v1.0/card/ai/instances/createAndDeliver");
      const created = body(post?.[1]);
      expect(created).toMatchObject({
        flowStatus: "PROCESSING",
        outTrackId: "track",
        openSpaceId: groupId ? `dtv1.card//im_group.${groupId}` : "dtv1.card//im_robot.staff",
      });
      expect(created[groupId ? "imGroupOpenDeliverModel" : "imRobotOpenDeliverModel"]).toEqual({
        robotCode: "app",
      });
      const frames = created.a2uiMessages.map((s: string) => JSON.parse(s));
      expect(frames[1].updateDataModel.value).toMatchObject({
        body: "",
        status: "Checking",
        showStatus: true,
        showBody: false,
      });
      expect(frames[2].updateComponents.components).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: "root",
            component: "Column",
            children: ["status", "history", "body"],
          }),
          expect.objectContaining({
            id: "body",
            component: "Markdown",
            content: { path: "/body" },
          }),
        ]),
      );
      expect(created.a2uiAnnotations).toEqual([
        { surfaceId: "reply", componentId: "body", type: "artifact" },
      ]);
      expect(put?.[1]?.method).toBe("PUT");
      const updated = body(put?.[1]);
      expect(updated).toMatchObject({
        flowStatus: "FINISH",
        outTrackId: "track",
        outUpdateId: "answer",
      });
      expect(updated.a2uiMessages).toHaveLength(2);
      expect(JSON.parse(updated.a2uiMessages[1]).updateComponents.components[0].id).toBe("root");
      expect(JSON.parse(updated.a2uiMessages[0]).updateDataModel.value.body).toBe(reply.text);
      expect(updated.openSpaceId).toBeUndefined();
      expect(updated.summary).toBeUndefined();
      expect(updated.imGroupOpenSpaceModel).toBeUndefined();
      expect(updated.imRobotOpenSpaceModel).toBeUndefined();
    },
  );
  it("updates only data during streaming and clears a draft without showing hidden progress", () => {
    const frame = (phase: "writing" | "tools", text: string, progress = true) => {
      const result = cardRequest(
        {
          ...card,
          create: false,
          phase,
          text,
          progress,
          activity: [{ kind: "edit", status: "completed" }],
        },
        "rev",
        "app",
        staffId,
      );
      expect(result.a2uiMessages).toHaveLength(1);
      return JSON.parse(result.a2uiMessages[0] ?? "{}").updateDataModel.value;
    };
    expect(frame("writing", "draft")).toMatchObject({
      body: "draft",
      showStatus: false,
      showActivity: true,
      steps: "Edit · finished",
    });
    expect(frame("tools", "Using tools…", false)).toMatchObject({
      body: "",
      showStatus: false,
      showActivity: false,
      steps: "",
    });
    expect(frame("writing", "revised", false)).toMatchObject({
      body: "revised",
      showBody: true,
      showActivity: false,
    });
  });
  it("only accepts confirmed direct choices for the matching card, actor and installation", () => {
    const code = "0123456789abcdef";
    const owner = { ...options, cardTemplate: undefined };
    const event = (choice: unknown) =>
      JSON.stringify({
        actionData: { a2uiAction: { name: "confirm_decision", context: { code, choice } } },
      });
    const payload = { ...callback, content: event(["2"]), outTrackId: `decision-${code}` };
    const accept = vi.fn();
    for (const patch of [
      { userId: "someone" },
      { corpId: "other" },
      { outTrackId: "decision-aaaaaaaaaaaaaaaa" },
      { userIdType: 2 },
      { openSpaceId: "dtv1.card//im_group.group" },
      { content: event(["1", "2"]) },
      { content: event([]) },
      { content: event(["0"]) },
      { content: JSON.stringify({ action: { name: "allow", context: { code, choice: ["1"] } } }) },
    ])
      handleFrame(owner, frame(CARD_TOPIC, { ...payload, ...patch }), accept);
    handleFrame({ ...owner, direct: false }, frame(CARD_TOPIC, payload), accept);
    expect(accept).not.toHaveBeenCalled();
    handleFrame(owner, frame(CARD_TOPIC, payload), accept);
    expect(accept).toHaveBeenCalledWith({
      address: mailbox(owner),
      messageId: `card:decision-${code}`,
      text: "",
      action: { code, choice: 2, decisionOnly: true },
    });
  });
  it("distinguishes explicit rejection from ambiguous acceptance and fences a paused chat after OAuth", async () => {
    const fail = {
      success: true,
      result: { outTrackId: "track", deliverResults: [{ success: false }] },
    };
    const fetch = mockFetch(
      oauth,
      fail,
      Response.json(
        { code: "Forbidden.AccessDenied.AccessTokenPermissionDenied" },
        { status: 403 },
      ),
      Response.json({ code: "system.resultUnknown" }, { status: 500 }),
      { success: true },
    );
    const api = new DingTalkApi(options);
    const send = (allowed = true) => api.sendCard(card, "start", staffId, undefined, () => allowed);
    await expect(send(false)).rejects.toThrow("Chat access changed.");
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(send()).rejects.toMatchObject({ reason: "unavailable" });
    await expect(send()).rejects.toMatchObject({ reason: "permission" });
    await expect(send()).rejects.toMatchObject({ status: 500 });
    await expect(send()).rejects.toThrow("Missing card confirmation.");
  });
});
