import { BRAND } from "@vael/shared";
import { APP_SCHEMA, APP_SCHEMA_HOST, type AppSchemaHost } from "../constants/window.js";

export function getAppSchemaUrl(host: AppSchemaHost, pathname: string): string {
  const cleanPath = pathname.replace(/^\/+/, "");
  return `${APP_SCHEMA}://${host}/${cleanPath}`;
}

export function getAppPageUrl(pathname = "index.html"): string {
  return getAppSchemaUrl(APP_SCHEMA_HOST.PAGE, pathname);
}

function shouldDefaultToHttp(hostAndRest: string): boolean {
  const authority = hostAndRest.split(/[/?#]/, 1)[0]?.trim() ?? "";
  if (!authority) return true;
  // IPv6 literal (`[::1]` or `[::1]:7420`)
  if (authority.startsWith("[")) return true;
  // Explicit port (e.g. `192.168.1.20:7420`, `box.ts.net:7420`)
  if (/:\d+$/.test(authority)) return true;
  const host = authority.toLowerCase();
  if (host === "localhost") return true;
  // IPv4 literal
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return true;
  // Single-label local hostname without dot (e.g. `mac-mini`)
  if (!host.includes(".")) return true;
  // Local/private mDNS & LAN suffixes
  if (
    host.endsWith(".local") ||
    host.endsWith(".lan") ||
    host.endsWith(".internal") ||
    host.endsWith(".home") ||
    host.endsWith(".home.arpa")
  ) {
    return true;
  }
  // Public FQDN without explicit port (e.g. `vael-cael.sovea.top`, `box.ts.net`) defaults to HTTPS.
  return false;
}

/**
 * Normalizes a user-supplied Hub URL (`http://` or `https://`), stripping trailing slashes,
 * query strings, and fragments so origin matching and persistence stay canonical.
 *
 * Bare public FQDNs without a scheme or explicit port default to `https://`, while loopback,
 * IP literals, `.local`/LAN hostnames, and explicit-port targets default to `http://`.
 */
export function normalizeHubUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const hasScheme = /^https?:\/\//i.test(trimmed);
  if (!hasScheme && /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    return null;
  }
  const withScheme = hasScheme
    ? trimmed
    : `${shouldDefaultToHttp(trimmed) ? "http" : "https"}://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (!parsed.hostname) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Returns a deterministic Electron persistent session partition name for a registered Hub ID.
 * Isolating cookies, storage, and custom proxy headers per Hub prevents cross-Hub session bleed.
 */
export function hubPartitionName(hubId: string): string {
  const safe = hubId.trim().replace(/[^a-zA-Z0-9_-]/g, "_");
  return `persist:vael-hub-${safe || "default"}`;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Strips Electron and branded app tokens from a Chromium user-agent string so strict OAuth IdPs
 * (e.g. Google Sign-In behind Cloudflare Access / OAuth2-Proxy) do not reject the sign-in flow.
 */
export function sanitizeAuthUserAgent(rawUa: string, brandName = BRAND.name): string {
  const brandTokens = new Set<string>(["Electron", "Vael"]);
  const trimmedName = brandName.trim();
  if (trimmedName) {
    brandTokens.add(trimmedName);
    brandTokens.add(trimmedName.replace(/\s+/g, ""));
  }
  const tokenPattern = [...brandTokens].map(escapeRegExp).join("|");
  return rawUa
    .replace(new RegExp(`\\s+(?:${tokenPattern})/[^\\s]+`, "gi"), "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

export function extractOrigin(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === `${APP_SCHEMA}:`) {
      return `${APP_SCHEMA}://${parsed.host}`;
    }
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.origin;
    }
    return null;
  } catch {
    return null;
  }
}

export function isAllowedExternalNavigationUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:"
    );
  } catch {
    return false;
  }
}
