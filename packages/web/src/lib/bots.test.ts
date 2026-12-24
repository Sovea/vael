import type { BotConnection, BotPairing } from "@vael/shared";
import { describe, expect, it } from "vitest";
import { qrGeometry } from "./bot-qr.js";
import {
  approvePairing,
  canTestChat,
  chatState,
  groupGuidance,
  pairingFeedback,
  remainingTime,
  replaceConnection,
} from "./bots.js";

const policy = { readOnly: true, initialRepos: [] };
const pending: BotPairing = {
  owner: { tenant: "enterprise-1", sender: "a1", name: "Ada" },
  chat: { id: "group:example=", kind: "group", name: "Development" },
  requestId: "req-1",
  expiresAt: 1000,
};
const draft: BotConnection = {
  id: "bot-1",
  channel: "dingtalk",
  clientId: "ding-1",
  label: "Assistant",
  status: "online",
  reused: false,
  policy,
  chats: [],
  pending,
};

describe("bot settings", () => {
  it("only reports missing receipts for the visible request", () => {
    const pairingDelivery = {
      requestId: pending.requestId,
      chatId: pending.chat.id,
      stage: "pending",
      status: "failed",
    } as const;
    expect(pairingFeedback({ ...draft, pairingDelivery })?.failed).toBe(true);
    expect(
      pairingFeedback({ ...draft, pairingDelivery: { ...pairingDelivery, status: "sent" } }),
    ).toBeUndefined();
    expect(
      pairingFeedback({ ...draft, pairingDelivery, pending: { ...pending, requestId: "new" } }),
    ).toBeUndefined();
  });
  it("distinguishes readiness from delivery and only offers a test for the active chat", () => {
    const chat = { ...pending.chat, paused: false };
    const bot = { ...draft, pending: undefined, owner: pending.owner, chats: [chat] };
    const pairingDelivery = {
      requestId: pending.requestId,
      chatId: chat.id,
      stage: "approved",
      status: "failed",
    } as const;
    expect(
      pairingFeedback({ ...bot, pairingDelivery: { ...pairingDelivery, status: "waiting" } })
        ?.message,
    ).toContain("Waiting for the gateway");
    expect(pairingFeedback({ ...bot, pairingDelivery })?.testChatId).toBe(chat.id);
    expect(pairingFeedback({ ...bot, pairingDelivery, chats: [] })).toBeUndefined();
    expect(
      pairingFeedback({ ...bot, pairingDelivery, status: "reconnecting" })?.testChatId,
    ).toBeUndefined();
    expect(
      pairingFeedback({
        ...bot,
        pairingDelivery,
        chats: [{ ...chat, health: { state: "absent" } }],
      })?.testChatId,
    ).toBeUndefined();
  });
  it("separates app status, group evidence, manual pause and test eligibility", () => {
    const chat = { ...pending.chat, paused: false };
    expect(chatState(chat, false)).toBe("unverified");
    expect(chatState({ ...chat, kind: "direct" }, false)).toBe("direct");
    expect(canTestChat(chat)).toBe(true);
    for (const state of ["absent", "awaiting_mention", "delivery_issue", "available"] as const) {
      const group = { ...chat, health: { state } };
      expect(chatState(group, false)).toBe(state);
      expect(chatState(group, true)).toBe("paused");
      expect(canTestChat(group)).toBe(state === "available" || state === "delivery_issue");
      expect(canTestChat({ ...group, paused: true })).toBe(false);
    }
    expect(groupGuidance({ state: "absent" })).toContain("same group");
    expect(groupGuidance({ state: "awaiting_mention" })).toContain("mention");
    expect(groupGuidance({ state: "delivery_issue", issue: "permission" })).toContain(
      "permissions",
    );
  });
  it("sends an execution policy only for a new managed grant", () => {
    const edited = { readOnly: false, initialRepos: ["repo-1"] };
    const approve = { action: "approve", requestId: "req-1" };
    expect(approvePairing(draft, "req-1", edited, 999)).toEqual({ ...approve, policy: edited });
    expect(approvePairing({ ...draft, reused: true }, "req-1", edited, 999)).toEqual(approve);
    expect(approvePairing({ ...draft, owner: pending.owner }, "req-1", edited, 999)).toEqual(
      approve,
    );
  });
  it("never approves a replaced or expired request", () => {
    expect(approvePairing(draft, "req-2", policy, 999)).toBeNull();
    expect(approvePairing(draft, "req-1", policy, 1000)).toBeNull();
    expect(approvePairing({ ...draft, pending: undefined }, "req-1", policy, 999)).toBeNull();
  });
  it("removes claimed grants while preserving other connections across updates", () => {
    const other = { ...draft, id: "second" };
    const grant = { id: "grant", label: "Legacy", policy };
    const list = { connections: [other], reusable: [grant], scanAvailable: true };
    const updated = { ...draft, grantId: grant.id, reused: true };
    const next = replaceConnection(list, draft.id, updated);
    expect(next.connections).toEqual([updated, other]);
    expect(next.reusable).toEqual([]);
    expect(next.scanAvailable).toBe(true);
    expect(replaceConnection(next, draft.id, null).connections).toEqual([other]);
    expect(list.connections).toEqual([other]);
  });
  it("distinguishes the final second from an expired pairing code", () => {
    expect(remainingTime(60000, 0)).toBe("1:00");
    expect(remainingTime(60000, 59999)).toBe("0:01");
    expect(remainingTime(60000, 60000)).toBeNull();
  });
});
describe("bot registration code", () => {
  it("renders only QR geometry and retains a four-module quiet zone", () => {
    const code = qrGeometry("https://example.org/verify?input=<img>&token=private");
    if (!code) throw new Error("Expected QR geometry.");
    expect(code.path).toMatch(/^(M\d+ \d+h1v1h-1z)+$/);
    expect(code.path.startsWith("M4 4h1v1h-1z")).toBe(true);
    const points = [...code.path.matchAll(/M(\d+) (\d+)/g)].flatMap(([, x, y]) => [
      Number(x),
      Number(y),
    ]);
    expect(Math.min(...points)).toBe(4);
    expect(Math.max(...points)).toBe(code.size - 5);
  });
  it("handles missing and oversized registration URLs without breaking setup", () => {
    expect(qrGeometry("")).toBeNull();
    expect(qrGeometry("a".repeat(4097))).toBeNull();
    expect(qrGeometry("a".repeat(4096))).toBeNull();
  });
});
