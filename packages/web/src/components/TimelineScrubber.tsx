import { Loader2 } from "lucide-react";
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

type HoverTarget =
  | { kind: "item"; item: TimelineScrubberItem; windowIdx: number }
  | { kind: "top" }
  | { kind: "bottom" };

const MIN_VIEWPORT_WIDTH = 840;
const CARD_HALF_HEIGHT_ESTIMATE = 68;
const TICK_ROW_HEIGHT = 11;
const EDGE_CONTROLS_RESERVE_PX = 68;
const MIN_WINDOW_TICKS = 12;
const MAX_WINDOW_TICKS = 28;
const DEFAULT_PAGE_SIZE = 20;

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
  visibleRunIds,
  onSelectRun,
  hasMoreEarlier = false,
  earlierCount = 0,
  loadingEarlier = false,
  onLoadEarlier,
  hasMoreNewer = false,
  newerCount = 0,
  loadingNewer = false,
  onLoadNewer,
}: {
  items: TimelineScrubberItem[];
  viewportRef: RefObject<HTMLDivElement | null>;
  visibleRunIds: ReadonlySet<string>;
  onSelectRun: (runId: string) => void;
  hasMoreEarlier?: boolean;
  earlierCount?: number;
  loadingEarlier?: boolean;
  onLoadEarlier?: () => void;
  hasMoreNewer?: boolean;
  newerCount?: number;
  loadingNewer?: boolean;
  onLoadNewer?: () => void;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [hasRoom, setHasRoom] = useState(false);
  const [maxVisibleTicks, setMaxVisibleTicks] = useState(MAX_WINDOW_TICKS);
  const [hoverTarget, setHoverTarget] = useState<HoverTarget | null>(null);
  const [anchorY, setAnchorY] = useState<number>(0);

  // Explicit window start when user clicks top/bottom edge controls; null follows visible viewport
  const [manualWindowStart, setManualWindowStart] = useState<number | null>(null);
  const prevVisibleKeyRef = useRef<string>("");

  // Auto-hide whenever the conversation viewport does not have safe horizontal margin,
  // and adapt max visible ticks to available vertical height so ticks stay crisp and easy to target.
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;

    const update = () => {
      setHasRoom(el.clientWidth >= MIN_VIEWPORT_WIDTH);
      const usableHeight = Math.max(0, el.clientHeight - 36 - EDGE_CONTROLS_RESERVE_PX);
      const fitCount = Math.floor(usableHeight / TICK_ROW_HEIGHT);
      setMaxVisibleTicks(Math.max(MIN_WINDOW_TICKS, Math.min(MAX_WINDOW_TICKS, fitCount)));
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

  // Clear manual window override once the user actively scrolls the timeline viewport
  const visibleKey = useMemo(() => {
    if (visibleRunIds.size === 0) return "";
    return [...visibleRunIds].sort().join(",");
  }, [visibleRunIds]);

  useEffect(() => {
    if (prevVisibleKeyRef.current && prevVisibleKeyRef.current !== visibleKey) {
      setManualWindowStart(null);
    }
    prevVisibleKeyRef.current = visibleKey;
  }, [visibleKey]);

  const { windowStart, windowEnd, visibleItems } = useMemo(() => {
    const total = items.length;
    if (total <= maxVisibleTicks) {
      return { windowStart: 0, windowEnd: total, visibleItems: items };
    }

    const maxStart = total - maxVisibleTicks;

    let start: number;
    if (manualWindowStart !== null) {
      start = Math.max(0, Math.min(maxStart, manualWindowStart));
    } else {
      // Center the sliding window around currently visible turns (defaulting to the latest tail)
      let firstVisible = -1;
      let lastVisible = -1;
      for (let i = 0; i < total; i++) {
        const item = items[i];
        if (item && visibleRunIds.has(item.id)) {
          if (firstVisible === -1) firstVisible = i;
          lastVisible = i;
        }
      }
      if (firstVisible === -1) {
        start = maxStart;
      } else {
        const center = Math.floor((firstVisible + lastVisible) / 2);
        start = Math.max(0, Math.min(maxStart, center - Math.floor(maxVisibleTicks / 2)));
      }
    }

    const end = Math.min(total, start + maxVisibleTicks);
    return {
      windowStart: start,
      windowEnd: end,
      visibleItems: items.slice(start, end),
    };
  }, [items, maxVisibleTicks, manualWindowStart, visibleRunIds]);

  if (!hasRoom || (items.length < 2 && !hasMoreEarlier && !hasMoreNewer)) {
    return null;
  }

  const hiddenAboveCount = windowStart;
  const hiddenBelowCount = Math.max(0, items.length - windowEnd);
  const showTopAction = hiddenAboveCount > 0 || (hasMoreEarlier && Boolean(onLoadEarlier));
  const showBottomAction = hiddenBelowCount > 0 || (hasMoreNewer && Boolean(onLoadNewer));

  const rootHeight = rootRef.current?.clientHeight ?? 0;
  const clampedCardTop =
    rootHeight > 0
      ? Math.min(
          Math.max(anchorY, CARD_HALF_HEIGHT_ESTIMATE),
          Math.max(CARD_HALF_HEIGHT_ESTIMATE, rootHeight - CARD_HALF_HEIGHT_ESTIMATE),
        )
      : anchorY;

  function updateAnchor(target: HTMLElement) {
    const rootRect = rootRef.current?.getBoundingClientRect();
    const btnRect = target.getBoundingClientRect();
    if (rootRect) {
      setAnchorY(btnRect.top - rootRect.top + btnRect.height / 2);
    }
  }

  function handleTopActionClick() {
    if (loadingEarlier) return;
    if (hiddenAboveCount > 0) {
      const step = Math.max(8, Math.floor(maxVisibleTicks * 0.65));
      setManualWindowStart(Math.max(0, windowStart - step));
      return;
    }
    if (hasMoreEarlier && onLoadEarlier) {
      setManualWindowStart(0);
      void onLoadEarlier();
    }
  }

  function handleBottomActionClick() {
    if (loadingNewer) return;
    if (hiddenBelowCount > 0) {
      const step = Math.max(8, Math.floor(maxVisibleTicks * 0.65));
      const maxStart = Math.max(0, items.length - maxVisibleTicks);
      const nextStart = Math.min(maxStart, windowStart + step);
      setManualWindowStart(nextStart >= maxStart ? null : nextStart);
      return;
    }
    if (hasMoreNewer && onLoadNewer) {
      void onLoadNewer();
    }
  }

  const hoveredWindowIdx = hoverTarget?.kind === "item" ? hoverTarget.windowIdx : null;

  return (
    <div ref={rootRef} className={styles.scrubberRoot}>
      <nav
        className={styles.scrubberRail}
        onMouseLeave={() => setHoverTarget(null)}
        aria-label="Jump to conversation turn"
      >
        {showTopAction && (
          <button
            type="button"
            className={styles.edgeActionBtn}
            data-edge="top"
            data-hovered={hoverTarget?.kind === "top" ? "true" : "false"}
            disabled={loadingEarlier}
            aria-label={
              hiddenAboveCount > 0
                ? `Show earlier turns (${hiddenAboveCount} more above)`
                : earlierCount > 0
                  ? `Load earlier turns (${earlierCount} remaining)`
                  : "Load earlier turns"
            }
            onMouseEnter={(e) => {
              setHoverTarget({ kind: "top" });
              updateAnchor(e.currentTarget);
            }}
            onFocus={(e) => {
              setHoverTarget({ kind: "top" });
              updateAnchor(e.currentTarget);
            }}
            onBlur={() => setHoverTarget(null)}
            onClick={handleTopActionClick}
          >
            {loadingEarlier ? (
              <Loader2 size={10} className={styles.edgeSpinner} />
            ) : (
              <svg
                width="9"
                height="6"
                viewBox="0 0 9 6"
                fill="none"
                aria-hidden="true"
                className={styles.edgeChevron}
              >
                <path
                  d="M1 4.75L4.5 1.25L8 4.75"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            )}
          </button>
        )}

        {visibleItems.map((item, windowIdx) => {
          const distance =
            hoveredWindowIdx === null
              ? Number.POSITIVE_INFINITY
              : Math.abs(windowIdx - hoveredWindowIdx);
          const width = getTickWidth(distance);
          const isVisible = visibleRunIds.has(item.id);
          const isHovered = hoveredWindowIdx === windowIdx;

          return (
            <button
              key={item.id}
              type="button"
              className={styles.tickBtn}
              style={{ height: TICK_ROW_HEIGHT }}
              data-visible={isVisible ? "true" : "false"}
              data-hovered={isHovered ? "true" : "false"}
              data-tone={item.tone}
              aria-label={`Jump to turn ${item.index}: ${item.headline}`}
              onMouseEnter={(e) => {
                setHoverTarget({ kind: "item", item, windowIdx });
                updateAnchor(e.currentTarget);
              }}
              onFocus={(e) => {
                setHoverTarget({ kind: "item", item, windowIdx });
                updateAnchor(e.currentTarget);
              }}
              onBlur={() => setHoverTarget(null)}
              onClick={() => onSelectRun(item.id)}
            >
              <span className={styles.tickBar} style={{ width }} />
            </button>
          );
        })}

        {showBottomAction && (
          <button
            type="button"
            className={styles.edgeActionBtn}
            data-edge="bottom"
            data-hovered={hoverTarget?.kind === "bottom" ? "true" : "false"}
            disabled={loadingNewer}
            aria-label={
              hiddenBelowCount > 0
                ? `Show newer turns (${hiddenBelowCount} more below)`
                : newerCount > 0
                  ? `Load newer turns (${newerCount} remaining)`
                  : "Load newer turns"
            }
            onMouseEnter={(e) => {
              setHoverTarget({ kind: "bottom" });
              updateAnchor(e.currentTarget);
            }}
            onFocus={(e) => {
              setHoverTarget({ kind: "bottom" });
              updateAnchor(e.currentTarget);
            }}
            onBlur={() => setHoverTarget(null)}
            onClick={handleBottomActionClick}
          >
            {loadingNewer ? (
              <Loader2 size={10} className={styles.edgeSpinner} />
            ) : (
              <svg
                width="9"
                height="6"
                viewBox="0 0 9 6"
                fill="none"
                aria-hidden="true"
                className={styles.edgeChevron}
              >
                <path
                  d="M1 1.25L4.5 4.75L8 1.25"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            )}
          </button>
        )}
      </nav>

      {hoverTarget?.kind === "item" && (
        <div className={styles.previewCard} style={{ top: clampedCardTop }}>
          <div className={styles.previewMeta}>
            <span className="mono">
              #{hoverTarget.item.index} · {hoverTarget.item.metaLabel}
            </span>
            {hoverTarget.item.badgeLabel && (
              <span
                className={ui.badge}
                data-tone={
                  hoverTarget.item.tone === "decision"
                    ? "decision"
                    : hoverTarget.item.tone === "failed"
                      ? "failed"
                      : "active"
                }
              >
                {hoverTarget.item.badgeLabel}
              </span>
            )}
          </div>
          <div className={styles.previewHeadline}>{hoverTarget.item.headline}</div>
          {hoverTarget.item.preview && (
            <div className={styles.previewBody}>{hoverTarget.item.preview}</div>
          )}
        </div>
      )}

      {hoverTarget?.kind === "top" && showTopAction && (
        <div className={styles.previewCard} style={{ top: clampedCardTop }}>
          <div className={styles.previewMeta}>
            <span>
              {hiddenAboveCount > 0
                ? `${hiddenAboveCount} earlier above${earlierCount > 0 ? ` · ${earlierCount} unloaded` : ""}`
                : earlierCount > 0
                  ? `${earlierCount} earlier turn${earlierCount === 1 ? "" : "s"}`
                  : "Earlier history"}
            </span>
          </div>
          <div className={styles.previewHeadline}>
            {loadingEarlier
              ? "Loading earlier turns…"
              : hiddenAboveCount > 0
                ? "Show earlier turns"
                : `Load ${Math.min(DEFAULT_PAGE_SIZE, earlierCount || DEFAULT_PAGE_SIZE)} earlier turns`}
          </div>
        </div>
      )}

      {hoverTarget?.kind === "bottom" && showBottomAction && (
        <div className={styles.previewCard} style={{ top: clampedCardTop }}>
          <div className={styles.previewMeta}>
            <span>
              {hiddenBelowCount > 0
                ? `${hiddenBelowCount} newer below`
                : newerCount > 0
                  ? `${newerCount} newer turn${newerCount === 1 ? "" : "s"}`
                  : "Newer turns"}
            </span>
          </div>
          <div className={styles.previewHeadline}>
            {loadingNewer
              ? "Loading newer turns…"
              : hiddenBelowCount > 0
                ? "Show newer turns"
                : `Load ${Math.min(DEFAULT_PAGE_SIZE, newerCount || DEFAULT_PAGE_SIZE)} newer turns`}
          </div>
        </div>
      )}
    </div>
  );
}
