import { Dialog } from "@base-ui/react/dialog";
import { Tabs } from "@base-ui/react/tabs";
import type { DecisionRecord, TaskDetail } from "@vael/shared";
import {
  CheckCircle2,
  ExternalLink,
  FileDiff,
  FolderGit2,
  GitBranch,
  Play,
  Plus,
  Skull,
  Sparkles,
  Terminal,
} from "lucide-react";
import { useState } from "react";
import { vaelApi } from "../api/client.js";
import { getDesktopBridge } from "../bridge/desktop.js";
import { useVaelStore } from "../store/vael-store.js";
import ui from "../styles/ui.module.css";
import { MarkdownView } from "./MarkdownView.js";

function toneForStatus(status: TaskDetail["status"]): string {
  switch (status) {
    case "needs_decision":
      return "decision";
    case "ready_for_review":
      return "review";
    case "active":
      return "active";
    case "failed":
      return "failed";
    default:
      return "closed";
  }
}

function DecisionCard({ decision }: { decision: DecisionRecord }) {
  const refreshTasks = useVaelStore((s) => s.refreshTasks);
  const [selected, setSelected] = useState<string>(
    decision.options.find((o) => o.recommended)?.id ?? decision.options[0]?.id ?? "",
  );
  const [answerText, setAnswerText] = useState("");
  const [submitting, setSubmitting] = useState(false);

  async function submit() {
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
  }

  return (
    <div className={ui.decisionCard}>
      <div className={ui.rowBetween}>
        <div className={ui.row}>
          <span className={ui.badge} data-tone="decision">
            Decision Required
          </span>
          <strong>{decision.title}</strong>
        </div>
        <span className={ui.monoChip}>{decision.id}</span>
      </div>

      {decision.contextMd && <MarkdownView content={decision.contextMd} />}

      {decision.options.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {decision.options.map((opt) => (
            <button
              key={opt.id}
              type="button"
              className={ui.optionBtn}
              data-selected={selected === opt.id}
              onClick={() => setSelected(opt.id)}
            >
              <div className={ui.rowBetween}>
                <span style={{ fontWeight: 600 }}>{opt.label}</span>
                {opt.recommended && (
                  <span className={ui.badge} data-tone="review">
                    Recommended
                  </span>
                )}
              </div>
              {opt.description && (
                <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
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
          placeholder="Optional guidance or custom instructions..."
          value={answerText}
          onChange={(e) => setAnswerText(e.target.value)}
        />
      )}

      <div className={ui.dialogActions}>
        <button
          type="button"
          className={`${ui.btn} ${ui.btnPrimary}`}
          disabled={submitting || (!selected && !answerText.trim())}
          onClick={() => void submit()}
        >
          {submitting ? "Resuming Agent..." : "Confirm & Resume Session"}
        </button>
      </div>
    </div>
  );
}

export function TaskDetailView({
  task,
  diffInspectorOpen,
  onToggleDiffInspector,
}: {
  task: TaskDetail;
  diffInspectorOpen: boolean;
  onToggleDiffInspector: () => void;
}) {
  const repos = useVaelStore((s) => s.repos);
  const nodes = useVaelStore((s) => s.nodes);
  const agents = useVaelStore((s) => s.agents);
  const events = useVaelStore((s) => s.events);
  const refreshTasks = useVaelStore((s) => s.refreshTasks);
  const desktop = getDesktopBridge();

  const [mountOpen, setMountOpen] = useState(false);
  const [repoRef, setRepoRef] = useState("");
  const [mountBusy, setMountBusy] = useState(false);

  const [runOpen, setRunOpen] = useState(false);
  const [runPrompt, setRunPrompt] = useState("");
  const [runAgentId, setRunAgentId] = useState("mock");
  const [runModel, setRunModel] = useState("default");
  const [runAlias, setRunAlias] = useState("worker");
  const [runRole, setRunRole] = useState<"lead" | "worker" | "reviewer" | "researcher">("worker");
  const [runCwdScope, setRunCwdScope] = useState(".");
  const [runBusy, setRunBusy] = useState(false);

  const [closing, setClosing] = useState(false);

  const pendingDecisions = task.decisions.filter((d) => d.status === "pending");
  const activeMounts = task.mounts.filter((m) => m.status === "mounted");
  const taskEvents = events
    .filter((e) => e.taskId === task.id)
    .slice(-80)
    .reverse();
  const isClosed = task.status === "completed" || task.status === "killed";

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

  async function handleSpawnRun(e: React.FormEvent) {
    e.preventDefault();
    if (!runPrompt.trim()) return;
    setRunBusy(true);
    try {
      await vaelApi.startRun(task.id, {
        prompt: runPrompt.trim(),
        agentId: runAgentId,
        model: runModel || "default",
        alias: runAlias || runRole,
        role: runRole,
        cwdScope: runCwdScope,
        reuseSession: true,
      });
      await refreshTasks();
      setRunPrompt("");
      setRunOpen(false);
    } finally {
      setRunBusy(false);
    }
  }

  async function handleClose(mode: "completed" | "killed") {
    setClosing(true);
    try {
      await vaelApi.closeTask(task.id, mode, mode === "killed");
      await refreshTasks();
    } finally {
      setClosing(false);
    }
  }

  return (
    <>
      <div className={ui.rowBetween}>
        <div style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
          <div className={ui.row}>
            <span className={ui.badge} data-tone={toneForStatus(task.status)}>
              {task.status.replace(/_/g, " ")}
            </span>
            <span className={ui.monoChip}>{task.id}</span>
            {task.portLeases.map((l) => (
              <span key={`${l.nodeId}:${l.slotId}`} className={ui.monoChip}>
                {l.nodeId} · ports {l.portBase}–{l.portEnd}
              </span>
            ))}
          </div>
          <h2 style={{ margin: 0, fontSize: 18, fontWeight: 650, letterSpacing: "-0.02em" }}>
            {task.title}
          </h2>
        </div>

        <div className={ui.row}>
          <button
            type="button"
            className={`${ui.btn} ${diffInspectorOpen ? ui.btnPrimary : ""}`}
            onClick={onToggleDiffInspector}
          >
            <FileDiff size={14} /> Diff ({activeMounts.length})
          </button>
          {!isClosed && (
            <>
              <button type="button" className={ui.btn} onClick={() => setMountOpen(true)}>
                <FolderGit2 size={14} /> Mount Repo
              </button>
              <button type="button" className={ui.btn} onClick={() => setRunOpen(true)}>
                <Play size={14} /> Spawn Run
              </button>
              <button
                type="button"
                className={`${ui.btn} ${ui.btnSuccess}`}
                disabled={closing}
                onClick={() => void handleClose("completed")}
              >
                <CheckCircle2 size={14} /> Approve & GC
              </button>
              <button
                type="button"
                className={`${ui.btn} ${ui.btnDanger}`}
                disabled={closing}
                onClick={() => void handleClose("killed")}
              >
                <Skull size={14} /> Kill & GC
              </button>
            </>
          )}
        </div>
      </div>

      {/* Pending Decision Cards pinned at top */}
      {pendingDecisions.map((d) => (
        <DecisionCard key={d.id} decision={d} />
      ))}

      {/* Mounted Worktree bar */}
      {activeMounts.length > 0 && (
        <div className={ui.row}>
          {activeMounts.map((m) => (
            <span key={m.id} className={ui.monoChip}>
              <GitBranch size={11} style={{ marginRight: 4, verticalAlign: "middle" }} />
              {m.mountSlug} ({m.branchName})
            </span>
          ))}
        </div>
      )}

      {/* Base UI Tabs */}
      <Tabs.Root defaultValue="overview">
        <Tabs.List className={ui.tabsList}>
          <Tabs.Tab className={ui.tabTrigger} value="overview">
            Overview & Brief
          </Tabs.Tab>
          <Tabs.Tab className={ui.tabTrigger} value="runs">
            Runs ({task.runs.length})
          </Tabs.Tab>
          <Tabs.Tab className={ui.tabTrigger} value="artifacts">
            Artifacts ({task.artifacts.length})
          </Tabs.Tab>
          <Tabs.Tab className={ui.tabTrigger} value="events">
            Event Log ({taskEvents.length})
          </Tabs.Tab>
        </Tabs.List>

        <Tabs.Panel className={ui.tabPanel} value="overview">
          {task.reviewSummaryMd && (
            <div className={ui.card}>
              <div className={ui.row}>
                <Sparkles size={14} color="var(--status-review)" />
                <strong>Decision Brief</strong>
              </div>
              <MarkdownView content={task.reviewSummaryMd} />
            </div>
          )}

          <div className={ui.card}>
            <strong>Task Specification</strong>
            {task.specMd ? (
              <MarkdownView content={task.specMd} />
            ) : (
              <span style={{ color: "var(--text-muted)", fontSize: 12.5 }}>
                No specification text.
              </span>
            )}
          </div>

          <div className={ui.card}>
            <div className={ui.rowBetween}>
              <strong>Mounted Worktrees ({task.mounts.length})</strong>
              {!isClosed && (
                <button type="button" className={ui.btn} onClick={() => setMountOpen(true)}>
                  <Plus size={13} /> Mount
                </button>
              )}
            </div>
            {task.mounts.length === 0 ? (
              <span style={{ color: "var(--text-muted)", fontSize: 12.5 }}>
                Repo-less task container. Mount repositories manually or let the Lead Agent mount
                them dynamically via vael_mount_repo.
              </span>
            ) : (
              task.mounts.map((m) => (
                <div key={m.id} className={ui.rowBetween}>
                  <div className={ui.row}>
                    <span
                      className={ui.badge}
                      data-tone={m.status === "mounted" ? "active" : "closed"}
                    >
                      {m.status}
                    </span>
                    <strong className="mono">{m.mountSlug}</strong>
                    <span className={ui.monoChip}>{m.branchName}</span>
                  </div>
                  <div className={ui.row}>
                    <span className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                      {m.worktreePath}
                    </span>
                    {desktop && m.status === "mounted" && (
                      <>
                        <button
                          type="button"
                          className={ui.btn}
                          onClick={() => {
                            const node = nodes.find((n) => n.id === m.nodeId);
                            void desktop.openIde({
                              worktreePath: m.worktreePath,
                              sshHost: node?.sshHost ?? null,
                              editor: "cursor",
                            });
                          }}
                        >
                          <ExternalLink size={12} /> Open IDE
                        </button>
                        <button
                          type="button"
                          className={ui.btn}
                          onClick={() => {
                            const node = nodes.find((n) => n.id === m.nodeId);
                            void desktop.openTerminal({
                              worktreePath: m.worktreePath,
                              sshHost: node?.sshHost ?? null,
                            });
                          }}
                        >
                          <Terminal size={12} /> Terminal
                        </button>
                      </>
                    )}
                  </div>
                </div>
              ))
            )}
          </div>
        </Tabs.Panel>

        <Tabs.Panel className={ui.tabPanel} value="runs">
          {task.runs.length === 0 ? (
            <div className={ui.emptyState}>
              <span>No agent runs started for this task yet.</span>
            </div>
          ) : (
            task.runs.map((r) => (
              <div key={r.id} className={ui.card}>
                <div className={ui.rowBetween}>
                  <div className={ui.row}>
                    <span
                      className={ui.badge}
                      data-tone={
                        r.status === "completed"
                          ? "review"
                          : r.status === "waiting_decision"
                            ? "decision"
                            : r.status === "failed"
                              ? "failed"
                              : "active"
                      }
                    >
                      {r.status}
                    </span>
                    <strong>
                      {r.alias} ({r.role})
                    </strong>
                    <span className={ui.monoChip}>
                      {r.agentId} / {r.model}
                    </span>
                    <span className={ui.monoChip}>cwd: {r.cwdScope}</span>
                  </div>
                  <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                    {r.nodeId} · {r.id}
                  </span>
                </div>
                <pre className={ui.preBox}>{r.summary || r.errorMessage || r.prompt}</pre>
              </div>
            ))
          )}
        </Tabs.Panel>

        <Tabs.Panel className={ui.tabPanel} value="artifacts">
          {task.artifacts.length === 0 ? (
            <div className={ui.emptyState}>
              <span>No evidence artifacts published yet.</span>
            </div>
          ) : (
            task.artifacts.map((a) => (
              <div key={a.id} className={ui.card}>
                <div className={ui.rowBetween}>
                  <div className={ui.row}>
                    <span
                      className={ui.badge}
                      data-tone={
                        a.status === "pass" ? "review" : a.status === "fail" ? "failed" : "active"
                      }
                    >
                      {a.kind}
                      {a.status ? ` · ${a.status}` : ""}
                    </span>
                    <strong>{a.title}</strong>
                  </div>
                  {a.pathOrUrl && <span className={ui.monoChip}>{a.pathOrUrl}</span>}
                </div>
              </div>
            ))
          )}
        </Tabs.Panel>

        <Tabs.Panel className={ui.tabPanel} value="events">
          {taskEvents.length === 0 ? (
            <div className={ui.emptyState}>
              <span>No events recorded for this task yet.</span>
            </div>
          ) : (
            <div className={ui.card} style={{ gap: 8 }}>
              {taskEvents.map((ev) => (
                <div
                  key={ev.seq}
                  className={ui.rowBetween}
                  style={{
                    borderBottom: "1px solid var(--border-subtle)",
                    paddingBottom: 6,
                    fontSize: 12,
                  }}
                >
                  <div className={ui.row}>
                    <span className={ui.monoChip}>#{ev.seq}</span>
                    <strong className="mono">{ev.type}</strong>
                    <span style={{ color: "var(--text-secondary)" }}>
                      {JSON.stringify(ev.payload).slice(0, 140)}
                    </span>
                  </div>
                  <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                    {new Date(ev.createdAt).toLocaleTimeString()}
                  </span>
                </div>
              ))}
            </div>
          )}
        </Tabs.Panel>
      </Tabs.Root>

      {/* Mount Repo Dialog */}
      <Dialog.Root open={mountOpen} onOpenChange={setMountOpen}>
        <Dialog.Portal>
          <Dialog.Backdrop className={ui.dialogBackdrop} />
          <Dialog.Popup className={ui.dialogPopup}>
            <Dialog.Title className={ui.dialogTitle}>Mount Repository Worktree</Dialog.Title>
            <Dialog.Description className={ui.dialogDesc}>
              Select a registered repository or paste any Git remote URL (auto-falls back to Bare
              Pool).
            </Dialog.Description>
            <form
              onSubmit={handleMount}
              style={{ display: "flex", flexDirection: "column", gap: 12 }}
            >
              <label className={ui.field}>
                <span className={ui.fieldLabel}>Repository Slug or Remote URL</span>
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
                  {mountBusy ? "Mounting..." : "Mount Worktree"}
                </button>
              </div>
            </form>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Spawn Run Dialog (Mix Agents/Models + Repo-scoped cwdScope) */}
      <Dialog.Root open={runOpen} onOpenChange={setRunOpen}>
        <Dialog.Portal>
          <Dialog.Backdrop className={ui.dialogBackdrop} />
          <Dialog.Popup className={ui.dialogPopup}>
            <Dialog.Title className={ui.dialogTitle}>Spawn Agent Run</Dialog.Title>
            <Dialog.Description className={ui.dialogDesc}>
              Mix any ACP agent & model inside this task. Choose a repo cwdScope to inherit that
              repository&apos;s native CLAUDE.md, AGENTS.md, and skills.
            </Dialog.Description>
            <form
              onSubmit={handleSpawnRun}
              style={{ display: "flex", flexDirection: "column", gap: 12 }}
            >
              <div className={ui.grid2}>
                <label className={ui.field}>
                  <span className={ui.fieldLabel}>ACP Agent</span>
                  <select
                    className={ui.select}
                    value={runAgentId}
                    onChange={(e) => setRunAgentId(e.target.value)}
                  >
                    {agents
                      .filter((a) => a.enabled)
                      .map((a) => (
                        <option key={a.id} value={a.id}>
                          {a.name} ({a.id})
                        </option>
                      ))}
                  </select>
                </label>
                <label className={ui.field}>
                  <span className={ui.fieldLabel}>Model</span>
                  <input
                    className={ui.input}
                    value={runModel}
                    onChange={(e) => setRunModel(e.target.value)}
                  />
                </label>
              </div>

              <div className={ui.grid2}>
                <label className={ui.field}>
                  <span className={ui.fieldLabel}>Working Directory Scope</span>
                  <select
                    className={ui.select}
                    value={runCwdScope}
                    onChange={(e) => setRunCwdScope(e.target.value)}
                  >
                    <option value=".">. (Task Workspace Root — Cross-Repo)</option>
                    {activeMounts.map((m) => (
                      <option key={m.id} value={`repos/${m.mountSlug}`}>
                        repos/{m.mountSlug} (Native Repo Context)
                      </option>
                    ))}
                  </select>
                </label>
                <label className={ui.field}>
                  <span className={ui.fieldLabel}>Role & Alias</span>
                  <div className={ui.row}>
                    <select
                      className={ui.select}
                      style={{ flex: 1 }}
                      value={runRole}
                      onChange={(e) =>
                        setRunRole(e.target.value as "lead" | "worker" | "reviewer" | "researcher")
                      }
                    >
                      <option value="worker">worker</option>
                      <option value="lead">lead</option>
                      <option value="reviewer">reviewer</option>
                      <option value="researcher">researcher</option>
                    </select>
                    <input
                      className={ui.input}
                      style={{ flex: 1 }}
                      value={runAlias}
                      onChange={(e) => setRunAlias(e.target.value)}
                      placeholder="alias"
                    />
                  </div>
                </label>
              </div>

              <label className={ui.field}>
                <span className={ui.fieldLabel}>Prompt</span>
                <textarea
                  className={ui.textarea}
                  value={runPrompt}
                  onChange={(e) => setRunPrompt(e.target.value)}
                  placeholder="Describe the sub-task or review objective..."
                  required
                />
              </label>

              <div className={ui.dialogActions}>
                <Dialog.Close className={ui.btn}>Cancel</Dialog.Close>
                <button type="submit" className={`${ui.btn} ${ui.btnPrimary}`} disabled={runBusy}>
                  {runBusy ? "Launching..." : "Launch Run"}
                </button>
              </div>
            </form>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
