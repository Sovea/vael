import { mkdirSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { type BetterSQLite3Database, drizzle } from "drizzle-orm/better-sqlite3";
import { runMigrations } from "./migrations.js";
import * as schema from "./schema.js";

export type VaelDrizzleDb = BetterSQLite3Database<typeof schema>;

export interface VaelDatabaseHandle {
  sqlite: Database.Database;
  db: VaelDrizzleDb;
  close(): void;
}

export function openVaelDatabase(dbPath: string): VaelDatabaseHandle {
  if (dbPath !== ":memory:") {
    mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }

  const sqlite = new Database(dbPath);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  sqlite.pragma("busy_timeout = 5000");

  // An older Hub can have no settings row even after deliberate configuration.
  // Only a genuinely new database is eligible for the one-time lead selection.
  const fresh = !sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' LIMIT 1").get();
  runMigrations(sqlite, { dbPath });

  const db = drizzle(sqlite, { schema });
  if (fresh) {
    db.insert(schema.vaelSettings)
      .values({
        key: "global",
        valueJson: JSON.stringify({ leadOnboarding: { state: "pending" } }),
        updatedAt: Date.now(),
      })
      .onConflictDoNothing()
      .run();
  }
  return {
    sqlite,
    db,
    close() {
      sqlite.close();
    },
  };
}

export * from "./schema.js";
