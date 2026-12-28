import { promisify } from "node:util";
import { brotliCompress, gzip, constants as zlibConstants } from "node:zlib";
import type { MiddlewareHandler } from "hono";

const gzipAsync = promisify(gzip);
const brotliAsync = promisify(brotliCompress);

const MIN_COMPRESS_BYTES = 1024;

export type SupportedEncoding = "br" | "gzip";

const COMPRESSIBLE_MIME_PREFIXES = [
  "application/json",
  "application/javascript",
  "application/manifest+json",
  "application/xml",
  "application/xhtml+xml",
  "image/svg+xml",
];

/** Returns true when a response Content-Type benefits from gzip/brotli compression. */
export function isCompressibleContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  const normalized = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!normalized || normalized === "text/event-stream") return false;
  if (normalized.startsWith("text/")) return true;
  if (normalized.endsWith("+json") || normalized.endsWith("+xml")) return true;
  return COMPRESSIBLE_MIME_PREFIXES.includes(normalized);
}

/**
 * Selects the best supported encoding (`br` preferred over `gzip`) from an HTTP
 * `Accept-Encoding` header while respecting explicit `q=0` rejections.
 */
export function negotiateEncoding(acceptEncoding: string | undefined): SupportedEncoding | null {
  if (!acceptEncoding) return null;
  let brQ = 0;
  let gzipQ = 0;
  let wildcardQ = 0;

  for (const part of acceptEncoding.split(",")) {
    const segments = part.trim().split(";");
    const token = segments[0]?.trim().toLowerCase();
    if (!token) continue;
    let q = 1;
    for (let i = 1; i < segments.length; i += 1) {
      const param = segments[i]?.trim().toLowerCase();
      if (param?.startsWith("q=")) {
        const parsed = Number.parseFloat(param.slice(2));
        if (Number.isFinite(parsed)) {
          q = Math.max(0, Math.min(1, parsed));
        }
      }
    }
    if (token === "br") brQ = q;
    else if (token === "gzip") gzipQ = q;
    else if (token === "*") wildcardQ = q;
  }

  const effectiveBr =
    brQ > 0 ? brQ : brQ === 0 && acceptEncoding.toLowerCase().includes("br") ? 0 : wildcardQ;
  const effectiveGzip =
    gzipQ > 0
      ? gzipQ
      : gzipQ === 0 && acceptEncoding.toLowerCase().includes("gzip")
        ? 0
        : wildcardQ;

  if (effectiveBr <= 0 && effectiveGzip <= 0) return null;
  if (effectiveBr >= effectiveGzip && effectiveBr > 0) return "br";
  return effectiveGzip > 0 ? "gzip" : null;
}

/** Compresses a buffer asynchronously in libuv's worker pool to avoid blocking the event loop. */
export async function compressBuffer(input: Buffer, encoding: SupportedEncoding): Promise<Buffer> {
  if (encoding === "br") {
    return brotliAsync(input, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
      },
    });
  }
  return gzipAsync(input, { level: 6 });
}

function appendVary(headers: Headers, value: string): void {
  const existing = headers.get("vary");
  if (!existing) {
    headers.set("Vary", value);
    return;
  }
  const tokens = existing.split(",").map((t) => t.trim().toLowerCase());
  if (!tokens.includes(value.toLowerCase())) {
    headers.set("Vary", `${existing}, ${value}`);
  }
}

/**
 * Asynchronous `br`/`gzip` response compression middleware for JSON and text payloads.
 * Intentionally skips small payloads (<1 KB), binary/pre-compressed media, range responses,
 * and streaming endpoints so attachment/file downloads retain exact byte-range semantics.
 */
export function httpCompressionMiddleware(): MiddlewareHandler {
  return async (c, next) => {
    await next();

    if (c.req.method === "HEAD") return;
    const res = c.res;
    if (!res?.body) return;
    if (res.status < 200 || res.status === 204 || res.status === 205 || res.status === 304) {
      return;
    }
    if (res.headers.has("content-encoding") || res.headers.has("content-range")) {
      return;
    }

    const contentType = res.headers.get("content-type");
    if (!isCompressibleContentType(contentType)) return;

    const encoding = negotiateEncoding(c.req.header("accept-encoding"));
    if (!encoding) {
      appendVary(res.headers, "Accept-Encoding");
      return;
    }

    const declaredLength = res.headers.get("content-length");
    if (declaredLength !== null) {
      const len = Number.parseInt(declaredLength, 10);
      if (Number.isFinite(len) && len < MIN_COMPRESS_BYTES) {
        appendVary(res.headers, "Accept-Encoding");
        return;
      }
    }

    const rawBytes = Buffer.from(await res.arrayBuffer());
    if (rawBytes.byteLength < MIN_COMPRESS_BYTES) {
      const passthroughHeaders = new Headers(res.headers);
      appendVary(passthroughHeaders, "Accept-Encoding");
      c.res = new Response(rawBytes, {
        status: res.status,
        statusText: res.statusText,
        headers: passthroughHeaders,
      });
      return;
    }

    const compressed = await compressBuffer(rawBytes, encoding);
    const nextHeaders = new Headers(res.headers);
    appendVary(nextHeaders, "Accept-Encoding");

    if (compressed.byteLength >= rawBytes.byteLength) {
      c.res = new Response(rawBytes, {
        status: res.status,
        statusText: res.statusText,
        headers: nextHeaders,
      });
      return;
    }

    nextHeaders.set("Content-Encoding", encoding);
    nextHeaders.set("Content-Length", String(compressed.byteLength));
    // Strong ETags change when representation encoding changes; weaken if present.
    const etag = nextHeaders.get("etag");
    if (etag && !etag.startsWith("W/")) {
      nextHeaders.set("ETag", `W/${etag}`);
    }

    c.res = new Response(compressed, {
      status: res.status,
      statusText: res.statusText,
      headers: nextHeaders,
    });
  };
}
