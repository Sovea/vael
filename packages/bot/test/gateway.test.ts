import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  BotResponse,
  IntegrationCommand,
  IntegrationEvent,
  IntegrationLive,
  IntegrationPermission,
  IntegrationReceipt,
} from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type Address,
  CardRejected,
  type Channel,
  type Delivery,
  Gateway,
  GroupDeliveryError,
  HubError,
  hubOrigin,
  type Incoming,
  type Integration,
  type Membership,
} from "../src/index.js";

const address = { tenant: "a", sender: "owner", conversation: "dm" };

class StubHub implements Integration {
  identity = "hub/pilot";
  events: IntegrationEvent[] = [];
  deletedTaskIds?: string[];
  permissions: IntegrationPermission[] = [];
  live: IntegrationLive[] = [];
  commands: IntegrationCommand[] = [];
  upload = vi.fn(async () => "upload");
  poll = vi.fn<Integration["poll"]>(async (after, live) => ({
    live: live ? this.live : undefined,
    events: this.events.slice(after),
    deletedTaskIds: this.deletedTaskIds,
    cursor: this.events.length,
    hasMore: false,
    permissions: this.permissions,
  }));
  execute = vi.fn(async (command: IntegrationCommand): Promise<IntegrationReceipt> => {
    this.commands.push(command);
    const taskId = command.taskId ?? `task${this.commands.length}`;
    const turnId = `turn${this.commands.length}`;
    const runId = `run${this.commands.length}`;
    if (command.kind === "submit") {
      this.events.push({
        kind: "turn.started",
        seq: this.events.length + 1,
        actorId: command.actorId,
        taskId,
        turnId,
        runId,
        requestId: command.requestId,
      });
    }
    return { taskId, turnId, runId, status: command.kind === "submit" ? "accepted" : "answered" };
  });
  origin() {
    const event = this.events[0];
    if (!event) throw new Error("Expected a started turn");
    const { actorId, turnId, taskId, runId } = event;
    return { actorId, turnId, taskId, runId };
  }
  finish() {
    this.events.push({
      ...this.origin(),
      seq: this.events.length + 1,
      kind: "turn.completed",
      text: "The result",
    });
  }
}

class StubChannel implements Channel {
  installation = "test";
  capabilities = { buttons: true, replies: true };
  renderCard?: Channel["renderCard"];
  renderReply?: Channel["renderReply"];
  presentation?: Channel["presentation"];
  allows?: (address: Address) => boolean;
  groups?: () => Address[];
  checkMembership = vi.fn(async (_to: Address): Promise<Membership> => "present");
  forgetGroup = vi.fn();
  deliveries: Delivery[] = [];
  start = vi.fn(async () => {});
  stop = vi.fn();
  send = vi.fn(async (_to: Address, message: Delivery) => {
    this.deliveries.push(message);
    return { messageId: `sent${this.deliveries.length}` };
  });
  download = vi.fn(async () => new Blob(["data"]));
}

describe("Standalone gateway", () => {
  let dir: string, database: string;
  let hub: StubHub, channel: StubChannel, gateway: Gateway;
  let seq: number;
  function send(text: string, fields: Partial<Incoming> = {}) {
    gateway.accept({ address, messageId: String(++seq), text, ...fields });
  }
  function reopen() {
    gateway.close();
    gateway = new Gateway({ hub, channel, database });
  }
  function reopenWithAccess(...conversations: string[]) {
    channel = new StubChannel();
    channel.allows = ({ conversation }) => conversations.includes(conversation);
    reopen();
  }
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "gateway-"));
    database = path.join(dir, "state.sqlite");
    seq = 0;
    hub = new StubHub();
    channel = new StubChannel();
    gateway = new Gateway({ hub, channel, database });
  });
  afterEach(async () => {
    vi.useRealTimers();
    gateway.close();
    await rm(dir, { recursive: true, force: true });
  });

  const group = { ...address, conversation: "group:a" };
  const other = { ...address, conversation: "group:b" };
  const report = vi.fn();
  function trackGroups() {
    gateway.close();
    channel.groups = () => [group, other];
    report.mockClear();
    gateway = new Gateway({ hub, channel, database, onChatHealth: report });
  }

  describe("Editable replies", () => {
    let response: BotResponse;
    const status = vi.fn();
    beforeEach(async () => {
      response = { format: "auto", streaming: "auto", progress: true };
      vi.useFakeTimers();
      status.mockClear();
      channel.groups = () => [group];
      channel.renderCard = ({ source: text }) => ({ text, format: "markdown" });
      channel.renderReply = ({ source: text }) => [
        { text: text.slice(0, 4) },
        { text: text.slice(4) },
      ];
      gateway.close();
      gateway = new Gateway({
        hub,
        channel,
        database,
        onCardStatus: status,
        response: () => response,
      });
      send("Please review", { address: group });
      await gateway.tick();
      hub.live = [{ ...hub.origin(), startedAt: Date.now(), state: "working" }];
    });
    function advance() {
      vi.advanceTimersByTime(1100);
      return gateway.tick();
    }
    const table = "|Name|Result|\n|--|--|\n|Test|Passed|";
    function complete(text: string) {
      hub.events.push({
        ...hub.origin(),
        kind: "turn.completed",
        seq: 2,
        text,
        activity: [{ kind: "read", status: "completed" }],
      });
    }
    it.each(["auto", "off"] as const)(
      "creates a rich result without a preview with streaming %s",
      async (streaming) => {
        response.streaming = streaming;
        channel.presentation = () => ({ editable: false, tables: true, details: true });
        await advance();
        expect(channel.deliveries).toHaveLength(0);
        complete(table);
        await gateway.tick();
        expect(channel.deliveries).toHaveLength(1);
        expect(channel.deliveries[0]?.card).toMatchObject({
          create: true,
          phase: "completed",
          activity: [{ kind: "read", status: "completed" }],
          blocks: [{ kind: "table", columns: ["Name", "Result"], rows: [["Test", "Passed"]] }],
        });
      },
    );
    it("never adds a card for a fast short answer", async () => {
      channel.presentation = () => ({ editable: true, tables: true, code: true });
      channel.renderReply = ({ source }) => [{ text: source }];
      complete("Yes.");
      await gateway.tick();
      expect(channel.deliveries).toEqual([expect.objectContaining({ text: "Yes." })]);
      expect(channel.deliveries[0]).not.toHaveProperty("card");
    });
    it("honors plain replies even with native tables and respects per-chat edit support", async () => {
      response.format = "plain";
      channel.presentation = (to) => ({
        editable: to.conversation === address.conversation,
        tables: true,
      });
      await advance();
      complete(table);
      await gateway.tick();
      expect(channel.deliveries.map((m) => m.text).join("")).toBe(table);
      expect(channel.deliveries.every((m) => !m.card)).toBe(true);
    });
    it("reserves a final-only card before sending, recovers by update and omits progress", async () => {
      vi.useFakeTimers();
      response.progress = false;
      channel.presentation = () => ({ editable: true, tables: true, details: true });
      channel.send.mockRejectedValueOnce(new Error("lost response"));
      complete(table);
      await gateway.tick();
      reopen();
      await advance();
      const [post, put] = channel.send.mock.calls.map(([, d]) => d);
      expect(post?.card?.create).toBe(true);
      expect(post?.card?.activity).toBeUndefined();
      expect(put?.id).toBe(post?.id);
      expect(put?.card?.trackId).toBe(post?.card?.trackId);
      expect(put?.card?.create).toBeFalsy();
      expect(channel.deliveries).toHaveLength(1);
    });
    it("does not post a new card after a definite refusal and sends all fallback chunks", async () => {
      channel.presentation = () => ({ editable: true, tables: true });
      channel.send.mockRejectedValueOnce(new CardRejected("permission"));
      complete(table);
      await gateway.tick();
      await gateway.tick();
      expect(channel.deliveries.map((m) => m.text).join("")).toBe(table);
      expect(channel.send).toHaveBeenCalledTimes(3);
      expect(status).toHaveBeenCalledWith("permission");
    });
    it("updates one card through a resume and restart, then discards multipart backups atomically", async () => {
      await gateway.tick();
      expect(channel.deliveries).toEqual([]);
      await advance();
      const trackId = channel.deliveries[0]?.card?.trackId;
      expect(trackId).toBeTruthy();
      expect(status).toHaveBeenCalledWith("available");
      await advance();
      expect(channel.deliveries).toHaveLength(1);
      hub.live = [{ ...hub.origin(), startedAt: 1, state: "waiting", text: "hidden" }];
      await advance();
      reopen();
      hub.live = [
        { ...hub.origin(), startedAt: 1, state: "writing", text: "The res", runId: "resume" },
      ];
      await advance();
      hub.finish();
      await gateway.tick();
      reopen();
      await advance();
      expect(channel.deliveries.map((row) => row.card?.trackId)).toEqual(Array(4).fill(trackId));
      expect(channel.deliveries.map((row) => row.card?.phase)).toEqual([
        "working",
        "waiting",
        "writing",
        "completed",
      ]);
      expect(channel.deliveries.map((row) => row.card?.create === true)).toEqual([
        true,
        false,
        false,
        false,
      ]);
      expect(channel.deliveries.at(-1)?.card?.text).toBe("The result");
      expect(JSON.stringify(channel.deliveries)).not.toContain("hidden");
    });
    it("does not stream mismatched, paused, removed or disabled turns", async () => {
      const valid = { ...hub.origin(), startedAt: 1, state: "writing", text: "partial" } as const;
      hub.live = [
        { ...valid, actorId: "wrong" },
        { ...valid, taskId: "wrong" },
        { ...valid, turnId: "wrong" },
      ];
      await advance();
      hub.live = [valid];
      response.streaming = "off";
      await advance();
      expect(hub.poll).toHaveBeenLastCalledWith(1, false);
      response.streaming = "auto";
      channel.allows = () => false;
      await advance();
      channel.allows = () => true;
      channel.checkMembership.mockResolvedValueOnce("absent");
      await gateway.groups.check(group);
      await advance();
      hub.finish();
      await advance();
      expect(channel.send).not.toHaveBeenCalled();
    });
    it("closes the current preview once when the Hub deletes a task before settlement", async () => {
      await advance();
      const trackId = channel.deliveries[0]?.card?.trackId;
      expect(trackId).toBeTruthy();
      hub.deletedTaskIds = ["task1"];
      hub.live = [];
      await advance();
      reopen();
      await advance();
      expect(channel.deliveries).toHaveLength(2);
      expect(channel.deliveries[1]?.card).toMatchObject({ trackId, phase: "cancelled" });
    });

    it("streams replacement text on one card with progress hidden and still closes it", async () => {
      response.progress = false;
      await advance();
      expect(channel.send).not.toHaveBeenCalled();
      hub.live = [{ ...hub.origin(), startedAt: 1, state: "writing", text: "partial" }];
      await advance();
      hub.live = [{ ...hub.origin(), startedAt: 1, state: "tools" }];
      await advance();
      expect(channel.deliveries.at(-1)?.card).toMatchObject({
        create: false,
        phase: "tools",
        text: "",
      });
      await advance();
      hub.live = [{ ...hub.origin(), startedAt: 1, state: "writing", text: "replacement" }];
      await advance();
      response.streaming = "off";
      hub.events.push({ ...hub.origin(), kind: "turn.cancelled", seq: 2, text: "private" });
      await advance();
      expect(channel.deliveries.map((m) => m.card?.text)).toEqual([
        "partial",
        "",
        "replacement",
        "Stopped.",
      ]);
      expect(new Set(channel.deliveries.map((m) => m.card?.trackId)).size).toBe(1);
      expect(channel.deliveries.at(-1)?.card?.phase).toBe("cancelled");
    });

    it("watches only active replies and refreshes deferred text at the card deadline", async () => {
      const rev = "next";
      hub.poll.mockImplementation(async (after, live) => ({
        cursor: after,
        live: live ? hub.live : undefined,
        events: [],
        permissions: [],
        hasMore: false,
        liveRevision: rev,
      }));
      const initial = await gateway.tick("");
      expect(initial?.due).toBe(Date.now() + 1000);
      vi.advanceTimersByTime(1000);
      const ready = await gateway.tick("");
      expect(ready).toEqual({ revision: rev, due: Infinity });
      hub.live = [{ ...hub.origin(), startedAt: 1, state: "writing", text: "First" }];
      const deferred = await gateway.tick(ready?.revision);
      expect(hub.poll).toHaveBeenLastCalledWith(1, true, rev);
      expect(deferred?.due).toBe(Date.now() + 900);
      expect(channel.deliveries).toHaveLength(1);
      vi.advanceTimersByTime(900);
      await gateway.tick("");
      expect(channel.deliveries.at(-1)?.card?.text).toBe("First");
      response.streaming = "off";
      expect(await gateway.tick(rev)).toBeUndefined();
      expect(hub.poll).toHaveBeenLastCalledWith(1, false);
    });
    it("backs off after card scope denial without marking the group unavailable", async () => {
      channel.send.mockRejectedValueOnce(new CardRejected("permission"));
      await advance();
      await advance();
      expect(status).toHaveBeenCalledWith("permission");
      expect(hub.poll).toHaveBeenLastCalledWith(1, false);
      expect(channel.checkMembership).not.toHaveBeenCalled();
      hub.finish();
      await advance();
      expect(channel.deliveries.map((row) => row.text)).toEqual(["The ", "result"]);
      expect(channel.deliveries.every((row) => !row.card)).toBe(true);
    });
    it("reuses the update ID on an unconfirmed live retry but advances it for later transitions", async () => {
      await advance();
      hub.live = [{ ...hub.origin(), startedAt: 1, state: "tools" }];
      channel.send.mockRejectedValueOnce(new Error("timeout"));
      await advance();
      reopen();
      vi.advanceTimersByTime(5000);
      await gateway.tick();
      hub.live = [{ ...hub.origin(), startedAt: 1, state: "working" }];
      await advance();
      hub.live = [{ ...hub.origin(), startedAt: 1, state: "tools" }];
      await advance();
      const calls = channel.send.mock.calls.map(([, message]) => message);
      expect(calls).toHaveLength(5);
      expect(calls[2]).toEqual(calls[1]);
      expect(calls[4]?.id).not.toBe(calls[1]?.id);
    });
    it("settles an oversized answer with a first segment on the card and delivers every suffix once", async () => {
      await advance();
      channel.renderCard = ({ source: text }) =>
        text.length > 5 ? undefined : { text, format: "markdown" };
      hub.finish();
      await advance();
      reopen();
      await advance();
      const [, first, last] = channel.deliveries;
      expect(channel.deliveries).toHaveLength(3);
      expect(first?.card).toMatchObject({ phase: "completed", text: "The " });
      expect(last).not.toHaveProperty("card");
      expect(last?.text).toBe("result");
    });
    it("only retries an uncertain terminal update with the same ID across restarts", async () => {
      channel.send.mockRejectedValueOnce(new Error("unknown create"));
      await advance();
      reopen();
      hub.finish();
      channel.send.mockRejectedValueOnce(new Error("unknown update"));
      await advance();
      reopen();
      await advance();
      const calls = channel.send.mock.calls.map(([, message]) => message);
      expect(calls).toHaveLength(3);
      expect(calls[0]?.card?.create).toBe(true);
      expect(calls[1]?.card?.trackId).toBe(calls[0]?.card?.trackId);
      expect(calls[1]?.card?.create).toBeFalsy();
      expect(calls[2]).toEqual(calls[1]);
    });
    it("sends all fallback parts exactly once when a reserved card is absent", async () => {
      await advance();
      channel.send.mockRejectedValueOnce(new CardRejected("missing"));
      hub.finish();
      await advance();
      reopen();
      await advance();
      expect(channel.deliveries.slice(1).map((row) => row.text)).toEqual(["The ", "result"]);
    });
  });

  describe("Decision cards", () => {
    async function ask(to = address) {
      channel.presentation = (to) => ({
        editable: true,
        decisions:
          to.conversation === address.conversation
            ? { maxChoices: 6, maxLabelLength: 64 }
            : undefined,
      });
      send("Check", { address: to });
      await gateway.tick();
      hub.events.push({
        ...hub.origin(),
        kind: "decision.requested",
        seq: 2,
        decisionId: "verify",
        title: "Which check?",
        options: [
          { id: "db", label: "Database" },
          { id: "unit", label: "Unit tests" },
        ],
        allowFreeform: true,
      });
      await gateway.tick();
      const message = channel.deliveries[0];
      if (!message?.action) throw new Error("Expected a decision");
      return message.action.code;
    }
    it("allows a single choice after restart and closes the original card upon confirmation", async () => {
      const code = await ask();
      expect(channel.deliveries[0]?.card).toMatchObject({
        create: true,
        trackId: `decision-${code}`,
        decision: { labels: ["Database", "Unit tests"], freeform: true },
      });
      reopen();
      const choice = { action: { code, choice: 2, decisionOnly: true }, messageId: "choice" };
      send("", { ...choice, address: group });
      send("", choice);
      send("", choice);
      await gateway.tick();
      expect(hub.commands.slice(1)).toMatchObject([
        { kind: "decide", decisionId: "verify", optionId: "unit" },
      ]);
      expect(channel.deliveries.at(-1)?.card).toMatchObject({
        trackId: `decision-${code}`,
        text: "Selected “Unit tests”.",
        phase: "completed",
        decision: { closed: true },
      });
      send(`/answer ${code} 1`);
      await gateway.tick();
      expect(hub.commands).toHaveLength(2);
    });
    it("closes the controls without sending an extra waiting or deleted message", async () => {
      const code = await ask();
      channel.renderCard = ({ source }) => ({ text: source });
      hub.live = [{ ...hub.origin(), state: "waiting", startedAt: 1 }];
      await gateway.tick();
      expect(channel.deliveries).toHaveLength(1);
      hub.deletedTaskIds = ["task1"];
      await gateway.tick();
      expect(channel.deliveries).toHaveLength(2);
      expect(channel.deliveries[1]?.card).toMatchObject({
        trackId: `decision-${code}`,
        phase: "cancelled",
        decision: { closed: true },
      });
    });
    it("locks a card on an external answer and refuses stale actions", async () => {
      const code = await ask();
      hub.events.push({ ...hub.origin(), kind: "decision.answered", seq: 3, decisionId: "verify" });
      await gateway.tick();
      expect(channel.deliveries[1]?.card?.decision).toEqual({ closed: true });
      send("", { action: { code, choice: 1, decisionOnly: true } });
      await gateway.tick();
      expect(hub.commands).toHaveLength(1);
    });
    it("does not issue decision cards to groups and only accepts their command fallback", async () => {
      const code = await ask(group);
      expect(channel.deliveries[0]?.card).toBeUndefined();
      send("", { address: group, action: { code, choice: 1, decisionOnly: true } });
      await gateway.tick();
      expect(hub.commands).toHaveLength(1);
      send(`/answer ${code} 1`, { address: group });
      await gateway.tick();
      expect(hub.commands.at(-1)).toMatchObject({ kind: "decide", optionId: "db" });
    });
    it("keeps commands usable when cards are rejected without issuing a later close", async () => {
      channel.send.mockRejectedValueOnce(new CardRejected("permission"));
      const code = await ask();
      expect(channel.deliveries[0]?.card).toBeUndefined();
      send("", { action: { code, choice: 1, decisionOnly: true } });
      await gateway.tick();
      expect(hub.commands).toHaveLength(1);
      send(`/reply ${code} Later`);
      await gateway.tick();
      expect(hub.commands.at(-1)).toMatchObject({ kind: "decide", answerText: "Later" });
      expect(channel.deliveries.every((m) => !m.card)).toBe(true);
    });
  });

  it("retires old messages and controls even after restart and a fresh owner mention", async () => {
    trackGroups();
    send("Keep this topic", { address: group, messageId: "first" });
    await gateway.tick();
    send("Old follow-up", { address: group });
    send("/tasks", { address: group });
    send("Still here", { address: other });
    channel.checkMembership.mockResolvedValueOnce("absent");
    await gateway.groups.check(group);
    expect(channel.forgetGroup).toHaveBeenCalledWith(group);
    expect(report).toHaveBeenLastCalledWith(
      group.conversation,
      expect.objectContaining({ state: "absent", lastConfirmedAt: expect.any(Number) }),
    );
    trackGroups();
    await gateway.groups.check(group);
    expect(report).toHaveBeenLastCalledWith(
      group.conversation,
      expect.objectContaining({ state: "awaiting_mention" }),
    );
    const test = { id: "test", text: "test" };
    send("Retry", { address: group, messageId: "first" });
    send("Late callback", { address: group, sentAt: 1 });
    await expect(gateway.groups.send(group, test)).rejects.toThrow();
    await gateway.tick();
    expect(hub.commands.map((c) => c.kind === "submit" && c.prompt)).toEqual([
      "Keep this topic",
      "Still here",
    ]);
    expect(channel.deliveries).toEqual([]);

    send("Resume", { address: group });
    expect(report).toHaveBeenLastCalledWith(
      group.conversation,
      expect.objectContaining({ state: "available" }),
    );
    hub.permissions = [{ ...hub.origin(), permissionId: "old", toolTitle: "Old", options: [] }];
    await gateway.tick();
    hub.finish();
    await gateway.tick();
    await gateway.tick();
    expect(hub.commands.at(-1)).toMatchObject({ taskId: "task1", prompt: "Resume" });
    expect(channel.deliveries.map((d) => d.text)).toEqual([
      "Queued for the next turn. Use /withdraw to remove the last follow-up.",
    ]);
    const current = hub.events.at(-1);
    if (current?.kind !== "turn.started") throw new Error("Expected admission");
    hub.events.push({
      ...current,
      seq: hub.events.length + 1,
      kind: "turn.completed",
      text: "Current result",
    });
    await gateway.tick();
    expect(channel.deliveries.at(-1)?.text).toBe("Current result");
  });

  it("does not revive an attachment or late Hub receipt after removal", async () => {
    trackGroups();
    channel.checkMembership.mockResolvedValue("absent");
    hub.upload.mockImplementationOnce(async () => {
      await gateway.groups.check(group);
      return "retired";
    });
    send("Old attachment", { address: group, media: { reference: "ref", name: "note.txt" } });
    await gateway.tick();
    expect(hub.commands).toEqual([]);
    send("Continue", { address: group });
    await gateway.tick();
    hub.finish();
    await gateway.tick();
    const execute = hub.execute.getMockImplementation();
    if (!execute) throw new Error("Missing execute");
    hub.execute.mockImplementationOnce(async (command) => {
      const receipt = await execute(command);
      await gateway.groups.check(group);
      send("New", { address: group });
      return receipt;
    });
    send("Gone", { address: group });
    await gateway.tick();
    const old = hub.events.at(-1);
    if (old?.kind !== "turn.started") throw new Error("Expected admission");
    hub.events.push({
      ...old,
      seq: hub.events.length + 1,
      kind: "turn.completed",
      text: "Late result",
    });
    await gateway.tick();
    expect(channel.deliveries.map((d) => d.text)).toEqual(["The result"]);
    expect(hub.commands.at(-1)).toMatchObject({ taskId: "task1", prompt: "New" });
  });

  it("discards stale checks after pause, reauthorization or a newer mention", async () => {
    trackGroups();
    for (const pause of [true, false]) {
      const deferred = Promise.withResolvers<Membership>();
      channel.checkMembership.mockReturnValueOnce(deferred.promise);
      const check = gateway.groups.check(group);
      if (pause) {
        channel.groups = () => [];
        gateway.groups.sync();
        channel.groups = () => [group];
        gateway.groups.sync();
      } else send("Hello", { address: group });
      deferred.resolve("absent");
      expect(await check).toBe(false);
    }
    expect(channel.forgetGroup).not.toHaveBeenCalled();
    await gateway.tick();
    expect(hub.commands).toHaveLength(1);
  });

  it("keeps a permission failure local to the group and never treats it as removal", async () => {
    trackGroups();
    channel.checkMembership.mockResolvedValueOnce("permission");
    channel.send.mockRejectedValueOnce(new GroupDeliveryError("permission"));
    send("Hello", { address: group });
    await gateway.tick();
    hub.finish();
    await gateway.tick();
    send("Another task", { address: other });
    await gateway.tick();
    expect(report).toHaveBeenCalledWith(
      group.conversation,
      expect.objectContaining({
        state: "delivery_issue",
        issue: "permission",
        checkIssue: "permission",
      }),
    );
    expect(channel.forgetGroup).not.toHaveBeenCalled();
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(hub.commands).toHaveLength(2);
    await gateway.groups.check(group);
    expect(report).toHaveBeenLastCalledWith(
      group.conversation,
      expect.objectContaining({ state: "delivery_issue" }),
    );
  });

  it("drops all remaining parts on a permanent group delivery error", async () => {
    Object.assign(channel.capabilities, { maxTextBytes: 4 });
    trackGroups();
    send("Hello", { address: group });
    await gateway.tick();
    channel.send.mockRejectedValueOnce(new GroupDeliveryError("restricted"));
    hub.finish();
    await gateway.tick();
    await gateway.tick();
    expect(channel.send).toHaveBeenCalledTimes(1);
    expect(channel.deliveries).toHaveLength(0);
    expect(report).toHaveBeenLastCalledWith(
      group.conversation,
      expect.objectContaining({ state: "delivery_issue", issue: "restricted" }),
    );
  });

  it("bounds temporary group failures and recognizes a disbanded group without querying", async () => {
    vi.useFakeTimers();
    trackGroups();
    send("Hello", { address: group });
    await gateway.tick();
    channel.send.mockRejectedValue(new GroupDeliveryError("transient"));
    hub.finish();
    for (let i = 0; i < 10; i++) {
      await gateway.tick();
      vi.advanceTimersByTime(300_000);
    }
    expect(channel.send).toHaveBeenCalledTimes(8);
    expect(channel.checkMembership).not.toHaveBeenCalled();
    channel.send.mockRejectedValueOnce(new GroupDeliveryError("disbanded"));
    send("/tasks", { address: group });
    await gateway.tick();
    expect(channel.forgetGroup).toHaveBeenCalledWith(group);
    expect(report).toHaveBeenLastCalledWith(
      group.conversation,
      expect.objectContaining({ state: "absent", issue: "disbanded" }),
    );
    expect(channel.checkMembership).not.toHaveBeenCalled();
  });

  it("checks one quiet group at a time, backs off on denied access and keeps manual checks available", async () => {
    vi.useFakeTimers();
    trackGroups();
    channel.checkMembership.mockResolvedValueOnce("permission");
    await gateway.groups.probe();
    expect(channel.checkMembership).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    await gateway.groups.probe();
    await vi.advanceTimersByTimeAsync(60_000);
    await gateway.groups.probe();
    expect(channel.checkMembership.mock.calls).toEqual([[group], [other]]);
    await vi.advanceTimersByTimeAsync(31 * 60_000);
    await gateway.groups.probe();
    expect(channel.checkMembership.mock.calls).toEqual([[group], [other], [other]]);
    await gateway.groups.check(group);
    expect(channel.checkMembership).toHaveBeenCalledTimes(4);
    expect(channel.send).not.toHaveBeenCalled();
  });

  it("delivers only the original answer for each ordinary turn, including after restart", async () => {
    send("How did the test go?");
    await gateway.tick();
    expect(channel.deliveries).toEqual([]);
    hub.finish();
    await gateway.tick();
    reopen();
    send("What failed?");
    await gateway.tick();
    const second = hub.events.at(-1);
    if (second?.kind !== "turn.started") throw new Error("Expected the second turn");
    const text = "#1 matters here\n\n> a real quote";
    hub.events.push({ ...second, kind: "turn.completed", seq: 4, text });
    await gateway.tick();
    await gateway.tick();
    expect(hub.commands[1]).toMatchObject({ taskId: "task1", prompt: "What failed?" });
    expect(channel.deliveries.map((d) => d.text)).toEqual(["The result", text]);
  });

  it("drops deleted topics and queued work without redirecting old references after restart", async () => {
    send("First");
    await gateway.tick();
    send("Queued");
    await gateway.tick();
    hub.deletedTaskIds = ["task1"];
    await gateway.tick();
    hub.deletedTaskIds = undefined;
    reopen();
    send("New message");
    await gateway.tick();
    send("#1 Stale");
    send("Quoted", { replyTo: "sent1" });
    send("/status");
    send("/tasks");
    await gateway.tick();
    expect(hub.commands).toMatchObject([{ prompt: "First" }, { prompt: "New message" }]);
    expect(hub.commands[1]?.taskId).toBeUndefined();
    expect(channel.deliveries.at(-2)?.text).toContain("0 waiting");
    expect(channel.deliveries.at(-1)?.text).toBe("* #2 New message · running");
  });

  it("starts a new topic without an empty task and preserves the selection on a late answer", async () => {
    send("First");
    await gateway.tick();
    send("/new");
    await gateway.tick();
    expect(hub.commands).toHaveLength(1);
    send("Next");
    await gateway.tick();
    expect(hub.commands[1]?.taskId).toBeUndefined();
    hub.finish();
    await gateway.tick();
    expect(channel.deliveries.at(-1)?.text).toContain("Earlier topic");
    send("/status");
    await gateway.tick();
    expect(channel.deliveries.at(-1)?.text).toContain("#2 Next");
    send("\u6362\u4e2a\u8bdd\u9898\uff0cReview the release");
    await gateway.tick();
    expect(hub.commands[2]).toMatchObject({ prompt: "Review the release" });
    expect(hub.commands[2]?.taskId).toBeUndefined();
  });

  it("never replays dropped follow-ups or sends a rejected retry to a previous topic", async () => {
    send("First");
    await gateway.tick();
    hub.execute.mockRejectedValueOnce(new HubError(400, "lead_unconfigured"));
    send("/new Rejected");
    send("Waiting");
    await gateway.tick();
    expect(channel.deliveries.at(-1)?.text).toContain("follow-ups were not sent");
    send("#2 Not a retry");
    send("Retry");
    await gateway.tick();
    expect(hub.commands.map((c) => c.kind === "submit" && c.prompt)).toEqual(["First", "Retry"]);
    expect(hub.commands[1]?.taskId).toBeUndefined();
  });

  it("keeps a newer selection when a previous first turn is rejected", async () => {
    hub.execute.mockRejectedValueOnce(new HubError(400, "lead_unconfigured"));
    send("First");
    send("/new Second");
    await gateway.tick();
    send("/status");
    await gateway.tick();
    expect(channel.deliveries.at(-1)?.text).toContain("#2 Second");
  });

  it.each([
    ["turn.failed", "failed"],
    ["turn.cancelled", "Stopped"],
    ["turn.completed", "without a text reply"],
  ] as const)("reports %s without quoting the prompt", async (kind, part) => {
    send("Original content");
    await gateway.tick();
    hub.events.push({ ...hub.origin(), kind, seq: 2, text: "" });
    await gateway.tick();
    expect(channel.deliveries).toHaveLength(1);
    expect(channel.deliveries[0]?.text).toContain(part);
    expect(channel.deliveries[0]?.text).not.toMatch(/#1|Original content/);
  });

  it("persists routing and deduplication before returning to the channel, including a provisional first task", async () => {
    send("First", { messageId: "one" });
    send("Queued");
    send("Withdraw this");
    send("/withdraw");
    send("/new Another");
    reopen();
    send("Duplicate", { messageId: "one" });
    await gateway.tick();
    expect(hub.commands).toMatchObject([{ prompt: "First" }, { prompt: "Another" }]);
    hub.finish();
    await gateway.tick();
    reopen();
    await gateway.tick();
    expect(hub.commands[2]).toMatchObject({ taskId: "task1", prompt: "Queued" });
    send("Current");
    send("/tasks");
    send("/status");
    await gateway.tick();
    expect(channel.deliveries.some((d) => d.text.includes("* #2 Another"))).toBe(true);
    expect(channel.deliveries.at(-1)?.text).toContain("#2 Another");
    expect(channel.deliveries.filter((d) => d.text.includes("The result"))).toHaveLength(1);
    expect(hub.commands).toHaveLength(3);
    if (process.platform !== "win32") expect((await stat(database)).mode & 0o077).toBe(0);
  });

  it("skips a full batch of blocked commands and resumes only previously accepted work", async () => {
    const group = { ...address, conversation: "group" };
    reopenWithAccess("dm", "group");
    send("File", { address: group, media: { reference: "ref", name: "note.txt" } });
    for (let i = 1; i < 32; i++) send(`/new Work ${i}`, { address: group });
    send("Direct");

    reopenWithAccess("dm");
    send("/new Ignored", { address: group });
    await gateway.tick();
    expect(hub.commands).toMatchObject([{ prompt: "Direct" }]);
    expect(channel.download).not.toHaveBeenCalled();
    expect(hub.upload).not.toHaveBeenCalled();

    reopenWithAccess("dm", "group");
    await gateway.tick();
    await gateway.tick();
    expect(hub.commands).toHaveLength(33);
    expect(hub.commands[1]).toMatchObject({ prompt: "File", attachmentIds: ["upload"] });
    expect(hub.commands.at(-1)).toMatchObject({ prompt: "Work 31" });
    expect(channel.download).toHaveBeenCalledExactlyOnceWith("ref");
    expect(hub.upload).toHaveBeenCalledTimes(1);
  });

  it("rechecks access if the channel restricts a conversation during a batch", async () => {
    const group = { ...address, conversation: "group" };
    reopenWithAccess("dm", "group");
    send("Direct");
    send("/status");
    send("File", { address: group, media: { reference: "ref", name: "note.txt" } });
    send("/tasks", { address: group });
    const execute = hub.execute.getMockImplementation();
    if (!execute) throw new Error("Missing mock");
    hub.execute.mockImplementationOnce(async (command) => {
      channel.allows = (to) => to.conversation === "dm";
      return execute(command);
    });
    await gateway.tick();
    expect(hub.commands).toMatchObject([{ prompt: "Direct" }]);
    expect(channel.download).not.toHaveBeenCalled();
    expect(channel.send).toHaveBeenCalledExactlyOnceWith(address, expect.anything());
  });

  it("pauses a queued result across restart without blocking other deliveries", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const group = { ...address, conversation: "group" };
    reopenWithAccess("dm", "group");
    send("First", { address: group });
    await gateway.tick();
    hub.finish();
    channel.send.mockRejectedValueOnce(new Error("offline"));
    await gateway.tick();
    const result = channel.send.mock.calls.at(-1)?.[1];
    expect(result?.text).toContain("The result");

    vi.setSystemTime(Date.now() + 2000);
    reopenWithAccess("dm");
    send("Direct");
    send("/status");
    await gateway.tick();
    await gateway.tick();
    expect(channel.send).toHaveBeenCalledExactlyOnceWith(address, expect.anything());

    reopenWithAccess("dm", "group");
    await gateway.tick();
    await gateway.tick();
    expect(channel.send).toHaveBeenCalledExactlyOnceWith(group, result);
  });

  it.each(["download", "upload"])(
    "respects a pause during %s and resumes a single upload",
    async (phase) => {
      send("Review", { media: { reference: "ref", name: "notes.txt" } });
      const pause = () => {
        channel.allows = () => false;
      };
      if (phase === "download")
        channel.download.mockImplementationOnce(async () => {
          pause();
          return new Blob(["data"]);
        });
      else
        hub.upload.mockImplementationOnce(async () => {
          pause();
          return "upload";
        });
      await gateway.tick();
      expect(hub.execute).not.toHaveBeenCalled();
      expect(hub.upload).toHaveBeenCalledTimes(phase === "download" ? 0 : 1);
      channel.allows = () => true;
      await gateway.tick();
      expect(hub.upload).toHaveBeenCalledTimes(1);
      expect(hub.commands).toMatchObject([{ prompt: "Review", attachmentIds: ["upload"] }]);
    },
  );

  it("resolves trusted replies within the originating conversation and rejects missing or conflicting references", async () => {
    send("First");
    await gateway.tick();
    hub.finish();
    await gateway.tick();
    send("/new Second");
    await gateway.tick();
    send("Wrong", { replyTo: "gone" });
    send("#2 Ambiguous", { replyTo: "sent1" });
    send("Foreign", { address: { ...address, sender: "other" }, replyTo: "sent1" });
    send("#1 Stolen", { address: { ...address, tenant: "other" } });
    send("Right", { replyTo: "sent1" });
    await gateway.tick();
    expect(hub.commands).toHaveLength(3);
    expect(hub.commands[2]).toMatchObject({ prompt: "Right", taskId: "task1" });
  });

  it.each([true, false])(
    "preserves the queued turn when Hub pause wins (local update pending %s)",
    async (pending) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      send("First");
      hub.execute.mockImplementationOnce(async () => {
        if (!pending) channel.allows = () => false;
        throw new HubError(403, pending ? "chat_inactive" : undefined);
      });
      await gateway.tick();
      expect(channel.send).not.toHaveBeenCalled();
      expect(hub.commands).toHaveLength(0);
      channel.allows = () => true;
      vi.setSystemTime(Date.now() + 3000);
      await gateway.tick();
      expect(hub.commands).toMatchObject([{ prompt: "First" }]);
      expect(hub.execute.mock.calls[0]?.[0]).toEqual(hub.execute.mock.calls[1]?.[0]);
    },
  );

  it("explains missing lead configuration and allows a new group task after setup", async () => {
    const group = { address: { ...address, conversation: "group" } };
    hub.execute.mockRejectedValueOnce(new HubError(400, "lead_unconfigured"));
    send("Hello", group);
    await gateway.tick();
    const text = channel.deliveries[0]?.text;
    expect(text).toContain("Default Lead Provider");
    expect(text).toContain("Settings → Providers → Defaults");
    expect(text).not.toContain("/new");
    expect(text).not.toMatch(/attachment|grant/);
    reopen();
    send("Hello again", group);
    await gateway.tick();
    expect(hub.commands).toMatchObject([{ prompt: "Hello again" }]);
  });

  it("guides recovery when the automatic provider is no longer available", async () => {
    hub.execute.mockRejectedValueOnce(new HubError(400, "lead_unavailable"));
    send("First");
    await gateway.tick();
    expect(channel.deliveries[0]?.text).toContain("machine and sign-in");
    send("Second");
    await gateway.tick();
    expect(hub.commands).toMatchObject([{ prompt: "Second" }]);
  });

  it("does not repeat arbitrary Hub error details in a chat", async () => {
    hub.execute.mockRejectedValueOnce(new HubError(409, "private-data"));
    send("First");
    await gateway.tick();
    expect(channel.deliveries[0]?.text).toContain("HTTP 409");
    expect(channel.deliveries[0]?.text).not.toContain("private-data");
  });

  it("restores a lost submit response via the request ID and keeps later events deliverable", async () => {
    const execute = hub.execute.getMockImplementation();
    if (!execute) throw new Error("Missing mock");
    hub.execute.mockImplementationOnce(async (cmd) => {
      await execute(cmd);
      hub.finish();
      throw new Error("Lost response");
    });
    send("Work", { media: { reference: "ref", name: "note.txt" } });
    await gateway.tick();
    reopen();
    await gateway.tick();
    expect(hub.upload).toHaveBeenCalledTimes(1);
    expect(hub.commands).toMatchObject([{ attachmentIds: ["upload"] }]);
    expect(channel.deliveries.filter((d) => d.text.includes("The result"))).toHaveLength(1);
  });

  it("serializes a busy target without delaying another task or sending an attachment twice", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    send("First");
    await gateway.tick();
    hub.finish();
    await gateway.tick();
    hub.execute.mockRejectedValueOnce(new HubError(409, "task_busy"));
    send("Next", { media: { reference: "ref", name: "note.txt" } });
    send("/new Other");
    await gateway.tick();
    expect(hub.commands).toMatchObject([{ prompt: "First" }, { prompt: "Other" }]);
    vi.setSystemTime(Date.now() + 4000);
    reopen();
    await gateway.tick();
    expect(hub.commands[2]).toMatchObject({
      prompt: "Next",
      taskId: "task1",
      attachmentIds: ["upload"],
    });
    expect(hub.upload).toHaveBeenCalledTimes(1);
  });

  it("pins actions to their owner and turn, bypasses queued text and invalidates old permissions", async () => {
    send("First");
    await gateway.tick();
    const origin = hub.origin();
    hub.permissions = [
      {
        ...origin,
        permissionId: "check",
        toolTitle: "Read",
        options: [{ id: "once", label: "Allow", kind: "allow_once" }],
      },
    ];
    hub.events.push({
      ...origin,
      kind: "decision.requested",
      seq: 2,
      decisionId: "dec",
      title: "Which?",
      options: [{ id: "a", label: "A" }],
      allowFreeform: true,
    });
    await gateway.tick();
    const decision = channel.deliveries[0]?.action?.code;
    const permission = channel.deliveries[1]?.action?.code;
    if (!permission || !decision) throw new Error("No action codes");
    send("ok");
    send(`/answer ${permission} 1`, { address: { ...address, sender: "stranger" } });
    send(`/answer ${permission} 2`);
    send("/stop");
    await gateway.tick();
    expect(hub.commands).toMatchObject([{ prompt: "First" }, { kind: "cancel", turnId: "turn1" }]);
    hub.permissions = [];
    await gateway.tick();
    send("", { action: { code: permission, choice: 1 } });
    send(`/reply ${decision} My choice`);
    await gateway.tick();
    expect(hub.commands.slice(2)).toMatchObject([
      { kind: "decide", decisionId: "dec", answerText: "My choice" },
    ]);
    send(`/answer ${decision} 1`);
    await gateway.tick();
    expect(hub.commands).toHaveLength(3);
  });

  it("recovers an unsent result after restart and refuses to release the outbox on revocation", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    send("First");
    await gateway.tick();
    channel.send.mockRejectedValueOnce(new Error("offline"));
    hub.finish();
    await gateway.tick();
    reopen();
    vi.setSystemTime(Date.now() + 2000);
    hub.poll.mockRejectedValueOnce(new HubError(401));
    await expect(gateway.tick()).rejects.toThrow("401");
    expect(channel.deliveries).toHaveLength(0);
    await gateway.tick();
    expect(channel.deliveries[0]?.text).toBe("The result");
  });

  it("checks for withdrawals that arrive between two submissions in the same cycle", async () => {
    send("First");
    await gateway.tick();
    hub.finish();
    await gateway.tick();
    send("/new Other");
    send("#1 Withdraw this");
    const execute = hub.execute.getMockImplementation();
    if (!execute) throw new Error("Missing mock");
    hub.execute.mockImplementationOnce(async (cmd) => {
      send("/use #1");
      send("/withdraw");
      return execute(cmd);
    });
    await gateway.tick();
    expect(hub.commands).toMatchObject([{ prompt: "First" }, { prompt: "Other" }]);
  });

  it("retries only the unsent UTF-8 parts of long results", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    Object.assign(channel.capabilities, { maxTextBytes: 32 });
    reopen();
    send("First");
    await gateway.tick();
    channel.deliveries = [];
    const sendPart = channel.send.getMockImplementation();
    if (!sendPart) throw new Error("Missing mock");
    channel.send
      .mockImplementationOnce(sendPart)
      .mockRejectedValueOnce(new Error("Lost connection"));
    const text = "😀".repeat(25);
    hub.events.push({ ...hub.origin(), seq: 2, kind: "turn.completed", text });
    await gateway.tick();
    expect(channel.deliveries).toHaveLength(1);
    reopen();
    vi.setSystemTime(Date.now() + 2000);
    await gateway.tick();
    const parts = channel.deliveries.map((d) => d.text);
    expect(parts.every((part) => Buffer.byteLength(part) <= 32)).toBe(true);
    expect(parts.join("")).toBe(text);
  });

  it("answers only the exact pending one-time permission even after switching tasks", async () => {
    send("First");
    await gateway.tick();
    hub.permissions = [
      {
        ...hub.origin(),
        permissionId: "once",
        toolTitle: "Read a file",
        options: [{ id: "deny", kind: "reject_once", label: "Reject" }],
      },
    ];
    await gateway.tick();
    const code = channel.deliveries.at(-1)?.action?.code;
    if (!code) throw new Error("Missing action");
    send("/new Second");
    send("", { messageId: "card", action: { code, choice: 1 } });
    send("", { messageId: "card", action: { code, choice: 1 } });
    hub.permissions = [];
    await gateway.tick();
    expect(hub.commands.slice(1)).toMatchObject([
      {
        kind: "permission",
        taskId: "task1",
        permissionId: "once",
        runId: "run1",
        optionId: "deny",
      },
      { kind: "submit", prompt: "Second" },
    ]);
  });

  it("binds the database to one installation and rejects insecure remote origins", () => {
    gateway.close();
    channel.installation = "different";
    expect(() => new Gateway({ database, hub, channel })).toThrow("another Hub");
    channel.installation = "test";
    gateway = new Gateway({ database, hub, channel });
    expect(() => hubOrigin("http://remote:80")).toThrow("HTTPS");
    expect(() => hubOrigin("https://user:password@example.com")).toThrow("HTTPS");
    expect(hubOrigin("http://127.0.0.1:10350/")).toEqual("http://127.0.0.1:10350");
  });
});
