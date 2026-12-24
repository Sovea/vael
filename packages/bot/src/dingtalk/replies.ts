import type { BotResponse } from "@vael/shared";
import { type MarkedToken, marked, type Token } from "marked";
import type { ReplyPart } from "../channel.js";

type Format = BotResponse["format"];
type Target = "plain" | "markdown" | "card";
export const messageBytes = 3500;

// Only the adapter creates links, mentions and layout. In particular, do not
// let a model produce DingTalk's <a atId="..."> extension or load images.
function literal(value: string, target: Target) {
  if (target === "plain") return value;
  return value.replaceAll("<", "&lt;").replace(/[\\[\]`*_]|!(?=\[)/g, "\\$&");
}

function render(tokens: Token[], target: Target): string {
  return tokens.map((t) => token(t as MarkedToken, target)).join("");
}

// Use the lexer without HTML rendering. Ordinary messages support a smaller
// subset than card Markdown, so code blocks get standalone verbatim messages.
function token(t: MarkedToken, target: Target): string {
  const rich = target !== "plain";
  const children = (items: Token[]) => render(items, target);
  switch (t.type) {
    case "strong":
    case "em": {
      const mark = !rich ? "" : t.type === "strong" ? "**" : "*";
      return mark + children(t.tokens) + mark;
    }
    case "blockquote":
      return children(t.tokens)
        .trim()
        .replace(/^/gm, rich ? "> " : "│ ");
    case "heading":
      return (rich ? `${"#".repeat(t.depth)} ` : "") + children(t.tokens);
    case "paragraph":
    case "del":
      return children(t.tokens);
    case "list":
      return t.items
        .map((item, i) => {
          const bullet = t.ordered ? `${Number(t.start) + i}. ` : rich ? "- " : "• ";
          return bullet + children(item.tokens).trim().replaceAll("\n", "\n  ");
        })
        .join("\n");
    case "list_item":
      return children(t.tokens);
    case "checkbox":
      return t.checked ? "☑ " : "☐ ";
    case "table": {
      const headings = t.header.map((cell) => children(cell.tokens));
      return t.rows
        .map(
          (row) =>
            (rich ? "- " : "• ") +
            row
              .map((cell, index) =>
                [headings[index], children(cell.tokens)].filter(Boolean).join(": "),
              )
              .join(" · "),
        )
        .join("\n");
    }
    case "link": {
      const label = children(t.tokens);
      const url = URL.parse(t.href);
      if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password)
        return label;
      if (!rich) return label === t.href ? label : `${label} (${t.href})`;
      const href = url.href.replaceAll("(", "%28").replaceAll(")", "%29");
      return `[${label}](${href})`;
    }
    case "image":
      return literal(t.text || "Image", target);
    case "code":
    case "codespan":
      if (target === "card") {
        const multiline = t.type === "code";
        const fence = "`".repeat(
          Math.max(multiline ? 3 : 1, ...(t.text.match(/`+/g) ?? []).map((s) => s.length + 1)),
        );
        const body = t.text.replace(/<(?=a\s)/gi, "&lt;");
        return multiline ? `${fence}\n${body}\n${fence}` : fence + body + fence;
      }
      return literal(t.text, target);
    case "text":
      return t.tokens ? children(t.tokens) : literal(t.text, target);
    case "html":
      return literal(t.text.replace(/<\/?a(?:\s[^>]*)?>/gi, ""), target);
    case "escape":
      return literal(t.text, target);
    case "br":
      return rich ? "  \n" : "\n";
    case "space":
      return "\n\n";
    case "hr":
      return "———";
    case "def":
      return "";
  }
}

function blocks(text: string) {
  return marked.lexer(text, { gfm: true }).filter((t) => t.type !== "space" && t.type !== "def");
}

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

export function renderReply(text: string, format: Format): ReplyPart[] {
  const parts: ReplyPart[] = [];
  try {
    const parsed = blocks(text);
    const useMarkdown =
      format === "markdown" ||
      (format === "auto" &&
        parsed.some(
          (block) =>
            block.type !== "code" &&
            render([block], "markdown") !== literal(render([block], "plain"), "markdown"),
        ));
    for (const block of parsed) {
      const plain = render([block], "plain");
      const markdown = useMarkdown && block.type !== "code";
      const body = markdown ? render([block], "markdown") : plain;
      if (!body.trim()) continue;
      if (Buffer.byteLength(body) > messageBytes) {
        parts.push(...plainParts(plain));
        continue;
      }
      const last = parts.at(-1);
      const combined = last && `${last.text}\n\n${body}`;
      if (
        last &&
        combined &&
        !!last.format === !!markdown &&
        Buffer.byteLength(combined) <= messageBytes
      ) {
        last.text = combined;
      } else parts.push(markdown ? { text: body, format: "markdown" } : { text: body });
    }
  } catch {
    // A pathological parse must never block the Hub event cursor.
    return plainParts(text);
  }
  return parts.length ? parts : plainParts(text);
}

export function renderCard(text: string, format: Format, verbatim = false): ReplyPart | undefined {
  try {
    const target = format === "plain" ? "plain" : "card";
    const body = verbatim
      ? literal(text, target)
      : blocks(text)
          .map((block) => render([block], target))
          .join("\n\n");
    if (!body.trim() || Buffer.byteLength(JSON.stringify(body)) > 248 * 1024) return;
    return target === "card" ? { text: body, format: "markdown" } : { text: body };
  } catch {
    return;
  }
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
