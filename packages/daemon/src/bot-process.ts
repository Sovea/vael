import { fork } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type BotWorkerEvent, BotWorkerEventSchema, type BotWorkerInput } from "@vael/shared";

export interface BotProcess {
  send(input: BotWorkerInput): void;
  stop(): void;
}

export function workerEntry() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const bundled = path.join(here, "bot-worker.js");
  return existsSync(bundled) ? bundled : path.resolve(here, "../../bot/dist/worker.js");
}

/** This process gets a scoped integration credential over private IPC, never the administrator environment. */
export function launchBot(
  onMessage: (message: BotWorkerEvent) => void,
  onExit: () => void,
): BotProcess {
  const entry = workerEntry();
  if (!existsSync(entry)) throw new Error("Missing gateway executable");
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    "PATH",
    "SYSTEMROOT",
    "WINDIR",
    "TMPDIR",
    "TEMP",
    "TMP",
    "LANG",
    "TZ",
    "NODE_EXTRA_CA_CERTS",
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const child = fork(entry, [], {
    execArgv: [],
    env,
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    windowsHide: true,
  });
  let stopped = false;
  let forceStop: NodeJS.Timeout | undefined;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (child.exitCode === null && child.signalCode === null && child.kill("SIGTERM")) {
      forceStop = setTimeout(() => child.kill("SIGKILL"), 1500).unref();
    }
  };
  const fail = () => {
    if (stopped) return;
    stop();
    onExit();
  };
  child.on("error", fail);
  child.once("exit", () => {
    clearTimeout(forceStop);
    fail();
  });
  child.on("message", (raw: unknown) => {
    if (stopped) return;
    const event = BotWorkerEventSchema.safeParse(raw);
    if (event.success) onMessage(event.data);
    else fail();
  });
  return {
    stop,
    send(input) {
      if (stopped) return;
      if (!child.connected) return fail();
      child.send(input, (err) => {
        if (err) fail();
      });
    },
  };
}
