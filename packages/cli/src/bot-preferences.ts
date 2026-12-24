import { readFile } from "node:fs/promises";
import {
  type BotAction,
  BotActionSchema,
  type BotConnection,
  type BotResponse,
  BotResponseSchema,
} from "@vael/shared";
import type { Command } from "commander";

export interface ReplyOptions {
  format?: string;
  streaming?: string;
  progress?: string;
}
export function withReplyOptions(command: Command) {
  return command
    .option("--format <format>", "Reply format (auto, markdown or plain)")
    .option("--streaming <mode>", "Live updates (auto or off)")
    .option("--progress <mode>", "Status before answer text (on or off)");
}
export function replyOptions(options: ReplyOptions, current?: BotResponse) {
  const { format, streaming, progress } = options;
  if (progress !== undefined && progress !== "on" && progress !== "off")
    throw new Error("Choose --progress on or off.");
  return BotResponseSchema.parse({
    format: format ?? current?.format,
    streaming: streaming ?? current?.streaming,
    progress: progress === undefined ? current?.progress : progress === "on",
  });
}

interface BehaviorOptions extends ReplyOptions {
  instructionsFile?: string;
  clearInstructions?: boolean;
  chatId?: string;
  language?: string;
  tone?: string;
  detail?: string;
}

export async function preferenceAction(
  bot: BotConnection,
  options: BehaviorOptions,
): Promise<BotAction> {
  const { instructionsFile, clearInstructions, chatId, ...behavior } = options;
  if (instructionsFile && clearInstructions)
    throw new Error("Choose either --instructions-file or --clear-instructions.");
  const hasBehavior = Object.values(behavior).some((value) => value !== undefined);
  if (!hasBehavior && !instructionsFile && !clearInstructions)
    throw new Error("Specify instructions or a reply preference.");
  if (chatId !== undefined && hasBehavior)
    throw new Error("Groups can override instructions only.");
  const instructions = instructionsFile
    ? await readFile(instructionsFile, "utf8")
    : clearInstructions
      ? ""
      : undefined;
  if (chatId !== undefined)
    return BotActionSchema.parse({ action: "chatInstructions", chatId, instructions });
  const current = bot.preferences;
  return BotActionSchema.parse({
    action: "preferences",
    preferences: {
      instructions: instructions ?? current?.instructions,
      language: behavior.language ?? current?.language,
      style: behavior.tone ?? current?.style,
      detail: behavior.detail ?? current?.detail,
      response: replyOptions(behavior, current?.response),
    },
  });
}
