import type { BotResponse } from "@vael/shared";
import type { ReplyPart } from "../channel.js";
import { parseReply, type ReplyContent } from "../content.js";

type Format = BotResponse["format"];
export const messageBytes = 3500;

// Prefer complete paragraphs and lines. Never cut a UTF-8 code point, resend
// an already queued prefix or send half of a link as active markup.
function plainParts(text: string): ReplyPart[] {
  const parts: ReplyPart[] = [];
  let part = "",
    used = 0;
  for (const line of text.split(/(?<=\n)/)) {
    if (part && used + Buffer.byteLength(line) > messageBytes) {
      parts.push({ text: part });
      part = "";
      used = 0;
    }
    for (const char of line) {
      const size = Buffer.byteLength(char);
      if (used + size > messageBytes) {
        parts.push({ text: part });
        part = "";
        used = 0;
      }
      part += char;
      used += size;
    }
  }
  if (part) parts.push({ text: part });
  return parts;
}

export function renderReply(input: string | ReplyContent, format: Format): ReplyPart[] {
  const { source, blocks } = typeof input === "string" ? parseReply(input) : input;
  const useMarkdown =
    format === "markdown" ||
    (format === "auto" &&
      blocks.some(
        (b) => b.kind === "heading" || b.kind === "table" || (b.kind === "markdown" && b.formatted),
      ));
  const parts: ReplyPart[] = [];
  for (const block of blocks) {
    const markdown = useMarkdown && block.kind !== "code";
    const body = markdown ? block.markdown : block.plain;
    if (!body.trim()) continue;
    if (Buffer.byteLength(body) > messageBytes) {
      parts.push(...plainParts(block.plain));
      continue;
    }
    const last = parts.at(-1);
    const combined = last && `${last.text}\n\n${body}`;
    if (
      last &&
      combined &&
      !!last.format === markdown &&
      Buffer.byteLength(combined) <= messageBytes
    ) {
      last.text = combined;
    } else parts.push(markdown ? { text: body, format: "markdown" } : { text: body });
  }
  return parts.length ? parts : plainParts(source);
}

export function renderCard(input: string | ReplyContent, format: Format): ReplyPart | undefined {
  const { blocks } = typeof input === "string" ? parseReply(input) : input;
  const body = blocks.map((b) => (format === "plain" ? b.plain : b.markdown)).join("\n\n");
  if (!body.trim() || Buffer.byteLength(JSON.stringify(body)) > 248 * 1024) return;
  return format === "plain" ? { text: body } : { text: body, format: "markdown" };
}

export function title(text: string) {
  return (
    Array.from(
      text
        .replace(/^[#>*\s-]+/, "")
        .replace(/[*_`]/g, "")
        .split("\n", 1)[0] ?? "",
    )
      .slice(0, 64)
      .join("")
      .trim() || "Reply"
  );
}
