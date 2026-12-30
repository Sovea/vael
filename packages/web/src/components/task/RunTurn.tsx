import { Popover } from "@base-ui/react/popover";
import type { Translator, VaelMessageCatalog } from "@vael/i18n";
import { useT } from "@vael/i18n/react";
import {
  type AgentCatalogEntry,
  buildTranscriptFromEvents,
  type CounselRecord,
  type DecisionRecord,
  getTranscriptBlocks,
  type PendingElicitationRequest,
  type PendingPermissionRequest,
  type PermissionMode,
  parseCounselWeighing,
  type ReviewRecord,
  type RunRecord,
  type RunRoutingSource,
  type RunTranscript,
  type RunTranscriptBlock,
  type RunTriggerKind,
  stripMarkdownToPlainText,
  type TaskRewindRecord,
  type VaelEvent,
} from "@vael/shared";
import {
  AlertCircle,
  ArrowRightLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  Code2,
  Copy,
  CornerDownRight,
  History,
  Link2,
  Pencil,
  RefreshCw,
  RotateCcw,
  Scale,
  Shield,
  Undo2,
} from "lucide-react";
import { memo, type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { copyTextToClipboard } from "../../lib/clipboard.js";
import { skipTouchInitialFocus } from "../../lib/input-device.js";
import { deriveRunLiveState, isUserStoppedRun } from "../../lib/live-activity.js";
import { resolveRunScopedFileReference } from "../../lib/markdown-file-links.js";
import { extractCitedAttachmentIds, type PromptReferenceCatalog } from "../../lib/prompt-tokens.js";
import type { GroupedRunChain } from "../../lib/timeline-grouping.js";
import { isOptimisticRunId } from "../../store/event-snapshots.js";
import { type InspectorToolId, useVaelStore } from "../../store/vael-store.js";
import styles from "../../styles/composer.module.css";
import liveSpine from "../../styles/live-spine.module.css";
import ui from "../../styles/ui.module.css";
import { CollapsibleMotion } from "../../ui/index.js";
import { RunAttachmentGallery } from "../AttachmentGallery.js";
import { LiveElapsedClock, LiveWorkSpine } from "../LiveWorkSpine.js";
import type { ParsedFileReference } from "../MarkdownView.js";
import { PromptRichText } from "../PromptRichText.js";
import { resolveModelDisplayName } from "../ThinkingEffortSlider.js";
import { DecisionCard } from "./DecisionCard.js";
import { HandedPrompt, ReviewTurn } from "./ReviewTurn.js";
import { WorkspaceMountEventCard } from "./WorkspaceMountEventCard.js";

const EMPTY_EVENTS: VaelEvent[] = [];
const EMPTY_DECISIONS: DecisionRecord[] = [];

function DelegatedBranchCard({
  status,
  defaultOpen,
  headerLeft,
  headerRight,
  children,
}: {
  status: RunRecord["status"];
  defaultOpen: boolean;
  headerLeft: ReactNode;
  headerRight: ReactNode;
  children: ReactNode;
}) {
  const [userExpanded, setUserExpanded] = useState<boolean | null>(null);
  const expanded = userExpanded ?? defaultOpen;

  return (
    <div className={styles.delegationBranch} data-status={status}>
      <div className={styles.delegationCard} data-status={status} data-scroll-anchor-block="true">
        <button
          type="button"
          className={styles.delegationSummary}
          aria-expanded={expanded}
          onClick={() => setUserExpanded(!expanded)}
        >
          <div className={ui.row} style={{ gap: 7, minWidth: 0, flexWrap: "wrap" }}>
            <ChevronRight
              size={12}
              className={styles.delegationChevron}
              style={expanded ? { transform: "rotate(90deg)" } : undefined}
              aria-hidden="true"
            />
            <span className={styles.delegationGlyph} data-status={status} aria-hidden="true" />
            {headerLeft}
          </div>
          <div className={ui.row} style={{ gap: 8, flexShrink: 0 }}>
            {headerRight}
          </div>
        </button>

        <CollapsibleMotion open={expanded}>
          <div className={styles.delegationBody}>{children}</div>
        </CollapsibleMotion>
      </div>
    </div>
  );
}

function formatRunDuration(run: RunRecord): string | null {
  if (!run.startedAt || !run.endedAt || run.endedAt < run.startedAt) return null;
  const ms = run.endedAt - run.startedAt;
  if (ms < 1000) return `${ms}ms`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const rem = Math.round(secs % 60);
  return `${mins}m ${rem}s`;
}

type TranslateFn = Translator<VaelMessageCatalog>["t"];

function getPermissionModeShortLabel(mode: PermissionMode, t: TranslateFn): string {
  switch (mode) {
    case "ask":
      return t("tasks.run.permissionMode.ask");
    case "auto_edits":
      return t("tasks.run.permissionMode.autoEdits");
    case "full_auto":
      return t("tasks.run.permissionMode.fullAuto");
  }
}

function getRoutingSourceTag(source: RunRoutingSource, t: TranslateFn): string {
  switch (source) {
    case "user_selected":
      return t("tasks.run.routing.userSelected");
    case "user_preset":
      return t("tasks.run.routing.userPreset");
    case "lead_explicit":
      return t("tasks.run.routing.leadExplicit");
    case "lead_preset":
      return t("tasks.run.routing.leadPreset");
    case "inherited":
      return t("tasks.run.routing.inherited");
    case "resume":
      return t("tasks.run.routing.resume");
    case "policy_review":
      return t("tasks.run.routing.policyReview");
    case "legacy":
      return t("tasks.run.routing.legacy");
  }
}

function getRunStatusLabel(status: RunRecord["status"], t: TranslateFn): string {
  switch (status) {
    case "queued":
      return t("tasks.run.status.queued");
    case "starting":
      return t("tasks.run.status.starting");
    case "running":
      return t("tasks.run.status.running");
    case "waiting_decision":
      return t("tasks.run.status.waitingDecision");
    case "waiting_children":
      return t("tasks.run.status.waitingChildren");
    case "waiting_node":
      return t("tasks.run.status.waitingNode");
    case "completed":
      return t("tasks.run.status.completed");
    case "failed":
      return t("tasks.run.status.failed");
    case "cancelled":
      return t("tasks.run.status.cancelled");
  }
}

function formatRunTokens(
  tokenUsage: Record<string, unknown> | null,
  t?: TranslateFn,
): string | null {
  if (!tokenUsage) return null;
  const inp = typeof tokenUsage.inputTokens === "number" ? tokenUsage.inputTokens : 0;
  const out = typeof tokenUsage.outputTokens === "number" ? tokenUsage.outputTokens : 0;
  const total = inp + out;
  if (total <= 0) return null;
  if (total >= 1000) {
    const k = (total / 1000).toFixed(1);
    return t ? t("tasks.run.tokensK", { count: k }) : `${k}k tok`;
  }
  return t ? t("tasks.run.tokens", { count: total }) : `${total} tok`;
}

export function isSyntheticSystemResumeRun(run: RunRecord): boolean {
  return run.triggerKind === "decision_resume" || run.triggerKind === "child_wakeup";
}

function formatScrubberHeadlineFromPrompt(
  prompt: string,
  triggerKind: RunTriggerKind,
  t?: TranslateFn,
): string | null {
  const trimmed = prompt.trim();
  if (triggerKind === "decision_resume") {
    const match = /^Human decision for "([^"]+)"/.exec(trimmed);
    if (match?.[1]) {
      return t
        ? t("tasks.run.scrubber.decisionTitle", { title: match[1] })
        : `Decision: ${match[1]}`;
    }
    return t ? t("tasks.run.scrubber.decisionResumed") : "Decision resumed";
  }
  if (triggerKind === "child_wakeup") {
    return t ? t("tasks.run.scrubber.subagentsCompleted") : "Subagents completed";
  }
  const normalized = trimmed.replace(/\s+/g, " ");
  return normalized || null;
}

export function formatScrubberHeadline(run: RunRecord, t?: TranslateFn): string {
  const fromPrompt = formatScrubberHeadlineFromPrompt(run.prompt, run.triggerKind, t);
  if (fromPrompt) return fromPrompt;
  const atts = run.attachments ?? [];
  if (atts.length === 1 && atts[0]) {
    return t
      ? t("tasks.run.scrubber.attachedFile", { name: atts[0].name })
      : `Attached: ${atts[0].name}`;
  }
  if (atts.length > 1) {
    return t
      ? t("tasks.run.scrubber.attachedFiles", { count: atts.length })
      : `Attached ${atts.length} files`;
  }
  return t ? t("tasks.run.scrubber.untitledTurn") : "Untitled turn";
}

export function extractRunPreviewText(
  run: RunRecord,
  runEvents: VaelEvent[],
  liveTranscript: RunTranscript | undefined,
  t?: TranslateFn,
): string {
  let raw = "";
  const transcript = run.transcript ?? liveTranscript;
  if (transcript) {
    raw = transcript.assistantText || run.summary || "";
  } else {
    const liveParts: string[] = [];
    for (const ev of runEvents) {
      if (ev.type === "run.delta" && ev.payload.channel !== "thought") {
        const text = typeof ev.payload.text === "string" ? ev.payload.text : "";
        if (text) liveParts.push(text);
      }
    }
    raw = liveParts.join("") || run.summary || "";
  }
  const preview = stripMarkdownToPlainText(raw, 180);
  if (preview) return preview;
  if (run.status === "running" || run.status === "starting") {
    return t ? t("tasks.run.preview.working") : "Working…";
  }
  if (run.errorMessage) return run.errorMessage;
  if (run.status === "cancelled") {
    return t ? t("tasks.run.preview.cancelled") : "Run cancelled.";
  }
  return "";
}

export function parseRunErrorMessage(
  rawMessage: string | null,
  status: RunRecord["status"],
  interruptedReason?: string | null,
  t?: TranslateFn,
): { title: string; summary: string; details: string | null; rawText: string } {
  const isCancelled = status === "cancelled";
  const isInterrupted = Boolean(interruptedReason);
  const title = isInterrupted
    ? interruptedReason === "node_disconnected"
      ? t
        ? t("tasks.run.error.interruptedNodeDisconnected")
        : "Execution node disconnected"
      : t
        ? t("tasks.run.error.interruptedRestart")
        : "Interrupted by restart"
    : isCancelled
      ? t
        ? t("tasks.run.error.cancelledTitle")
        : "Run cancelled"
      : t
        ? t("tasks.run.error.failedTitle")
        : "Run failed";
  const trimmed = (rawMessage ?? "").trim();
  if (!trimmed) {
    const fallback = isInterrupted
      ? t
        ? t("tasks.run.error.interruptedFallback")
        : "The execution node restarted before this turn finished. Resume to continue with the saved session."
      : isCancelled
        ? t
          ? t("tasks.run.error.cancelledFallback")
          : "This run was stopped before completion."
        : t
          ? t("tasks.run.error.failedFallback")
          : "The agent run exited unexpectedly.";
    return { title, summary: fallback, details: null, rawText: fallback };
  }

  const stderrMarker = " | stderr: ";
  const stderrIdx = trimmed.indexOf(stderrMarker);
  if (stderrIdx !== -1) {
    const summary = trimmed.slice(0, stderrIdx).trim() || trimmed;
    const stderrBody = trimmed.slice(stderrIdx + stderrMarker.length).trim();
    return {
      title,
      summary,
      details: stderrBody || null,
      rawText: trimmed,
    };
  }

  const lines = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length > 1 || trimmed.length > 240) {
    const firstLine = lines[0] ?? trimmed;
    const summary = firstLine.length > 220 ? `${firstLine.slice(0, 217)}…` : firstLine;
    return {
      title,
      summary,
      details: trimmed,
      rawText: trimmed,
    };
  }

  return { title, summary: trimmed, details: null, rawText: trimmed };
}

function RunErrorCard({
  run,
  canRetry,
  onRetryRun,
  onEditFromHere,
}: {
  run: RunRecord;
  canRetry: boolean;
  onRetryRun: (runId: string) => Promise<void>;
  onEditFromHere?: (run: RunRecord) => void;
}) {
  const { t } = useT();
  const [retrying, setRetrying] = useState(false);
  const [copied, setCopied] = useState(false);
  const isInterrupted = Boolean(run.interruptedReason);
  const parsed = useMemo(
    () => parseRunErrorMessage(run.errorMessage, run.status, run.interruptedReason, t),
    [run.errorMessage, run.status, run.interruptedReason, t],
  );

  async function handleCopy() {
    const ok = await copyTextToClipboard(parsed.rawText);
    if (!ok) return;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  }

  return (
    <div className={styles.errorCard} data-tone={isInterrupted ? "interrupted" : "error"}>
      <div className={styles.errorCardHeader}>
        <span className={styles.errorCardTitle}>
          <AlertCircle
            size={14}
            color={isInterrupted ? "var(--brand-gold)" : "var(--status-failed)"}
          />
          <span>{parsed.title}</span>
        </span>
        <div className={ui.row} style={{ gap: 6 }}>
          <button
            type="button"
            className={`${ui.btn} ${ui.btnGhost}`}
            style={{ fontSize: 11.5, padding: "3px 7px" }}
            onClick={() => void handleCopy()}
          >
            {copied ? <Check size={11} /> : <Copy size={11} />}
            {copied ? t("common.actions.copied") : t("common.actions.copy")}
          </button>
          {canRetry &&
            !run.parentRunId &&
            onEditFromHere &&
            (run.status === "failed" || run.status === "cancelled") && (
              <button
                type="button"
                className={ui.btn}
                style={{ fontSize: 11.5, padding: "3px 8px" }}
                disabled={retrying}
                onClick={() => onEditFromHere(run)}
              >
                <Pencil size={11} /> {t("tasks.run.editAndRetry")}
              </button>
            )}
          {canRetry && (run.status === "failed" || run.status === "cancelled") && (
            <button
              type="button"
              className={isInterrupted ? `${ui.btn} ${ui.btnPrimary}` : ui.btn}
              style={{ fontSize: 11.5, padding: "3px 9px" }}
              disabled={retrying}
              onClick={async () => {
                setRetrying(true);
                try {
                  await onRetryRun(run.id);
                } finally {
                  setRetrying(false);
                }
              }}
            >
              <RotateCcw size={11} />{" "}
              {retrying
                ? isInterrupted
                  ? t("tasks.run.error.resuming")
                  : t("tasks.run.error.retrying")
                : isInterrupted
                  ? t("tasks.run.error.resume")
                  : t("common.actions.retry")}
            </button>
          )}
        </div>
      </div>

      <p className={styles.errorCardSummary}>{parsed.summary}</p>

      {parsed.details && (
        <details className={styles.errorDetails}>
          <summary className={styles.errorDetailsSummary}>
            {t("tasks.run.error.technicalDetails")}
          </summary>
          <pre className={styles.errorDetailsPre}>{parsed.details}</pre>
        </details>
      )}
    </div>
  );
}

function StoppedTurnActions({
  run,
  canRetry,
  onRetryRun,
  onEditFromHere,
}: {
  run: RunRecord;
  canRetry: boolean;
  onRetryRun: (runId: string) => Promise<void>;
  onEditFromHere?: (run: RunRecord) => void;
}) {
  const { t } = useT();
  const [retrying, setRetrying] = useState(false);
  if (!canRetry) return null;

  return (
    <div className={styles.quietStoppedActions}>
      {!run.parentRunId && onEditFromHere && (
        <button
          type="button"
          className={styles.quietStoppedBtn}
          disabled={retrying}
          onClick={() => onEditFromHere(run)}
        >
          <Pencil size={11} />
          <span>{t("tasks.run.editAndRetry")}</span>
        </button>
      )}
      <button
        type="button"
        className={styles.quietStoppedBtn}
        disabled={retrying}
        onClick={async () => {
          setRetrying(true);
          try {
            await onRetryRun(run.id);
          } finally {
            setRetrying(false);
          }
        }}
      >
        <RotateCcw size={11} />
        <span>{retrying ? t("tasks.run.error.retrying") : t("common.actions.retry")}</span>
      </button>
    </div>
  );
}

export function RunTranscriptTimeline({
  run,
  blocks,
  runMountEvents,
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
  taskId,
  baseDir,
  onOpenFile,
  onOpenToolOutput,
  onOpenInspectorTool,
  knownFileRefs,
  mountedSlugs,
  rawMarkdown,
  rawMarkdownText,
  skillPathByNamespacedName,
}: {
  run: Pick<
    RunRecord,
    | "id"
    | "status"
    | "startedAt"
    | "endedAt"
    | "createdAt"
    | "waitingForRunIds"
    | "cwdScope"
    | "interruptedReason"
    | "errorMessage"
  >;
  blocks: RunTranscriptBlock[];
  runMountEvents: VaelEvent[];
  delegatedChildren?: React.ReactNode;
  stoppedActions?: React.ReactNode;
  suppressStoppedNote?: boolean;
  activeSubagentCount?: number;
  hasPendingPermission?: boolean;
  hasPendingElicitation?: boolean;
  hasPendingDecision?: boolean;
  hasDeltaContext?: boolean;
  isStreaming: boolean;
  idlePlaceholder: string;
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
  onOpenInspectorTool: (tool: InspectorToolId) => void;
  knownFileRefs?: ReadonlySet<string>;
  mountedSlugs?: readonly string[];
  rawMarkdown?: boolean;
  rawMarkdownText?: string;
  skillPathByNamespacedName: Map<string, string>;
}) {
  return (
    <LiveWorkSpine
      run={run}
      blocks={blocks}
      runMountEvents={runMountEvents}
      renderMountEvent={(ev) => (
        <WorkspaceMountEventCard
          event={ev}
          skillPathByNamespacedName={skillPathByNamespacedName}
          onOpenFile={onOpenFile}
          onOpenInspectorTool={onOpenInspectorTool}
        />
      )}
      delegatedChildren={
        delegatedChildren ? <div className={styles.delegationStack}>{delegatedChildren}</div> : null
      }
      stoppedActions={stoppedActions}
      suppressStoppedNote={suppressStoppedNote}
      activeSubagentCount={activeSubagentCount}
      hasPendingPermission={hasPendingPermission}
      hasPendingElicitation={hasPendingElicitation}
      hasPendingDecision={hasPendingDecision}
      hasDeltaContext={hasDeltaContext}
      isStreaming={isStreaming}
      idlePlaceholder={idlePlaceholder}
      cwdScope={run.cwdScope}
      taskId={taskId}
      baseDir={baseDir}
      onOpenFile={onOpenFile}
      onOpenToolOutput={onOpenToolOutput}
      knownFileRefs={knownFileRefs}
      mountedSlugs={mountedSlugs}
      rawMarkdown={rawMarkdown}
      rawMarkdownText={rawMarkdownText}
    />
  );
}

function withoutWeighingLines(blocks: RunTranscriptBlock[]): RunTranscriptBlock[] {
  const idx = blocks.findLastIndex((b) => b.kind === "text" && b.text.trim().length > 0);
  const last = blocks[idx];
  if (last?.kind !== "text") return blocks;
  const { reply } = parseCounselWeighing(last.text);
  return reply ? blocks.with(idx, { ...last, text: reply }) : blocks;
}

export const RunTurn = memo(function RunTurn({
  attempts,
  delegatedChildren,
  review,
  handedReview,
  weighedCounsel,
  canActOnReview,
  leadBusy,
  onHandReview,
  onDismissReview,
  onShowRun,
  prevRun,
  rewindRecord,
  canUndoRewind,
  undoingRewind,
  eventsByRun,
  mountEventsByRunId,
  decisionsByRun,
  pendingPermissionsByRunId,
  pendingElicitationsByRunId,
  primaryPendingDecisionId,
  agentById,
  agentNameById,
  profileNameById,
  taskPrimaryNodeId,
  nodeNameById,
  skillPathByNamespacedName,
  knownFileRefs,
  mountedSlugs,
  promptCatalog,
  canRetry,
  canEditFromHere,
  isStopAndEdit = false,
  canRetract = false,
  retracting = false,
  editBlockedByActiveRun = false,
  isEditingThisTurn = false,
  canSeekCounsel,
  seekingCounsel,
  onToggleSeekCounsel,
  onRetryRun,
  onEditFromHere,
  onRetractRun,
  onUndoRewind,
  onOpenFile,
  onOpenToolOutput,
  onOpenInspectorTool,
}: {
  attempts: [RunRecord, ...RunRecord[]];
  delegatedChildren?: readonly GroupedRunChain[];
  review: ReviewRecord | null;
  /** The review whose findings this turn received through "Hand to Lead". */
  handedReview: ReviewRecord | null;
  /** The counsel this turn weighed. */
  weighedCounsel: CounselRecord | null;
  canActOnReview: boolean;
  leadBusy: boolean;
  onHandReview: (reviewId: string) => Promise<void>;
  onDismissReview: (reviewId: string) => Promise<void>;
  onShowRun: (runId: string) => void;
  /** The previous top-level turn, used to detect a change of agent or model. */
  prevRun: RunRecord | null;
  rewindRecord: TaskRewindRecord | null;
  canUndoRewind: boolean;
  undoingRewind: boolean;
  eventsByRun: Map<string, VaelEvent[]>;
  mountEventsByRunId: Map<string, VaelEvent[]>;
  decisionsByRun: Map<string, DecisionRecord[]>;
  pendingPermissionsByRunId: ReadonlyMap<string, PendingPermissionRequest[]>;
  pendingElicitationsByRunId: ReadonlyMap<string, PendingElicitationRequest[]>;
  primaryPendingDecisionId: string | null;
  agentById: Map<string, AgentCatalogEntry>;
  agentNameById: Map<string, string>;
  profileNameById: Map<string, string>;
  taskPrimaryNodeId: string | null;
  nodeNameById: Map<string, string>;
  skillPathByNamespacedName: Map<string, string>;
  knownFileRefs: ReadonlySet<string>;
  mountedSlugs: readonly string[];
  promptCatalog: PromptReferenceCatalog;
  canRetry: boolean;
  canEditFromHere: boolean;
  isStopAndEdit?: boolean;
  canRetract?: boolean;
  retracting?: boolean;
  editBlockedByActiveRun?: boolean;
  isEditingThisTurn?: boolean;
  canSeekCounsel?: boolean;
  seekingCounsel?: boolean;
  onToggleSeekCounsel?: () => void;
  onRetryRun: (runId: string) => Promise<void>;
  onEditFromHere: (run: RunRecord) => void;
  onRetractRun?: (run: RunRecord) => Promise<void>;
  onUndoRewind: (rewindId: string) => Promise<void>;
  onOpenFile: (ref: ParsedFileReference) => void;
  onOpenToolOutput: (payload: {
    runId?: string;
    toolId?: string;
    truncated?: boolean;
    toolName: string;
    status: "running" | "completed" | "failed";
    inputText: string | null;
    outputText: string | null;
  }) => void;
  onOpenInspectorTool: (tool: InspectorToolId) => void;
}) {
  const { t, rich, format } = useT();
  const latestIndex = attempts.length - 1;
  const [selectedAttemptIdx, setSelectedAttemptIdx] = useState(latestIndex);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [copiedRunLink, setCopiedRunLink] = useState(false);
  const [copiedAnswer, setCopiedAnswer] = useState(false);
  const [rawMarkdownRunId, setRawMarkdownRunId] = useState<string | null>(null);

  useEffect(() => {
    setSelectedAttemptIdx(latestIndex);
  }, [latestIndex]);

  const safeIdx = Math.min(selectedAttemptIdx, latestIndex);
  const run = attempts[safeIdx] ?? attempts[0];

  const handleOpenRunFile = useCallback(
    (ref: ParsedFileReference) => {
      onOpenFile(resolveRunScopedFileReference(ref, run.cwdScope));
    },
    [onOpenFile, run.cwdScope],
  );

  const handleCopyPrompt = useCallback(() => {
    void copyTextToClipboard(run.prompt).then((copied) => {
      if (!copied) return;
      setCopiedPrompt(true);
      window.setTimeout(() => setCopiedPrompt(false), 1500);
    });
  }, [run.prompt]);

  const handleCopyRunLink = useCallback(() => {
    const url = `${window.location.origin}/?task=${encodeURIComponent(run.taskId)}&run=${encodeURIComponent(run.id)}`;
    void copyTextToClipboard(url).then((copied) => {
      if (!copied) return;
      setCopiedRunLink(true);
      window.setTimeout(() => setCopiedRunLink(false), 1500);
    });
  }, [run.taskId, run.id]);
  const isLatestAttempt = safeIdx === latestIndex;
  const runEvents = eventsByRun.get(run.id) ?? EMPTY_EVENTS;
  const liveTranscript = useVaelStore((s) => s.liveTranscripts[run.id]);
  const runMountEvents = mountEventsByRunId.get(run.id) ?? EMPTY_EVENTS;
  const decisions = decisionsByRun.get(run.id) ?? EMPTY_DECISIONS;
  const agentDisplayName = agentNameById.get(run.agentId) ?? run.agentId;
  const modelDisplayName =
    run.model !== "default" ? resolveModelDisplayName(agentById.get(run.agentId), run.model) : null;
  const profileDisplayName = run.profileId
    ? (profileNameById.get(run.profileId) ?? run.profileId)
    : null;
  const sessionFallback = useMemo(() => {
    const ev = runEvents.find((e) => e.type === "run.session_fallback");
    if (!ev) return null;
    return {
      requested: ev.payload.requested === "fork" ? "fork" : "resume",
      reason: typeof ev.payload.reason === "string" ? ev.payload.reason : null,
    };
  }, [runEvents]);
  const { blocks, hasDeltaContext, handoffMeta } = useMemo(() => {
    const startedEvent = runEvents.find((ev) => ev.type === "run.started");
    const deltaSynced = startedEvent?.payload.hasDeltaContext === true;
    const rawHandoff = startedEvent?.payload.handoff as
      | {
          mode?: "full" | "delta";
          totalPriorTurns?: number;
          includedTurnNumbers?: number[];
          omittedTurnCount?: number;
          eventCount?: number;
          charCount?: number;
          truncated?: boolean;
        }
      | undefined;
    const handoff =
      rawHandoff && (rawHandoff.mode === "full" || rawHandoff.mode === "delta")
        ? {
            mode: rawHandoff.mode,
            totalPriorTurns: rawHandoff.totalPriorTurns ?? 0,
            includedTurnNumbers: Array.isArray(rawHandoff.includedTurnNumbers)
              ? rawHandoff.includedTurnNumbers
              : [],
            omittedTurnCount: rawHandoff.omittedTurnCount ?? 0,
            eventCount: rawHandoff.eventCount ?? 0,
            charCount: rawHandoff.charCount ?? 0,
            truncated: Boolean(rawHandoff.truncated),
          }
        : null;
    // Settled runs carry their transcript; live runs are projected from the run stream. Runs
    // recorded before the stream existed are rebuilt from their `run.delta` events.
    const transcript =
      run.transcript ??
      liveTranscript ??
      buildTranscriptFromEvents(runEvents, run.summary ?? undefined);
    const allBlocks = getTranscriptBlocks(transcript, run.summary ?? undefined);
    return {
      // The counsel card shows the closing lines of a turn that weighed it.
      blocks: weighedCounsel?.position ? withoutWeighingLines(allBlocks) : allBlocks,
      hasDeltaContext: deltaSynced,
      handoffMeta: handoff,
    };
  }, [runEvents, run.summary, run.transcript, liveTranscript, weighedCounsel?.position]);

  const isOptimisticRun = isOptimisticRunId(run.id);
  const canRetractTurn =
    canRetract &&
    !isOptimisticRun &&
    !isEditingThisTurn &&
    (run.transcript?.tools?.length ?? 0) === 0 &&
    (liveTranscript?.tools?.length ?? 0) === 0;
  const isStreaming =
    run.status === "queued" || run.status === "running" || run.status === "starting";
  const hasPendingPermission = (pendingPermissionsByRunId.get(run.id)?.length ?? 0) > 0;
  const hasPendingElicitation = (pendingElicitationsByRunId.get(run.id)?.length ?? 0) > 0;
  const hasPendingDecision = decisions.some((d) => d.status === "pending");
  const activeSubagentCount = useMemo(
    () =>
      (delegatedChildren ?? []).filter(
        (child) =>
          child.run.status === "queued" ||
          child.run.status === "starting" ||
          child.run.status === "running" ||
          child.run.status === "waiting_children",
      ).length,
    [delegatedChildren],
  );
  const runLiveState = useMemo(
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
      t,
    ],
  );
  const showLiveClock =
    isStreaming ||
    hasPendingPermission ||
    hasPendingElicitation ||
    hasPendingDecision ||
    run.status === "waiting_decision" ||
    run.status === "waiting_children";
  const clockPaused =
    hasPendingPermission ||
    hasPendingElicitation ||
    hasPendingDecision ||
    run.status === "waiting_decision";
  const assistantTextForCopy = useMemo(
    () =>
      blocks
        .filter((b): b is Extract<(typeof blocks)[number], { kind: "text" }> => b.kind === "text")
        .map((b) => b.text.trim())
        .filter(Boolean)
        .join("\n\n"),
    [blocks],
  );
  const handleCopyAnswer = useCallback(() => {
    if (!assistantTextForCopy) return;
    void copyTextToClipboard(assistantTextForCopy).then((copied) => {
      if (!copied) return;
      setCopiedAnswer(true);
      window.setTimeout(() => setCopiedAnswer(false), 1500);
    });
  }, [assistantTextForCopy]);
  const showRawMarkdown =
    !isStreaming && assistantTextForCopy.length > 0 && rawMarkdownRunId === run.id;
  const isDelegatedChild = Boolean(run.parentRunId);
  const crossMachineName =
    taskPrimaryNodeId && run.nodeId && run.nodeId !== taskPrimaryNodeId
      ? (nodeNameById.get(run.nodeId) ?? run.nodeId)
      : null;
  const durationLabel = formatRunDuration(run);
  const tokenLabel = formatRunTokens(run.tokenUsage, t);
  const optionEntries = Object.entries(run.providerOptions ?? {});
  const optionValues = Object.values(run.providerOptions ?? {}).filter(Boolean);
  const primarySpeakerLabel = profileDisplayName ?? modelDisplayName ?? agentDisplayName;
  const runConfigTooltip = [
    profileDisplayName ? t("tasks.run.presetTooltip", { name: profileDisplayName }) : null,
    agentDisplayName,
    run.model !== "default" ? run.model : null,
    run.readOnly ? t("tasks.run.readOnly") : getPermissionModeShortLabel(run.permissionMode, t),
    run.cwdScope !== "." ? run.cwdScope : null,
    ...optionEntries.map(([k, v]) => `${k}=${v}`),
  ]
    .filter(Boolean)
    .join(" · ");
  const routingSourceTag = getRoutingSourceTag(run.routingSource, t);
  const routingTooltip = run.routingReason
    ? `${routingSourceTag}: ${run.routingReason}`
    : routingSourceTag;
  const brainChanged =
    !isDelegatedChild &&
    prevRun !== null &&
    (prevRun.agentId !== run.agentId ||
      prevRun.model !== run.model ||
      (prevRun.profileId ?? null) !== (run.profileId ?? null));
  const showHandoffDivider = !isDelegatedChild && brainChanged;
  const hideSyntheticUserTurn = isSyntheticSystemResumeRun(run);

  const renderedDelegatedChildren =
    delegatedChildren && delegatedChildren.length > 0
      ? delegatedChildren.map((child) => (
          <RunTurn
            key={child.rootRunId}
            attempts={child.attempts}
            delegatedChildren={child.delegatedChildren}
            review={null}
            handedReview={null}
            weighedCounsel={null}
            canActOnReview={canActOnReview}
            leadBusy={leadBusy}
            onHandReview={onHandReview}
            onDismissReview={onDismissReview}
            onShowRun={onShowRun}
            prevRun={null}
            rewindRecord={null}
            canUndoRewind={false}
            undoingRewind={false}
            eventsByRun={eventsByRun}
            mountEventsByRunId={mountEventsByRunId}
            decisionsByRun={decisionsByRun}
            pendingPermissionsByRunId={pendingPermissionsByRunId}
            pendingElicitationsByRunId={pendingElicitationsByRunId}
            primaryPendingDecisionId={primaryPendingDecisionId}
            agentById={agentById}
            agentNameById={agentNameById}
            profileNameById={profileNameById}
            taskPrimaryNodeId={taskPrimaryNodeId}
            nodeNameById={nodeNameById}
            skillPathByNamespacedName={skillPathByNamespacedName}
            knownFileRefs={knownFileRefs}
            mountedSlugs={mountedSlugs}
            promptCatalog={promptCatalog}
            canRetry={canRetry}
            canEditFromHere={false}
            onRetryRun={onRetryRun}
            onEditFromHere={onEditFromHere}
            onUndoRewind={onUndoRewind}
            onOpenFile={onOpenFile}
            onOpenToolOutput={onOpenToolOutput}
            onOpenInspectorTool={onOpenInspectorTool}
          />
        ))
      : null;

  if (run.triggerKind === "review") {
    return (
      <ReviewTurn
        run={run}
        review={review}
        reviewerLabel={modelDisplayName ?? agentDisplayName}
        routingTooltip={routingTooltip}
        durationLabel={durationLabel}
        tokenLabel={tokenLabel}
        isStreaming={isStreaming}
        canAct={canActOnReview}
        leadBusy={leadBusy}
        onHand={onHandReview}
        onDismiss={onDismissReview}
        onOpenFile={handleOpenRunFile}
        knownFileRefs={knownFileRefs}
        mountedSlugs={mountedSlugs}
      >
        <RunTranscriptTimeline
          run={run}
          blocks={blocks}
          runMountEvents={runMountEvents}
          hasPendingPermission={hasPendingPermission}
          hasPendingElicitation={hasPendingElicitation}
          hasPendingDecision={hasPendingDecision}
          hasDeltaContext={hasDeltaContext}
          isStreaming={isStreaming}
          idlePlaceholder={t("tasks.run.idle.readingChanges")}
          taskId={run.taskId}
          baseDir={run.cwdScope}
          onOpenFile={handleOpenRunFile}
          onOpenToolOutput={onOpenToolOutput}
          onOpenInspectorTool={onOpenInspectorTool}
          knownFileRefs={knownFileRefs}
          mountedSlugs={mountedSlugs}
          skillPathByNamespacedName={skillPathByNamespacedName}
        />
      </ReviewTurn>
    );
  }

  if (isDelegatedChild) {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <DelegatedBranchCard
          status={run.status}
          defaultOpen={isStreaming || run.status === "failed" || decisions.length > 0}
          headerLeft={
            <>
              <strong style={{ color: "var(--text-primary)", fontSize: 12.5, fontWeight: 600 }}>
                {profileDisplayName ?? run.alias}
              </strong>
              <span className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                {agentDisplayName}
                {run.model !== "default" ? ` · ${run.model}` : ""}
                {optionValues.length > 0 ? ` · ${optionValues.join(" · ")}` : ""}
              </span>
              {run.readOnly && (
                <span className="mono" style={{ fontSize: 11, color: "var(--brand-gold)" }}>
                  {t("tasks.run.readOnly")}
                </span>
              )}
              {run.cwdScope !== "." && (
                <span className="mono" style={{ fontSize: 11, color: "var(--text-secondary)" }}>
                  {run.cwdScope}
                </span>
              )}
              {crossMachineName && (
                <span className={styles.crossMachineTag}>
                  {t("tasks.run.crossMachine", { machine: crossMachineName })}
                </span>
              )}
              {run.routingSource !== "legacy" && (
                <span className={styles.routingTag} title={routingTooltip}>
                  {routingSourceTag}
                </span>
              )}
              {showLiveClock && (
                <span className={liveSpine.subagentLivePreview}>
                  <span
                    className={liveSpine.subagentLiveDot}
                    data-tone={runLiveState.tone === "blocked" ? "blocked" : "live"}
                    data-blocked-kind={
                      runLiveState.tone === "blocked"
                        ? (runLiveState.blockedReason ?? undefined)
                        : undefined
                    }
                    aria-hidden="true"
                  />
                  <span>{runLiveState.frontierLabel}</span>
                </span>
              )}
            </>
          }
          headerRight={
            <>
              {tokenLabel && (
                <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                  {tokenLabel}
                </span>
              )}
              {showLiveClock ? (
                <LiveElapsedClock
                  startedAt={run.startedAt}
                  createdAt={run.createdAt}
                  active
                  paused={clockPaused}
                  showDot={false}
                />
              ) : (
                durationLabel && (
                  <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                    {durationLabel}
                  </span>
                )
              )}
              {!isStreaming && (
                <span
                  className={styles.delegationStatusText}
                  data-tone={
                    run.status === "completed"
                      ? "review"
                      : run.status === "failed"
                        ? "failed"
                        : run.status === "waiting_decision" || run.status === "waiting_children"
                          ? "decision"
                          : "active"
                  }
                >
                  {getRunStatusLabel(run.status, t)}
                </span>
              )}
            </>
          }
        >
          {run.routingSource !== "legacy" && run.routingReason && (
            <div className={styles.routingReason}>{run.routingReason}</div>
          )}
          <div className={styles.delegationBrief}>
            {(() => {
              const allAtts = run.attachments ?? [];
              const citedIds = extractCitedAttachmentIds(run.prompt, allAtts);
              const unreferencedAtts = allAtts.filter((a) => !citedIds.has(a.id));
              return (
                <>
                  {run.prompt.trim().length > 0 && (
                    <PromptRichText
                      text={run.prompt}
                      catalog={promptCatalog}
                      attachments={allAtts}
                      onOpenFile={(filePath) => onOpenFile({ path: filePath })}
                      onOpenRepoFiles={() => onOpenInspectorTool("files")}
                    />
                  )}
                  {unreferencedAtts.length > 0 && (
                    <RunAttachmentGallery
                      attachments={unreferencedAtts}
                      allTurnAttachments={allAtts}
                      hasPromptText={run.prompt.trim().length > 0}
                      align="start"
                      onOpenFile={(filePath) => onOpenFile({ path: filePath })}
                    />
                  )}
                </>
              );
            })()}
          </div>

          <RunTranscriptTimeline
            run={run}
            blocks={blocks}
            runMountEvents={runMountEvents}
            delegatedChildren={renderedDelegatedChildren}
            stoppedActions={
              isUserStoppedRun(run) ? (
                <StoppedTurnActions
                  run={run}
                  canRetry={canRetry && isLatestAttempt}
                  onRetryRun={onRetryRun}
                />
              ) : undefined
            }
            activeSubagentCount={activeSubagentCount}
            hasPendingPermission={hasPendingPermission}
            hasPendingElicitation={hasPendingElicitation}
            hasPendingDecision={hasPendingDecision}
            hasDeltaContext={hasDeltaContext}
            isStreaming={isStreaming}
            idlePlaceholder={t("tasks.run.idle.wakingSubagent")}
            taskId={run.taskId}
            baseDir={run.cwdScope}
            onOpenFile={handleOpenRunFile}
            onOpenToolOutput={onOpenToolOutput}
            onOpenInspectorTool={onOpenInspectorTool}
            knownFileRefs={knownFileRefs}
            mountedSlugs={mountedSlugs}
            skillPathByNamespacedName={skillPathByNamespacedName}
          />

          {!isUserStoppedRun(run) &&
            (Boolean(run.errorMessage?.trim()) ||
              run.status === "failed" ||
              (run.status === "cancelled" && run.interruptedReason !== "steered")) && (
              <RunErrorCard
                run={run}
                canRetry={canRetry && isLatestAttempt}
                onRetryRun={onRetryRun}
              />
            )}
        </DelegatedBranchCard>

        {decisions.map((d) => (
          <DecisionCard
            key={d.id}
            decision={d}
            isPrimaryPending={d.id === primaryPendingDecisionId}
          />
        ))}
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      {showHandoffDivider && (
        <div className={styles.handoffDivider}>
          {handoffMeta ? (
            <Popover.Root>
              <Popover.Trigger className={styles.handoffBadgeBtn}>
                <ArrowRightLeft size={11} color="var(--brand-gold)" />
                <span>
                  {handoffMeta.mode === "full"
                    ? t("tasks.run.handoff.handedOffTo", {
                        target: profileDisplayName
                          ? `${profileDisplayName} · ${modelDisplayName ?? agentDisplayName}`
                          : (modelDisplayName ?? agentDisplayName),
                      })
                    : t("tasks.run.handoff.contextSyncedTo", {
                        target: profileDisplayName
                          ? `${profileDisplayName} · ${modelDisplayName ?? agentDisplayName}`
                          : (modelDisplayName ?? agentDisplayName),
                      })}
                </span>
                <span className={styles.handoffMetaPill}>
                  {handoffMeta.includedTurnNumbers.length > 0
                    ? handoffMeta.omittedTurnCount > 0
                      ? t("tasks.run.handoff.turnsRatio", {
                          included: handoffMeta.includedTurnNumbers.length,
                          total:
                            handoffMeta.includedTurnNumbers.length + handoffMeta.omittedTurnCount,
                        })
                      : t("tasks.run.handoff.turnsCount", {
                          count: handoffMeta.includedTurnNumbers.length,
                        })
                    : t("tasks.run.handoff.eventsCount", { count: handoffMeta.eventCount })}
                </span>
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Positioner sideOffset={6} align="center">
                  <Popover.Popup
                    className={styles.handoffPopup}
                    initialFocus={skipTouchInitialFocus}
                  >
                    <div className={styles.handoffPopupTitle}>
                      {handoffMeta.mode === "full"
                        ? t("tasks.run.handoff.fullTitle")
                        : t("tasks.run.handoff.deltaTitle")}
                    </div>
                    <div className={styles.handoffPopupRow}>
                      <span>{t("tasks.run.handoff.includedTurns")}</span>
                      <span className="mono">
                        {handoffMeta.includedTurnNumbers.length > 0
                          ? handoffMeta.includedTurnNumbers.map((n) => `#${n}`).join(", ")
                          : t("tasks.run.handoff.none")}
                      </span>
                    </div>
                    {handoffMeta.omittedTurnCount > 0 && (
                      <div className={styles.handoffPopupRow}>
                        <span>{t("tasks.run.handoff.omittedMcp")}</span>
                        <span className="mono">{handoffMeta.omittedTurnCount}</span>
                      </div>
                    )}
                    {handoffMeta.eventCount > 0 && (
                      <div className={styles.handoffPopupRow}>
                        <span>{t("tasks.run.handoff.workspaceEvents")}</span>
                        <span className="mono">{handoffMeta.eventCount}</span>
                      </div>
                    )}
                    <div className={styles.handoffPopupRow}>
                      <span>{t("tasks.run.handoff.payloadSize")}</span>
                      <span className="mono">
                        {handoffMeta.charCount >= 1000
                          ? t("tasks.run.handoff.charsK", {
                              count: (handoffMeta.charCount / 1000).toFixed(1),
                            })
                          : t("tasks.run.handoff.chars", { count: handoffMeta.charCount })}
                      </span>
                    </div>
                  </Popover.Popup>
                </Popover.Positioner>
              </Popover.Portal>
            </Popover.Root>
          ) : (
            <span className={styles.handoffBadge}>
              <ArrowRightLeft size={11} color="var(--brand-gold)" />
              {hasDeltaContext
                ? t("tasks.run.handoff.contextSyncedTo", {
                    target: profileDisplayName
                      ? `${profileDisplayName} · ${modelDisplayName ?? agentDisplayName}`
                      : (modelDisplayName ?? agentDisplayName),
                  })
                : t("tasks.run.handoff.switchedTo", {
                    target: profileDisplayName
                      ? `${profileDisplayName} · ${modelDisplayName ?? agentDisplayName}`
                      : (modelDisplayName ?? agentDisplayName),
                  })}
            </span>
          )}
        </div>
      )}

      {sessionFallback && (
        <div className={styles.handoffDivider}>
          <span className={styles.handoffBadge} title={sessionFallback.reason ?? undefined}>
            <RefreshCw size={11} color="var(--brand-gold)" />
            {sessionFallback.requested === "fork"
              ? t("tasks.run.sessionFallback.fork")
              : t("tasks.run.sessionFallback.resume")}
          </span>
        </div>
      )}

      {rewindRecord && (rewindRecord.codeRestored || rewindRecord.supersededCount > 1) && (
        <div className={styles.rewindDivider}>
          <span className={styles.rewindDividerInner}>
            <History size={11} style={{ flexShrink: 0, opacity: 0.8 }} />
            <span>
              {rewindRecord.codeRestored
                ? t("tasks.run.rewind.summaryWithCode", { count: rewindRecord.supersededCount })
                : t("tasks.run.rewind.summary", { count: rewindRecord.supersededCount })}
            </span>
            {canUndoRewind && (
              <button
                type="button"
                className={styles.rewindUndoLink}
                disabled={undoingRewind}
                onClick={() => void onUndoRewind(rewindRecord.id)}
              >
                {undoingRewind ? t("tasks.run.rewind.undoing") : t("tasks.run.rewind.undo")}
              </button>
            )}
          </span>
        </div>
      )}

      {/* Right-aligned User Turn (hidden for automated decision/child-wakeup resumes) */}
      {!hideSyntheticUserTurn &&
        (() => {
          const hasUserPromptBubble = Boolean(
            handedReview || weighedCounsel || run.prompt.trim().length > 0,
          );
          const allUserAttachments = run.attachments ?? [];
          const citedAttachmentIds = extractCitedAttachmentIds(run.prompt, allUserAttachments);
          const unreferencedUserAttachments = allUserAttachments.filter(
            (a) => !citedAttachmentIds.has(a.id),
          );
          const hasUserAttachments = unreferencedUserAttachments.length > 0;
          return (
            <div className={styles.userTurnBlock}>
              {hasUserAttachments && (
                <div
                  className={styles.userTurnAttachments}
                  data-editing={isEditingThisTurn && !hasUserPromptBubble ? "true" : undefined}
                >
                  <RunAttachmentGallery
                    attachments={unreferencedUserAttachments}
                    allTurnAttachments={allUserAttachments}
                    align="end"
                    onOpenFile={(filePath) => onOpenFile({ path: filePath })}
                  />
                  {isEditingThisTurn && !hasUserPromptBubble && (
                    <span className={styles.userTurnEditingBadge}>
                      <Pencil size={10} />
                      <span>{t("tasks.run.editingBadge")}</span>
                    </span>
                  )}
                </div>
              )}

              {hasUserPromptBubble && (
                <div
                  className={styles.userTurn}
                  data-editing={isEditingThisTurn ? "true" : undefined}
                  data-scroll-anchor-block="true"
                >
                  <div className={styles.userTurnContent}>
                    {handedReview ? (
                      <HandedPrompt
                        icon={Shield}
                        linkLabel={t("tasks.run.handedReviewLink")}
                        onShow={() => onShowRun(handedReview.runId)}
                      >
                        {rich(
                          "tasks.run.handedReview",
                          { slug: handedReview.mountSlug },
                          { mono: (children) => <span className="mono">{children}</span> },
                        )}
                      </HandedPrompt>
                    ) : weighedCounsel ? (
                      <HandedPrompt
                        icon={Scale}
                        linkLabel={t("tasks.run.handedCounselLink")}
                        onShow={() => onShowRun(weighedCounsel.targetRunId)}
                      >
                        {t("tasks.run.handedCounsel")}
                      </HandedPrompt>
                    ) : (
                      <div className={styles.userTurnText}>
                        <PromptRichText
                          text={run.prompt}
                          catalog={promptCatalog}
                          attachments={allUserAttachments}
                          onOpenFile={(filePath) => onOpenFile({ path: filePath })}
                          onOpenRepoFiles={() => onOpenInspectorTool("files")}
                        />
                      </div>
                    )}
                  </div>
                  {isEditingThisTurn && (
                    <span className={styles.userTurnEditingBadge}>
                      <Pencil size={10} />
                      <span>{t("tasks.run.editingBadge")}</span>
                    </span>
                  )}
                </div>
              )}

              <div className={styles.userTurnFooter}>
                <div
                  className={styles.userTurnActions}
                  data-visible={copiedPrompt || copiedRunLink ? "true" : undefined}
                >
                  {(canEditFromHere || editBlockedByActiveRun) &&
                    !canRetractTurn &&
                    !isOptimisticRun &&
                    !isEditingThisTurn && (
                      <button
                        type="button"
                        className={styles.userTurnIconBtn}
                        disabled={!canEditFromHere}
                        title={
                          isStopAndEdit
                            ? t("tasks.run.stopAndEdit")
                            : canEditFromHere
                              ? t("tasks.run.editFromHere")
                              : t("tasks.run.editBlocked")
                        }
                        aria-label={
                          isStopAndEdit
                            ? t("tasks.run.stopAndEdit")
                            : canEditFromHere
                              ? t("tasks.run.editFromHere")
                              : t("tasks.run.editBlocked")
                        }
                        onClick={() => {
                          if (canEditFromHere) onEditFromHere(run);
                        }}
                      >
                        <Pencil size={13} />
                      </button>
                    )}
                  {!isOptimisticRun && (
                    <button
                      type="button"
                      className={styles.userTurnIconBtn}
                      data-copied={copiedRunLink ? "true" : undefined}
                      title={
                        copiedRunLink ? t("tasks.run.linkCopied") : t("tasks.run.copyTurnLink")
                      }
                      aria-label={t("tasks.run.copyTurnLink")}
                      onClick={handleCopyRunLink}
                    >
                      {copiedRunLink ? <Check size={13} /> : <Link2 size={13} />}
                    </button>
                  )}
                  <button
                    type="button"
                    className={styles.userTurnIconBtn}
                    data-copied={copiedPrompt ? "true" : undefined}
                    title={copiedPrompt ? t("common.actions.copied") : t("tasks.run.copyMessage")}
                    aria-label={t("tasks.run.copyMessage")}
                    onClick={handleCopyPrompt}
                  >
                    {copiedPrompt ? <Check size={13} /> : <Copy size={13} />}
                  </button>
                </div>

                {canRetractTurn && onRetractRun && (
                  <button
                    type="button"
                    className={styles.userTurnRetractBtn}
                    disabled={retracting}
                    title={t("tasks.detail.undoSend.undoTitle")}
                    onClick={() => void onRetractRun(run)}
                  >
                    <Undo2 size={11.5} />
                    <span>
                      {retracting
                        ? t("tasks.detail.undoSend.undoing")
                        : t("tasks.detail.undoSend.undo")}
                    </span>
                  </button>
                )}

                <div className={styles.userTurnMeta}>
                  {run.steeredFromRunId && (
                    <span className={styles.userTurnSteeredMeta}>
                      <CornerDownRight size={11} />
                      <span>{t("tasks.run.steered")}</span>
                    </span>
                  )}
                  {run.cwdScope !== "." && <span className="mono">{run.cwdScope}</span>}
                  {rewindRecord &&
                    !rewindRecord.codeRestored &&
                    rewindRecord.supersededCount <= 1 && (
                      <span className={styles.userTurnEditedMeta}>
                        <span>{t("tasks.run.edited")}</span>
                        {canUndoRewind && (
                          <button
                            type="button"
                            className={styles.rewindUndoLink}
                            disabled={undoingRewind}
                            onClick={() => void onUndoRewind(rewindRecord.id)}
                          >
                            {undoingRewind
                              ? t("tasks.run.rewind.undoing")
                              : t("tasks.run.rewind.undo")}
                          </button>
                        )}
                      </span>
                    )}
                </div>
              </div>
            </div>
          );
        })()}

      {/* Borderless Editorial Agent Turn */}
      <div className={styles.agentTurn}>
        <div className={styles.agentTurnHeader} data-scroll-anchor-block="true">
          <div className={ui.row} style={{ gap: 8 }}>
            <strong
              style={{ color: "var(--text-primary)", fontSize: 13 }}
              title={
                run.routingSource === "legacy"
                  ? runConfigTooltip
                  : `${runConfigTooltip}\n${routingTooltip}`
              }
            >
              {primarySpeakerLabel}
            </strong>
            {crossMachineName && (
              <span className={styles.crossMachineTag}>
                {t("tasks.run.crossMachine", { machine: crossMachineName })}
              </span>
            )}
            {run.status !== "completed" &&
              !(run.status === "cancelled" && run.interruptedReason === "steered") &&
              !isUserStoppedRun(run) &&
              !isStreaming && (
                <span
                  className={ui.badge}
                  data-tone={
                    run.status === "waiting_decision" ||
                    run.status === "waiting_children" ||
                    run.interruptedReason
                      ? "decision"
                      : run.status === "failed"
                        ? "failed"
                        : "closed"
                  }
                >
                  {run.interruptedReason
                    ? t("tasks.run.status.interrupted")
                    : run.status === "waiting_children" && run.waitingForRunIds.length > 0
                      ? t("tasks.run.status.waitingChildrenCount", {
                          count: run.waitingForRunIds.length,
                        })
                      : getRunStatusLabel(run.status, t)}
                </span>
              )}
          </div>
          <div className={ui.row} style={{ gap: 8 }}>
            {attempts.length > 1 && (
              <span className={styles.attemptPager} title={t("tasks.run.attempt.pagerTitle")}>
                <button
                  type="button"
                  className={styles.attemptPagerBtn}
                  disabled={safeIdx === 0}
                  aria-label={t("tasks.run.attempt.prevAria")}
                  onClick={() => setSelectedAttemptIdx((i) => Math.max(0, i - 1))}
                >
                  <ChevronLeft size={11} />
                </button>
                <span>
                  {safeIdx + 1}/{attempts.length}
                </span>
                <button
                  type="button"
                  className={styles.attemptPagerBtn}
                  disabled={safeIdx >= latestIndex}
                  aria-label={t("tasks.run.attempt.nextAria")}
                  onClick={() => setSelectedAttemptIdx((i) => Math.min(latestIndex, i + 1))}
                >
                  <ChevronRight size={11} />
                </button>
              </span>
            )}
            {tokenLabel && (
              <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                {tokenLabel}
              </span>
            )}
            {showLiveClock ? (
              <LiveElapsedClock
                startedAt={run.startedAt}
                createdAt={run.createdAt}
                active
                paused={clockPaused}
              />
            ) : (
              durationLabel && (
                <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                  {durationLabel}
                </span>
              )
            )}
            <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
              {format.dateTime(run.createdAt, "time")}
            </span>
          </div>
        </div>

        <RunTranscriptTimeline
          run={run}
          blocks={blocks}
          runMountEvents={runMountEvents}
          delegatedChildren={renderedDelegatedChildren}
          stoppedActions={
            isUserStoppedRun(run) && !isEditingThisTurn ? (
              <StoppedTurnActions
                run={run}
                canRetry={canRetry && isLatestAttempt}
                onRetryRun={onRetryRun}
                onEditFromHere={canEditFromHere ? onEditFromHere : undefined}
              />
            ) : undefined
          }
          suppressStoppedNote={isEditingThisTurn}
          activeSubagentCount={activeSubagentCount}
          hasPendingPermission={hasPendingPermission}
          hasPendingElicitation={hasPendingElicitation}
          hasPendingDecision={hasPendingDecision}
          hasDeltaContext={hasDeltaContext}
          isStreaming={isStreaming}
          idlePlaceholder={t("tasks.run.idle.wakingSession")}
          taskId={run.taskId}
          baseDir={run.cwdScope}
          onOpenFile={handleOpenRunFile}
          onOpenToolOutput={onOpenToolOutput}
          onOpenInspectorTool={onOpenInspectorTool}
          knownFileRefs={knownFileRefs}
          mountedSlugs={mountedSlugs}
          rawMarkdown={showRawMarkdown}
          rawMarkdownText={assistantTextForCopy}
          skillPathByNamespacedName={skillPathByNamespacedName}
        />

        {isEditingThisTurn && (run.status === "cancelled" || run.status === "failed") ? (
          <div className={styles.editingTurnPlaceholder}>
            <Pencil size={12} />
            <span>{t("tasks.run.editingInComposer")}</span>
          </div>
        ) : (
          !isUserStoppedRun(run) &&
          (Boolean(run.errorMessage?.trim()) ||
            run.status === "failed" ||
            (run.status === "cancelled" && run.interruptedReason !== "steered")) && (
            <RunErrorCard
              run={run}
              canRetry={canRetry && isLatestAttempt}
              onRetryRun={onRetryRun}
              onEditFromHere={canEditFromHere ? onEditFromHere : undefined}
            />
          )
        )}

        {!isStreaming && (canSeekCounsel || assistantTextForCopy.length > 0) ? (
          <div className={styles.agentTurnFooter}>
            <div
              className={styles.agentTurnActions}
              data-visible={
                copiedAnswer || showRawMarkdown || canSeekCounsel || seekingCounsel
                  ? "true"
                  : undefined
              }
            >
              {canSeekCounsel && onToggleSeekCounsel && (
                <button
                  type="button"
                  className={styles.userTurnIconBtn}
                  data-active={seekingCounsel ? "true" : undefined}
                  title={t("tasks.run.seekCounselTitle")}
                  aria-label={t("tasks.run.seekCounselAria")}
                  aria-expanded={Boolean(seekingCounsel)}
                  onClick={onToggleSeekCounsel}
                >
                  <Scale size={13} />
                </button>
              )}
              {assistantTextForCopy.length > 0 && (
                <>
                  <button
                    type="button"
                    className={styles.userTurnIconBtn}
                    data-active={showRawMarkdown ? "true" : undefined}
                    title={
                      showRawMarkdown ? t("tasks.run.showRendered") : t("tasks.run.viewRawMarkdown")
                    }
                    aria-label={
                      showRawMarkdown ? t("tasks.run.showRendered") : t("tasks.run.viewRawMarkdown")
                    }
                    aria-pressed={showRawMarkdown}
                    onClick={() => setRawMarkdownRunId((curr) => (curr === run.id ? null : run.id))}
                  >
                    <Code2 size={13} />
                  </button>
                  <button
                    type="button"
                    className={styles.userTurnIconBtn}
                    data-copied={copiedAnswer ? "true" : undefined}
                    title={copiedAnswer ? t("common.actions.copied") : t("tasks.run.copyResponse")}
                    aria-label={t("tasks.run.copyResponse")}
                    onClick={handleCopyAnswer}
                  >
                    {copiedAnswer ? <Check size={13} /> : <Copy size={13} />}
                  </button>
                </>
              )}
            </div>
          </div>
        ) : (
          isStreaming &&
          assistantTextForCopy.length > 0 && (
            <div className={styles.agentTurnFooter} data-streaming-slot="true" aria-hidden="true" />
          )
        )}
      </div>

      {decisions.map((d) => (
        <DecisionCard
          key={d.id}
          decision={d}
          isPrimaryPending={d.id === primaryPendingDecisionId}
        />
      ))}
    </div>
  );
});
