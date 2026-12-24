import { assessTransportSecurity, type BotAction, type BotConnection, BRAND } from "@vael/shared";
import {
  ArrowLeft,
  Check,
  Laptop,
  MessagesSquare,
  Network,
  RefreshCw,
  Settings2,
  ShieldCheck,
  Terminal,
  UserRound,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { type BotConversation, botConversations } from "../../lib/bot-conversations.js";
import { useVaelStore } from "../../store/vael-store.js";
import workspace from "../../styles/bot-workspace.module.css";
import styles from "../../styles/bots.module.css";
import ui from "../../styles/ui.module.css";
import { BotChannels, type ManageConnection } from "./BotChannels.js";
import { BotConversations } from "./BotConversations.js";
import { BotModal, Command, statusLabel } from "./BotElements.js";
import { ManageBot, ManagementDialog, type Overlay } from "./BotManagement.js";
import { ConnectForm, PairChat, ReviewRequest } from "./BotSetup.js";
import { BotSignal, type Stage } from "./BotSignal.js";
import { useBots } from "./useBots.js";

const steps = ["Connect bot", "Pair chat", "Review access"];
const headings = {
  connect: "Connect DingTalk",
  pair: "Pair a chat",
  review: "Review access",
};
const introduction = {
  connect: "Start tasks, answer requests and get results in direct messages or selected groups.",
  pair: "Send a command from DingTalk to identify your account and the chat.",
  review: "Check the sender, the chat and what the bot will be allowed to access.",
};

function BotFrame({
  stage,
  bot,
  children,
}: {
  stage: Stage;
  bot?: BotConnection;
  children: ReactNode;
}) {
  const active = ["connect", "pair", "review"].indexOf(stage);
  const manage = stage === "manage";
  const online = bot?.status === "online";
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (heading.current?.dataset.stage === stage) {
      heading.current.closest("section")?.scrollTo(0, 0);
    }
  }, [stage]);
  return (
    <>
      {!manage && (
        <ol className={styles.steps} aria-label="Bot setup">
          {steps.map((label, i) => (
            <li key={label} aria-current={i === active ? "step" : undefined} data-done={i < active}>
              <span>{i < active ? <Check size={14} /> : i + 1}</span>
              {label}
            </li>
          ))}
        </ol>
      )}
      <div className={styles.panel}>
        <div className={styles.side}>
          <div className={styles.art}>
            <BotSignal
              stage={stage}
              online={
                bot?.status === "error" || bot?.status === "paused" ? false : online || undefined
              }
            />
          </div>
          <div className={styles.about}>
            <div className={styles.botTitle}>
              <h2 ref={heading} data-stage={stage}>
                {manage ? bot?.label : headings[stage]}
              </h2>
              {manage && bot && (
                <span className={styles.status} data-status={bot.status}>
                  {statusLabel[bot.status]}
                </span>
              )}
            </div>
            <p>
              {manage
                ? bot?.status === "paused"
                  ? "Messaging is paused. Resume the bot to use your paired chats."
                  : "The bot runs on your Hub, independently of this page."
                : introduction[stage]}
            </p>
          </div>
          <div className={styles.checks}>
            <div>
              <Laptop size={15} />
              <span>Hub</span>
              <strong>{window.location.host}</strong>
              <Check size={15} />
            </div>
            <div>
              {manage ? <UserRound size={15} /> : <ShieldCheck size={15} />}
              <span>{manage ? "Owner" : bot ? "DingTalk" : `${BRAND.name} access`}</span>
              <strong>{manage ? bot?.owner?.name : bot ? bot.label : "Verified"}</strong>
              {(!bot || online || manage) && <Check size={15} />}
            </div>
          </div>
        </div>
        <div className={styles.main}>{children}</div>
      </div>
    </>
  );
}

type Bots = ReturnType<typeof useBots>;

function Connection({
  bot,
  chats,
  manager,
  onDisconnect,
  initial,
}: {
  initial?: Parameters<ManageConnection>[1];
  bot: BotConnection;
  manager: Bots;
  chats: BotConversation[];
  onDisconnect: () => void;
}) {
  const [pair, setPair] = useState(!!initial?.pair);
  const [overlay, setOverlay] = useState<Overlay | undefined>(initial?.overlay);
  const [notice, setNotice] = useState("");
  const { busy, problem, clearProblem, submit } = manager;
  const stage =
    bot.owner && (!pair || bot.status === "paused") ? "manage" : bot.pending ? "review" : "pair";
  const manage = stage === "manage";
  const online = bot.status === "online";
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  function open(view?: Overlay) {
    clearProblem();
    setNotice("");
    setOverlay(view);
  }

  async function act(action: BotAction) {
    setNotice("");
    const result = await submit({ id: bot.id, action });
    if (result === undefined) return;
    if (!result) {
      onDisconnect();
      return;
    }
    if (action.action === "checkChat") return;
    setOverlay(undefined);
    if (action.action === "approve" || action.action === "reject") setPair(false);
    if (action.action === "test") setNotice("DingTalk accepted the test message.");
    if (action.action === "preferences")
      setNotice("Reply settings saved. New topics will use the updated behavior.");
    if (action.action === "chatInstructions") setNotice("Group instructions saved for new topics.");
    if (action.action === "credentials") setNotice("Secret updated. Reconnecting to DingTalk.");
    if (action.action === "approve") setNotice("Chat paired.");
    if (action.action === "reject")
      setNotice(bot.owner ? "Request rejected." : "Request rejected. A new code is ready.");
    if (action.action === "refresh")
      setNotice("Pairing code refreshed. The previous code has expired.");
  }

  return (
    <>
      <BotFrame stage={stage} bot={bot}>
        {((!manage && !online) || ["error", "reconnecting"].includes(bot.status)) && (
          <div className={styles.row}>
            {manage ? (
              <strong>Connection interrupted</strong>
            ) : (
              <span className={styles.status} data-status={bot.status}>
                {statusLabel[bot.status]}
              </span>
            )}
            {bot.status === "paused" && (
              <button
                type="button"
                className={styles.link}
                disabled={busy}
                onClick={() => act({ action: "resume" })}
              >
                Resume bot
              </button>
            )}
            {["error", "reconnecting"].includes(bot.status) && (
              <button
                type="button"
                className={styles.link}
                disabled={busy}
                onClick={() => act({ action: "retry" })}
              >
                <RefreshCw size={14} />
                Retry
              </button>
            )}
          </div>
        )}
        {bot.issue && <p className={styles.warning}>{bot.issue}</p>}
        {problem && !overlay && (
          <p className={styles.error} role="alert">
            {problem}
          </p>
        )}
        {notice && (
          <p className={styles.notice} role="status">
            {notice}
          </p>
        )}
        {manage ? (
          <ManageBot
            bot={bot}
            busy={busy}
            pair={() => {
              setNotice("");
              setPair(true);
            }}
            onAction={act}
            open={open}
          />
        ) : bot.pending ? (
          <ReviewRequest
            key={bot.pending.requestId}
            bot={bot}
            request={bot.pending}
            busy={busy}
            onAction={act}
          />
        ) : (
          <PairChat bot={bot} busy={busy} onRefresh={() => act({ action: "refresh" })} />
        )}
        {!manage && (
          <div className={styles.setupActions}>
            {bot.owner ? (
              <button
                type="button"
                className={styles.link}
                disabled={busy}
                onClick={() => {
                  setPair(false);
                  clearProblem();
                }}
              >
                <ArrowLeft size={14} />
                {bot.pending ? "Review later" : "Cancel pairing"}
              </button>
            ) : (
              <button
                type="button"
                className={styles.link}
                disabled={busy}
                onClick={() => open({ menu: "disconnect" })}
              >
                Cancel setup
              </button>
            )}
            <button
              type="button"
              className={styles.link}
              disabled={busy}
              onClick={() => open({ menu: "settings" })}
            >
              <Settings2 size={14} />
              Bot settings
            </button>
          </div>
        )}
      </BotFrame>
      {overlay && (
        <ManagementDialog
          key={overlay.menu}
          bot={bot}
          overlay={overlay}
          chats={chats}
          close={() => open()}
          busy={busy}
          problem={problem}
          open={open}
          onAction={act}
        />
      )}
    </>
  );
}

export function BotsView() {
  const manager = useBots();
  const { list, loadError, problem, busy, refresh, submit, clearProblem } = manager;
  const [selected, setSelected] = useState<string | null>();
  const [initial, setInitial] = useState<Parameters<ManageConnection>[1]>();
  const tasks = useVaelStore((s) => s.tasks);
  const permissions = useVaelStore((s) => s.pendingPermissions);
  const { chats, count } = useMemo(
    () => botConversations(tasks, permissions),
    [tasks, permissions],
  );
  const inbox = useVaelStore((s) => s.botInbox);
  const openInbox = useVaelStore((s) => s.openBotInbox);
  const openSettings = useVaelStore((s) => s.openSettings);
  // A sidebar shortcut may target a different conversation during setup.
  useEffect(() => {
    if (inbox) setSelected(undefined);
  }, [inbox]);
  const connected = list && !!list.connections.length;
  useEffect(() => {
    if (connected !== undefined) useVaelStore.setState({ hasBotConnections: connected });
  }, [connected]);
  const [terminal, setTerminal] = useState(false);
  const bot = list?.connections.find((connection) => connection.id === selected);
  const home = !bot && selected !== null;
  const manage: ManageConnection = (id, options) => {
    select(id);
    setInitial(options);
  };

  function select(id?: string | null) {
    clearProblem();
    setSelected(id);
    setInitial(undefined);
  }

  return (
    <section className={styles.scroll} aria-label="Bots">
      <div className={home ? workspace.workspace : styles.container} data-inbox={home && !!inbox}>
        {home && (
          <div className={workspace.heading}>
            <h2>Bots</h2>
            <nav aria-label="Bot views" className={workspace.tabs}>
              <button type="button" aria-pressed={!inbox} onClick={() => openSettings("bots")}>
                <Network size={16} />
                Channels
              </button>
              <button
                type="button"
                aria-pressed={!!inbox}
                onClick={() =>
                  inbox ? openInbox({ ...inbox, detail: false }, true) : openInbox({})
                }
              >
                <MessagesSquare size={16} />
                Conversations
                {!inbox && count > 0 && <span className={workspace.count}>{count}</span>}
              </button>
            </nav>
          </div>
        )}
        {loadError && (
          <div className={styles.problem} role="alert">
            <span>{loadError}</span>
            <button type="button" className={ui.btn} disabled={busy} onClick={refresh}>
              <RefreshCw size={14} />
              Retry
            </button>
          </div>
        )}
        {!list && !loadError && <p role="status">Checking Hub access…</p>}
        {home && inbox ? (
          <BotConversations
            chats={chats}
            inbox={inbox}
            connections={list?.connections}
            manage={manage}
          />
        ) : (
          list &&
          (home ? (
            <BotChannels
              bots={list.connections}
              chats={chats}
              connect={() => select(null)}
              manage={manage}
            />
          ) : (
            <>
              {
                <button
                  className={styles.back}
                  type="button"
                  disabled={busy}
                  onClick={() => select()}
                >
                  <ArrowLeft size={14} />
                  {inbox ? "Back to conversations" : "All channels"}
                </button>
              }
              {bot ? (
                <Connection
                  key={bot.id}
                  initial={initial}
                  bot={bot}
                  manager={manager}
                  chats={chats}
                  onDisconnect={() => select()}
                />
              ) : (
                <BotFrame stage="connect">
                  {problem && (
                    <p className={styles.error} role="alert">
                      {problem}
                    </p>
                  )}
                  {assessTransportSecurity(window.location.origin)?.shouldWarn && (
                    <p className={styles.warning}>
                      This page uses HTTP. Use HTTPS or connect locally before entering a secret.
                    </p>
                  )}
                  <ConnectForm
                    scanAvailable={list.scanAvailable}
                    onStart={() => select(null)}
                    onScanned={(connection) => {
                      manager.scanned(connection);
                      select(connection.id);
                    }}
                    reusable={list.reusable}
                    busy={busy}
                    onConnect={async (input) => {
                      const result = await submit(input);
                      if (result) select(result.id);
                    }}
                  />
                </BotFrame>
              )}
            </>
          ))
        )}
        {(!home || !inbox) && (
          <footer className={styles.footer}>
            <button
              className={styles.link}
              disabled={busy}
              type="button"
              onClick={() => setTerminal(true)}
            >
              <Terminal size={15} />
              Connect via CLI
            </button>
          </footer>
        )}
        {terminal && (
          <BotModal title="Connect from a terminal" onClose={() => setTerminal(false)}>
            <p>
              Run this on the Hub machine to connect a DingTalk bot without opening the web app.
            </p>
            <Command text={`${BRAND.cli} bot connect dingtalk`} />
          </BotModal>
        )}
      </div>
    </section>
  );
}
