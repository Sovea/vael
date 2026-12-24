import type { BotConnection, BotScan } from "@vael/shared";
import { Clock3, RefreshCw, ScanLine, Smartphone } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { vaelApi } from "../../api/client.js";
import { qrGeometry } from "../../lib/bot-qr.js";
import styles from "../../styles/bots.module.css";
import ui from "../../styles/ui.module.css";
import { useTimeLeft } from "./BotElements.js";

type ScanSession = {
  id?: string;
  controller: AbortController;
  timer?: number;
};
type ScanState =
  | "idle"
  | "starting"
  | "failed"
  | "expired"
  | Extract<BotScan, { status: "waiting" }>;

async function cancelScan(id: string) {
  // A lost cancellation is bounded by the Hub's own registration timeout.
  await vaelApi.cancelBotScan(id).catch(() => undefined);
}

export function BotScanPanel({
  onStart,
  onConnected,
}: {
  onStart: () => void;
  onConnected: (connection: BotConnection) => void;
}) {
  const [state, setState] = useState<ScanState>("idle");
  const session = useRef<ScanSession | null>(null);
  const stop = useCallback(async () => {
    const current = session.current;
    if (!current) return;
    session.current = null;
    current.controller.abort();
    window.clearTimeout(current.timer);
    if (current.id) await cancelScan(current.id);
  }, []);
  useEffect(
    () => () => {
      void stop();
    },
    [stop],
  );

  async function generate() {
    onStart();
    const stopped = stop();
    const active: ScanSession = { controller: new AbortController() };
    session.current = active;
    const { signal } = active.controller;
    setState("starting");
    await stopped;

    async function poll() {
      if (signal.aborted) return;
      try {
        // Let an in-flight start return its ID so a tab switch can still cancel it.
        const result = active.id
          ? await vaelApi.getBotScan(active.id, signal)
          : await vaelApi.startBotScan();
        if (signal.aborted) {
          if (!active.id) await cancelScan(result.id);
          return;
        }
        active.id = result.id;
        if (result.status === "connected") {
          session.current = null;
          onConnected(result.connection);
          return;
        }
        setState(result.status === "waiting" ? result : result.status);
        if (result.status === "starting" || result.status === "waiting") {
          active.timer = window.setTimeout(poll, 2000);
        }
      } catch {
        if (!signal.aborted) setState("failed");
      }
    }
    await poll();
  }

  const waiting = typeof state === "object" ? state : undefined;
  const time = useTimeLeft(waiting?.expiresAt);
  const url = waiting?.verificationUrl;
  const matrix = useMemo(() => (url ? qrGeometry(url) : null), [url]);
  const expired = state === "expired" || Boolean(waiting && !time);
  const failed = state === "failed" || Boolean(waiting && !matrix);
  const starting = state === "starting";
  const ready = matrix && time && !expired;
  return (
    <div className={styles.scan}>
      <div className={styles.scanCenter}>
        {ready ? (
          <svg
            className={styles.qr}
            role="img"
            aria-label="DingTalk registration QR code"
            viewBox={`0 0 ${matrix.size} ${matrix.size}`}
            shapeRendering="crispEdges"
          >
            <title>Scan in DingTalk to register your bot</title>
            <rect width={matrix.size} height={matrix.size} fill="#fff" />
            <path d={matrix.path} fill="#181a1d" />
          </svg>
        ) : (
          <div className={styles.scanIcon}>
            {expired ? (
              <Clock3 size={32} />
            ) : failed ? (
              <RefreshCw size={30} />
            ) : (
              <Smartphone size={33} />
            )}
          </div>
        )}
        <h3 aria-live="polite">
          {ready
            ? "Scan with DingTalk"
            : expired
              ? "QR code expired"
              : failed
                ? "Could not register the bot"
                : starting
                  ? "Preparing your code…"
                  : "Create a DingTalk bot"}
        </h3>
        {ready ? (
          <div className={styles.timer}>
            <span>
              <Clock3 size={14} />
              Expires in {time}
            </span>
            <button type="button" className={styles.link} onClick={generate}>
              <RefreshCw size={14} />
              Refresh
            </button>
          </div>
        ) : (
          <p>
            {expired || failed
              ? "Get a new code or choose Existing bot to connect with app credentials."
              : "Use DingTalk on your phone to scan a temporary code and authorize a new bot."}
          </p>
        )}
      </div>
      {ready || starting ? (
        <button
          type="button"
          className={ui.btn}
          onClick={() => {
            void stop();
            setState("idle");
          }}
        >
          Cancel scan
        </button>
      ) : (
        <button type="button" className={`${ui.btn} ${ui.btnPrimary}`} onClick={generate}>
          <ScanLine size={17} />
          {expired || failed ? "Get a new QR code" : "Get QR code"}
        </button>
      )}
    </div>
  );
}
