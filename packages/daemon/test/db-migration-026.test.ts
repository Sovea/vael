import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openVaelDatabase } from "../src/db/index.js";
import { runMigrations } from "../src/db/migrations.js";

describe("Migration 026: run routing source", () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-db-026-"));
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("adds the routing columns and backfills existing runs from their history", () => {
    const handle = openVaelDatabase(path.join(tmpRoot, "vael.db"));
    try {
      const { sqlite } = handle;
      // Rewind to the pre-026 shape with one run of every admission kind
      sqlite.exec(`
        DROP INDEX idx_runs_created_at;
        ALTER TABLE runs DROP COLUMN routing_source;
        ALTER TABLE runs DROP COLUMN routing_reason;
        INSERT INTO nodes (id, name, transport, os, arch, status, created_at, updated_at)
          VALUES ('node_local', 'local', 'in_process', 'linux', 'x64', 'online', 1, 1);
        INSERT INTO tasks (id, title, spec_md, status, created_at, updated_at)
          VALUES ('tsk_1', 'Task', '', 'active', 1, 1);
        INSERT INTO runs (id, task_id, node_id, parent_run_id, retried_from_run_id, profile_id, alias, role, trigger_kind, agent_id, model, cwd_scope, prompt, status, created_at) VALUES
          ('run_lead', 'tsk_1', 'node_local', NULL, NULL, NULL, 'lead', 'lead', 'user', 'codex-acp', 'gpt-6', '.', 'p', 'completed', 1),
          ('run_preset_turn', 'tsk_1', 'node_local', NULL, NULL, 'deep', 'deep', 'lead', 'user', 'codex-acp', 'gpt-6', '.', 'p', 'completed', 2),
          ('run_inherit', 'tsk_1', 'node_local', 'run_lead', NULL, NULL, 'worker', 'worker', 'delegation', 'codex-acp', 'gpt-6', '.', 'p', 'completed', 3),
          ('run_explicit', 'tsk_1', 'node_local', 'run_lead', NULL, NULL, 'worker', 'worker', 'delegation', 'claude-acp', 'opus', '.', 'p', 'completed', 4),
          ('run_lead_preset', 'tsk_1', 'node_local', 'run_lead', NULL, 'review', 'review', 'reviewer', 'delegation', 'claude-acp', 'opus', '.', 'p', 'completed', 5),
          ('run_wakeup', 'tsk_1', 'node_local', NULL, NULL, NULL, 'lead', 'lead', 'child_wakeup', 'codex-acp', 'gpt-6', '.', 'p', 'completed', 6),
          ('run_retry', 'tsk_1', 'node_local', NULL, 'run_lead', NULL, 'lead', 'lead', 'user', 'codex-acp', 'gpt-6', '.', 'p', 'completed', 7);
      `);
      sqlite.prepare("DELETE FROM _vael_migrations WHERE version = 26").run();

      runMigrations(sqlite);

      const rows = sqlite
        .prepare("SELECT id, routing_source, routing_reason FROM runs ORDER BY created_at")
        .all() as Array<{ id: string; routing_source: string; routing_reason: string | null }>;
      expect(rows.map((r) => [r.id, r.routing_source])).toEqual([
        ["run_lead", "user_selected"],
        ["run_preset_turn", "user_preset"],
        ["run_inherit", "inherited"],
        ["run_explicit", "lead_explicit"],
        ["run_lead_preset", "lead_preset"],
        ["run_wakeup", "resume"],
        ["run_retry", "resume"],
      ]);
      expect(new Set(rows.map((r) => r.routing_reason))).toEqual(
        new Set(["Backfilled from run history"]),
      );
      const indexes = sqlite.prepare("PRAGMA index_list(runs)").all() as Array<{ name: string }>;
      expect(indexes.map((i) => i.name)).toContain("idx_runs_created_at");
    } finally {
      handle.close();
    }
  });
});
