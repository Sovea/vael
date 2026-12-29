import type { Translator, VaelMessageCatalog } from "@vael/i18n";
import { useT } from "@vael/i18n/react";
import {
  type AgentCatalogEntry,
  COUNSEL_SECTIONS,
  type CounselAnswerRecord,
  type CounselOptions,
  type CounselPosition,
  type CounselRecord,
  type CounselSectionKey,
  type CounselSections,
  getTranscriptBlocks,
  MAX_COUNSEL_ADVISERS,
  modelFamilyLabel,
  parseCounselAnswer,
  type RunRecord,
} from "@vael/shared";
import { ChevronRight, Scale } from "lucide-react";
import {
  type CSSProperties,
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { vaelApi } from "../api/client.js";
import { adviserState, counselProgress } from "../lib/counsel.js";
import { formatToolFrontierLine } from "../lib/live-activity.js";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/counsel.module.css";
import ui from "../styles/ui.module.css";
import { Checkbox, CollapsibleMotion } from "../ui/index.js";
import { AgentIcon } from "./AgentIcon.js";
import { MarkdownView, type ParsedFileReference } from "./MarkdownView.js";
import { resolveModelDisplayName } from "./ThinkingEffortSlider.js";

type AgentById = ReadonlyMap<string, AgentCatalogEntry>;

function adviserName(
  agentById: AgentById,
  agentId: string,
  model: string,
  fallback = agentId,
): string {
  const agent = agentById.get(agentId);
  return model === "default" ? (agent?.name ?? fallback) : resolveModelDisplayName(agent, model);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function getCounselPositionLabel(
  position: CounselPosition,
  t: Translator<VaelMessageCatalog>["t"],
): string {
  switch (position) {
    case "kept":
      return t("tasks.counsel.position.kept");
    case "revised":
      return t("tasks.counsel.position.revised");
    case "changed":
      return t("tasks.counsel.position.changed");
    case "unknown":
      return t("tasks.counsel.position.unknown");
  }
}

function getCounselSectionHeading(
  key: CounselSectionKey,
  t: Translator<VaelMessageCatalog>["t"],
): string {
  switch (key) {
    case "recommendation":
      return t("tasks.counsel.sections.recommendation");
    case "reasons":
      return t("tasks.counsel.sections.reasons");
    case "against":
      return t("tasks.counsel.sections.against");
    case "unverified":
      return t("tasks.counsel.sections.unverified");
  }
}

/** Request form for seeking counsel under the latest Lead answer. */
export function SeekCounsel({
  taskId,
  targetRunId,
  open,
  onOpenChange,
  onRequested,
  agentById,
}: {
  taskId: string;
  targetRunId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRequested: () => Promise<void>;
  agentById: AgentById;
}) {
  if (!open) return null;
  return (
    <SeekCounselForm
      taskId={taskId}
      targetRunId={targetRunId}
      agentById={agentById}
      onRequested={onRequested}
      onCancel={() => onOpenChange(false)}
    />
  );
}

function SeekCounselForm({
  taskId,
  targetRunId,
  agentById,
  onRequested,
  onCancel,
}: {
  taskId: string;
  targetRunId: string;
  agentById: AgentById;
  onRequested: () => Promise<void>;
  onCancel: () => void;
}) {
  const { t, format } = useT();
  const openSettings = useVaelStore((s) => s.openSettings);
  const [options, setOptions] = useState<CounselOptions | null>(null);
  const [question, setQuestion] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titleId = useId();

  useEffect(() => {
    let active = true;
    vaelApi
      .getCounselOptions(taskId)
      .then((res) => {
        if (!active) return;
        setOptions(res.options);
        setQuestion(res.options.question);
        setPicked(res.options.advisers.slice(0, MAX_COUNSEL_ADVISERS).map((a) => a.family));
      })
      .catch((err: unknown) => {
        if (active) setError(errorText(err));
      });
    return () => {
      active = false;
    };
  }, [taskId]);

  const advisers = options?.advisers ?? [];
  const names = advisers
    .filter((a) => picked.includes(a.family))
    .map((a) => adviserName(agentById, a.agentId, a.model, a.agentName));

  async function submit() {
    if (busy || picked.length === 0 || !question.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await vaelApi.seekCounsel(taskId, { targetRunId, question, families: picked });
      await onRequested();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  }

  return (
    <section className={styles.card} aria-labelledby={titleId}>
      <div className={styles.head}>
        <h2 id={titleId}>{t("tasks.counsel.askForm.title")}</h2>
      </div>
      <div className={styles.form}>
        {options && advisers.length === 0 ? (
          <p className={styles.note}>
            {t("tasks.counsel.askForm.noAdvisers", {
              leadFamily: modelFamilyLabel(options.leadFamily),
            })}
          </p>
        ) : options ? (
          <>
            <label className={styles.field}>
              <span className={styles.label}>{t("tasks.counsel.askForm.question")}</span>
              <textarea
                className={ui.textarea}
                // biome-ignore lint/a11y/noAutofocus: opened by the user to edit this question
                autoFocus
                rows={3}
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
              />
            </label>
            <fieldset className={styles.advisers}>
              <legend className={styles.label}>{t("tasks.counsel.askForm.whoToAsk")}</legend>
              {advisers.map((a) => {
                const checked = picked.includes(a.family);
                const checkboxId = `counsel-adviser-${a.family}`;
                return (
                  <label key={a.family} htmlFor={checkboxId} className={styles.adviser}>
                    <Checkbox
                      id={checkboxId}
                      checked={checked}
                      disabled={!checked && picked.length >= MAX_COUNSEL_ADVISERS}
                      onCheckedChange={(nextChecked) =>
                        setPicked((prev) =>
                          nextChecked
                            ? prev.includes(a.family)
                              ? prev
                              : [...prev, a.family]
                            : prev.filter((f) => f !== a.family),
                        )
                      }
                    />
                    <AgentIcon agent={agentById.get(a.agentId)} size={16} />
                    <span className={styles.adviserName}>
                      {adviserName(agentById, a.agentId, a.model, a.agentName)}
                    </span>
                    <span className={styles.family}>{modelFamilyLabel(a.family)}</span>
                  </label>
                );
              })}
            </fieldset>
            <p className={styles.note}>
              {advisers.length > MAX_COUNSEL_ADVISERS
                ? picked.length > 1
                  ? t("tasks.counsel.askForm.noteMultipleLimit")
                  : t("tasks.counsel.askForm.noteSingleLimit")
                : picked.length > 1
                  ? t("tasks.counsel.askForm.noteMultiple")
                  : t("tasks.counsel.askForm.noteSingle")}
            </p>
          </>
        ) : error ? null : (
          <p className={styles.note}>{t("tasks.counsel.askForm.lookingForModels")}</p>
        )}
        {error && (
          <p className={styles.error} role="alert">
            {error}
          </p>
        )}
        <div className={styles.actions}>
          {options && advisers.length === 0 ? (
            <button
              type="button"
              className={`${ui.btn} ${ui.btnPrimary}`}
              onClick={() => openSettings("providers")}
            >
              {t("tasks.counsel.askForm.openProviders")}
            </button>
          ) : (
            <button
              type="button"
              className={`${ui.btn} ${ui.btnPrimary}`}
              disabled={busy || names.length === 0 || !question.trim()}
              onClick={() => void submit()}
            >
              {busy
                ? t("tasks.counsel.askForm.asking")
                : names.length > 0
                  ? t("tasks.counsel.askForm.askModels", { names: format.list(names) })
                  : t("tasks.counsel.askForm.chooseModel")}
            </button>
          )}
          <button
            type="button"
            className={`${ui.btn} ${ui.btnGhost}`}
            disabled={busy}
            onClick={onCancel}
          >
            {t("common.actions.cancel")}
          </button>
        </div>
      </div>
    </section>
  );
}

/**
 * Counsel the user chose to read before every adviser had answered. Kept outside the card because
 * the timeline unmounts cards that scroll out of view.
 */
const openedEarly = new Set<string>();

interface AnswerView {
  record: CounselAnswerRecord;
  name: string;
  state: ReturnType<typeof adviserState>;
  /** Null while there is no answer, or when the reply does not follow the requested headings. */
  sections: CounselSections | null;
}

/**
 * Independent answers under the Lead answer they are about. A first answer stays sealed until the
 * others are in, so the fastest model does not set the frame; then all of them open together and
 * can be compared point by point.
 */
export function CounselCard({
  counsel,
  runsById,
  agentById,
  lead,
  leadBusy,
  canAct,
  describeError,
  renderActivity,
  onAskAgain,
  onStop,
  onWeigh,
  onDismiss,
  onShowRun,
  onOpenFile,
  knownFileRefs,
  mountedSlugs,
}: {
  counsel: CounselRecord;
  runsById: ReadonlyMap<string, RunRecord>;
  agentById: AgentById;
  /** Agent of the Lead lane that would weigh the answers. */
  lead: { agentId: string } | null;
  /** The Lead is mid-turn, so its session cannot take the answers yet. */
  leadBusy: boolean;
  canAct: boolean;
  describeError: (answer: CounselAnswerRecord) => string;
  renderActivity: (run: RunRecord) => ReactNode;
  onAskAgain: (runId: string) => Promise<void>;
  onStop: (runIds: string[]) => Promise<void>;
  onWeigh: (counselId: string) => Promise<void>;
  onDismiss: (counselId: string) => Promise<void>;
  onShowRun: (runId: string) => void;
  onOpenFile: (ref: ParsedFileReference) => void;
  knownFileRefs: ReadonlySet<string>;
  mountedSlugs: readonly string[];
}) {
  const { t, format } = useT();
  const openSettings = useVaelStore((s) => s.openSettings);
  const cardRef = useRef<HTMLElement | null>(null);
  const titleId = useId();
  const [early, setEarly] = useState(() => openedEarly.has(counsel.id));
  const [reading, setReading] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const answers = useMemo<AnswerView[]>(
    () =>
      counsel.answers.map((record) => ({
        record,
        name: adviserName(agentById, record.agentId, record.model),
        state: adviserState(record, runsById),
        sections: record.answer ? parseCounselAnswer(record.answer) : null,
      })),
    [counsel.answers, runsById, agentById],
  );
  const { answered, working } = counselProgress(counsel, runsById);
  const pending = counsel.outcome === "pending";
  const open = answered > 0 && (working === 0 || early);

  // Unfold only when the answers open while the card is on screen, not when it is scrolled back.
  const [unfold, setUnfold] = useState({ open, animate: false });
  if (unfold.open !== open) setUnfold({ open, animate: open });

  const names = format.list(answers.map((a) => a.name));
  const waitingFor = format.list(answers.filter((a) => a.state === "working").map((a) => a.name));
  const status =
    working > 0 && answered === 0
      ? t("tasks.counsel.status.waitingFor", { names: waitingFor })
      : t("tasks.counsel.status.answeredProgress", { answered, total: answers.length });

  async function act(key: string, action: () => Promise<void>) {
    setBusy(key);
    setError(null);
    try {
      await action();
      // The pressed button is usually gone now; keep keyboard users on the card.
      cardRef.current?.focus({ preventScroll: true });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  }

  if (counsel.outcome === "dismissed" && !reading) {
    return (
      <section
        ref={cardRef}
        className={styles.card}
        data-folded="true"
        tabIndex={-1}
        aria-labelledby={titleId}
      >
        <div className={styles.head} data-folded="true">
          <h2 id={titleId}>{t("tasks.counsel.dismissed.heading", { names })}</h2>
          <span>
            {t("tasks.counsel.dismissed.label")}
            {answered > 0 && (
              <button type="button" className={styles.link} onClick={() => setReading(true)}>
                {t("tasks.counsel.dismissed.readAgain")}
              </button>
            )}
          </span>
        </div>
      </section>
    );
  }

  const markdown = { taskId: counsel.taskId, onOpenFile, knownFileRefs, mountedSlugs };
  const structured = answers.filter((a) => a.sections !== null);
  const activityRuns = answers.flatMap((a) => {
    const run = runsById.get(a.record.runId);
    return run && a.state !== "working" ? [{ name: a.name, run }] : [];
  });
  const weighedRunStatus = counsel.weighedRunId
    ? (runsById.get(counsel.weighedRunId)?.status ?? counsel.weighedRunStatus)
    : null;
  const isWeighing =
    counsel.outcome === "weighed" &&
    !counsel.position &&
    (weighedRunStatus === "queued" ||
      weighedRunStatus === "starting" ||
      weighedRunStatus === "running");

  const openEarlyNow = () => {
    openedEarly.add(counsel.id);
    setEarly(true);
    cardRef.current?.focus({ preventScroll: true });
  };

  return (
    <section
      ref={cardRef}
      className={styles.card}
      tabIndex={-1}
      aria-labelledby={titleId}
      data-counsel-target={counsel.targetRunId}
    >
      <div className={styles.head}>
        <h2 id={titleId} className={styles.headTitle}>
          <Scale size={13} className={styles.headIcon} />
          <span>{t("tasks.counsel.heading")}</span>
        </h2>
        <span className={styles.headStatus} role="status">
          {status}
          {counsel.outcome === "dismissed" && (
            <button type="button" className={styles.link} onClick={() => setReading(false)}>
              {t("tasks.counsel.fold")}
            </button>
          )}
        </span>
      </div>

      <div className={styles.rows} data-cols={Math.min(Math.max(answers.length, 1), 3)}>
        {answers.map((a, idx) => (
          <div
            key={a.record.id}
            className={styles.row}
            data-said={
              a.state === "answered" ? open || undefined : a.state !== "working" || undefined
            }
            data-unfold={unfold.animate ? "true" : undefined}
            style={{ "--unfold-delay": `${idx * 65}ms` } as CSSProperties}
          >
            <div className={styles.who}>
              <AgentIcon agent={agentById.get(a.record.agentId)} size={16} />
              <span className={styles.whoName}>{a.name}</span>
              <span className={styles.whoFamily}>{modelFamilyLabel(a.record.family)}</span>
            </div>
            {a.state === "working" ? (
              <AdviserProgress runId={a.record.runId} />
            ) : a.state === "answered" ? (
              open ? (
                <div className={styles.say} data-whole={a.sections ? undefined : "true"}>
                  <MarkdownView
                    content={a.sections?.recommendation ?? a.record.answer ?? ""}
                    className={styles.sayText}
                    {...markdown}
                  />
                </div>
              ) : (
                <div className={styles.sealedWrap}>
                  <SealedLetter
                    label={t("tasks.counsel.adviser.openEarlyAria", { name: a.name })}
                    onOpenEarly={openEarlyNow}
                  />
                  <div className={styles.wait}>
                    <span>{t("tasks.counsel.adviser.sealedUntil", { names: waitingFor })}</span>
                    <button type="button" className={styles.link} onClick={openEarlyNow}>
                      {t("tasks.counsel.adviser.openNow")}
                    </button>
                  </div>
                </div>
              )
            ) : (
              <div>
                {a.state === "failed" ? (
                  <p className={styles.error}>{describeError(a.record)}</p>
                ) : (
                  <p className={styles.progress}>{t("tasks.counsel.adviser.stopped")}</p>
                )}
                {canAct && pending && (
                  <div className={styles.actions}>
                    <button
                      type="button"
                      className={ui.btn}
                      disabled={busy !== null}
                      onClick={() => void act("again", () => onAskAgain(a.record.runId))}
                    >
                      {t("tasks.counsel.adviser.askAgain", { name: a.name })}
                    </button>
                    {a.state === "failed" && (
                      <button
                        type="button"
                        className={`${ui.btn} ${ui.btnGhost}`}
                        onClick={() => openSettings("providers")}
                      >
                        {t("tasks.counsel.adviser.checkProvider")}
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        ))}
      </div>

      {((open && structured.length > 0) || (working === 0 && activityRuns.length > 0)) && (
        <div className={styles.points}>
          {open &&
            COUNSEL_SECTIONS.filter((s) => s.key !== "recommendation").map((section) => {
              const views = structured.filter((a) => a.sections?.[section.key]);
              if (views.length === 0) return null;
              return (
                <CounselCollapsibleSection
                  key={section.key}
                  heading={getCounselSectionHeading(section.key, t)}
                  defaultOpen={pending && section.key === "reasons"}
                >
                  <div className={styles.pair} data-cols={Math.min(Math.max(views.length, 1), 3)}>
                    {views.map((a) => (
                      <div key={a.record.id}>
                        <h3>{a.name}</h3>
                        <MarkdownView
                          content={a.sections?.[section.key] ?? ""}
                          className={styles.pointText}
                          {...markdown}
                        />
                      </div>
                    ))}
                  </div>
                </CounselCollapsibleSection>
              );
            })}
          {working === 0 && activityRuns.length > 0 && (
            <Activity runs={activityRuns} renderActivity={renderActivity} />
          )}
        </div>
      )}

      {counsel.outcome === "weighed" ? (
        <div className={styles.lead} data-weighing={isWeighing ? "true" : undefined}>
          <div className={styles.leadWeighed}>
            <div className={styles.leadWeighedHead}>
              <LeadName
                lead={(counsel.weighedRunId && runsById.get(counsel.weighedRunId)) || lead}
                agentById={agentById}
              />
              {counsel.position && (
                <span className={styles.position} data-position={counsel.position}>
                  {getCounselPositionLabel(counsel.position, t)}
                </span>
              )}
            </div>
            <WeighingResult
              counsel={counsel}
              runsById={runsById}
              onShowRun={onShowRun}
              markdown={markdown}
            />
          </div>
        </div>
      ) : pending && canAct ? (
        <div
          className={styles.lead}
          data-quiet={working > 0 || answered === 0 ? "true" : undefined}
        >
          {working > 0 ? (
            <div className={styles.actions}>
              <button
                type="button"
                className={`${ui.btn} ${ui.btnGhost}`}
                disabled={busy !== null}
                onClick={() =>
                  void act("stop", () =>
                    onStop(answers.filter((a) => a.state === "working").map((a) => a.record.runId)),
                  )
                }
              >
                {busy === "stop"
                  ? t("tasks.counsel.stopping")
                  : answered > 0
                    ? t("tasks.counsel.stopWaiting")
                    : t("tasks.counsel.stop")}
              </button>
            </div>
          ) : answered === 0 ? (
            <div className={styles.actions}>
              <button
                type="button"
                className={`${ui.btn} ${ui.btnGhost}`}
                disabled={busy !== null}
                onClick={() => void act("dismiss", () => onDismiss(counsel.id))}
              >
                {t("common.actions.dismiss")}
              </button>
            </div>
          ) : (
            <div className={styles.leadBar}>
              <LeadName lead={lead} agentById={agentById} />
              <div className={styles.leadActionGroup}>
                {leadBusy && (
                  <span className={styles.note}>{t("tasks.counsel.lead.availableWhenDone")}</span>
                )}
                <div className={styles.actions}>
                  <button
                    type="button"
                    className={`${ui.btn} ${ui.btnGhost}`}
                    disabled={busy !== null}
                    onClick={() => void act("dismiss", () => onDismiss(counsel.id))}
                  >
                    {t("common.actions.dismiss")}
                  </button>
                  <button
                    type="button"
                    className={`${ui.btn} ${ui.btnPrimary}`}
                    disabled={busy !== null || leadBusy}
                    onClick={() => void act("weigh", () => onWeigh(counsel.id))}
                  >
                    {busy === "weigh"
                      ? t("tasks.counsel.lead.asking")
                      : t("tasks.counsel.lead.askToWeigh", { count: answered })}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      ) : null}
      {error && (
        <p className={`${styles.error} ${styles.cardError}`} role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

function SealedLetter({ label, onOpenEarly }: { label: string; onOpenEarly: () => void }) {
  return (
    <button
      type="button"
      className={styles.letterBtn}
      aria-label={label}
      title={label}
      onClick={onOpenEarly}
    >
      <div className={styles.letter} aria-hidden="true">
        <svg viewBox="0 0 100 68" preserveAspectRatio="none" role="presentation">
          <path className={styles.letterSideFold} d="M0 68 L36 33 M100 68 L64 33" />
          <path className={styles.letterFlapShadow} d="M0 1 L50 42 L100 1 L100 6 L50 47 L0 6 Z" />
          <path className={styles.letterFlapFill} d="M0 0 L50 38 L100 0 Z" />
        </svg>
        <i className={styles.seal} />
      </div>
    </button>
  );
}

function CounselCollapsibleSection({
  heading,
  defaultOpen,
  children,
}: {
  heading: string;
  defaultOpen: boolean;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(defaultOpen);
  return (
    <div className={styles.sectionBlock}>
      <button
        type="button"
        className={styles.sectionToggle}
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        <span>{heading}</span>
        <ChevronRight size={12} className={styles.sectionChevron} aria-hidden="true" />
      </button>
      <CollapsibleMotion open={expanded}>{children}</CollapsibleMotion>
    </div>
  );
}

/** What a working adviser is doing. Never its text, which would break the seal. */
function AdviserProgress({ runId }: { runId: string }) {
  const { t } = useT();
  const activity = useVaelStore((s) => {
    const blocks = getTranscriptBlocks(s.liveTranscripts[runId]);
    for (let i = blocks.length - 1; i >= 0; i -= 1) {
      const block = blocks[i];
      if (block?.kind === "tool" && block.tool.status === "running") {
        return formatToolFrontierLine(block.tool, t);
      }
    }
    return null;
  });
  return (
    <div className={styles.progressLive}>
      <span className={styles.progressDot} aria-hidden="true" />
      <span>{activity ?? t("tasks.counsel.adviser.thinking")}</span>
    </div>
  );
}

function LeadName({ lead, agentById }: { lead: { agentId: string } | null; agentById: AgentById }) {
  const { t } = useT();
  return (
    <div className={styles.leadWho}>
      <AgentIcon agent={lead ? agentById.get(lead.agentId) : null} size={16} />
      <span>{t("tasks.counsel.lead.label")}</span>
    </div>
  );
}

function WeighingResult({
  counsel,
  runsById,
  onShowRun,
  markdown,
}: {
  counsel: CounselRecord;
  runsById: ReadonlyMap<string, RunRecord>;
  onShowRun: (runId: string) => void;
  markdown: Pick<
    Parameters<typeof MarkdownView>[0],
    "onOpenFile" | "knownFileRefs" | "mountedSlugs"
  >;
}) {
  const { t } = useT();
  const { weighedRunId, position } = counsel;
  const status = weighedRunId
    ? (runsById.get(weighedRunId)?.status ?? counsel.weighedRunStatus)
    : null;
  const readReply = weighedRunId && (
    <button type="button" className={styles.link} onClick={() => onShowRun(weighedRunId)}>
      {t("tasks.counsel.lead.readReply")}
    </button>
  );
  if (position) {
    return (
      <div className={styles.weighBody}>
        {counsel.conclusion && (
          <MarkdownView content={counsel.conclusion} className={styles.sayText} {...markdown} />
        )}
        {readReply}
      </div>
    );
  }
  if (status === "queued" || status === "starting" || status === "running") {
    return (
      <div className={styles.progressLive}>
        <span className={styles.progressDot} aria-hidden="true" />
        <span className={styles.progressShimmer}>{t("tasks.counsel.lead.weighing")}</span>
      </div>
    );
  }
  return (
    <div className={styles.progress}>
      {status === "failed" || status === "cancelled"
        ? t("tasks.counsel.lead.didNotFinish")
        : t("tasks.counsel.lead.followingUp")}{" "}
      {readReply}
    </div>
  );
}

/** Mounted on demand: transcripts are long, and most readers only need the answers. */
function Activity({
  runs,
  renderActivity,
}: {
  runs: ReadonlyArray<{ name: string; run: RunRecord }>;
  renderActivity: (run: RunRecord) => ReactNode;
}) {
  const { t } = useT();
  const [shown, setShown] = useState(false);
  return (
    <div className={styles.sectionBlock}>
      <button
        type="button"
        className={styles.sectionToggle}
        aria-expanded={shown}
        onClick={() => setShown((v) => !v)}
      >
        <span>{t("tasks.counsel.activity")}</span>
        <ChevronRight size={12} className={styles.sectionChevron} aria-hidden="true" />
      </button>
      <CollapsibleMotion open={shown}>
        <div className={styles.activity}>
          {runs.map(({ name, run }) => (
            <div key={run.id}>
              <h3>{name}</h3>
              {renderActivity(run)}
            </div>
          ))}
        </div>
      </CollapsibleMotion>
    </div>
  );
}
