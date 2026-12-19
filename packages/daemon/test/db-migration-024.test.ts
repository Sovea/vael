import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openVaelDatabase } from "../src/db/index.js";
import { runMigrations } from "../src/db/migrations.js";

describe("Migration 024: keep only co-change repo edges", () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-db-024-"));
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("drops hand-recorded relations and the relation/origin/note columns", () => {
    const handle = openVaelDatabase(path.join(tmpRoot, "vael.db"));
    try {
      const { sqlite } = handle;
      const edgeColumns = () =>
        (sqlite.prepare("PRAGMA table_info(repo_edges)").all() as Array<{ name: string }>).map(
          (c) => c.name,
        );

      sqlite.exec(`
        INSERT INTO repos (id, slug, name, created_at, updated_at) VALUES
          ('repo_a', 'api', 'api', 1, 1),
          ('repo_b', 'sdk', 'sdk', 1, 1),
          ('repo_c', 'web', 'web', 1, 1);
      `);

      // Rewind to the pre-024 shape with one learned edge and two hand-recorded ones
      sqlite.exec(`
        DROP TABLE repo_edges;
        CREATE TABLE repo_edges (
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
        INSERT INTO repo_edges (id, source_repo_id, target_repo_id, relation, origin, weight, note, created_at, updated_at) VALUES
          ('redge_co', 'repo_a', 'repo_b', 'co_changes_with', 'co_change', 3, '', 1, 2),
          ('redge_manual', 'repo_b', 'repo_a', 'consumes_api', 'manual', 1, 'REST v2', 1, 1),
          ('redge_agent', 'repo_c', 'repo_b', 'depends_on', 'agent', 1, 'imports sdk', 1, 1);
      `);
      sqlite.prepare("DELETE FROM _vael_migrations WHERE version = 24").run();
      expect(edgeColumns()).toContain("relation");

      runMigrations(sqlite);

      expect(edgeColumns()).toEqual([
        "id",
        "source_repo_id",
        "target_repo_id",
        "weight",
        "last_seen_task_id",
        "created_at",
        "updated_at",
      ]);
      expect(sqlite.prepare("SELECT id, source_repo_id, weight FROM repo_edges").all()).toEqual([
        { id: "redge_co", source_repo_id: "repo_a", weight: 3 },
      ]);
      expect(() =>
        sqlite
          .prepare(
            "INSERT INTO repo_edges (id, source_repo_id, target_repo_id, created_at, updated_at) VALUES ('dup', 'repo_a', 'repo_b', 1, 1)",
          )
          .run(),
      ).toThrow(/UNIQUE/);
    } finally {
      handle.close();
    }
  });
});
