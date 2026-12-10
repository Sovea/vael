import {
  Background,
  BackgroundVariant,
  type Connection,
  type Edge,
  EdgeLabelRenderer,
  type EdgeProps,
  getBezierPath,
  Handle,
  MarkerType,
  type Node,
  type NodeProps,
  Panel,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import type {
  RepoEdgeRecord,
  RepoRelationKind,
  RepoWithLocations,
  TaskDetail,
  TaskRepoRecord,
} from "@vael/shared";
import {
  ArrowRight,
  BookmarkPlus,
  Check,
  Columns2,
  FolderGit2,
  GitBranch,
  Layers,
  Link2,
  Maximize2,
  Play,
  Plus,
  Rows2,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { vaelApi } from "../api/client.js";
import { formatRelationLabel } from "../lib/repo-topology.js";
import {
  computeImpactTrace,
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

interface ContractEdgeData extends Record<string, unknown> {
  edgeRecord: RepoEdgeRecord;
  label: string;
  highlighted: boolean;
  dimmed: boolean;
  hasNote: boolean;
  onSelectEdge: (edgeId: string) => void;
}

type VaelFlowNode = Node<RepoNodeData, "repoNode">;
type VaelFlowEdge = Edge<ContractEdgeData, "contractEdge">;

function RepoTopologyNode({ data }: NodeProps<VaelFlowNode>) {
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
            {data.mounting ? "Mounting..." : "Mount"}
          </button>
        )}

        {data.kind === "mounted" && data.activeWorkerAlias && (
          <span className={styles.nodeWorkerPill}>{data.activeWorkerAlias}</span>
        )}
      </div>

      {data.kind === "mounted" && data.mount ? (
        <div className={styles.nodeSummary}>
          {data.mount.mountKind === "direct" ? (
            <span className="mono">direct (no Git)</span>
          ) : (
            <>
              <GitBranch size={10} style={{ marginRight: 4, verticalAlign: "middle" }} />
              <span className="mono">{data.mount.branchName}</span>
            </>
          )}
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
            {data.edgeCount} link{data.edgeCount > 1 ? "s" : ""}
          </span>
        )}
      </div>

      <Handle type="source" position={sourcePos} className={styles.nodeHandle} />
    </div>
  );
}

function ContractTopologyEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  style,
  markerEnd,
  data,
}: EdgeProps<VaelFlowEdge>) {
  const [edgePath, labelX, labelY] = getBezierPath({
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
    curvature: 0.24,
  });

  const isCoChange = data?.edgeRecord.relation === "co_changes_with";
  const weight = data?.edgeRecord.weight ?? 1;
  const strokeWidth = data?.highlighted
    ? 2.2
    : isCoChange
      ? Math.min(2.4, 1.2 + weight * 0.25)
      : 1.5;

  return (
    <>
      <path
        id={id}
        className="react-flow__edge-path"
        d={edgePath}
        markerEnd={isCoChange ? undefined : markerEnd}
        style={{
          ...style,
          fill: "none",
          stroke: data?.highlighted ? "var(--brand-gold)" : "var(--border-strong)",
          strokeWidth,
          strokeDasharray: isCoChange ? "5 4" : undefined,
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
            title={
              data.edgeRecord.note
                ? `${data.label} — ${data.edgeRecord.note}`
                : `${data.label} (${data.edgeRecord.origin})`
            }
            onClick={(e) => {
              e.stopPropagation();
              data.onSelectEdge(data.edgeRecord.id);
            }}
          >
            {data.hasNote && <span className={styles.edgeNoteDot} aria-hidden="true" />}
            <span>{data.label}</span>
          </button>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

const NODE_TYPES = { repoNode: RepoTopologyNode };
const EDGE_TYPES = { contractEdge: ContractTopologyEdge };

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
  const repos = useVaelStore((s) => s.repos);
  const repoEdges = useVaelStore((s) => s.repoEdges);
  const repoStacks = useVaelStore((s) => s.repoStacks);
  const tasks = useVaelStore((s) => s.tasks);
  const refreshRepos = useVaelStore((s) => s.refreshRepos);
  const refreshTasks = useVaelStore((s) => s.refreshTasks);
  const selectTask = useVaelStore((s) => s.selectTask);

  const { fitView } = useReactFlow();

  const [direction, setDirection] = useState<TopologyDirection>(mode === "task" ? "TB" : "LR");
  const [activeStackId, setActiveStackId] = useState<string | null>(null);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [pendingConnect, setPendingConnect] = useState<{
    sourceId: string;
    targetId: string;
  } | null>(null);
  const [connectRelation, setConnectRelation] = useState<RepoRelationKind>("consumes_api");
  const [connectNote, setConnectNote] = useState("");
  const [edgeNoteDraft, setEdgeNoteDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [mountingSlug, setMountingSlug] = useState<string | null>(null);
  const [saveStackOpen, setSaveStackOpen] = useState(false);
  const [stackNameDraft, setStackNameDraft] = useState("");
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
              `${formatRelationLabel(edge.relation, edge.weight)} ← ${edge.sourceSlug}`,
            );
          }
        } else if (tgtMounted && !srcMounted) {
          includedIds.add(edge.sourceRepoId);
          if (!ghostReasons.has(edge.sourceRepoId)) {
            ghostReasons.set(
              edge.sourceRepoId,
              `${formatRelationLabel(edge.relation, edge.weight)} → ${edge.targetSlug}`,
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
  }, [mode, repos, repoEdges, activeMounts]);

  // Compute Stack Lens or Node Impact Trace highlighting
  const activeStack = useMemo(
    () => repoStacks.find((s) => s.id === activeStackId) ?? null,
    [repoStacks, activeStackId],
  );

  const highlightSet = useMemo(() => {
    if (selectedNodeId) {
      const trace = computeImpactTrace(selectedNodeId, visibleEdges);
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
    if (activeStack) {
      const memberSet = new Set(activeStack.repoIds);
      const internalEdges = new Set(
        visibleEdges
          .filter((e) => memberSet.has(e.sourceRepoId) && memberSet.has(e.targetRepoId))
          .map((e) => e.id),
      );
      return { active: true, nodes: memberSet, edges: internalEdges };
    }
    return { active: false, nodes: new Set<string>(), edges: new Set<string>() };
  }, [selectedNodeId, selectedEdgeId, activeStack, visibleEdges]);

  const handleQuickMount = useCallback(
    async (slug: string) => {
      if (!task || isTaskClosed || mountingSlug) return;
      setMountingSlug(slug);
      try {
        await vaelApi.mountRepo(task.id, { repoRef: slug });
        await refreshTasks();
        setStatusFeedback(`Mounted ${slug}`);
        setTimeout(() => setStatusFeedback(null), 2400);
      } finally {
        setMountingSlug(null);
      }
    },
    [task, isTaskClosed, mountingSlug, refreshTasks],
  );

  const handleSelectEdge = useCallback(
    (edgeId: string) => {
      setPendingConnect(null);
      setSelectedNodeId(null);
      setSelectedEdgeId(edgeId);
      const target = repoEdges.find((e) => e.id === edgeId);
      setEdgeNoteDraft(target?.note ?? "");
    },
    [repoEdges],
  );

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
        type: "contractEdge",
        markerEnd:
          edge.relation === "co_changes_with"
            ? undefined
            : {
                type: MarkerType.ArrowClosed,
                width: 14,
                height: 14,
                color: isHighlighted ? "var(--brand-gold)" : "var(--border-strong)",
              },
        data: {
          edgeRecord: edge,
          label: formatRelationLabel(edge.relation, edge.weight),
          highlighted: isHighlighted,
          dimmed: isDimmed,
          hasNote: Boolean(edge.note.trim()),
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
  ]);

  // Refit view cleanly whenever direction or visible node count changes
  // biome-ignore lint/correctness/useExhaustiveDependencies: fitView reacts to graph structure changes
  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      void fitView({ padding: 0.24, duration: 220, maxZoom: 1.15 });
    });
    return () => cancelAnimationFrame(raf);
  }, [direction, visibleRepos.length, visibleEdges.length, fitView]);

  const handleConnect = useCallback((connection: Connection) => {
    if (!connection.source || !connection.target || connection.source === connection.target) {
      return;
    }
    setSelectedNodeId(null);
    setSelectedEdgeId(null);
    setPendingConnect({ sourceId: connection.source, targetId: connection.target });
    setConnectRelation("consumes_api");
    setConnectNote("");
  }, []);

  async function submitPendingConnection(e: React.FormEvent) {
    e.preventDefault();
    if (!pendingConnect) return;
    setBusy(true);
    try {
      const { edge } = await vaelApi.upsertRepoEdge({
        sourceRepoRef: pendingConnect.sourceId,
        targetRepoRef: pendingConnect.targetId,
        relation: connectRelation,
        note: connectNote.trim(),
      });
      await refreshRepos();
      setPendingConnect(null);
      setConnectNote("");
      setStatusFeedback(`Connected ${edge.sourceSlug} → ${edge.targetSlug}`);
      setTimeout(() => setStatusFeedback(null), 2600);
    } finally {
      setBusy(false);
    }
  }

  async function saveSelectedEdgeNote(e: React.FormEvent) {
    e.preventDefault();
    const edge = repoEdges.find((item) => item.id === selectedEdgeId);
    if (!edge) return;
    setBusy(true);
    try {
      await vaelApi.upsertRepoEdge({
        sourceRepoRef: edge.sourceRepoId,
        targetRepoRef: edge.targetRepoId,
        relation: edge.relation,
        note: edgeNoteDraft.trim(),
      });
      await refreshRepos();
      setStatusFeedback("Saved contract note");
      setTimeout(() => setStatusFeedback(null), 2200);
    } finally {
      setBusy(false);
    }
  }

  async function removeSelectedEdge() {
    if (!selectedEdgeId) return;
    setBusy(true);
    try {
      await vaelApi.deleteRepoEdge(selectedEdgeId);
      await refreshRepos();
      setSelectedEdgeId(null);
    } finally {
      setBusy(false);
    }
  }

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

  async function handleSaveStackFromCanvas(e: React.FormEvent) {
    e.preventDefault();
    if (!task || activeMounts.length < 2 || !stackNameDraft.trim()) return;
    setBusy(true);
    try {
      await vaelApi.upsertRepoStack({
        name: stackNameDraft.trim(),
        description: "",
        repoRefs: activeMounts.map((m) => m.repoId),
        sourceTaskId: task.id,
      });
      await refreshRepos();
      setSaveStackOpen(false);
      setStackNameDraft("");
      setStatusFeedback("Saved Repo Stack");
      setTimeout(() => setStatusFeedback(null), 2400);
    } finally {
      setBusy(false);
    }
  }

  const selectedRepo = selectedNodeId ? (repos.find((r) => r.id === selectedNodeId) ?? null) : null;
  const selectedEdge = selectedEdgeId
    ? (repoEdges.find((e) => e.id === selectedEdgeId) ?? null)
    : null;
  const pendingSrcRepo = pendingConnect
    ? (repos.find((r) => r.id === pendingConnect.sourceId) ?? null)
    : null;
  const pendingTgtRepo = pendingConnect
    ? (repos.find((r) => r.id === pendingConnect.targetId) ?? null)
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
            No repositories in your pool yet
          </div>
          <span style={{ fontSize: 12.5, maxWidth: "42ch" }}>
            Scan a local workspace folder or register remote repositories to visualize and connect
            your architecture topology.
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
            Auto-mount workspace
          </div>
          <span style={{ fontSize: 12.5, maxWidth: "36ch" }}>
            No repositories mounted yet. Mount one below to reveal connected neighbors and
            cross-repo contracts.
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
                  <Plus size={11} color="var(--brand-gold)" />
                  <span className="mono">{mountingSlug === r.slug ? "Mounting..." : r.slug}</span>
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
          onConnect={handleConnect}
          onNodeClick={(_ev, node) => {
            setPendingConnect(null);
            setSelectedEdgeId(null);
            setSelectedNodeId((prev) => (prev === node.id ? null : node.id));
          }}
          onPaneClick={() => {
            setSelectedNodeId(null);
            setSelectedEdgeId(null);
            setPendingConnect(null);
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

          {/* Top-Left: Stack Lens (global) or Mounted Summary (task) */}
          <Panel position="top-left">
            <div className={styles.topLeftPanel}>
              {mode === "global" ? (
                <>
                  <button
                    type="button"
                    className={styles.lensPill}
                    data-active={activeStackId === null ? "true" : "false"}
                    onClick={() => setActiveStackId(null)}
                  >
                    All ({repos.length})
                  </button>
                  {repoStacks.map((stk) => (
                    <button
                      key={stk.id}
                      type="button"
                      className={styles.lensPill}
                      data-active={activeStackId === stk.id ? "true" : "false"}
                      onClick={() => setActiveStackId((prev) => (prev === stk.id ? null : stk.id))}
                    >
                      <Layers size={11} color="var(--brand-gold)" />
                      <span>{stk.name}</span>
                    </button>
                  ))}
                </>
              ) : (
                <span className={styles.summaryBadge}>
                  <span className={styles.nodeDot} data-state="mounted" />
                  <span>{activeMounts.length} mounted</span>
                  {ghostCount > 0 && (
                    <>
                      <span style={{ opacity: 0.4 }}>·</span>
                      <span>{ghostCount} related</span>
                    </>
                  )}
                </span>
              )}

              {statusFeedback && (
                <span className={styles.summaryBadge} style={{ color: "var(--brand-gold)" }}>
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
                  direction === "LR" ? "Switch to vertical layout" : "Switch to horizontal layout"
                }
                onClick={() => setDirection((d) => (d === "LR" ? "TB" : "LR"))}
              >
                {direction === "LR" ? <Rows2 size={12} /> : <Columns2 size={12} />}
                <span>{direction}</span>
              </button>
              <button
                type="button"
                className={styles.toolBtn}
                title="Fit topology to view"
                onClick={() => void fitView({ padding: 0.24, duration: 220, maxZoom: 1.15 })}
              >
                <Maximize2 size={12} />
                <span>Fit</span>
              </button>
              {mode === "task" && activeMounts.length >= 2 && (
                <button
                  type="button"
                  className={styles.toolBtn}
                  title="Save mounted repos as a reusable stack"
                  onClick={() => {
                    setSaveStackOpen((open) => !open);
                    if (!stackNameDraft) {
                      setStackNameDraft(
                        activeMounts
                          .map((m) => m.mountSlug)
                          .slice(0, 3)
                          .join(" + "),
                      );
                    }
                  }}
                >
                  <BookmarkPlus size={12} />
                  <span>Stack</span>
                </button>
              )}
            </div>
          </Panel>
        </ReactFlow>
      </div>

      {/* Subtle onboarding hint when global graph has no edges yet */}
      {mode === "global" &&
        visibleEdges.length === 0 &&
        !selectedRepo &&
        !selectedEdge &&
        !pendingConnect && (
          <div className={styles.hintBanner}>
            Drag from a repo handle to connect a contract, or complete a multi-repo task to grow
            topology automatically.
          </div>
        )}

      {/* Save Stack Inline Card inside Task Topology */}
      {saveStackOpen && task && (
        <form className={styles.inspectorBar} onSubmit={(e) => void handleSaveStackFromCanvas(e)}>
          <div className={styles.inspectorHeader}>
            <span className={ui.row} style={{ gap: 6, fontSize: 12.5, fontWeight: 600 }}>
              <Layers size={13} color="var(--brand-gold)" /> Save mounted repos as Stack
            </span>
            <button
              type="button"
              className={styles.inspectorCloseBtn}
              aria-label="Close"
              onClick={() => setSaveStackOpen(false)}
            >
              <X size={13} />
            </button>
          </div>
          <div className={ui.row} style={{ gap: 8 }}>
            <input
              className={ui.input}
              style={{ flex: 1, padding: "6px 9px", fontSize: 12.5 }}
              placeholder="Stack name (e.g. Orders Fullstack)"
              value={stackNameDraft}
              onChange={(e) => setStackNameDraft(e.target.value)}
              required
            />
            <button
              type="submit"
              className={`${ui.btn} ${ui.btnPrimary}`}
              disabled={busy || !stackNameDraft.trim()}
            >
              Save
            </button>
          </div>
        </form>
      )}

      {/* Drag-to-Connect Relation Creator Card */}
      {pendingConnect && pendingSrcRepo && pendingTgtRepo && (
        <form className={styles.inspectorBar} onSubmit={(e) => void submitPendingConnection(e)}>
          <div className={styles.inspectorHeader}>
            <span className={ui.row} style={{ gap: 6, fontSize: 12.5 }}>
              <Link2 size={13} color="var(--brand-gold)" />
              <strong className="mono">{pendingSrcRepo.slug}</strong>
              <ArrowRight size={12} color="var(--text-muted)" />
              <strong className="mono">{pendingTgtRepo.slug}</strong>
            </span>
            <button
              type="button"
              className={styles.inspectorCloseBtn}
              aria-label="Cancel connection"
              onClick={() => setPendingConnect(null)}
            >
              <X size={13} />
            </button>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "150px 1fr auto", gap: 8 }}>
            <select
              className={ui.select}
              style={{ padding: "6px 8px", fontSize: 12 }}
              value={connectRelation}
              onChange={(e) => setConnectRelation(e.target.value as RepoRelationKind)}
            >
              <option value="consumes_api">consumes_api</option>
              <option value="depends_on">depends_on</option>
              <option value="shares_contract">shares_contract</option>
              <option value="co_changes_with">co_changes_with</option>
            </select>
            <input
              className={ui.input}
              style={{ padding: "6px 9px", fontSize: 12 }}
              placeholder="Contract note projected into workspaces when both repos mount..."
              value={connectNote}
              onChange={(e) => setConnectNote(e.target.value)}
            />
            <button
              type="submit"
              className={`${ui.btn} ${ui.btnPrimary}`}
              style={{ padding: "6px 12px", fontSize: 12 }}
              disabled={busy}
            >
              Save
            </button>
          </div>
        </form>
      )}

      {/* Selected Node Inspector Card */}
      {selectedRepo && !pendingConnect && (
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
              <span className={ui.monoChip}>
                {selectedRepo.vcsKind === "none" ? "no Git" : selectedRepo.defaultBranch}
              </span>
            </div>
            <div className={ui.row} style={{ gap: 6 }}>
              {mode === "global" && onStartTaskWithRepo && (
                <button
                  type="button"
                  className={`${ui.btn} ${ui.btnPrimary}`}
                  style={{ padding: "4px 9px", fontSize: 11.5 }}
                  onClick={() => onStartTaskWithRepo(selectedRepo.slug)}
                >
                  <Play size={11} /> Start task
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
                  <Plus size={11} /> Mount worktree
                </button>
              )}
              {mode === "task" && mountByRepoId.has(selectedRepo.id) && onSwitchToDiff && (
                <button
                  type="button"
                  className={ui.btn}
                  style={{ padding: "4px 9px", fontSize: 11.5 }}
                  onClick={onSwitchToDiff}
                >
                  Diff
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
                  <Trash2 size={11} /> Unmount
                </button>
              )}
              <button
                type="button"
                className={styles.inspectorCloseBtn}
                aria-label="Close inspector"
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
              <span style={{ fontSize: 11, color: "var(--text-muted)" }}>Recent tasks:</span>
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
      {selectedEdge && !pendingConnect && (
        <form className={styles.inspectorBar} onSubmit={(e) => void saveSelectedEdgeNote(e)}>
          <div className={styles.inspectorHeader}>
            <div className={ui.row} style={{ gap: 7, fontSize: 12.5 }}>
              <strong className="mono">{selectedEdge.sourceSlug}</strong>
              <ArrowRight size={12} color="var(--text-muted)" />
              <span className={ui.monoChip} style={{ color: "var(--brand-gold)" }}>
                {formatRelationLabel(selectedEdge.relation, selectedEdge.weight)}
              </span>
              <ArrowRight size={12} color="var(--text-muted)" />
              <strong className="mono">{selectedEdge.targetSlug}</strong>
              <span className={ui.monoChip} style={{ opacity: 0.75 }}>
                {selectedEdge.origin}
              </span>
            </div>
            <div className={ui.row} style={{ gap: 6 }}>
              {selectedEdge.lastSeenTaskId && (
                <button
                  type="button"
                  className={`${ui.btn} ${ui.btnGhost}`}
                  style={{ padding: "3px 7px", fontSize: 11 }}
                  onClick={() => selectTask(selectedEdge.lastSeenTaskId ?? null)}
                >
                  Last task
                </button>
              )}
              <button
                type="button"
                className={`${ui.btn} ${ui.btnGhost}`}
                style={{ padding: "3px 7px", fontSize: 11, color: "var(--status-failed)" }}
                disabled={busy}
                onClick={() => void removeSelectedEdge()}
              >
                <Trash2 size={11} /> Delete
              </button>
              <button
                type="button"
                className={styles.inspectorCloseBtn}
                aria-label="Close edge inspector"
                onClick={() => setSelectedEdgeId(null)}
              >
                <X size={13} />
              </button>
            </div>
          </div>

          <div className={ui.row} style={{ gap: 8 }}>
            <input
              className={ui.input}
              style={{ flex: 1, padding: "6px 9px", fontSize: 12 }}
              placeholder="Cross-repo contract note (auto-projected when both repos mount)..."
              value={edgeNoteDraft}
              onChange={(e) => setEdgeNoteDraft(e.target.value)}
            />
            <button
              type="submit"
              className={`${ui.btn} ${ui.btnPrimary}`}
              style={{ padding: "6px 11px", fontSize: 12 }}
              disabled={busy}
            >
              Save note
            </button>
          </div>
        </form>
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
