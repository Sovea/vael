import { type BotAction, type BotConnection, BRAND } from "@vael/shared";
import {
  Activity,
  ChevronRight,
  Ellipsis,
  Eye,
  KeyRound,
  MessageSquareText,
  MessagesSquare,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Send,
  Settings2,
  Unplug,
  Users,
} from "lucide-react";
import { useState } from "react";
import type { BotConversation } from "../../lib/bot-conversations.js";
import { canTestChat, groupGuidance, pairedChatLabel } from "../../lib/bots.js";
import { useVaelStore } from "../../store/vael-store.js";
import styles from "../../styles/bots.module.css";
import ui from "../../styles/ui.module.css";
import { AccessEditor, AccessSummary } from "./BotAccess.js";
import { BehaviorEditor, BehaviorLink, GroupInstructions } from "./BotBehavior.js";
import {
  BotModal,
  ChatIcon,
  ChatStatus,
  type PairedChat,
  SecretField,
  statusLabel,
} from "./BotElements.js";

type Menu =
  | "behavior"
  | "instructions"
  | "settings"
  | "credentials"
  | "disconnect"
  | "access"
  | "test"
  | "chat"
  | "unbind";
export type Overlay = { menu: Menu; chatId?: string };
type Open = (view: Overlay) => void;
type Operate = (action: BotAction) => void;

export function ManageBot({
  bot,
  busy,
  pair,
  onAction,
  open,
}: {
  bot: BotConnection;
  busy: boolean;
  pair: () => void;
  onAction: Operate;
  open: Open;
}) {
  const paused = bot.status === "paused";
  return (
    <div className={styles.manage}>
      {bot.pending && !paused && (
        <button type="button" className={styles.request} disabled={busy} onClick={pair}>
          <Users size={16} />
          <span>Review request from {bot.pending.chat.name}</span>
          <ChevronRight size={16} />
        </button>
      )}
      <div>
        <div className={styles.row}>
          <h3>
            Paired chats <small>{bot.chats.length}</small>
          </h3>
          {!paused && !bot.pending && (
            <button className={styles.link} type="button" disabled={busy} onClick={pair}>
              <Plus size={16} />
              Pair chat
            </button>
          )}
        </div>
        <div className={styles.roster}>
          {bot.chats.length === 0 && <p>Pair a chat to start receiving tasks.</p>}
          {bot.chats.map((chat) => (
            <button
              type="button"
              className={styles.item}
              disabled={busy}
              key={chat.id}
              onClick={() => open({ menu: "chat", chatId: chat.id })}
            >
              <ChatIcon chat={chat} />
              <span>
                {chat.name}
                <small>
                  <ChatStatus chat={chat} paused={paused} />
                </small>
              </span>
              <ChevronRight size={16} />
            </button>
          ))}
        </div>
      </div>
      <BehaviorLink bot={bot} busy={busy} open={() => open({ menu: "behavior" })} />
      <div>
        <div className={styles.row}>
          <h3>Execution access</h3>
          {!bot.reused && (
            <button
              className={styles.link}
              type="button"
              disabled={busy}
              onClick={() => open({ menu: "access" })}
            >
              <Settings2 size={14} />
              Edit
            </button>
          )}
        </div>
        <AccessSummary policy={bot.policy} defaultLeadAgentId={bot.defaultLeadAgentId} />
        {bot.reused && (
          <p className={styles.note}>Permissions are fixed by the existing grant {bot.grantId}.</p>
        )}
      </div>
      <div className={styles.actions}>
        {paused ? (
          <button
            type="button"
            className={`${ui.btn} ${ui.btnPrimary}`}
            disabled={busy}
            onClick={() => onAction({ action: "resume" })}
          >
            <Play size={16} />
            Resume bot
          </button>
        ) : (
          <button
            type="button"
            className={`${ui.btn} ${ui.btnPrimary}`}
            disabled={busy || bot.status !== "online" || !bot.chats.some(canTestChat)}
            onClick={() => open({ menu: "test" })}
          >
            <Activity size={16} />
            Test connection
          </button>
        )}
        <button
          className={ui.btn}
          type="button"
          aria-label="Manage bot"
          title="Manage bot"
          disabled={busy}
          onClick={() => open({ menu: "settings" })}
        >
          <Ellipsis size={18} />
        </button>
      </div>
    </div>
  );
}

function TestDelivery({
  chats,
  start,
  busy,
  onAction,
}: {
  chats: PairedChat[];
  start?: string;
  busy: boolean;
  onAction: Operate;
}) {
  const [target, setTarget] = useState(start ?? chats[0]?.id);
  const chat = chats.find((item) => item.id === target);
  return (
    <>
      <label className={ui.field}>
        <span className={ui.fieldLabel}>Send a connection test to</span>
        <select
          className={ui.select}
          value={chat?.id ?? ""}
          disabled={busy}
          onChange={(e) => setTarget(e.target.value)}
        >
          {!chat && <option value="">Select an active chat</option>}
          {chats.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name} ({pairedChatLabel(item)})
            </option>
          ))}
        </select>
      </label>
      <p>This sends a short message to DingTalk without starting a task.</p>
      {chat?.kind === "group" && (
        <p className={styles.warning}>
          <Eye size={16} />
          Everyone in {chat.name} can read the test message.
        </p>
      )}
      <button
        className={`${ui.btn} ${ui.btnPrimary}`}
        type="button"
        disabled={!chat || busy}
        onClick={() => chat && onAction({ action: "test", chatId: chat.id })}
      >
        <Send size={15} />
        {busy ? "Sending…" : "Send test message"}
      </button>
    </>
  );
}

function time(value?: number) {
  if (!value) return "Never";
  const date = new Date(value);
  return (
    <time dateTime={date.toISOString()}>
      {date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" })}
    </time>
  );
}

function GroupAvailability({
  chat,
  bot,
  busy,
  onAction,
}: {
  chat: PairedChat;
  bot: BotConnection;
  busy: boolean;
  onAction: Operate;
}) {
  const { health } = chat;
  const paused = chat.paused || bot.status === "paused";
  const guidance = groupGuidance(health);
  return (
    <div className={styles.membership}>
      <div className={styles.row}>
        <ChatStatus chat={chat} paused={paused} />
        {!paused && bot.status === "online" && (
          <button
            type="button"
            className={styles.link}
            disabled={busy}
            onClick={() => onAction({ action: "checkChat", chatId: chat.id })}
          >
            <RefreshCw size={14} />
            {busy ? "Checking…" : "Check membership"}
          </button>
        )}
      </div>
      <div role="status" aria-live="polite">
        {paused ? (
          <p>Resume messaging to check this group.</p>
        ) : (
          <>
            {guidance && <p>{guidance}</p>}
            {health?.checkIssue === "permission" ? (
              <p>
                DingTalk denied the check. Verify the app’s group access and optional{" "}
                <code>qyapi_chat_manage</code> permission.
              </p>
            ) : health?.checkIssue === "unavailable" ? (
              <p>DingTalk could not confirm membership. Try again later.</p>
            ) : (
              !guidance && <p>Checking membership sends no message to the group.</p>
            )}
          </>
        )}
        <dl className={styles.facts}>
          <dt>Last confirmed</dt>
          <dd>{time(health?.lastConfirmedAt)}</dd>
          {health?.checkedAt && (
            <>
              <dt>Last checked</dt>
              <dd>{time(health.checkedAt)}</dd>
            </>
          )}
        </dl>
      </div>
    </div>
  );
}

export function ManagementDialog({
  bot,
  chats,
  overlay,
  busy,
  problem,
  close,
  open,
  onAction,
}: {
  bot: BotConnection;
  overlay: Overlay;
  chats: BotConversation[];
  busy: boolean;
  problem?: string;
  close: () => void;
  open: Open;
  onAction: Operate;
}) {
  const { menu, chatId } = overlay;
  const chat = bot.chats.find((c) => c.id === chatId);
  const openInbox = useVaelStore((s) => s.openBotInbox);
  const topicId = chats.find(
    ({ origin }) =>
      origin.connectionId === bot.id && origin.conversationId === chat?.conversationId,
  )?.topics[0]?.task.id;
  const titles: Record<Menu, string> = {
    settings: bot.label,
    behavior: "Behavior & replies",
    instructions: "Group instructions",
    access: "Execution access",
    credentials: "Replace client secret",
    test: "Test connection",
    chat: chat?.name ?? "Chat",
    unbind: "Unpair chat?",
    disconnect: bot.owner ? "Disconnect bot?" : "Cancel setup?",
  };
  const paused = bot.status === "paused";
  return (
    <BotModal
      title={titles[menu]}
      wide={menu === "behavior"}
      busy={busy}
      error={problem}
      onClose={close}
    >
      {menu === "behavior" && <BehaviorEditor bot={bot} busy={busy} onAction={onAction} />}
      {menu === "instructions" && chat?.kind === "group" && (
        <GroupInstructions bot={bot} chat={chat} busy={busy} onAction={onAction} />
      )}
      {menu === "settings" && (
        <>
          <dl className={styles.facts}>
            <dt>Client ID</dt>
            <dd>{bot.clientId}</dd>
            <dt>DingTalk Stream</dt>
            <dd>{statusLabel[bot.status]}</dd>
            {bot.grantId && (
              <>
                <dt>{BRAND.name} grant</dt>
                <dd>{bot.grantId}</dd>
              </>
            )}
            {bot.owner && (
              <>
                <dt>Enterprise ID</dt>
                <dd>{bot.owner.tenant}</dd>
                <dt>Employee ID</dt>
                <dd>{bot.owner.sender}</dd>
              </>
            )}
          </dl>
          <div className={styles.menu}>
            <button
              type="button"
              className={styles.item}
              disabled={busy}
              onClick={() => open({ menu: "credentials" })}
            >
              <KeyRound size={16} />
              Replace client secret
            </button>
            {bot.owner && (
              <button
                type="button"
                className={styles.item}
                disabled={busy}
                onClick={() => onAction({ action: paused ? "resume" : "pause" })}
              >
                {paused ? (
                  <>
                    <Play size={16} />
                    Resume bot
                  </>
                ) : (
                  <>
                    <Pause size={16} />
                    Pause bot
                  </>
                )}
              </button>
            )}
            <button
              type="button"
              className={styles.item}
              disabled={busy}
              data-danger
              onClick={() => open({ menu: "disconnect" })}
            >
              <Unplug size={16} />
              {bot.owner ? "Disconnect bot" : "Cancel setup"}
            </button>
          </div>
        </>
      )}
      {menu === "access" && (
        <AccessEditor
          policy={bot.policy}
          managed
          busy={busy}
          onSave={(policy) => onAction({ action: "policy", policy })}
        />
      )}
      {menu === "credentials" && (
        <form
          className={styles.form}
          method="post"
          onSubmit={(e) => {
            e.preventDefault();
            const clientSecret = String(
              new FormData(e.currentTarget).get("clientSecret") ?? "",
            ).trim();
            onAction({ action: "credentials", clientSecret });
          }}
        >
          <p>Use the new secret for {bot.clientId}. This reconnects the same bot.</p>
          <SecretField />
          <button className={`${ui.btn} ${ui.btnPrimary}`} type="submit" disabled={busy}>
            Save and reconnect
          </button>
        </form>
      )}
      {menu === "test" && (
        <TestDelivery
          chats={bot.status === "online" ? bot.chats.filter(canTestChat) : []}
          busy={busy}
          start={chatId}
          onAction={onAction}
        />
      )}
      {(menu === "chat" || menu === "unbind" || menu === "instructions") && !chat && (
        <p>This chat has already been unpaired.</p>
      )}
      {menu === "chat" && chat && (
        <>
          {chat.kind === "group" && (
            <GroupAvailability chat={chat} bot={bot} busy={busy} onAction={onAction} />
          )}
          <dl className={styles.facts}>
            <dt>Owner</dt>
            <dd>{bot.owner?.name}</dd>
            <dt>Trigger</dt>
            <dd>{chat.kind === "group" ? "Owner mentions only" : "Direct message"}</dd>
            <dt>Replies visible to</dt>
            <dd>{chat.kind === "group" ? "Entire group" : "Owner only"}</dd>
            {chat.kind === "group" && (
              <>
                <dt>Group ID</dt>
                <dd>{chat.id}</dd>
              </>
            )}
          </dl>
          <div className={styles.menu}>
            {topicId && (
              <button
                type="button"
                className={styles.item}
                disabled={busy}
                onClick={() => openInbox({ topicId, detail: true })}
              >
                <MessagesSquare size={16} /> View conversation
              </button>
            )}
            {chat.kind === "group" && (
              <button
                type="button"
                className={styles.item}
                disabled={busy}
                onClick={() => open({ menu: "instructions", chatId })}
              >
                <MessageSquareText size={16} />
                <span>
                  Group instructions
                  <small>
                    {chat.instructions ? "Custom for this group" : "Using bot instructions"}
                  </small>
                </span>
                <ChevronRight size={15} />
              </button>
            )}
            {canTestChat(chat) && bot.status === "online" && (
              <button
                type="button"
                className={styles.item}
                disabled={busy}
                onClick={() => open({ menu: "test", chatId })}
              >
                <Send size={16} />
                Send test message
              </button>
            )}
            <button
              type="button"
              className={styles.item}
              disabled={busy}
              onClick={() =>
                onAction({ action: chat.paused ? "resumeChat" : "pauseChat", chatId: chat.id })
              }
            >
              {chat.paused ? (
                <>
                  <Play size={16} />
                  Resume chat
                </>
              ) : (
                <>
                  <Pause size={16} />
                  Pause chat
                </>
              )}
            </button>
            <button
              type="button"
              className={styles.item}
              data-danger
              disabled={busy}
              onClick={() => open({ menu: "unbind", chatId })}
            >
              <Unplug size={16} />
              Unpair chat
            </button>
          </div>
        </>
      )}
      {menu === "unbind" && chat && (
        <>
          <p>
            The bot will stop sending and receiving messages in {chat.name}. Running tasks will
            continue. Pairing this chat again can resume queued requests and replies.
          </p>
          <button
            className={`${ui.btn} ${ui.btnDanger}`}
            type="button"
            disabled={busy}
            onClick={() => onAction({ action: "unbind", chatId: chat.id })}
          >
            Unpair chat
          </button>
        </>
      )}
      {menu === "disconnect" && (
        <>
          <p>
            {bot.owner
              ? `This stops ${bot.label} and revokes its ${BRAND.name} grant (${bot.grantId}). Running tasks will continue. The DingTalk app will remain. `
              : `This stops setup for ${bot.label}. Existing grants will be kept.`}
          </p>
          <button
            className={`${ui.btn} ${ui.btnDanger}`}
            type="button"
            disabled={busy}
            onClick={() => onAction({ action: "disconnect" })}
          >
            {bot.owner ? "Disconnect bot" : "Cancel setup"}
          </button>
        </>
      )}
    </BotModal>
  );
}
