import { type BotPairingNotice, BRAND } from "@vael/shared";
import { z } from "zod";
import {
  CardRejected,
  type Delivery,
  MediaUnavailable,
  type Membership,
  type ReplyCard,
} from "../channel.js";
import { cardRequest, checkCard } from "./cards.js";
import { CARD_TOPIC, type DingTalkApp, type ReplySession, ROBOT_TOPIC } from "./protocol.js";
import { title } from "./replies.js";

const base = "https://api.dingtalk.com/v1.0";
const maxFileBytes = 25 * 1024 * 1024;

// Never attach a vendor response, unrecognized code or message to an error.
const errorCode = z.enum([
  "param.cardNotExist",
  "param.idempotencyConflict",
  "system.featureDisabled",
  "Forbidden.AccessDenied.AccessTokenPermissionDenied",
  "unauthorized",
  "auth.error",
  "invalidParameter.robotCode.auth",
  "group.disbanded",
  "bot.forbidden.sendMessage",
  "send.forbidden",
  "bot.stopped",
  "too.many.group",
  "send.too.fast",
  "resource.not.found",
  "resource.unavailable",
  "invalidParameter.robotCode.notExsit",
  "session.notExisted",
  "session.expired",
  "invalid.openConversationId",
]);

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code?: z.infer<typeof errorCode>,
  ) {
    super(`DingTalk request failed (HTTP ${status})`);
  }
}

async function post(path: string, body: unknown, token?: string, method = "POST") {
  const response = await fetch(base + path, {
    method,
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    headers: {
      "Content-Type": "application/json",
      ...(token ? { "x-acs-dingtalk-access-token": token } : {}),
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const failure = z
      .object({ code: errorCode })
      .safeParse(await response.json().catch(() => null));
    throw new ApiError(response.status, failure.data?.code);
  }
  return response.json();
}

function replyPayload(robotCode: string, content: string, format?: Delivery["format"]) {
  if (format === "markdown")
    return {
      robotCode,
      msgKey: "sampleMarkdown",
      msgParam: JSON.stringify({ title: title(content), text: content }),
    };
  return { robotCode, msgKey: "sampleText", msgParam: JSON.stringify({ content }) };
}

function sessionUrl(session: ReplySession) {
  if (session.sessionWebhookExpiredTime <= Date.now()) return;
  const url = URL.parse(session.sessionWebhook);
  if (
    url?.origin !== "https://oapi.dingtalk.com" ||
    url.username ||
    url.password ||
    url.hash ||
    url.pathname !== "/robot/sendBySession" ||
    url.searchParams.size !== 1 ||
    !url.searchParams.get("session")
  )
    return;
  return url;
}

// The session URL is itself a credential. Never attach the app token or follow redirects.
async function postSession(url: URL, text: string, format?: Delivery["format"], timeout = 15_000) {
  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(timeout),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(
      format === "markdown"
        ? { msgtype: "markdown", markdown: { title: title(text), text } }
        : { msgtype: "text", text: { content: text } },
    ),
  });
  if (response.ok) {
    const { errcode } = z.object({ errcode: z.number() }).parse(await response.json());
    if (errcode === 0) return true;
    // An invalid session can expire before the advertised deadline.
    if (errcode !== 300001) throw new Error("DingTalk rejected the session reply.");
  } else {
    await response.body?.cancel();
    if (![401, 403, 404, 410].includes(response.status)) throw new ApiError(response.status);
  }
  return false;
}

function bindText({ stage, expiresAt, additional, chatId }: BotPairingNotice) {
  if (stage === "pending" || stage === "reminder") {
    const left = Math.ceil((expiresAt - Date.now()) / 1000);
    if (left <= 0) throw new Error("Pairing request expired.");
    const time = [left >= 60 && `${Math.floor(left / 60)} min`, left % 60 && `${left % 60} sec`]
      .filter(Boolean)
      .join(" ");
    const status =
      stage === "pending" ? "Connection request received." : "Your request is still pending.";
    return `${status} An admin has ${time} to approve it.`;
  }
  if (stage === "rejected" || stage === "expired") {
    const status = stage === "expired" ? "expired" : "was declined";
    const retry = additional
      ? `To try again, ${chatId === "direct" ? "send" : "@mention me with"} /bind.`
      : "Ask your admin for a new pairing code to try again.";
    return `Your connection request ${status}. ${retry}`;
  }
  // The connected message always goes through the authorized gateway.
  throw new Error("Invalid pairing notice.");
}

export class DingTalkApi {
  private token?: { value: string; expires: number };
  private readonly sessions = new Map<string, { url: URL; expires: number }>();
  constructor(private readonly options: DingTalkApp) {}

  async streamUrl() {
    const { clientId, clientSecret } = this.options;
    // Managed connections can acquire a direct chat after this socket opens.
    const topics = [ROBOT_TOPIC, CARD_TOPIC];
    const { endpoint, ticket } = z
      .object({ endpoint: z.string().url(), ticket: z.string().min(1) })
      .parse(
        await post("/gateway/connections/open", {
          clientId,
          clientSecret,
          ua: `${BRAND.cli}-bot/1`,
          subscriptions: topics.map((topic) => ({ type: "CALLBACK", topic })),
        }),
      );
    const url = new URL(endpoint);
    if (
      url.protocol !== "wss:" ||
      !url.hostname.endsWith(".dingtalk.com") ||
      url.username ||
      url.password
    )
      throw new Error("Invalid Stream endpoint.");
    url.searchParams.set("ticket", ticket);
    return url;
  }

  private async authorized(path: string, body: unknown, allowed?: () => boolean, method = "POST") {
    if (!this.token || this.token.expires <= Date.now()) {
      const { accessToken, expireIn } = z
        .object({ accessToken: z.string().min(1), expireIn: z.number().positive() })
        .parse(
          await post("/oauth2/accessToken", {
            appKey: this.options.clientId,
            appSecret: this.options.clientSecret,
          }),
        );
      this.token = { value: accessToken, expires: Date.now() + Math.max(0, expireIn - 90) * 1000 };
    }
    // A chat can be paused while credentials or an earlier delivery are in flight.
    if (allowed && !allowed()) throw new Error("Chat access changed.");
    try {
      return await post(path, body, this.token.value, method);
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) this.token = undefined;
      throw error;
    }
  }

  async checkMembership(groupId: string, allowed: () => boolean): Promise<Membership> {
    try {
      const body = await this.authorized(
        "/robot/groups/robots/query",
        { openConversationId: groupId },
        allowed,
      );
      // Only a complete, valid list can establish absence. Never match by display name.
      const list = z
        .object({
          chatbotInstanceVOList: z.array(z.object({ robotCode: z.string().min(1).regex(/^\S+$/) })),
          hasMore: z.literal(false).optional(),
          nextToken: z.literal("").nullish(),
          code: z.never().optional(),
          success: z.literal(true).optional(),
        })
        .safeParse(body);
      if (!list.success) return "unavailable";
      return list.data.chatbotInstanceVOList.some((bot) => bot.robotCode === this.options.clientId)
        ? "present"
        : "absent";
    } catch (error) {
      if (
        error instanceof ApiError &&
        (error.status === 403 || error.code === "unauthorized" || error.code === "auth.error")
      )
        return "permission";
      return "unavailable";
    }
  }

  forgetSession(groupId: string) {
    this.sessions.delete(groupId);
  }

  rememberSession(groupId: string, session: ReplySession) {
    const expires = session.sessionWebhookExpiredTime;
    const url = sessionUrl(session);
    if (url && expires >= (this.sessions.get(groupId)?.expires ?? 0))
      this.sessions.set(groupId, { url, expires });
  }

  async replyToBind(session: ReplySession, notice: BotPairingNotice) {
    const url = sessionUrl(session);
    // A failed receipt can never fall back to a proactive send or another chat.
    if (!url || !(await postSession(url, bindText(notice), undefined, 5_000)))
      throw new Error("Pairing reply unavailable.");
  }

  async sendCard(
    card: ReplyCard,
    id: string,
    staffId: string,
    group: string | undefined,
    allowed: () => boolean,
  ) {
    const body = cardRequest(card, id, this.options.clientId, staffId, group);
    try {
      const result = await this.authorized(
        card.create ? "/card/ai/instances/createAndDeliver" : "/card/ai/instances/update",
        body,
        allowed,
        card.create ? "POST" : "PUT",
      );
      checkCard(result, card, id);
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.code === "param.cardNotExist") throw new CardRejected("missing");
        if (
          error.status === 403 ||
          error.code === "Forbidden.AccessDenied.AccessTokenPermissionDenied"
        )
          throw new CardRejected("permission");
        if (
          error.code === "system.featureDisabled" ||
          error.status === 404 ||
          (error.status === 400 && error.code !== "param.idempotencyConflict")
        )
          throw new CardRejected("unavailable");
      }
      throw error;
    }
  }

  async sendGroup(
    groupId: string,
    text: string,
    allowed?: () => boolean,
    format?: Delivery["format"],
  ) {
    const session = this.sessions.get(groupId);
    if (session && session.expires > Date.now() && (await postSession(session.url, text, format)))
      return;
    // A newer mention may have arrived while the previous session was in flight.
    if (this.sessions.get(groupId) === session) this.sessions.delete(groupId);
    try {
      const result = await this.authorized(
        "/robot/groupMessages/send",
        {
          openConversationId: groupId,
          ...replyPayload(this.options.clientId, text, format),
        },
        allowed,
      );
      z.object({ processQueryKey: z.string().min(1) }).parse(result);
    } catch (error) {
      if (error instanceof ApiError && error.status === 403) {
        const issue =
          "DingTalk denied proactive group delivery. Check qyapi_robot_sendmsg or mention the robot again in the same group to refresh its session.";
        this.options.warn?.(issue);
      }
      throw error;
    }
  }

  async sendDirect(staffId: string, message: Delivery, allowed: () => boolean) {
    const { clientId: robotCode, cardTemplate, warn } = this.options;
    const { action, text } = message;
    if (cardTemplate && action?.labels.length === 2) {
      try {
        const response = await this.authorized(
          "/card/instances/createAndDeliver",
          {
            userIdType: 1,
            cardTemplateId: cardTemplate,
            outTrackId: `choice-${action.code}`,
            callbackType: "STREAM",
            openSpaceId: `dtv1.card//IM_ROBOT.${staffId}`,
            imRobotOpenSpaceModel: { supportForward: false },
            imRobotOpenDeliverModel: { spaceType: "IM_ROBOT", robotCode },
            cardData: { cardParamMap: { text, first: action.labels[0], second: action.labels[1] } },
          },
          allowed,
        );
        const card = z
          .object({
            success: z.boolean(),
            result: z
              .object({ deliverResults: z.array(z.object({ success: z.boolean() })).optional() })
              .optional(),
          })
          .parse(response);
        if (card.success && !card.result?.deliverResults?.some((r) => !r.success)) return;
      } catch {
        // The text fallback carries the same expiring code as the buttons.
      }
      warn?.("Interactive card unavailable. Sending numbered choices as text.");
    }
    const result = z
      .object({
        processQueryKey: z.string().min(1),
        invalidStaffIdList: z.array(z.string()).nullish(),
        flowControlledStaffIdList: z.array(z.string()).nullish(),
      })
      .parse(
        await this.authorized(
          "/robot/oToMessages/batchSend",
          {
            userIds: [staffId],
            ...replyPayload(robotCode, text, message.format),
          },
          allowed,
        ),
      );
    if (result.invalidStaffIdList?.length || result.flowControlledStaffIdList?.length)
      throw new Error("DingTalk rejected the recipient.");
  }

  async download(reference: string) {
    let value: unknown;
    try {
      value = await this.authorized("/robot/messageFiles/download", {
        robotCode: this.options.clientId,
        downloadCode: reference,
      });
    } catch (error) {
      if (error instanceof ApiError && [400, 403, 404, 410].includes(error.status))
        throw new MediaUnavailable();
      throw error;
    }
    const source = z.object({ downloadUrl: z.string().url() }).safeParse(value);
    if (!source.success) throw new MediaUnavailable();
    const url = new URL(source.data.downloadUrl);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.port ||
      ![".dingtalk.com", ".aliyuncs.com", ".alicdn.com"].some((s) => url.hostname.endsWith(s))
    ) {
      throw new MediaUnavailable();
    }
    // Fetch signed media separately. Do not forward the application token.
    const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(30000) });
    if (!res.ok || !res.body || Number(res.headers.get("content-length")) > maxFileBytes) {
      await res.body?.cancel();
      if (res.status >= 500 || res.status === 429) throw new ApiError(res.status);
      throw new MediaUnavailable();
    }
    const chunks: ArrayBuffer[] = [];
    let size = 0;
    for await (const chunk of res.body) {
      size += chunk.byteLength;
      if (size > maxFileBytes) throw new MediaUnavailable();
      chunks.push(chunk.slice().buffer);
    }
    if (size === 0) throw new MediaUnavailable();
    return new Blob(chunks, {
      type: res.headers.get("content-type") ?? "application/octet-stream",
    });
  }
}
