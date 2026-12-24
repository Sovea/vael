import {
  type BotAction,
  type BotConnect,
  type BotConnection,
  type BotList,
  type BotPairing,
  BRAND,
} from "@vael/shared";
import {
  Check,
  Clock3,
  Eye,
  KeyRound,
  LockKeyhole,
  QrCode,
  RefreshCw,
  Settings2,
  ShieldCheck,
  UserRound,
  Users,
} from "lucide-react";
import { useState } from "react";
import { approvePairing, pairedChatLabel } from "../../lib/bots.js";
import styles from "../../styles/bots.module.css";
import ui from "../../styles/ui.module.css";
import { AccessEditor, AccessSummary } from "./BotAccess.js";
import { BotModal, ChatIcon, Command, SecretField, useTimeLeft } from "./BotElements.js";
import { BotScanPanel } from "./BotScanPanel.js";

type ConnectProps = {
  reusable: BotList["reusable"];
  busy: boolean;
  onConnect: (input: BotConnect) => void;
};

export function ConnectForm({
  scanAvailable,
  onStart,
  onScanned,
  ...props
}: ConnectProps & {
  scanAvailable?: boolean;
  onStart: () => void;
  onScanned: (connection: BotConnection) => void;
}) {
  const [manual, setManual] = useState(!scanAvailable);
  if (!scanAvailable) return <ExistingBot {...props} />;
  return (
    <>
      <fieldset className={styles.toggle} aria-label="Connection method">
        <button
          type="button"
          aria-pressed={!manual}
          disabled={props.busy}
          onClick={() => {
            onStart();
            setManual(false);
          }}
        >
          <QrCode size={16} />
          Scan QR code
        </button>
        <button
          type="button"
          aria-pressed={manual}
          onClick={() => {
            onStart();
            setManual(true);
          }}
        >
          <KeyRound size={16} />
          Existing bot
        </button>
      </fieldset>
      {manual ? (
        <ExistingBot {...props} />
      ) : (
        <BotScanPanel onStart={onStart} onConnected={onScanned} />
      )}
    </>
  );
}

function ExistingBot({ reusable, busy, onConnect }: ConnectProps) {
  const [reuse, setReuse] = useState("");
  const selected = reusable.find((grant) => grant.id === reuse);
  return (
    <form
      className={styles.form}
      method="post"
      onSubmit={(event) => {
        event.preventDefault();
        if (reuse && !selected) return;
        const data = new FormData(event.currentTarget);
        const get = (key: string) => String(data.get(key) ?? "").trim();
        onConnect({
          channel: "dingtalk",
          clientId: get("clientId"),
          clientSecret: get("clientSecret"),
          label: get("label") || undefined,
          reuse: selected?.id,
        });
      }}
    >
      <div className={styles.intro}>
        <h3>Connect an existing bot</h3>
        <p>Use a published DingTalk enterprise app with its robot enabled in Stream mode.</p>
      </div>
      <label className={ui.field}>
        <span className={ui.fieldLabel}>Bot name (optional)</span>
        <input
          className={ui.input}
          name="label"
          maxLength={80}
          placeholder={selected?.label ?? `${BRAND.name} Assistant`}
        />
      </label>
      <label className={ui.field}>
        <span className={ui.fieldLabel}>Client ID</span>
        <input
          className={ui.input}
          name="clientId"
          required
          pattern=".*\S.*"
          maxLength={512}
          autoComplete="off"
          spellCheck={false}
          placeholder="DingTalk app ID"
        />
      </label>
      <SecretField />
      {(reusable.length > 0 || reuse) && (
        <label className={ui.field}>
          <span className={ui.fieldLabel}>{BRAND.name} access</span>
          <select
            className={ui.select}
            value={reuse}
            onChange={(event) => setReuse(event.target.value)}
          >
            <option value="">Create a new grant on approval</option>
            {reuse && !selected && (
              <option value={reuse} disabled>
                Grant no longer available
              </option>
            )}
            {reusable.map((grant) => (
              <option key={grant.id} value={grant.id}>
                Reuse {grant.label} ({grant.id})
              </option>
            ))}
          </select>
        </label>
      )}
      {reuse && !selected ? (
        <p className={styles.warning}>Choose another grant or create a new one.</p>
      ) : selected ? (
        <>
          <AccessSummary policy={selected.policy} />
          <p className={styles.warning}>
            Stop the standalone gateway before reusing this grant. Its permissions stay fixed.
          </p>
        </>
      ) : (
        <p className={styles.note}>
          <ShieldCheck size={16} />
          You will confirm the owner and permissions before any tasks can start.
        </p>
      )}
      <button
        className={`${ui.btn} ${ui.btnPrimary}`}
        type="submit"
        disabled={busy || Boolean(reuse && !selected)}
      >
        {busy ? "Connecting…" : "Connect bot"}
      </button>
    </form>
  );
}

export function PairChat({
  bot,
  busy,
  onRefresh,
}: {
  bot: BotConnection;
  busy: boolean;
  onRefresh: () => void;
}) {
  const [showGroup, setGroup] = useState(true);
  const directPaired = bot.chats.some((chat) => chat.kind === "direct");
  const group = directPaired || showGroup;
  const remaining = useTimeLeft(bot.pairing?.expiresAt);
  const command = bot.owner
    ? "/bind"
    : bot.pairing && remaining
      ? `/bind ${bot.pairing.code}`
      : null;
  if (bot.status === "paused") return <p>Resume this bot to generate a new pairing code.</p>;
  if (bot.status === "error")
    return (
      <p>Check the app and its Stream settings. Open Bot settings to replace the client secret.</p>
    );
  const online = bot.status === "online";
  return (
    <div className={styles.pair}>
      {!directPaired && (
        <fieldset className={styles.toggle} aria-label="Chat type">
          <button type="button" aria-pressed={group} onClick={() => setGroup(true)}>
            <Users size={16} />
            Group
          </button>
          <button type="button" aria-pressed={!group} onClick={() => setGroup(false)}>
            <UserRound size={16} />
            Direct
          </button>
        </fieldset>
      )}
      <div className={styles.intro}>
        <h3>{group ? "Mention the bot in your group" : "Send a direct message"}</h3>
        <p>
          {group
            ? "Add the bot to your group. Choose it in DingTalk’s @ menu, then send the command."
            : "Find the bot in DingTalk and send this command from your own account."}
        </p>
      </div>
      {command ? (
        <Command key={command} text={command} mention={group} disabled={!online} />
      ) : (
        <p className={styles.warning}>Pairing code expired. Refresh to get a new one.</p>
      )}
      {bot.owner ? (
        <p className={styles.note}>
          <ShieldCheck size={16} />
          Use the account already paired as {bot.owner.name}. You will review the new chat here.
        </p>
      ) : (
        <div className={styles.timer}>
          {remaining && (
            <span>
              <Clock3 size={14} />
              Expires in {remaining}
            </span>
          )}
          <button className={styles.link} type="button" disabled={busy} onClick={onRefresh}>
            <RefreshCw size={14} />
            Refresh code
          </button>
        </div>
      )}
      {command && (
        <div className={styles.waiting} role="status">
          {online ? "Waiting for your message…" : "Waiting for DingTalk to connect…"}
        </div>
      )}
    </div>
  );
}

export function ReviewRequest({
  bot,
  request,
  busy,
  onAction,
}: {
  bot: BotConnection;
  request: BotPairing;
  busy: boolean;
  onAction: (action: BotAction) => void;
}) {
  const [policy, setPolicy] = useState(bot.policy);
  const [editing, setEditing] = useState(false);
  const remaining = useTimeLeft(request.expiresAt);
  const { chat, owner } = request;
  const group = chat.kind === "group";
  const editable = !bot.owner && !bot.reused;
  return (
    <div className={styles.review}>
      <div className={styles.person}>
        <ChatIcon chat={chat} />
        <div>
          <h3>{chat.name}</h3>
          <p>{pairedChatLabel(chat)}</p>
        </div>
      </div>
      <div>
        <dl className={styles.facts}>
          <dt>Requested by</dt>
          <dd>{owner.name}</dd>
          <dt>Employee ID</dt>
          <dd>{owner.sender}</dd>
          <dt>Enterprise ID</dt>
          <dd>{owner.tenant}</dd>
          <dt>Trigger</dt>
          <dd>{group ? "Owner mentions only" : "Owner messages only"}</dd>
        </dl>
        {group && (
          <details className={styles.identity}>
            <summary>Group ID</summary>
            <code>{chat.id}</code>
          </details>
        )}
      </div>
      <div>
        <AccessSummary
          policy={editable ? policy : bot.policy}
          defaultLeadAgentId={bot.defaultLeadAgentId}
        />
        {editable && (
          <button
            className={styles.link}
            type="button"
            disabled={busy}
            onClick={() => setEditing(true)}
          >
            <Settings2 size={14} />
            Edit permissions
          </button>
        )}
        {bot.reused && <p className={styles.note}>Using the existing grant {bot.grantId}.</p>}
      </div>
      {!remaining ? (
        <p className={styles.warning}>Request expired. Send a new pairing request.</p>
      ) : group ? (
        <p className={styles.warning}>
          <Eye size={16} />
          Everyone in the group can see replies and approval prompts. Only the owner can act.
        </p>
      ) : (
        <p className={styles.note}>
          <LockKeyhole size={16} />
          Only this direct chat will be paired. Groups require separate approval.
        </p>
      )}
      <div className={styles.actions}>
        <button
          type="button"
          className={ui.btn}
          disabled={busy}
          onClick={() => onAction({ action: "reject", requestId: request.requestId })}
        >
          Reject
        </button>
        <button
          type="button"
          className={`${ui.btn} ${ui.btnPrimary}`}
          disabled={busy || !remaining || bot.status !== "online"}
          onClick={() => {
            const action = approvePairing(bot, request.requestId, policy);
            if (action) onAction(action);
          }}
        >
          <Check size={16} />
          {bot.owner ? "Approve chat" : "Approve and start"}
        </button>
      </div>
      {editing && (
        <BotModal title="Execution access" onClose={() => setEditing(false)}>
          <AccessEditor
            policy={policy}
            managed={false}
            busy={busy}
            onSave={(changed) => {
              setPolicy(changed);
              setEditing(false);
            }}
          />
        </BotModal>
      )}
    </div>
  );
}
