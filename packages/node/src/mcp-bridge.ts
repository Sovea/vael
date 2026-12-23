import { existsSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BRAND,
  type NodeExecuteRunRequest,
  type NodeMcpProxyRequest,
  type NodeMcpProxyResponse,
  type NodeMcpServerSpec,
  readBrandEnv,
} from "@vael/shared";

const MAX_BRIDGE_BODY_BYTES = 10 * 1024 * 1024;

export function defaultNodeMcpBinPath(): string {
  const override = readBrandEnv("MCP_BIN")?.trim();
  if (override) return path.resolve(override);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const bundledCandidate = path.join(here, "mcp.js");
  if (existsSync(bundledCandidate)) {
    return bundledCandidate;
  }
  return path.resolve(here, "../../mcp/dist/bin.js");
}

export type NodeMcpProxyHandler = (req: NodeMcpProxyRequest) => Promise<NodeMcpProxyResponse>;

/**
 * Loopback-only HTTP bridge hosted by a remote `vael-node`. It accepts requests from local
 * `vael-mcp` stdio processes and local attachment materialization (`fetch`) and tunnels them
 * over the already-open Hub <-> Node WebSocket via `hub.mcpProxy`.
 *
 * This allows remote machines to invoke Hub MCP tools and fetch attachments even when the Hub
 * is bound to `127.0.0.1` or sits behind NAT.
 */
function normalizeMcpTunnelPath(rawUrl: string): string | null {
  if (!rawUrl.startsWith("/") || rawUrl.startsWith("//") || rawUrl.includes("\\")) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl, "http://vael-hub.internal");
  } catch {
    return null;
  }
  if (parsed.origin !== "http://vael-hub.internal") return null;
  if (!parsed.pathname.startsWith("/api/mcp/")) return null;
  // Reject encoded dot-segments (`%2e`) or raw `..` traversal attempts
  if (/(?:^|\/)(?:\.\.?|%2e%2e?)(?:\/|$)/i.test(parsed.pathname)) {
    return null;
  }
  return `${parsed.pathname}${parsed.search}`;
}

export class NodeMcpTunnelBridge {
  private server: http.Server | null = null;
  private baseUrl: string | null = null;
  private startPromise: Promise<string> | null = null;

  constructor(private readonly proxyHandler: NodeMcpProxyHandler) {}

  async ensureStarted(): Promise<string> {
    if (this.baseUrl) return this.baseUrl;
    if (this.startPromise) return this.startPromise;

    this.startPromise = new Promise<string>((resolve, reject) => {
      const server = http.createServer((req, res) => {
        void this.handleHttpRequest(req, res);
      });
      server.once("error", (err) => {
        this.startPromise = null;
        reject(err);
      });
      server.listen(0, "127.0.0.1", () => {
        const addr = server.address() as AddressInfo;
        this.server = server;
        this.baseUrl = `http://127.0.0.1:${addr.port}`;
        server.unref();
        resolve(this.baseUrl);
      });
    });

    return this.startPromise;
  }

  getBaseUrlSync(): string | null {
    return this.baseUrl;
  }

  async close(): Promise<void> {
    const srv = this.server;
    this.server = null;
    this.baseUrl = null;
    this.startPromise = null;
    if (!srv) return;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const reqUrl = req.url ?? "/";
    const method = (req.method ?? "GET").toUpperCase();
    const auth = req.headers.authorization;

    const safePath = normalizeMcpTunnelPath(reqUrl);
    if (!safePath) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "NOT_FOUND", message: "Not found" } }));
      return;
    }

    if (!auth) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: { code: "UNAUTHORIZED", message: "Missing Authorization header" },
        }),
      );
      return;
    }

    if (
      method !== "GET" &&
      method !== "POST" &&
      method !== "PUT" &&
      method !== "PATCH" &&
      method !== "DELETE"
    ) {
      res.writeHead(405, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({ error: { code: "VALIDATION_ERROR", message: "Method not allowed" } }),
      );
      return;
    }

    let bodyText: string | undefined;
    if (method !== "GET" && method !== "DELETE") {
      try {
        const chunks: Buffer[] = [];
        let total = 0;
        for await (const chunk of req) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.byteLength;
          if (total > MAX_BRIDGE_BODY_BYTES) {
            res.writeHead(413, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({ error: { code: "VALIDATION_ERROR", message: "Request too large" } }),
            );
            return;
          }
          chunks.push(buf);
        }
        if (chunks.length > 0) {
          bodyText = Buffer.concat(chunks).toString("utf8");
        }
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              code: "VALIDATION_ERROR",
              message: err instanceof Error ? err.message : "Failed to read request body",
            },
          }),
        );
        return;
      }
    }

    try {
      const contentTypeHeader = req.headers["content-type"];
      const contentType = Array.isArray(contentTypeHeader)
        ? contentTypeHeader[0]
        : contentTypeHeader;
      const proxied = await this.proxyHandler({
        method,
        path: safePath,
        authorization: auth,
        contentType,
        bodyText,
      });
      const bodyBuf = Buffer.from(proxied.bodyBase64, "base64");
      const headers: Record<string, string> = {
        "Content-Length": String(bodyBuf.byteLength),
      };
      if (proxied.contentType) {
        headers["Content-Type"] = proxied.contentType;
      }
      res.writeHead(proxied.status, headers);
      res.end(bodyBuf);
    } catch (err) {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: {
            code: "NODE_OFFLINE",
            message: err instanceof Error ? err.message : "Failed to tunnel MCP request to hub",
          },
        }),
      );
    }
  }
}

/**
 * Rewrites a run request received by a remote node so that:
 * 1. `VAEL_HUB_URL` points to the node's local WS tunnel bridge (fixing attachments and tools
 *    when the hub is loopback-only or behind NAT).
 * 2. The `vael` MCP server uses *this* node's `process.execPath` and local `vael-mcp` binary
 *    instead of the hub's local filesystem paths.
 */
export function rewriteRunRequestForRemoteTunnel(
  input: NodeExecuteRunRequest,
  tunnelBaseUrl: string,
  mcpBinPath = defaultNodeMcpBinPath(),
): NodeExecuteRunRequest {
  const runToken = input.env.VAEL_RUN_TOKEN;
  const isInternalMcp = (name: string) => name === BRAND.mcpServerName || name === "vael";
  const hasExistingVaelMcp = input.mcpServers.some((s) => isInternalMcp(s.name));
  const shouldEnableVaelMcp =
    input.enableVaelMcp === true || (input.enableVaelMcp === undefined && hasExistingVaelMcp);

  const nonVaelServers = input.mcpServers.filter((s) => !isInternalMcp(s.name));
  const mcpServers: NodeMcpServerSpec[] =
    shouldEnableVaelMcp && runToken
      ? [
          {
            name: BRAND.mcpServerName,
            command: process.execPath,
            args: [mcpBinPath, "--hub-url", tunnelBaseUrl, "--run-token", runToken],
            env: {},
          },
          ...nonVaelServers,
        ]
      : nonVaelServers;

  return {
    ...input,
    env: {
      ...input.env,
      VAEL_HUB_URL: tunnelBaseUrl,
    },
    mcpServers,
  };
}
