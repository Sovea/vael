import { randomUUID } from "node:crypto";
import {
  type BotConnection,
  type BotWorkerConfig,
  type BotWorkerEvent,
  VaelError,
} from "@vael/shared";
import { type BotProcess, launchBot } from "./bot-process.js";

export type BindEvent = Extract<BotWorkerEvent, { type: "bind" }>;

/** One live Stream per connection. Durable policy and eligibility live in BotService. */
export class BotRuntime {
  status: BotConnection["status"] = "connecting";
  issue?: string;
  private process?: BotProcess;
  private failures = 0;
  private restart?: NodeJS.Timeout;
  private testing?: { id: string; finish: (ok: boolean) => void };
  constructor(
    private readonly configure: () => BotWorkerConfig,
    private readonly bind: (ev: BindEvent) => void,
  ) {}

  sync() {
    try {
      const config = this.configure();
      if (!this.process) {
        clearTimeout(this.restart);
        this.status = "connecting";
        this.issue = undefined;
        const child = launchBot(
          (message) => {
            if (this.process !== child) return;
            if (message.type === "bind") {
              if (this.status === "online") this.bind(message);
            } else if (message.type === "test") {
              if (message.requestId === this.testing?.id) this.testing.finish(message.ok);
            } else if (message.type === "status") {
              this.status = message.status;
              this.issue = message.issue;
              if (message.status === "online") this.failures = 0;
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
    this.testing?.finish(false);
    const child = this.process;
    this.process = undefined;
    child?.stop();
  }

  test(chatId: string) {
    const worker = this.process;
    if (!worker || this.status !== "online")
      throw new VaelError("CONFLICT", "Wait for the bot to come online.");
    if (this.testing) throw new VaelError("CONFLICT", "A delivery test is already running.");
    const requestId = randomUUID();
    return new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => finish(false), 20_000);
      const finish = (ok: boolean) => {
        clearTimeout(timeout);
        this.testing = undefined;
        if (ok) resolve();
        else
          reject(
            new VaelError(
              "CONFLICT",
              "Delivery could not be confirmed. Check message permissions or mention the bot again.",
            ),
          );
      };
      this.testing = { id: requestId, finish };
      worker.send({ type: "test", requestId, chatId });
    });
  }
}
