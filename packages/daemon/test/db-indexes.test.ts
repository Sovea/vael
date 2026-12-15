import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openVaelDatabase } from "../src/db/index.js";

const EXPECTED_MIGRATION_19_INDEXES = [
  "runs_task_created_idx",
  "runs_status_idx",
  "runs_node_status_idx",
  "decisions_task_status_idx",
  "decisions_run_status_idx",
  "task_repos_task_status_idx",
  "task_repos_repo_status_idx",
  "process_groups_task_alive_idx",
  "process_groups_node_alive_idx",
  "outbox_commands_node_status_retry_idx",
  "tasks_status_updated_idx",
  "artifacts_task_created_idx",
  "port_slots_task_idx",
] as const;

describe("Migration 019: hot-path SQLite indexes", () => {
  let tmpRoot: string;
  let dbPath: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-db-indexes-"));
    dbPath = path.join(tmpRoot, "vael.db");
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("records migration 19 and creates every expected hot-path index", () => {
    const handle = openVaelDatabase(dbPath);
    try {
      const migrationRow = handle.sqlite
        .prepare("SELECT version, name FROM _vael_migrations WHERE version = 19")
        .get() as { version: number; name: string } | undefined;

      expect(migrationRow).toEqual({
        version: 19,
        name: "019_hot_path_indexes",
      });

      const indexNames = new Set(
        (
          handle.sqlite
            .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
            .all() as Array<{
            name: string;
          }>
        ).map((row) => row.name),
      );

      for (const expectedName of EXPECTED_MIGRATION_19_INDEXES) {
        expect(indexNames.has(expectedName), `expected index ${expectedName} to exist`).toBe(true);
      }
    } finally {
      handle.close();
    }
  });

  it("uses indexes instead of table scans on representative hot-path queries", () => {
    const handle = openVaelDatabase(dbPath);
    try {
      const explainDetails = (sql: string, params: unknown[]): string => {
        const rows = handle.sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{
          detail: string;
        }>;
        return rows.map((row) => row.detail).join("\n");
      };

      const runsByTaskPlan = explainDetails(
        "SELECT * FROM runs WHERE task_id = ? AND superseded_by_rewind_id IS NULL ORDER BY created_at ASC, id ASC",
        ["tsk_1"],
      );
      expect(runsByTaskPlan).toMatch(/USING (?:COVERING )?INDEX runs_task_created_idx/);
      expect(runsByTaskPlan).not.toContain("USE TEMP B-TREE FOR ORDER BY");
      expect(runsByTaskPlan).not.toMatch(/\bSCAN runs\b/);

      const liveRunsPlan = explainDetails(
        "SELECT * FROM runs WHERE status IN ('queued', 'starting', 'running')",
        [],
      );
      expect(liveRunsPlan).toMatch(/USING (?:COVERING )?INDEX runs_status_idx/);
      expect(liveRunsPlan).not.toMatch(/\bSCAN runs\b/);

      const nodeLiveRunsPlan = explainDetails(
        "SELECT * FROM runs WHERE node_id = ? AND status IN ('queued', 'starting', 'running')",
        ["node_1"],
      );
      expect(nodeLiveRunsPlan).toMatch(/USING (?:COVERING )?INDEX runs_node_status_idx/);
      expect(nodeLiveRunsPlan).not.toMatch(/\bSCAN runs\b/);

      const outboxNodePlan = explainDetails(
        "SELECT * FROM outbox_commands WHERE node_id = ? AND status IN ('pending', 'failed') AND next_retry_at <= ?",
        ["node_1", 1_700_000_000_000],
      );
      expect(outboxNodePlan).toMatch(
        /USING (?:COVERING )?INDEX outbox_commands_node_status_retry_idx/,
      );
      expect(outboxNodePlan).not.toMatch(/\bSCAN outbox_commands\b/);

      const pendingDecisionForRunPlan = explainDetails(
        "SELECT * FROM decisions WHERE run_id = ? AND status = 'pending'",
        ["run_1"],
      );
      expect(pendingDecisionForRunPlan).toMatch(
        /USING (?:COVERING )?INDEX decisions_run_status_idx/,
      );
      expect(pendingDecisionForRunPlan).not.toMatch(/\bSCAN decisions\b/);

      const tasksByStatusPlan = explainDetails(
        "SELECT * FROM tasks WHERE status = ? ORDER BY updated_at DESC",
        ["active"],
      );
      expect(tasksByStatusPlan).toMatch(/USING (?:COVERING )?INDEX tasks_status_updated_idx/);
      expect(tasksByStatusPlan).not.toContain("USE TEMP B-TREE FOR ORDER BY");
      expect(tasksByStatusPlan).not.toMatch(/\bSCAN tasks\b/);

      const portSlotsByTaskPlan = explainDetails("SELECT * FROM port_slots WHERE task_id = ?", [
        "tsk_1",
      ]);
      expect(portSlotsByTaskPlan).toMatch(/USING (?:COVERING )?INDEX port_slots_task_idx/);
      expect(portSlotsByTaskPlan).not.toMatch(/\bSCAN port_slots\b/);
    } finally {
      handle.close();
    }
  });

  it("is a no-op when reopening an already-migrated database", () => {
    const first = openVaelDatabase(dbPath);
    let firstAppliedAt: number;
    let firstMigrationCount: number;
    try {
      const row = first.sqlite
        .prepare("SELECT applied_at FROM _vael_migrations WHERE version = 19")
        .get() as { applied_at: number } | undefined;
      expect(row).toBeDefined();
      firstAppliedAt = row?.applied_at ?? -1;

      const countRow = first.sqlite
        .prepare("SELECT COUNT(*) as count FROM _vael_migrations")
        .get() as { count: number };
      firstMigrationCount = countRow.count;
    } finally {
      first.close();
    }

    const second = openVaelDatabase(dbPath);
    try {
      const row = second.sqlite
        .prepare("SELECT applied_at FROM _vael_migrations WHERE version = 19")
        .get() as { applied_at: number } | undefined;
      expect(row?.applied_at).toBe(firstAppliedAt);

      const countRow = second.sqlite
        .prepare("SELECT COUNT(*) as count FROM _vael_migrations")
        .get() as { count: number };
      expect(countRow.count).toBe(firstMigrationCount);
    } finally {
      second.close();
    }
  });
});
