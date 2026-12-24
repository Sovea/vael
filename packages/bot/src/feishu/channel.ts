import type { Client, WSClient } from "@larksuiteoapi/node-sdk";
import { botInstallation } from "@vael/shared/bot-identity";
import { z } from "zod";
import {
  type Accept,
  type Address,
  CardRejected,
  type Channel,
  type Delivery,
  digest,
  type Incoming,
} from "../channel.js";
import type { ReplyBlock, ReplyContent } from "../content.js";
import { splitText } from "../presentation.js";

export interface FeishuOptions {
  appId: string;
  appSecret: string;
  tenantKey: string;
  openId: string;
  warn?: (message: string) => void;
}

const incoming = z.object({
  app_id: z.string(),
  tenant_key: z.string(),
  sender: z.object({
    sender_type: z.literal("user"),
    sender_id: z.object({ open_id: z.string() }),
    tenant_key: z.string(),
  }),
  message: z.object({
    message_id: z.string().min(1).max(256),
    chat_type: z.literal("p2p"),
    message_type: z.literal("text"),
    content: z.string(),
    parent_id: z.string().optional(),
    root_id: z.string().optional(),
  }),
});

// The SDK authenticates the event stream. Never derive a delivery destination
// from event content, a quoted message or a group actor.
export function directMessage(options: FeishuOptions, event: unknown): Incoming | undefined {
  const parsed = incoming.safeParse(event);
  if (!parsed.success) return;
  const { app_id, tenant_key, sender, message } = parsed.data;
  if (
    app_id !== options.appId ||
    tenant_key !== options.tenantKey ||
    sender.tenant_key !== options.tenantKey ||
    sender.sender_id.open_id !== options.openId
  )
    return;
  let content: unknown;
  try {
    content = JSON.parse(message.content);
  } catch {
    return;
  }
  const data = z.object({ text: z.string() }).safeParse(content);
  if (!data.success) return;
  return {
    address: { tenant: options.tenantKey, sender: options.openId, conversation: "direct" },
    messageId: message.message_id,
    text: data.data.text,
    ...(message.parent_id || message.root_id ? { replyTo: "unresolved" } : {}),
  };
}

const maxTextBytes = 16000;
// Feishu's text messages interpret <at> specially even outside rich text.
function inert(text: string) {
  return text.replace(/<(?=\/?at\b)/gi, "&lt;");
}

function tableCard(blocks: ReplyBlock[]) {
  if (!blocks.length || blocks.length > 32) return;
  let tables = 0;
  const elements = blocks.map((block) => {
    if (
      block.kind === "table" &&
      block.rows.length &&
      block.rows.length <= 50 &&
      block.columns.length <= 6 &&
      tables < 5
    ) {
      tables++;
      return {
        tag: "table",
        page_size: Math.min(10, block.rows.length),
        columns: block.columns.map((title, i) => ({
          name: `c${i}`,
          display_name: inert(title),
          data_type: "text",
        })),
        rows: block.rows.map((row) =>
          Object.fromEntries(row.map((cell, i) => [`c${i}`, inert(cell)])),
        ),
      };
    }
    return { tag: "div", text: { tag: "plain_text", content: inert(block.plain) } };
  });
  if (!tables) return;
  const content = JSON.stringify({
    schema: "2.0",
    config: { enable_forward: false },
    body: { elements },
  });
  if (Buffer.byteLength(JSON.stringify(content)) <= 27000) return content;
}

const cardError = z.object({ response: z.object({ data: z.object({ code: z.number() }) }) });
function checkCardCode(code: number | undefined) {
  if (code === 230099 || code === 230025) throw new CardRejected("unavailable");
}

// Keep SDK diagnostics (raw events, request bodies and tokens) out of worker logs.
const quiet = () => {};
const logger = { trace: quiet, debug: quiet, info: quiet, warn: quiet, error: quiet };

/** Standalone, single-owner channel. Use final delivery with a stable API UUID.
 * This channel never edits a sent message or requests a live feed. */
export class FeishuChannel implements Channel {
  readonly capabilities = {
    buttons: false,
    replies: false,
    editable: false,
    tables: true,
    maxTextBytes,
  };
  readonly installation: string;
  private client?: Client;
  private socket?: WSClient;
  private stopped = false;
  constructor(private readonly options: FeishuOptions) {
    const { appId, appSecret, tenantKey, openId } = options;
    if (!appId.trim() || !appSecret.trim() || !tenantKey.trim() || !openId.trim())
      throw new Error("Missing Feishu credentials or owner.");
    this.installation = botInstallation("feishu", appId, tenantKey, openId);
  }

  allows(to: Address) {
    return (
      !this.stopped &&
      to.tenant === this.options.tenantKey &&
      to.sender === this.options.openId &&
      to.conversation === "direct"
    );
  }

  renderReply(content: ReplyContent) {
    const body = content.blocks.map((b) => b.plain).join("\n\n");
    return splitText(body, maxTextBytes).map((text) => ({ text }));
  }

  renderCard(content: ReplyContent) {
    if (tableCard(content.blocks)) return { text: content.source };
  }

  async start(accept: Accept) {
    if (this.socket || this.stopped) throw new Error("Feishu gateway already started or stopped.");
    const { Client, WSClient, EventDispatcher, Domain } = await import("@larksuiteoapi/node-sdk");
    const { appId, appSecret, warn } = this.options;
    const settings = { appId, appSecret, domain: Domain.Feishu, logger };
    this.client = new Client(settings);
    this.socket = new WSClient({
      ...settings,
      handshakeTimeoutMs: 15000,
      onError: () =>
        warn?.("Feishu connection failed. Check the app credentials and event subscription."),
      onReconnecting: () => warn?.("Reconnecting to Feishu."),
    });
    const dispatcher = new EventDispatcher({ logger }).register({
      "im.message.receive_v1": async (event) => {
        if (this.stopped) return;
        const message = directMessage(this.options, event);
        if (message) accept(message);
      },
    });
    try {
      await this.socket.start({ eventDispatcher: dispatcher });
    } catch {
      this.stop();
      throw new Error(
        "Cannot start Feishu. Check the app credentials and long connection settings.",
      );
    }
  }

  stop() {
    this.stopped = true;
    this.socket?.close({ force: true });
  }

  async send(to: Address, message: Delivery, current?: () => boolean) {
    if (!this.client || !this.allows(to) || (current && !current()))
      throw new Error("Recipient outside this installation.");
    const card = message.card;
    const body = card && tableCard(card.blocks ?? []);
    if (card && !body) throw new CardRejected("unavailable");
    const msg_type = body ? "interactive" : "text";
    const content = body ?? JSON.stringify({ text: inert(message.text) });
    const uuid = digest(this.installation, message.id, msg_type).slice(0, 32);
    try {
      const result = await this.client.im.v1.message.create({
        params: { receive_id_type: "open_id" },
        data: { receive_id: this.options.openId, msg_type, content, uuid },
      });
      if (card) checkCardCode(result.code);
      if (result.code !== 0 || !result.data?.message_id)
        throw new Error("Missing message confirmation.");
      return { messageId: result.data.message_id };
    } catch (error) {
      if (error instanceof CardRejected) throw error;
      if (card) checkCardCode(cardError.safeParse(error).data?.response.data.code);
      throw new Error("Feishu did not confirm delivery.");
    }
  }
}
