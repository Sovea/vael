import { useT } from "@vael/i18n/react";
import { stripMarkdownToPlainText } from "@vael/shared";
import { Loader2 } from "lucide-react";
import { AnimatePresence } from "motion/react";
import * as m from "motion/react-m";
import {
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/timeline-scrubber.module.css";
import ui from "../styles/ui.module.css";
import { VAEL_SPRING_SNAPPY } from "../ui/index.js";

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

function ScrubberItemPreview({ item }: { item: TimelineScrubberItem }) {
  const isActive = item.tone === "active";
  const liveTranscript = useVaelStore((s) => (isActive ? s.liveTranscripts[item.id] : undefined));
  const livePreview =
    isActive && liveTranscript?.assistantText
      ? stripMarkdownToPlainText(liveTranscript.assistantText, 180)
      : "";
  const text = livePreview || item.preview;
  if (!text) return null;
  return <div className={styles.previewBody}>{text}</div>;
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
  const { t } = useT();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const railRef = useRef<HTMLElement | null>(null);
  const scrubbingRef = useRef<{ pointerId: number; lastRunId: string | null } | null>(null);
  const [isScrubbing, setIsScrubbing] = useState(false);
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

  function scrubToClientY(clientY: number, selectRun: boolean) {
    const rail = railRef.current;
    const rootRect = rootRef.current?.getBoundingClientRect();
    if (!rail || !rootRect || visibleItems.length === 0) return;

    const tickNodes = rail.querySelectorAll<HTMLElement>("[data-scrub-idx]");
    if (tickNodes.length === 0) return;

    let closestIdx = 0;
    let closestDist = Number.POSITIVE_INFINITY;
    let closestCenterY = rootRect.height / 2;

    for (const node of tickNodes) {
      const rect = node.getBoundingClientRect();
      const centerY = rect.top + rect.height / 2;
      const dist = Math.abs(clientY - centerY);
      const rawIdx = Number(node.dataset.scrubIdx);
      if (dist < closestDist && !Number.isNaN(rawIdx)) {
        closestDist = dist;
        closestIdx = rawIdx;
        closestCenterY = centerY - rootRect.top;
      }
    }

    const item = visibleItems[closestIdx];
    if (!item) return;
    setHoverTarget({ kind: "item", item, windowIdx: closestIdx });
    setAnchorY(closestCenterY);
    if (selectRun && scrubbingRef.current && scrubbingRef.current.lastRunId !== item.id) {
      scrubbingRef.current.lastRunId = item.id;
      onSelectRun(item.id);
    }
  }

  function handleRailPointerDown(e: ReactPointerEvent<HTMLElement>) {
    if (e.button !== 0) return;
    // Allow top/bottom edge pagination buttons to handle normal clicks.
    if ((e.target as HTMLElement | null)?.closest("[data-edge]")) return;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic events without active pointer capture
    }
    scrubbingRef.current = { pointerId: e.pointerId, lastRunId: null };
    setIsScrubbing(true);
    scrubToClientY(e.clientY, true);
  }

  function handleRailPointerMove(e: ReactPointerEvent<HTMLElement>) {
    if (!scrubbingRef.current || scrubbingRef.current.pointerId !== e.pointerId) return;
    scrubToClientY(e.clientY, true);
  }

  function finishRailScrub(e: ReactPointerEvent<HTMLElement>) {
    if (!scrubbingRef.current || scrubbingRef.current.pointerId !== e.pointerId) return;
    scrubbingRef.current = null;
    setIsScrubbing(false);
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore release errors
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
        ref={railRef}
        className={styles.scrubberRail}
        data-scrubbing={isScrubbing ? "true" : "false"}
        onPointerDown={handleRailPointerDown}
        onPointerMove={handleRailPointerMove}
        onPointerUp={finishRailScrub}
        onPointerCancel={finishRailScrub}
        onMouseLeave={() => {
          if (!scrubbingRef.current) {
            setHoverTarget(null);
          }
        }}
        aria-label={t("tasks.scrubber.navAria")}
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
                ? t("tasks.scrubber.showEarlierAbove", { count: hiddenAboveCount })
                : earlierCount > 0
                  ? t("tasks.scrubber.loadEarlierRemaining", { count: earlierCount })
                  : t("tasks.scrubber.loadEarlier")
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
              data-scrub-idx={windowIdx}
              data-visible={isVisible ? "true" : "false"}
              data-hovered={isHovered ? "true" : "false"}
              data-tone={item.tone}
              aria-label={t("tasks.scrubber.jumpToTurnAria", {
                index: item.index,
                headline: item.headline,
              })}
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
                ? t("tasks.scrubber.showNewerBelow", { count: hiddenBelowCount })
                : newerCount > 0
                  ? t("tasks.scrubber.loadNewerRemaining", { count: newerCount })
                  : t("tasks.scrubber.loadNewer")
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

      <AnimatePresence>
        {hoverTarget?.kind === "item" && (
          <m.div
            key="scrubber-preview-item"
            className={styles.previewCard}
            initial={{ opacity: 0, x: -6, top: clampedCardTop }}
            animate={{ opacity: 1, x: 0, top: clampedCardTop }}
            exit={{ opacity: 0, x: -4 }}
            transition={VAEL_SPRING_SNAPPY}
          >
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
            <ScrubberItemPreview item={hoverTarget.item} />
          </m.div>
        )}

        {hoverTarget?.kind === "top" && showTopAction && (
          <m.div
            key="scrubber-preview-top"
            className={styles.previewCard}
            initial={{ opacity: 0, x: -6, top: clampedCardTop }}
            animate={{ opacity: 1, x: 0, top: clampedCardTop }}
            exit={{ opacity: 0, x: -4 }}
            transition={VAEL_SPRING_SNAPPY}
          >
            <div className={styles.previewMeta}>
              <span>
                {hiddenAboveCount > 0
                  ? earlierCount > 0
                    ? t("tasks.scrubber.earlierAboveUnloaded", {
                        above: hiddenAboveCount,
                        unloaded: earlierCount,
                      })
                    : t("tasks.scrubber.earlierAbove", { count: hiddenAboveCount })
                  : earlierCount > 0
                    ? t("tasks.scrubber.earlierTurns", { count: earlierCount })
                    : t("tasks.scrubber.earlierHistory")}
              </span>
            </div>
            <div className={styles.previewHeadline}>
              {loadingEarlier
                ? t("tasks.scrubber.loadingEarlier")
                : hiddenAboveCount > 0
                  ? t("tasks.scrubber.showEarlier")
                  : t("tasks.scrubber.loadEarlierCount", {
                      count: Math.min(DEFAULT_PAGE_SIZE, earlierCount || DEFAULT_PAGE_SIZE),
                    })}
            </div>
          </m.div>
        )}

        {hoverTarget?.kind === "bottom" && showBottomAction && (
          <m.div
            key="scrubber-preview-bottom"
            className={styles.previewCard}
            initial={{ opacity: 0, x: -6, top: clampedCardTop }}
            animate={{ opacity: 1, x: 0, top: clampedCardTop }}
            exit={{ opacity: 0, x: -4 }}
            transition={VAEL_SPRING_SNAPPY}
          >
            <div className={styles.previewMeta}>
              <span>
                {hiddenBelowCount > 0
                  ? t("tasks.scrubber.newerBelow", { count: hiddenBelowCount })
                  : newerCount > 0
                    ? t("tasks.scrubber.newerTurns", { count: newerCount })
                    : t("tasks.scrubber.newerTurnsFallback")}
              </span>
            </div>
            <div className={styles.previewHeadline}>
              {loadingNewer
                ? t("tasks.scrubber.loadingNewer")
                : hiddenBelowCount > 0
                  ? t("tasks.scrubber.showNewer")
                  : t("tasks.scrubber.loadNewerCount", {
                      count: Math.min(DEFAULT_PAGE_SIZE, newerCount || DEFAULT_PAGE_SIZE),
                    })}
            </div>
          </m.div>
        )}
      </AnimatePresence>
    </div>
  );
}
