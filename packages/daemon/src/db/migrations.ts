import crypto from "node:crypto";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import {
  BRAND,
  parseStoredTranscript,
  readBrandEnv,
  serializeTranscriptForStorage,
} from "@vael/shared";
import type Database from "better-sqlite3";
import { backfillBotOrigins } from "../bot-origin.js";

export type MigrationKind = "additive" | "breaking";

export interface Migration {
  /** Globally unique, immutable migration identifier.
   *  - Historical shipped migrations (1..35): "001_initial_schema" .. "035_task_title_lifecycle"
   *  - All new migrations: timestamp-prefixed "YYYYMMDDHHMM_<snake_case_slug>" */
  id: string;
  /** Legacy numeric version (1..35) for historical migrations only. Omit on all new migrations. */
  legacyVersion?: number;
  /** Legacy `name` recorded in pre-ID databases if different from `id`. */
  legacyName?: string;
  /** Compatibility impact:
   *  - "additive": older binaries can still safely read existing tables/columns.
   *  - "breaking": drops/renames columns/tables or changes row semantics incompatibly. */
  kind: MigrationKind;
  /** Monotonic schema epoch required once this breaking migration is applied. */
  breakingEpoch?: number;
  /** Run with PRAGMA foreign_keys = OFF outside the transaction and validate PRAGMA foreign_key_check before commit. */
  foreignKeysOff?: boolean;
  /** Optional release semver tag (e.g. "0.2.0") stamped when cut into an official release. */
  release?: string;
  sql: string;
  /** Data backfill executed in the same transaction as the SQL and ledger entry. */
  backfill?: (sqlite: Database.Database) => void;
}

/**
 * Highest breaking schema epoch supported by this binary.
 * Increment ONLY when adding a `kind: "breaking"` migration (e.g., DROP COLUMN / DROP TABLE /
 * incompatible semantic rewrite). Additive migrations do NOT bump this value.
 */
export const CURRENT_BREAKING_EPOCH = 1;

/** Timestamp-prefixed ID format required for all post-legacy migrations: YYYYMMDDHHMM_snake_slug */
export const TIMESTAMP_MIGRATION_ID_RE = /^\d{12}_[a-z][a-z0-9_]*$/;

export class DatabaseSchemaIncompatibleError extends Error {
  readonly code = "DB_SCHEMA_INCOMPATIBLE";
  readonly dbBreakingEpoch: number;
  readonly supportedBreakingEpoch: number;
  readonly lastAppVersion: string | null;

  constructor(params: {
    dbBreakingEpoch: number;
    supportedBreakingEpoch: number;
    lastAppVersion: string | null;
  }) {
    const versionHint = params.lastAppVersion
      ? ` (last upgraded by v${params.lastAppVersion})`
      : "";
    super(
      `Database requires schema epoch ${params.dbBreakingEpoch}${versionHint}, ` +
        `but this binary only supports up to epoch ${params.supportedBreakingEpoch}. ` +
        `Upgrade your daemon binary, or restore a pre-migration backup (${BRAND.cli}.db.bak-*) to downgrade.`,
    );
    this.name = "DatabaseSchemaIncompatibleError";
    this.dbBreakingEpoch = params.dbBreakingEpoch;
    this.supportedBreakingEpoch = params.supportedBreakingEpoch;
    this.lastAppVersion = params.lastAppVersion;
  }
}

export interface SchemaStatus {
  breakingEpoch: number;
  supportedBreakingEpoch: number;
  appliedCount: number;
  lastMigrationId: string | null;
  lastAppVersion: string | null;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    id: "001_initial_schema",
    legacyVersion: 1,
    kind: "additive",
    release: "0.1.0",
    sql: `
CREATE TABLE IF NOT EXISTS nodes (
  id                TEXT PRIMARY KEY,
  name              TEXT NOT NULL UNIQUE,
  transport         TEXT NOT NULL,
  os                TEXT NOT NULL,
  arch              TEXT NOT NULL,
  ssh_host          TEXT,
  tags_json         TEXT NOT NULL DEFAULT '[]',
  agents_json       TEXT NOT NULL DEFAULT '[]',
  max_concurrency   INTEGER NOT NULL DEFAULT 6,
  status            TEXT NOT NULL,
  last_heartbeat_at INTEGER,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS repos (
  id                TEXT PRIMARY KEY,
  slug              TEXT NOT NULL UNIQUE,
  name              TEXT NOT NULL,
  remote_url        TEXT,
  default_branch    TEXT NOT NULL DEFAULT 'main',
  stack_json        TEXT NOT NULL DEFAULT '[]',
  summary           TEXT NOT NULL DEFAULT '',
  env_copy_patterns TEXT NOT NULL DEFAULT '[]',
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS node_repos (
  id                TEXT PRIMARY KEY,
  node_id           TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  repo_id           TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  source_mode       TEXT NOT NULL,
  local_path        TEXT,
  bare_path         TEXT,
  last_indexed_at   INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS node_repos_node_repo_uidx ON node_repos(node_id, repo_id);

CREATE TABLE IF NOT EXISTS tasks (
  id                TEXT PRIMARY KEY,
  title             TEXT NOT NULL,
  spec_md           TEXT NOT NULL,
  status            TEXT NOT NULL,
  preferred_node_id TEXT REFERENCES nodes(id),
  default_agent_id  TEXT,
  default_model     TEXT,
  review_summary_md TEXT,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  closed_at         INTEGER
);

CREATE TABLE IF NOT EXISTS task_repos (
  id                TEXT PRIMARY KEY,
  task_id           TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  node_id           TEXT NOT NULL REFERENCES nodes(id),
  repo_id           TEXT NOT NULL REFERENCES repos(id),
  mount_slug        TEXT NOT NULL,
  worktree_path     TEXT NOT NULL,
  branch_name       TEXT NOT NULL,
  base_ref          TEXT NOT NULL,
  status            TEXT NOT NULL,
  mounted_at        INTEGER NOT NULL,
  unmounted_at      INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS task_repos_task_node_slug_uidx ON task_repos(task_id, node_id, mount_slug);

CREATE TABLE IF NOT EXISTS provider_sessions (
  id                  TEXT PRIMARY KEY,
  task_id             TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  node_id             TEXT NOT NULL REFERENCES nodes(id),
  alias               TEXT NOT NULL,
  agent_id            TEXT NOT NULL,
  model               TEXT NOT NULL,
  provider_session_id TEXT NOT NULL,
  synced_until_seq    INTEGER NOT NULL DEFAULT 0,
  last_active_at      INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS provider_sessions_lookup_uidx
  ON provider_sessions(task_id, node_id, alias, agent_id, model);

CREATE TABLE IF NOT EXISTS runs (
  id                  TEXT PRIMARY KEY,
  task_id             TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  node_id             TEXT NOT NULL REFERENCES nodes(id),
  parent_run_id       TEXT REFERENCES runs(id),
  alias               TEXT NOT NULL,
  role                TEXT NOT NULL,
  agent_id            TEXT NOT NULL,
  model               TEXT NOT NULL,
  cwd_scope           TEXT NOT NULL,
  prompt              TEXT NOT NULL,
  provider_session_id TEXT,
  current_dispatch_id TEXT,
  status              TEXT NOT NULL,
  summary             TEXT,
  error_message       TEXT,
  token_usage_json    TEXT,
  created_at          INTEGER NOT NULL,
  started_at          INTEGER,
  ended_at            INTEGER
);

CREATE TABLE IF NOT EXISTS decisions (
  id                TEXT PRIMARY KEY,
  task_id           TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  run_id            TEXT NOT NULL REFERENCES runs(id),
  title             TEXT NOT NULL,
  context_md        TEXT NOT NULL,
  options_json      TEXT NOT NULL,
  allow_freeform    INTEGER NOT NULL DEFAULT 1,
  status            TEXT NOT NULL,
  selected_option   TEXT,
  answer_text       TEXT,
  created_at        INTEGER NOT NULL,
  answered_at       INTEGER
);

CREATE TABLE IF NOT EXISTS artifacts (
  id                TEXT PRIMARY KEY,
  task_id           TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  run_id            TEXT REFERENCES runs(id),
  node_id           TEXT REFERENCES nodes(id),
  kind              TEXT NOT NULL,
  title             TEXT NOT NULL,
  status            TEXT,
  path_or_url       TEXT,
  metadata_json     TEXT NOT NULL DEFAULT '{}',
  created_at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS port_slots (
  node_id           TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  slot_id           INTEGER NOT NULL,
  task_id           TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  leased_at         INTEGER,
  PRIMARY KEY (node_id, slot_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS port_slots_node_task_uidx ON port_slots(node_id, task_id);

CREATE TABLE IF NOT EXISTS process_groups (
  id                TEXT PRIMARY KEY,
  task_id           TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  node_id           TEXT NOT NULL REFERENCES nodes(id),
  run_id            TEXT REFERENCES runs(id),
  pgid              INTEGER NOT NULL,
  label             TEXT NOT NULL,
  alive             INTEGER NOT NULL DEFAULT 1,
  started_at        INTEGER NOT NULL,
  ended_at          INTEGER
);

CREATE TABLE IF NOT EXISTS outbox_commands (
  id                TEXT PRIMARY KEY,
  node_id           TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  task_id           TEXT REFERENCES tasks(id) ON DELETE CASCADE,
  run_id            TEXT REFERENCES runs(id) ON DELETE CASCADE,
  dispatch_id       TEXT,
  command_type      TEXT NOT NULL,
  payload_json      TEXT NOT NULL,
  status            TEXT NOT NULL,
  attempts          INTEGER NOT NULL DEFAULT 0,
  next_retry_at     INTEGER NOT NULL,
  last_error        TEXT,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS outbox_pending_idx ON outbox_commands(status, next_retry_at);

CREATE TABLE IF NOT EXISTS events (
  seq               INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id           TEXT,
  run_id            TEXT,
  node_id           TEXT,
  type              TEXT NOT NULL,
  payload_json      TEXT NOT NULL,
  created_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS events_task_seq_idx ON events(task_id, seq);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  key               TEXT PRIMARY KEY,
  response_json     TEXT NOT NULL,
  created_at        INTEGER NOT NULL
);
`,
  },
  {
    id: "002_provider_settings",
    legacyVersion: 2,
    kind: "additive",
    release: "0.1.0",
    sql: `
CREATE TABLE IF NOT EXISTS vael_settings (
  key               TEXT PRIMARY KEY,
  value_json        TEXT NOT NULL,
  updated_at        INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS node_agent_configs (
  node_id            TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
  agent_id           TEXT NOT NULL,
  enabled            INTEGER NOT NULL DEFAULT 1,
  default_model      TEXT,
  command_override   TEXT,
  args_override_json TEXT,
  env_json           TEXT NOT NULL DEFAULT '{}',
  updated_at         INTEGER NOT NULL,
  PRIMARY KEY (node_id, agent_id)
);
`,
  },
  {
    id: "003_provider_options_and_chat",
    legacyVersion: 3,
    kind: "additive",
    release: "0.1.0",
    sql: `
ALTER TABLE node_agent_configs ADD COLUMN custom_models_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE node_agent_configs ADD COLUMN default_options_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE node_agent_configs ADD COLUMN discovered_models_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE node_agent_configs ADD COLUMN discovered_options_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE node_agent_configs ADD COLUMN last_probe_status TEXT;
ALTER TABLE node_agent_configs ADD COLUMN last_probe_error TEXT;
ALTER TABLE node_agent_configs ADD COLUMN last_probed_at INTEGER;
ALTER TABLE runs ADD COLUMN provider_options_json TEXT NOT NULL DEFAULT '{}';
`,
  },
  {
    id: "004_permission_and_mount_context",
    legacyVersion: 4,
    kind: "additive",
    release: "0.1.0",
    sql: `
ALTER TABLE node_agent_configs ADD COLUMN permission_mode TEXT NOT NULL DEFAULT 'auto_edits';
ALTER TABLE runs ADD COLUMN permission_mode TEXT NOT NULL DEFAULT 'auto_edits';
ALTER TABLE task_repos ADD COLUMN discovered_instructions_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE task_repos ADD COLUMN discovered_skills_json TEXT NOT NULL DEFAULT '[]';
`,
  },
  {
    id: "005_agent_auth_methods",
    legacyVersion: 5,
    kind: "additive",
    release: "0.1.0",
    sql: `
ALTER TABLE node_agent_configs ADD COLUMN auth_methods_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE node_agent_configs ADD COLUMN supports_logout INTEGER NOT NULL DEFAULT 0;
`,
  },
  {
    id: "006_agent_profiles_and_orchestration",
    legacyVersion: 6,
    kind: "additive",
    release: "0.1.0",
    sql: `
CREATE TABLE IF NOT EXISTS agent_profiles (
  id                    TEXT PRIMARY KEY,
  name                  TEXT NOT NULL,
  description           TEXT NOT NULL DEFAULT '',
  role                  TEXT NOT NULL DEFAULT 'worker',
  agent_id              TEXT NOT NULL,
  model                 TEXT NOT NULL DEFAULT 'default',
  provider_options_json TEXT NOT NULL DEFAULT '{}',
  permission_mode       TEXT NOT NULL DEFAULT 'auto_edits',
  read_only             INTEGER NOT NULL DEFAULT 0,
  node_tags_json        TEXT NOT NULL DEFAULT '[]',
  instructions          TEXT NOT NULL DEFAULT '',
  enabled               INTEGER NOT NULL DEFAULT 1,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL
);

ALTER TABLE runs ADD COLUMN profile_id TEXT;
ALTER TABLE runs ADD COLUMN waiting_for_run_ids_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE runs ADD COLUMN resume_note TEXT;
`,
  },
  {
    id: "007_mvp_run_transcript",
    legacyVersion: 7,
    kind: "additive",
    release: "0.1.0",
    sql: `
ALTER TABLE runs ADD COLUMN transcript_json TEXT;
`,
  },
  {
    id: "008_repo_edges_and_stacks",
    legacyVersion: 8,
    kind: "additive",
    release: "0.1.0",
    sql: `
CREATE TABLE IF NOT EXISTS repo_edges (
  id                TEXT PRIMARY KEY,
  source_repo_id    TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  target_repo_id    TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  relation          TEXT NOT NULL,
  origin            TEXT NOT NULL,
  weight            INTEGER NOT NULL DEFAULT 1,
  note              TEXT NOT NULL DEFAULT '',
  last_seen_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  UNIQUE(source_repo_id, target_repo_id, relation)
);

CREATE INDEX IF NOT EXISTS idx_repo_edges_source ON repo_edges(source_repo_id);
CREATE INDEX IF NOT EXISTS idx_repo_edges_target ON repo_edges(target_repo_id);

CREATE TABLE IF NOT EXISTS repo_stacks (
  id              TEXT PRIMARY KEY,
  slug            TEXT NOT NULL UNIQUE,
  name            TEXT NOT NULL,
  description     TEXT NOT NULL DEFAULT '',
  repo_ids_json   TEXT NOT NULL DEFAULT '[]',
  source_task_id  TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
`,
  },
  {
    id: "009_agent_slash_commands",
    legacyVersion: 9,
    kind: "additive",
    release: "0.1.0",
    sql: `
ALTER TABLE node_agent_configs ADD COLUMN commands_json TEXT NOT NULL DEFAULT '[]';
`,
  },
  {
    id: "010_run_trigger_kind",
    legacyVersion: 10,
    kind: "additive",
    release: "0.1.0",
    sql: `
ALTER TABLE runs ADD COLUMN trigger_kind TEXT NOT NULL DEFAULT 'user';
`,
  },
  {
    id: "011_repo_vcs_and_mount_kind",
    legacyVersion: 11,
    kind: "additive",
    release: "0.1.0",
    sql: `
ALTER TABLE repos ADD COLUMN vcs_kind TEXT NOT NULL DEFAULT 'git';
ALTER TABLE task_repos ADD COLUMN mount_kind TEXT NOT NULL DEFAULT 'worktree';
`,
  },
  {
    id: "012_run_retry_chain",
    legacyVersion: 12,
    kind: "additive",
    release: "0.1.0",
    sql: `
ALTER TABLE runs ADD COLUMN retried_from_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL;
`,
  },
  {
    id: "013_resilient_runs",
    legacyVersion: 13,
    kind: "additive",
    release: "0.1.0",
    sql: `
ALTER TABLE runs ADD COLUMN run_token_hash TEXT;
ALTER TABLE runs ADD COLUMN last_node_event_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE runs ADD COLUMN interrupted_reason TEXT;
CREATE INDEX IF NOT EXISTS idx_runs_token_hash ON runs(run_token_hash) WHERE run_token_hash IS NOT NULL;
`,
  },
  {
    id: "014_events_run_seq_idx",
    legacyVersion: 14,
    kind: "additive",
    release: "0.1.0",
    sql: `
CREATE INDEX IF NOT EXISTS events_run_seq_idx ON events(run_id, seq) WHERE run_id IS NOT NULL;
`,
  },
  {
    id: "015_turn_checkpoints_and_rewind",
    legacyVersion: 15,
    kind: "additive",
    release: "0.1.0",
    sql: `
ALTER TABLE runs ADD COLUMN provider_cursor_before TEXT;
ALTER TABLE runs ADD COLUMN superseded_by_rewind_id TEXT;

CREATE TABLE IF NOT EXISTS run_checkpoints (
  id         TEXT PRIMARY KEY,
  task_id    TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  run_id     TEXT REFERENCES runs(id) ON DELETE SET NULL,
  kind       TEXT NOT NULL,
  repos_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS run_checkpoints_task_run_idx
  ON run_checkpoints(task_id, run_id, created_at);

CREATE TABLE IF NOT EXISTS task_rewinds (
  id                     TEXT PRIMARY KEY,
  task_id                TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  target_run_id          TEXT NOT NULL,
  replacement_run_id     TEXT,
  restored_checkpoint_id TEXT,
  safety_checkpoint_id   TEXT,
  code_restored          INTEGER NOT NULL DEFAULT 0,
  session_mode           TEXT NOT NULL DEFAULT 'context_replay',
  superseded_count       INTEGER NOT NULL DEFAULT 0,
  prev_sessions_json     TEXT NOT NULL DEFAULT '[]',
  undone_at              INTEGER,
  created_at             INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS task_rewinds_task_idx
  ON task_rewinds(task_id, created_at);
`,
  },
  {
    id: "016_run_readonly",
    legacyVersion: 16,
    kind: "additive",
    release: "0.1.0",
    sql: `
ALTER TABLE runs ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0;
`,
  },
  {
    id: "017_push_subscriptions",
    legacyVersion: 17,
    kind: "additive",
    release: "0.1.0",
    sql: `
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id           TEXT PRIMARY KEY,
  endpoint     TEXT NOT NULL UNIQUE,
  p256dh       TEXT NOT NULL,
  auth         TEXT NOT NULL,
  device_label TEXT NOT NULL DEFAULT '',
  user_agent   TEXT NOT NULL DEFAULT '',
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  last_sent_at INTEGER
);
`,
  },
  {
    id: "018_attachments",
    legacyVersion: 18,
    kind: "additive",
    release: "0.1.0",
    sql: `
CREATE TABLE IF NOT EXISTS attachments (
  id                 TEXT PRIMARY KEY,
  task_id            TEXT REFERENCES tasks(id) ON DELETE CASCADE,
  run_id             TEXT REFERENCES runs(id) ON DELETE SET NULL,
  kind               TEXT NOT NULL,
  source             TEXT NOT NULL DEFAULT 'upload',
  name               TEXT NOT NULL,
  mime_type          TEXT NOT NULL,
  size_bytes         INTEGER NOT NULL,
  sha256             TEXT NOT NULL,
  storage_rel_path   TEXT NOT NULL,
  workspace_rel_path TEXT,
  line_count         INTEGER,
  preview_text       TEXT,
  created_at         INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS attachments_task_idx ON attachments(task_id, created_at);
CREATE INDEX IF NOT EXISTS attachments_run_idx ON attachments(run_id, created_at);
CREATE INDEX IF NOT EXISTS attachments_orphan_idx ON attachments(created_at) WHERE task_id IS NULL AND run_id IS NULL;
`,
  },
  {
    id: "019_hot_path_indexes",
    legacyVersion: 19,
    kind: "additive",
    release: "0.1.0",
    sql: `
CREATE INDEX IF NOT EXISTS runs_task_created_idx ON runs(task_id, created_at, id);
CREATE INDEX IF NOT EXISTS runs_status_idx ON runs(status);
CREATE INDEX IF NOT EXISTS runs_node_status_idx ON runs(node_id, status);
CREATE INDEX IF NOT EXISTS decisions_task_status_idx ON decisions(task_id, status);
CREATE INDEX IF NOT EXISTS decisions_run_status_idx ON decisions(run_id, status);
CREATE INDEX IF NOT EXISTS task_repos_task_status_idx ON task_repos(task_id, status, mounted_at);
CREATE INDEX IF NOT EXISTS task_repos_repo_status_idx ON task_repos(repo_id, status);
CREATE INDEX IF NOT EXISTS process_groups_task_alive_idx ON process_groups(task_id, alive);
CREATE INDEX IF NOT EXISTS process_groups_node_alive_idx ON process_groups(node_id, alive);
CREATE INDEX IF NOT EXISTS outbox_commands_node_status_retry_idx ON outbox_commands(node_id, status, next_retry_at);
CREATE INDEX IF NOT EXISTS tasks_status_updated_idx ON tasks(status, updated_at);
CREATE INDEX IF NOT EXISTS artifacts_task_created_idx ON artifacts(task_id, created_at);
CREATE INDEX IF NOT EXISTS port_slots_task_idx ON port_slots(task_id) WHERE task_id IS NOT NULL;
`,
  },
  {
    id: "020_run_journal",
    legacyVersion: 20,
    kind: "additive",
    release: "0.1.0",
    // Crash-recovery journal of live runs: coalesced text deltas and full tool calls, replayed
    // into the transcript after a hub restart and deleted once the run settles.
    sql: `
CREATE TABLE IF NOT EXISTS run_journal (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id      TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  dispatch_id TEXT NOT NULL,
  op_json     TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS run_journal_run_idx ON run_journal(run_id, id);
`,
  },
  {
    id: "021_prune_settled_run_deltas",
    legacyVersion: 21,
    kind: "additive",
    release: "0.1.0",
    // Live text now streams instead of being stored as `run.delta` events. Settled runs keep their
    // full transcript in `runs.transcript_json`, which makes their old delta rows redundant.
    sql: `
DELETE FROM events
 WHERE type = 'run.delta'
   AND run_id IN (
     SELECT id FROM runs
      WHERE status NOT IN ('queued', 'starting', 'running')
        AND transcript_json IS NOT NULL
   );
`,
  },
  {
    id: "022_remove_review_and_idle_statuses",
    legacyVersion: 22,
    kind: "breaking",
    breakingEpoch: 1,
    release: "0.1.0",
    // The `vael_mark_ready` hand-off was removed: a finished turn already returns control to the
    // human. Tasks parked in `ready_for_review` go back to `active`, and the brief column goes.
    // `idle` was never written by the control plane (the UI derives it from `active`), so any
    // stray rows are folded into `active` too.
    sql: `
UPDATE tasks SET status = 'active' WHERE status IN ('ready_for_review', 'idle');
ALTER TABLE tasks DROP COLUMN review_summary_md;
`,
  },
  {
    id: "023_drop_repo_stacks",
    legacyVersion: 23,
    kind: "breaking",
    breakingEpoch: 1,
    release: "0.1.0",
    // Repo Stacks (hand-curated repo groups) were removed: repos that change together are already
    // learned automatically as `co_changes_with` edges.
    sql: `
DROP TABLE IF EXISTS repo_stacks;
`,
  },
  {
    id: "024_co_change_only_repo_edges",
    legacyVersion: 24,
    kind: "breaking",
    breakingEpoch: 1,
    foreignKeysOff: true,
    release: "0.1.0",
    // Hand-recorded repo relations (manual and agent-recorded contracts) were removed. Only the
    // automatically learned co-change edges remain, so the relation/origin/note columns go away.
    // SQLite cannot drop a column that is part of a UNIQUE constraint, so the table is rebuilt.
    sql: `
CREATE TABLE repo_edges_new (
  id                TEXT PRIMARY KEY,
  source_repo_id    TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  target_repo_id    TEXT NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  weight            INTEGER NOT NULL DEFAULT 1,
  last_seen_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  UNIQUE(source_repo_id, target_repo_id)
);

INSERT INTO repo_edges_new (id, source_repo_id, target_repo_id, weight, last_seen_task_id, created_at, updated_at)
SELECT id, source_repo_id, target_repo_id, weight, last_seen_task_id, created_at, updated_at
FROM repo_edges
WHERE relation = 'co_changes_with';

DROP TABLE repo_edges;
ALTER TABLE repo_edges_new RENAME TO repo_edges;

CREATE INDEX IF NOT EXISTS idx_repo_edges_source ON repo_edges(source_repo_id);
CREATE INDEX IF NOT EXISTS idx_repo_edges_target ON repo_edges(target_repo_id);
`,
  },
  {
    id: "025_remove_direct_mounts",
    legacyVersion: 25,
    kind: "breaking",
    breakingEpoch: 1,
    release: "0.1.0",
    // Non-Git direct folder mounts were removed: every mount is an isolated Git worktree. Leftover
    // direct mounts are marked unmounted, and former non-Git repos keep their row so they mount
    // normally once the folder is initialized with `git init`.
    sql: `
UPDATE task_repos
SET status = 'unmounted', unmounted_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
WHERE mount_kind = 'direct' AND status = 'mounted';

UPDATE repos SET default_branch = 'main' WHERE vcs_kind = 'none' AND default_branch = '';

ALTER TABLE task_repos DROP COLUMN mount_kind;
ALTER TABLE repos DROP COLUMN vcs_kind;
`,
  },
  {
    id: "026_run_routing_source",
    legacyVersion: 26,
    kind: "additive",
    release: "0.1.0",
    // Records who chose each run's agent and model. Existing runs are backfilled from their
    // trigger, preset, and parent; a delegated child on its parent's exact agent/model counts as
    // inherited because explicit same-model requests were not recorded.
    sql: `
ALTER TABLE runs ADD COLUMN routing_source TEXT NOT NULL DEFAULT 'legacy';
ALTER TABLE runs ADD COLUMN routing_reason TEXT;

UPDATE runs SET routing_source = CASE
  WHEN trigger_kind IN ('child_wakeup', 'decision_resume') OR retried_from_run_id IS NOT NULL
    THEN 'resume'
  WHEN trigger_kind = 'delegation' AND profile_id IS NOT NULL THEN 'lead_preset'
  WHEN trigger_kind = 'delegation' AND EXISTS (
    SELECT 1 FROM runs AS parent
    WHERE parent.id = runs.parent_run_id
      AND parent.agent_id = runs.agent_id
      AND parent.model = runs.model
  ) THEN 'inherited'
  WHEN trigger_kind = 'delegation' THEN 'lead_explicit'
  WHEN profile_id IS NOT NULL THEN 'user_preset'
  ELSE 'user_selected'
END,
routing_reason = 'Backfilled from run history';

CREATE INDEX IF NOT EXISTS idx_runs_created_at ON runs(created_at);
`,
  },
  {
    id: "027_reviews",
    legacyVersion: 27,
    kind: "additive",
    release: "0.1.0",
    // Automatic cross-family reviews of the commits a mounted repository gains. The review run
    // holds the transcript; this row records the reviewed range, the verdict, and what the user
    // did with the findings.
    sql: `
CREATE TABLE IF NOT EXISTS reviews (
  id                        TEXT PRIMARY KEY,
  task_id                   TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  mount_id                  TEXT NOT NULL REFERENCES task_repos(id) ON DELETE CASCADE,
  run_id                    TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  trigger                   TEXT NOT NULL,
  base_ref                  TEXT NOT NULL,
  head_sha                  TEXT NOT NULL,
  commit_count              INTEGER NOT NULL,
  reviewer_family           TEXT NOT NULL,
  implementer_families_json TEXT NOT NULL DEFAULT '[]',
  cross_family              INTEGER NOT NULL,
  verdict                   TEXT,
  findings                  TEXT,
  outcome                   TEXT NOT NULL DEFAULT 'pending',
  outcome_at                INTEGER,
  handed_run_id             TEXT,
  created_at                INTEGER NOT NULL,
  completed_at              INTEGER
);

CREATE INDEX IF NOT EXISTS idx_reviews_task_created ON reviews(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_reviews_mount_created ON reviews(mount_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_reviews_run ON reviews(run_id);
`,
  },
  {
    id: "028_pending_continuations",
    legacyVersion: 28,
    kind: "additive",
    release: "0.1.0",
    // Only new work is eligible for recovery. Old answers and reviews are historical.
    sql: `
ALTER TABLE decisions ADD COLUMN resume_pending INTEGER NOT NULL DEFAULT 0;
ALTER TABLE task_repos ADD COLUMN pending_review_run_id TEXT;
CREATE INDEX IF NOT EXISTS idx_decisions_resume_pending ON decisions(run_id) WHERE resume_pending = 1;
`,
  },
  {
    id: "029_counsel",
    legacyVersion: 29,
    kind: "additive",
    release: "0.1.0",
    // Independent answers from other model families to a question the Lead already answered. The
    // adviser runs hold the transcripts; these rows record the question, each full answer, and
    // where the Lead ended up after weighing them.
    sql: `
CREATE TABLE IF NOT EXISTS counsel_requests (
  id             TEXT PRIMARY KEY,
  task_id        TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  target_run_id  TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  question       TEXT NOT NULL,
  outcome        TEXT NOT NULL DEFAULT 'pending',
  outcome_at     INTEGER,
  weighed_run_id TEXT,
  position       TEXT,
  conclusion     TEXT,
  created_at     INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS counsel_answers (
  id           TEXT PRIMARY KEY,
  counsel_id   TEXT NOT NULL REFERENCES counsel_requests(id) ON DELETE CASCADE,
  ordinal      INTEGER NOT NULL,
  run_id       TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  family       TEXT NOT NULL,
  answer       TEXT,
  completed_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_counsel_requests_task ON counsel_requests(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_counsel_requests_target ON counsel_requests(target_run_id);
CREATE INDEX IF NOT EXISTS idx_counsel_requests_weighed ON counsel_requests(weighed_run_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_counsel_answers_run ON counsel_answers(run_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_counsel_answers_ordinal ON counsel_answers(counsel_id, ordinal);
`,
  },
  {
    id: "030_node_pairing_and_links",
    legacyVersion: 30,
    kind: "additive",
    release: "0.1.0",
    // Supports server-initiated remote machine pairing (hub_outbound) and one-time pairing codes
    // with per-node credentials for NAT-traversing nodes (node_outbound), plus soft-removal when
    // historical runs still reference a retired node.
    sql: `
ALTER TABLE nodes ADD COLUMN connection_mode TEXT NOT NULL DEFAULT 'in_process';
ALTER TABLE nodes ADD COLUMN endpoint_url TEXT;
ALTER TABLE nodes ADD COLUMN last_error TEXT;
ALTER TABLE nodes ADD COLUMN removed_at INTEGER;

UPDATE nodes SET connection_mode = 'node_outbound' WHERE transport = 'ws';

CREATE TABLE IF NOT EXISTS node_links (
  node_id            TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
  endpoint_url       TEXT,
  outbound_token     TEXT,
  inbound_token_hash TEXT,
  paired_at          INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_node_links_inbound_token_hash
  ON node_links(inbound_token_hash) WHERE inbound_token_hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS hub_pairing_codes (
  id         TEXT PRIMARY KEY,
  code_hash  TEXT NOT NULL UNIQUE,
  expires_at INTEGER NOT NULL,
  used_at    INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_hub_pairing_codes_expires ON hub_pairing_codes(expires_at);
`,
  },
  {
    id: "031_node_version_and_capabilities",
    legacyVersion: 31,
    kind: "additive",
    release: "0.1.0",
    sql: `
ALTER TABLE nodes ADD COLUMN app_version TEXT;
ALTER TABLE nodes ADD COLUMN protocol_version INTEGER;
ALTER TABLE nodes ADD COLUMN capabilities_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE nodes ADD COLUMN update_strategy TEXT NOT NULL DEFAULT 'manual';
`,
  },
  {
    id: "032_node_proxy_config",
    legacyVersion: 32,
    kind: "additive",
    release: "0.1.0",
    sql: `
ALTER TABLE nodes ADD COLUMN proxy_config_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE nodes ADD COLUMN detected_system_proxy TEXT;
`,
  },
  {
    id: "033_task_repo_mount_mode",
    legacyVersion: 33,
    kind: "additive",
    release: "0.1.0",
    sql: `
ALTER TABLE task_repos ADD COLUMN mount_mode TEXT NOT NULL DEFAULT 'worktree';
`,
  },
  {
    id: "034_task_queue_and_steer",
    legacyVersion: 34,
    kind: "additive",
    release: "0.1.0",
    sql: `
ALTER TABLE tasks ADD COLUMN queue_paused_reason TEXT;
ALTER TABLE runs ADD COLUMN steered_from_run_id TEXT;
CREATE TABLE IF NOT EXISTS task_queued_messages (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  prompt TEXT NOT NULL,
  attachment_ids_json TEXT NOT NULL DEFAULT '[]',
  profile_id TEXT,
  agent_id TEXT NOT NULL,
  model TEXT NOT NULL,
  cwd_scope TEXT NOT NULL DEFAULT '.',
  permission_mode TEXT NOT NULL DEFAULT 'auto_edits',
  read_only INTEGER NOT NULL DEFAULT 0,
  provider_options_json TEXT NOT NULL DEFAULT '{}',
  node_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_queued_messages_task_pos
  ON task_queued_messages(task_id, position);
`,
  },
  {
    id: "035_task_title_lifecycle",
    legacyVersion: 35,
    legacyName: "task_title_lifecycle",
    kind: "additive",
    release: "0.1.0",
    sql: `
ALTER TABLE tasks ADD COLUMN title_source TEXT NOT NULL DEFAULT 'heuristic';
ALTER TABLE tasks ADD COLUMN title_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN title_context_hash TEXT;
`,
  },
  {
    id: "202612231945_integration_clients",
    kind: "additive",
    sql: `
CREATE TABLE integration_clients (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  config_json TEXT NOT NULL,
  repo_ids_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE TABLE integration_turns (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES integration_clients(id),
  actor_id TEXT NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  request_id TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  first_run_id TEXT,
  UNIQUE (client_id, request_id)
);
CREATE INDEX integration_turns_task ON integration_turns(task_id);
ALTER TABLE runs ADD COLUMN integration_turn_id TEXT REFERENCES integration_turns(id);

CREATE TABLE integration_attachments (
  attachment_id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL REFERENCES integration_clients(id),
  actor_id TEXT NOT NULL
);
`,
  },
  {
    id: "202612240550_bot_connections",
    kind: "additive",
    sql: `
CREATE TABLE bot_connections (
  id TEXT PRIMARY KEY,
  installation TEXT NOT NULL UNIQUE,
  grant_id TEXT UNIQUE REFERENCES integration_clients(id),
  state_json TEXT NOT NULL
);
`,
  },
  {
    id: "202612240754_task_bot_origin",
    kind: "additive",
    sql: "ALTER TABLE tasks ADD COLUMN bot_origin_json TEXT;",
    backfill: backfillBotOrigins,
  },
  {
    id: "202612240917_task_bot_instructions",
    kind: "additive",
    // Existing topics keep their original (empty) instructions, even after pairing.
    sql: "ALTER TABLE tasks ADD COLUMN bot_instructions TEXT NOT NULL DEFAULT '';",
  },
  {
    id: "202612251820_provider_session_profiles_sync",
    kind: "additive",
    sql: `
ALTER TABLE provider_sessions ADD COLUMN profiles_fingerprint TEXT;
`,
  },
  {
    id: "202612271500_run_dispatched_at",
    kind: "additive",
    sql: `
ALTER TABLE runs ADD COLUMN dispatched_at INTEGER;
`,
  },
  {
    id: "202612271530_add_artifact_repo_heads",
    kind: "additive",
    sql: `
ALTER TABLE artifacts ADD COLUMN repo_head_shas_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE task_repos ADD COLUMN last_head_sha TEXT;
`,
  },
  {
    id: "202612271600_decision_supersede",
    kind: "additive",
    sql: `
ALTER TABLE decisions ADD COLUMN superseded_reason TEXT;
ALTER TABLE decisions ADD COLUMN superseded_at INTEGER;
`,
  },
  {
    id: "202612280530_add_run_transcripts_table",
    kind: "additive",
    sql: `
CREATE TABLE IF NOT EXISTS run_transcripts (
  run_id          TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  transcript_json TEXT NOT NULL,
  updated_at      INTEGER NOT NULL
);
`,
  },
  {
    id: "202612281530_runtime_hardening_metadata",
    kind: "additive",
    sql: `
ALTER TABLE tasks ADD COLUMN title_origin_locked INTEGER NOT NULL DEFAULT 0;
ALTER TABLE push_subscriptions ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE push_subscriptions ADD COLUMN last_error TEXT;
ALTER TABLE push_subscriptions ADD COLUMN last_failed_at INTEGER;
`,
  },
  {
    id: "202612281600_transcript_cold_storage",
    kind: "additive",
    sql: `
ALTER TABLE run_transcripts ADD COLUMN compact_blob BLOB;
CREATE TABLE IF NOT EXISTS run_tool_blobs (
  run_id     TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  payload_gz BLOB NOT NULL,
  updated_at INTEGER NOT NULL
);
`,
  },
  {
    id: "202612281815_add_push_subscription_locale",
    kind: "additive",
    sql: `
ALTER TABLE push_subscriptions ADD COLUMN locale TEXT NOT NULL DEFAULT 'en';
`,
  },
];

const MAX_MIGRATION_BACKUPS = 3;

/**
 * Maps known preview-branch migration aliases to their canonical main migration IDs so
 * databases upgraded on experimental branches bridge seamlessly into main without collisions.
 */
const LEGACY_NAME_TO_CANONICAL_ID: Readonly<Record<string, string>> = {
  task_title_lifecycle: "035_task_title_lifecycle",
  "034_integration_clients": "202612231945_integration_clients",
  "035_bot_connections": "202612240550_bot_connections",
  "036_task_bot_origin": "202612240754_task_bot_origin",
  "037_task_bot_instructions": "202612240917_task_bot_instructions",
  "038_integration_clients": "202612231945_integration_clients",
  "038_task_queue_and_steer": "034_task_queue_and_steer",
  "039_bot_connections": "202612240550_bot_connections",
  "039_task_title_lifecycle": "035_task_title_lifecycle",
};

/**
 * Legacy migrations whose columns may already exist on preview databases that underwent
 * manual live repair before the ID-based ledger was introduced.
 */
const PREVIEW_IDEMPOTENT_MIGRATION_IDS = new Set<string>([
  "034_task_queue_and_steer",
  "035_task_title_lifecycle",
]);

export function computeMigrationChecksum(sql: string): string {
  return crypto.createHash("sha256").update(sql.trim()).digest("hex").slice(0, 16);
}

function formatBackupLabel(label: string | number): string {
  const safe = String(label).replace(/[^a-zA-Z0-9._-]/g, "_");
  return safe.length > 0 ? safe : "pre";
}

/**
 * Creates an atomic, WAL-free SQLite snapshot via `VACUUM INTO` before applying migrations
 * and prunes older automatic backups by modification time (newest `MAX_MIGRATION_BACKUPS` kept).
 */
export function createPreMigrationBackup(
  sqlite: Database.Database,
  dbPath: string,
  fromLabel: string | number,
): string | null {
  if (dbPath === ":memory:" || !existsSync(dbPath)) return null;
  const resolved = path.resolve(dbPath);
  const dir = path.dirname(resolved);
  const base = path.basename(resolved);
  const tag = typeof fromLabel === "number" ? `v${fromLabel}` : formatBackupLabel(fromLabel);
  const backupPath = path.join(dir, `${base}.bak-${tag}-${Date.now()}`);
  const escapedPath = backupPath.replace(/'/g, "''");

  sqlite.exec(`VACUUM INTO '${escapedPath}'`);

  // Prune older automatic migration backups by mtimeMs (never lexicographic version strings).
  const autoPrefix = `${base}.bak-v`;
  const backups = readdirSync(dir)
    .filter((name) => name.startsWith(autoPrefix))
    .map((name) => {
      const fullPath = path.join(dir, name);
      let mtimeMs = 0;
      try {
        mtimeMs = statSync(fullPath).mtimeMs;
      } catch {
        mtimeMs = 0;
      }
      return { name, fullPath, mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));

  for (const stale of backups.slice(MAX_MIGRATION_BACKUPS)) {
    rmSync(stale.fullPath, { force: true });
  }
  return backupPath;
}

interface AppliedMigrationRow {
  id: string;
  version: number | null;
  name: string;
  checksum: string;
  kind: string;
  breaking_epoch: number;
  app_version: string | null;
  applied_at: number;
}

/**
 * Ensures `_vael_migrations` (ID-keyed v2 ledger) and `_vael_schema_meta` exist.
 * Transparently upgrades legacy `(version INTEGER PRIMARY KEY, name, applied_at)` ledgers
 * in place while preserving both standard `1..35` rows and out-of-band preview branch rows.
 */
function ensureMigrationLedger(sqlite: Database.Database, migrations: readonly Migration[]): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS _vael_schema_meta (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);

  const tableExists = Boolean(
    sqlite
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_vael_migrations'")
      .get(),
  );

  if (!tableExists) {
    sqlite.exec(`
      CREATE TABLE _vael_migrations (
        id             TEXT PRIMARY KEY,
        version        INTEGER UNIQUE,
        name           TEXT NOT NULL,
        checksum       TEXT NOT NULL DEFAULT '',
        kind           TEXT NOT NULL DEFAULT 'additive',
        breaking_epoch INTEGER NOT NULL DEFAULT 0,
        app_version    TEXT,
        applied_at     INTEGER NOT NULL
      );
    `);
    return;
  }

  const columns = new Set(
    (sqlite.prepare("PRAGMA table_info(_vael_migrations)").all() as Array<{ name: string }>).map(
      (c) => c.name,
    ),
  );
  if (columns.has("id") && columns.has("checksum") && columns.has("breaking_epoch")) {
    return;
  }

  // Upgrade legacy 3-column `_vael_migrations(version, name, applied_at)` in one atomic transaction.
  const byId = new Map<string, Migration>(migrations.map((m) => [m.id, m]));
  const byLegacyVersion = new Map<number, Migration>();
  for (const m of migrations) {
    if (m.legacyVersion !== undefined) {
      byLegacyVersion.set(m.legacyVersion, m);
    }
  }

  const legacyRows = sqlite
    .prepare("SELECT version, name, applied_at FROM _vael_migrations ORDER BY version ASC")
    .all() as Array<{ version: number; name: string; applied_at: number }>;

  const upgradeLedgerTx = sqlite.transaction(() => {
    sqlite.exec(`
      CREATE TABLE _vael_migrations_v2 (
        id             TEXT PRIMARY KEY,
        version        INTEGER UNIQUE,
        name           TEXT NOT NULL,
        checksum       TEXT NOT NULL DEFAULT '',
        kind           TEXT NOT NULL DEFAULT 'additive',
        breaking_epoch INTEGER NOT NULL DEFAULT 0,
        app_version    TEXT,
        applied_at     INTEGER NOT NULL
      );
    `);

    const insertRow = sqlite.prepare(`
      INSERT OR IGNORE INTO _vael_migrations_v2
        (id, version, name, checksum, kind, breaking_epoch, app_version, applied_at)
      VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
    `);

    let maxBreakingEpoch = 0;
    let lastMigrationId: string | null = null;

    for (const row of legacyRows) {
      const aliasedId = LEGACY_NAME_TO_CANONICAL_ID[row.name];
      const byExactName = byId.get(aliasedId ?? row.name);
      const byVer = byLegacyVersion.get(row.version);
      // Only bind by numeric version when the recorded name matches that migration (or is empty),
      // Versions 1..33 predate any branch collisions, so numeric matching is always safe (including
      // synthetic test ledgers). For version >= 34, require name agreement so preview-branch rows
      // like `(34, '034_integration_clients')` never shadow main's `034_task_queue_and_steer`.
      const matched =
        byExactName ??
        (byVer &&
        (row.version < 34 ||
          byVer.id === row.name ||
          byVer.legacyName === row.name ||
          row.name.trim() === "")
          ? byVer
          : undefined);

      const canonicalId = matched ? matched.id : row.name || `legacy_${row.version}`;
      const checksum = matched ? computeMigrationChecksum(matched.sql) : "";
      const kind: MigrationKind = matched ? matched.kind : "additive";
      const breakingEpoch = matched?.kind === "breaking" ? (matched.breakingEpoch ?? 0) : 0;
      if (breakingEpoch > maxBreakingEpoch) {
        maxBreakingEpoch = breakingEpoch;
      }
      lastMigrationId = canonicalId;

      insertRow.run(
        canonicalId,
        row.version,
        row.name,
        checksum,
        kind,
        breakingEpoch,
        row.applied_at,
      );
    }

    sqlite.exec(`
      DROP TABLE _vael_migrations;
      ALTER TABLE _vael_migrations_v2 RENAME TO _vael_migrations;
    `);

    const now = Date.now();
    const upsertMeta = sqlite.prepare(`
      INSERT INTO _vael_schema_meta (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `);
    if (maxBreakingEpoch > 0) {
      upsertMeta.run("breaking_epoch", String(maxBreakingEpoch), now);
    }
    if (lastMigrationId) {
      upsertMeta.run("last_migration_id", lastMigrationId, now);
    }
  });

  upgradeLedgerTx();
}

function readSchemaMeta(sqlite: Database.Database): Map<string, string> {
  const rows = sqlite.prepare("SELECT key, value FROM _vael_schema_meta").all() as Array<{
    key: string;
    value: string;
  }>;
  return new Map(rows.map((r) => [r.key, r.value]));
}

function upsertSchemaMeta(
  sqlite: Database.Database,
  key: string,
  value: string,
  now: number,
): void {
  sqlite
    .prepare(
      `INSERT INTO _vael_schema_meta (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .run(key, value, now);
}

/**
 * Executes single-line `ALTER TABLE ... ADD COLUMN ...` statements idempotently for legacy
 * preview databases that received individual columns via live repair before the ID ledger existed.
 */
function applyAdditiveColumnsSafely(sqlite: Database.Database, sql: string): void {
  const hasColumn = sqlite.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?");
  const filtered = sql.replace(
    /^ALTER TABLE (\w+) ADD COLUMN (\w+) [^;]+;$/gm,
    (statement, table: string, column: string) => (hasColumn.get(table, column) ? "" : statement),
  );
  if (filtered.trim()) {
    sqlite.exec(filtered);
  }
}

export function getSchemaStatus(
  sqlite: Database.Database,
  supportedBreakingEpoch = CURRENT_BREAKING_EPOCH,
): SchemaStatus {
  const metaExists = Boolean(
    sqlite
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_vael_schema_meta'")
      .get(),
  );
  const meta = metaExists ? readSchemaMeta(sqlite) : new Map<string, string>();

  const ledgerExists = Boolean(
    sqlite
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_vael_migrations'")
      .get(),
  );
  let appliedCount = 0;
  let maxRowEpoch = 0;
  let lastMigrationId = meta.get("last_migration_id") ?? null;

  if (ledgerExists) {
    const cols = new Set(
      (sqlite.prepare("PRAGMA table_info(_vael_migrations)").all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    if (cols.has("id") && cols.has("breaking_epoch")) {
      const stats = sqlite
        .prepare(
          "SELECT COUNT(*) AS cnt, COALESCE(MAX(breaking_epoch), 0) AS max_epoch FROM _vael_migrations",
        )
        .get() as { cnt: number; max_epoch: number } | undefined;
      appliedCount = stats?.cnt ?? 0;
      maxRowEpoch = stats?.max_epoch ?? 0;
      if (!lastMigrationId && appliedCount > 0) {
        const last = sqlite
          .prepare("SELECT id FROM _vael_migrations ORDER BY applied_at DESC, rowid DESC LIMIT 1")
          .get() as { id: string } | undefined;
        lastMigrationId = last?.id ?? null;
      }
    } else {
      const stats = sqlite.prepare("SELECT COUNT(*) AS cnt FROM _vael_migrations").get() as
        | { cnt: number }
        | undefined;
      appliedCount = stats?.cnt ?? 0;
    }
  }

  const metaEpoch = Number.parseInt(meta.get("breaking_epoch") ?? "0", 10);
  const breakingEpoch = Math.max(Number.isFinite(metaEpoch) ? metaEpoch : 0, maxRowEpoch);

  return {
    breakingEpoch,
    supportedBreakingEpoch,
    appliedCount,
    lastMigrationId,
    lastAppVersion: meta.get("last_app_version") ?? null,
  };
}

export interface RunMigrationsOptions {
  dbPath?: string;
  appVersion?: string;
  /** Override migration catalog (intended for deterministic unit tests). */
  migrations?: readonly Migration[];
  /** Override max breaking schema epoch supported by caller (intended for tests). */
  supportedBreakingEpoch?: number;
  /** Allow migration to proceed if pre-migration backup fails (defaults to fail-closed). */
  allowBackupFailure?: boolean;
}

export function runMigrations(
  sqlite: Database.Database,
  options?: RunMigrationsOptions,
): { appliedCount: number; appliedIds: string[]; backupPath: string | null } {
  const migrations = options?.migrations ?? MIGRATIONS;
  const supportedBreakingEpoch = options?.supportedBreakingEpoch ?? CURRENT_BREAKING_EPOCH;

  // Guard against accidental duplicate migration IDs or legacy versions in code.
  const seenIds = new Set<string>();
  const seenLegacyVersions = new Set<number>();
  for (const m of migrations) {
    if (seenIds.has(m.id)) {
      throw new Error(`Duplicate migration id: ${m.id}`);
    }
    seenIds.add(m.id);
    if (m.legacyVersion !== undefined) {
      if (seenLegacyVersions.has(m.legacyVersion)) {
        throw new Error(`Duplicate legacy migration version: ${m.legacyVersion}`);
      }
      seenLegacyVersions.add(m.legacyVersion);
    }
  }

  ensureMigrationLedger(sqlite, migrations);

  const meta = readSchemaMeta(sqlite);
  const appliedRows = sqlite
    .prepare(
      "SELECT id, version, name, checksum, kind, breaking_epoch, app_version, applied_at FROM _vael_migrations",
    )
    .all() as AppliedMigrationRow[];

  const appliedById = new Map<string, AppliedMigrationRow>();
  const occupiedLegacyVersions = new Set<number>();
  let dbBreakingEpoch = Number.parseInt(meta.get("breaking_epoch") ?? "0", 10);
  if (!Number.isFinite(dbBreakingEpoch)) dbBreakingEpoch = 0;

  for (const row of appliedRows) {
    // Main may already have converted a preview ledger before it knew the bot IDs.
    appliedById.set(LEGACY_NAME_TO_CANONICAL_ID[row.id] ?? row.id, row);
    if (row.version !== null) {
      occupiedLegacyVersions.add(row.version);
    }
    if (row.breaking_epoch > dbBreakingEpoch) {
      dbBreakingEpoch = row.breaking_epoch;
    }
  }

  // Hard downgrade guard: refuse to open a database written at a higher breaking epoch.
  if (dbBreakingEpoch > supportedBreakingEpoch) {
    throw new DatabaseSchemaIncompatibleError({
      dbBreakingEpoch,
      supportedBreakingEpoch,
      lastAppVersion: meta.get("last_app_version") ?? null,
    });
  }

  const pending = migrations.filter((m) => !appliedById.has(m.id));
  if (pending.length === 0) {
    if (options?.appVersion && meta.get("last_app_version") !== options.appVersion) {
      upsertSchemaMeta(sqlite, "last_app_version", options.appVersion, Date.now());
    }
    return { appliedCount: 0, appliedIds: [], backupPath: null };
  }

  let backupPath: string | null = null;
  if (options?.dbPath && appliedRows.length > 0) {
    const skipBackup =
      options.allowBackupFailure === true || readBrandEnv("SKIP_MIGRATION_BACKUP") === "1";
    try {
      backupPath = createPreMigrationBackup(sqlite, options.dbPath, appliedRows.length);
    } catch (err) {
      if (!skipBackup) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(
          `Pre-migration backup failed for ${options.dbPath}; aborting migration to protect data: ${msg}`,
        );
      }
    }
  }

  const appliedIds: string[] = [];
  const insertMigration = sqlite.prepare(`
    INSERT INTO _vael_migrations
      (id, version, name, checksum, kind, breaking_epoch, app_version, applied_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  for (const migration of pending) {
    const migrationEpoch = migration.kind === "breaking" ? (migration.breakingEpoch ?? 0) : 0;
    if (migrationEpoch > supportedBreakingEpoch) {
      throw new DatabaseSchemaIncompatibleError({
        dbBreakingEpoch: migrationEpoch,
        supportedBreakingEpoch,
        lastAppVersion: options?.appVersion ?? null,
      });
    }

    const versionToStore =
      migration.legacyVersion !== undefined && !occupiedLegacyVersions.has(migration.legacyVersion)
        ? migration.legacyVersion
        : null;
    const checksum = computeMigrationChecksum(migration.sql);

    const runStep = () => {
      const applyTx = sqlite.transaction(() => {
        if (PREVIEW_IDEMPOTENT_MIGRATION_IDS.has(migration.id)) {
          applyAdditiveColumnsSafely(sqlite, migration.sql);
        } else {
          sqlite.exec(migration.sql);
        }
        migration.backfill?.(sqlite);

        if (migration.foreignKeysOff) {
          const violations = sqlite.pragma("foreign_key_check") as unknown[];
          if (violations.length > 0) {
            throw new Error(
              `Migration ${migration.id} introduced ${violations.length} foreign key violation(s); rolled back.`,
            );
          }
        }

        const now = Date.now();
        insertMigration.run(
          migration.id,
          versionToStore,
          migration.legacyName ?? migration.id,
          checksum,
          migration.kind,
          migrationEpoch,
          options?.appVersion ?? null,
          now,
        );
        if (migrationEpoch > dbBreakingEpoch) {
          dbBreakingEpoch = migrationEpoch;
          upsertSchemaMeta(sqlite, "breaking_epoch", String(dbBreakingEpoch), now);
        }
        upsertSchemaMeta(sqlite, "last_migration_id", migration.id, now);
        if (options?.appVersion) {
          upsertSchemaMeta(sqlite, "last_app_version", options.appVersion, now);
        }
      });

      applyTx();
    };

    if (migration.foreignKeysOff) {
      const fkWasOn = Number(sqlite.pragma("foreign_keys", { simple: true })) === 1;
      if (fkWasOn) {
        sqlite.pragma("foreign_keys = OFF");
      }
      try {
        runStep();
      } finally {
        if (fkWasOn) {
          sqlite.pragma("foreign_keys = ON");
        }
      }
    } else {
      runStep();
    }

    if (versionToStore !== null) {
      occupiedLegacyVersions.add(versionToStore);
    }
    appliedIds.push(migration.id);
  }

  // Safely backfill and deduplicate existing inline `runs.transcript_json` rows into
  // `run_transcripts` (canonical `blocks`-only storage) whenever the new table was just created.
  if (appliedIds.includes("202612280530_add_run_transcripts_table")) {
    const runCols = new Set(
      (sqlite.prepare("PRAGMA table_info(runs)").all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    if (runCols.has("transcript_json")) {
      const tsExpr =
        runCols.has("ended_at") && runCols.has("started_at")
          ? "COALESCE(ended_at, started_at, created_at)"
          : "created_at";
      const rowsToMigrate = sqlite
        .prepare(
          `SELECT id, transcript_json, ${tsExpr} AS updated_at
           FROM runs
           WHERE transcript_json IS NOT NULL`,
        )
        .all() as Array<{ id: string; transcript_json: string; updated_at: number }>;

      if (rowsToMigrate.length > 0) {
        const insertStmt = sqlite.prepare(
          "INSERT OR REPLACE INTO run_transcripts (run_id, transcript_json, updated_at) VALUES (?, ?, ?)",
        );
        const clearStmt = sqlite.prepare(
          "UPDATE runs SET transcript_json = NULL WHERE transcript_json IS NOT NULL",
        );
        sqlite.transaction(() => {
          for (const row of rowsToMigrate) {
            const parsed = parseStoredTranscript(row.transcript_json);
            const normalized = parsed ? serializeTranscriptForStorage(parsed) : row.transcript_json;
            insertStmt.run(row.id, normalized, row.updated_at);
          }
          clearStmt.run();
        })();
      }
    }
  }

  return { appliedCount: appliedIds.length, appliedIds, backupPath };
}
