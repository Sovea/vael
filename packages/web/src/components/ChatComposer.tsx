import { useT } from "@vael/i18n/react";
import {
  type AgentCatalogEntry,
  type AgentProfile,
  type AttachmentRecord,
  type AttachmentSource,
  BRAND,
  type GlobalSettings,
  type InitialRepoMountSpec,
  type MountMode,
  type NodeRecord,
  type PermissionMode,
  type QueuedMessageRecord,
  type QueuePausedReason,
  type RepoWithLocations,
  type RunRole,
  reconcileAcpConfigOptions,
  type TaskDetail,
  type TaskRepoRecord,
} from "@vael/shared";
import {
  AlertCircle,
  ArrowUp,
  Check,
  ChevronDown,
  CornerDownRight,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Globe,
  Layers,
  Lock,
  MessageSquare,
  Paperclip,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  Server,
  Settings2,
  Shield,
  Sparkles,
  Square,
  Terminal,
  X,
} from "lucide-react";
import { AnimatePresence } from "motion/react";
import * as m from "motion/react-m";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { seedAttachmentBlobUrl, vaelApi } from "../api/client.js";
import {
  type AutoCitedAttachmentState,
  computeAttachmentCitationSync,
} from "../lib/attachment-citation-sync.js";
import {
  loadStickySelection,
  resolveComposerConfig,
  type StickySelection,
  saveStickySelection,
} from "../lib/composer-config.js";
import {
  beginOptimisticComposerSubmit,
  type ComposerConfigOverride,
  type DraftRepoBaseOverride,
  deleteComposerRetryFile,
  EMPTY_COMPOSER_CONFIG_OVERRIDE,
  EMPTY_COMPOSER_DRAFT,
  finalizeComposerSubmitSuccess,
  getComposerDraft,
  getComposerRetryFile,
  patchComposerDraft,
  restoreComposerSubmitFailure,
  revokeComposerAttachmentResources,
  saveComposerRetryFile,
  subscribeComposerDrafts,
  updateComposerDraft,
  updateComposerDraftAttachments,
} from "../lib/composer-drafts.js";
import { rankTriggerMatch } from "../lib/composer-trigger.js";
import { extractDroppedFiles } from "../lib/folder-drop.js";
import {
  focusIfFinePointer,
  getSendShortcutLabels,
  isApplePlatformDevice,
  type SubmitTriggerSource,
  shouldDismissKeyboardOnSubmit,
  skipTouchInitialFocus,
} from "../lib/input-device.js";
import {
  classifyRepoForMachine,
  getMachineBeaconState,
  getNodeLocalRepoCount,
  type MachineRepoSummary,
  pruneRepoBaseOverridesForNode,
  resolveDefaultOnlineNodeId,
  summarizeReposForMachine,
} from "../lib/machines.js";
import {
  classifyRepoPlacement,
  groupReposForMachineIsolation,
  type RepoMountPolicy,
  resolveRepoMountPolicy,
} from "../lib/mount-policy.js";
import {
  buildPromptReferenceInputs,
  type ComposerInlineReference,
  extractCitedAttachmentIds,
  extractCitedAttachmentIdsFromReferences,
  type PromptReferenceCatalog,
  type PromptReferenceInput,
  type PromptReferenceKind,
  rewriteInlineAttachmentToken,
  tokenizePromptReferences,
} from "../lib/prompt-tokens.js";
import { resolveEffectiveDefaultBaseRef, useRepoRefs } from "../lib/repo-refs-cache.js";
import { computeRelatedRepoSuggestions } from "../lib/repo-topology.js";
import { useViewport } from "../lib/viewport.js";
import { isOptimisticRunId } from "../store/event-snapshots.js";
import { useVaelStore } from "../store/vael-store.js";
import attStyles from "../styles/attachments.module.css";
import styles from "../styles/composer.module.css";
import ui from "../styles/ui.module.css";
import ws from "../styles/workspace-strip.module.css";
import { CollapsibleMotion, SegmentedControl, toast, VAEL_SPRING_SNAPPY } from "../ui/index.js";
import { AdaptiveOverlay } from "./AdaptiveOverlay.js";
import { AddRepoDialog } from "./AddRepoDialog.js";
import { AgentIcon } from "./AgentIcon.js";
import {
  type ComposerAttachmentItem,
  ComposerAttachmentStrip,
  formatAttachmentSize,
} from "./AttachmentGallery.js";
import {
  BranchFetchSwitch,
  BranchPickerPanel,
  formatShortBaseRef,
  isNonDefaultBaseRef,
} from "./BranchPickerPanel.js";
import {
  ComposerEditor,
  type ComposerEditorHandle,
  type ComposerTriggerMatch,
} from "./ComposerEditor.js";
import { usePermissionModeMeta, VaelSelect } from "./Primitives.js";
import {
  EffortSignalMeter,
  isModeConfigOption,
  isThinkingConfigOption,
  resolveModelDisplayName,
  ThinkingEffortSlider,
} from "./ThinkingEffortSlider.js";

type ComposerTranslateFn = ReturnType<typeof useT>["t"];
type ComposerFormatters = ReturnType<typeof useT>["format"];

function formatDirectDisabledReasonLocalized(
  policy: RepoMountPolicy,
  targetNodeName: string | null | undefined,
  t: ComposerTranslateFn,
): string | null {
  const machine = targetNodeName?.trim() || t("composer.repo.thisMachine");
  switch (policy.directDisabledReason) {
    case "remote_url_input":
      return t("composer.repo.directDisabled.remoteUrlInput");
    case "other_machine_only": {
      const owner = policy.primaryOwnerNode?.name ?? t("composer.repo.anotherMachine");
      return t("composer.repo.directDisabled.otherMachineOnly", { owner, machine });
    }
    case "no_local_checkout":
      if (policy.placement === "bare_pool_cached") {
        return t("composer.repo.directDisabled.barePoolCached", { machine });
      }
      return t("composer.repo.directDisabled.noLocalCheckout", { machine });
    case "node_unsupported":
      return t("composer.repo.directDisabled.nodeUnsupported", { machine });
    case "occupied_by_task":
      if (policy.occupyingDirect) {
        return policy.occupyingDirect.isRunning
          ? t("composer.repo.directDisabled.occupiedRunning", {
              title: policy.occupyingDirect.task.title,
            })
          : t("composer.repo.directDisabled.occupiedIdle", {
              title: policy.occupyingDirect.task.title,
            });
      }
      return t("composer.repo.directDisabled.occupiedGeneric");
    default:
      return null;
  }
}

function getMachineTopologyLabelLocalized(node: NodeRecord, t: ComposerTranslateFn): string {
  const mode =
    node.connectionMode ?? (node.transport === "in_process" ? "in_process" : "node_outbound");
  if (mode === "in_process" || node.transport === "in_process") {
    return t("composer.machine.topology.localHost");
  }
  if (mode === "hub_outbound") {
    return t("composer.machine.topology.directLink");
  }
  return t("composer.machine.topology.natTunnel");
}

function formatDraftRepoTriggerLabelLocalized(
  summary: MachineRepoSummary,
  selectedCount: number,
  hasMultipleMachines: boolean,
  t: ComposerTranslateFn,
): string {
  if (selectedCount > 0) {
    return t("common.units.repos", { count: selectedCount });
  }
  if (!hasMultipleMachines) {
    return t("composer.repoPicker.trigger.autoCount", { count: summary.totalCount });
  }
  if (summary.localCount > 0 && summary.remoteCloneCount > 0) {
    return t("composer.repoPicker.trigger.autoAvailable", { count: summary.availableCount });
  }
  if (summary.localCount > 0) {
    return t("composer.repoPicker.trigger.autoLocal", { count: summary.localCount });
  }
  if (summary.remoteCloneCount > 0) {
    return t("composer.repoPicker.trigger.autoCloneable", { count: summary.remoteCloneCount });
  }
  return t("composer.repoPicker.addRepo");
}

function formatDraftRepoTriggerTitleLocalized(
  summary: MachineRepoSummary,
  machineName: string | null,
  selectedCount: number,
  hasMultipleMachines: boolean,
  t: ComposerTranslateFn,
  format: ComposerFormatters,
): string {
  if (!hasMultipleMachines || !machineName) {
    return selectedCount > 0
      ? t("composer.repoPicker.triggerTitle.staged", { count: selectedCount })
      : t("composer.repoPicker.triggerTitle.autoMount", { count: summary.totalCount });
  }
  const parts: string[] = [];
  if (summary.localCount > 0) {
    parts.push(t("composer.repoPicker.triggerTitle.partLocal", { count: summary.localCount }));
  }
  if (summary.remoteCloneCount > 0) {
    parts.push(
      t("composer.repoPicker.triggerTitle.partCloneable", { count: summary.remoteCloneCount }),
    );
  }
  if (summary.otherLocalOnlyCount > 0) {
    parts.push(
      t("composer.repoPicker.triggerTitle.partOtherMachines", {
        count: summary.otherLocalOnlyCount,
      }),
    );
  }
  if (parts.length === 0) {
    return t("composer.repoPicker.triggerTitle.addOnMachine", { machine: machineName });
  }
  return t("composer.repoPicker.triggerTitle.machineSummary", {
    machine: machineName,
    summary: format.list(parts),
  });
}

function StagedRepoChip({
  slug,
  repo,
  override,
  effectiveNode,
  effectiveNodeId,
  nodes,
  tasks,
  settings,
  open,
  onOpenChange,
  onUpdateOverride,
  onResetOverride,
  onRemove,
  onOpenTask,
  onRefreshTasks,
  onSwitchNode,
  onLinkLocalFolder,
}: {
  slug: string;
  repo: RepoWithLocations | undefined;
  override: DraftRepoBaseOverride | undefined;
  effectiveNode: NodeRecord | null;
  effectiveNodeId: string | null;
  nodes: NodeRecord[];
  tasks: TaskDetail[];
  settings: GlobalSettings;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onUpdateOverride: (next: DraftRepoBaseOverride) => void;
  onResetOverride: () => void;
  onRemove: () => void;
  onOpenTask: (taskId: string) => void;
  onRefreshTasks: () => Promise<void>;
  onSwitchNode: (nodeId: string) => void;
  onLinkLocalFolder: (repo: RepoWithLocations) => void;
}) {
  const { t } = useT();
  const [releasingDirect, setReleasingDirect] = useState(false);
  const [releaseError, setReleaseError] = useState<string | null>(null);

  const effectiveFetch = override?.fetchRemote ?? settings.fetchRemoteOnMount;
  const policy = resolveRepoMountPolicy({
    repo,
    targetNode: effectiveNode,
    targetNodeId: effectiveNodeId,
    nodes,
    tasks,
    defaultMountMode: settings.defaultMountMode,
    override,
  });

  const { effectiveMountMode, occupyingDirect, canUseDirect, isRemoteClone, placement } = policy;
  const disabledExplanation = formatDirectDisabledReasonLocalized(policy, effectiveNode?.name, t);

  // Warm the shared SWR branch cache as soon as a repo is staged in worktree mode so the
  // chip displays the actual checked-out branch and opening the config popover is instant (0ms).
  const repoRefsEntry = useRepoRefs(repo?.id ?? slug, {
    nodeId: effectiveNodeId || undefined,
    enabled: Boolean(
      repo &&
        effectiveMountMode === "worktree" &&
        placement !== "other_machine_only" &&
        (!effectiveNode || effectiveNode.status === "online"),
    ),
  });

  const effectiveDefault = resolveEffectiveDefaultBaseRef({
    data: repoRefsEntry.data,
    defaultBranch: repo?.defaultBranch,
    baseStrategy: settings.defaultBaseStrategy,
    hasLocalCheckout: placement === "local_checkout",
  });

  const effectiveBaseLabel = override?.baseRef
    ? formatShortBaseRef(override.baseRef, repo?.defaultBranch)
    : effectiveDefault.label;
  const isCustomBase = Boolean(
    override?.baseRef &&
      (!effectiveDefault.ref || override.baseRef !== effectiveDefault.ref) &&
      isNonDefaultBaseRef(override.baseRef, effectiveDefault.ref ?? repo?.defaultBranch),
  );

  const triggerTitle =
    effectiveMountMode === "direct"
      ? t("composer.stagedRepo.localMountTitle")
      : (disabledExplanation ??
        (override?.baseRef
          ? t("composer.stagedRepo.worktreeBaseTitle", { ref: override.baseRef })
          : effectiveDefault.isLocalCheckout && effectiveDefault.dirtyCount > 0
            ? t("composer.stagedRepo.worktreeBaseDirtyTitle", {
                ref: effectiveBaseLabel,
                count: effectiveDefault.dirtyCount,
              })
            : t("composer.stagedRepo.worktreeBaseTitle", { ref: effectiveBaseLabel })));

  const calloutTone =
    policy.directDisabledReason === "occupied_by_task"
      ? "lock"
      : placement === "other_machine_only"
        ? "error"
        : "default";

  async function handleReleaseAndUseLocal() {
    if (!occupyingDirect || releasingDirect) return;
    setReleasingDirect(true);
    setReleaseError(null);
    try {
      await vaelApi.unmountRepo(occupyingDirect.task.id, occupyingDirect.mount.mountSlug, false, {
        mountId: occupyingDirect.mount.id,
      });
      await onRefreshTasks();
      onUpdateOverride({
        ...override,
        mountMode: "direct",
        baseRef: undefined,
      });
    } catch (err) {
      setReleaseError(err instanceof Error ? err.message : String(err));
    } finally {
      setReleasingDirect(false);
    }
  }

  return (
    <span
      className={ws.stagedChip}
      data-custom-base={effectiveMountMode === "worktree" && isCustomBase ? "true" : "false"}
      data-mount-mode={effectiveMountMode}
      data-remote={isRemoteClone ? "true" : "false"}
      title={triggerTitle}
    >
      <span className={ws.stagedChipSlug}>
        <FolderGit2 size={11} color="var(--ref-repo-fg)" />
        <span className="mono">{slug}</span>
      </span>

      <AdaptiveOverlay.Root
        open={open}
        onOpenChange={(nextOpen) => {
          onOpenChange(nextOpen);
          if (nextOpen) setReleaseError(null);
        }}
      >
        <AdaptiveOverlay.Trigger
          className={ws.stagedChipBranchBtn}
          data-custom-base={effectiveMountMode === "worktree" && isCustomBase ? "true" : "false"}
          title={triggerTitle}
        >
          {effectiveMountMode === "direct" ? (
            <>
              <FolderOpen size={10} style={{ flexShrink: 0, color: "var(--status-review)" }} />
              <span className={`${ws.stagedChipBranchLabel} mono`}>
                {t("composer.stagedRepo.localBadge")}
              </span>
            </>
          ) : placement === "other_machine_only" ? (
            <>
              <AlertCircle size={10} style={{ flexShrink: 0, color: "var(--status-failed)" }} />
              <span className={`${ws.stagedChipBranchLabel} mono`}>
                {policy.primaryOwnerNode?.name ?? t("composer.stagedRepo.otherMachine")}
              </span>
            </>
          ) : (
            <>
              {occupyingDirect ? (
                <Lock size={9.5} style={{ flexShrink: 0, opacity: 0.8 }} />
              ) : isRemoteClone ? (
                <Globe size={10} style={{ flexShrink: 0, opacity: 0.78 }} />
              ) : (
                <GitBranch size={10} style={{ flexShrink: 0 }} />
              )}
              <span className={`${ws.stagedChipBranchLabel} mono`}>{effectiveBaseLabel}</span>
            </>
          )}
          <ChevronDown size={10} style={{ opacity: 0.65, flexShrink: 0 }} />
        </AdaptiveOverlay.Trigger>

        <AdaptiveOverlay.Content
          title={slug}
          side="top"
          align="start"
          sideOffset={8}
          className={ws.mountConfigPopup}
          initialFocus={skipTouchInitialFocus}
        >
          <div className={ws.mountModeSection}>
            <SegmentedControl<MountMode>
              value={effectiveMountMode}
              fullWidth
              onChange={(nextMode) => {
                if (nextMode === "direct") {
                  onUpdateOverride({
                    ...override,
                    mountMode: "direct",
                    baseRef: undefined,
                  });
                } else {
                  onUpdateOverride({
                    ...override,
                    mountMode: "worktree",
                  });
                }
              }}
              options={[
                {
                  value: "direct",
                  label: t("composer.stagedRepo.mode.localFolder"),
                  icon: <FolderOpen size={12} />,
                  disabled: !canUseDirect,
                  title: disabledExplanation ?? t("composer.stagedRepo.mode.localFolderTitle"),
                },
                {
                  value: "worktree",
                  label: t("composer.stagedRepo.mode.worktree"),
                  icon: <GitBranch size={12} />,
                  disabled: placement === "other_machine_only",
                  title: t("composer.stagedRepo.mode.worktreeTitle"),
                },
              ]}
            />

            {effectiveMountMode === "direct" && (
              <>
                <div className={ws.mountModeNote}>{t("composer.stagedRepo.localModeNote")}</div>
                {policy.localPath && (
                  <div className={ws.mountModePath} title={policy.localPath}>
                    {policy.localPath}
                  </div>
                )}
              </>
            )}
          </div>

          {effectiveMountMode !== "direct" && !canUseDirect && disabledExplanation && (
            <div className={ws.mountModeCallout} data-tone={calloutTone}>
              <span>{disabledExplanation}</span>

              {policy.directDisabledReason === "occupied_by_task" && occupyingDirect && (
                <>
                  <div className={ws.directLockTaskRow}>
                    <span className={ws.directLockTaskName}>{occupyingDirect.task.title}</span>
                    <span
                      className={ws.directLockTaskState}
                      data-running={occupyingDirect.isRunning ? "true" : "false"}
                    >
                      {occupyingDirect.isRunning
                        ? t("common.status.running")
                        : t("common.status.idle")}
                    </span>
                  </div>
                  {releaseError && <div className={ws.directLockError}>{releaseError}</div>}
                  <div className={ws.mountModeActions}>
                    <button
                      type="button"
                      className={ui.btn}
                      style={{ padding: "4px 9px", fontSize: 11.5 }}
                      onClick={() => {
                        onOpenChange(false);
                        onOpenTask(occupyingDirect.task.id);
                      }}
                    >
                      {t("composer.stagedRepo.openTask")}
                    </button>
                    {!occupyingDirect.isRunning && (
                      <button
                        type="button"
                        className={`${ui.btn} ${ui.btnPrimary}`}
                        style={{ padding: "4px 9px", fontSize: 11.5 }}
                        disabled={releasingDirect}
                        onClick={() => void handleReleaseAndUseLocal()}
                      >
                        {releasingDirect
                          ? t("composer.stagedRepo.releasing")
                          : t("composer.stagedRepo.releaseAndUseLocal")}
                      </button>
                    )}
                  </div>
                </>
              )}

              {policy.directDisabledReason !== "occupied_by_task" &&
                ((policy.primaryOwnerNode && policy.primaryOwnerNode.id !== effectiveNodeId) ||
                  (policy.directDisabledReason === "no_local_checkout" &&
                    repo &&
                    effectiveNode?.status === "online")) && (
                  <div className={ws.mountModeActions}>
                    {policy.primaryOwnerNode && policy.primaryOwnerNode.id !== effectiveNodeId && (
                      <button
                        type="button"
                        className={`${ui.btn} ${placement === "other_machine_only" ? ui.btnPrimary : ""}`}
                        style={{ padding: "4px 9px", fontSize: 11.5 }}
                        onClick={() => {
                          onOpenChange(false);
                          if (policy.primaryOwnerNode) {
                            onSwitchNode(policy.primaryOwnerNode.id);
                          }
                        }}
                      >
                        {t("composer.machine.switchTo", { name: policy.primaryOwnerNode.name })}
                      </button>
                    )}
                    {policy.directDisabledReason === "no_local_checkout" &&
                      repo &&
                      effectiveNode?.status === "online" && (
                        <button
                          type="button"
                          className={ui.btn}
                          style={{ padding: "4px 9px", fontSize: 11.5 }}
                          onClick={() => {
                            onOpenChange(false);
                            onLinkLocalFolder(repo);
                          }}
                        >
                          <FolderPlus size={11.5} />
                          {t("composer.repo.linkLocalFolder")}
                        </button>
                      )}
                  </div>
                )}
            </div>
          )}

          {effectiveMountMode === "direct" ? (
            <div className={ws.mountModeFooter}>
              <BranchFetchSwitch
                checked={effectiveFetch}
                onChange={(next) =>
                  onUpdateOverride({
                    ...override,
                    mountMode: "direct",
                    fetchRemote: next,
                  })
                }
                label={t("composer.stagedRepo.fetchBeforeMount")}
              />
            </div>
          ) : placement !== "other_machine_only" ? (
            <div className={ws.mountBranchWrap}>
              <BranchPickerPanel
                repoRef={repo?.id ?? slug}
                repoLabel={slug}
                selectedRef={override?.baseRef}
                baseStrategy={settings.defaultBaseStrategy}
                nodeId={effectiveNodeId || undefined}
                fetchRemote={effectiveFetch}
                onFetchRemoteChange={(next) =>
                  onUpdateOverride({
                    ...override,
                    mountMode: "worktree",
                    fetchRemote: next,
                  })
                }
                onResetToDefault={() => {
                  onResetOverride();
                  onOpenChange(false);
                }}
                onSelect={(ref, opts) => {
                  const matchesImplicitDefault = Boolean(
                    effectiveDefault.ref && ref === effectiveDefault.ref,
                  );
                  onUpdateOverride({
                    mountMode: "worktree",
                    baseRef: matchesImplicitDefault ? undefined : ref,
                    fetchRemote: opts.fetchRemote,
                  });
                  onOpenChange(false);
                }}
                onClose={() => onOpenChange(false)}
              />
            </div>
          ) : null}
        </AdaptiveOverlay.Content>
      </AdaptiveOverlay.Root>

      <button
        type="button"
        className={ws.stagedChipRemove}
        aria-label={t("composer.stagedRepo.removeAria", { slug })}
        onClick={onRemove}
      >
        <X size={11} />
      </button>
    </span>
  );
}

interface ModelListItem {
  value: string;
  label: string;
  description?: string | null;
  showSlug: boolean;
}

export interface ChatComposerSubmitPayload {
  prompt: string;
  attachmentIds: string[];
  attachments: AttachmentRecord[];
  references?: PromptReferenceInput[];
  profileId?: string;
  agentId: string;
  model: string;
  permissionMode: PermissionMode;
  readOnly?: boolean;
  providerOptions: Record<string, string>;
  cwdScope: string;
  role: RunRole;
  nodeId?: string;
  initialRepos: InitialRepoMountSpec[];
}

interface TriggerCandidate {
  section: string;
  kind:
    | "attachment"
    | "repo"
    | "task"
    | "profile"
    | "machine"
    | "vael_cmd"
    | "acp_cmd"
    | "repo_skill"
    | "global_skill";
  key: string;
  token: string;
  title: string;
  subtitle: string;
  badge: string;
  repoSlugs?: string[];
  taskTitle?: string;
  profile?: AgentProfile;
  node?: NodeRecord;
  attachment?: ComposerAttachmentItem;
  vaelAction?: "model" | "mount" | "diff" | "new";
}

const MAX_CONCURRENT_UPLOADS = 3;

export function ChatComposer({
  mode,
  docked = false,
  draftKey = null,
  optimisticClear = true,
  initialAgentId,
  initialModel,
  initialPermissionMode,
  initialReadOnly = false,
  initialProviderOptions = null,
  mountedRepos = [],
  preferredCwdScope,
  targetNodeId,
  taskMachineMissing = false,
  activeRunId = null,
  activeRunModel = null,
  activeRunPermissionLocked = false,
  queuedMessages = [],
  queuePausedReason = null,
  busy = false,
  prefillPrompt,
  prefillAttachments,
  prefillRepos,
  prefillNodeId,
  onPrefillConsumed,
  onPrefillAttachmentsConsumed,
  onPrefillReposConsumed,
  onPrefillNodeConsumed,
  onRequestMountRepo,
  onOpenMountPicker,
  onToggleInspector,
  onSubmit,
  onQueueMessage,
  onSteerMessage,
  onPromoteQueuedToSteer,
  onEditQueuedMessage,
  onDeleteQueuedMessage,
  onClearQueuedMessages,
  onResumeQueue,
  onCancelRun,
  onUpdateActiveRunPermissionMode,
}: {
  mode: "draft" | "reply";
  docked?: boolean;
  draftKey?: string | null;
  optimisticClear?: boolean;
  initialAgentId?: string | null;
  initialModel?: string | null;
  initialPermissionMode?: PermissionMode | null;
  initialReadOnly?: boolean;
  initialProviderOptions?: Record<string, string> | null;
  mountedRepos?: TaskRepoRecord[];
  preferredCwdScope?: string | null;
  targetNodeId?: string | null;
  taskMachineMissing?: boolean;
  activeRunId?: string | null;
  activeRunModel?: string | null;
  activeRunPermissionLocked?: boolean;
  queuedMessages?: QueuedMessageRecord[];
  queuePausedReason?: QueuePausedReason | null;
  busy?: boolean;
  prefillPrompt?: string | null;
  prefillAttachments?: AttachmentRecord[] | null;
  prefillRepos?: string[];
  prefillNodeId?: string | null;
  onPrefillConsumed?: () => void;
  onPrefillAttachmentsConsumed?: () => void;
  onPrefillReposConsumed?: () => void;
  onPrefillNodeConsumed?: () => void;
  onRequestMountRepo?: (repoSlug: string) => Promise<void>;
  onOpenMountPicker?: () => void;
  onToggleInspector?: () => void;
  onSubmit: (payload: ChatComposerSubmitPayload) => Promise<boolean | undefined> | Promise<void>;
  onQueueMessage?: (
    payload: ChatComposerSubmitPayload,
  ) => Promise<boolean | undefined> | Promise<void>;
  onSteerMessage?: (
    payload: ChatComposerSubmitPayload,
  ) => Promise<boolean | undefined> | Promise<void>;
  onPromoteQueuedToSteer?: (itemId: string) => Promise<void>;
  onEditQueuedMessage?: (item: QueuedMessageRecord) => Promise<void>;
  onDeleteQueuedMessage?: (itemId: string) => Promise<void>;
  onClearQueuedMessages?: () => Promise<void>;
  onResumeQueue?: () => Promise<void>;
  onCancelRun?: (runId: string) => Promise<void>;
  onUpdateActiveRunPermissionMode?: (
    runId: string,
    permissionMode: PermissionMode,
  ) => Promise<{ autoApprovedCount: number }>;
}) {
  const { t, rich, format } = useT();
  const permissionMeta = usePermissionModeMeta();
  const { isCompact } = useViewport();
  const bootstrapped = useVaelStore((s) => s.bootstrapped);
  const sendShortcut = useVaelStore((s) => s.uiPreferences.sendShortcut);
  const globalAgents = useVaelStore((s) => s.agents);
  const agentsByNode = useVaelStore((s) => s.agentsByNode);
  const loadingAgentsByNode = useVaelStore((s) => s.loadingAgentsByNode);
  const loadAgentsForNode = useVaelStore((s) => s.loadAgentsForNode);
  const refreshNodes = useVaelStore((s) => s.refreshNodes);
  const profiles = useVaelStore((s) => s.profiles);
  const repos = useVaelStore((s) => s.repos);
  const repoEdges = useVaelStore((s) => s.repoEdges);
  const tasks = useVaelStore((s) => s.tasks);
  const selectedTaskId = useVaelStore((s) => s.selectedTaskId);
  const globalSkills = useVaelStore((s) => s.globalSkills);
  const nodes = useVaelStore((s) => s.nodes);
  const settings = useVaelStore((s) => s.settings);
  const upsertProfile = useVaelStore((s) => s.upsertProfile);
  const openSettings = useVaelStore((s) => s.openSettings);
  const openNewTaskDraft = useVaelStore((s) => s.openNewTaskDraft);
  const selectTask = useVaelStore((s) => s.selectTask);
  const refreshTasks = useVaelStore((s) => s.refreshTasks);

  const persistedDraft = useSyncExternalStore(
    subscribeComposerDrafts,
    () => getComposerDraft(draftKey),
    () => EMPTY_COMPOSER_DRAFT,
  );

  const [localPrompt, setLocalPrompt] = useState("");
  const [stickySelection, setStickySelection] = useState<StickySelection | null>(() =>
    loadStickySelection(),
  );
  const [localConfigOverride, setLocalConfigOverride] = useState<ComposerConfigOverride>(
    EMPTY_COMPOSER_CONFIG_OVERRIDE,
  );
  const [updatingLivePerm, setUpdatingLivePerm] = useState(false);
  const [livePermNotice, setLivePermNotice] = useState<{
    runId: string;
    text: string;
  } | null>(null);
  const [localCwdScope, setLocalCwdScope] = useState<string>(".");
  const [localSelectedNodeId, setLocalSelectedNodeId] = useState<string>("");
  const [nodePickerOpen, setNodePickerOpen] = useState(false);
  const [reconnectingNode, setReconnectingNode] = useState(false);
  const [pendingNodeModelChoice, setPendingNodeModelChoice] = useState<{
    targetNodeId: string;
    previousAgentId: string;
    previousModel: string;
    previousLabel: string;
  } | null>(null);
  const prevNodeSelectionRef = useRef<{
    nodeId: string;
    agentId: string;
    model: string;
    label: string;
  } | null>(null);
  const [pendingSwitchRepo, setPendingSwitchRepo] = useState<{
    repo: RepoWithLocations;
    ownerNodeId: string;
    ownerNodeName: string;
    canCloneRemote: boolean;
  } | null>(null);
  const [linkTargetRepo, setLinkTargetRepo] = useState<RepoWithLocations | null>(null);
  const [confirmedRemoteRepos, setConfirmedRemoteRepos] = useState<Record<string, true>>({});
  const [savePresetOpen, setSavePresetOpen] = useState(false);
  const [savePresetName, setSavePresetName] = useState("");
  const [savePresetUseFor, setSavePresetUseFor] = useState("");
  const [savingPreset, setSavingPreset] = useState(false);
  const [localSelectedRepos, setLocalSelectedRepos] = useState<string[]>([]);
  const [localSelectedRepoBases, setLocalSelectedRepoBases] = useState<
    Record<string, DraftRepoBaseOverride>
  >({});
  const [openBranchPickerSlug, setOpenBranchPickerSlug] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [activeRailTab, setActiveRailTab] = useState<string>("");
  const [modelSearch, setModelSearch] = useState("");
  const [highlightedIdx, setHighlightedIdx] = useState(0);
  const [repoPickerOpen, setRepoPickerOpen] = useState(false);
  const [addRepoDialogOpen, setAddRepoDialogOpen] = useState(false);
  const [repoSearch, setRepoSearch] = useState("");
  const [triggerState, setTriggerState] = useState<ComposerTriggerMatch | null>(null);
  const [triggerIdx, setTriggerIdx] = useState(0);
  const [localSubmitting, setLocalSubmitting] = useState(false);
  const [stoppingRun, setStoppingRun] = useState(false);
  const [queueActionBusyId, setQueueActionBusyId] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [localAttachments, setLocalAttachments] = useState<ComposerAttachmentItem[]>([]);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);

  const prompt = draftKey ? persistedDraft.prompt : localPrompt;
  const rawCwdScope = draftKey ? persistedDraft.cwdScope : localCwdScope;
  const cwdScope =
    mode === "reply" &&
    rawCwdScope !== "." &&
    mountedRepos.length > 0 &&
    !mountedRepos.some((m) => `repos/${m.mountSlug}` === rawCwdScope)
      ? "."
      : rawCwdScope;
  const selectedNodeId = draftKey ? persistedDraft.selectedNodeId : localSelectedNodeId;
  const selectedRepos = draftKey ? persistedDraft.selectedRepos : localSelectedRepos;
  const selectedRepoBases = draftKey ? persistedDraft.selectedRepoBases : localSelectedRepoBases;
  const submitting = draftKey ? persistedDraft.submitting : localSubmitting;
  const error = draftKey ? persistedDraft.error : localError;
  const attachments = draftKey ? persistedDraft.attachments : localAttachments;
  const configOverride = draftKey ? persistedDraft.configOverride : localConfigOverride;

  const setConfigOverride = useCallback(
    (next: ComposerConfigOverride | ((prev: ComposerConfigOverride) => ComposerConfigOverride)) => {
      if (draftKey) {
        updateComposerDraft(draftKey, (prev) => {
          const resolved = typeof next === "function" ? next(prev.configOverride) : next;
          if (resolved === prev.configOverride) return prev;
          return { ...prev, configOverride: resolved, updatedAt: Date.now() };
        });
      } else {
        setLocalConfigOverride(next);
      }
    },
    [draftKey],
  );

  const persistSticky = useCallback((next: StickySelection) => {
    saveStickySelection(next);
    setStickySelection(next);
  }, []);

  const setPrompt = useCallback(
    (next: string) => {
      if (draftKey) {
        patchComposerDraft(draftKey, { prompt: next });
      } else {
        setLocalPrompt(next);
      }
    },
    [draftKey],
  );

  const setCwdScope = useCallback(
    (next: string) => {
      if (draftKey) {
        patchComposerDraft(draftKey, { cwdScope: next });
      } else {
        setLocalCwdScope(next);
      }
    },
    [draftKey],
  );

  const setSelectedNodeId = useCallback(
    (next: string) => {
      if (draftKey) {
        patchComposerDraft(draftKey, { selectedNodeId: next });
      } else {
        setLocalSelectedNodeId(next);
      }
    },
    [draftKey],
  );

  const setSelectedRepos = useCallback(
    (next: string[] | ((prev: string[]) => string[])) => {
      if (draftKey) {
        updateComposerDraft(draftKey, (prev) => {
          const resolved = typeof next === "function" ? next(prev.selectedRepos) : next;
          if (resolved === prev.selectedRepos) return prev;
          return { ...prev, selectedRepos: resolved, updatedAt: Date.now() };
        });
      } else {
        setLocalSelectedRepos(next);
      }
    },
    [draftKey],
  );

  const setSelectedRepoBases = useCallback(
    (
      next:
        | Record<string, DraftRepoBaseOverride>
        | ((prev: Record<string, DraftRepoBaseOverride>) => Record<string, DraftRepoBaseOverride>),
    ) => {
      if (draftKey) {
        updateComposerDraft(draftKey, (prev) => {
          const resolved = typeof next === "function" ? next(prev.selectedRepoBases) : next;
          if (resolved === prev.selectedRepoBases) return prev;
          return { ...prev, selectedRepoBases: resolved, updatedAt: Date.now() };
        });
      } else {
        setLocalSelectedRepoBases(next);
      }
    },
    [draftKey],
  );

  const setSubmitting = useCallback(
    (next: boolean) => {
      if (draftKey) {
        patchComposerDraft(draftKey, { submitting: next });
      } else {
        setLocalSubmitting(next);
      }
    },
    [draftKey],
  );

  const setError = useCallback(
    (next: string | null) => {
      if (draftKey) {
        patchComposerDraft(draftKey, { error: next });
      } else {
        setLocalError(next);
      }
    },
    [draftKey],
  );

  const setAttachments = useCallback(
    (
      next:
        | ComposerAttachmentItem[]
        | ((prev: ComposerAttachmentItem[]) => ComposerAttachmentItem[]),
    ) => {
      if (draftKey) {
        updateComposerDraftAttachments(draftKey, (prev) =>
          typeof next === "function" ? next(prev) : next,
        );
      } else {
        setLocalAttachments(next);
      }
    },
    [draftKey],
  );

  const defaultOnlineNodeId = useMemo(() => resolveDefaultOnlineNodeId(nodes), [nodes]);
  const effectiveNodeId = useMemo(() => {
    if (selectedNodeId && nodes.some((n) => n.id === selectedNodeId)) {
      return selectedNodeId;
    }
    if (mode === "reply") {
      return targetNodeId ?? defaultOnlineNodeId;
    }
    return defaultOnlineNodeId ?? nodes[0]?.id ?? null;
  }, [mode, targetNodeId, selectedNodeId, nodes, defaultOnlineNodeId]);

  const effectiveNode = useMemo(
    () => (effectiveNodeId ? (nodes.find((n) => n.id === effectiveNodeId) ?? null) : null),
    [effectiveNodeId, nodes],
  );

  const nodeMountedRepos = useMemo(
    () =>
      effectiveNodeId ? mountedRepos.filter((m) => m.nodeId === effectiveNodeId) : mountedRepos,
    [mountedRepos, effectiveNodeId],
  );

  const effectiveCwdScope =
    mode === "reply" &&
    cwdScope !== "." &&
    !nodeMountedRepos.some((m) => `repos/${m.mountSlug}` === cwdScope)
      ? "."
      : cwdScope;

  const sortedNodesForPicker = useMemo(() => {
    const rank = (status: string) => (status === "online" ? 0 : status === "draining" ? 1 : 2);
    return [...nodes].sort((a, b) => {
      if (a.id === defaultOnlineNodeId && b.id !== defaultOnlineNodeId) return -1;
      if (b.id === defaultOnlineNodeId && a.id !== defaultOnlineNodeId) return 1;
      const diff = rank(a.status) - rank(b.status);
      if (diff !== 0) return diff;
      return a.name.localeCompare(b.name);
    });
  }, [nodes, defaultOnlineNodeId]);

  // Clear explicit selection if the node was unpaired
  useEffect(() => {
    if (nodes.length > 0 && selectedNodeId && !nodes.some((n) => n.id === selectedNodeId)) {
      setSelectedNodeId("");
    }
  }, [selectedNodeId, nodes, setSelectedNodeId]);

  // Hydrate agent catalog for the active target machine when online
  useEffect(() => {
    if (!effectiveNodeId || !effectiveNode || effectiveNode.status !== "online") return;
    if (agentsByNode[effectiveNodeId]) return;
    void loadAgentsForNode(effectiveNodeId);
  }, [effectiveNodeId, effectiveNode, agentsByNode, loadAgentsForNode]);

  const isLoadingNodeAgents = Boolean(
    effectiveNodeId &&
      effectiveNode?.status === "online" &&
      loadingAgentsByNode[effectiveNodeId] &&
      !agentsByNode[effectiveNodeId],
  );

  const agents = useMemo(() => {
    if (effectiveNodeId && agentsByNode[effectiveNodeId]) {
      return agentsByNode[effectiveNodeId];
    }
    if (!effectiveNodeId || effectiveNodeId === defaultOnlineNodeId) {
      return globalAgents;
    }
    return [];
  }, [effectiveNodeId, agentsByNode, defaultOnlineNodeId, globalAgents]);

  // Strictly show ONLY configured & enabled providers and enabled profiles for the target machine
  const enabledProviders = useMemo(() => agents.filter((a) => a.configured && a.enabled), [agents]);
  const enabledProfiles = useMemo(
    () =>
      profiles.filter((p) => p.enabled && enabledProviders.some((prov) => prov.id === p.agentId)),
    [profiles, enabledProviders],
  );

  const isTargetNodeIncompatible = Boolean(
    effectiveNode && effectiveNode.status === "incompatible",
  );
  const isTargetNodeOffline = Boolean(
    (effectiveNode &&
      (effectiveNode.status === "offline" || effectiveNode.status === "incompatible")) ||
      (mode === "reply" && taskMachineMissing && !selectedNodeId),
  );
  const isTargetNodeDraining = Boolean(effectiveNode && effectiveNode.status === "draining");
  const baselineNodeId =
    mode === "reply" ? (targetNodeId ?? defaultOnlineNodeId) : defaultOnlineNodeId;
  const isExplicitlyTargeted = Boolean(
    selectedNodeId && baselineNodeId && selectedNodeId !== baselineNodeId,
  );
  // In reply mode, keep the toolbar pure by default (Device-as-Resource via @device delegation);
  // only reveal the device trigger in draft mode or when an explicit failover/handover is staged.
  const showNodeCapsule =
    nodes.length >= 2 && Boolean(effectiveNode) && (mode === "draft" || isExplicitlyTargeted);
  const alternativeOnlineNode = useMemo(
    () =>
      sortedNodesForPicker.find((n) => n.status === "online" && n.id !== effectiveNodeId) ?? null,
    [sortedNodesForPicker, effectiveNodeId],
  );

  const editorRef = useRef<ComposerEditorHandle | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const mountedRef = useRef(true);
  /**
   * Tracks repo slugs staged solely via `@repo` mentions so deleting the mention cleans up the chip.
   * Starts as "pending_insert" until Lexical commits the inserted token into `prompt`, preventing
   * premature pruning before `OnChangePlugin` fires.
   */
  const mentionStagedReposRef = useRef<Map<string, "pending_insert" | "synced">>(new Map());
  /**
   * Tracks `localId`s of attachments auto-cited on paste (1–2 pasted files) so deleting all inline
   * citations removes the chip, while a short soft-delete grace buffer preserves Undo / Cut+Paste.
   */
  const autoCitedAttachmentsRef = useRef<Map<string, AutoCitedAttachmentState>>(new Map());
  const softDeletedAttachmentsRef = useRef<
    Map<string, { item: ComposerAttachmentItem; timerId: number; originalIndex: number }>
  >(new Map());
  const [editorReferences, setEditorReferences] = useState<ComposerInlineReference[] | null>(null);
  const handleEditorChange = useCallback(
    (nextText: string, refs: ComposerInlineReference[]) => {
      setPrompt(nextText);
      setEditorReferences(refs);
    },
    [setPrompt],
  );
  const promptRef = useRef(prompt);
  promptRef.current = prompt;
  const attachmentsRef = useRef<ComposerAttachmentItem[]>([]);
  attachmentsRef.current = attachments;
  const activeUploadControllersRef = useRef<Map<string, AbortController>>(new Map());
  const pendingUploadQueueRef = useRef<
    Array<{ localId: string; file: File; source: AttachmentSource }>
  >([]);
  const maxAttachmentSizeMb = settings.maxAttachmentSizeMb ?? 100;
  const maxAttachmentBytes = maxAttachmentSizeMb * 1024 * 1024;
  const maxAttachmentsPerTurn = settings.maxAttachmentsPerTurn ?? 50;

  const finalizeSoftDeletedAttachment = useCallback((localId: string) => {
    const entry = softDeletedAttachmentsRef.current.get(localId);
    if (!entry) return;
    window.clearTimeout(entry.timerId);
    softDeletedAttachmentsRef.current.delete(localId);
    autoCitedAttachmentsRef.current.delete(localId);

    pendingUploadQueueRef.current = pendingUploadQueueRef.current.filter(
      (job) => job.localId !== localId,
    );
    const controller = activeUploadControllersRef.current.get(localId);
    if (controller) {
      controller.abort();
      activeUploadControllersRef.current.delete(localId);
    }
    if (entry.item.previewUrl) URL.revokeObjectURL(entry.item.previewUrl);
    deleteComposerRetryFile(localId);
    if (
      entry.item.record &&
      entry.item.record.taskId === null &&
      entry.item.record.runId === null
    ) {
      void vaelApi.discardAttachment(entry.item.record.id).catch(() => {});
    }
    queueMicrotask(() => pumpUploadQueueRef.current());
  }, []);

  const flushSoftDeletedAttachments = useCallback(() => {
    const entries = Array.from(softDeletedAttachmentsRef.current.values());
    if (entries.length === 0) return;
    const discardIds: string[] = [];
    const removedIds = new Set<string>();
    for (const entry of entries) {
      window.clearTimeout(entry.timerId);
      const { localId } = entry.item;
      removedIds.add(localId);
      autoCitedAttachmentsRef.current.delete(localId);
      const controller = activeUploadControllersRef.current.get(localId);
      if (controller) {
        controller.abort();
        activeUploadControllersRef.current.delete(localId);
      }
      if (entry.item.previewUrl) URL.revokeObjectURL(entry.item.previewUrl);
      deleteComposerRetryFile(localId);
      if (
        entry.item.record &&
        entry.item.record.taskId === null &&
        entry.item.record.runId === null
      ) {
        discardIds.push(entry.item.record.id);
      }
    }
    softDeletedAttachmentsRef.current.clear();
    pendingUploadQueueRef.current = pendingUploadQueueRef.current.filter(
      (job) => !removedIds.has(job.localId),
    );
    if (discardIds.length === 1 && discardIds[0]) {
      void vaelApi.discardAttachment(discardIds[0]).catch(() => {});
    } else if (discardIds.length > 1) {
      void vaelApi.discardAttachmentsBatch(discardIds).catch(() => {});
    }
  }, []);

  // Revoke local object URLs on unmount only for ephemeral (non-persisted) composers,
  // and flush any pending soft-deleted paste attachments when switching drafts or unmounting.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      autoCitedAttachmentsRef.current.clear();
      flushSoftDeletedAttachments();
      if (!draftKey) {
        revokeComposerAttachmentResources(attachmentsRef.current);
      }
    };
  }, [draftKey, flushSoftDeletedAttachments]);

  // Preload existing attachments when editing an earlier turn ("Edit from here")
  useEffect(() => {
    if (!prefillAttachments) return;
    autoCitedAttachmentsRef.current.clear();
    flushSoftDeletedAttachments();
    setAttachments((prev) => {
      revokeComposerAttachmentResources(prev);
      return prefillAttachments.map((rec) => ({
        localId: `prefill:${rec.id}`,
        name: rec.name,
        mimeType: rec.mimeType,
        sizeBytes: rec.sizeBytes,
        kind: rec.kind,
        source: rec.source,
        previewUrl: null,
        rawPastedText: null,
        lineCount: rec.lineCount ?? null,
        previewText: rec.previewText ?? null,
        status: "ready" as const,
        record: rec,
        error: null,
      }));
    });
    onPrefillAttachmentsConsumed?.();
  }, [
    prefillAttachments,
    onPrefillAttachmentsConsumed,
    setAttachments,
    flushSoftDeletedAttachments,
  ]);

  const applyAttachmentUpdate = useCallback(
    (updater: (prev: ComposerAttachmentItem[]) => ComposerAttachmentItem[]) => {
      if (draftKey) {
        updateComposerDraftAttachments(draftKey, updater);
      } else if (mountedRef.current) {
        setLocalAttachments(updater);
      }
    },
    [draftKey],
  );

  const pumpUploadQueueRef = useRef<() => void>(() => {});

  const startSingleUpload = useCallback(
    async (localId: string, file: File, source: AttachmentSource) => {
      const controller = new AbortController();
      activeUploadControllersRef.current.set(localId, controller);

      applyAttachmentUpdate((prev) =>
        prev.map((item) =>
          item.localId === localId
            ? { ...item, status: "uploading", progress: 1, error: null }
            : item,
        ),
      );

      try {
        const { attachment } = await vaelApi.uploadAttachment(file, {
          name: file.name || undefined,
          source,
          signal: controller.signal,
          onProgress: (pct) => {
            applyAttachmentUpdate((prev) =>
              prev.map((item) =>
                item.localId === localId && item.status === "uploading"
                  ? { ...item, progress: pct }
                  : item,
              ),
            );
          },
        });
        if (attachment.kind === "image" && attachment.mimeType !== "image/svg+xml") {
          seedAttachmentBlobUrl(attachment.id, file);
        }
        const softEntry = softDeletedAttachmentsRef.current.get(localId);
        if (softEntry) {
          softEntry.item = {
            ...softEntry.item,
            name: attachment.name,
            mimeType: attachment.mimeType,
            sizeBytes: attachment.sizeBytes,
            kind: attachment.kind,
            lineCount: attachment.lineCount ?? softEntry.item.lineCount,
            previewText: attachment.previewText ?? softEntry.item.previewText,
            status: "ready",
            progress: 100,
            record: attachment,
            error: null,
          };
        }
        applyAttachmentUpdate((prev) =>
          prev.map((item) =>
            item.localId === localId
              ? {
                  ...item,
                  name: attachment.name,
                  mimeType: attachment.mimeType,
                  sizeBytes: attachment.sizeBytes,
                  kind: attachment.kind,
                  lineCount: attachment.lineCount ?? item.lineCount,
                  previewText: attachment.previewText ?? item.previewText,
                  status: "ready",
                  progress: 100,
                  record: attachment,
                  error: null,
                }
              : item,
          ),
        );
        // Upgrade any inline `@loc_...` token in the Lexical editor to the durable `@att_...` ID
        if (mountedRef.current) {
          editorRef.current?.replaceReferenceRaw(
            `@${localId}`,
            `@${attachment.id}`,
            attachment.name,
          );
        }
      } catch (err) {
        const isAbort =
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === "AbortError") ||
          (err instanceof Error && err.name === "AbortError");
        if (!isAbort) {
          const message =
            err instanceof Error ? err.message : t("composer.attachments.uploadFailed");
          const softEntry = softDeletedAttachmentsRef.current.get(localId);
          if (softEntry) {
            softEntry.item = {
              ...softEntry.item,
              status: "error",
              progress: 0,
              error: message,
            };
          }
          applyAttachmentUpdate((prev) =>
            prev.map((item) =>
              item.localId === localId
                ? { ...item, status: "error", progress: 0, error: message }
                : item,
            ),
          );
        }
      } finally {
        activeUploadControllersRef.current.delete(localId);
        pumpUploadQueueRef.current();
      }
    },
    [applyAttachmentUpdate, t],
  );

  const pumpUploadQueue = useCallback(() => {
    while (
      activeUploadControllersRef.current.size < MAX_CONCURRENT_UPLOADS &&
      pendingUploadQueueRef.current.length > 0
    ) {
      const next = pendingUploadQueueRef.current.shift();
      if (!next) break;
      const stillPresent = attachmentsRef.current.some(
        (item) => item.localId === next.localId && item.status === "queued",
      );
      if (!stillPresent) continue;
      void startSingleUpload(next.localId, next.file, next.source);
    }
  }, [startSingleUpload]);

  pumpUploadQueueRef.current = pumpUploadQueue;

  const enqueueFiles = useCallback(
    (incoming: File[], source: AttachmentSource) => {
      if (incoming.length === 0) return;
      setError(null);

      // Deduplicate named files already staged with the exact same size
      const existingKeys = new Set(
        attachmentsRef.current
          .filter((a) => a.source !== "paste")
          .map((a) => `${a.name.toLowerCase()}:${a.sizeBytes}`),
      );
      const deduped: File[] = [];
      let skippedDuplicates = 0;
      for (const f of incoming) {
        const key = f.name ? `${f.name.toLowerCase()}:${f.size}` : "";
        if (source !== "paste" && key && existingKeys.has(key)) {
          skippedDuplicates += 1;
          continue;
        }
        if (key) existingKeys.add(key);
        deduped.push(f);
      }

      if (skippedDuplicates > 0) {
        toast.info(t("composer.attachments.skippedDuplicates", { count: skippedDuplicates }));
      }
      if (deduped.length === 0) return;

      const remainingSlots = Math.max(0, maxAttachmentsPerTurn - attachmentsRef.current.length);
      if (remainingSlots === 0) {
        setError(t("composer.attachments.maxPerTurn", { max: maxAttachmentsPerTurn }));
        return;
      }
      const accepted = deduped.slice(0, remainingSlots);
      if (deduped.length > remainingSlots) {
        setError(
          t("composer.attachments.partialLimit", {
            count: remainingSlots,
            max: maxAttachmentsPerTurn,
          }),
        );
      }

      const newItems: ComposerAttachmentItem[] = [];
      const toQueue: Array<{ localId: string; file: File; source: AttachmentSource }> = [];

      for (const file of accepted) {
        const localId = `loc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const isImage = file.type.startsWith("image/");
        const fallbackName = isImage
          ? `pasted-image.${file.type.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "png"}`
          : "attachment";
        const displayName = file.name && file.name.trim().length > 0 ? file.name : fallbackName;
        const normalizedFile =
          file.name && file.name.trim().length > 0
            ? file
            : new File([file], displayName, { type: file.type || "application/octet-stream" });
        const previewUrl =
          isImage && file.type !== "image/svg+xml" ? URL.createObjectURL(normalizedFile) : null;

        saveComposerRetryFile(localId, normalizedFile, source);

        const isEmpty = normalizedFile.size === 0;
        const isOversized = normalizedFile.size > maxAttachmentBytes;
        const preflightError = isEmpty
          ? t("composer.attachments.emptyFileError")
          : isOversized
            ? t("composer.attachments.exceedsSizeLimit", {
                maxMb: maxAttachmentSizeMb,
                size: formatAttachmentSize(normalizedFile.size),
              })
            : null;

        newItems.push({
          localId,
          name: displayName,
          mimeType: normalizedFile.type || "application/octet-stream",
          sizeBytes: normalizedFile.size,
          kind: isImage ? "image" : "file",
          source,
          previewUrl,
          rawPastedText: null,
          lineCount: null,
          previewText: null,
          status: preflightError ? "error" : "queued",
          progress: 0,
          record: null,
          error: preflightError,
        });

        if (!preflightError) {
          toQueue.push({ localId, file: normalizedFile, source });
        }
      }

      setAttachments((prev) => [...prev, ...newItems]);

      // Auto-cite 1–2 pasted screenshots/files directly at the cursor (t3-style inline binding)
      if (source === "paste" && newItems.length <= 2) {
        for (const item of newItems) {
          if (item.status === "error") continue;
          autoCitedAttachmentsRef.current.set(item.localId, "pending_insert");
          editorRef.current?.insertReferenceAtCursor({
            kind: "attachment",
            raw: `@${item.localId}`,
            sigil: "@",
            name: item.name,
            tooltip: `${item.name} (${formatAttachmentSize(item.sizeBytes)})`,
            attachmentKind: item.kind,
            attachmentMimeType: item.mimeType,
          });
        }
      }

      if (toQueue.length > 0) {
        pendingUploadQueueRef.current.push(...toQueue);
        // Pump on next microtask so `attachmentsRef.current` reflects newly queued items
        queueMicrotask(() => pumpUploadQueueRef.current());
      }
    },
    [maxAttachmentBytes, maxAttachmentSizeMb, maxAttachmentsPerTurn, setAttachments, setError, t],
  );

  const handlePasteFiles = useCallback(
    (files: File[]) => {
      enqueueFiles(files, "paste");
    },
    [enqueueFiles],
  );

  const handlePasteLongText = useCallback(
    (text: string, lineCount: number) => {
      setError(null);
      if (attachmentsRef.current.length >= maxAttachmentsPerTurn) {
        setError(t("composer.attachments.maxPerTurn", { max: maxAttachmentsPerTurn }));
        return;
      }
      const existingPastedCount = attachmentsRef.current.filter(
        (a) => a.source === "pasted_text",
      ).length;
      const filename =
        existingPastedCount === 0
          ? "pasted-text.txt"
          : `pasted-text-${existingPastedCount + 1}.txt`;
      const file = new File([text], filename, { type: "text/plain;charset=utf-8" });
      const localId = `loc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const previewText = text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .slice(0, 2)
        .join("\n")
        .slice(0, 180);

      saveComposerRetryFile(localId, file, "pasted_text");
      setAttachments((prev) => [
        ...prev,
        {
          localId,
          name: filename,
          mimeType: "text/plain",
          sizeBytes: file.size,
          kind: "file",
          source: "pasted_text",
          previewUrl: null,
          rawPastedText: text,
          lineCount,
          previewText: previewText || filename,
          status: "queued",
          progress: 0,
          record: null,
          error: null,
        },
      ]);
      pendingUploadQueueRef.current.push({ localId, file, source: "pasted_text" });
      queueMicrotask(() => pumpUploadQueueRef.current());
    },
    [maxAttachmentsPerTurn, setAttachments, setError, t],
  );

  const handleRemoveManyAttachments = useCallback(
    (localIds: string[]) => {
      if (localIds.length === 0) return;
      const idSet = new Set(localIds);
      const targets = attachmentsRef.current.filter((a) => idSet.has(a.localId));
      if (targets.length === 0) return;

      pendingUploadQueueRef.current = pendingUploadQueueRef.current.filter(
        (job) => !idSet.has(job.localId),
      );
      const discardIds: string[] = [];
      for (const target of targets) {
        autoCitedAttachmentsRef.current.delete(target.localId);
        const softEntry = softDeletedAttachmentsRef.current.get(target.localId);
        if (softEntry) {
          window.clearTimeout(softEntry.timerId);
          softDeletedAttachmentsRef.current.delete(target.localId);
        }
        const controller = activeUploadControllersRef.current.get(target.localId);
        if (controller) {
          controller.abort();
          activeUploadControllersRef.current.delete(target.localId);
        }
        if (target.previewUrl) URL.revokeObjectURL(target.previewUrl);
        deleteComposerRetryFile(target.localId);
        editorRef.current?.removeReferenceByRaw(`@${target.localId}`);
        if (target.record) {
          editorRef.current?.removeReferenceByRaw(`@${target.record.id}`);
          if (target.record.taskId === null && target.record.runId === null) {
            discardIds.push(target.record.id);
          }
        }
      }

      setAttachments((prev) => prev.filter((a) => !idSet.has(a.localId)));

      if (discardIds.length === 1 && discardIds[0]) {
        void vaelApi.discardAttachment(discardIds[0]).catch(() => {});
      } else if (discardIds.length > 1) {
        void vaelApi.discardAttachmentsBatch(discardIds).catch(() => {});
      }
      queueMicrotask(() => pumpUploadQueueRef.current());
    },
    [setAttachments],
  );

  const handleRemoveAttachment = useCallback(
    (localId: string) => {
      handleRemoveManyAttachments([localId]);
    },
    [handleRemoveManyAttachments],
  );

  const handleExpandPastedText = useCallback(
    (localId: string) => {
      const target = attachmentsRef.current.find((a) => a.localId === localId);
      if (!target || target.rawPastedText === null) return;
      editorRef.current?.insertText(target.rawPastedText);
      handleRemoveAttachment(localId);
    },
    [handleRemoveAttachment],
  );

  const handleRetryAttachment = useCallback(
    (localId: string) => {
      const saved = getComposerRetryFile(localId);
      if (!saved) return;
      if (saved.file.size > maxAttachmentBytes) {
        applyAttachmentUpdate((prev) =>
          prev.map((item) =>
            item.localId === localId
              ? {
                  ...item,
                  status: "error",
                  error: t("composer.attachments.exceedsSizeLimit", {
                    maxMb: maxAttachmentSizeMb,
                    size: formatAttachmentSize(saved.file.size),
                  }),
                }
              : item,
          ),
        );
        return;
      }
      applyAttachmentUpdate((prev) =>
        prev.map((item) =>
          item.localId === localId ? { ...item, status: "queued", progress: 0, error: null } : item,
        ),
      );
      pendingUploadQueueRef.current.push({
        localId,
        file: saved.file,
        source: saved.source,
      });
      queueMicrotask(() => pumpUploadQueueRef.current());
    },
    [applyAttachmentUpdate, maxAttachmentBytes, maxAttachmentSizeMb, t],
  );

  const handleRetryFailedAttachments = useCallback(() => {
    const failedIds = attachmentsRef.current
      .filter((a) => a.status === "error")
      .map((a) => a.localId);
    for (const id of failedIds) {
      handleRetryAttachment(id);
    }
  }, [handleRetryAttachment]);

  const handleCancelActiveUploads = useCallback(() => {
    const activeIds = attachmentsRef.current
      .filter((a) => a.status === "uploading" || a.status === "queued")
      .map((a) => a.localId);
    handleRemoveManyAttachments(activeIds);
  }, [handleRemoveManyAttachments]);

  const handleCiteAttachment = useCallback((item: ComposerAttachmentItem) => {
    const tokenId = item.record?.id ?? item.localId;
    editorRef.current?.insertReferenceAtCursor({
      kind: "attachment",
      raw: `@${tokenId}`,
      sigil: "@",
      name: item.name,
      tooltip: `${item.name} (${formatAttachmentSize(item.sizeBytes)})`,
      attachmentKind: item.kind,
      attachmentMimeType: item.mimeType,
    });
  }, []);

  useEffect(() => {
    if (preferredCwdScope) {
      setCwdScope(preferredCwdScope);
      focusIfFinePointer(editorRef.current);
    }
  }, [preferredCwdScope, setCwdScope]);

  const resolvedConfig = useMemo(
    () =>
      resolveComposerConfig({
        enabledProviders,
        defaultLeadAgentId: settings.defaultLeadAgentId,
        sticky: stickySelection,
        initialAgentId,
        initialModel,
        initialPermissionMode,
        initialReadOnly,
        initialProviderOptions,
        override: configOverride,
      }),
    [
      enabledProviders,
      settings.defaultLeadAgentId,
      stickySelection,
      initialAgentId,
      initialModel,
      initialPermissionMode,
      initialReadOnly,
      initialProviderOptions,
      configOverride,
    ],
  );

  const {
    selectedAgentId,
    activeProvider,
    selectedModel,
    permissionMode,
    readOnlyMode,
    optionValues,
    cleanedStickyOptions,
  } = resolvedConfig;

  // Self-heal stale/deprecated ACP option values cached in localStorage without touching composer state.
  useEffect(() => {
    if (!cleanedStickyOptions || !stickySelection) return;
    persistSticky({
      ...stickySelection,
      options: cleanedStickyOptions,
    });
  }, [cleanedStickyOptions, stickySelection, persistSticky]);

  // Clear transient live-permission feedback when the popover closes.
  useEffect(() => {
    if (!pickerOpen) {
      setLivePermNotice(null);
    }
  }, [pickerOpen]);

  useEffect(() => {
    if (mode === "draft") {
      focusIfFinePointer(editorRef.current);
    }
  }, [mode]);

  useEffect(() => {
    if (prefillPrompt) {
      setPrompt(prefillPrompt);
      editorRef.current?.setText(prefillPrompt);
      onPrefillConsumed?.();
      focusIfFinePointer(editorRef.current);
    }
  }, [prefillPrompt, onPrefillConsumed, setPrompt]);

  useEffect(() => {
    if (prefillRepos && prefillRepos.length > 0) {
      setSelectedRepos((prev) => Array.from(new Set([...prev, ...prefillRepos])));
      onPrefillReposConsumed?.();
      focusIfFinePointer(editorRef.current);
    }
  }, [prefillRepos, onPrefillReposConsumed, setSelectedRepos]);

  useEffect(() => {
    if (prefillNodeId && nodes.some((n) => n.id === prefillNodeId)) {
      setSelectedNodeId(prefillNodeId);
      setPendingSwitchRepo(null);
      setOpenBranchPickerSlug(null);
      setSelectedRepoBases((prev) =>
        pruneRepoBaseOverridesForNode(prev, prefillNodeId, repos, nodes),
      );
      onPrefillNodeConsumed?.();
    } else if (prefillNodeId && nodes.length > 0) {
      onPrefillNodeConsumed?.();
    }
  }, [prefillNodeId, nodes, repos, onPrefillNodeConsumed, setSelectedNodeId, setSelectedRepoBases]);

  function handleSelectTargetNode(nextNodeId: string) {
    setSelectedNodeId(nextNodeId);
    setPendingSwitchRepo(null);
    setOpenBranchPickerSlug(null);
    setSelectedRepoBases((prev) => pruneRepoBaseOverridesForNode(prev, nextNodeId, repos, nodes));
  }

  // Detect explicit device changes and verify whether the previously active provider/model is
  // actually ready on the newly targeted device — never silently swapping to a different model.
  useEffect(() => {
    if (!effectiveNodeId || isLoadingNodeAgents) return;
    const prev = prevNodeSelectionRef.current;

    if (prev && prev.nodeId !== effectiveNodeId) {
      const matchingProvider = enabledProviders.find((p) => p.id === prev.agentId) ?? null;
      const modelAvailable = Boolean(
        matchingProvider &&
          (prev.model === "default" ||
            matchingProvider.models.length === 0 ||
            matchingProvider.models.includes(prev.model)),
      );
      if (modelAvailable) {
        setPendingNodeModelChoice(null);
        prevNodeSelectionRef.current = {
          nodeId: effectiveNodeId,
          agentId: prev.agentId,
          model: prev.model,
          label: prev.label,
        };
      } else {
        setPendingNodeModelChoice({
          targetNodeId: effectiveNodeId,
          previousAgentId: prev.agentId,
          previousModel: prev.model,
          previousLabel: prev.label,
        });
      }
      return;
    }

    if (pendingNodeModelChoice) {
      if (pendingNodeModelChoice.targetNodeId !== effectiveNodeId) {
        setPendingNodeModelChoice(null);
        return;
      }
      const matchingProvider =
        enabledProviders.find((p) => p.id === pendingNodeModelChoice.previousAgentId) ?? null;
      const modelAvailable = Boolean(
        matchingProvider &&
          (pendingNodeModelChoice.previousModel === "default" ||
            matchingProvider.models.length === 0 ||
            matchingProvider.models.includes(pendingNodeModelChoice.previousModel)),
      );
      if (modelAvailable) {
        setPendingNodeModelChoice(null);
      }
      return;
    }

    if (activeProvider) {
      prevNodeSelectionRef.current = {
        nodeId: effectiveNodeId,
        agentId: activeProvider.id,
        model: selectedModel,
        label: resolveModelDisplayName(
          activeProvider,
          selectedModel,
          t("composer.model.providerDefault"),
        ),
      };
    }
  }, [
    effectiveNodeId,
    isLoadingNodeAgents,
    enabledProviders,
    activeProvider,
    selectedModel,
    pendingNodeModelChoice,
    t,
  ]);

  async function handleReconnectTargetNode() {
    if (!effectiveNode || reconnectingNode) return;
    setReconnectingNode(true);
    setError(null);
    try {
      await vaelApi.reconnectNode(effectiveNode.id);
      await refreshNodes();
      void loadAgentsForNode(effectiveNode.id, { force: true });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setReconnectingNode(false);
    }
  }

  const isProviderLocked = Boolean(selectedAgentId && !activeProvider);

  const promptCatalog = useMemo<PromptReferenceCatalog>(
    () => ({
      mountedRepos,
      repos,
      tasks,
      profiles: enabledProfiles,
      nodes,
      globalSkills,
      slashCommands: activeProvider?.commands ?? [],
      attachments: [
        ...attachments,
        ...Array.from(softDeletedAttachmentsRef.current.values(), (entry) => entry.item),
      ].map((a) => ({
        id: a.record?.id ?? null,
        localId: a.localId,
        name: a.name,
        kind: a.kind,
        mimeType: a.mimeType,
        sizeBytes: a.sizeBytes,
        workspaceRelPath: a.record?.workspaceRelPath ?? null,
      })),
    }),
    [
      mountedRepos,
      repos,
      tasks,
      enabledProfiles,
      nodes,
      globalSkills,
      activeProvider?.commands,
      attachments,
    ],
  );

  const citedAttachmentIds = useMemo(
    () =>
      editorReferences !== null
        ? extractCitedAttachmentIdsFromReferences(
            editorReferences,
            attachments.map((a) => ({ id: a.record?.id ?? null, localId: a.localId })),
          )
        : extractCitedAttachmentIds(
            prompt,
            attachments.map((a) => ({ id: a.record?.id ?? null, localId: a.localId })),
          ),
    [editorReferences, prompt, attachments],
  );

  // Sync rail tab & focus search when popover opens
  useEffect(() => {
    if (!pickerOpen) return;
    setModelSearch("");
    setHighlightedIdx(0);
    if (activeProvider) {
      setActiveRailTab(activeProvider.id);
    } else if (enabledProviders[0]) {
      setActiveRailTab(enabledProviders[0].id);
    }
    const raf = requestAnimationFrame(() => {
      focusIfFinePointer(searchInputRef.current);
    });
    return () => cancelAnimationFrame(raf);
  }, [pickerOpen, activeProvider, enabledProviders]);

  const railProvider = enabledProviders.find((a) => a.id === activeRailTab) ?? activeProvider;

  const nonModelConfigOptions = useMemo(() => {
    if (!activeProvider) return [];
    return activeProvider.configOptions.filter(
      (opt) => opt.category !== "model" && opt.id !== "model" && opt.options.length > 0,
    );
  }, [activeProvider]);

  const thinkingOption = useMemo(
    () => nonModelConfigOptions.find(isThinkingConfigOption) ?? null,
    [nonModelConfigOptions],
  );

  const modeOption = useMemo(
    () =>
      nonModelConfigOptions.find(
        (opt) => opt.id !== thinkingOption?.id && isModeConfigOption(opt),
      ) ?? null,
    [nonModelConfigOptions, thinkingOption],
  );

  const otherConfigOptions = useMemo(
    () =>
      nonModelConfigOptions.filter(
        (opt) => opt.id !== thinkingOption?.id && opt.id !== modeOption?.id,
      ),
    [nonModelConfigOptions, thinkingOption, modeOption],
  );

  const hasInspectorPane = Boolean(activeProvider) && nonModelConfigOptions.length > 0;

  // Resolve thinking level index & display name for outer capsule
  const activeThinkingValue = thinkingOption
    ? (optionValues[thinkingOption.id] ?? thinkingOption.currentValue)
    : null;
  const activeThinkingIndex = useMemo(() => {
    if (!thinkingOption || !activeThinkingValue) return 0;
    const idx = thinkingOption.options.findIndex((c) => c.value === activeThinkingValue);
    return Math.max(idx, 0);
  }, [thinkingOption, activeThinkingValue]);
  const activeThinkingChoice = thinkingOption?.options[activeThinkingIndex] ?? null;

  // Build normalized model list for the rail-selected provider
  const providerModelItems = useMemo<ModelListItem[]>(() => {
    if (!railProvider) return [];
    const modelOpt = railProvider.configOptions.find(
      (opt) => opt.category === "model" || opt.id === "model",
    );
    const metaBySlug = new Map((modelOpt?.options ?? []).map((choice) => [choice.value, choice]));
    const orderedSlugs: string[] = [];
    const seen = new Set<string>();
    const addSlug = (slug: string | null | undefined) => {
      if (!slug || seen.has(slug)) return;
      seen.add(slug);
      orderedSlugs.push(slug);
    };

    for (const m of railProvider.models) addSlug(m);
    if (orderedSlugs.length === 0) {
      addSlug(railProvider.defaultModel || "default");
    }
    if (railProvider.id === selectedAgentId && selectedModel) {
      addSlug(selectedModel);
    }

    return orderedSlugs.map((slug) => {
      const meta = metaBySlug.get(slug);
      const label =
        meta?.name?.trim() || (slug === "default" ? t("composer.model.providerDefault") : slug);
      return {
        value: slug,
        label,
        description: meta?.description ?? null,
        showSlug: label !== slug && slug !== "default",
      };
    });
  }, [railProvider, selectedAgentId, selectedModel, t]);

  const trimmedQuery = modelSearch.trim();
  const normalizedQuery = trimmedQuery.toLowerCase();

  const filteredModels = useMemo(() => {
    if (!normalizedQuery) return providerModelItems;
    return providerModelItems.filter(
      (item) =>
        item.label.toLowerCase().includes(normalizedQuery) ||
        item.value.toLowerCase().includes(normalizedQuery) ||
        (item.description?.toLowerCase().includes(normalizedQuery) ?? false),
    );
  }, [providerModelItems, normalizedQuery]);

  const canOfferCustomModel =
    Boolean(railProvider) &&
    Boolean(trimmedQuery) &&
    !providerModelItems.some(
      (item) =>
        item.value.toLowerCase() === normalizedQuery ||
        item.label.toLowerCase() === normalizedQuery,
    );

  // Clamp keyboard highlight index when search changes
  const totalVisibleChoices = filteredModels.length + (canOfferCustomModel ? 1 : 0);

  useEffect(() => {
    setHighlightedIdx((prev) =>
      totalVisibleChoices === 0 ? 0 : Math.max(0, Math.min(prev, totalVisibleChoices - 1)),
    );
  }, [totalVisibleChoices]);

  function handleSelectProviderModel(agent: AgentCatalogEntry, model: string, closeAfter = false) {
    setPendingNodeModelChoice(null);
    if (effectiveNodeId) {
      prevNodeSelectionRef.current = {
        nodeId: effectiveNodeId,
        agentId: agent.id,
        model,
        label: resolveModelDisplayName(agent, model, t("composer.model.providerDefault")),
      };
    }
    const sameAgent = agent.id === selectedAgentId;
    const nextOpts = reconcileAcpConfigOptions({
      availableOptions: agent.configOptions,
      sources: [sameAgent ? optionValues : null, agent.defaultOptions],
      includeCurrentDefaults: true,
    }).options;
    setConfigOverride((prev) =>
      sameAgent
        ? {
            ...prev,
            agentId: agent.id,
            model,
            readOnly: false,
            providerOptions: nextOpts,
          }
        : {
            agentId: agent.id,
            model,
            readOnly: false,
            providerOptions: nextOpts,
          },
    );
    persistSticky({
      agentId: agent.id,
      model,
      options: nextOpts,
    });
    if (closeAfter) {
      setPickerOpen(false);
    }
  }

  function handleRailProviderClick(agent: AgentCatalogEntry) {
    setActiveRailTab(agent.id);
    setModelSearch("");
    setHighlightedIdx(0);
    if (agent.id !== selectedAgentId) {
      const nextModel = agent.defaultModel || agent.models[0] || "default";
      handleSelectProviderModel(agent, nextModel, false);
    }
    focusIfFinePointer(searchInputRef.current);
  }

  async function handlePermissionChange(nextPerm: PermissionMode) {
    const isLiveRemoteRun = Boolean(activeRunId && !isOptimisticRunId(activeRunId));
    if (
      isLiveRemoteRun &&
      !activeRunPermissionLocked &&
      activeRunId &&
      onUpdateActiveRunPermissionMode
    ) {
      if (updatingLivePerm) return;
      setUpdatingLivePerm(true);
      setError(null);
      try {
        const res = await onUpdateActiveRunPermissionMode(activeRunId, nextPerm);
        setConfigOverride((prev) => {
          const next = { ...prev };
          delete next.permissionMode;
          delete next.readOnly;
          return next;
        });
        const feedback =
          res.autoApprovedCount > 0
            ? t("composer.permission.liveAppliedWithAutoApproved", { count: res.autoApprovedCount })
            : t("composer.permission.liveApplied", { mode: permissionMeta[nextPerm].shortLabel });
        setLivePermNotice({ runId: activeRunId, text: feedback });
        if (res.autoApprovedCount > 0) {
          toast.success(
            t("composer.permission.liveSwitchedToastTitle", {
              mode: permissionMeta[nextPerm].shortLabel,
            }),
            t("composer.permission.liveSwitchedToastBody", { count: res.autoApprovedCount }),
          );
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setUpdatingLivePerm(false);
      }
      return;
    }

    setConfigOverride((prev) => ({
      ...prev,
      readOnly: false,
      permissionMode: nextPerm,
    }));
  }

  function handleToggleReadOnly() {
    if (readOnlyMode) {
      setConfigOverride((prev) => {
        const next: ComposerConfigOverride = { ...prev, readOnly: false };
        delete next.permissionMode;
        return next;
      });
    } else {
      setConfigOverride((prev) => ({
        ...prev,
        readOnly: true,
      }));
    }
  }

  async function handleSaveCurrentAsPreset() {
    if (!activeProvider || !savePresetName.trim()) return;
    setSavingPreset(true);
    setError(null);
    try {
      const saved = await upsertProfile({
        name: savePresetName.trim(),
        description: savePresetUseFor.trim(),
        role: "worker",
        agentId: activeProvider.id,
        model: selectedModel || "default",
        providerOptions: { ...optionValues },
        permissionMode: readOnlyMode ? "ask" : permissionMode,
        readOnly: readOnlyMode,
        nodeTags: [],
        instructions: "",
        enabled: true,
      });
      setSavePresetOpen(false);
      setSavePresetName("");
      setSavePresetUseFor("");
      toast.success(
        t("composer.preset.savedToastTitle", { name: saved.name }),
        t("composer.preset.savedToastBody", { id: saved.id }),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingPreset(false);
    }
  }

  function handleOptionChange(configId: string, value: string) {
    const next = { ...optionValues, [configId]: value };
    setConfigOverride((prev) => ({
      ...prev,
      providerOptions: { ...(prev.providerOptions ?? {}), [configId]: value },
    }));
    if (activeProvider) {
      persistSticky({
        agentId: activeProvider.id,
        model: selectedModel,
        options: next,
      });
    }
  }

  function handlePickerKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    // Ctrl+1..9 quick select for visible models
    if (e.ctrlKey && !e.metaKey && !e.altKey && e.key >= "1" && e.key <= "9") {
      const slot = Number.parseInt(e.key, 10) - 1;
      if (railProvider) {
        const target = filteredModels[slot];
        if (target) {
          e.preventDefault();
          handleSelectProviderModel(railProvider, target.value, true);
        }
      }
      return;
    }

    if (e.key === "ArrowDown" && totalVisibleChoices > 0) {
      e.preventDefault();
      setHighlightedIdx((prev) => (prev + 1) % totalVisibleChoices);
      return;
    }

    if (e.key === "ArrowUp" && totalVisibleChoices > 0) {
      e.preventDefault();
      setHighlightedIdx((prev) => (prev - 1 + totalVisibleChoices) % totalVisibleChoices);
      return;
    }

    if (e.key === "Enter" && document.activeElement === searchInputRef.current) {
      e.preventDefault();
      if (!railProvider) return;
      const target = filteredModels[highlightedIdx];
      if (target) {
        handleSelectProviderModel(railProvider, target.value, true);
      } else if (canOfferCustomModel && trimmedQuery) {
        handleSelectProviderModel(railProvider, trimmedQuery, true);
      }
    }
  }

  function toggleInitialRepo(slug: string) {
    mentionStagedReposRef.current.delete(slug);
    setSelectedRepos((prev) =>
      prev.includes(slug) ? prev.filter((r) => r !== slug) : [...prev, slug],
    );
  }

  function addInitialRepos(slugs: string[], options?: { fromMention?: boolean }) {
    setSelectedRepos((prev) => {
      if (options?.fromMention) {
        for (const slug of slugs) {
          if (!prev.includes(slug)) {
            mentionStagedReposRef.current.set(slug, "pending_insert");
          }
        }
      } else {
        for (const slug of slugs) {
          mentionStagedReposRef.current.delete(slug);
        }
      }
      return Array.from(new Set([...prev, ...slugs]));
    });
  }

  // Bidirectional cleanup: when the user deletes an `@repo` mention in the editor that was
  // staged automatically by `@`, remove the corresponding staged chip as well.
  useEffect(() => {
    if (mode !== "draft" || mentionStagedReposRef.current.size === 0) return;
    const referencedSlugs = new Set<string>();
    if (editorReferences !== null) {
      for (const ref of editorReferences) {
        if (ref.kind === "repo") {
          referencedSlugs.add(ref.name);
        }
      }
    } else {
      for (const seg of tokenizePromptReferences(prompt, promptCatalog)) {
        if (seg.kind === "repo") {
          referencedSlugs.add(seg.name);
        }
      }
    }
    const removedSlugs: string[] = [];
    for (const [slug, state] of mentionStagedReposRef.current.entries()) {
      if (referencedSlugs.has(slug)) {
        if (state !== "synced") {
          mentionStagedReposRef.current.set(slug, "synced");
        }
      } else if (state === "synced") {
        mentionStagedReposRef.current.delete(slug);
        removedSlugs.push(slug);
      }
    }
    if (removedSlugs.length === 0) return;
    const removedSet = new Set(removedSlugs);
    setSelectedRepos((prev) => prev.filter((s) => !removedSet.has(s)));
    setSelectedRepoBases((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const s of removedSlugs) {
        if (s in next) {
          delete next[s];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [mode, editorReferences, prompt, promptCatalog, setSelectedRepos, setSelectedRepoBases]);

  // Bidirectional cleanup for paste auto-cited attachments: deleting all inline citations removes
  // the staged chip immediately while keeping a 5s soft-delete buffer so Undo / Cut+Paste restores it.
  useEffect(() => {
    const autoCitedMap = autoCitedAttachmentsRef.current;
    const softDeletedMap = softDeletedAttachmentsRef.current;
    if (autoCitedMap.size === 0 && softDeletedMap.size === 0) return;

    const plan = computeAttachmentCitationSync({
      prompt,
      editorReferences,
      activeAttachments: attachments.map((a) => ({
        localId: a.localId,
        recordId: a.record?.id ?? null,
      })),
      autoCitedMap,
      softDeletedAttachments: Array.from(softDeletedMap.values()).map(({ item }) => ({
        localId: item.localId,
        recordId: item.record?.id ?? null,
      })),
    });

    for (const localId of plan.pruneTrackedLocalIds) {
      autoCitedMap.delete(localId);
    }
    for (const localId of plan.markSynced) {
      autoCitedMap.set(localId, "synced");
    }

    if (plan.softDeleteLocalIds.length > 0) {
      const toSoftDelete = new Set(plan.softDeleteLocalIds);
      const currentList = attachmentsRef.current;
      const matched: Array<{ item: ComposerAttachmentItem; index: number }> = [];
      for (let i = 0; i < currentList.length; i += 1) {
        const item = currentList[i];
        if (item && toSoftDelete.has(item.localId)) {
          matched.push({ item, index: i });
        }
      }
      if (matched.length > 0) {
        for (const { item, index } of matched) {
          autoCitedMap.delete(item.localId);
          const existing = softDeletedMap.get(item.localId);
          if (existing) window.clearTimeout(existing.timerId);
          const timerId = window.setTimeout(() => {
            finalizeSoftDeletedAttachment(item.localId);
          }, 5_000);
          softDeletedMap.set(item.localId, { item, timerId, originalIndex: index });
        }
        setAttachments((prev) => prev.filter((a) => !toSoftDelete.has(a.localId)));
      }
    }

    if (plan.restoreLocalIds.length > 0) {
      const restoredEntries: Array<{ item: ComposerAttachmentItem; originalIndex: number }> = [];
      for (const localId of plan.restoreLocalIds) {
        const entry = softDeletedMap.get(localId);
        if (!entry) continue;
        window.clearTimeout(entry.timerId);
        softDeletedMap.delete(localId);
        autoCitedMap.set(localId, "synced");
        restoredEntries.push({ item: entry.item, originalIndex: entry.originalIndex });
      }
      if (restoredEntries.length > 0) {
        restoredEntries.sort((a, b) => a.originalIndex - b.originalIndex);
        setAttachments((prev) => {
          const existingIds = new Set(prev.map((a) => a.localId));
          const toAdd = restoredEntries.filter((entry) => !existingIds.has(entry.item.localId));
          if (toAdd.length === 0) return prev;
          const next = [...prev];
          for (const entry of toAdd) {
            const insertAt = Math.max(0, Math.min(entry.originalIndex, next.length));
            next.splice(insertAt, 0, entry.item);
          }
          return next;
        });
        for (const { item } of restoredEntries) {
          if (item.record && mountedRef.current) {
            editorRef.current?.replaceReferenceRaw(
              `@${item.localId}`,
              `@${item.record.id}`,
              item.record.name,
            );
          } else if (
            item.status === "queued" &&
            !activeUploadControllersRef.current.has(item.localId) &&
            !pendingUploadQueueRef.current.some((job) => job.localId === item.localId)
          ) {
            const saved = getComposerRetryFile(item.localId);
            if (saved) {
              pendingUploadQueueRef.current.push({
                localId: item.localId,
                file: saved.file,
                source: saved.source,
              });
            }
          }
        }
        queueMicrotask(() => pumpUploadQueueRef.current());
      }
    }
  }, [prompt, editorReferences, attachments, setAttachments, finalizeSoftDeletedAttachment]);

  const draftRelatedSuggestions = useMemo(() => {
    if (mode !== "draft") return [];
    const suggestions = computeRelatedRepoSuggestions(selectedRepos, repos, repoEdges, 2);
    if (nodes.length < 2 || !effectiveNodeId) return suggestions;
    return suggestions.filter(
      (sug) =>
        classifyRepoForMachine(sug.repo, effectiveNodeId, nodes).availability !==
        "other_local_only",
    );
  }, [mode, selectedRepos, repos, repoEdges, nodes, effectiveNodeId]);

  const triggerCandidates = useMemo<TriggerCandidate[]>(() => {
    if (!triggerState) return [];
    const q = triggerState.query.trim().toLowerCase();

    const buildSkillItems = (): TriggerCandidate[] => {
      const seen = new Set<string>();
      const repoSkillRanked: Array<{ rank: number; candidate: TriggerCandidate }> = [];
      for (const m of mountedRepos) {
        for (const s of m.discoveredSkills) {
          if (seen.has(s.namespacedName)) continue;
          seen.add(s.namespacedName);
          const rank = rankTriggerMatch(q, [s.namespacedName, s.name], [s.description]);
          if (rank === null) continue;
          repoSkillRanked.push({
            rank,
            candidate: {
              section: t("composer.trigger.section.workspaceSkills"),
              kind: "repo_skill",
              key: `rskill:${s.namespacedName}`,
              token: `$${s.namespacedName}`,
              title: s.namespacedName,
              subtitle: s.description || t("composer.trigger.skillFromRepo", { slug: m.mountSlug }),
              badge: t("composer.trigger.badge.repoSkill", { slug: m.mountSlug }),
            },
          });
        }
      }
      repoSkillRanked.sort((a, b) => a.rank - b.rank);

      const globalSkillRanked: Array<{ rank: number; candidate: TriggerCandidate }> = [];
      for (const gs of globalSkills) {
        if (seen.has(gs.name)) continue;
        seen.add(gs.name);
        const rank = rankTriggerMatch(q, [gs.name], [gs.description]);
        if (rank === null) continue;
        globalSkillRanked.push({
          rank,
          candidate: {
            section: t("composer.trigger.section.globalSkills"),
            kind: "global_skill",
            key: `gskill:${gs.name}`,
            token: `$${gs.name}`,
            title: gs.name,
            subtitle: gs.description || gs.rootLabel || t("composer.trigger.globalSkillFallback"),
            badge: t("composer.trigger.badge.global"),
          },
        });
      }
      globalSkillRanked.sort((a, b) => a.rank - b.rank);

      return [
        ...repoSkillRanked.map((entry) => entry.candidate),
        ...globalSkillRanked.map((entry) => entry.candidate),
      ];
    };

    if (triggerState.trigger === "$") {
      return buildSkillItems().slice(0, 12);
    }

    if (triggerState.trigger === "@") {
      const attachmentItems: TriggerCandidate[] = attachments
        .filter((a) => a.status !== "error")
        .map((a) => ({
          rank: rankTriggerMatch(q, [a.name]),
          attachment: a,
        }))
        .filter(
          (entry): entry is { rank: number; attachment: ComposerAttachmentItem } =>
            entry.rank !== null,
        )
        .sort((a, b) => a.rank - b.rank)
        .slice(0, 6)
        .map(({ attachment: a }) => ({
          section: t("composer.trigger.section.stagedAttachments"),
          kind: "attachment" as const,
          key: `att:${a.localId}`,
          token: `@${a.record?.id ?? a.localId}`,
          title: a.name,
          subtitle: t("composer.trigger.inlineCitationSub", {
            size: formatAttachmentSize(a.sizeBytes),
          }),
          badge:
            a.kind === "image"
              ? t("composer.trigger.badge.image")
              : t("composer.trigger.badge.file"),
          attachment: a,
        }));

      const repoItems: TriggerCandidate[] = repos
        .map((r) => {
          const rank = rankTriggerMatch(q, [r.slug, r.name]);
          if (rank === null) return null;
          const placement = classifyRepoPlacement(r, effectiveNodeId, nodes);
          const availabilityOrder =
            placement.placement === "local_checkout"
              ? 0
              : placement.placement === "bare_pool_cached"
                ? 1
                : placement.placement === "remote_unprovisioned"
                  ? 2
                  : 3;
          const locationNote =
            nodes.length >= 2 && effectiveNode
              ? placement.placement === "local_checkout"
                ? t("composer.trigger.badge.onMachine", { name: effectiveNode.name })
                : placement.placement === "bare_pool_cached"
                  ? t("composer.trigger.badge.cachedOnMachine", { name: effectiveNode.name })
                  : placement.placement === "remote_unprovisioned"
                    ? placement.primaryOwnerNode
                      ? t("composer.trigger.badge.onMachine", {
                          name: placement.primaryOwnerNode.name,
                        })
                      : t("composer.trigger.badge.remote")
                    : placement.primaryOwnerNode
                      ? t("composer.trigger.badge.onlyOnMachine", {
                          name: placement.primaryOwnerNode.name,
                        })
                      : t("composer.trigger.badge.repo")
              : t("composer.trigger.badge.repo");
          return {
            rank,
            order: availabilityOrder,
            candidate: {
              section: t("composer.trigger.section.repositories"),
              kind: "repo" as const,
              key: `repo:${r.id}`,
              token: `@${r.slug}`,
              title: `@${r.slug}`,
              subtitle: r.summary || r.defaultBranch,
              badge: locationNote,
              repoSlugs: [r.slug],
            },
          };
        })
        .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
        .sort((a, b) => (a.rank !== b.rank ? a.rank - b.rank : a.order - b.order))
        .map((item) => item.candidate);

      const taskItems: TriggerCandidate[] = tasks
        .filter((task) => !(mode === "reply" && selectedTaskId && task.id === selectedTaskId))
        .map((task) => ({
          rank: rankTriggerMatch(q, [task.title, task.id]),
          task,
        }))
        .filter((entry): entry is { rank: number; task: TaskDetail } => entry.rank !== null)
        .sort((a, b) => a.rank - b.rank)
        .slice(0, 5)
        .map(({ task }) => {
          const shortTitle =
            task.title.length > 48 ? `${task.title.slice(0, 47).trimEnd()}…` : task.title;
          return {
            section: t("composer.trigger.section.recentTasks"),
            kind: "task",
            key: `task:${task.id}`,
            token: `@${task.id}`,
            title: shortTitle,
            subtitle: task.id,
            badge: t("composer.trigger.taskStatus", { status: task.status }),
            taskTitle: shortTitle,
          };
        });

      const profileItems: TriggerCandidate[] = enabledProfiles
        .map((p) => ({
          rank: rankTriggerMatch(q, [p.name, p.id, p.model]),
          profile: p,
        }))
        .filter((entry): entry is { rank: number; profile: AgentProfile } => entry.rank !== null)
        .sort((a, b) => a.rank - b.rank)
        .map(({ profile: p }) => {
          const optVals = Object.values(p.providerOptions).filter(Boolean);
          const spec = [p.model === "default" ? p.agentId : p.model, ...optVals].join(" · ");
          return {
            section: t("composer.trigger.section.presets"),
            kind: "profile",
            key: `profile:${p.id}`,
            token: `@${p.id}`,
            title: p.name,
            subtitle: t("composer.trigger.delegateSub", { detail: p.description || spec }),
            badge: p.readOnly
              ? t("composer.trigger.badge.presetReadOnly")
              : t("composer.trigger.badge.preset"),
            profile: p,
          };
        });

      const machineItems: TriggerCandidate[] =
        nodes.length >= 2
          ? sortedNodesForPicker
              .filter((n) => n.status === "online" && n.id !== effectiveNodeId)
              .map((n) => ({
                rank: rankTriggerMatch(q, [n.name, n.id], [n.os, n.arch, ...n.tags]),
                node: n,
              }))
              .filter((entry): entry is { rank: number; node: NodeRecord } => entry.rank !== null)
              .sort((a, b) => a.rank - b.rank)
              .map(({ node: n }) => {
                const localCount = getNodeLocalRepoCount(n.id, repos);
                const platform = `${n.os} ${n.arch}`;
                const detail =
                  localCount > 0
                    ? `${platform} · ${t("common.units.repos", { count: localCount })}`
                    : platform;
                return {
                  section: t("composer.trigger.section.machines"),
                  kind: "machine",
                  key: `machine:${n.id}`,
                  token: `@${n.name}`,
                  title: `@${n.name}`,
                  subtitle: t("composer.trigger.delegateSub", { detail }),
                  badge: t("composer.trigger.badge.machine"),
                  node: n,
                };
              })
          : [];

      return [
        ...attachmentItems,
        ...repoItems,
        ...machineItems,
        ...profileItems,
        ...taskItems,
      ].slice(0, 14);
    }

    // "/" — Vael built-in commands + ACP native provider commands + Skills
    const builtinCommands: Array<{
      name: string;
      subtitle: string;
      action: NonNullable<TriggerCandidate["vaelAction"]>;
      available: boolean;
    }> = [
      {
        name: "model",
        subtitle: t("composer.trigger.cmd.model"),
        action: "model",
        available: enabledProviders.length > 0,
      },
      {
        name: "mount",
        subtitle:
          mode === "draft"
            ? t("composer.trigger.cmd.mountDraft")
            : t("composer.trigger.cmd.mountReply"),
        action: "mount",
        available: mode === "draft" ? repos.length > 0 : Boolean(onOpenMountPicker),
      },
      {
        name: "diff",
        subtitle: t("composer.trigger.cmd.diff"),
        action: "diff",
        available: mode === "reply" && Boolean(onToggleInspector),
      },
      {
        name: "new",
        subtitle: t("composer.trigger.cmd.new"),
        action: "new",
        available: mode === "reply",
      },
    ];

    const vaelCmdItems: TriggerCandidate[] = builtinCommands
      .filter((cmd) => cmd.available)
      .map((cmd) => ({
        rank: rankTriggerMatch(q, [cmd.name], [cmd.subtitle]),
        cmd,
      }))
      .filter(
        (entry): entry is { rank: number; cmd: (typeof builtinCommands)[number] } =>
          entry.rank !== null,
      )
      .sort((a, b) => a.rank - b.rank)
      .map(({ cmd }) => ({
        section: t("composer.trigger.section.brandCommands"),
        kind: "vael_cmd",
        key: `vcmd:${cmd.name}`,
        token: `/${cmd.name}`,
        title: `/${cmd.name}`,
        subtitle: cmd.subtitle,
        badge: BRAND.cli,
        vaelAction: cmd.action,
      }));

    const acpCmdItems: TriggerCandidate[] = (activeProvider?.commands ?? [])
      .map((cmd) => ({
        rank: rankTriggerMatch(q, [cmd.name], [cmd.description, cmd.inputHint ?? ""]),
        cmd,
      }))
      .filter((entry): entry is NonNullable<typeof entry> & { rank: number } => entry.rank !== null)
      .sort((a, b) => a.rank - b.rank)
      .map(({ cmd }) => ({
        section: t("composer.trigger.section.providerCommands", {
          provider: activeProvider?.name ?? t("composer.model.providerFallback"),
        }),
        kind: "acp_cmd",
        key: `acpcmd:${cmd.name}`,
        token: `/${cmd.name}`,
        title: cmd.inputHint ? `/${cmd.name} ${cmd.inputHint}` : `/${cmd.name}`,
        subtitle: cmd.description || t("composer.trigger.acpCmdFallback"),
        badge: "acp",
      }));

    const skillItems = buildSkillItems().slice(0, 6);
    return [...vaelCmdItems, ...acpCmdItems, ...skillItems].slice(0, 14);
  }, [
    triggerState,
    attachments,
    mountedRepos,
    globalSkills,
    repos,
    tasks,
    selectedTaskId,
    enabledProfiles,
    enabledProviders.length,
    activeProvider,
    mode,
    onOpenMountPicker,
    onToggleInspector,
    effectiveNodeId,
    effectiveNode,
    nodes,
    sortedNodesForPicker,
    t,
  ]);

  const handleTriggerChange = useCallback((match: ComposerTriggerMatch | null) => {
    setTriggerState((prev) => {
      if (!match && !prev) return prev;
      if (
        match &&
        prev &&
        match.trigger === prev.trigger &&
        match.query === prev.query &&
        match.nodeKey === prev.nodeKey &&
        match.startOffset === prev.startOffset &&
        match.endOffset === prev.endOffset
      ) {
        return prev;
      }
      return match;
    });
    if (match) {
      setTriggerIdx(0);
    }
  }, []);

  function applyTriggerCandidate(candidate: TriggerCandidate) {
    if (!triggerState) return;
    const currentMatch = triggerState;
    setTriggerState(null);

    if (candidate.kind === "vael_cmd" && candidate.vaelAction) {
      if (candidate.vaelAction === "model") {
        editorRef.current?.removeTrigger(currentMatch);
        setPickerOpen(true);
        return;
      }
      if (candidate.vaelAction === "mount") {
        editorRef.current?.removeTrigger(currentMatch);
        if (mode === "draft") {
          setRepoPickerOpen(true);
        } else {
          onOpenMountPicker?.();
        }
        return;
      }
      if (candidate.vaelAction === "diff") {
        editorRef.current?.removeTrigger(currentMatch);
        onToggleInspector?.();
        return;
      }
      if (candidate.vaelAction === "new") {
        editorRef.current?.clear();
        setPrompt("");
        openNewTaskDraft();
        return;
      }
    }

    if (candidate.kind === "attachment" && candidate.attachment) {
      const att = candidate.attachment;
      const tokenId = att.record?.id ?? att.localId;
      editorRef.current?.insertReference(currentMatch, {
        kind: "attachment",
        raw: `@${tokenId}`,
        sigil: "@",
        name: att.name,
        tooltip: `${att.name} (${formatAttachmentSize(att.sizeBytes)})`,
        attachmentKind: att.kind,
        attachmentMimeType: att.mimeType,
      });
      requestAnimationFrame(() => editorRef.current?.focus());
      return;
    }

    if (candidate.kind === "profile" && candidate.profile) {
      const p = candidate.profile;
      editorRef.current?.insertReference(currentMatch, {
        kind: "preset",
        raw: `@${p.id}`,
        sigil: "@",
        name: p.name,
        entityId: p.id,
        tooltip: p.description
          ? t("composer.trigger.presetTooltipWithDesc", {
              name: p.name,
              agentId: p.agentId,
              model: p.model,
              description: p.description,
            })
          : t("composer.trigger.presetTooltip", {
              name: p.name,
              agentId: p.agentId,
              model: p.model,
            }),
      });
      requestAnimationFrame(() => editorRef.current?.focus());
      return;
    }

    if (candidate.kind === "machine" && candidate.node) {
      const n = candidate.node;
      editorRef.current?.insertReference(currentMatch, {
        kind: "machine",
        raw: `@${n.name}`,
        sigil: "@",
        name: n.name,
        entityId: n.id,
        tooltip: t("composer.trigger.machineTooltip", {
          name: n.name,
          platform: `${n.os} ${n.arch}`,
        }),
      });
      requestAnimationFrame(() => editorRef.current?.focus());
      return;
    }

    const refKind: PromptReferenceKind =
      candidate.kind === "repo_skill" || candidate.kind === "global_skill"
        ? "skill"
        : candidate.kind === "repo"
          ? "repo"
          : candidate.kind === "task"
            ? "task"
            : "command";
    const sigil = (candidate.token[0] ?? "$") as "$" | "@" | "/";
    const name =
      candidate.kind === "task" && candidate.taskTitle
        ? candidate.taskTitle
        : candidate.token.slice(1);

    editorRef.current?.insertReference(currentMatch, {
      kind: refKind,
      raw: candidate.token,
      sigil,
      name,
      entityId: refKind === "task" || refKind === "skill" ? candidate.token.slice(1) : undefined,
      tooltip:
        candidate.kind === "task"
          ? `${candidate.title} (${candidate.token.slice(1)})`
          : candidate.subtitle,
    });

    if (candidate.kind === "repo" && candidate.repoSlugs) {
      if (mode === "draft") {
        // Never silently switch the target device on @mention; staging surfaces an explicit
        // 1-click switch banner when a repo only exists locally on another device.
        addInitialRepos(candidate.repoSlugs, { fromMention: true });
      } else if (mode === "reply") {
        const mountedSlugsOnNode = new Set(nodeMountedRepos.map((m) => m.mountSlug));
        if (candidate.repoSlugs.length === 1 && candidate.repoSlugs[0]) {
          const single = candidate.repoSlugs[0];
          if (mountedSlugsOnNode.has(single)) {
            setCwdScope(`repos/${single}`);
          } else if (onRequestMountRepo) {
            void onRequestMountRepo(single);
          }
        } else if (onRequestMountRepo) {
          for (const slug of candidate.repoSlugs) {
            if (!mountedSlugsOnNode.has(slug)) {
              void onRequestMountRepo(slug);
            }
          }
        }
      }
    }
  }

  async function submitMessage(
    intent: "default" | "queue" | "steer" = "default",
    source: SubmitTriggerSource = "pointer",
  ) {
    let normalizedPrompt = prompt.trim();
    for (const att of attachments) {
      if (att.record) {
        normalizedPrompt = rewriteInlineAttachmentToken(
          normalizedPrompt,
          att.localId,
          att.record.id,
        );
      }
    }
    const trimmed = normalizedPrompt;
    const hasUploading = attachments.some((a) => a.status === "uploading" || a.status === "queued");
    const hasFailed = attachments.some((a) => a.status === "error");
    const readyAttachments = attachments
      .filter((a): a is ComposerAttachmentItem & { record: AttachmentRecord } =>
        Boolean(a.status === "ready" && a.record),
      )
      .map((a) => a.record);
    const readyAttachmentIds = readyAttachments.map((a) => a.id);

    const isLiveRemoteRun = Boolean(activeRunId && !isOptimisticRunId(activeRunId));
    const resolvedAction: "send" | "queue" | "steer" = isLiveRemoteRun
      ? intent === "steer"
        ? "steer"
        : "queue"
      : "send";

    const targetSubmitHandler =
      resolvedAction === "steer"
        ? onSteerMessage
        : resolvedAction === "queue"
          ? onQueueMessage
          : onSubmit;

    if (
      (!trimmed && readyAttachmentIds.length === 0) ||
      hasUploading ||
      hasFailed ||
      !activeProvider ||
      awaitingExplicitModelChoice ||
      (activeRunId && isOptimisticRunId(activeRunId)) ||
      !targetSubmitHandler ||
      isTargetNodeOffline ||
      isTargetNodeDraining ||
      (mode === "draft" && incompatibleStagedRepos.length > 0) ||
      submitting ||
      busy
    ) {
      return;
    }

    const payload: ChatComposerSubmitPayload = {
      prompt: trimmed,
      attachmentIds: readyAttachmentIds,
      attachments: readyAttachments,
      references:
        editorReferences !== null ? buildPromptReferenceInputs(editorReferences) : undefined,
      agentId: activeProvider.id,
      model: selectedModel || "default",
      permissionMode: readOnlyMode ? "ask" : permissionMode,
      readOnly: readOnlyMode,
      providerOptions: optionValues,
      cwdScope: effectiveCwdScope,
      role: "lead",
      nodeId: effectiveNodeId || undefined,
      initialRepos: selectedRepos.map((slug) => {
        const override = selectedRepoBases[slug];
        const repo = repos.find((r) => r.slug === slug);
        const policy = resolveRepoMountPolicy({
          repo,
          targetNode: effectiveNode,
          targetNodeId: effectiveNodeId,
          nodes,
          tasks,
          defaultMountMode: settings.defaultMountMode,
          override,
        });
        const sanitizedMountMode: MountMode | undefined =
          override?.mountMode === "direct" && !policy.canEverUseDirect
            ? undefined
            : override?.mountMode;
        if (
          !override ||
          (!sanitizedMountMode && !override.baseRef && override.fetchRemote === undefined)
        ) {
          return slug;
        }
        return {
          repoRef: slug,
          mountMode: sanitizedMountMode,
          baseRef: sanitizedMountMode === "direct" ? undefined : override.baseRef,
          fetchRemote: override.fetchRemote,
        };
      }),
    };

    const dismissKeyboard = shouldDismissKeyboardOnSubmit(source);
    const clearOptions = { preserveFocus: !dismissKeyboard };
    setTriggerState(null);
    autoCitedAttachmentsRef.current.clear();
    flushSoftDeletedAttachments();

    if (optimisticClear && draftKey) {
      const targetDraftKey = draftKey;
      const snapshot = beginOptimisticComposerSubmit(targetDraftKey, {
        clearRepos: mode === "draft",
      });
      editorRef.current?.clear(clearOptions);
      if (mode === "draft") {
        mentionStagedReposRef.current.clear();
        setOpenBranchPickerSlug(null);
      }
      try {
        await targetSubmitHandler(payload);
        finalizeComposerSubmitSuccess(targetDraftKey, snapshot);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const { restored } = restoreComposerSubmitFailure(targetDraftKey, snapshot, message, {
          restoreRepos: mode === "draft",
        });
        if (restored && mountedRef.current) {
          editorRef.current?.setText(snapshot.prompt);
        }
      }
      return;
    }

    if (optimisticClear) {
      const snapshotPrompt = prompt;
      const snapshotAttachments = attachments;
      const snapshotRepos = selectedRepos;
      const snapshotRepoBases = selectedRepoBases;
      setLocalSubmitting(true);
      setLocalError(null);
      editorRef.current?.clear(clearOptions);
      setLocalPrompt("");
      setLocalAttachments([]);
      if (mode === "draft") {
        setLocalSelectedRepos([]);
        setLocalSelectedRepoBases({});
        setOpenBranchPickerSlug(null);
      }
      try {
        await targetSubmitHandler(payload);
        revokeComposerAttachmentResources(snapshotAttachments);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (mountedRef.current) {
          setLocalError(message);
          if (promptRef.current.length === 0 && attachmentsRef.current.length === 0) {
            setLocalPrompt(snapshotPrompt);
            setLocalAttachments(snapshotAttachments);
            editorRef.current?.setText(snapshotPrompt);
            if (mode === "draft") {
              setLocalSelectedRepos(snapshotRepos);
              setLocalSelectedRepoBases(snapshotRepoBases);
            }
          } else {
            revokeComposerAttachmentResources(snapshotAttachments);
          }
        } else {
          revokeComposerAttachmentResources(snapshotAttachments);
        }
      } finally {
        if (mountedRef.current) {
          setLocalSubmitting(false);
        }
      }
      return;
    }

    if (dismissKeyboard) {
      editorRef.current?.blur();
    }
    setSubmitting(true);
    setError(null);
    try {
      const outcome = await targetSubmitHandler(payload);
      if (outcome !== false && mountedRef.current) {
        editorRef.current?.clear(clearOptions);
        setPrompt("");
        revokeComposerAttachmentResources(attachments);
        setAttachments([]);
        if (mode === "draft") {
          setSelectedRepos([]);
          setSelectedRepoBases({});
          setOpenBranchPickerSlug(null);
        }
      }
    } catch (err) {
      if (mountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  }

  const latestNavHandlersRef = useRef({
    triggerCandidates,
    triggerIdx,
    applyTriggerCandidate,
    submitMessage,
  });
  latestNavHandlersRef.current = {
    triggerCandidates,
    triggerIdx,
    applyTriggerCandidate,
    submitMessage,
  };

  const handleTriggerNav = useCallback((action: "up" | "down" | "confirm" | "close") => {
    const {
      triggerCandidates: cands,
      triggerIdx: idx,
      applyTriggerCandidate: apply,
    } = latestNavHandlersRef.current;
    if (action === "close") {
      setTriggerState(null);
      return;
    }
    if (cands.length === 0) return;
    if (action === "down") {
      setTriggerIdx((prev) => (prev + 1) % cands.length);
      return;
    }
    if (action === "up") {
      setTriggerIdx((prev) => (prev - 1 + cands.length) % cands.length);
      return;
    }
    if (action === "confirm") {
      const chosen = cands[idx];
      if (chosen) apply(chosen);
    }
  }, []);

  const handleEditorSubmit = useCallback((intent?: "default" | "steer") => {
    void latestNavHandlersRef.current.submitMessage(intent ?? "default", "keyboard");
  }, []);

  const handleEditorBlur = useCallback(() => {
    // Delay close slightly so pointer click on a palette row succeeds
    setTimeout(() => setTriggerState(null), 120);
  }, []);

  const normalizedRepoSearch = repoSearch.trim().toLowerCase();
  const filteredReposForPicker = useMemo(
    () =>
      repos.filter(
        (r) =>
          !normalizedRepoSearch ||
          r.slug.toLowerCase().includes(normalizedRepoSearch) ||
          r.name.toLowerCase().includes(normalizedRepoSearch) ||
          r.summary.toLowerCase().includes(normalizedRepoSearch),
      ),
    [repos, normalizedRepoSearch],
  );

  const isolatedReposForPicker = useMemo(
    () => groupReposForMachineIsolation(filteredReposForPicker, effectiveNodeId, nodes),
    [filteredReposForPicker, effectiveNodeId, nodes],
  );

  const repoSummaryForNode = useMemo(
    () => summarizeReposForMachine(repos, effectiveNodeId, nodes),
    [repos, effectiveNodeId, nodes],
  );

  const incompatibleStagedRepos = useMemo(() => {
    if (mode !== "draft" || nodes.length < 2 || !effectiveNodeId) return [];
    const out: Array<{ slug: string; ownerNodeId: string; ownerNodeName: string }> = [];
    for (const slug of selectedRepos) {
      const repo = repos.find((r) => r.slug === slug);
      if (!repo) continue;
      const placement = classifyRepoPlacement(repo, effectiveNodeId, nodes);
      if (placement.placement === "other_machine_only" && placement.primaryOwnerNode) {
        out.push({
          slug,
          ownerNodeId: placement.primaryOwnerNode.id,
          ownerNodeName: placement.primaryOwnerNode.name,
        });
      }
    }
    return out;
  }, [mode, nodes, effectiveNodeId, selectedRepos, repos]);

  const unprovisionedCrossMachineRepos = useMemo(() => {
    if (mode !== "draft" || nodes.length < 2 || !effectiveNodeId) return [];
    const out: Array<{
      repo: RepoWithLocations;
      slug: string;
      ownerNodeId: string;
      ownerNodeName: string;
    }> = [];
    for (const slug of selectedRepos) {
      if (confirmedRemoteRepos[`${effectiveNodeId}:${slug}`]) continue;
      const repo = repos.find((r) => r.slug === slug);
      if (!repo) continue;
      const placement = classifyRepoPlacement(repo, effectiveNodeId, nodes);
      if (placement.placement === "remote_unprovisioned" && placement.primaryOwnerNode) {
        out.push({
          repo,
          slug,
          ownerNodeId: placement.primaryOwnerNode.id,
          ownerNodeName: placement.primaryOwnerNode.name,
        });
      }
    }
    return out;
  }, [mode, nodes, effectiveNodeId, selectedRepos, repos, confirmedRemoteRepos]);

  function confirmRemoteReposForCurrentNode(slugs: string[]) {
    if (!effectiveNodeId || slugs.length === 0) return;
    setConfirmedRemoteRepos((prev) => {
      const next = { ...prev };
      for (const slug of slugs) {
        next[`${effectiveNodeId}:${slug}`] = true;
      }
      return next;
    });
  }

  function openLinkRepoDialog(repo: RepoWithLocations) {
    setRepoPickerOpen(false);
    setPendingSwitchRepo(null);
    setOpenBranchPickerSlug(null);
    setLinkTargetRepo(repo);
    setAddRepoDialogOpen(true);
  }

  const awaitingExplicitModelChoice = Boolean(
    pendingNodeModelChoice &&
      pendingNodeModelChoice.targetNodeId === effectiveNodeId &&
      !isLoadingNodeAgents &&
      enabledProviders.length > 0,
  );
  const recommendedFallbackProvider = awaitingExplicitModelChoice
    ? (activeProvider ?? enabledProviders[0] ?? null)
    : null;
  const recommendedFallbackModel = recommendedFallbackProvider
    ? recommendedFallbackProvider.defaultModel || recommendedFallbackProvider.models[0] || "default"
    : "default";
  const recommendedFallbackLabel = recommendedFallbackProvider
    ? resolveModelDisplayName(
        recommendedFallbackProvider,
        recommendedFallbackModel,
        t("composer.model.providerDefault"),
      )
    : "";

  const capsuleModelLabel = awaitingExplicitModelChoice
    ? t("composer.model.chooseForMachine")
    : activeProvider
      ? resolveModelDisplayName(activeProvider, selectedModel, t("composer.model.providerDefault"))
      : isLoadingNodeAgents
        ? t("composer.model.loading")
        : isProviderLocked
          ? t("composer.model.providerDisabled", { id: selectedAgentId })
          : t("composer.model.select");

  const hasUploadingAttachments = attachments.some(
    (a) => a.status === "uploading" || a.status === "queued",
  );
  const hasErroredAttachments = attachments.some((a) => a.status === "error");
  const hasReadyAttachments = attachments.some((a) => a.status === "ready" && a.record !== null);
  const hasDraftContent = prompt.trim().length > 0 || hasReadyAttachments;
  const hasIncompatibleRepos = mode === "draft" && incompatibleStagedRepos.length > 0;
  const isOptimisticActiveRun = Boolean(activeRunId && isOptimisticRunId(activeRunId));
  const isLiveRemoteRun = Boolean(activeRunId && !isOptimisticActiveRun);
  const supportsQueueAndSteer = Boolean(mode === "reply" && onQueueMessage && onSteerMessage);
  const isApplePlatform = isApplePlatformDevice();
  const shortcutLabels = getSendShortcutLabels(sendShortcut, isApplePlatform);
  const canSend = Boolean(
    hasDraftContent &&
      !hasUploadingAttachments &&
      !hasErroredAttachments &&
      activeProvider &&
      !awaitingExplicitModelChoice &&
      !activeRunId &&
      !isTargetNodeOffline &&
      !isTargetNodeDraining &&
      !hasIncompatibleRepos &&
      !submitting &&
      !busy,
  );
  const canQueueOrSteer = Boolean(
    isLiveRemoteRun &&
      supportsQueueAndSteer &&
      hasDraftContent &&
      !hasUploadingAttachments &&
      !hasErroredAttachments &&
      activeProvider &&
      !awaitingExplicitModelChoice &&
      !isTargetNodeOffline &&
      !isTargetNodeDraining &&
      !submitting &&
      !busy,
  );
  const showLiveDraftActions = Boolean(isLiveRemoteRun && supportsQueueAndSteer && hasDraftContent);
  const showQueuedTray = mode === "reply" && queuedMessages.length > 0;
  const pausedReasonText =
    queuePausedReason === "run_failed"
      ? t("composer.queue.paused.runFailed")
      : queuePausedReason === "run_cancelled"
        ? t("composer.queue.paused.runCancelled")
        : queuePausedReason === "waiting_decision"
          ? t("composer.queue.paused.waitingDecision")
          : queuePausedReason === "waiting_children"
            ? t("composer.queue.paused.waitingChildren")
            : null;

  return (
    <div
      className={`${ws.composerAnchor} ${styles.composerContainer}`}
      data-docked={docked ? "true" : undefined}
    >
      {triggerState && (
        <div
          className={ws.mentionPopup}
          role="listbox"
          aria-label={t("composer.trigger.popupAria")}
        >
          <div className={ws.mentionHeader}>
            <span className={ws.mentionModeBadge}>
              <span className={ws.mentionTriggerChar}>{triggerState.trigger}</span>
              <span>
                {triggerState.trigger === "@"
                  ? t("composer.trigger.header.at")
                  : triggerState.trigger === "/"
                    ? t("composer.trigger.header.slash")
                    : t("composer.trigger.header.dollar")}
              </span>
            </span>
            <span className="mono" style={{ fontSize: 10 }}>
              ↑↓ · Enter · Esc
            </span>
          </div>

          {triggerCandidates.length === 0 ? (
            <div className={ws.mentionEmpty}>
              <span>
                {triggerState.trigger === "@"
                  ? repos.length === 0 && tasks.length === 0
                    ? t("composer.trigger.empty.noReposOrTasks")
                    : t("composer.trigger.empty.at")
                  : triggerState.trigger === "$"
                    ? t("composer.trigger.empty.skills")
                    : t("composer.trigger.empty.slash")}
              </span>
              {triggerState.trigger === "@" && repos.length === 0 && (
                <button
                  type="button"
                  className={ui.btn}
                  style={{ padding: "3px 8px", fontSize: 11.5 }}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    setTriggerState(null);
                    openSettings("repos");
                  }}
                >
                  {t("composer.trigger.openRepositories")}
                </button>
              )}
            </div>
          ) : (
            <div className={ws.mentionList}>
              {triggerCandidates.map((cand, idx) => {
                const prevSection = idx > 0 ? triggerCandidates[idx - 1]?.section : null;
                const showSectionHeader = cand.section !== prevSection;
                return (
                  <div key={cand.key}>
                    {showSectionHeader && <div className={ws.mentionSection}>{cand.section}</div>}
                    <button
                      type="button"
                      role="option"
                      aria-selected={idx === triggerIdx}
                      className={ws.mentionRow}
                      data-kind={
                        cand.kind === "profile"
                          ? "preset"
                          : cand.kind === "repo_skill" || cand.kind === "global_skill"
                            ? "skill"
                            : cand.kind
                      }
                      data-highlighted={idx === triggerIdx ? "true" : "false"}
                      onMouseEnter={() => setTriggerIdx(idx)}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        applyTriggerCandidate(cand);
                      }}
                    >
                      <span className={ws.mentionRowMain}>
                        {cand.kind === "repo" ? (
                          <FolderGit2 size={14} color="var(--ref-repo-fg)" />
                        ) : cand.kind === "task" ? (
                          <MessageSquare size={14} color="var(--ref-task-fg)" />
                        ) : cand.kind === "profile" ? (
                          <Layers size={14} color="var(--brand-gold)" />
                        ) : cand.kind === "machine" ? (
                          <Server size={13.5} color="var(--status-review)" />
                        ) : cand.kind === "repo_skill" || cand.kind === "global_skill" ? (
                          <Sparkles size={14} color="var(--ref-skill-prefix)" />
                        ) : (
                          <Terminal size={13} color="var(--ref-cmd-fg)" />
                        )}
                        <span className={ws.mentionRowText}>
                          <span className={`${ws.mentionRowTitle} mono`}>{cand.title}</span>
                          <span className={ws.mentionRowSub}>{cand.subtitle}</span>
                        </span>
                      </span>
                      <span className={ws.mentionKindTag}>{cand.badge}</span>
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      <CollapsibleMotion open={showQueuedTray}>
        <section
          className={styles.queuedTray}
          data-paused={queuePausedReason ? "true" : "false"}
          aria-label={t("composer.queue.trayAria")}
        >
          <div className={styles.queuedTrayHeader}>
            <span className={styles.queuedTrayTitle}>
              {pausedReasonText ??
                (queuedMessages.length === 1
                  ? t("composer.queue.titleSingle")
                  : t("composer.queue.titleCount", { count: queuedMessages.length }))}
            </span>
            <div className={styles.queuedTrayHeaderActions}>
              {queuePausedReason && onResumeQueue && (
                <button
                  type="button"
                  className={styles.queuedTrayHeaderBtn}
                  data-tone="brass"
                  disabled={queueActionBusyId !== null || isLiveRemoteRun}
                  onClick={async () => {
                    setQueueActionBusyId("resume");
                    try {
                      await onResumeQueue();
                    } catch (err) {
                      setError(err instanceof Error ? err.message : String(err));
                    } finally {
                      setQueueActionBusyId(null);
                    }
                  }}
                >
                  <Play size={10} />
                  <span>
                    {queueActionBusyId === "resume"
                      ? t("composer.actions.sending")
                      : t("composer.queue.sendNext")}
                  </span>
                </button>
              )}
              {(queuePausedReason || queuedMessages.length >= 2) && onClearQueuedMessages && (
                <button
                  type="button"
                  className={styles.queuedTrayHeaderBtn}
                  disabled={queueActionBusyId !== null}
                  onClick={async () => {
                    setQueueActionBusyId("clear");
                    try {
                      await onClearQueuedMessages();
                    } catch (err) {
                      setError(err instanceof Error ? err.message : String(err));
                    } finally {
                      setQueueActionBusyId(null);
                    }
                  }}
                >
                  {queuedMessages.length >= 2 && !queuePausedReason
                    ? t("composer.attachments.actions.clearAll")
                    : t("common.actions.clear")}
                </button>
              )}
            </div>
          </div>

          <div className={styles.queuedTrayList}>
            <AnimatePresence initial={false}>
              {queuedMessages.map((item, idx) => {
                const rowBusy = queueActionBusyId === item.id;
                const showModelDiff = Boolean(
                  item.model &&
                    item.model !== "default" &&
                    activeRunModel &&
                    item.model !== activeRunModel,
                );
                const attachmentCount = item.attachments?.length ?? 0;
                const displayPrompt =
                  item.prompt.trim().length > 0
                    ? item.prompt.trim().replace(/\s+/g, " ")
                    : attachmentCount > 0
                      ? t("composer.queue.attachedFiles", { count: attachmentCount })
                      : t("composer.queue.emptyMessage");
                return (
                  <m.div
                    key={item.id}
                    layout="position"
                    initial={{ opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: -4 }}
                    transition={VAEL_SPRING_SNAPPY}
                    className={styles.queuedRow}
                  >
                    <div className={styles.queuedRowMain}>
                      {queuedMessages.length >= 2 && (
                        <span className={styles.queuedIndex}>{idx + 1}</span>
                      )}
                      <span className={styles.queuedPromptText} title={item.prompt}>
                        {displayPrompt}
                      </span>
                      {attachmentCount > 0 && item.prompt.trim().length > 0 && (
                        <span className={styles.queuedMetaChip}>
                          <Paperclip size={10} />
                          <span>{attachmentCount}</span>
                        </span>
                      )}
                      {showModelDiff && (
                        <span
                          className={styles.queuedMetaChip}
                          title={t("composer.queue.modelTitle", { model: item.model })}
                        >
                          {item.profileId ?? item.model}
                        </span>
                      )}
                    </div>

                    <div className={styles.queuedRowActions}>
                      {onPromoteQueuedToSteer && (
                        <button
                          type="button"
                          className={styles.queuedActionBtn}
                          data-kind="steer"
                          disabled={queueActionBusyId !== null || isOptimisticActiveRun}
                          title={
                            isLiveRemoteRun
                              ? t("composer.queue.steerTitle")
                              : t("composer.queue.sendNowTitle")
                          }
                          onClick={async () => {
                            setQueueActionBusyId(item.id);
                            try {
                              await onPromoteQueuedToSteer(item.id);
                            } catch (err) {
                              setError(err instanceof Error ? err.message : String(err));
                            } finally {
                              setQueueActionBusyId(null);
                            }
                          }}
                        >
                          <CornerDownRight size={11} />
                          <span>
                            {rowBusy
                              ? "…"
                              : isLiveRemoteRun
                                ? t("composer.actions.steer")
                                : t("common.actions.send")}
                          </span>
                        </button>
                      )}
                      {onEditQueuedMessage && (
                        <button
                          type="button"
                          className={styles.queuedActionBtn}
                          data-kind="icon"
                          disabled={queueActionBusyId !== null}
                          aria-label={t("composer.queue.editAria")}
                          title={t("composer.queue.editTitle")}
                          onClick={async () => {
                            setQueueActionBusyId(item.id);
                            try {
                              await onEditQueuedMessage(item);
                              focusIfFinePointer(editorRef.current);
                            } catch (err) {
                              setError(err instanceof Error ? err.message : String(err));
                            } finally {
                              setQueueActionBusyId(null);
                            }
                          }}
                        >
                          <Pencil size={12} />
                        </button>
                      )}
                      {onDeleteQueuedMessage && (
                        <button
                          type="button"
                          className={styles.queuedActionBtn}
                          data-kind="icon"
                          disabled={queueActionBusyId !== null}
                          aria-label={t("composer.queue.removeAria")}
                          title={t("composer.queue.removeTitle")}
                          onClick={async () => {
                            setQueueActionBusyId(item.id);
                            try {
                              await onDeleteQueuedMessage(item.id);
                            } catch (err) {
                              setError(err instanceof Error ? err.message : String(err));
                            } finally {
                              setQueueActionBusyId(null);
                            }
                          }}
                        >
                          <X size={13} />
                        </button>
                      )}
                    </div>
                  </m.div>
                );
              })}
            </AnimatePresence>
          </div>
        </section>
      </CollapsibleMotion>

      <section
        className={`${styles.composerSurface} ${attStyles.composerDropHost}`}
        aria-label={t("composer.surfaceAria")}
        data-dragging={isDraggingFiles ? "true" : "false"}
        data-has-tray={showQueuedTray ? "true" : "false"}
        onDragEnter={(e) => {
          if (!e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          dragDepthRef.current += 1;
          setIsDraggingFiles(true);
        }}
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
        }}
        onDragLeave={(e) => {
          if (!e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
          if (dragDepthRef.current === 0) {
            setIsDraggingFiles(false);
          }
        }}
        onDrop={(e) => {
          if (!e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          dragDepthRef.current = 0;
          setIsDraggingFiles(false);
          void extractDroppedFiles(e.dataTransfer, maxAttachmentsPerTurn + 50).then(
            (droppedFiles) => {
              if (droppedFiles.length > 0) {
                enqueueFiles(droppedFiles, "upload");
              }
            },
          );
        }}
      >
        {isDraggingFiles && (
          <div className={attStyles.dropScrim} aria-hidden="true">
            <div className={attStyles.dropScrimFrame}>
              <span className={attStyles.dropScrimIcon}>
                <Paperclip size={15} />
              </span>
              <span className={attStyles.dropScrimText}>
                <span className={attStyles.dropScrimTitle}>{t("composer.dropScrim.title")}</span>
                <span className={attStyles.dropScrimHint}>{t("composer.dropScrim.hint")}</span>
              </span>
            </div>
          </div>
        )}
        {mode === "reply" && taskMachineMissing && !selectedNodeId ? (
          <div className={styles.composerBanner} data-tone="error">
            <span className={ui.row} style={{ gap: 6 }}>
              <AlertCircle size={14} color="var(--status-failed)" />
              {t("composer.banner.machineMissing")}
            </span>
            <span className={ui.row} style={{ gap: 6 }}>
              {alternativeOnlineNode && (
                <button
                  type="button"
                  className={ui.btn}
                  style={{ padding: "4px 10px", fontSize: 12 }}
                  onClick={() => handleSelectTargetNode(alternativeOnlineNode.id)}
                >
                  {t("composer.machine.switchTo", { name: alternativeOnlineNode.name })}
                </button>
              )}
              <button
                type="button"
                className={ui.btn}
                style={{ padding: "4px 10px", fontSize: 12 }}
                onClick={() => openSettings("nodes")}
              >
                {t("composer.banner.openMachines")}
              </button>
            </span>
          </div>
        ) : isTargetNodeOffline && effectiveNode ? (
          <div className={styles.composerBanner} data-tone="error">
            <span className={ui.row} style={{ gap: 6 }}>
              <AlertCircle size={14} color="var(--status-failed)" />
              {isTargetNodeIncompatible
                ? t("composer.banner.machineIncompatible", { name: effectiveNode.name })
                : mode === "draft"
                  ? t("composer.banner.machineOfflineDraft", { name: effectiveNode.name })
                  : t("composer.banner.machineOfflineReply", { name: effectiveNode.name })}
            </span>
            <span className={ui.row} style={{ gap: 6 }}>
              {alternativeOnlineNode && (
                <button
                  type="button"
                  className={ui.btn}
                  style={{ padding: "4px 10px", fontSize: 12 }}
                  onClick={() => handleSelectTargetNode(alternativeOnlineNode.id)}
                >
                  {t("composer.machine.switchTo", { name: alternativeOnlineNode.name })}
                </button>
              )}
              {!isTargetNodeIncompatible && effectiveNode.connectionMode === "hub_outbound" ? (
                <button
                  type="button"
                  className={ui.btn}
                  style={{ padding: "4px 10px", fontSize: 12 }}
                  disabled={reconnectingNode}
                  onClick={() => void handleReconnectTargetNode()}
                >
                  <RefreshCw size={12} />
                  <span>
                    {reconnectingNode
                      ? t("common.status.reconnecting")
                      : t("composer.banner.reconnect")}
                  </span>
                </button>
              ) : (
                <button
                  type="button"
                  className={ui.btn}
                  style={{ padding: "4px 10px", fontSize: 12 }}
                  onClick={() => openSettings("nodes")}
                >
                  {t("composer.banner.viewMachine")}
                </button>
              )}
            </span>
          </div>
        ) : isTargetNodeDraining && effectiveNode ? (
          <div className={styles.composerBanner}>
            <span className={ui.row} style={{ gap: 6 }}>
              <AlertCircle size={14} color="var(--brand-gold)" />
              {t("composer.banner.machineDraining", { name: effectiveNode.name })}
            </span>
            <span className={ui.row} style={{ gap: 6 }}>
              {alternativeOnlineNode && (
                <button
                  type="button"
                  className={ui.btn}
                  style={{ padding: "4px 10px", fontSize: 12 }}
                  onClick={() => handleSelectTargetNode(alternativeOnlineNode.id)}
                >
                  {t("composer.machine.switchTo", { name: alternativeOnlineNode.name })}
                </button>
              )}
              <button
                type="button"
                className={ui.btn}
                style={{ padding: "4px 10px", fontSize: 12 }}
                onClick={() => openSettings("nodes")}
              >
                {t("composer.banner.openMachines")}
              </button>
            </span>
          </div>
        ) : (
          bootstrapped &&
          !isLoadingNodeAgents &&
          enabledProviders.length === 0 && (
            <div className={styles.composerBanner}>
              <span className={ui.row} style={{ gap: 6 }}>
                <AlertCircle size={14} />
                {nodes.length >= 2 && effectiveNode
                  ? t("composer.banner.noProvidersOnMachine", { name: effectiveNode.name })
                  : t("composer.banner.noProviders")}
              </span>
              <button
                type="button"
                className={`${ui.btn} ${ui.btnPrimary}`}
                style={{ padding: "4px 10px", fontSize: 12 }}
                onClick={() =>
                  openSettings("providers", {
                    providerNodeId: effectiveNode?.id ?? null,
                  })
                }
              >
                {t("composer.banner.configureProviders")}
              </button>
            </div>
          )
        )}

        {awaitingExplicitModelChoice &&
          effectiveNode &&
          pendingNodeModelChoice &&
          recommendedFallbackProvider && (
            <div className={styles.composerBanner}>
              <span style={{ fontSize: 12 }}>
                {t("composer.banner.modelUnavailableOnMachine", {
                  machine: effectiveNode.name,
                  model: pendingNodeModelChoice.previousLabel,
                })}
              </span>
              <span className={ui.row} style={{ gap: 6 }}>
                <button
                  type="button"
                  className={ui.btn}
                  style={{ padding: "3px 9px", fontSize: 11.5 }}
                  onClick={() =>
                    handleSelectProviderModel(
                      recommendedFallbackProvider,
                      recommendedFallbackModel,
                      false,
                    )
                  }
                >
                  {t("composer.banner.useMachineModel", { model: recommendedFallbackLabel })}
                </button>
                <button
                  type="button"
                  className={`${ui.btn} ${ui.btnGhost}`}
                  style={{ padding: "3px 8px", fontSize: 11.5 }}
                  onClick={() => setPickerOpen(true)}
                >
                  {t("composer.model.select")}
                </button>
              </span>
            </div>
          )}

        {incompatibleStagedRepos.length > 0 &&
          effectiveNode &&
          (() => {
            const first = incompatibleStagedRepos[0];
            if (!first) return null;
            const uniqueOwners = new Set(incompatibleStagedRepos.map((item) => item.ownerNodeId));
            const sameOwner = uniqueOwners.size === 1;
            return (
              <div className={styles.composerBanner}>
                <span style={{ fontSize: 12 }}>
                  {incompatibleStagedRepos.length === 1
                    ? rich(
                        "composer.banner.incompatibleSingle",
                        { slug: first.slug, owner: first.ownerNodeName },
                        {
                          mono: (c) => <span className="mono">{c}</span>,
                          strong: (c) => <strong>{c}</strong>,
                        },
                      )
                    : sameOwner
                      ? rich(
                          "composer.banner.incompatibleSameOwner",
                          {
                            slug: first.slug,
                            count: incompatibleStagedRepos.length - 1,
                            owner: first.ownerNodeName,
                          },
                          {
                            mono: (c) => <span className="mono">{c}</span>,
                            strong: (c) => <strong>{c}</strong>,
                          },
                        )
                      : t("composer.banner.incompatibleMultiple", {
                          count: incompatibleStagedRepos.length,
                        })}
                </span>
                <span className={ui.row} style={{ gap: 6 }}>
                  {sameOwner && (
                    <button
                      type="button"
                      className={ui.btn}
                      style={{ padding: "3px 9px", fontSize: 11.5 }}
                      onClick={() => handleSelectTargetNode(first.ownerNodeId)}
                    >
                      {t("composer.machine.switchTo", { name: first.ownerNodeName })}
                    </button>
                  )}
                  <button
                    type="button"
                    className={`${ui.btn} ${ui.btnGhost}`}
                    style={{ padding: "3px 8px", fontSize: 11.5 }}
                    onClick={() => {
                      const incompatibleSet = new Set(incompatibleStagedRepos.map((i) => i.slug));
                      setSelectedRepos((prev) => prev.filter((slug) => !incompatibleSet.has(slug)));
                      setSelectedRepoBases((prev) => {
                        const next = { ...prev };
                        for (const slug of incompatibleSet) {
                          delete next[slug];
                        }
                        return next;
                      });
                    }}
                  >
                    {incompatibleStagedRepos.length > 1
                      ? t("composer.banner.removeIncompatible")
                      : t("common.actions.remove")}
                  </button>
                </span>
              </div>
            );
          })()}

        {incompatibleStagedRepos.length === 0 &&
          unprovisionedCrossMachineRepos.length > 0 &&
          effectiveNode &&
          (() => {
            const first = unprovisionedCrossMachineRepos[0];
            if (!first) return null;
            const uniqueOwners = new Set(
              unprovisionedCrossMachineRepos.map((item) => item.ownerNodeId),
            );
            const sameOwner = uniqueOwners.size === 1;
            const isSingle = unprovisionedCrossMachineRepos.length === 1;
            return (
              <div className={styles.composerBanner}>
                <span style={{ fontSize: 12 }}>
                  {isSingle
                    ? rich(
                        "composer.banner.unprovisionedSingle",
                        { slug: first.slug, machine: effectiveNode.name },
                        {
                          mono: (c) => <span className="mono">{c}</span>,
                          strong: (c) => <strong>{c}</strong>,
                        },
                      )
                    : rich(
                        "composer.banner.unprovisionedMultiple",
                        {
                          count: unprovisionedCrossMachineRepos.length,
                          machine: effectiveNode.name,
                        },
                        { strong: (c) => <strong>{c}</strong> },
                      )}
                </span>
                <span className={ui.row} style={{ gap: 6, flexWrap: "wrap" }}>
                  {sameOwner && (
                    <button
                      type="button"
                      className={ui.btn}
                      style={{ padding: "3px 9px", fontSize: 11.5 }}
                      onClick={() => handleSelectTargetNode(first.ownerNodeId)}
                    >
                      {t("composer.machine.switchTo", { name: first.ownerNodeName })}
                    </button>
                  )}
                  {isSingle && effectiveNode.status === "online" && (
                    <button
                      type="button"
                      className={ui.btn}
                      style={{ padding: "3px 9px", fontSize: 11.5 }}
                      onClick={() => openLinkRepoDialog(first.repo)}
                    >
                      {t("composer.repo.linkLocalFolder")}
                    </button>
                  )}
                  <button
                    type="button"
                    className={`${ui.btn} ${ui.btnGhost}`}
                    style={{ padding: "3px 6px", fontSize: 11.5 }}
                    aria-label={t("composer.banner.continueRemoteWorktree")}
                    title={t("composer.banner.continueRemoteWorktree")}
                    onClick={() =>
                      confirmRemoteReposForCurrentNode(
                        unprovisionedCrossMachineRepos.map((item) => item.slug),
                      )
                    }
                  >
                    <X size={12} />
                  </button>
                </span>
              </div>
            );
          })()}

        {isProviderLocked && enabledProviders.length > 0 && (
          <div className={styles.composerBanner}>
            <span>
              {rich(
                "composer.banner.providerLocked",
                { id: selectedAgentId },
                { mono: (c) => <span className="mono">{c}</span> },
              )}
            </span>
          </div>
        )}

        <ComposerAttachmentStrip
          items={attachments}
          citedIds={citedAttachmentIds}
          onRemove={handleRemoveAttachment}
          onRemoveMany={handleRemoveManyAttachments}
          onExpandPastedText={handleExpandPastedText}
          onRetry={handleRetryAttachment}
          onRetryFailed={handleRetryFailedAttachments}
          onCancelActive={handleCancelActiveUploads}
          onCite={handleCiteAttachment}
        />

        <ComposerEditor
          ref={editorRef}
          initialText={prompt}
          minRows={mode === "draft" && !isCompact ? 3 : 2}
          catalog={promptCatalog}
          triggerOpen={Boolean(triggerState && triggerCandidates.length > 0)}
          triggerVisible={Boolean(triggerState)}
          sendShortcut={sendShortcut}
          onChange={handleEditorChange}
          onReferencesInit={setEditorReferences}
          onTriggerChange={handleTriggerChange}
          onTriggerNav={handleTriggerNav}
          onSubmit={handleEditorSubmit}
          onBlur={handleEditorBlur}
          onPasteFiles={handlePasteFiles}
          onPasteLongText={handlePasteLongText}
          placeholder={
            mode === "draft"
              ? isCompact
                ? t("composer.placeholder.draftCompact")
                : t("composer.placeholder.draft")
              : isLiveRemoteRun && supportsQueueAndSteer
                ? isCompact
                  ? t("composer.placeholder.queueCompact")
                  : t("composer.placeholder.queueWithShortcuts", {
                      sendKey: shortcutLabels.sendKey,
                      steerKey: shortcutLabels.steerKey,
                    })
                : isCompact
                  ? t("composer.placeholder.replyCompact")
                  : t("composer.placeholder.reply")
          }
        />

        {mode === "draft" && selectedRepos.length > 0 && (
          <div className={ws.stagedRibbon}>
            {selectedRepos.map((slug) => (
              <StagedRepoChip
                key={slug}
                slug={slug}
                repo={repos.find((r) => r.slug === slug)}
                override={selectedRepoBases[slug]}
                effectiveNode={effectiveNode}
                effectiveNodeId={effectiveNodeId}
                nodes={nodes}
                tasks={tasks}
                settings={settings}
                open={openBranchPickerSlug === slug}
                onOpenChange={(nextOpen) => setOpenBranchPickerSlug(nextOpen ? slug : null)}
                onUpdateOverride={(nextOverride) => {
                  // Explicit branch or mount-mode customization promotes the repo to explicit staging.
                  mentionStagedReposRef.current.delete(slug);
                  setSelectedRepoBases((prev) => ({
                    ...prev,
                    [slug]: nextOverride,
                  }));
                }}
                onResetOverride={() =>
                  setSelectedRepoBases((prev) => {
                    const current = prev[slug];
                    if (!current?.mountMode) {
                      const next = { ...prev };
                      delete next[slug];
                      return next;
                    }
                    return {
                      ...prev,
                      [slug]: { mountMode: current.mountMode },
                    };
                  })
                }
                onRemove={() => {
                  toggleInitialRepo(slug);
                  setSelectedRepoBases((prev) => {
                    if (!(slug in prev)) return prev;
                    const next = { ...prev };
                    delete next[slug];
                    return next;
                  });
                  editorRef.current?.removeReference("repo", slug);
                }}
                onOpenTask={selectTask}
                onRefreshTasks={refreshTasks}
                onSwitchNode={handleSelectTargetNode}
                onLinkLocalFolder={openLinkRepoDialog}
              />
            ))}

            {draftRelatedSuggestions.map((sug) => (
              <button
                key={sug.repo.id}
                type="button"
                className={ws.ghostRepoChip}
                title={t("composer.repoPicker.addRelatedTitle", {
                  slug: sug.repo.slug,
                  reason: sug.badgeText,
                })}
                onClick={() => addInitialRepos([sug.repo.slug])}
              >
                <Plus size={11} />
                <span className="mono">{sug.repo.slug}</span>
                <span className={ws.ghostRepoMeta}>{sug.badgeText}</span>
              </button>
            ))}
          </div>
        )}

        {error && (
          <div style={{ padding: "0 14px 6px", fontSize: 12, color: "var(--status-failed)" }}>
            {error}
          </div>
        )}

        <div
          className={styles.composerFooter}
          data-live-actions={showLiveDraftActions ? "true" : "false"}
        >
          <div className={styles.composerControls}>
            {/* Unified Capsule Trigger + Adaptive Model Picker */}
            <AdaptiveOverlay.Root open={pickerOpen} onOpenChange={setPickerOpen}>
              <AdaptiveOverlay.Trigger
                className={styles.agentCapsule}
                data-attention={awaitingExplicitModelChoice ? "true" : undefined}
                disabled={enabledProviders.length === 0}
                aria-label={t("composer.modelPicker.triggerAria")}
              >
                <span className={styles.capsuleIdentity}>
                  <AgentIcon agent={activeProvider} size={15} showDegradedBadge />
                  <span className={styles.capsuleModel}>{capsuleModelLabel}</span>
                </span>

                {thinkingOption && activeThinkingChoice && (
                  <>
                    <span className={styles.capsuleDivider} aria-hidden="true" />
                    <span className={styles.capsuleEffort}>
                      <EffortSignalMeter
                        levelIndex={activeThinkingIndex}
                        totalLevels={thinkingOption.options.length}
                        size="sm"
                      />
                      <span className={styles.capsuleEffortLabel}>
                        {activeThinkingChoice.name || activeThinkingChoice.value}
                      </span>
                    </span>
                  </>
                )}

                {readOnlyMode ? (
                  <>
                    <span className={styles.capsuleDivider} aria-hidden="true" />
                    <span
                      className={styles.capsuleGuard}
                      data-kind="ro"
                      title={t("composer.permission.readOnlyTitle")}
                    >
                      <Lock size={11} />
                      <span>{t("composer.permission.readOnlyShort")}</span>
                    </span>
                  </>
                ) : activeProvider &&
                  (permissionMode === "ask" || permissionMode !== activeProvider.permissionMode) ? (
                  <>
                    <span className={styles.capsuleDivider} aria-hidden="true" />
                    <span
                      className={styles.capsuleGuard}
                      data-kind={permissionMode}
                      title={permissionMeta[permissionMode].description}
                    >
                      {permissionMode === "ask" ? (
                        <span className={styles.capsuleGuardDot} aria-hidden="true" />
                      ) : (
                        <Shield size={11} />
                      )}
                      <span>{permissionMeta[permissionMode].shortLabel}</span>
                    </span>
                  </>
                ) : null}

                <ChevronDown size={12} className={styles.capsuleChevron} />
              </AdaptiveOverlay.Trigger>

              <AdaptiveOverlay.Content
                title={t("composer.modelPicker.title")}
                side="top"
                align="start"
                sideOffset={8}
                className={styles.pickerPopup}
                data-columns={hasInspectorPane ? "3" : "2"}
                initialFocus={skipTouchInitialFocus}
                onKeyDown={handlePickerKeyDown}
              >
                <div className={styles.pickerBody}>
                  {/* Left Vertical Provider Icon Rail */}
                  <div
                    className={styles.providerRail}
                    role="tablist"
                    aria-label={t("composer.modelPicker.providersAria")}
                  >
                    <div className={styles.railProviders}>
                      {enabledProviders.map((agent) => {
                        const isTabActive = activeRailTab === agent.id;
                        return (
                          <button
                            key={agent.id}
                            type="button"
                            role="tab"
                            aria-selected={isTabActive}
                            className={styles.railBtn}
                            data-active={isTabActive ? "true" : "false"}
                            title={agent.name}
                            onClick={() => handleRailProviderClick(agent)}
                          >
                            <AgentIcon agent={agent} size={18} showDegradedBadge />
                          </button>
                        );
                      })}
                    </div>

                    <button
                      type="button"
                      className={`${styles.railBtn} ${styles.railSettingsBtn}`}
                      title={t("composer.modelPicker.manageProvidersTitle")}
                      onClick={() => {
                        setPickerOpen(false);
                        openSettings("providers", {
                          providerNodeId: effectiveNode?.id ?? null,
                        });
                      }}
                    >
                      <Settings2 size={15} />
                    </button>
                  </div>

                  {/* Center Column: Searchable Models */}
                  <div className={styles.modelColumn}>
                    <div className={styles.pickerSearchRow}>
                      <Search size={13} className={styles.pickerSearchIcon} />
                      <input
                        ref={searchInputRef}
                        type="text"
                        className={styles.pickerSearchInput}
                        placeholder={
                          railProvider?.name
                            ? t("composer.modelPicker.searchProviderPlaceholder", {
                                provider: railProvider.name,
                              })
                            : t("composer.modelPicker.searchModelsPlaceholder")
                        }
                        value={modelSearch}
                        onChange={(e) => {
                          setModelSearch(e.target.value);
                          setHighlightedIdx(0);
                        }}
                      />
                      {modelSearch && (
                        <button
                          type="button"
                          className={styles.pickerSearchClear}
                          aria-label={t("composer.modelPicker.clearSearchAria")}
                          onClick={() => {
                            setModelSearch("");
                            focusIfFinePointer(searchInputRef.current);
                          }}
                        >
                          <X size={12} />
                        </button>
                      )}
                    </div>

                    <div className={styles.modelList} role="listbox">
                      {filteredModels.length === 0 && !canOfferCustomModel ? (
                        <div className={styles.modelEmpty}>{t("composer.modelPicker.empty")}</div>
                      ) : (
                        filteredModels.map((item, idx) => {
                          const isSelected =
                            railProvider?.id === selectedAgentId && selectedModel === item.value;
                          const isHighlighted = idx === highlightedIdx;
                          return (
                            <button
                              key={item.value}
                              type="button"
                              role="option"
                              aria-selected={isSelected}
                              className={styles.modelRow}
                              data-selected={isSelected ? "true" : "false"}
                              data-highlighted={isHighlighted ? "true" : "false"}
                              title={item.description ?? item.value}
                              onMouseEnter={() => setHighlightedIdx(idx)}
                              onClick={() => {
                                if (!railProvider) return;
                                const shouldClose = isSelected || !hasInspectorPane;
                                handleSelectProviderModel(railProvider, item.value, shouldClose);
                              }}
                            >
                              <span className={styles.modelRowMain}>
                                <span className={styles.modelRowText}>
                                  <span className={styles.modelRowName}>{item.label}</span>
                                  {item.showSlug && (
                                    <span className={`${styles.modelRowSub} mono`}>
                                      {item.value}
                                    </span>
                                  )}
                                </span>
                              </span>
                              <span className={styles.modelRowMeta}>
                                {isSelected && <Check size={13} className={styles.modelCheck} />}
                                {idx < 9 && <kbd className={styles.shortcutKey}>^{idx + 1}</kbd>}
                              </span>
                            </button>
                          );
                        })
                      )}

                      {canOfferCustomModel && railProvider && (
                        <button
                          type="button"
                          className={`${styles.modelRow} ${styles.customModelRow}`}
                          data-highlighted={
                            highlightedIdx === filteredModels.length ? "true" : "false"
                          }
                          onMouseEnter={() => setHighlightedIdx(filteredModels.length)}
                          onClick={() => {
                            handleSelectProviderModel(railProvider, trimmedQuery, true);
                          }}
                        >
                          <span className={styles.modelRowMain}>
                            <Plus size={13} color="var(--accent-interactive)" />
                            <span className={styles.modelRowName}>
                              {rich(
                                "composer.modelPicker.useCustomModel",
                                { query: trimmedQuery },
                                { mono: (c) => <span className="mono">{c}</span> },
                              )}
                            </span>
                          </span>
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Right Column: Thinking Level Detent Slider & ACP Session Mode */}
                  {hasInspectorPane && (
                    <div className={styles.inspectorColumn}>
                      {thinkingOption && (
                        <div className={styles.inspectorSection}>
                          <ThinkingEffortSlider
                            option={thinkingOption}
                            value={optionValues[thinkingOption.id] ?? thinkingOption.currentValue}
                            onChange={(val) => handleOptionChange(thinkingOption.id, val)}
                          />
                        </div>
                      )}

                      {modeOption && (
                        <div className={styles.inspectorSection}>
                          <div className={styles.inspectorHeader}>
                            <span className={styles.inspectorTitle}>{modeOption.name}</span>
                            <span className={styles.inspectorTag}>ACP</span>
                          </div>
                          {modeOption.options.length <= 3 ? (
                            <div className={styles.modeSegmented}>
                              {modeOption.options.map((ch) => {
                                const active =
                                  (optionValues[modeOption.id] ?? modeOption.currentValue) ===
                                  ch.value;
                                return (
                                  <button
                                    key={ch.value}
                                    type="button"
                                    aria-pressed={active}
                                    className={styles.modeSegmentBtn}
                                    data-active={active ? "true" : "false"}
                                    title={ch.description ?? ch.name}
                                    onClick={() => handleOptionChange(modeOption.id, ch.value)}
                                  >
                                    {ch.name || ch.value}
                                  </button>
                                );
                              })}
                            </div>
                          ) : (
                            <div className={styles.modeList}>
                              {modeOption.options.map((ch) => {
                                const active =
                                  (optionValues[modeOption.id] ?? modeOption.currentValue) ===
                                  ch.value;
                                return (
                                  <button
                                    key={ch.value}
                                    type="button"
                                    className={styles.modeListRow}
                                    data-active={active ? "true" : "false"}
                                    title={ch.description ?? ch.name}
                                    onClick={() => handleOptionChange(modeOption.id, ch.value)}
                                  >
                                    <span>{ch.name || ch.value}</span>
                                    {active && <Check size={12} className={styles.modelCheck} />}
                                  </button>
                                );
                              })}
                            </div>
                          )}
                          <div className={styles.acpModeCaption}>
                            {readOnlyMode
                              ? t("composer.modelPicker.modeCaption.readOnly")
                              : permissionMode === "full_auto" &&
                                  (optionValues[modeOption.id] ?? modeOption.currentValue) !==
                                    "plan"
                                ? t("composer.modelPicker.modeCaption.fullAuto")
                                : (optionValues[modeOption.id] ?? modeOption.currentValue) ===
                                    "plan"
                                  ? t("composer.modelPicker.modeCaption.plan")
                                  : t("composer.modelPicker.modeCaption.approvalMayPrompt", {
                                      mode: permissionMeta[permissionMode].shortLabel,
                                    })}
                          </div>
                        </div>
                      )}

                      {otherConfigOptions.map((opt) => (
                        <div key={opt.id} className={styles.inspectorSection}>
                          <div className={styles.inspectorHeader}>
                            <span className={styles.inspectorTitle}>{opt.name}</span>
                            {opt.category && (
                              <span className={styles.inspectorTag}>{opt.category}</span>
                            )}
                          </div>
                          {opt.options.length <= 3 ? (
                            <div className={styles.modeSegmented}>
                              {opt.options.map((ch) => {
                                const active =
                                  (optionValues[opt.id] ?? opt.currentValue) === ch.value;
                                return (
                                  <button
                                    key={ch.value}
                                    type="button"
                                    aria-pressed={active}
                                    className={styles.modeSegmentBtn}
                                    data-active={active ? "true" : "false"}
                                    title={ch.description ?? ch.name}
                                    onClick={() => handleOptionChange(opt.id, ch.value)}
                                  >
                                    {ch.name || ch.value}
                                  </button>
                                );
                              })}
                            </div>
                          ) : (
                            <div className={styles.modeList}>
                              {opt.options.map((ch) => {
                                const active =
                                  (optionValues[opt.id] ?? opt.currentValue) === ch.value;
                                return (
                                  <button
                                    key={ch.value}
                                    type="button"
                                    className={styles.modeListRow}
                                    data-active={active ? "true" : "false"}
                                    onClick={() => handleOptionChange(opt.id, ch.value)}
                                  >
                                    <span>{ch.name || ch.value}</span>
                                    {active && <Check size={12} className={styles.modelCheck} />}
                                  </button>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Popover Bottom Utility Bar: Vael Tool Approval + Secondary Context */}
                <div className={styles.pickerFooter}>
                  <div className={styles.pickerFooterMain}>
                    <div className={styles.approvalGroup}>
                      <span className={styles.approvalLabel}>
                        <Shield size={12} />
                        {t("composer.permission.approvalLabel")}
                      </span>
                      <div className={styles.approvalPills}>
                        <button
                          type="button"
                          aria-pressed={readOnlyMode}
                          className={styles.approvalBtn}
                          data-kind="ro"
                          data-active={readOnlyMode ? "true" : "false"}
                          disabled={updatingLivePerm}
                          title={t("composer.permission.readOnlyTitle")}
                          onClick={handleToggleReadOnly}
                        >
                          <Lock size={10} /> {t("composer.permission.readOnly")}
                        </button>
                        {(["ask", "auto_edits", "full_auto"] as PermissionMode[]).map((m) => {
                          const active = !readOnlyMode && permissionMode === m;
                          return (
                            <button
                              key={m}
                              type="button"
                              aria-pressed={active}
                              className={styles.approvalBtn}
                              data-kind={m}
                              data-active={active ? "true" : "false"}
                              disabled={updatingLivePerm}
                              title={permissionMeta[m].description}
                              onClick={() => void handlePermissionChange(m)}
                            >
                              {m === "ask" && (
                                <span className={styles.approvalBtnDot} aria-hidden="true" />
                              )}
                              {permissionMeta[m].shortLabel}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className={styles.pickerFooterRight}>
                      {activeProvider && (
                        <button
                          type="button"
                          className={styles.savePresetTrigger}
                          title={t("composer.preset.saveTitle")}
                          onClick={() => {
                            setSavePresetOpen((v) => !v);
                            if (!savePresetName) {
                              const resolvedName = resolveModelDisplayName(
                                activeProvider,
                                selectedModel,
                                t("composer.model.providerDefault"),
                              );
                              setSavePresetName(
                                readOnlyMode
                                  ? t("composer.preset.defaultNameReadOnly", {
                                      model: resolvedName,
                                    })
                                  : resolvedName,
                              );
                            }
                          }}
                        >
                          <Plus size={11} /> {t("composer.preset.saveButton")}
                        </button>
                      )}
                    </div>
                  </div>

                  {(() => {
                    const isLiveRemoteRun = Boolean(activeRunId && !isOptimisticRunId(activeRunId));
                    const hasPermOverride =
                      configOverride.permissionMode !== undefined ||
                      configOverride.readOnly !== undefined;
                    const visibleLivePermNotice =
                      livePermNotice && livePermNotice.runId === activeRunId
                        ? livePermNotice.text
                        : null;
                    if (visibleLivePermNotice) {
                      return (
                        <div className={styles.pickerFooterScope} data-tone="ok">
                          <span className={styles.scopeStatus}>
                            <Check size={11} />
                            <span>{visibleLivePermNotice}</span>
                          </span>
                        </div>
                      );
                    }
                    if (isLiveRemoteRun && onUpdateActiveRunPermissionMode) {
                      return (
                        <div
                          className={styles.pickerFooterScope}
                          data-tone={activeRunPermissionLocked ? "muted" : "live"}
                        >
                          <span className={styles.scopeStatus}>
                            {activeRunPermissionLocked ? (
                              <>
                                <Lock size={10} />
                                <span>{t("composer.permission.liveReadOnlyLocked")}</span>
                              </>
                            ) : (
                              <>
                                <span className={styles.scopeLiveDot} aria-hidden="true" />
                                <span>{t("composer.permission.liveAppliesImmediately")}</span>
                              </>
                            )}
                          </span>
                        </div>
                      );
                    }
                    if (activeProvider && hasPermOverride) {
                      return (
                        <div className={styles.pickerFooterScope} data-tone="muted">
                          <span className={styles.scopeStatus}>
                            {t("composer.permission.providerDefault", {
                              mode: permissionMeta[activeProvider.permissionMode].shortLabel,
                            })}
                          </span>
                          <button
                            type="button"
                            className={styles.scopeResetBtn}
                            onClick={() =>
                              setConfigOverride((prev) => {
                                const next = { ...prev };
                                delete next.permissionMode;
                                delete next.readOnly;
                                return next;
                              })
                            }
                          >
                            {t("common.actions.reset")}
                          </button>
                        </div>
                      );
                    }
                    return null;
                  })()}
                </div>

                {savePresetOpen && activeProvider && (
                  <div className={styles.savePresetBar}>
                    <input
                      type="text"
                      className={styles.savePresetInput}
                      placeholder={t("composer.preset.namePlaceholder")}
                      value={savePresetName}
                      onChange={(e) => setSavePresetName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void handleSaveCurrentAsPreset();
                        } else if (e.key === "Escape") {
                          e.stopPropagation();
                          setSavePresetOpen(false);
                        }
                      }}
                    />
                    <input
                      type="text"
                      className={styles.savePresetInput}
                      placeholder={t("composer.preset.useForPlaceholder")}
                      value={savePresetUseFor}
                      onChange={(e) => setSavePresetUseFor(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void handleSaveCurrentAsPreset();
                        } else if (e.key === "Escape") {
                          e.stopPropagation();
                          setSavePresetOpen(false);
                        }
                      }}
                    />
                    <button
                      type="button"
                      className={`${ui.btn} ${ui.btnPrimary}`}
                      style={{ padding: "4px 10px", fontSize: 11.5 }}
                      disabled={savingPreset || !savePresetName.trim()}
                      onClick={() => void handleSaveCurrentAsPreset()}
                    >
                      {savingPreset ? t("common.status.saving") : t("common.actions.save")}
                    </button>
                  </div>
                )}
              </AdaptiveOverlay.Content>
            </AdaptiveOverlay.Root>

            {/* Quiet Task Context Trigger: Auto repos (draft) or CWD scope (reply) */}
            {mode === "draft" && repos.length === 0 && (
              <button
                type="button"
                className={styles.contextTrigger}
                onClick={() => setAddRepoDialogOpen(true)}
              >
                <FolderPlus size={12} />
                <span>{t("composer.repoPicker.addRepo")}</span>
              </button>
            )}

            {mode === "draft" && repos.length > 0 && (
              <AdaptiveOverlay.Root
                open={repoPickerOpen}
                onOpenChange={(open) => {
                  setRepoPickerOpen(open);
                  if (!open) {
                    setRepoSearch("");
                    setPendingSwitchRepo(null);
                  }
                }}
              >
                <AdaptiveOverlay.Trigger
                  className={styles.contextTrigger}
                  title={formatDraftRepoTriggerTitleLocalized(
                    repoSummaryForNode,
                    effectiveNode?.name ?? null,
                    selectedRepos.length,
                    nodes.length >= 2,
                    t,
                    format,
                  )}
                >
                  {nodes.length >= 2 &&
                  selectedRepos.length === 0 &&
                  repoSummaryForNode.availableCount === 0 ? (
                    <FolderPlus size={12} />
                  ) : (
                    <FolderGit2 size={12} />
                  )}
                  <span>
                    {formatDraftRepoTriggerLabelLocalized(
                      repoSummaryForNode,
                      selectedRepos.length,
                      nodes.length >= 2,
                      t,
                    )}
                  </span>
                  <ChevronDown size={11} style={{ opacity: 0.65 }} />
                </AdaptiveOverlay.Trigger>
                <AdaptiveOverlay.Content
                  title={t("composer.repoPicker.title")}
                  side="top"
                  align="start"
                  sideOffset={8}
                  className={ws.repoPickerPopup}
                  initialFocus={skipTouchInitialFocus}
                >
                  <div className={ws.repoPickerSearch}>
                    <Search size={12} color="var(--text-muted)" />
                    <input
                      type="text"
                      className={ws.repoPickerSearchInput}
                      placeholder={t("composer.repoPicker.filterPlaceholder")}
                      value={repoSearch}
                      onChange={(e) => setRepoSearch(e.target.value)}
                    />
                    {repoSearch && (
                      <button
                        type="button"
                        className={styles.pickerSearchClear}
                        aria-label={t("composer.branch.clearFilterAria")}
                        onClick={() => setRepoSearch("")}
                      >
                        <X size={11} />
                      </button>
                    )}
                  </div>

                  <div className={ws.repoPickerScroll}>
                    {draftRelatedSuggestions.length > 0 && !normalizedRepoSearch && (
                      <>
                        <div className={ws.repoPickerSection}>
                          <span>{t("composer.repoPicker.section.related")}</span>
                        </div>
                        {draftRelatedSuggestions.map((sug) => (
                          <button
                            key={`rel:${sug.repo.id}`}
                            type="button"
                            className={ws.repoPickerItem}
                            onClick={() => addInitialRepos([sug.repo.slug])}
                          >
                            <span className={ws.repoPickerItemText}>
                              <span className={`${ws.repoPickerItemName} mono`}>
                                + {sug.repo.slug}
                              </span>
                              <span className={ws.repoPickerItemSub}>{sug.badgeText}</span>
                            </span>
                            <Plus size={12} color="var(--accent-interactive)" />
                          </button>
                        ))}
                      </>
                    )}

                    {filteredReposForPicker.length === 0 ? (
                      <div className={ws.repoPickerEmpty}>{t("composer.repoPicker.empty")}</div>
                    ) : nodes.length >= 2 && effectiveNode ? (
                      <>
                        {!normalizedRepoSearch &&
                          isolatedReposForPicker.readyOnMachine.length === 0 &&
                          isolatedReposForPicker.remoteOnly.length === 0 && (
                            <div className={ws.repoPickerNote}>
                              {rich(
                                "composer.repoPicker.noLinkedOnMachine",
                                { machine: effectiveNode.name },
                                { strong: (c) => <strong>{c}</strong> },
                              )}
                            </div>
                          )}
                        {isolatedReposForPicker.readyOnMachine.length > 0 && (
                          <>
                            <div className={ws.repoPickerSection}>
                              <span>
                                {t("composer.repoPicker.section.onMachine", {
                                  name: effectiveNode.name,
                                })}
                              </span>
                              <span className="mono">
                                {isolatedReposForPicker.readyOnMachine.length}
                              </span>
                            </div>
                            {isolatedReposForPicker.readyOnMachine.map(({ repo: r, placement }) => {
                              const checked = selectedRepos.includes(r.slug);
                              const isBareCached = placement === "bare_pool_cached";
                              return (
                                <button
                                  key={r.id}
                                  type="button"
                                  className={ws.repoPickerItem}
                                  data-selected={checked ? "true" : "false"}
                                  onClick={() => {
                                    setPendingSwitchRepo(null);
                                    toggleInitialRepo(r.slug);
                                  }}
                                >
                                  <span className={ws.repoPickerItemLeading}>
                                    <span
                                      className={ws.repoAvailDot}
                                      data-kind={isBareCached ? "remote" : "local"}
                                      aria-hidden="true"
                                    />
                                    <span className={ws.repoPickerItemText}>
                                      <span className={`${ws.repoPickerItemName} mono`}>
                                        {r.slug}
                                      </span>
                                      {r.summary && (
                                        <span className={ws.repoPickerItemSub}>{r.summary}</span>
                                      )}
                                    </span>
                                  </span>
                                  <span className={ws.repoPickerRight}>
                                    {!checked && isBareCached && (
                                      <span className={ws.repoAvailHint}>
                                        {t("composer.repoPicker.hint.remoteMirror")}
                                      </span>
                                    )}
                                    {checked && (
                                      <Check size={13} color="var(--accent-interactive)" />
                                    )}
                                  </span>
                                </button>
                              );
                            })}
                          </>
                        )}

                        {isolatedReposForPicker.remoteOnly.length > 0 && (
                          <>
                            <div className={ws.repoPickerSection}>
                              <span>{t("composer.repoPicker.section.remote")}</span>
                              <span className="mono">
                                {isolatedReposForPicker.remoteOnly.length}
                              </span>
                            </div>
                            {isolatedReposForPicker.remoteOnly.map((r) => {
                              const checked = selectedRepos.includes(r.slug);
                              return (
                                <button
                                  key={r.id}
                                  type="button"
                                  className={ws.repoPickerItem}
                                  data-selected={checked ? "true" : "false"}
                                  onClick={() => {
                                    setPendingSwitchRepo(null);
                                    toggleInitialRepo(r.slug);
                                  }}
                                >
                                  <span className={ws.repoPickerItemLeading}>
                                    <span
                                      className={ws.repoAvailDot}
                                      data-kind="remote"
                                      aria-hidden="true"
                                    />
                                    <span className={ws.repoPickerItemText}>
                                      <span className={`${ws.repoPickerItemName} mono`}>
                                        {r.slug}
                                      </span>
                                      {r.summary && (
                                        <span className={ws.repoPickerItemSub}>{r.summary}</span>
                                      )}
                                    </span>
                                  </span>
                                  <span className={ws.repoPickerRight}>
                                    {!checked && (
                                      <span className={ws.repoAvailHint}>
                                        {t("composer.repoPicker.hint.cloneRemote")}
                                      </span>
                                    )}
                                    {checked && (
                                      <Check size={13} color="var(--accent-interactive)" />
                                    )}
                                  </span>
                                </button>
                              );
                            })}
                          </>
                        )}

                        {isolatedReposForPicker.onOtherMachines.length > 0 && (
                          <>
                            <div className={ws.repoPickerSection}>
                              <span>{t("composer.repoPicker.section.otherMachines")}</span>
                              <span className="mono">
                                {isolatedReposForPicker.onOtherMachines.length}
                              </span>
                            </div>
                            {isolatedReposForPicker.onOtherMachines.map(
                              ({ repo: r, ownerNodeId, ownerNodeName, canCloneRemote }) => {
                                const checked = selectedRepos.includes(r.slug);
                                return (
                                  <button
                                    key={r.id}
                                    type="button"
                                    className={ws.repoPickerItem}
                                    data-selected={checked ? "true" : "false"}
                                    onClick={() => {
                                      if (checked) {
                                        toggleInitialRepo(r.slug);
                                        setPendingSwitchRepo(null);
                                      } else {
                                        setPendingSwitchRepo({
                                          repo: r,
                                          ownerNodeId,
                                          ownerNodeName,
                                          canCloneRemote,
                                        });
                                      }
                                    }}
                                  >
                                    <span className={ws.repoPickerItemLeading}>
                                      <span
                                        className={ws.repoAvailDot}
                                        data-kind={canCloneRemote ? "remote" : "other"}
                                        aria-hidden="true"
                                      />
                                      <span className={ws.repoPickerItemText}>
                                        <span className={`${ws.repoPickerItemName} mono`}>
                                          {r.slug}
                                        </span>
                                        {r.summary && (
                                          <span className={ws.repoPickerItemSub}>{r.summary}</span>
                                        )}
                                      </span>
                                    </span>
                                    <span className={ws.repoPickerRight}>
                                      <span className={ws.repoAvailHint}>{ownerNodeName}</span>
                                      {checked && (
                                        <Check size={13} color="var(--accent-interactive)" />
                                      )}
                                    </span>
                                  </button>
                                );
                              },
                            )}
                          </>
                        )}
                      </>
                    ) : (
                      <>
                        <div className={ws.repoPickerSection}>
                          <span>{t("composer.trigger.section.repositories")}</span>
                          <span className="mono">{filteredReposForPicker.length}</span>
                        </div>
                        {filteredReposForPicker.map((r) => {
                          const checked = selectedRepos.includes(r.slug);
                          return (
                            <button
                              key={r.id}
                              type="button"
                              className={ws.repoPickerItem}
                              data-selected={checked ? "true" : "false"}
                              onClick={() => toggleInitialRepo(r.slug)}
                            >
                              <span className={ws.repoPickerItemText}>
                                <span className={`${ws.repoPickerItemName} mono`}>{r.slug}</span>
                                {r.summary && (
                                  <span className={ws.repoPickerItemSub}>{r.summary}</span>
                                )}
                              </span>
                              {checked && <Check size={13} color="var(--accent-interactive)" />}
                            </button>
                          );
                        })}
                      </>
                    )}

                    {pendingSwitchRepo && effectiveNode && (
                      <div className={ws.repoSwitchConfirm}>
                        <div className={ws.repoSwitchConfirmHead}>
                          <div className={ws.repoSwitchConfirmText}>
                            {pendingSwitchRepo.canCloneRemote
                              ? rich(
                                  "composer.repoPicker.switchConfirm.cloneable",
                                  {
                                    slug: pendingSwitchRepo.repo.slug,
                                    owner: pendingSwitchRepo.ownerNodeName,
                                    machine: effectiveNode.name,
                                  },
                                  {
                                    mono: (c) => <span className="mono">{c}</span>,
                                    strong: (c) => <strong>{c}</strong>,
                                  },
                                )
                              : rich(
                                  "composer.repoPicker.switchConfirm.ownerOnly",
                                  {
                                    slug: pendingSwitchRepo.repo.slug,
                                    owner: pendingSwitchRepo.ownerNodeName,
                                  },
                                  {
                                    mono: (c) => <span className="mono">{c}</span>,
                                    strong: (c) => <strong>{c}</strong>,
                                  },
                                )}
                          </div>
                          <button
                            type="button"
                            className={ws.repoSwitchConfirmClose}
                            aria-label={t("common.actions.close")}
                            onClick={() => setPendingSwitchRepo(null)}
                          >
                            <X size={12} />
                          </button>
                        </div>
                        <div className={ws.repoSwitchConfirmActions}>
                          <button
                            type="button"
                            className={`${ui.btn} ${ui.btnPrimary}`}
                            style={{ padding: "5px 10px", fontSize: 11.5, width: "100%" }}
                            onClick={() => {
                              handleSelectTargetNode(pendingSwitchRepo.ownerNodeId);
                              addInitialRepos([pendingSwitchRepo.repo.slug]);
                            }}
                          >
                            {t("composer.machine.switchTo", {
                              name: pendingSwitchRepo.ownerNodeName,
                            })}
                          </button>
                          {(pendingSwitchRepo.canCloneRemote ||
                            effectiveNode.status === "online") && (
                            <div className={ws.repoSwitchConfirmSecondary}>
                              {pendingSwitchRepo.canCloneRemote && (
                                <button
                                  type="button"
                                  className={ui.btn}
                                  style={{ padding: "4px 9px", fontSize: 11.5, flex: 1 }}
                                  onClick={() => {
                                    confirmRemoteReposForCurrentNode([pendingSwitchRepo.repo.slug]);
                                    addInitialRepos([pendingSwitchRepo.repo.slug]);
                                    setPendingSwitchRepo(null);
                                  }}
                                >
                                  {t("composer.repoPicker.cloneOnMachine", {
                                    name: effectiveNode.name,
                                  })}
                                </button>
                              )}
                              {effectiveNode.status === "online" && (
                                <button
                                  type="button"
                                  className={ui.btn}
                                  style={{ padding: "4px 9px", fontSize: 11.5, flex: 1 }}
                                  onClick={() => openLinkRepoDialog(pendingSwitchRepo.repo)}
                                >
                                  {t("composer.repo.linkLocalFolder")}
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                  </div>

                  <div className={ws.repoPickerFooter}>
                    {selectedRepos.length > 0 && (
                      <button
                        type="button"
                        className={ws.repoPickerItem}
                        style={{ color: "var(--text-secondary)", fontSize: 11.5 }}
                        onClick={() => setSelectedRepos([])}
                      >
                        {t("composer.repoPicker.resetToAuto")}
                      </button>
                    )}

                    <button
                      type="button"
                      className={ws.repoPickerItem}
                      style={{ color: "var(--text-secondary)", fontSize: 11.5 }}
                      onClick={() => {
                        setRepoPickerOpen(false);
                        setAddRepoDialogOpen(true);
                      }}
                    >
                      <span className={ui.row} style={{ gap: 6 }}>
                        <FolderPlus size={12} />
                        <span>
                          {nodes.length >= 2 && effectiveNode
                            ? t("composer.repoPicker.addOnMachine", { name: effectiveNode.name })
                            : t("composer.repoPicker.addRepository")}
                        </span>
                      </span>
                    </button>
                  </div>
                </AdaptiveOverlay.Content>
              </AdaptiveOverlay.Root>
            )}

            {mode === "reply" && nodeMountedRepos.length > 0 && (
              <VaelSelect
                variant="pill"
                ariaLabel={t("composer.cwd.aria")}
                prefix={<FolderGit2 size={12} />}
                value={effectiveCwdScope}
                onChange={setCwdScope}
                options={[
                  {
                    value: ".",
                    label: t("composer.cwd.workspaceRoot"),
                    description: t("composer.cwd.workspaceRootDesc"),
                  },
                  ...nodeMountedRepos.map((m) => ({
                    value: `repos/${m.mountSlug}`,
                    label: `repos/${m.mountSlug}`,
                    description: t("composer.cwd.repoDesc", { branch: m.branchName }),
                  })),
                ]}
              />
            )}

            {/* Quiet Tertiary Device Trigger (multi-device only; subordinate to Model & Scope) */}
            {showNodeCapsule && effectiveNode && (
              <AdaptiveOverlay.Root open={nodePickerOpen} onOpenChange={setNodePickerOpen}>
                <AdaptiveOverlay.Trigger
                  className={styles.nodeCapsule}
                  data-targeted={isExplicitlyTargeted ? "true" : "false"}
                  data-offline={isTargetNodeOffline ? "true" : "false"}
                  aria-label={t("composer.dispatch.chooseMachineAria")}
                  title={effectiveNode.name}
                >
                  <span
                    className={styles.machineDot}
                    data-state={getMachineBeaconState(effectiveNode)}
                  />
                  <span className={styles.nodeCapsuleName}>{effectiveNode.name}</span>
                  <ChevronDown size={10} className={styles.nodeCapsuleChevron} />
                </AdaptiveOverlay.Trigger>
                <AdaptiveOverlay.Content
                  title={t("composer.dispatch.pickerTitle")}
                  side="top"
                  align="start"
                  sideOffset={8}
                  className={styles.dispatchPopup}
                  initialFocus={skipTouchInitialFocus}
                >
                  <div className={styles.dispatchList}>
                    {sortedNodesForPicker.map((node) => {
                      const isSelected = node.id === effectiveNode.id;
                      const isDefault = node.id === defaultOnlineNodeId;
                      const localCount = getNodeLocalRepoCount(node.id, repos);
                      const cachedNodeAgents = agentsByNode[node.id];
                      const configuredCount = cachedNodeAgents
                        ? cachedNodeAgents.filter((a) => a.configured && a.enabled).length
                        : null;
                      return (
                        <button
                          key={node.id}
                          type="button"
                          className={styles.dispatchOption}
                          data-selected={isSelected ? "true" : "false"}
                          data-offline={node.status === "offline" ? "true" : "false"}
                          onClick={() => {
                            handleSelectTargetNode(node.id);
                            setNodePickerOpen(false);
                          }}
                        >
                          <div className={styles.dispatchOptionTop}>
                            <span className={styles.dispatchOptionIdentity}>
                              <span
                                className={styles.machineDot}
                                data-state={getMachineBeaconState(node)}
                              />
                              <span className={styles.dispatchOptionName}>{node.name}</span>
                            </span>
                            <span className={styles.dispatchOptionRight}>
                              {node.status === "offline" ? (
                                <span className={styles.dispatchStatusMuted}>
                                  {t("common.status.offline")}
                                </span>
                              ) : node.status === "draining" ? (
                                <span className={styles.dispatchStatusWarn}>
                                  {t("composer.machine.status.draining")}
                                </span>
                              ) : isDefault ? (
                                <span className={styles.dispatchStatusMuted}>
                                  {t("composer.branch.role.default")}
                                </span>
                              ) : null}
                              {isSelected && <Check size={13} color="var(--accent-interactive)" />}
                            </span>
                          </div>
                          <div className={styles.dispatchOptionMeta}>
                            <span>{getMachineTopologyLabelLocalized(node, t)}</span>
                            <span className="mono">
                              {node.os} {node.arch}
                            </span>
                            <span>
                              {localCount === 0
                                ? t("composer.dispatch.noLocalRepos")
                                : t("common.units.repos", { count: localCount })}
                            </span>
                            {configuredCount !== null && (
                              <span>
                                {t("composer.dispatch.providerCount", { count: configuredCount })}
                              </span>
                            )}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                  <div className={styles.dispatchFooter}>
                    <button
                      type="button"
                      className={styles.dispatchManageBtn}
                      onClick={() => {
                        setNodePickerOpen(false);
                        openSettings("nodes");
                      }}
                    >
                      {t("composer.dispatch.manageMachines")}
                    </button>
                  </div>
                </AdaptiveOverlay.Content>
              </AdaptiveOverlay.Root>
            )}

            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                const picked = Array.from(e.target.files ?? []);
                if (picked.length > 0) {
                  enqueueFiles(picked, "upload");
                }
                e.target.value = "";
              }}
            />
            <button
              type="button"
              className={attStyles.attachTriggerBtn}
              data-has-attachments={attachments.length > 0 ? "true" : undefined}
              aria-label={t("composer.attach.aria")}
              title={t("composer.attach.title")}
              disabled={submitting || busy}
              onClick={() => fileInputRef.current?.click()}
            >
              <Paperclip size={14} />
            </button>
          </div>

          <div className={styles.composerActions}>
            <AnimatePresence mode="popLayout" initial={false}>
              {showLiveDraftActions ? (
                <m.div
                  key="actions-live-draft"
                  initial={{ opacity: 0, x: 8, scale: 0.96 }}
                  animate={{ opacity: 1, x: 0, scale: 1 }}
                  exit={{ opacity: 0, x: 6, scale: 0.96 }}
                  transition={VAEL_SPRING_SNAPPY}
                  style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
                >
                  {onCancelRun && (
                    <>
                      <button
                        type="button"
                        className={styles.stopIconBtn}
                        aria-label={t("composer.actions.stopRunAria")}
                        title={t("composer.actions.stopRunAria")}
                        disabled={stoppingRun}
                        onClick={async () => {
                          if (!activeRunId) return;
                          setStoppingRun(true);
                          try {
                            await onCancelRun(activeRunId);
                          } finally {
                            setStoppingRun(false);
                          }
                        }}
                      >
                        <Square
                          size={10}
                          fill="currentColor"
                          strokeWidth={1.5}
                          className={styles.stopGlyph}
                          aria-hidden="true"
                        />
                        <span className={styles.stopLiveLabel}>
                          {stoppingRun ? t("composer.actions.stopping") : t("common.actions.stop")}
                        </span>
                      </button>
                      <span className={styles.composerActionsDivider} aria-hidden="true" />
                    </>
                  )}
                  <button
                    type="button"
                    className={styles.steerBtn}
                    aria-label={t("composer.actions.steerAria")}
                    title={t("composer.actions.steerTitle", {
                      shortcut: shortcutLabels.steerTitle,
                    })}
                    disabled={!canQueueOrSteer}
                    onClick={() => void submitMessage("steer", "pointer")}
                  >
                    <CornerDownRight size={13} strokeWidth={2.15} aria-hidden="true" />
                    <span>{t("composer.actions.steer")}</span>
                    <span className={styles.actionKbd}>{shortcutLabels.steerKey}</span>
                  </button>
                  <button
                    type="button"
                    className={styles.sendBtn}
                    aria-label={t("composer.actions.queueAria")}
                    title={t("composer.actions.queueTitle", { shortcut: shortcutLabels.sendTitle })}
                    disabled={!canQueueOrSteer}
                    onClick={() => void submitMessage("queue", "pointer")}
                  >
                    <ArrowUp
                      size={15}
                      strokeWidth={2.25}
                      className={styles.sendGlyph}
                      aria-hidden="true"
                    />
                    <span className={styles.sendBtnLabel}>{t("composer.actions.queue")}</span>
                    <span className={styles.actionKbd}>{shortcutLabels.sendKey}</span>
                  </button>
                </m.div>
              ) : activeRunId && onCancelRun ? (
                <m.div
                  key="actions-stop"
                  initial={{ opacity: 0, scale: 0.94 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.94 }}
                  transition={VAEL_SPRING_SNAPPY}
                  style={{ display: "inline-flex", alignItems: "center", gap: 8 }}
                >
                  {isLiveRemoteRun && supportsQueueAndSteer && !isCompact && (
                    <span className={styles.liveFollowUpHint}>
                      {t("composer.actions.typeToQueueOrSteer")}
                    </span>
                  )}
                  <button
                    type="button"
                    className={styles.stopBtn}
                    aria-label={
                      isOptimisticActiveRun
                        ? t("composer.actions.sendingMessageAria")
                        : t("composer.actions.stopRunAria")
                    }
                    title={
                      isOptimisticActiveRun
                        ? t("composer.actions.sendingMessageAria")
                        : t("composer.actions.stopRunAria")
                    }
                    disabled={stoppingRun || isOptimisticActiveRun}
                    onClick={async () => {
                      if (isOptimisticActiveRun) return;
                      setStoppingRun(true);
                      try {
                        await onCancelRun(activeRunId);
                      } finally {
                        setStoppingRun(false);
                      }
                    }}
                  >
                    <Square
                      size={10}
                      fill="currentColor"
                      strokeWidth={1.5}
                      className={styles.stopGlyph}
                      aria-hidden="true"
                    />
                    <span className={styles.sendBtnLabel}>
                      {isOptimisticActiveRun
                        ? t("composer.actions.sending")
                        : stoppingRun
                          ? t("composer.actions.stopping")
                          : t("common.actions.stop")}
                    </span>
                  </button>
                </m.div>
              ) : (
                <m.button
                  key="actions-send"
                  type="button"
                  className={styles.sendBtn}
                  initial={{ opacity: 0, scale: 0.94 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.94 }}
                  transition={VAEL_SPRING_SNAPPY}
                  aria-label={
                    mode === "draft"
                      ? t("composer.actions.startTask")
                      : t("composer.actions.sendMessage")
                  }
                  title={
                    mode === "draft"
                      ? t("composer.actions.startTaskTitle", { shortcut: shortcutLabels.sendTitle })
                      : t("composer.actions.sendMessageTitle", {
                          shortcut: shortcutLabels.sendTitle,
                        })
                  }
                  disabled={!canSend}
                  onClick={() => void submitMessage("default", "pointer")}
                >
                  <ArrowUp
                    size={15}
                    strokeWidth={2.25}
                    className={styles.sendGlyph}
                    aria-hidden="true"
                  />
                  <span className={styles.sendBtnLabel}>
                    {submitting
                      ? t("composer.actions.sending")
                      : mode === "draft"
                        ? t("common.actions.start")
                        : t("common.actions.send")}
                  </span>
                  {!submitting && (
                    <span className={styles.actionKbd}>{shortcutLabels.sendKey}</span>
                  )}
                </m.button>
              )}
            </AnimatePresence>
          </div>
        </div>
      </section>

      {mode === "draft" && (
        <AddRepoDialog
          open={addRepoDialogOpen}
          onOpenChange={(nextOpen) => {
            setAddRepoDialogOpen(nextOpen);
            if (!nextOpen) setLinkTargetRepo(null);
          }}
          defaultNodeId={effectiveNodeId}
          linkRepo={linkTargetRepo}
          onAdded={(repo, message, addedNodeId) => {
            const wasLinking = Boolean(linkTargetRepo);
            setLinkTargetRepo(null);
            if (wasLinking) {
              toast.success(message);
            } else if (
              addedNodeId &&
              addedNodeId !== effectiveNodeId &&
              selectedRepos.length === 0 &&
              nodes.some((n) => n.id === addedNodeId)
            ) {
              handleSelectTargetNode(addedNodeId);
            }
            addInitialRepos([repo.slug]);
          }}
        />
      )}
    </div>
  );
}
