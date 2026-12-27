import {
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  TIMELINE_ALWAYS_MOUNT_CHUNKS,
  type TimelineChunk,
  type TimelineChunkEntry,
} from "../lib/timeline-chunks.js";
import { computeAboveViewportChunkShift } from "../lib/timeline-scroll-anchor.js";

/**
 * Standard-flow timeline renderer with Measured Chunk Offscreen Unmounting.
 *
 * Design invariants:
 * - Zero `position: absolute`, zero `visibility: hidden`, zero height estimation,
 *   and zero programmatic `scrollTop` mutation during normal same-width scroll
 *   (preventing iOS WebKit blank-screen deadlocks and momentum-scroll jitter).
 * - When a conversation has `<= TIMELINE_ALWAYS_MOUNT_CHUNKS` chunks (<= 60 turns),
 *   every chunk stays mounted unconditionally as plain flow DOM.
 * - For very long histories (hundreds of turns loaded via pagination), chunks
 *   more than 2 viewports outside the scroll root collapse to an empty `<div>`
 *   preserving their exact previously measured pixel height, keeping active DOM
 *   bounded O(1) while scrolling remains 100% native and jump-free.
 * - When container width changes (e.g. inspector resize or device rotation),
 *   collapsed offscreen chunks stay collapsed instead of remounting en masse;
 *   when one later approaches the viewport and remounts strictly above it at
 *   the new width, its exact height delta is compensated pre-paint.
 */

interface MeasuredBox {
  height: number;
  width: number;
}

const OFFSCREEN_ROOT_MARGIN = "200% 0px 200% 0px";

interface TimelineChunkViewProps<T> {
  chunk: TimelineChunk<T>;
  scrollRef: RefObject<HTMLDivElement | null>;
  alwaysMounted: boolean;
  onAboveViewportHeightShift?: (deltaPx: number) => void;
  renderItem: (item: T, index: number) => ReactNode;
}

function TimelineChunkView<T>({
  chunk,
  scrollRef,
  alwaysMounted,
  onAboveViewportHeightShift,
  renderItem,
}: TimelineChunkViewProps<T>) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [nearViewport, setNearViewport] = useState(true);
  const [measured, setMeasured] = useState<MeasuredBox | null>(null);
  const measuredRef = useRef<MeasuredBox | null>(null);
  measuredRef.current = measured;
  const wasCollapsedRef = useRef(false);
  const collapsedBoxRef = useRef<MeasuredBox | null>(null);
  const onAboveViewportHeightShiftRef = useRef(onAboveViewportHeightShift);
  onAboveViewportHeightShiftRef.current = onAboveViewportHeightShift;

  // A chunk only unmounts its children after it has been measured at least once
  // AND has scrolled more than 2 viewports away AND is not pinned/tail/small-list.
  const isMounted = alwaysMounted || nearViewport || measured === null || measured.height <= 0;

  // Track proximity to the scroll viewport using IntersectionObserver.
  useEffect(() => {
    if (alwaysMounted) {
      setNearViewport(true);
      return;
    }
    const host = hostRef.current;
    const root = scrollRef.current;
    if (!host || !root || typeof IntersectionObserver === "undefined") {
      setNearViewport(true);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1];
        if (!entry) return;
        setNearViewport(entry.isIntersecting);
      },
      {
        root,
        rootMargin: OFFSCREEN_ROOT_MARGIN,
        threshold: 0,
      },
    );
    io.observe(host);
    return () => io.disconnect();
  }, [alwaysMounted, scrollRef]);

  // Continuously record exact rendered dimensions while mounted so an offscreen
  // collapse preserves the chunk's height to the exact pixel, and compensate
  // pre-paint if a previously collapsed chunk remounts above the viewport at a
  // different width.
  useLayoutEffect(() => {
    if (!isMounted) {
      if (measuredRef.current) {
        wasCollapsedRef.current = true;
        collapsedBoxRef.current = measuredRef.current;
      }
      return;
    }
    const host = hostRef.current;
    if (!host) return;

    const record = (checkRemountShift: boolean) => {
      const rect = host.getBoundingClientRect();
      const height = Math.round(rect.height);
      const width = Math.round(rect.width);
      if (height <= 0 || width <= 0) return;

      if (checkRemountShift && wasCollapsedRef.current) {
        wasCollapsedRef.current = false;
        const collapsed = collapsedBoxRef.current;
        collapsedBoxRef.current = null;
        const root = scrollRef.current;
        if (collapsed && root) {
          const delta = computeAboveViewportChunkShift({
            prevHeight: collapsed.height,
            prevWidth: collapsed.width,
            nextHeight: height,
            nextWidth: width,
            chunkTop: rect.top,
            viewportTop: root.getBoundingClientRect().top,
          });
          if (delta !== 0) {
            onAboveViewportHeightShiftRef.current?.(delta);
          }
        }
      }

      const prev = measuredRef.current;
      if (prev && prev.height === height && prev.width === width) return;
      const next = { height, width };
      measuredRef.current = next;
      setMeasured(next);
    };

    record(true);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => record(false));
    ro.observe(host);
    return () => ro.disconnect();
  }, [isMounted, scrollRef]);

  return (
    <div
      ref={hostRef}
      data-timeline-chunk={chunk.id}
      data-chunk-collapsed={isMounted ? undefined : "true"}
      style={
        !isMounted && measured
          ? { height: `${measured.height}px`, minHeight: `${measured.height}px` }
          : undefined
      }
    >
      {isMounted
        ? chunk.entries.map((entry: TimelineChunkEntry<T>) => renderItem(entry.item, entry.index))
        : null}
    </div>
  );
}

export interface ChunkedTimelineProps<T> {
  chunks: readonly TimelineChunk<T>[];
  scrollRef: RefObject<HTMLDivElement | null>;
  pinnedChunkIds?: ReadonlySet<string>;
  onAboveViewportHeightShift?: (deltaPx: number) => void;
  renderItem: (item: T, index: number) => ReactNode;
}

export function ChunkedTimeline<T>({
  chunks,
  scrollRef,
  pinnedChunkIds,
  onAboveViewportHeightShift,
  renderItem,
}: ChunkedTimelineProps<T>) {
  const keepAllMounted = chunks.length <= TIMELINE_ALWAYS_MOUNT_CHUNKS;

  return (
    <>
      {chunks.map((chunk, idx) => {
        const isLast = idx === chunks.length - 1;
        const isPinned = pinnedChunkIds?.has(chunk.id) ?? false;
        return (
          <TimelineChunkView
            key={chunk.id}
            chunk={chunk}
            scrollRef={scrollRef}
            alwaysMounted={keepAllMounted || isLast || isPinned}
            onAboveViewportHeightShift={onAboveViewportHeightShift}
            renderItem={renderItem}
          />
        );
      })}
    </>
  );
}
