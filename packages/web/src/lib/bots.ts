import type {
  BotAction,
  BotChat,
  BotChatHealth,
  BotConnection,
  BotList,
  BotPolicy,
} from "@vael/shared";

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

type PairedChat = BotConnection["chats"][number];

export function chatState(chat: PairedChat, botPaused: boolean) {
  if (botPaused || chat.paused) return "paused";
  if (chat.kind === "direct") return "direct";
  return chat.health?.state ?? "unverified";
}

export function canTestChat(chat: PairedChat) {
  const state = chatState(chat, false);
  return state !== "paused" && state !== "absent" && state !== "awaiting_mention";
}

export function groupGuidance(health?: BotChatHealth) {
  switch (health?.state) {
    case "absent":
      return health.issue === "disbanded"
        ? "This group was disbanded. Pair the new group to start a conversation."
        : "Add this bot back to the same group. The paired owner can then mention it to resume. Pairing and history are saved.";
    case "awaiting_mention":
      return "The bot is back. The paired owner can mention it to resume. Earlier replies will stay here.";
    case "delivery_issue":
      switch (health.issue) {
        case "permission":
          return "Check the bot’s sending permissions or mention it again in the group. You can read missed replies here.";
        case "restricted":
          return "Check that the bot is enabled and allowed to send messages in this group.";
        case "transient":
          return "A reply was delayed. Check the conversation for the latest result.";
        default:
          return "A reply could not be delivered. Check membership and the group’s messaging permissions.";
      }
    default:
      return "";
  }
}
