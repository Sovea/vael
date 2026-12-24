import { randomUUID } from "node:crypto";
import {
  type BotConnect,
  type BotConnection,
  type BotScan,
  readBrandEnv,
  VaelError,
} from "@vael/shared";
import { type BotProcess, launchBot } from "./bot-process.js";

interface Registration {
  worker: BotProcess;
  timer: NodeJS.Timeout;
  state: BotScan;
}

// The short-lived registration worker is separate from each authenticated channel.
// No provider poll token, app secret or QR URL is stored in SQLite.
export class BotRegistration {
  private readonly scans = new Map<string, Registration>();
  private readonly source = readBrandEnv("DINGTALK_REGISTRATION_SOURCE")?.trim();
  constructor(private readonly connect: (app: BotConnect) => Promise<BotConnection>) {}
  get available() {
    return Boolean(this.source);
  }
  start(): BotScan {
    if (!this.source)
      throw new VaelError(
        "CAPABILITY_UNSUPPORTED",
        "Scanning is unavailable. Connect an existing bot.",
      );
    if (this.scans.size >= 5)
      throw new VaelError("CONFLICT", "Finish or cancel a pending scan first.");
    const id = randomUUID();
    const finish = (result: BotScan) => {
      const item = this.scans.get(id);
      if (!item) return;
      clearTimeout(item.timer);
      item.worker.stop();
      item.state = result;
      item.timer = setTimeout(() => this.remove(id), 60_000).unref();
    };
    const failed = () => finish({ id, status: "failed" });
    const worker = launchBot((message) => {
      const item = this.scans.get(id);
      if (!item) return;
      if (message.type === "registration" && item.state.status === "starting") {
        const { expiresAt, verificationUrl } = message;
        item.state = { id, status: "waiting", verificationUrl, expiresAt };
        clearTimeout(item.timer);
        item.timer = setTimeout(
          () => finish({ id, status: "expired" }),
          Math.max(1, expiresAt - Date.now()),
        ).unref();
      } else if (message.type === "registered" && item.state.status === "waiting") {
        // Consume the result once. The regular connection flow still requires
        // a trusted administrator to approve the owner and chat.
        clearTimeout(item.timer);
        item.worker.stop();
        item.state = { id, status: "starting" };
        void this.connect({
          channel: "dingtalk",
          clientId: message.clientId,
          clientSecret: message.clientSecret,
        }).then((connection) => finish({ id, status: "connected", connection }), failed);
      } else if (message.type === "registrationEnded") {
        finish({ id, status: message.status });
      }
    }, failed);
    const state: BotScan = { id, status: "starting" };
    this.scans.set(id, { state, worker, timer: setTimeout(failed, 35_000).unref() });
    worker.send({ type: "register", channel: "dingtalk", source: this.source });
    return state;
  }

  get(id: string): BotScan {
    return this.scans.get(id)?.state ?? { id, status: "expired" };
  }
  remove(id: string) {
    const item = this.scans.get(id);
    if (!item) return;
    this.scans.delete(id);
    clearTimeout(item.timer);
    item.worker.stop();
  }
  stop() {
    for (const id of this.scans.keys()) this.remove(id);
  }
}
