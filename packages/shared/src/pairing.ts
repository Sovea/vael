import { BRAND } from "./brand.js";

/**
 * Browser- and Node-safe helpers for machine pairing codes, pairing URIs,
 * and transport security hints.
 */

export const PAIRING_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
export const PAIRING_CODE_LENGTH = 12;
export const DEFAULT_NODE_LISTEN_PORT = BRAND.defaultNodePort;
export const DEFAULT_PAIRING_TTL_MS = 10 * 60 * 1000;

/**
 * Generates a high-entropy, human-readable 12-character pairing code formatted as
 * `XXXX-XXXX-XXXX` (60 bits of entropy using an unambiguous 32-char alphabet).
 */
export function generatePairingCode(): string {
  const bytes = new Uint8Array(PAIRING_CODE_LENGTH);
  globalThis.crypto.getRandomValues(bytes);
  let raw = "";
  for (let i = 0; i < PAIRING_CODE_LENGTH; i += 1) {
    const byte = bytes[i] ?? 0;
    raw += PAIRING_CODE_ALPHABET[byte & 31] ?? "2";
  }
  return formatCanonicalPairingCode(raw);
}

export function formatCanonicalPairingCode(rawAlphaNum: string): string {
  const clean = rawAlphaNum.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const parts: string[] = [];
  for (let i = 0; i < clean.length; i += 4) {
    parts.push(clean.slice(i, i + 4));
  }
  return parts.join("-");
}

function pairingCodePrefixes(): string[] {
  const brandPrefix = BRAND.envPrefix.replace(/_+$/, "").toUpperCase();
  return brandPrefix && brandPrefix !== "VAEL" ? [brandPrefix, "VAEL"] : ["VAEL"];
}

/**
 * Normalizes a user-supplied pairing code (accepts optional `<BRAND>-` or `VAEL-` prefix,
 * spaces, hyphens, and lowercase). Returns canonical `XXXX-XXXX-XXXX` or `null`
 * if the code does not match the expected 12-character format.
 */
export function normalizePairingCode(input: string): string | null {
  let clean = input.trim().toUpperCase();
  for (const prefix of pairingCodePrefixes()) {
    if (clean.startsWith(`${prefix}-`)) {
      clean = clean.slice(prefix.length + 1);
      break;
    }
  }
  clean = clean.replace(/[\s-]+/g, "");
  if (clean.length !== PAIRING_CODE_LENGTH) return null;
  for (const ch of clean) {
    if (!PAIRING_CODE_ALPHABET.includes(ch)) return null;
  }
  return formatCanonicalPairingCode(clean);
}

/**
 * Progressive formatter for interactive text inputs while typing or pasting a code.
 */
export function formatPairingCodeInput(input: string): string {
  let clean = input.trim().toUpperCase();
  for (const prefix of pairingCodePrefixes()) {
    if (clean.startsWith(`${prefix}-`)) {
      clean = clean.slice(prefix.length + 1);
      break;
    }
  }
  clean = clean.replace(/[\s-]+/g, "");
  for (const prefix of pairingCodePrefixes()) {
    if (clean.startsWith(prefix) && clean.length > PAIRING_CODE_LENGTH) {
      clean = clean.slice(prefix.length);
      break;
    }
  }
  clean = clean.replace(/[^23456789ABCDEFGHJKLMNPQRSTUVWXYZ]/g, "").slice(0, PAIRING_CODE_LENGTH);
  return formatCanonicalPairingCode(clean);
}

/**
 * Normalizes a remote node address into an `http://` or `https://` base URL
 * without trailing slash or `/ws/node` suffix.
 */
export function normalizeNodeHttpUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Machine URL is required");
  }
  let candidate = trimmed;
  const pairPrefix = `${BRAND.pairScheme}://`;
  const pairSecurePrefix = `${BRAND.pairScheme}s://`;
  const lower = candidate.toLowerCase();
  if (/^ws:\/\//i.test(candidate)) {
    candidate = `http://${candidate.slice(5)}`;
  } else if (/^wss:\/\//i.test(candidate)) {
    candidate = `https://${candidate.slice(6)}`;
  } else if (lower.startsWith(pairPrefix)) {
    candidate = `http://${candidate.slice(pairPrefix.length)}`;
  } else if (lower.startsWith(pairSecurePrefix)) {
    candidate = `https://${candidate.slice(pairSecurePrefix.length)}`;
  } else if (/^vael-pair:\/\//i.test(candidate)) {
    candidate = `http://${candidate.slice("vael-pair://".length)}`;
  } else if (/^vael-pairs:\/\//i.test(candidate)) {
    candidate = `https://${candidate.slice("vael-pairs://".length)}`;
  } else if (!/^https?:\/\//i.test(candidate)) {
    candidate = `http://${candidate}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid machine URL '${raw}'`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported protocol '${parsed.protocol}'; use http:// or https://`);
  }
  if (!parsed.hostname) {
    throw new Error(`Machine URL '${raw}' is missing a host`);
  }

  const cleanPath = parsed.pathname.replace(/\/ws\/node\/?$/i, "").replace(/\/+$/, "");
  return `${parsed.protocol}//${parsed.host}${cleanPath}`;
}

export function httpUrlToNodeWsUrl(httpBaseUrl: string): string {
  const normalized = normalizeNodeHttpUrl(httpBaseUrl);
  const wsBase = normalized.replace(/^http:\/\//i, "ws://").replace(/^https:\/\//i, "wss://");
  return `${wsBase}/ws/node`;
}

function formatAltEntry(normalizedUrl: string): string {
  return normalizedUrl.startsWith("http://")
    ? normalizedUrl.slice("http://".length)
    : normalizedUrl;
}

/**
 * Builds a single-line pasteable pairing string (`vael-pair://...` or `vael-pairs://...`)
 * containing the primary machine endpoint, optional alternate candidate endpoints (`?alt=...`),
 * and the one-time pairing code.
 */
export function buildPairingUri(
  httpBaseUrl: string,
  code: string,
  alternateUrls?: readonly string[],
): string {
  const normalizedUrl = normalizeNodeHttpUrl(httpBaseUrl);
  const normalizedCode = normalizePairingCode(code) ?? code.trim().toUpperCase();
  const isHttps = normalizedUrl.startsWith("https://");
  const rest = normalizedUrl.replace(/^https?:\/\//i, "");

  const dedupedAlts: string[] = [];
  const seen = new Set<string>([normalizedUrl]);
  for (const rawAlt of alternateUrls ?? []) {
    try {
      const normalizedAlt = normalizeNodeHttpUrl(rawAlt);
      if (seen.has(normalizedAlt)) continue;
      seen.add(normalizedAlt);
      dedupedAlts.push(formatAltEntry(normalizedAlt));
      if (dedupedAlts.length >= 3) break;
    } catch {
      // Skip malformed alternate URLs
    }
  }

  const query = dedupedAlts.length > 0 ? `?alt=${dedupedAlts.join(",")}` : "";
  return `${isHttps ? `${BRAND.pairScheme}s` : BRAND.pairScheme}://${rest}${query}#${normalizedCode}`;
}

export interface ParsedPairingInput {
  url?: string;
  /** Primary URL followed by any deduplicated `?alt=` candidate URLs. */
  urls: string[];
  code?: string;
  matchedCombined: boolean;
}

function parseNodeUrlWithAlternates(raw: string): { url: string; urls: string[] } {
  const primary = normalizeNodeHttpUrl(raw);
  const urls: string[] = [primary];
  const seen = new Set<string>([primary]);

  let candidate = raw.trim();
  const pairPrefix = `${BRAND.pairScheme}://`;
  const pairSecurePrefix = `${BRAND.pairScheme}s://`;
  const lower = candidate.toLowerCase();
  if (/^ws:\/\//i.test(candidate)) {
    candidate = `http://${candidate.slice(5)}`;
  } else if (/^wss:\/\//i.test(candidate)) {
    candidate = `https://${candidate.slice(6)}`;
  } else if (lower.startsWith(pairPrefix)) {
    candidate = `http://${candidate.slice(pairPrefix.length)}`;
  } else if (lower.startsWith(pairSecurePrefix)) {
    candidate = `https://${candidate.slice(pairSecurePrefix.length)}`;
  } else if (/^vael-pair:\/\//i.test(candidate)) {
    candidate = `http://${candidate.slice("vael-pair://".length)}`;
  } else if (/^vael-pairs:\/\//i.test(candidate)) {
    candidate = `https://${candidate.slice("vael-pairs://".length)}`;
  } else if (!/^https?:\/\//i.test(candidate)) {
    candidate = `http://${candidate}`;
  }

  try {
    const parsed = new URL(candidate);
    const altParam = parsed.searchParams.get("alt");
    if (altParam) {
      for (const token of altParam.split(",")) {
        const trimmed = token.trim();
        if (!trimmed) continue;
        try {
          const altUrl = normalizeNodeHttpUrl(trimmed);
          if (!seen.has(altUrl)) {
            seen.add(altUrl);
            urls.push(altUrl);
          }
        } catch {
          // Ignore invalid alt token
        }
      }
    }
  } catch {
    // Primary already parsed cleanly above
  }

  return { url: primary, urls };
}

/**
 * Parses a pasted pairing string, URL+code pair, or single field.
 * Accepts:
 * - `vael-pair://host:7421#XXXX-XXXX-XXXX`
 * - `vael-pair://host:7421?alt=lan:7421,other:7421#XXXX-XXXX-XXXX`
 * - `vael-pairs://host:7421#XXXX-XXXX-XXXX`
 * - `https://host:7421#XXXX-XXXX-XXXX`
 * - `http://host:7421 XXXX-XXXX-XXXX` (whitespace or newline separated)
 */
export function parsePairingInput(raw: string): ParsedPairingInput {
  const trimmed = raw.trim();
  if (!trimmed) return { urls: [], matchedCombined: false };

  // URI with fragment `#CODE`
  const hashIdx = trimmed.indexOf("#");
  if (hashIdx > 0 && hashIdx < trimmed.length - 1) {
    const left = trimmed.slice(0, hashIdx).trim();
    const right = trimmed.slice(hashIdx + 1).trim();
    const code = normalizePairingCode(right);
    if (code) {
      try {
        const { url, urls } = parseNodeUrlWithAlternates(left);
        return { url, urls, code, matchedCombined: true };
      } catch {
        // Fall through
      }
    }
  }

  // Whitespace/newline separated `<url> <code>`
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 2) {
    const first = tokens[0] ?? "";
    const second = tokens[1] ?? "";
    const codeSecond = normalizePairingCode(second);
    if (codeSecond) {
      try {
        const { url, urls } = parseNodeUrlWithAlternates(first);
        return { url, urls, code: codeSecond, matchedCombined: true };
      } catch {
        // Fall through
      }
    }
    const codeFirst = normalizePairingCode(first);
    if (codeFirst) {
      try {
        const { url, urls } = parseNodeUrlWithAlternates(second);
        return { url, urls, code: codeFirst, matchedCombined: true };
      } catch {
        // Fall through
      }
    }
  }

  const directCode = normalizePairingCode(trimmed);
  if (directCode) {
    return { urls: [], code: directCode, matchedCombined: false };
  }

  return { urls: [], matchedCombined: false };
}

function hubHandoffSchemes(): { plain: string; secure: string } {
  return {
    plain: `${BRAND.cli}-handoff`,
    secure: `${BRAND.cli}-handoffs`,
  };
}

function normalizeHubHandoffUrlCandidate(raw: string): string {
  const candidate = raw.trim();
  const { plain, secure } = hubHandoffSchemes();
  const lower = candidate.toLowerCase();
  if (lower.startsWith(`${plain}://`)) {
    return `http://${candidate.slice(plain.length + 3)}`;
  }
  if (lower.startsWith(`${secure}://`)) {
    return `https://${candidate.slice(secure.length + 3)}`;
  }
  if (/^vael-handoff:\/\//i.test(candidate)) {
    return `http://${candidate.slice("vael-handoff://".length)}`;
  }
  if (/^vael-handoffs:\/\//i.test(candidate)) {
    return `https://${candidate.slice("vael-handoffs://".length)}`;
  }
  return candidate;
}

/**
 * Builds a single-line Hub handoff receive URI (`vael-handoff://host:7420?alt=...#XXXX-XXXX-XXXX`
 * or `vael-handoffs://...` for HTTPS) containing the target Hub endpoint(s) and one-time receive code.
 */
export function buildHubHandoffUri(
  httpBaseUrl: string,
  code: string,
  alternateUrls?: readonly string[],
): string {
  const normalizedUrl = normalizeNodeHttpUrl(httpBaseUrl);
  const normalizedCode = normalizePairingCode(code) ?? code.trim().toUpperCase();
  const isHttps = normalizedUrl.startsWith("https://");
  const rest = normalizedUrl.replace(/^https?:\/\//i, "");
  const { plain, secure } = hubHandoffSchemes();

  const dedupedAlts: string[] = [];
  const seen = new Set<string>([normalizedUrl]);
  for (const rawAlt of alternateUrls ?? []) {
    try {
      const normalizedAlt = normalizeNodeHttpUrl(rawAlt);
      if (seen.has(normalizedAlt)) continue;
      seen.add(normalizedAlt);
      dedupedAlts.push(formatAltEntry(normalizedAlt));
      if (dedupedAlts.length >= 3) break;
    } catch {
      // Skip malformed alternate URLs
    }
  }

  const query = dedupedAlts.length > 0 ? `?alt=${dedupedAlts.join(",")}` : "";
  return `${isHttps ? secure : plain}://${rest}${query}#${normalizedCode}`;
}

/**
 * Parses a pasted Hub handoff receive string (`vael-handoff://...#CODE`, `https://...#CODE`,
 * `<url> <code>`, or a single URL / single code).
 */
export function parseHubHandoffInput(raw: string): ParsedPairingInput {
  const trimmed = raw.trim();
  if (!trimmed) return { urls: [], matchedCombined: false };

  const hashIdx = trimmed.indexOf("#");
  if (hashIdx > 0 && hashIdx < trimmed.length - 1) {
    const left = normalizeHubHandoffUrlCandidate(trimmed.slice(0, hashIdx));
    const right = trimmed.slice(hashIdx + 1).trim();
    const code = normalizePairingCode(right);
    if (code) {
      try {
        const { url, urls } = parseNodeUrlWithAlternates(left);
        return { url, urls, code, matchedCombined: true };
      } catch {
        // Fall through
      }
    }
  }

  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 2) {
    const first = tokens[0] ?? "";
    const second = tokens[1] ?? "";
    const codeSecond = normalizePairingCode(second);
    if (codeSecond) {
      try {
        const { url, urls } = parseNodeUrlWithAlternates(normalizeHubHandoffUrlCandidate(first));
        return { url, urls, code: codeSecond, matchedCombined: true };
      } catch {
        // Fall through
      }
    }
    const codeFirst = normalizePairingCode(first);
    if (codeFirst) {
      try {
        const { url, urls } = parseNodeUrlWithAlternates(normalizeHubHandoffUrlCandidate(second));
        return { url, urls, code: codeFirst, matchedCombined: true };
      } catch {
        // Fall through
      }
    }
  }

  const directCode = normalizePairingCode(trimmed);
  if (directCode) {
    return { urls: [], code: directCode, matchedCombined: false };
  }

  try {
    const { url, urls } = parseNodeUrlWithAlternates(normalizeHubHandoffUrlCandidate(trimmed));
    return { url, urls, matchedCombined: false };
  } catch {
    return { urls: [], matchedCombined: false };
  }
}

export type TransportSecurityKind = "https" | "loopback" | "tailscale" | "lan_http" | "public_http";

export interface TransportSecurityAssessment {
  kind: TransportSecurityKind;
  encrypted: boolean;
  shouldWarn: boolean;
}

function isTailscaleIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  const c = Number(parts[2]);
  const d = Number(parts[3]);
  if (![a, b, c, d].every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) return false;
  // Carrier-grade NAT range 100.64.0.0/10 used by Tailscale
  return a === 100 && b >= 64 && b <= 127;
}

function isPrivateLanIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  const c = Number(parts[2]);
  const d = Number(parts[3]);
  if (![a, b, c, d].every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) return false;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

/**
 * Classifies whether a machine URL uses an encrypted or private mesh transport.
 * Loopback, HTTPS, and Tailscale (`*.ts.net` / `100.64.0.0/10`) are quiet;
 * plain HTTP over LAN or public addresses triggers a gentle transport hint.
 */
export function assessTransportSecurity(rawUrl: string): TransportSecurityAssessment | null {
  let normalized: string;
  try {
    normalized = normalizeNodeHttpUrl(rawUrl);
  } catch {
    return null;
  }
  const parsed = new URL(normalized);
  if (parsed.protocol === "https:") {
    return { kind: "https", encrypted: true, shouldWarn: false };
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "127.0.0.1" || host === "localhost" || host === "::1") {
    return { kind: "loopback", encrypted: true, shouldWarn: false };
  }
  if (host.endsWith(".ts.net") || isTailscaleIpv4(host)) {
    return { kind: "tailscale", encrypted: true, shouldWarn: false };
  }
  if (isPrivateLanIpv4(host) || host.endsWith(".local")) {
    return { kind: "lan_http", encrypted: false, shouldWarn: true };
  }
  return { kind: "public_http", encrypted: false, shouldWarn: true };
}
