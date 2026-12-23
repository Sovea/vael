import { z } from "zod";
import type { Address, Incoming } from "../channel.js";

export const ROBOT_TOPIC = "/v1.0/im/bot/messages/get";
export const CARD_TOPIC = "/v1.0/card/instances/callback";
export interface DingTalkOptions {
  clientId: string;
  clientSecret: string;
  corpId: string;
  staffId: string;
  cardTemplate?: string;
  warn?: (message: string) => void;
}

const key = z.string().min(1);
const Frame = z.object({
  type: key,
  headers: z.object({ messageId: key.optional(), topic: key }),
  data: z.string(),
});
const Robot = z.object({
  msgId: key,
  senderCorpId: key,
  senderStaffId: key,
  chatbotCorpId: key.optional(),
  robotCode: key.optional(),
  conversationType: z.literal("1"),
  msgtype: key,
  originalMsgId: z.unknown().optional(),
  isReplyMsg: z.boolean().optional(),
  text: z
    .object({
      content: z.string(),
      isReplyMsg: z.boolean().optional(),
      repliedMsg: z.unknown().optional(),
    })
    .optional(),
  content: z
    .object({
      fileName: key.optional(),
      downloadCode: key.optional(),
      pictureDownloadCode: key.optional(),
    })
    .optional(),
});
const Callback = z.object({
  corpId: key,
  userId: key,
  userIdType: z.literal(1).optional(),
  outTrackId: z.string().regex(/^choice-[0-9a-f]{16}$/),
  content: key,
});
const Selection = z.object({
  cardPrivateData: z.object({ actionIds: z.tuple([z.enum(["1", "2"])]) }),
});

function decode(source: string): unknown {
  try {
    return JSON.parse(source);
  } catch {
    return null;
  }
}

// One bot-to-employee DM per enterprise. Card callbacks don't include a conversation ID.
export function mailbox(options: DingTalkOptions): Address {
  return { tenant: options.corpId, sender: options.staffId, conversation: "direct" };
}

function incoming(options: DingTalkOptions, topic: string, data: unknown): Incoming | undefined {
  const address = mailbox(options);
  if (topic === CARD_TOPIC && options.cardTemplate) {
    const result = Callback.safeParse(data);
    if (!result.success) return;
    const card = result.data;
    if (card.corpId !== options.corpId || card.userId !== options.staffId) return;
    const selection = Selection.safeParse(decode(card.content));
    if (!selection.success) return;
    const choice = Number(selection.data.cardPrivateData.actionIds[0]);
    return {
      address,
      messageId: `card:${card.outTrackId}`,
      text: "",
      action: { code: card.outTrackId.slice(7), choice },
    };
  }
  if (topic !== ROBOT_TOPIC) return;
  const result = Robot.safeParse(data);
  if (!result.success) return;
  const m = result.data;
  if (
    m.senderCorpId !== options.corpId ||
    m.senderStaffId !== options.staffId ||
    (m.chatbotCorpId && m.chatbotCorpId !== options.corpId) ||
    (m.robotCode && m.robotCode !== options.clientId)
  )
    return;
  const base = { address, messageId: `message:${m.msgId}` };
  if (m.originalMsgId || m.text?.isReplyMsg || m.text?.repliedMsg || m.isReplyMsg) {
    // An OpenAPI processQueryKey cannot establish a reply relationship.
    return { ...base, text: "", replyTo: "unresolved" };
  }
  if (m.msgtype === "text" && m.text) return { ...base, text: m.text.content };
  if (m.msgtype === "picture" || m.msgtype === "file") {
    const reference = m.content?.downloadCode ?? m.content?.pictureDownloadCode;
    if (reference) {
      const name = m.content?.fileName
        ?.split(/[\\/]/)
        .pop()
        ?.replace(/\p{Cc}/gu, "")
        .slice(0, 180);
      return {
        ...base,
        text: "",
        media: { reference, name: name || (m.msgtype === "picture" ? "image.jpg" : "attachment") },
      };
    }
  }
  return { ...base, text: "/help" };
}

// ACK the transport message ID only after the synchronous inbox commit. The
// business ID above remains stable even if Stream assigns another delivery ID.
export function handleFrame(
  options: DingTalkOptions,
  raw: string,
  accept: (message: Incoming) => void,
) {
  const result = Frame.safeParse(decode(raw));
  if (!result.success) return;
  const {
    type,
    headers: { topic, messageId },
    data,
  } = result.data;
  if (type === "SYSTEM" && topic === "disconnect") return "disconnect";
  if (!messageId) return;
  const ping = type === "SYSTEM" && topic === "ping";
  if (type === "CALLBACK") {
    const message = incoming(options, topic, decode(data));
    if (message) accept(message);
  } else if (!ping) return;
  return JSON.stringify({
    code: 200,
    message: "OK",
    headers: { contentType: "application/json", messageId },
    data: ping ? data : JSON.stringify({ response: null }),
  });
}
