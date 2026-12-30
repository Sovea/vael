import { useT } from "@vael/i18n/react";
import { type BotConnection, type BotConversationTurn, BRAND } from "@vael/shared";
import {
  ArrowLeft,
  ArrowUpRight,
  Check,
  ChevronDown,
  History,
  Info,
  MessagesSquare,
  Search,
  Settings2,
  ShieldCheck,
  UserRound,
  Users,
} from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { vaelApi } from "../../api/client.js";
import {
  type BotConversation,
  type BotInbox,
  type BotTopic,
  channelName,
  filterChats,
  retainTopic,
} from "../../lib/bot-conversations.js";
import { groupGuidance } from "../../lib/bots.js";
import { useVaelStore } from "../../store/vael-store.js";
import styles from "../../styles/bot-workspace.module.css";
import common from "../../styles/bots.module.css";
import ui from "../../styles/ui.module.css";
import { Select } from "../../ui/index.js";
import { MarkdownView } from "../MarkdownView.js";
import { DecisionCard } from "../task/DecisionCard.js";
import type { ManageConnection } from "./BotChannels.js";
import { BotModal } from "./BotElements.js";

function formatTime(ms: number) {
  const date = new Date(ms);
  return date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
    : date.toLocaleDateString(undefined, {
        month: "short",
        day: "numeric",
        ...(date.getFullYear() !== new Date().getFullYear() ? { year: "numeric" } : {}),
      });
}

function stateLabel(topic: BotTopic) {
  if (topic.pending) return "Needs you";
  if (topic.task.status === "failed") return "Failed";
  if (
    topic.task.runs.some((r) =>
      ["starting", "running", "waiting_children", "waiting_node", "queued"].includes(r.status),
    )
  )
    return "Running";
  return "";
}

function Turn({ turn, label }: { turn: BotConversationTurn; label: string }) {
  const state = turn.status;
  return (
    <>
      <article className={styles.message}>
        <span className={styles.you}>
          <UserRound size={16} />
        </span>
        <div>
          <header>
            You{" "}
            <time title={new Date(turn.createdAt).toLocaleString()}>
              {formatTime(turn.createdAt)}
            </time>
          </header>
          <p>{turn.prompt}</p>
        </div>
      </article>
      {turn.reply ? (
        <article className={styles.message}>
          <span className={styles.mark}>
            <MessagesSquare size={16} />
          </span>
          <div>
            <header>
              {label}
              {turn.completedAt && (
                <time title={new Date(turn.completedAt).toLocaleString()}>
                  {formatTime(turn.completedAt)}
                </time>
              )}
            </header>
            <MarkdownView content={turn.reply} />
          </div>
        </article>
      ) : (
        state !== "waiting_decision" && (
          <p className={styles.activity} data-failed={state === "failed"}>
            {state === "completed"
              ? "No text reply. Open the task for details."
              : state === "failed"
                ? "Run failed. Open the task for details."
                : state === "cancelled"
                  ? "Run cancelled."
                  : state === "waiting_node"
                    ? "Waiting for a machine…"
                    : "Working…"}
          </p>
        )
      )}
    </>
  );
}

function TopicMessages({
  topic,
  chat,
  scrollRef,
  initialTop,
  openTask,
}: {
  topic: BotTopic;
  chat: BotConversation;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  initialTop?: number;
  openTask: (runId?: string) => void;
}) {
  const { t } = useT();
  const { task, permissions } = topic;
  const { origin } = chat;
  const [history, setHistory] = useState<{ turns: BotConversationTurn[]; version: string }>();
  const turns = history?.turns;
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const connection = useVaelStore((s) => s.connection);
  const restore = useRef(initialTop);
  const following = useRef(true);
  // Live summaries omit transcripts. Follow the selected task only, and
  // invalidate on completion even when the task stays active between turns.
  const version = [
    task.updatedAt,
    task.totalRuns,
    task.status,
    task.runs.at(-1)?.id,
    task.runs.at(-1)?.status,
    task.runs.at(-1)?.endedAt,
    topic.pending,
    connection,
    retry,
  ].join("/");
  useEffect(() => {
    const controller = new AbortController();
    setError(false);
    void vaelApi
      .botTurns(task.id, controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setHistory({ turns: data.turns, version });
      })
      .catch(() => {
        if (!controller.signal.aborted) setError(true);
      });
    return () => controller.abort();
  }, [task.id, version]);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el || !turns) return;
    if (restore.current !== undefined) {
      el.scrollTop = restore.current;
      restore.current = undefined;
    } else if (following.current) el.scrollTop = el.scrollHeight;
  }, [scrollRef, turns]);

  return (
    <div
      ref={scrollRef}
      aria-busy={!error && history?.version !== version}
      className={styles.messages}
      onScroll={(e) => {
        const el = e.currentTarget;
        following.current = el.scrollHeight - el.clientHeight - el.scrollTop < 48;
      }}
    >
      {error ? (
        <div role="alert" className={common.problem}>
          Could not load the latest replies.
          <button type="button" className={ui.btn} onClick={() => setRetry((r) => r + 1)}>
            Retry
          </button>
        </div>
      ) : !turns ? (
        <p role="status">Loading conversation…</p>
      ) : (
        turns.length === 0 && <p>No recorded messages yet. Open the task for details.</p>
      )}
      {turns?.map((turn) => (
        <Turn key={turn.id} turn={turn} label={origin.botLabel} />
      ))}
      {task.decisions
        .filter((d) => d.status === "pending")
        .map((d) => (
          <DecisionCard
            key={d.id}
            decision={d}
            isPrimaryPending={false}
            notice={
              origin.chatKind === "group"
                ? `Resuming can post a reply visible to everyone in ${origin.chatName || "this group"}.`
                : "Resuming can send a reply to the paired chat."
            }
          />
        ))}
      {(task.pendingElicitations ?? []).map((request) => (
        <div key={request.requestId} className={styles.permission}>
          <MessagesSquare size={17} />
          <strong>{t("tasks.attention.elicitation.whyNowFallback")}</strong>
          <button type="button" className={ui.btn} onClick={() => openTask(request.runId)}>
            {t("tasks.attention.elicitation.reviewAction")} <ArrowUpRight size={14} />
          </button>
        </div>
      ))}
      {permissions.map((request) => (
        <div key={request.requestId} className={styles.permission}>
          <ShieldCheck size={17} />
          <div>
            <strong>Approval needed</strong>
            <p>{request.toolTitle}</p>
          </div>
          <button type="button" className={ui.btn} onClick={() => openTask(request.runId)}>
            Review in task <ArrowUpRight size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}

function ConversationDetail({
  chat,
  topic,
  connection,
  loaded,
  inbox,
  manage,
  update,
  openTask,
  scrollRef,
}: {
  chat: BotConversation;
  topic: BotTopic;
  connection?: BotConnection;
  loaded: boolean;
  inbox: BotInbox;
  manage: ManageConnection;
  update: (value: BotInbox) => void;
  openTask: (runId?: string) => void;
  scrollRef: React.RefObject<HTMLDivElement | null>;
}) {
  const [history, setHistory] = useState(false);
  const { origin, topics } = chat;
  const paired = connection?.chats.find((p) => p.conversationId === origin.conversationId);
  const name = origin.chatName || "Historical chat";
  const Icon = origin.chatKind === "group" ? Users : UserRound;
  const status = !loaded
    ? ""
    : !connection
      ? "Disconnected. History is still available."
      : !paired
        ? "No longer paired. History is still available."
        : connection.status === "paused" || paired.paused
          ? "Messaging is paused. Tasks may still be running."
          : connection.status !== "online"
            ? "Connection interrupted. Check the bot settings."
            : groupGuidance(paired.health);
  return (
    <>
      <div className={styles.who}>
        <button
          type="button"
          className={`${styles.back} ${common.iconButton}`}
          aria-label="Back to conversations"
          onClick={() => update({ ...inbox, detail: false })}
        >
          <ArrowLeft size={18} />
        </button>
        <span className={styles.avatar}>
          <Icon size={20} />
        </span>
        <div className={styles.names}>
          <h3>{name}</h3>
          <span>
            {channelName(origin.channel)} / {origin.botLabel}
          </span>
        </div>
        {connection && (
          <button
            type="button"
            className={common.iconButton}
            title="Manage connection"
            aria-label="Manage connection"
            onClick={() =>
              manage(
                connection.id,
                paired ? { overlay: { menu: "chat", chatId: paired.id } } : undefined,
              )
            }
          >
            <Settings2 size={17} />
          </button>
        )}
      </div>
      {status && (
        <div className={styles.notice}>
          <Info size={14} />
          {status}
        </div>
      )}
      <div className={styles.topicbar}>
        <button
          type="button"
          className={styles.topic}
          aria-label={`Switch topic: ${topic.task.title}`}
          onClick={() => setHistory(true)}
        >
          <History size={16} />
          <span>{topic.task.title}</span>
          <small>{topics.length}</small>
          <ChevronDown size={14} />
        </button>
        <button type="button" className={styles.ghost} onClick={() => openTask()}>
          View task <ArrowUpRight size={15} />
        </button>
      </div>
      <TopicMessages
        key={topic.task.id}
        topic={topic}
        chat={chat}
        scrollRef={scrollRef}
        initialTop={inbox.topicId === topic.task.id ? inbox.messageTop : undefined}
        openTask={openTask}
      />
      <footer className={styles.private}>
        <Info size={14} />
        Only requests received by {BRAND.name} and generated replies are shown.
      </footer>
      {history && (
        <BotModal title={`Topics in ${name}`} onClose={() => setHistory(false)}>
          <div className={styles.options}>
            {topics.map((t) => (
              <button
                key={t.task.id}
                type="button"
                className={styles.choice}
                aria-pressed={topic.task.id === t.task.id}
                onClick={() => {
                  update({ scope: inbox.scope, topicId: t.task.id, detail: true });
                  setHistory(false);
                }}
              >
                <MessagesSquare size={16} />
                <span>
                  {t.task.title}
                  <small>{new Date(t.task.updatedAt).toLocaleString()}</small>
                </span>
                {stateLabel(t) && (
                  <small className={styles.tag} data-pending={!!t.pending}>
                    {stateLabel(t)}
                  </small>
                )}
                {topic.task.id === t.task.id && <Check size={16} />}
              </button>
            ))}
          </div>
          <p>Viewing an earlier topic does not change where the next chat message goes.</p>
        </BotModal>
      )}
    </>
  );
}

export function BotConversations({
  chats,
  inbox,
  connections,
  manage,
}: {
  chats: BotConversation[];
  inbox: BotInbox;
  connections?: BotConnection[];
  manage: ManageConnection;
}) {
  const open = useVaelStore((s) => s.openBotInbox);
  const selectTask = useVaelStore((s) => s.selectTask);
  const update = (next: BotInbox) => open(next, true);
  const choices = useMemo(() => {
    const result = new Map<string, string>();
    const channels = new Set<string>();
    for (const item of connections ?? []) {
      channels.add(item.channel);
      result.set(`bot:${item.id}`, item.label);
    }
    for (const { origin } of chats) {
      const key = `bot:${origin.connectionId}`;
      channels.add(origin.channel);
      if (!result.has(key))
        result.set(key, origin.botLabel + (connections ? " (disconnected)" : ""));
    }
    return { bots: result, channels: Array.from(channels) };
  }, [chats, connections]);
  const scope = inbox.scope;
  const retained = useMemo(() => retainTopic(chats, inbox), [chats, inbox]);
  const filtered = useMemo(() => filterChats(chats, retained), [chats, retained]);
  const selected = inbox.topicId
    ? filtered.find((row) => row.topic.task.id === inbox.topicId)
    : filtered[0];
  const pending = filterChats(chats, { scope }).reduce((n, row) => n + row.chat.pending, 0);
  const marker = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const messages = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(false);
  const currentId = selected?.topic.task.id;
  // Pin the first desktop selection so an event in a different group cannot
  // replace the visible conversation while the owner is reading.
  useLayoutEffect(() => {
    if (retained !== inbox) open(retained, true);
    else if (wide && !inbox.topicId && currentId) open({ ...inbox, topicId: currentId }, true);
  }, [retained, inbox, open, currentId, wide]);

  useLayoutEffect(() => {
    const el = marker.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setWide(el.clientWidth >= 640));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (list.current && (wide || !inbox.detail) && inbox.listTop !== undefined)
      list.current.scrollTop = inbox.listTop;
  }, [inbox.listTop, inbox.detail, wide]);

  function openTask(runId?: string) {
    if (!selected) return;
    update({
      ...inbox,
      detail: true,
      topicId: selected.topic.task.id,
      listTop: list.current?.scrollTop,
      messageTop: messages.current?.scrollTop,
    });
    selectTask(selected.topic.task.id, { runId });
  }

  const empty = chats.length === 0;
  const resettable = inbox.pending || inbox.query || scope || inbox.topicId;
  const detail = !!inbox.detail && !!selected;
  return (
    <div ref={marker} className={styles.inbox} data-detail={detail}>
      <section className={styles.master} aria-label="Bot conversations">
        <div className={styles.searches}>
          <label className={styles.search}>
            <Search size={15} />
            <input
              type="search"
              placeholder="Search chats, bots or topics"
              aria-label="Search chats, bots or topics"
              value={inbox.query ?? ""}
              onChange={(e) => update({ scope, pending: inbox.pending, query: e.target.value })}
            />
          </label>
          <div className={styles.filters}>
            <Select
              className={styles.filter}
              variant="pill"
              ariaLabel="Filter by channel or bot"
              value={scope ?? ""}
              onChange={(value) =>
                update({ scope: value || undefined, query: inbox.query, pending: inbox.pending })
              }
              options={[
                { value: "", label: "All bots" },
                ...(choices.channels.length > 1
                  ? choices.channels.map((id) => ({
                      value: `channel:${id}`,
                      label: channelName(id),
                      badge: "Channel",
                    }))
                  : []),
                ...Array.from(choices.bots, ([value, label]) => ({ value, label })),
              ]}
            />
            <button
              type="button"
              aria-pressed={!!inbox.pending}
              className={styles.pendingButton}
              onClick={() => update({ scope, query: inbox.query, pending: !inbox.pending })}
            >
              Needs you{pending ? ` ${pending}` : ""}
            </button>
          </div>
        </div>
        <div className={styles.results} ref={list}>
          {filtered.map(({ chat, first }) => {
            const { origin } = chat;
            const Icon = origin.chatKind === "group" ? Users : UserRound;
            const label = chat.pending && !first.pending ? "Earlier request" : stateLabel(first);
            return (
              <button
                type="button"
                key={chat.key}
                className={styles.item}
                aria-current={selected?.chat.key === chat.key}
                onClick={() =>
                  update({
                    ...inbox,
                    topicId: first.task.id,
                    detail: true,
                    listTop: list.current?.scrollTop,
                    messageTop: undefined,
                  })
                }
              >
                <span className={styles.topline}>
                  <Icon size={16} />
                  <strong>{origin.chatName || "Historical chat"}</strong>
                  <time>{formatTime(first.task.updatedAt)}</time>
                </span>
                <span className={styles.source}>
                  {channelName(origin.channel)} / {origin.botLabel}
                </span>
                <span className={styles.preview}>
                  <span>{first.task.title}</span>
                  {label && (
                    <small className={styles.tag} data-pending={!!chat.pending}>
                      {label}
                    </small>
                  )}
                </span>
              </button>
            );
          })}
          {!filtered.length && (
            <div className={styles.empty}>
              <MessagesSquare size={23} />
              <strong>
                {empty
                  ? "No conversations yet"
                  : inbox.pending
                    ? "No pending requests"
                    : "No matching conversations"}
              </strong>
              {empty && <p>Message a paired bot to start a topic.</p>}
              {resettable ? (
                <button type="button" className={common.link} onClick={() => update({})}>
                  Show all conversations
                </button>
              ) : (
                <button
                  type="button"
                  className={common.link}
                  onClick={() => useVaelStore.getState().openSettings("bots")}
                >
                  Manage channels
                </button>
              )}
            </div>
          )}
        </div>
      </section>
      {(wide || detail) && (
        <section className={styles.detail} aria-label="Conversation history">
          {selected ? (
            <ConversationDetail
              key={selected.chat.key}
              chat={selected.chat}
              topic={selected.topic}
              connection={connections?.find((c) => c.id === selected.chat.origin.connectionId)}
              loaded={!!connections}
              inbox={inbox}
              manage={manage}
              update={update}
              openTask={openTask}
              scrollRef={messages}
            />
          ) : (
            <div className={styles.empty}>
              <MessagesSquare size={30} />
              <strong>{empty ? "Your topics will appear here" : "No topic selected"}</strong>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
