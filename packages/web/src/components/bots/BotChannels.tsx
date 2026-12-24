import type { BotConnection } from "@vael/shared";
import {
  ChevronDown,
  ChevronRight,
  Ellipsis,
  MessagesSquare,
  Plus,
  Settings2,
  ShieldCheck,
  UserRound,
  Users,
} from "lucide-react";
import { useState } from "react";
import { type BotConversation, channelName, chatKey } from "../../lib/bot-conversations.js";
import { useVaelStore } from "../../store/vael-store.js";
import styles from "../../styles/bot-workspace.module.css";
import common from "../../styles/bots.module.css";
import ui from "../../styles/ui.module.css";
import { BotModal, type PairedChat, statusLabel } from "./BotElements.js";
import type { Overlay } from "./BotManagement.js";
import { BotSignal } from "./BotSignal.js";

export type ManageConnection = (
  id: string,
  options?: { pair?: boolean; overlay?: Overlay },
) => void;

function ConnectionBadge({ bot }: { bot: BotConnection }) {
  const needsLead =
    bot.status === "online" && bot.owner && !bot.policy.profileId && bot.defaultLeadAgentId === "";
  return (
    <small
      data-status={bot.pending || needsLead ? "pending" : bot.status}
      className={common.status}
    >
      {bot.pending ? "Review request" : needsLead ? "Needs provider" : statusLabel[bot.status]}
    </small>
  );
}

function ChannelBot({
  bot,
  initiallyOpen,
  topics,
  manage,
}: {
  bot: BotConnection;
  initiallyOpen: boolean;
  topics: Map<string, string>;
  manage: ManageConnection;
}) {
  const [expanded, setExpanded] = useState(initiallyOpen);
  const [waiting, setWaiting] = useState<PairedChat>();
  const openInbox = useVaelStore((s) => s.openBotInbox);
  const openChat = (chat: PairedChat) => {
    const topicId = chat.conversationId && topics.get(chatKey(bot.id, chat.conversationId));
    if (topicId) openInbox({ topicId, detail: true });
    else setWaiting(chat);
  };
  const options = (chat: PairedChat) =>
    manage(bot.id, { overlay: { menu: "chat", chatId: chat.id } });
  return (
    <div className={styles.connection}>
      <div className={styles.botHead}>
        <button
          type="button"
          className={styles.expand}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
          <span className={styles.mark}>
            <MessagesSquare size={19} />
          </span>
          <span>
            <strong>{bot.label}</strong>
            <small>
              {bot.owner
                ? `${bot.chats.length} paired ${bot.chats.length === 1 ? "chat" : "chats"}`
                : "Waiting for pairing"}
            </small>
          </span>
        </button>
        <ConnectionBadge bot={bot} />
        <div className={styles.rowActions}>
          {bot.owner && (
            <button
              type="button"
              className={styles.ghost}
              onClick={() => openInbox({ scope: `bot:${bot.id}` })}
            >
              Conversations
            </button>
          )}
          <button
            type="button"
            className={ui.btn}
            onClick={() => manage(bot.id, { pair: !!bot.pending })}
          >
            <Settings2 size={14} />
            {bot.owner ? "Manage" : "Continue setup"}
          </button>
        </div>
      </div>
      {expanded && (
        <div className={styles.tree}>
          {bot.chats.map((chat) => (
            <div key={chat.id} className={styles.branch}>
              <button type="button" className={styles.chatLink} onClick={() => openChat(chat)}>
                {chat.kind === "group" ? <Users size={16} /> : <UserRound size={16} />}
                <span>{chat.name}</span>
                <small>
                  {chat.paused || bot.status === "paused"
                    ? "Paused"
                    : chat.kind === "group"
                      ? "Your mentions only"
                      : "Direct chat"}
                </small>
                <ChevronRight size={15} />
              </button>
              <button
                type="button"
                className={common.iconButton}
                aria-label={`Manage ${chat.name}`}
                onClick={() => options(chat)}
              >
                <Ellipsis size={17} />
              </button>
            </div>
          ))}
          {bot.owner && bot.status !== "paused" && (
            <div className={styles.branch}>
              <button
                type="button"
                className={common.link}
                onClick={() => manage(bot.id, { pair: true })}
              >
                <Plus size={15} />
                {bot.pending ? "Review pairing request" : "Pair chat"}
              </button>
            </div>
          )}
          {!bot.owner && (
            <div className={styles.branch}>
              <button type="button" className={common.link} onClick={() => manage(bot.id)}>
                Finish pairing
              </button>
            </div>
          )}
          {bot.owner && !bot.chats.length && bot.status === "paused" && (
            <div className={styles.branch}>Resume this bot to pair a chat.</div>
          )}
        </div>
      )}
      {waiting && (
        <BotModal title={waiting.name} onClose={() => setWaiting(undefined)}>
          <p>
            {bot.status === "paused" || waiting.paused
              ? "Resume messaging to start a conversation."
              : waiting.kind === "group"
                ? "Mention this bot in the group to start the first topic."
                : "Send this bot a direct message to start the first topic."}
          </p>
          <button type="button" className={ui.btn} onClick={() => options(waiting)}>
            Manage chat
          </button>
        </BotModal>
      )}
    </div>
  );
}

const supportedChannels: BotConnection["channel"][] = ["dingtalk"];

export function BotChannels({
  bots,
  chats,
  connect,
  manage,
}: {
  bots: BotConnection[];
  chats: BotConversation[];
  connect: () => void;
  manage: ManageConnection;
}) {
  const [folded, setFolded] = useState<string[]>([]);
  const topics = new Map<string, string>();
  for (const chat of chats) {
    const latest = chat.topics[0];
    if (latest) topics.set(chat.key, latest.task.id);
  }
  return (
    <>
      {supportedChannels.map((channel) => {
        const items = bots.filter((b) => b.channel === channel);
        const count = items.reduce((n, b) => n + b.chats.length, 0);
        const closed = !!items.length && folded.includes(channel);
        return (
          <section className={styles.channel} key={channel}>
            <div className={styles.banner}>
              <div className={styles.art}>
                {channel === "dingtalk" && (
                  <BotSignal stage={items.length ? "manage" : "connect"} />
                )}
              </div>
              <div className={styles.channelTitle}>
                <h3>{channelName(channel)}</h3>
                <span>
                  {items.length
                    ? `${items.length} ${items.length === 1 ? "bot" : "bots"}, ${count} paired ${count === 1 ? "chat" : "chats"}`
                    : "For groups and direct messages"}
                </span>
              </div>
              <div className={styles.rowActions}>
                <button
                  type="button"
                  className={ui.btn}
                  onClick={() => {
                    setFolded((old) => old.filter((c) => c !== channel));
                    connect();
                  }}
                >
                  <Plus size={16} />
                  Connect bot
                </button>
                {!!items.length && (
                  <button
                    type="button"
                    className={common.iconButton}
                    aria-label={`${closed ? "Expand" : "Collapse"} ${channelName(channel)}`}
                    aria-expanded={!closed}
                    onClick={() =>
                      setFolded((old) =>
                        closed ? old.filter((c) => c !== channel) : [...old, channel],
                      )
                    }
                  >
                    {closed ? <ChevronRight size={18} /> : <ChevronDown size={18} />}
                  </button>
                )}
              </div>
            </div>
            {!closed &&
              items.map((bot, index) => (
                <ChannelBot
                  key={bot.id}
                  bot={bot}
                  manage={manage}
                  initiallyOpen={index === 0}
                  topics={topics}
                />
              ))}
          </section>
        );
      })}
      <div className={styles.note}>
        <ShieldCheck size={15} />
        {bots.length
          ? "Only the paired owner can start tasks in groups. Everyone in the group can see replies."
          : "Connect a bot, pair a chat and choose which repositories it can access."}
      </div>
    </>
  );
}
