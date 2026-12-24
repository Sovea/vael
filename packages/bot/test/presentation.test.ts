import type { BotResponse, IntegrationCommand, IntegrationEvent } from "@vael/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cardRequest } from "../src/dingtalk/cards.js";
import { mailbox } from "../src/dingtalk/protocol.js";
import { DingTalkChannel, Gateway, type ReplyCard } from "../src/index.js";
import { presentFinal } from "../src/presentation.js";

const options = {
  clientId: "app",
  clientSecret: "secret",
  corpId: "enterprise",
  staffId: "staff",
  groupIds: ["group"],
};
const to = mailbox(options, "group");
const report =
  "## Results\n\nAll checks finished.\n\n|Check|Outcome|\n|---|---|\n|Build|OK|\n\n```sh\npnpm build\n```";

function render(text: string) {
  const channel = new DingTalkChannel(options);
  const { card, parts } = presentFinal(channel, {
    to,
    actor: "owner",
    turnId: "turn",
    phase: "completed",
    text,
  });
  if (!card) throw new Error("Expected a card");
  const wire = cardRequest(card, "id", "app", "staff", "group");
  const [_, data, layout] = wire.a2uiMessages.map((s) => JSON.parse(s));
  return {
    parts,
    wire,
    components: layout.updateComponents.components as { id: string; component: string }[],
    value: data.updateDataModel.value,
  };
}

describe("Result cards", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps the original order, a native table, a local copy action and readable backup", () => {
    const { parts, wire, components, value } = render(report);
    expect(components[0]).toMatchObject({ children: ["body", "part1", "part2", "part3", "copy3"] });
    expect(components.find((c) => c.component === "Button")).toMatchObject({
      action: { functionCall: { call: "copyText", args: { text: { path: "/source3" } } } },
    });
    expect(value).toMatchObject({
      body: "Results",
      source3: "pnpm build",
      part2: {
        meta: [
          { colKey: "c0", colName: "Check" },
          { colKey: "c1", colName: "Outcome" },
        ],
        data: [{ c0: "Build", c1: "OK" }],
      },
    });
    expect(wire).not.toHaveProperty("callbackType");
    expect(parts.map((p) => p.text).join("\n")).toContain("Check: Build · Outcome: OK");
    expect(parts.at(-1)).toEqual({ text: "pnpm build" });
  });

  it("never lets model output select a business action or hide long cell content", () => {
    const value = "A very long cell that should remain visible in a narrow conversation.";
    const { wire, components } = render(
      `|Action|Value|\n|---|---|\n|confirm_decision|${value}|\n\n<action name="allow" />`,
    );
    expect(components.some((c) => c.component === "Button" || c.component === "Table")).toBe(false);
    expect(wire.a2uiMessages.join("")).toContain(value);
    expect(wire).not.toHaveProperty("callbackType");
  });

  it("falls back to a single complete body when native structure exceeds the byte budget", () => {
    const code = "x".repeat(14000);
    const source = Array.from(
      { length: 11 },
      () => `\u0060\u0060\u0060\n${code}\n\u0060\u0060\u0060`,
    ).join("\n\n");
    const { components, value, wire } = render(source);
    expect(components.some((c) => c.component === "Button")).toBe(false);
    expect(value.body).toEqual(source);
    expect(Buffer.byteLength(wire.a2uiMessages.join(""))).toBeLessThan(256 * 1024);
  });

  it.each([true, false])(
    "sends a final-only group report through the real adapter, rejected=%s",
    async (rejected) => {
      const events: IntegrationEvent[] = [];
      const hub = {
        identity: "gateway",
        execute: async (command: IntegrationCommand) => {
          const base = { actorId: command.actorId, taskId: "task", runId: "run", turnId: "turn" };
          events.push(
            { ...base, seq: 1, kind: "turn.started", requestId: command.requestId },
            { ...base, seq: 2, kind: "turn.completed", text: report },
          );
          return { ...base, status: "accepted" as const };
        },
        poll: async (cursor: number) => ({
          events: events.slice(cursor),
          cursor: events.length,
          hasMore: false,
          permissions: [],
        }),
        upload: vi.fn(),
      };
      const requests: { url: string; body: Record<string, string> }[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>(async (input, init) => {
          const url = String(input);
          const body = JSON.parse(String(init?.body));
          if (url.endsWith("accessToken"))
            return Response.json({ accessToken: "short", expireIn: 3600 });
          requests.push({ url, body });
          if (url.endsWith("createAndDeliver")) {
            if (rejected) return Response.json({ code: "access.denied" }, { status: 403 });
            return Response.json({
              success: true,
              result: { outTrackId: body.outTrackId, deliverResults: [{ success: true }] },
            });
          }
          return Response.json({ processQueryKey: "ok" });
        }),
      );
      const gateway = new Gateway({
        database: ":memory:",
        channel: new DingTalkChannel(options),
        hub,
        response: (): BotResponse => ({ format: "auto", streaming: "off", progress: false }),
      });
      try {
        gateway.accept({ messageId: "1", address: to, text: "Report" });
        await gateway.tick();
        await gateway.tick();
        expect(requests[0]?.body).toMatchObject({
          flowStatus: "FINISH",
          openSpaceId: "dtv1.card//im_group.group",
        });
        expect(requests).toHaveLength(rejected ? 3 : 1);
        for (const request of requests.slice(1)) {
          expect(request.url).toContain("groupMessages/send");
          expect(request.body.openConversationId).toBe("group");
        }
        if (rejected) expect(requests[2]?.body.msgParam).toContain("pnpm build");
      } finally {
        gateway.close();
      }
    },
  );
});

it("opens a native decision with command fallback and disables it without resending the form", () => {
  const card: ReplyCard = {
    phase: "waiting",
    text: "Choose",
    trackId: "decision-0123456789abcdef",
    create: true,
    decision: {
      labels: ["Run", "Wait"],
      code: "0123456789abcdef",
      title: "Run now?",
      freeform: true,
    },
  };
  const opened = cardRequest(card, "create", "app", "staff");
  expect(opened).toHaveProperty("callbackType", "STREAM");
  expect(JSON.parse(opened.a2uiMessages[1] ?? "{}").updateDataModel.value.command).toContain(
    "/reply 0123456789abcdef",
  );
  const retry = cardRequest({ ...card, create: false }, "rev", "app", "staff");
  expect(retry.a2uiMessages).toHaveLength(1);
  expect(retry.a2uiMessages[0]).not.toContain("choice");
  const result = cardRequest(
    {
      ...card,
      create: false,
      phase: "completed",
      text: "Answer recorded.",
      decision: { closed: true },
    },
    "closed",
    "app",
    "staff",
  );
  expect(result.a2uiMessages).toHaveLength(1);
  expect(JSON.parse(result.a2uiMessages[0] ?? "{}").updateDataModel.value).toEqual({
    body: "Answer recorded.",
    open: false,
    closed: true,
  });
});
