import type {
  BotTaskOrigin,
  DecisionRecord,
  PendingPermissionRequest,
  TaskDetail,
} from "@vael/shared";
import { describe, expect, it, vi } from "vitest";
import { vaelApi } from "../api/client.js";
import { applyEventSnapshot } from "../store/event-snapshots.js";
import { useVaelStore } from "../store/vael-store.js";
import {
  botConversations,
  botShortcut,
  defaultPersonalTask,
  filterChats,
  personalTasks,
  retainTopic,
} from "./bot-conversations.js";

const origin: BotTaskOrigin = {
  connectionId: "bot1",
  channel: "dingtalk",
  botLabel: "Release assistant",
  conversationId: "team",
  chatName: "Engineering",
  chatKind: "group",
};

function task(id: string, time: number, patch: Partial<TaskDetail> = {}): TaskDetail {
  return {
    id,
    title: id,
    titleSource: "heuristic",
    titleVersion: 0,
    status: "active",
    createdAt: time,
    updatedAt: time,
    botOrigin: origin,
    queuePausedReason: null,
    queuedMessages: [],
    decisions: [],
    runs: [],
    mounts: [],
    artifacts: [],
    portLeases: [],
    reviews: [],
    counsels: [],
    rewinds: [],
    closedAt: null,
    specMd: "",
    preferredNodeId: null,
    defaultAgentId: null,
    defaultModel: null,
    ...patch,
  };
}
function request(id: string, taskId: string): PendingPermissionRequest {
  return {
    requestId: id,
    taskId,
    runId: "run",
    nodeId: "local",
    toolTitle: "Test command",
    createdAt: 4,
    options: [],
  };
}
function decision(id: string, status: DecisionRecord["status"] = "pending"): DecisionRecord {
  return {
    id,
    status,
    taskId: "old",
    runId: "lead",
    createdAt: 3,
    title: "Choose",
    allowFreeform: true,
    options: [],
    contextMd: "",
    answeredAt: null,
    answerText: null,
    selectedOption: null,
  };
}

describe("Bot conversations", () => {
  it("keeps one row per connection and chat, sorted by latest activity, even for same-named groups", () => {
    const tasks = [
      task("older", 2),
      task("same-name", 3, { botOrigin: { ...origin, conversationId: "other" } }),
      task("other-bot", 4, { botOrigin: { ...origin, connectionId: "bot2" } }),
      task("newer", 5),
      task("personal", 6, { botOrigin: undefined }),
    ];
    const { chats } = botConversations(tasks, []);
    expect(chats.map((c) => c.topics.map((t) => t.task.id))).toEqual([
      ["newer", "older"],
      ["other-bot"],
      ["same-name"],
    ]);
    expect(filterChats(chats, { scope: "bot:bot1" })).toHaveLength(2);
    expect(filterChats(chats, { scope: "channel:dingtalk", query: "Engineering" })).toHaveLength(3);
    expect(filterChats(chats, { scope: "channel:other" })).toHaveLength(0);
    expect(filterChats(chats, { query: "Release assi" })).toHaveLength(3);
    expect(filterChats(chats, { query: " older " })[0]?.topic.task.id).toBe("older");
    expect(filterChats(chats, { topicId: "older" })[0]?.topic.task.id).toBe("older");
    expect(tasks[0]?.id).toBe("older");
  });
  it("locates pending requests in earlier topics and never counts retries, dismissed requests, failures or personal work", () => {
    const old = task("old", 1, {
      status: "needs_decision",
      decisions: [decision("d"), decision("done", "answered"), decision("closed", "dismissed")],
    });
    const recent = task("latest", 3, { status: "failed" });
    const unrelated = task("web", 6, { botOrigin: undefined, status: "needs_decision" });
    const approval = request("req", "old");
    const { chats, count } = botConversations(
      [old, unrelated, recent],
      [approval, approval, request("web-request", "web")],
    );
    expect(count).toBe(2);
    const shortcut = botShortcut(chats);
    expect(shortcut).toEqual({ pending: true, topicId: old.id, detail: true });
    expect(filterChats(chats, shortcut)[0]?.first.task.id).toBe(old.id);
    expect(filterChats(chats, {})[0]?.first.task.id).toBe(recent.id);
    expect(retainTopic(chats, shortcut)).toBe(shortcut);
    const resolved = botConversations([task("old", 1), recent], []);
    expect(botShortcut(resolved.chats)).toEqual({});
    expect(resolved.count).toBe(0);
    const retained = retainTopic(resolved.chats, shortcut);
    expect(retained.pending).toBe(false);
    expect(filterChats(resolved.chats, retained)[0]?.topic.task.id).toBe("old");
  });
  it("separates all sidebar states while keeping explicit bot links and unclassified tasks available", () => {
    const statuses = ["active", "failed", "needs_decision", "completed", "killed"] as const;
    const tasks = statuses.map((status, i) => task(status, i, { status }));
    expect(personalTasks(tasks)).toEqual([]);
    expect(defaultPersonalTask(tasks)).toBeUndefined();
    const personal = task("personal", 1, { botOrigin: undefined });
    const attention = task("decision", 2, { botOrigin: undefined, status: "needs_decision" });
    expect(defaultPersonalTask([...tasks, personal, attention])).toBe(attention);
    const applied = applyEventSnapshot(
      [personal],
      {},
      {
        seq: 1,
        type: "task.created",
        taskId: "new",
        runId: null,
        nodeId: null,
        createdAt: 4,
        payload: {},
        snapshot: { task: task("new", 4) },
      },
    );
    expect(applied.tasks.find((t) => t.id === "new")?.botOrigin).toEqual(origin);
    expect(personalTasks(applied.tasks)).toEqual([personal]);
    expect(defaultPersonalTask(applied.tasks)).toBe(personal);
  });
});

it("keeps a stale reconnect snapshot from restoring a resolved approval or erasing a live one", async () => {
  const old = request("resolved", "old");
  const live = request("new", "new");
  const list = vi
    .spyOn(vaelApi, "listPendingPermissions")
    .mockResolvedValueOnce({ permissions: [old] })
    .mockResolvedValue({ permissions: [live] });
  const { pendingPermissions, refreshPendingPermissions } = useVaelStore.getState();
  try {
    useVaelStore.setState({ pendingPermissions: [old] });
    const refresh = refreshPendingPermissions();
    useVaelStore.setState({ pendingPermissions: [live] });
    await refresh;
    expect(list).toHaveBeenCalledTimes(2);
    expect(useVaelStore.getState().pendingPermissions).toEqual([live]);
    list.mockResolvedValueOnce({ permissions: [old] });
    await Promise.all([refreshPendingPermissions(), refreshPendingPermissions()]);
    expect(useVaelStore.getState().pendingPermissions).toEqual([live]);
  } finally {
    list.mockRestore();
    useVaelStore.setState({ pendingPermissions });
  }
});
