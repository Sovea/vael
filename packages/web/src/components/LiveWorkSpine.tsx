import type { Translator, VaelMessageCatalog } from "@vael/i18n";
import { useT } from "@vael/i18n/react";
import type { RunRecord, RunToolCallRecord, RunTranscriptBlock, VaelEvent } from "@vael/shared";
import { ArrowDown, ChevronRight, CornerDownRight, FileCode2, PanelRightOpen } from "lucide-react";
import * as m from "motion/react-m";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { vaelApi } from "../api/client.js";
import {
  ACTIVE_COMPRESS_THRESHOLD,
  ACTIVE_RECENT_STEPS_WINDOW,
  ACTIVE_VISIBLE_SEGMENTS_LIMIT,
  computeLedgerWindow,
  deriveRunLiveState,
  describeToolActivity,
  formatElapsedClock,
  formatStepDuration,
  LEDGER_PAGE_SIZE,
  type LedgerStepEntry,
  type ProseSegment,
  segmentTurnBlocks,
  shouldAutoExpandSettledReceipt,
  type TurnTimelineSegment,
  type WorkGroupSegment,
} from "../lib/live-activity.js";
import styles from "../styles/live-spine.module.css";
import { CollapsibleMotion, VAEL_SPRING_SNAPPY } from "../ui/index.js";
import { MarkdownView, type ParsedFileReference } from "./MarkdownView.js";

const LONG_TOOL_THRESHOLD_MS = 12_000;

function formatToolPayload(val: unknown, maxChars = 4000): string {
  if (val === undefined || val === null) return "";
  if (typeof val === "string") return maxChars > 0 ? val.slice(0, maxChars) : val;
  try {
    const serialized = JSON.stringify(val, null, 2);
    return maxChars > 0 ? serialized.slice(0, maxChars) : serialized;
  } catch {
    const str = String(val);
    return maxChars > 0 ? str.slice(0, maxChars) : str;
  }
}

/** Monotonic live elapsed clock that ticks only while active and unpaused. */
export function LiveElapsedClock({
  startedAt,
  createdAt,
  active,
  paused = false,
  showDot = true,
}: {
  startedAt: number | null;
  createdAt: number;
  active: boolean;
  paused?: boolean;
  showDot?: boolean;
}) {
  const { t } = useT();
  const anchor = startedAt ?? createdAt;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!active || paused) return;
    setNow(Date.now());
    const timer = window.setInterval(() => {
      setNow(Date.now());
    }, 500);
    return () => window.clearInterval(timer);
  }, [active, paused]);

  const elapsedMs = Math.max(0, now - anchor);

  return (
    <span className={styles.liveClock} data-state={paused ? "paused" : "live"}>
      {showDot && <span className={styles.liveClockDot} aria-hidden="true" />}
      <span>
        {paused ? t("tasks.liveSpine.pausedPrefix") : ""}
        {formatElapsedClock(elapsedMs)}
      </span>
    </span>
  );
}

/** Per-tool duration label: static when settled, ticking stopwatch when running. */
function ToolStepDuration({
  tool,
  settled = false,
  runEndedAt,
}: {
  tool: Pick<RunToolCallRecord, "status" | "startedAt" | "endedAt">;
  settled?: boolean;
  runEndedAt?: number | null;
}) {
  const isRunning = !settled && tool.status === "running";
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!isRunning || tool.startedAt === undefined) return;
    setNow(Date.now());
    const timer = window.setInterval(() => {
      setNow(Date.now());
    }, 250);
    return () => window.clearInterval(timer);
  }, [isRunning, tool.startedAt]);

  if (tool.startedAt === undefined) return null;
  const end = isRunning ? now : (tool.endedAt ?? runEndedAt ?? tool.startedAt);
  const elapsedMs = Math.max(0, end - tool.startedAt);
  const label = formatStepDuration(elapsedMs);
  if (!label) return null;

  return (
    <span
      className={styles.frontierTimer}
      data-long={isRunning && elapsedMs >= LONG_TOOL_THRESHOLD_MS ? "true" : "false"}
    >
      {label}
    </span>
  );
}

/** Floating viewport telemetry pill shown when the user scrolls up during an active run. */
export function LiveFrontierPill({
  label,
  tone,
  blockedReason,
  startedAt,
  createdAt,
  paused,
  onClick,
}: {
  label: string;
  tone: "live" | "blocked";
  blockedReason?: "permission" | "elicitation" | "decision" | null;
  startedAt: number | null;
  createdAt: number;
  paused: boolean;
  onClick: () => void;
}) {
  const { t } = useT();
  return (
    <div className={styles.frontierPillAnchor}>
      <m.button
        type="button"
        className={styles.frontierPill}
        data-tone={tone}
        data-blocked-kind={tone === "blocked" ? (blockedReason ?? undefined) : undefined}
        aria-label={t("tasks.liveSpine.jumpToLiveAria", { label })}
        title={t("tasks.liveSpine.jumpToLiveTitle")}
        initial={{ opacity: 0, y: 14, scale: 0.94 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={{ opacity: 0, y: 10, scale: 0.95 }}
        transition={VAEL_SPRING_SNAPPY}
        onClick={onClick}
      >
        <span className={styles.frontierPillDot} aria-hidden="true" />
        <span className={styles.frontierPillText}>{label}</span>
        <LiveElapsedClock
          startedAt={startedAt}
          createdAt={createdAt}
          active
          paused={paused}
          showDot={false}
        />
        <ArrowDown size={13} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
      </m.button>
    </div>
  );
}

function SettledToolRow({
  runId,
  runSettled = false,
  runEndedAt,
  tool,
  onOpenFile,
  onOpenToolOutput,
}: {
  runId?: string;
  runSettled?: boolean;
  runEndedAt?: number | null;
  tool: RunToolCallRecord;
  onOpenFile?: (ref: ParsedFileReference) => void;
  onOpenToolOutput?: (payload: {
    runId?: string;
    toolId?: string;
    truncated?: boolean;
    toolName: string;
    status: "running" | "completed" | "failed";
    inputText: string | null;
    outputText: string | null;
  }) => void;
}) {
  const { t } = useT();
  const [expanded, setExpanded] = useState(false);
  const [hydratedTool, setHydratedTool] = useState<RunToolCallRecord | null>(null);
  const [loadingFull, setLoadingFull] = useState(false);
  const effectiveTool = hydratedTool ?? tool;
  const isTruncated = Boolean(!hydratedTool && (tool.inputTruncated || tool.outputTruncated));

  useEffect(() => {
    if (!expanded || !isTruncated || !runId) return;
    const controller = new AbortController();
    setLoadingFull(true);
    void vaelApi
      .getRunToolCall(runId, tool.id, { signal: controller.signal })
      .then((res) => {
        if (!controller.signal.aborted) {
          setHydratedTool(res.tool);
        }
      })
      .catch(() => {
        // Keep truncated inline preview on network/abort errors
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoadingFull(false);
        }
      });
    return () => {
      controller.abort();
    };
  }, [expanded, isTruncated, runId, tool.id]);

  const desc = useMemo(() => describeToolActivity(effectiveTool, t), [effectiveTool, t]);
  const inputText = useMemo(
    () => formatToolPayload(effectiveTool.input, hydratedTool ? 16_000 : 4000),
    [effectiveTool.input, hydratedTool],
  );
  const outputText = useMemo(
    () => formatToolPayload(effectiveTool.output, hydratedTool ? 16_000 : 4000),
    [effectiveTool.output, hydratedTool],
  );
  const hasDetails = Boolean(inputText || outputText || isTruncated);
  const isFailed = effectiveTool.status === "failed";
  const verb = isFailed ? desc.failedVerb : desc.doneVerb;
  const filePath = desc.filePath;

  return (
    <div className={styles.ledgerRow}>
      <span
        className={styles.spineNode}
        data-kind={isFailed ? "failed" : "done"}
        aria-hidden="true"
      />
      <div className={styles.ledgerRowHead} data-expandable={hasDetails ? "true" : "false"}>
        <span className={styles.ledgerRowMain}>
          {hasDetails ? (
            <button
              type="button"
              className={styles.ledgerVerbBtn}
              aria-expanded={expanded}
              onClick={() => setExpanded((v) => !v)}
            >
              <span className={styles.stepVerb} data-failed={isFailed ? "true" : "false"}>
                {verb}
              </span>
            </button>
          ) : (
            <span className={styles.stepVerb} data-failed={isFailed ? "true" : "false"}>
              {verb}
            </span>
          )}
          {filePath && onOpenFile ? (
            <button
              type="button"
              className={styles.stepFileChip}
              title={t("tasks.liveSpine.openFileInSidePanel", { path: filePath })}
              onClick={() => onOpenFile({ path: filePath })}
            >
              <FileCode2 size={10} style={{ flexShrink: 0 }} />
              <span className={styles.chipText}>{desc.target}</span>
            </button>
          ) : desc.target ? (
            hasDetails ? (
              <button
                type="button"
                className={styles.ledgerTargetBtn}
                title={desc.target}
                aria-expanded={expanded}
                onClick={() => setExpanded((v) => !v)}
              >
                <span className={styles.stepTarget}>{desc.target}</span>
              </button>
            ) : (
              <span className={styles.stepTarget} title={desc.target}>
                {desc.target}
              </span>
            )
          ) : null}
        </span>

        <span className={styles.ledgerRowMeta}>
          <ToolStepDuration tool={tool} settled={runSettled} runEndedAt={runEndedAt} />
          {hasDetails && onOpenToolOutput && (
            <button
              type="button"
              className={styles.ledgerInspectBtn}
              title={t("tasks.liveSpine.inspectToolOutput")}
              aria-label={t("tasks.liveSpine.inspectToolOutput")}
              onClick={() =>
                onOpenToolOutput({
                  runId,
                  toolId: tool.id,
                  truncated: isTruncated,
                  toolName: effectiveTool.name,
                  status: effectiveTool.status,
                  inputText: formatToolPayload(effectiveTool.input, 0) || null,
                  outputText: formatToolPayload(effectiveTool.output, 0) || null,
                })
              }
            >
              <PanelRightOpen size={11} />
            </button>
          )}
          {hasDetails && (
            <button
              type="button"
              className={styles.ledgerInspectBtn}
              aria-label={
                expanded
                  ? t("tasks.liveSpine.collapseToolDetails")
                  : t("tasks.liveSpine.expandToolDetails")
              }
              aria-expanded={expanded}
              onClick={() => setExpanded((v) => !v)}
            >
              <ChevronRight
                size={12}
                className={styles.ledgerChevron}
                style={expanded ? { transform: "rotate(90deg)" } : undefined}
              />
            </button>
          )}
        </span>
      </div>

      <CollapsibleMotion open={expanded && hasDetails}>
        <div className={styles.ledgerRowIO}>
          {inputText && <pre className={styles.ledgerIOPre}>{inputText}</pre>}
          {outputText && (
            <pre className={styles.ledgerIOPre} data-channel="output">
              {outputText}
            </pre>
          )}
          {loadingFull && (
            <div style={{ fontSize: 11, color: "var(--text-muted)", paddingTop: 2 }}>
              {t("tasks.liveSpine.loadingToolOutput")}
            </div>
          )}
        </div>
      </CollapsibleMotion>
    </div>
  );
}

function summarizeHiddenSegments(
  segments: readonly TurnTimelineSegment[],
  t: Translator<VaelMessageCatalog>["t"],
): string {
  let stepCount = 0;
  let proseCount = 0;
  let thoughtCount = 0;
  for (const seg of segments) {
    if (seg.kind === "work_group") {
      stepCount += seg.stepCount;
      thoughtCount += seg.thoughtCount;
    } else {
      proseCount += 1;
    }
  }
  const parts: string[] = [];
  if (stepCount > 0) {
    parts.push(t("tasks.liveSpine.earlierSteps", { count: stepCount }));
  }
  if (proseCount > 0) {
    parts.push(t("tasks.liveSpine.earlierUpdates", { count: proseCount }));
  }
  if (parts.length === 0 && thoughtCount > 0) {
    parts.push(t("tasks.liveSpine.earlierNotes", { count: thoughtCount }));
  }
  return parts.length > 0 ? parts.join(" · ") : t("tasks.liveSpine.earlierActivity");
}

function ProgressiveLedgerList({
  entries,
  renderEntry,
  showSpineNode = true,
}: {
  entries: readonly LedgerStepEntry[];
  renderEntry: (entry: LedgerStepEntry) => ReactNode;
  showSpineNode?: boolean;
}) {
  const { t } = useT();
  const [visibleLimit, setVisibleLimit] = useState(LEDGER_PAGE_SIZE);
  const slice = useMemo(
    () => computeLedgerWindow(entries, visibleLimit, LEDGER_PAGE_SIZE),
    [entries, visibleLimit],
  );

  return (
    <div className={styles.ledgerList}>
      {slice.hiddenCount > 0 && (
        <div className={styles.ledgerPagerRow}>
          {showSpineNode && (
            <span className={styles.spineNode} data-kind="collapsed" aria-hidden="true">
              <span className={styles.spineCollapsedDot} />
            </span>
          )}
          <button
            type="button"
            className={styles.earlierBtn}
            onClick={() => setVisibleLimit((prev) => prev + LEDGER_PAGE_SIZE)}
          >
            <span>
              {t("tasks.liveSpine.showEarlierPage", {
                next: slice.nextPageCount,
                total: slice.hiddenCount,
              })}
            </span>
            <ChevronRight size={11} className={styles.earlierChevron} />
          </button>
          {slice.hiddenCount > slice.nextPageCount && (
            <button
              type="button"
              className={styles.ledgerPagerAllBtn}
              onClick={() => setVisibleLimit(entries.length)}
            >
              {t("tasks.liveSpine.showAll")}
            </button>
          )}
        </div>
      )}
      {slice.visible.map(renderEntry)}
    </div>
  );
}

function CompletedWorkGroup({
  group,
  expanded,
  autoCollapsing = false,
  onToggle,
  renderEntry,
}: {
  group: WorkGroupSegment;
  expanded: boolean;
  autoCollapsing?: boolean;
  onToggle: () => void;
  renderEntry: (entry: LedgerStepEntry) => ReactNode;
}) {
  const { t } = useT();
  if (group.entries.length === 0) return null;

  const isOpen = expanded || autoCollapsing;
  const showCompactTailOnly = autoCollapsing && !expanded;
  const compactCanCompress = group.settledTools.length > ACTIVE_COMPRESS_THRESHOLD;
  const compactHiddenCount = compactCanCompress
    ? group.settledTools.length - ACTIVE_RECENT_STEPS_WINDOW
    : 0;
  const compactVisibleTools = compactCanCompress
    ? group.settledTools.slice(-ACTIVE_RECENT_STEPS_WINDOW)
    : group.settledTools;

  return (
    <div className={styles.liveGroupWrap}>
      <button
        type="button"
        className={styles.receiptToggle}
        aria-expanded={expanded}
        onClick={onToggle}
      >
        <ChevronRight size={12} className={styles.receiptChevron} />
        <span className={styles.receiptLabel}>{group.summaryLabel}</span>
      </button>

      <CollapsibleMotion open={isOpen}>
        <div className={styles.workSpine} data-state="settled">
          {showCompactTailOnly ? (
            <div className={styles.ledgerList}>
              {compactCanCompress && (
                <div className={styles.earlierRow} aria-hidden="true">
                  <span className={styles.spineNode} data-kind="collapsed">
                    <span className={styles.spineCollapsedDot} />
                  </span>
                  <div className={styles.earlierBtn}>
                    <span>{t("tasks.liveSpine.earlierSteps", { count: compactHiddenCount })}</span>
                    <ChevronRight size={11} className={styles.earlierChevron} />
                  </div>
                </div>
              )}
              {compactVisibleTools.map(renderEntry)}
            </div>
          ) : (
            <ProgressiveLedgerList entries={group.entries} renderEntry={renderEntry} />
          )}
        </div>
      </CollapsibleMotion>
    </div>
  );
}

export interface LiveWorkSpineProps {
  run: Pick<RunRecord, "status" | "startedAt" | "endedAt" | "createdAt" | "waitingForRunIds"> & {
    id?: string;
    interruptedReason?: string | null;
    errorMessage?: string | null;
  };
  blocks: RunTranscriptBlock[];
  runMountEvents: VaelEvent[];
  renderMountEvent: (event: VaelEvent) => ReactNode;
  delegatedChildren?: ReactNode;
  stoppedActions?: ReactNode;
  suppressStoppedNote?: boolean;
  activeSubagentCount?: number;
  hasPendingPermission?: boolean;
  hasPendingElicitation?: boolean;
  hasPendingDecision?: boolean;
  hasDeltaContext?: boolean;
  isStreaming: boolean;
  idlePlaceholder: string;
  cwdScope?: string;
  taskId?: string;
  baseDir?: string;
  onOpenFile?: (ref: ParsedFileReference) => void;
  onOpenToolOutput?: (payload: {
    runId?: string;
    toolId?: string;
    truncated?: boolean;
    toolName: string;
    status: "running" | "completed" | "failed";
    inputText: string | null;
    outputText: string | null;
  }) => void;
  knownFileRefs?: ReadonlySet<string>;
  mountedSlugs?: readonly string[];
  rawMarkdown?: boolean;
  rawMarkdownText?: string;
}

export function LiveWorkSpine({
  run,
  blocks,
  runMountEvents,
  renderMountEvent,
  delegatedChildren,
  stoppedActions,
  suppressStoppedNote = false,
  activeSubagentCount = 0,
  hasPendingPermission = false,
  hasPendingElicitation = false,
  hasPendingDecision = false,
  hasDeltaContext = false,
  isStreaming,
  idlePlaceholder,
  cwdScope,
  taskId,
  baseDir,
  onOpenFile,
  onOpenToolOutput,
  knownFileRefs,
  mountedSlugs,
  rawMarkdown = false,
  rawMarkdownText,
}: LiveWorkSpineProps) {
  const { t } = useT();
  // User expand preference for the settled Work Receipt; null follows lifecycle & live intent.
  const [userReceiptPref, setUserReceiptPref] = useState<boolean | null>(null);
  // Bidirectional per-work-group expand keys preserved across tools -> streaming -> settled.
  const [expandedGroupKeys, setExpandedGroupKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [earlierPhasesExpanded, setEarlierPhasesExpanded] = useState(false);
  const [whisperExpanded, setWhisperExpanded] = useState(false);
  const workSpineRef = useRef<HTMLDivElement | null>(null);
  const spineCycleAnchorRef = useRef<number | null>(null);

  const toggleWorkGroup = useCallback((groupKey: string) => {
    setExpandedGroupKeys((prev) => {
      const next = new Set(prev);
      if (next.has(groupKey)) {
        next.delete(groupKey);
      } else {
        next.add(groupKey);
      }
      return next;
    });
  }, []);

  const live = useMemo(
    () =>
      deriveRunLiveState({
        run,
        blocks,
        mountEventCount: runMountEvents.length,
        activeSubagentCount,
        hasPendingPermission,
        hasPendingElicitation,
        hasPendingDecision,
        hasDeltaContext,
        idlePlaceholder,
        t,
      }),
    [
      run,
      blocks,
      runMountEvents.length,
      activeSubagentCount,
      hasPendingPermission,
      hasPendingElicitation,
      hasPendingDecision,
      hasDeltaContext,
      idlePlaceholder,
      t,
    ],
  );

  const timeline = useMemo(
    () => segmentTurnBlocks(blocks, live.activeTools.length, t),
    [blocks, live.activeTools.length, t],
  );
  const { segments, allProcessEntries, finalText } = timeline;

  const hasProcessHistory = allProcessEntries.length > 0 || runMountEvents.length > 0;
  const isTurnActive = live.phase !== "settled";
  const showFrontier =
    live.phase === "waking" ||
    live.phase === "thinking" ||
    live.phase === "tools" ||
    live.phase === "subagents" ||
    live.phase === "blocked";

  // During active runs, separate the live trailing work group (if any) and trailing streaming prose
  // from completed preceding milestones so each completed batch folds cleanly into a 1-line receipt.
  const { historicalSegments, activeTailGroup, trailingStreamingProse } = useMemo(() => {
    if (!isTurnActive) {
      return {
        historicalSegments: [] as TurnTimelineSegment[],
        activeTailGroup: null as WorkGroupSegment | null,
        trailingStreamingProse: null as string | null,
      };
    }

    const lastSeg = segments[segments.length - 1] ?? null;
    if (showFrontier && lastSeg?.kind === "work_group") {
      return {
        historicalSegments: segments.slice(0, -1),
        activeTailGroup: lastSeg,
        trailingStreamingProse: null,
      };
    }

    if (live.phase === "streaming" && lastSeg?.kind === "prose" && lastSeg.isTrailing) {
      return {
        historicalSegments: segments.slice(0, -1),
        activeTailGroup: null,
        trailingStreamingProse: lastSeg.text,
      };
    }

    return {
      historicalSegments: segments,
      activeTailGroup: null,
      trailingStreamingProse: null,
    };
  }, [isTurnActive, segments, showFrontier, live.phase]);

  // Keep active historical milestones strictly O(1) height unless explicitly expanded.
  const hasCollapsibleEarlierPhases = historicalSegments.length > ACTIVE_VISIBLE_SEGMENTS_LIMIT;
  const hiddenHistoricalSegments =
    hasCollapsibleEarlierPhases && !earlierPhasesExpanded
      ? historicalSegments.slice(0, -ACTIVE_VISIBLE_SEGMENTS_LIMIT)
      : [];
  const visibleHistoricalSegments =
    hasCollapsibleEarlierPhases && !earlierPhasesExpanded
      ? historicalSegments.slice(-ACTIVE_VISIBLE_SEGMENTS_LIMIT)
      : historicalSegments;

  const activeTailSettledTools = activeTailGroup?.settledTools ?? [];
  const activeTailKey = activeTailGroup?.key ?? "wg-active";
  const activeTailExpanded = expandedGroupKeys.has(activeTailKey);
  const activeTailCanCompress = activeTailSettledTools.length > ACTIVE_COMPRESS_THRESHOLD;
  const activeTailHiddenCount =
    activeTailCanCompress && !activeTailExpanded
      ? activeTailSettledTools.length - ACTIVE_RECENT_STEPS_WINDOW
      : 0;
  const activeTailVisibleTools =
    activeTailCanCompress && !activeTailExpanded
      ? activeTailSettledTools.slice(-ACTIVE_RECENT_STEPS_WINDOW)
      : activeTailSettledTools;

  const receiptExpanded =
    userReceiptPref ??
    shouldAutoExpandSettledReceipt({
      finalText,
      processEntryCount: allProcessEntries.length,
      mountEventCount: runMountEvents.length,
      inheritedExpandIntent: expandedGroupKeys.size > 0,
      isStopped: live.isStopped,
    });

  const showStoppedReceipt = live.isStopped && !suppressStoppedNote;
  const showStoppedInlineOnReceipt = showStoppedReceipt && hasProcessHistory && !finalText;
  const showStoppedAfterReply = showStoppedReceipt && (!hasProcessHistory || Boolean(finalText));

  // Smooth spring collapse when an active trailing work group hands off to streaming prose
  // (avoids an abrupt ~120px snap on the first prose token).
  const currentActiveTailKey =
    activeTailGroup && activeTailGroup.settledTools.length > 0 ? activeTailGroup.key : null;
  const [prevActiveTailKey, setPrevActiveTailKey] = useState<string | null>(currentActiveTailKey);
  const [collapsingGroupKey, setCollapsingGroupKey] = useState<string | null>(null);

  if (prevActiveTailKey !== currentActiveTailKey) {
    setPrevActiveTailKey(currentActiveTailKey);
    if (
      prevActiveTailKey &&
      currentActiveTailKey === null &&
      isTurnActive &&
      !expandedGroupKeys.has(prevActiveTailKey)
    ) {
      setCollapsingGroupKey(prevActiveTailKey);
    } else if (!isTurnActive && collapsingGroupKey !== null) {
      setCollapsingGroupKey(null);
    }
  }

  useEffect(() => {
    if (collapsingGroupKey === null) return;
    const raf = window.requestAnimationFrame(() => {
      setCollapsingGroupKey(null);
    });
    return () => window.cancelAnimationFrame(raf);
  }, [collapsingGroupKey]);

  // Smooth Plan B settlement: when an active turn with visible intermediate prose finishes,
  // smoothly collapse those intermediate prose blocks into the compact settled receipt
  // instead of abruptly deleting them in one frame, while keeping the final reply mounted.
  const intermediateProseSegments = useMemo(
    () => segments.filter((seg): seg is ProseSegment => seg.kind === "prose" && !seg.isTrailing),
    [segments],
  );
  const [prevTurnActive, setPrevTurnActive] = useState(isTurnActive);
  const [settlingIntermediateOpen, setSettlingIntermediateOpen] = useState(false);

  if (prevTurnActive !== isTurnActive) {
    setPrevTurnActive(isTurnActive);
    if (
      prevTurnActive &&
      !isTurnActive &&
      hasProcessHistory &&
      !receiptExpanded &&
      intermediateProseSegments.length > 0
    ) {
      setSettlingIntermediateOpen(true);
    } else if (isTurnActive && settlingIntermediateOpen) {
      setSettlingIntermediateOpen(false);
    }
  }

  useEffect(() => {
    if (!settlingIntermediateOpen) return;
    const raf = window.requestAnimationFrame(() => {
      setSettlingIntermediateOpen(false);
    });
    return () => window.cancelAnimationFrame(raf);
  }, [settlingIntermediateOpen]);

  const hasNodesAboveFrontier = activeTailSettledTools.length > 0;
  const activeParallelCount = live.phase === "tools" ? Math.max(0, live.activeTools.length - 1) : 0;
  const firstVisibleTailEntry = !activeTailCanCompress ? activeTailVisibleTools[0] : undefined;
  const spineOriginKind =
    firstVisibleTailEntry?.kind === "tool" && firstVisibleTailEntry.tool.status === "failed"
      ? "failed"
      : "normal";
  const spineCycleLayoutKey =
    isTurnActive && showFrontier && live.phase !== "blocked" && hasNodesAboveFrontier
      ? `${activeTailCanCompress ? 1 : 0}:${activeTailExpanded ? 1 : 0}:${activeTailSettledTools.length}:${activeParallelCount}:${spineOriginKind}`
      : null;

  // Keep every infinite cycle animation inside the active work spine (origin circle / collapsed
  // three-dots, rail beam, frontier diamond, ripple, and primary/parallel verb shimmers)
  // phase-locked to a single timeline anchor so dynamically mounted nodes join the exact beat.
  useLayoutEffect(() => {
    if (!spineCycleLayoutKey) {
      spineCycleAnchorRef.current = null;
      return;
    }

    const alignCycleAnimations = () => {
      const el = workSpineRef.current;
      if (!el || typeof el.getAnimations !== "function") return;
      const infiniteAnims = el.getAnimations({ subtree: true }).filter((anim) => {
        const timing = anim.effect?.getTiming();
        return timing?.iterations === Number.POSITIVE_INFINITY;
      });
      if (infiniteAnims.length === 0) return;

      let anchor = spineCycleAnchorRef.current;
      if (anchor === null) {
        let earliest: number | null = null;
        for (const anim of infiniteAnims) {
          if (typeof anim.startTime === "number" && Number.isFinite(anim.startTime)) {
            earliest = earliest === null ? anim.startTime : Math.min(earliest, anim.startTime);
          }
        }
        const timelineNow =
          typeof document !== "undefined" && typeof document.timeline?.currentTime === "number"
            ? document.timeline.currentTime
            : 0;
        anchor = earliest ?? timelineNow;
        spineCycleAnchorRef.current = anchor;
      }

      for (const anim of infiniteAnims) {
        if (typeof anim.startTime !== "number" || Math.abs(anim.startTime - anchor) > 1) {
          anim.startTime = anchor;
        }
      }
    };

    alignCycleAnimations();
    const rafId = window.requestAnimationFrame(alignCycleAnimations);
    return () => window.cancelAnimationFrame(rafId);
  }, [spineCycleLayoutKey]);

  const replyText = isTurnActive ? trailingStreamingProse : finalText;
  const showRawReply = !isTurnActive && rawMarkdown;
  const rawReplyContent = showRawReply ? (rawMarkdownText ?? replyText ?? "") : "";
  const hasActiveProcessFlow =
    runMountEvents.length > 0 ||
    hasCollapsibleEarlierPhases ||
    visibleHistoricalSegments.length > 0 ||
    showFrontier;

  const renderEntry = (entry: LedgerStepEntry) => {
    if (entry.kind === "tool") {
      return (
        <SettledToolRow
          key={entry.key}
          runId={run.id}
          runSettled={!isTurnActive}
          runEndedAt={run.endedAt}
          tool={entry.tool}
          onOpenFile={onOpenFile}
          onOpenToolOutput={onOpenToolOutput}
        />
      );
    }
    if (entry.kind === "prose") {
      return (
        <div key={entry.key} className={styles.ledgerProse}>
          <MarkdownView
            content={entry.text}
            className={styles.ledgerProseMarkdown}
            taskId={taskId}
            baseDir={baseDir}
            onOpenFile={onOpenFile}
            knownFileRefs={knownFileRefs}
            mountedSlugs={mountedSlugs}
          />
        </div>
      );
    }
    return (
      <div key={entry.key} className={styles.ledgerThoughtNote}>
        <MarkdownView
          content={entry.text}
          className={styles.ledgerProseMarkdown}
          taskId={taskId}
          baseDir={baseDir}
          onOpenFile={onOpenFile}
          knownFileRefs={knownFileRefs}
          mountedSlugs={mountedSlugs}
        />
      </div>
    );
  };

  if (
    !isTurnActive &&
    !hasProcessHistory &&
    !delegatedChildren &&
    !finalText &&
    !rawReplyContent &&
    !live.isRedirected &&
    !showStoppedReceipt
  ) {
    return null;
  }

  return (
    <>
      {isTurnActive
        ? hasActiveProcessFlow && (
            <div className={styles.liveFlowStack}>
              {runMountEvents.map((ev) => (
                <div key={`mnt-${ev.seq}`}>{renderMountEvent(ev)}</div>
              ))}

              {hasCollapsibleEarlierPhases && (
                <button
                  type="button"
                  className={styles.receiptToggle}
                  aria-expanded={earlierPhasesExpanded}
                  onClick={() => setEarlierPhasesExpanded((v) => !v)}
                >
                  <ChevronRight size={12} className={styles.receiptChevron} />
                  <span className={styles.receiptLabel}>
                    {earlierPhasesExpanded
                      ? t("tasks.liveSpine.hideEarlierPhases")
                      : summarizeHiddenSegments(hiddenHistoricalSegments, t)}
                  </span>
                </button>
              )}

              {visibleHistoricalSegments.map((seg) =>
                seg.kind === "work_group" ? (
                  <CompletedWorkGroup
                    key={seg.key}
                    group={seg}
                    expanded={expandedGroupKeys.has(seg.key)}
                    autoCollapsing={collapsingGroupKey === seg.key}
                    onToggle={() => {
                      if (collapsingGroupKey === seg.key) setCollapsingGroupKey(null);
                      toggleWorkGroup(seg.key);
                    }}
                    renderEntry={renderEntry}
                  />
                ) : (
                  <div key={seg.key} className={styles.liveMilestoneProse}>
                    <MarkdownView
                      content={seg.text}
                      mode="static"
                      taskId={taskId}
                      baseDir={baseDir}
                      onOpenFile={onOpenFile}
                      knownFileRefs={knownFileRefs}
                      mountedSlugs={mountedSlugs}
                    />
                  </div>
                ),
              )}

              {showFrontier &&
                (() => {
                  const activeToolsList = live.phase === "tools" ? live.activeTools : [];
                  const primaryActiveTool = activeToolsList[0] ?? null;
                  const parallelTailTools = activeToolsList.slice(1);
                  const hasParallelTail = parallelTailTools.length > 0;
                  const isSingleNode = !hasNodesAboveFrontier && !hasParallelTail;
                  const primaryToolDesc = primaryActiveTool
                    ? describeToolActivity(primaryActiveTool, t)
                    : null;
                  const lastParallelTool = parallelTailTools[parallelTailTools.length - 1] ?? null;
                  const lastParallelToolDesc = lastParallelTool
                    ? describeToolActivity(lastParallelTool, t)
                    : null;

                  const renderActiveToolRowContent = (
                    tool: RunToolCallRecord,
                    desc: ReturnType<typeof describeToolActivity>,
                  ) => {
                    const toolFilePath = desc.filePath;
                    return (
                      <div className={styles.parallelToolRow}>
                        <div className={styles.frontierPrimary}>
                          <span className={styles.frontierVerb}>{desc.activeVerb}</span>
                          {toolFilePath && onOpenFile ? (
                            <button
                              type="button"
                              className={styles.frontierTarget}
                              title={t("tasks.liveSpine.openFileInSidePanel", {
                                path: toolFilePath,
                              })}
                              onClick={() => onOpenFile({ path: toolFilePath })}
                            >
                              <FileCode2 size={11} style={{ flexShrink: 0 }} />
                              <span className={styles.chipText}>{desc.target}</span>
                            </button>
                          ) : desc.target ? (
                            <span className={styles.frontierTarget} title={desc.target}>
                              <span className={styles.chipText}>{desc.target}</span>
                            </span>
                          ) : null}
                        </div>
                        <ToolStepDuration tool={tool} />
                      </div>
                    );
                  };

                  return (
                    <div
                      ref={workSpineRef}
                      className={styles.workSpine}
                      data-state={live.phase === "blocked" ? "blocked" : "active"}
                      data-blocked-kind={
                        live.phase === "blocked" ? (live.blockedReason ?? undefined) : undefined
                      }
                      data-origin={spineOriginKind === "failed" ? "failed" : undefined}
                      data-single={isSingleNode ? "true" : "false"}
                      data-has-incoming={hasNodesAboveFrontier ? "true" : "false"}
                    >
                      <div className={styles.spineRailSegment}>
                        {hasNodesAboveFrontier && (
                          <div className={styles.spineRailTrack} aria-hidden="true">
                            <span className={styles.spineRailLine} />
                            {live.phase !== "blocked" && (
                              <span className={styles.spineRailBeamMask}>
                                <span className={styles.spineRailBeam} />
                              </span>
                            )}
                          </div>
                        )}

                        {activeTailSettledTools.length > 0 && (
                          <div className={styles.ledgerList}>
                            {activeTailCanCompress && (
                              <div className={styles.earlierRow}>
                                <span
                                  className={styles.spineNode}
                                  data-kind="collapsed"
                                  aria-hidden="true"
                                >
                                  <span className={styles.spineCollapsedDot} />
                                </span>
                                <button
                                  type="button"
                                  className={styles.earlierBtn}
                                  aria-expanded={activeTailExpanded}
                                  onClick={() => toggleWorkGroup(activeTailKey)}
                                >
                                  <span>
                                    {activeTailExpanded
                                      ? t("tasks.liveSpine.hideEarlierSteps")
                                      : t("tasks.liveSpine.earlierSteps", {
                                          count: activeTailHiddenCount,
                                        })}
                                  </span>
                                  <ChevronRight size={11} className={styles.earlierChevron} />
                                </button>
                              </div>
                            )}
                            {activeTailCanCompress ? (
                              <>
                                <CollapsibleMotion open={activeTailExpanded}>
                                  <ProgressiveLedgerList
                                    entries={activeTailSettledTools.slice(
                                      0,
                                      -ACTIVE_RECENT_STEPS_WINDOW,
                                    )}
                                    renderEntry={renderEntry}
                                  />
                                </CollapsibleMotion>
                                {activeTailSettledTools
                                  .slice(-ACTIVE_RECENT_STEPS_WINDOW)
                                  .map(renderEntry)}
                              </>
                            ) : (
                              activeTailVisibleTools.map(renderEntry)
                            )}
                          </div>
                        )}

                        <div
                          className={styles.frontier}
                          data-tone={live.tone === "blocked" ? "blocked" : "live"}
                          data-blocked-kind={
                            live.tone === "blocked" ? (live.blockedReason ?? undefined) : undefined
                          }
                          aria-live="polite"
                        >
                          <span className={styles.frontierBeacon} aria-hidden="true">
                            <span className={styles.frontierRipple} />
                            <span className={styles.frontierDiamond} />
                          </span>

                          {live.phase === "waking" && (
                            <div className={styles.frontierHead}>
                              <div className={styles.frontierPrimary}>
                                <span className={styles.frontierVerb}>{live.wakingLabel}</span>
                                {cwdScope && cwdScope !== "." && (
                                  <span className={styles.frontierContext}>{cwdScope}</span>
                                )}
                              </div>
                            </div>
                          )}

                          {live.phase === "thinking" && (
                            <div className={styles.frontierHead}>
                              <div className={styles.frontierPrimary}>
                                <span className={styles.frontierVerb}>
                                  {t("tasks.liveSpine.thinking")}
                                </span>
                                {live.thoughtFocus && (
                                  <span className={styles.frontierContext}>
                                    {live.thoughtFocus}
                                  </span>
                                )}
                              </div>
                            </div>
                          )}

                          {live.phase === "tools" &&
                            primaryActiveTool &&
                            primaryToolDesc &&
                            renderActiveToolRowContent(primaryActiveTool, primaryToolDesc)}

                          {live.phase === "subagents" && (
                            <div className={styles.frontierHead}>
                              <div className={styles.frontierPrimary}>
                                <span className={styles.frontierVerb}>{live.frontierLabel}</span>
                              </div>
                            </div>
                          )}

                          {live.phase === "blocked" && (
                            <div className={styles.frontierHead}>
                              <div className={styles.frontierPrimary}>
                                <span className={styles.frontierVerb}>
                                  {live.blockedReason === "permission"
                                    ? t("tasks.liveSpine.blockedPermission")
                                    : live.blockedReason === "elicitation"
                                      ? t("tasks.liveSpine.blockedElicitation")
                                      : t("tasks.liveSpine.blockedDecision")}
                                </span>
                              </div>
                            </div>
                          )}
                        </div>
                      </div>

                      {live.phase === "thinking" && live.latestThought && (
                        <button
                          type="button"
                          className={styles.thoughtWhisperBtn}
                          aria-expanded={whisperExpanded}
                          onClick={() => setWhisperExpanded((v) => !v)}
                        >
                          {!whisperExpanded && (
                            <div className={styles.thoughtWhisperMask}>{live.latestThought}</div>
                          )}
                          <CollapsibleMotion open={whisperExpanded}>
                            <div className={styles.thoughtWhisperExpanded}>
                              <MarkdownView
                                content={
                                  blocks.findLast((b) => b.kind === "thought")?.text ??
                                  live.latestThought
                                }
                                mode={isStreaming ? "streaming" : "static"}
                                className={styles.ledgerProseMarkdown}
                                taskId={taskId}
                                baseDir={baseDir}
                                onOpenFile={onOpenFile}
                                knownFileRefs={knownFileRefs}
                                mountedSlugs={mountedSlugs}
                              />
                            </div>
                          </CollapsibleMotion>
                          <span className={styles.thoughtWhisperHint}>
                            <span>
                              {whisperExpanded
                                ? t("tasks.liveSpine.collapseReasoning")
                                : t("tasks.liveSpine.inspectReasoning")}
                            </span>
                            <ChevronRight
                              size={11}
                              className={styles.thoughtWhisperChevron}
                              data-expanded={whisperExpanded ? "true" : "false"}
                            />
                          </span>
                        </button>
                      )}

                      {live.phase === "tools" &&
                        !hasParallelTail &&
                        primaryToolDesc?.outputPreview && (
                          <div className={styles.toolLivePeek}>{primaryToolDesc.outputPreview}</div>
                        )}

                      {live.phase === "tools" && hasParallelTail && (
                        <div className={styles.parallelTail}>
                          <div className={styles.parallelBranchSegment}>
                            {primaryToolDesc?.outputPreview && (
                              <div className={styles.toolLivePeek}>
                                {primaryToolDesc.outputPreview}
                              </div>
                            )}
                            {parallelTailTools.map((tool, idx) => {
                              const isLast = idx === parallelTailTools.length - 1;
                              const desc = isLast
                                ? (lastParallelToolDesc ?? describeToolActivity(tool, t))
                                : describeToolActivity(tool, t);
                              return (
                                <div key={tool.id} className={styles.parallelToolBlock}>
                                  <span className={styles.frontierSubNode} aria-hidden="true" />
                                  {renderActiveToolRowContent(tool, desc)}
                                  {!isLast && desc.outputPreview && (
                                    <div className={styles.toolLivePeek}>{desc.outputPreview}</div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                          {lastParallelToolDesc?.outputPreview && (
                            <div className={styles.toolLivePeek}>
                              {lastParallelToolDesc.outputPreview}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })()}
            </div>
          )
        : (hasProcessHistory || live.isRedirected) && (
            <div className={styles.receiptWrap}>
              {hasProcessHistory ? (
                <>
                  <div className={styles.receiptRow}>
                    <button
                      type="button"
                      className={styles.receiptToggle}
                      data-tone={live.isRedirected ? "redirected" : undefined}
                      aria-expanded={receiptExpanded}
                      onClick={() => {
                        if (settlingIntermediateOpen) setSettlingIntermediateOpen(false);
                        setUserReceiptPref(!receiptExpanded);
                      }}
                    >
                      {live.isRedirected ? (
                        <CornerDownRight size={12} className={styles.receiptRedirectIcon} />
                      ) : (
                        <ChevronRight size={12} className={styles.receiptChevron} />
                      )}
                      <span className={styles.receiptLabel}>{live.receiptLabel}</span>
                      {live.isRedirected && (
                        <ChevronRight size={11} className={styles.receiptChevron} />
                      )}
                    </button>
                    {showStoppedInlineOnReceipt && stoppedActions}
                  </div>

                  <CollapsibleMotion open={settlingIntermediateOpen && !receiptExpanded}>
                    <div className={styles.liveFlowStack} aria-hidden="true">
                      {intermediateProseSegments.map((seg) => (
                        <div key={seg.key} className={styles.liveMilestoneProse}>
                          <MarkdownView
                            content={seg.text}
                            mode="static"
                            taskId={taskId}
                            baseDir={baseDir}
                            onOpenFile={onOpenFile}
                            knownFileRefs={knownFileRefs}
                            mountedSlugs={mountedSlugs}
                          />
                        </div>
                      ))}
                    </div>
                  </CollapsibleMotion>

                  <CollapsibleMotion open={receiptExpanded}>
                    <div className={styles.workSpine} data-state="settled">
                      {runMountEvents.map((ev) => (
                        <div key={`mnt-${ev.seq}`}>{renderMountEvent(ev)}</div>
                      ))}
                      <ProgressiveLedgerList
                        entries={allProcessEntries}
                        renderEntry={renderEntry}
                      />
                    </div>
                  </CollapsibleMotion>
                </>
              ) : (
                <div className={styles.redirectedNote}>
                  <CornerDownRight size={12} className={styles.receiptRedirectIcon} />
                  <span>{live.receiptLabel}</span>
                </div>
              )}
            </div>
          )}

      {delegatedChildren}

      {showRawReply && rawReplyContent ? (
        <div className={styles.streamingReplyWrap} data-scroll-anchor-block="true">
          <div className={styles.rawMarkdownSurface}>
            <div className={styles.rawMarkdownBar}>
              <span>{t("tasks.run.rawMarkdownLabel")}</span>
            </div>
            <pre className={styles.rawMarkdownPre}>
              <code>{rawReplyContent}</code>
            </pre>
          </div>
        </div>
      ) : (
        replyText && (
          <div className={styles.streamingReplyWrap} data-scroll-anchor-block="true">
            <MarkdownView
              content={replyText}
              mode={isTurnActive && isStreaming ? "streaming" : "static"}
              showCaret={isTurnActive && isStreaming && live.phase === "streaming"}
              taskId={taskId}
              baseDir={baseDir}
              onOpenFile={onOpenFile}
              knownFileRefs={knownFileRefs}
              mountedSlugs={mountedSlugs}
            />
          </div>
        )
      )}

      {!isTurnActive && showStoppedAfterReply && (
        <div className={styles.receiptRow}>
          <div className={styles.stoppedNote}>
            <span className={styles.stoppedSquare} aria-hidden="true" />
            <span>{t("tasks.liveSpine.stopped")}</span>
          </div>
          {stoppedActions}
        </div>
      )}
    </>
  );
}
