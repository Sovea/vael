import { useT } from "@vael/i18n/react";
import type { PendingPermissionRequest } from "@vael/shared";
import { Shield, ShieldCheck } from "lucide-react";
import * as m from "motion/react-m";
import { useState } from "react";
import { useVaelStore } from "../../store/vael-store.js";
import ui from "../../styles/ui.module.css";
import { toast, VAEL_SPRING_GENTLE } from "../../ui/index.js";

function formatToolPayload(val: unknown): string {
  if (val === undefined || val === null) return "";
  if (typeof val === "string") return val.slice(0, 4000);
  try {
    return JSON.stringify(val, null, 2).slice(0, 4000);
  } catch {
    return String(val).slice(0, 4000);
  }
}

export function PermissionApprovalCard({
  request,
  canSwitchToFullAuto = false,
}: {
  request: PendingPermissionRequest;
  canSwitchToFullAuto?: boolean;
}) {
  const { t } = useT();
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
        t("tasks.permission.autoAllToastTitle"),
        res.autoApprovedCount > 0
          ? t("tasks.permission.autoAllToastBodyWithCount", { count: res.autoApprovedCount })
          : t("tasks.permission.autoAllToastBodyDefault"),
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
          <strong style={{ fontSize: 13.5, fontWeight: 620 }}>{t("tasks.permission.title")}</strong>
          {request.toolKind && <span className={ui.monoChip}>{request.toolKind}</span>}
        </div>
        <span style={{ fontSize: 11.5, fontWeight: 560, color: "var(--status-approval)" }}>
          {t("tasks.permission.waiting")}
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
                {opt.name || (isAllow ? t("tasks.permission.allow") : t("tasks.permission.reject"))}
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
              {t("tasks.permission.allowOnce")}
            </button>
            <button
              type="button"
              className={ui.btn}
              disabled={submitting}
              onClick={() => void decide({ decision: "allow_always" })}
            >
              {t("tasks.permission.allowForRun")}
            </button>
            <button
              type="button"
              className={`${ui.btn} ${ui.btnDanger}`}
              disabled={submitting}
              onClick={() => void decide({ decision: "reject" })}
            >
              {t("tasks.permission.reject")}
            </button>
          </>
        )}
        {canSwitchToFullAuto && (
          <button
            type="button"
            className={ui.btn}
            disabled={submitting}
            title={t("tasks.permission.switchToAutoAllTitle")}
            onClick={() => void switchTurnToAutoAll()}
          >
            <ShieldCheck size={12} color="var(--accent-interactive)" />
            <span>{t("tasks.permission.switchToAutoAll")}</span>
          </button>
        )}
      </div>
    </m.div>
  );
}
