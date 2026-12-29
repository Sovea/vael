import { useT } from "@vael/i18n/react";
import type {
  ElicitationContentValue,
  PendingElicitationRequest,
  RunElicitationField,
} from "@vael/shared";
import {
  AlertCircle,
  Check,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Lock,
  Minus,
  Plus,
} from "lucide-react";
import { AnimatePresence } from "motion/react";
import * as m from "motion/react-m";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  dismissVirtualKeyboard,
  type SubmitTriggerSource,
  shouldDismissKeyboardOnSubmit,
} from "../../lib/input-device.js";
import { useVaelStore } from "../../store/vael-store.js";
import ui from "../../styles/ui.module.css";
import {
  Checkbox,
  CollapsibleMotion,
  Input,
  SwitchRow,
  VAEL_SPRING_GENTLE,
  VAEL_SPRING_SNAPPY,
} from "../../ui/index.js";
import { MarkdownView } from "../MarkdownView.js";
import styles from "./elicitation-card.module.css";
import {
  buildInitialFieldState,
  buildValidatedContent,
  type FieldValidationError,
  type FieldValidationResult,
  type FieldValueState,
  parseSafeExternalUrl,
} from "./elicitation-validation.js";

function formatFieldError(
  error: FieldValidationError | null,
  t: ReturnType<typeof useT>["t"],
): string | null {
  if (!error || error.kind === "required") return null;
  switch (error.kind) {
    case "number":
      return t("tasks.elicitation.invalidNumber");
    case "integer":
      return t("tasks.elicitation.invalidInteger");
    case "min":
      return t("tasks.elicitation.invalidMin", { min: error.min });
    case "max":
      return t("tasks.elicitation.invalidMax", { max: error.max });
    case "minLength":
      return t("tasks.elicitation.invalidMinLength", { min: error.min });
    case "maxLength":
      return t("tasks.elicitation.invalidMaxLength", { max: error.max });
    case "pattern":
      return t("tasks.elicitation.invalidFormat");
    case "minItems":
    case "maxItems":
      return null;
  }
}

function stepNumericValue(
  currentRaw: string | boolean | string[] | undefined,
  delta: number,
  field: RunElicitationField,
): string {
  const parsed =
    typeof currentRaw === "string" && currentRaw.trim() !== "" ? Number(currentRaw) : 0;
  const base = Number.isFinite(parsed) ? parsed : 0;
  let next = base + delta;
  if (field.minimum !== null && field.minimum !== undefined) {
    next = Math.max(field.minimum, next);
  }
  if (field.maximum !== null && field.maximum !== undefined) {
    next = Math.min(field.maximum, next);
  }
  if (field.type === "integer") {
    next = Math.round(next);
  } else {
    next = Math.round(next * 1000) / 1000;
  }
  return String(next);
}

export function ElicitationCard({
  request,
  isPrimaryPending,
}: {
  request: PendingElicitationRequest;
  isPrimaryPending: boolean;
}) {
  const { t } = useT();
  const respondRunElicitation = useVaelStore((s) => s.respondRunElicitation);
  const idPrefix = useId();
  const tabPlateId = `${idPrefix}-tab-plate`;

  const [values, setValues] = useState<FieldValueState>(() =>
    buildInitialFieldState(request.fields),
  );
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [shakeCount, setShakeCount] = useState(0);
  const [urlOpened, setUrlOpened] = useState(false);

  // Multi-field focused stepper state
  const isMultiFieldForm = request.mode === "form" && request.fields.length > 1;
  const [showAllFields, setShowAllFields] = useState(false);
  const [activeStepIndex, setActiveStepIndex] = useState(0);
  const [stepDirection, setStepDirection] = useState<1 | -1>(1);
  const autoAdvanceRef = useRef<number | null>(null);

  const clearAutoAdvance = useCallback(() => {
    if (autoAdvanceRef.current !== null) {
      window.clearTimeout(autoAdvanceRef.current);
      autoAdvanceRef.current = null;
    }
  }, []);

  useEffect(() => clearAutoAdvance, [clearAutoAdvance]);

  const clampedStepIndex = Math.min(
    Math.max(0, activeStepIndex),
    Math.max(0, request.fields.length - 1),
  );

  const goToStep = useCallback(
    (nextIndex: number) => {
      clearAutoAdvance();
      if (nextIndex < 0 || nextIndex >= request.fields.length) return;
      if (nextIndex === clampedStepIndex) return;
      setStepDirection(nextIndex > clampedStepIndex ? 1 : -1);
      setActiveStepIndex(nextIndex);
    },
    [clearAutoAdvance, clampedStepIndex, request.fields.length],
  );

  const validation = useMemo(
    () =>
      request.mode === "form"
        ? buildValidatedContent(request.fields, values)
        : {
            valid: true,
            content: {} as Record<string, ElicitationContentValue>,
            results: {} as Record<string, FieldValidationResult>,
            completedCount: 0,
          },
    [request.mode, request.fields, values],
  );

  // Active enum field eligible for 1-9 & Up/Down keyboard shortcuts
  const activeEnumField = useMemo(() => {
    if (request.mode !== "form") return null;
    if (isMultiFieldForm && !showAllFields) {
      const current = request.fields[clampedStepIndex];
      return current && current.type === "enum" && (current.options?.length ?? 0) > 0
        ? current
        : null;
    }
    const enumFields = request.fields.filter(
      (f) => f.type === "enum" && (f.options?.length ?? 0) > 0,
    );
    return enumFields.length === 1 ? (enumFields[0] ?? null) : null;
  }, [request.mode, request.fields, isMultiFieldForm, showAllFields, clampedStepIndex]);

  const updateFieldValue = useCallback(
    (fieldName: string, nextValue: string | boolean | string[]) => {
      setSubmitError(null);
      setValues((prev) => ({ ...prev, [fieldName]: nextValue }));
    },
    [],
  );

  const selectEnumOption = useCallback(
    (field: RunElicitationField, optionValue: string, allowAutoAdvance: boolean) => {
      setSubmitError(null);
      const prevValue = values[field.name];
      const nextValue = !field.required && prevValue === optionValue ? "" : optionValue;
      setValues((prev) => ({ ...prev, [field.name]: nextValue }));

      if (
        allowAutoAdvance &&
        isMultiFieldForm &&
        !showAllFields &&
        nextValue !== "" &&
        nextValue !== prevValue &&
        clampedStepIndex < request.fields.length - 1
      ) {
        clearAutoAdvance();
        autoAdvanceRef.current = window.setTimeout(() => {
          autoAdvanceRef.current = null;
          setStepDirection(1);
          setActiveStepIndex((idx) => Math.min(request.fields.length - 1, idx + 1));
        }, 230);
      }
    },
    [
      values,
      isMultiFieldForm,
      showAllFields,
      clampedStepIndex,
      request.fields.length,
      clearAutoAdvance,
    ],
  );

  const submitAction = useCallback(
    async (action: "accept" | "decline" | "cancel", source: SubmitTriggerSource = "pointer") => {
      if (submitting) return;
      if (action === "accept" && request.mode === "form" && !validation.valid) return;
      clearAutoAdvance();
      if (shouldDismissKeyboardOnSubmit(source)) {
        dismissVirtualKeyboard();
      }
      setSubmitting(true);
      setSubmitError(null);
      try {
        await respondRunElicitation(request.runId, request.requestId, {
          action,
          ...(action === "accept" && request.mode === "form"
            ? { content: validation.content }
            : {}),
        });
      } catch (err) {
        const message =
          err instanceof Error && err.message.trim()
            ? err.message.trim()
            : t("tasks.elicitation.submitError");
        setSubmitError(message);
        setShakeCount((n) => n + 1);
      } finally {
        setSubmitting(false);
      }
    },
    [
      submitting,
      request.mode,
      request.runId,
      request.requestId,
      validation,
      clearAutoAdvance,
      respondRunElicitation,
      t,
    ],
  );

  useEffect(() => {
    if (!isPrimaryPending) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      const inInput = tag === "INPUT" || tag === "TEXTAREA" || Boolean(target?.isContentEditable);

      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        if (request.mode === "url" || validation.valid) {
          e.preventDefault();
          void submitAction("accept", "keyboard");
        }
        return;
      }

      if (inInput || e.metaKey || e.ctrlKey || e.altKey) return;

      if (activeEnumField?.options) {
        const idx = Number(e.key) - 1;
        if (idx >= 0 && idx < Math.min(9, activeEnumField.options.length)) {
          const opt = activeEnumField.options[idx];
          if (opt) {
            e.preventDefault();
            selectEnumOption(activeEnumField, opt.value, true);
            return;
          }
        }

        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          const opts = activeEnumField.options;
          if (opts.length > 0) {
            const curVal =
              typeof values[activeEnumField.name] === "string" ? values[activeEnumField.name] : "";
            const curIdx = opts.findIndex((o) => o.value === curVal);
            const nextIdx =
              e.key === "ArrowDown"
                ? (curIdx + 1 + opts.length) % opts.length
                : (curIdx - 1 + opts.length) % opts.length;
            const nextOpt = opts[nextIdx];
            if (nextOpt) {
              e.preventDefault();
              selectEnumOption(activeEnumField, nextOpt.value, false);
            }
          }
          return;
        }
      }

      if (isMultiFieldForm && !showAllFields) {
        if (e.key === "ArrowRight" && clampedStepIndex < request.fields.length - 1) {
          e.preventDefault();
          goToStep(clampedStepIndex + 1);
        } else if (e.key === "ArrowLeft" && clampedStepIndex > 0) {
          e.preventDefault();
          goToStep(clampedStepIndex - 1);
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    isPrimaryPending,
    activeEnumField,
    values,
    isMultiFieldForm,
    showAllFields,
    clampedStepIndex,
    request.fields.length,
    request.mode,
    validation.valid,
    selectEnumOption,
    goToStep,
    submitAction,
  ]);

  const cardTitle = request.title?.trim() || t("tasks.elicitation.title");
  const showMessageBody = Boolean(request.message?.trim()) && request.message.trim() !== cardTitle;
  const parsedUrl = useMemo(() => parseSafeExternalUrl(request.url), [request.url]);
  const showDescription =
    Boolean(request.description?.trim()) &&
    request.description?.trim() !== request.message.trim() &&
    request.description?.trim() !== cardTitle;

  const renderField = (field: RunElicitationField, isFocusedStep: boolean) => {
    const fieldId = `${idPrefix}-${field.name}`;
    const fieldVal = values[field.name];
    const fieldRes = validation.results[field.name];
    const showFieldTitle =
      request.fields.length > 1 ||
      (field.title.trim() !== cardTitle && field.title.trim() !== request.message.trim());

    if (field.type === "boolean") {
      return (
        <div key={field.name} className={styles.fieldBlock}>
          <SwitchRow
            id={fieldId}
            rowClassName={styles.switchWell}
            label={field.title}
            description={field.description ?? undefined}
            checked={Boolean(fieldVal)}
            disabled={submitting}
            onCheckedChange={(checked) => updateFieldValue(field.name, checked)}
          />
        </div>
      );
    }

    if (field.type === "enum" && field.options && field.options.length > 0) {
      const selectedVal = typeof fieldVal === "string" ? fieldVal : "";
      const isQuickEnum = activeEnumField?.name === field.name;
      const plateId = `${fieldId}-plate`;

      return (
        <div key={field.name} className={styles.fieldBlock}>
          {showFieldTitle && (
            <div className={styles.fieldHead}>
              <span className={styles.fieldTitle}>
                {field.title}
                {field.required && <span className={styles.fieldReq}>*</span>}
              </span>
              {!field.required && (
                <span className={styles.metaPill}>{t("tasks.elicitation.optional")}</span>
              )}
            </div>
          )}
          {field.description && <p className={styles.fieldDesc}>{field.description}</p>}
          <div className={styles.optionList}>
            {field.options.map((opt, idx) => {
              const isSelected = selectedVal === opt.value;
              const showKeycap = isPrimaryPending && isQuickEnum && idx < 9;
              return (
                <button
                  key={opt.value}
                  type="button"
                  aria-pressed={isSelected}
                  className={styles.optionRow}
                  data-selected={isSelected}
                  disabled={submitting}
                  onClick={() => selectEnumOption(field, opt.value, isFocusedStep)}
                >
                  {isSelected && (
                    <m.span
                      layoutId={plateId}
                      className={styles.optionPlate}
                      transition={VAEL_SPRING_SNAPPY}
                      aria-hidden="true"
                    />
                  )}
                  <div className={styles.optionContent}>
                    {showKeycap && <span className={styles.optionKey}>{idx + 1}</span>}
                    <div className={styles.optionCopy}>
                      <span className={styles.optionLabel}>{opt.label}</span>
                      {opt.description && (
                        <span className={styles.optionDesc}>{opt.description}</span>
                      )}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      );
    }

    if (field.type === "multiselect" && field.options && field.options.length > 0) {
      const selectedList = Array.isArray(fieldVal) ? fieldVal : [];
      const selectedSet = new Set(selectedList);
      const hasMax = field.maxItems !== null && field.maxItems !== undefined;
      const atMax = hasMax && selectedList.length >= (field.maxItems ?? 0);
      const countTone = fieldRes?.valid
        ? selectedList.length > 0
          ? "valid"
          : undefined
        : selectedList.length > 0
          ? "invalid"
          : undefined;
      const countText = hasMax
        ? t("tasks.elicitation.multiSelectCountMax", {
            selected: selectedList.length,
            max: field.maxItems ?? 0,
          })
        : selectedList.length > 0
          ? t("tasks.elicitation.multiSelectCount", { selected: selectedList.length })
          : t("tasks.elicitation.multiSelectHint");

      return (
        <div key={field.name} className={styles.fieldBlock}>
          <div className={styles.fieldHead}>
            {showFieldTitle ? (
              <span className={styles.fieldTitle}>
                {field.title}
                {field.required && <span className={styles.fieldReq}>*</span>}
              </span>
            ) : (
              <span />
            )}
            <span className={styles.metaPill} data-tone={countTone}>
              {countText}
            </span>
          </div>
          {field.description && <p className={styles.fieldDesc}>{field.description}</p>}
          <fieldset className={styles.checkList} aria-label={field.title}>
            {field.options.map((opt) => {
              const isChecked = selectedSet.has(opt.value);
              const optId = `${fieldId}-${opt.value}`;
              const disableOption = submitting || (!isChecked && atMax);
              return (
                <label
                  key={opt.value}
                  htmlFor={optId}
                  className={styles.checkRow}
                  data-selected={isChecked}
                  data-disabled={disableOption}
                >
                  <span style={{ paddingTop: 2 }}>
                    <Checkbox
                      id={optId}
                      checked={isChecked}
                      disabled={disableOption}
                      ariaLabel={opt.label}
                      onCheckedChange={(checked) => {
                        setSubmitError(null);
                        setValues((prev) => {
                          const cur = Array.isArray(prev[field.name])
                            ? (prev[field.name] as string[])
                            : [];
                          const next = checked
                            ? [...cur.filter((v) => v !== opt.value), opt.value]
                            : cur.filter((v) => v !== opt.value);
                          return { ...prev, [field.name]: next };
                        });
                      }}
                    />
                  </span>
                  <div className={styles.optionCopy}>
                    <span className={styles.checkLabel}>{opt.label}</span>
                    {opt.description && (
                      <span className={styles.optionDesc}>{opt.description}</span>
                    )}
                  </div>
                </label>
              );
            })}
          </fieldset>
        </div>
      );
    }

    const isNumeric = field.type === "number" || field.type === "integer";
    const stringValue = typeof fieldVal === "string" ? fieldVal : "";
    const showInvalid = Boolean(fieldRes && !fieldRes.valid && fieldRes.hasValue);
    const showValidTick = Boolean(fieldRes?.valid && fieldRes.hasValue && !isNumeric);
    const inlineError = showInvalid ? formatFieldError(fieldRes?.error ?? null, t) : null;

    if (isNumeric) {
      const rangeBadge =
        field.minimum !== null &&
        field.minimum !== undefined &&
        field.maximum !== null &&
        field.maximum !== undefined
          ? `${field.minimum}–${field.maximum}`
          : field.minimum !== null && field.minimum !== undefined
            ? `≥ ${field.minimum}`
            : field.maximum !== null && field.maximum !== undefined
              ? `≤ ${field.maximum}`
              : null;

      return (
        <div key={field.name} className={styles.fieldBlock}>
          {showFieldTitle && (
            <div className={styles.fieldHead}>
              <label htmlFor={fieldId} className={styles.fieldTitle}>
                {field.title}
                {field.required && <span className={styles.fieldReq}>*</span>}
              </label>
              {rangeBadge ? (
                <span className={styles.metaPill} data-tone={showInvalid ? "invalid" : undefined}>
                  {rangeBadge}
                </span>
              ) : !field.required ? (
                <span className={styles.metaPill}>{t("tasks.elicitation.optional")}</span>
              ) : null}
            </div>
          )}
          {field.description && <p className={styles.fieldDesc}>{field.description}</p>}
          <div className={styles.numericRow}>
            <div className={styles.stepperShell}>
              <button
                type="button"
                className={styles.stepperBtn}
                disabled={submitting}
                aria-label={t("tasks.elicitation.decrease")}
                onClick={() => updateFieldValue(field.name, stepNumericValue(fieldVal, -1, field))}
              >
                <Minus size={13} />
              </button>
              <Input
                id={fieldId}
                type="number"
                mono
                invalid={showInvalid}
                wrapperClassName={styles.stepperInput}
                value={stringValue}
                disabled={submitting}
                placeholder={t("tasks.elicitation.numberPlaceholder")}
                min={field.minimum ?? undefined}
                max={field.maximum ?? undefined}
                step={field.type === "integer" ? 1 : "any"}
                onChange={(e) => updateFieldValue(field.name, e.target.value)}
              />
              <button
                type="button"
                className={styles.stepperBtn}
                disabled={submitting}
                aria-label={t("tasks.elicitation.increase")}
                onClick={() => updateFieldValue(field.name, stepNumericValue(fieldVal, 1, field))}
              >
                <Plus size={13} />
              </button>
            </div>
          </div>
          {inlineError && <span className={styles.fieldErrorHint}>{inlineError}</span>}
        </div>
      );
    }

    const inputType = field.secret
      ? "password"
      : field.format === "email"
        ? "email"
        : field.format === "uri"
          ? "url"
          : field.format === "date"
            ? "date"
            : "text";

    return (
      <div key={field.name} className={styles.fieldBlock}>
        {showFieldTitle && (
          <div className={styles.fieldHead}>
            <label htmlFor={fieldId} className={styles.fieldTitle}>
              {field.title}
              {field.required && <span className={styles.fieldReq}>*</span>}
            </label>
            {!field.required && (
              <span className={styles.metaPill}>{t("tasks.elicitation.optional")}</span>
            )}
          </div>
        )}
        {field.description && <p className={styles.fieldDesc}>{field.description}</p>}
        <Input
          id={fieldId}
          type={inputType}
          mono={Boolean(field.pattern || field.format === "uri")}
          invalid={showInvalid}
          value={stringValue}
          disabled={submitting}
          placeholder={t("tasks.elicitation.textPlaceholder")}
          minLength={field.minLength ?? undefined}
          maxLength={field.maxLength ?? undefined}
          suffix={
            showValidTick ? (
              <Check size={14} style={{ color: "var(--status-review)" }} aria-hidden="true" />
            ) : undefined
          }
          onChange={(e) => updateFieldValue(field.name, e.target.value)}
        />
        {inlineError && <span className={styles.fieldErrorHint}>{inlineError}</span>}
      </div>
    );
  };

  const activeStepField = request.fields[clampedStepIndex];
  const isFirstStep = clampedStepIndex === 0;
  const isLastStep = clampedStepIndex >= request.fields.length - 1;
  const quickPickCount =
    isPrimaryPending && activeEnumField?.options ? Math.min(9, activeEnumField.options.length) : 0;

  return (
    <m.div
      className={styles.card}
      initial={{ opacity: 0, y: 8, scale: 0.99 }}
      animate={
        shakeCount > 0
          ? { opacity: 1, y: 0, scale: 1, x: [0, -5, 5, -3, 2, 0] }
          : { opacity: 1, y: 0, scale: 1, x: 0 }
      }
      transition={
        shakeCount > 0
          ? { x: { duration: 0.34, ease: "easeOut" }, default: VAEL_SPRING_GENTLE }
          : VAEL_SPRING_GENTLE
      }
    >
      {/* Header */}
      <div className={styles.head}>
        <div className={styles.kickerRow}>
          <span className={styles.kicker}>
            <span className={styles.kickerDot} aria-hidden="true" />
            <span>{t("tasks.elicitation.waiting")}</span>
          </span>

          <div className={styles.kickerTools}>
            {isMultiFieldForm ? (
              <>
                <span className={styles.stepCounter}>
                  {t("tasks.elicitation.progress", {
                    done: validation.completedCount,
                    total: request.fields.length,
                  })}
                </span>
                <button
                  type="button"
                  className={styles.modeToggle}
                  onClick={() => {
                    clearAutoAdvance();
                    setShowAllFields((v) => !v);
                  }}
                >
                  {showAllFields
                    ? t("tasks.elicitation.focusSingle")
                    : t("tasks.elicitation.expandAll")}
                </button>
              </>
            ) : quickPickCount > 1 ? (
              <span className={styles.quickHint}>
                {t("tasks.elicitation.quickPickHint", { count: quickPickCount })}
              </span>
            ) : null}
          </div>
        </div>

        <h3 className={styles.prompt}>{cardTitle}</h3>

        {showMessageBody && (
          <div className={styles.messageBody}>
            <MarkdownView content={request.message} taskId={request.taskId} />
          </div>
        )}

        {showDescription && <p className={styles.description}>{request.description}</p>}
      </div>

      {/* Multi-Question Horizontal Spring Tabs */}
      {isMultiFieldForm && !showAllFields && (
        <div className={styles.tabsWrap}>
          <div className={styles.tabsRail} role="tablist" aria-label={cardTitle}>
            {request.fields.map((field, idx) => {
              const selected = idx === clampedStepIndex;
              const fieldRes = validation.results[field.name];
              const isDone = Boolean(fieldRes?.valid && (fieldRes.hasValue || !field.required));
              return (
                <button
                  key={field.name}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  data-answered={isDone}
                  className={styles.tabBtn}
                  onClick={() => goToStep(idx)}
                >
                  {selected && (
                    <m.span
                      layoutId={tabPlateId}
                      className={styles.tabPlate}
                      transition={VAEL_SPRING_SNAPPY}
                      aria-hidden="true"
                    />
                  )}
                  <span className={styles.tabBadge}>
                    {isDone ? <Check size={9} strokeWidth={2.8} /> : idx + 1}
                  </span>
                  <span className={styles.tabLabel}>{field.title}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Body */}
      <div className={styles.body}>
        <CollapsibleMotion open={Boolean(submitError)}>
          {submitError && (
            <div className={styles.errorBanner} role="alert">
              <AlertCircle size={14} style={{ flexShrink: 0, marginTop: 2 }} aria-hidden="true" />
              <span>{submitError}</span>
            </div>
          )}
        </CollapsibleMotion>

        {/* URL OAuth 2-Stage Handoff */}
        {request.mode === "url" && (
          <>
            {parsedUrl && (
              <div className={styles.oauthWell}>
                <div className={styles.oauthHostRow}>
                  <span className={styles.oauthHostBadge}>
                    <span className={styles.oauthLock} aria-hidden="true">
                      <Lock size={11} />
                    </span>
                    <span>
                      {parsedUrl.protocol}
                      {"//"}
                      {parsedUrl.host}
                    </span>
                  </span>
                  {parsedUrl.protocol === "https:" && (
                    <span className={styles.oauthTls}>{t("tasks.elicitation.tlsVerified")}</span>
                  )}
                </div>
                <div className={styles.oauthUrl} title={parsedUrl.href}>
                  {parsedUrl.protocol}
                  {"//"}
                  <span className={styles.oauthUrlHost}>{parsedUrl.host}</span>
                  {parsedUrl.pathAndQuery}
                </div>
              </div>
            )}

            <CollapsibleMotion open={urlOpened}>
              <div className={styles.oauthWaiting}>
                <span className={styles.spinner} aria-hidden="true" />
                <span>{t("tasks.elicitation.urlWaiting")}</span>
              </div>
            </CollapsibleMotion>

            {!urlOpened && (
              <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                {t("tasks.elicitation.urlHint")}
              </span>
            )}
          </>
        )}

        {/* Form Fields (Single-Step Focused OR All-in-One) */}
        {request.mode === "form" &&
          request.fields.length > 0 &&
          (isMultiFieldForm && !showAllFields && activeStepField ? (
            <AnimatePresence mode="wait" initial={false}>
              <m.div
                key={activeStepField.name}
                initial={{ opacity: 0, x: stepDirection * 12 }}
                animate={{ opacity: 1, x: 0 }}
                exit={{ opacity: 0, x: stepDirection * -12 }}
                transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
              >
                {renderField(activeStepField, true)}
              </m.div>
            </AnimatePresence>
          ) : (
            <div className={styles.allFieldsStack}>
              {request.fields.map((field) => renderField(field, false))}
            </div>
          ))}
      </div>

      {/* Footer */}
      <div className={styles.foot}>
        <div className={styles.footLeft}>
          <button
            type="button"
            className={`${ui.btn} ${ui.btnGhost}`}
            disabled={submitting}
            onClick={() => void submitAction("cancel", "pointer")}
          >
            {t("tasks.elicitation.cancel")}
          </button>
          {request.mode === "form" && (
            <button
              type="button"
              className={`${ui.btn} ${ui.btnGhost}`}
              disabled={submitting}
              onClick={() => void submitAction("decline", "pointer")}
            >
              {t("tasks.elicitation.decline")}
            </button>
          )}
          {isMultiFieldForm && !showAllFields && !isFirstStep && (
            <button
              type="button"
              className={`${ui.btn} ${ui.btnGhost}`}
              disabled={submitting}
              onClick={() => goToStep(clampedStepIndex - 1)}
            >
              <ChevronLeft size={13} />
              <span>{t("tasks.elicitation.prev")}</span>
            </button>
          )}
        </div>

        <div className={styles.footRight}>
          {isMultiFieldForm && !showAllFields && !isLastStep && (
            <button
              type="button"
              className={ui.btn}
              disabled={submitting}
              onClick={() => goToStep(clampedStepIndex + 1)}
            >
              <span>{t("tasks.elicitation.next")}</span>
              <ChevronRight size={13} />
            </button>
          )}

          {request.mode === "url" && parsedUrl && !urlOpened ? (
            <>
              <button
                type="button"
                className={ui.btn}
                disabled={submitting}
                onClick={() => void submitAction("accept", "pointer")}
              >
                {submitting ? t("tasks.elicitation.submitting") : t("tasks.elicitation.continue")}
              </button>
              <a
                href={parsedUrl.href}
                target="_blank"
                rel="noopener noreferrer"
                className={`${ui.btn} ${ui.btnPrimary}`}
                style={{ textDecoration: "none" }}
                onClick={() => setUrlOpened(true)}
              >
                <span>{t("tasks.elicitation.openHost", { host: parsedUrl.host })}</span>
                <ExternalLink size={12} />
              </a>
            </>
          ) : (
            <>
              {request.mode === "url" && parsedUrl && urlOpened && (
                <a
                  href={parsedUrl.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={`${ui.btn} ${ui.btnGhost}`}
                  style={{ textDecoration: "none" }}
                >
                  <span>{t("tasks.elicitation.reopenLink")}</span>
                  <ExternalLink size={11} />
                </a>
              )}
              <button
                type="button"
                className={`${ui.btn} ${ui.btnPrimary}`}
                disabled={submitting || (request.mode === "form" && !validation.valid)}
                onClick={() => void submitAction("accept", "pointer")}
              >
                <span>
                  {submitting
                    ? t("tasks.elicitation.submitting")
                    : submitError
                      ? t("tasks.elicitation.retry")
                      : request.mode === "url"
                        ? urlOpened
                          ? t("tasks.elicitation.urlCompleted")
                          : t("tasks.elicitation.continue")
                        : t("tasks.elicitation.submit")}
                </span>
                {isPrimaryPending && !submitting && (
                  <span className={styles.kbdCap} aria-hidden="true">
                    ⌘↵
                  </span>
                )}
              </button>
            </>
          )}
        </div>
      </div>
    </m.div>
  );
}
