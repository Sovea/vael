import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import {
  BRAND,
  buildPairingUri,
  DEFAULT_NODE_LISTEN_PORT,
  DEFAULT_PAIRING_TTL_MS,
  type NetworkAddressCandidate,
  type NodeDescriptor,
  type NodeDrainResult,
  type NodeManagedRunSummary,
  NodePairExchangeRequestSchema,
  PROTOCOL_VERSION,
} from "@vael/shared";
import { WebSocketServer } from "ws";
import type { LocalInProcessNode } from "./local-node.js";
import {
  type DiscoveredHostAddresses,
  discoverHostAddresses,
  rankHostAddresses,
  selectAlternateCandidateUrls,
} from "./network-addresses.js";
import { NodeRpcSession, type NodeRpcSessionOptions } from "./node-rpc-session.js";
import { constantTimeHexEquals, OneTimeCodeGate, sha256Hex } from "./one-time-code.js";

const MAX_PAIRING_ATTEMPTS = 5;
const MAX_JSON_BODY_BYTES = 64 * 1024;

export interface NodePairingState {
  hubId: string;
  hubLabel: string | null;
  tokenHash: string;
  pairedAt: number;
}

export interface ActivePairingCode {
  code: string;
  codeHash: string;
  expiresAt: number;
  rebind: boolean;
  failedAttempts: number;
}

export interface IssuedNodePairingCode {
  code: string;
  expiresAt: number;
  url: string;
  alternateUrls: string[];
  candidates: NetworkAddressCandidate[];
  skippedInterfaces: string[];
  pairingUri: string;
  rebind: boolean;
  alreadyPaired: boolean;
  pairedHubLabel: string | null;
}

export interface VaelNodeServerOptions extends NodeRpcSessionOptions {
  host?: string;
  port?: number;
  advertiseUrl?: string;
  preferredInterface?: string;
  initialPairing?: NodePairingState | null;
  controlToken?: string;
  onPaired?: (pairing: NodePairingState) => Promise<void> | void;
  onUnpaired?: () => Promise<void> | void;
}

function parseBearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

function isLoopbackRemoteAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_JSON_BODY_BYTES) {
      throw new Error("Request body too large");
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw) as unknown;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": String(Buffer.byteLength(payload)),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

/**
 * Lightweight listening execution node (`vael node serve`).
 * Exposes a pairing code exchange endpoint and an authenticated `/ws/node` WebSocket endpoint
 * so a Vael Hub can initiate and maintain the connection directly from the Hub UI/CLI.
 *
 * Strictly SQLite-free: persists only minimal pairing metadata via `onPaired` / `onUnpaired`.
 */
export class VaelNodeServer {
  readonly session: NodeRpcSession;
  readonly localNode: LocalInProcessNode;
  readonly descriptor: NodeDescriptor;
  readonly controlToken: string;

  private readonly host: string;
  private readonly port: number;
  private readonly configuredAdvertiseUrl?: string;
  private readonly preferredInterface?: string;
  private readonly onPaired?: (pairing: NodePairingState) => Promise<void> | void;
  private readonly onUnpaired?: () => Promise<void> | void;

  private httpServer: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private boundHost = "127.0.0.1";
  private boundPort = 0;
  private discoveredAddresses: DiscoveredHostAddresses | null = null;
  private pairing: NodePairingState | null;
  private readonly pairingCodeGate = new OneTimeCodeGate<{ rebind: boolean }>({
    maxAttempts: MAX_PAIRING_ATTEMPTS,
  });

  constructor(options: VaelNodeServerOptions) {
    this.session = new NodeRpcSession(options);
    this.localNode = this.session.localNode;
    this.descriptor = this.session.descriptor;
    this.host = options.host ?? "0.0.0.0";
    this.port = options.port ?? DEFAULT_NODE_LISTEN_PORT;
    this.configuredAdvertiseUrl = options.advertiseUrl;
    this.preferredInterface = options.preferredInterface;
    this.pairing = options.initialPairing ?? null;
    this.controlToken =
      options.controlToken?.trim() || `vnc_${crypto.randomBytes(24).toString("hex")}`;
    this.onPaired = options.onPaired;
    this.onUnpaired = options.onUnpaired;
  }

  getPairingState(): NodePairingState | null {
    return this.pairing ? { ...this.pairing } : null;
  }

  isConnected(): boolean {
    return this.session.isConnected();
  }

  isDraining(): boolean {
    return this.session.isDraining();
  }

  getActiveRunCount(): number {
    return this.session.getActiveRunCount();
  }

  getManagedRunSummaries(): NodeManagedRunSummary[] {
    return this.session.getManagedRunSummaries();
  }

  requestDrain(exitWhenIdle = false, restartOnExit = false): NodeDrainResult {
    return this.session.requestDrain(exitWhenIdle, restartOnExit);
  }

  cancelDrain(): NodeDrainResult {
    return this.session.cancelDrain();
  }

  private resolveAddressesSync(overrides?: {
    advertiseUrl?: string;
    preferredInterface?: string;
  }): DiscoveredHostAddresses {
    const hasOverrides = Boolean(
      overrides?.advertiseUrl?.trim() || overrides?.preferredInterface?.trim(),
    );
    if (!hasOverrides && this.discoveredAddresses) {
      return this.discoveredAddresses;
    }
    return rankHostAddresses({
      boundHost: this.boundHost,
      port: this.boundPort || this.port,
      configuredUrl: overrides?.advertiseUrl?.trim() || this.configuredAdvertiseUrl,
      preferredInterface: overrides?.preferredInterface?.trim() || this.preferredInterface,
    });
  }

  getAdvertiseUrl(): string {
    if (this.configuredAdvertiseUrl?.trim()) {
      return this.configuredAdvertiseUrl.trim().replace(/\/+$/, "");
    }
    const discovered = this.resolveAddressesSync();
    return discovered.candidates[0]?.url ?? `http://127.0.0.1:${this.boundPort || this.port}`;
  }

  private buildIssuedPairingPayload(
    options: {
      ttlMs?: number;
      rebind?: boolean;
      advertiseUrl?: string;
    },
    discovered: DiscoveredHostAddresses,
  ): IssuedNodePairingCode {
    const rebind = Boolean(options.rebind);
    const { code, expiresAt } = this.pairingCodeGate.issue({
      ttlMs: options.ttlMs,
      meta: { rebind },
    });
    const explicitUrl = options.advertiseUrl?.trim().replace(/\/+$/, "");
    const url =
      explicitUrl ||
      discovered.candidates[0]?.url ||
      `http://127.0.0.1:${this.boundPort || this.port}`;
    const alternateUrls = explicitUrl
      ? []
      : selectAlternateCandidateUrls(discovered.candidates, url, 3);
    return {
      code,
      expiresAt,
      url,
      alternateUrls,
      candidates: discovered.candidates,
      skippedInterfaces: discovered.skippedInterfaces,
      pairingUri: buildPairingUri(url, code, alternateUrls),
      rebind,
      alreadyPaired: Boolean(this.pairing),
      pairedHubLabel: this.pairing?.hubLabel ?? this.pairing?.hubId ?? null,
    };
  }

  /**
   * Issues a new single-use pairing code synchronously using cached/ranked host addresses.
   */
  issuePairingCode(options?: {
    ttlMs?: number;
    rebind?: boolean;
    advertiseUrl?: string;
    preferredInterface?: string;
  }): IssuedNodePairingCode {
    const discovered = this.resolveAddressesSync({
      advertiseUrl: options?.advertiseUrl,
      preferredInterface: options?.preferredInterface,
    });
    return this.buildIssuedPairingPayload(options ?? {}, discovered);
  }

  /**
   * Refreshes OS routing/Tailscale discovery and issues a new single-use multi-candidate pairing code.
   */
  async issuePairingCodeAsync(options?: {
    ttlMs?: number;
    rebind?: boolean;
    advertiseUrl?: string;
    preferredInterface?: string;
  }): Promise<IssuedNodePairingCode> {
    const discovered = await discoverHostAddresses({
      boundHost: this.boundHost,
      port: this.boundPort || this.port,
      configuredUrl: options?.advertiseUrl?.trim() || this.configuredAdvertiseUrl,
      preferredInterface: options?.preferredInterface?.trim() || this.preferredInterface,
    });
    if (!options?.advertiseUrl?.trim() && !options?.preferredInterface?.trim()) {
      this.discoveredAddresses = discovered;
    }
    return this.buildIssuedPairingPayload(options ?? {}, discovered);
  }

  async start(): Promise<{
    host: string;
    port: number;
    url: string;
    advertiseUrl: string;
    wsUrl: string;
  }> {
    if (this.httpServer) {
      const advertiseUrl = this.getAdvertiseUrl();
      return {
        host: this.boundHost,
        port: this.boundPort,
        url: `http://${this.boundHost}:${this.boundPort}`,
        advertiseUrl,
        wsUrl: `${advertiseUrl.replace(/^http/i, "ws")}/ws/node`,
      };
    }

    const server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res).catch(() => {
        if (!res.headersSent) {
          sendJson(res, 500, {
            error: { code: "INTERNAL_ERROR", message: "Internal server error" },
          });
        } else if (!res.writableEnded) {
          res.end();
        }
      });
    });
    const wss = new WebSocketServer({ noServer: true });

    server.on("upgrade", (req, socket, head) => {
      let reqUrl: URL;
      try {
        reqUrl = new URL(req.url ?? "/", "http://localhost");
      } catch {
        socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
        socket.destroy();
        return;
      }
      if (reqUrl.pathname !== "/ws/node") {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.destroy();
        return;
      }

      const bearer = parseBearerToken(req.headers.authorization);
      if (!this.verifyPairedToken(bearer)) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        void this.session.attachOpenSocket(ws).catch(() => {
          if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
            ws.terminate();
          }
        });
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.port, this.host, () => {
        server.off("error", reject);
        resolve();
      });
    });

    const addr = server.address() as AddressInfo;
    this.httpServer = server;
    this.wss = wss;
    this.boundHost = addr.address === "::" ? "0.0.0.0" : addr.address;
    this.boundPort = addr.port;
    this.discoveredAddresses = await discoverHostAddresses({
      boundHost: this.boundHost,
      port: this.boundPort,
      configuredUrl: this.configuredAdvertiseUrl,
      preferredInterface: this.preferredInterface,
    });
    const advertiseUrl = this.getAdvertiseUrl();

    return {
      host: this.boundHost,
      port: this.boundPort,
      url: `http://${this.boundHost}:${this.boundPort}`,
      advertiseUrl,
      wsUrl: `${advertiseUrl.replace(/^http/i, "ws")}/ws/node`,
    };
  }

  async stop(): Promise<void> {
    await this.session.dispose();
    if (this.wss) {
      const wss = this.wss;
      this.wss = null;
      for (const client of wss.clients) {
        try {
          client.terminate();
        } catch {
          // Ignore already-closed WebSocket clients during shutdown
        }
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
    if (this.httpServer) {
      const srv = this.httpServer;
      this.httpServer = null;
      if ("closeIdleConnections" in srv && typeof srv.closeIdleConnections === "function") {
        srv.closeIdleConnections();
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if ("closeAllConnections" in srv && typeof srv.closeAllConnections === "function") {
            srv.closeAllConnections();
          }
          resolve();
        }, 1_500);
        timer.unref();
        srv.close(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  private verifyPairedToken(token: string | null): boolean {
    if (!token || !this.pairing) return false;
    return constantTimeHexEquals(sha256Hex(token), this.pairing.tokenHash);
  }

  private verifyControlRequest(req: http.IncomingMessage): boolean {
    if (!isLoopbackRemoteAddress(req.socket.remoteAddress)) return false;
    const bearer = parseBearerToken(req.headers.authorization);
    if (!bearer) return false;
    return constantTimeHexEquals(sha256Hex(bearer), sha256Hex(this.controlToken));
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    let reqUrl: URL;
    try {
      reqUrl = new URL(req.url ?? "/", "http://localhost");
    } catch {
      sendJson(res, 400, { error: { code: "VALIDATION_ERROR", message: "Malformed request URL" } });
      return;
    }
    const method = (req.method ?? "GET").toUpperCase();

    if (method === "GET" && reqUrl.pathname === "/health") {
      sendJson(res, 200, {
        ok: true,
        nodeId: this.descriptor.id,
        pid: process.pid,
        appVersion: this.descriptor.appVersion ?? null,
        protocolVersion: this.descriptor.protocolVersion ?? PROTOCOL_VERSION,
        minProtocolVersion: this.descriptor.minProtocolVersion ?? 1,
        capabilities: this.descriptor.capabilities ?? [],
        updateStrategy: this.descriptor.updateStrategy ?? "manual",
        mode: "node_server",
        paired: Boolean(this.pairing),
        connected: this.session.isConnected(),
      });
      return;
    }

    // Loopback-only local CLI control routes
    if (reqUrl.pathname === "/control/status" && method === "GET") {
      if (!this.verifyControlRequest(req)) {
        sendJson(res, 401, { error: { code: "UNAUTHORIZED", message: "Control auth required" } });
        return;
      }
      const activeExpiry = this.pairingCodeGate.getActiveExpiry();
      sendJson(res, 200, {
        nodeId: this.descriptor.id,
        name: this.descriptor.name,
        tags: this.descriptor.tags,
        advertiseUrl: this.getAdvertiseUrl(),
        paired: Boolean(this.pairing),
        pairedHubId: this.pairing?.hubId ?? null,
        pairedHubLabel: this.pairing?.hubLabel ?? null,
        connected: this.session.isConnected(),
        draining: this.session.isDraining(),
        activeRuns: this.session.getActiveRunCount(),
        pairingCodeActive: activeExpiry !== null,
        pairingCodeExpiresAt: activeExpiry,
      });
      return;
    }

    if (reqUrl.pathname === "/control/pair-code" && method === "POST") {
      if (!this.verifyControlRequest(req)) {
        sendJson(res, 401, { error: { code: "UNAUTHORIZED", message: "Control auth required" } });
        return;
      }
      let body: { ttlSeconds?: number; rebind?: boolean; advertiseUrl?: string; iface?: string } =
        {};
      try {
        body = (await readJsonBody(req)) as typeof body;
      } catch {
        sendJson(res, 400, {
          error: { code: "VALIDATION_ERROR", message: "Invalid JSON payload" },
        });
        return;
      }
      const ttlMs =
        typeof body.ttlSeconds === "number" && Number.isFinite(body.ttlSeconds)
          ? body.ttlSeconds * 1000
          : DEFAULT_PAIRING_TTL_MS;
      const issued = await this.issuePairingCodeAsync({
        ttlMs,
        rebind: Boolean(body.rebind),
        advertiseUrl: body.advertiseUrl,
        preferredInterface: body.iface,
      });
      sendJson(res, 201, issued);
      return;
    }

    // Hub-facing one-time pairing exchange
    if (reqUrl.pathname === "/pair/exchange" && method === "POST") {
      let rawBody: unknown;
      try {
        rawBody = await readJsonBody(req);
      } catch {
        sendJson(res, 400, {
          error: { code: "VALIDATION_ERROR", message: "Invalid JSON payload" },
        });
        return;
      }
      const parsed = NodePairExchangeRequestSchema.safeParse(rawBody);
      if (!parsed.success) {
        sendJson(res, 400, {
          error: { code: "VALIDATION_ERROR", message: "Invalid pairing request" },
        });
        return;
      }

      const verified = this.pairingCodeGate.verify(parsed.data.pairingCode, { consume: false });
      if (!verified.ok) {
        if (verified.reason === "inactive" || verified.reason === "expired") {
          sendJson(res, 401, {
            error: {
              code: "UNAUTHORIZED",
              message:
                "Pairing code has expired or is not active. Run 'vael node pair' on the machine to generate a fresh code.",
            },
          });
          return;
        }
        if (verified.reason === "locked_out") {
          sendJson(res, 401, {
            error: {
              code: "UNAUTHORIZED",
              message:
                "Too many invalid pairing attempts; code has been invalidated. Run 'vael node pair' for a new code.",
            },
          });
          return;
        }
        sendJson(res, 401, {
          error: {
            code: "UNAUTHORIZED",
            message: "Invalid pairing code. Check the code printed by 'vael node pair'.",
          },
        });
        return;
      }

      if (this.pairing && this.pairing.hubId !== parsed.data.hubId && !verified.meta.rebind) {
        sendJson(res, 409, {
          error: {
            code: "CONFLICT",
            message: `This machine is already paired with another ${BRAND.name} hub. Run '${BRAND.cli} node pair --rebind' on the machine to transfer pairing.`,
          },
        });
        return;
      }

      // Consume the code immediately (single-use)
      this.pairingCodeGate.clear();

      const nodeToken = `vnt_${crypto.randomBytes(32).toString("hex")}`;
      const nextPairing: NodePairingState = {
        hubId: parsed.data.hubId,
        hubLabel: parsed.data.hubLabel ?? null,
        tokenHash: sha256Hex(nodeToken),
        pairedAt: Date.now(),
      };
      this.pairing = nextPairing;
      await this.onPaired?.(nextPairing);

      sendJson(res, 200, {
        nodeId: this.descriptor.id,
        descriptor: this.descriptor,
        nodeToken,
        protocolVersion: this.descriptor.protocolVersion ?? PROTOCOL_VERSION,
        minProtocolVersion: this.descriptor.minProtocolVersion ?? 1,
        appVersion: this.descriptor.appVersion ?? null,
        capabilities: this.descriptor.capabilities ?? [],
        updateStrategy: this.descriptor.updateStrategy ?? "manual",
      });
      return;
    }

    // Hub-initiated unpair (clears binding so machine can be paired again cleanly)
    if (reqUrl.pathname === "/unpair" && method === "POST") {
      const bearer = parseBearerToken(req.headers.authorization);
      if (!this.verifyPairedToken(bearer)) {
        sendJson(res, 401, { error: { code: "UNAUTHORIZED", message: "Invalid node token" } });
        return;
      }
      this.pairing = null;
      await this.session.closeSocket();
      await this.onUnpaired?.();
      sendJson(res, 200, { unpaired: true });
      return;
    }

    sendJson(res, 404, { error: { code: "NOT_FOUND", message: "Not found" } });
  }
}
