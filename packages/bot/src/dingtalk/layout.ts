import type { ReplyCard } from "../channel.js";
import type { ReplyBlock } from "../content.js";

type Component = { id: string; component: string; [property: string]: unknown };
type Model = Record<string, unknown>;
const bind = (field: string) => ({ path: `/${field}` });
const caption = { variant: "caption", colorToken: "common_level2_base_color" };
const heading = { bold: true, sizeToken: "common_h3_text_style__font_size" };
const text = (id: string, props: Model = {}): Component => ({
  id,
  component: "Text",
  text: bind(id),
  maxLine: 100000,
  ...props,
});
const markdown = (id: string, props: Model = {}): Component => ({
  id,
  component: "Markdown",
  content: bind(id),
  ...props,
});
const panel = (id: string, title: string, child: string, props: Model = {}): Component => ({
  id,
  component: "CollapsiblePanel",
  title,
  children: [child],
  variant: "indented",
  defaultExpanded: false,
  ...props,
});

function column(children: string[], components: Component[], value: Model) {
  return {
    value,
    components: [{ id: "root", component: "Column", children, gap: 10 }, ...components],
  };
}

const tools = {
  read: "Read",
  search: "Search",
  edit: "Edit",
  execute: "Command",
  fetch: "Fetch",
  tool: "Tool",
};
const states = { running: "in progress", completed: "finished", failed: "failed" };
function activity(card: ReplyCard) {
  return (
    card.activity?.map((step) => `${tools[step.kind]} · ${states[step.status]}`).join("\n") ?? ""
  );
}

// Live surfaces keep stable IDs and bindings. A draft can be withdrawn when a tool starts.
function live(card: ReplyCard) {
  const writing = card.phase === "writing";
  const show = card.progress !== false;
  const history = show ? activity(card) : "";
  return column(
    ["status", "history", "body"],
    [
      text("status", { ...caption, textEffect: "shimmer", visible: bind("showStatus") }),
      panel("history", "Recent activity", "steps", { visible: bind("showActivity") }),
      text("steps", caption),
      card.format === "markdown"
        ? markdown("body", { visible: bind("showBody") })
        : text("body", { visible: bind("showBody") }),
    ],
    {
      status: show && !writing ? card.text : "",
      showStatus: show && !writing,
      steps: history,
      showActivity: !!history,
      body: writing ? card.text : "",
      showBody: writing && !!card.text,
    },
  );
}

// Native cells are truncated after three lines. Keep wide, multiline and long
// values as labeled Markdown rows instead of losing them on smaller screens.
function table(block: Extract<ReplyBlock, { kind: "table" }>) {
  const { columns, rows } = block;
  if (
    columns.length < 2 ||
    columns.length > 3 ||
    !rows.length ||
    rows.length > 12 ||
    columns.some((c) => !c.trim() || c.length > 12) ||
    [columns, ...rows].some((row) => row.some((cell) => cell.length > 18 || /[\r\n<>]/.test(cell)))
  )
    return;
  const meta = columns.map((colName, i) => ({ colKey: `c${i}`, colName, type: "text" }));
  return { meta, data: rows.map((row) => Object.fromEntries(row.map((c, i) => [`c${i}`, c]))) };
}

function result(card: ReplyCard, compact: boolean) {
  const children: string[] = [];
  const components: Component[] = [];
  const value: Model = {};
  function add(component: Component) {
    children.push(component.id);
    components.push(component);
  }
  const blocks = !compact && card.blocks && card.blocks.length <= 24 ? card.blocks : undefined;
  if (!blocks?.length) {
    value.body = card.text;
    add(card.format === "markdown" ? markdown("body") : text("body"));
  } else {
    let hasBody = false;
    for (const [i, block] of blocks.entries()) {
      const name = `part${i}`;
      const grid = block.kind === "table" ? table(block) : undefined;
      if (grid) {
        value[name] = grid;
        add({
          id: name,
          component: "Table",
          data: bind(name),
          cellPadding: 8,
          scrollAreaWidth: 286,
          fallbackMarkdown: block.markdown,
        });
        continue;
      }
      const id = hasBody ? name : "body";
      hasBody = true;
      if (i === 0 && block.kind === "heading" && block.plain.length <= 80) {
        value[id] = block.plain;
        add(text(id, heading));
      } else {
        value[id] = block.markdown;
        add(markdown(id));
      }
      if (block.kind === "code" && block.plain.trim() && block.plain.length <= 16000) {
        const code = `source${i}`;
        const label = `label${i}`;
        value[code] = block.plain;
        value[label] = "Copy code";
        add({
          id: `copy${i}`,
          component: "Button",
          variant: "borderless",
          child: label,
          action: {
            functionCall: {
              catalogId: "urn:dingtalk:a2ui:host:v1",
              call: "copyText",
              args: { text: bind(code) },
            },
          },
        });
        components.push(text(label));
      }
    }
    if (!hasBody) {
      // Preserve a text artifact for clients extracting a table-only reply.
      value.body = card.text;
      add(markdown("body", { visible: false }));
    }
  }
  if (!card.create) {
    value.status = "";
    add(text("status", { visible: false }));
  }
  if (!card.create || (card.activity?.length && !compact)) {
    value.steps = compact ? "" : activity(card);
    add(panel("history", "Recent activity", "steps", { visible: !!value.steps }));
    components.push(text("steps", caption));
  }
  return column(children, components, value);
}

function question(card: ReplyCard, decision: NonNullable<ReplyCard["decision"]>) {
  if ("closed" in decision)
    return column(["body"], [text("body", caption)], {
      body: card.text,
      open: false,
      closed: true,
    });
  const { title, code, labels, freeform } = decision;
  const choices = labels.map((label, i) => ({ label, value: String(i + 1) }));
  return column(
    ["body", "choices", "confirm", "alternative"],
    [
      text("body", heading),
      {
        id: "choices",
        component: "ChoicePicker",
        variant: "mutuallyExclusive",
        displayStyle: "chips",
        options: choices,
        value: bind("choice"),
        visible: bind("open"),
        disabled: bind("closed"),
      },
      {
        id: "confirm",
        component: "Button",
        child: "confirmLabel",
        variant: "primary",
        visible: bind("open"),
        disabled: bind("closed"),
        checks: [
          {
            condition: { call: "required", args: { value: bind("choice") } },
            message: "Choose an option first.",
          },
        ],
        action: { event: { name: "confirm_decision", context: { code, choice: bind("choice") } } },
      },
      text("confirmLabel"),
      panel("alternative", "Reply by message", "command", { visible: bind("open") }),
      text("command", caption),
    ],
    {
      body: title,
      choice: [],
      open: true,
      closed: false,
      confirmLabel: "Confirm",
      command: [
        ...labels.map((label, i) => `${i + 1}. ${label}`),
        `/answer ${code} <number>`,
        ...(freeform ? [`/reply ${code} <text>`] : []),
      ].join("\n"),
    },
  );
}

export function cardLayout(card: ReplyCard, compact = false) {
  if (card.decision) return question(card, card.decision);
  if (card.phase === "completed" || card.phase === "cancelled" || card.phase === "failed")
    return result(card, compact);
  return live(card);
}
