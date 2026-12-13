import { Popover } from "@base-ui/react/popover";
import type { TaskDetail, TaskRepoDiff } from "@vael/shared";
import {
  Activity,
  ArrowLeft,
  Check,
  ExternalLink,
  FileCode2,
  FileDiff,
  FolderGit2,
  FolderTree,
  GitBranch,
  Network,
  Pin,
  Plus,
  Sparkles,
  Terminal,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { vaelApi } from "../api/client.js";
import { getDesktopBridge } from "../bridge/desktop.js";
import {
  type InspectorPreviewPayload,
  type InspectorTabInstance,
  type InspectorToolId,
  useVaelStore,
} from "../store/vael-store.js";
import styles from "../styles/diff-inspector.module.css";
import previewStyles from "../styles/file-preview.module.css";
import prim from "../styles/primitives.module.css";
import ui from "../styles/ui.module.css";
import { DiffInspectorDrawer } from "./DiffInspectorDrawer.js";
import { FilePreviewPane } from "./FilePreviewPane.js";
import { MarkdownView } from "./MarkdownView.js";
import { RepoTopologyCanvas } from "./RepoTopologyCanvas.js";
import { TaskFilesPane } from "./TaskFilesPane.js";
import { TaskTerminalWorkbench } from "./TaskTerminalWorkbench.js";

interface ToolMeta {
  id: InspectorToolId;
  label: string;
  description: string;
  icon: (accent?: boolean) => React.ReactNode;
}

const TOOL_CATALOG: ToolMeta[] = [
  {
    id: "brief",
    label: "Brief",
    description: "Delivery summary, resolved decisions, and published artifacts.",
    icon: (accent) => <Sparkles size={13} color={accent ? "var(--status-review)" : undefined} />,
  },
  {
    id: "diff",
    label: "Diff",
    description: "Inspect cross-repo code changes, commit, push, and open PRs.",
    icon: () => <FileDiff size={13} />,
  },
  {
    id: "files",
    label: "Files",
    description: "Browse workspace files, mounted repos, and artifacts in read-only tree.",
    icon: () => <FolderTree size={13} />,
  },
  {
    id: "topology",
    label: "Topology",
    description: "Interactive multi-repo dependency graph and active mounts.",
    icon: () => <Network size={13} />,
  },
  {
    id: "workspace",
    label: "Workspace",
    description: "Mounted worktrees, projected skills, IDE actions, and port leases.",
    icon: () => <FolderGit2 size={13} />,
  },
  {
    id: "activity",
    label: "Activity",
    description: "Artifacts and live control-plane event timeline for this task.",
    icon: () => <Activity size={13} />,
  },
  {
    id: "terminal",
    label: "Terminal",
    description: "Interactive PTY shells inside this task workspace or mounted repos.",
    icon: () => <Terminal size={13} />,
  },
];

const TOOL_BY_ID = new Map<InspectorToolId, ToolMeta>(TOOL_CATALOG.map((t) => [t.id, t]));

export function TaskInspectorDrawer({
  task,
  onClose,
  onOpenMountDialog,
  onToggleTerminalDock,
  onOpenTerminalInScope,
}: {
  task: TaskDetail;
  onClose: () => void;
  onOpenMountDialog: () => void;
  onToggleTerminalDock: () => void;
  onOpenTerminalInScope: (cwdScope: string, title?: string) => void;
}) {
  const nodes = useVaelStore((s) => s.nodes);
  const events = useVaelStore((s) => s.events);
  const refreshTasks = useVaelStore((s) => s.refreshTasks);
  const preferredEditor = useVaelStore((s) => s.uiPreferences.preferredEditor);
  const terminalDock = useVaelStore((s) => s.uiPreferences.terminalDock);
  const inspectorTabs = useVaelStore((s) => s.inspectorTabs);
  const activeInspectorTabId = useVaelStore((s) => s.activeInspectorTabId);
  const openInspectorTab = useVaelStore((s) => s.openInspectorTab);
  const openPreviewTab = useVaelStore((s) => s.openPreviewTab);
  const pinInspectorTab = useVaelStore((s) => s.pinInspectorTab);
  const closeInspectorTab = useVaelStore((s) => s.closeInspectorTab);
  const setActiveInspectorTab = useVaelStore((s) => s.setActiveInspectorTab);
  const runningTerminalCount = useVaelStore(
    (s) => (s.terminalsByTask[task.id] ?? []).filter((t) => t.status === "running").length,
  );
  const desktop = getDesktopBridge();

  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [unmountingSlug, setUnmountingSlug] = useState<string | null>(null);
  const [unmountError, setUnmountError] = useState<string | null>(null);
  const [taskDiffs, setTaskDiffs] = useState<TaskRepoDiff[]>([]);

  useEffect(() => {
    if (task.updatedAt < 0) return;
    let active = true;
    void vaelApi
      .getTaskDiff(task.id)
      .then((res) => {
        if (active) setTaskDiffs(res.diffs);
      })
      .catch(() => {
        if (active) setTaskDiffs([]);
      });
    return () => {
      active = false;
    };
  }, [task.id, task.updatedAt]);

  function openFileInPreview(
    ref: { path: string; startLine?: number; endLine?: number },
    options?: { pinned?: boolean },
  ) {
    const clean = ref.path.trim().replace(/[\\/]+$/, "");
    const seg = clean.split(/[\\/]/).filter(Boolean).pop() ?? clean;
    openPreviewTab(
      {
        kind: "file",
        taskId: task.id,
        filePath: ref.path,
        label: seg || "file",
        startLine: ref.startLine,
        endLine: ref.endLine,
      },
      options,
    );
  }

  const visibleTabs = useMemo(
    () =>
      inspectorTabs.filter(
        (t) => t.tool !== "preview" || (t.preview && t.preview.taskId === task.id),
      ),
    [inspectorTabs, task.id],
  );

  async function handleUnmount(mountSlug: string) {
    setUnmountingSlug(mountSlug);
    setUnmountError(null);
    try {
      await vaelApi.unmountRepo(task.id, mountSlug, false);
      await refreshTasks();
    } catch (err) {
      setUnmountError(err instanceof Error ? err.message : String(err));
    } finally {
      setUnmountingSlug(null);
    }
  }

  const isClosed = task.status === "completed" || task.status === "killed";
  const activeMounts = task.mounts.filter((m) => m.status === "mounted");
  const resolvedDecisions = task.decisions.filter((d) => d.status !== "pending");
  const nonBriefArtifacts = task.artifacts.filter((a) => a.kind !== "brief");
  const taskEvents = events
    .filter((e) => e.taskId === task.id && e.type !== "run.delta")
    .slice(-80)
    .reverse();

  const activeTab =
    visibleTabs.find((t) => t.id === activeInspectorTabId) ?? visibleTabs[0] ?? null;

  function renderPreviewTabIcon(preview: InspectorPreviewPayload): React.ReactNode {
    if (preview.kind === "tool_output") return <Wrench size={12} />;
    return <FileCode2 size={12} />;
  }

  function getPreviewTabLabel(tab: InspectorTabInstance): string {
    const p = tab.preview;
    if (!p) return "Preview";
    if (p.kind === "file") {
      return p.startLine ? `${p.label}:${p.startLine}` : p.label;
    }
    return p.toolName;
  }

  function renderToolBadge(toolId: InspectorToolId): React.ReactNode {
    if (toolId === "brief" && task.status === "ready_for_review") {
      return (
        <span className={ui.badge} data-tone="review">
          Ready
        </span>
      );
    }
    if (toolId === "workspace" && activeMounts.length > 0) {
      return <span className={ui.countPill}>{activeMounts.length}</span>;
    }
    if (toolId === "diff" && activeMounts.length > 0) {
      return <span className={ui.countPill}>{activeMounts.length}</span>;
    }
    if (toolId === "activity" && task.artifacts.length > 0) {
      return <span className={ui.countPill}>{task.artifacts.length}</span>;
    }
    return null;
  }

  return (
    <aside className={styles.drawer}>
      {/* Dynamic Multi-Tab Tool Bar */}
      <div className={styles.tabBar}>
        <button
          type="button"
          className={styles.mobileBackBtn}
          aria-label="Back to chat"
          onClick={onClose}
        >
          <ArrowLeft size={14} />
          <span>Chat</span>
        </button>
        <div className={styles.tabStrip}>
          {visibleTabs.length === 0 ? (
            <span
              style={{
                fontSize: 12.5,
                fontWeight: 600,
                color: "var(--text-secondary)",
                padding: "4px 6px 9px",
              }}
            >
              Side tools
            </span>
          ) : (
            visibleTabs.map((tab) => {
              const isActive = activeTab?.id === tab.id;
              if (tab.tool === "preview" && tab.preview) {
                const label = getPreviewTabLabel(tab);
                const fullTitle = tab.preview.kind === "file" ? tab.preview.filePath : label;
                return (
                  <div key={tab.id} className={styles.tabChip} data-active={isActive}>
                    <button
                      type="button"
                      className={styles.tabChipMain}
                      title={
                        tab.isPreviewSlot
                          ? `${fullTitle} (Preview — double-click to pin)`
                          : fullTitle
                      }
                      onClick={() => setActiveInspectorTab(tab.id)}
                      onDoubleClick={() => {
                        if (tab.isPreviewSlot) pinInspectorTab(tab.id);
                      }}
                    >
                      {renderPreviewTabIcon(tab.preview)}
                      <span
                        className={tab.isPreviewSlot ? previewStyles.previewTabItalic : undefined}
                        style={{ maxWidth: 140, overflow: "hidden", textOverflow: "ellipsis" }}
                      >
                        {label}
                      </span>
                    </button>
                    {tab.isPreviewSlot && (
                      <button
                        type="button"
                        className={previewStyles.tabPinBtn}
                        title="Pin tab"
                        aria-label="Pin tab"
                        onClick={() => pinInspectorTab(tab.id)}
                      >
                        <Pin size={10} />
                      </button>
                    )}
                    <button
                      type="button"
                      className={styles.tabCloseBtn}
                      title={`Close ${label}`}
                      aria-label={`Close ${label}`}
                      onClick={() => closeInspectorTab(tab.id)}
                    >
                      <X size={11} />
                    </button>
                  </div>
                );
              }

              const meta = TOOL_BY_ID.get(tab.tool as InspectorToolId);
              if (!meta) return null;
              const accentIcon = tab.tool === "brief" && task.status === "ready_for_review";
              return (
                <div key={tab.id} className={styles.tabChip} data-active={isActive}>
                  <button
                    type="button"
                    className={styles.tabChipMain}
                    onClick={() => setActiveInspectorTab(tab.id)}
                  >
                    {meta.icon(accentIcon)}
                    <span>{meta.label}</span>
                    {tab.tool === "workspace" && activeMounts.length > 0 && (
                      <span className={ui.countPill}>{activeMounts.length}</span>
                    )}
                    {tab.tool === "terminal" && runningTerminalCount > 0 && (
                      <span
                        style={{
                          width: 6,
                          height: 6,
                          borderRadius: "50%",
                          background: "var(--status-active)",
                        }}
                      />
                    )}
                    {tab.tool === "brief" && task.status === "ready_for_review" && (
                      <span
                        style={{
                          width: 6,
                          height: 6,
                          borderRadius: "50%",
                          background: "var(--status-review)",
                        }}
                      />
                    )}
                  </button>
                  <button
                    type="button"
                    className={styles.tabCloseBtn}
                    title={`Close ${meta.label} tab`}
                    aria-label={`Close ${meta.label} tab`}
                    onClick={() => closeInspectorTab(tab.id)}
                  >
                    <X size={11} />
                  </button>
                </div>
              );
            })
          )}

          {/* Add / Switch Side Tool Popover */}
          <Popover.Root open={addMenuOpen} onOpenChange={setAddMenuOpen}>
            <Popover.Trigger
              className={styles.addTabBtn}
              title="Open tool tab"
              aria-label="Open tool tab"
            >
              <Plus size={14} />
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Positioner side="bottom" align="start" sideOffset={6}>
                <Popover.Popup className={prim.menuPopup} style={{ minWidth: 220 }}>
                  {TOOL_CATALOG.map((tool) => {
                    const alreadyOpen = inspectorTabs.some((t) => t.tool === tool.id);
                    const accentIcon = tool.id === "brief" && task.status === "ready_for_review";
                    return (
                      <button
                        key={tool.id}
                        type="button"
                        className={prim.menuItem}
                        onClick={() => {
                          const narrow = typeof window !== "undefined" && window.innerWidth <= 900;
                          if (tool.id === "terminal" && (terminalDock === "bottom" || narrow)) {
                            onToggleTerminalDock();
                          } else {
                            openInspectorTab(tool.id);
                          }
                          setAddMenuOpen(false);
                        }}
                      >
                        <span className={ui.row} style={{ gap: 8 }}>
                          {tool.icon(accentIcon)}
                          <span>{tool.label}</span>
                        </span>
                        <span className={ui.row} style={{ gap: 6 }}>
                          {renderToolBadge(tool.id)}
                          {alreadyOpen && <Check size={12} color="var(--brand-gold)" />}
                        </span>
                      </button>
                    );
                  })}
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>
        </div>

        <div className={styles.tabBarRight}>
          <button
            type="button"
            className={`${ui.btn} ${ui.btnGhost}`}
            style={{ padding: "5px 6px" }}
            title="Close side panel"
            aria-label="Close side panel"
            onClick={onClose}
          >
            <X size={13} />
          </button>
        </div>
      </div>

      {/* Active Tool Panel or Empty Launcher */}
      {!activeTab ? (
        <div className={styles.toolLauncher}>
          <div className={styles.toolLauncherHeader}>
            <strong style={{ fontSize: 13.5, letterSpacing: "-0.01em" }}>Choose a tool</strong>
            <span style={{ fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.5 }}>
              Open one or more tools as tabs in the side panel. Use <strong>+</strong> anytime to
              add another tool.
            </span>
          </div>

          <div className={styles.toolLauncherList}>
            {TOOL_CATALOG.map((tool) => {
              const accentIcon = tool.id === "brief" && task.status === "ready_for_review";
              return (
                <button
                  key={tool.id}
                  type="button"
                  className={styles.toolCard}
                  onClick={() => {
                    const narrow = typeof window !== "undefined" && window.innerWidth <= 900;
                    if (tool.id === "terminal" && (terminalDock === "bottom" || narrow)) {
                      onToggleTerminalDock();
                    } else {
                      openInspectorTab(tool.id);
                    }
                  }}
                >
                  <div className={styles.toolCardLeft}>
                    <span className={styles.toolCardIcon}>{tool.icon(accentIcon)}</span>
                    <div className={styles.toolCardText}>
                      <span className={styles.toolCardTitle}>{tool.label}</span>
                      <span className={styles.toolCardDesc}>{tool.description}</span>
                    </div>
                  </div>
                  {renderToolBadge(tool.id)}
                </button>
              );
            })}
          </div>
        </div>
      ) : activeTab.tool === "brief" ? (
        <div className={styles.scroll}>
          {task.reviewSummaryMd ? (
            <div
              className={styles.briefCard}
              data-stale={task.status !== "ready_for_review" ? "true" : "false"}
            >
              <div className={ui.rowBetween}>
                <div className={ui.row} style={{ gap: 7 }}>
                  <Sparkles
                    size={14}
                    color={
                      task.status === "ready_for_review"
                        ? "var(--status-review)"
                        : "var(--text-muted)"
                    }
                  />
                  <strong style={{ fontSize: 13.5 }}>Review brief</strong>
                </div>
                <span
                  className={ui.badge}
                  data-tone={task.status === "ready_for_review" ? "review" : "closed"}
                >
                  {task.status === "ready_for_review" ? "Ready for review" : "Previous brief"}
                </span>
              </div>
              <MarkdownView
                content={task.reviewSummaryMd}
                onOpenFile={(ref) => openFileInPreview(ref)}
              />
            </div>
          ) : (
            <div className={ui.emptyState} style={{ padding: "28px 16px" }}>
              <Sparkles size={20} />
              <span>
                No review brief submitted yet. When an agent calls{" "}
                <code className="mono">vael_mark_ready</code>, its delivery summary will appear
                here.
              </span>
            </div>
          )}

          {resolvedDecisions.length > 0 && (
            <div className={ui.card} style={{ gap: 8, flexShrink: 0 }}>
              <strong>Resolved Decisions ({resolvedDecisions.length})</strong>
              {resolvedDecisions.map((d) => (
                <div
                  key={d.id}
                  style={{
                    borderTop: "1px solid var(--border-subtle)",
                    paddingTop: 8,
                    display: "flex",
                    flexDirection: "column",
                    gap: 4,
                  }}
                >
                  <div className={ui.rowBetween}>
                    <span style={{ fontSize: 12.5, fontWeight: 560 }}>{d.title}</span>
                    {d.selectedOption && (
                      <span className={ui.badge} data-tone="review">
                        {d.selectedOption}
                      </span>
                    )}
                  </div>
                  {d.answerText && (
                    <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                      {d.answerText}
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}

          {nonBriefArtifacts.length > 0 && (
            <div className={ui.card} style={{ gap: 8, flexShrink: 0 }}>
              <strong>Artifacts ({nonBriefArtifacts.length})</strong>
              {nonBriefArtifacts.map((a) => (
                <div
                  key={a.id}
                  className={ui.rowBetween}
                  style={{ borderTop: "1px solid var(--border-subtle)", paddingTop: 6 }}
                >
                  <div className={ui.row}>
                    <span
                      className={ui.badge}
                      data-tone={
                        a.status === "pass" ? "review" : a.status === "fail" ? "failed" : "active"
                      }
                    >
                      {a.kind}
                    </span>
                    <span style={{ fontSize: 12.5 }}>{a.title}</span>
                  </div>
                  {a.pathOrUrl &&
                    (/^https?:\/\//i.test(a.pathOrUrl) ? (
                      <a
                        href={a.pathOrUrl}
                        target="_blank"
                        rel="noreferrer"
                        className={ui.monoChip}
                        style={{ textDecoration: "none", color: "var(--brand-gold)" }}
                      >
                        {a.pathOrUrl}
                      </a>
                    ) : (
                      <button
                        type="button"
                        className={ui.monoChip}
                        style={{ cursor: "pointer" }}
                        onClick={() => {
                          if (a.pathOrUrl) openFileInPreview({ path: a.pathOrUrl });
                        }}
                      >
                        {a.pathOrUrl}
                      </button>
                    ))}
                </div>
              ))}
            </div>
          )}
        </div>
      ) : activeTab.tool === "preview" && activeTab.preview ? (
        <FilePreviewPane
          task={task}
          payload={activeTab.preview}
          taskDiffs={taskDiffs}
          onOpenFile={(ref) => openFileInPreview(ref)}
        />
      ) : activeTab.tool === "files" ? (
        <TaskFilesPane
          task={task}
          taskDiffs={taskDiffs}
          onSelectFile={(filePath, opts) => openFileInPreview({ path: filePath }, opts)}
        />
      ) : activeTab.tool === "diff" ? (
        <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
          <DiffInspectorDrawer
            key={task.id}
            taskId={task.id}
            refreshKey={task.updatedAt}
            onOpenFile={(filePath) => openFileInPreview({ path: filePath })}
            embedded={true}
          />
        </div>
      ) : activeTab.tool === "topology" ? (
        <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
          <RepoTopologyCanvas
            mode="task"
            task={task}
            embedded={true}
            onSwitchToDiff={() => openInspectorTab("diff")}
          />
        </div>
      ) : activeTab.tool === "workspace" ? (
        <div className={styles.scroll}>
          <div className={ui.card} style={{ gap: 10, flexShrink: 0 }}>
            <div className={ui.rowBetween}>
              <strong>Mounted Worktrees ({task.mounts.length})</strong>
              {!isClosed && (
                <button type="button" className={ui.btn} onClick={onOpenMountDialog}>
                  <Plus size={13} /> Mount
                </button>
              )}
            </div>

            {unmountError && (
              <span style={{ fontSize: 12, color: "var(--status-failed)" }}>{unmountError}</span>
            )}

            {task.mounts.length === 0 ? (
              <span style={{ color: "var(--text-muted)", fontSize: 12.5 }}>
                Repo-less workspace. Mount a repository manually or let the Lead Agent mount one via{" "}
                <code className="mono">vael_mount_repo</code>.
              </span>
            ) : (
              task.mounts.map((m) => (
                <div
                  key={m.id}
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                    paddingTop: 8,
                    borderTop: "1px solid var(--border-subtle)",
                  }}
                >
                  <div className={ui.rowBetween}>
                    <div className={ui.row}>
                      <span
                        className={ui.badge}
                        data-tone={m.status === "mounted" ? "active" : "closed"}
                      >
                        {m.status}
                      </span>
                      <strong className="mono">{m.mountSlug}</strong>
                    </div>
                    {m.mountKind === "direct" ? (
                      <span className={ui.badge} data-tone="closed">
                        Direct · No Git
                      </span>
                    ) : (
                      <span className={ui.monoChip}>
                        <GitBranch size={10} style={{ marginRight: 3, verticalAlign: "middle" }} />
                        {m.branchName}
                      </span>
                    )}
                  </div>
                  <span
                    className="mono"
                    style={{
                      fontSize: 11,
                      color: "var(--text-muted)",
                      wordBreak: "break-all",
                    }}
                  >
                    {m.nodeId} · {m.worktreePath}
                  </span>
                  {(m.discoveredInstructions.length > 0 || m.discoveredSkills.length > 0) && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 4, marginTop: 2 }}>
                      {m.discoveredInstructions.length > 0 && (
                        <div className={ui.row} style={{ gap: 4 }}>
                          <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                            Instructions:
                          </span>
                          {m.discoveredInstructions.map((inst) => (
                            <button
                              key={inst}
                              type="button"
                              className={ui.monoChip}
                              style={{ cursor: "pointer" }}
                              title={`Open ${inst}`}
                              onClick={() => openFileInPreview({ path: inst })}
                            >
                              {inst}
                            </button>
                          ))}
                        </div>
                      )}
                      {m.discoveredSkills.length > 0 && (
                        <div className={ui.row} style={{ gap: 4 }}>
                          <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                            Projected skills:
                          </span>
                          {m.discoveredSkills.map((sk) => (
                            <button
                              key={sk.namespacedName}
                              type="button"
                              className={ui.monoChip}
                              style={{ cursor: "pointer" }}
                              title={sk.description || `Open ${sk.skillFilePath}`}
                              onClick={() => openFileInPreview({ path: sk.skillFilePath })}
                            >
                              {sk.namespacedName}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                  {m.status === "mounted" && (desktop || !isClosed) && (
                    <div className={ui.row}>
                      {desktop && (
                        <>
                          <button
                            type="button"
                            className={ui.btn}
                            onClick={() => {
                              const node = nodes.find((n) => n.id === m.nodeId);
                              void desktop.openIde({
                                worktreePath: m.worktreePath,
                                sshHost: node?.sshHost ?? null,
                                editor: preferredEditor,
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
                      <button
                        type="button"
                        className={ui.btn}
                        title={`Open integrated terminal in repos/${m.mountSlug}`}
                        onClick={() => onOpenTerminalInScope(`repos/${m.mountSlug}`, m.mountSlug)}
                      >
                        <Terminal size={12} /> Shell
                      </button>
                      {!isClosed && (
                        <button
                          type="button"
                          className={`${ui.btn} ${ui.btnGhost}`}
                          style={{ color: "var(--status-failed)", fontSize: 12 }}
                          disabled={unmountingSlug === m.mountSlug}
                          onClick={() => void handleUnmount(m.mountSlug)}
                        >
                          <Trash2 size={12} />
                          {unmountingSlug === m.mountSlug ? "Unmounting..." : "Unmount"}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              ))
            )}
          </div>

          <div className={ui.card} style={{ gap: 8, flexShrink: 0 }}>
            <strong>Port Leases & Container</strong>
            <div className={ui.row}>
              <span className={ui.monoChip}>{task.id}</span>
              {task.portLeases.map((l) => (
                <span key={`${l.nodeId}:${l.slotId}`} className={ui.monoChip}>
                  {l.nodeId} · ports {l.portBase}–{l.portEnd}
                </span>
              ))}
            </div>
          </div>
        </div>
      ) : activeTab.tool === "terminal" ? (
        <TaskTerminalWorkbench task={task} dock="right" onToggleDock={onToggleTerminalDock} />
      ) : (
        <div className={styles.scroll}>
          <div className={ui.card} style={{ gap: 8, flexShrink: 0 }}>
            <strong>Artifacts ({task.artifacts.length})</strong>
            {task.artifacts.length === 0 ? (
              <span style={{ color: "var(--text-muted)", fontSize: 12 }}>
                No evidence artifacts published yet.
              </span>
            ) : (
              task.artifacts.map((a) => (
                <div
                  key={a.id}
                  className={ui.rowBetween}
                  style={{ borderTop: "1px solid var(--border-subtle)", paddingTop: 6 }}
                >
                  <div className={ui.row}>
                    <span
                      className={ui.badge}
                      data-tone={
                        a.status === "pass" ? "review" : a.status === "fail" ? "failed" : "active"
                      }
                    >
                      {a.kind}
                    </span>
                    <span style={{ fontSize: 12.5 }}>{a.title}</span>
                  </div>
                  {a.pathOrUrl &&
                    (/^https?:\/\//i.test(a.pathOrUrl) ? (
                      <a
                        href={a.pathOrUrl}
                        target="_blank"
                        rel="noreferrer"
                        className={ui.monoChip}
                        style={{ textDecoration: "none", color: "var(--brand-gold)" }}
                      >
                        {a.pathOrUrl}
                      </a>
                    ) : (
                      <button
                        type="button"
                        className={ui.monoChip}
                        style={{ cursor: "pointer" }}
                        onClick={() => {
                          if (a.pathOrUrl) openFileInPreview({ path: a.pathOrUrl });
                        }}
                      >
                        {a.pathOrUrl}
                      </button>
                    ))}
                </div>
              ))
            )}
          </div>

          <div className={ui.card} style={{ gap: 6, flexShrink: 0 }}>
            <strong>Event Log ({taskEvents.length})</strong>
            {taskEvents.length === 0 ? (
              <span style={{ color: "var(--text-muted)", fontSize: 12 }}>No events yet.</span>
            ) : (
              taskEvents.map((ev) => (
                <div
                  key={ev.seq}
                  className={ui.rowBetween}
                  style={{
                    borderTop: "1px solid var(--border-subtle)",
                    paddingTop: 6,
                    fontSize: 11.5,
                  }}
                >
                  <div className={ui.row} style={{ minWidth: 0 }}>
                    <span className={ui.monoChip}>#{ev.seq}</span>
                    <strong className="mono">{ev.type}</strong>
                  </div>
                  <span className="mono" style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                    {new Date(ev.createdAt).toLocaleTimeString()}
                  </span>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </aside>
  );
}
