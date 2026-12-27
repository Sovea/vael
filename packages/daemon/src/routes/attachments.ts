import {
  AttachmentSourceSchema,
  BatchDiscardAttachmentsInputSchema,
  VaelError,
} from "@vael/shared";
import type { Hono } from "hono";
import { isInlineSafeMimeType } from "../attachments.js";
import type { VaelControlPlane } from "../control-plane.js";
import {
  buildSafeContentDisposition,
  type ServerRouteContext,
  streamAttachmentResponse,
} from "./context.js";

/**
 * Registers streaming binary attachment upload, batch discard, and range-aware serving routes.
 */
export function registerAttachmentRoutes(app: Hono, ctx: ServerRouteContext): void {
  app.post("/api/attachments", async (c) => {
    const maxSizeMb = ctx.controlPlane.getSettings().maxAttachmentSizeMb;
    const maxBytes = maxSizeMb * 1024 * 1024;
    const contentLengthHeader = c.req.header("content-length");
    if (contentLengthHeader) {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > maxBytes + 1024 * 1024) {
        throw new VaelError(
          "VALIDATION_ERROR",
          `Attachment payload exceeds maximum size of ${maxSizeMb} MB`,
        );
      }
    }

    const contentType = (c.req.header("content-type") ?? "").toLowerCase();
    let attachment: Awaited<ReturnType<VaelControlPlane["createAttachmentFromStream"]>>;

    if (contentType.includes("multipart/form-data")) {
      const form = await c.req.formData();
      const fileEntry = form.get("file");
      if (!fileEntry || typeof fileEntry === "string") {
        throw new VaelError("VALIDATION_ERROR", "Multipart upload must include a 'file' field");
      }
      const nameField = form.get("name");
      const rawName =
        typeof nameField === "string" && nameField.trim() ? nameField : fileEntry.name;
      const rawMime = fileEntry.type || undefined;
      const sourceField = form.get("source");
      const rawSource = typeof sourceField === "string" ? sourceField : undefined;
      const parsedSource = rawSource ? AttachmentSourceSchema.parse(rawSource) : "upload";
      attachment = await ctx.controlPlane.createAttachmentFromStream({
        stream: fileEntry.stream(),
        name: rawName,
        mimeType: rawMime,
        source: parsedSource,
        maxBytes,
      });
    } else {
      let rawName: string | undefined;
      const encodedHeaderName = c.req.header("x-vael-filename");
      if (encodedHeaderName) {
        try {
          rawName = decodeURIComponent(encodedHeaderName);
        } catch {
          rawName = encodedHeaderName;
        }
      } else {
        rawName = c.req.query("name") || undefined;
      }
      const rawMime = contentType || c.req.query("mimeType") || undefined;
      const rawSource = c.req.header("x-vael-source") || c.req.query("source") || undefined;
      const parsedSource = rawSource ? AttachmentSourceSchema.parse(rawSource) : "upload";
      const bodyStream = c.req.raw.body;
      if (!bodyStream) {
        throw new VaelError("VALIDATION_ERROR", "Attachment cannot be empty");
      }
      attachment = await ctx.controlPlane.createAttachmentFromStream({
        stream: bodyStream,
        name: rawName,
        mimeType: rawMime,
        source: parsedSource,
        maxBytes,
      });
    }

    return c.json({ attachment }, 201);
  });

  app.post("/api/attachments/batch-discard", async (c) => {
    const body = BatchDiscardAttachmentsInputSchema.parse(await c.req.json());
    const result = await ctx.controlPlane.discardAttachmentsBatch(body.ids);
    return c.json(result);
  });

  app.get("/api/attachments/:id", async (c) => {
    const { record, filePath, sizeBytes } = await ctx.controlPlane.openAttachmentFile(
      c.req.param("id"),
    );
    const forceDownload = c.req.query("download") === "1" || c.req.query("download") === "true";
    const inline = !forceDownload && isInlineSafeMimeType(record.mimeType);
    return streamAttachmentResponse(filePath, sizeBytes, c.req.header("range"), {
      "Content-Type": record.mimeType || "application/octet-stream",
      "X-Content-Type-Options": "nosniff",
      "Content-Disposition": buildSafeContentDisposition(
        inline ? "inline" : "attachment",
        record.name,
      ),
      "Cache-Control": "private, max-age=3600",
    });
  });

  app.delete("/api/attachments/:id", async (c) => {
    const result = await ctx.controlPlane.discardAttachment(c.req.param("id"));
    return c.json(result);
  });
}
