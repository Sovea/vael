import { useT } from "@vael/i18n/react";
import type { DecisionRecord } from "@vael/shared";
import * as m from "motion/react-m";
import { useCallback, useEffect, useId, useState } from "react";
import { vaelApi } from "../../api/client.js";
import {
  dismissVirtualKeyboard,
  type SubmitTriggerSource,
  shouldDismissKeyboardOnSubmit,
} from "../../lib/input-device.js";
import { useVaelStore } from "../../store/vael-store.js";
import ui from "../../styles/ui.module.css";
import { VAEL_SPRING_GENTLE, VAEL_SPRING_SNAPPY } from "../../ui/index.js";
import { MarkdownView } from "../MarkdownView.js";

export function DecisionCard({
  decision,
  isPrimaryPending,
  notice,
}: {
  decision: DecisionRecord;
  isPrimaryPending: boolean;
  notice?: string;
}) {
  const { t } = useT();
  const refreshTasks = useVaelStore((s) => s.refreshTasks);
  const plateLayoutId = useId();
  const [selected, setSelected] = useState<string>(
    decision.options.find((o) => o.recommended)?.id ?? decision.options[0]?.id ?? "",
  );
  const [answerText, setAnswerText] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const submit = useCallback(
    async (source: SubmitTriggerSource = "pointer") => {
      if (submitting || (!selected && !answerText.trim())) return;
      if (shouldDismissKeyboardOnSubmit(source)) {
        dismissVirtualKeyboard();
      }
      setSubmitting(true);
      setError("");
      try {
        await vaelApi.respondDecision(decision.id, {
          selectedOption: selected || undefined,
          answerText: answerText.trim() || undefined,
        });
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : "Could not submit the decision.");
      } finally {
        // A second client may already have answered. Reconcile with the Hub in either case.
        await refreshTasks().catch(() =>
          setError("Could not refresh this decision. Check the task before retrying."),
        );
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
    const isSuperseded = decision.status === "superseded";
    const selectedLabel =
      decision.options.find((o) => o.id === decision.selectedOption)?.label ??
      decision.selectedOption;
    return (
      <m.div
        className={ui.decisionSettledRow}
        style={isSuperseded ? { opacity: 0.65 } : undefined}
        initial={{ opacity: 0, y: -4 }}
        animate={{ opacity: 1, y: 0 }}
        transition={VAEL_SPRING_GENTLE}
      >
        <span
          className={ui.decisionSettledDot}
          style={isSuperseded ? { background: "var(--text-muted)" } : undefined}
          aria-hidden="true"
        />
        <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "baseline", gap: 6, flexWrap: "wrap" }}>
            <strong
              style={{
                color: isSuperseded ? "var(--text-secondary)" : "var(--text-primary)",
                fontWeight: 560,
                textDecoration: isSuperseded ? "line-through" : undefined,
              }}
            >
              {decision.title}
            </strong>
            {isSuperseded ? (
              <>
                <span style={{ color: "var(--text-muted)" }}>·</span>
                <span style={{ color: "var(--text-muted)", fontSize: 11.5 }}>
                  {t("tasks.decision.superseded")}
                </span>
              </>
            ) : (
              selectedLabel && (
                <>
                  <span style={{ color: "var(--text-muted)" }}>·</span>
                  <span style={{ color: "var(--status-review)", fontWeight: 520 }}>
                    {selectedLabel}
                  </span>
                </>
              )
            )}
          </div>
          {isSuperseded && decision.supersededReason ? (
            <span style={{ color: "var(--text-muted)", fontSize: 12 }}>
              {t("tasks.decision.reason", { reason: decision.supersededReason })}
            </span>
          ) : (
            decision.answerText && (
              <span style={{ color: "var(--text-secondary)", fontSize: 12 }}>
                {decision.answerText}
              </span>
            )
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

      {notice && <span style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>{notice}</span>}
      {error && (
        <span role="alert" style={{ color: "var(--status-failed)" }}>
          {error}
        </span>
      )}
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
                    {opt.recommended && (
                      <span className={ui.optionRecText}>{t("tasks.decision.recommended")}</span>
                    )}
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
          placeholder={t("tasks.decision.freeformPlaceholder")}
          value={answerText}
          onChange={(e) => setAnswerText(e.target.value)}
        />
      )}

      <div className={ui.rowBetween}>
        <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
          {isPrimaryPending ? t("tasks.decision.keyboardHint") : ""}
        </span>
        <button
          type="button"
          className={`${ui.btn} ${ui.btnPrimary}`}
          disabled={submitting || (!selected && !answerText.trim())}
          onClick={() => void submit("pointer")}
        >
          {submitting ? t("tasks.decision.resuming") : t("tasks.decision.confirmAndResume")}
        </button>
      </div>
    </m.div>
  );
}
