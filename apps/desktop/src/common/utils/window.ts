import { APP_SCHEMA, APP_SCHEMA_HOST, type AppSchemaHost } from "../constants/window.js";

export function getAppSchemaUrl(host: AppSchemaHost, pathname: string): string {
  const cleanPath = pathname.replace(/^\/+/, "");
  return `${APP_SCHEMA}://${host}/${cleanPath}`;
}

export function getAppPageUrl(pathname = "index.html"): string {
  return getAppSchemaUrl(APP_SCHEMA_HOST.PAGE, pathname);
}

/**
 * Normalizes a user-supplied Hub URL (`http://` or `https://`), stripping trailing slashes,
 * query strings, and fragments so origin matching and persistence stay canonical.
 */
export function normalizeHubUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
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
