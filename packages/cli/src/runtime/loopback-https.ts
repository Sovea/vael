import https from "node:https";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

/**
 * Returns true only when `rawUrl` targets `https://` on a local loopback interface.
 * Used exclusively for local daemon health/control calls where the server's LAN/domain
 * certificate does not include `127.0.0.1` in its SANs.
 */
export function isLoopbackHttpsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return LOOPBACK_HOSTS.has(host);
  } catch {
    return false;
  }
}

export interface LoopbackJsonResponse {
  ok: boolean;
  status: number;
  text: string;
  json(): unknown;
}

/**
 * Performs an HTTP(S) JSON request. For strictly loopback `https://` targets, uses `node:https`
 * with `rejectUnauthorized: false` so local CLI probes succeed even when the hub certificate
 * only lists a LAN hostname or IP. Non-loopback URLs always use standard `fetch` with full TLS
 * verification.
 */
export async function requestJsonWithLoopbackHttps(
  url: string,
  options?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
    redirect?: RequestInit["redirect"];
    fetchFn?: typeof fetch;
  },
): Promise<LoopbackJsonResponse> {
  const method = options?.method ?? "GET";
  const headers = options?.headers ?? {};
  const timeoutMs = options?.timeoutMs;

  if (!options?.fetchFn && isLoopbackHttpsUrl(url)) {
    return await new Promise<LoopbackJsonResponse>((resolve, reject) => {
      const req = https.request(
        url,
        {
          method,
          headers,
          rejectUnauthorized: false,
          ...(timeoutMs ? { timeout: timeoutMs } : {}),
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer | string) => {
            chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
          });
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            const status = res.statusCode ?? 0;
            resolve({
              ok: status >= 200 && status < 300,
              status,
              text,
              json: () => JSON.parse(text),
            });
          });
          res.on("error", reject);
        },
      );
      req.on("timeout", () => {
        req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
      });
      req.on("error", reject);
      if (options?.body !== undefined) {
        req.write(options.body);
      }
      req.end();
    });
  }

  const fetchFn = options?.fetchFn ?? fetch;
  const res = await fetchFn(url, {
    method,
    headers,
    body: options?.body,
    redirect: options?.redirect,
    signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
  });
  const text = await res.text();
  return {
    ok: res.ok,
    status: res.status,
    text,
    json: () => JSON.parse(text),
  };
}
