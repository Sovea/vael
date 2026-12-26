import { setTimeout as sleep } from "node:timers/promises";
import {
  type BotPairingNotice,
  type BotWorkerConfig,
  type BotWorkerEvent,
  type BotWorkerInput,
  BRAND,
} from "@vael/shared";
import { KeyedAsyncLock } from "@vael/shared/locks";
import { HubError, type Integration, type ManagedChannel } from "./channel.js";
import { DingTalkChannel } from "./dingtalk/channel.js";
import { Gateway } from "./gateway.js";
import { connectHub } from "./integration.js";

type Active = NonNullable<BotWorkerConfig["active"]>;
type Status = Extract<BotWorkerEvent, { type: "status" }>;
const provisional = (stage: BotPairingNotice["stage"]) =>
  stage === "pending" || stage === "reminder";

/** One worker owns one Stream, one grant and one gateway checkpoint. */
export class ManagedBot {
  private readonly controller = new AbortController();
  private channel?: ManagedChannel;
  private config?: BotWorkerConfig;
  private ready?: Promise<void>;
  private gateway?: Gateway;
  private running = false;
  private streamOnline = false;
  private readonly noticeLock = new KeyedAsyncLock();
  private readonly stages = new Map<string, BotPairingNotice["stage"]>();

  constructor(private readonly emit: (event: BotWorkerEvent) => void) {}

  receive(input: Exclude<BotWorkerInput, { type: "register" }>) {
    if (this.controller.signal.aborted) return;
    if (input.type === "pairingNotice") {
      void this.notify(input);
      return;
    }
    if (input.type === "test" || input.type === "checkChat") {
      void this.check(input.type, input.requestId, input.chatId);
      return;
    }
    try {
      this.configure(input.config);
    } catch {
      this.fail("Invalid bot configuration. Check the connection and retry.");
    }
  }

  private async notify(notice: BotPairingNotice) {
    const { requestId, stage, chatId, owner } = notice;
    const previous = this.stages.get(requestId);
    if (previous && (previous === stage || stage === "pending" || !provisional(previous))) return;
    this.stages.set(requestId, stage);
    if (this.stages.size > 64) this.stages.delete(this.stages.keys().next().value ?? "");

    // Receipt traffic must not hold up Stream ACKs, gateway activation or other requests.
    // A terminal notice waits for an in-flight receipt but supersedes any queued reminder.
    let ok = false;
    try {
      ok = await this.noticeLock.withLock(requestId, async () => {
        const latest = this.stages.get(requestId);
        if (!latest || (provisional(stage) && !provisional(latest))) return false;
        if (this.controller.signal.aborted || !this.channel) return false;
        const chat = this.config?.active?.chats.find((item) => item.id === chatId);
        if (stage === "approved") {
          const address = { tenant: owner.tenant, sender: owner.sender, conversation: chatId };
          if (!chat || !this.gateway || !this.streamOnline || !this.channel.allows(address))
            return false;
          const text =
            chat.kind === "group"
              ? `Connected to ${BRAND.name}. Only the requester can ask questions here by @mentioning me.`
              : `Connected to ${BRAND.name}. You can ask me a question now.`;
          await this.gateway.groups.send(address, { id: requestId, text });
        } else {
          // A configure message may have granted the chat before activation finished.
          if (chat) return false;
          await this.channel.replyToBind(notice);
        }
        return true;
      });
    } catch {
      // A receipt can fail independently of the grant. Never forward transport details.
    }
    if (!this.controller.signal.aborted) this.emit({ type: "pairingNotice", requestId, stage, ok });
  }

  private configure(config: BotWorkerConfig) {
    const { channel, clientId, clientSecret, active } = config;
    const previous = this.config;
    if (
      channel !== "dingtalk" ||
      (previous && (clientId !== previous.clientId || clientSecret !== previous.clientSecret))
    )
      throw new Error("Restart the worker to change the application.");
    if (previous?.active) {
      const old = previous.active;
      if (
        !active ||
        old.hubUrl !== active.hubUrl ||
        old.token !== active.token ||
        old.database !== active.database ||
        old.identityOrigin !== active.identityOrigin ||
        old.owner.tenant !== active.owner.tenant ||
        old.owner.sender !== active.owner.sender
      )
        throw new Error("Restart the worker to change the installation.");
      // Apply access changes immediately, even during a test or a gateway cycle.
      previous.active.hubCertificate = active.hubCertificate;
      previous.active.chats = active.chats;
      previous.active.response = active.response;
      if (this.running) {
        this.channel?.authorize(active.owner, active.chats);
        this.gateway?.groups.sync();
      }
      return;
    }
    if (previous && !active) return;
    this.config = config;
    this.channel ??= new DingTalkChannel({
      clientId,
      clientSecret,
      onBind: (event) => this.emit(event),
      onStatus: (event) => this.status(event),
    });
    this.emit({ type: "status", status: "connecting" });
    if (!active) {
      // The channel accepts pairing requests only. There is no Hub credential,
      // task store or command dispatcher until the administrator approves.
      void this.channel.start(() => false);
      return;
    }
    this.ready = this.activate(this.channel, active).catch(() => {
      this.fail(
        "Cannot open the gateway database. Check its permissions, identity and running processes.",
      );
    });
  }

  private async activate(channel: ManagedChannel, active: Active) {
    const signal = this.controller.signal;
    for (let failures = 0; !signal.aborted; failures++) {
      let hub: Integration;
      try {
        hub = await connectHub(
          active.hubUrl,
          active.token,
          active.identityOrigin,
          () => active.hubCertificate,
        );
      } catch (error) {
        if (error instanceof HubError && error.status < 500 && error.status !== 429) {
          this.fail("The Hub rejected the bot credential. Check the integration grant.");
          return;
        }
        if (signal.aborted) return;
        this.emit({
          type: "status",
          status: "reconnecting",
          issue: "Waiting for the Hub to become available.",
        });
        await sleep(Math.min(30_000, 1_000 * 2 ** failures), undefined, { signal }).catch(() => {});
        continue;
      }
      if (signal.aborted) return;
      channel.authorize(active.owner, active.chats);
      const gateway = new Gateway({
        database: active.database,
        response: () => active.response,
        onCardStatus: (status) => {
          if (!signal.aborted) this.emit({ type: "cardStatus", status });
        },
        channel,
        hub,
        onChatHealth: (chatId, health) => {
          if (!signal.aborted) this.emit({ type: "chatHealth", chatId, health });
        },
      });
      this.gateway = gateway;
      this.running = true;
      void gateway.run(signal).catch(() => {
        this.fail("The gateway lost access to the Hub. Verify the integration grant and retry.");
      });
      if (this.streamOnline) this.emit({ type: "status", status: "online" });
      return;
    }
  }

  private status(event: Status) {
    if (this.controller.signal.aborted) return;
    this.streamOnline = event.status === "online";
    if (event.status === "error") return this.fail(event.issue ?? "Stream connection failed.");
    if (this.streamOnline && this.config?.active && !this.running) return;
    this.emit(event);
  }

  private async check(type: "test" | "checkChat", requestId: string, chatId: string) {
    let ok = false;
    try {
      await this.ready;
      const active = this.config?.active;
      if (this.gateway && this.channel && active && this.streamOnline) {
        const { sender, tenant } = active.owner;
        const address = { sender, tenant, conversation: chatId };
        if (!this.channel.allows(address)) throw new Error("Chat unavailable.");
        if (type === "checkChat") {
          ok = await this.gateway.groups.check(address);
        } else {
          await this.gateway.groups.send(address, {
            id: requestId,
            text: `${BRAND.name} is connected. This test did not start a task.`,
          });
          ok = true;
        }
      }
    } catch {
      // No adapter or HTTP response details cross the worker boundary.
    }
    if (!this.controller.signal.aborted) this.emit({ type, requestId, ok });
  }

  private fail(issue: string) {
    if (this.controller.signal.aborted) return;
    this.stop();
    this.emit({ type: "status", status: "error", issue });
  }

  stop() {
    this.controller.abort();
    this.channel?.stop();
  }
}
