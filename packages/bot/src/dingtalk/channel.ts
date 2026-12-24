import type { BotChat, BotOwner } from "@vael/shared";
import { botInstallation } from "@vael/shared/bot-identity";
import WebSocket from "ws";
import type { Address, Delivery, Incoming, ManagedChannel } from "../channel.js";
import { ApiError, DingTalkApi } from "./api.js";
import {
  destination,
  GroupId,
  type GroupSession,
  handleFrame,
  type StreamOptions,
} from "./protocol.js";

export type { DingTalkOptions } from "./protocol.js";

export class DingTalkChannel implements ManagedChannel {
  readonly capabilities: { buttons: boolean; replies: false; maxTextBytes: number };
  private readonly api: DingTalkApi;
  private readonly pendingSessions = new Map<string, GroupSession>();
  private accept?: (message: Incoming) => void;
  private socket?: WebSocket;
  private retry?: NodeJS.Timeout;
  private stopped = false;
  private failures = 0;
  private groupIssue?: string;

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
      // Keep the session capability in this adapter. A candidate cannot replace the
      // session of another account, even if they saw the code in the same group.
      this.options = {
        ...options,
        onBind: (event, session) => {
          if (session) {
            const key = JSON.stringify([event.owner.tenant, event.owner.sender, event.chat.id]);
            this.pendingSessions.set(key, session);
            if (this.pendingSessions.size > 32) {
              const oldest = this.pendingSessions.keys().next().value;
              if (oldest) this.pendingSessions.delete(oldest);
            }
          }
          onBind(event);
        },
      };
    }
    this.capabilities = { buttons: Boolean(cardTemplate), replies: false, maxTextBytes: 3500 };
    this.api = new DingTalkApi({
      ...options,
      onGroupDelivery: (issue) => {
        if (this.groupIssue === issue) return;
        this.groupIssue = issue;
        if (this.socket?.readyState === WebSocket.OPEN) this.reportOnline();
      },
    });
  }

  private reportOnline() {
    if (!this.stopped)
      this.options.onStatus?.({ type: "status", status: "online", issue: this.groupIssue });
  }

  get installation() {
    const options = this.options;
    if (!("corpId" in options)) throw new Error("Pair the bot before opening a gateway.");
    return botInstallation("dingtalk", options.clientId, options.corpId, options.staffId);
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
    this.options = { ...options, corpId: tenant, staffId: sender, groupIds, direct };
    for (const id of groupIds) {
      const key = JSON.stringify([tenant, sender, `group:${id}`]);
      const session = this.pendingSessions.get(key);
      if (session) this.api.rememberSession(id, session);
      this.pendingSessions.delete(key);
    }
  }

  async start(accept: (message: Incoming) => void) {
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
    clearTimeout(this.retry);
    this.socket?.terminate();
  }

  allows(to: Address) {
    return !this.stopped && destination(this.options, to) !== undefined;
  }

  async send(to: Address, message: Delivery) {
    const target = destination(this.options, to);
    if (this.stopped || !target) throw new Error("Recipient outside this installation.");
    const allowed = () => this.allows(to);
    if (target.kind === "group") await this.api.sendGroup(target.id, message.text, allowed);
    else await this.api.sendDirect(to.sender, message, allowed);
    return {};
  }

  download(reference: string) {
    return this.api.download(reference);
  }
}
