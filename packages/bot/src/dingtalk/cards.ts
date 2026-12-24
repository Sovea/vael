import { BRAND } from "@vael/shared";
import { z } from "zod";
import { CardRejected, type ReplyCard } from "../channel.js";

import { cardLayout } from "./layout.js";

const flow = {
  working: "PROCESSING",
  tools: "EXECUTING",
  writing: "INPUTTING",
  waiting: "CONFIRMING",
  completed: "FINISH",
  failed: "ERROR",
  cancelled: "ABORTED",
} as const;
const surfaceId = "reply";
const version = "v1.0";
const catalogId = "https://dingtalk.com/card/a2ui/catalogs/public/catalog.json";

function cardMessages(card: ReplyCard, compact = false): string[] {
  const { value, components } = cardLayout(card, compact);
  const terminal = ["completed", "cancelled", "failed"].includes(card.phase);
  const messages: string[] = [];
  if (card.create)
    messages.push(JSON.stringify({ version, createSurface: { surfaceId, catalogId } }));
  // On an ambiguous first decision post, never reset the user's selection.
  if (card.decision && !card.create && !("closed" in card.decision)) {
    messages.push(
      JSON.stringify({ version, updateDataModel: { surfaceId, path: "/body", value: value.body } }),
    );
  } else {
    messages.push(JSON.stringify({ version, updateDataModel: { surfaceId, path: "/", value } }));
  }
  if (card.create || (terminal && !card.decision))
    messages.push(JSON.stringify({ version, updateComponents: { surfaceId, components } }));
  if (messages.reduce((n, m) => n + Buffer.byteLength(m), 0) <= 256 * 1024) return messages;
  if (!compact && terminal) return cardMessages(card, true);
  throw new CardRejected("unavailable");
}

export function cardRequest(
  card: ReplyCard,
  id: string,
  robotCode: string,
  staffId: string,
  group?: string,
) {
  const common = { outTrackId: card.trackId, flowStatus: flow[card.phase] };
  const a2uiMessages = cardMessages(card);
  if (!card.create) return { ...common, outUpdateId: id, a2uiMessages };
  // DingTalk caches the conversation preview separately from the fallback text.
  // Neither can depend on the first frame, which may be progress or partial output.
  const summary = group ? `${BRAND.name} · AI reply` : "AI reply";
  const space = { supportForward: false, lastMessageI18n: { EN_US: summary, ZH_CN: summary } };
  return {
    ...common,
    protocolVersion: "1.0",
    userIdType: 1,
    summary,
    ...(group
      ? {
          openSpaceId: `dtv1.card//im_group.${group}`,
          imGroupOpenSpaceModel: space,
          imGroupOpenDeliverModel: { robotCode },
        }
      : {
          openSpaceId: `dtv1.card//im_robot.${staffId}`,
          imRobotOpenSpaceModel: space,
          imRobotOpenDeliverModel: { robotCode },
        }),
    ...(card.decision && { callbackType: "STREAM" }),
    a2uiMessages,
    a2uiAnnotations: [{ surfaceId, componentId: "body", type: "artifact" }],
  };
}

const receipt = z.object({
  success: z.boolean(),
  result: z
    .object({
      outTrackId: z.string(),
      outUpdateId: z.string().optional(),
      deliverResults: z.array(z.object({ success: z.boolean() })).optional(),
    })
    .optional(),
});

export function checkCard(response: unknown, card: ReplyCard, id: string) {
  const { success, result } = receipt.parse(response);
  if (!success) throw new CardRejected("unavailable");
  if (
    result?.outTrackId !== card.trackId ||
    (card.create ? result.deliverResults?.length !== 1 : result.outUpdateId !== id)
  )
    throw new Error("Missing card confirmation.");
  if (card.create && !result.deliverResults?.[0]?.success) throw new CardRejected("unavailable");
}
