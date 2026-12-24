import type { BotTaskOrigin, PendingPermissionRequest, TaskDetail } from "@vael/shared";

export interface BotInbox {
  returnTaskId?: string | null;
  scope?: string;
  query?: string;
  pending?: boolean;
  topicId?: string;
  detail?: boolean;
  listTop?: number;
  messageTop?: number;
}

export interface BotTopic {
  task: TaskDetail;
  permissions: PendingPermissionRequest[];
  pending: number;
}

export interface BotConversation {
  key: string;
  origin: BotTaskOrigin;
  topics: BotTopic[];
  pending: number;
}

export function channelName(channel: string) {
  return channel === "dingtalk" ? "DingTalk" : channel;
}

export function chatKey(connectionId: string, conversationId: string) {
  return JSON.stringify([connectionId, conversationId]);
}

export function personalTasks(tasks: TaskDetail[]) {
  return tasks.filter((t) => !t.botOrigin);
}

export function defaultPersonalTask(tasks: TaskDetail[]) {
  const personal = personalTasks(tasks);
  return (
    personal.find((t) => t.status === "needs_decision") ??
    personal.find((t) => t.status === "active") ??
    personal[0]
  );
}

// Both summary and full task responses include pending decisions. Permissions
// are transient and come from the Hub's separately synchronized pending set.
export function botConversations(tasks: TaskDetail[], permissions: PendingPermissionRequest[]) {
  const byTask = new Map<string, Map<string, PendingPermissionRequest>>();
  for (const p of permissions) {
    const requests = byTask.get(p.taskId) ?? new Map<string, PendingPermissionRequest>();
    requests.set(p.requestId, p);
    byTask.set(p.taskId, requests);
  }
  const groups = new Map<string, BotConversation>();
  let count = 0;
  const sorted = tasks
    .filter((t) => t.botOrigin)
    .sort(
      (a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id),
    );
  for (const task of sorted) {
    const origin = task.botOrigin;
    if (!origin) continue;
    const key = chatKey(origin.connectionId, origin.conversationId);
    const chat: BotConversation = groups.get(key) ?? { key, origin, topics: [], pending: 0 };
    const pendingPermissions = Array.from(byTask.get(task.id)?.values() ?? []);
    const decisions = new Set(
      task.decisions.filter((d) => d.status === "pending").map((d) => d.id),
    );
    const pending = decisions.size + pendingPermissions.length;
    chat.topics.push({ task, permissions: pendingPermissions, pending });
    chat.pending += pending;
    count += pending;
    groups.set(key, chat);
  }
  return { chats: Array.from(groups.values()), count };
}

export function filterChats(chats: BotConversation[], inbox: BotInbox) {
  const q = inbox.query?.trim().toLowerCase();
  const result = [];
  for (const chat of chats) {
    const o = chat.origin;
    if (
      inbox.scope &&
      inbox.scope !== `bot:${o.connectionId}` &&
      inbox.scope !== `channel:${o.channel}`
    )
      continue;
    const match =
      !q ||
      [o.chatName, o.botLabel, channelName(o.channel)].some((s) => s?.toLowerCase().includes(q));
    const topics = chat.topics.filter(
      (t) =>
        (!inbox.pending || t.pending > 0) &&
        (match || t.task.title.toLowerCase().includes(q ?? "")),
    );
    const first = topics[0];
    if (first)
      result.push({ chat, first, topic: topics.find((t) => t.task.id === inbox.topicId) ?? first });
  }
  return result;
}

export function botShortcut(chats: BotConversation[]): BotInbox {
  for (const c of chats) {
    const t = c.topics.find((t) => t.pending > 0);
    if (t) return { pending: true, topicId: t.task.id, detail: true };
  }
  return {};
}

// Keep the reader on the same topic if a request is resolved here or by the
// chat client. Selecting a different pending request automatically is unsafe.
export function retainTopic(chats: BotConversation[], inbox: BotInbox): BotInbox {
  if (!inbox.topicId || !inbox.pending) return inbox;
  for (const chat of chats) {
    const selected = chat.topics.find((t) => t.task.id === inbox.topicId);
    if (selected) return selected.pending ? inbox : { ...inbox, pending: false };
  }
  return inbox;
}
