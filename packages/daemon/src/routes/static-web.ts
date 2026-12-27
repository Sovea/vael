import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { BRAND } from "@vael/shared";
import type { Hono } from "hono";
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

/**
 * Registers same-origin static hosting and SPA fallback for `packages/web/dist`.
 * Must be registered last so API routes take precedence.
 */
export function registerStaticWebRoutes(app: Hono, ctx: ServerRouteContext): void {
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
    const isReadableFile = (p: string): boolean => {
      try {
        return statSync(p).isFile();
      } catch {
        return false;
      }
    };

    let candidate = isRootAppleTouchIconProbe
      ? path.resolve(resolvedRoot, "icons/apple-touch-icon-v4.png")
      : path.resolve(resolvedRoot, relPath);
    if (
      (candidate !== resolvedRoot && !candidate.startsWith(`${resolvedRoot}${path.sep}`)) ||
      !isReadableFile(candidate)
    ) {
      // Never serve HTML for missing static image/icon probes
      if (/\.(?:png|ico|svg|jpg|jpeg|webp|gif|avif|webmanifest)$/i.test(relPath)) {
        return c.text("Not found", 404);
      }
      candidate = path.join(resolvedRoot, "index.html");
    }

    if (!isReadableFile(candidate)) {
      return c.text("index.html not found", 404);
    }
    const ext = path.extname(candidate).toLowerCase();
    const base = path.basename(candidate);
    const body = await readFile(candidate);
    const headers: Record<string, string> = {
      "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
    };
    if (base === "sw.js") {
      headers["Cache-Control"] = "no-cache, no-store, must-revalidate";
      headers["Service-Worker-Allowed"] = "/";
    } else if (
      base === "manifest.webmanifest" ||
      base === "index.html" ||
      relPath.startsWith("icons/") ||
      isRootAppleTouchIconProbe
    ) {
      headers["Cache-Control"] = "no-cache";
    }
    return c.body(body, 200, headers);
  });
}
