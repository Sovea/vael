import crypto from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AttachmentKind, AttachmentRecord, AttachmentSource } from "@vael/shared";
import { createPrefixedId, VaelError } from "@vael/shared";
import { and, asc, eq, inArray, isNull, lte } from "drizzle-orm";
import {
  classifyAttachmentKind,
  extractTextAttachmentStats,
  extractTextAttachmentStatsFromSample,
  isTextLikeAttachment,
  normalizeAttachmentMimeType,
  ORPHAN_ATTACHMENT_TTL_MS,
  sanitizeAttachmentFilename,
  TEXT_STATS_MAX_SAMPLE_BYTES,
} from "../attachments.js";
import { attachments } from "../db/index.js";
import { ControlPlaneService } from "./base.js";

function isReadableWebStream(
  input: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
): input is ReadableStream<Uint8Array> {
  return typeof (input as ReadableStream<Uint8Array>).getReader === "function";
}

async function* iterateStreamChunks(
  stream: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  if (isReadableWebStream(stream)) {
    const reader = stream.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          yield value;
        }
      }
    } finally {
      reader.releaseLock();
    }
    return;
  }
  for await (const chunk of stream) {
    if (chunk && chunk.byteLength > 0) {
      yield chunk;
    }
  }
}

export class AttachmentService extends ControlPlaneService {
  // --- Attachments (Streaming Binary Upload + Workspace Materialization) ---

  private getAttachmentsStorageDir(): string {
    return path.resolve(this.ctx.dataDir, "attachments");
  }

  getMaxAttachmentBytes(): number {
    const maxMb = this.services.agents.getSettings().maxAttachmentSizeMb;
    return maxMb * 1024 * 1024;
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

  async createAttachment(input: {
    buffer: Buffer;
    name?: string;
    mimeType?: string;
    source?: AttachmentSource;
    maxBytes?: number;
  }): Promise<AttachmentRecord> {
    const maxBytes = input.maxBytes ?? this.getMaxAttachmentBytes();
    if (input.buffer.byteLength === 0) {
      throw new VaelError("VALIDATION_ERROR", "Attachment cannot be empty");
    }
    if (input.buffer.byteLength > maxBytes) {
      const limitMb = Math.round(maxBytes / (1024 * 1024));
      throw new VaelError(
        "VALIDATION_ERROR",
        `Attachment exceeds maximum size of ${limitMb} MB (${(input.buffer.byteLength / (1024 * 1024)).toFixed(1)} MB provided)`,
        undefined,
        { key: "errors.attachment.sizeExceeded", params: { maxMb: limitMb } },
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

    // Opportunistically clean up expired abandoned uploads in the background
    void this.pruneOrphanAttachments().catch(() => {});

    return this.getAttachment(id);
  }

  /**
   * Stream an attachment directly to disk while computing SHA-256 and enforcing the
   * configured size cap in O(1) memory (only sampling up to 2 MiB for text stats).
   */
  async createAttachmentFromStream(
    input: {
      stream: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>;
      name?: string;
      mimeType?: string;
      source?: AttachmentSource;
      maxBytes?: number;
    },
    afterInsertInTx?: (id: string) => void,
  ): Promise<AttachmentRecord> {
    const maxBytes = input.maxBytes ?? this.getMaxAttachmentBytes();
    const limitMb = Math.round(maxBytes / (1024 * 1024));
    const source: AttachmentSource = input.source ?? "upload";
    const mimeType = normalizeAttachmentMimeType(input.mimeType, input.name ?? "");
    const safeName = sanitizeAttachmentFilename(input.name, mimeType, source);
    const kind = classifyAttachmentKind(mimeType);
    const id = createPrefixedId("att");
    const storageRelPath = id;
    const storageDir = this.getAttachmentsStorageDir();
    await mkdir(storageDir, { recursive: true });
    const fullPath = this.resolveAttachmentStoragePath(storageRelPath);
    const tmpPath = `${fullPath}.uploading-${process.pid}-${Date.now()}`;

    const hash = crypto.createHash("sha256");
    const collectTextSample = isTextLikeAttachment(mimeType, source);
    const sampleChunks: Buffer[] = [];
    let sampleBytes = 0;
    let totalBytes = 0;

    const writer = createWriteStream(tmpPath);
    let writerError: Error | null = null;
    writer.on("error", (err) => {
      writerError = err;
    });

    const writeChunk = async (buf: Buffer): Promise<void> => {
      if (writerError) throw writerError;
      if (!writer.write(buf)) {
        await new Promise<void>((resolve, reject) => {
          const onDrain = () => {
            cleanup();
            resolve();
          };
          const onErr = (err: Error) => {
            cleanup();
            reject(err);
          };
          const cleanup = () => {
            writer.off("drain", onDrain);
            writer.off("error", onErr);
          };
          writer.on("drain", onDrain);
          writer.on("error", onErr);
        });
      }
    };

    try {
      for await (const rawChunk of iterateStreamChunks(input.stream)) {
        const buf = Buffer.isBuffer(rawChunk)
          ? rawChunk
          : Buffer.from(rawChunk.buffer, rawChunk.byteOffset, rawChunk.byteLength);
        totalBytes += buf.byteLength;
        if (totalBytes > maxBytes) {
          throw new VaelError(
            "VALIDATION_ERROR",
            `Attachment exceeds maximum size of ${limitMb} MB`,
          );
        }
        hash.update(buf);
        if (collectTextSample && sampleBytes < TEXT_STATS_MAX_SAMPLE_BYTES) {
          const remaining = TEXT_STATS_MAX_SAMPLE_BYTES - sampleBytes;
          const slice = buf.byteLength <= remaining ? buf : buf.subarray(0, remaining);
          sampleChunks.push(Buffer.from(slice));
          sampleBytes += slice.byteLength;
        }
        await writeChunk(buf);
      }

      if (totalBytes === 0) {
        throw new VaelError("VALIDATION_ERROR", "Attachment cannot be empty");
      }

      await new Promise<void>((resolve, reject) => {
        writer.once("error", reject);
        writer.end(() => resolve());
      });

      await rename(tmpPath, fullPath);
    } catch (err) {
      writer.destroy();
      await unlink(tmpPath).catch(() => {});
      throw err;
    }

    const sha256 = hash.digest("hex");
    const sampleBuffer = sampleChunks.length > 0 ? Buffer.concat(sampleChunks) : Buffer.alloc(0);
    const { lineCount, previewText } = extractTextAttachmentStatsFromSample(
      sampleBuffer,
      totalBytes,
      mimeType,
      source,
    );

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
            sizeBytes: totalBytes,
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

  async openAttachmentFile(
    attachmentId: string,
    options?: { requiredTaskId?: string },
  ): Promise<{ record: AttachmentRecord; filePath: string; sizeBytes: number }> {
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
    const filePath = this.resolveAttachmentStoragePath(row.storageRelPath);
    try {
      const info = await stat(filePath);
      if (!info.isFile()) {
        throw new Error("Not a regular file");
      }
      return {
        record: this.mapAttachmentRow(row),
        filePath,
        sizeBytes: info.size,
      };
    } catch {
      throw new VaelError("NOT_FOUND", `Attachment file for '${attachmentId}' is missing on disk`);
    }
  }

  async readAttachmentContent(
    attachmentId: string,
    options?: { requiredTaskId?: string },
  ): Promise<{ record: AttachmentRecord; buffer: Buffer }> {
    const { record, filePath } = await this.openAttachmentFile(attachmentId, options);
    try {
      const buffer = await readFile(filePath);
      return { record, buffer };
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

  async discardAttachmentsBatch(
    ids: readonly string[],
  ): Promise<{ removedIds: string[]; skippedIds: string[] }> {
    const uniqueIds = [...new Set(ids.filter((id) => id.length > 0))];
    if (uniqueIds.length === 0) {
      return { removedIds: [], skippedIds: [] };
    }
    const rows = this.ctx.db
      .select()
      .from(attachments)
      .where(inArray(attachments.id, uniqueIds))
      .all();

    const removable = rows.filter((row) => row.taskId === null && row.runId === null);
    const removedIds = removable.map((row) => row.id);
    const removedSet = new Set(removedIds);
    const skippedIds = uniqueIds.filter((id) => !removedSet.has(id));

    if (removedIds.length > 0) {
      this.ctx.db.delete(attachments).where(inArray(attachments.id, removedIds)).run();
      await Promise.all(
        removable.map((row) =>
          unlink(this.resolveAttachmentStoragePath(row.storageRelPath)).catch(() => {}),
        ),
      );
    }

    return { removedIds, skippedIds };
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
