import type { RunRecord, RunToolCallRecord, RunTranscriptBlock, VaelEvent } from "@vael/shared";
import { ArrowDown, ChevronRight, CornerDownRight, FileCode2, PanelRightOpen } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import {
  deriveRunLiveState,
  describeToolActivity,
  formatElapsedClock,
  formatStepDuration,
} from "../lib/live-activity.js";
import styles from "../styles/live-spine.module.css";
import { MarkdownView, type ParsedFileReference } from "./MarkdownView.js";

const LONG_TOOL_THRESHOLD_MS = 12_000;
const COLLAPSE_EARLIER_THRESHOLD = 3;

function formatToolPayload(val: unknown): string {
  if (val === undefined || val === null) return "";
  if (typeof val === "string") return val.slice(0, 4000);
  try {
    return JSON.stringify(val, null, 2).slice(0, 4000);
  } catch {
    return String(val).slice(0, 4000);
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
        {paused ? "Paused · " : ""}
        {formatElapsedClock(elapsedMs)}
      </span>
    </span>
  );
}

/** Per-tool duration label: static when settled, ticking stopwatch when running. */
function ToolStepDuration({
  tool,
}: {
  tool: Pick<RunToolCallRecord, "status" | "startedAt" | "endedAt">;
}) {
  const isRunning = tool.status === "running";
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
  const end = isRunning ? now : (tool.endedAt ?? tool.startedAt);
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
  startedAt,
  createdAt,
  paused,
  onClick,
}: {
  label: string;
  tone: "live" | "blocked";
  startedAt: number | null;
  createdAt: number;
  paused: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={styles.frontierPill}
      data-tone={tone}
      aria-label={`Jump to live progress: ${label}`}
      title="Jump to latest live activity"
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
    </button>
  );
}

function SettledToolRow({
  tool,
  onOpenFile,
  onOpenToolOutput,
}: {
  tool: RunToolCallRecord;
  onOpenFile?: (ref: ParsedFileReference) => void;
  onOpenToolOutput?: (payload: {
    toolName: string;
    status: "running" | "completed" | "failed";
    inputText: string | null;
    outputText: string | null;
  }) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const desc = useMemo(() => describeToolActivity(tool), [tool]);
  const inputText = useMemo(() => formatToolPayload(tool.input), [tool.input]);
  const outputText = useMemo(() => formatToolPayload(tool.output), [tool.output]);
  const hasDetails = Boolean(inputText || outputText);
  const isFailed = tool.status === "failed";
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
              title={`Open ${filePath} in side panel`}
              onClick={() => onOpenFile({ path: filePath })}
            >
              <FileCode2 size={10} style={{ flexShrink: 0 }} />
              <span>{desc.target}</span>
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
          <ToolStepDuration tool={tool} />
          {hasDetails && onOpenToolOutput && (
            <button
              type="button"
              className={styles.ledgerInspectBtn}
              title="Inspect tool output in side panel"
              aria-label="Inspect tool output in side panel"
              onClick={() =>
                onOpenToolOutput({
                  toolName: tool.name,
                  status: tool.status,
                  inputText: inputText || null,
                  outputText: outputText || null,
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
              aria-label={expanded ? "Collapse tool details" : "Expand tool details"}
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

      {expanded && hasDetails && (
        <div className={styles.ledgerRowIO}>
          {inputText && <pre className={styles.ledgerIOPre}>{inputText}</pre>}
          {outputText && (
            <pre className={styles.ledgerIOPre} data-channel="output">
              {outputText}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

type LedgerEntry =
  | { kind: "tool"; key: string; tool: RunToolCallRecord }
  | { kind: "prose"; key: string; text: string }
  | { kind: "thought"; key: string; text: string };

export interface LiveWorkSpineProps {
  run: Pick<RunRecord, "status" | "startedAt" | "endedAt" | "createdAt" | "waitingForRunIds"> & {
    id?: string;
  };
  blocks: RunTranscriptBlock[];
  runMountEvents: VaelEvent[];
  renderMountEvent: (event: VaelEvent) => ReactNode;
  delegatedChildren?: ReactNode;
  activeSubagentCount?: number;
  hasPendingPermission?: boolean;
  hasPendingDecision?: boolean;
  hasDeltaContext?: boolean;
  isStreaming: boolean;
  idlePlaceholder: string;
  cwdScope?: string;
  taskId?: string;
  baseDir?: string;
  onOpenFile?: (ref: ParsedFileReference) => void;
  onOpenToolOutput?: (payload: {
    toolName: string;
    status: "running" | "completed" | "failed";
    inputText: string | null;
    outputText: string | null;
  }) => void;
  knownFileRefs?: ReadonlySet<string>;
  mountedSlugs?: readonly string[];
}

export function LiveWorkSpine({
  run,
  blocks,
  runMountEvents,
  renderMountEvent,
  delegatedChildren,
  activeSubagentCount = 0,
  hasPendingPermission = false,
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
}: LiveWorkSpineProps) {
  // User expand preference for the settled Work Receipt; null follows lifecycle.
  const [userReceiptPref, setUserReceiptPref] = useState<boolean | null>(null);
  const [earlierExpanded, setEarlierExpanded] = useState(false);
  const [whisperExpanded, setWhisperExpanded] = useState(false);

  const live = useMemo(
    () =>
      deriveRunLiveState({
        run,
        blocks,
        mountEventCount: runMountEvents.length,
        activeSubagentCount,
        hasPendingPermission,
        hasPendingDecision,
        hasDeltaContext,
        idlePlaceholder,
      }),
    [
      run,
      blocks,
      runMountEvents.length,
      activeSubagentCount,
      hasPendingPermission,
      hasPendingDecision,
      hasDeltaContext,
      idlePlaceholder,
    ],
  );

  // Split trailing final assistant text from preceding process ledger entries.
  const { settledEntries, allProcessEntries, finalText } = useMemo(() => {
    const lastBlock = blocks[blocks.length - 1] ?? null;
    const hasTrailingFinalText =
      lastBlock?.kind === "text" &&
      lastBlock.text.trim().length > 0 &&
      live.activeTools.length === 0;
    const processSlice = hasTrailingFinalText ? blocks.slice(0, -1) : blocks;

    const settled: LedgerEntry[] = [];
    const all: LedgerEntry[] = [];

    for (let i = 0; i < processSlice.length; i += 1) {
      const b = processSlice[i];
      if (!b) continue;
      if (b.kind === "tool") {
        const entry: LedgerEntry = { kind: "tool", key: `tool-${b.tool.id}`, tool: b.tool };
        all.push(entry);
        if (b.tool.status !== "running") {
          settled.push(entry);
        }
      } else if (b.kind === "text" && b.text.trim().length > 0) {
        const entry: LedgerEntry = { kind: "prose", key: `txt-${i}`, text: b.text };
        all.push(entry);
        settled.push(entry);
      } else if (b.kind === "thought" && b.text.trim().length > 0) {
        const entry: LedgerEntry = { kind: "thought", key: `th-${i}`, text: b.text };
        all.push(entry);
      }
    }

    return {
      settledEntries: settled,
      allProcessEntries: all,
      finalText: hasTrailingFinalText && lastBlock?.kind === "text" ? lastBlock.text : null,
    };
  }, [blocks, live.activeTools.length]);

  const hasProcessHistory = allProcessEntries.length > 0 || runMountEvents.length > 0;
  const isTurnActive = live.phase !== "settled";
  const showFrontier =
    live.phase === "waking" ||
    live.phase === "thinking" ||
    live.phase === "tools" ||
    live.phase === "subagents" ||
    live.phase === "blocked";

  // During active runs, compress older settled entries when > threshold so the frontier stays prominent.
  const shouldCompressEarlier =
    isTurnActive &&
    !earlierExpanded &&
    live.phase !== "streaming" &&
    settledEntries.length > COLLAPSE_EARLIER_THRESHOLD;

  const hiddenEarlierCount = shouldCompressEarlier ? settledEntries.length - 2 : 0;
  const visibleActiveEntries = shouldCompressEarlier ? settledEntries.slice(-2) : settledEntries;

  const receiptExpanded = userReceiptPref ?? (finalText === null && hasProcessHistory);

  const renderEntry = (entry: LedgerEntry) => {
    if (entry.kind === "tool") {
      return (
        <SettledToolRow
          key={entry.key}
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

  if (!isTurnActive && !hasProcessHistory && !delegatedChildren && !finalText) {
    return null;
  }

  return (
    <>
      {isTurnActive
        ? (hasProcessHistory || showFrontier) && (
            <div
              className={styles.workSpine}
              data-state={
                live.phase === "blocked"
                  ? "blocked"
                  : live.phase === "streaming"
                    ? "streaming"
                    : "active"
              }
            >
              {runMountEvents.map((ev) => (
                <div key={`mnt-${ev.seq}`}>{renderMountEvent(ev)}</div>
              ))}

              {(hiddenEarlierCount > 0 || visibleActiveEntries.length > 0) && (
                <div className={styles.ledgerList}>
                  {hiddenEarlierCount > 0 && (
                    <button
                      type="button"
                      className={styles.earlierBtn}
                      onClick={() => setEarlierExpanded(true)}
                    >
                      <span className={styles.spineNode} data-kind="done" style={{ top: 7 }} />
                      <ChevronRight size={11} />
                      <span>
                        {hiddenEarlierCount} earlier step{hiddenEarlierCount === 1 ? "" : "s"}
                      </span>
                    </button>
                  )}
                  {visibleActiveEntries.map(renderEntry)}
                </div>
              )}

              {showFrontier && (
                <div
                  className={styles.frontier}
                  data-tone={live.tone === "blocked" ? "blocked" : "live"}
                  aria-live="polite"
                >
                  <span className={styles.frontierBeacon} aria-hidden="true">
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
                    <>
                      <div className={styles.frontierHead}>
                        <div className={styles.frontierPrimary}>
                          <span className={styles.frontierVerb}>Thinking</span>
                          {live.thoughtFocus && (
                            <span className={styles.frontierContext}>{live.thoughtFocus}</span>
                          )}
                        </div>
                      </div>
                      {live.latestThought && (
                        <button
                          type="button"
                          className={styles.thoughtWhisperBtn}
                          aria-expanded={whisperExpanded}
                          onClick={() => setWhisperExpanded((v) => !v)}
                        >
                          {whisperExpanded ? (
                            <div className={styles.thoughtWhisperExpanded}>
                              <MarkdownView
                                content={
                                  blocks.findLast((b) => b.kind === "thought")?.text ??
                                  live.latestThought
                                }
                                className={styles.ledgerProseMarkdown}
                                taskId={taskId}
                                baseDir={baseDir}
                                onOpenFile={onOpenFile}
                                knownFileRefs={knownFileRefs}
                                mountedSlugs={mountedSlugs}
                              />
                            </div>
                          ) : (
                            <div className={styles.thoughtWhisperMask}>{live.latestThought}</div>
                          )}
                          <span className={styles.thoughtWhisperHint}>
                            {whisperExpanded ? "Collapse reasoning" : "Inspect reasoning"}
                          </span>
                        </button>
                      )}
                    </>
                  )}

                  {live.phase === "tools" && live.activeTools.length > 0 && (
                    <div className={styles.parallelTools}>
                      {live.activeTools.map((tool) => {
                        const desc = describeToolActivity(tool);
                        const toolFilePath = desc.filePath;
                        return (
                          <div key={tool.id} className={styles.parallelToolBlock}>
                            <div className={styles.parallelToolRow}>
                              <div className={styles.frontierPrimary}>
                                <span className={styles.frontierVerb}>{desc.activeVerb}</span>
                                {toolFilePath && onOpenFile ? (
                                  <button
                                    type="button"
                                    className={styles.frontierTarget}
                                    title={`Open ${toolFilePath} in side panel`}
                                    onClick={() => onOpenFile({ path: toolFilePath })}
                                  >
                                    <FileCode2 size={11} style={{ flexShrink: 0 }} />
                                    <span>{desc.target}</span>
                                  </button>
                                ) : desc.target ? (
                                  <span className={styles.frontierTarget} title={desc.target}>
                                    {desc.target}
                                  </span>
                                ) : null}
                              </div>
                              <ToolStepDuration tool={tool} />
                            </div>
                            {desc.outputPreview && (
                              <div className={styles.toolLivePeek}>{desc.outputPreview}</div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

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
                            ? "Waiting for your approval"
                            : "Waiting for your decision"}
                        </span>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )
        : (hasProcessHistory || live.isRedirected) && (
            <div className={styles.receiptWrap}>
              {hasProcessHistory ? (
                <>
                  <button
                    type="button"
                    className={styles.receiptToggle}
                    data-tone={live.isRedirected ? "redirected" : undefined}
                    aria-expanded={receiptExpanded}
                    onClick={() => setUserReceiptPref(!receiptExpanded)}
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

                  {receiptExpanded && (
                    <div className={styles.workSpine} data-state="settled">
                      {runMountEvents.map((ev) => (
                        <div key={`mnt-${ev.seq}`}>{renderMountEvent(ev)}</div>
                      ))}
                      <div className={styles.ledgerList}>{allProcessEntries.map(renderEntry)}</div>
                    </div>
                  )}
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

      {finalText && (
        <div className={styles.streamingReplyWrap}>
          <MarkdownView
            content={finalText}
            mode={isStreaming ? "streaming" : "static"}
            taskId={taskId}
            baseDir={baseDir}
            onOpenFile={onOpenFile}
            knownFileRefs={knownFileRefs}
            mountedSlugs={mountedSlugs}
          />
          {isStreaming && live.phase === "streaming" && (
            <div className={styles.streamingCaretRow} aria-hidden="true">
              <span className={styles.inkCaret} />
            </div>
          )}
        </div>
      )}
    </>
  );
}
