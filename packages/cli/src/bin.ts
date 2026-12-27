#!/usr/bin/env node
import { BRAND, defaultHubUrl, readBrandEnv } from "@vael/shared";
import { Command } from "commander";
import { normalizeCliArgv } from "./argv.js";
import { registerBotCommands } from "./bot.js";
import { createCliCommandContext } from "./commands/context.js";
import { registerDaemonCommands } from "./commands/daemon.js";
import { registerHubCommands } from "./commands/hub.js";
import { registerNodeCommands } from "./commands/node.js";
import { registerUpdateCommands } from "./commands/update.js";
import { registerWorkspaceCommands } from "./commands/workspace.js";

function createProgram(): Command {
  const program = new Command();
  const ctx = createCliCommandContext(program, import.meta.url);

  program
    .name(BRAND.cli)
    .description(BRAND.description)
    .version(ctx.runtimeMeta.currentVersion)
    .option("--url <url>", `${BRAND.daemonBin} HTTP URL`, readBrandEnv("URL") ?? defaultHubUrl())
    .option("--token <token>", "Auth bearer token", readBrandEnv("AUTH_TOKEN"))
    .option("--json", "Output raw JSON", false);

  registerDaemonCommands(program, ctx);
  registerBotCommands(program, ctx.printOutput);
  registerNodeCommands(program, ctx);
  registerWorkspaceCommands(program, ctx);
  registerUpdateCommands(program, ctx);
  registerHubCommands(program, ctx);

  return program;
}

async function main() {
  const program = createProgram();
  await program.parseAsync(normalizeCliArgv(process.argv));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
