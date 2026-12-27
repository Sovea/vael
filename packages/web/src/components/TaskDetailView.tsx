import { Dialog } from "@base-ui/react/dialog";
import { Popover } from "@base-ui/react/popover";
import {
  type AgentCatalogEntry,
  type AttachmentRecord,
  buildTranscriptFromEvents,
  type CounselAnswerRecord,
  type CounselRecord,
  type DecisionRecord,
  getTranscriptBlocks,
  isSideRunTrigger,
  type MountMode,
  modelFamilyLabel,
  type PendingPermissionRequest,
  type PermissionMode,
  parseCounselWeighing,
  type QueuedMessageRecord,
  type ReopenTaskSkippedMount,
  type ReviewRecord,
  type ReviewVerdict,
  type RunRecord,
  type RunRewindPreview,
  type RunTranscript,
  type RunTranscriptBlock,
  type RunTriggerKind,
  stripMarkdownToPlainText,
  type TaskAttentionTone,
  type TaskDetail,
  type TaskRepoRecord,
  type TaskRewindRecord,
  type UndoRewindPreview,
  type VaelEvent,
} from "@vael/shared";
import {
  AlertCircle,
  Archive,
  ArchiveX,
  ArrowDown,
  ArrowRightLeft,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Copy,
  CornerDownRight,
  FolderGit2,
  FolderOpen,
  GitBranch,
  History,
  Link2,
  MoreHorizontal,
  PanelLeft,
  PanelRight,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Scale,
  Search,
  Shield,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { AnimatePresence } from "motion/react";
import * as m from "motion/react-m";
import {
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ApiError, vaelApi } from "../api/client.js";
import { deleteComposerDraft } from "../lib/composer-drafts.js";
import { counselNeedsDecision, counselTargetRunId } from "../lib/counsel.js";
import {
  dismissVirtualKeyboard,
  isCoarsePointerDevice,
  isVirtualKeyboardOpen,
  type SubmitTriggerSource,
  shouldDismissKeyboardOnSubmit,
  skipTouchInitialFocus,
} from "../lib/input-device.js";
import { deriveRunLiveState, fileBasename, isUserStoppedRun } from "../lib/live-activity.js";
import {
  classifyRepoForMachine,
  getMachineBeaconState,
  getMachineTopologyLabel,
  getTaskPrimaryNodeId,
  groupReposForMachine,
  nodeHasCapability,
} from "../lib/machines.js";
import { resolveRunScopedFileReference } from "../lib/markdown-file-links.js";
import { extractCitedAttachmentIds, type PromptReferenceCatalog } from "../lib/prompt-tokens.js";
import { resolveEffectiveDefaultBaseRef, useRepoRefs } from "../lib/repo-refs-cache.js";
import { computeRelatedRepoSuggestions } from "../lib/repo-topology.js";
import { reviewNeedsDecision } from "../lib/reviews.js";
import { ROUTING_SOURCE_TAGS } from "../lib/routing.js";
import {
  buildStableTimelineChunks,
  findChunkIdForItemKey,
  type TimelineChunk,
} from "../lib/timeline-chunks.js";
import {
  chainContainsRunId,
  type GroupedRunChain,
  groupRunsIntoTimelineTree,
} from "../lib/timeline-grouping.js";
import { useViewport } from "../lib/viewport.js";
import {
  isOptimisticRunId,
  isOptimisticTaskId,
  OPTIMISTIC_RUN_ID_PREFIX,
} from "../store/event-snapshots.js";
import {
  type InspectorPreviewPayload,
  type InspectorToolId,
  useVaelStore,
} from "../store/vael-store.js";
import styles from "../styles/composer.module.css";
import layout from "../styles/layout.module.css";
import liveSpine from "../styles/live-spine.module.css";
import prim from "../styles/primitives.module.css";
import ui from "../styles/ui.module.css";
import ws from "../styles/workspace-strip.module.css";
import {
  AlertDialog,
  Checkbox,
  CollapsibleMotion,
  toast,
  VAEL_SPRING_GENTLE,
  VAEL_SPRING_SNAPPY,
} from "../ui/index.js";
import { AdaptiveOverlay } from "./AdaptiveOverlay.js";
import { RunAttachmentGallery } from "./AttachmentGallery.js";
import {
  BranchFetchSwitch,
  BranchPickerPanel,
  formatShortBaseRef,
  isNonDefaultBaseRef,
} from "./BranchPickerPanel.js";
import { ChatComposer, type ChatComposerSubmitPayload } from "./ChatComposer.js";
import { ChunkedTimeline } from "./ChunkedTimeline.js";
import { CounselCard, SeekCounsel } from "./CounselCard.js";
import { FrontierSyncIndicator } from "./FrontierSyncIndicator.js";
import { LiveElapsedClock, LiveFrontierPill, LiveWorkSpine } from "./LiveWorkSpine.js";
import { MarkdownView, type ParsedFileReference } from "./MarkdownView.js";
import { ComposerDock } from "./PageShell.js";
import { PERMISSION_MODE_META } from "./Primitives.js";
import { PromptRichText } from "./PromptRichText.js";
import { resolveModelDisplayName } from "./ThinkingEffortSlider.js";
import { TimelineScrubber, type TimelineScrubberItem } from "./TimelineScrubber.js";

const EMPTY_EVENTS: VaelEvent[] = [];
const EMPTY_DECISIONS: DecisionRecord[] = [];

function DecisionCard({
  decision,
  isPrimaryPending,
}: {
  decision: DecisionRecord;
  isPrimaryPending: boolean;
}) {
  const refreshTasks = useVaelStore((s) => s.refreshTasks);
  const plateLayoutId = useId();
  const [selected, setSelected] = useState<string>(
    decision.options.find((o) => o.recommended)?.id ?? decision.options[0]?.id ?? "",
  );
  const [answerText, setAnswerText] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const submit = useCallback(
    async (source: SubmitTriggerSource = "pointer") => {
      if (submitting || (!selected && !answerText.trim())) return;
      if (shouldDismissKeyboardOnSubmit(source)) {
        dismissVirtualKeyboard();
      }
      setSubmitting(true);
      try {
        await vaelApi.respondDecision(decision.id, {
          selectedOption: selected || undefined,
          answerText: answerText.trim() || undefined,
        });
        await refreshTasks();
      } finally {
        setSubmitting(false);
      }
    },
    [submitting, selected, answerText, decision.id, refreshTasks],
  );

  // Keyboard-first Decision Triage: press 1-9 to pick option, Cmd/Ctrl+Enter to confirm
  useEffect(() => {
    if (!isPrimaryPending || decision.status !== "pending") return;
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      const inInput = tag === "INPUT" || tag === "TEXTAREA";
      if (!inInput && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const idx = Number(e.key) - 1;
        if (idx >= 0 && idx < decision.options.length) {
          const opt = decision.options[idx];
          if (opt) {
            e.preventDefault();
            setSelected(opt.id);
          }
        }
      }
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        void submit("keyboard");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isPrimaryPending, decision.status, decision.options, submit]);

  if (decision.status !== "pending") {
    const selectedLabel =
      decision.options.find((o) => o.id === decision.selectedOption)?.label ??
      decision.selectedOption;
    return (
      <m.div
        className={ui.decisionSettledRow}
        initial={{ opacity: 0, y: -4 }}
        animate={{ opacity: 1, y: 0 }}
        transition={VAEL_SPRING_GENTLE}
      >
        <span className={ui.decisionSettledDot} aria-hidden="true" />
        <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "baseline", gap: 6, flexWrap: "wrap" }}>
            <strong style={{ color: "var(--text-primary)", fontWeight: 560 }}>
              {decision.title}
            </strong>
            {selectedLabel && (
              <>
                <span style={{ color: "var(--text-muted)" }}>·</span>
                <span style={{ color: "var(--status-review)", fontWeight: 520 }}>
                  {selectedLabel}
                </span>
              </>
            )}
          </div>
          {decision.answerText && (
            <span style={{ color: "var(--text-secondary)", fontSize: 12 }}>
              {decision.answerText}
            </span>
          )}
        </div>
      </m.div>
    );
  }

  return (
    <m.div
      className={ui.decisionCard}
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={VAEL_SPRING_GENTLE}
    >
      <div className={ui.rowBetween}>
        <strong style={{ fontSize: 14, fontWeight: 620, letterSpacing: "-0.015em" }}>
          {decision.title}
        </strong>
      </div>

      {decision.contextMd && <MarkdownView content={decision.contextMd} taskId={decision.taskId} />}

      {decision.options.length > 0 && (
        <div className={ui.decisionOptionsList}>
          {decision.options.map((opt, idx) => {
            const isSelected = selected === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                className={ui.optionBtn}
                data-selected={isSelected}
                onClick={() => setSelected(opt.id)}
              >
                {isSelected && (
                  <m.span
                    layoutId={plateLayoutId}
                    className={ui.optionSelectedPlate}
                    transition={VAEL_SPRING_SNAPPY}
                    aria-hidden="true"
                  />
                )}
                <div className={ui.optionContent}>
                  <div className={ui.rowBetween}>
                    <span className={ui.row} style={{ gap: 9 }}>
                      {isPrimaryPending && idx < 9 && (
                        <span className={ui.optionIndex}>{idx + 1}</span>
                      )}
                      <span className={ui.optionLabel}>{opt.label}</span>
                    </span>
                    {opt.recommended && <span className={ui.optionRecText}>Recommended</span>}
                  </div>
                  {opt.description && (
                    <span
                      style={{
                        fontSize: 12,
                        color: isSelected ? "var(--text-secondary)" : "var(--text-muted)",
                        paddingLeft: isPrimaryPending && idx < 9 ? 28 : 0,
                        lineHeight: 1.5,
                      }}
                    >
                      {opt.description}
                    </span>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      )}

      {decision.allowFreeform && (
        <input
          className={ui.input}
          placeholder="Add guidance or custom instructions (optional)..."
          value={answerText}
          onChange={(e) => setAnswerText(e.target.value)}
        />
      )}

      <div className={ui.rowBetween}>
        <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
          {isPrimaryPending ? "Press 1–9 to pick · ⌘↵ to confirm" : ""}
        </span>
        <button
          type="button"
          className={`${ui.btn} ${ui.btnPrimary}`}
          disabled={submitting || (!selected && !answerText.trim())}
          onClick={() => void submit("pointer")}
        >
          {submitting ? "Resuming..." : "Confirm & resume"}
        </button>
      </div>
    </m.div>
  );
}

function formatToolPayload(val: unknown): string {
  if (val === undefined || val === null) return "";
  if (typeof val === "string") return val.slice(0, 4000);
  try {
    return JSON.stringify(val, null, 2).slice(0, 4000);
  } catch {
    return String(val).slice(0, 4000);
  }
}

function PermissionApprovalCard({
  request,
  canSwitchToFullAuto = false,
}: {
  request: PendingPermissionRequest;
  canSwitchToFullAuto?: boolean;
}) {
  const respondRunPermission = useVaelStore((s) => s.respondRunPermission);
  const updateRunPermissionMode = useVaelStore((s) => s.updateRunPermissionMode);
  const [submitting, setSubmitting] = useState(false);
  const inputText = formatToolPayload(request.rawInput);

  async function decide(payload: {
    optionId?: string;
    decision?: "allow_once" | "allow_always" | "reject";
  }) {
    setSubmitting(true);
    try {
      await respondRunPermission(request.runId, request.requestId, payload);
    } finally {
      setSubmitting(false);
    }
  }

  async function switchTurnToAutoAll() {
    setSubmitting(true);
    try {
      const res = await updateRunPermissionMode(request.runId, "full_auto");
      toast.success(
        "Switched turn to Auto-All",
        res.autoApprovedCount > 0
          ? `${res.autoApprovedCount} pending approval${res.autoApprovedCount === 1 ? "" : "s"} auto-approved; future turns stay on Auto-All.`
          : "Current turn and future turns are now set to Auto-All.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <m.div
      className={ui.decisionCard}
      data-tone="approval"
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={VAEL_SPRING_GENTLE}
    >
      <div className={ui.rowBetween}>
        <div className={ui.row} style={{ gap: 7 }}>
          <Shield size={14} color="var(--status-approval)" />
          <strong style={{ fontSize: 13.5, fontWeight: 620 }}>Tool approval needed</strong>
          {request.toolKind && <span className={ui.monoChip}>{request.toolKind}</span>}
        </div>
        <span style={{ fontSize: 11.5, fontWeight: 560, color: "var(--status-approval)" }}>
          Waiting for approval
        </span>
      </div>

      <div style={{ fontSize: 13, color: "var(--text-primary)", fontWeight: 540 }}>
        {request.toolTitle}
      </div>

      {inputText && <pre className={`mono ${ui.approvalPayloadPre}`}>{inputText}</pre>}

      <div className={ui.row} style={{ flexWrap: "wrap", gap: 6 }}>
        {request.options.length > 0 ? (
          request.options.map((opt) => {
            const isAllow = opt.kind.startsWith("allow");
            const isReject = opt.kind.startsWith("reject");
            return (
              <button
                key={opt.optionId}
                type="button"
                className={
                  opt.kind === "allow_once"
                    ? `${ui.btn} ${ui.btnPrimary}`
                    : isReject
                      ? `${ui.btn} ${ui.btnDanger}`
                      : ui.btn
                }
                disabled={submitting}
                onClick={() => void decide({ optionId: opt.optionId })}
              >
                {opt.name || (isAllow ? "Allow" : "Reject")}
              </button>
            );
          })
        ) : (
          <>
            <button
              type="button"
              className={`${ui.btn} ${ui.btnPrimary}`}
              disabled={submitting}
              onClick={() => void decide({ decision: "allow_once" })}
            >
              Allow once
            </button>
            <button
              type="button"
              className={ui.btn}
              disabled={submitting}
              onClick={() => void decide({ decision: "allow_always" })}
            >
              Allow for run
            </button>
            <button
              type="button"
              className={`${ui.btn} ${ui.btnDanger}`}
              disabled={submitting}
              onClick={() => void decide({ decision: "reject" })}
            >
              Reject
            </button>
          </>
        )}
        {canSwitchToFullAuto && (
          <button
            type="button"
            className={ui.btn}
            disabled={submitting}
            title="Approves pending tool requests and switches this turn and future turns to Auto-All"
            onClick={() => void switchTurnToAutoAll()}
          >
            <ShieldCheck size={12} color="var(--accent-interactive)" />
            <span>Switch turn to Auto-All</span>
          </button>
        )}
      </div>
    </m.div>
  );
}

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
      <div className={styles.delegationCard} data-status={status}>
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

function formatRunTokens(tokenUsage: Record<string, unknown> | null): string | null {
  if (!tokenUsage) return null;
  const inp = typeof tokenUsage.inputTokens === "number" ? tokenUsage.inputTokens : 0;
  const out = typeof tokenUsage.outputTokens === "number" ? tokenUsage.outputTokens : 0;
  const total = inp + out;
  if (total <= 0) return null;
  if (total >= 1000) return `${(total / 1000).toFixed(1)}k tok`;
  return `${total} tok`;
}

function isSyntheticSystemResumeRun(run: RunRecord): boolean {
  return run.triggerKind === "decision_resume" || run.triggerKind === "child_wakeup";
}

function formatScrubberHeadlineFromPrompt(prompt: string, triggerKind: RunTriggerKind): string {
  const trimmed = prompt.trim();
  if (triggerKind === "decision_resume") {
    const match = /^Human decision for "([^"]+)"/.exec(trimmed);
    return match?.[1] ? `Decision: ${match[1]}` : "Decision resumed";
  }
  if (triggerKind === "child_wakeup") {
    return "Subagents completed";
  }
  return trimmed.replace(/\s+/g, " ") || "Untitled turn";
}

function formatScrubberHeadline(run: RunRecord): string {
  const fromPrompt = formatScrubberHeadlineFromPrompt(run.prompt, run.triggerKind);
  if (fromPrompt !== "Untitled turn") return fromPrompt;
  const atts = run.attachments ?? [];
  if (atts.length === 1 && atts[0]) {
    return `Attached: ${atts[0].name}`;
  }
  if (atts.length > 1) {
    return `Attached ${atts.length} files`;
  }
  return fromPrompt;
}

function extractRunPreviewText(
  run: RunRecord,
  runEvents: VaelEvent[],
  liveTranscript: RunTranscript | undefined,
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
  if (run.status === "running" || run.status === "starting") return "Working…";
  if (run.errorMessage) return run.errorMessage;
  if (run.status === "cancelled") return "Run cancelled.";
  return "";
}

function WorkspaceMountEventCard({
  event,
  skillPathByNamespacedName,
  onOpenFile,
  onOpenInspectorTool,
}: {
  event: VaelEvent;
  skillPathByNamespacedName?: Map<string, string>;
  onOpenFile?: (ref: ParsedFileReference) => void;
  onOpenInspectorTool?: (tool: InspectorToolId) => void;
}) {
  const isUnmounted = event.type === "task.repo.unmounted";
  const isRetargeted = event.type === "task.repo.retargeted";
  const slug = String(event.payload.mountSlug ?? "");
  const branch = String(event.payload.branchName ?? "");
  const baseRef = String(event.payload.baseRef ?? "");
  const mountMode = event.payload.mountMode === "direct" ? "direct" : "worktree";
  const fallbackReason =
    typeof event.payload.mountModeFallbackReason === "string"
      ? event.payload.mountModeFallbackReason
      : null;
  const previousBaseRef = String(event.payload.previousBaseRef ?? "");
  const strategyUsed = String(event.payload.strategyUsed ?? "");
  const skills = Array.isArray(event.payload.discoveredSkills)
    ? (event.payload.discoveredSkills as string[])
    : [];
  const instructions = Array.isArray(event.payload.discoveredInstructions)
    ? (event.payload.discoveredInstructions as string[])
    : [];
  const fallbackLabel =
    fallbackReason === "local_mount_in_use"
      ? "Auto-switched to worktree (local checkout in use by another task)"
      : fallbackReason === "no_local_checkout"
        ? "Auto-switched to worktree (no local checkout on target machine)"
        : fallbackReason === "custom_base_ref"
          ? "Using worktree for custom base branch"
          : fallbackReason === "node_unsupported"
            ? "Auto-switched to worktree (node does not support local mounts)"
            : null;
  return (
    <div className={ws.mountEventCard} data-kind={isUnmounted ? "unmounted" : "mounted"}>
      <div className={ws.mountEventTop}>
        <span className={ui.row} style={{ gap: 7 }}>
          {isRetargeted ? (
            <ArrowRightLeft size={13} color="var(--brand-gold)" />
          ) : mountMode === "direct" && !isUnmounted ? (
            <FolderOpen size={13} color="var(--status-review)" />
          ) : (
            <FolderGit2
              size={13}
              color={isUnmounted ? "var(--status-closed)" : "var(--status-review)"}
            />
          )}
          <span style={{ fontWeight: 580 }}>
            {isUnmounted ? "Unmounted" : isRetargeted ? "Switched base for" : "Mounted"}{" "}
            {!isUnmounted && onOpenInspectorTool ? (
              <button
                type="button"
                className="mono"
                style={{
                  border: 0,
                  background: "transparent",
                  color: "inherit",
                  padding: 0,
                  fontWeight: 580,
                  cursor: "pointer",
                  textDecoration: "underline",
                  textDecorationColor: "var(--border-strong)",
                  textUnderlineOffset: 2,
                }}
                title={`Browse files in repos/${slug}`}
                onClick={() => onOpenInspectorTool("files")}
              >
                repos/{slug}
              </button>
            ) : (
              <span className="mono">repos/{slug}</span>
            )}
          </span>
          {!isUnmounted && !isRetargeted && mountMode === "direct" && (
            <span className={ui.monoChip} style={{ fontSize: 10.5, padding: "1px 6px" }}>
              local
            </span>
          )}
        </span>
        {branch && (
          <span className={ui.monoChip}>
            <GitBranch size={10} style={{ marginRight: 4, verticalAlign: "middle" }} />
            {branch}
          </span>
        )}
      </div>
      {!isUnmounted && (
        <div className={ws.mountEventMeta}>
          {isRetargeted && previousBaseRef && baseRef ? (
            <span>
              <span className="mono">{previousBaseRef}</span> to{" "}
              <span className="mono">{baseRef}</span>
              {strategyUsed ? ` (${strategyUsed})` : ""}
            </span>
          ) : mountMode === "direct" ? (
            <span>local checkout</span>
          ) : (
            baseRef && <span>from {baseRef}</span>
          )}
          {fallbackLabel && <span>{fallbackLabel}</span>}
          {instructions.map((inst) =>
            onOpenFile ? (
              <button
                key={inst}
                type="button"
                className={ui.monoChip}
                style={{ cursor: "pointer", fontSize: 11, padding: "1px 6px" }}
                title={`Preview ${inst}`}
                onClick={() => onOpenFile({ path: inst })}
              >
                {fileBasename(inst)}
              </button>
            ) : (
              <span key={inst} className="mono">
                {fileBasename(inst)}
              </span>
            ),
          )}
          {skills.map((skillName) => {
            const skillPath = skillPathByNamespacedName?.get(skillName);
            return skillPath && onOpenFile ? (
              <button
                key={skillName}
                type="button"
                className={ui.monoChip}
                style={{ cursor: "pointer", fontSize: 11, padding: "1px 6px" }}
                title={`Preview skill ${skillName}`}
                onClick={() => onOpenFile({ path: skillPath })}
              >
                ${skillName}
              </button>
            ) : (
              <span key={skillName} className="mono">
                ${skillName}
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}

function parseRunErrorMessage(
  rawMessage: string | null,
  status: RunRecord["status"],
  interruptedReason?: string | null,
): { title: string; summary: string; details: string | null; rawText: string } {
  const isCancelled = status === "cancelled";
  const isInterrupted = Boolean(interruptedReason);
  const title = isInterrupted
    ? interruptedReason === "node_disconnected"
      ? "Execution node disconnected"
      : "Interrupted by restart"
    : isCancelled
      ? "Run cancelled"
      : "Run failed";
  const trimmed = (rawMessage ?? "").trim();
  if (!trimmed) {
    const fallback = isInterrupted
      ? "The execution node restarted before this turn finished. Resume to continue with the saved session."
      : isCancelled
        ? "This run was stopped before completion."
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

const REVIEW_VERDICT_META: Record<
  ReviewVerdict,
  { label: string; tone: "review" | "decision" | "failed" }
> = {
  clean: { label: "Clean", tone: "review" },
  issues: { label: "Issues", tone: "decision" },
  blocking: { label: "Blocking", tone: "failed" },
  unknown: { label: "No verdict", tone: "decision" },
};

function shortReviewRef(ref: string): string {
  return /^[0-9a-f]{12,}$/i.test(ref) ? ref.slice(0, 8) : ref;
}

/**
 * A read-only review run, shown as a card under the turn that produced the commits. Findings that
 * still need a decision stay open; clean and handled reviews collapse to their header.
 */
function ReviewTurn({
  run,
  review,
  reviewerLabel,
  routingTooltip,
  durationLabel,
  tokenLabel,
  isStreaming,
  canAct,
  leadBusy,
  onHand,
  onDismiss,
  onOpenFile,
  knownFileRefs,
  mountedSlugs,
  children,
}: {
  run: RunRecord;
  review: ReviewRecord | null;
  reviewerLabel: string;
  routingTooltip: string;
  durationLabel: string | null;
  tokenLabel: string | null;
  isStreaming: boolean;
  canAct: boolean;
  /** The Lead is mid-turn, so its session cannot take the findings yet. */
  leadBusy: boolean;
  onHand: (reviewId: string) => Promise<void>;
  onDismiss: (reviewId: string) => Promise<void>;
  onOpenFile: (ref: ParsedFileReference) => void;
  knownFileRefs: ReadonlySet<string>;
  mountedSlugs: readonly string[];
  /** Activity timeline of the review run. */
  children: React.ReactNode;
}) {
  const [busy, setBusy] = useState<"hand" | "dismiss" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cancelled = run.status === "cancelled";
  const failed = run.status === "failed";
  const verdict = review?.verdict ?? null;
  const verdictMeta = verdict ? REVIEW_VERDICT_META[verdict] : null;
  const mountSlug = review?.mountSlug ?? run.cwdScope.replace(/^repos\//, "");
  const needsDecision = review !== null && reviewNeedsDecision(review);
  const canDecide = canAct && needsDecision;
  const stateKey = verdict ?? (failed ? "failed" : cancelled ? "cancelled" : "running");
  const defaultOpen = isStreaming || failed || needsDecision || (verdict === null && !cancelled);
  const reviewerTag = review
    ? review.crossFamily
      ? `${reviewerLabel} · ${modelFamilyLabel(review.reviewerFamily)}`
      : `${reviewerLabel} · same family as the Lead`
    : reviewerLabel;

  async function act(kind: "hand" | "dismiss") {
    if (!review) return;
    setBusy(kind);
    setError(null);
    try {
      await (kind === "hand" ? onHand(review.id) : onDismiss(review.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  const findings = review?.findings?.trim() ? (
    <MarkdownView
      content={review.findings}
      className={styles.traceMarkdown}
      taskId={run.taskId}
      baseDir={run.cwdScope}
      onOpenFile={onOpenFile}
      knownFileRefs={knownFileRefs}
      mountedSlugs={mountedSlugs}
    />
  ) : null;

  return (
    <details className={styles.reviewCard} data-verdict={stateKey} open={defaultOpen}>
      <summary className={styles.reviewHeader}>
        <div className={ui.row} style={{ gap: 8, minWidth: 0, flexWrap: "wrap" }}>
          <Shield size={13} color="var(--brand-gold)" />
          <strong style={{ color: "var(--text-primary)", fontSize: 12.5 }}>
            Review · {mountSlug}
          </strong>
          {review && (
            <span className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
              {review.commitCount} commit{review.commitCount === 1 ? "" : "s"} ·{" "}
              {shortReviewRef(review.baseRef)}..{shortReviewRef(review.headSha)}
            </span>
          )}
          <span className={styles.routingTag} title={routingTooltip}>
            {reviewerTag}
          </span>
        </div>
        <div className={ui.row} style={{ gap: 8, flexShrink: 0 }}>
          {review?.outcome === "handed" && (
            <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>Handed to Lead</span>
          )}
          {review?.outcome === "dismissed" && (
            <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>Dismissed</span>
          )}
          {tokenLabel && (
            <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
              {tokenLabel}
            </span>
          )}
          {isStreaming ? (
            <LiveElapsedClock startedAt={run.startedAt} createdAt={run.createdAt} active />
          ) : (
            durationLabel && (
              <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                {durationLabel}
              </span>
            )
          )}
          <span
            className={ui.badge}
            data-tone={failed ? "failed" : cancelled ? "closed" : (verdictMeta?.tone ?? "active")}
          >
            {isStreaming
              ? "Reviewing"
              : failed
                ? "Failed"
                : cancelled
                  ? "Cancelled"
                  : (verdictMeta?.label ?? run.status.replace(/_/g, " "))}
          </span>
        </div>
      </summary>

      {verdict === "clean" ? (
        <div className={styles.reviewBody} style={{ color: "var(--text-secondary)" }}>
          {findings ?? "No issues found."}
        </div>
      ) : verdict !== null && findings ? (
        <div className={styles.reviewBody}>{findings}</div>
      ) : (failed || cancelled) && run.errorMessage ? (
        <div
          className={styles.reviewBody}
          style={{ color: failed ? "var(--status-failed)" : "var(--text-secondary)" }}
        >
          {run.errorMessage}
        </div>
      ) : null}

      <details className={styles.reviewActivity} open={isStreaming && !verdict}>
        <summary>Review activity</summary>
        {children}
      </details>

      {(canDecide || error) && (
        <div className={styles.reviewFooter}>
          {canDecide && (
            <>
              <button
                type="button"
                className={`${ui.btn} ${ui.btnPrimary}`}
                style={{ fontSize: 12, padding: "4px 10px" }}
                disabled={busy !== null || leadBusy}
                onClick={() => void act("hand")}
              >
                {busy === "hand" ? "Handing…" : "Hand to Lead"}
              </button>
              <button
                type="button"
                className={`${ui.btn} ${ui.btnGhost}`}
                style={{ fontSize: 12, padding: "4px 10px" }}
                disabled={busy !== null}
                onClick={() => void act("dismiss")}
              >
                Dismiss
              </button>
              {leadBusy && <span>You can hand these over when the Lead finishes its turn.</span>}
            </>
          )}
          {error && <span style={{ color: "var(--status-failed)" }}>{error}</span>}
        </div>
      )}
    </details>
  );
}

/** Compact user turn for a Lead turn that received a card's contents; they live on the card. */
function HandedPrompt({
  icon: Icon,
  linkLabel,
  onShow,
  children,
}: {
  icon: typeof Shield;
  linkLabel: string;
  onShow: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className={styles.handedPrompt}>
      <Icon size={13} color="var(--brand-gold)" />
      <span>{children}</span>
      <button type="button" className={styles.handedLink} onClick={onShow}>
        {linkLabel}
      </button>
    </div>
  );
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
  const [retrying, setRetrying] = useState(false);
  const [copied, setCopied] = useState(false);
  const isInterrupted = Boolean(run.interruptedReason);
  const parsed = useMemo(
    () => parseRunErrorMessage(run.errorMessage, run.status, run.interruptedReason),
    [run.errorMessage, run.status, run.interruptedReason],
  );

  async function handleCopy() {
    try {
      await navigator.clipboard.writeText(parsed.rawText);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard permission errors
    }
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
            {copied ? "Copied" : "Copy"}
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
                <Pencil size={11} /> Edit &amp; Retry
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
                  ? "Resuming..."
                  : "Retrying..."
                : isInterrupted
                  ? "Resume"
                  : "Retry"}
            </button>
          )}
        </div>
      </div>

      <p className={styles.errorCardSummary}>{parsed.summary}</p>

      {parsed.details && (
        <details className={styles.errorDetails}>
          <summary className={styles.errorDetailsSummary}>Technical details</summary>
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
          <span>Edit &amp; retry</span>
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
        <span>{retrying ? "Retrying…" : "Retry"}</span>
      </button>
    </div>
  );
}

function RunTranscriptTimeline({
  run,
  blocks,
  runMountEvents,
  delegatedChildren,
  stoppedActions,
  suppressStoppedNote = false,
  activeSubagentCount = 0,
  hasPendingPermission = false,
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
  hasPendingDecision?: boolean;
  hasDeltaContext?: boolean;
  isStreaming: boolean;
  idlePlaceholder: string;
  taskId?: string;
  baseDir?: string;
  onOpenFile?: (ref: ParsedFileReference) => void;
  onOpenToolOutput?: (payload: {
    toolName: string;
    status: "running" | "completed" | "failed";
    inputText: string | null;
    outputText: string | null;
  }) => void;
  onOpenInspectorTool: (tool: InspectorToolId) => void;
  knownFileRefs?: ReadonlySet<string>;
  mountedSlugs?: readonly string[];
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

const RunTurn = memo(function RunTurn({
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
  editBlockedByActiveRun = false,
  isEditingThisTurn = false,
  canSeekCounsel,
  seekingCounsel,
  onToggleSeekCounsel,
  onRetryRun,
  onEditFromHere,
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
  editBlockedByActiveRun?: boolean;
  isEditingThisTurn?: boolean;
  canSeekCounsel?: boolean;
  seekingCounsel?: boolean;
  onToggleSeekCounsel?: () => void;
  onRetryRun: (runId: string) => Promise<void>;
  onEditFromHere: (run: RunRecord) => void;
  onUndoRewind: (rewindId: string) => Promise<void>;
  onOpenFile: (ref: ParsedFileReference) => void;
  onOpenToolOutput: (payload: {
    toolName: string;
    status: "running" | "completed" | "failed";
    inputText: string | null;
    outputText: string | null;
  }) => void;
  onOpenInspectorTool: (tool: InspectorToolId) => void;
}) {
  const latestIndex = attempts.length - 1;
  const [selectedAttemptIdx, setSelectedAttemptIdx] = useState(latestIndex);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [copiedRunLink, setCopiedRunLink] = useState(false);
  const [copiedAnswer, setCopiedAnswer] = useState(false);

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
    if (!navigator.clipboard) return;
    void navigator.clipboard.writeText(run.prompt).then(() => {
      setCopiedPrompt(true);
      window.setTimeout(() => setCopiedPrompt(false), 1500);
    });
  }, [run.prompt]);

  const handleCopyRunLink = useCallback(() => {
    if (!navigator.clipboard) return;
    const url = `${window.location.origin}/?task=${encodeURIComponent(run.taskId)}&run=${encodeURIComponent(run.id)}`;
    void navigator.clipboard.writeText(url).then(() => {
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
  const isStreaming =
    run.status === "queued" || run.status === "running" || run.status === "starting";
  const hasPendingPermission = (pendingPermissionsByRunId.get(run.id)?.length ?? 0) > 0;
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
        hasPendingDecision,
        hasDeltaContext,
      }),
    [
      run,
      blocks,
      runMountEvents.length,
      activeSubagentCount,
      hasPendingPermission,
      hasPendingDecision,
      hasDeltaContext,
    ],
  );
  const showLiveClock =
    isStreaming ||
    hasPendingPermission ||
    hasPendingDecision ||
    run.status === "waiting_decision" ||
    run.status === "waiting_children";
  const clockPaused =
    hasPendingPermission || hasPendingDecision || run.status === "waiting_decision";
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
    if (!navigator.clipboard || !assistantTextForCopy) return;
    void navigator.clipboard.writeText(assistantTextForCopy).then(() => {
      setCopiedAnswer(true);
      window.setTimeout(() => setCopiedAnswer(false), 1500);
    });
  }, [assistantTextForCopy]);
  const isDelegatedChild = Boolean(run.parentRunId);
  const crossMachineName =
    taskPrimaryNodeId && run.nodeId && run.nodeId !== taskPrimaryNodeId
      ? (nodeNameById.get(run.nodeId) ?? run.nodeId)
      : null;
  const durationLabel = formatRunDuration(run);
  const tokenLabel = formatRunTokens(run.tokenUsage);
  const optionEntries = Object.entries(run.providerOptions ?? {});
  const optionValues = Object.values(run.providerOptions ?? {}).filter(Boolean);
  const primarySpeakerLabel = profileDisplayName ?? modelDisplayName ?? agentDisplayName;
  const runConfigTooltip = [
    profileDisplayName ? `Preset: ${profileDisplayName}` : null,
    agentDisplayName,
    run.model !== "default" ? run.model : null,
    run.readOnly ? "Read-only" : PERMISSION_MODE_META[run.permissionMode].shortLabel,
    run.cwdScope !== "." ? run.cwdScope : null,
    ...optionEntries.map(([k, v]) => `${k}=${v}`),
  ]
    .filter(Boolean)
    .join(" · ");
  const routingTooltip = run.routingReason
    ? `${ROUTING_SOURCE_TAGS[run.routingSource]}: ${run.routingReason}`
    : ROUTING_SOURCE_TAGS[run.routingSource];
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
          hasPendingDecision={hasPendingDecision}
          hasDeltaContext={hasDeltaContext}
          isStreaming={isStreaming}
          idlePlaceholder="Reading the changes"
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
                  Read-only
                </span>
              )}
              {run.cwdScope !== "." && (
                <span className="mono" style={{ fontSize: 11, color: "var(--text-secondary)" }}>
                  {run.cwdScope}
                </span>
              )}
              {crossMachineName && (
                <span className={styles.crossMachineTag}>Ran on {crossMachineName}</span>
              )}
              {run.routingSource !== "legacy" && (
                <span className={styles.routingTag} title={routingTooltip}>
                  {ROUTING_SOURCE_TAGS[run.routingSource]}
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
                  {run.status.replace(/_/g, " ")}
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
            hasPendingDecision={hasPendingDecision}
            hasDeltaContext={hasDeltaContext}
            isStreaming={isStreaming}
            idlePlaceholder="Waking subagent"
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
                  {handoffMeta.mode === "full" ? "Handed off to" : "Context synced to"}{" "}
                  {profileDisplayName
                    ? `${profileDisplayName} · ${modelDisplayName ?? agentDisplayName}`
                    : (modelDisplayName ?? agentDisplayName)}
                </span>
                <span className={styles.handoffMetaPill}>
                  {handoffMeta.includedTurnNumbers.length > 0
                    ? handoffMeta.omittedTurnCount > 0
                      ? `${handoffMeta.includedTurnNumbers.length}/${handoffMeta.includedTurnNumbers.length + handoffMeta.omittedTurnCount} turns`
                      : `${handoffMeta.includedTurnNumbers.length} turn${handoffMeta.includedTurnNumbers.length === 1 ? "" : "s"}`
                    : `${handoffMeta.eventCount} event${handoffMeta.eventCount === 1 ? "" : "s"}`}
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
                        ? "Provider context handoff"
                        : "Incremental delta sync"}
                    </div>
                    <div className={styles.handoffPopupRow}>
                      <span>Included turns</span>
                      <span className="mono">
                        {handoffMeta.includedTurnNumbers.length > 0
                          ? handoffMeta.includedTurnNumbers.map((n) => `#${n}`).join(", ")
                          : "None"}
                      </span>
                    </div>
                    {handoffMeta.omittedTurnCount > 0 && (
                      <div className={styles.handoffPopupRow}>
                        <span>Omitted (on-demand via MCP)</span>
                        <span className="mono">{handoffMeta.omittedTurnCount}</span>
                      </div>
                    )}
                    {handoffMeta.eventCount > 0 && (
                      <div className={styles.handoffPopupRow}>
                        <span>Workspace events</span>
                        <span className="mono">{handoffMeta.eventCount}</span>
                      </div>
                    )}
                    <div className={styles.handoffPopupRow}>
                      <span>Payload size</span>
                      <span className="mono">
                        {handoffMeta.charCount >= 1000
                          ? `${(handoffMeta.charCount / 1000).toFixed(1)}k chars`
                          : `${handoffMeta.charCount} chars`}
                      </span>
                    </div>
                  </Popover.Popup>
                </Popover.Positioner>
              </Popover.Portal>
            </Popover.Root>
          ) : (
            <span className={styles.handoffBadge}>
              <ArrowRightLeft size={11} color="var(--brand-gold)" />
              {hasDeltaContext ? "Context synced to" : "Switched to"}{" "}
              {profileDisplayName
                ? `${profileDisplayName} · ${modelDisplayName ?? agentDisplayName}`
                : (modelDisplayName ?? agentDisplayName)}
            </span>
          )}
        </div>
      )}

      {sessionFallback && (
        <div className={styles.handoffDivider}>
          <span className={styles.handoffBadge} title={sessionFallback.reason ?? undefined}>
            <RefreshCw size={11} color="var(--brand-gold)" />
            {sessionFallback.requested === "fork"
              ? "Could not fork the agent session · started fresh with a context handoff"
              : "Could not resume the agent session · started fresh with a context handoff"}
          </span>
        </div>
      )}

      {rewindRecord && (rewindRecord.codeRestored || rewindRecord.supersededCount > 1) && (
        <div className={styles.rewindDivider}>
          <span className={styles.rewindDividerInner}>
            <History size={11} style={{ flexShrink: 0, opacity: 0.8 }} />
            <span>
              Rewound {rewindRecord.supersededCount} turn
              {rewindRecord.supersededCount === 1 ? "" : "s"}
              {rewindRecord.codeRestored ? ", restored code" : ""}
            </span>
            {canUndoRewind && (
              <button
                type="button"
                className={styles.rewindUndoLink}
                disabled={undoingRewind}
                onClick={() => void onUndoRewind(rewindRecord.id)}
              >
                {undoingRewind ? "Undoing…" : "Undo"}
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
                      <span>Editing</span>
                    </span>
                  )}
                </div>
              )}

              {hasUserPromptBubble && (
                <div
                  className={styles.userTurn}
                  data-editing={isEditingThisTurn ? "true" : undefined}
                >
                  <div className={styles.userTurnContent}>
                    {handedReview ? (
                      <HandedPrompt
                        icon={Shield}
                        linkLabel="Show findings"
                        onShow={() => onShowRun(handedReview.runId)}
                      >
                        Handed the review of <span className="mono">{handedReview.mountSlug}</span>{" "}
                        to the Lead
                      </HandedPrompt>
                    ) : weighedCounsel ? (
                      <HandedPrompt
                        icon={Scale}
                        linkLabel="Show counsel"
                        onShow={() => onShowRun(weighedCounsel.targetRunId)}
                      >
                        Asked the Lead to weigh the counsel on its answer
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
                      <span>Editing</span>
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
                    !isOptimisticRun &&
                    !isEditingThisTurn && (
                      <button
                        type="button"
                        className={styles.userTurnIconBtn}
                        disabled={!canEditFromHere}
                        title={
                          canEditFromHere ? "Edit from here" : "Stop the current run before editing"
                        }
                        aria-label={
                          canEditFromHere ? "Edit from here" : "Stop the current run before editing"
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
                      title={copiedRunLink ? "Link copied" : "Copy turn link"}
                      aria-label="Copy turn link"
                      onClick={handleCopyRunLink}
                    >
                      {copiedRunLink ? <Check size={13} /> : <Link2 size={13} />}
                    </button>
                  )}
                  <button
                    type="button"
                    className={styles.userTurnIconBtn}
                    data-copied={copiedPrompt ? "true" : undefined}
                    title={copiedPrompt ? "Copied" : "Copy message"}
                    aria-label="Copy message"
                    onClick={handleCopyPrompt}
                  >
                    {copiedPrompt ? <Check size={13} /> : <Copy size={13} />}
                  </button>
                </div>

                <div className={styles.userTurnMeta}>
                  {run.steeredFromRunId && (
                    <span className={styles.userTurnSteeredMeta}>
                      <CornerDownRight size={11} />
                      <span>Steered</span>
                    </span>
                  )}
                  {run.cwdScope !== "." && <span className="mono">{run.cwdScope}</span>}
                  {rewindRecord &&
                    !rewindRecord.codeRestored &&
                    rewindRecord.supersededCount <= 1 && (
                      <span className={styles.userTurnEditedMeta}>
                        <span>Edited</span>
                        {canUndoRewind && (
                          <button
                            type="button"
                            className={styles.rewindUndoLink}
                            disabled={undoingRewind}
                            onClick={() => void onUndoRewind(rewindRecord.id)}
                          >
                            {undoingRewind ? "Undoing…" : "Undo"}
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
        <div className={styles.agentTurnHeader}>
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
              <span className={styles.crossMachineTag}>Ran on {crossMachineName}</span>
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
                    ? "interrupted"
                    : run.status === "waiting_children" && run.waitingForRunIds.length > 0
                      ? `Waiting on ${run.waitingForRunIds.length} subagent${run.waitingForRunIds.length > 1 ? "s" : ""}`
                      : run.status.replace(/_/g, " ")}
                </span>
              )}
          </div>
          <div className={ui.row} style={{ gap: 8 }}>
            {attempts.length > 1 && (
              <span className={styles.attemptPager} title="Switch between retry attempts">
                <button
                  type="button"
                  className={styles.attemptPagerBtn}
                  disabled={safeIdx === 0}
                  aria-label="Previous attempt"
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
                  aria-label="Next attempt"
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
              {new Date(run.createdAt).toLocaleTimeString([], {
                hour: "2-digit",
                minute: "2-digit",
              })}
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
          hasPendingDecision={hasPendingDecision}
          hasDeltaContext={hasDeltaContext}
          isStreaming={isStreaming}
          idlePlaceholder="Waking session"
          taskId={run.taskId}
          baseDir={run.cwdScope}
          onOpenFile={handleOpenRunFile}
          onOpenToolOutput={onOpenToolOutput}
          onOpenInspectorTool={onOpenInspectorTool}
          knownFileRefs={knownFileRefs}
          mountedSlugs={mountedSlugs}
          skillPathByNamespacedName={skillPathByNamespacedName}
        />

        {isEditingThisTurn && (run.status === "cancelled" || run.status === "failed") ? (
          <div className={styles.editingTurnPlaceholder}>
            <Pencil size={12} />
            <span>Rewriting in composer below…</span>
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

        {!isStreaming && (canSeekCounsel || assistantTextForCopy.length > 0) && (
          <div className={styles.agentTurnFooter}>
            <div
              className={styles.agentTurnActions}
              data-visible={copiedAnswer || canSeekCounsel || seekingCounsel ? "true" : undefined}
            >
              {canSeekCounsel && onToggleSeekCounsel && (
                <button
                  type="button"
                  className={styles.userTurnIconBtn}
                  data-active={seekingCounsel ? "true" : undefined}
                  title="Seek counsel from other models"
                  aria-label="Seek counsel"
                  aria-expanded={Boolean(seekingCounsel)}
                  onClick={onToggleSeekCounsel}
                >
                  <Scale size={13} />
                </button>
              )}
              {assistantTextForCopy.length > 0 && (
                <button
                  type="button"
                  className={styles.userTurnIconBtn}
                  data-copied={copiedAnswer ? "true" : undefined}
                  title={copiedAnswer ? "Copied" : "Copy response"}
                  aria-label="Copy response"
                  onClick={handleCopyAnswer}
                >
                  {copiedAnswer ? <Check size={13} /> : <Copy size={13} />}
                </button>
              )}
            </div>
          </div>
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

export function TaskDetailView({
  task,
  sidebarCollapsed,
  hasSidebarAlert = false,
  sidebarAlertTone = null,
  onToggleSidebar,
  inspectorOpen,
  onToggleInspector,
  terminalOpen,
  onToggleTerminal,
  onOpenInspectorTool,
  onOpenPreview,
  onTaskClosed,
  mountOpen,
  setMountOpen,
}: {
  task: TaskDetail;
  sidebarCollapsed: boolean;
  hasSidebarAlert?: boolean;
  sidebarAlertTone?: TaskAttentionTone | null;
  onToggleSidebar: () => void;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  terminalOpen: boolean;
  onToggleTerminal: () => void;
  onOpenInspectorTool: (tool: InspectorToolId) => void;
  onOpenPreview: (payload: InspectorPreviewPayload, options?: { pinned?: boolean }) => void;
  onTaskClosed?: () => void;
  mountOpen: boolean;
  setMountOpen: (open: boolean) => void;
}) {
  const { isCompact, isNarrow } = useViewport();
  const repos = useVaelStore((s) => s.repos);
  const tasks = useVaelStore((s) => s.tasks);
  const selectedTaskId = useVaelStore((s) => s.selectedTaskId);
  const liveTranscripts = useVaelStore((s) => s.liveTranscripts);
  const targetRunId = useVaelStore((s) => s.targetRunId);
  const targetRunNonce = useVaelStore((s) => s.targetRunNonce);
  const clearTargetRunId = useVaelStore((s) => s.clearTargetRunId);
  const settings = useVaelStore((s) => s.settings);
  const nodes = useVaelStore((s) => s.nodes);
  const refreshNodes = useVaelStore((s) => s.refreshNodes);
  const openSettings = useVaelStore((s) => s.openSettings);
  const agents = useVaelStore((s) => s.agents);
  const profiles = useVaelStore((s) => s.profiles);
  const events = useVaelStore((s) => s.events);
  const refreshTasks = useVaelStore((s) => s.refreshTasks);
  const upsertTaskDetail = useVaelStore((s) => s.upsertTaskDetail);
  const addOptimisticRun = useVaelStore((s) => s.addOptimisticRun);
  const confirmOptimisticRun = useVaelStore((s) => s.confirmOptimisticRun);
  const removeOptimisticRun = useVaelStore((s) => s.removeOptimisticRun);
  const applyTaskSnapshot = useVaelStore((s) => s.applyTaskSnapshot);
  const updateRunPermissionMode = useVaelStore((s) => s.updateRunPermissionMode);
  const timelineFocusTarget = useVaelStore((s) => s.timelineFocusTarget);
  const clearTimelineFocusTarget = useVaelStore((s) => s.clearTimelineFocusTarget);
  const openNewTaskDraft = useVaelStore((s) => s.openNewTaskDraft);
  const loadOlderRuns = useVaelStore((s) => s.loadOlderRuns);
  const hydrateTask = useVaelStore((s) => s.hydrateTask);
  const loadingOlderRuns = useVaelStore((s) => Boolean(s.loadingOlderRuns[task.id]));
  const detailLoaded = useVaelStore((s) => Boolean(s.loadedTaskDetails[task.id]));
  const detailError = useVaelStore((s) => s.taskDetailErrors[task.id] ?? null);
  const repoEdges = useVaelStore((s) => s.repoEdges);
  const globalSkills = useVaelStore((s) => s.globalSkills);
  const inspectorTabs = useVaelStore((s) => s.inspectorTabs);
  const activeInspectorTabId = useVaelStore((s) => s.activeInspectorTabId);
  const activeInspectorTool = useMemo(
    () =>
      inspectorOpen
        ? (inspectorTabs.find((t) => t.id === activeInspectorTabId)?.tool ?? null)
        : null,
    [inspectorOpen, inspectorTabs, activeInspectorTabId],
  );
  const runningTerminalCount = useVaelStore(
    (s) => (s.terminalsByTask[task.id] ?? []).filter((t) => t.status === "running").length,
  );

  const promptCatalog = useMemo<PromptReferenceCatalog>(() => {
    const slashCommands = agents.flatMap((a) => a.commands ?? []);
    return {
      mountedRepos: task.mounts,
      repos,
      tasks,
      profiles,
      globalSkills,
      slashCommands,
    };
  }, [task.mounts, repos, tasks, profiles, globalSkills, agents]);

  const [copiedTaskLink, setCopiedTaskLink] = useState(false);
  const [hostPopoverOpen, setHostPopoverOpen] = useState(false);
  const [reconnectingHost, setReconnectingHost] = useState(false);
  const [hostActionError, setHostActionError] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState(false);

  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const nodeNameById = useMemo(() => new Map(nodes.map((n) => [n.id, n.name])), [nodes]);
  const primaryNodeId = useMemo(() => getTaskPrimaryNodeId(task), [task]);
  const primaryNode = primaryNodeId ? (nodeById.get(primaryNodeId) ?? null) : null;
  const taskMachineMissing = Boolean(primaryNodeId && nodes.length > 0 && !primaryNode);
  const terminalSupported = nodeHasCapability(primaryNode, "terminal.pty.v1");
  const showHeaderHost =
    nodes.length >= 2 ||
    taskMachineMissing ||
    Boolean(primaryNode && primaryNode.status !== "online");

  async function handleReconnectPrimaryHost() {
    if (!primaryNode || reconnectingHost) return;
    setReconnectingHost(true);
    setHostActionError(null);
    try {
      await vaelApi.reconnectNode(primaryNode.id);
      await refreshNodes();
    } catch (err) {
      setHostActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setReconnectingHost(false);
    }
  }
  const [titleDraft, setTitleDraft] = useState(task.title);
  const [regeneratingTitle, setRegeneratingTitle] = useState(false);
  const titleDirtyRef = useRef(false);
  const regeneratingTitleRef = useRef(false);
  const [repoRef, setRepoRef] = useState("");
  const [mountMode, setMountMode] = useState<MountMode>(settings.defaultMountMode);
  const [mountBaseRef, setMountBaseRef] = useState("");
  const [mountFetchRemote, setMountFetchRemote] = useState(settings.fetchRemoteOnMount);
  const [mountDialogPickerOpen, setMountDialogPickerOpen] = useState(false);
  const [mountDialogError, setMountDialogError] = useState<string | null>(null);
  const [mountBusy, setMountBusy] = useState(false);
  const [mountingSlug, setMountingSlug] = useState<string | null>(null);
  const [unmountingSlug, setUnmountingSlug] = useState<string | null>(null);
  const [quickMountOpen, setQuickMountOpen] = useState(false);
  const [quickMountSearch, setQuickMountSearch] = useState("");
  const [quickMountBranchRepo, setQuickMountBranchRepo] = useState<{
    id: string;
    slug: string;
  } | null>(null);
  const [quickMountFetchRemote, setQuickMountFetchRemote] = useState(settings.fetchRemoteOnMount);
  const [mobileWorkspaceOpen, setMobileWorkspaceOpen] = useState(false);
  const [mobileWorkspaceMode, setMobileWorkspaceMode] = useState<
    "overview" | "mount" | { mountSlug: string }
  >("overview");
  const [mobileWorkspaceRetargeting, setMobileWorkspaceRetargeting] = useState(false);
  const [preferredCwdScope, setPreferredCwdScope] = useState<string | null>(null);
  const [closing, setClosing] = useState(false);
  const [reopening, setReopening] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [reopenNotice, setReopenNotice] = useState<string | null>(null);
  const [closeWarning, setCloseWarning] = useState<{ message: string; dirty: boolean } | null>(
    null,
  );
  const [menuOpen, setMenuOpen] = useState(false);
  const [killConfirmOpen, setKillConfirmOpen] = useState(false);
  const [turnsHistoryOpen, setTurnsHistoryOpen] = useState(false);
  const [highlightedRunId, setHighlightedRunId] = useState<string | null>(null);
  const [visibleRunIds, setVisibleRunIds] = useState<ReadonlySet<string>>(() => new Set());
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [hasUnreadBelow, setHasUnreadBelow] = useState(false);
  const [pinnedJumpChunkId, setPinnedJumpChunkId] = useState<string | null>(null);
  const [editingTurn, setEditingTurn] = useState<{
    run: RunRecord;
    preview: RunRewindPreview | null;
    loadingPreview: boolean;
  } | null>(null);
  const [prefillPrompt, setPrefillPrompt] = useState<string | null>(null);
  const [prefillAttachments, setPrefillAttachments] = useState<AttachmentRecord[] | null>(null);
  const [pendingRewindConfirm, setPendingRewindConfirm] = useState<{
    targetRun: RunRecord;
    preview: RunRewindPreview;
    payload: ChatComposerSubmitPayload;
    restoreCode: boolean;
  } | null>(null);
  const [pendingUndoConfirm, setPendingUndoConfirm] = useState<{
    rewindId: string;
    preview: UndoRewindPreview;
  } | null>(null);
  const [rewindBusy, setRewindBusy] = useState(false);
  const [rewindError, setRewindError] = useState<string | null>(null);
  const [undoingRewindId, setUndoingRewindId] = useState<string | null>(null);

  const timelineViewportRef = useRef<HTMLDivElement | null>(null);
  const timelineScrollRef = useRef<HTMLDivElement | null>(null);
  const rewindPreviewRequestRef = useRef<{
    runId: string;
    promise: Promise<RunRewindPreview>;
  } | null>(null);
  const timelineInnerRef = useRef<HTMLDivElement | null>(null);
  const prevTimelineCountRef = useRef<number>(0);
  const prevFirstItemKeyRef = useRef<string | null>(null);
  const prevLastItemKeyRef = useRef<string | null>(null);
  const lastScrollHeightRef = useRef<number>(0);
  const suppressUnreadOnPrependRef = useRef<boolean>(false);
  const scrollModeRef = useRef<"following_bottom" | "user_reading" | "pending_target_run">(
    (() => {
      const st = useVaelStore.getState();
      const hasDeepLink = Boolean(
        (st.targetRunId && st.selectedTaskId === task.id) ||
          (st.timelineFocusTarget && st.timelineFocusTarget.taskId === task.id),
      );
      return hasDeepLink ? "pending_target_run" : "following_bottom";
    })(),
  );
  const prevScrollTopRef = useRef(0);
  const isProgrammaticScrollRef = useRef(false);
  const programmaticScrollTimerRef = useRef<number | null>(null);
  const lastUserDownwardGestureAtRef = useRef(0);
  const followRafRef = useRef<number | null>(null);
  const visibleSyncRafRef = useRef<number | null>(null);
  const scrollToBottomRef = useRef<() => void>(() => {});
  const detailsToggleSuppressedUntilRef = useRef(0);
  const activeRunRef = useRef<boolean>(false);
  const pendingJumpRunIdRef = useRef<string | null>(null);
  const pendingDomJumpRef = useRef<{ itemKey: string; highlightId: string } | null>(null);
  const pinnedJumpClearTimerRef = useRef<number | null>(null);
  const prevLastRunIdRef = useRef<string | null>(null);
  const prevDecisionCountRef = useRef<number>(0);
  const highlightTimerRef = useRef<number | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const titleInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
      if (programmaticScrollTimerRef.current !== null) {
        window.clearTimeout(programmaticScrollTimerRef.current);
      }
      if (pinnedJumpClearTimerRef.current !== null) {
        window.clearTimeout(pinnedJumpClearTimerRef.current);
      }
      if (followRafRef.current !== null) {
        window.cancelAnimationFrame(followRafRef.current);
      }
      if (visibleSyncRafRef.current !== null) {
        window.cancelAnimationFrame(visibleSyncRafRef.current);
      }
    };
  }, []);

  const triggerRunHighlight = useCallback((runId: string) => {
    setHighlightedRunId(null);
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
    }
    window.requestAnimationFrame(() => {
      setHighlightedRunId(runId);
      highlightTimerRef.current = window.setTimeout(() => {
        setHighlightedRunId((curr) => (curr === runId ? null : curr));
        highlightTimerRef.current = null;
      }, 980);
    });
  }, []);

  const lastTitleTaskIdRef = useRef(task.id);
  useEffect(() => {
    if (lastTitleTaskIdRef.current !== task.id) {
      lastTitleTaskIdRef.current = task.id;
      titleDirtyRef.current = false;
      setEditingTitle(false);
      setTitleDraft(task.title);
      return;
    }
    if (!editingTitle || !titleDirtyRef.current) {
      titleDirtyRef.current = false;
      setTitleDraft(task.title);
    }
  }, [task.id, task.title, editingTitle]);

  useEffect(() => {
    if (editingTitle) {
      titleInputRef.current?.focus();
    }
  }, [editingTitle]);

  const activeMounts = task.mounts.filter((m) => m.status === "mounted");
  const activeMountSlugs = useMemo(() => activeMounts.map((m) => m.mountSlug), [activeMounts]);
  const [diffKnownPaths, setDiffKnownPaths] = useState<string[]>([]);

  useEffect(() => {
    if (activeMounts.length === 0 || task.updatedAt < 0) {
      setDiffKnownPaths([]);
      return;
    }
    let active = true;
    void vaelApi
      .getTaskDiff(task.id)
      .then((res) => {
        if (!active) return;
        const paths: string[] = [];
        for (const repo of res.diffs) {
          for (const f of repo.files) {
            paths.push(f.path, `repos/${repo.mountSlug}/${f.path}`);
          }
        }
        setDiffKnownPaths(paths);
      })
      .catch(() => {
        if (active) setDiffKnownPaths([]);
      });
    return () => {
      active = false;
    };
  }, [task.id, task.updatedAt, activeMounts.length]);

  const skillPathByNamespacedName = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of task.mounts) {
      for (const sk of m.discoveredSkills) {
        map.set(sk.namespacedName, sk.skillFilePath);
      }
    }
    return map;
  }, [task.mounts]);

  const knownFileRefs = useMemo(() => {
    const set = new Set<string>(diffKnownPaths);
    for (const m of task.mounts) {
      for (const inst of m.discoveredInstructions) {
        set.add(inst);
      }
      for (const sk of m.discoveredSkills) {
        set.add(sk.skillFilePath);
      }
    }
    for (const art of task.artifacts) {
      if (art.pathOrUrl && !/^https?:\/\//i.test(art.pathOrUrl)) {
        set.add(art.pathOrUrl);
      }
    }
    return set;
  }, [diffKnownPaths, task.mounts, task.artifacts]);

  const handleOpenFilePreview = useCallback(
    (ref: ParsedFileReference) => {
      const label = fileBasename(ref.path) || ref.path;
      onOpenPreview({
        kind: "file",
        taskId: task.id,
        filePath: ref.path,
        label,
        startLine: ref.startLine,
        endLine: ref.endLine,
      });
    },
    [onOpenPreview, task.id],
  );

  const handleOpenToolOutputPreview = useCallback(
    (payload: {
      toolName: string;
      status: "running" | "completed" | "failed";
      inputText: string | null;
      outputText: string | null;
    }) => {
      onOpenPreview({
        kind: "tool_output",
        taskId: task.id,
        ...payload,
      });
    },
    [onOpenPreview, task.id],
  );
  const relatedSuggestions = useMemo(() => {
    const suggestions = computeRelatedRepoSuggestions(activeMountSlugs, repos, repoEdges, 3);
    if (nodes.length < 2 || !primaryNodeId) return suggestions;
    return suggestions.filter(
      (sug) =>
        classifyRepoForMachine(sug.repo, primaryNodeId, nodes).availability !== "other_local_only",
    );
  }, [activeMountSlugs, repos, repoEdges, nodes, primaryNodeId]);
  const normalizedQuickMountSearch = quickMountSearch.trim().toLowerCase();
  const filteredQuickMountRepos = useMemo(
    () =>
      repos.filter(
        (r) =>
          !normalizedQuickMountSearch ||
          r.slug.toLowerCase().includes(normalizedQuickMountSearch) ||
          r.name.toLowerCase().includes(normalizedQuickMountSearch) ||
          r.summary.toLowerCase().includes(normalizedQuickMountSearch),
      ),
    [repos, normalizedQuickMountSearch],
  );
  const groupedQuickMountRepos = useMemo(
    () => groupReposForMachine(filteredQuickMountRepos, primaryNodeId, nodes),
    [filteredQuickMountRepos, primaryNodeId, nodes],
  );
  const matchedDialogRepo = useMemo(
    () => repos.find((r) => r.slug === repoRef.trim() || r.id === repoRef.trim()) ?? null,
    [repos, repoRef],
  );
  const matchedDialogClassification = useMemo(
    () =>
      matchedDialogRepo ? classifyRepoForMachine(matchedDialogRepo, primaryNodeId, nodes) : null,
    [matchedDialogRepo, primaryNodeId, nodes],
  );
  const dialogRepoRefsEntry = useRepoRefs(matchedDialogRepo?.id, {
    nodeId: primaryNodeId ?? undefined,
    excludeTaskId: task.id,
    enabled: Boolean(mountOpen && matchedDialogRepo && mountMode === "worktree"),
  });
  const dialogDefaultBase = useMemo(
    () =>
      matchedDialogRepo
        ? resolveEffectiveDefaultBaseRef({
            data: dialogRepoRefsEntry.data,
            defaultBranch: matchedDialogRepo.defaultBranch,
            baseStrategy: settings.defaultBaseStrategy,
            hasLocalCheckout: matchedDialogClassification?.availability === "local",
          })
        : null,
    [
      matchedDialogRepo,
      dialogRepoRefsEntry.data,
      settings.defaultBaseStrategy,
      matchedDialogClassification?.availability,
    ],
  );
  const isDialogRemoteUrl = /^(https?:\/\/|git@|ssh:\/\/|git:\/\/|file:\/\/)/i.test(repoRef.trim());
  const dialogDirectSupported = nodeHasCapability(primaryNode, "mounts.direct.v1");
  const canUseDirectInDialog = Boolean(
    dialogDirectSupported &&
      !isDialogRemoteUrl &&
      (!matchedDialogClassification || matchedDialogClassification.availability === "local"),
  );
  const isDialogRepoOtherLocalOnly = Boolean(
    nodes.length >= 2 &&
      primaryNode &&
      matchedDialogClassification?.availability === "other_local_only",
  );
  useEffect(() => {
    if (!canUseDirectInDialog && mountMode === "direct") {
      setMountMode("worktree");
    }
  }, [canUseDirectInDialog, mountMode]);
  const mountEvents = useMemo(
    () =>
      events.filter(
        (ev) =>
          ev.taskId === task.id &&
          (ev.type === "task.repo.mounted" ||
            ev.type === "task.repo.retargeted" ||
            ev.type === "task.repo.unmounted"),
      ),
    [events, task.id],
  );
  const isClosed = task.status === "completed" || task.status === "killed";
  // Reviews and counsel run beside the conversation and never block the composer.
  const activeRun =
    task.runs.find(
      (r) =>
        (r.status === "queued" || r.status === "running" || r.status === "starting") &&
        !isSideRunTrigger(r.triggerKind),
    ) ?? null;
  // Mirrors the daemon's single-active rule for the Lead lane: findings wait until its turn ends.
  const leadBusy = task.runs.some(
    (r) =>
      !r.parentRunId &&
      !isSideRunTrigger(r.triggerKind) &&
      (r.status === "queued" || r.status === "starting" || r.status === "running"),
  );
  const { reviewsByRunId, reviewsByHandedRunId } = useMemo(() => {
    const byRun = new Map<string, ReviewRecord>();
    const byHandedRun = new Map<string, ReviewRecord>();
    for (const r of task.reviews ?? []) {
      byRun.set(r.runId, r);
      if (r.handedRunId) byHandedRun.set(r.handedRunId, r);
    }
    return { reviewsByRunId: byRun, reviewsByHandedRunId: byHandedRun };
  }, [task.reviews]);
  const handleHandReview = useCallback(
    async (reviewId: string) => {
      await vaelApi.handReviewToLead(reviewId);
      await refreshTasks();
    },
    [refreshTasks],
  );
  const handleDismissReview = useCallback(
    async (reviewId: string) => {
      await vaelApi.dismissReview(reviewId);
      await refreshTasks();
    },
    [refreshTasks],
  );
  const [seekingOnRunId, setSeekingOnRunId] = useState<string | null>(null);
  const counselableRunId = settings.counselEnabled ? counselTargetRunId(task) : null;
  const { counselsByTargetRunId, counselByWeighedRunId } = useMemo(() => {
    const byTarget = new Map<string, CounselRecord[]>();
    const byWeighed = new Map<string, CounselRecord>();
    for (const c of task.counsels ?? []) {
      byTarget.set(c.targetRunId, [...(byTarget.get(c.targetRunId) ?? []), c]);
      if (c.weighedRunId) byWeighed.set(c.weighedRunId, c);
    }
    return { counselsByTargetRunId: byTarget, counselByWeighedRunId: byWeighed };
  }, [task.counsels]);
  const handleCounselRequested = useCallback(async () => {
    await refreshTasks();
    setSeekingOnRunId(null);
    // The card replaces the form that held focus.
    requestAnimationFrame(() => {
      const cards =
        timelineScrollRef.current?.querySelectorAll<HTMLElement>("[data-counsel-target]");
      cards?.item(cards.length - 1)?.focus({ preventScroll: true });
    });
  }, [refreshTasks]);
  const handleWeighCounsel = useCallback(
    async (counselId: string) => {
      await vaelApi.weighCounsel(counselId);
      await refreshTasks();
    },
    [refreshTasks],
  );
  const handleDismissCounsel = useCallback(
    async (counselId: string) => {
      await vaelApi.dismissCounsel(counselId);
      await refreshTasks();
    },
    [refreshTasks],
  );
  const handleAskAdviserAgain = useCallback(
    async (runId: string) => {
      await vaelApi.retryRun(runId);
      await refreshTasks();
    },
    [refreshTasks],
  );
  const handleStopAdvisers = useCallback(
    async (runIds: string[]) => {
      await Promise.all(runIds.map((id) => vaelApi.cancelRun(id)));
      await refreshTasks();
    },
    [refreshTasks],
  );
  // The composer continues the top-level lead conversation, so delegated child runs and side runs
  // (reviews/counsel) must never hijack the composer's lead provider or model.
  const lastRun =
    task.runs.findLast((r) => !r.parentRunId && !isSideRunTrigger(r.triggerKind)) ?? null;
  const lastCompletedLeadRun =
    task.runs.findLast(
      (r) => !r.parentRunId && !isSideRunTrigger(r.triggerKind) && r.status === "completed",
    ) ?? null;
  const primaryPendingDecisionId = task.decisions.find((d) => d.status === "pending")?.id ?? null;

  const agentById = useMemo(() => {
    const map = new Map<string, AgentCatalogEntry>();
    for (const a of agents) {
      map.set(a.id, a);
    }
    return map;
  }, [agents]);

  const agentNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const a of agents) {
      map.set(a.id, a.name);
    }
    return map;
  }, [agents]);

  const profileNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of profiles) {
      map.set(p.id, p.name);
    }
    return map;
  }, [profiles]);

  const eventsByRun = useMemo(() => {
    const map = new Map<string, VaelEvent[]>();
    for (const ev of events) {
      if (ev.taskId !== task.id || !ev.runId) continue;
      const list = map.get(ev.runId) ?? [];
      list.push(ev);
      map.set(ev.runId, list);
    }
    return map;
  }, [events, task.id]);

  const decisionsByRun = useMemo(() => {
    const map = new Map<string, DecisionRecord[]>();
    for (const d of task.decisions) {
      const list = map.get(d.runId) ?? [];
      list.push(d);
      map.set(d.runId, list);
    }
    return map;
  }, [task.decisions]);

  const taskPermissions = task.pendingPermissions;
  const pendingPermissionsByRunId = useMemo(() => {
    const map = new Map<string, PendingPermissionRequest[]>();
    for (const perm of taskPermissions) {
      const list = map.get(perm.runId);
      if (list) list.push(perm);
      else map.set(perm.runId, [perm]);
    }
    return map;
  }, [taskPermissions]);

  const loadedRunsById = useMemo(() => {
    const map = new Map<string, RunRecord>();
    for (const r of task.runs) map.set(r.id, r);
    return map;
  }, [task.runs]);

  const hasMoreRuns = Boolean(task.hasMoreRuns);
  const remainingOlderCount = Math.max(0, (task.totalRuns ?? task.runs.length) - task.runs.length);

  const { scrubberItems, earlierTopLevelCount } = useMemo<{
    scrubberItems: TimelineScrubberItem[];
    earlierTopLevelCount: number;
  }>(() => {
    const supersededIds = new Set<string>();
    for (const item of task.runIndex ?? []) {
      if (item.retriedFromRunId) supersededIds.add(item.retriedFromRunId);
    }
    for (const r of task.runs) {
      if (r.retriedFromRunId) supersededIds.add(r.retriedFromRunId);
    }

    const topLevelRuns = task.runs.filter((r) => !r.parentRunId && !supersededIds.has(r.id));

    let earlierCount = 0;
    if (task.runIndex && task.runIndex.length > 0) {
      let unloadedTopLevel = 0;
      for (const entry of task.runIndex) {
        if (!entry.parentRunId && !supersededIds.has(entry.id) && !loadedRunsById.has(entry.id)) {
          unloadedTopLevel += 1;
        }
      }
      earlierCount = unloadedTopLevel;
    } else if (hasMoreRuns) {
      earlierCount = remainingOlderCount;
    }

    // Review findings that wait for "Hand to Lead" or "Dismiss" mark the turn whose commits they
    // cover, so they stay findable after the conversation moves on.
    const turnsWithPendingReview = new Set<string>();
    for (const review of task.reviews ?? []) {
      if (!reviewNeedsDecision(review)) continue;
      const parentRunId = loadedRunsById.get(review.runId)?.parentRunId;
      if (parentRunId) turnsWithPendingReview.add(parentRunId);
    }
    const turnsWithPendingCounsel = new Set(
      (task.counsels ?? [])
        .filter((c) => counselNeedsDecision(c, loadedRunsById))
        .map((c) => c.targetRunId),
    );

    const editingRunId = editingTurn?.run.id ?? null;
    const items: TimelineScrubberItem[] = topLevelRuns.map((run, idx) => {
      const runDecisions = decisionsByRun.get(run.id) ?? EMPTY_DECISIONS;
      const hasDecision = runDecisions.length > 0 || run.status === "waiting_decision";
      const hasPendingReview = turnsWithPendingReview.has(run.id);
      const hasPendingCounsel = turnsWithPendingCounsel.has(run.id);
      const isEditingThis = editingRunId !== null && run.id === editingRunId;
      const isInterrupted = Boolean(run.interruptedReason && run.interruptedReason !== "steered");
      const isUserStopped = isUserStoppedRun(run);
      const isFailed =
        (run.status === "failed" && !isInterrupted) ||
        (run.status === "cancelled" &&
          !isInterrupted &&
          !isUserStopped &&
          run.interruptedReason !== "steered");
      const isActive =
        run.status === "queued" || run.status === "running" || run.status === "starting";
      const agentName = agentNameById.get(run.agentId) ?? run.agentId;
      const profileName = run.profileId
        ? (profileNameById.get(run.profileId) ?? run.profileId)
        : null;
      const metaLabel = profileName
        ? `${profileName} · ${agentName}`
        : run.model !== "default"
          ? `${agentName} · ${run.model}`
          : agentName;

      return {
        id: run.id,
        index: earlierCount + idx + 1,
        headline: formatScrubberHeadline(run),
        preview: extractRunPreviewText(
          run,
          eventsByRun.get(run.id) ?? EMPTY_EVENTS,
          liveTranscripts[run.id],
        ),
        metaLabel,
        tone: isEditingThis
          ? "decision"
          : isFailed
            ? "failed"
            : isInterrupted || hasDecision || hasPendingReview || hasPendingCounsel
              ? "decision"
              : isActive
                ? "active"
                : "default",
        badgeLabel: isEditingThis
          ? "Editing"
          : isFailed
            ? "Failed"
            : isInterrupted
              ? "Interrupted"
              : isUserStopped
                ? "Stopped"
                : hasDecision
                  ? "Decision"
                  : hasPendingReview
                    ? "Review"
                    : hasPendingCounsel
                      ? "Counsel"
                      : isActive
                        ? "Working"
                        : undefined,
      };
    });

    return { scrubberItems: items, earlierTopLevelCount: earlierCount };
  }, [
    task.runIndex,
    loadedRunsById,
    task.runs,
    hasMoreRuns,
    remainingOlderCount,
    decisionsByRun,
    task.reviews,
    task.counsels,
    agentNameById,
    profileNameById,
    eventsByRun,
    liveTranscripts,
    editingTurn,
  ]);

  const handleRetryRun = useCallback(
    async (runId: string) => {
      scrollModeRef.current = "following_bottom";
      setShowScrollToBottom(false);
      setHasUnreadBelow(false);
      await vaelApi.retryRun(runId);
      await refreshTasks();
    },
    [refreshTasks],
  );

  function startEditingTitle() {
    titleDirtyRef.current = false;
    setTitleDraft(task.title);
    setEditingTitle(true);
  }

  async function commitTitle() {
    if (regeneratingTitleRef.current) return;
    const wasDirty = titleDirtyRef.current;
    const trimmed = titleDraft.trim();
    titleDirtyRef.current = false;
    setEditingTitle(false);
    if (!wasDirty || !trimmed || trimmed === task.title) {
      setTitleDraft(task.title);
      return;
    }
    await vaelApi.updateTask(task.id, { title: trimmed });
    await refreshTasks();
  }

  async function handleRegenerateTitle() {
    if (regeneratingTitleRef.current) return;
    regeneratingTitleRef.current = true;
    setRegeneratingTitle(true);
    try {
      const res = await vaelApi.regenerateTaskTitle(task.id);
      upsertTaskDetail(res.task);
      titleDirtyRef.current = false;
      setTitleDraft(res.task.title);
      setEditingTitle(false);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      toast.error("Failed to regenerate task title", message);
    } finally {
      regeneratingTitleRef.current = false;
      setRegeneratingTitle(false);
    }
  }

  const rewindByReplacementRunId = useMemo(() => {
    const map = new Map<string, TaskRewindRecord>();
    for (const rw of task.rewinds ?? []) {
      if (rw.replacementRunId && rw.undoneAt === null) {
        map.set(rw.replacementRunId, rw);
      }
    }
    return map;
  }, [task.rewinds]);

  const latestTopLevelRunId = useMemo(() => {
    const index = task.runIndex ?? [];
    if (index.length > 0) {
      return index.findLast((entry) => !entry.parentRunId)?.id ?? null;
    }
    return task.runs.findLast((r) => !r.parentRunId)?.id ?? null;
  }, [task.runIndex, task.runs]);

  const latestActiveRewindId = useMemo(() => {
    let latest: TaskRewindRecord | null = null;
    for (const rw of task.rewinds ?? []) {
      if (rw.undoneAt !== null) continue;
      if (
        !latest ||
        rw.createdAt > latest.createdAt ||
        (rw.createdAt === latest.createdAt && rw.id > latest.id)
      ) {
        latest = rw;
      }
    }
    return latest?.id ?? null;
  }, [task.rewinds]);

  useEffect(() => {
    if (!task.id) return;
    rewindPreviewRequestRef.current = null;
    setEditingTurn(null);
    setPendingRewindConfirm(null);
    setPendingUndoConfirm(null);
    setRewindError(null);
    setPreferredCwdScope(null);
  }, [task.id]);

  useEffect(() => {
    if (!editingTurn) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !pendingRewindConfirm) {
        rewindPreviewRequestRef.current = null;
        setEditingTurn(null);
        setRewindError(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [editingTurn, pendingRewindConfirm]);

  const loadRunRewindPreview = useCallback((runId: string): Promise<RunRewindPreview> => {
    const inflight = rewindPreviewRequestRef.current;
    if (inflight && inflight.runId === runId) {
      return inflight.promise;
    }
    const promise = vaelApi.getRunRewindPreview(runId).then(({ preview }) => preview);
    rewindPreviewRequestRef.current = { runId, promise };
    void promise.finally(() => {
      if (rewindPreviewRequestRef.current?.promise === promise) {
        rewindPreviewRequestRef.current = null;
      }
    });
    return promise;
  }, []);

  const handleStartEditFromHere = useCallback(
    (run: RunRecord) => {
      if (activeRun) return;
      setRewindError(null);
      setPendingRewindConfirm(null);
      setEditingTurn({ run, preview: null, loadingPreview: true });
      setPrefillPrompt(run.prompt);
      setPrefillAttachments(run.attachments ?? []);
      void loadRunRewindPreview(run.id)
        .then((preview) => {
          setEditingTurn((curr) =>
            curr && curr.run.id === run.id ? { ...curr, preview, loadingPreview: false } : curr,
          );
        })
        .catch((err) => {
          setEditingTurn((curr) =>
            curr && curr.run.id === run.id ? { ...curr, loadingPreview: false } : curr,
          );
          setRewindError(err instanceof Error ? err.message : String(err));
        });
    },
    [activeRun, loadRunRewindPreview],
  );

  const executeRewindSubmit = useCallback(
    async (targetRun: RunRecord, payload: ChatComposerSubmitPayload, restoreCode: boolean) => {
      setRewindBusy(true);
      setRewindError(null);
      try {
        scrollModeRef.current = "following_bottom";
        setShowScrollToBottom(false);
        setHasUnreadBelow(false);
        await vaelApi.rewindFromRun(targetRun.id, {
          prompt: payload.prompt,
          attachmentIds: payload.attachmentIds.length > 0 ? payload.attachmentIds : undefined,
          restoreCode,
          profileId: payload.profileId,
          agentId: payload.agentId,
          model: payload.model,
          cwdScope: payload.cwdScope,
          permissionMode: payload.permissionMode,
          providerOptions: payload.providerOptions,
        });
        setEditingTurn(null);
        setPendingRewindConfirm(null);
        void refreshTasks();
      } catch (err) {
        setRewindError(err instanceof Error ? err.message : String(err));
      } finally {
        setRewindBusy(false);
      }
    },
    [refreshTasks],
  );

  const executeUndoRewind = useCallback(
    async (rewindId: string) => {
      setUndoingRewindId(rewindId);
      setRewindError(null);
      try {
        await vaelApi.undoRewind(rewindId);
        setPendingUndoConfirm(null);
        await refreshTasks();
      } catch (err) {
        setRewindError(err instanceof Error ? err.message : String(err));
      } finally {
        setUndoingRewindId(null);
      }
    },
    [refreshTasks],
  );

  const handleUndoRewind = useCallback(
    async (rewindId: string) => {
      setUndoingRewindId(rewindId);
      setRewindError(null);
      try {
        const { preview } = await vaelApi.getUndoRewindPreview(rewindId);
        if (!preview.canUndo) {
          setRewindError(preview.reason ?? "This rewind can no longer be undone.");
          await refreshTasks();
          return;
        }
        if (!preview.hasCodeChanges && preview.warnings.length === 0) {
          await vaelApi.undoRewind(rewindId);
          await refreshTasks();
          return;
        }
        setPendingUndoConfirm({ rewindId, preview });
      } catch (err) {
        setRewindError(err instanceof Error ? err.message : String(err));
      } finally {
        setUndoingRewindId(null);
      }
    },
    [refreshTasks],
  );

  async function handleSendMessage(
    payload: ChatComposerSubmitPayload,
  ): Promise<boolean | undefined> {
    if (editingTurn) {
      let preview = editingTurn.preview;
      if (!preview) {
        try {
          preview = await loadRunRewindPreview(editingTurn.run.id);
        } catch (err) {
          setRewindError(err instanceof Error ? err.message : String(err));
          return false;
        }
      }

      // Frictionless fast path: editing the latest cancelled/failed turn with zero code changes & no warnings
      const isSimpleLatestRetry =
        !preview.hasCodeChanges &&
        preview.supersededRunCount <= 1 &&
        preview.warnings.length === 0 &&
        (editingTurn.run.status === "cancelled" || editingTurn.run.status === "failed");

      if (isSimpleLatestRetry) {
        await executeRewindSubmit(editingTurn.run, payload, false);
        return true;
      }

      setPendingRewindConfirm({
        targetRun: editingTurn.run,
        preview,
        payload,
        restoreCode: Boolean(preview.checkpointId && preview.hasCodeChanges),
      });
      return false;
    }

    scrollModeRef.current = "following_bottom";
    setShowScrollToBottom(false);
    setHasUnreadBelow(false);

    const now = Date.now();
    const optimisticId = `${OPTIMISTIC_RUN_ID_PREFIX}${now}_${Math.random().toString(36).slice(2, 7)}`;
    const optimisticRun: RunRecord = {
      id: optimisticId,
      taskId: task.id,
      nodeId: payload.nodeId ?? primaryNodeId ?? "",
      parentRunId: null,
      retriedFromRunId: null,
      steeredFromRunId: null,
      profileId: payload.profileId ?? null,
      alias: payload.profileId ?? (payload.role === "lead" ? "lead" : payload.role),
      role: payload.role,
      triggerKind: "user",
      routingSource: payload.profileId ? "user_preset" : "user_selected",
      routingReason: null,
      agentId: payload.agentId,
      model: payload.model,
      cwdScope: payload.cwdScope,
      prompt: payload.prompt,
      attachments: payload.attachments,
      permissionMode: payload.permissionMode,
      readOnly: Boolean(payload.readOnly),
      providerOptions: payload.providerOptions,
      providerSessionId: null,
      providerCursorBefore: null,
      supersededByRewindId: null,
      currentDispatchId: null,
      status: "queued",
      waitingForRunIds: [],
      summary: null,
      transcript: null,
      errorMessage: null,
      interruptedReason: null,
      tokenUsage: null,
      createdAt: now,
      startedAt: null,
      endedAt: null,
    };

    scrollModeRef.current = "following_bottom";
    setShowScrollToBottom(false);
    setHasUnreadBelow(false);
    addOptimisticRun(task.id, optimisticRun);
    scrollToBottomRef.current();

    try {
      const { run } = await vaelApi.startRun(task.id, {
        prompt: payload.prompt,
        attachmentIds: payload.attachmentIds.length > 0 ? payload.attachmentIds : undefined,
        profileId: payload.profileId,
        agentId: payload.agentId,
        model: payload.model,
        alias: optimisticRun.alias,
        role: payload.role,
        cwdScope: payload.cwdScope,
        nodeId: payload.nodeId,
        permissionMode: payload.permissionMode,
        readOnly: payload.readOnly,
        providerOptions: payload.providerOptions,
        reuseSession: true,
        clientRequestId: optimisticId,
      });
      confirmOptimisticRun(task.id, optimisticId, run);
      void refreshTasks();
      return true;
    } catch (err) {
      removeOptimisticRun(task.id, optimisticId);
      throw err;
    }
  }

  async function handleCancelRun(runId: string) {
    await vaelApi.cancelRun(runId);
    await refreshTasks();
  }

  async function handleUpdateActiveRunPermissionMode(
    runId: string,
    nextMode: PermissionMode,
  ): Promise<{ autoApprovedCount: number }> {
    const res = await updateRunPermissionMode(runId, nextMode);
    return { autoApprovedCount: res.autoApprovedCount };
  }

  async function handleQueueMessage(payload: ChatComposerSubmitPayload): Promise<boolean> {
    const res = await vaelApi.enqueueMessage(task.id, {
      prompt: payload.prompt,
      attachmentIds: payload.attachmentIds.length > 0 ? payload.attachmentIds : undefined,
      profileId: payload.profileId,
      agentId: payload.agentId,
      model: payload.model,
      cwdScope: payload.cwdScope,
      nodeId: payload.nodeId,
      permissionMode: payload.permissionMode,
      readOnly: payload.readOnly,
      providerOptions: payload.providerOptions,
    });
    applyTaskSnapshot(res.task);
    if (res.run) {
      void refreshTasks();
    }
    return true;
  }

  async function handleSteerMessage(payload: ChatComposerSubmitPayload): Promise<boolean> {
    const now = Date.now();
    const optimisticId = `${OPTIMISTIC_RUN_ID_PREFIX}${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const redirectedId = activeRun && !isOptimisticRunId(activeRun.id) ? activeRun.id : null;
    const optimisticRun: RunRecord = {
      id: optimisticId,
      taskId: task.id,
      nodeId: payload.nodeId ?? primaryNodeId ?? "",
      parentRunId: null,
      retriedFromRunId: null,
      steeredFromRunId: redirectedId,
      profileId: payload.profileId ?? null,
      alias: payload.profileId ?? "lead",
      role: "lead",
      triggerKind: "user",
      routingSource: payload.profileId ? "user_preset" : "user_selected",
      routingReason: null,
      agentId: payload.agentId,
      model: payload.model,
      cwdScope: payload.cwdScope,
      prompt: payload.prompt,
      attachments: payload.attachments,
      permissionMode: payload.permissionMode,
      readOnly: Boolean(payload.readOnly),
      providerOptions: payload.providerOptions,
      providerSessionId: null,
      providerCursorBefore: null,
      supersededByRewindId: null,
      currentDispatchId: null,
      status: "queued",
      waitingForRunIds: [],
      summary: null,
      transcript: null,
      errorMessage: null,
      interruptedReason: null,
      tokenUsage: null,
      createdAt: now,
      startedAt: null,
      endedAt: null,
    };

    scrollModeRef.current = "following_bottom";
    setShowScrollToBottom(false);
    setHasUnreadBelow(false);
    addOptimisticRun(task.id, optimisticRun);
    scrollToBottomRef.current();

    try {
      const { run } = await vaelApi.steerTask(task.id, {
        prompt: payload.prompt,
        attachmentIds: payload.attachmentIds.length > 0 ? payload.attachmentIds : undefined,
        profileId: payload.profileId,
        agentId: payload.agentId,
        model: payload.model,
        cwdScope: payload.cwdScope,
        nodeId: payload.nodeId,
        permissionMode: payload.permissionMode,
        readOnly: payload.readOnly,
        providerOptions: payload.providerOptions,
        clientRequestId: optimisticId,
      });
      confirmOptimisticRun(task.id, optimisticId, run);
      void refreshTasks();
      return true;
    } catch (err) {
      removeOptimisticRun(task.id, optimisticId);
      throw err;
    }
  }

  async function handlePromoteQueuedToSteer(itemId: string) {
    const res = await vaelApi.steerFromQueuedMessage(task.id, itemId);
    applyTaskSnapshot(res.task);
    void refreshTasks();
    scrollToBottomRef.current();
  }

  async function handleEditQueuedMessage(item: QueuedMessageRecord) {
    const { task: updated } = await vaelApi.deleteQueuedMessage(task.id, item.id);
    applyTaskSnapshot(updated);
    setPrefillPrompt(item.prompt);
    if (item.attachments.length > 0) {
      setPrefillAttachments(item.attachments);
    }
  }

  async function handleDeleteQueuedMessage(itemId: string) {
    const { task: updated } = await vaelApi.deleteQueuedMessage(task.id, itemId);
    applyTaskSnapshot(updated);
  }

  async function handleClearQueuedMessages() {
    const { task: updated } = await vaelApi.clearQueuedMessages(task.id);
    applyTaskSnapshot(updated);
  }

  async function handleResumeQueue() {
    const res = await vaelApi.resumeQueuedMessages(task.id);
    applyTaskSnapshot(res.task);
    if (res.run) {
      void refreshTasks();
      scrollToBottomRef.current();
    }
  }

  async function handleMount(e: React.FormEvent) {
    e.preventDefault();
    if (!repoRef.trim() || isDialogRepoOtherLocalOnly) return;
    setMountBusy(true);
    setMountDialogError(null);
    try {
      const effectiveMode: MountMode = canUseDirectInDialog ? mountMode : "worktree";
      await vaelApi.mountRepo(task.id, {
        repoRef: repoRef.trim(),
        nodeId: primaryNodeId ?? undefined,
        mountMode: effectiveMode,
        baseRef: effectiveMode === "direct" ? undefined : mountBaseRef.trim() || undefined,
        fetchRemote: mountFetchRemote,
      });
      await refreshTasks();
      setRepoRef("");
      setMountBaseRef("");
      setMountDialogPickerOpen(false);
      setMountOpen(false);
    } catch (err) {
      setMountDialogError(err instanceof Error ? err.message : String(err));
    } finally {
      setMountBusy(false);
    }
  }

  async function handleQuickMountRepo(
    slug: string,
    options?: { mountMode?: MountMode; baseRef?: string; fetchRemote?: boolean },
  ) {
    if (mountingSlug) return;
    setMountingSlug(slug);
    try {
      await vaelApi.mountRepo(task.id, {
        repoRef: slug,
        nodeId: primaryNodeId ?? undefined,
        mountMode: options?.mountMode,
        baseRef: options?.baseRef,
        fetchRemote: options?.fetchRemote,
      });
      await refreshTasks();
    } finally {
      setMountingSlug(null);
    }
  }

  async function handleUnmountRepo(mountSlug: string) {
    if (unmountingSlug) return;
    setUnmountingSlug(mountSlug);
    try {
      await vaelApi.unmountRepo(task.id, mountSlug);
      await refreshTasks();
    } finally {
      setUnmountingSlug(null);
    }
  }

  const { timelineItems, mountEventsByRunId } = useMemo(() => {
    const byRun = new Map<string, VaelEvent[]>();
    const standaloneMounts: VaelEvent[] = [];

    for (const ev of mountEvents) {
      const ownerRun = ev.runId ? task.runs.find((r) => r.id === ev.runId) : undefined;
      if (ownerRun) {
        const list = byRun.get(ownerRun.id) ?? [];
        list.push(ev);
        byRun.set(ownerRun.id, list);
      } else {
        standaloneMounts.push(ev);
      }
    }

    const groupedChains = groupRunsIntoTimelineTree(task.runs);
    const items: Array<
      | {
          kind: "run";
          ts: number;
          rootRunId: string;
          run: RunRecord;
          attempts: [RunRecord, ...RunRecord[]];
          delegatedChildren: GroupedRunChain[];
          prevRun: RunRecord | null;
        }
      | { kind: "mount_event"; ts: number; event: VaelEvent }
    > = [];
    // Review runs sit between top-level turns; a change of agent or model is only
    // meaningful between top-level turns, so children never count as the previous turn.
    let prevTopLevelRun: RunRecord | null = null;
    for (const chain of groupedChains) {
      items.push({
        kind: "run",
        ts: chain.ts,
        rootRunId: chain.rootRunId,
        run: chain.run,
        attempts: chain.attempts,
        delegatedChildren: chain.delegatedChildren,
        prevRun: prevTopLevelRun,
      });
      if (!chain.run.parentRunId) prevTopLevelRun = chain.run;
    }
    for (const ev of standaloneMounts) {
      items.push({ kind: "mount_event", ts: ev.createdAt, event: ev });
    }
    items.sort((a, b) => a.ts - b.ts);
    return { timelineItems: items, mountEventsByRunId: byRun };
  }, [task.runs, mountEvents]);

  type TimelineItem = (typeof timelineItems)[number];

  const getTimelineItemKey = useCallback(
    (item: TimelineItem): string =>
      item.kind === "run" ? `run:${item.rootRunId}` : `ev:${item.event.seq}`,
    [],
  );

  const prevChunksRef = useRef<TimelineChunk<TimelineItem>[]>([]);
  const timelineChunks = useMemo(() => {
    const next = buildStableTimelineChunks(
      timelineItems,
      getTimelineItemKey,
      prevChunksRef.current,
    );
    prevChunksRef.current = next;
    return next;
  }, [timelineItems, getTimelineItemKey]);

  // Deterministically detect a true head-prepend render (older turns inserted at index 0)
  // so `useLayoutEffect` can preserve the exact viewport scroll position before paint.
  const firstTimelineItem = timelineItems[0];
  const lastTimelineItem =
    timelineItems.length > 0 ? timelineItems[timelineItems.length - 1] : undefined;
  const firstItemKey = firstTimelineItem ? getTimelineItemKey(firstTimelineItem) : null;
  const lastItemKey = lastTimelineItem ? getTimelineItemKey(lastTimelineItem) : null;
  const isPrependRender =
    prevTimelineCountRef.current > 0 &&
    timelineItems.length > prevTimelineCountRef.current &&
    firstItemKey !== null &&
    firstItemKey !== prevFirstItemKeyRef.current &&
    lastItemKey !== null &&
    lastItemKey === prevLastItemKeyRef.current;

  const syncVisibleRunIds = useCallback(() => {
    const scrollEl = timelineScrollRef.current;
    if (!scrollEl || timelineItems.length === 0) {
      setVisibleRunIds((prev) => (prev.size === 0 ? prev : new Set()));
      return;
    }
    const containerRect = scrollEl.getBoundingClientRect();
    const nodes = scrollEl.querySelectorAll<HTMLElement>("[data-timeline-run-id]");
    const next = new Set<string>();
    for (const node of nodes) {
      const rect = node.getBoundingClientRect();
      if (rect.bottom >= containerRect.top && rect.top <= containerRect.bottom) {
        const id = node.dataset.timelineRunId;
        if (id) next.add(id);
      }
    }
    setVisibleRunIds((prev) => {
      if (prev.size === next.size) {
        let identical = true;
        for (const id of next) {
          if (!prev.has(id)) {
            identical = false;
            break;
          }
        }
        if (identical) return prev;
      }
      return next;
    });
  }, [timelineItems.length]);

  const scheduleSyncVisibleRunIds = useCallback(() => {
    if (visibleSyncRafRef.current !== null) return;
    visibleSyncRafRef.current = window.requestAnimationFrame(() => {
      visibleSyncRafRef.current = null;
      syncVisibleRunIds();
    });
  }, [syncVisibleRunIds]);

  const handleLoadOlder = useCallback(
    async (upToRunId?: string) => {
      if (loadingOlderRuns) return 0;
      const scrollEl = timelineScrollRef.current;
      if (scrollEl) {
        lastScrollHeightRef.current = scrollEl.scrollHeight;
      }
      return await loadOlderRuns(task.id, upToRunId ? { upToRunId } : undefined);
    },
    [loadingOlderRuns, loadOlderRuns, task.id],
  );

  const REATTACH_BOTTOM_THRESHOLD_PX = 28;
  const SHOW_JUMP_BOTTOM_THRESHOLD_PX = 120;
  const UPWARD_DETACH_IGNORE_BOTTOM_PX = 20;
  const USER_GESTURE_REATTACH_WINDOW_MS = 400;

  activeRunRef.current = Boolean(activeRun);

  const getDistanceFromBottom = useCallback(() => {
    const el = timelineScrollRef.current;
    if (!el) return 0;
    return Math.max(0, el.scrollHeight - (el.scrollTop + el.clientHeight));
  }, []);

  const cancelPendingFollowFrames = useCallback(() => {
    if (followRafRef.current !== null) {
      window.cancelAnimationFrame(followRafRef.current);
      followRafRef.current = null;
    }
  }, []);

  const markProgrammaticScroll = useCallback(() => {
    isProgrammaticScrollRef.current = true;
    if (programmaticScrollTimerRef.current !== null) {
      window.clearTimeout(programmaticScrollTimerRef.current);
    }
    programmaticScrollTimerRef.current = window.setTimeout(() => {
      isProgrammaticScrollRef.current = false;
      programmaticScrollTimerRef.current = null;
    }, 120);
  }, []);

  const snapToBottomSync = useCallback(() => {
    const el = timelineScrollRef.current;
    if (!el) return;
    markProgrammaticScroll();
    el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
    prevScrollTopRef.current = el.scrollTop;
    lastScrollHeightRef.current = el.scrollHeight;
  }, [markProgrammaticScroll]);

  const scrollToBottomImmediate = useCallback(() => {
    cancelPendingFollowFrames();
    followRafRef.current = window.requestAnimationFrame(() => {
      followRafRef.current = null;
      if (scrollModeRef.current !== "following_bottom") return;
      if (timelineScrollRef.current) {
        snapToBottomSync();
      } else {
        markProgrammaticScroll();
        bottomRef.current?.scrollIntoView({ behavior: "auto", block: "end" });
      }
      syncVisibleRunIds();
    });
  }, [cancelPendingFollowFrames, markProgrammaticScroll, snapToBottomSync, syncVisibleRunIds]);

  scrollToBottomRef.current = scrollToBottomImmediate;

  // Pre-paint layout invariant:
  // 1. While `!detailLoaded`, never anchor or record heights on the loading placeholder.
  // 2. On head prepend (`Load earlier turns`), shift `scrollTop` by the exact height delta
  //    synchronously before paint so the viewport never jumps by even a pixel.
  // 3. Whenever in `following_bottom` mode (and not awaiting a deep-link jump), snap
  //    synchronously to the bottom before paint so initial load, hydration, new turns,
  //    decisions, and late layout updates are absorbed in the same frame.
  useLayoutEffect(() => {
    const el = timelineScrollRef.current;
    if (!detailLoaded) {
      prevTimelineCountRef.current = 0;
      prevFirstItemKeyRef.current = null;
      prevLastItemKeyRef.current = null;
      lastScrollHeightRef.current = 0;
      return;
    }

    prevTimelineCountRef.current = timelineItems.length;
    prevFirstItemKeyRef.current = firstItemKey;
    prevLastItemKeyRef.current = lastItemKey;

    if (!el) return;

    if (isPrependRender) {
      const delta = el.scrollHeight - lastScrollHeightRef.current;
      if (delta > 0) {
        suppressUnreadOnPrependRef.current = true;
        markProgrammaticScroll();
        el.scrollTop += delta;
        prevScrollTopRef.current = el.scrollTop;
      }
      lastScrollHeightRef.current = el.scrollHeight;
      syncVisibleRunIds();
      return;
    }

    const hasPendingDeepLink = Boolean(
      scrollModeRef.current === "pending_target_run" ||
        (targetRunId && selectedTaskId === task.id) ||
        (timelineFocusTarget && timelineFocusTarget.taskId === task.id),
    );
    if (
      !hasPendingDeepLink &&
      scrollModeRef.current === "following_bottom" &&
      performance.now() >= detailsToggleSuppressedUntilRef.current
    ) {
      snapToBottomSync();
    } else {
      lastScrollHeightRef.current = el.scrollHeight;
    }

    syncVisibleRunIds();
  }, [
    detailLoaded,
    task.id,
    selectedTaskId,
    targetRunId,
    timelineFocusTarget,
    timelineItems,
    firstItemKey,
    lastItemKey,
    isPrependRender,
    markProgrammaticScroll,
    snapToBottomSync,
    syncVisibleRunIds,
  ]);

  const enterFollowing = useCallback(() => {
    scrollModeRef.current = "following_bottom";
    setShowScrollToBottom(false);
    setHasUnreadBelow(false);
    if (timelineScrollRef.current) {
      snapToBottomSync();
      syncVisibleRunIds();
    } else {
      scrollToBottomImmediate();
    }
  }, [snapToBottomSync, syncVisibleRunIds, scrollToBottomImmediate]);

  const detachFromBottom = useCallback(() => {
    scrollModeRef.current = "user_reading";
    cancelPendingFollowFrames();
    const dist = getDistanceFromBottom();
    setShowScrollToBottom(dist > SHOW_JUMP_BOTTOM_THRESHOLD_PX);
  }, [cancelPendingFollowFrames, getDistanceFromBottom]);

  // Explicit user-intent listeners (wheel, touch, scrollbar pointer drag, keyboard nav, <details> toggle)
  useEffect(() => {
    const scrollEl = timelineScrollRef.current;
    if (!scrollEl) return;

    let touchStartY: number | null = null;
    let dismissedKeyboardThisTouch = false;

    const detachImmediately = () => {
      scrollModeRef.current = "user_reading";
      isProgrammaticScrollRef.current = false;
      cancelPendingFollowFrames();
    };

    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0) {
        detachImmediately();
      } else if (e.deltaY > 0) {
        lastUserDownwardGestureAtRef.current = performance.now();
      }
    };

    const onTouchStart = (e: TouchEvent) => {
      touchStartY = e.touches[0]?.clientY ?? null;
      dismissedKeyboardThisTouch = false;
    };

    const onTouchMove = (e: TouchEvent) => {
      if (touchStartY === null) return;
      const currentY = e.touches[0]?.clientY ?? touchStartY;
      const deltaY = currentY - touchStartY;
      // Finger dragging down scrolls viewport upward toward earlier messages
      if (deltaY > 6) {
        detachImmediately();
      } else if (-deltaY > 6) {
        lastUserDownwardGestureAtRef.current = performance.now();
      }
      if (!dismissedKeyboardThisTouch && Math.abs(deltaY) > 12 && isVirtualKeyboardOpen()) {
        dismissedKeyboardThisTouch = true;
        dismissVirtualKeyboard();
      }
    };

    const onTouchEnd = () => {
      touchStartY = null;
      dismissedKeyboardThisTouch = false;
    };

    const onPointerDown = () => {
      // Covers native scrollbar thumb dragging in either direction
      lastUserDownwardGestureAtRef.current = performance.now();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "PageUp" || e.key === "Home" || e.key === "ArrowUp") {
        detachImmediately();
      } else if (
        e.key === "PageDown" ||
        e.key === "End" ||
        e.key === "ArrowDown" ||
        e.key === " "
      ) {
        lastUserDownwardGestureAtRef.current = performance.now();
      }
    };

    const onDetailsToggleCapture = (e: Event) => {
      const target = e.target;
      if (!(target instanceof HTMLDetailsElement)) return;
      const anchor = target.closest<HTMLElement>("[data-timeline-run-id]");
      const anchors = scrollEl.querySelectorAll<HTMLElement>("[data-timeline-run-id]");
      const lastAnchor = anchors.length > 0 ? anchors[anchors.length - 1] : null;
      // If user expands/collapses a historical Reasoning/Tool block (or when idle), do not yank them to bottom
      if (!activeRunRef.current || (anchor && lastAnchor && anchor !== lastAnchor)) {
        detailsToggleSuppressedUntilRef.current = performance.now() + 260;
      }
    };

    scrollEl.addEventListener("wheel", onWheel, { passive: true });
    scrollEl.addEventListener("touchstart", onTouchStart, { passive: true });
    scrollEl.addEventListener("touchmove", onTouchMove, { passive: true });
    scrollEl.addEventListener("touchend", onTouchEnd, { passive: true });
    scrollEl.addEventListener("pointerdown", onPointerDown, { passive: true });
    scrollEl.addEventListener("keydown", onKeyDown);
    scrollEl.addEventListener("toggle", onDetailsToggleCapture, true);

    return () => {
      scrollEl.removeEventListener("wheel", onWheel);
      scrollEl.removeEventListener("touchstart", onTouchStart);
      scrollEl.removeEventListener("touchmove", onTouchMove);
      scrollEl.removeEventListener("touchend", onTouchEnd);
      scrollEl.removeEventListener("pointerdown", onPointerDown);
      scrollEl.removeEventListener("keydown", onKeyDown);
      scrollEl.removeEventListener("toggle", onDetailsToggleCapture, true);
    };
  }, [cancelPendingFollowFrames]);

  // Single persistent ResizeObserver keeps bottom anchored synchronously before paint
  // during streaming growth, image decodes, webfont swaps, or viewport resizes.
  useEffect(() => {
    const scrollEl = timelineScrollRef.current;
    const innerEl = timelineInnerRef.current;
    if (!scrollEl || !innerEl || typeof ResizeObserver === "undefined") return;

    let prevInnerHeight = innerEl.offsetHeight;
    const ro = new ResizeObserver(() => {
      const nextInnerHeight = innerEl.offsetHeight;
      const contentGrew = nextInnerHeight > prevInnerHeight + 1;
      prevInnerHeight = nextInnerHeight;
      lastScrollHeightRef.current = scrollEl.scrollHeight;

      const now = performance.now();
      if (now < detailsToggleSuppressedUntilRef.current) return;

      const dist = getDistanceFromBottom();
      if (suppressUnreadOnPrependRef.current) {
        suppressUnreadOnPrependRef.current = false;
        setShowScrollToBottom(
          scrollModeRef.current !== "following_bottom" && dist > SHOW_JUMP_BOTTOM_THRESHOLD_PX,
        );
        return;
      }
      if (scrollModeRef.current === "following_bottom") {
        if (dist > 1) {
          snapToBottomSync();
        }
      } else {
        setShowScrollToBottom(dist > SHOW_JUMP_BOTTOM_THRESHOLD_PX);
        if (contentGrew && activeRunRef.current) {
          setHasUnreadBelow(true);
        }
      }
    });

    ro.observe(innerEl);
    ro.observe(scrollEl);
    return () => ro.disconnect();
  }, [getDistanceFromBottom, snapToBottomSync]);

  const handleTimelineScroll = useCallback(() => {
    const el = timelineScrollRef.current;
    if (!el) return;
    const currentTop = el.scrollTop;
    const dist = getDistanceFromBottom();
    const wasScrollingUp = currentTop < prevScrollTopRef.current - 1;
    prevScrollTopRef.current = currentTop;

    const now = performance.now();

    if (!isProgrammaticScrollRef.current) {
      if (wasScrollingUp && dist > UPWARD_DETACH_IGNORE_BOTTOM_PX) {
        scrollModeRef.current = "user_reading";
      } else if (
        !wasScrollingUp &&
        dist <= REATTACH_BOTTOM_THRESHOLD_PX &&
        now - lastUserDownwardGestureAtRef.current < USER_GESTURE_REATTACH_WINDOW_MS
      ) {
        scrollModeRef.current = "following_bottom";
        setHasUnreadBelow(false);
      }
    }

    setShowScrollToBottom(
      scrollModeRef.current !== "following_bottom" && dist > SHOW_JUMP_BOTTOM_THRESHOLD_PX,
    );
    scheduleSyncVisibleRunIds();
    if (
      currentTop <= 48 &&
      wasScrollingUp &&
      scrollModeRef.current !== "following_bottom" &&
      !isProgrammaticScrollRef.current &&
      detailLoaded &&
      hasMoreRuns &&
      !loadingOlderRuns
    ) {
      void handleLoadOlder();
    }
  }, [
    getDistanceFromBottom,
    scheduleSyncVisibleRunIds,
    detailLoaded,
    hasMoreRuns,
    loadingOlderRuns,
    handleLoadOlder,
  ]);

  const scrollDomItemIntoView = useCallback(
    (itemKey: string, highlightId: string): boolean => {
      const scrollEl = timelineScrollRef.current;
      if (!scrollEl) return false;
      const candidates = scrollEl.querySelectorAll<HTMLElement>("[data-timeline-item-key]");
      let targetEl: HTMLElement | null = null;
      for (const el of candidates) {
        if (el.dataset.timelineItemKey === itemKey) {
          targetEl = el;
          break;
        }
      }
      if (!targetEl) return false;
      detachFromBottom();
      markProgrammaticScroll();
      targetEl.scrollIntoView({ behavior: "auto", block: "start" });
      prevScrollTopRef.current = scrollEl.scrollTop;
      setShowScrollToBottom(getDistanceFromBottom() > SHOW_JUMP_BOTTOM_THRESHOLD_PX);
      syncVisibleRunIds();
      triggerRunHighlight(highlightId);
      return true;
    },
    [
      detachFromBottom,
      markProgrammaticScroll,
      getDistanceFromBottom,
      syncVisibleRunIds,
      triggerRunHighlight,
    ],
  );

  // Fulfill a jump whose target chunk was collapsed offscreen and just got force-mounted.
  useLayoutEffect(() => {
    if (!pinnedJumpChunkId) return;
    const pending = pendingDomJumpRef.current;
    if (!pending) return;
    if (scrollDomItemIntoView(pending.itemKey, pending.highlightId)) {
      pendingDomJumpRef.current = null;
      if (pinnedJumpClearTimerRef.current !== null) {
        window.clearTimeout(pinnedJumpClearTimerRef.current);
      }
      pinnedJumpClearTimerRef.current = window.setTimeout(() => {
        pinnedJumpClearTimerRef.current = null;
        setPinnedJumpChunkId(null);
      }, 300);
    }
  }, [pinnedJumpChunkId, scrollDomItemIntoView]);

  const scrollToTimelineRun = useCallback(
    (requestedRunId: string) => {
      const requested = loadedRunsById.get(requestedRunId);
      const runId =
        requested?.triggerKind === "counsel"
          ? (requested.parentRunId ?? requestedRunId)
          : requestedRunId;
      const matched = timelineItems.find(
        (it) => it.kind === "run" && chainContainsRunId(it, runId),
      );
      if (!matched) return false;
      const itemKey = getTimelineItemKey(matched);
      const highlightTarget = matched.kind === "run" ? matched.run.id : runId;

      if (scrollDomItemIntoView(itemKey, highlightTarget)) {
        return true;
      }

      // Target lives inside an offscreen collapsed chunk — pin that chunk so it mounts
      // on the next commit and `useLayoutEffect` scrolls directly to it.
      const chunkId = findChunkIdForItemKey(timelineChunks, itemKey);
      if (!chunkId) return false;
      detachFromBottom();
      pendingDomJumpRef.current = { itemKey, highlightId: highlightTarget };
      setPinnedJumpChunkId(chunkId);
      return true;
    },
    [
      timelineItems,
      timelineChunks,
      loadedRunsById,
      getTimelineItemKey,
      scrollDomItemIntoView,
      detachFromBottom,
    ],
  );

  const handleJumpToRun = useCallback(
    (runId: string) => {
      if (scrollToTimelineRun(runId)) return;
      detachFromBottom();
      pendingJumpRunIdRef.current = runId;
      void handleLoadOlder(runId);
    },
    [scrollToTimelineRun, detachFromBottom, handleLoadOlder],
  );

  // Synchronously fulfill deep-links (?task=<id>&run=<runId>), external focus jumps,
  // and pending scrubber jumps before paint once detail is hydrated.
  useLayoutEffect(() => {
    if (!detailLoaded) return;

    if (timelineFocusTarget && timelineFocusTarget.taskId === task.id) {
      const requestedId = timelineFocusTarget.runId;
      scrollModeRef.current = "pending_target_run";
      clearTimelineFocusTarget();
      if (!scrollToTimelineRun(requestedId)) {
        if (hasMoreRuns) {
          pendingJumpRunIdRef.current = requestedId;
          void handleLoadOlder(requestedId);
        } else {
          scrollModeRef.current = "following_bottom";
          snapToBottomSync();
        }
      }
      return;
    }

    if (targetRunId && selectedTaskId === task.id && targetRunNonce >= 0) {
      scrollModeRef.current = "pending_target_run";
      if (scrollToTimelineRun(targetRunId)) {
        clearTargetRunId();
      } else if (hasMoreRuns) {
        pendingJumpRunIdRef.current = targetRunId;
        clearTargetRunId();
        void handleLoadOlder(targetRunId);
      } else {
        clearTargetRunId();
        scrollModeRef.current = "following_bottom";
        snapToBottomSync();
      }
      return;
    }

    const pendingId = pendingJumpRunIdRef.current;
    if (pendingId && scrollToTimelineRun(pendingId)) {
      pendingJumpRunIdRef.current = null;
    }
  }, [
    detailLoaded,
    task.id,
    selectedTaskId,
    targetRunId,
    targetRunNonce,
    timelineFocusTarget,
    hasMoreRuns,
    clearTimelineFocusTarget,
    clearTargetRunId,
    scrollToTimelineRun,
    handleLoadOlder,
    snapToBottomSync,
  ]);

  // Track unread-below indicator when new turns/decisions append while user is reading earlier history
  useEffect(() => {
    if (!detailLoaded) {
      prevLastRunIdRef.current = null;
      prevDecisionCountRef.current = 0;
      return;
    }
    const latestRunId = task.runs[task.runs.length - 1]?.id ?? null;
    const isInitialHydrated =
      prevLastRunIdRef.current === null && prevDecisionCountRef.current === 0;
    const appendedNewRun =
      !isInitialHydrated && latestRunId !== null && latestRunId !== prevLastRunIdRef.current;
    const appendedNewDecision =
      !isInitialHydrated && task.decisions.length > prevDecisionCountRef.current;

    prevLastRunIdRef.current = latestRunId;
    prevDecisionCountRef.current = task.decisions.length;

    if (
      (appendedNewRun || appendedNewDecision) &&
      !isPrependRender &&
      scrollModeRef.current !== "following_bottom"
    ) {
      setHasUnreadBelow(true);
      setShowScrollToBottom(getDistanceFromBottom() > SHOW_JUMP_BOTTOM_THRESHOLD_PX);
    }
    scheduleSyncVisibleRunIds();
  }, [
    detailLoaded,
    task.runs,
    task.decisions.length,
    isPrependRender,
    getDistanceFromBottom,
    scheduleSyncVisibleRunIds,
  ]);

  const handleCopyTaskLink = useCallback(() => {
    if (!navigator.clipboard) return;
    const url = `${window.location.origin}/?task=${encodeURIComponent(task.id)}`;
    void navigator.clipboard.writeText(url).then(() => {
      setCopiedTaskLink(true);
      window.setTimeout(() => setCopiedTaskLink(false), 1500);
    });
  }, [task.id]);

  const describeAdviserError = useCallback(
    (answer: CounselAnswerRecord) => {
      const run = loadedRunsById.get(answer.runId);
      return parseRunErrorMessage(
        run?.errorMessage ?? answer.errorMessage,
        "failed",
        run?.interruptedReason,
      ).summary;
    },
    [loadedRunsById],
  );
  const renderAdviserActivity = useCallback(
    (run: RunRecord) => (
      <RunTranscriptTimeline
        run={run}
        blocks={getTranscriptBlocks(run.transcript, run.summary ?? undefined)}
        runMountEvents={EMPTY_EVENTS}
        isStreaming={false}
        idlePlaceholder=""
        taskId={run.taskId}
        baseDir={run.cwdScope}
        onOpenFile={handleOpenFilePreview}
        onOpenToolOutput={handleOpenToolOutputPreview}
        onOpenInspectorTool={onOpenInspectorTool}
        knownFileRefs={knownFileRefs}
        mountedSlugs={activeMountSlugs}
        skillPathByNamespacedName={skillPathByNamespacedName}
      />
    ),
    [
      handleOpenFilePreview,
      handleOpenToolOutputPreview,
      onOpenInspectorTool,
      knownFileRefs,
      activeMountSlugs,
      skillPathByNamespacedName,
    ],
  );
  // Pin chunks holding interactive state (open Counsel form, edited turn, or active jump target)
  // so they are never collapsed while offscreen in very long histories.
  const editingRunId = editingTurn?.run.id ?? null;
  const editingTimelineIndex = useMemo(() => {
    if (!editingRunId) return -1;
    return timelineItems.findIndex(
      (it) =>
        it.kind === "run" &&
        (it.run.id === editingRunId || it.attempts.some((a) => a.id === editingRunId)),
    );
  }, [editingRunId, timelineItems]);

  const pinnedChunkIds = useMemo(() => {
    const pinned = new Set<string>();
    if (pinnedJumpChunkId) pinned.add(pinnedJumpChunkId);
    if (seekingOnRunId) {
      const seekingItem = timelineItems.find(
        (it) => it.kind === "run" && it.run.id === seekingOnRunId,
      );
      if (seekingItem) {
        const cid = findChunkIdForItemKey(timelineChunks, getTimelineItemKey(seekingItem));
        if (cid) pinned.add(cid);
      }
    }
    if (editingTimelineIndex >= 0) {
      const editingItem = timelineItems[editingTimelineIndex];
      if (editingItem) {
        const cid = findChunkIdForItemKey(timelineChunks, getTimelineItemKey(editingItem));
        if (cid) pinned.add(cid);
      }
    }
    return pinned;
  }, [
    pinnedJumpChunkId,
    seekingOnRunId,
    editingTimelineIndex,
    timelineItems,
    timelineChunks,
    getTimelineItemKey,
  ]);

  const renderTimelineItem = useCallback(
    (item: (typeof timelineItems)[number], index: number) => {
      const isEditingThisTurn = editingTimelineIndex !== -1 && index === editingTimelineIndex;
      const isSupersededByEdit = editingTimelineIndex !== -1 && index > editingTimelineIndex;
      const showEditRewindBoundary =
        editingTimelineIndex !== -1 && index === editingTimelineIndex + 1;

      if (item.kind === "mount_event") {
        const itemKey = getTimelineItemKey(item);
        return (
          <div
            key={itemKey}
            className={styles.virtualItem}
            data-timeline-item-key={itemKey}
            data-superseded-preview={isSupersededByEdit ? "true" : undefined}
          >
            {showEditRewindBoundary && (
              <div className={styles.editRewindBoundary}>
                Turns below will be replaced when you send
              </div>
            )}
            <WorkspaceMountEventCard
              event={item.event}
              skillPathByNamespacedName={skillPathByNamespacedName}
              onOpenFile={handleOpenFilePreview}
              onOpenInspectorTool={onOpenInspectorTool}
            />
          </div>
        );
      }

      const run = item.run;
      const rewindRecord =
        rewindByReplacementRunId.get(item.rootRunId) ??
        rewindByReplacementRunId.get(run.id) ??
        null;
      const canUndoRewind = Boolean(
        !isClosed &&
          rewindRecord &&
          rewindRecord.id === latestActiveRewindId &&
          latestTopLevelRunId !== null &&
          item.attempts.some((attempt) => attempt.id === latestTopLevelRunId),
      );
      const itemKey = getTimelineItemKey(item);
      return (
        <div
          key={itemKey}
          className={`${styles.virtualItem} ${styles.turnAnchor}`}
          data-timeline-item-key={itemKey}
          data-timeline-run-id={!run.parentRunId ? run.id : undefined}
          data-highlighted={highlightedRunId === run.id ? "true" : "false"}
          data-superseded-preview={isSupersededByEdit ? "true" : undefined}
        >
          {showEditRewindBoundary && (
            <div className={styles.editRewindBoundary}>
              Turns below will be replaced when you send
            </div>
          )}
          <RunTurn
            attempts={item.attempts}
            delegatedChildren={item.delegatedChildren}
            review={reviewsByRunId.get(run.id) ?? null}
            handedReview={reviewsByHandedRunId.get(run.id) ?? null}
            weighedCounsel={counselByWeighedRunId.get(run.id) ?? null}
            canActOnReview={!isClosed}
            leadBusy={leadBusy}
            onHandReview={handleHandReview}
            onDismissReview={handleDismissReview}
            onShowRun={handleJumpToRun}
            prevRun={item.prevRun}
            rewindRecord={rewindRecord}
            canUndoRewind={canUndoRewind}
            undoingRewind={
              undoingRewindId !== null && undoingRewindId === (rewindRecord?.id ?? null)
            }
            eventsByRun={eventsByRun}
            mountEventsByRunId={mountEventsByRunId}
            decisionsByRun={decisionsByRun}
            pendingPermissionsByRunId={pendingPermissionsByRunId}
            primaryPendingDecisionId={primaryPendingDecisionId}
            agentById={agentById}
            agentNameById={agentNameById}
            profileNameById={profileNameById}
            taskPrimaryNodeId={primaryNodeId}
            nodeNameById={nodeNameById}
            skillPathByNamespacedName={skillPathByNamespacedName}
            knownFileRefs={knownFileRefs}
            mountedSlugs={activeMountSlugs}
            promptCatalog={promptCatalog}
            canRetry={!isClosed && !activeRun}
            canEditFromHere={!isClosed && !activeRun}
            editBlockedByActiveRun={!isClosed && Boolean(activeRun)}
            isEditingThisTurn={isEditingThisTurn}
            canSeekCounsel={counselableRunId === run.id}
            seekingCounsel={seekingOnRunId === run.id}
            onToggleSeekCounsel={() =>
              setSeekingOnRunId((curr) => (curr === run.id ? null : run.id))
            }
            onRetryRun={handleRetryRun}
            onEditFromHere={handleStartEditFromHere}
            onUndoRewind={handleUndoRewind}
            onOpenFile={handleOpenFilePreview}
            onOpenToolOutput={handleOpenToolOutputPreview}
            onOpenInspectorTool={onOpenInspectorTool}
          />
          {item.attempts
            .flatMap((attempt) => counselsByTargetRunId.get(attempt.id) ?? [])
            .map((counsel) => (
              <CounselCard
                key={counsel.id}
                counsel={counsel}
                runsById={loadedRunsById}
                agentById={agentById}
                lead={lastRun}
                leadBusy={leadBusy}
                canAct={!isClosed}
                describeError={describeAdviserError}
                renderActivity={renderAdviserActivity}
                onAskAgain={handleAskAdviserAgain}
                onStop={handleStopAdvisers}
                onWeigh={handleWeighCounsel}
                onDismiss={handleDismissCounsel}
                onShowRun={handleJumpToRun}
                onOpenFile={handleOpenFilePreview}
                knownFileRefs={knownFileRefs}
                mountedSlugs={activeMountSlugs}
              />
            ))}
          {counselableRunId === run.id && (
            <SeekCounsel
              taskId={task.id}
              targetRunId={run.id}
              open={seekingOnRunId === run.id}
              onOpenChange={(open) => setSeekingOnRunId(open ? run.id : null)}
              onRequested={handleCounselRequested}
              agentById={agentById}
            />
          )}
        </div>
      );
    },
    [
      getTimelineItemKey,
      highlightedRunId,
      reviewsByRunId,
      reviewsByHandedRunId,
      counselsByTargetRunId,
      counselByWeighedRunId,
      counselableRunId,
      seekingOnRunId,
      loadedRunsById,
      lastRun,
      primaryNodeId,
      nodeNameById,
      task.id,
      describeAdviserError,
      renderAdviserActivity,
      handleCounselRequested,
      handleAskAdviserAgain,
      handleStopAdvisers,
      handleWeighCounsel,
      handleDismissCounsel,
      leadBusy,
      handleHandReview,
      handleDismissReview,
      handleJumpToRun,
      rewindByReplacementRunId,
      latestActiveRewindId,
      latestTopLevelRunId,
      undoingRewindId,
      eventsByRun,
      mountEventsByRunId,
      decisionsByRun,
      pendingPermissionsByRunId,
      primaryPendingDecisionId,
      agentById,
      agentNameById,
      profileNameById,
      skillPathByNamespacedName,
      knownFileRefs,
      activeMountSlugs,
      promptCatalog,
      isClosed,
      activeRun,
      handleRetryRun,
      handleStartEditFromHere,
      handleUndoRewind,
      handleOpenFilePreview,
      handleOpenToolOutputPreview,
      onOpenInspectorTool,
      editingTimelineIndex,
    ],
  );

  const hasActiveWorktreeMount = activeMounts.some((m) => m.mountMode !== "direct");
  const hasActiveDirectMount = activeMounts.some((m) => m.mountMode === "direct");
  const hadWorktreeMount = task.mounts.some((m) => m.mountMode !== "direct");
  const hadDirectMount = task.mounts.some((m) => m.mountMode === "direct");

  const archiveButtonTooltip = hasActiveWorktreeMount
    ? "Archive task and clean up temporary worktrees (branches preserved)"
    : hasActiveDirectMount
      ? "Archive task and release local repository lock (local files untouched)"
      : "Archive task and release workspace resources";

  const closedBannerText =
    task.status === "killed"
      ? "Task discarded. Temporary worktrees and task branches were removed."
      : hadWorktreeMount
        ? "Task archived. Temporary worktrees were cleaned up; task branches were preserved."
        : hadDirectMount
          ? "Task archived. Local repository lock and workspace resources were released."
          : "Task archived. Workspace resources were released.";

  async function handleClose(mode: "completed" | "killed", force = false) {
    setMenuOpen(false);
    setKillConfirmOpen(false);
    setClosing(true);
    setCloseWarning(null);
    setReopenNotice(null);
    try {
      await vaelApi.closeTask(task.id, mode, mode === "killed", force);
      deleteComposerDraft(task.id);
      openNewTaskDraft();
      onTaskClosed?.();
      await refreshTasks();
    } catch (err) {
      setCloseWarning({
        message: err instanceof Error ? err.message : String(err),
        dirty: err instanceof ApiError && Array.isArray(err.details?.dirtyMounts),
      });
    } finally {
      setClosing(false);
    }
  }

  async function handleReopen() {
    if (reopening) return;
    setMenuOpen(false);
    setReopening(true);
    setCloseWarning(null);
    setReopenNotice(null);
    try {
      const res = await vaelApi.reopenTask(task.id);
      await refreshTasks();
      const notes: string[] = [];
      for (const m of res.restoredMounts) {
        if (m.fallbackReason === "local_mount_in_use") {
          notes.push(`${m.mountSlug} switched to a worktree (local checkout in use)`);
        }
      }
      for (const s of res.skippedMounts as ReopenTaskSkippedMount[]) {
        if (s.reason === "branch_discarded") {
          notes.push(`${s.mountSlug} was not remounted (branch was discarded)`);
        } else if (s.reason === "branch_missing") {
          notes.push(`${s.mountSlug} was not remounted (branch no longer exists)`);
        } else if (s.reason === "node_offline") {
          notes.push(`${s.mountSlug} skipped (machine offline)`);
        } else if (s.reason === "repo_removed") {
          notes.push(`${s.mountSlug} skipped (repository removed)`);
        } else {
          notes.push(`${s.mountSlug} skipped (${s.message})`);
        }
      }
      if (notes.length > 0) {
        setReopenNotice(`Task reopened: ${notes.join("; ")}.`);
      }
    } catch (err) {
      setCloseWarning({
        message: err instanceof Error ? err.message : String(err),
        dirty: false,
      });
    } finally {
      setReopening(false);
    }
  }

  async function handleDeleteTask() {
    if (deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await vaelApi.deleteTask(task.id, { deleteBranches: true, force: true });
      deleteComposerDraft(task.id);
      setDeleteConfirmOpen(false);
      openNewTaskDraft();
      onTaskClosed?.();
      await refreshTasks();
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeleting(false);
    }
  }

  const activeRunFrontier = useMemo(() => {
    if (!activeRun) return null;
    const activeEvents = eventsByRun.get(activeRun.id) ?? EMPTY_EVENTS;
    const transcript =
      activeRun.transcript ??
      liveTranscripts[activeRun.id] ??
      buildTranscriptFromEvents(activeEvents, activeRun.summary ?? undefined);
    const activeBlocks = getTranscriptBlocks(transcript, activeRun.summary ?? undefined);
    const startedEvent = activeEvents.find((ev) => ev.type === "run.started");
    const hasPendingPermission = (pendingPermissionsByRunId.get(activeRun.id)?.length ?? 0) > 0;
    const hasPendingDecision = (decisionsByRun.get(activeRun.id) ?? EMPTY_DECISIONS).some(
      (d) => d.status === "pending",
    );
    return deriveRunLiveState({
      run: activeRun,
      blocks: activeBlocks,
      mountEventCount: (mountEventsByRunId.get(activeRun.id) ?? EMPTY_EVENTS).length,
      hasPendingPermission,
      hasPendingDecision,
      hasDeltaContext: startedEvent?.payload.hasDeltaContext === true,
    });
  }, [
    activeRun,
    eventsByRun,
    liveTranscripts,
    pendingPermissionsByRunId,
    decisionsByRun,
    mountEventsByRunId,
  ]);

  const renderedRunIds = new Set(task.runs.map((r) => r.id));
  const knownRunIds = new Set([
    ...task.runs.map((r) => r.id),
    ...(task.runIndex ?? []).map((r) => r.id),
  ]);
  // Surface a decision in the timeline tail only when it is still pending on an off-screen run,
  // or when it truly has no owning run anywhere in the task history. Resolved decisions from
  // earlier unloaded turns stay attached to their historical turn once paged in.
  const tailDecisions = task.decisions.filter((d) => {
    if (renderedRunIds.has(d.runId)) return false;
    if (d.status === "pending") return true;
    return !knownRunIds.has(d.runId) && !task.hasMoreRuns;
  });

  const hostStatusControl = showHeaderHost ? (
    <AdaptiveOverlay.Root
      open={hostPopoverOpen}
      onOpenChange={(open) => {
        setHostPopoverOpen(open);
        if (open) setHostActionError(null);
      }}
    >
      <AdaptiveOverlay.Trigger
        className={
          isNarrow ? `${styles.instrumentToolBtn} ${styles.mobileHostPill}` : styles.headerHostBtn
        }
        data-state={getMachineBeaconState(primaryNode)}
        title={
          primaryNode
            ? `Running on ${primaryNode.name} (${primaryNode.status})`
            : "Task machine is no longer linked"
        }
      >
        <span className={styles.machineDot} data-state={getMachineBeaconState(primaryNode)} />
        <span className={styles.headerHostName}>
          {primaryNode ? primaryNode.name : "Unlinked machine"}
        </span>
        <ChevronDown size={11} className={styles.headerHostChevron} />
      </AdaptiveOverlay.Trigger>
      <AdaptiveOverlay.Content
        title={primaryNode ? primaryNode.name : "Task machine"}
        side="bottom"
        align="start"
        sideOffset={6}
        className={styles.hostStatusPopup}
        initialFocus={skipTouchInitialFocus}
      >
        <div className={styles.hostStatusHead}>
          <span className={styles.hostStatusTitle}>
            <span className={styles.machineDot} data-state={getMachineBeaconState(primaryNode)} />
            <span>{primaryNode ? primaryNode.name : "Unlinked machine"}</span>
          </span>
          <span className={styles.hostStatusLabel}>
            {primaryNode
              ? primaryNode.status === "online"
                ? "Online"
                : primaryNode.status === "draining"
                  ? "Draining"
                  : "Offline"
              : "Unlinked"}
          </span>
        </div>

        {primaryNode ? (
          <div className={styles.hostStatusMeta}>
            <span>{getMachineTopologyLabel(primaryNode)}</span>
            <span className="mono">
              {primaryNode.os} {primaryNode.arch}
            </span>
          </div>
        ) : (
          <div className={styles.hostStatusNote}>
            The machine originally assigned to this task is no longer paired with this hub.
          </div>
        )}

        {primaryNode?.endpointUrl && (
          <div className={`${styles.hostStatusEndpoint} mono`}>{primaryNode.endpointUrl}</div>
        )}

        {(hostActionError || primaryNode?.lastError) && (
          <div className={styles.hostStatusError}>{hostActionError ?? primaryNode?.lastError}</div>
        )}

        <div className={styles.hostStatusActions}>
          {primaryNode &&
            primaryNode.status === "offline" &&
            primaryNode.connectionMode === "hub_outbound" && (
              <button
                type="button"
                className={ui.btn}
                style={{ padding: "4px 10px", fontSize: 12 }}
                disabled={reconnectingHost}
                onClick={() => void handleReconnectPrimaryHost()}
              >
                <RefreshCw size={12} />
                <span>{reconnectingHost ? "Reconnecting…" : "Reconnect"}</span>
              </button>
            )}
          <button
            type="button"
            className={`${ui.btn} ${ui.btnGhost}`}
            style={{ padding: "4px 8px", fontSize: 12 }}
            onClick={() => {
              setHostPopoverOpen(false);
              openSettings("nodes");
            }}
          >
            Open in Machines
          </button>
        </div>
      </AdaptiveOverlay.Content>
    </AdaptiveOverlay.Root>
  ) : null;

  const hasWorkspaceStrip = activeMounts.length > 0 || (!isClosed && repos.length > 0);
  const primaryMount = activeMounts[0] ?? null;
  const primaryMountRepo = primaryMount
    ? repos.find((r) => r.id === primaryMount.repoId || r.slug === primaryMount.mountSlug)
    : undefined;
  const primaryMountIsDirect = primaryMount?.mountMode === "direct";
  const primaryMountShortBase = primaryMount
    ? formatShortBaseRef(primaryMount.baseRef, primaryMountRepo?.defaultBranch)
    : "";
  const primaryMountIsCustomBase = Boolean(
    primaryMount &&
      !primaryMountIsDirect &&
      isNonDefaultBaseRef(primaryMount.baseRef, primaryMountRepo?.defaultBranch),
  );
  const mobileFocusedMount =
    typeof mobileWorkspaceMode === "object"
      ? (activeMounts.find((m) => m.mountSlug === mobileWorkspaceMode.mountSlug) ?? null)
      : activeMounts.length === 1 && mobileWorkspaceMode === "overview"
        ? (activeMounts[0] ?? null)
        : null;
  const mobileFocusedRepo = mobileFocusedMount
    ? repos.find(
        (r) => r.id === mobileFocusedMount.repoId || r.slug === mobileFocusedMount.mountSlug,
      )
    : undefined;
  const mobileShowingQuickMount =
    !isClosed && (mobileWorkspaceMode === "mount" || activeMounts.length === 0);

  function renderQuickMountContent(closePopover: () => void, onBack?: () => void) {
    if (quickMountBranchRepo) {
      return (
        <BranchPickerPanel
          repoRef={quickMountBranchRepo.id}
          repoLabel={quickMountBranchRepo.slug}
          nodeId={primaryNodeId ?? undefined}
          excludeTaskId={task.id}
          fetchRemote={quickMountFetchRemote}
          onFetchRemoteChange={setQuickMountFetchRemote}
          busy={Boolean(mountingSlug)}
          backLabel="Repositories"
          onBack={() => setQuickMountBranchRepo(null)}
          onSelect={(ref, opts) => {
            const slug = quickMountBranchRepo.slug;
            closePopover();
            setQuickMountBranchRepo(null);
            void handleQuickMountRepo(slug, {
              mountMode: "worktree",
              baseRef: ref,
              fetchRemote: opts.fetchRemote,
            });
          }}
          onClose={closePopover}
        />
      );
    }

    return (
      <>
        {onBack && (
          <div className={ws.mobileWorkspaceHead} style={{ marginBottom: 0 }}>
            <button type="button" className={ws.mobileWorkspaceBackBtn} onClick={onBack}>
              <ChevronLeft size={13} />
              <span>Workspace</span>
            </button>
          </div>
        )}
        <div className={ws.repoPickerSearch}>
          <Search size={12} color="var(--text-muted)" />
          <input
            type="text"
            className={ws.repoPickerSearchInput}
            placeholder="Search repos to mount..."
            value={quickMountSearch}
            onChange={(e) => setQuickMountSearch(e.target.value)}
          />
          {quickMountSearch && (
            <button
              type="button"
              className={styles.pickerSearchClear}
              aria-label="Clear search"
              onClick={() => setQuickMountSearch("")}
            >
              <X size={11} />
            </button>
          )}
        </div>
        <div className={ws.repoPickerScroll}>
          {filteredQuickMountRepos.length === 0 ? (
            <div className={ws.repoPickerEmpty}>No matching repositories.</div>
          ) : nodes.length >= 2 && primaryNode ? (
            <>
              {groupedQuickMountRepos.local.length > 0 && (
                <>
                  <div className={ws.repoPickerSection}>
                    <span>On {primaryNode.name}</span>
                    <span className="mono">{groupedQuickMountRepos.local.length}</span>
                  </div>
                  {groupedQuickMountRepos.local.map((r) => {
                    const isMounted = activeMountSlugs.includes(r.slug);
                    return (
                      <div key={r.id} className={ws.repoPickerRowWrap}>
                        <button
                          type="button"
                          className={ws.repoPickerItem}
                          style={{ flex: 1, minWidth: 0 }}
                          data-selected={isMounted ? "true" : "false"}
                          disabled={isMounted || Boolean(mountingSlug)}
                          onClick={() => {
                            closePopover();
                            void handleQuickMountRepo(r.slug);
                          }}
                        >
                          <span className={ws.repoPickerItemLeading}>
                            <span
                              className={ws.repoAvailDot}
                              data-kind="local"
                              aria-hidden="true"
                            />
                            <span className={ws.repoPickerItemText}>
                              <span className={`${ws.repoPickerItemName} mono`}>{r.slug}</span>
                              {r.summary && (
                                <span className={ws.repoPickerItemSub}>{r.summary}</span>
                              )}
                            </span>
                          </span>
                          {isMounted ? (
                            <Check size={12} color="var(--status-review)" />
                          ) : (
                            <Plus size={12} color="var(--text-muted)" />
                          )}
                        </button>
                        {!isMounted && (
                          <button
                            type="button"
                            className={ws.repoPickerBranchBtn}
                            disabled={Boolean(mountingSlug)}
                            title={`Choose base branch for ${r.slug}`}
                            aria-label={`Choose base branch for ${r.slug}`}
                            onClick={() => setQuickMountBranchRepo({ id: r.id, slug: r.slug })}
                          >
                            <GitBranch size={12} />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </>
              )}

              {groupedQuickMountRepos.remoteClone.length > 0 && (
                <>
                  <div className={ws.repoPickerSection}>
                    <span>Remote clone on {primaryNode.name}</span>
                    <span className="mono">{groupedQuickMountRepos.remoteClone.length}</span>
                  </div>
                  {groupedQuickMountRepos.remoteClone.map((r) => {
                    const isMounted = activeMountSlugs.includes(r.slug);
                    return (
                      <div key={r.id} className={ws.repoPickerRowWrap}>
                        <button
                          type="button"
                          className={ws.repoPickerItem}
                          style={{ flex: 1, minWidth: 0 }}
                          data-selected={isMounted ? "true" : "false"}
                          disabled={isMounted || Boolean(mountingSlug)}
                          onClick={() => {
                            closePopover();
                            void handleQuickMountRepo(r.slug);
                          }}
                        >
                          <span className={ws.repoPickerItemLeading}>
                            <span
                              className={ws.repoAvailDot}
                              data-kind="remote"
                              aria-hidden="true"
                            />
                            <span className={ws.repoPickerItemText}>
                              <span className={`${ws.repoPickerItemName} mono`}>{r.slug}</span>
                              {r.summary && (
                                <span className={ws.repoPickerItemSub}>{r.summary}</span>
                              )}
                            </span>
                          </span>
                          <span className={ws.repoPickerRight}>
                            {!isMounted && <span className={ws.repoAvailHint}>Clone remote</span>}
                            {isMounted ? (
                              <Check size={12} color="var(--status-review)" />
                            ) : (
                              <Plus size={12} color="var(--text-muted)" />
                            )}
                          </span>
                        </button>
                        {!isMounted && (
                          <button
                            type="button"
                            className={ws.repoPickerBranchBtn}
                            disabled={Boolean(mountingSlug)}
                            title={`Choose base branch for ${r.slug}`}
                            aria-label={`Choose base branch for ${r.slug}`}
                            onClick={() => setQuickMountBranchRepo({ id: r.id, slug: r.slug })}
                          >
                            <GitBranch size={12} />
                          </button>
                        )}
                      </div>
                    );
                  })}
                </>
              )}

              {groupedQuickMountRepos.otherLocalOnly.length > 0 && (
                <>
                  <div className={ws.repoPickerSection}>
                    <span>Only on other machines</span>
                    <span className="mono">{groupedQuickMountRepos.otherLocalOnly.length}</span>
                  </div>
                  <div className={ws.repoPickerNote}>
                    No remote URL — start a task on that machine to use them.
                  </div>
                  {groupedQuickMountRepos.otherLocalOnly.map(({ repo: r, ownerNodeName }) => {
                    const isMounted = activeMountSlugs.includes(r.slug);
                    return (
                      <div key={r.id} className={ws.repoPickerItemMuted}>
                        <span className={ws.repoPickerItemLeading}>
                          <span className={ws.repoAvailDot} data-kind="other" aria-hidden="true" />
                          <span className={ws.repoPickerItemText}>
                            <span className={`${ws.repoPickerItemName} mono`}>{r.slug}</span>
                            {r.summary && <span className={ws.repoPickerItemSub}>{r.summary}</span>}
                          </span>
                        </span>
                        <span className={ws.repoPickerRight}>
                          <span className={ws.repoAvailHint}>{ownerNodeName}</span>
                          {isMounted && <Check size={12} color="var(--status-review)" />}
                        </span>
                      </div>
                    );
                  })}
                </>
              )}
            </>
          ) : (
            filteredQuickMountRepos.map((r) => {
              const isMounted = activeMountSlugs.includes(r.slug);
              return (
                <div key={r.id} className={ws.repoPickerRowWrap}>
                  <button
                    type="button"
                    className={ws.repoPickerItem}
                    style={{ flex: 1, minWidth: 0 }}
                    data-selected={isMounted ? "true" : "false"}
                    disabled={isMounted || Boolean(mountingSlug)}
                    onClick={() => {
                      closePopover();
                      void handleQuickMountRepo(r.slug);
                    }}
                  >
                    <span className={ws.repoPickerItemText}>
                      <span className={`${ws.repoPickerItemName} mono`}>{r.slug}</span>
                      {r.summary && <span className={ws.repoPickerItemSub}>{r.summary}</span>}
                    </span>
                    {isMounted ? (
                      <Check size={12} color="var(--status-review)" />
                    ) : (
                      <Plus size={12} color="var(--text-muted)" />
                    )}
                  </button>
                  {!isMounted && (
                    <button
                      type="button"
                      className={ws.repoPickerBranchBtn}
                      disabled={Boolean(mountingSlug)}
                      title={`Choose base branch for ${r.slug}`}
                      aria-label={`Choose base branch for ${r.slug}`}
                      onClick={() => setQuickMountBranchRepo({ id: r.id, slug: r.slug })}
                    >
                      <GitBranch size={12} />
                    </button>
                  )}
                </div>
              );
            })
          )}
        </div>

        <div className={ws.repoPickerFooter}>
          <button
            type="button"
            className={ws.repoPickerItem}
            style={{ color: "var(--text-secondary)", fontSize: 11.5 }}
            onClick={() => {
              closePopover();
              setMountFetchRemote(settings.fetchRemoteOnMount);
              setMountDialogError(null);
              setMountOpen(true);
            }}
          >
            Mount by Git URL or custom ref...
          </button>
        </div>
      </>
    );
  }

  return (
    <div className={styles.threadShell}>
      {/* Two-Tier Precision Instrument Header */}
      <header className={styles.threadHeader}>
        <div className={styles.threadHeaderTop} data-titlebar-drag="true">
          <div className={styles.headerIdentity}>
            {sidebarCollapsed && (
              <button
                type="button"
                className={layout.sidebarToggleBtn}
                title="Show sidebar (⌘B)"
                aria-label="Show sidebar"
                onClick={onToggleSidebar}
              >
                <PanelLeft size={15} />
                {hasSidebarAlert && (
                  <span
                    className={layout.sidebarToggleDot}
                    data-tone={sidebarAlertTone ?? undefined}
                    aria-hidden="true"
                  />
                )}
              </button>
            )}

            {editingTitle ? (
              <div className={styles.titleGroup}>
                <input
                  ref={titleInputRef}
                  className={ui.input}
                  style={{ maxWidth: 460, padding: "3px 8px", fontSize: 14.5, fontWeight: 600 }}
                  value={titleDraft}
                  onChange={(e) => {
                    titleDirtyRef.current = true;
                    setTitleDraft(e.target.value);
                  }}
                  onBlur={() => void commitTitle()}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void commitTitle();
                    if (e.key === "Escape") {
                      titleDirtyRef.current = false;
                      setTitleDraft(task.title);
                      setEditingTitle(false);
                    }
                  }}
                />
                {settings.utilityModel.mode !== "off" && (
                  <button
                    type="button"
                    className={styles.titleActionBtn}
                    data-visible="true"
                    disabled={regeneratingTitle}
                    title="Regenerate task title automatically"
                    aria-label="Regenerate task title"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => void handleRegenerateTitle()}
                  >
                    <Sparkles size={13} className={regeneratingTitle ? "spin" : undefined} />
                  </button>
                )}
              </div>
            ) : (
              <div className={styles.titleGroup}>
                <button
                  type="button"
                  className={styles.titleButton}
                  title={isNarrow ? task.title : "Click to rename task"}
                  onClick={() => {
                    if (!isCoarsePointerDevice()) {
                      startEditingTitle();
                    }
                  }}
                >
                  {task.title}
                </button>
                {!isCompact && settings.utilityModel.mode !== "off" && (
                  <button
                    type="button"
                    className={styles.titleActionBtn}
                    data-visible={regeneratingTitle ? "true" : undefined}
                    disabled={regeneratingTitle}
                    title="Regenerate task title automatically"
                    aria-label="Regenerate task title"
                    onClick={() => void handleRegenerateTitle()}
                  >
                    <Sparkles size={13} className={regeneratingTitle ? "spin" : undefined} />
                  </button>
                )}
              </div>
            )}

            {!isNarrow && hostStatusControl}
          </div>

          <div className={styles.headerActions}>
            {!isCompact && (
              <>
                <button
                  type="button"
                  className={`${styles.headerToolBtn} ${styles.headerDesktopViewBtn}`}
                  data-active={terminalOpen ? "true" : "false"}
                  disabled={!terminalSupported}
                  title={
                    terminalSupported
                      ? "Toggle terminal (Ctrl+`)"
                      : `${primaryNode?.name ?? "This machine"} does not support interactive terminals (missing terminal.pty.v1)`
                  }
                  onClick={onToggleTerminal}
                >
                  <Terminal size={13.5} />
                  <span className={styles.headerBtnLabel}>Terminal</span>
                  {runningTerminalCount > 0 && (
                    <span className={styles.headerBtnCount}>{runningTerminalCount}</span>
                  )}
                </button>

                <button
                  type="button"
                  className={`${styles.headerToolBtn} ${styles.headerDesktopViewBtn}`}
                  data-active={inspectorOpen ? "true" : "false"}
                  title={inspectorOpen ? "Hide side panel" : "Show side panel"}
                  onClick={onToggleInspector}
                >
                  <PanelRight size={13.5} />
                  <span className={styles.headerBtnLabel}>Panel</span>
                  {inspectorTabs.length > 0 && (
                    <span className={styles.headerBtnCount}>{inspectorTabs.length}</span>
                  )}
                </button>

                <span className={styles.headerDivider} aria-hidden="true" />
              </>
            )}

            {!isClosed ? (
              <button
                type="button"
                className={`${styles.headerToolBtn} ${styles.headerArchiveBtn}`}
                title={archiveButtonTooltip}
                aria-label="Archive task"
                disabled={closing}
                onClick={() => void handleClose("completed")}
              >
                <Archive size={14} className={styles.headerArchiveIcon} />
                <span className={styles.headerBtnLabel}>
                  {closing ? "Archiving..." : "Archive"}
                </span>
              </button>
            ) : (
              <button
                type="button"
                className={`${styles.headerToolBtn} ${styles.headerArchiveBtn}`}
                title="Reopen task and restore workspace"
                aria-label="Reopen task"
                disabled={reopening}
                onClick={() => void handleReopen()}
              >
                <RotateCcw size={13.5} className={styles.headerArchiveIcon} />
                <span className={styles.headerBtnLabel}>
                  {reopening ? "Reopening..." : "Reopen"}
                </span>
              </button>
            )}

            <AdaptiveOverlay.Root open={menuOpen} onOpenChange={setMenuOpen}>
              <AdaptiveOverlay.Trigger
                className={styles.headerIconBtn}
                aria-label="More task actions"
              >
                <MoreHorizontal size={15} />
              </AdaptiveOverlay.Trigger>
              <AdaptiveOverlay.Content
                title="Task actions"
                side="bottom"
                align="end"
                sideOffset={6}
                className={prim.menuPopup}
                style={{ minWidth: 204 }}
                initialFocus={skipTouchInitialFocus}
              >
                <button
                  type="button"
                  className={prim.menuItem}
                  onClick={() => {
                    handleCopyTaskLink();
                    setMenuOpen(false);
                  }}
                >
                  <span className={ui.row} style={{ gap: 8 }}>
                    {copiedTaskLink ? (
                      <Check size={13} color="var(--accent-interactive)" />
                    ) : (
                      <Link2 size={13} />
                    )}
                    {copiedTaskLink ? "Task link copied" : "Copy task link"}
                  </span>
                </button>
                <button
                  type="button"
                  className={prim.menuItem}
                  onClick={() => {
                    setMenuOpen(false);
                    startEditingTitle();
                  }}
                >
                  <span className={ui.row} style={{ gap: 8 }}>
                    <Pencil size={13} /> Rename task
                  </span>
                </button>
                {settings.utilityModel.mode !== "off" && (
                  <button
                    type="button"
                    className={prim.menuItem}
                    disabled={regeneratingTitle}
                    onClick={() => {
                      setMenuOpen(false);
                      void handleRegenerateTitle();
                    }}
                  >
                    <span className={ui.row} style={{ gap: 8 }}>
                      <Sparkles size={13} className={regeneratingTitle ? "spin" : undefined} />
                      {regeneratingTitle ? "Regenerating title..." : "Regenerate title"}
                    </span>
                  </button>
                )}
                {!isClosed ? (
                  <button
                    type="button"
                    className={prim.menuItem}
                    onClick={() => {
                      setMenuOpen(false);
                      setMountOpen(true);
                    }}
                  >
                    <span className={ui.row} style={{ gap: 8 }}>
                      <Plus size={13} /> Mount repository
                    </span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className={prim.menuItem}
                    disabled={reopening}
                    onClick={() => void handleReopen()}
                  >
                    <span className={ui.row} style={{ gap: 8 }}>
                      <RotateCcw size={13} /> {reopening ? "Reopening..." : "Reopen task"}
                    </span>
                  </button>
                )}
                <div
                  style={{
                    height: 1,
                    background: "var(--border-hairline)",
                    margin: "4px 6px",
                  }}
                />
                {!isClosed && hasActiveWorktreeMount && (
                  <button
                    type="button"
                    className={prim.menuItem}
                    style={{ color: "var(--status-failed)" }}
                    disabled={closing}
                    onClick={() => {
                      setMenuOpen(false);
                      setKillConfirmOpen(true);
                    }}
                  >
                    <span className={ui.row} style={{ gap: 8 }}>
                      <ArchiveX size={13} /> Discard worktrees &amp; archive
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  className={prim.menuItem}
                  style={{ color: "var(--status-failed)" }}
                  onClick={() => {
                    setMenuOpen(false);
                    setDeleteError(null);
                    setDeleteConfirmOpen(true);
                  }}
                >
                  <span className={ui.row} style={{ gap: 8 }}>
                    <Trash2 size={13} /> Delete task
                  </span>
                </button>
              </AdaptiveOverlay.Content>
            </AdaptiveOverlay.Root>
          </div>
        </div>

        {/* Hairline Instrument Bar: Unified Workspace Context + Workbench Views */}
        <div
          className={styles.threadInstrumentBar}
          data-mobile-only={hasWorkspaceStrip ? "false" : "true"}
        >
          {/* Mobile Unified Workspace Context Anchor */}
          {hasWorkspaceStrip && (
            <>
              <AdaptiveOverlay.Root
                open={mobileWorkspaceOpen}
                onOpenChange={(open) => {
                  setMobileWorkspaceOpen(open);
                  if (open) {
                    setQuickMountFetchRemote(settings.fetchRemoteOnMount);
                    setMobileWorkspaceMode(activeMounts.length === 0 ? "mount" : "overview");
                    setMobileWorkspaceRetargeting(false);
                  } else {
                    setQuickMountSearch("");
                    setQuickMountBranchRepo(null);
                    setMobileWorkspaceMode("overview");
                    setMobileWorkspaceRetargeting(false);
                  }
                }}
              >
                <AdaptiveOverlay.Trigger
                  className={ws.mobileWorkspaceAnchor}
                  data-empty={activeMounts.length === 0 ? "true" : "false"}
                  title={
                    primaryMount
                      ? activeMounts.length > 1
                        ? `${activeMounts.length} mounted repositories`
                        : primaryMountIsDirect
                          ? `Local directory (${primaryMount.worktreePath}) — branch ${primaryMount.branchName}`
                          : `Worktree branch ${primaryMount.branchName} — based on ${primaryMount.baseRef}`
                      : "Mount repository"
                  }
                >
                  {primaryMount ? (
                    <>
                      <span className={ws.mountLiveDot} aria-hidden="true" />
                      <span className={`${ws.mountSlugGroup} mono`}>
                        <span>{primaryMount.mountSlug}</span>
                        {primaryMountIsDirect ? (
                          <span className={ws.mountBaseTag} data-custom-base="false">
                            <span className={ws.mountSlash}>/</span>
                            {primaryMount.branchName && primaryMount.branchName !== "HEAD"
                              ? primaryMount.branchName
                              : "local"}
                          </span>
                        ) : (
                          primaryMountShortBase && (
                            <span
                              className={ws.mountBaseTag}
                              data-custom-base={primaryMountIsCustomBase ? "true" : "false"}
                            >
                              <span className={ws.mountSlash}>/</span>
                              {primaryMountShortBase}
                            </span>
                          )
                        )}
                      </span>
                      {activeMounts.length > 1 && (
                        <span className={ws.mobileWorkspaceMore}>+{activeMounts.length - 1}</span>
                      )}
                      <ChevronDown size={11} className={ws.mobileWorkspaceChevron} />
                    </>
                  ) : (
                    <>
                      <Plus size={12} />
                      <span>Mount</span>
                    </>
                  )}
                </AdaptiveOverlay.Trigger>
                <AdaptiveOverlay.Content
                  title={
                    mobileShowingQuickMount
                      ? quickMountBranchRepo
                        ? `Base branch · ${quickMountBranchRepo.slug}`
                        : "Mount repository"
                      : mobileFocusedMount
                        ? mobileWorkspaceRetargeting
                          ? `Switch branch · ${mobileFocusedMount.mountSlug}`
                          : mobileFocusedMount.mountSlug
                        : "Workspace"
                  }
                  side="bottom"
                  align="start"
                  sideOffset={6}
                  className={
                    mobileShowingQuickMount || mobileWorkspaceRetargeting
                      ? ws.repoPickerPopup
                      : prim.menuPopup
                  }
                  initialFocus={skipTouchInitialFocus}
                  style={
                    mobileShowingQuickMount && quickMountBranchRepo
                      ? { width: "auto", maxHeight: "none" }
                      : mobileWorkspaceRetargeting
                        ? { width: "auto", maxHeight: "none" }
                        : mobileShowingQuickMount
                          ? undefined
                          : { minWidth: 268, maxWidth: 340 }
                  }
                >
                  {mobileShowingQuickMount ? (
                    renderQuickMountContent(
                      () => setMobileWorkspaceOpen(false),
                      activeMounts.length > 0
                        ? () => setMobileWorkspaceMode("overview")
                        : undefined,
                    )
                  ) : mobileFocusedMount ? (
                    <>
                      <MountedRepoActions
                        key={mobileFocusedMount.id}
                        taskId={task.id}
                        mount={mobileFocusedMount}
                        defaultBranch={mobileFocusedRepo?.defaultBranch}
                        defaultFetchRemote={settings.fetchRemoteOnMount}
                        isClosed={isClosed}
                        unmounting={unmountingSlug === mobileFocusedMount.mountSlug}
                        backLabel={activeMounts.length > 1 ? "Workspace" : undefined}
                        onBack={
                          activeMounts.length > 1
                            ? () => {
                                setMobileWorkspaceRetargeting(false);
                                setMobileWorkspaceMode("overview");
                              }
                            : undefined
                        }
                        onViewChange={(v) => setMobileWorkspaceRetargeting(v === "retarget")}
                        onFocusScope={() =>
                          setPreferredCwdScope(`repos/${mobileFocusedMount.mountSlug}`)
                        }
                        onInspectDiff={() => onOpenInspectorTool("diff")}
                        onUnmount={() => void handleUnmountRepo(mobileFocusedMount.mountSlug)}
                        onRetargeted={() => void refreshTasks()}
                        onClose={() => setMobileWorkspaceOpen(false)}
                      />
                      {!mobileWorkspaceRetargeting && activeMounts.length === 1 && !isClosed && (
                        <>
                          {relatedSuggestions.length > 0 && (
                            <>
                              <div className={ws.mobileWorkspaceDivider} />
                              <div className={ws.mobileWorkspaceSection}>Related repos</div>
                              {relatedSuggestions.map((sug) => {
                                const isMounting = mountingSlug === sug.repo.slug;
                                return (
                                  <button
                                    key={sug.repo.id}
                                    type="button"
                                    className={prim.menuItem}
                                    disabled={Boolean(mountingSlug)}
                                    onClick={() => {
                                      setMobileWorkspaceOpen(false);
                                      void handleQuickMountRepo(sug.repo.slug);
                                    }}
                                  >
                                    <span className={ui.row} style={{ gap: 7 }}>
                                      <Plus size={12} color="var(--text-muted)" />
                                      <span className="mono">
                                        {isMounting
                                          ? `Mounting ${sug.repo.slug}...`
                                          : sug.repo.slug}
                                      </span>
                                    </span>
                                    {!isMounting && (
                                      <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                                        {sug.badgeText}
                                      </span>
                                    )}
                                  </button>
                                );
                              })}
                            </>
                          )}
                          <div className={ws.mobileWorkspaceDivider} />
                          <button
                            type="button"
                            className={prim.menuItem}
                            onClick={() => setMobileWorkspaceMode("mount")}
                          >
                            <span className={ui.row} style={{ gap: 8 }}>
                              <Plus size={12} /> Mount repository…
                            </span>
                          </button>
                        </>
                      )}
                    </>
                  ) : (
                    <>
                      <div className={ws.mobileWorkspaceSection}>
                        Mounted repositories ({activeMounts.length})
                      </div>
                      {activeMounts.map((m) => {
                        const repoRec = repos.find(
                          (r) => r.id === m.repoId || r.slug === m.mountSlug,
                        );
                        const mDirect = m.mountMode === "direct";
                        const mBase = formatShortBaseRef(m.baseRef, repoRec?.defaultBranch);
                        const mCustom =
                          !mDirect && isNonDefaultBaseRef(m.baseRef, repoRec?.defaultBranch);
                        const runningWorker = task.runs.find(
                          (r) =>
                            (r.status === "running" || r.status === "starting") &&
                            r.cwdScope === `repos/${m.mountSlug}`,
                        );
                        return (
                          <button
                            key={m.id}
                            type="button"
                            className={prim.menuItem}
                            onClick={() => setMobileWorkspaceMode({ mountSlug: m.mountSlug })}
                          >
                            <span className={ui.row} style={{ gap: 7, minWidth: 0 }}>
                              <span className={ws.mountLiveDot} aria-hidden="true" />
                              <span className={`${ws.mountSlugGroup} mono`}>
                                <span>{m.mountSlug}</span>
                                {mDirect ? (
                                  <span className={ws.mountBaseTag} data-custom-base="false">
                                    <span className={ws.mountSlash}>/</span>
                                    {m.branchName && m.branchName !== "HEAD"
                                      ? m.branchName
                                      : "local"}
                                  </span>
                                ) : (
                                  mBase && (
                                    <span
                                      className={ws.mountBaseTag}
                                      data-custom-base={mCustom ? "true" : "false"}
                                    >
                                      <span className={ws.mountSlash}>/</span>
                                      {mBase}
                                    </span>
                                  )
                                )}
                              </span>
                              {runningWorker?.alias && (
                                <span className={ws.mountWorkerTag}>{runningWorker.alias}</span>
                              )}
                            </span>
                            <ChevronRight size={12} color="var(--text-muted)" />
                          </button>
                        );
                      })}
                      {!isClosed && relatedSuggestions.length > 0 && (
                        <>
                          <div className={ws.mobileWorkspaceDivider} />
                          <div className={ws.mobileWorkspaceSection}>Related repos</div>
                          {relatedSuggestions.map((sug) => {
                            const isMounting = mountingSlug === sug.repo.slug;
                            return (
                              <button
                                key={sug.repo.id}
                                type="button"
                                className={prim.menuItem}
                                disabled={Boolean(mountingSlug)}
                                onClick={() => {
                                  setMobileWorkspaceOpen(false);
                                  void handleQuickMountRepo(sug.repo.slug);
                                }}
                              >
                                <span className={ui.row} style={{ gap: 7 }}>
                                  <Plus size={12} color="var(--text-muted)" />
                                  <span className="mono">
                                    {isMounting ? `Mounting ${sug.repo.slug}...` : sug.repo.slug}
                                  </span>
                                </span>
                                {!isMounting && (
                                  <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                                    {sug.badgeText}
                                  </span>
                                )}
                              </button>
                            );
                          })}
                        </>
                      )}
                      {!isClosed && (
                        <>
                          <div className={ws.mobileWorkspaceDivider} />
                          <button
                            type="button"
                            className={prim.menuItem}
                            onClick={() => setMobileWorkspaceMode("mount")}
                          >
                            <span className={ui.row} style={{ gap: 8 }}>
                              <Plus size={12} /> Mount repository…
                            </span>
                          </button>
                        </>
                      )}
                    </>
                  )}
                </AdaptiveOverlay.Content>
              </AdaptiveOverlay.Root>
              <span className={styles.instrumentDivider} aria-hidden="true" />
            </>
          )}

          {/* Mobile Flat Workbench Tool Rail (Host / Diff / Files / Terminal / Turns) */}
          <nav className={styles.mobileQuickBar} aria-label="Task quick views">
            {isNarrow && hostStatusControl}
            <button
              type="button"
              className={styles.instrumentToolBtn}
              data-active={activeInspectorTool === "diff" ? "true" : "false"}
              onClick={() => onOpenInspectorTool("diff")}
            >
              <span>Diff</span>
              {diffKnownPaths.length > 0 && (
                <span className={styles.instrumentCount}>{diffKnownPaths.length}</span>
              )}
            </button>
            <button
              type="button"
              className={styles.instrumentToolBtn}
              data-active={activeInspectorTool === "files" ? "true" : "false"}
              onClick={() => onOpenInspectorTool("files")}
            >
              <span>Files</span>
            </button>
            <button
              type="button"
              className={styles.instrumentToolBtn}
              data-active={terminalOpen ? "true" : "false"}
              disabled={!terminalSupported}
              title={
                terminalSupported
                  ? "Toggle terminal"
                  : `${primaryNode?.name ?? "This machine"} does not support interactive terminals (missing terminal.pty.v1)`
              }
              onClick={onToggleTerminal}
            >
              <span>Terminal</span>
              {runningTerminalCount > 0 && (
                <span className={styles.instrumentCount}>{runningTerminalCount}</span>
              )}
            </button>
            {(scrubberItems.length > 1 || hasMoreRuns) && (
              <button
                type="button"
                className={styles.instrumentToolBtn}
                data-active={turnsHistoryOpen ? "true" : "false"}
                onClick={() => setTurnsHistoryOpen(true)}
              >
                <span>Turns</span>
                <span className={styles.instrumentCount}>
                  {task.totalRuns ?? scrubberItems.length}
                </span>
              </button>
            )}
          </nav>

          {/* Desktop Live Multi-Repo Workspace Strip (flat inline, zero pills) */}
          {hasWorkspaceStrip && (
            <div className={ws.workspaceStrip}>
              {activeMounts.map((m) => {
                const runningWorker = task.runs.find(
                  (r) =>
                    (r.status === "running" || r.status === "starting") &&
                    r.cwdScope === `repos/${m.mountSlug}`,
                );
                const repoRecord = repos.find((r) => r.id === m.repoId || r.slug === m.mountSlug);
                return (
                  <MountedRepoChip
                    key={m.id}
                    taskId={task.id}
                    mount={m}
                    defaultBranch={repoRecord?.defaultBranch}
                    defaultFetchRemote={settings.fetchRemoteOnMount}
                    runningWorkerAlias={runningWorker?.alias ?? null}
                    isClosed={isClosed}
                    unmounting={unmountingSlug === m.mountSlug}
                    onFocusScope={() => setPreferredCwdScope(`repos/${m.mountSlug}`)}
                    onInspectDiff={() => onOpenInspectorTool("diff")}
                    onUnmount={() => void handleUnmountRepo(m.mountSlug)}
                    onRetargeted={() => void refreshTasks()}
                  />
                );
              })}

              {/* Dashed Ghost Neighbor Suggestions from Compounding Memory */}
              {!isClosed &&
                relatedSuggestions.map((sug) => {
                  const isMounting = mountingSlug === sug.repo.slug;
                  return (
                    <button
                      key={sug.repo.id}
                      type="button"
                      className={`${ws.ghostRepoChip} ${ws.workspaceGhostChip}`}
                      disabled={Boolean(mountingSlug)}
                      title={`Mount related repository ${sug.repo.slug} (${sug.badgeText})`}
                      onClick={() => void handleQuickMountRepo(sug.repo.slug)}
                    >
                      <Plus size={11} />
                      <span className="mono">
                        {isMounting ? `Mounting ${sug.repo.slug}...` : sug.repo.slug}
                      </span>
                      {!isMounting && <span className={ws.ghostRepoMeta}>{sug.badgeText}</span>}
                    </button>
                  );
                })}

              {/* Quick + Mount Adaptive Overlay */}
              {!isClosed && (
                <AdaptiveOverlay.Root
                  open={quickMountOpen}
                  onOpenChange={(open) => {
                    setQuickMountOpen(open);
                    if (open) {
                      setQuickMountFetchRemote(settings.fetchRemoteOnMount);
                    } else {
                      setQuickMountSearch("");
                      setQuickMountBranchRepo(null);
                    }
                  }}
                >
                  <AdaptiveOverlay.Trigger className={ws.stripActionBtn}>
                    <Plus size={12} />
                    <span>{activeMounts.length === 0 ? "Mount repo" : "Mount"}</span>
                  </AdaptiveOverlay.Trigger>
                  <AdaptiveOverlay.Content
                    title={
                      quickMountBranchRepo
                        ? `Base branch · ${quickMountBranchRepo.slug}`
                        : "Mount repository"
                    }
                    side="bottom"
                    align="start"
                    sideOffset={6}
                    className={ws.repoPickerPopup}
                    initialFocus={skipTouchInitialFocus}
                    style={quickMountBranchRepo ? { width: "auto", maxHeight: "none" } : undefined}
                  >
                    {renderQuickMountContent(() => setQuickMountOpen(false))}
                  </AdaptiveOverlay.Content>
                </AdaptiveOverlay.Root>
              )}
            </div>
          )}
        </div>
        <FrontierSyncIndicator context="conversation" />
      </header>

      {/* Editorial Conversation Timeline */}
      <div ref={timelineViewportRef} className={styles.timelineViewport}>
        <TimelineScrubber
          items={detailLoaded ? scrubberItems : []}
          viewportRef={timelineViewportRef}
          visibleRunIds={visibleRunIds}
          onSelectRun={handleJumpToRun}
          hasMoreEarlier={detailLoaded && hasMoreRuns}
          earlierCount={earlierTopLevelCount}
          loadingEarlier={loadingOlderRuns}
          onLoadEarlier={() => {
            void handleLoadOlder();
          }}
        />
        <div
          ref={timelineScrollRef}
          className={styles.timelineScroll}
          onScroll={handleTimelineScroll}
        >
          <div ref={timelineInnerRef} className={styles.timelineInner}>
            <div className={styles.timelineTop}>
              {detailLoaded && hasMoreRuns && (
                <div className={styles.loadEarlierRow}>
                  <button
                    type="button"
                    className={styles.loadEarlierBtn}
                    disabled={loadingOlderRuns}
                    onClick={() => void handleLoadOlder()}
                  >
                    <ChevronUp size={13} />
                    {loadingOlderRuns
                      ? "Loading earlier turns…"
                      : remainingOlderCount > 0
                        ? `Load earlier turns (${remainingOlderCount} more)`
                        : "Load earlier turns"}
                  </button>
                </div>
              )}
            </div>

            {!detailLoaded ? (
              detailError ? (
                <div className={styles.timelineLoadError} role="alert">
                  <div className={styles.timelineLoadErrorBody}>
                    <div className={styles.timelineLoadErrorTitle}>
                      <AlertCircle size={14} color="var(--status-failed)" />
                      <span>Couldn&apos;t load conversation</span>
                    </div>
                    <p className={styles.timelineLoadErrorDesc}>
                      The hub request failed or timed out. Check your connection and try again.
                    </p>
                  </div>
                  <button
                    type="button"
                    className={ui.btn}
                    onClick={() => void hydrateTask(task.id, { force: true })}
                  >
                    <RefreshCw size={12.5} />
                    <span>Retry</span>
                  </button>
                </div>
              ) : (
                <div
                  className={styles.timelineSkeleton}
                  role="status"
                  aria-live="polite"
                  aria-label="Loading conversation"
                >
                  <div className={styles.timelineSkelStatus}>
                    <span className={styles.timelineSkelTrack} aria-hidden="true">
                      <span className={styles.timelineSkelSweep} />
                    </span>
                    <span>Loading conversation</span>
                  </div>

                  <div className={styles.timelineSkelCanvas} aria-hidden="true">
                    {/* Ghost Turn 1: User Prompt + Editorial Work Spine + Response Prose */}
                    <div className={styles.timelineSkelTurn}>
                      <div className={styles.timelineSkelUserCard}>
                        <span className={styles.timelineSkelBar} style={{ width: "76%" }} />
                        <span className={styles.timelineSkelBar} style={{ width: "42%" }} />
                      </div>

                      <div className={styles.timelineSkelSpine}>
                        <span className={styles.timelineSkelMetaBar} style={{ width: "38%" }} />
                        <span className={styles.timelineSkelMetaBar} style={{ width: "26%" }} />
                      </div>

                      <div className={styles.timelineSkelProse}>
                        <span className={styles.timelineSkelBar} style={{ width: "92%" }} />
                        <span className={styles.timelineSkelBar} style={{ width: "84%" }} />
                        <span className={styles.timelineSkelBar} style={{ width: "58%" }} />
                      </div>
                    </div>

                    {/* Ghost Turn 2: Fades softly into canvas */}
                    <div className={styles.timelineSkelTurn}>
                      <div className={styles.timelineSkelUserCard}>
                        <span className={styles.timelineSkelBar} style={{ width: "56%" }} />
                      </div>

                      <div className={styles.timelineSkelProse}>
                        <span className={styles.timelineSkelBar} style={{ width: "88%" }} />
                        <span className={styles.timelineSkelBar} style={{ width: "64%" }} />
                      </div>
                    </div>
                  </div>
                </div>
              )
            ) : timelineItems.length === 0 ? (
              <div style={{ padding: "12px 0", color: "var(--text-secondary)", fontSize: 13.5 }}>
                {task.specMd ? (
                  <MarkdownView
                    content={task.specMd}
                    taskId={task.id}
                    onOpenFile={handleOpenFilePreview}
                    knownFileRefs={knownFileRefs}
                    mountedSlugs={activeMountSlugs}
                  />
                ) : (
                  <span>Send a message below to launch the agent in this workspace.</span>
                )}
              </div>
            ) : (
              <ChunkedTimeline
                chunks={timelineChunks}
                scrollRef={timelineScrollRef}
                pinnedChunkIds={pinnedChunkIds}
                renderItem={renderTimelineItem}
              />
            )}

            <div className={styles.timelineTail}>
              {tailDecisions.map((d) => (
                <DecisionCard
                  key={d.id}
                  decision={d}
                  isPrimaryPending={d.id === primaryPendingDecisionId}
                />
              ))}

              {taskPermissions.map((perm) => {
                const owningRun = task.runs.find((r) => r.id === perm.runId);
                return (
                  <PermissionApprovalCard
                    key={perm.requestId}
                    request={perm}
                    canSwitchToFullAuto={!owningRun?.readOnly}
                  />
                );
              })}

              {closeWarning && (
                <div className={ui.decisionCard}>
                  <div className={ui.rowBetween}>
                    <strong style={{ fontSize: 13.5 }}>
                      {closeWarning.dirty ? "Uncommitted changes detected" : "Action failed"}
                    </strong>
                    <button
                      type="button"
                      className={`${ui.btn} ${ui.btnGhost}`}
                      style={{ padding: "3px 8px", fontSize: 12 }}
                      onClick={() => setCloseWarning(null)}
                    >
                      Dismiss
                    </button>
                  </div>
                  <span style={{ fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.5 }}>
                    {closeWarning.message}
                  </span>
                  {closeWarning.dirty && (
                    <div className={ui.row}>
                      <button
                        type="button"
                        className={`${ui.btn} ${ui.btnPrimary}`}
                        onClick={() => {
                          setCloseWarning(null);
                          onOpenInspectorTool("diff");
                        }}
                      >
                        Review diff
                      </button>
                      <button
                        type="button"
                        className={`${ui.btn} ${ui.btnDanger}`}
                        disabled={closing}
                        onClick={() => void handleClose("completed", true)}
                      >
                        Discard uncommitted &amp; archive
                      </button>
                    </div>
                  )}
                </div>
              )}

              {reopenNotice && (
                <div className={styles.closedBanner} style={{ marginTop: 6 }}>
                  <span>{reopenNotice}</span>
                  <button
                    type="button"
                    className={`${ui.btn} ${ui.btnGhost}`}
                    style={{ padding: "3px 8px", fontSize: 12, flexShrink: 0 }}
                    onClick={() => setReopenNotice(null)}
                  >
                    Dismiss
                  </button>
                </div>
              )}

              <div ref={bottomRef} />
            </div>
          </div>
        </div>

        <AnimatePresence>
          {showScrollToBottom &&
            (activeRun && activeRunFrontier ? (
              <LiveFrontierPill
                key="live-frontier-pill"
                label={activeRunFrontier.frontierLabel}
                tone={activeRunFrontier.tone === "blocked" ? "blocked" : "live"}
                blockedReason={activeRunFrontier.blockedReason}
                startedAt={activeRun.startedAt}
                createdAt={activeRun.createdAt}
                paused={activeRunFrontier.tone === "blocked"}
                onClick={() => enterFollowing()}
              />
            ) : (
              <div key="scroll-to-bottom-pill" className={styles.scrollToBottomAnchor}>
                <m.button
                  type="button"
                  className={styles.scrollToBottomBtn}
                  data-unread={hasUnreadBelow ? "true" : "false"}
                  aria-label="Scroll to latest message"
                  title="Scroll to latest message"
                  initial={{ opacity: 0, y: 12, scale: 0.92 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: 10, scale: 0.92 }}
                  transition={VAEL_SPRING_SNAPPY}
                  onClick={() => enterFollowing()}
                >
                  {hasUnreadBelow && (
                    <span className={styles.scrollToBottomDot} aria-hidden="true" />
                  )}
                  <ArrowDown size={14} />
                </m.button>
              </div>
            ))}
        </AnimatePresence>
      </div>

      {/* Pinned Bottom Composer */}
      <ComposerDock
        editing={Boolean(editingTurn)}
        className={styles.composerDock}
        innerClassName={styles.composerDockInner}
      >
        {isClosed ? (
          <div className={styles.closedBanner}>
            <span>{closedBannerText}</span>
            <button
              type="button"
              className={ui.btn}
              style={{ flexShrink: 0 }}
              disabled={reopening}
              onClick={() => void handleReopen()}
            >
              <RotateCcw size={13} />
              <span>{reopening ? "Reopening..." : "Reopen"}</span>
            </button>
          </div>
        ) : (
          <>
            {editingTurn && (
              <div className={styles.editingBanner}>
                <div className={styles.editingBannerLeft}>
                  <History size={13} color="var(--brand-gold)" style={{ flexShrink: 0 }} />
                  <span className={styles.editingBannerTitle}>
                    {editingTurn.preview
                      ? `Editing from turn #${editingTurn.preview.turnNumber}`
                      : "Editing earlier turn"}
                  </span>
                  <span className={styles.editingBannerHint}>
                    {editingTurn.loadingPreview
                      ? "Checking workspace snapshot…"
                      : editingTurn.preview?.hasCodeChanges
                        ? `${editingTurn.preview.repos.reduce((sum, r) => sum + r.changedFilesCount, 0)} file(s) changed since this turn`
                        : editingTurn.preview
                          ? "No code changes since this turn"
                          : "Press Esc to cancel"}
                  </span>
                </div>
                <button
                  type="button"
                  className={`${ui.btn} ${ui.btnGhost}`}
                  style={{ fontSize: 11.5, padding: "2px 8px" }}
                  onClick={() => {
                    setEditingTurn(null);
                    setRewindError(null);
                  }}
                >
                  <X size={12} /> Cancel
                </button>
              </div>
            )}
            {rewindError && (
              <div
                className={styles.rewindWarningBox}
                style={{ marginBottom: 8, color: "var(--status-failed)" }}
              >
                {rewindError}
              </div>
            )}
            <ChatComposer
              key={editingTurn ? `${task.id}:edit:${editingTurn.run.id}` : task.id}
              draftKey={editingTurn ? null : task.id}
              optimisticClear={!editingTurn}
              mode="reply"
              docked={isCompact}
              initialAgentId={editingTurn?.run.agentId ?? lastRun?.agentId ?? task.defaultAgentId}
              initialModel={editingTurn?.run.model ?? lastRun?.model ?? task.defaultModel}
              initialPermissionMode={
                editingTurn?.run.permissionMode ?? lastRun?.permissionMode ?? null
              }
              initialReadOnly={editingTurn?.run.readOnly ?? lastRun?.readOnly ?? false}
              initialProviderOptions={
                editingTurn?.run.providerOptions ?? lastCompletedLeadRun?.providerOptions ?? null
              }
              mountedRepos={activeMounts}
              preferredCwdScope={editingTurn?.run.cwdScope ?? preferredCwdScope}
              targetNodeId={primaryNodeId}
              taskMachineMissing={taskMachineMissing}
              activeRunId={editingTurn ? null : (activeRun?.id ?? null)}
              activeRunModel={editingTurn ? null : (activeRun?.model ?? null)}
              activeRunReadOnly={editingTurn ? false : Boolean(activeRun?.readOnly)}
              queuedMessages={editingTurn ? [] : (task.queuedMessages ?? [])}
              queuePausedReason={editingTurn ? null : (task.queuePausedReason ?? null)}
              busy={rewindBusy || isOptimisticTaskId(task.id)}
              prefillPrompt={prefillPrompt}
              prefillAttachments={prefillAttachments}
              onPrefillConsumed={() => setPrefillPrompt(null)}
              onPrefillAttachmentsConsumed={() => setPrefillAttachments(null)}
              onRequestMountRepo={handleQuickMountRepo}
              onOpenMountPicker={() => setQuickMountOpen(true)}
              onToggleInspector={onToggleInspector}
              onSubmit={handleSendMessage}
              onQueueMessage={editingTurn ? undefined : handleQueueMessage}
              onSteerMessage={editingTurn ? undefined : handleSteerMessage}
              onPromoteQueuedToSteer={editingTurn ? undefined : handlePromoteQueuedToSteer}
              onEditQueuedMessage={editingTurn ? undefined : handleEditQueuedMessage}
              onDeleteQueuedMessage={editingTurn ? undefined : handleDeleteQueuedMessage}
              onClearQueuedMessages={editingTurn ? undefined : handleClearQueuedMessages}
              onResumeQueue={editingTurn ? undefined : handleResumeQueue}
              onCancelRun={handleCancelRun}
              onUpdateActiveRunPermissionMode={
                editingTurn ? undefined : handleUpdateActiveRunPermissionMode
              }
            />
          </>
        )}
      </ComposerDock>

      {/* Discard Worktrees Confirmation Dialog */}
      <AlertDialog
        open={killConfirmOpen}
        onOpenChange={setKillConfirmOpen}
        title="Discard worktrees & archive?"
        description={
          hasActiveDirectMount
            ? "Stops active runs and removes temporary worktrees and task branches. Local direct mounts are untouched, and conversation history stays readable."
            : "Stops active runs and removes temporary worktrees and task branches. Conversation history stays readable and can be reopened."
        }
        tone="danger"
        confirmLabel="Discard & archive"
        busy={closing}
        busyLabel="Discarding…"
        onConfirm={() => void handleClose("killed")}
      />

      {/* Delete Task Confirmation Dialog */}
      <AlertDialog
        open={deleteConfirmOpen}
        onOpenChange={(open) => {
          setDeleteConfirmOpen(open);
          if (!open) setDeleteError(null);
        }}
        title="Delete task permanently?"
        description={
          <>
            Permanently deletes this task, its conversation history, runs, and attachments.
            {hasActiveWorktreeMount
              ? " Temporary worktrees and task branches will also be removed."
              : ""}
            {hasActiveDirectMount
              ? " Local direct repository checkouts and branches will not be touched."
              : ""}
          </>
        }
        error={deleteError}
        tone="danger"
        confirmLabel="Delete permanently"
        busy={deleting}
        busyLabel="Deleting…"
        onConfirm={() => void handleDeleteTask()}
      />

      {/* Rewind & Code Snapshot Confirmation Dialog */}
      <Dialog.Root
        open={pendingRewindConfirm !== null}
        onOpenChange={(open) => {
          if (!open && !rewindBusy) setPendingRewindConfirm(null);
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className={ui.dialogBackdrop} />
          <Dialog.Popup
            className={ui.dialogPopup}
            style={{ width: "min(520px, calc(100vw - 28px))" }}
          >
            {pendingRewindConfirm && (
              <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                <div>
                  <Dialog.Title className={ui.dialogTitle}>
                    <History
                      size={15}
                      color="var(--brand-gold)"
                      style={{ marginRight: 6, verticalAlign: "text-bottom" }}
                    />
                    Rewind to turn #{pendingRewindConfirm.preview.turnNumber}
                  </Dialog.Title>
                  <Dialog.Description className={ui.dialogDesc} style={{ marginBottom: 0 }}>
                    {pendingRewindConfirm.preview.supersededRunCount > 1
                      ? `This will archive ${pendingRewindConfirm.preview.supersededRunCount} turns from turn #${pendingRewindConfirm.preview.turnNumber} onward and run your edited prompt.`
                      : `This will replace turn #${pendingRewindConfirm.preview.turnNumber} with your edited prompt.`}{" "}
                    {pendingRewindConfirm.preview.sessionMode === "acp_fork"
                      ? "Agent context will fork natively from the ACP turn cursor."
                      : pendingRewindConfirm.preview.sessionMode === "session_reuse"
                        ? "The existing warm agent session will be reused directly."
                        : "A fresh session will reconstruct prior turns as context."}
                  </Dialog.Description>
                </div>

                {pendingRewindConfirm.preview.repos.length > 0 && (
                  <div className={styles.rewindRepoList}>
                    {pendingRewindConfirm.preview.repos.map((repo) => (
                      <div
                        key={`${repo.nodeId}:${repo.mountSlug}`}
                        className={styles.rewindRepoRow}
                      >
                        <span className="mono" style={{ color: "var(--text-primary)" }}>
                          {repo.mountSlug}
                        </span>
                        <span style={{ color: "var(--text-secondary)", fontSize: 11.5 }}>
                          {repo.mountedAfterCheckpoint
                            ? "Mounted after this turn (kept)"
                            : repo.skippedReason === "non_git"
                              ? "Non-Git folder (files unchanged)"
                              : repo.skippedReason === "node_offline"
                                ? "Node offline"
                                : repo.hasChanges
                                  ? `${repo.changedFilesCount} file${repo.changedFilesCount === 1 ? "" : "s"} changed${repo.headChanged ? ", HEAD moved" : ""}${repo.pushedAheadOfCheckpoint ? " (pushed)" : ""}`
                                  : "Unchanged"}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                {pendingRewindConfirm.preview.checkpointId &&
                  pendingRewindConfirm.preview.hasCodeChanges && (
                    <label htmlFor="rewind-restore-code" className={styles.rewindCheckboxRow}>
                      <Checkbox
                        id="rewind-restore-code"
                        checked={pendingRewindConfirm.restoreCode}
                        onCheckedChange={(checked) =>
                          setPendingRewindConfirm((prev) =>
                            prev ? { ...prev, restoreCode: checked } : null,
                          )
                        }
                      />
                      <span style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                        <strong style={{ fontSize: 12.5, color: "var(--text-primary)" }}>
                          Restore workspace code to before turn #
                          {pendingRewindConfirm.preview.turnNumber}
                        </strong>
                        <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                          Vael saves a safety snapshot of your current code first so you can undo
                          until a newer turn is sent.
                        </span>
                      </span>
                    </label>
                  )}

                {pendingRewindConfirm.preview.warnings.length > 0 && (
                  <div className={styles.rewindWarningBox}>
                    {pendingRewindConfirm.preview.warnings.map((w) => (
                      <span key={w}>{w}</span>
                    ))}
                  </div>
                )}

                <div className={ui.dialogActions}>
                  <Dialog.Close className={ui.btn} disabled={rewindBusy}>
                    Cancel
                  </Dialog.Close>
                  <button
                    type="button"
                    className={`${ui.btn} ${ui.btnPrimary}`}
                    disabled={rewindBusy}
                    onClick={() =>
                      void executeRewindSubmit(
                        pendingRewindConfirm.targetRun,
                        pendingRewindConfirm.payload,
                        pendingRewindConfirm.restoreCode,
                      )
                    }
                  >
                    <RotateCcw size={13} />
                    {rewindBusy
                      ? "Rewinding…"
                      : pendingRewindConfirm.restoreCode
                        ? "Restore code & send"
                        : "Rewind & send"}
                  </button>
                </div>
              </div>
            )}
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Undo Rewind Confirmation Dialog (shown only when workspace code will also be restored) */}
      <Dialog.Root
        open={pendingUndoConfirm !== null}
        onOpenChange={(open) => {
          if (!open && !undoingRewindId) setPendingUndoConfirm(null);
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className={ui.dialogBackdrop} />
          <Dialog.Popup className={ui.dialogPopup} style={{ maxWidth: 480 }}>
            {pendingUndoConfirm && (
              <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                <div>
                  <Dialog.Title className={ui.dialogTitle}>
                    <RotateCcw
                      size={15}
                      color="var(--brand-gold)"
                      style={{ marginRight: 6, verticalAlign: "text-bottom" }}
                    />
                    Undo rewind &amp; restore workspace code
                  </Dialog.Title>
                  <Dialog.Description className={ui.dialogDesc} style={{ marginBottom: 0 }}>
                    This will restore the previous conversation timeline and revert workspace files
                    back to the pre-rewind safety snapshot so code and conversation stay in sync.
                  </Dialog.Description>
                </div>

                {pendingUndoConfirm.preview.repos.length > 0 && (
                  <div className={styles.rewindRepoList}>
                    {pendingUndoConfirm.preview.repos.map((repo) => (
                      <div
                        key={`${repo.nodeId}:${repo.mountSlug}`}
                        className={styles.rewindRepoRow}
                      >
                        <span className="mono" style={{ color: "var(--text-primary)" }}>
                          {repo.mountSlug}
                        </span>
                        <span style={{ color: "var(--text-secondary)", fontSize: 11.5 }}>
                          {repo.mountedAfterCheckpoint
                            ? "Mounted after snapshot (kept)"
                            : repo.skippedReason === "non_git"
                              ? "Non-Git folder (files unchanged)"
                              : repo.skippedReason === "node_offline"
                                ? "Node offline"
                                : repo.hasChanges
                                  ? `${repo.changedFilesCount} file${repo.changedFilesCount === 1 ? "" : "s"} will revert${repo.headChanged ? ", HEAD moved" : ""}${repo.pushedAheadOfCheckpoint ? " (pushed)" : ""}`
                                  : "Unchanged"}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                {pendingUndoConfirm.preview.warnings.length > 0 && (
                  <div className={styles.rewindWarningBox}>
                    {pendingUndoConfirm.preview.warnings.map((w) => (
                      <span key={w}>{w}</span>
                    ))}
                  </div>
                )}

                <div className={ui.dialogActions}>
                  <Dialog.Close className={ui.btn} disabled={undoingRewindId !== null}>
                    Cancel
                  </Dialog.Close>
                  <button
                    type="button"
                    className={`${ui.btn} ${ui.btnPrimary}`}
                    disabled={undoingRewindId !== null}
                    onClick={() => void executeUndoRewind(pendingUndoConfirm.rewindId)}
                  >
                    <RotateCcw size={13} />
                    {undoingRewindId !== null ? "Restoring…" : "Restore & undo"}
                  </button>
                </div>
              </div>
            )}
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Mobile / Quick Turns History Sheet */}
      <Dialog.Root open={turnsHistoryOpen} onOpenChange={setTurnsHistoryOpen}>
        <Dialog.Portal>
          <Dialog.Backdrop className={ui.dialogBackdrop} />
          <Dialog.Popup className={ui.dialogPopup} style={{ maxWidth: 460 }}>
            <Dialog.Title className={ui.dialogTitle}>
              <History size={15} style={{ marginRight: 6, verticalAlign: "text-bottom" }} />
              Conversation turns
            </Dialog.Title>
            <Dialog.Description className={ui.dialogDesc}>
              Jump directly to any turn in this task.
            </Dialog.Description>
            {hasMoreRuns && (
              <button
                type="button"
                className={ui.btn}
                style={{ width: "100%", justifyContent: "center", marginBottom: 8 }}
                disabled={loadingOlderRuns}
                onClick={() => void handleLoadOlder()}
              >
                <ChevronUp size={13} />
                {loadingOlderRuns
                  ? "Loading earlier turns…"
                  : remainingOlderCount > 0
                    ? `Load earlier turns (${remainingOlderCount} more)`
                    : "Load earlier turns"}
              </button>
            )}
            <div className={styles.turnsSheetList}>
              {scrubberItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={styles.turnsSheetRow}
                  data-visible={visibleRunIds.has(item.id) ? "true" : "false"}
                  onClick={() => {
                    setTurnsHistoryOpen(false);
                    handleJumpToRun(item.id);
                  }}
                >
                  <div className={styles.turnsSheetTop}>
                    <span className={ui.row} style={{ gap: 6 }}>
                      <span className="mono">#{item.index + 1}</span>
                      <span>{item.metaLabel}</span>
                    </span>
                    {item.badgeLabel && (
                      <span
                        className={ui.badge}
                        data-tone={
                          item.tone === "decision"
                            ? "decision"
                            : item.tone === "failed"
                              ? "failed"
                              : item.tone === "active"
                                ? "active"
                                : "closed"
                        }
                      >
                        {item.badgeLabel}
                      </span>
                    )}
                  </div>
                  <span className={styles.turnsSheetHeadline}>{item.headline}</span>
                </button>
              ))}
            </div>
            <div className={ui.dialogActions}>
              <Dialog.Close className={ui.btn}>Close</Dialog.Close>
            </div>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Mount Repo Dialog */}
      <Dialog.Root
        open={mountOpen}
        onOpenChange={(open) => {
          setMountOpen(open);
          if (open) {
            setMountMode(dialogDirectSupported ? settings.defaultMountMode : "worktree");
            setMountFetchRemote(settings.fetchRemoteOnMount);
            setMountDialogError(null);
          } else {
            setMountDialogPickerOpen(false);
          }
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className={ui.dialogBackdrop} />
          <Dialog.Popup className={ui.dialogPopup} initialFocus={skipTouchInitialFocus}>
            <Dialog.Title className={ui.dialogTitle}>
              <FolderGit2 size={15} style={{ marginRight: 6, verticalAlign: "text-bottom" }} />
              Mount repository
            </Dialog.Title>
            <Dialog.Description className={ui.dialogDesc}>
              {nodes.length >= 2 && primaryNode
                ? `Pick an indexed repository or paste a Git URL to mount into this task workspace on ${primaryNode.name}.`
                : "Pick an indexed repository or paste a Git URL to mount into this task workspace."}
            </Dialog.Description>
            <form
              onSubmit={handleMount}
              style={{ display: "flex", flexDirection: "column", gap: 12 }}
            >
              <label className={ui.field}>
                <span className={ui.fieldLabel}>Repository slug or Git URL</span>
                <input
                  className={ui.input}
                  list="vael-repo-suggestions"
                  value={repoRef}
                  onChange={(e) => {
                    setRepoRef(e.target.value);
                    setMountDialogPickerOpen(false);
                  }}
                  placeholder="web-app or https://github.com/org/repo.git"
                  required
                />
                <datalist id="vael-repo-suggestions">
                  {repos
                    .filter(
                      (r) =>
                        nodes.length < 2 ||
                        !primaryNodeId ||
                        classifyRepoForMachine(r, primaryNodeId, nodes).availability !==
                          "other_local_only",
                    )
                    .map((r) => (
                      <option key={r.id} value={r.slug} />
                    ))}
                </datalist>
              </label>

              {isDialogRepoOtherLocalOnly && matchedDialogRepo && primaryNode && (
                <div className={`${ws.mountInlineStatus} ${ws.mountInlineError}`}>
                  <span className="mono">{matchedDialogRepo.slug}</span> is only available locally
                  on{" "}
                  <strong>
                    {matchedDialogClassification?.localNodes[0]?.name ?? "another machine"}
                  </strong>{" "}
                  and has no remote URL to clone onto <strong>{primaryNode.name}</strong>.
                </div>
              )}

              <div className={ui.field}>
                <span className={ui.fieldLabel}>Mount mode</span>
                <div className={ui.row} style={{ gap: 6 }}>
                  <button
                    type="button"
                    className={mountMode === "direct" ? `${ui.btn} ${ui.btnPrimary}` : ui.btn}
                    disabled={!canUseDirectInDialog}
                    title={
                      !dialogDirectSupported
                        ? `${primaryNode?.name ?? "This machine"} does not support direct local directory mounts`
                        : isDialogRemoteUrl
                          ? "Remote Git URLs must be mounted as an isolated worktree"
                          : matchedDialogClassification &&
                              matchedDialogClassification.availability !== "local"
                            ? `No local checkout on ${primaryNode?.name ?? "this machine"}`
                            : undefined
                    }
                    onClick={() => {
                      setMountMode("direct");
                      setMountDialogPickerOpen(false);
                    }}
                  >
                    <FolderOpen size={13} /> Local directory
                  </button>
                  <button
                    type="button"
                    className={mountMode === "worktree" ? `${ui.btn} ${ui.btnPrimary}` : ui.btn}
                    onClick={() => setMountMode("worktree")}
                  >
                    <GitBranch size={13} /> Isolated worktree
                  </button>
                </div>
                <span style={{ fontSize: 11.5, color: "var(--text-secondary)", lineHeight: 1.4 }}>
                  {mountMode === "direct"
                    ? "Edits happen directly inside your local checkout on its current branch. Closing or killing the task never deletes local files or branches."
                    : matchedDialogClassification?.availability === "remote_clone" && primaryNode
                      ? `No local checkout on ${primaryNode.name} — will clone from remote into an isolated Git worktree.`
                      : "Creates an isolated Git worktree and task branch so parallel tasks never collide."}
                </span>
              </div>

              {mountMode === "worktree" && !isDialogRepoOtherLocalOnly && (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <label className={ui.field}>
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                      }}
                    >
                      <span className={ui.fieldLabel}>Base branch or ref (optional)</span>
                      {matchedDialogRepo && (
                        <button
                          type="button"
                          className={ui.btn}
                          style={{ padding: "2px 8px", fontSize: 11.5 }}
                          onClick={() => setMountDialogPickerOpen((v) => !v)}
                        >
                          <GitBranch size={11} />
                          {mountDialogPickerOpen ? "Hide branches" : "Browse branches"}
                        </button>
                      )}
                    </div>
                    <input
                      className={`${ui.input} mono`}
                      value={mountBaseRef}
                      onChange={(e) => setMountBaseRef(e.target.value)}
                      placeholder={
                        matchedDialogRepo && dialogDefaultBase
                          ? `Default (${dialogDefaultBase.label})`
                          : "origin/main, feat/branch, or commit SHA"
                      }
                    />
                  </label>

                  {matchedDialogRepo && mountDialogPickerOpen && (
                    <BranchPickerPanel
                      embedded
                      repoRef={matchedDialogRepo.id}
                      nodeId={primaryNodeId ?? undefined}
                      selectedRef={mountBaseRef.trim() || undefined}
                      excludeTaskId={task.id}
                      fetchRemote={mountFetchRemote}
                      onSelect={(ref) => {
                        setMountBaseRef(ref);
                        setMountDialogPickerOpen(false);
                      }}
                    />
                  )}
                </div>
              )}

              <BranchFetchSwitch
                standalone
                checked={mountFetchRemote}
                onChange={setMountFetchRemote}
                label={
                  mountMode === "direct"
                    ? "Fetch latest remote refs before mounting"
                    : "Fetch latest remote refs before creating worktree"
                }
              />

              {mountDialogError && (
                <div className={`${ws.mountInlineStatus} ${ws.mountInlineError}`}>
                  {mountDialogError}
                </div>
              )}

              <div className={ui.dialogActions}>
                <Dialog.Close className={ui.btn}>Cancel</Dialog.Close>
                <button
                  type="submit"
                  className={`${ui.btn} ${ui.btnPrimary}`}
                  disabled={mountBusy || isDialogRepoOtherLocalOnly}
                >
                  {mountBusy
                    ? "Mounting..."
                    : mountMode === "direct"
                      ? "Mount local repo"
                      : "Mount worktree"}
                </button>
              </div>
            </form>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}

function MountedRepoActions({
  taskId,
  mount,
  defaultBranch,
  defaultFetchRemote,
  isClosed,
  unmounting,
  backLabel,
  onBack,
  onViewChange,
  onFocusScope,
  onInspectDiff,
  onUnmount,
  onRetargeted,
  onClose,
}: {
  taskId: string;
  mount: TaskRepoRecord;
  defaultBranch?: string;
  defaultFetchRemote: boolean;
  isClosed: boolean;
  unmounting: boolean;
  backLabel?: string;
  onBack?: () => void;
  onViewChange?: (view: "actions" | "retarget") => void;
  onFocusScope: () => void;
  onInspectDiff: () => void;
  onUnmount: () => void;
  onRetargeted: () => void;
  onClose: () => void;
}) {
  const [view, setView] = useState<"actions" | "retarget">("actions");
  const [fetchOnSwitch, setFetchOnSwitch] = useState(defaultFetchRemote);
  const [busy, setBusy] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [statusInfo, setStatusInfo] = useState<string | null>(null);

  const isDirect = mount.mountMode === "direct";
  const shortBase = formatShortBaseRef(mount.baseRef, defaultBranch);
  const isCustomBase = !isDirect && isNonDefaultBaseRef(mount.baseRef, defaultBranch);

  function switchView(next: "actions" | "retarget") {
    setView(next);
    onViewChange?.(next);
  }

  async function handleRetarget(targetBaseRef: string, fetchRemote: boolean) {
    setBusy(true);
    setStatusError(null);
    setStatusInfo(null);
    try {
      const { result } = await vaelApi.retargetMount(taskId, mount.mountSlug, {
        baseRef: targetBaseRef,
        mode: "auto",
        fetchRemote,
      });
      onRetargeted();
      switchView("actions");
      setStatusInfo(
        result.strategyUsed === "rebase"
          ? `Rebased ${result.aheadCountBefore} commit${result.aheadCountBefore === 1 ? "" : "s"} onto ${result.baseRef}.`
          : `Now based on ${result.baseRef}${result.headSha ? ` (${result.headSha})` : ""}.`,
      );
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  if (view === "retarget") {
    return (
      <BranchPickerPanel
        repoRef={mount.repoId}
        repoLabel={mount.mountSlug}
        selectedRef={mount.baseRef}
        excludeTaskId={taskId}
        fetchRemote={fetchOnSwitch}
        onFetchRemoteChange={setFetchOnSwitch}
        fetchToggleLabel="Fetch latest on switch"
        busy={busy}
        externalError={statusError}
        backLabel="Back"
        onBack={() => {
          setStatusError(null);
          switchView("actions");
        }}
        onSelect={(ref, opts) => void handleRetarget(ref, opts.fetchRemote)}
        onClose={onClose}
      />
    );
  }

  return (
    <>
      {onBack && (
        <div className={ws.mobileWorkspaceHead}>
          <button type="button" className={ws.mobileWorkspaceBackBtn} onClick={onBack}>
            <ChevronLeft size={13} />
            <span>{backLabel ?? "Back"}</span>
          </button>
        </div>
      )}
      <div className={ws.mountMetaBlock}>
        <div className={ws.mountMetaHeading}>
          <span className="mono" style={{ fontSize: 12, fontWeight: 600 }}>
            repos/{mount.mountSlug}
          </span>
          {mount.discoveredSkills.length > 0 && (
            <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
              {mount.discoveredSkills.length} skill
              {mount.discoveredSkills.length > 1 ? "s" : ""}
            </span>
          )}
        </div>
        <div className={ws.mountMetaGrid}>
          <span className={ws.mountMetaKey}>Mode</span>
          <span className={ws.mountMetaVal}>
            {isDirect ? "Local directory" : "Isolated worktree"}
          </span>
          <span className={ws.mountMetaKey}>Branch</span>
          <span className={`${ws.mountMetaVal} mono`} title={mount.branchName}>
            {mount.branchName}
          </span>
          {isDirect ? (
            <>
              <span className={ws.mountMetaKey}>Path</span>
              <span className={`${ws.mountMetaVal} mono`} title={mount.worktreePath}>
                {mount.worktreePath}
              </span>
            </>
          ) : (
            <>
              <span className={ws.mountMetaKey}>Based on</span>
              <span
                className={`${ws.mountMetaVal} ${isCustomBase ? ws.mountMetaValCustom : ""} mono`}
                title={mount.baseRef}
              >
                {mount.baseRef}
              </span>
            </>
          )}
        </div>
      </div>

      {statusError && (
        <div className={`${ws.mountInlineStatus} ${ws.mountInlineError}`}>{statusError}</div>
      )}
      {statusInfo && !statusError && (
        <div className={`${ws.mountInlineStatus} ${ws.mountInlineInfo}`}>{statusInfo}</div>
      )}

      {!isClosed && !isDirect && (
        <>
          <button
            type="button"
            className={prim.menuItem}
            disabled={busy}
            onClick={() => {
              setStatusError(null);
              setStatusInfo(null);
              switchView("retarget");
            }}
          >
            <span className={ui.row} style={{ gap: 8 }}>
              <ArrowRightLeft size={12} /> Switch base branch…
            </span>
          </button>
          {mount.baseRef && (
            <button
              type="button"
              className={prim.menuItem}
              disabled={busy}
              onClick={() => void handleRetarget(mount.baseRef, true)}
            >
              <span className={ui.row} style={{ gap: 8 }}>
                <RefreshCw size={12} />
                {busy ? "Syncing…" : `Sync with latest ${shortBase}`}
              </span>
            </button>
          )}
        </>
      )}

      {!isClosed && (
        <button
          type="button"
          className={prim.menuItem}
          onClick={() => {
            onFocusScope();
            onClose();
          }}
        >
          <span className={ui.row} style={{ gap: 8 }}>
            <Terminal size={12} /> Focus reply in repos/{mount.mountSlug}
          </span>
        </button>
      )}
      <button
        type="button"
        className={prim.menuItem}
        onClick={() => {
          onInspectDiff();
          onClose();
        }}
      >
        <span className={ui.row} style={{ gap: 8 }}>
          <PanelRight size={12} /> Inspect diff
        </span>
      </button>
      {!isClosed && (
        <button
          type="button"
          className={prim.menuItem}
          style={{ color: "var(--status-failed)" }}
          disabled={unmounting || busy}
          onClick={() => {
            onClose();
            onUnmount();
          }}
        >
          <span className={ui.row} style={{ gap: 8 }}>
            <Trash2 size={12} />
            {unmounting ? "Unmounting..." : isDirect ? "Detach local repo" : "Unmount worktree"}
          </span>
        </button>
      )}
    </>
  );
}

function MountedRepoChip({
  taskId,
  mount,
  defaultBranch,
  defaultFetchRemote,
  runningWorkerAlias,
  isClosed,
  unmounting,
  onFocusScope,
  onInspectDiff,
  onUnmount,
  onRetargeted,
}: {
  taskId: string;
  mount: TaskRepoRecord;
  defaultBranch?: string;
  defaultFetchRemote: boolean;
  runningWorkerAlias: string | null;
  isClosed: boolean;
  unmounting: boolean;
  onFocusScope: () => void;
  onInspectDiff: () => void;
  onUnmount: () => void;
  onRetargeted: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<"actions" | "retarget">("actions");

  const isDirect = mount.mountMode === "direct";
  const shortBase = formatShortBaseRef(mount.baseRef, defaultBranch);
  const isCustomBase = !isDirect && isNonDefaultBaseRef(mount.baseRef, defaultBranch);

  return (
    <AdaptiveOverlay.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          setView("actions");
        }
      }}
    >
      <AdaptiveOverlay.Trigger
        className={ws.mountChip}
        data-custom-base={isCustomBase ? "true" : "false"}
        title={
          isDirect
            ? `Local directory (${mount.worktreePath}) — branch ${mount.branchName}`
            : `Worktree branch ${mount.branchName} — based on ${mount.baseRef}`
        }
      >
        <span className={ws.mountLiveDot} aria-hidden="true" />
        <span className={`${ws.mountSlugGroup} mono`}>
          <span>{mount.mountSlug}</span>
          {isDirect ? (
            <span className={ws.mountBaseTag} data-custom-base="false">
              <span className={ws.mountSlash}>/</span>
              {mount.branchName && mount.branchName !== "HEAD" ? mount.branchName : "local"}
            </span>
          ) : (
            shortBase && (
              <span className={ws.mountBaseTag} data-custom-base={isCustomBase ? "true" : "false"}>
                <span className={ws.mountSlash}>/</span>
                {shortBase}
              </span>
            )
          )}
        </span>
        {runningWorkerAlias && <span className={ws.mountWorkerTag}>{runningWorkerAlias}</span>}
      </AdaptiveOverlay.Trigger>
      <AdaptiveOverlay.Content
        title={view === "retarget" ? `Switch branch · ${mount.mountSlug}` : mount.mountSlug}
        side="bottom"
        align="start"
        sideOffset={6}
        className={view === "retarget" ? ws.repoPickerPopup : prim.menuPopup}
        initialFocus={skipTouchInitialFocus}
        style={
          view === "retarget"
            ? { width: "auto", maxHeight: "none" }
            : { minWidth: 268, maxWidth: 340 }
        }
      >
        {open && (
          <MountedRepoActions
            taskId={taskId}
            mount={mount}
            defaultBranch={defaultBranch}
            defaultFetchRemote={defaultFetchRemote}
            isClosed={isClosed}
            unmounting={unmounting}
            onViewChange={setView}
            onFocusScope={onFocusScope}
            onInspectDiff={onInspectDiff}
            onUnmount={onUnmount}
            onRetargeted={onRetargeted}
            onClose={() => setOpen(false)}
          />
        )}
      </AdaptiveOverlay.Content>
    </AdaptiveOverlay.Root>
  );
}
