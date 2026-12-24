import type { BotWorkerEvent } from "@vael/shared";
import { z } from "zod";
import type { Address, Incoming } from "../channel.js";

export const ROBOT_TOPIC = "/v1.0/im/bot/messages/get";
export const CARD_TOPIC = "/v1.0/card/instances/callback";
export type BindEvent = Extract<BotWorkerEvent, { type: "bind" }>;
type BindHandler = (event: BindEvent, session?: ReplySession) => void;
export interface DingTalkApp {
  clientId: string;
  clientSecret: string;
  cardTemplate?: string;
  warn?: (message: string) => void;
  onBind?: BindHandler;
  onStatus?: (event: Extract<BotWorkerEvent, { type: "status" }>) => void;
}
export interface DingTalkOptions extends DingTalkApp {
  corpId: string;
  staffId: string;
  groupIds?: readonly string[];
  direct?: boolean;
}
export type StreamOptions = DingTalkOptions | (DingTalkApp & { onBind: BindHandler });

const key = z.string().min(1);
// Never normalize an identity from a message into a different employee's identifier.
const identifier = key.max(512).regex(/^[^\s\p{Cc}\p{Cf}]+$/u);
const Frame = z.object({
  type: key,
  headers: z.object({ messageId: key.optional(), topic: key }),
  data: z.string(),
});
const Robot = z.object({
  msgId: identifier,
  createAt: z.coerce.number().int().positive().catch(0),
  senderCorpId: identifier,
  senderStaffId: identifier,
  senderNick: z.string().nullish(),
  conversationTitle: z.string().nullish(),
  chatbotCorpId: key.optional(),
  robotCode: key.optional(),
  conversationType: z.enum(["1", "2"]),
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
// Conversation IDs are opaque. In particular, keep any trailing base64 padding.
export const GroupId = z
  .string()
  .max(512)
  .regex(/^[A-Za-z0-9_.+/=-]+$/);
const Group = z.object({
  conversationId: GroupId,
  isInAtList: z.boolean().optional(),
  chatbotUserId: key.optional(),
  atUsers: z.array(z.object({ dingtalkId: z.string().optional() })).nullish(),
});
const Session = z.object({
  sessionWebhook: z.string().max(4096),
  sessionWebhookExpiredTime: z.number().int().positive(),
});
export type ReplySession = z.infer<typeof Session>;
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
const DecisionCallback = Callback.extend({
  outTrackId: z.string().regex(/^decision-[0-9a-f]{16}$/),
  openSpaceId: key.optional(),
});
const DecisionEvent = z.object({
  name: z.literal("confirm_decision"),
  context: z.object({
    code: z.string().regex(/^[0-9a-f]{16}$/),
    choice: z.tuple([z.string().regex(/^[1-6]$/)]),
  }),
});
const DecisionAction = z.union([
  z
    .object({ actionData: z.object({ a2uiAction: DecisionEvent }) })
    .transform((v) => v.actionData.a2uiAction),
  z.object({ a2uiAction: DecisionEvent }).transform((v) => v.a2uiAction),
  z.object({ action: DecisionEvent }).transform((v) => v.action),
]);

function decode(source: string): unknown {
  try {
    return JSON.parse(source);
  } catch {
    return null;
  }
}

export function mailbox(options: DingTalkOptions, groupId?: string): Address {
  return {
    tenant: options.corpId,
    sender: options.staffId,
    conversation: groupId === undefined ? "direct" : `group:${groupId}`,
  };
}

export function destination(options: StreamOptions, to: Address) {
  if (!("corpId" in options)) return;
  if (to.tenant !== options.corpId || to.sender !== options.staffId) return;
  if (to.conversation === "direct" && options.direct !== false) return { kind: "direct" } as const;
  const id = options.groupIds?.find((id) => to.conversation === `group:${id}`);
  if (id) return { kind: "group", id } as const;
}

function displayName(label: string | null | undefined, fallback: string) {
  return (
    label
      ?.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "")
      .trim()
      .slice(0, 120) || fallback
  );
}

function incoming(options: StreamOptions, topic: string, data: unknown): Incoming | undefined {
  const enrolled = "corpId" in options;
  // Cards are issued only in direct conversations. Callbacks lack a reliable group ID.
  if (topic === CARD_TOPIC && enrolled && options.direct !== false) {
    const parsed = DecisionCallback.safeParse(data);
    if (parsed.success) {
      const card = parsed.data;
      if (
        card.corpId !== options.corpId ||
        card.userId !== options.staffId ||
        (card.openSpaceId && card.openSpaceId !== `dtv1.card//im_robot.${options.staffId}`)
      )
        return;
      const event = DecisionAction.safeParse(decode(card.content));
      if (!event.success) return;
      const { code, choice } = event.data.context;
      if (card.outTrackId !== `decision-${code}`) return;
      return {
        address: mailbox(options),
        messageId: `card:${card.outTrackId}`,
        text: "",
        action: { code, choice: Number(choice[0]), decisionOnly: true },
      };
    }
  }
  if (topic === CARD_TOPIC && enrolled && options.direct !== false && options.cardTemplate) {
    const result = Callback.safeParse(data);
    if (!result.success) return;
    const card = result.data;
    if (card.corpId !== options.corpId || card.userId !== options.staffId) return;
    const selection = Selection.safeParse(decode(card.content));
    if (!selection.success) return;
    const choice = Number(selection.data.cardPrivateData.actionIds[0]);
    return {
      address: mailbox(options),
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
    (enrolled && (m.senderCorpId !== options.corpId || m.senderStaffId !== options.staffId)) ||
    (m.chatbotCorpId && m.chatbotCorpId !== m.senderCorpId) ||
    (m.robotCode && m.robotCode !== options.clientId)
  )
    return;
  let groupId: string | undefined;
  if (m.conversationType === "2") {
    const parsed = Group.safeParse(data);
    if (!parsed.success) return;
    const { conversationId, isInAtList, chatbotUserId, atUsers } = parsed.data;
    const mentioned =
      isInAtList ?? (chatbotUserId && atUsers?.some((u) => u.dingtalkId === chatbotUserId));
    if (!mentioned) return;
    // Let the owner discover a group locally without sending anything to an unapproved chat.
    if (
      enrolled &&
      !options.onBind &&
      m.msgtype === "text" &&
      m.text?.content.trim() === "/group-id"
    ) {
      options.warn?.(`DingTalk group ID: ${conversationId}`);
      return;
    }
    groupId = conversationId;
  }
  const quoted = m.originalMsgId || m.text?.isReplyMsg || m.text?.repliedMsg || m.isReplyMsg;
  const text = m.msgtype === "text" ? m.text?.content.trim() : undefined;
  if (options.onBind && text && /^\/bind\b/.test(text)) {
    const match = enrolled ? /^\/bind$/.exec(text) : /^\/bind[ \t]+(\d{6})$/.exec(text);
    if (!match || quoted) return;
    const name = displayName(m.senderNick, m.senderStaffId);
    const session = Session.safeParse(data);
    options.onBind(
      {
        type: "bind",
        messageId: m.msgId,
        ...(match[1] ? { code: match[1] } : {}),
        owner: { tenant: m.senderCorpId, sender: m.senderStaffId, name },
        chat: groupId
          ? {
              kind: "group",
              id: `group:${groupId}`,
              name: displayName(m.conversationTitle, groupId),
            }
          : { kind: "direct", id: "direct", name },
      },
      session.success ? session.data : undefined,
    );
    return;
  }
  if (!enrolled) return;
  const base = {
    address: mailbox(options, groupId),
    messageId: `message:${m.msgId}`,
    ...(groupId && m.createAt ? { sentAt: m.createAt } : {}),
  };
  if (!destination(options, base.address)) return;
  if (quoted) {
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
  options: StreamOptions,
  raw: string,
  accept: (message: Incoming) => unknown,
  remember?: (groupId: string, session: ReplySession) => void,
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
    const payload = decode(data);
    const message = incoming(options, topic, payload);
    if (message) {
      const fresh = accept(message) !== false;
      // Keep the temporary capability completely outside Incoming and the durable gateway.
      const to = destination(options, message.address);
      if (fresh && remember && to?.kind === "group") {
        const session = Session.safeParse(payload);
        if (session.success) remember(to.id, session.data);
      }
    }
  } else if (!ping) return;
  return JSON.stringify({
    code: 200,
    message: "OK",
    headers: { contentType: "application/json", messageId },
    data: ping ? data : JSON.stringify({ response: null }),
  });
}
