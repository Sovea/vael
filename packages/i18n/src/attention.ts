import type { TaskAttentionKind, TaskAttentionReason, TaskAttentionSummary } from "@vael/shared";
import type { VaelMessageCatalog } from "./locales/en/index.js";
import type { Translator } from "./translator.js";

export interface LocalizedAttentionLabels {
  readonly shortLabel: string;
  readonly paletteHint: string;
  readonly singleBannerTitle: string;
  readonly reviewActionLabel: string;
}

export function getLocalizedAttentionLabels(
  kind: TaskAttentionKind,
  t: Translator<VaelMessageCatalog>["t"],
  count = 1,
): LocalizedAttentionLabels {
  switch (kind) {
    case "permission":
      return {
        shortLabel: t("tasks.attention.permission.shortLabel"),
        paletteHint: t("tasks.attention.permission.paletteHint"),
        singleBannerTitle: t("tasks.attention.permission.bannerTitle"),
        reviewActionLabel: t("tasks.attention.permission.reviewAction"),
      };
    case "elicitation":
      return {
        shortLabel: t("tasks.attention.elicitation.shortLabel"),
        paletteHint: t("tasks.attention.elicitation.paletteHint"),
        singleBannerTitle: t("tasks.attention.elicitation.bannerTitle", { count }),
        reviewActionLabel: t("tasks.attention.elicitation.reviewAction"),
      };
    case "decision":
      return {
        shortLabel: t("tasks.attention.decision.shortLabel"),
        paletteHint: t("tasks.attention.decision.paletteHint"),
        singleBannerTitle: t("tasks.attention.decision.bannerTitle", { count }),
        reviewActionLabel: t("tasks.attention.decision.reviewAction"),
      };
    case "stagnation":
      return {
        shortLabel: t("tasks.attention.stagnation.shortLabel"),
        paletteHint: t("tasks.attention.stagnation.paletteHint"),
        singleBannerTitle: t("tasks.attention.stagnation.bannerTitle"),
        reviewActionLabel: t("tasks.attention.stagnation.reviewAction"),
      };
    case "failed":
      return {
        shortLabel: t("tasks.attention.failed.shortLabel"),
        paletteHint: t("tasks.attention.failed.paletteHint"),
        singleBannerTitle: t("tasks.attention.failed.bannerTitle"),
        reviewActionLabel: t("tasks.attention.failed.reviewAction"),
      };
    case "review_blocking":
      return {
        shortLabel: t("tasks.attention.reviewBlocking.shortLabel"),
        paletteHint: t("tasks.attention.reviewBlocking.paletteHint"),
        singleBannerTitle: t("tasks.attention.reviewBlocking.bannerTitle"),
        reviewActionLabel: t("tasks.attention.reviewBlocking.reviewAction"),
      };
    case "counsel_ready":
      return {
        shortLabel: t("tasks.attention.counselReady.shortLabel"),
        paletteHint: t("tasks.attention.counselReady.paletteHint"),
        singleBannerTitle: t("tasks.attention.counselReady.bannerTitle"),
        reviewActionLabel: t("tasks.attention.counselReady.reviewAction"),
      };
    case "review_issues":
      return {
        shortLabel: t("tasks.attention.reviewIssues.shortLabel"),
        paletteHint: t("tasks.attention.reviewIssues.paletteHint"),
        singleBannerTitle: t("tasks.attention.reviewIssues.bannerTitle"),
        reviewActionLabel: t("tasks.attention.reviewIssues.reviewAction"),
      };
  }
}

export function formatLocalizedAttentionReasonPhase(
  reason: Pick<TaskAttentionReason, "kind" | "count" | "explicit">,
  t: Translator<VaelMessageCatalog>["t"],
): string {
  switch (reason.kind) {
    case "permission":
      return t("tasks.attention.permission.phase", { count: reason.count });
    case "elicitation":
      return t("tasks.attention.elicitation.phase", { count: reason.count });
    case "decision":
      return reason.explicit
        ? t("tasks.attention.decision.phaseExplicit", { count: reason.count })
        : t("tasks.attention.decision.phaseInferred");
    case "stagnation":
      return t("tasks.attention.stagnation.phase", { count: reason.count });
    case "failed":
      return t("tasks.attention.failed.phase");
    case "review_blocking":
      return t("tasks.attention.reviewBlocking.phase", { count: reason.count });
    case "counsel_ready":
      return t("tasks.attention.counselReady.phase", { count: reason.count });
    case "review_issues":
      return t("tasks.attention.reviewIssues.phase", { count: reason.count });
  }
}

export function formatLocalizedAttentionPhase(
  attention: TaskAttentionSummary,
  t: Translator<VaelMessageCatalog>["t"],
): string | null {
  if (attention.reasons.length === 0) return null;
  return attention.reasons
    .map((reason) => formatLocalizedAttentionReasonPhase(reason, t))
    .join(" · ");
}

export function formatLocalizedAttentionWhyNow(
  reason: Pick<TaskAttentionReason, "whyNow" | "whyNowI18n"> | null | undefined,
  tDynamic: Translator<VaelMessageCatalog>["tDynamic"],
): string | null {
  if (!reason) return null;
  if (reason.whyNowI18n?.key) {
    return tDynamic(reason.whyNowI18n.key, reason.whyNowI18n.params, reason.whyNow ?? "");
  }
  return reason.whyNow;
}

export function formatLocalizedAttentionDetail(
  reason: Pick<TaskAttentionReason, "detail" | "detailI18n"> | null | undefined,
  tDynamic: Translator<VaelMessageCatalog>["tDynamic"],
): string | null {
  if (!reason) return null;
  if (reason.detailI18n?.key) {
    return tDynamic(reason.detailI18n.key, reason.detailI18n.params, reason.detail ?? "");
  }
  return reason.detail;
}
