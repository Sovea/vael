import { z } from "zod";
import { BotTaskOriginSchema } from "./bots.js";
import { defaultNodeProxyPublicConfig, NodeProxyPublicConfigSchema } from "./proxy.js";
import { UpdateStrategySchema } from "./version.js";

export const NodeTransportSchema = z.enum(["in_process", "ws"]);
export type NodeTransport = z.infer<typeof NodeTransportSchema>;

export const NodeConnectionModeSchema = z.enum(["in_process", "hub_outbound", "node_outbound"]);
export type NodeConnectionMode = z.infer<typeof NodeConnectionModeSchema>;

export const NodeStatusSchema = z.enum(["online", "offline", "draining", "incompatible"]);
export type NodeStatus = z.infer<typeof NodeStatusSchema>;

export const RepoSourceModeSchema = z.enum(["local", "bare_pool"]);
export type RepoSourceMode = z.infer<typeof RepoSourceModeSchema>;

export const TaskStatusSchema = z.enum([
  "active",
  "needs_decision",
  "failed",
  "completed",
  "killed",
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const PermissionModeSchema = z.enum(["ask", "auto_edits", "full_auto"]);
export type PermissionMode = z.infer<typeof PermissionModeSchema>;

export const DelegationPolicySchema = z.enum(["auto", "same_model", "manual"]);
export type DelegationPolicy = z.infer<typeof DelegationPolicySchema>;

export const DefaultBaseStrategySchema = z.enum(["remote_default", "local_head"]);
export type DefaultBaseStrategy = z.infer<typeof DefaultBaseStrategySchema>;

export const TaskRepoStatusSchema = z.enum(["mounting", "mounted", "unmounted", "error"]);
export type TaskRepoStatus = z.infer<typeof TaskRepoStatusSchema>;

export const MountModeSchema = z.enum(["worktree", "direct"]);
export type MountMode = z.infer<typeof MountModeSchema>;

export const RunRoleSchema = z.enum(["lead", "worker", "reviewer", "researcher"]);
export type RunRole = z.infer<typeof RunRoleSchema>;

export const RunTriggerKindSchema = z.enum([
  "user",
  "decision_resume",
  "child_wakeup",
  "delegation",
  "review",
  "counsel",
]);
export type RunTriggerKind = z.infer<typeof RunTriggerKindSchema>;

/**
 * True for runs that go on beside the conversation (reviews and counsel). They never change the
 * task's status or block the composer, and their output reaches the Lead only when the user hands
 * it over.
 */
export function isSideRunTrigger(triggerKind: string | null | undefined): boolean {
  return triggerKind === "review" || triggerKind === "counsel";
}

/**
 * Who decided which agent and model a run uses. Recorded once at admission so routing is
 * visible per run and measurable across runs.
 */
export const RunRoutingSourceSchema = z.enum([
  /** The user picked the agent/model (or the task default) for a top-level turn. */
  "user_selected",
  /** The user picked an execution preset for a top-level turn. */
  "user_preset",
  /** The Lead delegated and named an agent and/or model. */
  "lead_explicit",
  /** The Lead delegated and named an execution preset. */
  "lead_preset",
  /** The Lead delegated without naming a model, so the child inherited the parent's. */
  "inherited",
  /** Continues an earlier run's selection (child wake-up, decision resume, retry). */
  "resume",
  /** Started by a Vael policy such as the automatic cross-family review. */
  "policy_review",
  /** Recorded before routing was tracked. */
  "legacy",
]);
export type RunRoutingSource = z.infer<typeof RunRoutingSourceSchema>;

export const RunStatusSchema = z.enum([
  "queued",
  "starting",
  "running",
  "waiting_decision",
  "waiting_children",
  "waiting_node",
  "completed",
  "failed",
  "cancelled",
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const DecisionStatusSchema = z.enum(["pending", "answered", "dismissed", "superseded"]);
export type DecisionStatus = z.infer<typeof DecisionStatusSchema>;

export const ArtifactKindSchema = z.enum([
  "brief",
  "check",
  "pr",
  "diff",
  "log",
  "screenshot",
  "video",
  "link",
]);
export type ArtifactKind = z.infer<typeof ArtifactKindSchema>;

export const ArtifactStatusSchema = z.enum(["pass", "fail", "info"]);
export type ArtifactStatus = z.infer<typeof ArtifactStatusSchema>;

export const ArtifactFreshnessSchema = z.enum(["fresh", "stale", "unanchored"]);
export type ArtifactFreshness = z.infer<typeof ArtifactFreshnessSchema>;

export const OutboxCommandTypeSchema = z.enum([
  "mount_repo",
  "unmount_repo",
  "start_run",
  "resume_run",
  "cancel_run",
  "cleanup_task",
]);
export type OutboxCommandType = z.infer<typeof OutboxCommandTypeSchema>;

export const OutboxStatusSchema = z.enum(["pending", "in_flight", "acked", "failed", "dead"]);
export type OutboxStatus = z.infer<typeof OutboxStatusSchema>;

export const DiscoveredSkillSchema = z.object({
  name: z.string(),
  repoSlug: z.string(),
  namespacedName: z.string(),
  sourceDir: z.string(),
  skillFilePath: z.string(),
  projectedPath: z.string().nullable(),
  description: z.string(),
});
export type DiscoveredSkill = z.infer<typeof DiscoveredSkillSchema>;

export const NodeRecordSchema = z.object({
  id: z.string(),
  name: z.string(),
  transport: NodeTransportSchema,
  connectionMode: NodeConnectionModeSchema.default("in_process"),
  endpointUrl: z.string().nullable().default(null),
  lastError: z.string().nullable().default(null),
  os: z.string(),
  arch: z.string(),
  sshHost: z.string().nullable(),
  tags: z.array(z.string()),
  agents: z.array(z.string()),
  maxConcurrency: z.number().int().positive(),
  status: NodeStatusSchema,
  appVersion: z.string().nullable().default(null),
  protocolVersion: z.number().int().nullable().default(null),
  capabilities: z.array(z.string()).default([]),
  updateStrategy: UpdateStrategySchema.default("manual"),
  proxy: NodeProxyPublicConfigSchema.default(defaultNodeProxyPublicConfig),
  detectedSystemProxy: z.string().nullable().default(null),
  lastHeartbeatAt: z.number().int().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type NodeRecord = z.infer<typeof NodeRecordSchema>;

export const HubPairingCodeRecordSchema = z.object({
  id: z.string(),
  code: z.string(),
  expiresAt: z.number().int(),
  createdAt: z.number().int(),
});
export type HubPairingCodeRecord = z.infer<typeof HubPairingCodeRecordSchema>;

export const RepoRecordSchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  remoteUrl: z.string().nullable(),
  defaultBranch: z.string(),
  stack: z.array(z.string()),
  summary: z.string(),
  envCopyPatterns: z.array(z.string()),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type RepoRecord = z.infer<typeof RepoRecordSchema>;

export const NodeRepoRecordSchema = z.object({
  id: z.string(),
  nodeId: z.string(),
  repoId: z.string(),
  sourceMode: RepoSourceModeSchema,
  localPath: z.string().nullable(),
  barePath: z.string().nullable(),
  lastIndexedAt: z.number().int().nullable(),
});
export type NodeRepoRecord = z.infer<typeof NodeRepoRecordSchema>;

export const RepoWithLocationsSchema = RepoRecordSchema.extend({
  locations: z.array(NodeRepoRecordSchema),
});
export type RepoWithLocations = z.infer<typeof RepoWithLocationsSchema>;

export const TaskRepoRecordSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  nodeId: z.string(),
  repoId: z.string(),
  mountSlug: z.string(),
  mountMode: MountModeSchema.default("worktree"),
  worktreePath: z.string(),
  branchName: z.string(),
  baseRef: z.string(),
  status: TaskRepoStatusSchema,
  discoveredInstructions: z.array(z.string()).default([]),
  discoveredSkills: z.array(DiscoveredSkillSchema).default([]),
  lastHeadSha: z.string().nullable().default(null),
  mountedAt: z.number().int(),
  unmountedAt: z.number().int().nullable(),
});
export type TaskRepoRecord = z.infer<typeof TaskRepoRecordSchema>;

export const PortLeaseSchema = z.object({
  nodeId: z.string(),
  slotId: z.number().int().positive(),
  taskId: z.string(),
  portBase: z.number().int(),
  portEnd: z.number().int(),
  leasedAt: z.number().int(),
});
export type PortLease = z.infer<typeof PortLeaseSchema>;

export const AttachmentKindSchema = z.enum(["image", "file"]);
export type AttachmentKind = z.infer<typeof AttachmentKindSchema>;

export const AttachmentSourceSchema = z.enum(["upload", "paste", "pasted_text"]);
export type AttachmentSource = z.infer<typeof AttachmentSourceSchema>;

export const AttachmentRecordSchema = z.object({
  id: z.string(),
  taskId: z.string().nullable(),
  runId: z.string().nullable(),
  kind: AttachmentKindSchema,
  source: AttachmentSourceSchema.default("upload"),
  name: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  sha256: z.string(),
  workspaceRelPath: z.string().nullable().default(null),
  lineCount: z.number().int().nonnegative().nullable().optional(),
  previewText: z.string().nullable().optional(),
  createdAt: z.number().int(),
});
export type AttachmentRecord = z.infer<typeof AttachmentRecordSchema>;

export const RunToolCallRecordSchema = z.object({
  id: z.string(),
  name: z.string(),
  status: z.enum(["running", "completed", "failed"]),
  kind: z.string().optional(),
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  inputTruncated: z.boolean().optional(),
  inputTotalChars: z.number().int().nonnegative().optional(),
  outputTruncated: z.boolean().optional(),
  outputTotalChars: z.number().int().nonnegative().optional(),
  startedAt: z.number().int().optional(),
  endedAt: z.number().int().optional(),
});
export type RunToolCallRecord = z.infer<typeof RunToolCallRecordSchema>;

export const AssistantPhaseSchema = z.enum(["commentary", "final_answer"]);
export type AssistantPhase = z.infer<typeof AssistantPhaseSchema>;

export const RunTranscriptBlockSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("text"),
    messageId: z.string().optional(),
    phase: AssistantPhaseSchema.optional(),
    text: z.string(),
  }),
  z.object({
    kind: z.literal("thought"),
    messageId: z.string().optional(),
    text: z.string(),
  }),
  z.object({
    kind: z.literal("tool"),
    tool: RunToolCallRecordSchema,
  }),
]);
export type RunTranscriptBlock = z.infer<typeof RunTranscriptBlockSchema>;

export const RunTranscriptSchema = z.object({
  assistantText: z.string().default(""),
  thoughtText: z.string().default(""),
  tools: z.array(RunToolCallRecordSchema).default([]),
  blocks: z.array(RunTranscriptBlockSchema).optional(),
  /** Index after the latest tool event when a result updated an earlier block in place. */
  lastToolBoundary: z.number().int().nonnegative().optional(),
  /** Only needed when the bounded block list cannot represent the complete integration reply. */
  integrationReply: z.string().optional(),
});
export type RunTranscript = z.infer<typeof RunTranscriptSchema>;

export const RunRecordSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  nodeId: z.string(),
  parentRunId: z.string().nullable(),
  retriedFromRunId: z.string().nullable().default(null),
  steeredFromRunId: z.string().nullable().default(null),
  profileId: z.string().nullable().default(null),
  alias: z.string(),
  role: RunRoleSchema,
  triggerKind: RunTriggerKindSchema.default("user"),
  routingSource: RunRoutingSourceSchema.default("legacy"),
  routingReason: z.string().nullable().default(null),
  agentId: z.string(),
  model: z.string(),
  cwdScope: z.string(),
  prompt: z.string(),
  attachments: z.array(AttachmentRecordSchema).default([]),
  permissionMode: PermissionModeSchema.default("auto_edits"),
  readOnly: z.boolean().default(false),
  permissionModeLocked: z.boolean().optional(),
  providerOptions: z.record(z.string(), z.string()).default({}),
  providerSessionId: z.string().nullable(),
  providerCursorBefore: z.string().nullable().default(null),
  supersededByRewindId: z.string().nullable().default(null),
  currentDispatchId: z.string().nullable(),
  status: RunStatusSchema,
  waitingForRunIds: z.array(z.string()).default([]),
  summary: z.string().nullable(),
  transcript: RunTranscriptSchema.nullable().optional(),
  errorMessage: z.string().nullable(),
  interruptedReason: z.string().nullable().default(null),
  tokenUsage: z.record(z.string(), z.unknown()).nullable(),
  createdAt: z.number().int(),
  startedAt: z.number().int().nullable(),
  endedAt: z.number().int().nullable(),
});
export type RunRecord = z.infer<typeof RunRecordSchema>;

export const PendingPermissionOptionSchema = z.object({
  optionId: z.string(),
  name: z.string(),
  kind: z.string(),
});
export type PendingPermissionOption = z.infer<typeof PendingPermissionOptionSchema>;

export const PendingPermissionRequestSchema = z.object({
  requestId: z.string(),
  taskId: z.string(),
  runId: z.string(),
  nodeId: z.string(),
  toolTitle: z.string(),
  toolKind: z.string().nullable().optional(),
  rawInput: z.unknown().optional(),
  options: z.array(PendingPermissionOptionSchema),
  createdAt: z.number().int(),
});
export type PendingPermissionRequest = z.infer<typeof PendingPermissionRequestSchema>;

export const ElicitationOptionSchema = z.object({
  value: z.string(),
  label: z.string(),
  description: z.string().nullable().optional(),
});
export type ElicitationOption = z.infer<typeof ElicitationOptionSchema>;

export const RunElicitationFieldSchema = z.object({
  name: z.string(),
  title: z.string(),
  description: z.string().nullable().optional(),
  type: z.enum(["string", "number", "integer", "boolean", "enum", "multiselect"]).default("string"),
  required: z.boolean().default(false),
  secret: z.boolean().default(false),
  format: z.enum(["email", "uri", "date", "date-time"]).nullable().optional(),
  minLength: z.number().int().nonnegative().nullable().optional(),
  maxLength: z.number().int().nonnegative().nullable().optional(),
  pattern: z.string().nullable().optional(),
  minimum: z.number().nullable().optional(),
  maximum: z.number().nullable().optional(),
  minItems: z.number().int().nonnegative().nullable().optional(),
  maxItems: z.number().int().nonnegative().nullable().optional(),
  options: z.array(ElicitationOptionSchema).optional(),
  defaultValue: z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]).optional(),
});
export type RunElicitationField = z.infer<typeof RunElicitationFieldSchema>;

export const PendingElicitationRequestSchema = z.object({
  requestId: z.string(),
  taskId: z.string(),
  runId: z.string(),
  nodeId: z.string(),
  toolCallId: z.string().nullable().optional(),
  mode: z.enum(["form", "url"]),
  title: z.string().nullable().optional(),
  message: z.string(),
  description: z.string().nullable().optional(),
  url: z.string().nullable().optional(),
  fields: z.array(RunElicitationFieldSchema).default([]),
  createdAt: z.number().int(),
});
export type PendingElicitationRequest = z.infer<typeof PendingElicitationRequestSchema>;

export const ProviderSessionRecordSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  nodeId: z.string(),
  alias: z.string(),
  agentId: z.string(),
  model: z.string(),
  providerSessionId: z.string(),
  syncedUntilSeq: z.number().int(),
  lastActiveAt: z.number().int(),
});
export type ProviderSessionRecord = z.infer<typeof ProviderSessionRecordSchema>;

export const DecisionOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  description: z.string().optional(),
  recommended: z.boolean().optional(),
});
export type DecisionOption = z.infer<typeof DecisionOptionSchema>;

export const DecisionRecordSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  runId: z.string(),
  title: z.string(),
  contextMd: z.string(),
  options: z.array(DecisionOptionSchema),
  allowFreeform: z.boolean(),
  status: DecisionStatusSchema,
  selectedOption: z.string().nullable(),
  answerText: z.string().nullable(),
  createdAt: z.number().int(),
  answeredAt: z.number().int().nullable(),
  supersededReason: z.string().nullable().default(null),
  supersededAt: z.number().int().nullable().default(null),
});
export type DecisionRecord = z.infer<typeof DecisionRecordSchema>;

export const ArtifactRecordSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  runId: z.string().nullable(),
  nodeId: z.string().nullable(),
  kind: ArtifactKindSchema,
  title: z.string(),
  status: ArtifactStatusSchema.nullable(),
  pathOrUrl: z.string().nullable(),
  metadata: z.record(z.string(), z.unknown()),
  repoHeadShas: z.record(z.string(), z.string()).default({}),
  freshness: ArtifactFreshnessSchema.default("unanchored"),
  staleRepos: z.array(z.string()).default([]),
  createdAt: z.number().int(),
});
export type ArtifactRecord = z.infer<typeof ArtifactRecordSchema>;

export const QueuePausedReasonSchema = z.enum([
  "run_failed",
  "run_cancelled",
  "waiting_decision",
  "waiting_children",
]);
export type QueuePausedReason = z.infer<typeof QueuePausedReasonSchema>;

export const QueuedMessageRecordSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  position: z.number().int(),
  prompt: z.string(),
  attachments: z.array(AttachmentRecordSchema).default([]),
  profileId: z.string().nullable().default(null),
  agentId: z.string(),
  model: z.string(),
  cwdScope: z.string().default("."),
  permissionMode: PermissionModeSchema.default("auto_edits"),
  readOnly: z.boolean().default(false),
  providerOptions: z.record(z.string(), z.string()).default({}),
  nodeId: z.string().nullable().default(null),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type QueuedMessageRecord = z.infer<typeof QueuedMessageRecordSchema>;

export const TaskTitleSourceSchema = z.enum(["heuristic", "auto", "user"]);
export type TaskTitleSource = z.infer<typeof TaskTitleSourceSchema>;

export const TaskRecordSchema = z.object({
  botOrigin: BotTaskOriginSchema.optional(),
  id: z.string(),
  title: z.string(),
  titleSource: TaskTitleSourceSchema.default("heuristic"),
  titleVersion: z.number().int().nonnegative().default(0),
  specMd: z.string(),
  status: TaskStatusSchema,
  preferredNodeId: z.string().nullable(),
  defaultAgentId: z.string().nullable(),
  defaultModel: z.string().nullable(),
  queuePausedReason: QueuePausedReasonSchema.nullable().default(null),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  closedAt: z.number().int().nullable(),
});
export type TaskRecord = z.infer<typeof TaskRecordSchema>;

export const RunIndexItemSchema = z.object({
  id: z.string(),
  parentRunId: z.string().nullable(),
  retriedFromRunId: z.string().nullable().default(null),
  steeredFromRunId: z.string().nullable().default(null),
  profileId: z.string().nullable().default(null),
  alias: z.string(),
  role: RunRoleSchema,
  triggerKind: RunTriggerKindSchema.default("user"),
  agentId: z.string(),
  model: z.string(),
  cwdScope: z.string(),
  status: RunStatusSchema,
  promptPreview: z.string(),
  replyPreview: z.string(),
  hasDecision: z.boolean().default(false),
  createdAt: z.number().int(),
});
export type RunIndexItem = z.infer<typeof RunIndexItemSchema>;

export const RunCheckpointKindSchema = z.enum(["pre_run", "pre_rewind"]);
export type RunCheckpointKind = z.infer<typeof RunCheckpointKindSchema>;

export const RunCheckpointRepoSnapshotSchema = z.object({
  mountId: z.string(),
  mountSlug: z.string(),
  nodeId: z.string(),
  worktreePath: z.string(),
  branchName: z.string(),
  headSha: z.string().nullable(),
  treeSha: z.string().nullable(),
  snapshotCommitSha: z.string().nullable(),
  refName: z.string().nullable(),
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
  skippedReason: z.string().nullable().default(null),
});
export type RunCheckpointRepoSnapshot = z.infer<typeof RunCheckpointRepoSnapshotSchema>;

export const RunCheckpointRecordSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  runId: z.string().nullable(),
  kind: RunCheckpointKindSchema,
  repos: z.array(RunCheckpointRepoSnapshotSchema).default([]),
  createdAt: z.number().int(),
});
export type RunCheckpointRecord = z.infer<typeof RunCheckpointRecordSchema>;

export const TaskRewindSessionModeSchema = z.enum(["acp_fork", "session_reuse", "context_replay"]);
export type TaskRewindSessionMode = z.infer<typeof TaskRewindSessionModeSchema>;

export const TaskRewindRecordSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  targetRunId: z.string(),
  replacementRunId: z.string().nullable(),
  restoredCheckpointId: z.string().nullable(),
  safetyCheckpointId: z.string().nullable(),
  codeRestored: z.boolean(),
  sessionMode: TaskRewindSessionModeSchema,
  supersededCount: z.number().int().nonnegative().default(0),
  undoneAt: z.number().int().nullable().default(null),
  createdAt: z.number().int(),
});
export type TaskRewindRecord = z.infer<typeof TaskRewindRecordSchema>;

export const RewindRepoPreviewSchema = z.object({
  mountSlug: z.string(),
  nodeId: z.string(),
  hasChanges: z.boolean(),
  changedFilesCount: z.number().int().nonnegative(),
  headChanged: z.boolean(),
  pushedAheadOfCheckpoint: z.boolean(),
  skippedReason: z.string().nullable().default(null),
  mountedAfterCheckpoint: z.boolean().default(false),
});
export type RewindRepoPreview = z.infer<typeof RewindRepoPreviewSchema>;

export const RunRewindPreviewSchema = z.object({
  runId: z.string(),
  taskId: z.string(),
  turnNumber: z.number().int().positive(),
  checkpointId: z.string().nullable(),
  hasCodeChanges: z.boolean(),
  supersededRunCount: z.number().int().nonnegative(),
  sessionMode: TaskRewindSessionModeSchema,
  repos: z.array(RewindRepoPreviewSchema).default([]),
  warnings: z.array(z.string()).default([]),
});
export type RunRewindPreview = z.infer<typeof RunRewindPreviewSchema>;

export const UndoRewindPreviewSchema = z.object({
  rewindId: z.string(),
  taskId: z.string(),
  canUndo: z.boolean(),
  reason: z.string().nullable().default(null),
  codeRestored: z.boolean(),
  hasCodeChanges: z.boolean(),
  repos: z.array(RewindRepoPreviewSchema).default([]),
  warnings: z.array(z.string()).default([]),
});
export type UndoRewindPreview = z.infer<typeof UndoRewindPreviewSchema>;

export const ReviewTriggerSchema = z.enum(["auto", "manual"]);
export type ReviewTrigger = z.infer<typeof ReviewTriggerSchema>;

/** Final line verdict of a review; `unknown` when the reviewer did not state one. */
export const ReviewVerdictSchema = z.enum(["clean", "issues", "blocking", "unknown"]);
export type ReviewVerdict = z.infer<typeof ReviewVerdictSchema>;

/** What the user did with a finished review. */
export const ReviewOutcomeSchema = z.enum(["pending", "handed", "dismissed"]);
export type ReviewOutcome = z.infer<typeof ReviewOutcomeSchema>;

/**
 * A read-only review of the commits one mounted repository gained, run by a model from a
 * different family than the agents that wrote them. The review run itself is the transcript.
 */
export const ReviewRecordSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  mountId: z.string(),
  mountSlug: z.string(),
  runId: z.string(),
  trigger: ReviewTriggerSchema,
  /** Ref or commit the review started from (exclusive). */
  baseRef: z.string(),
  headSha: z.string(),
  commitCount: z.number().int().nonnegative(),
  reviewerFamily: z.string(),
  implementerFamilies: z.array(z.string()).default([]),
  crossFamily: z.boolean(),
  /** Null until the review run completes. */
  verdict: ReviewVerdictSchema.nullable(),
  findings: z.string().nullable(),
  outcome: ReviewOutcomeSchema,
  outcomeAt: z.number().int().nullable(),
  handedRunId: z.string().nullable(),
  createdAt: z.number().int(),
  completedAt: z.number().int().nullable(),
});
export type ReviewRecord = z.infer<typeof ReviewRecordSchema>;

/** Most advisers one counsel request can ask. */
export const MAX_COUNSEL_ADVISERS = 2;

/** What the user did with the answers. `weighed` means the Lead was asked to weigh them. */
export const CounselOutcomeSchema = z.enum(["pending", "weighed", "dismissed"]);
export type CounselOutcome = z.infer<typeof CounselOutcomeSchema>;

/** Where the Lead ended up after weighing; `unknown` when its reply did not say. */
export const CounselPositionSchema = z.enum(["kept", "revised", "changed", "unknown"]);
export type CounselPosition = z.infer<typeof CounselPositionSchema>;

/** One adviser's independent answer. A repeated question replaces the run, not the record. */
export const CounselAnswerRecordSchema = z.object({
  id: z.string(),
  runId: z.string(),
  agentId: z.string(),
  model: z.string(),
  family: z.string(),
  status: RunStatusSchema,
  errorMessage: z.string().nullable(),
  /** The adviser's full reply; null until its run completes. */
  answer: z.string().nullable(),
  completedAt: z.number().int().nullable(),
});
export type CounselAnswerRecord = z.infer<typeof CounselAnswerRecordSchema>;

/**
 * Independent answers from other model families to a question the Lead already answered. Advisers
 * see neither the Lead's answer nor each other's; the user decides whether the Lead weighs them.
 */
export const CounselRecordSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  /** The Lead run whose answer prompted the request. */
  targetRunId: z.string(),
  question: z.string(),
  outcome: CounselOutcomeSchema,
  outcomeAt: z.number().int().nullable(),
  /** The Lead turn that weighed the answers. */
  weighedRunId: z.string().nullable(),
  weighedRunStatus: RunStatusSchema.nullable(),
  position: CounselPositionSchema.nullable(),
  /** The Lead's one-sentence recommendation after weighing. */
  conclusion: z.string().nullable(),
  createdAt: z.number().int(),
  answers: z.array(CounselAnswerRecordSchema),
});
export type CounselRecord = z.infer<typeof CounselRecordSchema>;

/** A model that can advise: the default pick of one ready family other than the Lead's. */
export const CounselAdviserSchema = z.object({
  agentId: z.string(),
  agentName: z.string(),
  model: z.string(),
  family: z.string(),
});
export type CounselAdviser = z.infer<typeof CounselAdviserSchema>;

/** What the user can ask, and whom, about the latest Lead answer. */
export const CounselOptionsSchema = z.object({
  targetRunId: z.string(),
  question: z.string(),
  leadFamily: z.string(),
  advisers: z.array(CounselAdviserSchema),
});
export type CounselOptions = z.infer<typeof CounselOptionsSchema>;

export const TaskDetailSchema = TaskRecordSchema.extend({
  mounts: z.array(TaskRepoRecordSchema),
  portLeases: z.array(PortLeaseSchema),
  runs: z.array(RunRecordSchema).default([]),
  decisions: z.array(DecisionRecordSchema).default([]),
  pendingPermissions: z.array(PendingPermissionRequestSchema).default([]),
  pendingElicitations: z.array(PendingElicitationRequestSchema).default([]),
  artifacts: z.array(ArtifactRecordSchema).default([]),
  rewinds: z.array(TaskRewindRecordSchema).default([]),
  reviews: z.array(ReviewRecordSchema).default([]),
  counsels: z.array(CounselRecordSchema).default([]),
  queuedMessages: z.array(QueuedMessageRecordSchema).default([]),
  consecutiveFailures: z.number().int().nonnegative().optional(),
  totalRuns: z.number().int().optional(),
  hasMoreRuns: z.boolean().optional(),
  runIndex: z.array(RunIndexItemSchema).optional(),
});
export type TaskDetail = z.infer<typeof TaskDetailSchema>;

export const ProcessGroupRecordSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  nodeId: z.string(),
  runId: z.string().nullable(),
  pgid: z.number().int(),
  label: z.string(),
  alive: z.boolean(),
  startedAt: z.number().int(),
  endedAt: z.number().int().nullable(),
});
export type ProcessGroupRecord = z.infer<typeof ProcessGroupRecordSchema>;

export const OutboxCommandRecordSchema = z.object({
  id: z.string(),
  nodeId: z.string(),
  taskId: z.string().nullable(),
  runId: z.string().nullable(),
  dispatchId: z.string().nullable(),
  commandType: OutboxCommandTypeSchema,
  payload: z.record(z.string(), z.unknown()),
  status: OutboxStatusSchema,
  attempts: z.number().int(),
  nextRetryAt: z.number().int(),
  lastError: z.string().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type OutboxCommandRecord = z.infer<typeof OutboxCommandRecordSchema>;

export const VaelEventSchema = z.object({
  seq: z.number().int().positive(),
  taskId: z.string().nullable(),
  runId: z.string().nullable(),
  nodeId: z.string().nullable(),
  type: z.string(),
  payload: z.record(z.string(), z.unknown()),
  createdAt: z.number().int(),
  /**
   * Current records the event touched, attached by the hub when it broadcasts the event live
   * (never stored, so replayed events carry none): the task in summary form and the run without
   * its transcript. Clients apply them instead of refetching.
   */
  snapshot: z
    .object({
      task: TaskDetailSchema.optional(),
      run: RunRecordSchema.optional(),
    })
    .optional(),
});
export type VaelEvent = z.infer<typeof VaelEventSchema>;

export const AgentConfigOptionChoiceSchema = z.object({
  value: z.string(),
  name: z.string(),
  description: z.string().nullable().optional(),
  group: z.string().nullable().optional(),
});
export type AgentConfigOptionChoice = z.infer<typeof AgentConfigOptionChoiceSchema>;

export const AgentConfigOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
  category: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  currentValue: z.string(),
  options: z.array(AgentConfigOptionChoiceSchema).default([]),
});
export type AgentConfigOption = z.infer<typeof AgentConfigOptionSchema>;

export const AgentSlashCommandSchema = z.object({
  name: z.string(),
  description: z.string().default(""),
  inputHint: z.string().nullable().optional(),
});
export type AgentSlashCommand = z.infer<typeof AgentSlashCommandSchema>;

export const GlobalSkillRecordSchema = z.object({
  name: z.string(),
  description: z.string().default(""),
  source: z.enum(["global", "repo"]).default("global"),
  rootLabel: z.string().default(""),
  skillFilePath: z.string(),
});
export type GlobalSkillRecord = z.infer<typeof GlobalSkillRecordSchema>;

export const AgentProbeStatusSchema = z.enum(["ready", "auth_required", "not_installed", "error"]);
export type AgentProbeStatus = z.infer<typeof AgentProbeStatusSchema>;

export const AgentAuthEnvVarSchema = z.object({
  name: z.string(),
  label: z.string().nullable().optional(),
  secret: z.boolean().default(true),
  optional: z.boolean().default(false),
});
export type AgentAuthEnvVar = z.infer<typeof AgentAuthEnvVarSchema>;

export const AgentAuthMethodSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable().optional(),
  type: z.string().default("agent"), // "agent" | "terminal" | "env_var" | custom
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  vars: z.array(AgentAuthEnvVarSchema).optional(),
  link: z.string().nullable().optional(),
});
export type AgentAuthMethod = z.infer<typeof AgentAuthMethodSchema>;

export const AgentSetupProgressSchema = z.object({
  agentId: z.string(),
  nodeId: z.string().optional(),
  stage: z.enum([
    "queued",
    "downloading",
    "verifying",
    "extracting",
    "probing",
    "completed",
    "cancelled",
    "error",
  ]),
  message: z.string(),
  detail: z.string().nullable().optional(),
  downloadedBytes: z.number().int().nonnegative().optional(),
  totalBytes: z.number().int().positive().nullable().optional(),
  percent: z.number().min(0).max(100).nullable().optional(),
  bytesPerSec: z.number().nonnegative().nullable().optional(),
  stalled: z.boolean().optional(),
  stalledForMs: z.number().int().nonnegative().optional(),
  stallDeadlineAt: z.number().int().positive().nullable().optional(),
  cancellable: z.boolean().optional(),
});
export type AgentSetupProgress = z.infer<typeof AgentSetupProgressSchema>;

export const HubAuthStatusSchema = z.object({
  authRequired: z.boolean(),
  authenticated: z.boolean(),
});
export type HubAuthStatus = z.infer<typeof HubAuthStatusSchema>;

export const HubTlsStatusSchema = z.object({
  enabled: z.boolean(),
  subject: z.string().nullable(),
  issuer: z.string().nullable(),
  sans: z.array(z.string()),
  validFrom: z.string().nullable(),
  validTo: z.string().nullable(),
  daysRemaining: z.number().int().nullable(),
  expired: z.boolean(),
  expiringSoon: z.boolean(),
  reloadedAt: z.number().int().nullable(),
  watching: z.boolean(),
  lastReloadError: z.string().nullable(),
});
export type HubTlsStatus = z.infer<typeof HubTlsStatusSchema>;

export const AuthElicitationFieldSchema = z.object({
  name: z.string(),
  title: z.string(),
  description: z.string().nullable().optional(),
  type: z.enum(["string", "number", "boolean", "enum"]).default("string"),
  secret: z.boolean().default(false),
  required: z.boolean().default(false),
  options: z.array(z.string()).optional(),
  defaultValue: z.union([z.string(), z.number(), z.boolean()]).optional(),
});
export type AuthElicitationField = z.infer<typeof AuthElicitationFieldSchema>;

export const AuthLoopbackTargetSchema = z.object({
  origin: z.string(),
  host: z.string(),
  port: z.number().int().positive(),
  pathname: z.string(),
});
export type AuthLoopbackTarget = z.infer<typeof AuthLoopbackTargetSchema>;

export const AuthSessionStateSchema = z.object({
  sessionId: z.string(),
  agentId: z.string(),
  nodeId: z.string(),
  methodId: z.string(),
  methodName: z.string(),
  status: z.enum(["starting", "awaiting_input", "completed", "cancelled", "error"]),
  message: z.string().nullable().optional(),
  elicitation: z
    .object({
      requestId: z.string(),
      mode: z.enum(["url", "form"]),
      message: z.string(),
      url: z.string().nullable().optional(),
      fields: z.array(AuthElicitationFieldSchema).default([]),
    })
    .nullable()
    .optional(),
  detectedUrl: z.string().nullable().optional(),
  loopbackTarget: AuthLoopbackTargetSchema.nullable().optional(),
  error: z.string().nullable().optional(),
});
export type AuthSessionState = z.infer<typeof AuthSessionStateSchema>;

export const AgentCatalogEntrySchema = z.object({
  id: z.string(),
  name: z.string(),
  version: z.string(),
  description: z.string(),
  source: z.enum(["builtin", "acp_registry", "custom"]),
  distributionKinds: z.array(z.string()),
  icon: z.string().nullable().optional(),
  installed: z.boolean().default(false),
  installPath: z.string().nullable().optional(),
  configured: z.boolean().default(false),
  enabled: z.boolean().default(false),
  permissionMode: PermissionModeSchema.default("auto_edits"),
  defaultModel: z.string().nullable().optional(),
  models: z.array(z.string()).default([]),
  customModels: z.array(z.string()).default([]),
  configOptions: z.array(AgentConfigOptionSchema).default([]),
  commands: z.array(AgentSlashCommandSchema).default([]),
  defaultOptions: z.record(z.string(), z.string()).default({}),
  authMethods: z.array(AgentAuthMethodSchema).default([]),
  supportsLogout: z.boolean().default(false),
  lastProbeStatus: AgentProbeStatusSchema.nullable().optional(),
  lastProbeError: z.string().nullable().optional(),
  lastProbedAt: z.number().int().nullable().optional(),
  commandOverride: z.string().nullable().optional(),
  argsOverride: z.array(z.string()).nullable().optional(),
  envKeys: z.array(z.string()).default([]),
});
export type AgentCatalogEntry = z.infer<typeof AgentCatalogEntrySchema>;

export const AgentProbeResultSchema = z.object({
  agentId: z.string(),
  status: AgentProbeStatusSchema,
  protocolVersion: z.string().nullable(),
  agentName: z.string().nullable(),
  agentVersion: z.string().nullable(),
  authMethods: z.array(AgentAuthMethodSchema),
  supportsLogout: z.boolean().default(false),
  models: z.array(z.string()),
  configOptions: z.array(AgentConfigOptionSchema).default([]),
  commands: z.array(AgentSlashCommandSchema).default([]),
  error: z.string().nullable(),
});
export type AgentProbeResult = z.infer<typeof AgentProbeResultSchema>;

export const AgentInstallResultSchema = z.object({
  agentId: z.string(),
  version: z.string(),
  platform: z.string(),
  installDir: z.string(),
  binaryPath: z.string(),
  sha256Verified: z.boolean(),
});
export type AgentInstallResult = z.infer<typeof AgentInstallResultSchema>;

export const UtilityModelModeSchema = z.enum(["auto", "custom", "off"]);
export type UtilityModelMode = z.infer<typeof UtilityModelModeSchema>;

export const UtilityModelConfigSchema = z.object({
  mode: UtilityModelModeSchema.default("auto"),
  nodeId: z.string().nullable().default(null),
  agentId: z.string().nullable().default(null),
  model: z.string().nullable().default(null),
});
export type UtilityModelConfig = z.infer<typeof UtilityModelConfigSchema>;

export const UtilityModelConfigPatchSchema = z.object({
  mode: UtilityModelModeSchema.optional(),
  nodeId: z.string().nullable().optional(),
  agentId: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
});
export type UtilityModelConfigPatch = z.infer<typeof UtilityModelConfigPatchSchema>;

export const DEFAULT_UTILITY_MODEL_CONFIG: UtilityModelConfig = {
  mode: "auto",
  nodeId: null,
  agentId: null,
  model: null,
};

export const DEFAULT_MAX_ATTACHMENT_SIZE_MB = 100;
export const MIN_ATTACHMENT_SIZE_MB = 1;
export const MAX_ATTACHMENT_SIZE_MB = 2048;

export const DEFAULT_MAX_FILE_DOWNLOAD_SIZE_MB = 100;
export const MIN_FILE_DOWNLOAD_SIZE_MB = 1;
export const MAX_FILE_DOWNLOAD_SIZE_MB = 2048;

export const DEFAULT_MAX_ATTACHMENTS_PER_TURN = 50;
export const MIN_ATTACHMENTS_PER_TURN = 5;
export const MAX_ATTACHMENTS_PER_TURN = 200;

export const SyncedThemePreferenceSchema = z.enum(["system", "dark", "light"]);
export type SyncedThemePreference = z.infer<typeof SyncedThemePreferenceSchema>;

export const SyncedPaletteIdSchema = z.enum([
  "velvet",
  "prism",
  "atelier",
  "jade",
  "mono",
  "custom",
]);
export type SyncedPaletteId = z.infer<typeof SyncedPaletteIdSchema>;

export const SyncedPaletteHarmonySchema = z.enum([
  "analogous",
  "cool-split",
  "warm-gold",
  "monochrome",
]);
export type SyncedPaletteHarmony = z.infer<typeof SyncedPaletteHarmonySchema>;

export const SyncedPaletteChromaSchema = z.enum(["muted", "balanced", "vivid"]);
export type SyncedPaletteChroma = z.infer<typeof SyncedPaletteChromaSchema>;

export const SyncedPaletteTintSchema = z.enum(["neutral", "subtle", "rich"]);
export type SyncedPaletteTint = z.infer<typeof SyncedPaletteTintSchema>;

export const SyncedCustomPaletteSeedSchema = z.object({
  hue: z.number().finite(),
  harmony: SyncedPaletteHarmonySchema,
  chroma: SyncedPaletteChromaSchema,
  tint: SyncedPaletteTintSchema,
});
export type SyncedCustomPaletteSeed = z.infer<typeof SyncedCustomPaletteSeedSchema>;

export const SyncedPalettePreferenceSchema = z.object({
  id: SyncedPaletteIdSchema,
  custom: SyncedCustomPaletteSeedSchema,
});
export type SyncedPalettePreference = z.infer<typeof SyncedPalettePreferenceSchema>;

export const SyncedSendShortcutSchema = z.enum(["mod_enter", "enter"]);
export type SyncedSendShortcut = z.infer<typeof SyncedSendShortcutSchema>;

export const SyncedDiffDefaultExpandSchema = z.enum(["auto", "expanded", "collapsed"]);
export type SyncedDiffDefaultExpand = z.infer<typeof SyncedDiffDefaultExpandSchema>;

export const SyncedDiffDefaultStyleSchema = z.enum(["unified", "split"]);
export type SyncedDiffDefaultStyle = z.infer<typeof SyncedDiffDefaultStyleSchema>;

export const SyncedSidebarGroupBySchema = z.enum(["status", "repo", "machine"]);
export type SyncedSidebarGroupBy = z.infer<typeof SyncedSidebarGroupBySchema>;

export const SyncedTerminalDockSchema = z.enum(["right", "bottom"]);
export type SyncedTerminalDock = z.infer<typeof SyncedTerminalDockSchema>;

/**
 * Sparse user-level appearance & interface preferences synchronized via Hub settings.
 *
 * Every field is optional so `undefined` means "not configured on Hub yet" (preserving
 * existing browser localStorage on first upgrade until seeded or explicitly changed).
 * Viewport/device geometry (`sidebarWidth`, `sidebarCollapsed`, `inspectorWidth`, etc.)
 * intentionally stays browser-local and is never placed here.
 */
export const SyncedUiPreferencesSchema = z.object({
  locale: z.string().min(1).max(32).optional(),
  theme: SyncedThemePreferenceSchema.optional(),
  palette: SyncedPalettePreferenceSchema.optional(),
  sendShortcut: SyncedSendShortcutSchema.optional(),
  diffDefaultExpand: SyncedDiffDefaultExpandSchema.optional(),
  diffDefaultStyle: SyncedDiffDefaultStyleSchema.optional(),
  sidebarGroupBy: SyncedSidebarGroupBySchema.optional(),
  terminalDock: SyncedTerminalDockSchema.optional(),
});
export type SyncedUiPreferences = z.infer<typeof SyncedUiPreferencesSchema>;

export const GlobalSettingsSchema = z.object({
  /** Hub-managed. Absent after a manual choice, undo or upgrade from an older Hub. */
  leadOnboarding: z
    .discriminatedUnion("state", [
      z.object({ state: z.literal("pending") }),
      z.object({ state: z.literal("automatic"), nodeId: z.string() }),
    ])
    .optional(),
  defaultLeadAgentId: z.string().default(""),
  defaultLeadModel: z.string().default("default"),
  autoResumeInterruptedRuns: z.boolean().default(false),
  delegationPolicy: DelegationPolicySchema.default("auto"),
  defaultBaseStrategy: DefaultBaseStrategySchema.default("local_head"),
  defaultMountMode: MountModeSchema.default("direct"),
  fetchRemoteOnMount: z.boolean().default(true),
  /** Experimental: allow seeking independent multi-model counsel on Lead answers. */
  counselEnabled: z.boolean().default(false),
  /** Lightweight stateless ACP model policy used for background utility inference (e.g. task titles). */
  utilityModel: UtilityModelConfigSchema.default(DEFAULT_UTILITY_MODEL_CONFIG),
  /** Maximum size in MiB allowed for a single uploaded attachment (enforced client + daemon). */
  maxAttachmentSizeMb: z
    .number()
    .int()
    .min(MIN_ATTACHMENT_SIZE_MB)
    .max(MAX_ATTACHMENT_SIZE_MB)
    .default(DEFAULT_MAX_ATTACHMENT_SIZE_MB),
  /** Maximum number of attachments permitted in a single turn. */
  maxAttachmentsPerTurn: z
    .number()
    .int()
    .min(MIN_ATTACHMENTS_PER_TURN)
    .max(MAX_ATTACHMENTS_PER_TURN)
    .default(DEFAULT_MAX_ATTACHMENTS_PER_TURN),
  /** Maximum size in MiB allowed when downloading a single task workspace/repo/artifact file. */
  maxFileDownloadSizeMb: z
    .number()
    .int()
    .min(MIN_FILE_DOWNLOAD_SIZE_MB)
    .max(MAX_FILE_DOWNLOAD_SIZE_MB)
    .default(DEFAULT_MAX_FILE_DOWNLOAD_SIZE_MB),
  /** Hub-persisted appearance & interface preferences (with localStorage used as zero-FOUC cache). */
  uiPreferences: SyncedUiPreferencesSchema.default({}),
});
export type GlobalSettings = z.infer<typeof GlobalSettingsSchema>;

/**
 * Sparse patch schema for `PUT /api/settings`.
 *
 * IMPORTANT: Fields intentionally omit `.default(...)` (unlike `GlobalSettingsSchema.partial()`
 * where Zod still evaluates `.default(...)` on omitted keys!) so sparse partial updates never
 * overwrite unrelated settings back to defaults.
 */
export const GlobalSettingsPatchSchema = z.object({
  defaultLeadAgentId: z.string().optional(),
  defaultLeadModel: z.string().optional(),
  autoResumeInterruptedRuns: z.boolean().optional(),
  delegationPolicy: DelegationPolicySchema.optional(),
  defaultBaseStrategy: DefaultBaseStrategySchema.optional(),
  defaultMountMode: MountModeSchema.optional(),
  fetchRemoteOnMount: z.boolean().optional(),
  counselEnabled: z.boolean().optional(),
  utilityModel: UtilityModelConfigPatchSchema.optional(),
  maxAttachmentSizeMb: z
    .number()
    .int()
    .min(MIN_ATTACHMENT_SIZE_MB)
    .max(MAX_ATTACHMENT_SIZE_MB)
    .optional(),
  maxAttachmentsPerTurn: z
    .number()
    .int()
    .min(MIN_ATTACHMENTS_PER_TURN)
    .max(MAX_ATTACHMENTS_PER_TURN)
    .optional(),
  maxFileDownloadSizeMb: z
    .number()
    .int()
    .min(MIN_FILE_DOWNLOAD_SIZE_MB)
    .max(MAX_FILE_DOWNLOAD_SIZE_MB)
    .optional(),
  uiPreferences: SyncedUiPreferencesSchema.optional(),
});
export type GlobalSettingsPatch = z.infer<typeof GlobalSettingsPatchSchema>;

export const AgentProfileSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().default(""),
  role: RunRoleSchema.default("worker"),
  agentId: z.string(),
  model: z.string().default("default"),
  providerOptions: z.record(z.string(), z.string()).default({}),
  permissionMode: PermissionModeSchema.default("auto_edits"),
  readOnly: z.boolean().default(false),
  nodeTags: z.array(z.string()).default([]),
  instructions: z.string().default(""),
  enabled: z.boolean().default(true),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type AgentProfile = z.infer<typeof AgentProfileSchema>;

export const OrchestratorReadyAgentSchema = z.object({
  nodeId: z.string(),
  nodeName: z.string(),
  nodeTags: z.array(z.string()).default([]),
  agentId: z.string(),
  name: z.string(),
  defaultModel: z.string().nullable(),
  models: z.array(z.string()).default([]),
  permissionMode: PermissionModeSchema,
  status: AgentProbeStatusSchema.nullable(),
  configOptions: z.array(AgentConfigOptionSchema).default([]),
});
export type OrchestratorReadyAgent = z.infer<typeof OrchestratorReadyAgentSchema>;

export const OrchestratorUnschedulablePresetSchema = z.object({
  profileId: z.string(),
  name: z.string(),
  reason: z.string(),
});
export type OrchestratorUnschedulablePreset = z.infer<typeof OrchestratorUnschedulablePresetSchema>;

export const OrchestratorPreviewSchema = z.object({
  delegationPolicy: DelegationPolicySchema,
  onlineNodeCount: z.number().int().nonnegative(),
  readyAgents: z.array(OrchestratorReadyAgentSchema).default([]),
  presets: z.array(AgentProfileSchema).default([]),
  unschedulablePresets: z.array(OrchestratorUnschedulablePresetSchema).default([]),
  profilesFingerprint: z.string().default(""),
  promptPreview: z.string(),
});
export type OrchestratorPreview = z.infer<typeof OrchestratorPreviewSchema>;

export const OrchestratorLeadStatsSchema = z.object({
  agentId: z.string(),
  model: z.string(),
  /** Top-level runs on this agent/model in the window. */
  runs: z.number().int().nonnegative(),
  /** How many of those runs delegated at least one child run. */
  delegatingRuns: z.number().int().nonnegative(),
  /** Child runs those runs delegated. */
  childRuns: z.number().int().nonnegative(),
});
export type OrchestratorLeadStats = z.infer<typeof OrchestratorLeadStatsSchema>;

export const OrchestratorReviewStatsSchema = z.object({
  total: z.number().int().nonnegative(),
  crossFamily: z.number().int().nonnegative(),
  running: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  byVerdict: z.object({
    clean: z.number().int().nonnegative(),
    issues: z.number().int().nonnegative(),
    blocking: z.number().int().nonnegative(),
    unknown: z.number().int().nonnegative(),
  }),
  /** Completed reviews with findings (any verdict except clean), by what the user did. */
  withFindings: z.number().int().nonnegative(),
  handed: z.number().int().nonnegative(),
  dismissed: z.number().int().nonnegative(),
});
export type OrchestratorReviewStats = z.infer<typeof OrchestratorReviewStatsSchema>;

export const OrchestratorCounselStatsSchema = z.object({
  total: z.number().int().nonnegative(),
  pending: z.number().int().nonnegative(),
  weighed: z.number().int().nonnegative(),
  dismissed: z.number().int().nonnegative(),
  /** Finished weighings, by where the Lead ended up. */
  byPosition: z.object({
    kept: z.number().int().nonnegative(),
    revised: z.number().int().nonnegative(),
    changed: z.number().int().nonnegative(),
    unknown: z.number().int().nonnegative(),
  }),
});
export type OrchestratorCounselStats = z.infer<typeof OrchestratorCounselStatsSchema>;

export const OrchestratorStatsSchema = z.object({
  windowDays: z.number().int().positive(),
  since: z.number().int(),
  totalRuns: z.number().int().nonnegative(),
  bySource: z.array(
    z.object({ source: RunRoutingSourceSchema, runs: z.number().int().nonnegative() }),
  ),
  leads: z.array(OrchestratorLeadStatsSchema),
  reviews: OrchestratorReviewStatsSchema,
  counsel: OrchestratorCounselStatsSchema,
});
export type OrchestratorStats = z.infer<typeof OrchestratorStatsSchema>;

export const UpsertAgentProfileInputSchema = z.object({
  id: z.string().min(1).max(64).optional(),
  name: z.string().min(1).max(80),
  description: z.string().max(400).default(""),
  role: RunRoleSchema.default("worker"),
  agentId: z.string().min(1),
  model: z.string().min(1).default("default"),
  providerOptions: z.record(z.string(), z.string()).default({}),
  permissionMode: PermissionModeSchema.default("auto_edits"),
  readOnly: z.boolean().default(false),
  nodeTags: z.array(z.string()).default([]),
  instructions: z.string().max(4000).default(""),
  enabled: z.boolean().default(true),
});
export type UpsertAgentProfileInput = z.infer<typeof UpsertAgentProfileInputSchema>;

export const AgentConfigInputSchema = z.object({
  nodeId: z.string().optional(),
  enabled: z.boolean().optional(),
  permissionMode: PermissionModeSchema.optional(),
  defaultModel: z.string().nullable().optional(),
  customModels: z.array(z.string()).optional(),
  defaultOptions: z.record(z.string(), z.string()).optional(),
  commandOverride: z.string().nullable().optional(),
  argsOverride: z.array(z.string()).nullable().optional(),
  envVars: z.record(z.string(), z.string()).optional(),
});
export type AgentConfigInput = z.infer<typeof AgentConfigInputSchema>;

export const TaskDiffFileStatusSchema = z.enum([
  "added",
  "modified",
  "deleted",
  "renamed",
  "untracked",
]);
export type TaskDiffFileStatus = z.infer<typeof TaskDiffFileStatusSchema>;

export const TaskDiffFileSchema = z.object({
  path: z.string(),
  status: TaskDiffFileStatusSchema,
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  isBinary: z.boolean().default(false),
  truncated: z.boolean().default(false),
  patch: z.string(),
});
export type TaskDiffFile = z.infer<typeof TaskDiffFileSchema>;

export const TaskDiffCommitSchema = z.object({
  sha: z.string(),
  subject: z.string(),
});
export type TaskDiffCommit = z.infer<typeof TaskDiffCommitSchema>;

export const TaskRepoDiffSchema = z.object({
  mountId: z.string(),
  mountSlug: z.string(),
  nodeId: z.string(),
  branchName: z.string(),
  baseRef: z.string(),
  worktreePath: z.string(),
  totalAdditions: z.number().int().nonnegative(),
  totalDeletions: z.number().int().nonnegative(),
  files: z.array(TaskDiffFileSchema),
  /** Commits in `baseRef..headRef`, newest first; only filled for a commit-range diff. */
  commits: z.array(TaskDiffCommitSchema).default([]),
  error: z.string().nullable().default(null),
});
export type TaskRepoDiff = z.infer<typeof TaskRepoDiffSchema>;

export const MountGitStatusSchema = z.object({
  mountId: z.string(),
  mountSlug: z.string(),
  nodeId: z.string(),
  branchName: z.string(),
  baseRef: z.string(),
  dirtyFilesCount: z.number().int().nonnegative(),
  stagedCount: z.number().int().nonnegative(),
  untrackedCount: z.number().int().nonnegative(),
  aheadCount: z.number().int().nonnegative(),
  hasUpstream: z.boolean(),
  headSha: z.string().nullable().optional(),
  error: z.string().nullable().default(null),
});
export type MountGitStatus = z.infer<typeof MountGitStatusSchema>;

// --- M8: Multi-Repo Topology & Compounding Memory ---

/**
 * An undirected co-change edge, learned automatically when a task that touched both repositories
 * completes. `sourceSlug` sorts before `targetSlug`; `weight` counts the completed tasks.
 */
export const RepoEdgeRecordSchema = z.object({
  id: z.string(),
  sourceRepoId: z.string(),
  targetRepoId: z.string(),
  sourceSlug: z.string(),
  targetSlug: z.string(),
  weight: z.number().int().positive().default(1),
  lastSeenTaskId: z.string().nullable().optional(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type RepoEdgeRecord = z.infer<typeof RepoEdgeRecordSchema>;

/** A repository seen from one side of a co-change edge, as returned by `vael_search_repos`. */
export interface RepoCoChangeNeighbor {
  repoId: string;
  slug: string;
  taskCount: number;
}

export const RepoRefKindSchema = z.enum([
  "default",
  "local_head",
  "active_task",
  "local",
  "remote",
]);
export type RepoRefKind = z.infer<typeof RepoRefKindSchema>;

export const RepoRefEntrySchema = z.object({
  ref: z.string(),
  name: z.string(),
  kind: RepoRefKindSchema,
  sha: z.string().nullable().default(null),
  subject: z.string().nullable().default(null),
  committedAt: z.number().int().nullable().default(null),
  isDefault: z.boolean().default(false),
  isCurrentLocalHead: z.boolean().default(false),
  dirty: z.boolean().default(false),
  dirtyFilesCount: z.number().int().nonnegative().default(0),
  taskId: z.string().nullable().optional(),
  taskTitle: z.string().nullable().optional(),
  taskBaseRef: z.string().nullable().optional(),
});
export type RepoRefEntry = z.infer<typeof RepoRefEntrySchema>;

export const RepoRefsResultSchema = z.object({
  repoId: z.string(),
  repoSlug: z.string(),
  nodeId: z.string(),
  defaultBranch: z.string(),
  primaryRemote: z.string().nullable().default(null),
  resolvedDefaultRef: z.string().nullable().default(null),
  localHeadBranch: z.string().nullable().default(null),
  localHeadDirtyCount: z.number().int().nonnegative().default(0),
  fetched: z.boolean().default(false),
  fetchWarning: z.string().nullable().default(null),
  refs: z.array(RepoRefEntrySchema).default([]),
});
export type RepoRefsResult = z.infer<typeof RepoRefsResultSchema>;

export const RetargetMountModeSchema = z.enum(["auto", "reset", "rebase"]);
export type RetargetMountMode = z.infer<typeof RetargetMountModeSchema>;

export const PushSubscriptionSummarySchema = z.object({
  id: z.string(),
  deviceLabel: z.string(),
  createdAt: z.number().int(),
  lastSentAt: z.number().int().nullable(),
  consecutiveFailures: z.number().int().nonnegative().optional(),
  lastError: z.string().nullable().optional(),
});
export type PushSubscriptionSummary = z.infer<typeof PushSubscriptionSummarySchema>;

export const PushStatusSchema = z.object({
  vapidPublicKey: z.string(),
  subscriptionCount: z.number().int().nonnegative(),
  subscribed: z.boolean(),
  subscriptions: z.array(PushSubscriptionSummarySchema).default([]),
});
export type PushStatus = z.infer<typeof PushStatusSchema>;

export const PushTestResultSchema = z.object({
  sent: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  removed: z.number().int().nonnegative(),
  errors: z.array(z.string()).optional(),
});
export type PushTestResult = z.infer<typeof PushTestResultSchema>;
