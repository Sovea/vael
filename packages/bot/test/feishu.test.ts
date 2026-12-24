import type { EventDispatcher } from "@larksuiteoapi/node-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { directMessage, FeishuChannel } from "../src/feishu/channel.js";
import { CardRejected, type Incoming } from "../src/index.js";
import { presentFinal } from "../src/presentation.js";

const sdk = vi.hoisted(() => ({
  create: vi.fn(),
  start: vi.fn<(opts: { eventDispatcher: EventDispatcher }) => Promise<void>>(),
  close: vi.fn(),
}));

// Exercise the real event dispatcher with both network boundaries replaced.
vi.mock("@larksuiteoapi/node-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@larksuiteoapi/node-sdk")>()),
  Client: class {
    im = { v1: { message: { create: sdk.create } } };
  },
  WSClient: class {
    start = sdk.start;
    close = sdk.close;
  },
}));

const options = { appId: "cli_app", appSecret: "private", tenantKey: "tenant", openId: "ou_owner" };
const sender = {
  sender_type: "user",
  tenant_key: "tenant",
  sender_id: { open_id: options.openId },
};
const header = { tenant_key: "tenant", app_id: options.appId, event_type: "im.message.receive_v1" };
const message = {
  message_id: "m1",
  chat_type: "p2p",
  message_type: "text",
  content: JSON.stringify({ text: "Check" }),
};
const to = { tenant: "tenant", sender: options.openId, conversation: "direct" };

describe("Feishu foreground adapter", () => {
  afterEach(() => {
    vi.resetAllMocks();
  });
  it("takes verified direct text only, using the business ID on repeated events", async () => {
    const channel = new FeishuChannel(options);
    const accept = vi.fn<(_m: Incoming) => undefined>();
    await channel.start(accept);
    const dispatcher = sdk.start.mock.calls[0]?.[0].eventDispatcher;
    if (!dispatcher) throw new Error("No dispatcher");
    const invoke = () =>
      dispatcher.invoke(
        { schema: "2.0", header, event: { sender, message } },
        { needCheck: false },
      );
    await invoke();
    expect(accept).toHaveBeenCalledWith({ address: to, messageId: "m1", text: "Check" });
    accept.mockImplementationOnce(() => {
      throw new Error("inbox failed");
    });
    await expect(invoke()).rejects.toThrow("inbox failed");
    channel.stop();
    await invoke();
    expect(accept).toHaveBeenCalledTimes(2);
    expect(sdk.close).toHaveBeenCalled();
  });

  it("discards bots, group events, untrusted senders and malformed content", () => {
    for (const patch of [
      { app_id: "other" },
      { tenant_key: "other" },
      { sender: { ...sender, tenant_key: "other" } },
      { sender: { ...sender, sender_type: "bot" } },
      { sender: { ...sender, sender_id: { open_id: "other" } } },
      { message: { ...message, chat_type: "group" } },
      { message: { ...message, message_type: "image" } },
      { message: { ...message, content: "broken" } },
    ])
      expect(directMessage(options, { ...header, sender, message, ...patch })).toBeUndefined();
    expect(
      directMessage(options, { ...header, sender, message: { ...message, parent_id: "other" } })
        ?.replyTo,
    ).toBe("unresolved");
  });

  it("uses a native final table without opting into streams and retries the same UUID", async () => {
    const channel = new FeishuChannel(options);
    await channel.start(vi.fn());
    const response = presentFinal(channel, {
      to,
      actor: "user",
      turnId: "turn",
      phase: "completed",
      text: "Report\n\n|Check|Outcome|\n|---|---|\n|Build|OK|",
    });
    const first = response.parts[0];
    if (!first || !response.card) throw new Error("Expected a rich reply");
    expect(channel.capabilities.editable).toBe(false);
    expect(first.text).toContain("Outcome: OK");
    const delivery = { ...first, id: "stable-id", card: response.card };
    sdk.create
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValue({ code: 0, data: { message_id: "m" } });
    await expect(channel.send(to, delivery)).rejects.toThrow("did not confirm");
    await channel.send(to, { ...delivery, card: { ...response.card, create: undefined } });
    expect(sdk.create.mock.calls[0]).toEqual(sdk.create.mock.calls[1]);
    const data = sdk.create.mock.calls[0]?.[0].data;
    expect(data).toMatchObject({ msg_type: "interactive", receive_id: options.openId });
    expect(JSON.parse(data.content).body.elements[1]).toMatchObject({
      tag: "table",
      rows: [{ c0: "Build", c1: "OK" }],
    });
    await expect(channel.send({ ...to, sender: "other" }, delivery)).rejects.toThrow("Recipient");
    await expect(channel.send(to, delivery, () => false)).rejects.toThrow("Recipient");
    expect(sdk.create).toHaveBeenCalledTimes(2);
    channel.stop();
  });

  it("only falls back on explicit card errors and isolates the text request identity", async () => {
    const channel = new FeishuChannel(options);
    await channel.start(vi.fn());
    const reply = presentFinal(channel, {
      to,
      actor: "user",
      turnId: "turn",
      phase: "completed",
      text: "a | b\n---|---\n1 | 2",
    });
    const message = { id: "id", text: '<at user_id="all">all</at>' };
    sdk.create
      .mockRejectedValueOnce({ response: { data: { code: 230099 } } })
      .mockResolvedValueOnce({ code: 0, data: { message_id: "confirmed" } });
    await expect(channel.send(to, { ...message, card: reply.card })).rejects.toBeInstanceOf(
      CardRejected,
    );
    await channel.send(to, message);
    const data = sdk.create.mock.calls[1]?.[0].data;
    expect(data.uuid).not.toBe(sdk.create.mock.calls[0]?.[0].data.uuid);
    expect(data.content).not.toContain("<at");
    expect(data.msg_type).toBe("text");
    channel.stop();
  });
});
