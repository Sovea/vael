import type { DecisionRecord } from "@vael/shared";
import { useCallback, useEffect, useState } from "react";
import { vaelApi } from "../api/client.js";
import {
  dismissVirtualKeyboard,
  type SubmitTriggerSource,
  shouldDismissKeyboardOnSubmit,
} from "../lib/input-device.js";
import { useVaelStore } from "../store/vael-store.js";
import ui from "../styles/ui.module.css";
import { MarkdownView } from "./MarkdownView.js";

export function DecisionCard({
  decision,
  isPrimaryPending,
  notice,
}: {
  decision: DecisionRecord;
  isPrimaryPending: boolean;
  notice?: string;
}) {
  const refreshTasks = useVaelStore((s) => s.refreshTasks);
  const [selected, setSelected] = useState<string>(
    decision.options.find((o) => o.recommended)?.id ?? decision.options[0]?.id ?? "",
  );
  const [answerText, setAnswerText] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const submit = useCallback(
    async (source: SubmitTriggerSource) => {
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
    return (
      <div
        style={{
          padding: "10px 14px",
          borderLeft: "2px solid var(--status-review)",
          background: "var(--bg-surface)",
          borderRadius: "var(--radius-sm)",
          fontSize: 13,
          display: "flex",
          flexDirection: "column",
          gap: 3,
        }}
      >
        <div className={ui.rowBetween}>
          <strong>{decision.title}</strong>
          {decision.selectedOption && (
            <span className={ui.badge} data-tone="review">
              {decision.selectedOption}
            </span>
          )}
        </div>
        {decision.answerText && (
          <span style={{ color: "var(--text-secondary)", fontSize: 12.5 }}>
            {decision.answerText}
          </span>
        )}
      </div>
    );
  }

  return (
    <div className={ui.decisionCard}>
      <div className={ui.rowBetween}>
        <strong style={{ fontSize: 14.5 }}>{decision.title}</strong>
        <span className={ui.badge} data-tone="decision">
          Decision needed
        </span>
      </div>

      {notice && <span style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>{notice}</span>}
      {error && (
        <span role="alert" style={{ color: "var(--status-failed)" }}>
          {error}
        </span>
      )}
      {decision.contextMd && <MarkdownView content={decision.contextMd} taskId={decision.taskId} />}

      {decision.options.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {decision.options.map((opt, idx) => (
            <button
              key={opt.id}
              type="button"
              className={ui.optionBtn}
              data-selected={selected === opt.id}
              onClick={() => setSelected(opt.id)}
            >
              <div className={ui.rowBetween}>
                <span className={ui.row} style={{ gap: 8 }}>
                  {isPrimaryPending && idx < 9 && <span className={ui.kbd}>{idx + 1}</span>}
                  <span style={{ fontWeight: 600, fontSize: 13 }}>{opt.label}</span>
                </span>
                {opt.recommended && (
                  <span className={ui.badge} data-tone="review">
                    Recommended
                  </span>
                )}
              </div>
              {opt.description && (
                <span
                  style={{
                    fontSize: 12.5,
                    color: "var(--text-secondary)",
                    paddingLeft: isPrimaryPending && idx < 9 ? 26 : 0,
                  }}
                >
                  {opt.description}
                </span>
              )}
            </button>
          ))}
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
          {isPrimaryPending ? "Press 1–9 to pick, ⌘↵ to confirm" : ""}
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
    </div>
  );
}
