import { useCallback, useEffect, useRef, useState } from "react";
import layout from "../styles/layout.module.css";

export interface SplitSashDragBounds {
  startWidth: number;
  min: number;
  max: number;
}

export function SplitSash({
  edge,
  ariaLabel,
  valueNow,
  valueMin,
  valueMax,
  onDragStart,
  onDrag,
  onDragEnd,
  onDraggingChange,
  onStep,
  onReset,
}: {
  /** Which side of the owning pane this sash sits on.
   * - `"right"`: left sidebar's right border (dragging right widens)
   * - `"left"`: right inspector's left border (dragging left widens)
   */
  edge: "left" | "right";
  ariaLabel: string;
  valueNow: number;
  valueMin: number;
  valueMax: number;
  onDragStart: () => SplitSashDragBounds;
  onDrag: (nextWidth: number) => void;
  onDragEnd: (finalWidth: number) => void;
  onDraggingChange?: (dragging: boolean) => void;
  onStep: (delta: number) => void;
  onReset: () => void;
}) {
  const [dragging, setDragging] = useState(false);
  const cleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      cleanupRef.current?.();
      cleanupRef.current = null;
    };
  }, []);

  const handlePointerDown = useCallback(
    (event: React.PointerEvent<HTMLHRElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();

      const bounds = onDragStart();
      const startX = event.clientX;
      const direction = edge === "right" ? 1 : -1;
      let latestWidth = bounds.startWidth;
      let rafId: number | null = null;
      let moved = false;

      setDragging(true);
      onDraggingChange?.(true);
      document.body.dataset.vaelResizing = "col";

      const flushFrame = () => {
        rafId = null;
        onDrag(latestWidth);
      };

      const onPointerMove = (moveEvent: PointerEvent) => {
        const delta = (moveEvent.clientX - startX) * direction;
        if (!moved && Math.abs(delta) < 1) return;
        moved = true;
        const clamped = Math.max(
          bounds.min,
          Math.min(bounds.max, Math.round(bounds.startWidth + delta)),
        );
        if (clamped === latestWidth) return;
        latestWidth = clamped;
        if (rafId === null) {
          rafId = window.requestAnimationFrame(flushFrame);
        }
      };

      const finish = () => {
        if (rafId !== null) {
          window.cancelAnimationFrame(rafId);
          rafId = null;
        }
        window.removeEventListener("pointermove", onPointerMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        delete document.body.dataset.vaelResizing;
        cleanupRef.current = null;
        setDragging(false);
        onDraggingChange?.(false);
        if (moved) {
          onDrag(latestWidth);
          onDragEnd(latestWidth);
        }
      };

      cleanupRef.current = () => {
        if (rafId !== null) {
          window.cancelAnimationFrame(rafId);
          rafId = null;
        }
        window.removeEventListener("pointermove", onPointerMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
        delete document.body.dataset.vaelResizing;
        onDraggingChange?.(false);
      };

      window.addEventListener("pointermove", onPointerMove);
      window.addEventListener("pointerup", finish);
      window.addEventListener("pointercancel", finish);
    },
    [edge, onDragStart, onDrag, onDragEnd, onDraggingChange],
  );

  const handleKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLHRElement>) => {
      const step = event.shiftKey ? 48 : 16;
      const direction = edge === "right" ? 1 : -1;
      if (event.key === "ArrowRight") {
        event.preventDefault();
        onStep(step * direction);
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        onStep(-step * direction);
      } else if (event.key === "Home") {
        event.preventDefault();
        onStep(-9999);
      } else if (event.key === "End") {
        event.preventDefault();
        onStep(9999);
      } else if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        onReset();
      }
    },
    [edge, onStep, onReset],
  );

  return (
    <>
      <hr
        className={layout.splitSash}
        data-edge={edge}
        data-dragging={dragging ? "true" : "false"}
        aria-label={ariaLabel}
        aria-orientation="vertical"
        aria-valuemin={valueMin}
        aria-valuemax={valueMax}
        aria-valuenow={valueNow}
        tabIndex={0}
        title={`${ariaLabel} · Double-click to reset`}
        onPointerDown={handlePointerDown}
        onDoubleClick={(e) => {
          e.preventDefault();
          onReset();
        }}
        onKeyDown={handleKeyDown}
      />
      {dragging && <div className={layout.resizeShield} aria-hidden="true" />}
    </>
  );
}
