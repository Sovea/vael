import { useT } from "@vael/i18n/react";
import type {
  ArtifactRecord,
  DecisionRecord,
  NodeRecord,
  RepoWithLocations,
  TaskDetail,
  TaskRepoRecord,
} from "@vael/shared";
import {
  AlertTriangle,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Cloud,
  FileText,
  GitBranch,
  Plus,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { vaelApi } from "../../api/client.js";
import { skipTouchInitialFocus } from "../../lib/input-device.js";
import type { InspectorToolId } from "../../store/vael-store.js";
import styles from "../../styles/ambient-card.module.css";
import prim from "../../styles/primitives.module.css";
import ui from "../../styles/ui.module.css";
import ws from "../../styles/workspace-strip.module.css";
import { AdaptiveOverlay } from "../AdaptiveOverlay.js";
import { MountedRepoActions } from "./MountedRepoActions.js";

function formatDecisionChoice(decision: DecisionRecord, answeredFallback: string): string {
  const matched = decision.selectedOption
    ? decision.options.find((opt) => opt.id === decision.selectedOption)
    : undefined;
  const parts: string[] = [];
  if (matched?.label) {
    parts.push(matched.label);
  } else if (decision.selectedOption) {
    parts.push(decision.selectedOption);
  }
  if (decision.answerText?.trim()) {
    parts.push(decision.answerText.trim());
  }
  return parts.join(" — ") || answeredFallback;
}

function formatShortBase(baseRef: string | null, defaultBranch?: string): string {
  if (!baseRef) return defaultBranch ?? "main";
  return baseRef.replace(/^refs\/(?:heads|remotes\/origin)\//, "").replace(/^origin\//, "");
}

export interface AmbientRelatedRepoSuggestion {
  repo: RepoWithLocations;
  badgeText: string;
}

export interface AmbientRepoDiffStats {
  additions: number;
  deletions: number;
  filesCount: number;
}

export interface TaskAmbientCardProps {
  task: TaskDetail;
  primaryNode: NodeRecord | null;
  activeMounts: TaskRepoRecord[];
  repos: RepoWithLocations[];
  relatedSuggestions: AmbientRelatedRepoSuggestion[];
  diffStatsBySlug?: ReadonlyMap<string, AmbientRepoDiffStats>;
  runningWorkerBySlug?: ReadonlyMap<string, string>;
  defaultFetchRemote: boolean;
  isClosed: boolean;
  mountingSlug: string | null;
  unmountingSlug: string | null;
  inPopover?: boolean;
  renderQuickMountContent?: (close: () => void, onBack?: () => void) => ReactNode;
  quickMountTitle?: string;
  onQuickMountOpenChange?: (open: boolean) => void;
  onJumpToRun: (runId: string) => void;
  onFocusScope: (scope: string) => void;
  onOpenInspectorTool: (tool: InspectorToolId) => void;
  onQuickMountRepo: (slug: string) => void;
  onOpenMountPicker: () => void;
  onUnmountRepo: (slug: string) => void;
  onRefreshTasks: () => Promise<void>;
  onCloseParentPopover?: () => void;
}

function DecisionAccordionRow({
  decision,
  expanded,
  onToggle,
  onJumpToRun,
  onRefreshTasks,
  onCloseParentPopover,
}: {
  decision: DecisionRecord;
  expanded: boolean;
  onToggle: () => void;
  onJumpToRun: (runId: string) => void;
  onRefreshTasks: () => Promise<void>;
  onCloseParentPopover?: () => void;
}) {
  const { t } = useT();
  const [reasonDraft, setReasonDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isSuperseded = decision.status === "superseded";
  const choiceText = formatDecisionChoice(decision, t("tasks.ambient.decisions.answeredFallback"));

  async function handleSupersede() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await vaelApi.supersedeDecision(decision.id, reasonDraft.trim() || undefined);
      await onRefreshTasks();
      setReasonDraft("");
      onToggle();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function handleRestore() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await vaelApi.restoreDecision(decision.id);
      await onRefreshTasks();
      onToggle();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <button
        type="button"
        className={styles.rowBtn}
        title={decision.title}
        aria-expanded={expanded}
        onClick={() => {
          setError(null);
          onToggle();
        }}
      >
        <span className={styles.rowLeft}>
          <span
            className={`${styles.dot} ${isSuperseded ? styles.dotSuperseded : styles.dotDecision}`}
            aria-hidden="true"
          />
          <span className={`${styles.rowLabel} ${isSuperseded ? styles.rowLabelSuperseded : ""}`}>
            {decision.title}
          </span>
        </span>
        <span className={styles.rowMeta}>
          {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        </span>
      </button>

      {expanded && (
        <div className={styles.decisionAccordion}>
          <span
            className={`${styles.decisionMeta} ${
              isSuperseded ? styles.decisionMetaSuperseded : ""
            }`}
          >
            {isSuperseded
              ? t("tasks.ambient.decisions.supersededMeta")
              : t("tasks.ambient.decisions.activeMeta")}
          </span>
          <div className={styles.decisionAnswer}>{choiceText}</div>

          {isSuperseded ? (
            <>
              {decision.supersededReason && (
                <div className={styles.decisionReason}>
                  {t("tasks.ambient.decisions.reason", { reason: decision.supersededReason })}
                </div>
              )}
              {error && <div style={{ fontSize: 11, color: "var(--status-failed)" }}>{error}</div>}
              <div className={styles.decisionActions}>
                <button
                  type="button"
                  className={`${ui.btn} ${ui.btnGhost}`}
                  style={{ fontSize: 11, padding: "3px 7px" }}
                  onClick={() => {
                    onCloseParentPopover?.();
                    onJumpToRun(decision.runId);
                  }}
                >
                  {t("tasks.ambient.decisions.jump")}
                </button>
                <button
                  type="button"
                  className={`${ui.btn} ${ui.btnPrimary}`}
                  style={{ fontSize: 11, padding: "3px 9px" }}
                  disabled={busy}
                  onClick={() => void handleRestore()}
                >
                  {busy
                    ? t("tasks.ambient.decisions.restoring")
                    : t("tasks.ambient.decisions.restore")}
                </button>
              </div>
            </>
          ) : (
            <>
              <input
                type="text"
                className={styles.decisionInput}
                placeholder={t("tasks.ambient.decisions.supersedePlaceholder")}
                value={reasonDraft}
                onChange={(e) => setReasonDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleSupersede();
                  }
                }}
              />
              {error && <div style={{ fontSize: 11, color: "var(--status-failed)" }}>{error}</div>}
              <div className={styles.decisionActions}>
                <button
                  type="button"
                  className={`${ui.btn} ${ui.btnGhost}`}
                  style={{ fontSize: 11, padding: "3px 7px" }}
                  onClick={() => {
                    onCloseParentPopover?.();
                    onJumpToRun(decision.runId);
                  }}
                >
                  {t("tasks.ambient.decisions.jump")}
                </button>
                <button
                  type="button"
                  className={ui.btn}
                  style={{ fontSize: 11, padding: "3px 9px" }}
                  disabled={busy}
                  onClick={() => void handleSupersede()}
                >
                  {busy
                    ? t("tasks.ambient.decisions.updating")
                    : t("tasks.ambient.decisions.supersede")}
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function MountRowMeta({
  mount,
  defaultBranch,
  diffStats,
  workerAlias,
}: {
  mount: TaskRepoRecord;
  defaultBranch?: string;
  diffStats?: AmbientRepoDiffStats;
  workerAlias?: string;
}) {
  const { t } = useT();
  const isDirect = mount.mountMode === "direct";
  const branchHint = isDirect
    ? mount.branchName && mount.branchName !== "HEAD"
      ? mount.branchName
      : t("tasks.ambient.mount.localTag")
    : formatShortBase(mount.baseRef, defaultBranch);
  const hasDiff = Boolean(diffStats && (diffStats.additions > 0 || diffStats.deletions > 0));

  return (
    <span className={styles.rowMeta}>
      {workerAlias && (
        <span
          className={styles.workerDot}
          title={t("tasks.ambient.mount.runningWorker", { alias: workerAlias })}
          aria-hidden="true"
        />
      )}
      {hasDiff && diffStats ? (
        <>
          {diffStats.additions > 0 && (
            <span className={styles.diffAdd}>+{diffStats.additions}</span>
          )}
          {diffStats.deletions > 0 && (
            <span className={styles.diffDel}>-{diffStats.deletions}</span>
          )}
        </>
      ) : (
        <span>{branchHint}</span>
      )}
    </span>
  );
}

function WideAmbientMountRow({
  taskId,
  mount,
  defaultBranch,
  diffStats,
  workerAlias,
  defaultFetchRemote,
  isClosed,
  unmounting,
  onFocusScope,
  onInspectDiff,
  onUnmount,
  onRetargeted,
}: {
  taskId: string;
  mount: TaskRepoRecord;
  defaultBranch?: string;
  diffStats?: AmbientRepoDiffStats;
  workerAlias?: string;
  defaultFetchRemote: boolean;
  isClosed: boolean;
  unmounting: boolean;
  onFocusScope: () => void;
  onInspectDiff: () => void;
  onUnmount: () => void;
  onRetargeted: () => void;
}) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const [retargeting, setRetargeting] = useState(false);
  const isDirect = mount.mountMode === "direct";

  return (
    <AdaptiveOverlay.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setRetargeting(false);
      }}
    >
      <AdaptiveOverlay.Trigger
        className={styles.rowBtn}
        title={
          isDirect
            ? `${mount.mountSlug} (${mount.worktreePath})`
            : t("tasks.ambient.mount.branchTitle", {
                slug: mount.mountSlug,
                branch: mount.branchName,
              })
        }
      >
        <span className={styles.rowLeft}>
          <GitBranch size={12} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
          <span className={`${styles.rowLabel} mono`}>{mount.mountSlug}</span>
        </span>
        <MountRowMeta
          mount={mount}
          defaultBranch={defaultBranch}
          diffStats={diffStats}
          workerAlias={workerAlias}
        />
      </AdaptiveOverlay.Trigger>

      <AdaptiveOverlay.Content
        title={
          retargeting
            ? t("tasks.ambient.mount.switchBranchTitle", { slug: mount.mountSlug })
            : mount.mountSlug
        }
        side="left"
        align="start"
        sideOffset={8}
        className={prim.menuPopup}
        style={
          retargeting ? { width: "auto", maxHeight: "none" } : { minWidth: 264, maxWidth: 320 }
        }
        initialFocus={skipTouchInitialFocus}
      >
        <MountedRepoActions
          taskId={taskId}
          mount={mount}
          defaultBranch={defaultBranch}
          defaultFetchRemote={defaultFetchRemote}
          isClosed={isClosed}
          unmounting={unmounting}
          onViewChange={(v) => setRetargeting(v === "retarget")}
          onFocusScope={onFocusScope}
          onInspectDiff={onInspectDiff}
          onUnmount={onUnmount}
          onRetargeted={onRetargeted}
          onClose={() => setOpen(false)}
        />
      </AdaptiveOverlay.Content>
    </AdaptiveOverlay.Root>
  );
}

type PopoverDrillState = { kind: "root" } | { kind: "mount" } | { kind: "repo"; mountSlug: string };

export function TaskAmbientCard({
  task,
  primaryNode,
  activeMounts,
  repos,
  relatedSuggestions,
  diffStatsBySlug,
  runningWorkerBySlug,
  defaultFetchRemote,
  isClosed,
  mountingSlug,
  unmountingSlug,
  inPopover = false,
  renderQuickMountContent,
  quickMountTitle,
  onQuickMountOpenChange,
  onJumpToRun,
  onFocusScope,
  onOpenInspectorTool,
  onQuickMountRepo,
  onOpenMountPicker,
  onUnmountRepo,
  onRefreshTasks,
  onCloseParentPopover,
}: TaskAmbientCardProps) {
  const { t } = useT();
  const resolvedQuickMountTitle = quickMountTitle ?? t("tasks.ambient.mount.mountRepo");
  const [expandedDecisionId, setExpandedDecisionId] = useState<string | null>(null);
  const [wideQuickMountOpen, setWideQuickMountOpen] = useState(false);
  const [drill, setDrill] = useState<PopoverDrillState>({ kind: "root" });

  // In-place drill-down inside narrow header popover (eliminates nested popovers completely)
  if (inPopover && drill.kind === "repo") {
    const focusedMount = activeMounts.find((m) => m.mountSlug === drill.mountSlug) ?? null;
    if (focusedMount) {
      const repoRec = repos.find(
        (r) => r.id === focusedMount.repoId || r.slug === focusedMount.mountSlug,
      );
      return (
        <div className={`${styles.card} ${styles.cardInPopover}`}>
          <MountedRepoActions
            taskId={task.id}
            mount={focusedMount}
            defaultBranch={repoRec?.defaultBranch}
            defaultFetchRemote={defaultFetchRemote}
            isClosed={isClosed}
            unmounting={unmountingSlug === focusedMount.mountSlug}
            backLabel={t("tasks.ambient.backToContext")}
            onBack={() => setDrill({ kind: "root" })}
            onFocusScope={() => {
              onFocusScope(`repos/${focusedMount.mountSlug}`);
              onCloseParentPopover?.();
            }}
            onInspectDiff={() => {
              onOpenInspectorTool("diff");
              onCloseParentPopover?.();
            }}
            onUnmount={() => {
              onUnmountRepo(focusedMount.mountSlug);
              setDrill({ kind: "root" });
            }}
            onRetargeted={() => void onRefreshTasks()}
            onClose={() => onCloseParentPopover?.()}
          />
        </div>
      );
    }
  }

  if (inPopover && drill.kind === "mount" && renderQuickMountContent) {
    return (
      <div className={`${styles.card} ${styles.cardInPopover}`}>
        <div className={styles.drillHeader}>
          <button
            type="button"
            className={styles.drillBackBtn}
            onClick={() => {
              onQuickMountOpenChange?.(false);
              setDrill({ kind: "root" });
            }}
          >
            <ChevronLeft size={13} />
            <span>{t("tasks.ambient.backToContext")}</span>
          </button>
          <span className={styles.groupCount}>{resolvedQuickMountTitle}</span>
        </div>
        {renderQuickMountContent(
          () => {
            onQuickMountOpenChange?.(false);
            setDrill({ kind: "root" });
            onCloseParentPopover?.();
          },
          () => {
            onQuickMountOpenChange?.(false);
            setDrill({ kind: "root" });
          },
        )}
      </div>
    );
  }

  const settledDecisions = task.decisions.filter(
    (d) => d.status === "answered" || d.status === "superseded",
  );
  const activeDecisionCount = settledDecisions.filter((d) => d.status === "answered").length;

  const sortedArtifacts: ArtifactRecord[] = [...task.artifacts].sort((a, b) => {
    const aStale = a.freshness === "stale" ? 0 : 1;
    const bStale = b.freshness === "stale" ? 0 : 1;
    if (aStale !== bStale) return aStale - bStale;
    return b.createdAt - a.createdAt;
  });

  const showGovernanceGroup = settledDecisions.length > 0 || sortedArtifacts.length > 0;

  return (
    <div className={`${styles.card} ${inPopover ? styles.cardInPopover : ""}`}>
      {/* 1. Workspace Block (Host + Mounted Repos + Searchable Quick Mount) */}
      <section className={styles.group} aria-label={t("tasks.ambient.aria.taskWorkspace")}>
        {primaryNode && (
          <div className={styles.rowStatic}>
            <span className={styles.rowLeft}>
              <Cloud size={12} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
              <span className={`${styles.rowLabel} mono`}>{primaryNode.name}</span>
            </span>
            <span className={styles.rowMeta}>
              <span
                className={`${styles.dot} ${
                  primaryNode.status === "online" ? styles.dotOnline : styles.dotOffline
                }`}
                aria-hidden="true"
              />
              <span>
                {primaryNode.status === "online"
                  ? t("tasks.ambient.node.online")
                  : primaryNode.status === "draining"
                    ? t("tasks.ambient.node.draining")
                    : t("tasks.ambient.node.offline")}
              </span>
            </span>
          </div>
        )}

        {activeMounts.map((mount) => {
          const repoRec = repos.find((r) => r.id === mount.repoId || r.slug === mount.mountSlug);
          const diffStats = diffStatsBySlug?.get(mount.mountSlug);
          const workerAlias = runningWorkerBySlug?.get(mount.mountSlug);

          if (inPopover) {
            return (
              <button
                key={mount.id}
                type="button"
                className={styles.rowBtn}
                title={mount.mountSlug}
                onClick={() => setDrill({ kind: "repo", mountSlug: mount.mountSlug })}
              >
                <span className={styles.rowLeft}>
                  <GitBranch size={12} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                  <span className={`${styles.rowLabel} mono`}>{mount.mountSlug}</span>
                </span>
                <MountRowMeta
                  mount={mount}
                  defaultBranch={repoRec?.defaultBranch}
                  diffStats={diffStats}
                  workerAlias={workerAlias}
                />
              </button>
            );
          }

          return (
            <WideAmbientMountRow
              key={mount.id}
              taskId={task.id}
              mount={mount}
              defaultBranch={repoRec?.defaultBranch}
              diffStats={diffStats}
              workerAlias={workerAlias}
              defaultFetchRemote={defaultFetchRemote}
              isClosed={isClosed}
              unmounting={unmountingSlug === mount.mountSlug}
              onFocusScope={() => onFocusScope(`repos/${mount.mountSlug}`)}
              onInspectDiff={() => onOpenInspectorTool("diff")}
              onUnmount={() => onUnmountRepo(mount.mountSlug)}
              onRetargeted={() => void onRefreshTasks()}
            />
          );
        })}

        {!isClosed &&
          relatedSuggestions.slice(0, 2).map((sug) => {
            const isMounting = mountingSlug === sug.repo.slug;
            return (
              <button
                key={sug.repo.id}
                type="button"
                className={styles.rowBtn}
                disabled={Boolean(mountingSlug)}
                title={t("tasks.ambient.mount.relatedTitle", {
                  slug: sug.repo.slug,
                  badge: sug.badgeText,
                })}
                onClick={() => {
                  onCloseParentPopover?.();
                  onQuickMountRepo(sug.repo.slug);
                }}
              >
                <span className={styles.rowLeft}>
                  <Plus size={12} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                  <span className={`${styles.rowLabel} mono`}>
                    {isMounting
                      ? t("tasks.ambient.mount.mounting", { slug: sug.repo.slug })
                      : sug.repo.slug}
                  </span>
                </span>
                <span className={styles.rowMeta}>{sug.badgeText}</span>
              </button>
            );
          })}

        {!isClosed &&
          (renderQuickMountContent ? (
            inPopover ? (
              <button
                type="button"
                className={styles.rowBtn}
                onClick={() => {
                  onQuickMountOpenChange?.(true);
                  setDrill({ kind: "mount" });
                }}
              >
                <span className={styles.rowLeft}>
                  <Plus size={12} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                  <span className={styles.rowLabel}>{t("tasks.ambient.mount.mountRepo")}</span>
                </span>
                <span className={styles.rowMeta}>
                  <ChevronRight size={12} />
                </span>
              </button>
            ) : (
              <AdaptiveOverlay.Root
                open={wideQuickMountOpen}
                onOpenChange={(next) => {
                  setWideQuickMountOpen(next);
                  onQuickMountOpenChange?.(next);
                }}
              >
                <AdaptiveOverlay.Trigger className={styles.rowBtn}>
                  <span className={styles.rowLeft}>
                    <Plus size={12} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                    <span className={styles.rowLabel}>{t("tasks.ambient.mount.mountRepo")}</span>
                  </span>
                </AdaptiveOverlay.Trigger>
                <AdaptiveOverlay.Content
                  title={resolvedQuickMountTitle}
                  side="left"
                  align="start"
                  sideOffset={8}
                  className={ws.repoPickerPopup}
                  initialFocus={skipTouchInitialFocus}
                >
                  {renderQuickMountContent(() => {
                    setWideQuickMountOpen(false);
                    onQuickMountOpenChange?.(false);
                  })}
                </AdaptiveOverlay.Content>
              </AdaptiveOverlay.Root>
            )
          ) : (
            <button
              type="button"
              className={styles.rowBtn}
              onClick={() => {
                onCloseParentPopover?.();
                onOpenMountPicker();
              }}
            >
              <span className={styles.rowLeft}>
                <Plus size={12} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                <span className={styles.rowLabel}>{t("tasks.ambient.mount.mountRepo")}</span>
              </span>
            </button>
          ))}
      </section>

      {/* 3. Decisions (Inline Accordion) & Artifacts */}
      {showGovernanceGroup && (
        <section
          className={styles.group}
          aria-label={t("tasks.ambient.aria.decisionsAndArtifacts")}
        >
          {settledDecisions.length > 0 && (
            <>
              <div className={styles.groupHead}>
                <span>{t("tasks.ambient.decisions.heading")}</span>
                <span className={styles.groupCount}>{activeDecisionCount}</span>
              </div>
              {settledDecisions.slice(-5).map((dec) => (
                <DecisionAccordionRow
                  key={dec.id}
                  decision={dec}
                  expanded={expandedDecisionId === dec.id}
                  onToggle={() =>
                    setExpandedDecisionId((curr) => (curr === dec.id ? null : dec.id))
                  }
                  onJumpToRun={onJumpToRun}
                  onRefreshTasks={onRefreshTasks}
                  onCloseParentPopover={onCloseParentPopover}
                />
              ))}
            </>
          )}

          {sortedArtifacts.length > 0 && (
            <>
              <div
                className={styles.groupHead}
                style={settledDecisions.length > 0 ? { marginTop: 6 } : undefined}
              >
                <span>{t("tasks.ambient.artifacts.heading")}</span>
                <span className={styles.groupCount}>{sortedArtifacts.length}</span>
              </div>
              {sortedArtifacts.slice(0, 3).map((art) => {
                const isStale = art.freshness === "stale";
                return (
                  <button
                    key={art.id}
                    type="button"
                    className={`${styles.rowBtn} ${isStale ? styles.rowWarn : ""}`}
                    title={
                      isStale
                        ? t("tasks.ambient.artifacts.staleTitle", {
                            title: art.title,
                            repos: art.staleRepos.join(", "),
                          })
                        : art.title
                    }
                    onClick={() => {
                      onCloseParentPopover?.();
                      onOpenInspectorTool("activity");
                    }}
                  >
                    <span className={styles.rowLeft}>
                      {isStale ? (
                        <AlertTriangle size={12} style={{ flexShrink: 0 }} />
                      ) : (
                        <FileText size={12} style={{ flexShrink: 0, color: "var(--text-muted)" }} />
                      )}
                      <span className={styles.rowLabel}>{art.title}</span>
                    </span>
                    <span className={styles.rowMeta}>
                      {isStale ? (
                        <span className={styles.staleBadge}>
                          {t("tasks.ambient.artifacts.staleBadge")}
                        </span>
                      ) : (
                        (art.status ?? art.kind)
                      )}
                    </span>
                  </button>
                );
              })}
            </>
          )}
        </section>
      )}
    </div>
  );
}
