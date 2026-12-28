import { Dialog } from "@base-ui/react/dialog";
import { Popover } from "@base-ui/react/popover";
import { useT } from "@vael/i18n/react";
import { X } from "lucide-react";
import {
  type ComponentPropsWithoutRef,
  type CSSProperties,
  createContext,
  type ReactNode,
  type PointerEvent as ReactPointerEvent,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";
import { skipTouchInitialFocus } from "../lib/input-device.js";
import {
  computeSheetTranslateY,
  computeVerticalVelocity,
  type PointerSample,
  shouldDismissSheet,
} from "../lib/sheet-gesture.js";
import { useViewport } from "../lib/viewport.js";
import styles from "../styles/adaptive-overlay.module.css";

interface AdaptiveOverlayContextValue {
  isCompact: boolean;
  open: boolean;
  setOpen: (next: boolean) => void;
}

const AdaptiveOverlayContext = createContext<AdaptiveOverlayContextValue | null>(null);

function useAdaptiveOverlayContext(): AdaptiveOverlayContextValue {
  const ctx = useContext(AdaptiveOverlayContext);
  if (!ctx) {
    throw new Error("AdaptiveOverlay subcomponents must be used within AdaptiveOverlay.Root");
  }
  return ctx;
}

export interface AdaptiveOverlayRootProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Force a specific presentation mode instead of following `useViewport().isCompact`. */
  mode?: "auto" | "popover" | "sheet";
  children: ReactNode;
}

function AdaptiveOverlayRoot({
  open,
  onOpenChange,
  mode = "auto",
  children,
}: AdaptiveOverlayRootProps) {
  const { isCompact: viewportCompact } = useViewport();
  const isCompact = mode === "sheet" ? true : mode === "popover" ? false : viewportCompact;

  const ctxValue: AdaptiveOverlayContextValue = {
    isCompact,
    open,
    setOpen: onOpenChange,
  };

  if (isCompact) {
    return (
      <AdaptiveOverlayContext.Provider value={ctxValue}>
        <Dialog.Root open={open} onOpenChange={onOpenChange}>
          {children}
        </Dialog.Root>
      </AdaptiveOverlayContext.Provider>
    );
  }

  return (
    <AdaptiveOverlayContext.Provider value={ctxValue}>
      <Popover.Root open={open} onOpenChange={onOpenChange}>
        {children}
      </Popover.Root>
    </AdaptiveOverlayContext.Provider>
  );
}

type AdaptiveOverlayTriggerProps = ComponentPropsWithoutRef<typeof Popover.Trigger>;

function AdaptiveOverlayTrigger(props: AdaptiveOverlayTriggerProps) {
  const { isCompact } = useAdaptiveOverlayContext();
  if (isCompact) {
    return <Dialog.Trigger {...(props as ComponentPropsWithoutRef<typeof Dialog.Trigger>)} />;
  }
  return <Popover.Trigger {...props} />;
}

export interface AdaptiveOverlayContentProps
  extends Omit<ComponentPropsWithoutRef<"div">, "title"> {
  /** Accessible title rendered in the compact Bottom Sheet header. */
  title?: ReactNode;
  /** Optional trailing controls in the compact Bottom Sheet header. */
  headerRight?: ReactNode;
  /** Omit the compact sheet title row (retains the drag grabber). */
  hideSheetHeader?: boolean;
  /** Desktop Popover placement side. */
  side?: "top" | "bottom" | "left" | "right";
  /** Desktop Popover alignment. */
  align?: "start" | "center" | "end";
  /** Desktop Popover offset from trigger. */
  sideOffset?: number;
  /** Desktop Popover.Popup inline styles (not applied to the compact Bottom Sheet shell). */
  style?: CSSProperties;
  /** Initial focus control passed through to Base UI (defaults to `skipTouchInitialFocus`). */
  initialFocus?: ComponentPropsWithoutRef<typeof Popover.Popup>["initialFocus"];
  children: ReactNode;
}

function AdaptiveOverlayContent({
  title,
  headerRight,
  hideSheetHeader = false,
  side = "bottom",
  align = "start",
  sideOffset = 6,
  className,
  style,
  initialFocus = skipTouchInitialFocus,
  children,
  ...rest
}: AdaptiveOverlayContentProps) {
  const { t } = useT();
  const { isCompact, open, setOpen } = useAdaptiveOverlayContext();
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const [dragY, setDragY] = useState(0);
  const [dragging, setDragging] = useState(false);

  const dragStateRef = useRef<{
    pointerId: number;
    startY: number;
    sheetHeight: number;
    samples: PointerSample[];
  } | null>(null);

  useEffect(() => {
    if (!open) {
      dragStateRef.current = null;
      setDragging(false);
      setDragY(0);
    }
  }, [open]);

  function onHandlePointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    // Allow close button / interactive controls inside header to handle taps normally.
    if ((e.target as HTMLElement | null)?.closest("button, a, input, select, textarea")) {
      return;
    }
    const sheetEl = sheetRef.current;
    const sheetHeight = sheetEl?.getBoundingClientRect().height ?? 360;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic pointer events without an active pointer ID
    }
    dragStateRef.current = {
      pointerId: e.pointerId,
      startY: e.clientY,
      sheetHeight,
      samples: [{ y: e.clientY, t: e.timeStamp }],
    };
    setDragging(true);
  }

  function onHandlePointerMove(e: ReactPointerEvent<HTMLDivElement>) {
    const state = dragStateRef.current;
    if (!state || state.pointerId !== e.pointerId) return;
    const deltaY = e.clientY - state.startY;
    state.samples.push({ y: e.clientY, t: e.timeStamp });
    if (state.samples.length > 8) {
      state.samples.shift();
    }
    setDragY(computeSheetTranslateY(deltaY, state.sheetHeight));
  }

  function finishDrag(e: ReactPointerEvent<HTMLDivElement>, cancelled = false) {
    const state = dragStateRef.current;
    if (!state || state.pointerId !== e.pointerId) return;
    dragStateRef.current = null;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore capture release errors
    }

    const offsetY = computeSheetTranslateY(e.clientY - state.startY, state.sheetHeight);
    const velocity = computeVerticalVelocity(state.samples);
    setDragging(false);

    if (
      !cancelled &&
      shouldDismissSheet({
        offsetY,
        velocityPxPerSec: velocity,
        sheetHeight: state.sheetHeight,
      })
    ) {
      setDragY(0);
      setOpen(false);
    } else {
      setDragY(0);
    }
  }

  if (isCompact) {
    const sheetVars = {
      "--sheet-drag-y": `${Math.round(dragY)}px`,
    } as CSSProperties;

    return (
      <Dialog.Portal>
        <Dialog.Backdrop className={styles.sheetBackdrop} />
        <Dialog.Popup
          ref={sheetRef}
          className={styles.sheetPopup}
          style={sheetVars}
          data-dragging={dragging ? "true" : undefined}
          initialFocus={
            initialFocus as ComponentPropsWithoutRef<typeof Dialog.Popup>["initialFocus"]
          }
        >
          <div
            className={styles.sheetHandleArea}
            onPointerDown={onHandlePointerDown}
            onPointerMove={onHandlePointerMove}
            onPointerUp={(e) => finishDrag(e, false)}
            onPointerCancel={(e) => finishDrag(e, true)}
          >
            <div className={styles.sheetGrabberWrap} aria-hidden="true">
              <span className={styles.sheetGrabber} />
            </div>
            {!hideSheetHeader && (
              <div className={styles.sheetHeader}>
                {title ? (
                  <Dialog.Title className={styles.sheetTitle}>{title}</Dialog.Title>
                ) : (
                  <span className={styles.sheetTitle} />
                )}
                <div className={styles.sheetHeaderRight}>
                  {headerRight}
                  <Dialog.Close
                    className={styles.sheetCloseBtn}
                    aria-label={t("common.actions.close")}
                  >
                    <X size={15} />
                  </Dialog.Close>
                </div>
              </div>
            )}
          </div>

          <div className={styles.sheetBody}>
            <div
              {...rest}
              className={className ? `${className} ${styles.sheetInner}` : styles.sheetInner}
              data-adaptive-sheet="true"
            >
              {children}
            </div>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    );
  }

  return (
    <Popover.Portal>
      <Popover.Positioner side={side} align={align} sideOffset={sideOffset}>
        <Popover.Popup {...rest} className={className} style={style} initialFocus={initialFocus}>
          {children}
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  );
}

/**
 * Cross-platform overlay primitive:
 * - Expanded (desktop) viewports: anchored `@base-ui/react/popover`
 * - Compact (mobile) viewports: swipe-dismissible `@base-ui/react/dialog` Bottom Sheet
 */
export const AdaptiveOverlay = {
  Root: AdaptiveOverlayRoot,
  Trigger: AdaptiveOverlayTrigger,
  Content: AdaptiveOverlayContent,
};
