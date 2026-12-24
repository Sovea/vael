import { once } from "node:events";
import {
  type BotPairingNotice,
  type BotWorkerConfig,
  type BotWorkerEvent,
  BotWorkerEventSchema,
  BRAND,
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

function notice(chatId: string, stage: BotPairingNotice["stage"] = "pending"): BotPairingNotice {
  return {
    type: "pairingNotice",
    requestId: "review",
    messageId: "message",
    owner,
    chatId,
    stage,
    expiresAt: Date.now() + 300_000,
    additional: false,
  };
}

async function pairingStream(
  run: (stream: {
    bot: ManagedBot;
    events: BotWorkerEvent[];
    socket: WebSocket;
    deliver: (body: unknown) => Promise<void>;
    receipt: (message: BotPairingNotice, ok: boolean) => Promise<void>;
  }) => Promise<void>,
) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing listener");
  vi.spyOn(DingTalkApi.prototype, "streamUrl").mockResolvedValue(
    new URL(`ws://127.0.0.1:${address.port}`),
  );
  const events: BotWorkerEvent[] = [];
  const bot = new ManagedBot((event) => events.push(BotWorkerEventSchema.parse(event)));
  try {
    const connected = once(server, "connection");
    bot.receive({ type: "configure", config: app });
    expect(events).toEqual([{ type: "status", status: "connecting" }]);
    const [socket] = (await connected) as [WebSocket];
    await vi.waitFor(() => expect(events.at(-1)).toEqual(online));
    await run({
      bot,
      events,
      socket,
      deliver: async (body) => {
        const ack = once(socket, "message");
        socket.send(frame(body));
        expect(JSON.parse(String((await ack)[0])).code).toBe(200);
      },
      receipt: async ({ requestId, stage }, ok) => {
        await vi.waitFor(
          () => expect(events).toContainEqual({ type: "pairingNotice", requestId, stage, ok }),
          { interval: 5 },
        );
      },
    });
    expect(JSON.stringify(events)).not.toContain("secret");
  } finally {
    bot.stop();
    for (const socket of server.clients) socket.terminate();
    server.close();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Managed DingTalk gateway", () => {
  it("sends fixed direct notices only to the original verified request without dispatching tasks", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ errcode: 0 }));
    vi.stubGlobal("fetch", fetch);
    const accepted = vi.spyOn(Gateway.prototype, "accept");
    await pairingStream(async ({ bot, deliver, receipt }) => {
      const body = {
        ...direct,
        sessionWebhook: group.sessionWebhook,
        sessionWebhookExpiredTime: Date.now() + 60_000,
      };
      await deliver(body);
      await deliver({
        ...body,
        sessionWebhook: "https://oapi.dingtalk.com/robot/sendBySession?session=changed",
      });
      await deliver({ ...body, msgId: "unsolicited", text: { content: "please run" } });
      const pending = notice(dm.id);
      for (const [n, patch] of [
        { owner: { ...owner, tenant: "different" } },
        { owner: { ...owner, sender: "different" } },
        { chatId: groupChat.id },
        { messageId: "other" },
        { stage: "approved" as const },
      ].entries()) {
        const invalid = { ...pending, ...patch, requestId: `other-${n}` };
        bot.receive(invalid);
        await receipt(invalid, false);
      }
      expect(fetch).not.toHaveBeenCalled();
      bot.receive(pending);
      bot.receive(pending);
      await receipt(pending, true);
      const reminder = notice(dm.id, "reminder");
      bot.receive(reminder);
      await receipt(reminder, true);
      const rejection = notice(dm.id, "rejected");
      bot.receive(rejection);
      await receipt(rejection, true);
      bot.receive(reminder);
      bot.receive(rejection);
      await deliver(direct);
      expect(accepted).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledTimes(3);
      const messages = fetch.mock.calls.map(([url, init]) => {
        expect(String(url)).toBe(group.sessionWebhook);
        expect(init?.headers).toEqual({ "Content-Type": "application/json" });
        expect(init?.redirect).toBe("error");
        const body = String(init?.body);
        expect(body).not.toMatch(/secret|employee|Owner|041278|review|https?:/);
        const payload = JSON.parse(body);
        expect(payload.msgtype).toBe("text");
        return payload.text.content;
      });
      expect(messages).toEqual([
        expect.stringMatching(/request received.*admin has .*min/),
        expect.stringMatching(/still pending/),
        expect.stringMatching(/declined.*new pairing code/),
      ]);
    });
  });

  it("lets a fast decision replace an unsent receipt with one final reply", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ errcode: 0 }));
    vi.stubGlobal("fetch", fetch);
    await pairingStream(async ({ bot, deliver, receipt }) => {
      await deliver({ ...group, sessionWebhookExpiredTime: Date.now() + 60_000 });
      bot.receive(notice(groupChat.id));
      const declined = notice(groupChat.id, "rejected");
      bot.receive(declined);
      await receipt(declined, true);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(String(fetch.mock.calls[0]?.[1]?.body)).toContain("declined");
    });
  });

  it("keeps the Stream responsive and delivers readiness after an in-flight receipt, skipping a stale reminder", async () => {
    const sent: string[] = [];
    const pendingReply = Promise.withResolvers<Response>();
    const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
      if (String(url) === group.sessionWebhook) {
        sent.push(JSON.parse(String(init?.body)).text.content);
        return sent.length === 1 ? pendingReply.promise : Response.json({ errcode: 0 });
      }
      if (String(url).startsWith(active.hubUrl + INTEGRATION_API)) {
        if (String(url).endsWith("/me")) return Response.json(grant);
        return Response.json({ cursor: 0, hasMore: false, events: [], permissions: [] });
      }
      throw new Error("Unexpected request.");
    });
    vi.stubGlobal("fetch", fetch);
    await pairingStream(async ({ bot, deliver, receipt, events }) => {
      const body = { ...group, sessionWebhookExpiredTime: Date.now() + 60_000 };
      await deliver(body);
      const pending = notice(groupChat.id);
      bot.receive(pending);
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      await deliver({ ...body, msgId: "second", sessionWebhook: `${group.sessionWebhook}-other` });
      const reminder = notice(groupChat.id, "reminder");
      bot.receive(reminder);
      bot.receive({ type: "configure", config: { ...app, active: { ...active } } });
      await vi.waitFor(() => expect(events.at(-1)).toEqual(online));
      const approved = notice(groupChat.id, "approved");
      bot.receive(approved);
      expect(sent).toHaveLength(1);
      pendingReply.resolve(Response.json({ errcode: 0 }));
      await receipt(pending, true);
      await receipt(reminder, false);
      await receipt(approved, true);
      expect(sent).toEqual([
        expect.stringMatching(/request received/),
        expect.stringContaining(`Connected to ${BRAND.name}`),
      ]);
      expect(sent[1]).toContain("@mention");
      bot.receive({ type: "configure", config: { ...app, active: { ...active, chats: [] } } });
      const paused = { ...approved, requestId: "paused" };
      bot.receive(paused);
      await receipt(paused, false);
      expect(sent).toHaveLength(2);
    });
  });

  it("drops a queued reminder while the authorized gateway is still activating", async () => {
    const pendingReply = Promise.withResolvers<Response>();
    const identity = Promise.withResolvers<Response>();
    const fetch = vi.fn<typeof globalThis.fetch>(async (url) => {
      if (String(url) === group.sessionWebhook) return pendingReply.promise;
      if (String(url) === `${active.hubUrl}${INTEGRATION_API}/me`) return identity.promise;
      if (String(url).startsWith(`${active.hubUrl}${INTEGRATION_API}/events?`))
        return Response.json({ cursor: 0, hasMore: false, events: [], permissions: [] });
      throw new Error("Unexpected request.");
    });
    vi.stubGlobal("fetch", fetch);
    await pairingStream(async ({ bot, events, deliver, receipt }) => {
      await deliver({ ...group, sessionWebhookExpiredTime: Date.now() + 60_000 });
      const pending = notice(groupChat.id);
      bot.receive(pending);
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
      const reminder = notice(groupChat.id, "reminder");
      bot.receive(reminder);
      bot.receive({ type: "configure", config: { ...app, active: { ...active } } });
      pendingReply.resolve(new Response("private", { status: 403 }));
      await receipt(pending, false);
      await receipt(reminder, false);
      expect(fetch).toHaveBeenCalledTimes(2);
      identity.resolve(Response.json(grant));
      await vi.waitFor(() => expect(events.at(-1)).toEqual(online));
    });
  });

  it("never retries a provisional notice via OAuth, a different session, or a proactive send", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ errcode: 300001 }))
      .mockResolvedValueOnce(new Response("private", { status: 403 }))
      .mockResolvedValueOnce(Response.json({ errcode: 0 }));
    vi.stubGlobal("fetch", fetch);
    const api = new DingTalkApi(app);
    const session = {
      sessionWebhook: group.sessionWebhook,
      sessionWebhookExpiredTime: Date.now() + 60_000,
    };
    const pending = notice(groupChat.id);
    await expect(
      api.replyToBind({ ...session, sessionWebhookExpiredTime: Date.now() }, pending),
    ).rejects.toThrow();
    await expect(
      api.replyToBind(
        { ...session, sessionWebhook: "https://example.com/robot/sendBySession?session=x" },
        pending,
      ),
    ).rejects.toThrow();
    await expect(api.replyToBind(session, { ...pending, expiresAt: Date.now() })).rejects.toThrow();
    await expect(api.replyToBind(session, { ...pending, stage: "approved" })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
    await expect(api.replyToBind(session, pending)).rejects.toThrow();
    await expect(api.replyToBind(session, pending)).rejects.toThrow();
    await api.replyToBind(session, { ...pending, stage: "expired", additional: true });
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual(
      Array(3).fill(group.sessionWebhook),
    );
    expect(String(fetch.mock.calls[2]?.[1]?.body)).toContain("@mention me with /bind");
  });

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
    await pairingStream(async ({ bot, events, socket, deliver }) => {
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
      expect(DingTalkApi.prototype.streamUrl).toHaveBeenCalledTimes(1);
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
    });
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
