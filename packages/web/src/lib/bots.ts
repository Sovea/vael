import type { BotAction, BotChat, BotConnection, BotList, BotPolicy } from "@vael/shared";

// The server decides which identity and chat the one-time request covers.
// Only an initial, newly issued grant may include a policy at approval.
export function approvePairing(
  bot: BotConnection,
  requestId: string,
  policy: BotPolicy,
  now = Date.now(),
): BotAction | null {
  if (bot.pending?.requestId !== requestId || bot.pending.expiresAt <= now) return null;
  if (bot.reused || bot.owner) return { action: "approve", requestId };
  return { action: "approve", requestId, policy };
}

export function pairedChatLabel(chat: BotChat) {
  return chat.kind === "group" ? "Group" : "Direct chat";
}

export function replaceConnection(
  list: BotList,
  id: string,
  updated: BotConnection | null,
): BotList {
  const connections = list.connections.filter((bot) => bot.id !== id);
  if (updated) connections.unshift(updated);
  return {
    ...list,
    connections,
    reusable: list.reusable.filter((grant) => grant.id !== updated?.grantId),
  };
}

export function remainingTime(expiresAt: number, now: number) {
  const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  if (!seconds) return null;
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
