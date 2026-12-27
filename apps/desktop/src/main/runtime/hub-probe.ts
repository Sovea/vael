import { BRAND, sanitizeCustomHttpHeaders } from "@vael/shared";
import type { HubAuthHint, HubProbeResult, HubProbeStatus } from "../../common/types.js";
import { normalizeHubUrl } from "../../common/utils/window.js";

export interface ProbeHubOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly fetchFn?: typeof fetch;
  /** Optional custom HTTP headers (e.g. Service Token or Basic Auth) for this probe. */
  readonly headers?: Record<string, string>;
}

export function defaultLocalHubUrl(): string {
  return `http://127.0.0.1:${BRAND.defaultHubPort}`;
}

interface RawHealthPayload {
  ok?: unknown;
  appVersion?: unknown;
  protocolVersion?: unknown;
  localNodeId?: unknown;
  mode?: unknown;
  tls?: { enabled?: unknown };
}

function isSameHostHttpsUpgrade(requestedOrigin: string, candidateOrigin: string): boolean {
  try {
    const req = new URL(requestedOrigin);
    const fin = new URL(candidateOrigin);
    if (req.protocol !== "http:" || fin.protocol !== "https:") return false;
    if (req.hostname.toLowerCase() !== fin.hostname.toLowerCase()) return false;
    const reqDefault = !req.port || req.port === "80";
    const finDefault = !fin.port || fin.port === "443";
    return (reqDefault && finDefault) || req.port === fin.port;
  } catch {
    return false;
  }
}

function isTlsCertificateError(err: unknown): boolean {
  const parts: string[] = [];
  if (err instanceof Error) {
    parts.push(err.message);
    const cause = (err as { cause?: unknown }).cause;
    if (cause instanceof Error) {
      parts.push(cause.message);
      const code = (cause as { code?: unknown }).code;
      if (typeof code === "string") parts.push(code);
    } else if (cause && typeof cause === "object") {
      const code = (cause as { code?: unknown }).code;
      if (typeof code === "string") parts.push(code);
    }
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string") parts.push(code);
  } else {
    parts.push(String(err));
  }
  const combined = parts.join(" ");
  return /ERR_CERT_|UNABLE_TO_VERIFY_LEAF_SIGNATURE|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|CERT_HAS_EXPIRED|ERR_TLS_CERT_ALTNAME_INVALID/i.test(
    combined,
  );
}

function buildProbeFailure(input: {
  readonly status: HubProbeStatus;
  readonly authRequired?: boolean;
  readonly authHint?: HubAuthHint;
  readonly url: string;
  readonly resolvedUrl?: string;
  readonly redirectTarget?: string | null;
  readonly httpStatus?: number | null;
  readonly latencyMs?: number | null;
  readonly error: string;
}): HubProbeResult {
  const resolved = input.resolvedUrl ?? input.url;
  return {
    reachable: false,
    status: input.status,
    authRequired: Boolean(input.authRequired),
    authHint: input.authHint ?? null,
    url: input.url,
    resolvedUrl: resolved,
    redirectTarget: input.redirectTarget ?? null,
    httpStatus: input.httpStatus ?? null,
    latencyMs: input.latencyMs ?? null,
    appVersion: null,
    protocolVersion: null,
    localNodeId: null,
    mode: null,
    tlsEnabled: resolved.startsWith("https://"),
    error: input.error,
  };
}

/**
 * Probes a Vael Hub `/health` endpoint with a bounded timeout, abort support, and
 * structured classification for authenticating reverse proxies (Cloudflare Access,
 * Authelia, Authentik, OAuth2-Proxy, HTTP Basic Auth, WAF challenges, etc.).
 *
 * Never throws raw JSON syntax errors when an upstream gateway returns an HTML login page.
 */
export async function probeHubHealth(
  rawUrl: string,
  options: ProbeHubOptions = {},
): Promise<HubProbeResult> {
  const normalized = normalizeHubUrl(rawUrl);
  if (!normalized) {
    return buildProbeFailure({
      status: "unreachable",
      url: rawUrl,
      error: "Invalid Hub URL. Use http:// or https:// followed by a hostname and optional port.",
    });
  }

  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  options.signal?.addEventListener("abort", onExternalAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();

  const requestHeaders: Record<string, string> = {
    ...sanitizeCustomHttpHeaders(options.headers),
    Accept: "application/json",
  };

  try {
    const res = await fetchFn(`${normalized}/health`, {
      method: "GET",
      headers: requestHeaders,
      signal: controller.signal,
    });
    const latencyMs = Math.max(0, Date.now() - startedAt);
    const finalUrlRaw = typeof res.url === "string" && res.url ? res.url : `${normalized}/health`;
    let finalParsed: URL | null = null;
    try {
      finalParsed = new URL(finalUrlRaw);
    } catch {
      finalParsed = null;
    }

    const upgradedToHttps = Boolean(
      finalParsed && isSameHostHttpsUpgrade(normalized, finalParsed.origin),
    );
    const resolvedUrl = upgradedToHttps && finalParsed ? finalParsed.origin : normalized;
    const redirectedCrossOrigin = Boolean(
      finalParsed && finalParsed.origin !== normalized && finalParsed.origin !== resolvedUrl,
    );
    const redirectedAwayFromHealth = Boolean(
      finalParsed && finalParsed.pathname !== "/health" && finalParsed.pathname !== "/health/",
    );

    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    const isHtmlHeader =
      contentType.includes("text/html") || contentType.includes("application/xhtml");

    if (res.status === 401) {
      const wwwAuth = res.headers.get("www-authenticate") ?? "";
      const isBasic = /\b(basic|digest|ntlm)\b/i.test(wwwAuth);
      return buildProbeFailure({
        status: "auth_required",
        authRequired: true,
        authHint: isBasic ? "http_basic" : "sso_redirect",
        url: normalized,
        resolvedUrl,
        redirectTarget: redirectedCrossOrigin ? finalUrlRaw : null,
        httpStatus: 401,
        latencyMs,
        error: isBasic
          ? "HTTP Basic authentication required (HTTP 401). Configure credentials in Proxy Auth or sign in."
          : "Authentication required by upstream proxy (HTTP 401). Sign in or configure Proxy Headers.",
      });
    }

    if (res.status === 403) {
      const cfMitigated = res.headers.get("cf-mitigated");
      return buildProbeFailure({
        status: "auth_required",
        authRequired: true,
        authHint: "waf_or_forbidden",
        url: normalized,
        resolvedUrl,
        redirectTarget: redirectedCrossOrigin ? finalUrlRaw : null,
        httpStatus: 403,
        latencyMs,
        error: cfMitigated
          ? "Access challenge required (HTTP 403). Sign in through the isolated window or configure Proxy Headers."
          : "Access denied by upstream proxy or gateway (HTTP 403). Sign in or configure Proxy Headers.",
      });
    }

    if (redirectedCrossOrigin && finalParsed) {
      return buildProbeFailure({
        status: "auth_required",
        authRequired: true,
        authHint: "sso_redirect",
        url: normalized,
        resolvedUrl,
        redirectTarget: finalUrlRaw,
        httpStatus: res.status,
        latencyMs,
        error: `Authentication required — redirected to ${finalParsed.host}. Sign in or configure Proxy Headers.`,
      });
    }

    if (!res.ok) {
      if (isHtmlHeader && redirectedAwayFromHealth) {
        return buildProbeFailure({
          status: "auth_required",
          authRequired: true,
          authHint: "sso_redirect",
          url: normalized,
          resolvedUrl,
          redirectTarget: finalUrlRaw,
          httpStatus: res.status,
          latencyMs,
          error: `Authentication required (HTTP ${res.status}). Sign in or configure Proxy Headers.`,
        });
      }
      return buildProbeFailure({
        status: "unreachable",
        url: normalized,
        resolvedUrl,
        httpStatus: res.status,
        latencyMs,
        error: `Hub responded with HTTP ${res.status}`,
      });
    }

    const rawText = await res.text();
    let body: RawHealthPayload | null = null;
    try {
      const parsed = JSON.parse(rawText) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        body = parsed as RawHealthPayload;
      }
    } catch {
      body = null;
    }

    if (body && body.ok === true) {
      const mode = body.mode === "embedded" || body.mode === "hub-only" ? body.mode : null;
      return {
        reachable: true,
        status: "ready",
        authRequired: false,
        authHint: null,
        url: normalized,
        resolvedUrl,
        redirectTarget: null,
        httpStatus: res.status,
        latencyMs,
        appVersion: typeof body.appVersion === "string" ? body.appVersion : null,
        protocolVersion: typeof body.protocolVersion === "number" ? body.protocolVersion : null,
        localNodeId: typeof body.localNodeId === "string" ? body.localNodeId : null,
        mode,
        tlsEnabled: Boolean(body.tls?.enabled ?? resolvedUrl.startsWith("https://")),
        error: null,
      };
    }

    const looksLikeHtml = isHtmlHeader || /^\s*(<!doctype\s+html|<html\b)/i.test(rawText);
    if (looksLikeHtml) {
      const hasGatewaySignal =
        redirectedAwayFromHealth ||
        Boolean(res.headers.get("cf-mitigated")) ||
        Boolean(res.headers.get("cf-ray")) ||
        Boolean(res.headers.get("x-authelia-url")) ||
        Boolean(res.headers.get("x-authentik-username"));

      if (hasGatewaySignal) {
        return buildProbeFailure({
          status: "auth_required",
          authRequired: true,
          authHint: redirectedAwayFromHealth ? "sso_redirect" : "html_response",
          url: normalized,
          resolvedUrl,
          redirectTarget: redirectedAwayFromHealth ? finalUrlRaw : null,
          httpStatus: res.status,
          latencyMs,
          error: `Authentication required — upstream proxy returned a sign-in page instead of ${BRAND.name} /health.`,
        });
      }

      return buildProbeFailure({
        status: "not_vael_or_auth",
        authRequired: true,
        authHint: "html_response",
        url: normalized,
        resolvedUrl,
        httpStatus: res.status,
        latencyMs,
        error: `Endpoint returned HTML instead of ${BRAND.name} /health. It may be behind a login gateway or not a ${BRAND.name} Hub.`,
      });
    }

    return buildProbeFailure({
      status: "not_vael_or_auth",
      url: normalized,
      resolvedUrl,
      httpStatus: res.status,
      latencyMs,
      error: `Endpoint did not return a valid ${BRAND.name} /health response.`,
    });
  } catch (err) {
    if (isTlsCertificateError(err)) {
      return buildProbeFailure({
        status: "tls_untrusted",
        url: normalized,
        error:
          "Untrusted HTTPS certificate. Open the Hub once to inspect and trust its SHA-256 fingerprint.",
      });
    }

    const message =
      controller.signal.aborted && !options.signal?.aborted
        ? `Timed out after ${timeoutMs}ms`
        : err instanceof Error
          ? err.message
          : String(err);
    return buildProbeFailure({
      status: "unreachable",
      url: normalized,
      error: message,
    });
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onExternalAbort);
  }
}

/**
 * Probes the default local `vaeld` instance (checking HTTP first, then HTTPS on the default port).
 */
export async function probeLocalHub(options: ProbeHubOptions = {}): Promise<HubProbeResult> {
  const httpUrl = defaultLocalHubUrl();
  const httpResult = await probeHubHealth(httpUrl, options);
  if (httpResult.reachable) {
    return httpResult;
  }

  const httpsUrl = `https://127.0.0.1:${BRAND.defaultHubPort}`;
  const httpsResult = await probeHubHealth(httpsUrl, options);
  if (httpsResult.reachable) {
    return httpsResult;
  }

  return httpResult;
}
