import { Tabs } from "@base-ui/react/tabs";
import type { TaskDetail } from "@vael/shared";
import {
  Activity,
  ExternalLink,
  FileDiff,
  FolderGit2,
  GitBranch,
  Network,
  Plus,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { useState } from "react";
import { vaelApi } from "../api/client.js";
import { getDesktopBridge } from "../bridge/desktop.js";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/diff-inspector.module.css";
import ui from "../styles/ui.module.css";
import { DiffInspectorDrawer } from "./DiffInspectorDrawer.js";
import { RepoTopologyCanvas } from "./RepoTopologyCanvas.js";

export function TaskInspectorDrawer({
  task,
  onClose,
  onOpenMountDialog,
}: {
  task: TaskDetail;
  onClose: () => void;
  onOpenMountDialog: () => void;
}) {
  const nodes = useVaelStore((s) => s.nodes);
  const events = useVaelStore((s) => s.events);
  const refreshTasks = useVaelStore((s) => s.refreshTasks);
  const desktop = getDesktopBridge();
  const [activeTab, setActiveTab] = useState<string>("diff");
  const [unmountingSlug, setUnmountingSlug] = useState<string | null>(null);
  const [unmountError, setUnmountError] = useState<string | null>(null);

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
  const taskEvents = events
    .filter((e) => e.taskId === task.id && e.type !== "run.delta")
    .slice(-80)
    .reverse();

  return (
    <aside className={styles.drawer}>
      <Tabs.Root
        value={activeTab}
        onValueChange={(val) => setActiveTab(String(val))}
        style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0 }}
      >
        <div
          className={styles.header}
          style={{ paddingTop: 8, paddingBottom: 0, alignItems: "flex-end" }}
        >
          <Tabs.List className={ui.tabsList} style={{ borderBottom: 0 }}>
            <Tabs.Tab className={ui.tabTrigger} value="diff">
              <span className={ui.row} style={{ gap: 5 }}>
                <FileDiff size={13} /> Diff
              </span>
            </Tabs.Tab>
            <Tabs.Tab className={ui.tabTrigger} value="topology">
              <span className={ui.row} style={{ gap: 5 }}>
                <Network size={13} /> Topology
              </span>
            </Tabs.Tab>
            <Tabs.Tab className={ui.tabTrigger} value="workspace">
              <span className={ui.row} style={{ gap: 5 }}>
                <FolderGit2 size={13} /> Workspace ({task.mounts.length})
              </span>
            </Tabs.Tab>
            <Tabs.Tab className={ui.tabTrigger} value="activity">
              <span className={ui.row} style={{ gap: 5 }}>
                <Activity size={13} /> Activity
              </span>
            </Tabs.Tab>
          </Tabs.List>

          <button
            type="button"
            className={ui.btn}
            style={{ marginBottom: 6 }}
            title="Close inspector"
            onClick={onClose}
          >
            <X size={13} />
          </button>
        </div>

        <Tabs.Panel
          value="diff"
          style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}
        >
          <DiffInspectorDrawer taskId={task.id} refreshKey={task.updatedAt} embedded={true} />
        </Tabs.Panel>

        <Tabs.Panel
          value="topology"
          style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}
        >
          <RepoTopologyCanvas
            mode="task"
            task={task}
            embedded={true}
            onSwitchToDiff={() => setActiveTab("diff")}
          />
        </Tabs.Panel>

        <Tabs.Panel value="workspace" className={styles.scroll} style={{ flex: 1, minHeight: 0 }}>
          <div className={ui.card} style={{ gap: 10 }}>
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
                    <span className={ui.monoChip}>
                      <GitBranch size={10} style={{ marginRight: 3, verticalAlign: "middle" }} />
                      {m.branchName}
                    </span>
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
                            <span key={inst} className={ui.monoChip}>
                              {inst}
                            </span>
                          ))}
                        </div>
                      )}
                      {m.discoveredSkills.length > 0 && (
                        <div className={ui.row} style={{ gap: 4 }}>
                          <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                            Projected skills:
                          </span>
                          {m.discoveredSkills.map((sk) => (
                            <span
                              key={sk.namespacedName}
                              className={ui.monoChip}
                              title={sk.description}
                            >
                              {sk.namespacedName}
                            </span>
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

          <div className={ui.card} style={{ gap: 8 }}>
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
        </Tabs.Panel>

        <Tabs.Panel value="activity" className={styles.scroll} style={{ flex: 1, minHeight: 0 }}>
          <div className={ui.card} style={{ gap: 8 }}>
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
                  {a.pathOrUrl && <span className={ui.monoChip}>{a.pathOrUrl}</span>}
                </div>
              ))
            )}
          </div>

          <div className={ui.card} style={{ gap: 6 }}>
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
        </Tabs.Panel>
      </Tabs.Root>
    </aside>
  );
}
