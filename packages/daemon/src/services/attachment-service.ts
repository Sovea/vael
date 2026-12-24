import crypto from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AttachmentKind, AttachmentRecord, AttachmentSource } from "@vael/shared";
import { createPrefixedId, VaelError } from "@vael/shared";
import { and, asc, eq, inArray, isNull, lte } from "drizzle-orm";
import {
  classifyAttachmentKind,
  extractTextAttachmentStats,
  MAX_ATTACHMENT_BYTES,
  normalizeAttachmentMimeType,
  ORPHAN_ATTACHMENT_TTL_MS,
  sanitizeAttachmentFilename,
} from "../attachments.js";
import { attachments } from "../db/index.js";
import { ControlPlaneService } from "./base.js";

export class AttachmentService extends ControlPlaneService {
  // --- Attachments (Two-Stage Binary Upload + Workspace Materialization) ---

  private getAttachmentsStorageDir(): string {
    return path.resolve(this.ctx.dataDir, "attachments");
  }

  resolveAttachmentStoragePath(storageRelPath: string): string {
    const baseDir = this.getAttachmentsStorageDir();
    const resolved = path.resolve(baseDir, storageRelPath);
    if (resolved !== baseDir && !resolved.startsWith(`${baseDir}${path.sep}`)) {
      throw new VaelError("VALIDATION_ERROR", "Invalid attachment storage path");
    }
    return resolved;
  }

  mapAttachmentRow(row: typeof attachments.$inferSelect): AttachmentRecord {
    return {
      id: row.id,
      taskId: row.taskId ?? null,
      runId: row.runId ?? null,
      kind: (row.kind as AttachmentKind) || "file",
      source: (row.source as AttachmentSource) || "upload",
      name: row.name,
      mimeType: row.mimeType,
      sizeBytes: row.sizeBytes,
      sha256: row.sha256,
      workspaceRelPath: row.workspaceRelPath ?? null,
      lineCount: row.lineCount ?? null,
      previewText: row.previewText ?? null,
      createdAt: row.createdAt,
    };
  }

  getAttachmentsByIds(ids: readonly string[]): AttachmentRecord[] {
    if (ids.length === 0) return [];
    const rows = this.ctx.db
      .select()
      .from(attachments)
      .where(inArray(attachments.id, [...ids]))
      .all();
    const byId = new Map(rows.map((r) => [r.id, this.mapAttachmentRow(r)]));
    const ordered: AttachmentRecord[] = [];
    for (const id of ids) {
      const record = byId.get(id);
      if (record) ordered.push(record);
    }
    return ordered;
  }

  getAttachmentsByRunIds(runIds: readonly string[]): Map<string, AttachmentRecord[]> {
    const map = new Map<string, AttachmentRecord[]>();
    if (runIds.length === 0) return map;
    const rows = this.ctx.db
      .select()
      .from(attachments)
      .where(inArray(attachments.runId, [...runIds]))
      .orderBy(asc(attachments.createdAt), asc(attachments.id))
      .all();
    for (const row of rows) {
      if (!row.runId) continue;
      const list = map.get(row.runId) ?? [];
      list.push(this.mapAttachmentRow(row));
      map.set(row.runId, list);
    }
    return map;
  }

  async createAttachment(
    input: {
      buffer: Buffer;
      name?: string;
      mimeType?: string;
      source?: AttachmentSource;
    },
    afterInsertInTx?: (id: string) => void,
  ): Promise<AttachmentRecord> {
    if (input.buffer.byteLength === 0) {
      throw new VaelError("VALIDATION_ERROR", "Attachment cannot be empty");
    }
    if (input.buffer.byteLength > MAX_ATTACHMENT_BYTES) {
      const limitMb = Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024));
      throw new VaelError(
        "VALIDATION_ERROR",
        `Attachment exceeds maximum size of ${limitMb} MB (${(input.buffer.byteLength / (1024 * 1024)).toFixed(1)} MB provided)`,
      );
    }

    const source: AttachmentSource = input.source ?? "upload";
    const mimeType = normalizeAttachmentMimeType(input.mimeType, input.name ?? "");
    const safeName = sanitizeAttachmentFilename(input.name, mimeType, source);
    const kind = classifyAttachmentKind(mimeType);
    const id = createPrefixedId("att");
    const sha256 = crypto.createHash("sha256").update(input.buffer).digest("hex");
    const { lineCount, previewText } = extractTextAttachmentStats(input.buffer, mimeType, source);
    const storageRelPath = id;
    const storageDir = this.getAttachmentsStorageDir();
    await mkdir(storageDir, { recursive: true });
    const fullPath = this.resolveAttachmentStoragePath(storageRelPath);
    await writeFile(fullPath, input.buffer);

    const now = Date.now();
    try {
      this.ctx.uow.run(() => {
        this.ctx.db
          .insert(attachments)
          .values({
            id,
            taskId: null,
            runId: null,
            kind,
            source,
            name: safeName,
            mimeType,
            sizeBytes: input.buffer.byteLength,
            sha256,
            storageRelPath,
            workspaceRelPath: null,
            lineCount,
            previewText,
            createdAt: now,
          })
          .run();

        afterInsertInTx?.(id);
      });
    } catch (err) {
      await unlink(fullPath).catch(() => {});
      throw err;
    }

    // Opportunistically clean up expired abandoned uploads in the background
    void this.pruneOrphanAttachments().catch(() => {});

    return this.getAttachment(id);
  }

  getAttachment(attachmentId: string): AttachmentRecord {
    const row = this.ctx.db
      .select()
      .from(attachments)
      .where(eq(attachments.id, attachmentId))
      .get();
    if (!row) {
      throw new VaelError("NOT_FOUND", `Attachment '${attachmentId}' not found`);
    }
    return this.mapAttachmentRow(row);
  }

  async readAttachmentContent(
    attachmentId: string,
    options?: { requiredTaskId?: string },
  ): Promise<{ record: AttachmentRecord; buffer: Buffer }> {
    const row = this.ctx.db
      .select()
      .from(attachments)
      .where(eq(attachments.id, attachmentId))
      .get();
    if (!row) {
      throw new VaelError("NOT_FOUND", `Attachment '${attachmentId}' not found`);
    }
    if (options?.requiredTaskId && row.taskId !== options.requiredTaskId) {
      throw new VaelError("UNAUTHORIZED", "Cannot access an attachment belonging to another task");
    }
    const fullPath = this.resolveAttachmentStoragePath(row.storageRelPath);
    try {
      const buffer = await readFile(fullPath);
      return { record: this.mapAttachmentRow(row), buffer };
    } catch {
      throw new VaelError("NOT_FOUND", `Attachment file for '${attachmentId}' is missing on disk`);
    }
  }

  async discardAttachment(attachmentId: string): Promise<{ removed: boolean }> {
    const row = this.ctx.db
      .select()
      .from(attachments)
      .where(eq(attachments.id, attachmentId))
      .get();
    if (!row) {
      return { removed: false };
    }
    if (row.taskId !== null || row.runId !== null) {
      throw new VaelError(
        "CONFLICT",
        `Attachment '${attachmentId}' is already bound to a run and cannot be discarded`,
      );
    }
    this.ctx.db.delete(attachments).where(eq(attachments.id, attachmentId)).run();
    const fullPath = this.resolveAttachmentStoragePath(row.storageRelPath);
    await unlink(fullPath).catch(() => {});
    return { removed: true };
  }

  async pruneOrphanAttachments(maxAgeMs = ORPHAN_ATTACHMENT_TTL_MS): Promise<number> {
    const cutoff = Date.now() - maxAgeMs;
    const orphans = this.ctx.db
      .select()
      .from(attachments)
      .where(
        and(
          isNull(attachments.taskId),
          isNull(attachments.runId),
          lte(attachments.createdAt, cutoff),
        ),
      )
      .all();
    if (orphans.length === 0) return 0;

    const ids = orphans.map((o) => o.id);
    this.ctx.db.delete(attachments).where(inArray(attachments.id, ids)).run();
    for (const orphan of orphans) {
      const fullPath = this.resolveAttachmentStoragePath(orphan.storageRelPath);
      await unlink(fullPath).catch(() => {});
    }
    return orphans.length;
  }

  async deleteUnreferencedStoragePaths(storageRelPaths: readonly string[]): Promise<void> {
    const unique = new Set(storageRelPaths.filter((p) => p.length > 0));
    for (const relPath of unique) {
      const stillUsed = this.ctx.db
        .select({ id: attachments.id })
        .from(attachments)
        .where(eq(attachments.storageRelPath, relPath))
        .get();
      if (stillUsed) continue;
      const fullPath = this.resolveAttachmentStoragePath(relPath);
      await unlink(fullPath).catch(() => {});
    }
  }
}
