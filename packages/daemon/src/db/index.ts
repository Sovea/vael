import { mkdirSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { parseStoredTranscript, splitTranscriptForColdStorage } from "@vael/shared";
import Database from "better-sqlite3";
import { type BetterSQLite3Database, drizzle } from "drizzle-orm/better-sqlite3";
import { capToolEventPayload, MAX_TOOL_EVENT_PAYLOAD_CHARS } from "../services/support.js";
import { type RunMigrationsOptions, runMigrations } from "./migrations.js";
import * as schema from "./schema.js";

export type VaelDrizzleDb = BetterSQLite3Database<typeof schema>;

export interface VaelDatabaseHandle {
  sqlite: Database.Database;
  db: VaelDrizzleDb;
  close(): void;
}

export interface CompactVaelDatabaseOptions {
  /** Always run a full `VACUUM` even when `auto_vacuum` is already incremental and freelist is low. */
  forceVacuum?: boolean;
  /** Minimum age (ms) before settled outbox payloads are scrubbed to `{}` (default: 5 min). */
  outboxPayloadRetentionMs?: number;
  /** Minimum age (ms) before settled outbox rows are deleted (default: 24 hours). */
  outboxRowRetentionMs?: number;
}

export interface CompactVaelDatabaseResult {
  pageSize: number;
  pageCountBefore: number;
  pageCountAfter: number;
  freelistPagesBefore: number;
  freelistPagesAfter: number;
  logicalBytesBefore: number;
  logicalBytesAfter: number;
  autoVacuumBefore: number;
  autoVacuumAfter: number;
  vacuumed: boolean;
  compactedTranscripts: number;
  prunedToolEvents: number;
  compactedEvents: number;
  scrubbedOutbox: number;
  deletedOutbox: number;
}

function readSinglePragmaInt(sqlite: Database.Database, pragma: string): number {
  const row = sqlite.pragma(pragma, { simple: true });
  return typeof row === "number" && Number.isFinite(row) ? row : 0;
}

/**
 * Performs comprehensive SQLite maintenance on a Vael database:
 * 1. Truncates legacy oversized `run.tool_use` / `run.tool_result` event payloads (>4 KB).
 * 2. Scrubs and deletes expired settled `outbox_commands` rows.
 * 3. Permanently enables `auto_vacuum = INCREMENTAL` and runs `VACUUM` when upgrading a
 *    legacy `auto_vacuum = NONE` database, when forced, or when freelist pages exceed 20%.
 * 4. Runs `PRAGMA wal_checkpoint(TRUNCATE)` and `PRAGMA optimize`.
 */
export function compactVaelDatabase(
  sqlite: Database.Database,
  options?: CompactVaelDatabaseOptions,
): CompactVaelDatabaseResult {
  const pageSize = readSinglePragmaInt(sqlite, "page_size") || 4096;
  const pageCountBefore = readSinglePragmaInt(sqlite, "page_count");
  const freelistPagesBefore = readSinglePragmaInt(sqlite, "freelist_count");
  const autoVacuumBefore = readSinglePragmaInt(sqlite, "auto_vacuum");

  // 1. Migrate legacy uncompressed `run_transcripts` rows into hot/cold compressed storage
  let compactedTranscripts = 0;
  const legacyTranscriptRows = sqlite
    .prepare(
      `SELECT run_id, transcript_json, updated_at
         FROM run_transcripts
        WHERE compact_blob IS NULL
          AND LENGTH(transcript_json) > 0`,
    )
    .all() as Array<{ run_id: string; transcript_json: string; updated_at: number }>;

  if (legacyTranscriptRows.length > 0) {
    const updateHot = sqlite.prepare(
      "UPDATE run_transcripts SET transcript_json = '', compact_blob = ? WHERE run_id = ?",
    );
    const upsertCold = sqlite.prepare(
      "INSERT OR REPLACE INTO run_tool_blobs (run_id, payload_gz, updated_at) VALUES (?, ?, ?)",
    );
    const deleteCold = sqlite.prepare("DELETE FROM run_tool_blobs WHERE run_id = ?");

    // Process in bounded batches so even huge databases keep peak heap and tx sizes small.
    const BATCH_SIZE = 50;
    for (let i = 0; i < legacyTranscriptRows.length; i += BATCH_SIZE) {
      const batch = legacyTranscriptRows.slice(i, i + BATCH_SIZE);
      sqlite.transaction(() => {
        for (const row of batch) {
          const parsed = parseStoredTranscript(row.transcript_json);
          if (!parsed) continue;
          const { hotJson, coldPayloads } = splitTranscriptForColdStorage(parsed);
          const compactBlob = gzipSync(Buffer.from(hotJson, "utf8"), { level: 6 });
          updateHot.run(compactBlob, row.run_id);
          if (coldPayloads) {
            const payloadGz = gzipSync(Buffer.from(JSON.stringify(coldPayloads), "utf8"), {
              level: 6,
            });
            upsertCold.run(row.run_id, payloadGz, row.updated_at);
          } else {
            deleteCold.run(row.run_id);
          }
          compactedTranscripts += 1;
        }
      })();
    }
  }

  // 2. Prune redundant `run.tool_use` / `run.tool_result` / `run.delta` events for runs whose
  // canonical transcript is already persisted in `run_transcripts`.
  const prunedToolEvents = sqlite
    .prepare(
      `DELETE FROM events
        WHERE type IN ('run.delta', 'run.tool_use', 'run.tool_result')
          AND run_id IS NOT NULL
          AND EXISTS (SELECT 1 FROM run_transcripts WHERE run_id = events.run_id)`,
    )
    .run().changes;

  // 3. Truncate any remaining oversized tool event rows (e.g. live/unsettled runs)
  let compactedEvents = 0;
  const oversizedEvents = sqlite
    .prepare(
      `SELECT seq, payload_json
         FROM events
        WHERE type IN ('run.tool_use', 'run.tool_result')
          AND LENGTH(payload_json) > ?`,
    )
    .all(MAX_TOOL_EVENT_PAYLOAD_CHARS) as Array<{ seq: number; payload_json: string }>;

  if (oversizedEvents.length > 0) {
    const updateEvent = sqlite.prepare("UPDATE events SET payload_json = ? WHERE seq = ?");
    sqlite.transaction(() => {
      for (const row of oversizedEvents) {
        try {
          const parsed = JSON.parse(row.payload_json) as Record<string, unknown>;
          const capped = JSON.stringify(capToolEventPayload(parsed));
          if (capped.length < row.payload_json.length) {
            updateEvent.run(capped, row.seq);
            compactedEvents += 1;
          }
        } catch {
          // Leave malformed legacy JSON untouched.
        }
      }
    })();
  }

  // 2. Scrub / delete expired settled outbox commands
  const now = Date.now();
  const payloadRetentionMs = options?.outboxPayloadRetentionMs ?? 5 * 60 * 1000;
  const rowRetentionMs = options?.outboxRowRetentionMs ?? 24 * 60 * 60 * 1000;
  const deletedOutbox = sqlite
    .prepare(
      `DELETE FROM outbox_commands
        WHERE status IN ('acked', 'dead')
          AND updated_at <= ?`,
    )
    .run(now - rowRetentionMs).changes;
  const scrubbedOutbox = sqlite
    .prepare(
      `UPDATE outbox_commands
          SET payload_json = '{}'
        WHERE status IN ('acked', 'dead')
          AND updated_at <= ?
          AND payload_json != '{}'`,
    )
    .run(now - payloadRetentionMs).changes;

  // 3. Reclaim dead pages & upgrade legacy auto_vacuum = NONE databases permanently
  const currentPages = readSinglePragmaInt(sqlite, "page_count");
  const currentFreelist = readSinglePragmaInt(sqlite, "freelist_count");
  const freelistRatio = currentPages > 0 ? currentFreelist / currentPages : 0;
  const needsFullVacuum =
    Boolean(options?.forceVacuum) || autoVacuumBefore !== 2 || freelistRatio >= 0.2;

  let vacuumed = false;
  if (needsFullVacuum) {
    if (autoVacuumBefore !== 2) {
      sqlite.pragma("auto_vacuum = INCREMENTAL");
    }
    sqlite.exec("VACUUM");
    vacuumed = true;
  } else if (currentFreelist > 0) {
    sqlite.pragma("incremental_vacuum");
  }

  try {
    sqlite.pragma("wal_checkpoint(TRUNCATE)");
    sqlite.pragma("optimize");
  } catch {
    // Best-effort checkpoint/optimize when other readers are attached.
  }

  const pageCountAfter = readSinglePragmaInt(sqlite, "page_count");
  const freelistPagesAfter = readSinglePragmaInt(sqlite, "freelist_count");
  const autoVacuumAfter = readSinglePragmaInt(sqlite, "auto_vacuum");

  return {
    pageSize,
    pageCountBefore,
    pageCountAfter,
    freelistPagesBefore,
    freelistPagesAfter,
    logicalBytesBefore: pageCountBefore * pageSize,
    logicalBytesAfter: pageCountAfter * pageSize,
    autoVacuumBefore,
    autoVacuumAfter,
    vacuumed,
    compactedTranscripts,
    prunedToolEvents,
    compactedEvents,
    scrubbedOutbox,
    deletedOutbox,
  };
}

export function openVaelDatabase(
  dbPath: string,
  options?: Pick<RunMigrationsOptions, "appVersion" | "allowBackupFailure">,
): VaelDatabaseHandle {
  if (dbPath !== ":memory:") {
    mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }

  const sqlite = new Database(dbPath);
  if (dbPath !== ":memory:") {
    // Enable incremental vacuum on newly created databases (safe no-op on existing DBs until VACUUM).
    sqlite.pragma("auto_vacuum = INCREMENTAL");
  }
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("journal_size_limit = 67108864");
  sqlite.pragma("foreign_keys = ON");
  sqlite.pragma("busy_timeout = 5000");

  // An older Hub can have no settings row even after deliberate configuration.
  // Only a genuinely new database is eligible for the one-time lead selection.
  const fresh = !sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' LIMIT 1").get();
  runMigrations(sqlite, {
    dbPath,
    appVersion: options?.appVersion,
    allowBackupFailure: options?.allowBackupFailure,
  });

  // One-time self-healing compaction for legacy bloated databases (auto_vacuum = NONE, >=2 MB,
  // and >=25% dead freelist pages). Once upgraded to INCREMENTAL, this check is skipped forever.
  if (dbPath !== ":memory:") {
    const autoVacuum = readSinglePragmaInt(sqlite, "auto_vacuum");
    const pageCount = readSinglePragmaInt(sqlite, "page_count");
    const freelistCount = readSinglePragmaInt(sqlite, "freelist_count");
    if (autoVacuum === 0 && pageCount >= 512 && freelistCount / pageCount >= 0.25) {
      try {
        compactVaelDatabase(sqlite);
      } catch {
        // Never fail daemon startup if an external reader blocks exclusive VACUUM.
      }
    }
  }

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
      if (sqlite.open) {
        try {
          if (dbPath !== ":memory:") {
            sqlite.pragma("wal_checkpoint(TRUNCATE)");
          }
          sqlite.pragma("optimize");
        } catch {
          // Best-effort maintenance on shutdown; never prevent closing the handle.
        }
        sqlite.close();
      }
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
