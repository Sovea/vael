import { z } from "zod";

export const SUPPORTED_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks5:", "socks5h:"]);
export const REDACTED_PROXY_PASSWORD = "***";
export const ALWAYS_BYPASS_NO_PROXY = ["127.0.0.1", "localhost", "::1"] as const;
export const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
] as const;

export const NodeProxyModeSchema = z.enum(["system", "direct", "custom"]);
export type NodeProxyMode = z.infer<typeof NodeProxyModeSchema>;

export const NodeProxyConfigSchema = z.object({
  mode: NodeProxyModeSchema.default("system"),
  url: z.string().nullable().default(null),
  noProxy: z.string().nullable().default(null),
  applyToAgents: z.boolean().default(true),
});
export type NodeProxyConfig = z.infer<typeof NodeProxyConfigSchema>;

export const NodeProxyPublicConfigSchema = z.object({
  mode: NodeProxyModeSchema.default("system"),
  url: z.string().nullable().default(null),
  hasCredentials: z.boolean().default(false),
  noProxy: z.string().nullable().default(null),
  applyToAgents: z.boolean().default(true),
});
export type NodeProxyPublicConfig = z.infer<typeof NodeProxyPublicConfigSchema>;

export const NodeProxyConfigInputSchema = z.object({
  mode: NodeProxyModeSchema.optional(),
  url: z.string().nullable().optional(),
  noProxy: z.string().nullable().optional(),
  applyToAgents: z.boolean().optional(),
});
export type NodeProxyConfigInput = z.infer<typeof NodeProxyConfigInputSchema>;

export const NodeProxyTestInputSchema = z.object({
  proxy: NodeProxyConfigInputSchema.optional(),
  targetUrl: z.string().url().optional(),
});
export type NodeProxyTestInput = z.infer<typeof NodeProxyTestInputSchema>;

export const NodeProxyTestResultSchema = z.object({
  ok: z.boolean(),
  targetUrl: z.string(),
  effectiveMode: NodeProxyModeSchema,
  effectiveProxy: z.string().nullable(),
  statusCode: z.number().int().nullable(),
  latencyMs: z.number().int().nonnegative(),
  error: z.string().nullable(),
});
export type NodeProxyTestResult = z.infer<typeof NodeProxyTestResultSchema>;

export function defaultNodeProxyConfig(): NodeProxyConfig {
  return {
    mode: "system",
    url: null,
    noProxy: null,
    applyToAgents: true,
  };
}

export function defaultNodeProxyPublicConfig(): NodeProxyPublicConfig {
  return {
    mode: "system",
    url: null,
    hasCredentials: false,
    noProxy: null,
    applyToAgents: true,
  };
}

/**
 * Validates and normalizes a proxy URL. Accepts http://, https://, socks5://, and socks5h://.
 */
export function normalizeProxyUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Proxy URL cannot be empty");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(
      "Invalid proxy URL. Expected format like http://127.0.0.1:7890 or socks5://127.0.0.1:1080",
    );
  }
  if (!SUPPORTED_PROXY_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(
      `Unsupported proxy protocol '${parsed.protocol}'. Use http://, https://, socks5://, or socks5h://`,
    );
  }
  if (!parsed.hostname) {
    throw new Error("Proxy URL must include a hostname");
  }
  // Remove trailing slash for bare origin URLs (keep custom paths if present)
  const serialized = parsed.toString();
  if (parsed.pathname === "/" && !parsed.search && !parsed.hash && serialized.endsWith("/")) {
    return serialized.slice(0, -1);
  }
  return serialized;
}

/**
 * Masks credentials in a proxy URL before exposing it in API responses, logs, or UI labels.
 */
export function sanitizeProxyUrl(raw: string | null | undefined): {
  displayUrl: string | null;
  hasCredentials: boolean;
} {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) {
    return { displayUrl: null, hasCredentials: false };
  }
  try {
    const parsed = new URL(trimmed);
    const hasCredentials = Boolean(parsed.username || parsed.password);
    if (!hasCredentials) {
      const serialized = parsed.toString();
      const displayUrl =
        parsed.pathname === "/" && !parsed.search && !parsed.hash && serialized.endsWith("/")
          ? serialized.slice(0, -1)
          : serialized;
      return { displayUrl, hasCredentials: false };
    }
    if (parsed.password) {
      parsed.password = REDACTED_PROXY_PASSWORD;
    }
    const serialized = parsed.toString();
    const displayUrl =
      parsed.pathname === "/" && !parsed.search && !parsed.hash && serialized.endsWith("/")
        ? serialized.slice(0, -1)
        : serialized;
    return { displayUrl, hasCredentials: true };
  } catch {
    return { displayUrl: trimmed, hasCredentials: trimmed.includes("@") };
  }
}

export function parseStoredNodeProxyConfig(rawJson: string | null | undefined): NodeProxyConfig {
  if (!rawJson) return defaultNodeProxyConfig();
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    return NodeProxyConfigSchema.parse(parsed);
  } catch {
    return defaultNodeProxyConfig();
  }
}

export function toPublicNodeProxyConfig(config: NodeProxyConfig): NodeProxyPublicConfig {
  const sanitized = sanitizeProxyUrl(config.url);
  return {
    mode: config.mode,
    url: sanitized.displayUrl,
    hasCredentials: sanitized.hasCredentials,
    noProxy: config.noProxy?.trim() || null,
    applyToAgents: config.applyToAgents,
  };
}

/**
 * Merges a partial proxy patch onto an existing stored proxy config while preserving
 * stored credentials if the caller echoed back the redacted display URL.
 */
export function mergeNodeProxyConfig(
  existing: NodeProxyConfig,
  patch: NodeProxyConfigInput,
): NodeProxyConfig {
  const nextMode = patch.mode ?? existing.mode;
  const nextApplyToAgents = patch.applyToAgents ?? existing.applyToAgents;
  const nextNoProxy =
    patch.noProxy !== undefined ? patch.noProxy?.trim() || null : existing.noProxy;

  let nextUrl = existing.url;
  if (patch.url !== undefined) {
    const trimmed = patch.url?.trim() ?? "";
    if (!trimmed) {
      nextUrl = null;
    } else {
      const existingDisplay = sanitizeProxyUrl(existing.url).displayUrl;
      if (existing.url && existingDisplay && trimmed === existingDisplay) {
        nextUrl = existing.url;
      } else {
        nextUrl = normalizeProxyUrl(trimmed);
      }
    }
  }

  if (nextMode === "custom" && !nextUrl) {
    throw new Error("A proxy URL is required when proxy mode is set to 'custom'");
  }

  return {
    mode: nextMode,
    url: nextUrl,
    noProxy: nextNoProxy,
    applyToAgents: nextApplyToAgents,
  };
}

/**
 * Merges comma/whitespace-separated NO_PROXY lists and always guarantees loopback addresses
 * are bypassed so local hub, MCP tunnels, and OAuth loopback callbacks never traverse a proxy.
 */
export function mergeNoProxyList(...lists: Array<string | null | undefined>): string {
  const seen = new Set<string>();
  const ordered: string[] = [];

  const pushEntry = (raw: string) => {
    const cleaned = raw.trim();
    if (!cleaned) return;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    ordered.push(cleaned);
  };

  for (const loopback of ALWAYS_BYPASS_NO_PROXY) {
    pushEntry(loopback);
  }
  for (const list of lists) {
    if (!list) continue;
    for (const part of list.split(/[\s,]+/)) {
      pushEntry(part);
    }
  }
  return ordered.join(",");
}

function stripIpv6Brackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

export function isLoopbackHostname(hostname: string): boolean {
  const h = stripIpv6Brackets(hostname.trim().toLowerCase());
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h.startsWith("127.");
}

/**
 * Returns true if the target URL should bypass the proxy based on loopback safety rules
 * and standard NO_PROXY patterns (`*`, exact host, `.suffix` / `suffix`, optional `:port`).
 */
export function shouldBypassProxy(targetUrl: string, noProxy: string | null | undefined): boolean {
  let parsed: URL;
  try {
    parsed = new URL(targetUrl);
  } catch {
    return false;
  }

  const targetHost = stripIpv6Brackets(parsed.hostname.toLowerCase());
  if (isLoopbackHostname(targetHost)) {
    return true;
  }
  if (!noProxy?.trim()) {
    return false;
  }

  const targetPort =
    parsed.port || (parsed.protocol === "https:" ? "443" : parsed.protocol === "http:" ? "80" : "");

  for (const rawRule of noProxy.split(/[\s,]+/)) {
    const rule = rawRule.trim().toLowerCase();
    if (!rule) continue;
    if (rule === "*") return true;

    let ruleHost = rule;
    let rulePort: string | null = null;
    if (rule.startsWith("[")) {
      const closeIdx = rule.indexOf("]");
      if (closeIdx > 0) {
        ruleHost = rule.slice(1, closeIdx);
        const rest = rule.slice(closeIdx + 1);
        if (rest.startsWith(":")) {
          rulePort = rest.slice(1) || null;
        }
      }
    } else {
      const colonIdx = rule.lastIndexOf(":");
      if (colonIdx > 0 && /^\d+$/.test(rule.slice(colonIdx + 1))) {
        ruleHost = rule.slice(0, colonIdx);
        rulePort = rule.slice(colonIdx + 1);
      }
    }

    if (rulePort && rulePort !== targetPort) {
      continue;
    }

    const normalizedRuleHost = ruleHost.startsWith(".") ? ruleHost.slice(1) : ruleHost;
    if (!normalizedRuleHost) continue;
    if (targetHost === normalizedRuleHost || targetHost.endsWith(`.${normalizedRuleHost}`)) {
      return true;
    }
  }
  return false;
}

/**
 * Detects the outbound proxy configured in a node process's environment variables.
 */
export function detectSystemProxyFromEnv(
  env: Record<string, string | undefined>,
  targetProtocol: "http:" | "https:" = "https:",
): { url: string | null; displayUrl: string | null; noProxy: string | null } {
  const candidates =
    targetProtocol === "http:"
      ? [env.HTTP_PROXY, env.http_proxy, env.ALL_PROXY, env.all_proxy]
      : [
          env.HTTPS_PROXY,
          env.https_proxy,
          env.HTTP_PROXY,
          env.http_proxy,
          env.ALL_PROXY,
          env.all_proxy,
        ];

  let url: string | null = null;
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (trimmed) {
      url = trimmed;
      break;
    }
  }

  const noProxyRaw = env.NO_PROXY ?? env.no_proxy ?? null;
  const noProxy = noProxyRaw?.trim() || null;
  const displayUrl = sanitizeProxyUrl(url).displayUrl;
  return { url, displayUrl, noProxy };
}

/**
 * Builds child-process environment overrides for ACP agents (`npx`/`uvx`, probe, auth, runs).
 * Empty string values for PROXY_ENV_KEYS instruct `buildAcpChildEnv` to unset inherited proxy vars.
 */
export function buildNodeProxyChildEnv(config: NodeProxyConfig): Record<string, string> {
  if (!config.applyToAgents) {
    return {};
  }
  if (config.mode === "direct") {
    return {
      HTTP_PROXY: "",
      HTTPS_PROXY: "",
      ALL_PROXY: "",
      http_proxy: "",
      https_proxy: "",
      all_proxy: "",
    };
  }
  if (config.mode === "custom" && config.url) {
    const mergedNoProxy = mergeNoProxyList(config.noProxy);
    return {
      HTTP_PROXY: config.url,
      HTTPS_PROXY: config.url,
      ALL_PROXY: config.url,
      http_proxy: config.url,
      https_proxy: config.url,
      all_proxy: config.url,
      NO_PROXY: mergedNoProxy,
      no_proxy: mergedNoProxy,
    };
  }
  return {};
}

const VALID_HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const BLOCKED_PROXY_HEADER_NAMES = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "upgrade",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
]);

/**
 * Validates and normalizes custom HTTP headers used to traverse authenticating reverse proxies
 * (e.g., Cloudflare Access Service Tokens, HTTP Basic Auth, or custom gateway secrets).
 */
export function sanitizeCustomHttpHeaders(
  input: Record<string, unknown> | null | undefined,
): Record<string, string> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return {};
  }
  const clean: Record<string, string> = {};
  const seenLower = new Map<string, string>();
  for (const [rawKey, rawValue] of Object.entries(input)) {
    if (typeof rawValue !== "string") continue;
    const key = rawKey.trim();
    const value = rawValue.trim();
    if (!key || !value) continue;
    if (!VALID_HTTP_HEADER_NAME_RE.test(key)) continue;
    if (/[\r\n\0]/.test(value)) continue;
    const lower = key.toLowerCase();
    if (BLOCKED_PROXY_HEADER_NAMES.has(lower)) continue;
    const prevKey = seenLower.get(lower);
    if (prevKey && prevKey !== key) {
      delete clean[prevKey];
    }
    seenLower.set(lower, key);
    clean[key] = value;
  }
  return clean;
}

/**
 * Parses a single CLI `"Name: Value"` header flag into `[name, value]`.
 */
export function parseHttpHeaderEntry(raw: string): [string, string] {
  const colonIdx = raw.indexOf(":");
  if (colonIdx <= 0) {
    throw new Error(`Invalid header '${raw}'. Expected 'Name: Value' format.`);
  }
  const name = raw.slice(0, colonIdx).trim();
  const value = raw.slice(colonIdx + 1).trim();
  if (!name || !VALID_HTTP_HEADER_NAME_RE.test(name)) {
    throw new Error(`Invalid HTTP header name '${name}'.`);
  }
  if (!value || /[\r\n\0]/.test(value)) {
    throw new Error(`Invalid HTTP header value for '${name}'.`);
  }
  if (BLOCKED_PROXY_HEADER_NAMES.has(name.toLowerCase())) {
    throw new Error(`HTTP header '${name}' cannot be overridden.`);
  }
  return [name, value];
}

/**
 * Parses a JSON object of custom HTTP headers (e.g. from `VAEL_PROXY_HEADERS`).
 */
export function parseCustomHttpHeadersJson(raw: string | null | undefined): Record<string, string> {
  const trimmed = raw?.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return sanitizeCustomHttpHeaders(parsed as Record<string, unknown>);
  } catch {
    return {};
  }
}
