import { Dialog } from "@base-ui/react/dialog";
import { Popover } from "@base-ui/react/popover";
import type { DecisionRecord, RunRecord, TaskDetail, VaelEvent } from "@vael/shared";
import {
  ArrowRightLeft,
  Brain,
  CheckCircle2,
  FolderGit2,
  GitBranch,
  Layers,
  MoreHorizontal,
  PanelLeft,
  PanelRight,
  Plus,
  Shield,
  Skull,
  Sparkles,
  Wrench,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { vaelApi } from "../api/client.js";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/composer.module.css";
import prim from "../styles/primitives.module.css";
import ui from "../styles/ui.module.css";
import { ChatComposer, type ChatComposerSubmitPayload } from "./ChatComposer.js";
import { MarkdownView } from "./MarkdownView.js";
import { PERMISSION_MODE_META } from "./Primitives.js";

function DecisionCard({
  decision,
  isPrimaryPending,
}: {
  decision: DecisionRecord;
  isPrimaryPending: boolean;
}) {
  const refreshTasks = useVaelStore((s) => s.refreshTasks);
  const [selected, setSelected] = useState<string>(
    decision.options.find((o) => o.recommended)?.id ?? decision.options[0]?.id ?? "",
  );
  const [answerText, setAnswerText] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const submit = useCallback(async () => {
    if (submitting || (!selected && !answerText.trim())) return;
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
  }, [submitting, selected, answerText, decision.id, refreshTasks]);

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
        void submit();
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

      {decision.contextMd && <MarkdownView content={decision.contextMd} />}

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
          onClick={() => void submit()}
        >
          {submitting ? "Resuming..." : "Confirm & resume"}
        </button>
      </div>
    </div>
  );
}

interface ToolActivityItem {
  id: string;
  name: string;
  status: "running" | "completed" | "failed";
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

function RunTurn({
  run,
  prevRun,
  runEvents,
  decisions,
  primaryPendingDecisionId,
  agentDisplayName,
  profileDisplayName,
}: {
  run: RunRecord;
  prevRun: RunRecord | null;
  runEvents: VaelEvent[];
  decisions: DecisionRecord[];
  primaryPendingDecisionId: string | null;
  agentDisplayName: string;
  profileDisplayName: string | null;
}) {
  const { assistantText, thoughtText, tools, hasDeltaContext } = useMemo(() => {
    const assistantParts: string[] = [];
    const thoughtParts: string[] = [];
    const toolMap = new Map<string, ToolActivityItem>();
    let deltaSynced = false;

    for (const ev of runEvents) {
      if (ev.type === "run.started" && ev.payload.hasDeltaContext === true) {
        deltaSynced = true;
      } else if (ev.type === "run.delta") {
        const channel = ev.payload.channel === "thought" ? "thought" : "assistant";
        const text = typeof ev.payload.text === "string" ? ev.payload.text : "";
        if (channel === "thought") {
          thoughtParts.push(text);
        } else {
          assistantParts.push(text);
        }
      } else if (ev.type === "run.tool_use") {
        const toolCallId = String(ev.payload.toolCallId ?? ev.seq);
        toolMap.set(toolCallId, {
          id: toolCallId,
          name: String(ev.payload.name ?? "tool"),
          status: "running",
        });
      } else if (ev.type === "run.tool_result") {
        const toolCallId = String(ev.payload.toolCallId ?? "");
        const prev = toolMap.get(toolCallId);
        const status = ev.payload.status === "failed" ? "failed" : "completed";
        if (prev) {
          prev.status = status;
        } else if (toolCallId) {
          toolMap.set(toolCallId, { id: toolCallId, name: toolCallId, status });
        }
      }
    }

    return {
      assistantText: assistantParts.join("") || run.summary || "",
      thoughtText: thoughtParts.join(""),
      tools: Array.from(toolMap.values()),
      hasDeltaContext: deltaSynced,
    };
  }, [runEvents, run.summary]);

  const isStreaming = run.status === "running" || run.status === "starting";
  const isDelegatedChild = Boolean(run.parentRunId);
  const durationLabel = formatRunDuration(run);
  const tokenLabel = formatRunTokens(run.tokenUsage);
  const optionEntries = Object.entries(run.providerOptions ?? {});
  const brainChanged =
    !isDelegatedChild &&
    prevRun !== null &&
    (prevRun.agentId !== run.agentId || prevRun.model !== run.model);
  const showHandoffDivider = !isDelegatedChild && (brainChanged || hasDeltaContext);

  if (isDelegatedChild) {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <details
          className={styles.delegationCard}
          data-status={run.status}
          open={isStreaming || run.status === "failed" || decisions.length > 0}
        >
          <summary className={styles.delegationSummary}>
            <div className={ui.row} style={{ gap: 8, minWidth: 0, flexWrap: "wrap" }}>
              <Layers size={13} color="var(--brand-gold)" />
              <strong style={{ color: "var(--text-primary)", fontSize: 12.5 }}>
                {profileDisplayName ?? run.alias}
              </strong>
              <span className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                {agentDisplayName}
                {run.model !== "default" ? ` · ${run.model}` : ""}
              </span>
              {run.cwdScope !== "." && (
                <span className="mono" style={{ fontSize: 11, color: "var(--text-secondary)" }}>
                  {run.cwdScope}
                </span>
              )}
            </div>
            <div className={ui.row} style={{ gap: 8, flexShrink: 0 }}>
              {tokenLabel && (
                <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                  {tokenLabel}
                </span>
              )}
              {durationLabel && (
                <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                  {durationLabel}
                </span>
              )}
              <span
                className={ui.badge}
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
                {isStreaming ? "Working" : run.status.replace(/_/g, " ")}
              </span>
            </div>
          </summary>

          <div className={styles.delegationBody}>
            <div className={styles.delegationBrief}>{run.prompt}</div>

            {thoughtText.trim().length > 0 && (
              <details className={styles.activityDetails}>
                <summary className={styles.activitySummary}>
                  <Brain size={13} /> Reasoning
                </summary>
                <div style={{ marginTop: 8, color: "var(--text-secondary)", fontSize: 13 }}>
                  <MarkdownView content={thoughtText} />
                </div>
              </details>
            )}

            {tools.length > 0 && (
              <details className={styles.activityDetails}>
                <summary className={styles.activitySummary}>
                  <Wrench size={13} /> {tools.length} tool call{tools.length > 1 ? "s" : ""}
                </summary>
                <div style={{ marginTop: 6 }}>
                  {tools.map((t) => (
                    <div key={t.id} className={styles.toolRow}>
                      <span className="mono">{t.name}</span>
                      <span
                        className={ui.badge}
                        data-tone={
                          t.status === "completed"
                            ? "review"
                            : t.status === "failed"
                              ? "failed"
                              : "active"
                        }
                      >
                        {t.status}
                      </span>
                    </div>
                  ))}
                </div>
              </details>
            )}

            {assistantText.trim().length > 0 ? (
              <MarkdownView content={assistantText} />
            ) : isStreaming ? (
              <span style={{ fontSize: 13, color: "var(--text-muted)" }}>Working...</span>
            ) : null}

            {run.errorMessage && (
              <div
                style={{
                  padding: "10px 14px",
                  borderLeft: "2px solid var(--status-failed)",
                  background: "var(--status-failed-bg)",
                  borderRadius: "var(--radius-sm)",
                  color: "var(--status-failed)",
                  fontSize: 12.5,
                }}
              >
                {run.errorMessage}
              </div>
            )}
          </div>
        </details>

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
          <span className={styles.handoffBadge}>
            <ArrowRightLeft size={11} color="var(--brand-gold)" />
            {hasDeltaContext ? "Context synced to" : "Switched to"}{" "}
            {profileDisplayName ? `${profileDisplayName} · ${agentDisplayName}` : agentDisplayName}
            {run.model !== "default" ? ` (${run.model})` : ""}
          </span>
        </div>
      )}

      {/* Editorial User Turn */}
      <div className={styles.userTurn}>
        <div style={{ whiteSpace: "pre-wrap", fontSize: 14, lineHeight: 1.58 }}>{run.prompt}</div>
        <div className={styles.userTurnMeta}>
          {profileDisplayName && (
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 3,
                color: "var(--text-secondary)",
              }}
            >
              <Layers size={10} color="var(--brand-gold)" /> {profileDisplayName}
            </span>
          )}
          <span>{agentDisplayName}</span>
          {run.model !== "default" && <span className="mono">{run.model}</span>}
          {run.role !== "lead" && <span>{run.role}</span>}
          {run.cwdScope !== "." && <span className="mono">{run.cwdScope}</span>}
          <span style={{ display: "inline-flex", alignItems: "center", gap: 3 }}>
            <Shield size={10} /> {PERMISSION_MODE_META[run.permissionMode].shortLabel}
          </span>
          {optionEntries.map(([k, v]) => (
            <span key={k} className="mono">
              {k}={v}
            </span>
          ))}
        </div>
      </div>

      {/* Borderless Editorial Agent Turn */}
      <div className={styles.agentTurn}>
        <div className={styles.agentTurnHeader}>
          <div className={ui.row} style={{ gap: 8 }}>
            <strong style={{ color: "var(--text-primary)", fontSize: 13 }}>
              {profileDisplayName ?? agentDisplayName}
            </strong>
            {profileDisplayName && (
              <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>{agentDisplayName}</span>
            )}
            {run.model !== "default" && (
              <span className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                {run.model}
              </span>
            )}
            {run.status !== "completed" && (
              <span
                className={ui.badge}
                data-tone={
                  run.status === "waiting_decision" || run.status === "waiting_children"
                    ? "decision"
                    : run.status === "failed"
                      ? "failed"
                      : "active"
                }
              >
                {isStreaming
                  ? "Working"
                  : run.status === "waiting_children" && run.waitingForRunIds.length > 0
                    ? `Waiting on ${run.waitingForRunIds.length} subagent${run.waitingForRunIds.length > 1 ? "s" : ""}`
                    : run.status.replace(/_/g, " ")}
              </span>
            )}
          </div>
          <div className={ui.row} style={{ gap: 8 }}>
            {tokenLabel && (
              <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                {tokenLabel}
              </span>
            )}
            {durationLabel && (
              <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                {durationLabel}
              </span>
            )}
            <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
              {new Date(run.createdAt).toLocaleTimeString([], {
                hour: "2-digit",
                minute: "2-digit",
              })}
            </span>
          </div>
        </div>

        {thoughtText.trim().length > 0 && (
          <details className={styles.activityDetails}>
            <summary className={styles.activitySummary}>
              <Brain size={13} /> Reasoning
            </summary>
            <div style={{ marginTop: 8, color: "var(--text-secondary)", fontSize: 13 }}>
              <MarkdownView content={thoughtText} />
            </div>
          </details>
        )}

        {tools.length > 0 && (
          <details className={styles.activityDetails}>
            <summary className={styles.activitySummary}>
              <Wrench size={13} /> {tools.length} tool call{tools.length > 1 ? "s" : ""}
            </summary>
            <div style={{ marginTop: 6 }}>
              {tools.map((t) => (
                <div key={t.id} className={styles.toolRow}>
                  <span className="mono">{t.name}</span>
                  <span
                    className={ui.badge}
                    data-tone={
                      t.status === "completed"
                        ? "review"
                        : t.status === "failed"
                          ? "failed"
                          : "active"
                    }
                  >
                    {t.status}
                  </span>
                </div>
              ))}
            </div>
          </details>
        )}

        {assistantText.trim().length > 0 ? (
          <MarkdownView content={assistantText} />
        ) : isStreaming ? (
          <span style={{ fontSize: 13, color: "var(--text-muted)" }}>Thinking...</span>
        ) : null}

        {run.errorMessage && (
          <div
            style={{
              padding: "10px 14px",
              borderLeft: "2px solid var(--status-failed)",
              background: "var(--status-failed-bg)",
              borderRadius: "var(--radius-sm)",
              color: "var(--status-failed)",
              fontSize: 12.5,
            }}
          >
            {run.errorMessage}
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
}

interface SquadMember {
  key: string;
  alias: string;
  role: string;
  agentId: string;
  model: string;
  cwdScope: string;
  nodeId: string;
  isActive: boolean;
  turnCount: number;
}

export function TaskDetailView({
  task,
  sidebarCollapsed,
  onToggleSidebar,
  inspectorOpen,
  onToggleInspector,
  mountOpen,
  setMountOpen,
}: {
  task: TaskDetail;
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  mountOpen: boolean;
  setMountOpen: (open: boolean) => void;
}) {
  const repos = useVaelStore((s) => s.repos);
  const agents = useVaelStore((s) => s.agents);
  const profiles = useVaelStore((s) => s.profiles);
  const events = useVaelStore((s) => s.events);
  const refreshTasks = useVaelStore((s) => s.refreshTasks);

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(task.title);
  const [selectedSquadKey, setSelectedSquadKey] = useState<string>("all");
  const [repoRef, setRepoRef] = useState("");
  const [mountBusy, setMountBusy] = useState(false);
  const [closing, setClosing] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);

  const bottomRef = useRef<HTMLDivElement | null>(null);
  const titleInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setTitleDraft(task.title);
    setEditingTitle(false);
  }, [task.title]);

  useEffect(() => {
    if (editingTitle) {
      titleInputRef.current?.focus();
    }
  }, [editingTitle]);

  const activeMounts = task.mounts.filter((m) => m.status === "mounted");
  const isClosed = task.status === "completed" || task.status === "killed";
  const activeRun =
    task.runs.find((r) => r.status === "running" || r.status === "starting") ?? null;
  const lastRun = task.runs[task.runs.length - 1] ?? null;
  const primaryPendingDecisionId = task.decisions.find((d) => d.status === "pending")?.id ?? null;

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

  const squadMembers = useMemo<SquadMember[]>(() => {
    const map = new Map<string, SquadMember>();
    for (const r of task.runs) {
      const key = `${r.alias}:${r.agentId}:${r.model}:${r.cwdScope}`;
      const existing = map.get(key);
      const running = r.status === "running" || r.status === "starting";
      if (existing) {
        existing.turnCount += 1;
        existing.isActive = existing.isActive || running;
      } else {
        map.set(key, {
          key,
          alias: r.alias,
          role: r.role,
          agentId: r.agentId,
          model: r.model,
          cwdScope: r.cwdScope,
          nodeId: r.nodeId,
          isActive: running,
          turnCount: 1,
        });
      }
    }
    return Array.from(map.values());
  }, [task.runs]);

  useEffect(() => {
    if (selectedSquadKey !== "all" && !squadMembers.some((m) => m.key === selectedSquadKey)) {
      setSelectedSquadKey("all");
    }
  }, [squadMembers, selectedSquadKey]);

  const visibleRuns = useMemo(() => {
    if (selectedSquadKey === "all") return task.runs;
    return task.runs.filter(
      (r) => `${r.alias}:${r.agentId}:${r.model}:${r.cwdScope}` === selectedSquadKey,
    );
  }, [task.runs, selectedSquadKey]);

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

  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll on new turns or decisions
  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [task.runs.length, task.decisions.length]);

  async function commitTitle() {
    const trimmed = titleDraft.trim();
    setEditingTitle(false);
    if (!trimmed || trimmed === task.title) {
      setTitleDraft(task.title);
      return;
    }
    await vaelApi.updateTask(task.id, { title: trimmed });
    await refreshTasks();
  }

  async function handleSendMessage(payload: ChatComposerSubmitPayload) {
    await vaelApi.startRun(task.id, {
      prompt: payload.prompt,
      profileId: payload.profileId,
      agentId: payload.agentId,
      model: payload.model,
      alias: payload.profileId ?? (payload.role === "lead" ? "lead" : payload.role),
      role: payload.role,
      cwdScope: payload.cwdScope,
      nodeId: payload.nodeId,
      permissionMode: payload.permissionMode,
      providerOptions: payload.providerOptions,
      reuseSession: true,
    });
    await refreshTasks();
  }

  async function handleCancelRun(runId: string) {
    await vaelApi.cancelRun(runId);
    await refreshTasks();
  }

  async function handleMount(e: React.FormEvent) {
    e.preventDefault();
    if (!repoRef.trim()) return;
    setMountBusy(true);
    try {
      await vaelApi.mountRepo(task.id, { repoRef: repoRef.trim() });
      await refreshTasks();
      setRepoRef("");
      setMountOpen(false);
    } finally {
      setMountBusy(false);
    }
  }

  async function handleClose(mode: "completed" | "killed") {
    setMenuOpen(false);
    setClosing(true);
    try {
      await vaelApi.closeTask(task.id, mode, mode === "killed");
      await refreshTasks();
    } finally {
      setClosing(false);
    }
  }

  const runIds = new Set(task.runs.map((r) => r.id));
  const orphanDecisions = task.decisions.filter((d) => !runIds.has(d.runId));

  return (
    <div className={styles.threadShell}>
      {/* Calm, Restrained Header */}
      <header className={styles.threadHeader}>
        <div className={ui.rowBetween}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, flex: 1 }}>
            {sidebarCollapsed && (
              <button
                type="button"
                className={`${ui.btn} ${ui.btnGhost}`}
                style={{ padding: 6 }}
                title="Show sidebar"
                onClick={onToggleSidebar}
              >
                <PanelLeft size={15} />
              </button>
            )}

            {editingTitle ? (
              <input
                ref={titleInputRef}
                className={ui.input}
                style={{ maxWidth: 460, padding: "3px 8px", fontSize: 15, fontWeight: 600 }}
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={() => void commitTitle()}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void commitTitle();
                  if (e.key === "Escape") {
                    setTitleDraft(task.title);
                    setEditingTitle(false);
                  }
                }}
              />
            ) : (
              <button
                type="button"
                className={styles.titleButton}
                title="Click to rename task"
                onClick={() => setEditingTitle(true)}
              >
                {task.title}
              </button>
            )}

            {activeMounts.map((m) => (
              <button
                key={m.id}
                type="button"
                className={ui.monoChip}
                style={{ cursor: "pointer", flexShrink: 0 }}
                title={`${m.branchName} — open inspector`}
                onClick={() => {
                  if (!inspectorOpen) onToggleInspector();
                }}
              >
                <GitBranch size={10} style={{ marginRight: 4, verticalAlign: "middle" }} />
                {m.mountSlug}
              </button>
            ))}
          </div>

          <div className={ui.row} style={{ gap: 6 }}>
            {!isClosed && task.status === "ready_for_review" && (
              <button
                type="button"
                className={`${ui.btn} ${ui.btnPrimary}`}
                disabled={closing}
                onClick={() => void handleClose("completed")}
              >
                <CheckCircle2 size={14} /> Approve
              </button>
            )}

            <button
              type="button"
              className={`${ui.btn} ${inspectorOpen ? "" : ui.btnGhost}`}
              onClick={onToggleInspector}
            >
              <PanelRight size={14} />
              <span>Diff</span>
              {activeMounts.length > 0 && (
                <span className={ui.countPill}>{activeMounts.length}</span>
              )}
            </button>

            {!isClosed && (
              <Popover.Root open={menuOpen} onOpenChange={setMenuOpen}>
                <Popover.Trigger
                  className={`${ui.btn} ${ui.btnGhost}`}
                  style={{ padding: "6px 7px" }}
                  aria-label="Task actions"
                >
                  <MoreHorizontal size={15} />
                </Popover.Trigger>
                <Popover.Portal>
                  <Popover.Positioner sideOffset={6} align="end">
                    <Popover.Popup className={prim.menuPopup} style={{ minWidth: 190 }}>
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
                      <button
                        type="button"
                        className={prim.menuItem}
                        disabled={closing}
                        onClick={() => void handleClose("completed")}
                      >
                        <span className={ui.row} style={{ gap: 8 }}>
                          <CheckCircle2 size={13} color="var(--status-review)" /> Approve & clean up
                        </span>
                      </button>
                      <button
                        type="button"
                        className={prim.menuItem}
                        style={{ color: "var(--status-failed)" }}
                        disabled={closing}
                        onClick={() => void handleClose("killed")}
                      >
                        <span className={ui.row} style={{ gap: 8 }}>
                          <Skull size={13} /> Kill & discard
                        </span>
                      </button>
                    </Popover.Popup>
                  </Popover.Positioner>
                </Popover.Portal>
              </Popover.Root>
            )}
          </div>
        </div>
      </header>

      {/* Multi-Brain Squad Strip */}
      {squadMembers.length > 1 && (
        <div className={styles.squadStrip}>
          <button
            type="button"
            className={styles.squadPill}
            data-active={selectedSquadKey === "all"}
            onClick={() => setSelectedSquadKey("all")}
          >
            All ({task.runs.length})
          </button>
          {squadMembers.map((m) => (
            <button
              key={m.key}
              type="button"
              className={styles.squadPill}
              data-active={selectedSquadKey === m.key}
              onClick={() => setSelectedSquadKey(m.key)}
            >
              <span
                className={styles.statusDot}
                data-status={m.isActive ? "auth_required" : "ready"}
              />
              <span>{m.alias}</span>
              <span style={{ opacity: 0.72 }}>{agentNameById.get(m.agentId) ?? m.agentId}</span>
              {m.cwdScope !== "." && <span className="mono">{m.cwdScope}</span>}
            </button>
          ))}
        </div>
      )}

      {/* Editorial Conversation Timeline */}
      <div className={styles.timelineScroll}>
        <div className={styles.timelineInner}>
          {visibleRuns.length === 0 ? (
            <div style={{ padding: "12px 0", color: "var(--text-secondary)", fontSize: 13.5 }}>
              {task.specMd ? (
                <MarkdownView content={task.specMd} />
              ) : (
                <span>Send a message below to launch the agent in this workspace.</span>
              )}
            </div>
          ) : (
            visibleRuns.map((run, idx) => (
              <RunTurn
                key={run.id}
                run={run}
                prevRun={idx > 0 ? (visibleRuns[idx - 1] ?? null) : null}
                runEvents={eventsByRun.get(run.id) ?? []}
                decisions={task.decisions.filter((d) => d.runId === run.id)}
                primaryPendingDecisionId={primaryPendingDecisionId}
                agentDisplayName={agentNameById.get(run.agentId) ?? run.agentId}
                profileDisplayName={
                  run.profileId ? (profileNameById.get(run.profileId) ?? run.profileId) : null
                }
              />
            ))
          )}

          {orphanDecisions.map((d) => (
            <DecisionCard
              key={d.id}
              decision={d}
              isPrimaryPending={d.id === primaryPendingDecisionId}
            />
          ))}

          {task.reviewSummaryMd && (
            <div
              style={{
                background: "var(--bg-surface)",
                border: "1px solid var(--border-subtle)",
                borderLeft: "2.5px solid var(--status-review)",
                borderRadius: "var(--radius-md)",
                padding: "16px 18px",
                display: "flex",
                flexDirection: "column",
                gap: 12,
              }}
            >
              <div className={ui.rowBetween}>
                <div className={ui.row}>
                  <Sparkles size={14} color="var(--status-review)" />
                  <strong>Ready for review</strong>
                </div>
                {!isClosed && (
                  <button
                    type="button"
                    className={`${ui.btn} ${ui.btnPrimary}`}
                    disabled={closing}
                    onClick={() => void handleClose("completed")}
                  >
                    <CheckCircle2 size={13} /> Approve & clean up
                  </button>
                )}
              </div>
              <MarkdownView content={task.reviewSummaryMd} />
            </div>
          )}

          <div ref={bottomRef} />
        </div>
      </div>

      {/* Pinned Bottom Composer */}
      <div className={styles.composerDock}>
        <div className={styles.composerDockInner}>
          {isClosed ? (
            <div className={styles.closedBanner}>
              <span>
                Task {task.status}. Temporary worktrees and port leases have been cleaned up.
              </span>
            </div>
          ) : (
            <ChatComposer
              mode="reply"
              initialAgentId={lastRun?.agentId ?? task.defaultAgentId}
              initialModel={lastRun?.model ?? task.defaultModel}
              initialPermissionMode={lastRun?.permissionMode ?? null}
              mountedRepos={activeMounts}
              activeRunId={activeRun?.id ?? null}
              onSubmit={handleSendMessage}
              onCancelRun={handleCancelRun}
            />
          )}
        </div>
      </div>

      {/* Mount Repo Dialog */}
      <Dialog.Root open={mountOpen} onOpenChange={setMountOpen}>
        <Dialog.Portal>
          <Dialog.Backdrop className={ui.dialogBackdrop} />
          <Dialog.Popup className={ui.dialogPopup}>
            <Dialog.Title className={ui.dialogTitle}>
              <FolderGit2 size={15} style={{ marginRight: 6, verticalAlign: "text-bottom" }} />
              Mount repository
            </Dialog.Title>
            <Dialog.Description className={ui.dialogDesc}>
              Pick an indexed repository or paste a Git URL to create an isolated worktree for this
              task.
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
                  onChange={(e) => setRepoRef(e.target.value)}
                  placeholder="web-app or https://github.com/org/repo.git"
                  required
                />
                <datalist id="vael-repo-suggestions">
                  {repos.map((r) => (
                    <option key={r.id} value={r.slug} />
                  ))}
                </datalist>
              </label>
              <div className={ui.dialogActions}>
                <Dialog.Close className={ui.btn}>Cancel</Dialog.Close>
                <button type="submit" className={`${ui.btn} ${ui.btnPrimary}`} disabled={mountBusy}>
                  {mountBusy ? "Mounting..." : "Mount worktree"}
                </button>
              </div>
            </form>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
