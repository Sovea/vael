import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { BRAND } from "@vael/shared";
import type { Hono } from "hono";
import {
  compressBuffer,
  isCompressibleContentType,
  negotiateEncoding,
  type SupportedEncoding,
} from "../http-compression.js";
import type { ServerRouteContext } from "./context.js";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
};

interface CachedStaticAsset {
  mtimeMs: number;
  size: number;
  etag: string;
  raw: Buffer;
  encoded: Partial<Record<SupportedEncoding, Buffer>>;
}

const MAX_STATIC_CACHE_ENTRIES = 64;
const MAX_STATIC_CACHE_FILE_BYTES = 8 * 1024 * 1024;

function etagMatches(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const normalizedTarget = etag.replace(/^W\//, "");
  return ifNoneMatch.split(",").some((candidate) => {
    const trimmed = candidate.trim();
    return trimmed === "*" || trimmed.replace(/^W\//, "") === normalizedTarget;
  });
}

/**
 * Registers same-origin static hosting and SPA fallback for `packages/web/dist`.
 * Must be registered last so API routes take precedence.
 */
export function registerStaticWebRoutes(app: Hono, ctx: ServerRouteContext): void {
  const assetCache = new Map<string, CachedStaticAsset>();

  const loadAsset = async (
    filePath: string,
    mtimeMs: number,
    size: number,
  ): Promise<CachedStaticAsset> => {
    const existing = assetCache.get(filePath);
    if (existing && existing.mtimeMs === mtimeMs && existing.size === size) {
      return existing;
    }
    const raw = await readFile(filePath);
    const entry: CachedStaticAsset = {
      mtimeMs,
      size,
      etag: `W/"${size.toString(16)}-${Math.trunc(mtimeMs).toString(16)}"`,
      raw,
      encoded: {},
    };
    if (size <= MAX_STATIC_CACHE_FILE_BYTES) {
      if (assetCache.size >= MAX_STATIC_CACHE_ENTRIES) {
        const oldestKey = assetCache.keys().next().value;
        if (oldestKey !== undefined) assetCache.delete(oldestKey);
      }
      assetCache.set(filePath, entry);
    }
    return entry;
  };

  app.get("*", async (c) => {
    if (c.req.path.startsWith("/api/") || c.req.path.startsWith("/ws/")) {
      return c.json({ error: { code: "NOT_FOUND", message: "Endpoint not found" } }, 404);
    }
    if (!ctx.webDistDir || !existsSync(ctx.webDistDir)) {
      return c.text(`${BRAND.name} Web UI not built yet. Run \`pnpm build:web\`.`, 404);
    }

    const relPath = c.req.path === "/" ? "index.html" : c.req.path.replace(/^\/+/, "");
    const resolvedRoot = path.resolve(ctx.webDistDir);

    // Serve any root-level iOS apple-touch-icon probe (e.g. /apple-touch-icon-180x180-precomposed.png)
    // directly with the real PNG instead of falling through to SPA index.html.
    const isRootAppleTouchIconProbe = /^apple-touch-icon(?:-[a-z0-9x]+)*\.png$/i.test(relPath);
    const statFile = (p: string): { mtimeMs: number; size: number } | null => {
      try {
        const st = statSync(p);
        return st.isFile() ? { mtimeMs: st.mtimeMs, size: st.size } : null;
      } catch {
        return null;
      }
    };

    let candidate = isRootAppleTouchIconProbe
      ? path.resolve(resolvedRoot, "icons/apple-touch-icon-v4.png")
      : path.resolve(resolvedRoot, relPath);
    let candidateStat =
      candidate === resolvedRoot || candidate.startsWith(`${resolvedRoot}${path.sep}`)
        ? statFile(candidate)
        : null;

    if (!candidateStat) {
      // Never serve HTML for missing static image/icon probes
      if (/\.(?:png|ico|svg|jpg|jpeg|webp|gif|avif|webmanifest)$/i.test(relPath)) {
        return c.text("Not found", 404);
      }
      candidate = path.join(resolvedRoot, "index.html");
      candidateStat = statFile(candidate);
    }

    if (!candidateStat) {
      return c.text("index.html not found", 404);
    }
    const ext = path.extname(candidate).toLowerCase();
    const base = path.basename(candidate);
    const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
    const asset = await loadAsset(candidate, candidateStat.mtimeMs, candidateStat.size);

    const headers: Record<string, string> = {
      "Content-Type": contentType,
      ETag: asset.etag,
    };
    const isHashedViteAsset =
      relPath.startsWith("assets/") && candidate === path.resolve(resolvedRoot, relPath);
    if (base === "sw.js") {
      headers["Cache-Control"] = "no-cache, no-store, must-revalidate";
      headers["Service-Worker-Allowed"] = "/";
    } else if (isHashedViteAsset) {
      // Vite emits content-hashed filenames under /assets/*, safe to cache immutably.
      headers["Cache-Control"] = "public, max-age=31536000, immutable";
    } else if (
      base === "manifest.webmanifest" ||
      base === "index.html" ||
      relPath.startsWith("icons/") ||
      isRootAppleTouchIconProbe
    ) {
      headers["Cache-Control"] = "no-cache";
    }

    if (etagMatches(c.req.header("if-none-match"), asset.etag)) {
      return new Response(null, { status: 304, headers });
    }

    // Pre-compress and cache text/JS/CSS assets once per file revision so hot loads
    // neither re-read disk nor re-compress multi-MB bundles on every request.
    if (isCompressibleContentType(contentType) && asset.raw.byteLength >= 1024) {
      headers.Vary = "Accept-Encoding";
      const encoding = negotiateEncoding(c.req.header("accept-encoding"));
      if (encoding) {
        let compressed = asset.encoded[encoding];
        if (!compressed) {
          compressed = await compressBuffer(asset.raw, encoding);
          asset.encoded[encoding] = compressed;
        }
        if (compressed.byteLength < asset.raw.byteLength) {
          headers["Content-Encoding"] = encoding;
          headers["Content-Length"] = String(compressed.byteLength);
          return new Response(new Uint8Array(compressed), { status: 200, headers });
        }
      }
    }

    headers["Content-Length"] = String(asset.raw.byteLength);
    return new Response(new Uint8Array(asset.raw), { status: 200, headers });
  });
}
