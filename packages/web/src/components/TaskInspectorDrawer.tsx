import { useT } from "@vael/i18n/react";
import {
  type ArtifactKind,
  type ArtifactStatus,
  mcpToolName,
  type TaskDetail,
  type TaskRepoStatus,
} from "@vael/shared";
import {
  Activity,
  ArrowLeft,
  Check,
  FileCode2,
  FileDiff,
  FolderGit2,
  FolderTree,
  GitBranch,
  Network,
  Pin,
  Plus,
  Terminal,
  Trash2,
  Wrench,
  X,
} from "lucide-react";
import * as m from "motion/react-m";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { vaelApi } from "../api/client.js";
import {
  getVisibleInspectorTabs,
  shouldCloseInspectorAfterTabClose,
} from "../lib/inspector-tabs.js";
import { getMachineBeaconState } from "../lib/machines.js";
import { useTaskDiffSummary } from "../lib/task-diff-cache.js";
import { useViewport } from "../lib/viewport.js";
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
import { VAEL_SPRING_SNAPPY } from "../ui/index.js";
import { AdaptiveOverlay } from "./AdaptiveOverlay.js";
import { DiffInspectorDrawer } from "./DiffInspectorDrawer.js";
import { FilePreviewPane } from "./FilePreviewPane.js";
import { RepoTopologyCanvas } from "./RepoTopologyCanvas.js";
import { TaskFilesPane } from "./TaskFilesPane.js";
import { TaskTerminalWorkbench } from "./TaskTerminalWorkbench.js";

type InspectorTabLabelKey =
  | "inspector.tab.diff"
  | "inspector.tab.files"
  | "inspector.tab.topology"
  | "inspector.tab.workspace"
  | "inspector.tab.activity"
  | "inspector.tab.terminal";

type InspectorToolDescKey =
  | "inspector.tool.diff.description"
  | "inspector.tool.files.description"
  | "inspector.tool.topology.description"
  | "inspector.tool.workspace.description"
  | "inspector.tool.activity.description"
  | "inspector.tool.terminal.description";

interface ToolMeta {
  id: InspectorToolId;
  labelKey: InspectorTabLabelKey;
  descriptionKey: InspectorToolDescKey;
  icon: () => React.ReactNode;
}

const TOOL_CATALOG: ToolMeta[] = [
  {
    id: "diff",
    labelKey: "inspector.tab.diff",
    descriptionKey: "inspector.tool.diff.description",
    icon: () => <FileDiff size={13} />,
  },
  {
    id: "files",
    labelKey: "inspector.tab.files",
    descriptionKey: "inspector.tool.files.description",
    icon: () => <FolderTree size={13} />,
  },
  {
    id: "topology",
    labelKey: "inspector.tab.topology",
    descriptionKey: "inspector.tool.topology.description",
    icon: () => <Network size={13} />,
  },
  {
    id: "workspace",
    labelKey: "inspector.tab.workspace",
    descriptionKey: "inspector.tool.workspace.description",
    icon: () => <FolderGit2 size={13} />,
  },
  {
    id: "activity",
    labelKey: "inspector.tab.activity",
    descriptionKey: "inspector.tool.activity.description",
    icon: () => <Activity size={13} />,
  },
  {
    id: "terminal",
    labelKey: "inspector.tab.terminal",
    descriptionKey: "inspector.tool.terminal.description",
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
  onOpenTerminalInScope: (cwdScope: string, title?: string, nodeId?: string) => void;
}) {
  const { t, rich, format } = useT();
  const { isCompact } = useViewport();
  const events = useVaelStore((s) => s.events);
  const nodes = useVaelStore((s) => s.nodes);
  const refreshTasks = useVaelStore((s) => s.refreshTasks);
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

  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const tabIndicatorId = useId();
  const [unmountingMountId, setUnmountingMountId] = useState<string | null>(null);
  const [unmountError, setUnmountError] = useState<string | null>(null);
  const activeMounts = task.mounts.filter((m) => m.status === "mounted");
  const distinctMountNodeIds = useMemo(
    () => Array.from(new Set(task.mounts.map((m) => m.nodeId))),
    [task.mounts],
  );
  const hasMultipleMountNodes = distinctMountNodeIds.length > 1;
  const taskDiffs = useTaskDiffSummary(
    task.id,
    task.updatedAt,
    activeMounts.length > 0 && task.updatedAt >= 0,
  );

  function openFileInPreview(
    ref: { path: string; startLine?: number; endLine?: number },
    options?: { pinned?: boolean; nodeId?: string },
  ) {
    const clean = ref.path.trim().replace(/[\\/]+$/, "");
    const seg = clean.split(/[\\/]/).filter(Boolean).pop() ?? clean;
    openPreviewTab(
      {
        kind: "file",
        taskId: task.id,
        filePath: ref.path,
        label: seg || t("inspector.preview.fallbackFileLabel"),
        nodeId: options?.nodeId,
        startLine: ref.startLine,
        endLine: ref.endLine,
      },
      options,
    );
  }

  const visibleTabs = useMemo(
    () => getVisibleInspectorTabs(inspectorTabs, task.id),
    [inspectorTabs, task.id],
  );

  // If switching tasks leaves the already-open side panel with no visible tabs
  // (e.g., the previous task only had task-scoped preview tabs), collapse it
  // instead of surfacing an empty "Side tools" placeholder.
  const prevTaskIdRef = useRef(task.id);
  useEffect(() => {
    if (prevTaskIdRef.current === task.id) return;
    prevTaskIdRef.current = task.id;
    if (visibleTabs.length === 0) {
      onClose();
    }
  }, [task.id, visibleTabs.length, onClose]);

  function handleCloseTab(tabId: string) {
    const shouldCloseDrawer = shouldCloseInspectorAfterTabClose(inspectorTabs, task.id, tabId);
    closeInspectorTab(tabId);
    if (shouldCloseDrawer) {
      onClose();
    }
  }

  async function handleUnmount(mountSlug: string, mountId?: string) {
    setUnmountingMountId(mountId ?? mountSlug);
    setUnmountError(null);
    try {
      await vaelApi.unmountRepo(task.id, mountSlug, false, mountId ? { mountId } : undefined);
      await refreshTasks();
    } catch (err) {
      setUnmountError(err instanceof Error ? err.message : String(err));
    } finally {
      setUnmountingMountId(null);
    }
  }

  const isClosed = task.status === "completed" || task.status === "killed";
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
    if (!p) return t("inspector.preview.defaultTitle");
    if (p.kind === "file") {
      return p.startLine ? `${p.label}:${p.startLine}` : p.label;
    }
    return p.toolName;
  }

  function getMountStatusLabel(status: TaskRepoStatus): string {
    switch (status) {
      case "mounted":
        return t("inspector.workspace.mountStatus.mounted");
      case "mounting":
        return t("inspector.workspace.mountStatus.mounting");
      case "unmounted":
        return t("inspector.workspace.mountStatus.unmounted");
      case "error":
        return t("inspector.workspace.mountStatus.error");
    }
  }

  function getArtifactKindLabel(kind: ArtifactKind): string {
    switch (kind) {
      case "brief":
        return t("inspector.activity.artifactKind.brief");
      case "check":
        return t("inspector.activity.artifactKind.check");
      case "pr":
        return t("inspector.activity.artifactKind.pr");
      case "diff":
        return t("inspector.activity.artifactKind.diff");
      case "log":
        return t("inspector.activity.artifactKind.log");
      case "screenshot":
        return t("inspector.activity.artifactKind.screenshot");
      case "video":
        return t("inspector.activity.artifactKind.video");
      case "link":
        return t("inspector.activity.artifactKind.link");
    }
  }

  function getArtifactStatusLabel(status: ArtifactStatus): string {
    switch (status) {
      case "pass":
        return t("inspector.activity.artifactStatus.pass");
      case "fail":
        return t("inspector.activity.artifactStatus.fail");
      case "info":
        return t("inspector.activity.artifactStatus.info");
    }
  }

  function renderToolBadge(toolId: InspectorToolId): React.ReactNode {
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
      <div className={styles.tabBar} data-titlebar-drag="true">
        <button
          type="button"
          className={styles.mobileBackBtn}
          aria-label={t("inspector.drawer.backToChatAria")}
          onClick={onClose}
        >
          <ArrowLeft size={14} />
          <span>{t("inspector.drawer.chat")}</span>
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
              {t("inspector.drawer.sideTools")}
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
                          ? t("inspector.drawer.previewTabTitle", { title: fullTitle })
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
                        title={t("inspector.drawer.pinTab")}
                        aria-label={t("inspector.drawer.pinTab")}
                        onClick={() => pinInspectorTab(tab.id)}
                      >
                        <Pin size={10} />
                      </button>
                    )}
                    <button
                      type="button"
                      className={styles.tabCloseBtn}
                      title={t("inspector.drawer.closeTab", { label })}
                      aria-label={t("inspector.drawer.closeTab", { label })}
                      onClick={() => handleCloseTab(tab.id)}
                    >
                      <X size={11} />
                    </button>
                    {isActive && (
                      <m.span
                        layoutId={tabIndicatorId}
                        className={styles.tabActiveIndicator}
                        transition={VAEL_SPRING_SNAPPY}
                        aria-hidden="true"
                      />
                    )}
                  </div>
                );
              }

              const meta = TOOL_BY_ID.get(tab.tool as InspectorToolId);
              if (!meta) return null;
              const toolLabel = t(meta.labelKey);
              return (
                <div key={tab.id} className={styles.tabChip} data-active={isActive}>
                  <button
                    type="button"
                    className={styles.tabChipMain}
                    onClick={() => setActiveInspectorTab(tab.id)}
                  >
                    {meta.icon()}
                    <span>{toolLabel}</span>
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
                  </button>
                  <button
                    type="button"
                    className={styles.tabCloseBtn}
                    title={t("inspector.drawer.closeToolTab", { label: toolLabel })}
                    aria-label={t("inspector.drawer.closeToolTab", { label: toolLabel })}
                    onClick={() => handleCloseTab(tab.id)}
                  >
                    <X size={11} />
                  </button>
                  {isActive && (
                    <m.span
                      layoutId={tabIndicatorId}
                      className={styles.tabActiveIndicator}
                      transition={VAEL_SPRING_SNAPPY}
                      aria-hidden="true"
                    />
                  )}
                </div>
              );
            })
          )}

          {/* Add / Switch Side Tool Adaptive Overlay */}
          <AdaptiveOverlay.Root open={addMenuOpen} onOpenChange={setAddMenuOpen}>
            <AdaptiveOverlay.Trigger
              className={styles.addTabBtn}
              title={t("inspector.drawer.openToolTab")}
              aria-label={t("inspector.drawer.openToolTab")}
            >
              <Plus size={14} />
            </AdaptiveOverlay.Trigger>
            <AdaptiveOverlay.Content
              title={t("inspector.drawer.openTool")}
              side="bottom"
              align="start"
              sideOffset={6}
              className={prim.menuPopup}
              style={{ minWidth: 220 }}
            >
              {TOOL_CATALOG.map((tool) => {
                const alreadyOpen = inspectorTabs.some((t) => t.tool === tool.id);
                return (
                  <button
                    key={tool.id}
                    type="button"
                    className={prim.menuItem}
                    onClick={() => {
                      if (tool.id === "terminal" && (terminalDock === "bottom" || isCompact)) {
                        onToggleTerminalDock();
                      } else {
                        openInspectorTab(tool.id);
                      }
                      setAddMenuOpen(false);
                    }}
                  >
                    <span className={ui.row} style={{ gap: 8 }}>
                      {tool.icon()}
                      <span>{t(tool.labelKey)}</span>
                    </span>
                    <span className={ui.row} style={{ gap: 6 }}>
                      {renderToolBadge(tool.id)}
                      {alreadyOpen && <Check size={12} color="var(--accent-interactive)" />}
                    </span>
                  </button>
                );
              })}
            </AdaptiveOverlay.Content>
          </AdaptiveOverlay.Root>
        </div>

        <div className={styles.tabBarRight}>
          <button
            type="button"
            className={`${ui.btn} ${ui.btnGhost}`}
            style={{ padding: "5px 6px" }}
            title={t("inspector.drawer.closeSidePanel")}
            aria-label={t("inspector.drawer.closeSidePanel")}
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
            <strong style={{ fontSize: 13.5, letterSpacing: "-0.01em" }}>
              {t("inspector.launcher.title")}
            </strong>
            <span style={{ fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.5 }}>
              {rich("inspector.launcher.subtitle", undefined, {
                strong: (children) => <strong>{children}</strong>,
              })}
            </span>
          </div>

          <div className={styles.toolLauncherList}>
            {TOOL_CATALOG.map((tool) => {
              return (
                <button
                  key={tool.id}
                  type="button"
                  className={styles.toolCard}
                  onClick={() => {
                    if (tool.id === "terminal" && (terminalDock === "bottom" || isCompact)) {
                      onToggleTerminalDock();
                    } else {
                      openInspectorTab(tool.id);
                    }
                  }}
                >
                  <div className={styles.toolCardLeft}>
                    <span className={styles.toolCardIcon}>{tool.icon()}</span>
                    <div className={styles.toolCardText}>
                      <span className={styles.toolCardTitle}>{t(tool.labelKey)}</span>
                      <span className={styles.toolCardDesc}>{t(tool.descriptionKey)}</span>
                    </div>
                  </div>
                  {renderToolBadge(tool.id)}
                </button>
              );
            })}
          </div>
        </div>
      ) : activeTab.tool === "preview" && activeTab.preview ? (
        <FilePreviewPane
          task={task}
          payload={activeTab.preview}
          taskDiffs={taskDiffs}
          onOpenFile={(ref) =>
            openFileInPreview(ref, {
              nodeId: activeTab.preview?.kind === "file" ? activeTab.preview.nodeId : undefined,
            })
          }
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
            reviews={task.reviews ?? []}
            runs={task.runs}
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
              <strong>
                {t("inspector.workspace.mountedWorktrees", { count: task.mounts.length })}
              </strong>
              {!isClosed && (
                <button type="button" className={ui.btn} onClick={onOpenMountDialog}>
                  <Plus size={13} /> {t("inspector.workspace.mount")}
                </button>
              )}
            </div>

            {unmountError && (
              <span style={{ fontSize: 12, color: "var(--status-failed)" }}>{unmountError}</span>
            )}

            {task.mounts.length === 0 ? (
              <span style={{ color: "var(--text-muted)", fontSize: 12.5 }}>
                {rich(
                  "inspector.workspace.emptyMounts",
                  { tool: mcpToolName("mount_repo") },
                  { code: (children) => <code className="mono">{children}</code> },
                )}
              </span>
            ) : (
              distinctMountNodeIds.map((groupNodeId) => {
                const groupNode = nodes.find((n) => n.id === groupNodeId) ?? null;
                const groupBeacon = getMachineBeaconState(groupNode);
                const groupMounts = task.mounts.filter((m) => m.nodeId === groupNodeId);
                return (
                  <div
                    key={groupNodeId}
                    style={{ display: "flex", flexDirection: "column", gap: 8 }}
                  >
                    {hasMultipleMountNodes && (
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          paddingTop: 6,
                          borderTop: "1px solid var(--border-hairline)",
                          fontSize: 11.5,
                          fontWeight: 540,
                          color: "var(--text-secondary)",
                        }}
                      >
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                          <span
                            style={{
                              width: 6,
                              height: 6,
                              borderRadius: "50%",
                              display: "inline-block",
                              background:
                                groupBeacon === "online"
                                  ? "var(--status-review)"
                                  : groupBeacon === "draining"
                                    ? "var(--brand-gold)"
                                    : groupBeacon === "error"
                                      ? "var(--status-failed)"
                                      : "transparent",
                              border:
                                groupBeacon === "offline"
                                  ? "1.5px solid var(--text-muted)"
                                  : "none",
                            }}
                          />
                          <span>{groupNode?.name ?? groupNodeId}</span>
                        </span>
                        <span
                          className="mono"
                          style={{ fontSize: 10.5, color: "var(--text-muted)" }}
                        >
                          {groupMounts.length}
                        </span>
                      </div>
                    )}
                    {groupMounts.map((m) => {
                      const mountNode = nodes.find((n) => n.id === m.nodeId) ?? null;
                      const beaconState = getMachineBeaconState(mountNode);
                      return (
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
                                {getMountStatusLabel(m.status)}
                              </span>
                              <span
                                className={ui.monoChip}
                                style={{ fontSize: 10.5, padding: "1px 6px" }}
                              >
                                {m.mountMode === "direct"
                                  ? t("inspector.workspace.mountMode.local")
                                  : t("inspector.workspace.mountMode.worktree")}
                              </span>
                              <strong className="mono">{m.mountSlug}</strong>
                            </div>
                            <span className={ui.monoChip}>
                              <GitBranch
                                size={10}
                                style={{ marginRight: 3, verticalAlign: "middle" }}
                              />
                              {m.branchName}
                            </span>
                          </div>
                          <div
                            style={{
                              display: "flex",
                              alignItems: "center",
                              gap: 8,
                              flexWrap: "wrap",
                              fontSize: 11.5,
                              color: "var(--text-secondary)",
                            }}
                          >
                            {!hasMultipleMountNodes && (
                              <span
                                style={{ display: "inline-flex", alignItems: "center", gap: 5 }}
                              >
                                <span
                                  style={{
                                    width: 6,
                                    height: 6,
                                    borderRadius: "50%",
                                    display: "inline-block",
                                    background:
                                      beaconState === "online"
                                        ? "var(--status-review)"
                                        : beaconState === "draining"
                                          ? "var(--brand-gold)"
                                          : beaconState === "error"
                                            ? "var(--status-failed)"
                                            : "transparent",
                                    border:
                                      beaconState === "offline"
                                        ? "1.5px solid var(--text-muted)"
                                        : "none",
                                  }}
                                />
                                <span>{mountNode?.name ?? m.nodeId}</span>
                              </span>
                            )}
                            <span
                              className="mono"
                              style={{
                                fontSize: 11,
                                color: "var(--text-muted)",
                                wordBreak: "break-all",
                              }}
                            >
                              {m.worktreePath}
                            </span>
                          </div>
                          {(m.discoveredInstructions.length > 0 ||
                            m.discoveredSkills.length > 0) && (
                            <div
                              style={{
                                display: "flex",
                                flexDirection: "column",
                                gap: 4,
                                marginTop: 2,
                              }}
                            >
                              {m.discoveredInstructions.length > 0 && (
                                <div className={ui.row} style={{ gap: 4 }}>
                                  <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                                    {t("inspector.workspace.instructions")}
                                  </span>
                                  {m.discoveredInstructions.map((inst) => (
                                    <button
                                      key={inst}
                                      type="button"
                                      className={ui.monoChip}
                                      style={{ cursor: "pointer" }}
                                      title={t("inspector.workspace.openPath", { path: inst })}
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
                                    {t("inspector.workspace.projectedSkills")}
                                  </span>
                                  {m.discoveredSkills.map((sk) => (
                                    <button
                                      key={sk.namespacedName}
                                      type="button"
                                      className={ui.monoChip}
                                      style={{ cursor: "pointer" }}
                                      title={
                                        sk.description ||
                                        t("inspector.workspace.openPath", {
                                          path: sk.skillFilePath,
                                        })
                                      }
                                      onClick={() => openFileInPreview({ path: sk.skillFilePath })}
                                    >
                                      {sk.namespacedName}
                                    </button>
                                  ))}
                                </div>
                              )}
                            </div>
                          )}
                          {m.status === "mounted" && !isClosed && (
                            <div className={ui.row}>
                              <button
                                type="button"
                                className={ui.btn}
                                title={t("inspector.workspace.openShellTitle", {
                                  path: `repos/${m.mountSlug}`,
                                })}
                                onClick={() =>
                                  onOpenTerminalInScope(
                                    `repos/${m.mountSlug}`,
                                    m.mountSlug,
                                    m.nodeId,
                                  )
                                }
                              >
                                <Terminal size={12} /> {t("inspector.workspace.shell")}
                              </button>
                              {!isClosed && (
                                <button
                                  type="button"
                                  className={`${ui.btn} ${ui.btnGhost}`}
                                  style={{ color: "var(--status-failed)", fontSize: 12 }}
                                  disabled={unmountingMountId === m.id}
                                  onClick={() => void handleUnmount(m.mountSlug, m.id)}
                                >
                                  <Trash2 size={12} />
                                  {unmountingMountId === m.id
                                    ? t("inspector.workspace.unmounting")
                                    : t("inspector.workspace.unmount")}
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                );
              })
            )}
          </div>

          <div className={ui.card} style={{ gap: 8, flexShrink: 0 }}>
            <strong>{t("inspector.workspace.portLeasesTitle")}</strong>
            <div className={ui.row}>
              <span className={ui.monoChip}>{task.id}</span>
              {task.portLeases.map((l) => {
                const leaseNodeName = nodes.find((n) => n.id === l.nodeId)?.name ?? l.nodeId;
                return (
                  <span key={`${l.nodeId}:${l.slotId}`} className={ui.monoChip}>
                    {t("inspector.workspace.portLeaseRange", {
                      node: leaseNodeName,
                      start: l.portBase,
                      end: l.portEnd,
                    })}
                  </span>
                );
              })}
            </div>
          </div>
        </div>
      ) : activeTab.tool === "terminal" ? (
        <TaskTerminalWorkbench task={task} dock="right" onToggleDock={onToggleTerminalDock} />
      ) : (
        <div className={styles.scroll}>
          <div className={ui.card} style={{ gap: 8, flexShrink: 0 }}>
            <strong>{t("inspector.activity.artifacts", { count: task.artifacts.length })}</strong>
            {task.artifacts.length === 0 ? (
              <span style={{ color: "var(--text-muted)", fontSize: 12 }}>
                {t("inspector.activity.noArtifacts")}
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
                      {a.status
                        ? `${getArtifactKindLabel(a.kind)} · ${getArtifactStatusLabel(a.status)}`
                        : getArtifactKindLabel(a.kind)}
                    </span>
                    {a.freshness === "stale" && (
                      <span
                        className={ui.badge}
                        data-tone="decision"
                        title={
                          a.staleRepos.length > 0
                            ? t("inspector.activity.staleReposTooltip", {
                                repos: format.list(a.staleRepos),
                              })
                            : t("inspector.activity.staleTooltip")
                        }
                      >
                        {t("inspector.activity.staleBadge")}
                      </span>
                    )}
                    <span style={{ fontSize: 12.5 }}>{a.title}</span>
                  </div>
                  {a.pathOrUrl &&
                    (/^https?:\/\//i.test(a.pathOrUrl) ? (
                      <a
                        href={a.pathOrUrl}
                        target="_blank"
                        rel="noreferrer"
                        className={ui.monoChip}
                        style={{ textDecoration: "none", color: "var(--accent-interactive)" }}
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
            <strong>{t("inspector.activity.eventLog", { count: taskEvents.length })}</strong>
            {taskEvents.length === 0 ? (
              <span style={{ color: "var(--text-muted)", fontSize: 12 }}>
                {t("inspector.activity.noEvents")}
              </span>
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
                    {format.dateTime(ev.createdAt, "timeSeconds")}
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
