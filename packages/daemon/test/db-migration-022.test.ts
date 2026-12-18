import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openVaelDatabase } from "../src/db/index.js";
import { runMigrations } from "../src/db/migrations.js";

describe("Migration 022: remove the ready_for_review and idle task statuses", () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-db-022-"));
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("folds ready_for_review and idle tasks into active and drops the review summary column", () => {
    const handle = openVaelDatabase(path.join(tmpRoot, "vael.db"));
    try {
      const { sqlite } = handle;
      const taskColumns = () =>
        (sqlite.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>).map(
          (c) => c.name,
        );

      // Rewind to the pre-022 shape: the column exists and a task is parked for review
      sqlite.exec("ALTER TABLE tasks ADD COLUMN review_summary_md TEXT");
      sqlite.prepare("DELETE FROM _vael_migrations WHERE version = 22").run();
      const insertTask = sqlite.prepare(
        `INSERT INTO tasks (id, title, spec_md, status, review_summary_md, created_at, updated_at)
         VALUES (?, ?, '', ?, ?, 1, 1)`,
      );
      insertTask.run("tsk_review", "Parked for review", "ready_for_review", "## Brief");
      insertTask.run("tsk_idle", "Never written by vaeld", "idle", null);
      insertTask.run("tsk_decision", "Waiting on a human", "needs_decision", null);
      expect(taskColumns()).toContain("review_summary_md");

      runMigrations(sqlite);

      const statuses = Object.fromEntries(
        (
          sqlite.prepare("SELECT id, status FROM tasks").all() as Array<{
            id: string;
            status: string;
          }>
        ).map((r) => [r.id, r.status]),
      );
      expect(statuses).toEqual({
        tsk_review: "active",
        tsk_idle: "active",
        tsk_decision: "needs_decision",
      });
      expect(taskColumns()).not.toContain("review_summary_md");
    } finally {
      handle.close();
    }
  });
});
