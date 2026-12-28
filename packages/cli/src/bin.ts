#!/usr/bin/env node
import { type RuntimeLocale, resolveLocale, resolveNodeLocale } from "@vael/i18n";
import { BRAND, defaultHubUrl, readBrandEnv } from "@vael/shared";
import { Command } from "commander";
import { normalizeCliArgv } from "./argv.js";
import { createCliCommandContext } from "./commands/context.js";
import { registerDaemonCommands } from "./commands/daemon.js";
import { registerHubCommands } from "./commands/hub.js";
import { registerNodeCommands } from "./commands/node.js";
import { registerUpdateCommands } from "./commands/update.js";
import { registerWorkspaceCommands } from "./commands/workspace.js";

function extractCliLocaleFromArgv(argv: readonly string[]): RuntimeLocale {
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--lang" && argv[i + 1]) {
      return resolveLocale("system", [argv[i + 1] as string]);
    }
    if (arg?.startsWith("--lang=")) {
      return resolveLocale("system", [arg.slice("--lang=".length)]);
    }
  }
  return resolveNodeLocale(process.env, BRAND);
}

export function createCliProgram(options?: {
  readonly locale?: RuntimeLocale;
  readonly argv?: readonly string[];
}): Command {
  const locale = options?.locale ?? extractCliLocaleFromArgv(options?.argv ?? process.argv);
  const program = new Command();
  const ctx = createCliCommandContext(program, import.meta.url, locale);
  const { t } = ctx.i18n;

  program
    .name(BRAND.cli)
    .description(t("cli.program.description", { description: BRAND.description }))
    .version(ctx.runtimeMeta.currentVersion)
    .option("--url <url>", t("cli.option.url"), readBrandEnv("URL") ?? defaultHubUrl())
    .option("--token <token>", t("cli.option.token"), readBrandEnv("AUTH_TOKEN"))
    .option("--lang <locale>", t("cli.option.lang"))
    .option("--json", t("cli.option.json"), false);

  registerDaemonCommands(program, ctx);
  registerNodeCommands(program, ctx);
  registerWorkspaceCommands(program, ctx);
  registerUpdateCommands(program, ctx);
  registerHubCommands(program, ctx);

  return program;
}

const isDirectEntry =
  typeof process !== "undefined" &&
  process.argv[1] &&
  (process.argv[1].endsWith("/bin.ts") ||
    process.argv[1].endsWith("/bin.js") ||
    process.argv[1].endsWith("/cli.js") ||
    process.argv[1].includes(`/bin/${BRAND.cli}`));

if (isDirectEntry) {
  const program = createCliProgram({ argv: process.argv });
  program.parseAsync(normalizeCliArgv(process.argv)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
