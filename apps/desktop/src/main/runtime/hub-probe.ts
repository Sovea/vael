import { BRAND } from "@vael/shared";
import type { HubProbeResult } from "../../common/types.js";
import { normalizeHubUrl } from "../../common/utils/window.js";

export interface ProbeHubOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly fetchFn?: typeof fetch;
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

/**
 * Probes a Vael Hub `/health` endpoint with a bounded timeout and abort support.
 * Returns structured reachability, latency, version, mode, and `localNodeId` metadata.
 */
export async function probeHubHealth(
  rawUrl: string,
  options: ProbeHubOptions = {},
): Promise<HubProbeResult> {
  const normalized = normalizeHubUrl(rawUrl);
  if (!normalized) {
    return {
      reachable: false,
      url: rawUrl,
      latencyMs: null,
      appVersion: null,
      protocolVersion: null,
      localNodeId: null,
      mode: null,
      tlsEnabled: false,
      error: "Invalid Hub URL. Use http:// or https:// followed by a hostname and optional port.",
    };
  }

  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 2_500;
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  options.signal?.addEventListener("abort", onExternalAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();

  try {
    const res = await fetchFn(`${normalized}/health`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    const latencyMs = Math.max(0, Date.now() - startedAt);
    if (!res.ok) {
      return {
        reachable: false,
        url: normalized,
        latencyMs,
        appVersion: null,
        protocolVersion: null,
        localNodeId: null,
        mode: null,
        tlsEnabled: normalized.startsWith("https://"),
        error: `Hub responded with HTTP ${res.status}`,
      };
    }

    const body = (await res.json()) as RawHealthPayload;
    if (body.ok !== true) {
      return {
        reachable: false,
        url: normalized,
        latencyMs,
        appVersion: null,
        protocolVersion: null,
        localNodeId: null,
        mode: null,
        tlsEnabled: normalized.startsWith("https://"),
        error: "Endpoint did not return a valid Vael /health response.",
      };
    }

    const mode = body.mode === "embedded" || body.mode === "hub-only" ? body.mode : null;

    return {
      reachable: true,
      url: normalized,
      latencyMs,
      appVersion: typeof body.appVersion === "string" ? body.appVersion : null,
      protocolVersion: typeof body.protocolVersion === "number" ? body.protocolVersion : null,
      localNodeId: typeof body.localNodeId === "string" ? body.localNodeId : null,
      mode,
      tlsEnabled: Boolean(body.tls?.enabled ?? normalized.startsWith("https://")),
      error: null,
    };
  } catch (err) {
    const message =
      controller.signal.aborted && !options.signal?.aborted
        ? `Timed out after ${timeoutMs}ms`
        : err instanceof Error
          ? err.message
          : String(err);
    return {
      reachable: false,
      url: normalized,
      latencyMs: null,
      appVersion: null,
      protocolVersion: null,
      localNodeId: null,
      mode: null,
      tlsEnabled: normalized.startsWith("https://"),
      error: message,
    };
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
