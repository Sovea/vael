import { BRAND } from "@vael/shared";
import { z } from "zod";
import { CardRejected, type ReplyCard } from "../channel.js";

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

// The layout is trusted static data. Only a bound string value changes between frames.
export function cardRequest(
  card: ReplyCard,
  id: string,
  robotCode: string,
  staffId: string,
  group?: string,
) {
  const common = { outTrackId: card.trackId, flowStatus: flow[card.phase] };
  const data = JSON.stringify({
    version,
    updateDataModel: { surfaceId, path: "/", value: { body: card.text } },
  });
  if (!card.create) {
    return { ...common, outUpdateId: id, a2uiMessages: [data] };
  }
  // DingTalk caches the conversation preview separately from the fallback text.
  // Neither can depend on the first frame, which may be progress or partial output.
  const summary = group ? `${BRAND.name} · AI reply` : "AI reply";
  const space = { supportForward: false, lastMessageI18n: { EN_US: summary, ZH_CN: summary } };
  const binding = { path: "/body" };
  const root =
    card.format === "markdown"
      ? { id: "root", component: "Markdown", content: binding }
      : { id: "root", component: "Text", text: binding };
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
    a2uiMessages: [
      JSON.stringify({ version, createSurface: { surfaceId, catalogId } }),
      data,
      JSON.stringify({ version, updateComponents: { surfaceId, components: [root] } }),
    ],
    a2uiAnnotations: [{ surfaceId, componentId: "root", type: "artifact" }],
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
