import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useEffect,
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
  /** Top banners rendered above the stage (errors, update notice, attention bar). */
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

function DesktopWorkspaceShell({
  sidebar,
  desktopSidebarCollapsed,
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
}: Omit<WorkspaceShellProps, "mobileDrawerOpen" | "onCloseMobileDrawer">) {
  const shellRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLElement>(null);
  const stageGridRef = useRef<HTMLDivElement>(null);
  const inspectorSlotRef = useRef<HTMLDivElement>(null);
  const [sidebarResizing, setSidebarResizing] = useState(false);

  const hasInspector = Boolean(inspector);

  const handleSidebarDragStart = useCallback(() => {
    const shellWidth = shellRef.current?.getBoundingClientRect().width ?? window.innerWidth;
    const currentWidth = Math.round(railRef.current?.getBoundingClientRect().width ?? sidebarWidth);
    const availableForSidebar = hasInspector ? shellWidth - INSPECTOR_MIN_WIDTH : shellWidth;
    const max = clampSidebarWidth(SIDEBAR_MAX_WIDTH, availableForSidebar);
    return {
      startWidth: Math.max(SIDEBAR_MIN_WIDTH, Math.min(max, currentWidth)),
      min: SIDEBAR_MIN_WIDTH,
      max,
    };
  }, [sidebarWidth, hasInspector]);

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
      const availableForSidebar = hasInspector ? shellWidth - INSPECTOR_MIN_WIDTH : shellWidth;
      const next = clampSidebarWidth(currentWidth + delta, availableForSidebar);
      shellRef.current?.style.setProperty("--sidebar-width", `${next}px`);
      onSidebarWidthChange(next);
    },
    [sidebarWidth, hasInspector, onSidebarWidthChange],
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
    () => ({ "--sidebar-width": `${sidebarWidth}px` }) as CSSProperties,
    [sidebarWidth],
  );

  const stageGridStyle = useMemo(
    () =>
      inspectorWidth !== null
        ? ({ "--inspector-width": `${inspectorWidth}px` } as CSSProperties)
        : undefined,
    [inspectorWidth],
  );

  return (
    <div
      ref={shellRef}
      className={layout.shell}
      style={shellStyle}
      data-resizing={sidebarResizing ? "true" : "false"}
      data-sidebar-collapsed={desktopSidebarCollapsed}
    >
      <aside ref={railRef} className={layout.rail} aria-hidden={desktopSidebarCollapsed}>
        <div className={layout.railClip}>
          <div className={layout.railInner}>{sidebar}</div>
        </div>
        {!desktopSidebarCollapsed && (
          <SplitSash
            edge="right"
            ariaLabel="Resize sidebar"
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
        {banners}
        {fullPage ? (
          fullPage
        ) : (
          <div
            ref={stageGridRef}
            className={layout.stageGrid}
            style={stageGridStyle}
            data-inspector-open={hasInspector}
          >
            <section className={layout.detailCol}>
              {stage}
              {bottomTerminal && (
                <div
                  style={{
                    height: terminalBottomHeight,
                    flexShrink: 0,
                    display: "flex",
                    flexDirection: "column",
                  }}
                >
                  {bottomTerminal}
                </div>
              )}
            </section>

            {hasInspector && (
              <div ref={inspectorSlotRef} className={layout.inspectorSlot}>
                <SplitSash
                  edge="left"
                  ariaLabel="Resize inspector panel"
                  valueNow={inspectorWidth ?? 480}
                  valueMin={INSPECTOR_MIN_WIDTH}
                  valueMax={INSPECTOR_STORED_MAX_WIDTH}
                  onDragStart={handleInspectorDragStart}
                  onDrag={handleInspectorDrag}
                  onDragEnd={handleInspectorDragEnd}
                  onStep={handleInspectorStep}
                  onReset={handleInspectorReset}
                />
                {inspector}
              </div>
            )}
          </div>
        )}
      </main>

      {overlays}
    </div>
  );
}

function MobileWorkspaceShell({
  sidebar,
  mobileDrawerOpen,
  onCloseMobileDrawer,
  banners,
  fullPage,
  stage,
  bottomTerminal,
  inspector,
  overlays,
}: Pick<
  WorkspaceShellProps,
  | "sidebar"
  | "mobileDrawerOpen"
  | "onCloseMobileDrawer"
  | "banners"
  | "fullPage"
  | "stage"
  | "bottomTerminal"
  | "inspector"
  | "overlays"
>) {
  useEffect(() => {
    if (!mobileDrawerOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onCloseMobileDrawer();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mobileDrawerOpen, onCloseMobileDrawer]);

  const hasInspector = Boolean(inspector);

  return (
    <div
      className={layout.shell}
      data-sidebar-collapsed="true"
      data-mobile-drawer-open={mobileDrawerOpen}
    >
      {mobileDrawerOpen && (
        <div className={layout.drawerBackdrop} aria-hidden="true" onClick={onCloseMobileDrawer} />
      )}

      <aside className={layout.rail} aria-hidden={!mobileDrawerOpen}>
        <div className={layout.railClip}>
          <div className={layout.railInner}>{sidebar}</div>
        </div>
      </aside>

      <main className={layout.main}>
        {banners}
        {fullPage ? (
          fullPage
        ) : (
          <div className={layout.stageGrid} data-inspector-open={hasInspector}>
            <section className={layout.detailCol}>
              {stage}
              {bottomTerminal && (
                <div
                  style={{
                    height: "min(44vh, 320px)",
                    flexShrink: 0,
                    display: "flex",
                    flexDirection: "column",
                  }}
                >
                  {bottomTerminal}
                </div>
              )}
            </section>

            {hasInspector && <div className={layout.inspectorSlot}>{inspector}</div>}
          </div>
        )}
      </main>

      {overlays}
    </div>
  );
}

/**
 * Adaptive top-level application shell.
 * Splits desktop split-pane + sash ergonomics from mobile drawer + full-screen
 * overlay ergonomics at the shell boundary so shared views stay viewport-agnostic.
 */
export function WorkspaceShell(props: WorkspaceShellProps) {
  const { isCompact } = useViewport();
  if (isCompact) {
    return (
      <MobileWorkspaceShell
        sidebar={props.sidebar}
        mobileDrawerOpen={props.mobileDrawerOpen}
        onCloseMobileDrawer={props.onCloseMobileDrawer}
        banners={props.banners}
        fullPage={props.fullPage}
        stage={props.stage}
        bottomTerminal={props.bottomTerminal}
        inspector={props.inspector}
        overlays={props.overlays}
      />
    );
  }
  return <DesktopWorkspaceShell {...props} />;
}
