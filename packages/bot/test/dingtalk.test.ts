import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import { DingTalkApi } from "../src/dingtalk/api.js";
import { CARD_TOPIC, handleFrame, mailbox, ROBOT_TOPIC } from "../src/dingtalk/protocol.js";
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
