#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { type RuntimeLocale, resolveLocale, resolveNodeLocale } from "@vael/i18n";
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
  registerBotCommands(program, ctx.printOutput);
  registerNodeCommands(program, ctx);
  registerWorkspaceCommands(program, ctx);
  registerUpdateCommands(program, ctx);
  registerHubCommands(program, ctx);

  return program;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchesCliEntryPath(entryPath: string, cliName: string): boolean {
  const normalized = entryPath.replace(/\\/g, "/");
  if (/(?:^|\/)(?:bin\.(?:ts|js)|cli\.js)$/i.test(normalized)) {
    return true;
  }
  const escapedCli = escapeRegExp(cliName);
  const binPathPattern = new RegExp(`(?:^|/)bin/${escapedCli}(?:\\.(?:[cm]?js|ts))?$`, "i");
  const baseNamePattern = new RegExp(`(?:^|/)${escapedCli}(?:\\.(?:[cm]?js|ts))?$`, "i");
  return binPathPattern.test(normalized) || baseNamePattern.test(normalized);
}

export function isCliDirectEntry(
  entryArg: string | undefined,
  cliName: string = BRAND.cli,
  resolveRealPath: ((filePath: string) => string) | null = realpathSync,
): boolean {
  if (!entryArg) return false;
  if (matchesCliEntryPath(entryArg, cliName)) return true;
  if (!resolveRealPath) return false;
  try {
    const resolved = resolveRealPath(entryArg);
    return resolved !== entryArg && matchesCliEntryPath(resolved, cliName);
  } catch {
    return false;
  }
}

const isDirectEntry = typeof process !== "undefined" && isCliDirectEntry(process.argv[1]);

if (isDirectEntry) {
  const program = createCliProgram({ argv: process.argv });
  program.parseAsync(normalizeCliArgv(process.argv)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
