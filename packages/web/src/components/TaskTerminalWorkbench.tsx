import { useT } from "@vael/i18n/react";
import type { TaskDetail } from "@vael/shared";
import {
  Folder,
  FolderGit2,
  PanelBottom,
  PanelRight,
  Plus,
  RotateCw,
  Terminal as TerminalIcon,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { isCompactViewportNow } from "../lib/viewport.js";
import { type TerminalDockMode, useVaelStore } from "../store/vael-store.js";
import prim from "../styles/primitives.module.css";
import styles from "../styles/terminal.module.css";
import ui from "../styles/ui.module.css";
import { AdaptiveOverlay } from "./AdaptiveOverlay.js";
import { TerminalSurface } from "./TerminalSurface.js";

const EMPTY_TERMINALS: never[] = [];

export function TaskTerminalWorkbench({
  task,
  dock,
  allowDockToggle = true,
  onToggleDock,
  onCloseBottomDock,
  onResizeBottomHeight,
}: {
  task: TaskDetail;
  dock: TerminalDockMode;
  allowDockToggle?: boolean;
  onToggleDock: () => void;
  onCloseBottomDock?: () => void;
  onResizeBottomHeight?: (nextHeight: number) => void;
}) {
  const { t } = useT();
  const nodes = useVaelStore((s) => s.nodes);
  const terminals = useVaelStore((s) => s.terminalsByTask[task.id]) ?? EMPTY_TERMINALS;
  const activeTerminalId = useVaelStore((s) => s.activeTerminalIdByTask[task.id] ?? null);
  const loadTaskTerminals = useVaelStore((s) => s.loadTaskTerminals);
  const createTaskTerminal = useVaelStore((s) => s.createTaskTerminal);
  const closeTaskTerminal = useVaelStore((s) => s.closeTaskTerminal);
  const setActiveTaskTerminal = useVaelStore((s) => s.setActiveTaskTerminal);
  const markTerminalExited = useVaelStore((s) => s.markTerminalExited);

  const [booting, setBooting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [scopeMenuOpen, setScopeMenuOpen] = useState(false);
  const [draggingResize, setDraggingResize] = useState(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const autoSpawnedTasksRef = useRef<Set<string>>(new Set());

  const estimateInitialGrid = useCallback((): { cols: number; rows: number } => {
    const el = bodyRef.current;
    const isNarrow = isCompactViewportNow();
    const padX = isNarrow ? 20 : 28;
    const padY = isNarrow ? 16 : 20;
    const charW = isNarrow ? 6.95 : 7.55;
    const rowH = isNarrow ? 16.5 : 18;
    const availW = el
      ? Math.max(0, el.clientWidth - padX)
      : isNarrow
        ? window.innerWidth - padX
        : 680;
    const availH = el ? Math.max(0, el.clientHeight - padY) : 220;
    const cols = Math.max(24, Math.min(240, Math.floor(availW / charW)));
    const rows = Math.max(8, Math.min(80, Math.floor(availH / rowH)));
    return { cols, rows };
  }, []);

  const activeMounts = task.mounts.filter((m) => m.status === "mounted");
  const nodeNameById = new Map(nodes.map((n) => [n.id, n.name]));
  const distinctMountNodes = Array.from(new Set(activeMounts.map((m) => m.nodeId)));
  const hasMultipleTerminalNodes =
    distinctMountNodes.length > 1 || new Set(terminals.map((term) => term.nodeId)).size > 1;
  const onlineNodes = nodes.filter((n) => n.status === "online");
  const showMultiNodeScopeMenu = activeMounts.length > 0 || onlineNodes.length > 1;

  // Discover live terminals on vael-node; auto-spawn a fresh workspace shell on first open
  useEffect(() => {
    let cancelled = false;
    setErrorMsg(null);
    setBooting(true);

    void loadTaskTerminals(task.id)
      .then(async (list) => {
        if (cancelled) return;
        if (list.length === 0 && !autoSpawnedTasksRef.current.has(task.id)) {
          autoSpawnedTasksRef.current.add(task.id);
          try {
            const { cols, rows } = estimateInitialGrid();
            await createTaskTerminal(task.id, { cwdScope: ".", cols, rows });
          } catch (err) {
            if (!cancelled) {
              setErrorMsg(err instanceof Error ? err.message : String(err));
            }
          }
        }
      })
      .finally(() => {
        if (!cancelled) setBooting(false);
      });

    return () => {
      cancelled = true;
    };
  }, [task.id, loadTaskTerminals, createTaskTerminal, estimateInitialGrid]);

  const handleSpawnTerminal = useCallback(
    async (cwdScope: string, title?: string, nodeId?: string) => {
      setScopeMenuOpen(false);
      setErrorMsg(null);
      try {
        const { cols, rows } = estimateInitialGrid();
        await createTaskTerminal(task.id, { cwdScope, title, nodeId, cols, rows });
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    },
    [task.id, createTaskTerminal, estimateInitialGrid],
  );

  const handleCloseSession = useCallback(
    async (sessionId: string) => {
      setErrorMsg(null);
      try {
        await closeTaskTerminal(task.id, sessionId);
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    },
    [task.id, closeTaskTerminal],
  );

  const handleStartBottomResize = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (dock !== "bottom" || !onResizeBottomHeight) return;
      e.preventDefault();
      const startY = e.clientY;
      const startHeight = e.currentTarget.parentElement?.getBoundingClientRect().height ?? 260;
      setDraggingResize(true);

      const onMove = (moveEv: PointerEvent) => {
        const delta = startY - moveEv.clientY;
        const maxH = Math.min(640, Math.floor(window.innerHeight * 0.62));
        const nextH = Math.max(140, Math.min(maxH, Math.round(startHeight + delta)));
        onResizeBottomHeight(nextH);
      };

      const onUp = () => {
        setDraggingResize(false);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
      };

      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    },
    [dock, onResizeBottomHeight],
  );

  const activeSession = terminals.find((t) => t.id === activeTerminalId) ?? terminals[0] ?? null;

  return (
    <div className={styles.workbench} data-dock={dock}>
      {dock === "bottom" && (
        <div
          className={styles.resizeHandle}
          data-dragging={draggingResize ? "true" : "false"}
          onPointerDown={handleStartBottomResize}
          title={t("inspector.terminal.dragToResize")}
        />
      )}

      <div className={styles.headerBar}>
        <div
          className={styles.tabStrip}
          role="tablist"
          aria-label={t("inspector.terminal.tablistAria")}
        >
          {terminals.map((term) => {
            const isActive = activeSession?.id === term.id;
            const termNodeName = nodeNameById.get(term.nodeId) ?? term.nodeId;
            return (
              <div
                key={term.id}
                className={styles.tabItem}
                data-active={isActive ? "true" : "false"}
                title={`${termNodeName} · ${term.cwdPath} (${term.shell})`}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  className={styles.tabSelectBtn}
                  onClick={() => setActiveTaskTerminal(task.id, term.id)}
                >
                  <span className={styles.statusDot} data-status={term.status} />
                  <span className={styles.tabLabel}>{term.title}</span>
                  {hasMultipleTerminalNodes && (
                    <span
                      style={{
                        fontSize: 10.5,
                        color: "var(--text-muted)",
                        marginLeft: 4,
                        flexShrink: 0,
                      }}
                    >
                      {termNodeName}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  className={styles.tabCloseBtn}
                  title={t("inspector.terminal.killAndClose")}
                  aria-label={t("inspector.terminal.closeTabAria", { title: term.title })}
                  onClick={(e) => {
                    e.stopPropagation();
                    void handleCloseSession(term.id);
                  }}
                >
                  <X size={11} />
                </button>
              </div>
            );
          })}

          {showMultiNodeScopeMenu ? (
            <AdaptiveOverlay.Root open={scopeMenuOpen} onOpenChange={setScopeMenuOpen}>
              <AdaptiveOverlay.Trigger
                className={styles.iconBtn}
                title={t("inspector.terminal.newMenuTrigger")}
                aria-label={t("inspector.terminal.newTerminal")}
              >
                <Plus size={13} />
              </AdaptiveOverlay.Trigger>
              <AdaptiveOverlay.Content
                title={t("inspector.terminal.openIn")}
                side={dock === "bottom" ? "top" : "bottom"}
                align="start"
                sideOffset={6}
                className={prim.menuPopup}
                style={{ minWidth: 230 }}
              >
                <div className={styles.scopeHeader}>{t("inspector.terminal.openIn")}</div>
                {onlineNodes.length > 1 ? (
                  onlineNodes.map((node) => (
                    <button
                      key={`ws:${node.id}`}
                      type="button"
                      className={prim.menuItem}
                      onClick={() => void handleSpawnTerminal(".", "workspace", node.id)}
                    >
                      <span className={ui.rowBetween} style={{ width: "100%", gap: 10 }}>
                        <span className={ui.row} style={{ gap: 8 }}>
                          <Folder size={13} color="var(--text-secondary)" />
                          <span className="mono" style={{ fontSize: 12 }}>
                            workspace/
                          </span>
                        </span>
                        <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                          {node.name}
                        </span>
                      </span>
                    </button>
                  ))
                ) : (
                  <button
                    type="button"
                    className={prim.menuItem}
                    onClick={() => void handleSpawnTerminal(".", "workspace")}
                  >
                    <span className={ui.row} style={{ gap: 8 }}>
                      <Folder size={13} color="var(--text-secondary)" />
                      <span className="mono" style={{ fontSize: 12 }}>
                        workspace/
                      </span>
                    </span>
                  </button>
                )}
                {activeMounts.map((mount) => {
                  const mountNodeName = nodeNameById.get(mount.nodeId) ?? mount.nodeId;
                  return (
                    <button
                      key={mount.id}
                      type="button"
                      className={prim.menuItem}
                      onClick={() =>
                        void handleSpawnTerminal(
                          `repos/${mount.mountSlug}`,
                          mount.mountSlug,
                          mount.nodeId,
                        )
                      }
                    >
                      <span className={ui.rowBetween} style={{ width: "100%", gap: 10 }}>
                        <span className={ui.row} style={{ gap: 8 }}>
                          <FolderGit2 size={13} color="var(--ref-repo-fg)" />
                          <span className="mono" style={{ fontSize: 12 }}>
                            {mount.mountSlug}
                          </span>
                        </span>
                        {(hasMultipleTerminalNodes || onlineNodes.length > 1) && (
                          <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                            {mountNodeName}
                          </span>
                        )}
                      </span>
                    </button>
                  );
                })}
              </AdaptiveOverlay.Content>
            </AdaptiveOverlay.Root>
          ) : (
            <button
              type="button"
              className={styles.iconBtn}
              title={t("inspector.terminal.newInWorkspace")}
              aria-label={t("inspector.terminal.newTerminal")}
              onClick={() => void handleSpawnTerminal(".", "workspace")}
            >
              <Plus size={13} />
            </button>
          )}
        </div>

        <div className={styles.headerActions}>
          {allowDockToggle && (
            <button
              type="button"
              className={styles.iconBtn}
              title={
                dock === "right"
                  ? t("inspector.terminal.dockBottom")
                  : t("inspector.terminal.dockRight")
              }
              aria-label={
                dock === "right"
                  ? t("inspector.terminal.dockBottom")
                  : t("inspector.terminal.dockRight")
              }
              onClick={onToggleDock}
            >
              {dock === "right" ? <PanelBottom size={13} /> : <PanelRight size={13} />}
            </button>
          )}

          {dock === "bottom" && onCloseBottomDock && (
            <button
              type="button"
              className={styles.iconBtn}
              title={t("inspector.terminal.hideShortcut")}
              aria-label={t("inspector.terminal.hideAria")}
              onClick={onCloseBottomDock}
            >
              <X size={13} />
            </button>
          )}
        </div>
      </div>

      <div ref={bodyRef} className={styles.body}>
        {errorMsg ? (
          <div className={styles.overlayStatus}>
            <span style={{ color: "var(--status-failed)", fontWeight: 500 }}>
              {t("inspector.terminal.startError")}
            </span>
            <span style={{ maxWidth: 360 }}>{errorMsg}</span>
            <button
              type="button"
              className={`${ui.btn} ${ui.btnGhost}`}
              style={{ marginTop: 4 }}
              onClick={() => void handleSpawnTerminal(".", "workspace")}
            >
              <RotateCw size={12} />
              {t("common.actions.retry")}
            </button>
          </div>
        ) : terminals.length === 0 ? (
          <div className={styles.overlayStatus}>
            <TerminalIcon size={18} color="var(--text-muted)" />
            <span>
              {booting ? t("inspector.terminal.startingShell") : t("inspector.terminal.empty")}
            </span>
            {!booting && (
              <button
                type="button"
                className={`${ui.btn} ${ui.btnGhost}`}
                style={{ marginTop: 4 }}
                onClick={() => void handleSpawnTerminal(".", "workspace")}
              >
                <Plus size={12} />
                {t("inspector.terminal.newTerminal")}
              </button>
            )}
          </div>
        ) : (
          terminals.map((term) => {
            const isActive = activeSession?.id === term.id;
            return (
              <div
                key={term.id}
                style={{
                  display: isActive ? "flex" : "none",
                  flex: 1,
                  minHeight: 0,
                  minWidth: 0,
                }}
              >
                <TerminalSurface
                  taskId={task.id}
                  sessionId={term.id}
                  active={isActive}
                  onExit={(exitCode, exitedAt) =>
                    markTerminalExited(task.id, term.id, exitCode, exitedAt)
                  }
                />
              </div>
            );
          })
        )}

        {activeSession?.status === "exited" && (
          <div className={styles.exitedBanner}>
            <span>
              {activeSession.exitCode !== null
                ? t("inspector.terminal.shellExitedWithCode", { code: activeSession.exitCode })
                : t("inspector.terminal.shellExited")}
            </span>
            <span className={ui.row} style={{ gap: 6 }}>
              <button
                type="button"
                className={`${ui.btn} ${ui.btnGhost}`}
                style={{ padding: "3px 8px", fontSize: 11.5 }}
                onClick={() =>
                  void handleSpawnTerminal(activeSession.cwdScope, activeSession.title)
                }
              >
                <RotateCw size={11} />
                {t("inspector.terminal.newShell")}
              </button>
              <button
                type="button"
                className={`${ui.btn} ${ui.btnGhost}`}
                style={{ padding: "3px 8px", fontSize: 11.5 }}
                onClick={() => void handleCloseSession(activeSession.id)}
              >
                {t("common.actions.close")}
              </button>
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
