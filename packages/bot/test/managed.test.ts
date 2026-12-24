import { once } from "node:events";
import {
  type BotWorkerConfig,
  type BotWorkerEvent,
  BotWorkerEventSchema,
  INTEGRATION_API,
} from "@vael/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import { DingTalkApi } from "../src/dingtalk/api.js";
import { CARD_TOPIC, handleFrame, ROBOT_TOPIC } from "../src/dingtalk/protocol.js";
import { connectHub, DingTalkChannel, Gateway } from "../src/index.js";
import { ManagedBot } from "../src/managed.js";

const app: BotWorkerConfig = { channel: "dingtalk", clientId: "app", clientSecret: "app-secret" };
const direct = {
  msgId: "message",
  senderNick: "Owner",
  senderCorpId: "corp",
  senderStaffId: "employee",
  chatbotCorpId: "corp",
  robotCode: "app",
  conversationType: "1",
  msgtype: "text",
  text: { content: " /bind 041278 " },
};
const group = {
  ...direct,
  conversationType: "2",
  conversationId: "cidA+/==",
  conversationTitle: "Group",
  isInAtList: true,
  sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=owner-secret",
};
const owner = { tenant: "corp", sender: "employee", name: "Owner" };
const groupChat = { id: "group:cidA+/==", name: "Group", kind: "group" as const };
const dm = { id: "direct", name: "Owner", kind: "direct" as const };
const active = {
  hubUrl: "http://127.0.0.1:10335",
  identityOrigin: "http://127.0.0.1:10336",
  token: "scoped-secret",
  database: ":memory:",
  owner,
  chats: [groupChat],
};
const grant = { client: { id: "bot", label: "Bot", createdAt: 100, revokedAt: null, startSeq: 0 } };
const online = { type: "status", status: "online" };

function frame(body: unknown, topic = ROBOT_TOPIC) {
  return JSON.stringify({
    type: "CALLBACK",
    headers: { topic, messageId: "transport" },
    data: JSON.stringify(body),
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Managed DingTalk gateway", () => {
  it("accepts only unquoted, identity-bearing pairing commands before approval", () => {
    const onBind = vi.fn();
    const accept = vi.fn();
    const options = { ...app, onBind };
    for (const patch of [
      { senderCorpId: "" },
      { senderStaffId: undefined },
      { senderStaffId: " employee " },
      { chatbotCorpId: "other" },
      { robotCode: "other" },
      { conversationId: "cid\n" },
      { isInAtList: false, chatbotUserId: "bot", atUsers: [{ dingtalkId: "bot" }] },
      { isInAtList: undefined },
      { isReplyMsg: true },
      { originalMsgId: "previous" },
      { msgtype: "file", content: { fileName: "x", downloadCode: "sensitive" } },
      { text: { content: "/bind" } },
      { text: { content: "/bind 111111 forward" } },
      { text: { content: "/new First" } },
      { text: { content: "/bind 03190" } },
    ]) {
      handleFrame(options, frame({ ...group, ...patch }), accept);
    }
    handleFrame(options, frame({ ...direct, text: { content: "work" } }), accept);
    expect(onBind).not.toHaveBeenCalled();
    expect(accept).not.toHaveBeenCalled();
    handleFrame(options, frame({ ...direct, senderNick: "O\nwner\u202e" }), accept);
    handleFrame(
      options,
      frame({
        ...group,
        isInAtList: undefined,
        chatbotUserId: "bot",
        atUsers: [{ dingtalkId: "bot" }],
      }),
      accept,
    );
    expect(onBind.mock.calls.map(([event]) => event)).toEqual(
      [dm, groupChat].map((chat) => ({
        type: "bind",
        messageId: "message",
        owner,
        chat,
        code: "041278",
      })),
    );
    expect(accept).not.toHaveBeenCalled();
  });

  it("checks the owner, actual mention, and per-chat permission for commands, files and card choices", () => {
    const onBind = vi.fn();
    const accept = vi.fn();
    const options = {
      ...app,
      corpId: owner.tenant,
      staffId: owner.sender,
      direct: false,
      groupIds: [group.conversationId],
      cardTemplate: "template",
      onBind,
    };
    const request = { text: { content: "/bind" } };
    const file = { msgtype: "picture", content: { downloadCode: "download" } };
    for (const patch of [
      { senderStaffId: "stranger", ...request },
      { senderCorpId: "other", chatbotCorpId: "other", ...request },
      { isInAtList: false, ...request },
      { senderStaffId: "stranger", ...file },
      { conversationId: "other", ...file },
      { text: { content: "/bind 041278" } },
    ])
      handleFrame(options, frame({ ...group, ...patch }), accept);
    handleFrame(options, frame({ ...direct, ...file }), accept);
    handleFrame(options, frame({ ...direct, text: { content: "work" } }), accept);
    handleFrame(
      options,
      frame(
        {
          corpId: owner.tenant,
          userId: owner.sender,
          outTrackId: "choice-0123456789abcdef",
          content: JSON.stringify({ cardPrivateData: { actionIds: ["1"] } }),
        },
        CARD_TOPIC,
      ),
      accept,
    );
    expect(onBind).not.toHaveBeenCalled();
    expect(accept).not.toHaveBeenCalled();
    handleFrame(options, frame({ ...direct, ...request }), accept);
    handleFrame(options, frame({ ...group, conversationId: "other", ...request }), accept);
    expect(onBind.mock.calls.map(([event]) => event)).toEqual(
      [dm, { ...groupChat, id: "group:other" }].map((chat) => ({
        type: "bind",
        messageId: "message",
        owner,
        chat,
      })),
    );
    expect(accept).not.toHaveBeenCalled();
    handleFrame(options, frame({ ...group, ...file }), accept);
    expect(accept).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ media: expect.objectContaining({ reference: "download" }) }),
    );
  });

  it("keeps one Stream through approval, scopes cached sessions to the approved owner, and updates live access", async () => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing listener");
    const stream = vi
      .spyOn(DingTalkApi.prototype, "streamUrl")
      .mockResolvedValue(new URL(`ws://127.0.0.1:${address.port}`));
    // Keep the delivery test independent of the gateway's periodic outbox flush.
    const accepted = vi.spyOn(Gateway.prototype, "accept").mockReturnValue(true);
    const fetch = vi.fn<typeof globalThis.fetch>(async (target, init) => {
      const url = String(target);
      if (url.startsWith(active.hubUrl + INTEGRATION_API)) {
        expect(new Headers(init?.headers).get("authorization")).toBe("Bearer scoped-secret");
        if (url.endsWith("/me")) return Response.json(grant);
        if (url.includes("/events?"))
          return Response.json({ cursor: 0, hasMore: false, events: [], permissions: [] });
      }
      if (url === group.sessionWebhook) return Response.json({ errcode: 0 });
      throw new Error("Unexpected request");
    });
    vi.stubGlobal("fetch", fetch);
    const events: BotWorkerEvent[] = [];
    const bot = new ManagedBot((event) => events.push(BotWorkerEventSchema.parse(event)));
    try {
      const connected = once(server, "connection");
      bot.receive({ type: "configure", config: app });
      expect(events).toEqual([{ type: "status", status: "connecting" }]);
      const [socket] = (await connected) as [WebSocket];
      await vi.waitFor(() => expect(events.at(-1)).toEqual(online));
      const deliver = async (body: unknown) => {
        const ack = once(socket, "message");
        socket.send(frame(body));
        expect(JSON.parse(String((await ack)[0])).code).toBe(200);
      };
      const first = { ...group, sessionWebhookExpiredTime: Date.now() + 60000 };
      await deliver(first);
      expect(events.at(-1)).toMatchObject({ type: "bind", owner, chat: groupChat, code: "041278" });
      await deliver({
        ...first,
        senderStaffId: "stranger",
        msgId: "other",
        sessionWebhook: `${group.sessionWebhook}-other`,
      });
      await deliver({ ...direct, text: { content: "/new Unauthorized" } });
      expect(fetch).not.toHaveBeenCalled();
      expect(accepted).not.toHaveBeenCalled();
      bot.receive({ type: "configure", config: { ...app, active: { ...active } } });
      await vi.waitFor(() => expect(events.at(-1)).toEqual(online));
      const test = async (chatId: string, ok: boolean) => {
        const requestId = String(events.length);
        bot.receive({ type: "test", requestId, chatId });
        await vi.waitFor(() => expect(events).toContainEqual({ type: "test", requestId, ok }));
      };
      await test("direct", false);
      await test(groupChat.id, true);
      const membership = vi
        .spyOn(DingTalkApi.prototype, "checkMembership")
        .mockResolvedValueOnce("absent");
      bot.receive({ type: "checkChat", requestId: "silent", chatId: groupChat.id });
      await vi.waitFor(() =>
        expect(events).toContainEqual({ type: "checkChat", requestId: "silent", ok: true }),
      );
      expect(membership).toHaveBeenCalledWith(group.conversationId, expect.any(Function));
      expect(events).toContainEqual({
        type: "chatHealth",
        chatId: groupChat.id,
        health: expect.objectContaining({ state: "absent" }),
      });
      await test(groupChat.id, false);
      const task = { text: { content: "/tasks" } };
      await deliver({ ...direct, ...task });
      await deliver({ ...group, ...task });
      expect(accepted).toHaveBeenCalledTimes(1);
      bot.receive({ type: "configure", config: { ...app, active: { ...active, chats: [dm] } } });
      await test(groupChat.id, false);
      await deliver({ ...group, ...task });
      await deliver({ ...direct, ...task });
      expect(accepted.mock.calls.map(([msg]) => msg.address.conversation)).toEqual([
        groupChat.id,
        "direct",
      ]);
      expect(stream).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(events)).not.toContain("secret");
      const outside = fetch.mock.calls.filter(([url]) => !String(url).startsWith(active.hubUrl));
      expect(outside.map(([url]) => String(url))).toEqual([group.sessionWebhook]);
      expect(new Headers(outside[0]?.[1]?.headers).has("authorization")).toBe(false);
      const disconnected = once(socket, "close");
      socket.terminate();
      await disconnected;
      await vi.waitFor(() =>
        expect(events.at(-1)).toMatchObject({ type: "status", status: "reconnecting" }),
      );
      bot.receive({
        type: "configure",
        config: { ...app, active: { ...active, owner: { ...owner, sender: "other" } } },
      });
      expect(events.at(-1)).toMatchObject({ type: "status", status: "error" });
    } finally {
      bot.stop();
      for (const socket of server.clients) socket.terminate();
      server.close();
    }
  });

  it("checks access again before a proactive send after OAuth", async () => {
    const channel = new DingTalkChannel({ ...app, onBind: vi.fn() });
    channel.authorize(owner, [groupChat]);
    const fetch = vi.fn(async () => {
      channel.authorize(owner, []);
      return Response.json({ accessToken: "short", expireIn: 1000 });
    });
    vi.stubGlobal("fetch", fetch);
    await expect(
      channel.send({ ...owner, conversation: groupChat.id }, { id: "id", text: "reply" }),
    ).rejects.toThrow("access");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("uses a stable checkpoint identity but contacts only the current Hub", async () => {
    const fetch = vi.fn(async () => Response.json(grant));
    vi.stubGlobal("fetch", fetch);
    const hub = await connectHub(active.hubUrl, active.token, active.identityOrigin);
    expect(hub.identity).toBe(JSON.stringify([active.identityOrigin, "bot", 100]));
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      `${active.hubUrl}${INTEGRATION_API}/me`,
      expect.any(Object),
    );
    fetch.mockResolvedValueOnce(
      Response.json({ error: { details: { reason: "chat_inactive" } } }, { status: 403 }),
    );
    await expect(
      hub.execute({ kind: "submit", actorId: "actor", requestId: "request", prompt: "Hi" }),
    ).rejects.toMatchObject({ status: 403, reason: "chat_inactive" });
    fetch.mockResolvedValueOnce(
      Response.json(
        { error: { message: "private details", details: { reason: "lead_unconfigured" } } },
        { status: 400 },
      ),
    );
    await expect(
      hub.execute({ kind: "submit", actorId: "actor", requestId: "request", prompt: "Hi" }),
    ).rejects.toMatchObject({ status: 400, reason: "lead_unconfigured" });
  });

  it.each([false, true])(
    "reports credential failures without disclosing private data (activated %s)",
    async (activated) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("secret", { status: 401 })),
      );
      const events: BotWorkerEvent[] = [];
      const bot = new ManagedBot((event) => events.push(event));
      try {
        bot.receive({ type: "configure", config: activated ? { ...app, active } : app });
        await vi.waitFor(() =>
          expect(events.at(-1)).toMatchObject({ type: "status", status: "error" }),
        );
        expect(JSON.stringify(events)).not.toContain("secret");
      } finally {
        bot.stop();
      }
    },
  );
});
