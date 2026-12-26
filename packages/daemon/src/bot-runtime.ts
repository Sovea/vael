import { randomUUID } from "node:crypto";
import {
  type BotChatHealth,
  type BotConnection,
  type BotPairingDelivery,
  type BotPairingNotice,
  type BotWorkerConfig,
  type BotWorkerEvent,
  VaelError,
} from "@vael/shared";
import { type BotProcess, launchBot } from "./bot-process.js";

export type BindEvent = Extract<BotWorkerEvent, { type: "bind" }>;
type ChatRequest = "test" | "checkChat";

/** One live Stream per connection. Durable policy and eligibility live in BotService. */
export class BotRuntime {
  status: BotConnection["status"] = "connecting";
  issue?: string;
  cardStatus?: BotConnection["cardStatus"];
  pairingDelivery?: BotPairingDelivery;
  private onReady?: BotPairingNotice;
  private deliveryDeadline?: NodeJS.Timeout;
  private process?: BotProcess;
  private failures = 0;
  private restart?: NodeJS.Timeout;
  private pending?: {
    type: ChatRequest;
    requestId: string;
    chatId: string;
    finish: (ok: boolean) => void;
  };
  constructor(
    private readonly configure: () => BotWorkerConfig,
    private readonly bind: (ev: BindEvent) => void,
    private readonly chatHealth: (chatId: string, health: BotChatHealth) => void,
  ) {}

  syncIfRunning() {
    if (this.process) this.sync();
  }

  sync(activating = false) {
    try {
      const config = this.configure();
      // Pairing-only Stream readiness is not gateway readiness. Additional chats on
      // a running gateway are instead authorized synchronously by configure.
      if (activating) this.status = "connecting";
      if (
        this.pairingDelivery?.stage === "approved" &&
        !config.active?.chats.some((chat) => chat.id === this.pairingDelivery?.chatId)
      )
        this.clearDelivery();
      const pending = this.pending;
      if (pending && !config.active?.chats.some((chat) => chat.id === pending.chatId))
        pending.finish(false);
      if (!this.process) {
        clearTimeout(this.restart);
        this.status = "connecting";
        this.issue = undefined;
        const child = launchBot(
          (message) => {
            if (this.process !== child) return;
            if (message.type === "bind") {
              if (this.status === "online") this.bind(message);
            } else if (message.type === "cardStatus") {
              this.cardStatus = message.status;
            } else if (message.type === "pairingNotice") {
              const current = this.pairingDelivery;
              if (
                current?.status === "sending" &&
                current.requestId === message.requestId &&
                current.stage === message.stage
              )
                this.settleDelivery(message.ok);
            } else if (message.type === "chatHealth") {
              // The worker can replay persisted health before its stream is online.
              this.chatHealth(message.chatId, message.health);
            } else if (message.type === "test" || message.type === "checkChat") {
              const pending = this.pending;
              if (pending?.type === message.type && pending.requestId === message.requestId)
                pending.finish(message.ok);
            } else if (message.type === "status") {
              this.status = message.status;
              this.issue = message.issue;
              if (message.status === "online") {
                this.failures = 0;
                if (this.onReady) this.notify(this.onReady);
              }
              if (message.status === "error") this.stop();
            }
          },
          () => {
            if (this.process !== child) return;
            this.stop();
            this.status = "reconnecting";
            this.issue = "The gateway exited. Restarting automatically.";
            this.restart = setTimeout(
              () => this.sync(),
              Math.min(60_000, 1000 * 2 ** this.failures++),
            );
            this.restart.unref();
          },
        );
        this.process = child;
      }
      this.process.send({ type: "configure", config });
    } catch (error) {
      this.fail(
        error instanceof VaelError
          ? error.message
          : "Could not launch the gateway. Check the installation and retry.",
      );
    }
  }

  fail(message: string) {
    this.stop();
    this.status = "error";
    this.issue = message;
  }
  stop() {
    clearTimeout(this.restart);
    this.pending?.finish(false);
    this.settleDelivery(false);
    const child = this.process;
    this.process = undefined;
    this.cardStatus = undefined;
    child?.stop();
  }

  clearDelivery() {
    clearTimeout(this.deliveryDeadline);
    this.onReady = undefined;
    this.pairingDelivery = undefined;
  }

  private settleDelivery(ok: boolean) {
    const current = this.pairingDelivery;
    if (current?.status !== "sending" && current?.status !== "waiting") return;
    this.clearDelivery();
    this.pairingDelivery = { ...current, status: ok ? "sent" : "failed" };
  }

  /** Feedback never occupies the admin test slot, delays a decision, or retries a post. */
  notify(notice: BotPairingNotice) {
    this.clearDelivery();
    const { requestId, stage, chatId } = notice;
    const waiting = stage === "approved" && this.status !== "online";
    this.pairingDelivery = { requestId, stage, chatId, status: waiting ? "waiting" : "sending" };
    if (!this.process) return this.settleDelivery(false);
    if (waiting) {
      this.onReady = notice;
      return;
    }
    this.deliveryDeadline = setTimeout(
      () => this.settleDelivery(false),
      stage === "approved" ? 60_000 : 30_000,
    ).unref();
    try {
      this.process.send(notice);
    } catch {
      this.settleDelivery(false);
    }
  }

  request(type: ChatRequest, chatId: string) {
    const worker = this.process;
    if (!worker || this.status !== "online")
      throw new VaelError("CONFLICT", "Wait for the bot to come online.");
    if (this.pending)
      throw new VaelError("CONFLICT", "A delivery test or group check is already running.");
    const requestId = randomUUID();
    return new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => finish(false), 20_000);
      const finish = (ok: boolean) => {
        clearTimeout(timeout);
        this.pending = undefined;
        if (ok) resolve();
        else
          reject(
            new VaelError(
              "CONFLICT",
              type === "checkChat"
                ? "Could not check group availability. Try again."
                : "Delivery could not be confirmed. Check message permissions or mention the bot again.",
            ),
          );
      };
      this.pending = { type, requestId, chatId, finish };
      worker.send({ type, requestId, chatId });
    });
  }
}
