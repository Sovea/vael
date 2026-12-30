import { useT } from "@vael/i18n/react";
import { AnimatePresence } from "motion/react";
import * as m from "motion/react-m";
import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  clampInspectorWidth,
  clampSidebarWidth,
  computeInspectorBounds,
  INSPECTOR_MIN_WIDTH,
  INSPECTOR_STORED_MAX_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
} from "../lib/pane-sizing.js";
import { useViewport } from "../lib/viewport.js";
import layout from "../styles/layout.module.css";
import { VAEL_SPRING_GENTLE } from "../ui/index.js";
import { SplitSash } from "./SplitSash.js";

export interface WorkspaceShellProps {
  /** Left rail content (shared across Desktop split rail and Mobile slide-over drawer). */
  sidebar: ReactNode;
  /** Desktop sidebar collapsed state. */
  desktopSidebarCollapsed: boolean;
  /** Mobile slide-over drawer open state. */
  mobileDrawerOpen: boolean;
  onCloseMobileDrawer: () => void;
  /** Persisted sidebar width (px) for Desktop shell. */
  sidebarWidth: number;
  onSidebarWidthChange: (nextWidth: number) => void;
  /** Persisted inspector width (px or null for auto) for Desktop shell. */
  inspectorWidth: number | null;
  onInspectorWidthChange: (nextWidth: number | null) => void;
  /** Floating workspace notifications rendered below the integrated titlebar band. */
  banners?: ReactNode;
  /** Full-page mode (e.g. Settings view) bypasses the task/inspector split stage grid. */
  fullPage?: ReactNode;
  /** Primary task or draft stage rendered in the main column. */
  stage: ReactNode;
  /** Optional bottom-docked terminal workbench rendered below the stage. */
  bottomTerminal?: ReactNode;
  /** Persisted bottom terminal height (px) for Desktop shell. */
  terminalBottomHeight: number;
  /** Optional right inspector panel (Desktop side column / Mobile full-screen overlay). */
  inspector?: ReactNode;
  /** Global modals/dialogs mounted outside the main shell flow. */
  overlays?: ReactNode;
}

/**
 * Adaptive top-level application shell with a single stable React tree.
 *
 * Keeping one consistent element structure across compact (phone / folded) and
 * expanded (unfolded tri-fold / tablet / desktop) viewports ensures that
 * live folding/unfolding or window resizing across the 900px threshold never
 * unmounts `TaskDetailView`, active PTY terminals, or scroll positions.
 */
export function WorkspaceShell({
  sidebar,
  desktopSidebarCollapsed,
  mobileDrawerOpen,
  onCloseMobileDrawer,
  sidebarWidth,
  onSidebarWidthChange,
  inspectorWidth,
  onInspectorWidthChange,
  banners,
  fullPage,
  stage,
  bottomTerminal,
  terminalBottomHeight,
  inspector,
  overlays,
}: WorkspaceShellProps) {
  const { t } = useT();
  const { isCompact } = useViewport();
  const shellRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLElement>(null);
  const stageGridRef = useRef<HTMLDivElement>(null);
  const inspectorSlotRef = useRef<HTMLDivElement>(null);
  const [sidebarResizing, setSidebarResizing] = useState(false);
  const [inspectorResizing, setInspectorResizing] = useState(false);

  const hasInspector = Boolean(inspector);
  const desktopInspectorShowing = hasInspector && !isCompact;

  // When toggling the right inspector simultaneously auto-collapses or restores the
  // left sidebar (on <1280px desktop viewports), snap the sidebar track in the same
  // frame so the center conversation column reflows once instead of oscillating between
  // an 180ms sidebar transition and an instant inspector layout change.
  const prevPaneStateRef = useRef({
    inspector: desktopInspectorShowing,
    sidebarCollapsed: desktopSidebarCollapsed,
  });
  useLayoutEffect(() => {
    const prev = prevPaneStateRef.current;
    prevPaneStateRef.current = {
      inspector: desktopInspectorShowing,
      sidebarCollapsed: desktopSidebarCollapsed,
    };
    if (
      isCompact ||
      prev.inspector === desktopInspectorShowing ||
      prev.sidebarCollapsed === desktopSidebarCollapsed
    ) {
      return;
    }
    const shell = shellRef.current;
    if (!shell) return;
    shell.style.transition = "none";
    const rafId = window.requestAnimationFrame(() => {
      shell.style.transition = "";
    });
    return () => {
      window.cancelAnimationFrame(rafId);
      shell.style.transition = "";
    };
  }, [isCompact, desktopInspectorShowing, desktopSidebarCollapsed]);

  useEffect(() => {
    if (!isCompact || !mobileDrawerOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onCloseMobileDrawer();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isCompact, mobileDrawerOpen, onCloseMobileDrawer]);

  const handleSidebarDragStart = useCallback(() => {
    const shellWidth = shellRef.current?.getBoundingClientRect().width ?? window.innerWidth;
    const currentWidth = Math.round(railRef.current?.getBoundingClientRect().width ?? sidebarWidth);
    const availableForSidebar = desktopInspectorShowing
      ? shellWidth - INSPECTOR_MIN_WIDTH
      : shellWidth;
    const max = clampSidebarWidth(SIDEBAR_MAX_WIDTH, availableForSidebar);
    return {
      startWidth: Math.max(SIDEBAR_MIN_WIDTH, Math.min(max, currentWidth)),
      min: SIDEBAR_MIN_WIDTH,
      max,
    };
  }, [sidebarWidth, desktopInspectorShowing]);

  const handleSidebarDrag = useCallback((nextWidth: number) => {
    shellRef.current?.style.setProperty("--sidebar-width", `${nextWidth}px`);
  }, []);

  const handleSidebarDragEnd = useCallback(
    (finalWidth: number) => {
      onSidebarWidthChange(finalWidth);
    },
    [onSidebarWidthChange],
  );

  const handleSidebarStep = useCallback(
    (delta: number) => {
      const shellWidth = shellRef.current?.getBoundingClientRect().width ?? window.innerWidth;
      const currentWidth = Math.round(
        railRef.current?.getBoundingClientRect().width ?? sidebarWidth,
      );
      const availableForSidebar = desktopInspectorShowing
        ? shellWidth - INSPECTOR_MIN_WIDTH
        : shellWidth;
      const next = clampSidebarWidth(currentWidth + delta, availableForSidebar);
      shellRef.current?.style.setProperty("--sidebar-width", `${next}px`);
      onSidebarWidthChange(next);
    },
    [sidebarWidth, desktopInspectorShowing, onSidebarWidthChange],
  );

  const handleSidebarReset = useCallback(() => {
    shellRef.current?.style.setProperty("--sidebar-width", `${SIDEBAR_DEFAULT_WIDTH}px`);
    onSidebarWidthChange(SIDEBAR_DEFAULT_WIDTH);
  }, [onSidebarWidthChange]);

  const handleInspectorDragStart = useCallback(() => {
    const stageWidth = stageGridRef.current?.getBoundingClientRect().width ?? window.innerWidth;
    const bounds = computeInspectorBounds(stageWidth);
    const measured = Math.round(
      inspectorSlotRef.current?.getBoundingClientRect().width ??
        clampInspectorWidth(inspectorWidth, stageWidth),
    );
    return {
      startWidth: Math.max(bounds.min, Math.min(bounds.max, measured)),
      min: bounds.min,
      max: bounds.max,
    };
  }, [inspectorWidth]);

  const handleInspectorDrag = useCallback((nextWidth: number) => {
    stageGridRef.current?.style.setProperty("--inspector-width", `${nextWidth}px`);
  }, []);

  const handleInspectorDragEnd = useCallback(
    (finalWidth: number) => {
      onInspectorWidthChange(finalWidth);
    },
    [onInspectorWidthChange],
  );

  const handleInspectorStep = useCallback(
    (delta: number) => {
      const stageWidth = stageGridRef.current?.getBoundingClientRect().width ?? window.innerWidth;
      const measured = Math.round(
        inspectorSlotRef.current?.getBoundingClientRect().width ??
          clampInspectorWidth(inspectorWidth, stageWidth),
      );
      const next = clampInspectorWidth(measured + delta, stageWidth);
      stageGridRef.current?.style.setProperty("--inspector-width", `${next}px`);
      onInspectorWidthChange(next);
    },
    [inspectorWidth, onInspectorWidthChange],
  );

  const handleInspectorReset = useCallback(() => {
    stageGridRef.current?.style.removeProperty("--inspector-width");
    onInspectorWidthChange(null);
  }, [onInspectorWidthChange]);

  const shellStyle = useMemo(
    () => (isCompact ? undefined : ({ "--sidebar-width": `${sidebarWidth}px` } as CSSProperties)),
    [isCompact, sidebarWidth],
  );

  const stageGridStyle = useMemo(
    () =>
      !isCompact && inspectorWidth !== null
        ? ({ "--inspector-width": `${inspectorWidth}px` } as CSSProperties)
        : undefined,
    [isCompact, inspectorWidth],
  );

  const railAriaHidden = isCompact ? !mobileDrawerOpen : desktopSidebarCollapsed;

  return (
    <div
      ref={shellRef}
      className={layout.shell}
      style={shellStyle}
      data-shell={isCompact ? "compact" : "expanded"}
      data-resizing={!isCompact && sidebarResizing ? "true" : "false"}
      data-sidebar-collapsed={isCompact ? true : desktopSidebarCollapsed}
      data-mobile-drawer-open={isCompact && mobileDrawerOpen}
    >
      {isCompact && mobileDrawerOpen && (
        <div className={layout.drawerBackdrop} aria-hidden="true" onClick={onCloseMobileDrawer} />
      )}

      <aside ref={railRef} className={layout.rail} aria-hidden={railAriaHidden}>
        <div className={layout.railClip}>
          <div className={layout.railInner}>{sidebar}</div>
        </div>
        {!isCompact && !desktopSidebarCollapsed && (
          <SplitSash
            edge="right"
            ariaLabel={t("tasks.shell.resizeSidebarAria")}
            valueNow={sidebarWidth}
            valueMin={SIDEBAR_MIN_WIDTH}
            valueMax={SIDEBAR_MAX_WIDTH}
            onDragStart={handleSidebarDragStart}
            onDrag={handleSidebarDrag}
            onDragEnd={handleSidebarDragEnd}
            onDraggingChange={setSidebarResizing}
            onStep={handleSidebarStep}
            onReset={handleSidebarReset}
          />
        )}
      </aside>

      <main className={layout.main}>
        {banners && <div className={layout.bannerDock}>{banners}</div>}
        {fullPage ? (
          fullPage
        ) : (
          <div
            ref={stageGridRef}
            className={layout.stageGrid}
            style={stageGridStyle}
            data-inspector-open={hasInspector}
            data-resizing={!isCompact && inspectorResizing ? "true" : "false"}
          >
            <section className={layout.detailCol}>
              {stage}
              <AnimatePresence initial={false}>
                {bottomTerminal && (
                  <m.div
                    key="bottom-terminal-dock"
                    initial={{ height: 0, opacity: 0 }}
                    animate={{
                      height: isCompact ? "min(44vh, 320px)" : terminalBottomHeight,
                      opacity: 1,
                    }}
                    exit={{ height: 0, opacity: 0 }}
                    transition={VAEL_SPRING_GENTLE}
                    style={{
                      flexShrink: 0,
                      display: "flex",
                      flexDirection: "column",
                      overflow: "hidden",
                    }}
                  >
                    {bottomTerminal}
                  </m.div>
                )}
              </AnimatePresence>
            </section>

            <div
              ref={inspectorSlotRef}
              className={layout.inspectorSlot}
              data-open={hasInspector ? "true" : "false"}
              aria-hidden={!hasInspector}
            >
              {hasInspector && !isCompact && (
                <SplitSash
                  edge="left"
                  ariaLabel={t("tasks.shell.resizeInspectorAria")}
                  valueNow={inspectorWidth ?? 480}
                  valueMin={INSPECTOR_MIN_WIDTH}
                  valueMax={INSPECTOR_STORED_MAX_WIDTH}
                  onDragStart={handleInspectorDragStart}
                  onDrag={handleInspectorDrag}
                  onDragEnd={handleInspectorDragEnd}
                  onDraggingChange={setInspectorResizing}
                  onStep={handleInspectorStep}
                  onReset={handleInspectorReset}
                />
              )}
              {hasInspector && inspector}
            </div>
          </div>
        )}
      </main>

      {overlays}
    </div>
  );
}
