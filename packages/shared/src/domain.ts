import { z } from "zod";

export const NodeTransportSchema = z.enum(["in_process", "ws"]);
export type NodeTransport = z.infer<typeof NodeTransportSchema>;

export const NodeStatusSchema = z.enum(["online", "offline", "draining"]);
export type NodeStatus = z.infer<typeof NodeStatusSchema>;

export const RepoSourceModeSchema = z.enum(["local", "bare_pool"]);
export type RepoSourceMode = z.infer<typeof RepoSourceModeSchema>;

export const RepoVcsKindSchema = z.enum(["git", "none"]);
export type RepoVcsKind = z.infer<typeof RepoVcsKindSchema>;

export const RepoMountKindSchema = z.enum(["worktree", "direct"]);
export type RepoMountKind = z.infer<typeof RepoMountKindSchema>;

export const TaskStatusSchema = z.enum([
  "active",
  "needs_decision",
  "ready_for_review",
  "idle",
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

export const RunRoleSchema = z.enum(["lead", "worker", "reviewer", "researcher"]);
export type RunRole = z.infer<typeof RunRoleSchema>;

export const RunTriggerKindSchema = z.enum([
  "user",
  "decision_resume",
  "child_wakeup",
  "delegation",
]);
export type RunTriggerKind = z.infer<typeof RunTriggerKindSchema>;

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

export const DecisionStatusSchema = z.enum(["pending", "answered", "dismissed"]);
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
  os: z.string(),
  arch: z.string(),
  sshHost: z.string().nullable(),
  tags: z.array(z.string()),
  agents: z.array(z.string()),
  maxConcurrency: z.number().int().positive(),
  status: NodeStatusSchema,
  lastHeartbeatAt: z.number().int().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type NodeRecord = z.infer<typeof NodeRecordSchema>;

export const RepoRecordSchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  vcsKind: RepoVcsKindSchema.default("git"),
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
  mountKind: RepoMountKindSchema.default("worktree"),
  worktreePath: z.string(),
  branchName: z.string(),
  baseRef: z.string(),
  status: TaskRepoStatusSchema,
  discoveredInstructions: z.array(z.string()).default([]),
  discoveredSkills: z.array(DiscoveredSkillSchema).default([]),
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
  input: z.unknown().optional(),
  output: z.unknown().optional(),
});
export type RunToolCallRecord = z.infer<typeof RunToolCallRecordSchema>;

export const RunTranscriptBlockSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("text"),
    text: z.string(),
  }),
  z.object({
    kind: z.literal("thought"),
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
});
export type RunTranscript = z.infer<typeof RunTranscriptSchema>;

export const RunRecordSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  nodeId: z.string(),
  parentRunId: z.string().nullable(),
  retriedFromRunId: z.string().nullable().default(null),
  profileId: z.string().nullable().default(null),
  alias: z.string(),
  role: RunRoleSchema,
  triggerKind: RunTriggerKindSchema.default("user"),
  agentId: z.string(),
  model: z.string(),
  cwdScope: z.string(),
  prompt: z.string(),
  attachments: z.array(AttachmentRecordSchema).default([]),
  permissionMode: PermissionModeSchema.default("auto_edits"),
  readOnly: z.boolean().default(false),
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
  createdAt: z.number().int(),
});
export type ArtifactRecord = z.infer<typeof ArtifactRecordSchema>;

export const TaskRecordSchema = z.object({
  id: z.string(),
  title: z.string(),
  specMd: z.string(),
  status: TaskStatusSchema,
  preferredNodeId: z.string().nullable(),
  defaultAgentId: z.string().nullable(),
  defaultModel: z.string().nullable(),
  reviewSummaryMd: z.string().nullable(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
  closedAt: z.number().int().nullable(),
});
export type TaskRecord = z.infer<typeof TaskRecordSchema>;

export const RunIndexItemSchema = z.object({
  id: z.string(),
  parentRunId: z.string().nullable(),
  retriedFromRunId: z.string().nullable().default(null),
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
  mountKind: RepoMountKindSchema.default("worktree"),
  branchName: z.string(),
  headSha: z.string().nullable(),
  treeSha: z.string().nullable(),
  snapshotCommitSha: z.string().nullable(),
  refName: z.string().nullable(),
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

export const TaskRewindSessionModeSchema = z.enum(["acp_fork", "context_replay"]);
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
  mountKind: RepoMountKindSchema.default("worktree"),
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

export const TaskDetailSchema = TaskRecordSchema.extend({
  mounts: z.array(TaskRepoRecordSchema),
  portLeases: z.array(PortLeaseSchema),
  runs: z.array(RunRecordSchema).default([]),
  decisions: z.array(DecisionRecordSchema).default([]),
  artifacts: z.array(ArtifactRecordSchema).default([]),
  rewinds: z.array(TaskRewindRecordSchema).default([]),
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
  stage: z.enum(["downloading", "verifying", "extracting", "probing", "completed", "error"]),
  message: z.string(),
  downloadedBytes: z.number().int().nonnegative().optional(),
  totalBytes: z.number().int().positive().nullable().optional(),
  percent: z.number().min(0).max(100).nullable().optional(),
});
export type AgentSetupProgress = z.infer<typeof AgentSetupProgressSchema>;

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

export const GlobalSettingsSchema = z.object({
  defaultLeadAgentId: z.string().default(""),
  defaultLeadModel: z.string().default("default"),
  autoResumeInterruptedRuns: z.boolean().default(false),
  delegationPolicy: DelegationPolicySchema.default("auto"),
  defaultBaseStrategy: DefaultBaseStrategySchema.default("remote_default"),
  fetchRemoteOnMount: z.boolean().default(true),
});
export type GlobalSettings = z.infer<typeof GlobalSettingsSchema>;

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

export const OrchestratorPreviewSchema = z.object({
  delegationPolicy: DelegationPolicySchema,
  onlineNodeCount: z.number().int().nonnegative(),
  readyAgents: z.array(OrchestratorReadyAgentSchema).default([]),
  presets: z.array(AgentProfileSchema).default([]),
  promptPreview: z.string(),
});
export type OrchestratorPreview = z.infer<typeof OrchestratorPreviewSchema>;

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

export const TaskRepoDiffSchema = z.object({
  mountId: z.string(),
  mountSlug: z.string(),
  nodeId: z.string(),
  mountKind: RepoMountKindSchema.default("worktree"),
  branchName: z.string(),
  baseRef: z.string(),
  worktreePath: z.string(),
  totalAdditions: z.number().int().nonnegative(),
  totalDeletions: z.number().int().nonnegative(),
  files: z.array(TaskDiffFileSchema),
  error: z.string().nullable().default(null),
});
export type TaskRepoDiff = z.infer<typeof TaskRepoDiffSchema>;

export const MountGitStatusSchema = z.object({
  mountId: z.string(),
  mountSlug: z.string(),
  nodeId: z.string(),
  mountKind: RepoMountKindSchema.default("worktree"),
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

export const RepoRelationKindSchema = z.enum([
  "depends_on",
  "consumes_api",
  "shares_contract",
  "co_changes_with",
]);
export type RepoRelationKind = z.infer<typeof RepoRelationKindSchema>;

export const RepoEdgeOriginSchema = z.enum(["static_scan", "co_change", "agent", "manual"]);
export type RepoEdgeOrigin = z.infer<typeof RepoEdgeOriginSchema>;

export const RepoEdgeRecordSchema = z.object({
  id: z.string(),
  sourceRepoId: z.string(),
  targetRepoId: z.string(),
  sourceSlug: z.string(),
  targetSlug: z.string(),
  relation: RepoRelationKindSchema,
  origin: RepoEdgeOriginSchema,
  weight: z.number().int().positive().default(1),
  note: z.string().default(""),
  lastSeenTaskId: z.string().nullable().optional(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type RepoEdgeRecord = z.infer<typeof RepoEdgeRecordSchema>;

export const UpsertRepoEdgeInputSchema = z.object({
  sourceRepoRef: z.string().min(1),
  targetRepoRef: z.string().min(1),
  relation: RepoRelationKindSchema.default("shares_contract"),
  note: z.string().max(600).default(""),
  origin: RepoEdgeOriginSchema.optional(),
});
export type UpsertRepoEdgeInput = z.infer<typeof UpsertRepoEdgeInputSchema>;

export const RepoStackRecordSchema = z.object({
  id: z.string(),
  slug: z.string(),
  name: z.string(),
  description: z.string().default(""),
  repoIds: z.array(z.string()).default([]),
  repoSlugs: z.array(z.string()).default([]),
  sourceTaskId: z.string().nullable().optional(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type RepoStackRecord = z.infer<typeof RepoStackRecordSchema>;

export const UpsertRepoStackInputSchema = z.object({
  name: z.string().min(1).max(80),
  slug: z.string().min(1).max(64).optional(),
  description: z.string().max(400).default(""),
  repoRefs: z.array(z.string().min(1)).min(1),
  sourceTaskId: z.string().optional(),
});
export type UpsertRepoStackInput = z.infer<typeof UpsertRepoStackInputSchema>;

export const CrossRepoContractHintSchema = z.object({
  sourceSlug: z.string(),
  targetSlug: z.string(),
  relation: RepoRelationKindSchema,
  weight: z.number().int().positive().default(1),
  note: z.string().default(""),
});
export type CrossRepoContractHint = z.infer<typeof CrossRepoContractHintSchema>;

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
  vcsKind: RepoVcsKindSchema.default("git"),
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
});
export type PushTestResult = z.infer<typeof PushTestResultSchema>;
