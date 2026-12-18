import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openVaelDatabase } from "../src/db/index.js";
import { runMigrations } from "../src/db/migrations.js";

describe("Migration 023: drop repo stacks", () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-db-023-"));
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("drops the repo_stacks table from databases that still have it", () => {
    const handle = openVaelDatabase(path.join(tmpRoot, "vael.db"));
    try {
      const { sqlite } = handle;
      const hasStacksTable = () =>
        sqlite
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'repo_stacks'")
          .get() !== undefined;
      expect(hasStacksTable()).toBe(false);

      // Rewind to the pre-023 shape with a saved stack
      sqlite.exec(`
        CREATE TABLE repo_stacks (
          id TEXT PRIMARY KEY,
          slug TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          repo_ids_json TEXT NOT NULL DEFAULT '[]',
          source_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO repo_stacks (id, slug, name, created_at, updated_at)
          VALUES ('stk_1', 'fullstack', 'Fullstack', 1, 1);
      `);
      sqlite.prepare("DELETE FROM _vael_migrations WHERE version = 23").run();
      expect(hasStacksTable()).toBe(true);

      runMigrations(sqlite);

      expect(hasStacksTable()).toBe(false);
    } finally {
      handle.close();
    }
  });
});
