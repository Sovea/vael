import { VaelError } from "@vael/shared";
import type Database from "better-sqlite3";

export interface RemapNodeIdResult {
  readonly fromNodeId: string;
  readonly toNodeId: string;
  readonly updatedTables: Readonly<Record<string, number>>;
}

const NODE_ID_COLUMN_UPDATES: ReadonlyArray<{
  readonly table: string;
  readonly column: string;
}> = [
  { table: "nodes", column: "id" },
  { table: "node_links", column: "node_id" },
  { table: "node_repos", column: "node_id" },
  { table: "tasks", column: "preferred_node_id" },
  { table: "task_repos", column: "node_id" },
  { table: "provider_sessions", column: "node_id" },
  { table: "runs", column: "node_id" },
  { table: "artifacts", column: "node_id" },
  { table: "port_slots", column: "node_id" },
  { table: "process_groups", column: "node_id" },
  { table: "outbox_commands", column: "node_id" },
  { table: "events", column: "node_id" },
  { table: "node_agent_configs", column: "node_id" },
  { table: "task_queued_messages", column: "node_id" },
];

/**
 * Finds the active in-process local node ID already persisted in the database, if any.
 * Used on startup so existing hubs (including legacy `"node_local"` databases) keep their
 * identity across upgrades without breaking foreign keys.
 */
export function findExistingInProcessNodeId(sqlite: Database.Database): string | null {
  const row = sqlite
    .prepare(
      `SELECT id FROM nodes
       WHERE (transport = 'in_process' OR connection_mode = 'in_process')
         AND removed_at IS NULL
       ORDER BY updated_at DESC
       LIMIT 1`,
    )
    .get() as { id: string } | undefined;
  return row?.id ?? null;
}

function remapJsonArrayNodeIds(
  sqlite: Database.Database,
  table: "run_checkpoints" | "task_rewinds",
  column: "repos_json" | "prev_sessions_json",
  fromNodeId: string,
  toNodeId: string,
): number {
  const rows = sqlite.prepare(`SELECT id, ${column} AS raw FROM ${table}`).all() as Array<{
    id: string;
    raw: string;
  }>;
  const updateStmt = sqlite.prepare(`UPDATE ${table} SET ${column} = ? WHERE id = ?`);
  let updated = 0;

  for (const row of rows) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.raw);
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) continue;

    let changed = false;
    const next = parsed.map((entry: unknown) => {
      if (
        entry &&
        typeof entry === "object" &&
        !Array.isArray(entry) &&
        (entry as { nodeId?: unknown }).nodeId === fromNodeId
      ) {
        changed = true;
        return { ...(entry as Record<string, unknown>), nodeId: toNodeId };
      }
      return entry;
    });

    if (changed) {
      updateStmt.run(JSON.stringify(next), row.id);
      updated += 1;
    }
  }

  return updated;
}

/**
 * Atomically remaps all database references from `fromNodeId` to `toNodeId`, validating
 * `PRAGMA foreign_key_check` before commit. Designed for upgrading legacy `"node_local"` rows
 * and Hub Handoff migrations.
 */
export function remapNodeIdInDatabase(
  sqlite: Database.Database,
  fromNodeId: string,
  toNodeId: string,
): RemapNodeIdResult {
  const from = fromNodeId.trim();
  const to = toNodeId.trim();

  if (!from || !to) {
    throw new VaelError("VALIDATION_ERROR", "Both source and target node IDs must be non-empty.");
  }
  if (/\s/.test(to) || to.length > 128) {
    throw new VaelError(
      "VALIDATION_ERROR",
      `Target node ID '${to}' is invalid (must be <= 128 chars with no whitespace).`,
    );
  }
  if (from === to) {
    throw new VaelError(
      "VALIDATION_ERROR",
      `Source and target node IDs are identical ('${from}').`,
    );
  }

  const existingFrom = sqlite.prepare("SELECT id FROM nodes WHERE id = ?").get(from) as
    | { id: string }
    | undefined;
  if (!existingFrom) {
    throw new VaelError("NOT_FOUND", `Source node '${from}' does not exist in database.`);
  }

  const existingTo = sqlite.prepare("SELECT id FROM nodes WHERE id = ?").get(to) as
    | { id: string }
    | undefined;
  if (existingTo) {
    throw new VaelError(
      "CONFLICT",
      `Target node ID '${to}' already exists in database; cannot remap '${from}'.`,
    );
  }

  const fkRow = sqlite.pragma("foreign_keys", { simple: true }) as number;
  const fkWasEnabled = fkRow !== 0;

  if (fkWasEnabled) {
    sqlite.pragma("foreign_keys = OFF");
  }

  const updatedTables: Record<string, number> = {};
  try {
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      for (const { table, column } of NODE_ID_COLUMN_UPDATES) {
        const res = sqlite
          .prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`)
          .run(to, from);
        if (res.changes > 0) {
          updatedTables[table] = res.changes;
        }
      }

      // A bot's machine selection lives in its grant, not in the connection record.
      const grants = sqlite
        .prepare(
          `UPDATE integration_clients SET config_json = json_set(config_json, '$.nodeId', ?)
         WHERE json_extract(config_json, '$.nodeId') = ?`,
        )
        .run(to, from);
      if (grants.changes > 0) updatedTables.integration_clients = grants.changes;

      const checkpointsUpdated = remapJsonArrayNodeIds(
        sqlite,
        "run_checkpoints",
        "repos_json",
        from,
        to,
      );
      if (checkpointsUpdated > 0) {
        updatedTables.run_checkpoints = checkpointsUpdated;
      }

      const rewindsUpdated = remapJsonArrayNodeIds(
        sqlite,
        "task_rewinds",
        "prev_sessions_json",
        from,
        to,
      );
      if (rewindsUpdated > 0) {
        updatedTables.task_rewinds = rewindsUpdated;
      }

      const fkViolations = sqlite.pragma("foreign_key_check") as Array<Record<string, unknown>>;
      if (fkViolations.length > 0) {
        throw new VaelError(
          "INTERNAL_ERROR",
          `Foreign key check failed after remapping '${from}' to '${to}' (${fkViolations.length} violation(s)).`,
          { violations: fkViolations.slice(0, 10) },
        );
      }

      sqlite.exec("COMMIT");
    } catch (err) {
      try {
        sqlite.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure if transaction was already aborted
      }
      throw err;
    }
  } finally {
    if (fkWasEnabled) {
      sqlite.pragma("foreign_keys = ON");
    }
  }

  return {
    fromNodeId: from,
    toNodeId: to,
    updatedTables,
  };
}
