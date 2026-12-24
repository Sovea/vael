import type { BotWorkerEvent, BotWorkerInput } from "@vael/shared";
import { registerDingTalk } from "./dingtalk/registration.js";
import { ManagedBot } from "./managed.js";

// This entrypoint is launched only by the Hub over a private IPC channel.
if (!process.send) process.exit(1);
function emit(event: BotWorkerEvent) {
  if (process.connected)
    process.send?.(event, (error) => {
      if (error) stop();
    });
}
const bot = new ManagedBot(emit);
function stop() {
  bot.stop();
  process.exit(0);
}
process.once("disconnect", stop);
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
let mode: "register" | "gateway" | undefined;
process.on("message", (input: BotWorkerInput) => {
  if (mode === "register") return;
  if (input.type === "register") {
    if (mode) return;
    mode = "register";
    void registerDingTalk(input.source, emit).catch(() =>
      emit({ type: "registrationEnded", status: "failed" }),
    );
    return;
  }
  mode = "gateway";
  bot.receive(input);
});
