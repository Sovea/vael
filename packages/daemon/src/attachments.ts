import path from "node:path";
import {
  type AttachmentKind,
  type AttachmentSource,
  DEFAULT_MAX_ATTACHMENT_SIZE_MB,
  DEFAULT_MAX_ATTACHMENTS_PER_TURN,
} from "@vael/shared";

export const MAX_ATTACHMENT_BYTES = DEFAULT_MAX_ATTACHMENT_SIZE_MB * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_RUN = DEFAULT_MAX_ATTACHMENTS_PER_TURN;
export const TEXT_STATS_MAX_SAMPLE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const ATTACHMENT_WORKSPACE_SUBDIR = ".vael/attachments";
export const ORPHAN_ATTACHMENT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

const EXT_BY_MIME: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/jpg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/svg+xml": ".svg",
  "image/avif": ".avif",
  "image/bmp": ".bmp",
  "text/plain": ".txt",
  "text/markdown": ".md",
  "text/csv": ".csv",
  "text/html": ".html",
  "text/css": ".css",
  "application/json": ".json",
  "application/pdf": ".pdf",
  "application/zip": ".zip",
  "application/xml": ".xml",
  "application/yaml": ".yaml",
};

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".toml": "text/plain",
  ".xml": "application/xml",
  ".html": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".ts": "text/typescript",
  ".tsx": "text/typescript",
  ".jsx": "text/javascript",
  ".py": "text/x-python",
  ".rs": "text/x-rust",
  ".go": "text/x-go",
  ".sh": "text/x-shellscript",
  ".sql": "text/x-sql",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
};

export function normalizeAttachmentMimeType(rawMime: string | undefined, filename: string): string {
  const cleaned = (rawMime ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (cleaned && cleaned !== "application/octet-stream") {
    return cleaned;
  }
  const ext = path.extname(filename).toLowerCase();
  if (ext && MIME_BY_EXT[ext]) {
    return MIME_BY_EXT[ext];
  }
  return cleaned || "application/octet-stream";
}

export function classifyAttachmentKind(mimeType: string): AttachmentKind {
  return mimeType.startsWith("image/") ? "image" : "file";
}

export function sanitizeAttachmentFilename(
  rawName: string | undefined,
  mimeType: string,
  source: AttachmentSource,
): string {
  const base = path.basename((rawName ?? "").trim()).replace(/[\r\n\t\0]/g, "");
  const fallbackExt = EXT_BY_MIME[mimeType] ?? (source === "pasted_text" ? ".txt" : "");
  const fallbackStem =
    source === "pasted_text"
      ? "pasted-text"
      : mimeType.startsWith("image/")
        ? "pasted-image"
        : "attachment";

  if (!base || base === "." || base === "..") {
    return `${fallbackStem}${fallbackExt}`;
  }

  // Strip unsafe filesystem characters while preserving readable dots/hyphens/underscores
  const sanitized = base
    .replace(/[<>:"/\\|?*]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^\.+/, "")
    .slice(0, 80);

  if (!sanitized) {
    return `${fallbackStem}${fallbackExt}`;
  }

  if (!path.extname(sanitized) && fallbackExt) {
    return `${sanitized}${fallbackExt}`;
  }
  return sanitized;
}

export function buildWorkspaceAttachmentRelPath(attachmentId: string, safeName: string): string {
  const shortPrefix = attachmentId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 14);
  return `${ATTACHMENT_WORKSPACE_SUBDIR}/${shortPrefix}-${safeName}`;
}

export function isTextLikeAttachment(mimeType: string, source: AttachmentSource): boolean {
  if (source === "pasted_text") return true;
  if (mimeType.startsWith("text/")) return true;
  return (
    mimeType === "application/json" ||
    mimeType === "application/xml" ||
    mimeType === "application/yaml" ||
    mimeType === "application/x-yaml"
  );
}

export function extractTextAttachmentStatsFromSample(
  sample: Buffer,
  totalBytes: number,
  mimeType: string,
  source: AttachmentSource,
): { lineCount: number | null; previewText: string | null } {
  if (!isTextLikeAttachment(mimeType, source)) {
    return { lineCount: null, previewText: null };
  }
  // Avoid decoding massive multi-MB files synchronously just for a small preview
  if (totalBytes > TEXT_STATS_MAX_SAMPLE_BYTES || sample.byteLength < totalBytes) {
    const head = sample.subarray(0, 512).toString("utf8").replace(/\0/g, "");
    const preview = head
      .split(/\r?\n/)
      .map((line) => line.trimEnd())
      .filter((line) => line.length > 0)
      .slice(0, 3)
      .join("\n")
      .slice(0, 220);
    return { lineCount: null, previewText: preview || null };
  }
  const text = sample.toString("utf8");
  const lines = text.length === 0 ? [] : text.split(/\r?\n/);
  const preview = lines
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
    .slice(0, 3)
    .join("\n")
    .slice(0, 220);
  return {
    lineCount: lines.length,
    previewText: preview || null,
  };
}

export function extractTextAttachmentStats(
  buffer: Buffer,
  mimeType: string,
  source: AttachmentSource,
): { lineCount: number | null; previewText: string | null } {
  return extractTextAttachmentStatsFromSample(buffer, buffer.byteLength, mimeType, source);
}

export type ParsedByteRange =
  | { kind: "valid"; start: number; end: number }
  | { kind: "unsatisfiable" };

/**
 * Parse a single HTTP `Range: bytes=start-end` header against a file of `totalBytes`.
 * Returns `null` when the header is missing or syntactically non-bytes (caller serves full 200).
 */
export function parseByteRangeHeader(
  rangeHeader: string | undefined,
  totalBytes: number,
): ParsedByteRange | null {
  if (!rangeHeader) return null;
  const trimmed = rangeHeader.trim();
  if (!trimmed.toLowerCase().startsWith("bytes=")) return null;
  const spec = trimmed.slice("bytes=".length).trim();
  // Multi-range requests fall back to full 200 response
  if (!spec || spec.includes(",")) return null;
  if (totalBytes <= 0) return { kind: "unsatisfiable" };

  const dashIdx = spec.indexOf("-");
  if (dashIdx < 0) return null;
  const startRaw = spec.slice(0, dashIdx).trim();
  const endRaw = spec.slice(dashIdx + 1).trim();

  if (startRaw === "" && endRaw === "") return null;

  if (startRaw === "") {
    // Suffix byte-range: bytes=-500
    const suffixLen = Number(endRaw);
    if (!Number.isInteger(suffixLen) || suffixLen <= 0) {
      return { kind: "unsatisfiable" };
    }
    const start = Math.max(0, totalBytes - suffixLen);
    return { kind: "valid", start, end: totalBytes - 1 };
  }

  const start = Number(startRaw);
  if (!Number.isInteger(start) || start < 0 || start >= totalBytes) {
    return { kind: "unsatisfiable" };
  }

  if (endRaw === "") {
    return { kind: "valid", start, end: totalBytes - 1 };
  }

  const end = Number(endRaw);
  if (!Number.isInteger(end) || end < start) {
    return { kind: "unsatisfiable" };
  }

  return { kind: "valid", start, end: Math.min(end, totalBytes - 1) };
}

export function isInlineSafeMimeType(mimeType: string): boolean {
  // Never serve SVG or HTML inline from the daemon origin to prevent stored XSS
  if (mimeType === "image/svg+xml" || mimeType === "text/html") {
    return false;
  }
  return (
    mimeType.startsWith("image/") ||
    mimeType.startsWith("video/") ||
    mimeType.startsWith("audio/") ||
    mimeType === "application/pdf" ||
    mimeType.startsWith("text/") ||
    mimeType === "application/json"
  );
}
