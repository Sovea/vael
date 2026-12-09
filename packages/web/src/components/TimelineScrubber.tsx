import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import styles from "../styles/timeline-scrubber.module.css";
import ui from "../styles/ui.module.css";

export interface TimelineScrubberItem {
  id: string;
  index: number;
  headline: string;
  preview: string;
  metaLabel: string;
  tone: "default" | "decision" | "failed" | "active";
  badgeLabel?: string;
}

const MIN_VIEWPORT_WIDTH = 840;
const CARD_HALF_HEIGHT_ESTIMATE = 68;

function getTickWidth(distance: number): number {
  if (distance === 0) return 26;
  if (distance === 1) return 19;
  if (distance === 2) return 14;
  if (distance === 3) return 11;
  return 9;
}

export function TimelineScrubber({
  items,
  viewportRef,
  scrollContainerRef,
  onSelectRun,
}: {
  items: TimelineScrubberItem[];
  viewportRef: RefObject<HTMLDivElement | null>;
  scrollContainerRef: RefObject<HTMLDivElement | null>;
  onSelectRun: (runId: string) => void;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [hasRoom, setHasRoom] = useState(false);
  const [visibleIds, setVisibleIds] = useState<Set<string>>(new Set());
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [anchorY, setAnchorY] = useState<number>(0);

  // Auto-hide whenever the conversation viewport does not have safe horizontal margin
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;

    const update = () => {
      setHasRoom(el.clientWidth >= MIN_VIEWPORT_WIDTH);
    };
    update();

    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", update);
      return () => window.removeEventListener("resize", update);
    }

    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [viewportRef]);

  const itemIdsKey = useMemo(() => items.map((i) => i.id).join(","), [items]);

  // Track which top-level turns intersect the current scroll viewport
  useEffect(() => {
    if (!hasRoom || items.length < 2) return;
    const scrollEl = scrollContainerRef.current;
    if (!scrollEl || typeof IntersectionObserver === "undefined") return;

    const idSet = new Set(itemIdsKey ? itemIdsKey.split(",") : []);
    const targets = Array.from(
      scrollEl.querySelectorAll<HTMLElement>("[data-timeline-run-id]"),
    ).filter((node) => {
      const id = node.dataset.timelineRunId;
      return Boolean(id && idSet.has(id));
    });

    if (targets.length === 0) return;

    const visibleMap = new Map<string, boolean>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const id = (entry.target as HTMLElement).dataset.timelineRunId;
          if (id) {
            visibleMap.set(id, entry.isIntersecting);
          }
        }
        const next = new Set<string>();
        for (const [id, isVis] of visibleMap) {
          if (isVis) next.add(id);
        }
        setVisibleIds(next);
      },
      {
        root: scrollEl,
        threshold: 0.05,
      },
    );

    for (const target of targets) {
      observer.observe(target);
    }

    return () => observer.disconnect();
  }, [hasRoom, items.length, itemIdsKey, scrollContainerRef]);

  if (!hasRoom || items.length < 2) {
    return null;
  }

  const rowHeight = items.length > 42 ? 7 : items.length > 24 ? 9 : 11;
  const hoveredItem = hoveredIdx !== null ? (items[hoveredIdx] ?? null) : null;

  const rootHeight = rootRef.current?.clientHeight ?? 0;
  const clampedCardTop =
    rootHeight > 0
      ? Math.min(
          Math.max(anchorY, CARD_HALF_HEIGHT_ESTIMATE),
          Math.max(CARD_HALF_HEIGHT_ESTIMATE, rootHeight - CARD_HALF_HEIGHT_ESTIMATE),
        )
      : anchorY;

  function handleTickHover(idx: number, target: HTMLElement) {
    setHoveredIdx(idx);
    const rootRect = rootRef.current?.getBoundingClientRect();
    const btnRect = target.getBoundingClientRect();
    if (rootRect) {
      setAnchorY(btnRect.top - rootRect.top + btnRect.height / 2);
    }
  }

  return (
    <div ref={rootRef} className={styles.scrubberRoot}>
      <nav
        className={styles.scrubberRail}
        onMouseLeave={() => setHoveredIdx(null)}
        aria-label="Jump to conversation turn"
      >
        {items.map((item, idx) => {
          const distance =
            hoveredIdx === null ? Number.POSITIVE_INFINITY : Math.abs(idx - hoveredIdx);
          const width = getTickWidth(distance);
          const isVisible = visibleIds.has(item.id);
          const isHovered = hoveredIdx === idx;

          return (
            <button
              key={item.id}
              type="button"
              className={styles.tickBtn}
              style={{ height: rowHeight }}
              data-visible={isVisible ? "true" : "false"}
              data-hovered={isHovered ? "true" : "false"}
              data-tone={item.tone}
              aria-label={`Jump to turn ${item.index}: ${item.headline}`}
              onMouseEnter={(e) => handleTickHover(idx, e.currentTarget)}
              onFocus={(e) => handleTickHover(idx, e.currentTarget)}
              onBlur={() => setHoveredIdx(null)}
              onClick={() => onSelectRun(item.id)}
            >
              <span className={styles.tickBar} style={{ width }} />
            </button>
          );
        })}
      </nav>

      {hoveredItem && (
        <div className={styles.previewCard} style={{ top: clampedCardTop }}>
          <div className={styles.previewMeta}>
            <span className="mono">
              #{hoveredItem.index} · {hoveredItem.metaLabel}
            </span>
            {hoveredItem.badgeLabel && (
              <span
                className={ui.badge}
                data-tone={
                  hoveredItem.tone === "decision"
                    ? "decision"
                    : hoveredItem.tone === "failed"
                      ? "failed"
                      : "active"
                }
              >
                {hoveredItem.badgeLabel}
              </span>
            )}
          </div>
          <div className={styles.previewHeadline}>{hoveredItem.headline}</div>
          {hoveredItem.preview && <div className={styles.previewBody}>{hoveredItem.preview}</div>}
        </div>
      )}
    </div>
  );
}
