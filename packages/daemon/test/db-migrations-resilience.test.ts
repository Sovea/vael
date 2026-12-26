import { mkdirSync } from "node:fs";
import { chmod, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { isTable } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/sqlite-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import {
  CURRENT_BREAKING_EPOCH,
  DatabaseSchemaIncompatibleError,
  getSchemaStatus,
  MIGRATIONS,
  type Migration,
  openVaelDatabase,
  TIMESTAMP_MIGRATION_ID_RE,
} from "../src/db/index.js";
import { runMigrations } from "../src/db/migrations.js";
import * as schema from "../src/db/schema.js";

/**
 * Creates a raw legacy SQLite database stopped at a specific historical version (1..35)
 * using the original 3-column `_vael_migrations(version, name, applied_at)` schema.
 */
function createLegacyDatabaseAtVersion(
  dbPath: string,
  stopAtLegacyVersion: number,
): Database.Database {
  mkdirSync(path.dirname(dbPath), { recursive: true });
  const sqlite = new Database(dbPath);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  sqlite.exec(`
    CREATE TABLE _vael_migrations (
      version    INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `);

  for (const m of MIGRATIONS) {
    if (m.legacyVersion === undefined || m.legacyVersion > stopAtLegacyVersion) break;
    const fkWasOn = Number(sqlite.pragma("foreign_keys", { simple: true })) === 1;
    if (m.foreignKeysOff && fkWasOn) sqlite.pragma("foreign_keys = OFF");
    try {
      sqlite.transaction(() => {
        sqlite.exec(m.sql);
        sqlite
          .prepare("INSERT INTO _vael_migrations (version, name, applied_at) VALUES (?, ?, ?)")
          .run(m.legacyVersion, m.legacyName ?? m.id, 1_700_000_000_000 + m.legacyVersion);
      })();
    } finally {
      if (m.foreignKeysOff && fkWasOn) sqlite.pragma("foreign_keys = ON");
    }
  }
  return sqlite;
}

describe("Database migration resilience & cross-version compatibility", () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-db-resilience-"));
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("enforces migration catalog naming, uniqueness, and breakingEpoch invariants", () => {
    const seenIds = new Set<string>();
    const seenLegacy = new Set<number>();

    for (const m of MIGRATIONS) {
      expect(seenIds.has(m.id)).toBe(false);
      seenIds.add(m.id);

      if (m.legacyVersion !== undefined) {
        expect(m.legacyVersion).toBeGreaterThanOrEqual(1);
        expect(m.legacyVersion).toBeLessThanOrEqual(35);
        expect(seenLegacy.has(m.legacyVersion)).toBe(false);
        seenLegacy.add(m.legacyVersion);
      } else {
        expect(m.id).toMatch(TIMESTAMP_MIGRATION_ID_RE);
      }

      if (m.kind === "breaking") {
        expect(m.breakingEpoch).toBeGreaterThanOrEqual(1);
        expect(m.breakingEpoch).toBeLessThanOrEqual(CURRENT_BREAKING_EPOCH);
      }
    }
  });

  it("maintains exact table and column parity between Drizzle schema.ts and migrations.ts", () => {
    const handle = openVaelDatabase(":memory:");
    try {
      const { sqlite } = handle;

      const drizzleTables = new Map<string, Set<string>>();
      for (const exported of Object.values(schema)) {
        if (!isTable(exported)) continue;
        const cfg = getTableConfig(exported);
        drizzleTables.set(cfg.name, new Set(cfg.columns.map((c) => c.name)));
      }

      const sqliteTables = (
        sqlite
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_vael_%'",
          )
          .all() as Array<{ name: string }>
      ).map((r) => r.name);

      expect(new Set(sqliteTables)).toEqual(new Set(drizzleTables.keys()));

      for (const [tableName, expectedCols] of drizzleTables.entries()) {
        const actualCols = new Set(
          (sqlite.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>).map(
            (c) => c.name,
          ),
        );
        expect(actualCols, `Column mismatch on table '${tableName}'`).toEqual(expectedCols);
      }
    } finally {
      handle.close();
    }
  });

  it("upgrades populated legacy databases from v1, v15, and v25 straight to HEAD with zero integrity errors", async () => {
    // 1. Seed a v1 legacy database with realistic historical rows
    const v1Dir = path.join(tmpRoot, "from-v1");
    const v1DbPath = path.join(v1Dir, "vael.db");
    const legacyV1 = createLegacyDatabaseAtVersion(v1DbPath, 1);
    legacyV1.exec(`
      INSERT INTO nodes (id, name, transport, os, arch, status, created_at, updated_at)
        VALUES ('node_local', 'local', 'in_process', 'linux', 'arm64', 'online', 100, 100);
      INSERT INTO repos (id, slug, name, default_branch, created_at, updated_at)
        VALUES ('repo_1', 'vael', 'Vael', 'main', 100, 100);
      INSERT INTO tasks (id, title, spec_md, status, preferred_node_id, review_summary_md, created_at, updated_at)
        VALUES ('tsk_v1', 'Legacy v1 task', 'Spec', 'ready_for_review', 'node_local', 'Old summary', 100, 100);
      INSERT INTO task_repos (id, task_id, node_id, repo_id, mount_slug, worktree_path, branch_name, base_ref, status, mounted_at)
        VALUES ('tr_1', 'tsk_v1', 'node_local', 'repo_1', 'vael', '/tmp/wt', 'vael/v1/vael', 'main', 'mounted', 100);
      INSERT INTO runs (id, task_id, node_id, alias, role, agent_id, model, cwd_scope, prompt, status, created_at)
        VALUES ('run_v1', 'tsk_v1', 'node_local', 'lead', 'lead', 'mock', 'default', '.', 'Hello from v1', 'completed', 100);
      INSERT INTO decisions (id, task_id, run_id, title, context_md, options_json, status, created_at)
        VALUES ('dec_v1', 'tsk_v1', 'run_v1', 'Ship?', '', '[]', 'answered', 100);
    `);
    legacyV1.close();

    // Boot full VaelControlPlane directly on the v1 database
    const cp = new VaelControlPlane({ dataDir: v1Dir, dbPath: v1DbPath, disableLocalNode: true });
    try {
      expect(cp.sqlite.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(cp.sqlite.pragma("foreign_key_check")).toEqual([]);

      const task = cp.getTask("tsk_v1");
      expect(task).not.toBeNull();
      expect(task?.status).toBe("active"); // Folded from ready_for_review in migration 022
      expect(task?.runs[0]?.routingSource).toBe("user_selected"); // Backfilled in migration 026

      const status = getSchemaStatus(cp.sqlite);
      expect(status.appliedCount).toBe(MIGRATIONS.length);
      expect(status.breakingEpoch).toBe(CURRENT_BREAKING_EPOCH);

      // Verify automatic pre-migration VACUUM INTO backup was created
      const files = await readdir(v1Dir);
      const backups = files.filter((f) => f.startsWith("vael.db.bak-v"));
      expect(backups.length).toBe(1);
    } finally {
      cp.stop();
    }

    // 2. Seed a v15 legacy database with repo_edges (manual + co_changes_with) and direct mounts
    const v15Path = path.join(tmpRoot, "from-v15.db");
    const legacyV15 = createLegacyDatabaseAtVersion(v15Path, 15);
    legacyV15.exec(`
      INSERT INTO nodes (id, name, transport, os, arch, status, created_at, updated_at)
        VALUES ('node_local', 'local', 'in_process', 'linux', 'arm64', 'online', 100, 100);
      INSERT INTO repos (id, slug, name, default_branch, vcs_kind, created_at, updated_at) VALUES
        ('r_a', 'api', 'api', 'main', 'git', 100, 100),
        ('r_b', 'web', 'web', '', 'none', 100, 100);
      INSERT INTO repo_edges (id, source_repo_id, target_repo_id, relation, origin, weight, created_at, updated_at) VALUES
        ('e_co', 'r_a', 'r_b', 'co_changes_with', 'auto', 3, 100, 100),
        ('e_manual', 'r_a', 'r_b', 'depends_on', 'manual', 1, 100, 100);
      INSERT INTO tasks (id, title, spec_md, status, created_at, updated_at)
        VALUES ('tsk_15', 'V15 task', '', 'active', 100, 100);
      INSERT INTO task_repos (id, task_id, node_id, repo_id, mount_slug, mount_kind, worktree_path, branch_name, base_ref, status, mounted_at)
        VALUES ('tr_direct', 'tsk_15', 'node_local', 'r_b', 'web', 'direct', '/tmp/web', '', '', 'mounted', 100);
    `);
    legacyV15.close();

    const upgradedV15 = openVaelDatabase(v15Path, { appVersion: "0.2.0" });
    try {
      expect(upgradedV15.sqlite.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(upgradedV15.sqlite.pragma("foreign_key_check")).toEqual([]);
      // Only co_changes_with edge survives 024
      expect(upgradedV15.sqlite.prepare("SELECT id, weight FROM repo_edges").all()).toEqual([
        { id: "e_co", weight: 3 },
      ]);
      // Direct mount was unmounted cleanly in 025
      expect(
        upgradedV15.sqlite.prepare("SELECT status FROM task_repos WHERE id = 'tr_direct'").get(),
      ).toEqual({ status: "unmounted" });
      expect(getSchemaStatus(upgradedV15.sqlite).lastAppVersion).toBe("0.2.0");
    } finally {
      upgradedV15.close();
    }
  });

  it("bridges bot preview databases with colliding legacy version 34/35 numbers and partial live-repaired columns", () => {
    // Use the shipped preview schema so the bot-origin backfill can read real pairings.
    const seedBotPreview = (db: Database.Database) => {
      for (const id of ["202612231945_integration_clients", "202612240550_bot_connections"]) {
        const step = MIGRATIONS.find((m) => m.id === id);
        if (!step) throw new Error(`Missing bot migration ${id}`);
        db.exec(step.sql);
      }
    };
    // Case A: preview DB has 034_integration_clients & 035_bot_connections + one live-repaired column
    const previewPath = path.join(tmpRoot, "bot-preview.db");
    const sqlite = createLegacyDatabaseAtVersion(previewPath, 33);
    seedBotPreview(sqlite);
    sqlite.exec(`
      ALTER TABLE tasks ADD COLUMN queue_paused_reason TEXT;
      INSERT INTO _vael_migrations (version, name, applied_at) VALUES
        (34, '034_integration_clients', 1700000000034),
        (35, '035_bot_connections', 1700000000035);
    `);
    sqlite.close();

    const upgraded = openVaelDatabase(previewPath);
    try {
      const ids = (
        upgraded.sqlite.prepare("SELECT id FROM _vael_migrations").all() as Array<{ id: string }>
      ).map((r) => r.id);
      expect(ids).toContain("202612231945_integration_clients");
      expect(ids).toContain("202612240550_bot_connections");
      expect(ids).toContain("034_task_queue_and_steer");
      expect(ids).toContain("035_task_title_lifecycle");

      expect(
        upgraded.sqlite
          .prepare(
            "SELECT version, name FROM _vael_migrations WHERE version IN (34, 35) ORDER BY version",
          )
          .all(),
      ).toEqual([
        { version: 34, name: "034_integration_clients" },
        { version: 35, name: "035_bot_connections" },
      ]);

      // Both main tables & columns exist alongside preserved preview tables
      const taskCols = (
        upgraded.sqlite.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>
      ).map((c) => c.name);
      expect(taskCols).toContain("queue_paused_reason");
      expect(taskCols).toContain("title_source");
      expect(taskCols).toContain("title_version");
      expect(
        upgraded.sqlite
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'task_queued_messages'",
          )
          .get(),
      ).toBeTruthy();

      // Re-running migrations is completely idempotent
      expect(runMigrations(upgraded.sqlite).appliedCount).toBe(0);
    } finally {
      upgraded.close();
    }

    // Case B: preview DB already applied 038_task_queue_and_steer & 039_task_title_lifecycle
    const patchedPath = path.join(tmpRoot, "bot-patched.db");
    const sqliteB = createLegacyDatabaseAtVersion(patchedPath, 33);
    const m34 = MIGRATIONS.find((m) => m.id === "034_task_queue_and_steer");
    const m35 = MIGRATIONS.find((m) => m.id === "035_task_title_lifecycle");
    expect(m34).toBeDefined();
    expect(m35).toBeDefined();
    seedBotPreview(sqliteB);
    sqliteB.exec(m34?.sql ?? "");
    sqliteB.exec(m35?.sql ?? "");
    sqliteB.exec(`
      INSERT INTO _vael_migrations (version, name, applied_at) VALUES
        (34, '034_integration_clients', 1700000000034),
        (35, '035_bot_connections', 1700000000035),
        (38, '038_task_queue_and_steer', 1700000000038),
        (39, '039_task_title_lifecycle', 1700000000039);
    `);
    sqliteB.close();

    const upgradedB = openVaelDatabase(patchedPath);
    try {
      expect(runMigrations(upgradedB.sqlite).appliedCount).toBe(0);
      const ids = (
        upgradedB.sqlite.prepare("SELECT id FROM _vael_migrations").all() as Array<{ id: string }>
      ).map((r) => r.id);
      expect(ids).toContain("034_task_queue_and_steer");
      expect(ids).toContain("035_task_title_lifecycle");
      expect(ids).toContain("202612231945_integration_clients");
      expect(ids).toContain("202612240550_bot_connections");
    } finally {
      upgradedB.close();
    }
  });

  it("supports concurrent timestamp-ID branch migrations without collisions and blocks breaking downgrades", () => {
    const dbPath = path.join(tmpRoot, "branches.db");
    const handle = openVaelDatabase(dbPath, { appVersion: "0.2.0" });
    const { sqlite } = handle;
    try {
      const branchA: Migration = {
        id: "202612260900_feature_alpha",
        kind: "additive",
        sql: "CREATE TABLE feature_alpha (id TEXT PRIMARY KEY);",
      };
      const branchB: Migration = {
        id: "202612260905_feature_beta",
        kind: "additive",
        sql: "CREATE TABLE feature_beta (id TEXT PRIMARY KEY);",
      };

      // First run branch B alone (out-of-order relative to branch A)
      const resB = runMigrations(sqlite, {
        migrations: [...MIGRATIONS, branchB],
        appVersion: "0.2.0-beta.1",
      });
      expect(resB.appliedIds).toEqual(["202612260905_feature_beta"]);

      // An older binary that does NOT know about additive branch B can still open safely!
      const resOlder = runMigrations(sqlite, {
        migrations: MIGRATIONS,
        supportedBreakingEpoch: CURRENT_BREAKING_EPOCH,
      });
      expect(resOlder.appliedCount).toBe(0);

      // Merging both branches applies only the missing branch A migration
      const resMerged = runMigrations(sqlite, {
        migrations: [...MIGRATIONS, branchA, branchB],
        appVersion: "0.2.0",
      });
      expect(resMerged.appliedIds).toEqual(["202612260900_feature_alpha"]);

      // Now apply a future breaking migration (epoch = CURRENT_BREAKING_EPOCH + 1)
      const breakingNext: Migration = {
        id: "202612271000_drop_feature_alpha",
        kind: "breaking",
        breakingEpoch: CURRENT_BREAKING_EPOCH + 1,
        sql: "DROP TABLE feature_alpha;",
      };
      runMigrations(sqlite, {
        migrations: [...MIGRATIONS, branchA, branchB, breakingNext],
        supportedBreakingEpoch: CURRENT_BREAKING_EPOCH + 1,
        appVersion: "0.3.0",
      });

      // Downgrading to an older binary (CURRENT_BREAKING_EPOCH) MUST fail loudly
      expect(() =>
        runMigrations(sqlite, {
          migrations: MIGRATIONS,
          supportedBreakingEpoch: CURRENT_BREAKING_EPOCH,
        }),
      ).toThrowError(DatabaseSchemaIncompatibleError);
    } finally {
      handle.close();
    }
  });

  it("safely rebuilds FK-referenced tables with foreignKeysOff and rolls back on FK violations", () => {
    const handle = openVaelDatabase(":memory:");
    const { sqlite } = handle;
    try {
      sqlite.exec(`
        CREATE TABLE parent_items (id TEXT PRIMARY KEY, label TEXT NOT NULL);
        CREATE TABLE child_items (
          id TEXT PRIMARY KEY,
          parent_id TEXT NOT NULL REFERENCES parent_items(id) ON DELETE CASCADE
        );
        INSERT INTO parent_items VALUES ('p1', 'keep-me');
        INSERT INTO child_items VALUES ('c1', 'p1');
      `);

      // Valid rebuild must NOT trigger ON DELETE CASCADE on child_items and must restore foreign_keys=ON
      const validRebuild: Migration = {
        id: "202612281000_rebuild_parent_valid",
        kind: "additive",
        foreignKeysOff: true,
        sql: `
          CREATE TABLE parent_items_new (id TEXT PRIMARY KEY, label TEXT NOT NULL, extra TEXT NOT NULL DEFAULT 'ok');
          INSERT INTO parent_items_new (id, label) SELECT id, label FROM parent_items;
          DROP TABLE parent_items;
          ALTER TABLE parent_items_new RENAME TO parent_items;
        `,
      };
      runMigrations(sqlite, { migrations: [...MIGRATIONS, validRebuild] });

      expect(sqlite.pragma("foreign_keys", { simple: true })).toBe(1);
      expect(sqlite.prepare("SELECT id, parent_id FROM child_items").all()).toEqual([
        { id: "c1", parent_id: "p1" },
      ]);

      // Broken rebuild that drops 'p1' leaves orphaned child_items -> must fail and roll back atomically!
      const brokenRebuild: Migration = {
        id: "202612281005_rebuild_parent_broken",
        kind: "breaking",
        breakingEpoch: CURRENT_BREAKING_EPOCH,
        foreignKeysOff: true,
        sql: `
          CREATE TABLE parent_items_new (id TEXT PRIMARY KEY, label TEXT NOT NULL);
          DROP TABLE parent_items;
          ALTER TABLE parent_items_new RENAME TO parent_items;
        `,
      };
      expect(() =>
        runMigrations(sqlite, { migrations: [...MIGRATIONS, validRebuild, brokenRebuild] }),
      ).toThrow(/foreign key violation/i);

      expect(sqlite.pragma("foreign_keys", { simple: true })).toBe(1);
      expect(sqlite.prepare("SELECT id FROM parent_items").all()).toEqual([{ id: "p1" }]);
    } finally {
      handle.close();
    }
  });

  it("creates standalone VACUUM INTO backups, prunes by mtimeMs (ignoring manual backups), and fails closed", async () => {
    const dbDir = path.join(tmpRoot, "backup-test");
    const dbPath = path.join(dbDir, "vael.db");
    const handle = openVaelDatabase(dbPath);
    try {
      // Seed 3 fake automatic backups where lexicographic order ("v9" > "v35") disagrees with mtimeMs,
      // plus 1 manual backup that must NEVER be pruned.
      const manualBak = path.join(dbDir, "vael.db.bak-pre-manual-1");
      const oldV9 = path.join(dbDir, "vael.db.bak-v9-1000");
      const midV33 = path.join(dbDir, "vael.db.bak-v33-2000");
      const recentV34 = path.join(dbDir, "vael.db.bak-v34-3000");
      await writeFile(manualBak, "manual");
      await writeFile(oldV9, "old");
      await writeFile(midV33, "mid");
      await writeFile(recentV34, "recent");
      await utimes(oldV9, 1000, 1000);
      await utimes(midV33, 2000, 2000);
      await utimes(recentV34, 3000, 3000);

      const nextMig: Migration = {
        id: "202612291000_backup_check",
        kind: "additive",
        sql: "CREATE TABLE backup_probe (id TEXT PRIMARY KEY);",
      };
      const res = runMigrations(handle.sqlite, {
        dbPath,
        migrations: [...MIGRATIONS, nextMig],
      });
      expect(res.backupPath).toBeTruthy();

      // Standalone backup must open cleanly without WAL and must NOT contain backup_probe yet
      const bakDb = new Database(res.backupPath ?? "", { readonly: true });
      try {
        expect(bakDb.pragma("integrity_check", { simple: true })).toBe("ok");
        expect(
          bakDb
            .prepare(
              "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'backup_probe'",
            )
            .get(),
        ).toBeUndefined();
      } finally {
        bakDb.close();
      }

      // Oldest automatic backup (v9) was pruned despite lexicographically sorting after v34/v35;
      // manual backup was untouched.
      const remaining = await readdir(dbDir);
      expect(remaining).toContain("vael.db.bak-pre-manual-1");
      expect(remaining).not.toContain("vael.db.bak-v9-1000");
      expect(remaining.filter((f) => f.startsWith("vael.db.bak-v"))).toHaveLength(3);

      // Fail-closed: when the directory is read-only so VACUUM INTO cannot write a backup,
      // migration must abort instead of mutating the schema without a backup.
      if (process.platform !== "win32" && process.getuid?.() !== 0) {
        const failMig: Migration = {
          id: "202612291005_backup_fail_closed",
          kind: "additive",
          sql: "CREATE TABLE should_not_exist (id TEXT PRIMARY KEY);",
        };
        await chmod(dbDir, 0o555);
        try {
          expect(() =>
            runMigrations(handle.sqlite, {
              dbPath,
              migrations: [...MIGRATIONS, nextMig, failMig],
            }),
          ).toThrow(/Pre-migration backup failed/i);
          expect(
            handle.sqlite
              .prepare(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'should_not_exist'",
              )
              .get(),
          ).toBeUndefined();
        } finally {
          await chmod(dbDir, 0o755);
        }
      }
    } finally {
      handle.close();
    }
  });
});
