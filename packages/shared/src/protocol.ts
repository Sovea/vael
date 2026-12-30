import { z } from "zod";
import {
  type AgentCatalogEntry,
  AgentConfigOptionSchema,
  type AgentInstallResult,
  type AgentProbeResult,
  type AgentSetupProgress,
  ArtifactKindSchema,
  ArtifactStatusSchema,
  AssistantPhaseSchema,
  AttachmentKindSchema,
  AttachmentSourceSchema,
  type AuthSessionState,
  DecisionOptionSchema,
  DefaultBaseStrategySchema,
  DiscoveredSkillSchema,
  type GlobalSkillRecord,
  MAX_ATTACHMENTS_PER_TURN,
  MAX_COUNSEL_ADVISERS,
  MAX_FILE_DOWNLOAD_SIZE_MB,
  type MountGitStatus,
  MountModeSchema,
  type PendingElicitationRequest,
  PendingElicitationRequestSchema,
  type PendingPermissionRequest,
  PendingPermissionRequestSchema,
  type PermissionMode,
  PermissionModeSchema,
  type RepoRefsResult,
  RepoSourceModeSchema,
  RetargetMountModeSchema,
  RewindRepoPreviewSchema,
  RunCheckpointRepoSnapshotSchema,
  type RunRecord,
  RunRoleSchema,
  RunTriggerKindSchema,
  type TaskDetail,
  type TaskRepoDiff,
} from "./domain.js";
import { MAX_PROMPT_REFERENCES_PER_TURN, PromptReferenceInputSchema } from "./prompt-references.js";
import {
  type NodeProxyConfig,
  NodeProxyConfigInputSchema,
  type NodeProxyTestResult,
} from "./proxy.js";
import type { RunLiveSnapshot } from "./transcript.js";
import type { NodeSelfUpdateRequest, NodeSelfUpdateResult, UpdateStrategy } from "./version.js";

export const PROTOCOL_VERSION = 1 as const;
/**
 * Wire protocol version for `/ws/client` (independent of the node protocol above).
 *
 * Increment ONLY on irreversible breaking handshake or framing changes.
 * Additive features (e.g. `vael.runStream`, `subscribe` task scoping, coalesced
 * `syncStrategy: "delta"` / `syncMode` / `sinceStreamSeq`) evolve via capability
 * negotiation and optional fields rather than bumping this integer.
 */
export const CLIENT_PROTOCOL_VERSION = 1 as const;

export type ClientSyncMode = "up_to_date" | "delta" | "full_resync";

export interface ClientSyncSelectedTaskDelta {
  taskId: string;
  /** Latest summary metadata for the selected task (mounts, status, title, queue, etc.). */
  taskSummary?: TaskDetail;
  /** Only runs created or mutated since `lastSeq` (compact tool payloads, transcripts included when settled). */
  updatedRuns: RunRecord[];
  /**
   * True when non-run detail collections (decisions, artifacts, rewinds, reviews, counsels,
   * mounts, or retracted/rewound runs) changed and the client should refresh selected task detail.
   */
  detailInvalidated: boolean;
}

export interface ClientSyncStaleDomains {
  nodes?: boolean;
  repos?: boolean;
  agents?: boolean;
  profiles?: boolean;
  settings?: boolean;
}

export interface ClientSyncDelta {
  /** Summary snapshots of tasks created or updated since `lastSeq` (excludes deleted tasks). */
  changedTasks: TaskDetail[];
  /** IDs of tasks deleted since `lastSeq`. */
  deletedTaskIds: string[];
  /** Surgical update for the currently selected task when its detail is already hydrated. */
  selectedTask?: ClientSyncSelectedTaskDelta;
  /** Domain-level invalidation flags; only domains with actual events since `lastSeq` are set. */
  staleDomains: ClientSyncStaleDomains;
  /** Live run catch-up payloads (incremental ops when buffered, or full snapshot fallback). */
  liveRuns?: RunLiveSnapshot[];
}

// --- JSON-RPC 2.0 Wire Envelopes ---

export const JsonRpcIdSchema = z.union([z.string(), z.number().int()]);
export type JsonRpcId = z.infer<typeof JsonRpcIdSchema>;

export const JsonRpcRequestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: JsonRpcIdSchema,
  method: z.string(),
  params: z.unknown().optional(),
});
export type JsonRpcRequest = z.infer<typeof JsonRpcRequestSchema>;

export const JsonRpcNotificationSchema = z.object({
  jsonrpc: z.literal("2.0"),
  method: z.string(),
  params: z.unknown().optional(),
});
export type JsonRpcNotification = z.infer<typeof JsonRpcNotificationSchema>;

export const JsonRpcSuccessResponseSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: JsonRpcIdSchema,
  result: z.unknown(),
});
export type JsonRpcSuccessResponse = z.infer<typeof JsonRpcSuccessResponseSchema>;

export const JsonRpcErrorObjectSchema = z.object({
  code: z.number().int(),
  message: z.string(),
  data: z.unknown().optional(),
});
export type JsonRpcErrorObject = z.infer<typeof JsonRpcErrorObjectSchema>;

export const JsonRpcErrorResponseSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: JsonRpcIdSchema.nullable(),
  error: JsonRpcErrorObjectSchema,
});
export type JsonRpcErrorResponse = z.infer<typeof JsonRpcErrorResponseSchema>;

export const JsonRpcMessageSchema = z.union([
  JsonRpcRequestSchema,
  JsonRpcNotificationSchema,
  JsonRpcSuccessResponseSchema,
  JsonRpcErrorResponseSchema,
]);
export type JsonRpcMessage = z.infer<typeof JsonRpcMessageSchema>;

// --- Client & MCP Command Input Schemas ---

export const BrowseDirectoryInputSchema = z.object({
  nodeId: z.string().optional(),
  path: z.string().optional(),
  showHidden: z.boolean().default(false),
});
export type BrowseDirectoryInput = z.infer<typeof BrowseDirectoryInputSchema>;

export const DirectoryEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
  isGitRepo: z.boolean(),
});
export type DirectoryEntry = z.infer<typeof DirectoryEntrySchema>;

export const BrowseDirectoryResultSchema = z.object({
  currentPath: z.string(),
  parentPath: z.string().nullable(),
  homeDir: z.string(),
  isGitRepo: z.boolean(),
  entries: z.array(DirectoryEntrySchema),
});
export type BrowseDirectoryResult = z.infer<typeof BrowseDirectoryResultSchema>;

export const CloneRepoInputSchema = z.object({
  remoteUrl: z.string().min(1),
  parentDir: z.string().min(1),
  folderName: z.string().min(1).optional(),
  slug: z.string().min(1).optional(),
  nodeId: z.string().optional(),
});
export type CloneRepoInput = z.infer<typeof CloneRepoInputSchema>;

export const CreateRepoInputSchema = z.object({
  parentDir: z.string().min(1),
  name: z.string().min(1),
  slug: z.string().min(1).optional(),
  nodeId: z.string().optional(),
});
export type CreateRepoInput = z.infer<typeof CreateRepoInputSchema>;

export const RegisterRepoInputSchema = z.object({
  repoId: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
  slug: z.string().min(1).optional(),
  localPath: z.string().min(1).optional(),
  remoteUrl: z.string().min(1).optional(),
  defaultBranch: z.string().optional(),
  summary: z.string().optional(),
  envCopyPatterns: z.array(z.string()).optional(),
  nodeId: z.string().optional(),
});
export type RegisterRepoInput = z.infer<typeof RegisterRepoInputSchema>;

export const UpdateRepoInputSchema = z.object({
  name: z.string().min(1).optional(),
  defaultBranch: z.string().min(1).optional(),
  summary: z.string().max(1000).optional(),
  stack: z.array(z.string().min(1)).optional(),
  envCopyPatterns: z.array(z.string().min(1)).optional(),
});
export type UpdateRepoInput = z.infer<typeof UpdateRepoInputSchema>;

export const InitialRepoMountSpecSchema = z.union([
  z.string().min(1),
  z.object({
    repoRef: z.string().min(1),
    baseRef: z.string().min(1).optional(),
    mountSlug: z.string().min(1).optional(),
    mountMode: MountModeSchema.optional(),
    fetchRemote: z.boolean().optional(),
  }),
]);
export type InitialRepoMountSpec = z.infer<typeof InitialRepoMountSpecSchema>;

export const CreateTaskInputSchema = z
  .object({
    title: z.string().optional(),
    prompt: z.string().optional(),
    specMd: z.string().default(""),
    preferredNodeId: z.string().optional(),
    profileId: z.string().optional(),
    defaultAgentId: z.string().optional(),
    defaultModel: z.string().optional(),
    permissionMode: PermissionModeSchema.optional(),
    readOnly: z.boolean().optional(),
    providerOptions: z.record(z.string(), z.string()).default({}),
    initialRepos: z.array(InitialRepoMountSpecSchema).default([]),
    attachmentIds: z.array(z.string().min(1)).max(MAX_ATTACHMENTS_PER_TURN).optional(),
    references: z.array(PromptReferenceInputSchema).max(MAX_PROMPT_REFERENCES_PER_TURN).optional(),
    autoStart: z.boolean().default(false),
    asyncStart: z.boolean().default(false),
    cwdScope: z.string().default("."),
    clientRequestId: z.string().min(1).optional(),
  })
  .refine(
    (v) => Boolean(v.title?.trim() || v.prompt?.trim() || (v.attachmentIds?.length ?? 0) > 0),
    "Either title, prompt, or at least one attachment must be provided",
  );
export type CreateTaskInput = z.infer<typeof CreateTaskInputSchema>;

export const BatchDiscardAttachmentsInputSchema = z.object({
  ids: z.array(z.string().min(1)).max(MAX_ATTACHMENTS_PER_TURN),
});
export type BatchDiscardAttachmentsInput = z.infer<typeof BatchDiscardAttachmentsInputSchema>;

export const UpdateTaskInputSchema = z.object({
  title: z.string().min(1).optional(),
  defaultAgentId: z.string().min(1).optional(),
  defaultModel: z.string().min(1).optional(),
});
export type UpdateTaskInput = z.infer<typeof UpdateTaskInputSchema>;

export const MountTaskRepoInputSchema = z.object({
  repoRef: z.string().min(1), // repo id, slug, or remote URL
  nodeId: z.string().optional(),
  baseRef: z.string().optional(),
  mountSlug: z.string().optional(),
  mountMode: MountModeSchema.optional(),
  fetchRemote: z.boolean().optional(),
  clientRequestId: z.string().min(1).optional(),
});
export type MountTaskRepoInput = z.infer<typeof MountTaskRepoInputSchema>;

export const RetargetTaskMountInputSchema = z.object({
  baseRef: z.string().min(1),
  mode: RetargetMountModeSchema.default("auto"),
  fetchRemote: z.boolean().optional(),
  mountId: z.string().min(1).optional(),
  nodeId: z.string().min(1).optional(),
});
export type RetargetTaskMountInput = z.infer<typeof RetargetTaskMountInputSchema>;

export const PushSubscribeInputSchema = z.object({
  endpoint: z.string().url(),
  keys: z.object({
    p256dh: z.string().min(1),
    auth: z.string().min(1),
  }),
  deviceLabel: z.string().max(120).optional(),
  locale: z.string().max(32).optional(),
});
export type PushSubscribeInput = z.infer<typeof PushSubscribeInputSchema>;

export const PushUpdateLocaleInputSchema = z.object({
  endpoint: z.string().min(1),
  locale: z.string().min(1).max(32),
});
export type PushUpdateLocaleInput = z.infer<typeof PushUpdateLocaleInputSchema>;

export const PushUnsubscribeInputSchema = z.object({
  endpoint: z.string().min(1),
});
export type PushUnsubscribeInput = z.infer<typeof PushUnsubscribeInputSchema>;

export const BranchCleanupPolicySchema = z.enum(["keep", "prune_merged", "delete_all"]);
export type BranchCleanupPolicy = z.infer<typeof BranchCleanupPolicySchema>;

export const CloseTaskInputSchema = z.object({
  mode: z.enum(["completed", "killed"]),
  reason: z.string().optional(),
  deleteBranches: z.boolean().default(true),
  /**
   * Controls how Vael-managed `vael/*` branches are handled during task close:
   * - `prune_merged` (default for `completed`): safely delete only branches already merged into
   *   the repo's default branch / `baseRef` (supports merge, rebase, and squash-merge).
   * - `keep`: preserve all branches untouched.
   * - `delete_all`: force-delete Vael-managed branches (default when `mode === "killed"` with `deleteBranches: true`).
   */
  branchCleanupPolicy: BranchCleanupPolicySchema.optional(),
  force: z.boolean().default(false),
  clientRequestId: z.string().min(1).optional(),
});
export type CloseTaskInput = z.infer<typeof CloseTaskInputSchema>;

export const DeleteTaskInputSchema = z.object({
  deleteBranches: z.boolean().default(true),
  force: z.boolean().default(true),
});
export type DeleteTaskInput = z.infer<typeof DeleteTaskInputSchema>;

export const ReopenTaskSkippedMountSchema = z.object({
  mountSlug: z.string(),
  repoId: z.string(),
  mountMode: MountModeSchema,
  branchName: z.string(),
  reason: z.enum([
    "branch_discarded",
    "branch_missing",
    "node_offline",
    "repo_removed",
    "mount_failed",
  ]),
  message: z.string(),
});
export type ReopenTaskSkippedMount = z.infer<typeof ReopenTaskSkippedMountSchema>;

export const ReopenTaskRestoredMountSchema = z.object({
  mountSlug: z.string(),
  repoId: z.string(),
  mountMode: MountModeSchema,
  branchName: z.string(),
  fallbackReason: z.string().nullable().optional(),
});
export type ReopenTaskRestoredMount = z.infer<typeof ReopenTaskRestoredMountSchema>;

export const StartRunInputSchema = z
  .object({
    parentRunId: z.string().optional(),
    retriedFromRunId: z.string().optional(),
    profileId: z.string().min(1).optional(),
    nodeId: z.string().optional(),
    alias: z.string().min(1).optional(),
    role: RunRoleSchema.optional(),
    triggerKind: RunTriggerKindSchema.optional(),
    agentId: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    cwdScope: z.string().min(1).default("."),
    prompt: z.string().default(""),
    attachmentIds: z.array(z.string().min(1)).max(MAX_ATTACHMENTS_PER_TURN).optional(),
    references: z.array(PromptReferenceInputSchema).max(MAX_PROMPT_REFERENCES_PER_TURN).optional(),
    permissionMode: PermissionModeSchema.optional(),
    readOnly: z.boolean().optional(),
    providerOptions: z.record(z.string(), z.string()).default({}),
    reuseSession: z.boolean().default(true),
    clientRequestId: z.string().min(1).max(128).optional(),
  })
  .refine(
    (v) => v.prompt.trim().length > 0 || (v.attachmentIds?.length ?? 0) > 0,
    "Prompt or at least one attachment is required",
  );
export type StartRunInput = z.infer<typeof StartRunInputSchema>;

export const EnqueueMessageInputSchema = z
  .object({
    prompt: z.string().default(""),
    attachmentIds: z.array(z.string().min(1)).max(MAX_ATTACHMENTS_PER_TURN).optional(),
    references: z.array(PromptReferenceInputSchema).max(MAX_PROMPT_REFERENCES_PER_TURN).optional(),
    profileId: z.string().min(1).optional(),
    agentId: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    cwdScope: z.string().min(1).default("."),
    nodeId: z.string().optional(),
    permissionMode: PermissionModeSchema.optional(),
    readOnly: z.boolean().optional(),
    providerOptions: z.record(z.string(), z.string()).default({}),
    clientRequestId: z.string().min(1).max(128).optional(),
  })
  .refine(
    (v) => v.prompt.trim().length > 0 || (v.attachmentIds?.length ?? 0) > 0,
    "Prompt or at least one attachment is required",
  );
export type EnqueueMessageInput = z.infer<typeof EnqueueMessageInputSchema>;

export const UpdateQueuedMessageInputSchema = z
  .object({
    prompt: z.string().optional(),
    attachmentIds: z.array(z.string().min(1)).max(MAX_ATTACHMENTS_PER_TURN).optional(),
    profileId: z.string().min(1).nullable().optional(),
    agentId: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    cwdScope: z.string().min(1).optional(),
    permissionMode: PermissionModeSchema.optional(),
    readOnly: z.boolean().optional(),
    providerOptions: z.record(z.string(), z.string()).optional(),
  })
  .refine(
    (v) =>
      v.prompt === undefined ||
      v.prompt.trim().length > 0 ||
      (v.attachmentIds !== undefined && v.attachmentIds.length > 0),
    "Prompt or at least one attachment is required",
  );
export type UpdateQueuedMessageInput = z.infer<typeof UpdateQueuedMessageInputSchema>;

export const SteerTaskInputSchema = EnqueueMessageInputSchema;
export type SteerTaskInput = z.infer<typeof SteerTaskInputSchema>;

export const StartReviewInputSchema = z.object({
  mountSlug: z.string().min(1),
  mountId: z.string().min(1).optional(),
});
export type StartReviewInput = z.infer<typeof StartReviewInputSchema>;

export const SeekCounselInputSchema = z.object({
  /** The Lead run the user is looking at; refused when it is no longer the latest answer. */
  targetRunId: z.string().min(1),
  question: z.string().trim().min(1),
  /** Families to ask, from the request's options. */
  families: z.array(z.string().min(1)).min(1).max(MAX_COUNSEL_ADVISERS),
});
export type SeekCounselInput = z.infer<typeof SeekCounselInputSchema>;

export const WaitRunsInputSchema = z.object({
  runIds: z.array(z.string().min(1)).min(1),
  note: z.string().max(1000).optional(),
});
export type WaitRunsInput = z.infer<typeof WaitRunsInputSchema>;

export const RequestDecisionInputSchema = z.object({
  title: z.string().min(1),
  contextMd: z.string().default(""),
  options: z.array(DecisionOptionSchema).default([]),
  allowFreeform: z.boolean().default(true),
});
export type RequestDecisionInput = z.infer<typeof RequestDecisionInputSchema>;

export const RespondDecisionInputSchema = z.object({
  selectedOption: z.string().optional(),
  answerText: z.string().optional(),
  clientRequestId: z.string().min(1).optional(),
});
export type RespondDecisionInput = z.infer<typeof RespondDecisionInputSchema>;

export const SupersedeDecisionInputSchema = z.object({
  reason: z.string().trim().max(1000).optional(),
});
export type SupersedeDecisionInput = z.infer<typeof SupersedeDecisionInputSchema>;

export const PublishArtifactInputSchema = z.object({
  kind: ArtifactKindSchema,
  title: z.string().min(1),
  status: ArtifactStatusSchema.optional(),
  pathOrUrl: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).default({}),
});
export type PublishArtifactInput = z.infer<typeof PublishArtifactInputSchema>;

// --- Normalized Agent Run Events (Isolates ACP v1/v2 & Mock Wire Formats) ---

/**
 * How a run's provider session was obtained: a fresh `session/new`, an ACP `session/resume`,
 * `session/load` or `session/fork`, or a fresh session after the requested resume/fork was
 * rejected by the agent (`fresh_after_resume` / `fresh_after_fork`), seeded with a handoff.
 */
export const ProviderSessionContinuitySchema = z.enum([
  "new",
  "resumed",
  "loaded",
  "forked",
  "fresh_after_resume",
  "fresh_after_fork",
]);
export type ProviderSessionContinuity = z.infer<typeof ProviderSessionContinuitySchema>;

export const ReplyModeSchema = z.enum(["phased", "unphased"]);
export type ReplyMode = z.infer<typeof ReplyModeSchema>;

export const NormalizedRunEventSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("started"),
    providerSessionId: z.string(),
    /** The node's effective reply policy after initialization. Older nodes omit it. */
    replyMode: ReplyModeSchema.optional(),
    acpProtocolVersion: z.string().optional(),
    pgid: z.number().int().optional(),
    configOptions: z.array(AgentConfigOptionSchema).optional(),
    /** How the provider session was obtained (omitted by older nodes). */
    sessionContinuity: ProviderSessionContinuitySchema.optional(),
    /** Why a requested resume/fork fell back to a fresh session. */
    sessionFallbackReason: z.string().optional(),
  }),
  z.object({
    kind: z.literal("delta"),
    /** A revision supersedes the prior contents of this message within its channel. */
    messageId: z.string().optional(),
    replace: z.literal(true).optional(),
    phase: AssistantPhaseSchema.optional(),
    channel: z.enum(["assistant", "thought"]).default("assistant"),
    text: z.string(),
  }),
  z.object({
    kind: z.literal("tool_use"),
    toolCallId: z.string(),
    name: z.string(),
    toolKind: z.string().optional(),
    input: z.unknown().optional(),
  }),
  z.object({
    kind: z.literal("tool_result"),
    toolCallId: z.string(),
    status: z.enum(["completed", "failed"]),
    output: z.unknown().optional(),
  }),
  z.object({
    kind: z.literal("usage"),
    inputTokens: z.number().int().optional(),
    outputTokens: z.number().int().optional(),
    cachedInputTokens: z.number().int().optional(),
  }),
  z.object({
    kind: z.literal("cursor"),
    cursorId: z.string(),
    canFork: z.boolean().default(false),
  }),
  z.object({
    kind: z.literal("finished"),
    stopReason: z.string(),
    summary: z.string().optional(),
    providerSessionId: z.string().optional(),
  }),
  z.object({
    kind: z.literal("error"),
    message: z.string(),
    /** Latest session configOptions discovered before the failure (enables control-plane self-healing). */
    configOptions: z.array(AgentConfigOptionSchema).optional(),
  }),
]);
export type NormalizedRunEvent = z.infer<typeof NormalizedRunEventSchema>;

// --- NodeExecutor RPC Schemas ---

export const InspectedLocalRepoSchema = z.object({
  slug: z.string(),
  name: z.string(),
  localPath: z.string(),
  remoteUrl: z.string().nullable(),
  defaultBranch: z.string(),
  summary: z.string(),
});
export type InspectedLocalRepo = z.infer<typeof InspectedLocalRepoSchema>;

export const NodeCloneRepoRequestSchema = z.object({
  remoteUrl: z.string().min(1),
  parentDir: z.string().min(1),
  folderName: z.string().min(1).optional(),
});
export type NodeCloneRepoRequest = z.infer<typeof NodeCloneRepoRequestSchema>;

export const NodeCreateRepoRequestSchema = z.object({
  parentDir: z.string().min(1),
  name: z.string().min(1),
});
export type NodeCreateRepoRequest = z.infer<typeof NodeCreateRepoRequestSchema>;

export const NodeMountRepoRequestSchema = z.object({
  taskId: z.string(),
  specMd: z.string(),
  repoId: z.string(),
  repoSlug: z.string(),
  mountSlug: z.string(),
  mountMode: MountModeSchema.default("worktree"),
  sourceMode: RepoSourceModeSchema,
  localPath: z.string().nullable(),
  barePath: z.string().nullable(),
  remoteUrl: z.string().nullable(),
  defaultBranch: z.string(),
  baseRef: z.string().optional(),
  existingBranchName: z.string().min(1).optional(),
  baseStrategy: DefaultBaseStrategySchema.default("local_head"),
  envCopyPatterns: z.array(z.string()).default([]),
  fetchRemote: z.boolean().default(false),
  portSlot: z.object({
    slotId: z.number().int().positive(),
    portBase: z.number().int(),
    portEnd: z.number().int(),
  }),
});
export type NodeMountRepoRequest = z.infer<typeof NodeMountRepoRequestSchema>;

export const NodeMountRepoResultSchema = z.object({
  worktreePath: z.string(),
  mountMode: MountModeSchema.default("worktree"),
  branchName: z.string(),
  baseRef: z.string(),
  headSha: z.string().nullable().optional(),
  fetchWarning: z.string().nullable().optional(),
  barePath: z.string().nullable(),
  workspaceDir: z.string(),
  envFilePath: z.string(),
  discoveredInstructions: z.array(z.string()).default([]),
  discoveredSkills: z.array(DiscoveredSkillSchema).default([]),
});
export type NodeMountRepoResult = z.infer<typeof NodeMountRepoResultSchema>;

export const NodeListRepoRefsRequestSchema = z.object({
  repoId: z.string(),
  repoSlug: z.string(),
  sourceMode: RepoSourceModeSchema,
  localPath: z.string().nullable(),
  barePath: z.string().nullable(),
  remoteUrl: z.string().nullable(),
  defaultBranch: z.string(),
  fetchRemote: z.boolean().default(false),
});
export type NodeListRepoRefsRequest = z.infer<typeof NodeListRepoRefsRequestSchema>;

export const NodeRetargetMountRequestSchema = z.object({
  taskId: z.string(),
  specMd: z.string(),
  repoId: z.string(),
  mountSlug: z.string(),
  sourceGitDir: z.string(),
  worktreePath: z.string(),
  branchName: z.string(),
  currentBaseRef: z.string(),
  targetBaseRef: z.string().min(1),
  mode: RetargetMountModeSchema.default("auto"),
  fetchRemote: z.boolean().default(false),
  portSlot: z.object({
    slotId: z.number().int().positive(),
    portBase: z.number().int(),
    portEnd: z.number().int(),
  }),
});
export type NodeRetargetMountRequest = z.infer<typeof NodeRetargetMountRequestSchema>;

export const NodeRetargetMountResultSchema = z.object({
  baseRef: z.string(),
  branchName: z.string(),
  headSha: z.string().nullable().default(null),
  strategyUsed: z.enum(["reset", "rebase"]),
  aheadCountBefore: z.number().int().nonnegative().default(0),
  fetchWarning: z.string().nullable().default(null),
  discoveredInstructions: z.array(z.string()).default([]),
  discoveredSkills: z.array(DiscoveredSkillSchema).default([]),
});
export type NodeRetargetMountResult = z.infer<typeof NodeRetargetMountResultSchema>;

export const NodeUnmountRepoRequestSchema = z.object({
  taskId: z.string(),
  repoId: z.string(),
  sourceGitDir: z.string(),
  worktreePath: z.string(),
  mountMode: MountModeSchema.default("worktree"),
  branchName: z.string(),
  deleteBranch: z.boolean().default(false),
});
export type NodeUnmountRepoRequest = z.infer<typeof NodeUnmountRepoRequestSchema>;

export const NodeCleanupTaskRequestSchema = z.object({
  taskId: z.string(),
  mode: z.enum(["completed", "killed"]),
  force: z.boolean().optional(),
  deleteBranches: z.boolean().default(true),
  branchCleanupPolicy: BranchCleanupPolicySchema.optional(),
  removeTaskDir: z.boolean().optional(),
  /**
   * Optional timestamp (ms since epoch) when the daemon already verified worktrees clean
   * immediately prior to synchronous online dispatch. When fresh (<= 30s), the node skips
   * repeating a full `git status` scan; delayed/offline deliveries still re-verify safely.
   */
  verifiedCleanAt: z.number().int().nonnegative().optional(),
  mounts: z.array(
    z.object({
      repoId: z.string(),
      sourceGitDir: z.string(),
      worktreePath: z.string(),
      mountMode: MountModeSchema.default("worktree"),
      branchName: z.string(),
      baseRef: z.string().nullable().optional(),
      defaultBranch: z.string().nullable().optional(),
    }),
  ),
  pgids: z.array(z.number().int()),
});
export type NodeCleanupTaskRequest = z.infer<typeof NodeCleanupTaskRequestSchema>;

export const PreservedBranchInfoSchema = z.object({
  branchName: z.string(),
  aheadCount: z.number().int().nonnegative(),
});
export type PreservedBranchInfo = z.infer<typeof PreservedBranchInfoSchema>;

export const NodeCleanupTaskResultSchema = z.object({
  killedPgids: z.array(z.number().int()),
  removedWorktrees: z.array(z.string()),
  deletedBranches: z.array(z.string()),
  preservedBranches: z.array(PreservedBranchInfoSchema).default([]),
  removedWorkspace: z.boolean(),
});
export type NodeCleanupTaskResult = z.infer<typeof NodeCleanupTaskResultSchema>;

// --- Storage Health & Multi-Node Maintenance ---

export const NodeStorageRepoSpecSchema = z.object({
  repoId: z.string(),
  slug: z.string(),
  sourceGitDir: z.string(),
  defaultBranch: z.string().nullable().optional(),
});
export type NodeStorageRepoSpec = z.infer<typeof NodeStorageRepoSpecSchema>;

export const NodeStorageUsageRequestSchema = z.object({
  activeTaskIds: z.array(z.string()),
  knownRepos: z.array(NodeStorageRepoSpecSchema),
});
export type NodeStorageUsageRequest = z.infer<typeof NodeStorageUsageRequestSchema>;

export const NodeStorageWorktreeEntrySchema = z.object({
  taskId: z.string(),
  bytes: z.number().int().nonnegative(),
  active: z.boolean(),
});
export type NodeStorageWorktreeEntry = z.infer<typeof NodeStorageWorktreeEntrySchema>;

export const NodePrunableBranchSchema = z.object({
  repoId: z.string(),
  repoSlug: z.string(),
  branchName: z.string(),
  mergedInto: z.string(),
});
export type NodePrunableBranch = z.infer<typeof NodePrunableBranchSchema>;

export const NodeStorageUsageResultSchema = z.object({
  tasksBytes: z.number().int().nonnegative(),
  agentBinariesBytes: z.number().int().nonnegative(),
  barePoolBytes: z.number().int().nonnegative(),
  worktrees: z.array(NodeStorageWorktreeEntrySchema),
  prunableMergedBranches: z.array(NodePrunableBranchSchema),
});
export type NodeStorageUsageResult = z.infer<typeof NodeStorageUsageResultSchema>;

export const NodePruneMergedBranchesRequestSchema = z.object({
  activeBranches: z.array(z.string()).default([]),
  knownRepos: z.array(NodeStorageRepoSpecSchema),
});
export type NodePruneMergedBranchesRequest = z.infer<typeof NodePruneMergedBranchesRequestSchema>;

export const NodePruneMergedBranchesResultSchema = z.object({
  deletedBranches: z.array(
    z.object({
      repoId: z.string(),
      repoSlug: z.string(),
      branchName: z.string(),
      mergedInto: z.string(),
    }),
  ),
  preservedCount: z.number().int().nonnegative(),
});
export type NodePruneMergedBranchesResult = z.infer<typeof NodePruneMergedBranchesResultSchema>;

export const HubStorageReportSchema = z.object({
  dbBytes: z.number().int().nonnegative(),
  walBytes: z.number().int().nonnegative(),
  freelistBytes: z.number().int().nonnegative(),
  freelistRatio: z.number().min(0).max(1),
  autoVacuumMode: z.number().int().nonnegative(),
  hotTranscriptBytes: z.number().int().nonnegative(),
  coldToolBlobBytes: z.number().int().nonnegative(),
  eventsBytes: z.number().int().nonnegative(),
  outboxBytes: z.number().int().nonnegative(),
  attachmentsBytes: z.number().int().nonnegative(),
  backupsBytes: z.number().int().nonnegative(),
  backupCount: z.number().int().nonnegative(),
});
export type HubStorageReport = z.infer<typeof HubStorageReportSchema>;

export const NodeStorageReportEntrySchema = z.object({
  nodeId: z.string(),
  nodeName: z.string(),
  status: z.string(),
  supported: z.boolean(),
  error: z.string().nullable().default(null),
  usage: NodeStorageUsageResultSchema.nullable().default(null),
});
export type NodeStorageReportEntry = z.infer<typeof NodeStorageReportEntrySchema>;

export const SystemStorageReportSchema = z.object({
  generatedAt: z.number().int(),
  hub: HubStorageReportSchema,
  nodes: z.array(NodeStorageReportEntrySchema),
});
export type SystemStorageReport = z.infer<typeof SystemStorageReportSchema>;

// --- Long-Session Summarize & Fork ---

export const ForkTaskMountStrategySchema = z.enum(["fresh_branch", "reuse_branch", "none"]);
export type ForkTaskMountStrategy = z.infer<typeof ForkTaskMountStrategySchema>;

export const TaskForkSummaryResultSchema = z.object({
  sourceTaskId: z.string(),
  suggestedTitle: z.string(),
  summaryMd: z.string(),
  sourceRunCount: z.number().int().nonnegative(),
  usedUtilityModel: z.boolean(),
  mountedRepos: z.array(
    z.object({
      repoId: z.string(),
      repoSlug: z.string(),
      mountSlug: z.string(),
      mountMode: MountModeSchema,
      branchName: z.string(),
    }),
  ),
});
export type TaskForkSummaryResult = z.infer<typeof TaskForkSummaryResultSchema>;

export const ForkTaskInputSchema = z.object({
  title: z.string().trim().min(1).max(200),
  summaryMd: z.string().max(120_000),
  mountStrategy: ForkTaskMountStrategySchema.default("fresh_branch"),
  archiveSource: z.boolean().default(false),
  defaultAgentId: z.string().trim().min(1).optional(),
  defaultModel: z.string().trim().min(1).optional(),
});
export type ForkTaskInput = z.infer<typeof ForkTaskInputSchema>;

export interface ForkTaskResult {
  task: TaskDetail;
  sourceTaskId: string;
  sourceArchived: boolean;
  mountedRepos: string[];
  skippedRepos: Array<{ slug: string; reason: string }>;
}

// --- Hub Post-Turn Drain & Deferred Restart ---

export const PendingHubRestartSchema = z.object({
  reason: z.enum(["restart", "update"]),
  requestedAt: z.number().int(),
  targetVersion: z.string().nullable().default(null),
  waitForIdle: z.boolean().default(true),
});
export type PendingHubRestart = z.infer<typeof PendingHubRestartSchema>;

export const HubDrainStatusSchema = z.object({
  draining: z.boolean(),
  activeRuns: z.number().int().nonnegative(),
  mode: z.enum(["hub-only", "embedded"]),
  pendingRestart: PendingHubRestartSchema.nullable(),
});
export type HubDrainStatus = z.infer<typeof HubDrainStatusSchema>;

const LegacyDirectMountSchema = z.object({
  taskId: z.string(),
  mountSlug: z.string(),
  worktreePath: z.string(),
});
export type LegacyDirectMount = z.infer<typeof LegacyDirectMountSchema>;

export const NodeReconcileRequestSchema = z.object({
  activeTaskIds: z.array(z.string()),
  trackedPgids: z.array(
    z.object({
      id: z.string(),
      taskId: z.string(),
      pgid: z.number().int(),
    }),
  ),
  knownRepos: z.array(
    z.object({
      repoId: z.string(),
      sourceGitDir: z.string(),
      legacyDirectMounts: z.array(LegacyDirectMountSchema).optional(),
    }),
  ),
});
export type NodeReconcileRequest = z.infer<typeof NodeReconcileRequestSchema>;

export const NodeReconcileResultSchema = z.object({
  deadProcessGroupIds: z.array(z.string()),
  killedOrphanPgids: z.array(z.number().int()),
  prunedWorktrees: z.array(z.string()),
  removedOrphanTaskDirs: z.array(z.string()),
});
export type NodeReconcileResult = z.infer<typeof NodeReconcileResultSchema>;

export const NodeMcpServerSpecSchema = z.object({
  name: z.string(),
  command: z.string(), // Must be absolute path for ACP v2 compliance
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
});
export type NodeMcpServerSpec = z.infer<typeof NodeMcpServerSpecSchema>;

export const NodeRunAttachmentSchema = z.object({
  id: z.string(),
  kind: AttachmentKindSchema,
  source: AttachmentSourceSchema.default("upload"),
  name: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  workspaceRelPath: z.string(),
  lineCount: z.number().int().nonnegative().nullable().optional(),
  hubLocalPath: z.string().nullable().optional(),
});
export type NodeRunAttachment = z.infer<typeof NodeRunAttachmentSchema>;

export const NodeExecuteRunRequestSchema = z.object({
  taskId: z.string(),
  runId: z.string(),
  dispatchId: z.string(),
  alias: z.string(),
  agentId: z.string(),
  model: z.string(),
  cwdScope: z.string().default("."),
  prompt: z.string(),
  botInstructions: z.string().max(5000).optional(),
  /** Only integration leads need provider phase metadata for external delivery. */
  botReplyPhases: z.literal(true).optional(),
  attachments: z.array(NodeRunAttachmentSchema).optional(),
  permissionMode: PermissionModeSchema.default("auto_edits"),
  readOnly: z.boolean().default(false),
  providerOptions: z.record(z.string(), z.string()).default({}),
  resumeProviderSessionId: z.string().nullable().default(null),
  forkFromSessionId: z.string().nullable().optional(),
  forkCursorId: z.string().nullable().optional(),
  /**
   * Context injected when the requested fork or resume falls back to a fresh session (the hub
   * sends a full task handoff for resumes), replacing the delta context for resume fallbacks.
   */
  forkFallbackContextMd: z.string().nullable().optional(),
  deltaContextMd: z.string().nullable().default(null),
  env: z.record(z.string(), z.string()).default({}),
  hostEnv: z.record(z.string(), z.string()).default({}),
  commandOverride: z.string().nullable().optional(),
  argsOverride: z.array(z.string()).nullable().optional(),
  mcpServers: z.array(NodeMcpServerSpecSchema).default([]),
  /**
   * When true, remote execution nodes provision their own local `vael-mcp` stdio bridge
   * tunneled back to the hub over the node WebSocket so MCP calls and attachment fetches work
   * even when the hub is bound to loopback or behind NAT.
   */
  enableVaelMcp: z.boolean().optional(),
});
export type NodeExecuteRunRequest = z.infer<typeof NodeExecuteRunRequestSchema>;

export const ConnectNodeInputSchema = z.object({
  url: z.string().min(1),
  alternateUrls: z.array(z.string().min(1)).max(8).optional(),
  pairingCode: z.string().min(1),
  name: z.string().trim().min(1).max(80).optional(),
  tags: z.array(z.string().trim().min(1)).optional(),
  sshHost: z.string().trim().nullable().optional(),
});
export type ConnectNodeInput = z.infer<typeof ConnectNodeInputSchema>;

export const TransportSecurityKindSchema = z.enum([
  "https",
  "loopback",
  "tailscale",
  "lan_http",
  "public_http",
]);

export const ProbeNodeEndpointsInputSchema = z.object({
  urls: z.array(z.string().min(1)).min(1).max(8),
});
export type ProbeNodeEndpointsInput = z.infer<typeof ProbeNodeEndpointsInputSchema>;

export const ProbeNodeEndpointResultSchema = z.object({
  url: z.string(),
  reachable: z.boolean(),
  latencyMs: z.number().int().nonnegative().nullable(),
  nodeId: z.string().nullable(),
  appVersion: z.string().nullable(),
  paired: z.boolean().nullable(),
  transportKind: TransportSecurityKindSchema.nullable(),
  encrypted: z.boolean(),
  error: z.string().nullable(),
});
export type ProbeNodeEndpointResult = z.infer<typeof ProbeNodeEndpointResultSchema>;

export const ProbeNodeEndpointsResponseSchema = z.object({
  recommendedUrl: z.string().nullable(),
  results: z.array(ProbeNodeEndpointResultSchema),
});
export type ProbeNodeEndpointsResponse = z.infer<typeof ProbeNodeEndpointsResponseSchema>;

export const NetworkAddressKindSchema = z.enum([
  "configured",
  "tailscale",
  "lan_default",
  "lan",
  "public",
  "cgnat",
  "loopback",
]);
export type NetworkAddressKind = z.infer<typeof NetworkAddressKindSchema>;

export const NetworkAddressCandidateSchema = z.object({
  url: z.string(),
  host: z.string(),
  iface: z.string().nullable(),
  kind: NetworkAddressKindSchema,
  label: z.string(),
  defaultRoute: z.boolean(),
  encrypted: z.boolean(),
});
export type NetworkAddressCandidate = z.infer<typeof NetworkAddressCandidateSchema>;

export const HubAddressesResponseSchema = z.object({
  listenHost: z.string(),
  listenPort: z.number().int(),
  loopbackOnly: z.boolean(),
  candidates: z.array(NetworkAddressCandidateSchema),
  skippedInterfaces: z.array(z.string()),
});
export type HubAddressesResponse = z.infer<typeof HubAddressesResponseSchema>;

export const UpdateNodeInputSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  tags: z.array(z.string().trim().min(1)).optional(),
  sshHost: z.string().trim().nullable().optional(),
  endpointUrl: z.string().trim().min(1).optional(),
  proxy: NodeProxyConfigInputSchema.optional(),
});
export type UpdateNodeInput = z.infer<typeof UpdateNodeInputSchema>;

export const CreateHubPairingCodeInputSchema = z.object({
  ttlSeconds: z.number().int().min(60).max(3600).default(600),
});
export type CreateHubPairingCodeInput = z.infer<typeof CreateHubPairingCodeInputSchema>;

export const ExchangeHubPairingCodeInputSchema = z.object({
  pairingCode: z.string().min(1),
  nodeId: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1).max(80).optional(),
});
export type ExchangeHubPairingCodeInput = z.infer<typeof ExchangeHubPairingCodeInputSchema>;

export const ExchangeHubPairingCodeResultSchema = z.object({
  nodeId: z.string(),
  nodeToken: z.string(),
  hubWsPath: z.string(),
});
export type ExchangeHubPairingCodeResult = z.infer<typeof ExchangeHubPairingCodeResultSchema>;

export const NodePairExchangeRequestSchema = z.object({
  pairingCode: z.string().min(1),
  hubId: z.string().min(1),
  hubLabel: z.string().optional(),
});
export type NodePairExchangeRequest = z.infer<typeof NodePairExchangeRequestSchema>;

export const NodeMcpProxyRequestSchema = z.object({
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]),
  path: z.string().startsWith("/api/mcp/"),
  authorization: z.string().min(1),
  contentType: z.string().optional(),
  bodyText: z.string().optional(),
});
export type NodeMcpProxyRequest = z.infer<typeof NodeMcpProxyRequestSchema>;

export const NodeMcpProxyResponseSchema = z.object({
  status: z.number().int(),
  contentType: z.string().optional(),
  bodyBase64: z.string(),
});
export type NodeMcpProxyResponse = z.infer<typeof NodeMcpProxyResponseSchema>;

export const NodeGetRepoDiffRequestSchema = z.object({
  mountId: z.string(),
  mountSlug: z.string(),
  nodeId: z.string(),
  worktreePath: z.string(),
  branchName: z.string(),
  baseRef: z.string(),
  /**
   * When set, diff the committed range `baseRef...headRef` (from their merge base) and list its
   * commits instead of diffing the working tree against `baseRef`.
   */
  headRef: z.string().optional(),
  /**
   * When `false`, returns changed file metadata and aggregate line counts without generating or
   * transferring per-file unified diff patches or commit logs. Defaults to `true`.
   */
  includePatches: z.boolean().optional(),
});
export type NodeGetRepoDiffRequest = z.infer<typeof NodeGetRepoDiffRequestSchema>;

export interface NodeDescriptor {
  id: string;
  name: string;
  transport: "in_process" | "ws";
  os: string;
  arch: string;
  sshHost: string | null;
  tags: string[];
  agents: string[];
  maxConcurrency: number;
  appVersion?: string | null;
  protocolVersion?: number | null;
  minProtocolVersion?: number | null;
  capabilities?: string[];
  updateStrategy?: UpdateStrategy;
  detectedSystemProxy?: string | null;
}

export const StartAgentAuthInputSchema = z.object({
  nodeId: z.string().optional(),
  methodId: z.string().min(1),
  methodName: z.string().optional(),
  envVars: z.record(z.string(), z.string()).optional(),
});
export type StartAgentAuthInput = z.infer<typeof StartAgentAuthInputSchema>;

export const RespondAuthElicitationInputSchema = z.object({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z.record(z.string(), z.unknown()).optional(),
});
export type RespondAuthElicitationInput = z.infer<typeof RespondAuthElicitationInputSchema>;

export const RelayAuthCallbackInputSchema = z.object({
  callbackUrl: z.string().min(1),
});
export type RelayAuthCallbackInput = z.infer<typeof RelayAuthCallbackInputSchema>;

export const RelayAuthCallbackResultSchema = z.object({
  relayed: z.boolean(),
  status: z.number().int(),
  message: z.string().nullable().optional(),
});
export type RelayAuthCallbackResult = z.infer<typeof RelayAuthCallbackResultSchema>;

export const RespondPermissionInputSchema = z.object({
  optionId: z.string().min(1).optional(),
  decision: z.enum(["allow_once", "allow_always", "reject"]).optional(),
});
export type RespondPermissionInput = z.infer<typeof RespondPermissionInputSchema>;

export const ElicitationContentValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(z.string()),
]);
export type ElicitationContentValue = z.infer<typeof ElicitationContentValueSchema>;

export const RespondRunElicitationInputSchema = z.object({
  action: z.enum(["accept", "decline", "cancel"]),
  content: z.record(z.string(), ElicitationContentValueSchema).optional(),
});
export type RespondRunElicitationInput = z.infer<typeof RespondRunElicitationInputSchema>;

export const UpdateRunPermissionModeInputSchema = z.object({
  permissionMode: PermissionModeSchema,
});
export type UpdateRunPermissionModeInput = z.infer<typeof UpdateRunPermissionModeInputSchema>;

export interface UpdateRunPermissionModeResult {
  run: RunRecord;
  autoApprovedCount: number;
}

export const NodeGetMountGitStatusRequestSchema = z.object({
  mountId: z.string(),
  mountSlug: z.string(),
  nodeId: z.string(),
  worktreePath: z.string(),
  branchName: z.string(),
  baseRef: z.string(),
});
export type NodeGetMountGitStatusRequest = z.infer<typeof NodeGetMountGitStatusRequestSchema>;

export const TaskFileEntrySchema = z.object({
  name: z.string(),
  path: z.string(),
  absolutePath: z.string().optional(),
  kind: z.enum(["file", "dir"]),
  sizeBytes: z.number().int().nonnegative().nullable(),
});
export type TaskFileEntry = z.infer<typeof TaskFileEntrySchema>;

export const ListTaskFilesInputSchema = z.object({
  relativeDir: z.string().default(""),
  showHidden: z.boolean().default(false),
  nodeId: z.string().optional(),
});
export type ListTaskFilesInput = z.infer<typeof ListTaskFilesInputSchema>;

export const NodeListTaskFilesRequestSchema = z.object({
  taskId: z.string(),
  relativeDir: z.string().default(""),
  showHidden: z.boolean().default(false),
});
export type NodeListTaskFilesRequest = z.infer<typeof NodeListTaskFilesRequestSchema>;

export const NodeListTaskFilesResultSchema = z.object({
  taskId: z.string(),
  currentDir: z.string(),
  parentDir: z.string().nullable(),
  entries: z.array(TaskFileEntrySchema),
});
export type NodeListTaskFilesResult = z.infer<typeof NodeListTaskFilesResultSchema>;

export const ReadTaskFileInputSchema = z.object({
  filePath: z.string().min(1),
  maxBytes: z.number().int().positive().max(2_000_000).optional(),
  nodeId: z.string().optional(),
});
export type ReadTaskFileInput = z.infer<typeof ReadTaskFileInputSchema>;

export const NodeReadTaskFileRequestSchema = z.object({
  taskId: z.string(),
  filePath: z.string().min(1),
  maxBytes: z.number().int().positive().max(2_000_000).optional(),
});
export type NodeReadTaskFileRequest = z.infer<typeof NodeReadTaskFileRequestSchema>;

export const NodeReadTaskFileResultSchema = z.object({
  taskId: z.string(),
  displayPath: z.string(),
  absolutePath: z.string(),
  mountSlug: z.string().nullable(),
  repoRelativePath: z.string().nullable(),
  kind: z.enum(["text", "image", "binary"]),
  mimeType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  truncated: z.boolean(),
  content: z.string().nullable(),
});
export type NodeReadTaskFileResult = z.infer<typeof NodeReadTaskFileResultSchema>;

export const NodeReadTaskFileRawRequestSchema = z.object({
  taskId: z.string(),
  filePath: z.string().min(1),
  maxBytes: z
    .number()
    .int()
    .positive()
    .max(MAX_FILE_DOWNLOAD_SIZE_MB * 1024 * 1024)
    .optional(),
  ifNoneMatch: z.string().optional(),
});
export type NodeReadTaskFileRawRequest = z.infer<typeof NodeReadTaskFileRawRequestSchema>;

export const NodeReadTaskFileRawResultSchema = z.object({
  taskId: z.string(),
  displayPath: z.string(),
  absolutePath: z.string(),
  mountSlug: z.string().nullable(),
  repoRelativePath: z.string().nullable(),
  mimeType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  etag: z.string(),
  notModified: z.boolean(),
  localFilePath: z.string().nullable().optional(),
  contentBase64: z.string().nullable().optional(),
});
export type NodeReadTaskFileRawResult = z.infer<typeof NodeReadTaskFileRawResultSchema>;

export const NodeBufferedRunEventSchema = z.object({
  seq: z.number().int().positive(),
  ts: z.number().int(),
  event: z.unknown(),
});
export type NodeBufferedRunEvent = {
  seq: number;
  ts: number;
  event: NormalizedRunEvent;
};

export const NodeManagedRunSummarySchema = z.object({
  runId: z.string(),
  taskId: z.string(),
  dispatchId: z.string(),
  status: z.enum(["running", "finished"]),
  latestEventSeq: z.number().int().nonnegative(),
  ackedEventSeq: z.number().int().nonnegative(),
  pendingPermissions: z.array(PendingPermissionRequestSchema).default([]),
  pendingElicitations: z.array(PendingElicitationRequestSchema).default([]),
});
export type NodeManagedRunSummary = z.infer<typeof NodeManagedRunSummarySchema>;

export const NodeReattachRunRequestSchema = z.object({
  runId: z.string(),
  dispatchId: z.string(),
  afterEventSeq: z.number().int().nonnegative().default(0),
});
export type NodeReattachRunRequest = z.infer<typeof NodeReattachRunRequestSchema>;

export interface NodeReattachRunResult {
  found: boolean;
  status: "running" | "finished" | "missing";
  latestEventSeq: number;
  events: NodeBufferedRunEvent[];
  pendingPermissions: PendingPermissionRequest[];
  pendingElicitations?: PendingElicitationRequest[];
}

export const NodeAckRunEventsRequestSchema = z.object({
  runId: z.string(),
  dispatchId: z.string(),
  ackedSeq: z.number().int().nonnegative(),
  terminalAck: z.boolean().default(false),
});
export type NodeAckRunEventsRequest = z.infer<typeof NodeAckRunEventsRequestSchema>;

export const NodeDrainRequestSchema = z.object({
  exitWhenIdle: z.boolean().default(false),
  /**
   * When true alongside `exitWhenIdle`, the drained node exits with a restartable non-zero status
   * code (75 / EX_TEMPFAIL) so OS service managers configured with `Restart=on-failure` (systemd)
   * or `KeepAlive.SuccessfulExit=false` (launchd) automatically launch the updated process.
   */
  restartOnExit: z.boolean().default(false),
});
export type NodeDrainRequest = z.infer<typeof NodeDrainRequestSchema>;

export const NodeDrainResultSchema = z.object({
  draining: z.boolean(),
  activeRuns: z.number().int().nonnegative(),
  exiting: z.boolean().default(false),
});
export type NodeDrainResult = z.infer<typeof NodeDrainResultSchema>;

// --- Interactive Terminal (PTY on Execution Node) ---

export const TerminalSessionStatusSchema = z.enum(["running", "exited"]);
export type TerminalSessionStatus = z.infer<typeof TerminalSessionStatusSchema>;

export const TerminalSessionRecordSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  nodeId: z.string(),
  title: z.string(),
  cwdScope: z.string(),
  cwdPath: z.string(),
  shell: z.string(),
  cols: z.number().int().positive(),
  rows: z.number().int().positive(),
  status: TerminalSessionStatusSchema,
  exitCode: z.number().int().nullable(),
  createdAt: z.number().int(),
  exitedAt: z.number().int().nullable(),
});
export type TerminalSessionRecord = z.infer<typeof TerminalSessionRecordSchema>;

export const CreateTerminalInputSchema = z.object({
  cwdScope: z.string().default("."),
  title: z.string().max(80).optional(),
  cols: z.number().int().min(10).max(500).default(100),
  rows: z.number().int().min(4).max(200).default(28),
  nodeId: z.string().optional(),
});
export type CreateTerminalInput = z.infer<typeof CreateTerminalInputSchema>;

export const NodeOpenTerminalRequestSchema = z.object({
  sessionId: z.string(),
  taskId: z.string(),
  cwdScope: z.string().default("."),
  title: z.string().optional(),
  cols: z.number().int().min(10).max(500).default(100),
  rows: z.number().int().min(4).max(200).default(28),
});
export type NodeOpenTerminalRequest = z.infer<typeof NodeOpenTerminalRequestSchema>;

export const NodeTerminalAttachResultSchema = z.object({
  session: TerminalSessionRecordSchema,
  replayBase64: z.string(),
});
export type NodeTerminalAttachResult = z.infer<typeof NodeTerminalAttachResultSchema>;

export const NodeTerminalOutputEventSchema = z.object({
  sessionId: z.string(),
  dataBase64: z.string(),
});
export type NodeTerminalOutputEvent = z.infer<typeof NodeTerminalOutputEventSchema>;

export const NodeTerminalExitEventSchema = z.object({
  sessionId: z.string(),
  exitCode: z.number().int().nullable(),
  exitedAt: z.number().int(),
});
export type NodeTerminalExitEvent = z.infer<typeof NodeTerminalExitEventSchema>;

export const RewindRunInputSchema = z
  .object({
    prompt: z.string().default(""),
    attachmentIds: z.array(z.string().min(1)).max(MAX_ATTACHMENTS_PER_TURN).optional(),
    references: z.array(PromptReferenceInputSchema).max(MAX_PROMPT_REFERENCES_PER_TURN).optional(),
    restoreCode: z.boolean().default(true),
    profileId: z.string().min(1).max(64).optional(),
    agentId: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    cwdScope: z.string().min(1).optional(),
    permissionMode: PermissionModeSchema.optional(),
    providerOptions: z.record(z.string(), z.string()).optional(),
  })
  .refine(
    (v) => v.prompt.trim().length > 0 || (v.attachmentIds?.length ?? 0) > 0,
    "Prompt or at least one attachment is required",
  );
export type RewindRunInput = z.infer<typeof RewindRunInputSchema>;

export const NodeCheckpointPreviousSnapshotHintSchema = z.object({
  headSha: z.string().nullable(),
  treeSha: z.string(),
  snapshotCommitSha: z.string(),
  refName: z.string(),
  submodules: z
    .array(
      z.object({
        path: z.string(),
        headSha: z.string(),
        treeSha: z.string(),
        snapshotCommitSha: z.string(),
        refName: z.string(),
      }),
    )
    .optional(),
});
export type NodeCheckpointPreviousSnapshotHint = z.infer<
  typeof NodeCheckpointPreviousSnapshotHintSchema
>;

export const NodeCheckpointMountSpecSchema = z.object({
  mountId: z.string(),
  mountSlug: z.string(),
  nodeId: z.string(),
  worktreePath: z.string(),
  branchName: z.string(),
  previousSnapshot: NodeCheckpointPreviousSnapshotHintSchema.optional(),
});
export type NodeCheckpointMountSpec = z.infer<typeof NodeCheckpointMountSpecSchema>;

export const NodeCaptureCheckpointRequestSchema = z.object({
  taskId: z.string(),
  checkpointId: z.string(),
  mounts: z.array(NodeCheckpointMountSpecSchema),
});
export type NodeCaptureCheckpointRequest = z.infer<typeof NodeCaptureCheckpointRequestSchema>;

export const NodeCaptureCheckpointResultSchema = z.object({
  repos: z.array(RunCheckpointRepoSnapshotSchema),
});
export type NodeCaptureCheckpointResult = z.infer<typeof NodeCaptureCheckpointResultSchema>;

export const NodeInspectCheckpointDiffRequestSchema = z.object({
  taskId: z.string(),
  snapshots: z.array(RunCheckpointRepoSnapshotSchema),
});
export type NodeInspectCheckpointDiffRequest = z.infer<
  typeof NodeInspectCheckpointDiffRequestSchema
>;

export const NodeInspectCheckpointDiffResultSchema = z.object({
  repos: z.array(RewindRepoPreviewSchema),
});
export type NodeInspectCheckpointDiffResult = z.infer<typeof NodeInspectCheckpointDiffResultSchema>;

export const NodeRestoreCheckpointRequestSchema = z.object({
  taskId: z.string(),
  snapshots: z.array(RunCheckpointRepoSnapshotSchema),
});
export type NodeRestoreCheckpointRequest = z.infer<typeof NodeRestoreCheckpointRequestSchema>;

export const NodeRestoreCheckpointResultSchema = z.object({
  restoredSlugs: z.array(z.string()),
  skippedSlugs: z.array(z.object({ mountSlug: z.string(), reason: z.string() })),
});
export type NodeRestoreCheckpointResult = z.infer<typeof NodeRestoreCheckpointResultSchema>;

export const NodePruneCheckpointsRequestSchema = z.object({
  taskId: z.string(),
  worktreePaths: z.array(z.string()),
});
export type NodePruneCheckpointsRequest = z.infer<typeof NodePruneCheckpointsRequestSchema>;

export interface NodeTerminalEventListener {
  onOutput: (event: NodeTerminalOutputEvent) => void;
  onExit: (event: NodeTerminalExitEvent) => void;
}

export interface NodeCompleteTextRequest {
  agentId: string;
  model?: string | null;
  prompt: string;
  providerOptions?: Record<string, string>;
  commandOverride?: string | null;
  argsOverride?: string[] | null;
  hostEnv?: Record<string, string>;
  timeoutMs?: number;
  maxOutputChars?: number;
}

export interface NodeCompleteTextResult {
  text: string;
  agentId: string;
  model: string;
}

export interface NodeExecutor {
  readonly descriptor: NodeDescriptor;
  inspectLocalRepo(localPath: string): Promise<InspectedLocalRepo>;
  browseDirectory(input?: { path?: string; showHidden?: boolean }): Promise<BrowseDirectoryResult>;
  cloneRepo(input: NodeCloneRepoRequest): Promise<InspectedLocalRepo>;
  createLocalRepo(input: NodeCreateRepoRequest): Promise<InspectedLocalRepo>;
  listSkills?(): Promise<GlobalSkillRecord[]>;
  listAgents(options?: {
    refreshRegistry?: boolean;
    proxy?: NodeProxyConfig;
  }): Promise<AgentCatalogEntry[]>;
  installAgent(
    agentId: string,
    onProgress?: (progress: AgentSetupProgress) => void,
    options?: { signal?: AbortSignal; proxy?: NodeProxyConfig },
  ): Promise<AgentInstallResult>;
  testProxy?(input?: { proxy?: NodeProxyConfig; targetUrl?: string }): Promise<NodeProxyTestResult>;
  cancelAgentSetup?(agentId: string): Promise<void>;
  probeAgent(
    agentId: string,
    overrides?: {
      commandOverride?: string | null;
      argsOverride?: string[] | null;
      hostEnv?: Record<string, string>;
    },
    onProgress?: (progress: AgentSetupProgress) => void,
    options?: { signal?: AbortSignal },
  ): Promise<AgentProbeResult>;
  completeText?(
    input: NodeCompleteTextRequest,
    options?: { signal?: AbortSignal },
  ): Promise<NodeCompleteTextResult>;
  dispose?(): Promise<void> | void;
  startAgentAuth?(
    input: {
      sessionId: string;
      agentId: string;
      methodId: string;
      methodName: string;
      commandOverride?: string | null;
      argsOverride?: string[] | null;
      hostEnv?: Record<string, string>;
    },
    onUpdate: (state: AuthSessionState) => void,
  ): Promise<AuthSessionState>;
  respondAgentAuth?(sessionId: string, response: RespondAuthElicitationInput): Promise<void>;
  cancelAgentAuth?(sessionId: string): Promise<void>;
  relayAgentAuthCallback?(sessionId: string, callbackUrl: string): Promise<RelayAuthCallbackResult>;
  logoutAgent?(
    agentId: string,
    overrides?: {
      commandOverride?: string | null;
      argsOverride?: string[] | null;
      hostEnv?: Record<string, string>;
    },
  ): Promise<void>;
  ensureTaskWorkspace(input: {
    taskId: string;
    specMd: string;
    portSlot: { slotId: number; portBase: number; portEnd: number };
  }): Promise<{ taskDir: string; workspaceDir: string; envFilePath: string }>;
  mountRepo(input: NodeMountRepoRequest): Promise<NodeMountRepoResult>;
  listRepoRefs?(input: NodeListRepoRefsRequest): Promise<RepoRefsResult>;
  retargetMount?(input: NodeRetargetMountRequest): Promise<NodeRetargetMountResult>;
  unmountRepo(input: NodeUnmountRepoRequest): Promise<void>;
  getRepoDiff(input: NodeGetRepoDiffRequest): Promise<TaskRepoDiff>;
  getMountGitStatus?(input: NodeGetMountGitStatusRequest): Promise<MountGitStatus>;
  listTaskFiles?(input: NodeListTaskFilesRequest): Promise<NodeListTaskFilesResult>;
  readTaskFile?(input: NodeReadTaskFileRequest): Promise<NodeReadTaskFileResult>;
  readTaskFileRaw?(input: NodeReadTaskFileRawRequest): Promise<NodeReadTaskFileRawResult>;
  captureCheckpoint?(input: NodeCaptureCheckpointRequest): Promise<NodeCaptureCheckpointResult>;
  inspectCheckpointDiff?(
    input: NodeInspectCheckpointDiffRequest,
  ): Promise<NodeInspectCheckpointDiffResult>;
  restoreCheckpoint?(input: NodeRestoreCheckpointRequest): Promise<NodeRestoreCheckpointResult>;
  pruneTaskCheckpoints?(input: NodePruneCheckpointsRequest): Promise<void>;
  executeRun(
    input: NodeExecuteRunRequest,
    onEvent: (event: NormalizedRunEvent) => void | Promise<void>,
    onPermissionRequest?: (request: PendingPermissionRequest) => void | Promise<void>,
    onElicitationRequest?: (request: PendingElicitationRequest) => void | Promise<void>,
  ): Promise<void>;
  startRun?(input: NodeExecuteRunRequest): Promise<{ accepted: boolean }>;
  reattachRun?(input: NodeReattachRunRequest): Promise<NodeReattachRunResult>;
  ackRunEvents?(input: NodeAckRunEventsRequest): Promise<void>;
  drain?(input?: NodeDrainRequest): Promise<NodeDrainResult>;
  selfUpdate?(input: NodeSelfUpdateRequest): Promise<NodeSelfUpdateResult>;
  respondRunPermission?(
    runId: string,
    requestId: string,
    response: RespondPermissionInput,
  ): Promise<void>;
  respondRunElicitation?(
    runId: string,
    requestId: string,
    response: RespondRunElicitationInput,
  ): Promise<void>;
  updateRunPermissionMode?(
    runId: string,
    permissionMode: PermissionMode,
  ): Promise<{ autoApprovedRequestIds: string[] }>;
  cancelRun(runId: string): Promise<void>;
  openTerminal?(input: NodeOpenTerminalRequest): Promise<TerminalSessionRecord>;
  listTerminals?(taskId?: string): Promise<TerminalSessionRecord[]>;
  attachTerminal?(sessionId: string): Promise<NodeTerminalAttachResult>;
  writeTerminal?(sessionId: string, dataBase64: string): Promise<void>;
  resizeTerminal?(sessionId: string, cols: number, rows: number): Promise<void>;
  closeTerminal?(sessionId: string): Promise<void>;
  closeTaskTerminals?(taskId: string): Promise<void>;
  subscribeTerminalEvents?(listener: NodeTerminalEventListener): () => void;
  cleanupTask(input: NodeCleanupTaskRequest): Promise<NodeCleanupTaskResult>;
  reconcile(input: NodeReconcileRequest): Promise<NodeReconcileResult>;
  getStorageUsage?(input: NodeStorageUsageRequest): Promise<NodeStorageUsageResult>;
  pruneMergedBranches?(
    input: NodePruneMergedBranchesRequest,
  ): Promise<NodePruneMergedBranchesResult>;
}

// --- Hub Migration & Seamless Handoff ---

export interface HubMigrationState {
  migratedToUrl: string;
  targetNodeId: string | null;
  migratedAt: number;
  reattachPairingCode: string | null;
  reattachCodeExpiresAt: number | null;
}

export interface HubHandoffPairedMachineHint {
  nodeId: string;
  name: string;
  status: string;
  connectionMode: string;
  endpointUrl: string | null;
  suggestedHubUrl: string | null;
}

export interface HubHandoffStatusResponse {
  migrated: HubMigrationState | null;
  localNodeId: string | null;
  mode: "hub-only" | "embedded";
  activeRuns: number;
  pairedMachines: HubHandoffPairedMachineHint[];
}

export interface HubHandoffReceiveCodeResponse {
  code: string;
  handoffUri: string;
  url: string;
  alternateUrls: string[];
  expiresAt: number;
  targetNodeId: string | null;
}

export interface HubBundleImportResponse {
  targetDataDir: string;
  targetDbPath: string;
  importedSourceNodeId: string | null;
  newMachineNodeId: string;
  promotedExistingNode: boolean;
  reattachPairingCode: string;
  reattachCodeExpiresAt: number;
  tasksImported: number;
  nodesImported: number;
  reposImported: number;
  attachmentsRestored: number;
  backupDbPath: string | null;
  reloaded: boolean;
  restartRequired: boolean;
}

export const HubHandoffPushInputSchema = z.object({
  targetUrl: z.string().min(1),
  alternateUrls: z.array(z.string().min(1)).max(6).optional(),
  handoffCode: z.string().min(1).optional(),
  targetAuthToken: z.string().min(1).optional(),
  force: z.boolean().default(true),
  allowActiveRuns: z.boolean().default(false),
  markMigrated: z.boolean().default(true),
});
export type HubHandoffPushInput = z.infer<typeof HubHandoffPushInputSchema>;

export interface HubHandoffPushResult {
  ok: true;
  targetUrl: string;
  targetNodeId: string | null;
  importedSourceNodeId: string | null;
  promotedExistingNode: boolean;
  reattachPairingCode: string;
  reattachCodeExpiresAt: number;
  reattachCommand: string;
  tasksImported: number;
  nodesImported: number;
  reposImported: number;
  attachmentsRestored: number;
  reloaded: boolean;
  restartRequired: boolean;
  migrated: HubMigrationState | null;
}
