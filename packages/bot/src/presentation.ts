import type { BotResponse, IntegrationLive } from "@vael/shared";
import { type Address, type Channel, digest, type ReplyCard, type ReplyPart } from "./channel.js";
import { parseReply, type ReplyBlock, verbatim } from "./content.js";

// The same logical reply can have a stream, only a final card, or just messages.
// Its identity is independent of the renderer and the provider's chunking.
export function replyId(channel: Channel, actor: string, turn: string) {
  return digest(channel.installation, actor, turn);
}

export function presentation(channel: Channel, to: Address) {
  return { editable: !!channel.renderCard, ...channel.capabilities, ...channel.presentation?.(to) };
}

export function splitText(text: string, limit?: number) {
  if (!limit || Buffer.byteLength(text) <= limit) return [text];
  const parts: string[] = [];
  let chunk = "",
    used = 0;
  for (const char of text) {
    const bytes = Buffer.byteLength(char);
    if (used + bytes > limit && chunk) {
      parts.push(chunk);
      chunk = "";
      used = 0;
    }
    chunk += char;
    used += bytes;
  }
  if (chunk) parts.push(chunk);
  return parts;
}

type FinalReply = {
  to: Address;
  actor: string;
  turnId: string;
  phase: "completed" | "failed" | "cancelled";
  text: string;
  settings?: BotResponse;
  activity?: IntegrationLive["activity"];
  existing?: { trackId: string; format: BotResponse["format"]; disabled: number };
};

export function presentFinal(
  channel: Channel,
  reply: FinalReply,
): { parts: ReplyPart[]; card?: ReplyCard } {
  const { existing, settings, phase, text } = reply;
  const format = existing?.format ?? settings?.format ?? "auto";
  const content = channel.renderReply || channel.renderCard ? parseReply(text) : verbatim(text);
  const parts =
    channel.renderReply?.(content, format) ??
    splitText(text, channel.capabilities.maxTextBytes).map((text): ReplyPart => ({ text }));
  const first = parts[0];
  if (!first || existing?.disabled || !channel.renderCard) return { parts };

  const caps = presentation(channel, reply.to);
  const activity =
    settings?.progress !== false && format !== "plain" && caps.details && reply.activity?.length
      ? reply.activity
      : undefined;
  const supportsBlock = (block: ReplyBlock) =>
    (block.kind === "table" && caps.tables) || (block.kind === "code" && caps.code);
  const rich =
    format !== "plain" &&
    phase === "completed" &&
    (activity !== undefined || content.blocks.some(supportsBlock));
  // Short text stays a message. A completed table or code sample doesn't need a preview.
  if (!existing && !rich) return { parts };
  const full = channel.renderCard(content, format);
  if (!existing && !full) return { parts };
  // A verbatim suffix must not be interpreted as markup on the existing surface.
  const segment = full ?? (first.format ? first : channel.renderCard(verbatim(first.text), format));
  if (!segment) return { parts };
  return {
    parts,
    card: {
      trackId: existing?.trackId ?? replyId(channel, reply.actor, reply.turnId),
      ...(!existing && { create: true }),
      phase,
      ...segment,
      multipart: !full,
      ...(activity && { activity }),
      ...(full && rich && { blocks: content.blocks }),
    },
  };
}
