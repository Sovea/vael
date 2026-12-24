import type { BotChat, BotOwner, BotPairingNotice } from "@vael/shared";
import { botInstallation } from "@vael/shared/bot-identity";
import WebSocket from "ws";
import {
  type Accept,
  type Address,
  CardRejected,
  type Delivery,
  GroupDeliveryError,
  type ManagedChannel,
} from "../channel.js";
import { ApiError, DingTalkApi } from "./api.js";
import {
  destination,
  GroupId,
  handleFrame,
  mailbox,
  type ReplySession,
  type StreamOptions,
} from "./protocol.js";
import { messageBytes, renderCard, renderReply } from "./replies.js";

export type { DingTalkOptions } from "./protocol.js";

type BindSession = { recipient: string; session?: ReplySession; requestId?: string };

function recipient({ tenant, sender }: Pick<BotOwner, "tenant" | "sender">, chatId: string) {
  return JSON.stringify([tenant, sender, chatId]);
}

export class DingTalkChannel implements ManagedChannel {
  readonly capabilities: ManagedChannel["capabilities"];
  readonly renderCard = renderCard;
  readonly renderReply = renderReply;
  private readonly api: DingTalkApi;
  private readonly pendingSessions = new Map<string, BindSession>();
  private accept?: Accept;
  private socket?: WebSocket;
  private retry?: NodeJS.Timeout;
  private stopped = false;
  private failures = 0;

  constructor(private options: StreamOptions) {
    const { clientId, clientSecret, cardTemplate, onBind } = options;
    if (
      !clientId.trim() ||
      !clientSecret.trim() ||
      ("corpId" in options ? !options.corpId.trim() || !options.staffId.trim() : !onBind)
    )
      throw new Error("Missing DingTalk credentials or owner.");
    if ("corpId" in options && options.groupIds?.some((id) => !GroupId.safeParse(id).success))
      throw new Error("Use exact DingTalk conversation IDs from @bot /group-id.");
    if (onBind) {
      // Keep capabilities inside this adapter, keyed by the original Stream business
      // message. A second command or redelivery must not replace the first reply URL.
      this.options = {
        ...options,
        onBind: (event, session) => {
          if (
            !this.pendingSessions.has(event.messageId) &&
            !this.allows({ ...event.owner, conversation: event.chat.id })
          ) {
            this.pendingSessions.set(event.messageId, {
              recipient: recipient(event.owner, event.chat.id),
              session,
            });
            if (this.pendingSessions.size > 32) {
              // Prefer evicting unverified candidates over the request under review.
              const oldest = [...this.pendingSessions].find(([, value]) => !value.requestId);
              if (oldest) this.pendingSessions.delete(oldest[0]);
            }
          }
          onBind(event);
        },
      };
    }
    this.capabilities = {
      editable: true,
      tables: true,
      code: true,
      details: true,
      buttons: Boolean(cardTemplate),
      replies: false,
      maxTextBytes: messageBytes,
    };
    this.api = new DingTalkApi(options);
  }

  presentation(to: Address) {
    return {
      decisions:
        !this.options.cardTemplate && destination(this.options, to)?.kind === "direct"
          ? { maxChoices: 6, maxLabelLength: 64 }
          : undefined,
    };
  }

  private reportOnline() {
    if (!this.stopped) this.options.onStatus?.({ type: "status", status: "online" });
  }

  get installation() {
    const options = this.options;
    if (!("corpId" in options)) throw new Error("Pair the bot before opening a gateway.");
    return botInstallation("dingtalk", options.clientId, options.corpId, options.staffId);
  }

  async replyToBind(notice: BotPairingNotice) {
    const { messageId, owner, chatId, requestId, stage } = notice;
    const entry = this.pendingSessions.get(messageId);
    if (this.stopped || !entry || entry.recipient !== recipient(owner, chatId))
      throw new Error("Unknown pairing request.");
    // A fast decision can supersede the first receipt before it starts sending.
    const closed = stage === "expired" || stage === "rejected";
    if (stage === "pending" || closed) entry.requestId ??= requestId;
    if (entry.requestId !== requestId) throw new Error("Pairing request has changed.");
    if (closed) this.pendingSessions.delete(messageId);
    if (!entry.session) throw new Error("Missing pairing session.");
    await this.api.replyToBind(entry.session, notice);
  }

  private takeSession(key: string) {
    let selected: BindSession | undefined;
    for (const [id, entry] of this.pendingSessions) {
      if (entry.recipient !== key) continue;
      this.pendingSessions.delete(id);
      if (!selected?.requestId || entry.requestId) selected = entry;
    }
    return selected?.session;
  }

  /** Apply an authenticated management update without dropping the Stream connection. */
  authorize(owner: BotOwner, chats: BotChat[]) {
    const { tenant, sender } = owner;
    const options = this.options;
    if (
      !options.onBind ||
      !tenant.trim() ||
      !sender.trim() ||
      ("corpId" in options && (options.corpId !== tenant || options.staffId !== sender))
    )
      throw new Error("Cannot change the owner of an existing installation.");
    const groupIds: string[] = [];
    let direct = false;
    for (const chat of chats) {
      if (chat.kind === "direct" && chat.id === "direct") direct = true;
      else if (chat.kind === "group" && chat.id.startsWith("group:"))
        groupIds.push(GroupId.parse(chat.id.slice(6)));
      else throw new Error("Invalid conversation.");
    }
    if ("corpId" in options) {
      for (const id of options.groupIds ?? []) {
        if (!groupIds.includes(id)) this.api.forgetSession(id);
      }
    }
    this.options = { ...options, corpId: tenant, staffId: sender, groupIds, direct };
    if (direct) this.takeSession(recipient(owner, "direct"));
    for (const id of groupIds) {
      const session = this.takeSession(recipient(owner, `group:${id}`));
      if (session) this.api.rememberSession(id, session);
    }
  }

  async start(accept: Accept) {
    const started = Boolean(this.accept);
    this.accept = accept;
    if (!started) await this.connect();
  }

  private reconnect() {
    if (this.stopped) return;
    this.options.onStatus?.({ type: "status", status: "reconnecting" });
    this.options.warn?.("DingTalk Stream disconnected. Requesting a new connection ticket.");
    const delay = Math.min(60000, 1000 * 2 ** this.failures++);
    this.retry = setTimeout(() => void this.connect(), delay);
  }

  private async connect() {
    try {
      const url = await this.api.streamUrl();
      if (this.stopped) return;
      const socket = new WebSocket(url, { handshakeTimeout: 15000, maxPayload: 1024 * 1024 });
      this.socket = socket;
      let alive = true;
      const watchdog = setInterval(() => {
        if (socket.readyState !== WebSocket.OPEN) return;
        if (!alive) return socket.terminate();
        alive = false;
        socket.ping();
      }, 30000);
      socket.on("open", () => {
        this.failures = 0;
        this.reportOnline();
      });
      socket.on("pong", () => {
        alive = true;
      });
      socket.on("message", (raw) => {
        if (this.stopped) return;
        alive = true;
        try {
          const ack = handleFrame(
            this.options,
            raw.toString(),
            (message) => this.accept?.(message),
            (id, session) => this.api.rememberSession(id, session),
          );
          if (ack === "disconnect") socket.close();
          else if (ack) socket.send(ack);
        } catch {
          this.options.warn?.("Stream callback was not acknowledged. Check gateway storage.");
          socket.terminate();
        }
      });
      socket.on("error", () => socket.terminate());
      socket.on("close", () => {
        clearInterval(watchdog);
        this.socket = undefined;
        this.reconnect();
      });
    } catch (error) {
      if (this.stopped) return;
      if (
        this.options.onStatus &&
        error instanceof ApiError &&
        [400, 401, 403].includes(error.status)
      ) {
        this.options.onStatus({
          type: "status",
          status: "error",
          issue: "DingTalk rejected the connection. Check the app credentials and Stream settings.",
        });
        return;
      }
      this.reconnect();
    }
  }

  stop() {
    this.stopped = true;
    this.pendingSessions.clear();
    clearTimeout(this.retry);
    this.socket?.terminate();
  }

  allows(to: Address) {
    return !this.stopped && destination(this.options, to) !== undefined;
  }

  groups() {
    const options = this.options;
    return "corpId" in options ? (options.groupIds ?? []).map((id) => mailbox(options, id)) : [];
  }

  async checkMembership(to: Address) {
    const target = destination(this.options, to);
    if (this.stopped || target?.kind !== "group") throw new Error("Group unavailable.");
    return this.api.checkMembership(target.id, () => this.allows(to));
  }

  forgetGroup(to: Address) {
    const target = destination(this.options, to);
    if (target?.kind === "group") {
      this.api.forgetSession(target.id);
      this.takeSession(recipient(to, to.conversation));
    }
  }

  async send(to: Address, message: Delivery, current?: () => boolean) {
    const target = destination(this.options, to);
    if (this.stopped || !target) throw new Error("Recipient outside this installation.");
    const allowed = () => this.allows(to) && (!current || current());
    if (message.card) {
      if (message.card.decision && target.kind !== "direct") throw new CardRejected("unavailable");
      await this.api.sendCard(
        message.card,
        message.id,
        to.sender,
        target.kind === "group" ? target.id : undefined,
        allowed,
      );
      return {};
    }
    if (target.kind === "group") {
      try {
        await this.api.sendGroup(target.id, message.text, allowed, message.format);
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        if (
          error.status === 429 ||
          error.status === 408 ||
          error.status >= 500 ||
          error.code === "too.many.group" ||
          error.code === "send.too.fast"
        )
          throw new GroupDeliveryError("transient");
        if (error.status === 400 && error.code === "group.disbanded")
          throw new GroupDeliveryError("disbanded");
        if (
          error.status === 401 ||
          error.status === 403 ||
          error.code === "unauthorized" ||
          error.code === "auth.error" ||
          error.code === "invalidParameter.robotCode.auth"
        )
          throw new GroupDeliveryError("permission");
        if (
          error.code === "bot.forbidden.sendMessage" ||
          error.code === "send.forbidden" ||
          error.code === "bot.stopped"
        )
          throw new GroupDeliveryError("restricted");
        throw new GroupDeliveryError("unreachable");
      }
    } else await this.api.sendDirect(to.sender, message, allowed);
    return {};
  }

  download(reference: string) {
    return this.api.download(reference);
  }
}
