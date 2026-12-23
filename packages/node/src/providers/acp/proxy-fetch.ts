import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import {
  detectSystemProxyFromEnv,
  mergeNoProxyList,
  type NodeProxyConfig,
  type NodeProxyMode,
  sanitizeProxyUrl,
  shouldBypassProxy,
} from "@vael/shared";

const DEFAULT_MAX_REDIRECTS = 10;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUS_CODES = new Set([101, 204, 205, 304]);

export interface EffectiveProxyResolution {
  mode: NodeProxyMode;
  proxyUrl: string | null;
  displayProxyUrl: string | null;
}

export interface ProxyFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  proxy?: NodeProxyConfig;
  env?: NodeJS.ProcessEnv;
  maxRedirects?: number;
}

/**
 * Resolves the effective proxy URL for a given target URL, respecting per-node mode,
 * system environment variables, and loopback / NO_PROXY bypass rules.
 */
export function resolveEffectiveProxyForUrl(
  targetUrl: string,
  proxy?: NodeProxyConfig,
  env: NodeJS.ProcessEnv = process.env,
): EffectiveProxyResolution {
  const mode: NodeProxyMode = proxy?.mode ?? "system";
  if (mode === "direct") {
    return { mode: "direct", proxyUrl: null, displayProxyUrl: null };
  }

  let targetProtocol: "http:" | "https:" = "https:";
  try {
    const parsed = new URL(targetUrl);
    targetProtocol = parsed.protocol === "http:" ? "http:" : "https:";
  } catch {
    // Keep https: fallback
  }

  if (mode === "custom") {
    const customUrl = proxy?.url?.trim() || null;
    if (!customUrl) {
      return { mode: "custom", proxyUrl: null, displayProxyUrl: null };
    }
    const effectiveNoProxy = mergeNoProxyList(proxy?.noProxy);
    if (shouldBypassProxy(targetUrl, effectiveNoProxy)) {
      return { mode: "custom", proxyUrl: null, displayProxyUrl: null };
    }
    return {
      mode: "custom",
      proxyUrl: customUrl,
      displayProxyUrl: sanitizeProxyUrl(customUrl).displayUrl,
    };
  }

  // mode === "system"
  const detected = detectSystemProxyFromEnv(env, targetProtocol);
  if (!detected.url) {
    return { mode: "system", proxyUrl: null, displayProxyUrl: null };
  }
  const effectiveNoProxy = mergeNoProxyList(detected.noProxy, proxy?.noProxy);
  if (shouldBypassProxy(targetUrl, effectiveNoProxy)) {
    return { mode: "system", proxyUrl: null, displayProxyUrl: null };
  }
  return {
    mode: "system",
    proxyUrl: detected.url,
    displayProxyUrl: detected.displayUrl,
  };
}

function makeAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" ? reason : "The operation was aborted");
  err.name = "AbortError";
  return err;
}

function buildProxyAuthHeader(proxyParsed: URL): string | null {
  if (!proxyParsed.username && !proxyParsed.password) return null;
  const user = decodeURIComponent(proxyParsed.username);
  const pass = decodeURIComponent(proxyParsed.password);
  const encoded = Buffer.from(`${user}:${pass}`, "utf8").toString("base64");
  return `Basic ${encoded}`;
}

function defaultPortForProtocol(protocol: string): number {
  if (protocol === "https:") return 443;
  if (protocol === "socks5:" || protocol === "socks5h:") return 1080;
  return 80;
}

function stripIpv6Brackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function createBufferedSocketReader(socket: net.Socket, signal?: AbortSignal) {
  let chunks: Buffer[] = [];
  let totalBytes = 0;
  let ended = false;
  let socketError: Error | null = null;
  let waiter: {
    need: number;
    resolve: (buf: Buffer) => void;
    reject: (err: Error) => void;
  } | null = null;

  const flush = () => {
    if (!waiter) return;
    if (totalBytes >= waiter.need) {
      const { need, resolve } = waiter;
      waiter = null;
      const combined = chunks.length === 1 ? (chunks[0] ?? Buffer.alloc(0)) : Buffer.concat(chunks);
      const out = combined.subarray(0, need);
      const rest = combined.subarray(need);
      chunks = rest.byteLength > 0 ? [rest] : [];
      totalBytes = rest.byteLength;
      resolve(out);
      return;
    }
    if (socketError) {
      const { reject } = waiter;
      waiter = null;
      reject(socketError);
      return;
    }
    if (ended) {
      const { reject } = waiter;
      waiter = null;
      reject(new Error("SOCKS5 proxy closed the connection unexpectedly"));
    }
  };

  const onData = (chunk: Buffer) => {
    chunks.push(chunk);
    totalBytes += chunk.byteLength;
    flush();
  };
  const onError = (err: Error) => {
    socketError = err;
    flush();
  };
  const onEnd = () => {
    ended = true;
    flush();
  };
  const onAbort = () => {
    socketError = makeAbortError(signal);
    socket.destroy(socketError);
    flush();
  };

  socket.on("data", onData);
  socket.on("error", onError);
  socket.on("close", onEnd);
  socket.on("end", onEnd);
  signal?.addEventListener("abort", onAbort, { once: true });

  return {
    readExact(need: number): Promise<Buffer> {
      if (signal?.aborted) {
        return Promise.reject(makeAbortError(signal));
      }
      if (totalBytes >= need) {
        const combined =
          chunks.length === 1 ? (chunks[0] ?? Buffer.alloc(0)) : Buffer.concat(chunks);
        const out = combined.subarray(0, need);
        const rest = combined.subarray(need);
        chunks = rest.byteLength > 0 ? [rest] : [];
        totalBytes = rest.byteLength;
        return Promise.resolve(out);
      }
      if (socketError) return Promise.reject(socketError);
      if (ended) {
        return Promise.reject(new Error("SOCKS5 proxy closed the connection unexpectedly"));
      }
      return new Promise<Buffer>((resolve, reject) => {
        waiter = { need, resolve, reject };
      });
    },
    detach(): void {
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onEnd);
      socket.off("end", onEnd);
      signal?.removeEventListener("abort", onAbort);
      if (totalBytes > 0) {
        const remaining = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
        chunks = [];
        totalBytes = 0;
        if (remaining && remaining.byteLength > 0) {
          socket.unshift(remaining);
        }
      }
    },
  };
}

function encodeSocks5Address(hostname: string): { atyp: number; addrBuf: Buffer } {
  const host = stripIpv6Brackets(hostname);
  const ipVersion = net.isIP(host);
  if (ipVersion === 4) {
    const octets = host.split(".").map((n) => Number.parseInt(n, 10));
    return { atyp: 0x01, addrBuf: Buffer.from(octets) };
  }
  if (ipVersion === 6) {
    const expanded = expandIpv6ToBytes(host);
    if (expanded) {
      return { atyp: 0x04, addrBuf: expanded };
    }
  }
  const domainBuf = Buffer.from(host, "utf8");
  if (domainBuf.byteLength > 255) {
    throw new Error(`Target hostname too long for SOCKS5 proxy: ${host}`);
  }
  return {
    atyp: 0x03,
    addrBuf: Buffer.concat([Buffer.from([domainBuf.byteLength]), domainBuf]),
  };
}

function expandIpv6ToBytes(ip: string): Buffer | null {
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return null;
  const groups = [
    ...left,
    ...Array.from({ length: halves.length === 2 ? missing : 0 }, () => "0"),
    ...right,
  ];
  if (groups.length !== 8) return null;
  const out = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) {
    const val = Number.parseInt(groups[i] ?? "0", 16);
    if (!Number.isFinite(val) || val < 0 || val > 0xffff) return null;
    out.writeUInt16BE(val, i * 2);
  }
  return out;
}

const SOCKS5_REPLY_MESSAGES: Record<number, string> = {
  1: "general SOCKS server failure",
  2: "connection not allowed by ruleset",
  3: "network unreachable",
  4: "host unreachable",
  5: "connection refused",
  6: "TTL expired",
  7: "command not supported",
  8: "address type not supported",
};

async function openSocks5Tunnel(
  proxyParsed: URL,
  targetHost: string,
  targetPort: number,
  signal?: AbortSignal,
): Promise<net.Socket> {
  if (signal?.aborted) {
    throw makeAbortError(signal);
  }
  const proxyHost = stripIpv6Brackets(proxyParsed.hostname);
  const proxyPort = proxyParsed.port
    ? Number.parseInt(proxyParsed.port, 10)
    : defaultPortForProtocol(proxyParsed.protocol);

  const socket = await new Promise<net.Socket>((resolve, reject) => {
    const s = net.connect({ host: proxyHost, port: proxyPort });
    const onAbort = () => {
      s.destroy();
      reject(makeAbortError(signal));
    };
    const cleanup = () => {
      s.off("connect", onConnect);
      s.off("error", onError);
      signal?.removeEventListener("abort", onAbort);
    };
    const onConnect = () => {
      cleanup();
      resolve(s);
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    s.once("connect", onConnect);
    s.once("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });
  });

  const reader = createBufferedSocketReader(socket, signal);
  try {
    const hasCreds = Boolean(proxyParsed.username || proxyParsed.password);
    const methods = hasCreds
      ? Buffer.from([0x05, 0x02, 0x00, 0x02])
      : Buffer.from([0x05, 0x01, 0x00]);
    socket.write(methods);

    const greetingReply = await reader.readExact(2);
    if (greetingReply[0] !== 0x05) {
      throw new Error(`Invalid SOCKS5 proxy version byte: ${greetingReply[0]}`);
    }
    const chosenMethod = greetingReply[1];
    if (chosenMethod === 0xff) {
      throw new Error("SOCKS5 proxy rejected all offered authentication methods");
    }
    if (chosenMethod === 0x02) {
      if (!hasCreds) {
        throw new Error("SOCKS5 proxy requires username/password authentication");
      }
      const userBuf = Buffer.from(decodeURIComponent(proxyParsed.username), "utf8");
      const passBuf = Buffer.from(decodeURIComponent(proxyParsed.password), "utf8");
      if (userBuf.byteLength > 255 || passBuf.byteLength > 255) {
        throw new Error("SOCKS5 proxy credentials exceed 255 bytes");
      }
      socket.write(
        Buffer.concat([
          Buffer.from([0x01, userBuf.byteLength]),
          userBuf,
          Buffer.from([passBuf.byteLength]),
          passBuf,
        ]),
      );
      const authReply = await reader.readExact(2);
      if (authReply[1] !== 0x00) {
        throw new Error("SOCKS5 proxy authentication failed");
      }
    } else if (chosenMethod !== 0x00) {
      throw new Error(`Unsupported SOCKS5 authentication method: ${chosenMethod}`);
    }

    const { atyp, addrBuf } = encodeSocks5Address(targetHost);
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort, 0);
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00, atyp]), addrBuf, portBuf]));

    const head = await reader.readExact(4);
    if (head[0] !== 0x05) {
      throw new Error(`Invalid SOCKS5 reply version: ${head[0]}`);
    }
    const rep = head[1] ?? 0x01;
    if (rep !== 0x00) {
      const reason = SOCKS5_REPLY_MESSAGES[rep] ?? `code 0x${rep.toString(16)}`;
      throw new Error(`SOCKS5 proxy failed to connect to ${targetHost}:${targetPort} (${reason})`);
    }
    const bndAtyp = head[3];
    if (bndAtyp === 0x01) {
      await reader.readExact(4 + 2);
    } else if (bndAtyp === 0x03) {
      const lenBuf = await reader.readExact(1);
      await reader.readExact((lenBuf[0] ?? 0) + 2);
    } else if (bndAtyp === 0x04) {
      await reader.readExact(16 + 2);
    } else {
      throw new Error(`Invalid SOCKS5 bound address type: ${bndAtyp}`);
    }

    reader.detach();
    return socket;
  } catch (err) {
    reader.detach();
    socket.destroy();
    throw err;
  }
}

async function openHttpConnectTunnel(
  proxyParsed: URL,
  targetHost: string,
  targetPort: number,
  signal?: AbortSignal,
): Promise<net.Socket> {
  if (signal?.aborted) {
    throw makeAbortError(signal);
  }
  const proxyHost = stripIpv6Brackets(proxyParsed.hostname);
  const proxyPort = proxyParsed.port
    ? Number.parseInt(proxyParsed.port, 10)
    : defaultPortForProtocol(proxyParsed.protocol);
  const authority = targetHost.includes(":")
    ? `[${targetHost}]:${targetPort}`
    : `${targetHost}:${targetPort}`;
  const headers: Record<string, string> = {
    Host: authority,
  };
  const auth = buildProxyAuthHeader(proxyParsed);
  if (auth) {
    headers["Proxy-Authorization"] = auth;
  }

  return await new Promise<net.Socket>((resolve, reject) => {
    const transport = proxyParsed.protocol === "https:" ? https : http;
    const req = transport.request({
      host: proxyHost,
      port: proxyPort,
      method: "CONNECT",
      path: authority,
      headers,
      agent: false,
    });

    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () => {
      req.destroy();
      finish(() => reject(makeAbortError(signal)));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    req.once("connect", (res, socket, head) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        finish(() =>
          reject(
            new Error(
              `HTTP proxy rejected CONNECT ${authority} with status ${res.statusCode ?? "unknown"}`,
            ),
          ),
        );
        return;
      }
      if (head && head.byteLength > 0) {
        socket.unshift(head);
      }
      finish(() => resolve(socket));
    });

    req.once("error", (err) => {
      finish(() => reject(err));
    });

    req.end();
  });
}

function incomingMessageToResponse(
  res: http.IncomingMessage,
  req: http.ClientRequest,
  method: string,
  signal?: AbortSignal,
): Response {
  const headers = new Headers();
  for (const [key, val] of Object.entries(res.headers)) {
    if (val === undefined) continue;
    if (Array.isArray(val)) {
      for (const item of val) {
        headers.append(key, item);
      }
    } else {
      headers.set(key, val);
    }
  }

  const status = res.statusCode ?? 200;
  const statusText = res.statusMessage ?? "";

  if (method.toUpperCase() === "HEAD" || NULL_BODY_STATUS_CODES.has(status)) {
    res.resume();
    return new Response(null, { status, statusText, headers });
  }

  let closed = false;
  let cleanupListeners: (() => void) | null = null;

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const onData = (chunk: Buffer | string) => {
        if (closed) return;
        const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        controller.enqueue(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
      };
      const onEnd = () => {
        if (closed) return;
        closed = true;
        cleanupListeners?.();
        controller.close();
      };
      const onError = (err: Error) => {
        if (closed) return;
        closed = true;
        cleanupListeners?.();
        controller.error(err);
      };
      const onAbort = () => {
        const err = makeAbortError(signal);
        res.destroy(err);
        req.destroy(err);
        onError(err);
      };
      cleanupListeners = () => {
        res.off("data", onData);
        res.off("end", onEnd);
        res.off("error", onError);
        signal?.removeEventListener("abort", onAbort);
      };

      res.on("data", onData);
      res.once("end", onEnd);
      res.once("error", onError);
      if (signal) {
        if (signal.aborted) {
          onAbort();
        } else {
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }
    },
    cancel() {
      closed = true;
      cleanupListeners?.();
      res.destroy();
      req.destroy();
    },
  });

  return new Response(body, { status, statusText, headers });
}

async function sendSingleProxiedRequest(
  targetParsed: URL,
  proxyParsed: URL,
  method: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<{ res: http.IncomingMessage; req: http.ClientRequest }> {
  const targetHost = stripIpv6Brackets(targetParsed.hostname);
  const targetPort = targetParsed.port
    ? Number.parseInt(targetParsed.port, 10)
    : defaultPortForProtocol(targetParsed.protocol);
  const isTargetHttps = targetParsed.protocol === "https:";
  const isSocks = proxyParsed.protocol === "socks5:" || proxyParsed.protocol === "socks5h:";

  if (isSocks) {
    const rawSocket = await openSocks5Tunnel(proxyParsed, targetHost, targetPort, signal);
    const connSocket = isTargetHttps
      ? tls.connect({
          socket: rawSocket,
          servername: net.isIP(targetHost) ? undefined : targetHost,
        })
      : rawSocket;

    return await issueRequestOverSocket(
      targetParsed,
      isTargetHttps,
      connSocket,
      method,
      headers,
      signal,
    );
  }

  // HTTP or HTTPS proxy
  if (isTargetHttps) {
    const rawSocket = await openHttpConnectTunnel(proxyParsed, targetHost, targetPort, signal);
    const tlsSocket = tls.connect({
      socket: rawSocket,
      servername: net.isIP(targetHost) ? undefined : targetHost,
    });
    return await issueRequestOverSocket(targetParsed, true, tlsSocket, method, headers, signal);
  }

  // Plain HTTP target via HTTP/HTTPS proxy: send absolute-form request directly to proxy
  const proxyHost = stripIpv6Brackets(proxyParsed.hostname);
  const proxyPort = proxyParsed.port
    ? Number.parseInt(proxyParsed.port, 10)
    : defaultPortForProtocol(proxyParsed.protocol);
  const reqHeaders: Record<string, string> = {
    Host: targetParsed.host,
    ...headers,
  };
  const auth = buildProxyAuthHeader(proxyParsed);
  if (auth) {
    reqHeaders["Proxy-Authorization"] = auth;
  }

  return await new Promise<{ res: http.IncomingMessage; req: http.ClientRequest }>(
    (resolve, reject) => {
      if (signal?.aborted) {
        reject(makeAbortError(signal));
        return;
      }
      const transport = proxyParsed.protocol === "https:" ? https : http;
      const req = transport.request({
        host: proxyHost,
        port: proxyPort,
        method,
        path: targetParsed.toString(),
        headers: reqHeaders,
        agent: false,
      });

      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        fn();
      };
      const onAbort = () => {
        req.destroy();
        finish(() => reject(makeAbortError(signal)));
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      req.once("response", (res) => finish(() => resolve({ res, req })));
      req.once("error", (err) => finish(() => reject(err)));
      req.end();
    },
  );
}

async function issueRequestOverSocket(
  targetParsed: URL,
  isTargetHttps: boolean,
  connSocket: net.Socket | tls.TLSSocket,
  method: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<{ res: http.IncomingMessage; req: http.ClientRequest }> {
  return await new Promise<{ res: http.IncomingMessage; req: http.ClientRequest }>(
    (resolve, reject) => {
      if (signal?.aborted) {
        connSocket.destroy();
        reject(makeAbortError(signal));
        return;
      }
      const transport = isTargetHttps ? https : http;
      const targetPort = targetParsed.port
        ? Number.parseInt(targetParsed.port, 10)
        : defaultPortForProtocol(targetParsed.protocol);
      const reqPath = `${targetParsed.pathname || "/"}${targetParsed.search}`;
      const oneShotAgent = isTargetHttps
        ? new https.Agent({ keepAlive: false })
        : new http.Agent({ keepAlive: false });
      (oneShotAgent as unknown as { createConnection: () => net.Socket }).createConnection = () =>
        connSocket;
      const req = transport.request({
        host: stripIpv6Brackets(targetParsed.hostname),
        port: targetPort,
        method,
        path: reqPath,
        headers: {
          Host: targetParsed.host,
          ...headers,
        },
        agent: oneShotAgent,
      });

      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        fn();
      };
      const onAbort = () => {
        req.destroy();
        connSocket.destroy();
        finish(() => reject(makeAbortError(signal)));
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      req.once("response", (res) => finish(() => resolve({ res, req })));
      req.once("error", (err) => {
        connSocket.destroy();
        finish(() => reject(err));
      });
      req.end();
    },
  );
}

/**
 * Proxy-aware HTTP/HTTPS fetch supporting http://, https://, socks5://, and socks5h:// proxies,
 * redirects (re-evaluating NO_PROXY on each hop), streaming response bodies, and AbortSignal.
 *
 * When no proxy applies (direct mode, no env proxy, or target matches NO_PROXY), delegates
 * straight to `globalThis.fetch`.
 */
export async function fetchWithProxy(
  url: string,
  options: ProxyFetchOptions = {},
): Promise<Response> {
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  let currentUrl = url;
  let currentMethod = options.method ?? "GET";
  let currentHeaders: Record<string, string> = { ...(options.headers ?? {}) };

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const resolved = resolveEffectiveProxyForUrl(currentUrl, options.proxy, options.env);
    if (!resolved.proxyUrl) {
      return await globalThis.fetch(currentUrl, {
        method: currentMethod,
        headers: Object.keys(currentHeaders).length > 0 ? currentHeaders : undefined,
        signal: options.signal,
      });
    }

    const targetParsed = new URL(currentUrl);
    const proxyParsed = new URL(resolved.proxyUrl);
    const { res, req } = await sendSingleProxiedRequest(
      targetParsed,
      proxyParsed,
      currentMethod,
      currentHeaders,
      options.signal,
    );

    const status = res.statusCode ?? 200;
    const locationHeader = res.headers.location;
    if (REDIRECT_STATUS_CODES.has(status) && locationHeader) {
      res.resume();
      if (hop === maxRedirects) {
        throw new Error(`Too many redirects (${maxRedirects}) fetching ${url}`);
      }
      const nextUrl = new URL(locationHeader, targetParsed);
      if (nextUrl.origin !== targetParsed.origin) {
        const sanitized: Record<string, string> = {};
        for (const [k, v] of Object.entries(currentHeaders)) {
          if (k.toLowerCase() === "authorization" || k.toLowerCase() === "cookie") continue;
          sanitized[k] = v;
        }
        currentHeaders = sanitized;
      }
      if (status === 303 && currentMethod.toUpperCase() !== "HEAD") {
        currentMethod = "GET";
      }
      currentUrl = nextUrl.toString();
      continue;
    }

    return incomingMessageToResponse(res, req, currentMethod, options.signal);
  }

  throw new Error(`Exceeded redirect limit fetching ${url}`);
}
