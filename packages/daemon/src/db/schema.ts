import { blob, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const nodes = sqliteTable("nodes", {
  id: text("id").primaryKey(),
  name: text("name").notNull().unique(),
  transport: text("transport").notNull(),
  connectionMode: text("connection_mode").notNull().default("in_process"),
  endpointUrl: text("endpoint_url"),
  lastError: text("last_error"),
  removedAt: integer("removed_at"),
  os: text("os").notNull(),
  arch: text("arch").notNull(),
  sshHost: text("ssh_host"),
  tagsJson: text("tags_json").notNull().default("[]"),
  agentsJson: text("agents_json").notNull().default("[]"),
  maxConcurrency: integer("max_concurrency").notNull().default(6),
  status: text("status").notNull(),
  appVersion: text("app_version"),
  protocolVersion: integer("protocol_version"),
  capabilitiesJson: text("capabilities_json").notNull().default("[]"),
  updateStrategy: text("update_strategy").notNull().default("manual"),
  proxyConfigJson: text("proxy_config_json").notNull().default("{}"),
  detectedSystemProxy: text("detected_system_proxy"),
  lastHeartbeatAt: integer("last_heartbeat_at"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const nodeLinks = sqliteTable("node_links", {
  nodeId: text("node_id")
    .primaryKey()
    .references(() => nodes.id, { onDelete: "cascade" }),
  endpointUrl: text("endpoint_url"),
  outboundToken: text("outbound_token"),
  inboundTokenHash: text("inbound_token_hash"),
  pairedAt: integer("paired_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const hubPairingCodes = sqliteTable("hub_pairing_codes", {
  id: text("id").primaryKey(),
  codeHash: text("code_hash").notNull().unique(),
  expiresAt: integer("expires_at").notNull(),
  usedAt: integer("used_at"),
  createdAt: integer("created_at").notNull(),
});

export const repos = sqliteTable("repos", {
  id: text("id").primaryKey(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  remoteUrl: text("remote_url"),
  defaultBranch: text("default_branch").notNull().default("main"),
  stackJson: text("stack_json").notNull().default("[]"),
  summary: text("summary").notNull().default(""),
  envCopyPatterns: text("env_copy_patterns").notNull().default("[]"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const nodeRepos = sqliteTable(
  "node_repos",
  {
    id: text("id").primaryKey(),
    nodeId: text("node_id")
      .notNull()
      .references(() => nodes.id, { onDelete: "cascade" }),
    repoId: text("repo_id")
      .notNull()
      .references(() => repos.id, { onDelete: "cascade" }),
    sourceMode: text("source_mode").notNull(),
    localPath: text("local_path"),
    barePath: text("bare_path"),
    lastIndexedAt: integer("last_indexed_at"),
  },
  (table) => [uniqueIndex("node_repos_node_repo_uidx").on(table.nodeId, table.repoId)],
);

export const repoEdges = sqliteTable(
  "repo_edges",
  {
    id: text("id").primaryKey(),
    sourceRepoId: text("source_repo_id")
      .notNull()
      .references(() => repos.id, { onDelete: "cascade" }),
    targetRepoId: text("target_repo_id")
      .notNull()
      .references(() => repos.id, { onDelete: "cascade" }),
    weight: integer("weight").notNull().default(1),
    lastSeenTaskId: text("last_seen_task_id").references(() => tasks.id, {
      onDelete: "set null",
    }),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [uniqueIndex("repo_edges_src_tgt_uidx").on(table.sourceRepoId, table.targetRepoId)],
);

export const tasks = sqliteTable("tasks", {
  botOriginJson: text("bot_origin_json"),
  botInstructions: text("bot_instructions").notNull().default(""),
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  titleSource: text("title_source").notNull().default("heuristic"),
  titleVersion: integer("title_version").notNull().default(0),
  titleContextHash: text("title_context_hash"),
  titleOriginLocked: integer("title_origin_locked").notNull().default(0),
  specMd: text("spec_md").notNull(),
  status: text("status").notNull(),
  preferredNodeId: text("preferred_node_id").references(() => nodes.id),
  defaultAgentId: text("default_agent_id"),
  defaultModel: text("default_model"),
  queuePausedReason: text("queue_paused_reason"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
  closedAt: integer("closed_at"),
});

export const taskRepos = sqliteTable(
  "task_repos",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    nodeId: text("node_id")
      .notNull()
      .references(() => nodes.id),
    repoId: text("repo_id")
      .notNull()
      .references(() => repos.id),
    mountSlug: text("mount_slug").notNull(),
    mountMode: text("mount_mode").notNull().default("worktree"),
    worktreePath: text("worktree_path").notNull(),
    branchName: text("branch_name").notNull(),
    baseRef: text("base_ref").notNull(),
    status: text("status").notNull(),
    discoveredInstructionsJson: text("discovered_instructions_json").notNull().default("[]"),
    discoveredSkillsJson: text("discovered_skills_json").notNull().default("[]"),
    lastHeadSha: text("last_head_sha"),
    mountedAt: integer("mounted_at").notNull(),
    unmountedAt: integer("unmounted_at"),
    pendingReviewRunId: text("pending_review_run_id"),
  },
  (table) => [
    uniqueIndex("task_repos_task_node_slug_uidx").on(table.taskId, table.nodeId, table.mountSlug),
  ],
);

export const providerSessions = sqliteTable(
  "provider_sessions",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    nodeId: text("node_id")
      .notNull()
      .references(() => nodes.id),
    alias: text("alias").notNull(),
    agentId: text("agent_id").notNull(),
    model: text("model").notNull(),
    providerSessionId: text("provider_session_id").notNull(),
    syncedUntilSeq: integer("synced_until_seq").notNull().default(0),
    profilesFingerprint: text("profiles_fingerprint"),
    lastActiveAt: integer("last_active_at").notNull(),
  },
  (table) => [
    uniqueIndex("provider_sessions_lookup_uidx").on(
      table.taskId,
      table.nodeId,
      table.alias,
      table.agentId,
      table.model,
    ),
  ],
);

export const integrationClients = sqliteTable("integration_clients", {
  id: text("id").primaryKey(),
  tokenHash: text("token_hash").notNull().unique(),
  configJson: text("config_json").notNull(),
  repoIdsJson: text("repo_ids_json").notNull(),
  createdAt: integer("created_at").notNull(),
  revokedAt: integer("revoked_at"),
});

export const botConnections = sqliteTable("bot_connections", {
  id: text("id").primaryKey(),
  installation: text("installation").notNull().unique(),
  grantId: text("grant_id")
    .unique()
    .references(() => integrationClients.id),
  stateJson: text("state_json").notNull(),
});

export const integrationTurns = sqliteTable("integration_turns", {
  id: text("id").primaryKey(),
  clientId: text("client_id")
    .notNull()
    .references(() => integrationClients.id),
  actorId: text("actor_id").notNull(),
  taskId: text("task_id")
    .notNull()
    .references(() => tasks.id),
  requestId: text("request_id").notNull(),
  inputHash: text("input_hash").notNull(),
  firstRunId: text("first_run_id"),
});

export const integrationAttachments = sqliteTable("integration_attachments", {
  attachmentId: text("attachment_id")
    .primaryKey()
    .references(() => attachments.id, { onDelete: "cascade" }),
  clientId: text("client_id")
    .notNull()
    .references(() => integrationClients.id),
  actorId: text("actor_id").notNull(),
});

export const runs = sqliteTable("runs", {
  integrationTurnId: text("integration_turn_id").references(() => integrationTurns.id),
  id: text("id").primaryKey(),
  taskId: text("task_id")
    .notNull()
    .references(() => tasks.id, { onDelete: "cascade" }),
  nodeId: text("node_id")
    .notNull()
    .references(() => nodes.id),
  parentRunId: text("parent_run_id"),
  retriedFromRunId: text("retried_from_run_id"),
  steeredFromRunId: text("steered_from_run_id"),
  profileId: text("profile_id"),
  alias: text("alias").notNull(),
  role: text("role").notNull(),
  triggerKind: text("trigger_kind").notNull().default("user"),
  routingSource: text("routing_source").notNull().default("legacy"),
  routingReason: text("routing_reason"),
  agentId: text("agent_id").notNull(),
  model: text("model").notNull(),
  cwdScope: text("cwd_scope").notNull(),
  prompt: text("prompt").notNull(),
  permissionMode: text("permission_mode").notNull().default("auto_edits"),
  readOnly: integer("read_only").notNull().default(0),
  providerOptionsJson: text("provider_options_json").notNull().default("{}"),
  providerSessionId: text("provider_session_id"),
  providerCursorBefore: text("provider_cursor_before"),
  supersededByRewindId: text("superseded_by_rewind_id"),
  currentDispatchId: text("current_dispatch_id"),
  status: text("status").notNull(),
  waitingForRunIdsJson: text("waiting_for_run_ids_json").notNull().default("[]"),
  resumeNote: text("resume_note"),
  summary: text("summary"),
  transcriptJson: text("transcript_json"),
  errorMessage: text("error_message"),
  interruptedReason: text("interrupted_reason"),
  runTokenHash: text("run_token_hash"),
  lastNodeEventSeq: integer("last_node_event_seq").notNull().default(0),
  tokenUsageJson: text("token_usage_json"),
  createdAt: integer("created_at").notNull(),
  startedAt: integer("started_at"),
  dispatchedAt: integer("dispatched_at"),
  endedAt: integer("ended_at"),
});

export const decisions = sqliteTable("decisions", {
  id: text("id").primaryKey(),
  taskId: text("task_id")
    .notNull()
    .references(() => tasks.id, { onDelete: "cascade" }),
  runId: text("run_id")
    .notNull()
    .references(() => runs.id),
  title: text("title").notNull(),
  contextMd: text("context_md").notNull(),
  optionsJson: text("options_json").notNull(),
  allowFreeform: integer("allow_freeform").notNull().default(1),
  status: text("status").notNull(),
  selectedOption: text("selected_option"),
  answerText: text("answer_text"),
  createdAt: integer("created_at").notNull(),
  answeredAt: integer("answered_at"),
  resumePending: integer("resume_pending").notNull().default(0),
  supersededReason: text("superseded_reason"),
  supersededAt: integer("superseded_at"),
});

export const artifacts = sqliteTable("artifacts", {
  id: text("id").primaryKey(),
  taskId: text("task_id")
    .notNull()
    .references(() => tasks.id, { onDelete: "cascade" }),
  runId: text("run_id").references(() => runs.id),
  nodeId: text("node_id").references(() => nodes.id),
  kind: text("kind").notNull(),
  title: text("title").notNull(),
  status: text("status"),
  pathOrUrl: text("path_or_url"),
  metadataJson: text("metadata_json").notNull().default("{}"),
  repoHeadShasJson: text("repo_head_shas_json").notNull().default("{}"),
  createdAt: integer("created_at").notNull(),
});

export const reviews = sqliteTable("reviews", {
  id: text("id").primaryKey(),
  taskId: text("task_id")
    .notNull()
    .references(() => tasks.id, { onDelete: "cascade" }),
  mountId: text("mount_id")
    .notNull()
    .references(() => taskRepos.id, { onDelete: "cascade" }),
  runId: text("run_id")
    .notNull()
    .references(() => runs.id, { onDelete: "cascade" }),
  trigger: text("trigger").notNull(),
  baseRef: text("base_ref").notNull(),
  headSha: text("head_sha").notNull(),
  commitCount: integer("commit_count").notNull(),
  reviewerFamily: text("reviewer_family").notNull(),
  implementerFamiliesJson: text("implementer_families_json").notNull().default("[]"),
  crossFamily: integer("cross_family").notNull(),
  verdict: text("verdict"),
  findings: text("findings"),
  outcome: text("outcome").notNull().default("pending"),
  outcomeAt: integer("outcome_at"),
  handedRunId: text("handed_run_id"),
  createdAt: integer("created_at").notNull(),
  completedAt: integer("completed_at"),
});

export const counselRequests = sqliteTable("counsel_requests", {
  id: text("id").primaryKey(),
  taskId: text("task_id")
    .notNull()
    .references(() => tasks.id, { onDelete: "cascade" }),
  targetRunId: text("target_run_id")
    .notNull()
    .references(() => runs.id, { onDelete: "cascade" }),
  question: text("question").notNull(),
  outcome: text("outcome").notNull().default("pending"),
  outcomeAt: integer("outcome_at"),
  weighedRunId: text("weighed_run_id"),
  position: text("position"),
  conclusion: text("conclusion"),
  createdAt: integer("created_at").notNull(),
});

export const counselAnswers = sqliteTable("counsel_answers", {
  id: text("id").primaryKey(),
  counselId: text("counsel_id")
    .notNull()
    .references(() => counselRequests.id, { onDelete: "cascade" }),
  ordinal: integer("ordinal").notNull(),
  runId: text("run_id")
    .notNull()
    .references(() => runs.id, { onDelete: "cascade" }),
  family: text("family").notNull(),
  answer: text("answer"),
  completedAt: integer("completed_at"),
});

export const attachments = sqliteTable("attachments", {
  id: text("id").primaryKey(),
  taskId: text("task_id").references(() => tasks.id, { onDelete: "cascade" }),
  runId: text("run_id").references(() => runs.id, { onDelete: "set null" }),
  kind: text("kind").notNull(),
  source: text("source").notNull().default("upload"),
  name: text("name").notNull(),
  mimeType: text("mime_type").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  sha256: text("sha256").notNull(),
  storageRelPath: text("storage_rel_path").notNull(),
  workspaceRelPath: text("workspace_rel_path"),
  lineCount: integer("line_count"),
  previewText: text("preview_text"),
  createdAt: integer("created_at").notNull(),
});

export const portSlots = sqliteTable(
  "port_slots",
  {
    nodeId: text("node_id")
      .notNull()
      .references(() => nodes.id, { onDelete: "cascade" }),
    slotId: integer("slot_id").notNull(),
    taskId: text("task_id").references(() => tasks.id, { onDelete: "set null" }),
    leasedAt: integer("leased_at"),
  },
  (table) => [
    primaryKey({ columns: [table.nodeId, table.slotId] }),
    uniqueIndex("port_slots_node_task_uidx").on(table.nodeId, table.taskId),
  ],
);

export const processGroups = sqliteTable("process_groups", {
  id: text("id").primaryKey(),
  taskId: text("task_id")
    .notNull()
    .references(() => tasks.id, { onDelete: "cascade" }),
  nodeId: text("node_id")
    .notNull()
    .references(() => nodes.id),
  runId: text("run_id").references(() => runs.id),
  pgid: integer("pgid").notNull(),
  label: text("label").notNull(),
  alive: integer("alive").notNull().default(1),
  startedAt: integer("started_at").notNull(),
  endedAt: integer("ended_at"),
});

export const outboxCommands = sqliteTable("outbox_commands", {
  id: text("id").primaryKey(),
  nodeId: text("node_id")
    .notNull()
    .references(() => nodes.id, { onDelete: "cascade" }),
  taskId: text("task_id").references(() => tasks.id, { onDelete: "cascade" }),
  runId: text("run_id").references(() => runs.id, { onDelete: "cascade" }),
  dispatchId: text("dispatch_id"),
  commandType: text("command_type").notNull(),
  payloadJson: text("payload_json").notNull(),
  status: text("status").notNull(),
  attempts: integer("attempts").notNull().default(0),
  nextRetryAt: integer("next_retry_at").notNull(),
  lastError: text("last_error"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const events = sqliteTable("events", {
  seq: integer("seq").primaryKey({ autoIncrement: true }),
  taskId: text("task_id"),
  runId: text("run_id"),
  nodeId: text("node_id"),
  type: text("type").notNull(),
  payloadJson: text("payload_json").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const runJournal = sqliteTable("run_journal", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  runId: text("run_id")
    .notNull()
    .references(() => runs.id, { onDelete: "cascade" }),
  dispatchId: text("dispatch_id").notNull(),
  opJson: text("op_json").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const idempotencyKeys = sqliteTable("idempotency_keys", {
  key: text("key").primaryKey(),
  responseJson: text("response_json").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const vaelSettings = sqliteTable("vael_settings", {
  key: text("key").primaryKey(),
  valueJson: text("value_json").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const pushSubscriptions = sqliteTable("push_subscriptions", {
  id: text("id").primaryKey(),
  endpoint: text("endpoint").notNull().unique(),
  p256dh: text("p256dh").notNull(),
  auth: text("auth").notNull(),
  deviceLabel: text("device_label").notNull().default(""),
  userAgent: text("user_agent").notNull().default(""),
  locale: text("locale").notNull().default("en"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
  lastSentAt: integer("last_sent_at"),
  consecutiveFailures: integer("consecutive_failures").notNull().default(0),
  lastError: text("last_error"),
  lastFailedAt: integer("last_failed_at"),
});

export const agentProfiles = sqliteTable("agent_profiles", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  role: text("role").notNull().default("worker"),
  agentId: text("agent_id").notNull(),
  model: text("model").notNull().default("default"),
  providerOptionsJson: text("provider_options_json").notNull().default("{}"),
  permissionMode: text("permission_mode").notNull().default("auto_edits"),
  readOnly: integer("read_only").notNull().default(0),
  nodeTagsJson: text("node_tags_json").notNull().default("[]"),
  instructions: text("instructions").notNull().default(""),
  enabled: integer("enabled").notNull().default(1),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const nodeAgentConfigs = sqliteTable(
  "node_agent_configs",
  {
    nodeId: text("node_id")
      .notNull()
      .references(() => nodes.id, { onDelete: "cascade" }),
    agentId: text("agent_id").notNull(),
    enabled: integer("enabled").notNull().default(1),
    permissionMode: text("permission_mode").notNull().default("auto_edits"),
    defaultModel: text("default_model"),
    customModelsJson: text("custom_models_json").notNull().default("[]"),
    defaultOptionsJson: text("default_options_json").notNull().default("{}"),
    discoveredModelsJson: text("discovered_models_json").notNull().default("[]"),
    discoveredOptionsJson: text("discovered_options_json").notNull().default("[]"),
    commandsJson: text("commands_json").notNull().default("[]"),
    authMethodsJson: text("auth_methods_json").notNull().default("[]"),
    supportsLogout: integer("supports_logout").notNull().default(0),
    lastProbeStatus: text("last_probe_status"),
    lastProbeError: text("last_probe_error"),
    lastProbedAt: integer("last_probed_at"),
    commandOverride: text("command_override"),
    argsOverrideJson: text("args_override_json"),
    envJson: text("env_json").notNull().default("{}"),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.nodeId, table.agentId] })],
);

export const runCheckpoints = sqliteTable("run_checkpoints", {
  id: text("id").primaryKey(),
  taskId: text("task_id")
    .notNull()
    .references(() => tasks.id, { onDelete: "cascade" }),
  runId: text("run_id").references(() => runs.id, { onDelete: "set null" }),
  kind: text("kind").notNull(),
  reposJson: text("repos_json").notNull().default("[]"),
  createdAt: integer("created_at").notNull(),
});

export const taskRewinds = sqliteTable("task_rewinds", {
  id: text("id").primaryKey(),
  taskId: text("task_id")
    .notNull()
    .references(() => tasks.id, { onDelete: "cascade" }),
  targetRunId: text("target_run_id").notNull(),
  replacementRunId: text("replacement_run_id"),
  restoredCheckpointId: text("restored_checkpoint_id"),
  safetyCheckpointId: text("safety_checkpoint_id"),
  codeRestored: integer("code_restored").notNull().default(0),
  sessionMode: text("session_mode").notNull().default("context_replay"),
  supersededCount: integer("superseded_count").notNull().default(0),
  prevSessionsJson: text("prev_sessions_json").notNull().default("[]"),
  undoneAt: integer("undone_at"),
  createdAt: integer("created_at").notNull(),
});

export const taskQueuedMessages = sqliteTable("task_queued_messages", {
  id: text("id").primaryKey(),
  taskId: text("task_id")
    .notNull()
    .references(() => tasks.id, { onDelete: "cascade" }),
  position: integer("position").notNull(),
  prompt: text("prompt").notNull(),
  attachmentIdsJson: text("attachment_ids_json").notNull().default("[]"),
  profileId: text("profile_id"),
  agentId: text("agent_id").notNull(),
  model: text("model").notNull(),
  cwdScope: text("cwd_scope").notNull().default("."),
  permissionMode: text("permission_mode").notNull().default("auto_edits"),
  readOnly: integer("read_only").notNull().default(0),
  providerOptionsJson: text("provider_options_json").notNull().default("{}"),
  nodeId: text("node_id"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const runTranscripts = sqliteTable("run_transcripts", {
  runId: text("run_id")
    .primaryKey()
    .references(() => runs.id, { onDelete: "cascade" }),
  transcriptJson: text("transcript_json").notNull(),
  compactBlob: blob("compact_blob", { mode: "buffer" }),
  updatedAt: integer("updated_at").notNull(),
});

export const runToolBlobs = sqliteTable("run_tool_blobs", {
  runId: text("run_id")
    .primaryKey()
    .references(() => runs.id, { onDelete: "cascade" }),
  payloadGz: blob("payload_gz", { mode: "buffer" }).notNull(),
  updatedAt: integer("updated_at").notNull(),
});
