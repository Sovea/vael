import {
  Background,
  BackgroundVariant,
  type Edge,
  EdgeLabelRenderer,
  type EdgeProps,
  getBezierPath,
  Handle,
  type Node,
  type NodeProps,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { useT } from "@vael/i18n/react";
import type { RepoEdgeRecord, RepoWithLocations, TaskDetail, TaskRepoRecord } from "@vael/shared";
import {
  Check,
  Columns2,
  FolderGit2,
  GitBranch,
  Maximize2,
  Play,
  Plus,
  Rows2,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { vaelApi } from "../api/client.js";
import {
  computeNeighborHighlight,
  computeTopologyLayout,
  type TopologyDirection,
} from "../lib/topology-layout.js";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/topology-canvas.module.css";
import ui from "../styles/ui.module.css";

interface RepoNodeData extends Record<string, unknown> {
  repo: RepoWithLocations;
  kind: "global" | "mounted" | "ghost";
  direction: TopologyDirection;
  selected: boolean;
  dimmed: boolean;
  mount?: TaskRepoRecord;
  activeWorkerAlias?: string | null;
  ghostRelationLabel?: string | null;
  mounting?: boolean;
  edgeCount: number;
  onQuickMount?: (slug: string) => void;
}

interface CoChangeEdgeData extends Record<string, unknown> {
  edgeRecord: RepoEdgeRecord;
  label: string;
  highlighted: boolean;
  dimmed: boolean;
  onSelectEdge: (edgeId: string) => void;
}

type VaelFlowNode = Node<RepoNodeData, "repoNode">;
type VaelFlowEdge = Edge<CoChangeEdgeData, "coChangeEdge">;

function RepoTopologyNode({ data }: NodeProps<VaelFlowNode>) {
  const { t } = useT();
  const targetPos = data.direction === "LR" ? Position.Left : Position.Top;
  const sourcePos = data.direction === "LR" ? Position.Right : Position.Bottom;

  return (
    <div
      className={styles.repoNode}
      data-kind={data.kind}
      data-selected={data.selected ? "true" : "false"}
      data-dimmed={data.dimmed ? "true" : "false"}
    >
      <Handle type="target" position={targetPos} className={styles.nodeHandle} />

      <div className={styles.nodeHeader}>
        <span className={styles.nodeTitleGroup}>
          <span className={styles.nodeDot} data-state={data.kind} aria-hidden="true" />
          <span className={styles.nodeSlug}>{data.repo.slug}</span>
        </span>

        {data.kind === "ghost" && data.onQuickMount && (
          <button
            type="button"
            className={`${styles.nodeMountBtn} nodrag nopan`}
            disabled={data.mounting}
            onClick={(e) => {
              e.stopPropagation();
              data.onQuickMount?.(data.repo.slug);
            }}
          >
            <Plus size={10} />
            {data.mounting ? t("inspector.topology.mounting") : t("inspector.workspace.mount")}
          </button>
        )}

        {data.kind === "mounted" && data.activeWorkerAlias && (
          <span className={styles.nodeWorkerPill}>{data.activeWorkerAlias}</span>
        )}
      </div>

      {data.kind === "mounted" && data.mount ? (
        <div className={styles.nodeSummary}>
          <GitBranch size={10} style={{ marginRight: 4, verticalAlign: "middle" }} />
          <span className="mono">{data.mount.branchName}</span>
        </div>
      ) : data.kind === "ghost" && data.ghostRelationLabel ? (
        <div className={styles.nodeSummary}>{data.ghostRelationLabel}</div>
      ) : data.repo.summary ? (
        <div className={styles.nodeSummary}>{data.repo.summary}</div>
      ) : null}

      <div className={styles.nodeFooter}>
        <span className={styles.nodeStackTags}>
          {data.repo.stack.slice(0, 2).map((tag) => (
            <span key={tag} className={styles.nodeTag}>
              {tag}
            </span>
          ))}
        </span>
        {data.edgeCount > 0 && (
          <span className="mono" style={{ fontSize: 10 }}>
            {t("inspector.topology.linkCount", { count: data.edgeCount })}
          </span>
        )}
      </div>

      <Handle type="source" position={sourcePos} className={styles.nodeHandle} />
    </div>
  );
}

function CoChangeTopologyEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  style,
  data,
}: EdgeProps<VaelFlowEdge>) {
  const { t } = useT();
  const [edgePath, labelX, labelY] = getBezierPath({
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
    curvature: 0.24,
  });

  const weight = data?.edgeRecord.weight ?? 1;
  const strokeWidth = data?.highlighted ? 2.2 : Math.min(2.4, 1.2 + weight * 0.25);

  return (
    <>
      <path
        id={id}
        className="react-flow__edge-path"
        d={edgePath}
        style={{
          ...style,
          fill: "none",
          stroke: data?.highlighted ? "var(--accent-interactive)" : "var(--border-strong)",
          strokeWidth,
          strokeDasharray: "5 4",
          strokeOpacity: data?.dimmed ? 0.16 : data?.highlighted ? 0.96 : 0.72,
        }}
      />
      {data && (
        <EdgeLabelRenderer>
          <button
            type="button"
            className={`${styles.edgeLabelBtn} nodrag nopan`}
            data-highlighted={data.highlighted ? "true" : "false"}
            data-dimmed={data.dimmed ? "true" : "false"}
            style={{
              transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
            }}
            title={t("inspector.topology.changedTogetherTooltip", { count: weight })}
            onClick={(e) => {
              e.stopPropagation();
              data.onSelectEdge(data.edgeRecord.id);
            }}
          >
            <span>{data.label}</span>
          </button>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

const NODE_TYPES = { repoNode: RepoTopologyNode };
const EDGE_TYPES = { coChangeEdge: CoChangeTopologyEdge };

const NODE_WIDTH = 226;
const NODE_HEIGHT = 86;

function TopologyCanvasInner({
  mode,
  task,
  embedded = false,
  onStartTaskWithRepo,
  onSwitchToDiff,
}: {
  mode: "global" | "task";
  task?: TaskDetail;
  embedded?: boolean;
  onStartTaskWithRepo?: (repoSlug: string) => void;
  onSwitchToDiff?: () => void;
}) {
  const { t } = useT();
  const repos = useVaelStore((s) => s.repos);
  const repoEdges = useVaelStore((s) => s.repoEdges);
  const tasks = useVaelStore((s) => s.tasks);
  const refreshTasks = useVaelStore((s) => s.refreshTasks);
  const selectTask = useVaelStore((s) => s.selectTask);

  const { fitView } = useReactFlow();

  const [direction, setDirection] = useState<TopologyDirection>(mode === "task" ? "TB" : "LR");
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [mountingSlug, setMountingSlug] = useState<string | null>(null);
  const [statusFeedback, setStatusFeedback] = useState<string | null>(null);

  const isTaskClosed = task ? task.status === "completed" || task.status === "killed" : false;
  const activeMounts = useMemo(
    () => (task ? task.mounts.filter((m) => m.status === "mounted") : []),
    [task],
  );
  const mountByRepoId = useMemo(
    () => new Map(activeMounts.map((m) => [m.repoId, m])),
    [activeMounts],
  );

  const formatCoChange = useCallback(
    (weight: number) =>
      weight > 1
        ? t("inspector.topology.coChangedCount", { count: weight })
        : t("inspector.topology.coChanged"),
    [t],
  );

  // Determine visible repositories & edges for global vs task-scoped local subgraph
  const { visibleRepos, visibleEdges, ghostReasonByRepoId } = useMemo(() => {
    if (mode === "global") {
      return {
        visibleRepos: repos,
        visibleEdges: repoEdges,
        ghostReasonByRepoId: new Map<string, string>(),
      };
    }

    const mountedIds = new Set(activeMounts.map((m) => m.repoId));
    if (mountedIds.size === 0) {
      return {
        visibleRepos: [] as RepoWithLocations[],
        visibleEdges: [] as RepoEdgeRecord[],
        ghostReasonByRepoId: new Map<string, string>(),
      };
    }

    const includedIds = new Set<string>(mountedIds);
    const ghostReasons = new Map<string, string>();
    const localEdges: RepoEdgeRecord[] = [];

    for (const edge of repoEdges) {
      const srcMounted = mountedIds.has(edge.sourceRepoId);
      const tgtMounted = mountedIds.has(edge.targetRepoId);
      if (srcMounted || tgtMounted) {
        localEdges.push(edge);
        if (srcMounted && !tgtMounted) {
          includedIds.add(edge.targetRepoId);
          if (!ghostReasons.has(edge.targetRepoId)) {
            ghostReasons.set(
              edge.targetRepoId,
              t("inspector.topology.coChangedWith", {
                relation: formatCoChange(edge.weight),
                repo: edge.sourceSlug,
              }),
            );
          }
        } else if (tgtMounted && !srcMounted) {
          includedIds.add(edge.sourceRepoId);
          if (!ghostReasons.has(edge.sourceRepoId)) {
            ghostReasons.set(
              edge.sourceRepoId,
              t("inspector.topology.coChangedWith", {
                relation: formatCoChange(edge.weight),
                repo: edge.targetSlug,
              }),
            );
          }
        }
      }
    }

    return {
      visibleRepos: repos.filter((r) => includedIds.has(r.id)),
      visibleEdges: localEdges,
      ghostReasonByRepoId: ghostReasons,
    };
  }, [mode, repos, repoEdges, activeMounts, formatCoChange, t]);

  // Highlight the selected repository and its direct co-change neighbors

  const highlightSet = useMemo(() => {
    if (selectedNodeId) {
      const trace = computeNeighborHighlight(selectedNodeId, visibleEdges);
      return {
        active: true,
        nodes: trace.highlightedNodeIds,
        edges: trace.highlightedEdgeIds,
      };
    }
    if (selectedEdgeId) {
      const edge = visibleEdges.find((e) => e.id === selectedEdgeId);
      if (edge) {
        return {
          active: true,
          nodes: new Set([edge.sourceRepoId, edge.targetRepoId]),
          edges: new Set([edge.id]),
        };
      }
    }
    return { active: false, nodes: new Set<string>(), edges: new Set<string>() };
  }, [selectedNodeId, selectedEdgeId, visibleEdges]);

  const handleQuickMount = useCallback(
    async (slug: string) => {
      if (!task || isTaskClosed || mountingSlug) return;
      setMountingSlug(slug);
      try {
        await vaelApi.mountRepo(task.id, { repoRef: slug });
        await refreshTasks();
        setStatusFeedback(t("inspector.topology.mountedFeedback", { slug }));
        setTimeout(() => setStatusFeedback(null), 2400);
      } finally {
        setMountingSlug(null);
      }
    },
    [task, isTaskClosed, mountingSlug, refreshTasks, t],
  );

  const handleSelectEdge = useCallback((edgeId: string) => {
    setSelectedNodeId(null);
    setSelectedEdgeId(edgeId);
  }, []);

  // Build React Flow nodes & edges with deterministic Dagre layout
  const { flowNodes, flowEdges } = useMemo(() => {
    const edgeCountByRepo = new Map<string, number>();
    for (const edge of visibleEdges) {
      edgeCountByRepo.set(edge.sourceRepoId, (edgeCountByRepo.get(edge.sourceRepoId) ?? 0) + 1);
      edgeCountByRepo.set(edge.targetRepoId, (edgeCountByRepo.get(edge.targetRepoId) ?? 0) + 1);
    }

    const posMap = computeTopologyLayout(
      visibleRepos.map((r) => ({ id: r.id, width: NODE_WIDTH, height: NODE_HEIGHT })),
      visibleEdges.map((e) => ({ source: e.sourceRepoId, target: e.targetRepoId })),
      direction,
    );

    const nodes: VaelFlowNode[] = visibleRepos.map((repo) => {
      const mount = mountByRepoId.get(repo.id);
      const kind: RepoNodeData["kind"] = mode === "global" ? "global" : mount ? "mounted" : "ghost";
      const activeWorker =
        mount && task
          ? task.runs.find(
              (r) =>
                (r.status === "running" || r.status === "starting") &&
                r.cwdScope === `repos/${mount.mountSlug}`,
            )
          : null;
      const isHighlighted = highlightSet.active && highlightSet.nodes.has(repo.id);
      const isDimmed = highlightSet.active && !isHighlighted;
      const pos = posMap.get(repo.id) ?? { x: 0, y: 0 };

      return {
        id: repo.id,
        type: "repoNode",
        position: pos,
        data: {
          repo,
          kind,
          direction,
          selected: selectedNodeId === repo.id,
          dimmed: isDimmed,
          mount,
          activeWorkerAlias: activeWorker?.alias ?? null,
          ghostRelationLabel: ghostReasonByRepoId.get(repo.id) ?? null,
          mounting: mountingSlug === repo.slug,
          edgeCount: edgeCountByRepo.get(repo.id) ?? 0,
          onQuickMount:
            mode === "task" && !isTaskClosed ? (s) => void handleQuickMount(s) : undefined,
        },
      };
    });

    const edges: VaelFlowEdge[] = visibleEdges.map((edge) => {
      const isHighlighted =
        selectedEdgeId === edge.id || (highlightSet.active && highlightSet.edges.has(edge.id));
      const isDimmed = highlightSet.active && !isHighlighted;
      return {
        id: edge.id,
        source: edge.sourceRepoId,
        target: edge.targetRepoId,
        type: "coChangeEdge",
        data: {
          edgeRecord: edge,
          label: formatCoChange(edge.weight),
          highlighted: isHighlighted,
          dimmed: isDimmed,
          onSelectEdge: handleSelectEdge,
        },
      };
    });

    return { flowNodes: nodes, flowEdges: edges };
  }, [
    visibleRepos,
    visibleEdges,
    direction,
    mountByRepoId,
    mode,
    task,
    highlightSet,
    selectedNodeId,
    selectedEdgeId,
    ghostReasonByRepoId,
    mountingSlug,
    isTaskClosed,
    handleQuickMount,
    handleSelectEdge,
    formatCoChange,
  ]);

  // Refit view cleanly whenever direction or visible node count changes
  // biome-ignore lint/correctness/useExhaustiveDependencies: fitView reacts to graph structure changes
  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      void fitView({ padding: 0.24, duration: 220, maxZoom: 1.15 });
    });
    return () => cancelAnimationFrame(raf);
  }, [direction, visibleRepos.length, visibleEdges.length, fitView]);

  async function handleUnmountSelected(mountSlug: string) {
    if (!task || isTaskClosed) return;
    setBusy(true);
    try {
      await vaelApi.unmountRepo(task.id, mountSlug, false);
      await refreshTasks();
      setSelectedNodeId(null);
    } finally {
      setBusy(false);
    }
  }

  const selectedRepo = selectedNodeId ? (repos.find((r) => r.id === selectedNodeId) ?? null) : null;
  const selectedEdge = selectedEdgeId
    ? (repoEdges.find((e) => e.id === selectedEdgeId) ?? null)
    : null;

  const relatedTasksForSelectedRepo = useMemo(() => {
    if (!selectedRepo) return [];
    return tasks.filter((t) => t.mounts.some((m) => m.repoId === selectedRepo.id)).slice(0, 4);
  }, [selectedRepo, tasks]);

  // Empty states
  if (mode === "global" && repos.length === 0) {
    return (
      <div className={styles.canvasShell} data-embedded={embedded ? "true" : "false"}>
        <div className={styles.emptyCanvas}>
          <FolderGit2 size={22} color="var(--text-muted)" />
          <div style={{ fontSize: 13.5, fontWeight: 560, color: "var(--text-primary)" }}>
            {t("inspector.topology.emptyPoolTitle")}
          </div>
          <span style={{ fontSize: 12.5, maxWidth: "42ch" }}>
            {t("inspector.topology.emptyPoolBody")}
          </span>
        </div>
      </div>
    );
  }

  if (mode === "task" && activeMounts.length === 0) {
    return (
      <div className={styles.canvasShell} data-embedded={embedded ? "true" : "false"}>
        <div className={styles.emptyCanvas}>
          <FolderGit2 size={22} color="var(--text-muted)" />
          <div style={{ fontSize: 13.5, fontWeight: 560, color: "var(--text-primary)" }}>
            {t("inspector.topology.emptyTaskTitle")}
          </div>
          <span style={{ fontSize: 12.5, maxWidth: "36ch" }}>
            {t("inspector.topology.emptyTaskBody")}
          </span>
          {!isTaskClosed && repos.length > 0 && (
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: 6,
                justifyContent: "center",
                maxWidth: 340,
                marginTop: 4,
              }}
            >
              {repos.slice(0, 6).map((r) => (
                <button
                  key={r.id}
                  type="button"
                  className={styles.lensPill}
                  disabled={Boolean(mountingSlug)}
                  onClick={() => void handleQuickMount(r.slug)}
                >
                  <Plus size={11} color="var(--accent-interactive)" />
                  <span className="mono">
                    {mountingSlug === r.slug ? t("inspector.topology.mounting") : r.slug}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }

  const ghostCount = visibleRepos.filter((r) => mode === "task" && !mountByRepoId.has(r.id)).length;

  return (
    <div className={styles.canvasShell} data-embedded={embedded ? "true" : "false"}>
      <div className={styles.flowHost}>
        <ReactFlow
          nodes={flowNodes}
          edges={flowEdges}
          nodeTypes={NODE_TYPES}
          edgeTypes={EDGE_TYPES}
          nodesConnectable={false}
          onNodeClick={(_ev, node) => {
            setSelectedEdgeId(null);
            setSelectedNodeId((prev) => (prev === node.id ? null : node.id));
          }}
          onPaneClick={() => {
            setSelectedNodeId(null);
            setSelectedEdgeId(null);
          }}
          fitView
          minZoom={0.35}
          maxZoom={1.6}
          proOptions={{ hideAttribution: true }}
        >
          <Background
            variant={BackgroundVariant.Dots}
            gap={20}
            size={1}
            color="var(--border-subtle)"
          />

          {/* Top-Left: Repo count (global) or Mounted Summary (task) */}
          <Panel position="top-left">
            <div className={styles.topLeftPanel}>
              {mode === "global" ? (
                <span className={styles.summaryBadge}>
                  <span>{t("common.units.repos", { count: repos.length })}</span>
                </span>
              ) : (
                <span className={styles.summaryBadge}>
                  <span className={styles.nodeDot} data-state="mounted" />
                  <span>
                    {t("inspector.topology.mountedCount", { count: activeMounts.length })}
                  </span>
                  {ghostCount > 0 && (
                    <>
                      <span style={{ opacity: 0.4 }}>·</span>
                      <span>{t("inspector.topology.relatedCount", { count: ghostCount })}</span>
                    </>
                  )}
                </span>
              )}

              {statusFeedback && (
                <span
                  className={styles.summaryBadge}
                  style={{ color: "var(--accent-interactive)" }}
                >
                  <Check size={11} /> {statusFeedback}
                </span>
              )}
            </div>
          </Panel>

          {/* Top-Right: Layout & Fit Controls */}
          <Panel position="top-right">
            <div className={styles.toolCluster}>
              <button
                type="button"
                className={styles.toolBtn}
                title={
                  direction === "LR"
                    ? t("inspector.topology.switchVertical")
                    : t("inspector.topology.switchHorizontal")
                }
                aria-label={
                  direction === "LR"
                    ? t("inspector.topology.switchVertical")
                    : t("inspector.topology.switchHorizontal")
                }
                onClick={() => setDirection((d) => (d === "LR" ? "TB" : "LR"))}
              >
                {direction === "LR" ? <Rows2 size={12} /> : <Columns2 size={12} />}
                <span>
                  {direction === "LR"
                    ? t("inspector.topology.layoutLR")
                    : t("inspector.topology.layoutTB")}
                </span>
              </button>
              <button
                type="button"
                className={styles.toolBtn}
                title={t("inspector.topology.fitTitle")}
                aria-label={t("inspector.topology.fitTitle")}
                onClick={() => void fitView({ padding: 0.24, duration: 220, maxZoom: 1.15 })}
              >
                <Maximize2 size={12} />
                <span>{t("inspector.topology.fit")}</span>
              </button>
            </div>
          </Panel>
        </ReactFlow>
      </div>

      {/* Subtle onboarding hint when global graph has no edges yet */}
      {mode === "global" && visibleEdges.length === 0 && !selectedRepo && !selectedEdge && (
        <div className={styles.hintBanner}>{t("inspector.topology.noEdgesHint")}</div>
      )}

      {/* Selected Node Inspector Card */}
      {selectedRepo && (
        <div className={styles.inspectorBar}>
          <div className={styles.inspectorHeader}>
            <div className={ui.row} style={{ gap: 8 }}>
              <span
                className={styles.nodeDot}
                data-state={
                  mode === "global"
                    ? "global"
                    : mountByRepoId.has(selectedRepo.id)
                      ? "mounted"
                      : "ghost"
                }
              />
              <strong className="mono" style={{ fontSize: 13 }}>
                {selectedRepo.slug}
              </strong>
              <span className={ui.monoChip}>{selectedRepo.defaultBranch}</span>
            </div>
            <div className={ui.row} style={{ gap: 6 }}>
              {mode === "global" && onStartTaskWithRepo && (
                <button
                  type="button"
                  className={`${ui.btn} ${ui.btnPrimary}`}
                  style={{ padding: "4px 9px", fontSize: 11.5 }}
                  onClick={() => onStartTaskWithRepo(selectedRepo.slug)}
                >
                  <Play size={11} /> {t("inspector.topology.startTask")}
                </button>
              )}
              {mode === "task" && !isTaskClosed && !mountByRepoId.has(selectedRepo.id) && (
                <button
                  type="button"
                  className={`${ui.btn} ${ui.btnPrimary}`}
                  style={{ padding: "4px 9px", fontSize: 11.5 }}
                  disabled={Boolean(mountingSlug)}
                  onClick={() => void handleQuickMount(selectedRepo.slug)}
                >
                  <Plus size={11} /> {t("inspector.topology.mountWorktree")}
                </button>
              )}
              {mode === "task" && mountByRepoId.has(selectedRepo.id) && onSwitchToDiff && (
                <button
                  type="button"
                  className={ui.btn}
                  style={{ padding: "4px 9px", fontSize: 11.5 }}
                  onClick={onSwitchToDiff}
                >
                  {t("inspector.tab.diff")}
                </button>
              )}
              {mode === "task" && !isTaskClosed && mountByRepoId.has(selectedRepo.id) && (
                <button
                  type="button"
                  className={`${ui.btn} ${ui.btnGhost}`}
                  style={{ padding: "4px 8px", fontSize: 11.5, color: "var(--status-failed)" }}
                  disabled={busy}
                  onClick={() => {
                    const m = mountByRepoId.get(selectedRepo.id);
                    if (m) void handleUnmountSelected(m.mountSlug);
                  }}
                >
                  <Trash2 size={11} /> {t("inspector.workspace.unmount")}
                </button>
              )}
              <button
                type="button"
                className={styles.inspectorCloseBtn}
                aria-label={t("inspector.diff.closeInspector")}
                onClick={() => setSelectedNodeId(null)}
              >
                <X size={13} />
              </button>
            </div>
          </div>

          {selectedRepo.summary && (
            <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
              {selectedRepo.summary}
            </div>
          )}

          {mode === "global" && relatedTasksForSelectedRepo.length > 0 && (
            <div className={ui.row} style={{ gap: 6, flexWrap: "wrap" }}>
              <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                {t("inspector.topology.recentTasks")}
              </span>
              {relatedTasksForSelectedRepo.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  className={styles.lensPill}
                  style={{ height: 22, fontSize: 11 }}
                  onClick={() => selectTask(t.id)}
                >
                  {t.title}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Selected Edge Inspector Card */}
      {selectedEdge && (
        <div className={styles.inspectorBar}>
          <div className={styles.inspectorHeader}>
            <div className={ui.row} style={{ gap: 7, fontSize: 12.5 }}>
              <strong className="mono">{selectedEdge.sourceSlug}</strong>
              <span className={ui.monoChip} style={{ color: "var(--accent-interactive)" }}>
                {formatCoChange(selectedEdge.weight)}
              </span>
              <strong className="mono">{selectedEdge.targetSlug}</strong>
            </div>
            <div className={ui.row} style={{ gap: 6 }}>
              {selectedEdge.lastSeenTaskId && (
                <button
                  type="button"
                  className={`${ui.btn} ${ui.btnGhost}`}
                  style={{ padding: "3px 7px", fontSize: 11 }}
                  onClick={() => selectTask(selectedEdge.lastSeenTaskId ?? null)}
                >
                  {t("inspector.topology.lastTask")}
                </button>
              )}
              <button
                type="button"
                className={styles.inspectorCloseBtn}
                aria-label={t("inspector.topology.closeEdgeInspector")}
                onClick={() => setSelectedEdgeId(null)}
              >
                <X size={13} />
              </button>
            </div>
          </div>
          <div style={{ fontSize: 12, color: "var(--text-secondary)" }}>
            {t("inspector.topology.changedTogetherSentence", { count: selectedEdge.weight })}
          </div>
        </div>
      )}
    </div>
  );
}

export function RepoTopologyCanvas(props: {
  mode: "global" | "task";
  task?: TaskDetail;
  embedded?: boolean;
  onStartTaskWithRepo?: (repoSlug: string) => void;
  onSwitchToDiff?: () => void;
}) {
  return (
    <ReactFlowProvider>
      <TopologyCanvasInner {...props} />
    </ReactFlowProvider>
  );
}
