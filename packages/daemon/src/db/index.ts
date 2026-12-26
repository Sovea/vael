import { mkdirSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { type BetterSQLite3Database, drizzle } from "drizzle-orm/better-sqlite3";
import { type RunMigrationsOptions, runMigrations } from "./migrations.js";
import * as schema from "./schema.js";

export type VaelDrizzleDb = BetterSQLite3Database<typeof schema>;

export interface VaelDatabaseHandle {
  sqlite: Database.Database;
  db: VaelDrizzleDb;
  close(): void;
}

export function openVaelDatabase(
  dbPath: string,
  options?: Pick<RunMigrationsOptions, "appVersion" | "allowBackupFailure">,
): VaelDatabaseHandle {
  if (dbPath !== ":memory:") {
    mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }

  const sqlite = new Database(dbPath);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  sqlite.pragma("busy_timeout = 5000");

  runMigrations(sqlite, {
    dbPath,
    appVersion: options?.appVersion,
    allowBackupFailure: options?.allowBackupFailure,
  });

  const db = drizzle(sqlite, { schema });
  return {
    sqlite,
    db,
    close() {
      sqlite.close();
    },
  };
}

export {
  CURRENT_BREAKING_EPOCH,
  DatabaseSchemaIncompatibleError,
  getSchemaStatus,
  MIGRATIONS,
  type Migration,
  type MigrationKind,
  type RunMigrationsOptions,
  type SchemaStatus,
  TIMESTAMP_MIGRATION_ID_RE,
} from "./migrations.js";
export {
  findExistingInProcessNodeId,
  type RemapNodeIdResult,
  remapNodeIdInDatabase,
} from "./node-identity.js";
export * from "./schema.js";
