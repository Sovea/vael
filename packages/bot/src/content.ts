import { type MarkedToken, marked, type Token } from "marked";

// The channel never needs the parser tree. Each block has a readable text
// alternative, including when a table won't fit or a renderer is unavailable.
type Alternative = { plain: string; markdown: string };
export type ReplyBlock = Alternative &
  (
    | { kind: "markdown"; formatted: boolean }
    | { kind: "heading" }
    | { kind: "code" }
    | { kind: "table"; columns: string[]; rows: string[][] }
  );

export interface ReplyContent {
  source: string;
  blocks: ReplyBlock[];
}

type Target = "plain" | "markdown";

// Treat raw HTML, mentions and remote media as inert input. Only links with
// explicit public web schemes survive as active markup.
export function literal(value: string, target: Target) {
  if (target === "plain") return value;
  return value.replaceAll("<", "&lt;").replace(/[\\[\]`*_]|!(?=\[)/g, "\\$&");
}

function render(tokens: Token[], target: Target): string {
  return tokens.map((t) => token(t as MarkedToken, target)).join("");
}

// Use the lexer without evaluating HTML or extensions.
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
      if (rich) {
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

function block(t: Token): ReplyBlock {
  const plain = render([t], "plain");
  const markdown = render([t], "markdown");
  if (t.type === "code") return { kind: "code", plain, markdown };
  if (t.type === "heading") return { kind: "heading", plain, markdown };
  if (t.type === "table") {
    const cell = (c: { tokens: Token[] }) => render(c.tokens, "plain");
    return {
      kind: "table",
      plain,
      markdown,
      columns: t.header.map(cell),
      rows: t.rows.map((row: { tokens: Token[] }[]) => row.map(cell)),
    };
  }
  return { kind: "markdown", plain, markdown, formatted: markdown !== literal(plain, "markdown") };
}

export function parseReply(source: string): ReplyContent {
  try {
    const blocks = marked
      .lexer(source, { gfm: true })
      .filter((t) => t.type !== "space" && t.type !== "def")
      .map(block);
    if (blocks.some((b) => b.plain.trim())) return { source, blocks };
  } catch {
    // Malformed Markdown must not block the durable event cursor.
  }
  return verbatim(source);
}

export function verbatim(source: string): ReplyContent {
  return {
    source,
    blocks: [
      { kind: "markdown", plain: source, markdown: literal(source, "markdown"), formatted: false },
    ],
  };
}
