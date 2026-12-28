import type { Translator, VaelMessageCatalog } from "@vael/i18n";
import { useT } from "@vael/i18n/react";
import { useEffect, useRef, useState } from "react";
import { type ConnectionState, useVaelStore } from "../store/vael-store.js";
import styles from "../styles/frontier-sync.module.css";

export type FrontierSyncContext = "conversation" | "workspace";
export type FrontierSyncPhase = "idle" | "syncing" | "reconnecting" | "offline" | "caught_up";

/** Avoid visual noise when foreground resume completes almost instantaneously (< 180ms). */
export const FRONTIER_REVEAL_DELAY_MS = 180;
/** Brief calm emerald confirmation when a visible catch-up finishes. */
export const FRONTIER_CAUGHT_UP_MS = 900;
/** Show elapsed seconds once reconnecting stretches past 4s. */
export const FRONTIER_ELAPSED_THRESHOLD_SEC = 4;

export function deriveRawSyncPhase(input: {
  bootstrapped: boolean;
  connection: ConnectionState;
  syncing: boolean;
}): Exclude<FrontierSyncPhase, "caught_up"> {
  if (!input.bootstrapped) return "idle";
  if (input.connection === "offline") return "offline";
  if (input.connection === "reconnecting") return "reconnecting";
  if (input.syncing) return "syncing";
  return "idle";
}

export function formatFrontierSyncCopy(
  phase: Exclude<FrontierSyncPhase, "idle">,
  context: FrontierSyncContext,
  elapsedSec: number,
  t?: Translator<VaelMessageCatalog>["t"],
): { label: string; actionLabel: string | null } {
  switch (phase) {
    case "syncing":
      return {
        label:
          context === "conversation"
            ? t
              ? t("tasks.frontierSync.updatingConversation")
              : "Updating conversation"
            : t
              ? t("tasks.frontierSync.updatingWorkspace")
              : "Updating workspace",
        actionLabel: null,
      };
    case "reconnecting":
      return {
        label:
          elapsedSec >= FRONTIER_ELAPSED_THRESHOLD_SEC
            ? t
              ? t("tasks.frontierSync.reconnectingElapsed", { seconds: elapsedSec })
              : `Reconnecting (${elapsedSec}s)`
            : t
              ? t("tasks.frontierSync.reconnecting")
              : "Reconnecting",
        actionLabel: t ? t("tasks.frontierSync.retry") : "Retry",
      };
    case "offline":
      return {
        label: t ? t("tasks.frontierSync.offline") : "Connection lost",
        actionLabel: t ? t("tasks.frontierSync.reconnect") : "Reconnect",
      };
    case "caught_up":
      return {
        label: t ? t("tasks.frontierSync.caughtUp") : "Up to date",
        actionLabel: null,
      };
  }
}

/**
 * Seam-anchored foreground resume & connection feedback.
 * Mount inside a `position: relative` top header so the 1.5px Frontier Current rides the
 * existing bottom hairline with zero layout shift and the floating capsule hovers below it.
 */
export function FrontierSyncIndicator({
  context = "workspace",
}: {
  context?: FrontierSyncContext;
}) {
  const { t } = useT();
  const bootstrapped = useVaelStore((s) => s.bootstrapped);
  const connection = useVaelStore((s) => s.connection);
  const syncing = useVaelStore((s) => s.syncing);
  const syncStartedAt = useVaelStore((s) => s.syncStartedAt);
  const reconnectNow = useVaelStore((s) => s.reconnectNow);

  const rawPhase = deriveRawSyncPhase({ bootstrapped, connection, syncing });
  const [displayPhase, setDisplayPhase] = useState<FrontierSyncPhase>("idle");
  const [visible, setVisible] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const revealedRef = useRef(false);

  useEffect(() => {
    let revealTimer: number | null = null;
    let settleTimer: number | null = null;
    let unmountTimer: number | null = null;

    if (rawPhase === "idle") {
      if (revealedRef.current) {
        revealedRef.current = false;
        setDisplayPhase("caught_up");
        setVisible(true);
        settleTimer = window.setTimeout(() => {
          setVisible(false);
          unmountTimer = window.setTimeout(() => {
            setDisplayPhase("idle");
          }, 240);
        }, FRONTIER_CAUGHT_UP_MS);
      } else {
        setVisible(false);
        setDisplayPhase("idle");
      }
    } else if (rawPhase === "offline") {
      revealedRef.current = true;
      setDisplayPhase("offline");
      setVisible(true);
    } else {
      const elapsedMs = syncStartedAt !== null ? Math.max(0, Date.now() - syncStartedAt) : 0;
      const remainingDelay = Math.max(0, FRONTIER_REVEAL_DELAY_MS - elapsedMs);
      if (revealedRef.current || remainingDelay === 0) {
        revealedRef.current = true;
        setDisplayPhase(rawPhase);
        setVisible(true);
      } else {
        revealTimer = window.setTimeout(() => {
          revealedRef.current = true;
          setDisplayPhase(rawPhase);
          setVisible(true);
        }, remainingDelay);
      }
    }

    return () => {
      if (revealTimer !== null) window.clearTimeout(revealTimer);
      if (settleTimer !== null) window.clearTimeout(settleTimer);
      if (unmountTimer !== null) window.clearTimeout(unmountTimer);
    };
  }, [rawPhase, syncStartedAt]);

  useEffect(() => {
    if (displayPhase !== "reconnecting") {
      setElapsedSec(0);
      return;
    }
    const origin = syncStartedAt ?? Date.now();
    const update = () => {
      setElapsedSec(Math.max(0, Math.floor((Date.now() - origin) / 1000)));
    };
    update();
    const timer = window.setInterval(update, 1_000);
    return () => window.clearInterval(timer);
  }, [displayPhase, syncStartedAt]);

  if (displayPhase === "idle") return null;

  const { label, actionLabel } = formatFrontierSyncCopy(displayPhase, context, elapsedSec, t);
  const interactive = actionLabel !== null;

  return (
    <div
      className={styles.seamAnchor}
      data-phase={displayPhase}
      data-visible={visible ? "true" : "false"}
      role="status"
      aria-live="polite"
    >
      <div className={styles.currentRail} aria-hidden="true" />
      <div className={styles.capsuleSlot}>
        <div className={styles.capsule} data-interactive={interactive ? "true" : undefined}>
          <span className={styles.dot} aria-hidden="true" />
          <span className={styles.label}>{label}</span>
          {actionLabel && (
            <button type="button" className={styles.actionBtn} onClick={reconnectNow}>
              {actionLabel}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
