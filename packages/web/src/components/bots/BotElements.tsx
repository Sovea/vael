import { Dialog } from "@base-ui/react/dialog";
import type { BotChat, BotConnection } from "@vael/shared";
import { Check, Copy, UserRound, Users, X } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { remainingTime } from "../../lib/bots.js";
import styles from "../../styles/bots.module.css";
import ui from "../../styles/ui.module.css";

export type PairedChat = BotConnection["chats"][number];

export const statusLabel = {
  connecting: "Connecting",
  online: "Online",
  reconnecting: "Reconnecting",
  paused: "Paused",
  error: "Needs attention",
};

export function BotModal({
  title,
  onClose,
  children,
  error,
  busy,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  error?: string;
  busy?: boolean;
}) {
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className={ui.dialogBackdrop} />
        <Dialog.Popup className={`${ui.dialogPopup} ${styles.modal}`}>
          <div className={styles.row}>
            <Dialog.Title className={ui.dialogTitle}>{title}</Dialog.Title>
            <button
              type="button"
              className={styles.iconButton}
              aria-label="Close dialog"
              disabled={busy}
              onClick={onClose}
            >
              <X size={17} />
            </button>
          </div>
          {children}
          {error && (
            <p role="alert" className={styles.error}>
              {error}
            </p>
          )}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function ChatIcon({ chat }: { chat: BotChat }) {
  return (
    <span className={styles.chatIcon} data-kind={chat.kind}>
      {chat.kind === "group" ? <Users size={19} /> : <UserRound size={19} />}
    </span>
  );
}

export function Command({
  text,
  mention,
  disabled,
}: {
  text: string;
  mention?: boolean;
  disabled?: boolean;
}) {
  const [result, setResult] = useState<"copied" | "manual">();
  useEffect(() => {
    if (!result) return;
    const timer = window.setTimeout(() => setResult(undefined), 3200);
    return () => window.clearTimeout(timer);
  }, [result]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setResult("copied");
    } catch {
      setResult("manual");
    }
  }
  return (
    <div>
      <div className={styles.command}>
        <span>
          {mention && <b>@bot </b>}
          <code>{text}</code>
        </span>
        <button
          type="button"
          className={styles.iconButton}
          aria-label="Copy command"
          disabled={disabled}
          onClick={copy}
        >
          {result === "copied" ? <Check size={17} /> : <Copy size={17} />}
        </button>
      </div>
      <div role="status" className={styles.copyHint}>
        {result === "manual"
          ? "Select and copy the command above."
          : result === "copied"
            ? mention
              ? "Copied. Mention the bot before pasting."
              : "Command copied."
            : null}
      </div>
    </div>
  );
}

export function useTimeLeft(expiresAt?: number) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!expiresAt) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [expiresAt]);
  return expiresAt ? remainingTime(expiresAt, now) : null;
}

export function SecretField() {
  return (
    <label className={ui.field}>
      <span className={ui.fieldLabel}>Client secret</span>
      <input
        className={ui.input}
        name="clientSecret"
        type="password"
        required
        pattern=".*\S.*"
        maxLength={512}
        autoComplete="new-password"
        placeholder="DingTalk app secret"
      />
    </label>
  );
}
