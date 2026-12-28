import type { Translator, VaelMessageCatalog } from "@vael/i18n";
import { useT } from "@vael/i18n/react";
import {
  modelFamilyLabel,
  type ReviewRecord,
  type ReviewVerdict,
  type RunRecord,
} from "@vael/shared";
import { Shield } from "lucide-react";
import { useState } from "react";
import { reviewNeedsDecision } from "../../lib/reviews.js";
import styles from "../../styles/composer.module.css";
import ui from "../../styles/ui.module.css";
import { LiveElapsedClock } from "../LiveWorkSpine.js";
import { MarkdownView, type ParsedFileReference } from "../MarkdownView.js";

const REVIEW_VERDICT_TONE: Record<ReviewVerdict, "review" | "decision" | "failed"> = {
  clean: "review",
  issues: "decision",
  blocking: "failed",
  unknown: "decision",
};

function getReviewVerdictLabel(
  verdict: ReviewVerdict,
  t: Translator<VaelMessageCatalog>["t"],
): string {
  switch (verdict) {
    case "clean":
      return t("tasks.review.verdict.clean");
    case "issues":
      return t("tasks.review.verdict.issues");
    case "blocking":
      return t("tasks.review.verdict.blocking");
    case "unknown":
      return t("tasks.review.verdict.unknown");
  }
}

function getRunStatusLabel(
  status: RunRecord["status"],
  t: Translator<VaelMessageCatalog>["t"],
): string {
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

function shortReviewRef(ref: string): string {
  return /^[0-9a-f]{12,}$/i.test(ref) ? ref.slice(0, 8) : ref;
}

/**
 * A read-only review run, shown as a card under the turn that produced the commits. Findings that
 * still need a decision stay open; clean and handled reviews collapse to their header.
 */
export function ReviewTurn({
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
  const { t } = useT();
  const [busy, setBusy] = useState<"hand" | "dismiss" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cancelled = run.status === "cancelled";
  const failed = run.status === "failed";
  const verdict = review?.verdict ?? null;
  const verdictTone = verdict ? REVIEW_VERDICT_TONE[verdict] : null;
  const verdictLabel = verdict ? getReviewVerdictLabel(verdict, t) : null;
  const mountSlug = review?.mountSlug ?? run.cwdScope.replace(/^repos\//, "");
  const needsDecision = review !== null && reviewNeedsDecision(review);
  const canDecide = canAct && needsDecision;
  const stateKey = verdict ?? (failed ? "failed" : cancelled ? "cancelled" : "running");
  const defaultOpen = isStreaming || failed || needsDecision || (verdict === null && !cancelled);
  const reviewerTag = review
    ? review.crossFamily
      ? `${reviewerLabel} · ${modelFamilyLabel(review.reviewerFamily)}`
      : t("tasks.review.sameFamily", { reviewer: reviewerLabel })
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
            {t("tasks.review.heading", { slug: mountSlug })}
          </strong>
          {review && (
            <span className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
              {t("tasks.review.commitsCount", { count: review.commitCount })} ·{" "}
              {shortReviewRef(review.baseRef)}..{shortReviewRef(review.headSha)}
            </span>
          )}
          <span className={styles.routingTag} title={routingTooltip}>
            {reviewerTag}
          </span>
        </div>
        <div className={ui.row} style={{ gap: 8, flexShrink: 0 }}>
          {review?.outcome === "handed" && (
            <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
              {t("tasks.review.handedToLead")}
            </span>
          )}
          {review?.outcome === "dismissed" && (
            <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
              {t("tasks.review.dismissed")}
            </span>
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
            data-tone={failed ? "failed" : cancelled ? "closed" : (verdictTone ?? "active")}
          >
            {isStreaming
              ? t("tasks.review.status.reviewing")
              : failed
                ? t("tasks.review.status.failed")
                : cancelled
                  ? t("tasks.review.status.cancelled")
                  : (verdictLabel ?? getRunStatusLabel(run.status, t))}
          </span>
        </div>
      </summary>

      {verdict === "clean" ? (
        <div className={styles.reviewBody} style={{ color: "var(--text-secondary)" }}>
          {findings ?? t("tasks.review.noIssuesFound")}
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
        <summary>{t("tasks.review.activity")}</summary>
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
                {busy === "hand" ? t("tasks.review.handing") : t("tasks.review.handToLead")}
              </button>
              <button
                type="button"
                className={`${ui.btn} ${ui.btnGhost}`}
                style={{ fontSize: 12, padding: "4px 10px" }}
                disabled={busy !== null}
                onClick={() => void act("dismiss")}
              >
                {t("common.actions.dismiss")}
              </button>
              {leadBusy && <span>{t("tasks.review.leadBusyNote")}</span>}
            </>
          )}
          {error && <span style={{ color: "var(--status-failed)" }}>{error}</span>}
        </div>
      )}
    </details>
  );
}

/** Compact user turn for a Lead turn that received a card's contents; they live on the card. */
export function HandedPrompt({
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
