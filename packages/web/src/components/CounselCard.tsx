import {
  type AgentCatalogEntry,
  COUNSEL_SECTIONS,
  type CounselAnswerRecord,
  type CounselOptions,
  type CounselRecord,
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
import {
  adviserState,
  COUNSEL_POSITION_LABELS,
  counselProgress,
  joinNames,
} from "../lib/counsel.js";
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
        <h2 id={titleId}>Seek counsel</h2>
      </div>
      <div className={styles.form}>
        {options && advisers.length === 0 ? (
          <p className={styles.note}>
            Counsel needs a model from a different family than{" "}
            {modelFamilyLabel(options.leadFamily)}, and none is ready on this machine. Connect one
            in Providers, then come back.
          </p>
        ) : options ? (
          <>
            <label className={styles.field}>
              <span className={styles.label}>Question</span>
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
              <legend className={styles.label}>Who to ask</legend>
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
              {advisers.length > MAX_COUNSEL_ADVISERS ? "Choose up to two. " : ""}
              {picked.length > 1
                ? "They can read the workspace and the conversation before this question. They won't see the Lead's answer or each other's."
                : "It can read the workspace and the conversation before this question. It won't see the Lead's answer."}
            </p>
          </>
        ) : error ? null : (
          <p className={styles.note}>Looking for models that can answer independently…</p>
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
              Open Providers
            </button>
          ) : (
            <button
              type="button"
              className={`${ui.btn} ${ui.btnPrimary}`}
              disabled={busy || names.length === 0 || !question.trim()}
              onClick={() => void submit()}
            >
              {busy ? "Asking…" : names.length > 0 ? `Ask ${joinNames(names)}` : "Choose a model"}
            </button>
          )}
          <button
            type="button"
            className={`${ui.btn} ${ui.btnGhost}`}
            disabled={busy}
            onClick={onCancel}
          >
            Cancel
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

  const names = joinNames(answers.map((a) => a.name));
  const waitingFor = joinNames(answers.filter((a) => a.state === "working").map((a) => a.name));
  const status =
    working > 0
      ? answered > 0
        ? `${answered} of ${answers.length} answered`
        : `Waiting for ${waitingFor}`
      : `${answered} of ${answers.length} answered`;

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
          <h2 id={titleId}>Counsel from {names}</h2>
          <span>
            Dismissed
            {answered > 0 && (
              <button type="button" className={styles.link} onClick={() => setReading(true)}>
                Read again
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
          <span>Counsel</span>
        </h2>
        <span className={styles.headStatus} role="status">
          {status}
          {counsel.outcome === "dismissed" && (
            <button type="button" className={styles.link} onClick={() => setReading(false)}>
              Fold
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
                    label={`Open ${a.name}'s sealed answer early`}
                    onOpenEarly={openEarlyNow}
                  />
                  <div className={styles.wait}>
                    <span>Sealed until {waitingFor} answers</span>
                    <button type="button" className={styles.link} onClick={openEarlyNow}>
                      Open now
                    </button>
                  </div>
                </div>
              )
            ) : (
              <div>
                {a.state === "failed" ? (
                  <p className={styles.error}>{describeError(a.record)}</p>
                ) : (
                  <p className={styles.progress}>Stopped before it answered.</p>
                )}
                {canAct && pending && (
                  <div className={styles.actions}>
                    <button
                      type="button"
                      className={ui.btn}
                      disabled={busy !== null}
                      onClick={() => void act("again", () => onAskAgain(a.record.runId))}
                    >
                      Ask {a.name} again
                    </button>
                    {a.state === "failed" && (
                      <button
                        type="button"
                        className={`${ui.btn} ${ui.btnGhost}`}
                        onClick={() => openSettings("providers")}
                      >
                        Check provider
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
                  heading={section.heading}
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
                  {COUNSEL_POSITION_LABELS[counsel.position]}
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
                {busy === "stop" ? "Stopping…" : answered > 0 ? "Stop waiting" : "Stop"}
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
                Dismiss
              </button>
            </div>
          ) : (
            <div className={styles.leadBar}>
              <LeadName lead={lead} agentById={agentById} />
              <div className={styles.leadActionGroup}>
                {leadBusy && (
                  <span className={styles.note}>Available when the Lead&apos;s turn ends</span>
                )}
                <div className={styles.actions}>
                  <button
                    type="button"
                    className={`${ui.btn} ${ui.btnGhost}`}
                    disabled={busy !== null}
                    onClick={() => void act("dismiss", () => onDismiss(counsel.id))}
                  >
                    Dismiss
                  </button>
                  <button
                    type="button"
                    className={`${ui.btn} ${ui.btnPrimary}`}
                    disabled={busy !== null || leadBusy}
                    onClick={() => void act("weigh", () => onWeigh(counsel.id))}
                  >
                    {busy === "weigh"
                      ? "Asking…"
                      : `Ask Lead to weigh ${answered > 1 ? "these" : "this"}`}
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
  const activity = useVaelStore((s) => {
    const blocks = getTranscriptBlocks(s.liveTranscripts[runId]);
    for (let i = blocks.length - 1; i >= 0; i -= 1) {
      const block = blocks[i];
      if (block?.kind === "tool" && block.tool.status === "running") {
        return formatToolFrontierLine(block.tool);
      }
    }
    return null;
  });
  return (
    <div className={styles.progressLive}>
      <span className={styles.progressDot} aria-hidden="true" />
      <span>{activity ?? "Thinking it through"}</span>
    </div>
  );
}

function LeadName({ lead, agentById }: { lead: { agentId: string } | null; agentById: AgentById }) {
  return (
    <div className={styles.leadWho}>
      <AgentIcon agent={lead ? agentById.get(lead.agentId) : null} size={16} />
      <span>Lead</span>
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
  const { weighedRunId, position } = counsel;
  const status = weighedRunId
    ? (runsById.get(weighedRunId)?.status ?? counsel.weighedRunStatus)
    : null;
  const readReply = weighedRunId && (
    <button type="button" className={styles.link} onClick={() => onShowRun(weighedRunId)}>
      Read its reply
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
        <span className={styles.progressShimmer}>Weighing the answers against its own</span>
      </div>
    );
  }
  return (
    <div className={styles.progress}>
      {status === "failed" || status === "cancelled"
        ? "Did not finish weighing. Retry it from its turn."
        : "Is following up on this in the conversation."}{" "}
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
  const [shown, setShown] = useState(false);
  return (
    <div className={styles.sectionBlock}>
      <button
        type="button"
        className={styles.sectionToggle}
        aria-expanded={shown}
        onClick={() => setShown((v) => !v)}
      >
        <span>Activity</span>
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
