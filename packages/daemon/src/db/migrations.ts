import { copyFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import type Database from "better-sqlite3";
import { backfillBotOrigins } from "../bot-origin.js";

interface Migration {
  backfill?: (sqlite: Database.Database) => void;
  version: number;
  name: string;
  sql: string;
}

const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "001_initial_schema",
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
    version: 2,
    name: "002_provider_settings",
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
    version: 3,
    name: "003_provider_options_and_chat",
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
    version: 4,
    name: "004_permission_and_mount_context",
    sql: `
ALTER TABLE node_agent_configs ADD COLUMN permission_mode TEXT NOT NULL DEFAULT 'auto_edits';
ALTER TABLE runs ADD COLUMN permission_mode TEXT NOT NULL DEFAULT 'auto_edits';
ALTER TABLE task_repos ADD COLUMN discovered_instructions_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE task_repos ADD COLUMN discovered_skills_json TEXT NOT NULL DEFAULT '[]';
`,
  },
  {
    version: 5,
    name: "005_agent_auth_methods",
    sql: `
ALTER TABLE node_agent_configs ADD COLUMN auth_methods_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE node_agent_configs ADD COLUMN supports_logout INTEGER NOT NULL DEFAULT 0;
`,
  },
  {
    version: 6,
    name: "006_agent_profiles_and_orchestration",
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
    version: 7,
    name: "007_mvp_run_transcript",
    sql: `
ALTER TABLE runs ADD COLUMN transcript_json TEXT;
`,
  },
  {
    version: 8,
    name: "008_repo_edges_and_stacks",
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
    version: 9,
    name: "009_agent_slash_commands",
    sql: `
ALTER TABLE node_agent_configs ADD COLUMN commands_json TEXT NOT NULL DEFAULT '[]';
`,
  },
  {
    version: 10,
    name: "010_run_trigger_kind",
    sql: `
ALTER TABLE runs ADD COLUMN trigger_kind TEXT NOT NULL DEFAULT 'user';
`,
  },
  {
    version: 11,
    name: "011_repo_vcs_and_mount_kind",
    sql: `
ALTER TABLE repos ADD COLUMN vcs_kind TEXT NOT NULL DEFAULT 'git';
ALTER TABLE task_repos ADD COLUMN mount_kind TEXT NOT NULL DEFAULT 'worktree';
`,
  },
  {
    version: 12,
    name: "012_run_retry_chain",
    sql: `
ALTER TABLE runs ADD COLUMN retried_from_run_id TEXT REFERENCES runs(id) ON DELETE SET NULL;
`,
  },
  {
    version: 13,
    name: "013_resilient_runs",
    sql: `
ALTER TABLE runs ADD COLUMN run_token_hash TEXT;
ALTER TABLE runs ADD COLUMN last_node_event_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE runs ADD COLUMN interrupted_reason TEXT;
CREATE INDEX IF NOT EXISTS idx_runs_token_hash ON runs(run_token_hash) WHERE run_token_hash IS NOT NULL;
`,
  },
  {
    version: 14,
    name: "014_events_run_seq_idx",
    sql: `
CREATE INDEX IF NOT EXISTS events_run_seq_idx ON events(run_id, seq) WHERE run_id IS NOT NULL;
`,
  },
  {
    version: 15,
    name: "015_turn_checkpoints_and_rewind",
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
    version: 16,
    name: "016_run_readonly",
    sql: `
ALTER TABLE runs ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0;
`,
  },
  {
    version: 17,
    name: "017_push_subscriptions",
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
    version: 18,
    name: "018_attachments",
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
    version: 19,
    name: "019_hot_path_indexes",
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
    version: 20,
    name: "020_run_journal",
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
    version: 21,
    name: "021_prune_settled_run_deltas",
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
    version: 22,
    name: "022_remove_review_and_idle_statuses",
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
    version: 23,
    name: "023_drop_repo_stacks",
    // Repo Stacks (hand-curated repo groups) were removed: repos that change together are already
    // learned automatically as `co_changes_with` edges.
    sql: `
DROP TABLE IF EXISTS repo_stacks;
`,
  },
  {
    version: 24,
    name: "024_co_change_only_repo_edges",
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
    version: 25,
    name: "025_remove_direct_mounts",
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
    version: 26,
    name: "026_run_routing_source",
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
    version: 27,
    name: "027_reviews",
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
    version: 28,
    name: "028_pending_continuations",
    // Only new work is eligible for recovery. Old answers and reviews are historical.
    sql: `
ALTER TABLE decisions ADD COLUMN resume_pending INTEGER NOT NULL DEFAULT 0;
ALTER TABLE task_repos ADD COLUMN pending_review_run_id TEXT;
CREATE INDEX idx_decisions_resume_pending ON decisions(run_id) WHERE resume_pending = 1;
`,
  },
  {
    version: 29,
    name: "029_counsel",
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
    version: 30,
    name: "030_node_pairing_and_links",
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
    version: 31,
    name: "031_node_version_and_capabilities",
    sql: `
ALTER TABLE nodes ADD COLUMN app_version TEXT;
ALTER TABLE nodes ADD COLUMN protocol_version INTEGER;
ALTER TABLE nodes ADD COLUMN capabilities_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE nodes ADD COLUMN update_strategy TEXT NOT NULL DEFAULT 'manual';
`,
  },
  {
    version: 32,
    name: "032_node_proxy_config",
    sql: `
ALTER TABLE nodes ADD COLUMN proxy_config_json TEXT NOT NULL DEFAULT '{}';
ALTER TABLE nodes ADD COLUMN detected_system_proxy TEXT;
`,
  },
  {
    version: 33,
    name: "033_task_repo_mount_mode",
    sql: `
ALTER TABLE task_repos ADD COLUMN mount_mode TEXT NOT NULL DEFAULT 'worktree';
`,
  },
  {
    version: 34,
    name: "034_integration_clients",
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
    version: 35,
    name: "035_bot_connections",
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
    version: 36,
    name: "036_task_bot_origin",
    sql: "ALTER TABLE tasks ADD COLUMN bot_origin_json TEXT;",
    backfill: backfillBotOrigins,
  },
  {
    version: 37,
    name: "037_task_bot_instructions",
    // Existing topics keep their original (empty) instructions, even after pairing.
    sql: "ALTER TABLE tasks ADD COLUMN bot_instructions TEXT NOT NULL DEFAULT '';",
  },
  {
    version: 38,
    name: "038_task_queue_and_steer",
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
    version: 39,
    name: "task_title_lifecycle",
    sql: `
ALTER TABLE tasks ADD COLUMN title_source TEXT NOT NULL DEFAULT 'heuristic';
ALTER TABLE tasks ADD COLUMN title_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN title_context_hash TEXT;
`,
  },
];

const MAX_MIGRATION_BACKUPS = 3;

export function createPreMigrationBackup(
  sqlite: Database.Database,
  dbPath: string,
  fromVersion: number,
): string | null {
  if (dbPath === ":memory:" || !existsSync(dbPath)) return null;
  const resolved = path.resolve(dbPath);
  const dir = path.dirname(resolved);
  const base = path.basename(resolved);
  const backupPath = path.join(dir, `${base}.bak-v${fromVersion}-${Date.now()}`);
  try {
    sqlite.pragma("wal_checkpoint(TRUNCATE)");
    copyFileSync(resolved, backupPath);

    // Prune older migration backups, keeping the newest MAX_MIGRATION_BACKUPS
    const prefix = `${base}.bak-v`;
    const backups = readdirSync(dir)
      .filter((name) => name.startsWith(prefix))
      .sort()
      .reverse();
    for (const stale of backups.slice(MAX_MIGRATION_BACKUPS)) {
      rmSync(path.join(dir, stale), { force: true });
    }
    return backupPath;
  } catch {
    return null;
  }
}

export function runMigrations(
  sqlite: Database.Database,
  options?: { dbPath?: string },
): { appliedCount: number; backupPath: string | null } {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS _vael_migrations (
      version    INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `);

  const history = sqlite
    .prepare<[], { version: number; name: string }>("SELECT version, name FROM _vael_migrations")
    .all();
  const applied = new Map(history.map(({ version, name }) => [version, name]));
  // Main and the bot preview shipped different migrations at 034 and 035.
  // Keep the recorded steps and use 038/039 for the missing features in each
  // history. Run integrations before connections, then backfill bot origins.
  const queueAt34 = applied.get(34) === "034_task_queue_and_steer";
  const titlesAt35 = applied.get(35) === "task_title_lifecycle";
  const pending = MIGRATIONS.flatMap((migration) => {
    if (queueAt34 && migration.version === 38) return [];
    if (titlesAt35 && migration.version === 39) return [];
    let step = migration;
    if (queueAt34 && migration.version === 34) {
      step = { ...migration, version: 38, name: "038_integration_clients" };
    }
    if (titlesAt35 && migration.version === 35) {
      step = { ...migration, version: 39, name: "039_bot_connections" };
    }
    return applied.has(step.version) ? [] : [step];
  });
  if (pending.length === 0) {
    return { appliedCount: 0, backupPath: null };
  }

  let backupPath: string | null = null;
  if (options?.dbPath && applied.size > 0) {
    const currentVersion = Math.max(...applied.keys());
    backupPath = createPreMigrationBackup(sqlite, options.dbPath, currentVersion);
  }

  for (const migration of pending) {
    const applyTx = sqlite.transaction(() => {
      sqlite.exec(migration.sql);
      migration.backfill?.(sqlite);
      sqlite
        .prepare("INSERT INTO _vael_migrations (version, name, applied_at) VALUES (?, ?, ?)")
        .run(migration.version, migration.name, Date.now());
    });
    applyTx();
  }

  return { appliedCount: pending.length, backupPath };
}
