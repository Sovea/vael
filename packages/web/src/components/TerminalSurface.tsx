import "@wterm/dom/src/terminal.css";
import { useT } from "@vael/i18n/react";
import type { WTerm } from "@wterm/dom";
import { GhosttyCore } from "@wterm/ghostty";
import ghosttyWasmUrl from "@wterm/ghostty/ghostty-vt.wasm?url";
import { Terminal, type TerminalHandle } from "@wterm/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { buildWsAuthParams } from "../api/client.js";
import { subscribeConnectionWakeup } from "../lib/connection-lifecycle.js";
import { focusIfFinePointer } from "../lib/input-device.js";
import styles from "../styles/terminal.module.css";

interface TerminalSurfaceProps {
  taskId: string;
  sessionId: string;
  active: boolean;
  onExit?: (exitCode: number | null, exitedAt: number) => void;
}

/**
 * Thin swappable terminal renderer powered by @wterm/react + @wterm/ghostty (libghostty WASM).
 * Backend PTY lifecycle and 256 KB VT replay live in vael-node, so re-mounting or toggling
 * dock position reattaches cleanly without interrupting running processes.
 */
type MobileTerminalKeyTitle =
  | "inspector.terminal.key.escape"
  | "inspector.terminal.key.tab"
  | "inspector.terminal.key.interrupt"
  | "inspector.terminal.key.eof"
  | "inspector.terminal.key.arrowUp"
  | "inspector.terminal.key.arrowDown"
  | "inspector.terminal.key.arrowLeft"
  | "inspector.terminal.key.arrowRight"
  | "inspector.terminal.key.slash"
  | "inspector.terminal.key.pipe";

const MOBILE_TERMINAL_KEYS: ReadonlyArray<{
  label: string;
  seq: string;
  titleKey: MobileTerminalKeyTitle;
}> = [
  { label: "Esc", seq: "\x1b", titleKey: "inspector.terminal.key.escape" },
  { label: "Tab", seq: "\t", titleKey: "inspector.terminal.key.tab" },
  { label: "Ctrl+C", seq: "\x03", titleKey: "inspector.terminal.key.interrupt" },
  { label: "Ctrl+D", seq: "\x04", titleKey: "inspector.terminal.key.eof" },
  { label: "↑", seq: "\x1b[A", titleKey: "inspector.terminal.key.arrowUp" },
  { label: "↓", seq: "\x1b[B", titleKey: "inspector.terminal.key.arrowDown" },
  { label: "←", seq: "\x1b[D", titleKey: "inspector.terminal.key.arrowLeft" },
  { label: "→", seq: "\x1b[C", titleKey: "inspector.terminal.key.arrowRight" },
  { label: "/", seq: "/", titleKey: "inspector.terminal.key.slash" },
  { label: "|", seq: "|", titleKey: "inspector.terminal.key.pipe" },
];

export function TerminalSurface({ taskId, sessionId, active, onExit }: TerminalSurfaceProps) {
  const { t } = useT();
  const termRef = useRef<TerminalHandle | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const wtRef = useRef<WTerm | null>(null);
  const onExitRef = useRef(onExit);
  onExitRef.current = onExit;

  const [core, setCore] = useState<GhosttyCore | null>(null);
  const [initError, setInitError] = useState<string | null>(null);
  const [connState, setConnState] = useState<"connecting" | "open" | "reconnecting" | "error">(
    "connecting",
  );
  const [readyToken, setReadyToken] = useState(0);

  // Load a dedicated Ghostty WASM core per mounted surface and dispose it cleanly on unmount
  useEffect(() => {
    let cancelled = false;
    let loadedCore: GhosttyCore | null = null;

    setCore(null);
    setInitError(null);

    void GhosttyCore.load({
      wasmPath: ghosttyWasmUrl,
      scrollbackLines: 5000,
    })
      .then((instance) => {
        if (cancelled) {
          instance.dispose();
          return;
        }
        loadedCore = instance;
        setCore(instance);
      })
      .catch((err) => {
        if (cancelled) return;
        setInitError(err instanceof Error ? err.message : String(err));
      });

    return () => {
      cancelled = true;
      wtRef.current = null;
      if (loadedCore) {
        // Defer one microtask so WTerm's own destroy() finishes unbinding listeners before WASM free
        const toDispose = loadedCore;
        loadedCore = null;
        queueMicrotask(() => {
          try {
            toDispose.dispose();
          } catch {
            // Ignore double-dispose
          }
        });
      }
    };
  }, []);

  // Connect dedicated /ws/terminal stream once WTerm is mounted & initialized
  useEffect(() => {
    const wt = wtRef.current;
    if (!wt || readyToken === 0) return;

    let closedByCleanup = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let hasConnectedOnce = false;

    const connect = async () => {
      if (closedByCleanup) return;
      setConnState(hasConnectedOnce ? "reconnecting" : "connecting");
      let authParams: Record<string, string>;
      try {
        authParams = await buildWsAuthParams();
      } catch {
        if (closedByCleanup) return;
        setConnState("reconnecting");
        retryTimer = setTimeout(() => void connect(), 1_500);
        return;
      }
      if (closedByCleanup) return;
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const params = new URLSearchParams({ taskId, sessionId, ...authParams });

      const ws = new WebSocket(
        `${proto}//${window.location.host}/ws/terminal?${params.toString()}`,
      );
      ws.binaryType = "arraybuffer";
      wsRef.current = ws;

      ws.addEventListener("open", () => {
        if (closedByCleanup) {
          ws.close();
          return;
        }
        hasConnectedOnce = true;
        setConnState("open");
        // Fit & inform PTY of exact viewport dimensions right after attach
        wt.fit();
        if (wt.cols > 0 && wt.rows > 0) {
          ws.send(JSON.stringify({ type: "resize", cols: wt.cols, rows: wt.rows }));
        }
      });

      ws.addEventListener("message", (ev) => {
        if (closedByCleanup) return;
        if (ev.data instanceof ArrayBuffer) {
          wt.write(new Uint8Array(ev.data));
          return;
        }
        if (typeof ev.data === "string") {
          try {
            const msg = JSON.parse(ev.data) as {
              type?: string;
              exitCode?: number | null;
              exitedAt?: number;
              message?: string;
            };
            if (msg.type === "exit") {
              onExitRef.current?.(
                typeof msg.exitCode === "number" ? msg.exitCode : null,
                typeof msg.exitedAt === "number" ? msg.exitedAt : Date.now(),
              );
            } else if (msg.type === "error" && msg.message) {
              setInitError(msg.message);
              setConnState("error");
            }
          } catch {
            // Ignore malformed control frame
          }
        }
      });

      ws.addEventListener("close", (ev) => {
        if (wsRef.current === ws) wsRef.current = null;
        if (closedByCleanup) return;
        // 1008/1011 indicate permanent session absence or auth failure; do not spin reconnect
        if (ev.code === 1008 || ev.code === 1011) {
          setConnState("error");
          return;
        }
        setConnState("reconnecting");
        const delayMs = ev.code === 1012 ? 350 : 1_500;
        retryTimer = setTimeout(() => void connect(), delayMs);
      });

      ws.addEventListener("error", () => {
        ws.close();
      });
    };

    void connect();

    const unsubscribeWakeup = subscribeConnectionWakeup({
      onWakeup: ({ reason }) => {
        if (closedByCleanup) return;
        const current = wsRef.current;
        if (
          !current ||
          current.readyState === WebSocket.CLOSED ||
          current.readyState === WebSocket.CLOSING
        ) {
          if (retryTimer) {
            clearTimeout(retryTimer);
            retryTimer = null;
            void connect();
          }
          return;
        }
        if (
          current.readyState === WebSocket.CONNECTING &&
          (reason === "online" || reason === "host-resume" || reason === "pageshow")
        ) {
          if (retryTimer) {
            clearTimeout(retryTimer);
            retryTimer = null;
          }
          wsRef.current = null;
          current.close();
          void connect();
        }
      },
    });

    return () => {
      closedByCleanup = true;
      unsubscribeWakeup();
      if (retryTimer) clearTimeout(retryTimer);
      if (wsRef.current) {
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [taskId, sessionId, readyToken]);

  // Refit and focus when this tab becomes active
  useEffect(() => {
    if (!active || readyToken === 0) return;
    const wt = wtRef.current;
    if (!wt) return;
    const frame = window.requestAnimationFrame(() => {
      wt.fit();
      focusIfFinePointer(wt);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [active, readyToken]);

  const handleReady = useCallback((wt: WTerm) => {
    wtRef.current = wt;
    setReadyToken((n) => n + 1);
  }, []);

  const handleData = useCallback((data: string) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: "input", data }));
  }, []);

  const handleBinary = useCallback((data: Uint8Array) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(new Uint8Array(data));
  }, []);

  const handleResize = useCallback((cols: number, rows: number) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: "resize", cols, rows }));
  }, []);

  const handleClipboardWrite = useCallback((text: string) => {
    void navigator.clipboard?.writeText(text).catch(() => {});
  }, []);

  const handleSurfaceError = useCallback((err: unknown) => {
    setInitError(err instanceof Error ? err.message : String(err));
  }, []);

  const sendVirtualKey = useCallback(
    (seq: string) => {
      handleData(seq);
      focusIfFinePointer(wtRef.current);
    },
    [handleData],
  );

  if (initError) {
    return (
      <div className={styles.surfaceHost}>
        <div className={styles.overlayStatus}>
          <span style={{ color: "var(--status-failed)", fontWeight: 500 }}>
            {t("inspector.terminal.unavailable")}
          </span>
          <span style={{ maxWidth: 360, opacity: 0.85 }}>{initError}</span>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.surfaceHost}>
      <div className={styles.surfaceCanvas}>
        {connState === "reconnecting" && (
          <span className={styles.connectingPill}>{t("common.status.reconnecting")}</span>
        )}
        {core ? (
          <Terminal
            ref={termRef}
            core={core}
            autoResize
            scrollbackLines={5000}
            renderingPaused={!active}
            className={styles.wtermSurface}
            onKeyDown={(e) => {
              // Keep terminal keystrokes (arrows, Esc, Ctrl+C, etc.) inside the terminal
              // while allowing global workspace shortcuts (Cmd/Ctrl+K, Cmd/Ctrl+B, Ctrl+`) to bubble.
              const isToggleTerminal = e.ctrlKey && !e.metaKey && !e.altKey && e.key === "`";
              const isGlobalPalette = (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k";
              const isToggleSidebar = (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "b";
              if (!isToggleTerminal && !isGlobalPalette && !isToggleSidebar) {
                e.stopPropagation();
              }
            }}
            onReady={handleReady}
            onData={handleData}
            onBinary={handleBinary}
            onResize={handleResize}
            onClipboardWrite={handleClipboardWrite}
            onError={handleSurfaceError}
          />
        ) : (
          <div className={styles.overlayStatus}>{t("inspector.terminal.initializing")}</div>
        )}
      </div>

      {core && (
        <div
          className={styles.mobileKeyBar}
          role="toolbar"
          aria-label={t("inspector.terminal.shortcutKeysAria")}
        >
          {MOBILE_TERMINAL_KEYS.map((k) => {
            const keyTitle = t(k.titleKey);
            return (
              <button
                key={k.label}
                type="button"
                className={styles.mobileKeyBtn}
                title={keyTitle}
                aria-label={keyTitle}
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => sendVirtualKey(k.seq)}
              >
                {k.label}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
