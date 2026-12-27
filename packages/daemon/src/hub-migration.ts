import crypto from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  generateMachineNodeId,
  LEGACY_LOCAL_NODE_ID,
  resolveOrCreateMachineIdentitySync,
  sha256Hex,
  writeMachineIdentitySync,
} from "@vael/node";
import {
  BRAND,
  createPrefixedId,
  generatePairingCode,
  type HubMigrationState,
  VaelError,
} from "@vael/shared";
import Database from "better-sqlite3";
import {
  findExistingInProcessNodeId,
  getSchemaStatus,
  openVaelDatabase,
  remapNodeIdInDatabase,
} from "./db/index.js";

const BUNDLE_MAGIC = Buffer.from("VHB1", "ascii");
const BUNDLE_FORMAT_VERSION = 1;
const MAX_DECOMPRESSED_BUNDLE_BYTES = 512 * 1024 * 1024; // 512 MiB safety ceiling

export interface HubBundleManifest {
  readonly formatVersion: 1;
  readonly brandCli: string;
  readonly exportedAt: number;
  readonly sourceHostname: string;
  readonly sourceNodeId: string | null;
  readonly remappedFromLegacy: boolean;
  readonly schemaEpoch: number;
  readonly appliedMigrations: number;
  readonly dbSizeBytes: number;
  readonly dbSha256: string;
  readonly attachmentCount: number;
  readonly otherRemoteNodeIds: readonly string[];
}

export interface ExportHubBundleOptions {
  readonly dataDir: string;
  /** Optional already-open SQLite handle (e.g. from live `VaelControlPlane`). */
  readonly sqlite?: Database.Database;
  /** Optional path to write the `.vael-hub` file. Omit when only needing `buffer`. */
  readonly outputPath?: string;
  /** Allow exporting even while runs are active (default `false` — requires idle/draining Hub). */
  readonly allowActiveRuns?: boolean;
  /** Optional explicit persistent node ID to assign to the old machine if it was still `node_local`. */
  readonly overrideSourceNodeId?: string;
}

export interface ExportHubBundleResult {
  readonly manifest: HubBundleManifest;
  readonly outputPath: string | null;
  readonly bundleBytes: number;
  readonly bundleSha256: string;
  readonly buffer: Buffer;
}

export interface ImportHubBundleOptions {
  readonly targetDataDir: string;
  readonly bundlePath?: string;
  readonly bundleBuffer?: Buffer;
  /** Must be `true` to replace an existing database in `targetDataDir` (backs up previous DB first). */
  readonly force?: boolean;
  /** TTL in seconds for the generated re-attach pairing code (default 3600s). */
  readonly reattachTtlSeconds?: number;
}

export interface ImportHubBundleResult {
  readonly targetDataDir: string;
  readonly targetDbPath: string;
  readonly importedSourceNodeId: string | null;
  readonly newMachineNodeId: string;
  readonly promotedExistingNode: boolean;
  readonly reattachPairingCode: string;
  readonly reattachCodeExpiresAt: number;
  readonly tasksImported: number;
  readonly nodesImported: number;
  readonly reposImported: number;
  readonly attachmentsRestored: number;
  readonly backupDbPath: string | null;
}

export interface ParsedHubBundle {
  readonly manifest: HubBundleManifest;
  readonly dbBuffer: Buffer;
  readonly attachments: ReadonlyArray<{ relPath: string; payload: Buffer }>;
}

const HUB_MIGRATION_STATE_FILENAME = "hub-migrated.json";

export function readHubMigrationState(dataDir: string): HubMigrationState | null {
  const filePath = path.join(path.resolve(dataDir), HUB_MIGRATION_STATE_FILENAME);
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<HubMigrationState>;
    if (
      typeof parsed.migratedToUrl !== "string" ||
      !parsed.migratedToUrl.trim() ||
      typeof parsed.migratedAt !== "number"
    ) {
      return null;
    }
    return {
      migratedToUrl: parsed.migratedToUrl.trim(),
      targetNodeId: typeof parsed.targetNodeId === "string" ? parsed.targetNodeId : null,
      migratedAt: parsed.migratedAt,
      reattachPairingCode:
        typeof parsed.reattachPairingCode === "string" ? parsed.reattachPairingCode : null,
      reattachCodeExpiresAt:
        typeof parsed.reattachCodeExpiresAt === "number" ? parsed.reattachCodeExpiresAt : null,
    };
  } catch {
    return null;
  }
}

export function writeHubMigrationState(dataDir: string, state: HubMigrationState): void {
  const filePath = path.join(path.resolve(dataDir), HUB_MIGRATION_STATE_FILENAME);
  writeFileAtomicSync(filePath, Buffer.from(`${JSON.stringify(state, null, 2)}\n`, "utf8"));
}

export function clearHubMigrationState(dataDir: string): boolean {
  const filePath = path.join(path.resolve(dataDir), HUB_MIGRATION_STATE_FILENAME);
  if (!existsSync(filePath)) return false;
  rmSync(filePath, { force: true });
  return true;
}

/**
 * Fully decompresses and verifies a `.vael-hub` bundle in memory without touching disk.
 * Used before tearing down a live `VaelControlPlane` during hot-reload imports so invalid
 * bundles never disrupt a running Hub.
 */
export function parseAndVerifyHubBundle(rawBundle: Buffer): ParsedHubBundle {
  if (rawBundle.length < 4 || !rawBundle.subarray(0, 4).equals(BUNDLE_MAGIC)) {
    throw new VaelError("VALIDATION_ERROR", "Invalid Hub bundle: unrecognized file header.");
  }

  let decompressed: Buffer;
  try {
    decompressed = gunzipSync(rawBundle.subarray(4), {
      maxOutputLength: MAX_DECOMPRESSED_BUNDLE_BYTES,
    });
  } catch (err) {
    throw new VaelError(
      "VALIDATION_ERROR",
      `Failed to decompress Hub bundle: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const records = decodeRecords(decompressed);
  const manifestRecord = records.find((r) => r.meta.kind === "manifest");
  const dbRecord = records.find((r) => r.meta.kind === "database");
  if (!manifestRecord || !dbRecord) {
    throw new VaelError("VALIDATION_ERROR", "Hub bundle is missing required manifest or database.");
  }

  let manifest: HubBundleManifest;
  try {
    manifest = JSON.parse(manifestRecord.payload.toString("utf8")) as HubBundleManifest;
  } catch {
    throw new VaelError("VALIDATION_ERROR", "Hub bundle manifest is not valid JSON.");
  }

  if (manifest.formatVersion !== BUNDLE_FORMAT_VERSION) {
    throw new VaelError(
      "VALIDATION_ERROR",
      `Unsupported Hub bundle format version: ${String(manifest.formatVersion)}`,
    );
  }
  if (sha256Hex(dbRecord.payload) !== manifest.dbSha256) {
    throw new VaelError("VALIDATION_ERROR", "Hub bundle database checksum mismatch.");
  }

  const attachments: Array<{ relPath: string; payload: Buffer }> = [];
  for (const record of records) {
    if (record.meta.kind !== "attachment" || !record.meta.relPath) continue;
    const safeRel = assertSafeRelativeAttachmentPath(record.meta.relPath);
    attachments.push({ relPath: safeRel, payload: record.payload });
  }

  return {
    manifest,
    dbBuffer: dbRecord.payload,
    attachments,
  };
}

interface BundleRecordMeta {
  readonly kind: "manifest" | "database" | "attachment";
  readonly relPath?: string;
  readonly sha256: string;
}

function encodeRecord(meta: BundleRecordMeta, payload: Buffer): Buffer {
  const metaBuf = Buffer.from(JSON.stringify(meta), "utf8");
  const header = Buffer.alloc(8);
  header.writeUInt32BE(metaBuf.length, 0);
  header.writeUInt32BE(payload.length, 4);
  return Buffer.concat([header, metaBuf, payload]);
}

function decodeRecords(raw: Buffer): Array<{ meta: BundleRecordMeta; payload: Buffer }> {
  const records: Array<{ meta: BundleRecordMeta; payload: Buffer }> = [];
  let offset = 0;
  while (offset < raw.length) {
    if (offset + 8 > raw.length) {
      throw new VaelError("VALIDATION_ERROR", "Corrupted hub bundle: truncated record header.");
    }
    const metaLen = raw.readUInt32BE(offset);
    const payloadLen = raw.readUInt32BE(offset + 4);
    offset += 8;
    if (offset + metaLen + payloadLen > raw.length) {
      throw new VaelError("VALIDATION_ERROR", "Corrupted hub bundle: truncated record payload.");
    }
    const metaJson = raw.subarray(offset, offset + metaLen).toString("utf8");
    offset += metaLen;
    const payload = raw.subarray(offset, offset + payloadLen);
    offset += payloadLen;

    let meta: BundleRecordMeta;
    try {
      meta = JSON.parse(metaJson) as BundleRecordMeta;
    } catch {
      throw new VaelError("VALIDATION_ERROR", "Corrupted hub bundle: invalid record metadata.");
    }
    if (sha256Hex(payload) !== meta.sha256) {
      throw new VaelError(
        "VALIDATION_ERROR",
        `Hub bundle checksum mismatch for ${meta.kind}${meta.relPath ? ` (${meta.relPath})` : ""}.`,
      );
    }
    records.push({ meta, payload });
  }
  return records;
}

function collectAttachments(attachmentsDir: string): Array<{ relPath: string; absPath: string }> {
  if (!existsSync(attachmentsDir)) return [];
  const results: Array<{ relPath: string; absPath: string }> = [];

  const walk = (dir: string, prefix: string) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const absPath = path.join(dir, entry.name);
      const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(absPath, relPath);
      } else if (entry.isFile()) {
        results.push({ relPath, absPath });
      }
    }
  };

  walk(attachmentsDir, "");
  return results;
}

function assertSafeRelativeAttachmentPath(relPath: string): string {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (
    !normalized ||
    normalized.includes("\0") ||
    path.isAbsolute(normalized) ||
    normalized.split("/").some((seg) => seg === ".." || seg === "." || seg.length === 0)
  ) {
    throw new VaelError("VALIDATION_ERROR", `Unsafe attachment path in bundle: '${relPath}'.`);
  }
  return normalized;
}

function writeFileAtomicSync(targetPath: string, data: Buffer): void {
  mkdirSync(path.dirname(path.resolve(targetPath)), { recursive: true });
  const tmp = `${targetPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmp, data, { mode: 0o600 });
    renameSync(tmp, targetPath);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}

/**
 * Exports pure Hub assets (atomic SQLite `VACUUM INTO` snapshot + `attachments/`) into a
 * portable `.vael-hub` bundle while leaving local `tasks/`, worktrees, and repos untouched.
 *
 * Inside the exported snapshot:
 * - Any legacy `"node_local"` ID is atomically remapped to a persistent machine ID.
 * - The old machine's node record is transitioned from `in_process` to `ws` / `node_outbound`
 *   (`status = 'offline'`) so it can immediately re-attach to the new Hub as a worker node
 *   without breaking any existing task, repo, or workspace references.
 */
export function exportHubBundle(options: ExportHubBundleOptions): ExportHubBundleResult {
  const dataDir = path.resolve(options.dataDir);
  const dbPath = path.join(dataDir, `${BRAND.cli}.db`);

  let ownHandle: ReturnType<typeof openVaelDatabase> | null = null;
  let sqlite: Database.Database;
  if (options.sqlite) {
    sqlite = options.sqlite;
  } else {
    if (!existsSync(dbPath)) {
      throw new VaelError("NOT_FOUND", `Hub database not found at ${dbPath}.`);
    }
    ownHandle = openVaelDatabase(dbPath);
    sqlite = ownHandle.sqlite;
  }

  const tmpDir = path.join(
    os.tmpdir(),
    `vael-hub-export-${process.pid}-${crypto.randomBytes(4).toString("hex")}`,
  );
  mkdirSync(tmpDir, { recursive: true });

  try {
    if (!options.allowActiveRuns) {
      const activeRow = sqlite
        .prepare(
          "SELECT COUNT(*) AS cnt FROM runs WHERE status IN ('queued', 'starting', 'running')",
        )
        .get() as { cnt: number } | undefined;
      if ((activeRow?.cnt ?? 0) > 0) {
        throw new VaelError(
          "CONFLICT",
          `Cannot export Hub bundle while ${activeRow?.cnt} run(s) are still active. Wait for runs to settle or pass allowActiveRuns.`,
        );
      }
    }

    const rawLocalNodeId = findExistingInProcessNodeId(sqlite);
    let effectiveSourceNodeId: string | null = rawLocalNodeId;
    let remappedFromLegacy = false;

    if (rawLocalNodeId) {
      if (options.overrideSourceNodeId?.trim()) {
        effectiveSourceNodeId = options.overrideSourceNodeId.trim();
        remappedFromLegacy = rawLocalNodeId !== effectiveSourceNodeId;
      } else if (rawLocalNodeId === LEGACY_LOCAL_NODE_ID) {
        effectiveSourceNodeId = resolveOrCreateMachineIdentitySync({ dataDir }).nodeId;
        remappedFromLegacy = true;
      }
    }

    // Create a consistent, WAL-free SQLite snapshot via VACUUM INTO without mutating the live DB.
    const snapshotDbPath = path.join(tmpDir, `${BRAND.cli}.db`);
    const escapedPath = snapshotDbPath.replace(/'/g, "''");
    sqlite.exec(`VACUUM INTO '${escapedPath}'`);

    const snapDb = new Database(snapshotDbPath);
    let schemaEpoch = 0;
    let appliedMigrations = 0;
    let otherRemoteNodeIds: string[] = [];

    try {
      snapDb.pragma("foreign_keys = ON");

      if (rawLocalNodeId && effectiveSourceNodeId && rawLocalNodeId !== effectiveSourceNodeId) {
        remapNodeIdInDatabase(snapDb, rawLocalNodeId, effectiveSourceNodeId);
      }

      // Transition the old machine from in_process -> ws/node_outbound (offline, ready to re-join)
      if (effectiveSourceNodeId) {
        snapDb
          .prepare(
            `UPDATE nodes
             SET transport = 'ws',
                 connection_mode = 'node_outbound',
                 status = 'offline',
                 updated_at = ?
             WHERE id = ?`,
          )
          .run(Date.now(), effectiveSourceNodeId);
      }

      // Mark any other nodes offline in the cold snapshot and record their IDs for migration guidance
      const otherNodes = snapDb
        .prepare(
          `SELECT id FROM nodes
           WHERE removed_at IS NULL AND (? IS NULL OR id != ?)`,
        )
        .all(effectiveSourceNodeId, effectiveSourceNodeId) as Array<{ id: string }>;
      otherRemoteNodeIds = otherNodes.map((n) => n.id);

      snapDb.prepare("UPDATE nodes SET status = 'offline' WHERE status != 'offline'").run();
      snapDb.prepare("DELETE FROM hub_pairing_codes").run();
      // Retain hashed deletion markers so a delayed bot retry cannot recreate a deleted task.
      snapDb
        .prepare("DELETE FROM idempotency_keys WHERE key NOT GLOB 'integration:deleted:*'")
        .run();

      const fkViolations = snapDb.pragma("foreign_key_check") as Array<Record<string, unknown>>;
      if (fkViolations.length > 0) {
        throw new VaelError(
          "INTERNAL_ERROR",
          `Exported snapshot failed foreign key check (${fkViolations.length} violation(s)).`,
        );
      }

      const schemaStatus = getSchemaStatus(snapDb);
      schemaEpoch = schemaStatus.breakingEpoch;
      appliedMigrations = schemaStatus.appliedCount;
    } finally {
      snapDb.close();
    }

    const dbBuffer = readFileSync(snapshotDbPath);
    const dbSha256 = sha256Hex(dbBuffer);

    const attachmentsDir = path.join(dataDir, "attachments");
    const attachmentFiles = collectAttachments(attachmentsDir);

    const manifest: HubBundleManifest = {
      formatVersion: BUNDLE_FORMAT_VERSION,
      brandCli: BRAND.cli,
      exportedAt: Date.now(),
      sourceHostname: os.hostname(),
      sourceNodeId: effectiveSourceNodeId,
      remappedFromLegacy,
      schemaEpoch,
      appliedMigrations,
      dbSizeBytes: dbBuffer.length,
      dbSha256,
      attachmentCount: attachmentFiles.length,
      otherRemoteNodeIds,
    };

    const manifestBuf = Buffer.from(JSON.stringify(manifest), "utf8");
    const chunks: Buffer[] = [
      encodeRecord({ kind: "manifest", sha256: sha256Hex(manifestBuf) }, manifestBuf),
      encodeRecord({ kind: "database", sha256: dbSha256 }, dbBuffer),
    ];

    for (const file of attachmentFiles) {
      const safeRel = assertSafeRelativeAttachmentPath(file.relPath);
      const data = readFileSync(file.absPath);
      chunks.push(
        encodeRecord({ kind: "attachment", relPath: safeRel, sha256: sha256Hex(data) }, data),
      );
    }

    const compressed = gzipSync(Buffer.concat(chunks), { level: 6 });
    const bundleBuffer = Buffer.concat([BUNDLE_MAGIC, compressed]);
    const bundleSha256 = sha256Hex(bundleBuffer);

    let outputPath: string | null = null;
    if (options.outputPath) {
      outputPath = path.resolve(options.outputPath);
      writeFileAtomicSync(outputPath, bundleBuffer);
    }

    return {
      manifest,
      outputPath,
      bundleBytes: bundleBuffer.length,
      bundleSha256,
      buffer: bundleBuffer,
    };
  } finally {
    ownHandle?.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Verifies and imports a `.vael-hub` bundle into `targetDataDir` on a new Hub host
 * (e.g. a Mac mini or VPS). Ensures the new machine keeps a distinct machine `nodeId`,
 * verifies SQLite foreign keys, restores attachments, and mints a fresh one-time pairing code
 * so the old machine can immediately re-attach as a worker node.
 */
export function importHubBundle(options: ImportHubBundleOptions): ImportHubBundleResult {
  const rawBundle = options.bundleBuffer
    ? options.bundleBuffer
    : options.bundlePath
      ? readFileSync(path.resolve(options.bundlePath))
      : null;
  if (!rawBundle) {
    throw new VaelError("VALIDATION_ERROR", "Either bundlePath or bundleBuffer must be provided.");
  }

  const { manifest, dbBuffer, attachments } = parseAndVerifyHubBundle(rawBundle);

  const targetDataDir = path.resolve(options.targetDataDir);
  mkdirSync(targetDataDir, { recursive: true });
  const targetDbPath = path.join(targetDataDir, `${BRAND.cli}.db`);

  let backupDbPath: string | null = null;
  if (existsSync(targetDbPath)) {
    if (!options.force) {
      throw new VaelError(
        "CONFLICT",
        `Target Hub database already exists at ${targetDbPath}. Pass --force to back it up and replace it.`,
      );
    }
    const backupDir = path.join(targetDataDir, "backups");
    mkdirSync(backupDir, { recursive: true });
    backupDbPath = path.join(backupDir, `${BRAND.cli}.pre-import-${Date.now()}.db`);
    copyFileSync(targetDbPath, backupDbPath);
    for (const suffix of ["-wal", "-shm"]) {
      const side = `${targetDbPath}${suffix}`;
      if (existsSync(side)) {
        rmSync(side, { force: true });
      }
    }
  }

  // Ensure the new Hub host has a distinct persistent machine nodeId that cannot collide with the imported source node.
  let newMachineIdentity = resolveOrCreateMachineIdentitySync({ dataDir: targetDataDir });
  if (manifest.sourceNodeId && newMachineIdentity.nodeId === manifest.sourceNodeId) {
    newMachineIdentity = {
      nodeId: generateMachineNodeId(),
      createdAt: Date.now(),
    };
    writeMachineIdentitySync(targetDataDir, newMachineIdentity);
  }

  writeFileAtomicSync(targetDbPath, dbBuffer);

  // Restore attachments safely inside `<targetDataDir>/attachments/`
  const attachmentsRoot = path.join(targetDataDir, "attachments");
  let attachmentsRestored = 0;
  for (const att of attachments) {
    const destPath = path.resolve(attachmentsRoot, att.relPath);
    if (!destPath.startsWith(`${path.resolve(attachmentsRoot)}${path.sep}`)) {
      throw new VaelError(
        "VALIDATION_ERROR",
        `Attachment path escapes target root: '${att.relPath}'.`,
      );
    }
    writeFileAtomicSync(destPath, att.payload);
    attachmentsRestored += 1;
  }

  // Clear any previous "migrated out" marker on this target host since it is now the active Hub.
  clearHubMigrationState(targetDataDir);

  // Open imported DB via standard migration path, verify FK integrity, clean stale self node_links,
  // and mint a re-attach pairing code.
  const handle = openVaelDatabase(targetDbPath);
  try {
    // If this target machine was previously paired to the old Hub as a remote node (e.g. direct-link
    // `hub_outbound`), remove its stale `node_links` row so the promoted Hub never attempts to dial itself.
    const existingSelfNode = handle.sqlite
      .prepare("SELECT id FROM nodes WHERE id = ? AND removed_at IS NULL")
      .get(newMachineIdentity.nodeId) as { id: string } | undefined;
    const promotedExistingNode = Boolean(existingSelfNode);

    handle.sqlite
      .prepare("DELETE FROM node_links WHERE node_id = ?")
      .run(newMachineIdentity.nodeId);

    const fkViolations = handle.sqlite.pragma("foreign_key_check") as Array<
      Record<string, unknown>
    >;
    if (fkViolations.length > 0) {
      throw new VaelError(
        "INTERNAL_ERROR",
        `Imported Hub database failed foreign key validation (${fkViolations.length} violation(s)).`,
      );
    }

    const now = Date.now();
    const ttl = Math.max(60, Math.min(86_400, Math.floor(options.reattachTtlSeconds ?? 3_600)));
    const expiresAt = now + ttl * 1000;
    const pairingId = createPrefixedId("pair");
    const reattachPairingCode = generatePairingCode();
    const codeHash = sha256Hex(reattachPairingCode);

    handle.sqlite
      .prepare(
        `INSERT INTO hub_pairing_codes (id, code_hash, expires_at, used_at, created_at)
         VALUES (?, ?, ?, NULL, ?)`,
      )
      .run(pairingId, codeHash, expiresAt, now);

    const tasksCount = (
      handle.sqlite.prepare("SELECT COUNT(*) AS cnt FROM tasks").get() as { cnt: number }
    ).cnt;
    const nodesCount = (
      handle.sqlite.prepare("SELECT COUNT(*) AS cnt FROM nodes WHERE removed_at IS NULL").get() as {
        cnt: number;
      }
    ).cnt;
    const reposCount = (
      handle.sqlite.prepare("SELECT COUNT(*) AS cnt FROM repos").get() as { cnt: number }
    ).cnt;

    return {
      targetDataDir,
      targetDbPath,
      importedSourceNodeId: manifest.sourceNodeId,
      newMachineNodeId: newMachineIdentity.nodeId,
      promotedExistingNode,
      reattachPairingCode,
      reattachCodeExpiresAt: expiresAt,
      tasksImported: tasksCount,
      nodesImported: nodesCount,
      reposImported: reposCount,
      attachmentsRestored,
      backupDbPath,
    };
  } finally {
    handle.close();
  }
}
