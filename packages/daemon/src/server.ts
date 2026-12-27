import crypto from "node:crypto";
import {
  copyFileSync,
  createReadStream,
  existsSync,
  type FSWatcher,
  statSync,
  watch,
} from "node:fs";
import { readFile } from "node:fs/promises";
import type { Server as HttpServer } from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { discoverHostAddresses, selectAlternateCandidateUrls } from "@vael/node";
import {
  AgentConfigInputSchema,
  type AgentSetupProgress,
  AttachmentSourceSchema,
  type AuthSessionState,
  BatchDiscardAttachmentsInputSchema,
  BRAND,
  BrowseDirectoryInputSchema,
  buildHubHandoffUri,
  CloneRepoInputSchema,
  CloseTaskInputSchema,
  ConnectNodeInputSchema,
  CreateHubPairingCodeInputSchema,
  CreateRepoInputSchema,
  CreateTaskInputSchema,
  CreateTerminalInputSchema,
  DEFAULT_PAIRING_TTL_MS,
  DeleteTaskInputSchema,
  EnqueueMessageInputSchema,
  ExchangeHubPairingCodeInputSchema,
  GlobalSettingsSchema,
  generatePairingCode,
  HUB_CAPABILITIES,
  type HubBundleImportResponse,
  type HubHandoffPairedMachineHint,
  HubHandoffPushInputSchema,
  type HubHandoffPushResult,
  type HubHandoffReceiveCodeResponse,
  type HubHandoffStatusResponse,
  type HubMigrationState,
  type HubTlsStatus,
  isProtocolCompatible,
  isVaelError,
  type JsonRpcErrorResponse,
  JsonRpcRequestSchema,
  type JsonRpcSuccessResponse,
  ListTaskFilesInputSchema,
  MIN_PROTOCOL_VERSION,
  MountTaskRepoInputSchema,
  type NodeConnectionMode,
  type NodeDescriptor,
  NodeDrainRequestSchema,
  type NodeExecutor,
  type NodeManagedRunSummary,
  NodeMcpProxyRequestSchema,
  type NodeMcpProxyResponse,
  NodeProxyTestInputSchema,
  NodeSelfUpdateRequestSchema,
  type NodeTerminalExitEvent,
  type NodeTerminalOutputEvent,
  type NormalizedRunEvent,
  normalizeNodeHttpUrl,
  normalizePairingCode,
  type PendingPermissionRequest,
  PROTOCOL_VERSION,
  ProbeNodeEndpointsInputSchema,
  PublishArtifactInputSchema,
  PushSubscribeInputSchema,
  PushUnsubscribeInputSchema,
  parseHubHandoffInput,
  ReadTaskFileInputSchema,
  RegisterRepoInputSchema,
  RelayAuthCallbackInputSchema,
  RequestDecisionInputSchema,
  RespondAuthElicitationInputSchema,
  RespondDecisionInputSchema,
  RespondPermissionInputSchema,
  RetargetTaskMountInputSchema,
  RewindRunInputSchema,
  SeekCounselInputSchema,
  StartAgentAuthInputSchema,
  StartReviewInputSchema,
  StartRunInputSchema,
  SteerTaskInputSchema,
  TaskStatusSchema,
  UpdateNodeInputSchema,
  UpdateQueuedMessageInputSchema,
  UpdateRepoInputSchema,
  UpdateRunPermissionModeInputSchema,
  type UpdateStrategy,
  UpdateTaskInputSchema,
  UpsertAgentProfileInputSchema,
  VaelError,
  WaitRunsInputSchema,
} from "@vael/shared";
import { Hono } from "hono";
import { type RawData, type WebSocket, WebSocketServer } from "ws";
import { ZodError } from "zod";
import { isInlineSafeMimeType, parseByteRangeHeader } from "./attachments.js";
import { ClientEventSync, type HelloParams, isDetailEvent } from "./client-event-sync.js";
import type { RunTokenClaims, VaelControlPlane } from "./control-plane.js";
import {
  clearHubMigrationState,
  exportHubBundle,
  importHubBundle,
  parseAndVerifyHubBundle,
  readHubMigrationState,
  writeHubMigrationState,
} from "./hub-migration.js";
import { HubOutboundNodeManager } from "./outbound-node-manager.js";
import { RemoteWsNodeExecutor } from "./remote-node.js";
import { UpdateService } from "./services/update-service.js";
import {
  type DaemonTlsPaths,
  disabledHubTlsStatus,
  loadAndValidateTlsMaterial,
  refreshHubTlsExpiry,
} from "./tls.js";
import { attachWsLiveness, DEFAULT_NODE_HEARTBEAT_TIMEOUT_MS } from "./ws-liveness.js";
import { constantTimeEquals, parseBearerToken, WsTicketStore } from "./ws-tickets.js";

export interface VaelServerOptions {
  host?: string;
  port?: number;
  authToken?: string;
  webDistDir?: string | null;
  wsPingIntervalMs?: number;
  wsPongTimeoutMs?: number;
  wsNodeHeartbeatTimeoutMs?: number;
  /** How long a `/ws/client` connection may stay silent before live events flow without `hello`. */
  helloGraceMs?: number;
  updateService?: UpdateService;
  disableAutoUpdateCheck?: boolean;
  /** Optional native TLS certificate/key paths. When set, serves HTTPS and WSS directly. */
  tls?: DaemonTlsPaths;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".wasm": "application/wasm",
};

function defaultWebDistDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const bundledWebDir = path.resolve(here, "../web");
  if (existsSync(path.join(bundledWebDir, "index.html"))) {
    return bundledWebDir;
  }
  return path.resolve(here, "../../web/dist");
}

function buildSafeContentDisposition(
  disposition: "inline" | "attachment",
  filename: string,
): string {
  const asciiFallback =
    filename
      .replace(/[^\x20-\x7e]/g, "_")
      .replace(/["\\]/g, "_")
      .trim() || "attachment";
  const encoded = encodeURIComponent(filename).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

interface ActiveHandoffReceiveCode {
  codeHash: string;
  expiresAt: number;
  failedAttempts: number;
}

const MAX_HANDOFF_CODE_ATTEMPTS = 5;
const HANDOFF_PROBE_TIMEOUT_MS = 4_000;
const HANDOFF_PUSH_TIMEOUT_MS = 120_000;

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function constantTimeHexEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function suggestHubUrlFromNodeEndpoint(endpointUrl: string | null | undefined): string | null {
  if (!endpointUrl) return null;
  try {
    const parsed = new URL(normalizeNodeHttpUrl(endpointUrl));
    const protocol = parsed.protocol === "https:" ? "https:" : "http:";
    const host = parsed.hostname.includes(":") ? `[${parsed.hostname}]` : parsed.hostname;
    return `${protocol}//${host}:${BRAND.defaultHubPort}`;
  } catch {
    return null;
  }
}

function isMigratedBlockedMutation(method: string, reqPath: string): boolean {
  if (method !== "POST") return false;
  if (reqPath === "/api/tasks") return true;
  if (/^\/api\/tasks\/[^/]+\/(runs|queue|steer|reviews|counsel|mounts)(?:\/|$)/.test(reqPath)) {
    return true;
  }
  return false;
}

export class VaelServer {
  readonly app: Hono;
  controlPlane: VaelControlPlane;
  private readonly host: string;
  private readonly port: number;
  private readonly authToken?: string;
  private readonly wsTickets = new WsTicketStore();
  private readonly webDistDir: string | null;
  private readonly wsPingIntervalMs?: number;
  private readonly wsPongTimeoutMs?: number;
  private readonly wsNodeHeartbeatTimeoutMs?: number;
  private readonly tlsConfig?: DaemonTlsPaths;
  private tlsStatus: HubTlsStatus = disabledHubTlsStatus();
  private tlsWatchers: FSWatcher[] = [];
  private tlsReloadTimer: NodeJS.Timeout | null = null;
  private httpServer: HttpServer | https.Server | null = null;
  private boundUrl: string | null = null;
  private wss: WebSocketServer | null = null;
  private unsubscribeEvents: (() => void) | null = null;
  private unsubscribeTransient: (() => void) | null = null;
  private readonly wsClients = new Set<WebSocket>();
  private readonly wsNodes = new Set<WebSocket>();
  private readonly wsNodeById = new Map<string, WebSocket>();
  private readonly wsTerminals = new Set<WebSocket>();
  private readonly clientSync: ClientEventSync;
  private readonly outboundNodes: HubOutboundNodeManager;
  private readonly updateService: UpdateService;
  private reloadingControlPlane = false;
  private activeHandoffReceiveCode: ActiveHandoffReceiveCode | null = null;
  private migratedState: HubMigrationState | null = null;

  get appVersion(): string {
    return this.updateService.appVersion;
  }
  private readonly pairExchangeAttempts: number[] = [];

  constructor(controlPlane: VaelControlPlane, options: VaelServerOptions = {}) {
    this.controlPlane = controlPlane;
    this.migratedState = readHubMigrationState(controlPlane.dataDir);
    this.clientSync = new ClientEventSync(
      {
        getLatestEventSeq: () => this.controlPlane.getLatestEventSeq(),
        listEvents: (opts) => this.controlPlane.listEvents(opts),
      },
      {
        helloGraceMs: options.helloGraceMs,
      },
    );
    this.host = options.host ?? "127.0.0.1";
    this.port = options.port ?? BRAND.defaultHubPort;
    this.authToken = options.authToken;
    this.webDistDir = options.webDistDir === undefined ? defaultWebDistDir() : options.webDistDir;
    this.wsPingIntervalMs = options.wsPingIntervalMs;
    this.wsPongTimeoutMs = options.wsPongTimeoutMs;
    this.wsNodeHeartbeatTimeoutMs = options.wsNodeHeartbeatTimeoutMs;
    this.tlsConfig = options.tls;
    this.updateService =
      options.updateService ??
      new UpdateService({
        dataDir: controlPlane.dataDir,
        webDistDir: this.webDistDir,
        disableAutoCheck: options.disableAutoUpdateCheck,
        getProxyConfig: () => this.controlPlane.getLocalNodeProxyConfig(),
      });
    this.outboundNodes = new HubOutboundNodeManager({
      listLinks: () => this.controlPlane.listOutboundNodeLinks(),
      getLink: (nodeId) => this.controlPlane.getOutboundNodeLink(nodeId),
      attachOpenSocket: (ws, opts) => {
        attachWsLiveness(ws, {
          pingIntervalMs: this.wsPingIntervalMs,
          timeoutMs: this.wsPongTimeoutMs,
          messageTimeoutMs: this.wsNodeHeartbeatTimeoutMs ?? DEFAULT_NODE_HEARTBEAT_TIMEOUT_MS,
        });
        this.handleNodeWebSocket(ws, {
          connectionMode: "hub_outbound",
          expectedNodeId: opts.nodeId,
          endpointUrl: opts.endpointUrl,
          preserveHubMetadata: true,
          onRegistered: opts.onRegistered,
        });
      },
      onLinkError: (nodeId, errorMessage) => {
        try {
          this.controlPlane.setNodeLastError(nodeId, errorMessage);
        } catch {
          // Ignore if control plane is shutting down
        }
      },
      onLinkConnected: (nodeId) => {
        try {
          this.controlPlane.setNodeLastError(nodeId, null);
        } catch {
          // Ignore if control plane is shutting down
        }
      },
      logger: this.controlPlane.logger,
    });
    this.app = this.buildHttpApp();
  }

  private authenticateMcpHeader(
    authHeader: string | undefined,
    options?: { allowAdviser?: boolean },
  ): RunTokenClaims {
    const token = (authHeader ?? "").replace(/^Bearer\s+/i, "").trim();
    if (!token) {
      throw new VaelError("UNAUTHORIZED", "Missing run bearer token");
    }
    const claims = this.controlPlane.authenticateRunToken(token);
    // An adviser's token only fetches its attachments: every other endpoint could show it the
    // answer it must not see, or let it act on the task.
    if (!options?.allowAdviser && this.controlPlane.isAdviserRun(claims.runId)) {
      throw new VaelError("UNAUTHORIZED", `Advisers cannot use ${BRAND.name} tools`);
    }
    return claims;
  }

  private buildHttpApp(): Hono {
    const app = new Hono();

    // User/Client API auth (MCP endpoints use their own run-scoped token; /api/auth/status is
    // an unauthenticated probe returning only booleans so browsers can render the Auth Gate;
    // /api/nodes/pair-exchange authenticates via a single-use Hub pairing code;
    // /api/system/hub-bundle/import may authenticate via a single-use X-Vael-Handoff-Code header).
    app.use("/api/*", async (c, next) => {
      if (
        c.req.path.startsWith("/api/mcp/") ||
        c.req.path === "/api/auth/status" ||
        c.req.path === "/api/nodes/pair-exchange"
      ) {
        await next();
        return;
      }
      const hasHandoffCodeHeader =
        c.req.path === "/api/system/hub-bundle/import" &&
        Boolean(c.req.header("x-vael-handoff-code")?.trim());
      if (
        !hasHandoffCodeHeader &&
        this.authToken &&
        !constantTimeEquals(parseBearerToken(c.req.header("authorization")), this.authToken)
      ) {
        return c.json({ error: { code: "UNAUTHORIZED", message: "Invalid auth token" } }, 401);
      }
      if (this.migratedState && isMigratedBlockedMutation(c.req.method, c.req.path)) {
        return c.json(
          {
            error: {
              code: "CONFLICT",
              message: `This Hub was migrated to ${this.migratedState.migratedToUrl}. Open the new Hub or unlock this Hub in Settings → General to resume writing here.`,
              details: { migrated: this.migratedState },
            },
          },
          409,
        );
      }
      await next();
    });

    app.get("/api/auth/status", (c) => {
      const authRequired = Boolean(this.authToken);
      const authenticated =
        !this.authToken ||
        constantTimeEquals(parseBearerToken(c.req.header("authorization")), this.authToken);
      return c.json({ authRequired, authenticated });
    });

    // Browsers cannot send headers on a WebSocket handshake: they trade their bearer token for a
    // short-lived single-use ticket here and connect with `?ticket=` instead of the token itself.
    app.post("/api/ws-tickets", (c) => c.json(this.wsTickets.issue(), 201));

    app.onError((err, c) => {
      if (isVaelError(err)) {
        return c.json({ error: err.toJSON() }, err.httpStatus as 400 | 401 | 404 | 409 | 500 | 503);
      }
      if (err instanceof ZodError) {
        return c.json(
          {
            error: {
              code: "VALIDATION_ERROR",
              message: "Invalid request payload",
              details: { issues: err.issues },
            },
          },
          400,
        );
      }
      this.controlPlane.logger.error({ err }, "Unhandled HTTP error");
      return c.json(
        { error: { code: "INTERNAL_ERROR", message: err.message || "Internal server error" } },
        500,
      );
    });

    app.get("/health", (c) => {
      return c.json({
        ok: true,
        pid: process.pid,
        appVersion: this.updateService.appVersion,
        protocolVersion: PROTOCOL_VERSION,
        minProtocolVersion: MIN_PROTOCOL_VERSION,
        webBuildHash: this.updateService.currentWebBuildHash,
        hubCapabilities: [...HUB_CAPABILITIES],
        tls: { enabled: this.tlsStatus.enabled },
        migrated: this.migratedState,
        ...this.controlPlane.getRuntimeHealth(),
      });
    });

    // --- Native TLS Status & Zero-Downtime Reload ---
    app.get("/api/system/tls", (c) => {
      return c.json({ tls: this.getTlsStatus() });
    });

    app.post("/api/system/tls/reload", async (c) => {
      const tls = await this.reloadTlsCertificate();
      return c.json({ tls });
    });

    // --- System Version & Self-Update ---
    app.get("/api/system/update", (c) => {
      return c.json({ update: this.updateService.getStatus() });
    });

    app.post("/api/system/update/check", async (c) => {
      const update = await this.updateService.checkNow();
      return c.json({ update });
    });

    app.post("/api/system/update/apply", async (c) => {
      const raw = (await c.req.json().catch(() => ({}))) as {
        targetVersion?: unknown;
        force?: unknown;
      };
      const health = this.controlPlane.getRuntimeHealth();
      const result = this.updateService.applyHubUpdate({
        targetVersion: typeof raw.targetVersion === "string" ? raw.targetVersion : undefined,
        force: raw.force === true,
        activeRuns: health.activeRuns,
        mode: health.mode,
      });
      return c.json({ result });
    });

    // --- Hub Migration Bundle Export / Import & Seamless Handoff ---
    app.get("/api/system/hub-handoff/status", (c) => {
      return c.json(this.getHubHandoffStatus());
    });

    app.post("/api/system/hub-handoff/receive-code", async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as { ttlSeconds?: unknown };
      const ttlSeconds =
        typeof body.ttlSeconds === "number" && Number.isFinite(body.ttlSeconds)
          ? body.ttlSeconds
          : undefined;
      const hostHeader = c.req.header("host") ?? undefined;
      const issued = await this.issueHandoffReceiveCode({ ttlSeconds, hostHeader });
      return c.json(issued, 201);
    });

    app.post("/api/system/hub-handoff/push", async (c) => {
      const input = HubHandoffPushInputSchema.parse(await c.req.json());
      const result = await this.pushHubHandoffToTarget(input);
      return c.json(result, 200);
    });

    app.post("/api/system/hub-handoff/clear", (c) => {
      const cleared = this.clearMigratedState();
      return c.json({ ok: true, cleared, migrated: this.migratedState });
    });

    app.post("/api/system/hub-bundle/export", async (c) => {
      const allowActiveRuns = c.req.query("allowActiveRuns") === "1";
      const exported = exportHubBundle({
        dataDir: this.controlPlane.dataDir,
        sqlite: this.controlPlane.sqlite,
        allowActiveRuns,
      });
      const headers: Record<string, string> = {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename="${BRAND.cli}-hub.vael-hub"`,
        "Content-Length": String(exported.bundleBytes),
        "X-Vael-Bundle-Sha256": exported.bundleSha256,
        "X-Vael-Remapped-Legacy": exported.manifest.remappedFromLegacy ? "1" : "0",
      };
      if (exported.manifest.sourceNodeId) {
        headers["X-Vael-Source-Node-Id"] = exported.manifest.sourceNodeId;
      }
      return new Response(new Uint8Array(exported.buffer), {
        status: 200,
        headers,
      });
    });

    app.post("/api/system/hub-bundle/import", async (c) => {
      const handoffCodeHeader = c.req.header("x-vael-handoff-code");
      if (handoffCodeHeader !== undefined) {
        this.consumeHandoffReceiveCode(handoffCodeHeader);
      }
      const force = c.req.query("force") === "1";
      const arrayBuf = await c.req.arrayBuffer();
      if (arrayBuf.byteLength === 0) {
        throw new VaelError("VALIDATION_ERROR", "Request body must contain a .vael-hub bundle.");
      }
      const result = await this.importAndReloadHubBundle(Buffer.from(arrayBuf), { force });
      return c.json(result, 201);
    });

    // --- Settings & ACP Agent Catalog ---
    app.get("/api/settings", (c) => c.json({ settings: this.controlPlane.getSettings() }));

    app.put("/api/settings", async (c) => {
      const body = GlobalSettingsSchema.partial().parse(await c.req.json());
      const settings = this.controlPlane.updateSettings(body);
      return c.json({ settings });
    });

    // --- Web Push (PWA Background Notifications) ---
    app.get("/api/push/status", (c) => {
      const endpoint = c.req.query("endpoint") || undefined;
      return c.json(this.controlPlane.getPushStatus(endpoint));
    });

    app.post("/api/push/subscribe", async (c) => {
      const body = PushSubscribeInputSchema.parse(await c.req.json());
      const ua = c.req.header("user-agent") ?? "";
      const subscription = this.controlPlane.subscribePush(body, ua);
      return c.json({ subscription, status: this.controlPlane.getPushStatus(body.endpoint) }, 201);
    });

    app.post("/api/push/unsubscribe", async (c) => {
      const body = PushUnsubscribeInputSchema.parse(await c.req.json());
      const res = this.controlPlane.unsubscribePush(body.endpoint);
      return c.json({ ...res, status: this.controlPlane.getPushStatus() });
    });

    app.post("/api/push/test", async (c) => {
      const result = await this.controlPlane.sendTestPush();
      return c.json({ result });
    });

    app.get("/api/orchestrator/preview", async (c) => {
      const preview = await this.controlPlane.getOrchestratorPreview();
      return c.json({ preview });
    });

    app.get("/api/orchestrator/stats", (c) => {
      const days = Number(c.req.query("days"));
      const stats = this.controlPlane.getOrchestratorStats(
        Number.isFinite(days) && days > 0 ? days : undefined,
      );
      return c.json({ stats });
    });

    app.get("/api/nodes", (c) => c.json({ nodes: this.controlPlane.listNodes() }));

    app.get("/api/hub/addresses", async (c) => {
      const addr = this.httpServer?.address();
      const listenPort =
        addr && typeof addr === "object" && typeof addr.port === "number" ? addr.port : this.port;
      const discovered = await discoverHostAddresses({
        boundHost: this.host,
        port: listenPort,
        protocol: this.tlsStatus.enabled ? "https" : "http",
      });
      return c.json({
        listenHost: this.host,
        listenPort,
        loopbackOnly: discovered.loopbackOnly,
        candidates: discovered.candidates,
        skippedInterfaces: discovered.skippedInterfaces,
      });
    });

    app.post("/api/nodes/probe", async (c) => {
      const body = ProbeNodeEndpointsInputSchema.parse(await c.req.json());
      const result = await this.controlPlane.probeNodeEndpoints(body);
      return c.json(result, 200);
    });

    app.post("/api/nodes/connect", async (c) => {
      const body = ConnectNodeInputSchema.parse(await c.req.json());
      const paired = await this.controlPlane.connectRemoteNode(body);
      await this.outboundNodes.connectNode(
        {
          nodeId: paired.node.id,
          endpointUrl: paired.endpointUrl,
          outboundToken: paired.outboundToken,
        },
        { waitConnectedMs: 3_500 },
      );
      const latest = this.controlPlane.getNode(paired.node.id);
      return c.json({ node: latest }, 201);
    });

    app.post("/api/nodes/pairing-codes", async (c) => {
      const body = CreateHubPairingCodeInputSchema.parse(await c.req.json().catch(() => ({})));
      const pairingCode = this.controlPlane.issueHubPairingCode(body.ttlSeconds);
      return c.json({ pairingCode }, 201);
    });

    app.post("/api/nodes/pair-exchange", async (c) => {
      const now = Date.now();
      while (
        this.pairExchangeAttempts.length > 0 &&
        (this.pairExchangeAttempts[0] ?? 0) < now - 60_000
      ) {
        this.pairExchangeAttempts.shift();
      }
      if (this.pairExchangeAttempts.length >= 15) {
        throw new VaelError(
          "UNAUTHORIZED",
          "Too many pairing attempts; wait a moment and try again.",
        );
      }
      this.pairExchangeAttempts.push(now);
      const body = ExchangeHubPairingCodeInputSchema.parse(await c.req.json());
      const result = this.controlPlane.exchangeHubPairingCode(body);
      return c.json(result, 200);
    });

    app.patch("/api/nodes/:id", async (c) => {
      const nodeId = c.req.param("id");
      const body = UpdateNodeInputSchema.parse(await c.req.json());
      const { endpointChanged } = this.controlPlane.updateNode(nodeId, body);
      if (endpointChanged) {
        await this.outboundNodes.reconnectNode(nodeId, { waitConnectedMs: 2_500 });
      }
      return c.json({ node: this.controlPlane.getNode(nodeId) });
    });

    app.post("/api/nodes/:id/proxy/test", async (c) => {
      const nodeId = c.req.param("id");
      const body = NodeProxyTestInputSchema.parse(await c.req.json().catch(() => ({})));
      const result = await this.controlPlane.testNodeProxy(nodeId, body);
      return c.json({ result });
    });

    app.post("/api/nodes/:id/reconnect", async (c) => {
      const nodeId = c.req.param("id");
      const link = this.controlPlane.getOutboundNodeLink(nodeId);
      if (!link) {
        throw new VaelError(
          "VALIDATION_ERROR",
          "Only direct-link (hub_outbound) machines can be reconnected from the hub",
        );
      }
      await this.outboundNodes.connectNode(link, { waitConnectedMs: 3_500 });
      return c.json({ node: this.controlPlane.getNode(nodeId) });
    });

    app.delete("/api/nodes/:id", async (c) => {
      const nodeId = c.req.param("id");
      const unpaired = this.controlPlane.unpairNode(nodeId);
      this.outboundNodes.disconnectNode(nodeId);
      const existingSock = this.wsNodeById.get(nodeId);
      if (existingSock) {
        this.wsNodeById.delete(nodeId);
        try {
          existingSock.close(4003, "Node unpaired");
        } catch {
          existingSock.terminate();
        }
      }
      if (unpaired.endpointUrl && unpaired.outboundToken) {
        // Best-effort notify remote node server so it clears its hub binding cleanly
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 4_000);
        timer.unref();
        void fetch(`${unpaired.endpointUrl}/unpair`, {
          method: "POST",
          headers: { Authorization: `Bearer ${unpaired.outboundToken}` },
          signal: controller.signal,
        })
          .catch(() => {})
          .finally(() => clearTimeout(timer));
      }
      return c.json({ removed: true, id: nodeId });
    });

    app.post("/api/nodes/:id/drain", async (c) => {
      const body = NodeDrainRequestSchema.parse(await c.req.json().catch(() => ({})));
      const result = await this.controlPlane.drainNode(c.req.param("id"), body);
      return c.json({ result });
    });

    app.post("/api/nodes/:id/update", async (c) => {
      const raw = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
      const status = this.updateService.getStatus();
      const body = NodeSelfUpdateRequestSchema.parse({
        targetVersion: raw.targetVersion ?? status.latestVersion ?? status.currentVersion,
        registryUrl: raw.registryUrl ?? status.registryUrl,
        waitForIdle: raw.waitForIdle ?? true,
      });
      const result = await this.controlPlane.updateRemoteNode(c.req.param("id"), body);
      return c.json({ result });
    });

    app.get("/api/agents", async (c) => {
      const refresh = c.req.query("refresh") === "true";
      const nodeId = c.req.query("nodeId");
      const agents = await this.controlPlane.listAgents({ nodeId, refreshRegistry: refresh });
      return c.json({ agents });
    });

    app.get("/api/agents/setup-progress", (c) => {
      const nodeId = c.req.query("nodeId") || undefined;
      return c.json({ progress: this.controlPlane.listActiveAgentSetupProgress(nodeId) });
    });

    app.post("/api/agents/:id/install", async (c) => {
      const agentId = c.req.param("id");
      const nodeId = c.req.query("nodeId");
      if (c.req.query("async") === "true") {
        void this.controlPlane.installAgent(agentId, nodeId).catch((err) => {
          this.controlPlane.logger.warn({ err, agentId, nodeId }, "Async agent install ended");
        });
        return c.json({ accepted: true, agentId }, 202);
      }
      const result = await this.controlPlane.installAgent(agentId, nodeId);
      return c.json({ result });
    });

    app.post("/api/agents/:id/probe", async (c) => {
      const nodeId = c.req.query("nodeId");
      const result = await this.controlPlane.probeAgent(c.req.param("id"), nodeId);
      return c.json({ result });
    });

    app.post("/api/agents/:id/setup", async (c) => {
      const agentId = c.req.param("id");
      const nodeId = c.req.query("nodeId");
      if (c.req.query("async") === "true") {
        void this.controlPlane.setupAgent(agentId, nodeId).catch((err) => {
          this.controlPlane.logger.warn({ err, agentId, nodeId }, "Async agent setup ended");
        });
        return c.json({ accepted: true, agentId }, 202);
      }
      const result = await this.controlPlane.setupAgent(agentId, nodeId);
      return c.json({ result });
    });

    app.post("/api/agents/:id/setup/cancel", async (c) => {
      const nodeId = c.req.query("nodeId");
      const result = await this.controlPlane.cancelAgentSetup(c.req.param("id"), nodeId);
      return c.json({ result });
    });

    app.post("/api/agents/:id/auth/start", async (c) => {
      const body = StartAgentAuthInputSchema.parse(await c.req.json());
      const session = await this.controlPlane.startAgentAuth(c.req.param("id"), body);
      return c.json({ session });
    });

    app.get("/api/agents/auth/:sessionId", (c) => {
      const session = this.controlPlane.getAuthSession(c.req.param("sessionId"));
      return c.json({ session });
    });

    app.post("/api/agents/auth/:sessionId/respond", async (c) => {
      const body = RespondAuthElicitationInputSchema.parse(await c.req.json());
      const session = await this.controlPlane.respondAgentAuth(c.req.param("sessionId"), body);
      return c.json({ session });
    });

    app.post("/api/agents/auth/:sessionId/relay-callback", async (c) => {
      const body = RelayAuthCallbackInputSchema.parse(await c.req.json());
      const relayed = await this.controlPlane.relayAgentAuthCallback(
        c.req.param("sessionId"),
        body,
      );
      return c.json(relayed);
    });

    app.post("/api/agents/auth/:sessionId/cancel", async (c) => {
      const session = await this.controlPlane.cancelAgentAuth(c.req.param("sessionId"));
      return c.json({ session });
    });

    app.post("/api/agents/:id/auth/logout", async (c) => {
      const nodeId = c.req.query("nodeId");
      const result = await this.controlPlane.logoutAgent(c.req.param("id"), nodeId);
      return c.json({ result });
    });

    app.put("/api/agents/:id/config", async (c) => {
      const body = AgentConfigInputSchema.parse(await c.req.json());
      const result = this.controlPlane.configureAgent(c.req.param("id"), body);
      return c.json({ result });
    });

    app.delete("/api/agents/:id/config", (c) => {
      const nodeId = c.req.query("nodeId");
      const result = this.controlPlane.unconfigureAgent(c.req.param("id"), nodeId);
      return c.json({ result });
    });

    // --- Agent Profiles (Universal Models Orchestrator) ---
    app.get("/api/profiles", (c) => {
      const enabledOnly = c.req.query("enabledOnly") === "true";
      return c.json({ profiles: this.controlPlane.listProfiles({ enabledOnly }) });
    });

    app.post("/api/profiles", async (c) => {
      const body = UpsertAgentProfileInputSchema.parse(await c.req.json());
      const profile = this.controlPlane.upsertProfile(body);
      return c.json({ profile }, 201);
    });

    app.put("/api/profiles/:id", async (c) => {
      const body = UpsertAgentProfileInputSchema.parse({
        ...(await c.req.json()),
        id: c.req.param("id"),
      });
      const profile = this.controlPlane.upsertProfile(body);
      return c.json({ profile });
    });

    app.delete("/api/profiles/:id", (c) => {
      const result = this.controlPlane.deleteProfile(c.req.param("id"));
      return c.json(result);
    });

    // --- Inbox ---
    app.get("/api/inbox", (c) => c.json({ inbox: this.controlPlane.getInbox() }));

    // --- Global Skills ---
    app.get("/api/skills", async (c) => {
      const nodeId = c.req.query("nodeId") ?? undefined;
      const skills = await this.controlPlane.listGlobalSkills(nodeId);
      return c.json({ skills });
    });

    // --- Filesystem Browser ---
    app.post("/api/fs/browse", async (c) => {
      const body = BrowseDirectoryInputSchema.parse(await c.req.json().catch(() => ({})));
      const result = await this.controlPlane.browseNodeDirectory(body);
      return c.json(result);
    });

    // --- Repos ---
    app.get("/api/repos", (c) => {
      const q = c.req.query("q");
      return c.json({ repos: this.controlPlane.listRepos(q) });
    });

    app.post("/api/repos", async (c) => {
      const body = RegisterRepoInputSchema.parse(await c.req.json());
      const repo = await this.controlPlane.registerLocalOrRemoteRepo(body);
      return c.json({ repo }, 201);
    });

    app.post("/api/repos/clone", async (c) => {
      const body = CloneRepoInputSchema.parse(await c.req.json());
      const repo = await this.controlPlane.cloneAndRegisterRepo(body);
      return c.json({ repo }, 201);
    });

    app.post("/api/repos/create", async (c) => {
      const body = CreateRepoInputSchema.parse(await c.req.json());
      const repo = await this.controlPlane.createAndRegisterRepo(body);
      return c.json({ repo }, 201);
    });

    app.get("/api/repos/:id/refs", async (c) => {
      const fetchRemote = c.req.query("fetch") === "true" || c.req.query("fetch") === "1";
      const nodeId = c.req.query("nodeId") || undefined;
      const excludeTaskId = c.req.query("excludeTaskId") || undefined;
      const result = await this.controlPlane.listRepoRefs(c.req.param("id"), {
        nodeId,
        fetchRemote,
        excludeTaskId,
      });
      return c.json(result);
    });

    app.patch("/api/repos/:id", async (c) => {
      const body = UpdateRepoInputSchema.parse(await c.req.json());
      const repo = this.controlPlane.updateRepo(c.req.param("id"), body);
      return c.json({ repo });
    });

    app.delete("/api/repos/:id", (c) => {
      const result = this.controlPlane.deleteRepo(c.req.param("id"));
      return c.json(result);
    });

    // --- M8: Repo Co-change Edges ---
    app.get("/api/repo-edges", (c) => {
      const repo = c.req.query("repo");
      return c.json({ edges: this.controlPlane.listRepoEdges(repo) });
    });

    // --- Tasks ---
    app.get("/api/tasks", (c) => {
      const rawStatus = c.req.query("status");
      const status = rawStatus ? TaskStatusSchema.parse(rawStatus) : undefined;
      const summary = c.req.query("summary") === "true";
      return c.json({ tasks: this.controlPlane.listTasks(status, { summary }) });
    });

    app.post("/api/tasks", async (c) => {
      const body = CreateTaskInputSchema.parse(await c.req.json());
      const task = await this.controlPlane.createTask(body);
      return c.json({ task }, 201);
    });

    app.get("/api/tasks/:id", (c) => {
      const rawLimit = c.req.query("runLimit");
      const parsedLimit = rawLimit !== undefined ? Number(rawLimit) : undefined;
      const runLimit =
        parsedLimit !== undefined && Number.isFinite(parsedLimit) && parsedLimit > 0
          ? parsedLimit
          : undefined;
      const includeRunIndex = c.req.query("includeRunIndex") === "true" || runLimit !== undefined;
      const targetRunId = (c.req.query("targetRunId") ?? "").trim() || undefined;
      const task = this.controlPlane.getTask(c.req.param("id"), {
        runLimit,
        includeRunIndex,
        targetRunId,
      });
      return c.json({ task });
    });

    app.patch("/api/tasks/:id", async (c) => {
      const body = UpdateTaskInputSchema.parse(await c.req.json());
      const task = this.controlPlane.updateTask(c.req.param("id"), body);
      return c.json({ task });
    });

    app.post("/api/tasks/:id/regenerate-title", async (c) => {
      const result = await this.controlPlane.regenerateTaskTitle(c.req.param("id"));
      return c.json(result);
    });

    app.get("/api/tasks/:id/diff", async (c) => {
      const diffs = await this.controlPlane.getTaskDiff(c.req.param("id"));
      return c.json({ diffs });
    });

    app.get("/api/tasks/:id/git-status", async (c) => {
      const statuses = await this.controlPlane.getTaskGitStatus(c.req.param("id"));
      return c.json({ statuses });
    });

    app.get("/api/permissions", (c) => {
      const taskId = c.req.query("taskId");
      return c.json({ permissions: this.controlPlane.listPendingPermissions(taskId) });
    });

    app.post("/api/runs/:runId/permissions/:requestId/respond", async (c) => {
      const body = RespondPermissionInputSchema.parse(await c.req.json());
      const result = await this.controlPlane.respondRunPermission(
        c.req.param("runId"),
        c.req.param("requestId"),
        body,
      );
      return c.json(result);
    });

    app.patch("/api/runs/:runId/permission-mode", async (c) => {
      const body = UpdateRunPermissionModeInputSchema.parse(await c.req.json());
      const result = await this.controlPlane.updateRunPermissionMode(c.req.param("runId"), body);
      return c.json(result);
    });

    app.post("/api/tasks/:id/mounts", async (c) => {
      const body = MountTaskRepoInputSchema.parse(await c.req.json());
      const detailed = await this.controlPlane.mountTaskRepoDetailed(c.req.param("id"), body);
      return c.json(detailed, 201);
    });

    app.post("/api/tasks/:id/mounts/:slug/retarget", async (c) => {
      const body = RetargetTaskMountInputSchema.parse(await c.req.json());
      const result = await this.controlPlane.retargetTaskMount(
        c.req.param("id"),
        c.req.param("slug"),
        body,
      );
      return c.json(result);
    });

    app.delete("/api/tasks/:id/mounts/:slug", async (c) => {
      const deleteBranch = c.req.query("deleteBranch") === "true";
      await this.controlPlane.unmountTaskRepo(c.req.param("id"), c.req.param("slug"), deleteBranch);
      return c.json({ ok: true });
    });

    app.post("/api/tasks/:id/close", async (c) => {
      const body = CloseTaskInputSchema.parse(await c.req.json());
      const task = await this.controlPlane.closeTask(c.req.param("id"), body);
      return c.json({ task });
    });

    app.post("/api/tasks/:id/reopen", async (c) => {
      const result = await this.controlPlane.reopenTask(c.req.param("id"));
      return c.json(result);
    });

    app.delete("/api/tasks/:id", async (c) => {
      const rawBody = await c.req.json().catch(() => ({}));
      const body = DeleteTaskInputSchema.parse(rawBody);
      const result = await this.controlPlane.deleteTask(c.req.param("id"), body);
      return c.json(result);
    });

    app.post("/api/tasks/:id/files/list", async (c) => {
      const body = ListTaskFilesInputSchema.parse(await c.req.json().catch(() => ({})));
      const result = await this.controlPlane.listTaskFiles(c.req.param("id"), body);
      return c.json(result);
    });

    app.post("/api/tasks/:id/files/read", async (c) => {
      const body = ReadTaskFileInputSchema.parse(await c.req.json());
      const file = await this.controlPlane.readTaskFile(c.req.param("id"), body);
      return c.json({ file });
    });

    app.get("/api/tasks/:id/files/raw", async (c) => {
      const filePath = c.req.query("path")?.trim() ?? "";
      if (!filePath) {
        throw new VaelError("VALIDATION_ERROR", "Query parameter 'path' is required");
      }
      const nodeId = c.req.query("nodeId")?.trim() || undefined;
      const forceDownload = c.req.query("download") === "1" || c.req.query("download") === "true";
      const ifNoneMatch = forceDownload ? undefined : (c.req.header("if-none-match") ?? undefined);
      const result = await this.controlPlane.readTaskFileRaw(c.req.param("id"), {
        filePath,
        nodeId,
        maxBytes: forceDownload ? 100_000_000 : undefined,
        ifNoneMatch,
      });

      const headers: Record<string, string> = {
        ETag: result.etag,
        "Cache-Control": "private, no-cache",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy":
          "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
        "X-Vael-Display-Path": encodeURIComponent(result.displayPath),
        "X-Vael-Size-Bytes": String(result.sizeBytes),
      };
      if (result.mountSlug) {
        headers["X-Vael-Mount-Slug"] = encodeURIComponent(result.mountSlug);
      }
      if (result.repoRelativePath) {
        headers["X-Vael-Repo-Relative-Path"] = encodeURIComponent(result.repoRelativePath);
      }
      if (forceDownload) {
        headers["Content-Disposition"] = buildSafeContentDisposition(
          "attachment",
          path.basename(result.displayPath) || "download",
        );
      }

      if (result.notModified) {
        return new Response(null, { status: 304, headers });
      }

      headers["Content-Type"] = result.mimeType || "application/octet-stream";
      headers["Content-Length"] = String(result.sizeBytes);

      if (result.localFilePath) {
        const stream = Readable.toWeb(createReadStream(result.localFilePath)) as ReadableStream;
        return new Response(stream, { status: 200, headers });
      }

      const buf = Buffer.from(result.contentBase64 ?? "", "base64");
      headers["Content-Length"] = String(buf.byteLength);
      return new Response(buf, { status: 200, headers });
    });

    app.get("/api/tasks/:id/terminals", async (c) => {
      const terminals = await this.controlPlane.listTaskTerminals(c.req.param("id"));
      return c.json({ terminals });
    });

    app.post("/api/tasks/:id/terminals", async (c) => {
      const body = CreateTerminalInputSchema.parse(await c.req.json().catch(() => ({})));
      const terminal = await this.controlPlane.openTaskTerminal(c.req.param("id"), body);
      return c.json({ terminal }, 201);
    });

    app.delete("/api/tasks/:id/terminals/:sessionId", async (c) => {
      await this.controlPlane.closeTaskTerminal(c.req.param("id"), c.req.param("sessionId"));
      return c.json({ ok: true });
    });

    // --- Runs, Decisions & Artifacts (Client API) ---
    app.get("/api/tasks/:id/runs", (c) => {
      const beforeRunId = c.req.query("beforeRunId");
      const upToRunId = c.req.query("upToRunId");
      const rawLimit = c.req.query("limit");
      if (beforeRunId || upToRunId || rawLimit !== undefined) {
        const parsedLimit = rawLimit !== undefined ? Number(rawLimit) : undefined;
        const page = this.controlPlane.listRunsPage(c.req.param("id"), {
          beforeRunId: beforeRunId || undefined,
          upToRunId: upToRunId || undefined,
          limit:
            parsedLimit !== undefined && Number.isFinite(parsedLimit) ? parsedLimit : undefined,
        });
        return c.json(page);
      }
      return c.json({ runs: this.controlPlane.listRuns(c.req.param("id")) });
    });

    app.post("/api/tasks/:id/runs", async (c) => {
      const body = StartRunInputSchema.parse(await c.req.json());
      const run = await this.controlPlane.startRun(c.req.param("id"), body);
      return c.json({ run }, 201);
    });

    app.post("/api/tasks/:id/queue", async (c) => {
      const body = EnqueueMessageInputSchema.parse(await c.req.json());
      const result = await this.controlPlane.enqueueMessage(c.req.param("id"), body);
      return c.json(result, 201);
    });

    app.patch("/api/tasks/:id/queue/:itemId", async (c) => {
      const body = UpdateQueuedMessageInputSchema.parse(await c.req.json());
      const task = await this.controlPlane.updateQueuedMessage(
        c.req.param("id"),
        c.req.param("itemId"),
        body,
      );
      return c.json({ task });
    });

    app.delete("/api/tasks/:id/queue/:itemId", async (c) => {
      const task = await this.controlPlane.deleteQueuedMessage(
        c.req.param("id"),
        c.req.param("itemId"),
      );
      return c.json({ task });
    });

    app.delete("/api/tasks/:id/queue", async (c) => {
      const task = await this.controlPlane.clearQueuedMessages(c.req.param("id"));
      return c.json({ task });
    });

    app.post("/api/tasks/:id/queue/:itemId/steer", async (c) => {
      const result = await this.controlPlane.steerFromQueuedMessage(
        c.req.param("id"),
        c.req.param("itemId"),
      );
      return c.json(result, 201);
    });

    app.post("/api/tasks/:id/queue/resume", async (c) => {
      const result = await this.controlPlane.resumeQueuedMessages(c.req.param("id"));
      return c.json(result);
    });

    app.post("/api/tasks/:id/steer", async (c) => {
      const body = SteerTaskInputSchema.parse(await c.req.json());
      const result = await this.controlPlane.steerTask(c.req.param("id"), body);
      return c.json(result, 201);
    });

    app.post("/api/tasks/:id/reviews", async (c) => {
      const body = StartReviewInputSchema.parse(await c.req.json());
      const review = await this.controlPlane.startReview(c.req.param("id"), body);
      return c.json({ review }, 201);
    });

    app.post("/api/reviews/:reviewId/hand-to-lead", async (c) => {
      const review = await this.controlPlane.handReviewToLead(c.req.param("reviewId"));
      return c.json({ review });
    });

    app.post("/api/reviews/:reviewId/dismiss", (c) => {
      const review = this.controlPlane.dismissReview(c.req.param("reviewId"));
      return c.json({ review });
    });

    app.get("/api/tasks/:id/counsel/options", async (c) => {
      const options = await this.controlPlane.getCounselOptions(c.req.param("id"));
      return c.json({ options });
    });

    app.post("/api/tasks/:id/counsel", async (c) => {
      const body = SeekCounselInputSchema.parse(await c.req.json());
      const counsel = await this.controlPlane.seekCounsel(c.req.param("id"), body);
      return c.json({ counsel }, 201);
    });

    app.post("/api/counsel/:counselId/weigh", async (c) => {
      const counsel = await this.controlPlane.weighCounsel(c.req.param("counselId"));
      return c.json({ counsel });
    });

    app.post("/api/counsel/:counselId/dismiss", (c) => {
      const counsel = this.controlPlane.dismissCounsel(c.req.param("counselId"));
      return c.json({ counsel });
    });

    app.get("/api/runs/:runId", (c) => {
      return c.json({ run: this.controlPlane.getRun(c.req.param("runId")) });
    });

    app.get("/api/runs/:runId/live", async (c) => {
      const snapshot = await this.controlPlane.getRunLiveSnapshot(c.req.param("runId"));
      return c.json({ snapshot });
    });

    app.post("/api/runs/:runId/cancel", async (c) => {
      const run = await this.controlPlane.cancelRun(c.req.param("runId"));
      return c.json({ run });
    });

    app.post("/api/runs/:runId/retry", async (c) => {
      const run = await this.controlPlane.retryRun(c.req.param("runId"));
      return c.json({ run }, 201);
    });

    app.get("/api/runs/:runId/rewind-preview", async (c) => {
      const preview = await this.controlPlane.getRunRewindPreview(c.req.param("runId"));
      return c.json({ preview });
    });

    app.post("/api/runs/:runId/rewind", async (c) => {
      const body = RewindRunInputSchema.parse(await c.req.json());
      const result = await this.controlPlane.rewindFromRun(c.req.param("runId"), body);
      return c.json(result, 201);
    });

    app.get("/api/rewinds/:rewindId/undo-preview", async (c) => {
      const preview = await this.controlPlane.getUndoRewindPreview(c.req.param("rewindId"));
      return c.json({ preview });
    });

    app.post("/api/rewinds/:rewindId/undo", async (c) => {
      const result = await this.controlPlane.undoRewind(c.req.param("rewindId"));
      return c.json(result);
    });

    app.post("/api/decisions/:id/respond", async (c) => {
      const body = RespondDecisionInputSchema.parse(await c.req.json());
      const result = await this.controlPlane.respondDecision(c.req.param("id"), body);
      return c.json(result);
    });

    app.post("/api/tasks/:id/artifacts", async (c) => {
      const body = PublishArtifactInputSchema.parse(await c.req.json());
      const artifact = this.controlPlane.publishArtifact(c.req.param("id"), body);
      return c.json({ artifact }, 201);
    });

    // --- Run-Scoped MCP Bridge Endpoints (/api/mcp/*) ---
    app.get("/api/mcp/nodes", (c) => {
      this.authenticateMcpHeader(c.req.header("authorization"));
      return c.json({ nodes: this.controlPlane.listNodes() });
    });

    app.get("/api/mcp/profiles", async (c) => {
      this.authenticateMcpHeader(c.req.header("authorization"));
      const caps = await this.controlPlane.listOrchestrationCapabilities();
      return c.json(caps);
    });

    app.get("/api/mcp/repos", (c) => {
      this.authenticateMcpHeader(c.req.header("authorization"));
      return c.json(this.controlPlane.searchReposWithTopology(c.req.query("q")));
    });

    app.get("/api/mcp/repos/refs", async (c) => {
      const claims = this.authenticateMcpHeader(c.req.header("authorization"));
      const repoRef = c.req.query("repoRef");
      if (!repoRef) {
        throw new VaelError("VALIDATION_ERROR", "Query parameter 'repoRef' is required");
      }
      const fetchRemote = c.req.query("fetch") === "true" || c.req.query("fetch") === "1";
      const nodeId = c.req.query("nodeId") || undefined;
      const result = await this.controlPlane.listRepoRefs(repoRef, {
        nodeId,
        fetchRemote,
        excludeTaskId: claims.taskId,
      });
      return c.json(result);
    });

    app.post("/api/mcp/mount-repo", async (c) => {
      const claims = this.authenticateMcpHeader(c.req.header("authorization"));
      const body = MountTaskRepoInputSchema.parse(await c.req.json());
      const detailed = await this.controlPlane.mountTaskRepoDetailed(claims.taskId, body, {
        runId: claims.runId,
      });
      return c.json(detailed);
    });

    app.post("/api/mcp/spawn-run", async (c) => {
      const claims = this.authenticateMcpHeader(c.req.header("authorization"));
      const body = StartRunInputSchema.parse({
        ...(await c.req.json()),
        parentRunId: claims.runId,
        triggerKind: "delegation",
      });
      const run = await this.controlPlane.startRun(claims.taskId, body);
      return c.json({ run }, 201);
    });

    app.post("/api/mcp/wait-runs", async (c) => {
      const claims = this.authenticateMcpHeader(c.req.header("authorization"));
      const body = WaitRunsInputSchema.parse(await c.req.json());
      const result = this.controlPlane.waitForRuns(claims.taskId, claims.runId, body);
      return c.json(result);
    });

    app.get("/api/mcp/runs/:runId", (c) => {
      const claims = this.authenticateMcpHeader(c.req.header("authorization"));
      const run = this.controlPlane.getRun(c.req.param("runId"));
      if (run.taskId !== claims.taskId) {
        throw new VaelError("UNAUTHORIZED", "Cannot inspect a run belonging to another task");
      }
      return c.json({ run });
    });

    app.get("/api/mcp/events", (c) => {
      const claims = this.authenticateMcpHeader(c.req.header("authorization"));
      const sinceSeq = Number(c.req.query("sinceSeq") ?? "0");
      const limit = Number(c.req.query("limit") ?? "100");
      return c.json({
        events: this.controlPlane.listEvents({
          taskId: claims.taskId,
          sinceSeq: Number.isFinite(sinceSeq) ? sinceSeq : 0,
          limit: Number.isFinite(limit) ? limit : 100,
        }),
      });
    });

    app.get("/api/mcp/tasks", (c) => {
      this.authenticateMcpHeader(c.req.header("authorization"));
      const query = c.req.query("q") || undefined;
      const repoSlug = c.req.query("repo") || undefined;
      const status = c.req.query("status") || undefined;
      const limitRaw = c.req.query("limit");
      const limit = limitRaw !== undefined ? Number(limitRaw) : undefined;
      return c.json(
        this.controlPlane.listTasksForMcp({
          query,
          repoSlug,
          status,
          limit: limit !== undefined && Number.isFinite(limit) ? limit : undefined,
        }),
      );
    });

    app.get("/api/mcp/task/history", (c) => {
      const claims = this.authenticateMcpHeader(c.req.header("authorization"));
      const targetTaskId = c.req.query("taskId")?.trim() || claims.taskId;
      const runId = c.req.query("runId") || undefined;
      const rawField = c.req.query("field");
      const field =
        rawField === "prompt" ||
        rawField === "assistant" ||
        rawField === "tools" ||
        rawField === "all"
          ? rawField
          : undefined;
      const includeTools =
        c.req.query("includeTools") === "true" || c.req.query("includeTools") === "1";
      const textOffsetRaw = c.req.query("textOffset");
      const maxCharsRaw = c.req.query("maxChars");
      const limitRaw = c.req.query("limit");
      const textOffset = textOffsetRaw !== undefined ? Number(textOffsetRaw) : undefined;
      const maxChars = maxCharsRaw !== undefined ? Number(maxCharsRaw) : undefined;
      const limit = limitRaw !== undefined ? Number(limitRaw) : undefined;

      return c.json(
        this.controlPlane.readTaskHistory(targetTaskId, {
          runId,
          field,
          includeTools,
          textOffset:
            textOffset !== undefined && Number.isFinite(textOffset) ? textOffset : undefined,
          maxChars: maxChars !== undefined && Number.isFinite(maxChars) ? maxChars : undefined,
          limit: limit !== undefined && Number.isFinite(limit) ? limit : undefined,
        }),
      );
    });

    app.post("/api/mcp/request-decision", async (c) => {
      const claims = this.authenticateMcpHeader(c.req.header("authorization"));
      const body = RequestDecisionInputSchema.parse(await c.req.json());
      const result = this.controlPlane.requestDecision(claims.taskId, claims.runId, body);
      return c.json(result, 201);
    });

    app.post("/api/mcp/artifacts", async (c) => {
      const claims = this.authenticateMcpHeader(c.req.header("authorization"));
      const body = PublishArtifactInputSchema.parse(await c.req.json());
      const artifact = this.controlPlane.publishArtifact(claims.taskId, body, {
        runId: claims.runId,
        nodeId: claims.nodeId,
      });
      return c.json({ artifact }, 201);
    });

    const streamAttachmentResponse = (
      filePath: string,
      sizeBytes: number,
      rangeHeader: string | undefined,
      baseHeaders: Record<string, string>,
    ): Response => {
      const parsedRange = parseByteRangeHeader(rangeHeader, sizeBytes);
      if (parsedRange?.kind === "unsatisfiable") {
        return new Response(null, {
          status: 416,
          headers: {
            ...baseHeaders,
            "Accept-Ranges": "bytes",
            "Content-Range": `bytes */${sizeBytes}`,
          },
        });
      }
      if (parsedRange?.kind === "valid") {
        const { start, end } = parsedRange;
        const chunkLen = end - start + 1;
        const webStream = Readable.toWeb(
          createReadStream(filePath, { start, end }),
        ) as ReadableStream<Uint8Array>;
        return new Response(webStream, {
          status: 206,
          headers: {
            ...baseHeaders,
            "Accept-Ranges": "bytes",
            "Content-Range": `bytes ${start}-${end}/${sizeBytes}`,
            "Content-Length": String(chunkLen),
          },
        });
      }
      const webStream = Readable.toWeb(createReadStream(filePath)) as ReadableStream<Uint8Array>;
      return new Response(webStream, {
        status: 200,
        headers: {
          ...baseHeaders,
          "Accept-Ranges": "bytes",
          "Content-Length": String(sizeBytes),
        },
      });
    };

    app.get("/api/mcp/attachments/:id", async (c) => {
      const claims = this.authenticateMcpHeader(c.req.header("authorization"), {
        allowAdviser: true,
      });
      const { record, filePath, sizeBytes } = await this.controlPlane.openAttachmentFile(
        c.req.param("id"),
        { requiredTaskId: claims.taskId },
      );
      return streamAttachmentResponse(filePath, sizeBytes, c.req.header("range"), {
        "Content-Type": record.mimeType || "application/octet-stream",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
      });
    });

    // --- Attachments (Streaming Binary Upload & Authenticated Serving) ---
    app.post("/api/attachments", async (c) => {
      const maxSizeMb = this.controlPlane.getSettings().maxAttachmentSizeMb;
      const maxBytes = maxSizeMb * 1024 * 1024;
      const contentLengthHeader = c.req.header("content-length");
      if (contentLengthHeader) {
        const declared = Number(contentLengthHeader);
        if (Number.isFinite(declared) && declared > maxBytes + 1024 * 1024) {
          throw new VaelError(
            "VALIDATION_ERROR",
            `Attachment payload exceeds maximum size of ${maxSizeMb} MB`,
          );
        }
      }

      const contentType = (c.req.header("content-type") ?? "").toLowerCase();
      let attachment: Awaited<ReturnType<VaelControlPlane["createAttachmentFromStream"]>>;

      if (contentType.includes("multipart/form-data")) {
        const form = await c.req.formData();
        const fileEntry = form.get("file");
        if (!fileEntry || typeof fileEntry === "string") {
          throw new VaelError("VALIDATION_ERROR", "Multipart upload must include a 'file' field");
        }
        const nameField = form.get("name");
        const rawName =
          typeof nameField === "string" && nameField.trim() ? nameField : fileEntry.name;
        const rawMime = fileEntry.type || undefined;
        const sourceField = form.get("source");
        const rawSource = typeof sourceField === "string" ? sourceField : undefined;
        const parsedSource = rawSource ? AttachmentSourceSchema.parse(rawSource) : "upload";
        attachment = await this.controlPlane.createAttachmentFromStream({
          stream: fileEntry.stream(),
          name: rawName,
          mimeType: rawMime,
          source: parsedSource,
          maxBytes,
        });
      } else {
        let rawName: string | undefined;
        const encodedHeaderName = c.req.header("x-vael-filename");
        if (encodedHeaderName) {
          try {
            rawName = decodeURIComponent(encodedHeaderName);
          } catch {
            rawName = encodedHeaderName;
          }
        } else {
          rawName = c.req.query("name") || undefined;
        }
        const rawMime = contentType || c.req.query("mimeType") || undefined;
        const rawSource = c.req.header("x-vael-source") || c.req.query("source") || undefined;
        const parsedSource = rawSource ? AttachmentSourceSchema.parse(rawSource) : "upload";
        const bodyStream = c.req.raw.body;
        if (!bodyStream) {
          throw new VaelError("VALIDATION_ERROR", "Attachment cannot be empty");
        }
        attachment = await this.controlPlane.createAttachmentFromStream({
          stream: bodyStream,
          name: rawName,
          mimeType: rawMime,
          source: parsedSource,
          maxBytes,
        });
      }

      return c.json({ attachment }, 201);
    });

    app.post("/api/attachments/batch-discard", async (c) => {
      const body = BatchDiscardAttachmentsInputSchema.parse(await c.req.json());
      const result = await this.controlPlane.discardAttachmentsBatch(body.ids);
      return c.json(result);
    });

    app.get("/api/attachments/:id", async (c) => {
      const { record, filePath, sizeBytes } = await this.controlPlane.openAttachmentFile(
        c.req.param("id"),
      );
      const forceDownload = c.req.query("download") === "1" || c.req.query("download") === "true";
      const inline = !forceDownload && isInlineSafeMimeType(record.mimeType);
      return streamAttachmentResponse(filePath, sizeBytes, c.req.header("range"), {
        "Content-Type": record.mimeType || "application/octet-stream",
        "X-Content-Type-Options": "nosniff",
        "Content-Disposition": buildSafeContentDisposition(
          inline ? "inline" : "attachment",
          record.name,
        ),
        "Cache-Control": "private, max-age=3600",
      });
    });

    app.delete("/api/attachments/:id", async (c) => {
      const result = await this.controlPlane.discardAttachment(c.req.param("id"));
      return c.json(result);
    });

    // --- Events / Outbox / Reconcile ---
    app.get("/api/events", (c) => {
      const sinceSeq = Number(c.req.query("sinceSeq") ?? "0");
      const limit = Number(c.req.query("limit") ?? "200");
      const taskId = c.req.query("taskId") || undefined;
      const runId = c.req.query("runId") || undefined;
      const tailParam = c.req.query("tail");
      const tail = tailParam === "true" || tailParam === "1";
      return c.json({
        events: this.controlPlane.listEvents({
          sinceSeq: Number.isFinite(sinceSeq) ? sinceSeq : 0,
          limit: Number.isFinite(limit) ? limit : 200,
          taskId,
          runId,
          tail,
        }),
      });
    });

    app.get("/api/outbox", (c) => {
      const status = c.req.query("status");
      return c.json({ commands: this.controlPlane.listOutboxCommands(status) });
    });

    app.post("/api/reconcile", async (c) => {
      const result = await this.controlPlane.reconcileNode();
      return c.json({ result });
    });

    // --- Same-Origin Web UI Static Hosting (packages/web/dist) ---
    app.get("*", async (c) => {
      if (c.req.path.startsWith("/api/") || c.req.path.startsWith("/ws/")) {
        return c.json({ error: { code: "NOT_FOUND", message: "Endpoint not found" } }, 404);
      }
      if (!this.webDistDir || !existsSync(this.webDistDir)) {
        return c.text(`${BRAND.name} Web UI not built yet. Run \`pnpm build:web\`.`, 404);
      }

      const relPath = c.req.path === "/" ? "index.html" : c.req.path.replace(/^\/+/, "");
      const resolvedRoot = path.resolve(this.webDistDir);

      // Serve any root-level iOS apple-touch-icon probe (e.g. /apple-touch-icon-180x180-precomposed.png)
      // directly with the real PNG instead of falling through to SPA index.html.
      const isRootAppleTouchIconProbe = /^apple-touch-icon(?:-[a-z0-9x]+)*\.png$/i.test(relPath);
      const isReadableFile = (p: string): boolean => {
        try {
          return statSync(p).isFile();
        } catch {
          return false;
        }
      };

      let candidate = isRootAppleTouchIconProbe
        ? path.resolve(resolvedRoot, "icons/apple-touch-icon-v4.png")
        : path.resolve(resolvedRoot, relPath);
      if (
        (candidate !== resolvedRoot && !candidate.startsWith(`${resolvedRoot}${path.sep}`)) ||
        !isReadableFile(candidate)
      ) {
        // Never serve HTML for missing static image/icon probes
        if (/\.(?:png|ico|svg|jpg|jpeg|webp|gif|avif|webmanifest)$/i.test(relPath)) {
          return c.text("Not found", 404);
        }
        candidate = path.join(resolvedRoot, "index.html");
      }

      if (!isReadableFile(candidate)) {
        return c.text("index.html not found", 404);
      }
      const ext = path.extname(candidate).toLowerCase();
      const base = path.basename(candidate);
      const body = await readFile(candidate);
      const headers: Record<string, string> = {
        "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
      };
      if (base === "sw.js") {
        headers["Cache-Control"] = "no-cache, no-store, must-revalidate";
        headers["Service-Worker-Allowed"] = "/";
      } else if (
        base === "manifest.webmanifest" ||
        base === "index.html" ||
        relPath.startsWith("icons/") ||
        isRootAppleTouchIconProbe
      ) {
        headers["Cache-Control"] = "no-cache";
      }
      return c.body(body, 200, headers);
    });

    return app;
  }

  getTlsStatus(): HubTlsStatus {
    return refreshHubTlsExpiry(this.tlsStatus);
  }

  /**
   * Validates the configured PEM files in memory and hot-swaps the active HTTPS server's
   * TLS context without dropping existing connections. On validation failure, keeps the
   * current live certificate active and records `lastReloadError`.
   */
  async reloadTlsCertificate(): Promise<HubTlsStatus> {
    if (!this.tlsConfig || !(this.httpServer instanceof https.Server)) {
      throw new VaelError("VALIDATION_ERROR", "Native HTTPS is not enabled on this hub.");
    }
    try {
      const loaded = await loadAndValidateTlsMaterial(this.tlsConfig);
      this.httpServer.setSecureContext({
        cert: loaded.cert,
        key: loaded.key,
        ...(loaded.ca ? { ca: loaded.ca } : {}),
      });
      this.tlsStatus = {
        ...loaded.metadata,
        reloadedAt: Date.now(),
        watching: this.tlsWatchers.length > 0,
        lastReloadError: null,
      };
      this.controlPlane.logger.info(
        {
          subject: loaded.metadata.subject,
          issuer: loaded.metadata.issuer,
          validTo: loaded.metadata.validTo,
          daysRemaining: loaded.metadata.daysRemaining,
        },
        "Reloaded TLS certificate",
      );
      return this.getTlsStatus();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.tlsStatus = {
        ...this.tlsStatus,
        lastReloadError: message,
      };
      throw err;
    }
  }

  private startTlsWatchers(): void {
    this.stopTlsWatchers();
    if (!this.tlsConfig) return;

    const watchedByDir = new Map<string, Set<string>>();
    const addPath = (filePath: string | undefined) => {
      if (!filePath) return;
      const dir = path.dirname(filePath);
      const base = path.basename(filePath);
      let set = watchedByDir.get(dir);
      if (!set) {
        set = new Set<string>();
        watchedByDir.set(dir, set);
      }
      set.add(base);
    };
    addPath(this.tlsConfig.certPath);
    addPath(this.tlsConfig.keyPath);
    addPath(this.tlsConfig.caPath);

    const scheduleReload = () => {
      if (this.tlsReloadTimer) {
        clearTimeout(this.tlsReloadTimer);
      }
      this.tlsReloadTimer = setTimeout(() => {
        this.tlsReloadTimer = null;
        void this.reloadTlsCertificate().catch((err) => {
          this.controlPlane.logger.warn(
            { err },
            "Automatic TLS certificate reload failed; keeping active certificate",
          );
        });
      }, 500);
      this.tlsReloadTimer.unref?.();
    };

    for (const [dir, basenames] of watchedByDir) {
      try {
        const watcher = watch(dir, { persistent: false }, (_eventType, filename) => {
          if (typeof filename === "string" && !basenames.has(filename)) {
            return;
          }
          scheduleReload();
        });
        watcher.on("error", (err) => {
          this.controlPlane.logger.warn({ err, dir }, "TLS certificate watcher error");
        });
        watcher.unref?.();
        this.tlsWatchers.push(watcher);
      } catch (err) {
        this.controlPlane.logger.warn(
          { err, dir },
          "Unable to watch TLS certificate directory for automatic reload",
        );
      }
    }

    this.tlsStatus = {
      ...this.tlsStatus,
      watching: this.tlsWatchers.length > 0,
    };
  }

  private stopTlsWatchers(): void {
    if (this.tlsReloadTimer) {
      clearTimeout(this.tlsReloadTimer);
      this.tlsReloadTimer = null;
    }
    for (const watcher of this.tlsWatchers) {
      try {
        watcher.close();
      } catch {
        // Ignore close errors during shutdown
      }
    }
    this.tlsWatchers = [];
  }

  async start(): Promise<{ host: string; port: number; url: string; wsUrl: string }> {
    const tlsMaterial = this.tlsConfig ? await loadAndValidateTlsMaterial(this.tlsConfig) : null;
    if (tlsMaterial) {
      this.tlsStatus = {
        ...tlsMaterial.metadata,
        reloadedAt: Date.now(),
        watching: false,
        lastReloadError: null,
      };
    } else {
      this.tlsStatus = disabledHubTlsStatus();
    }

    await this.controlPlane.start();

    const server = await new Promise<HttpServer | https.Server>((resolve, reject) => {
      const srv = tlsMaterial
        ? serve(
            {
              fetch: this.app.fetch,
              hostname: this.host,
              port: this.port,
              createServer: https.createServer,
              serverOptions: {
                cert: tlsMaterial.cert,
                key: tlsMaterial.key,
                ...(tlsMaterial.ca ? { ca: tlsMaterial.ca } : {}),
              },
            },
            () => {
              (srv as https.Server).off("error", onError);
              resolve(srv as https.Server);
            },
          )
        : serve(
            {
              fetch: this.app.fetch,
              hostname: this.host,
              port: this.port,
            },
            () => {
              (srv as HttpServer).off("error", onError);
              resolve(srv as HttpServer);
            },
          );
      const onError = (err: Error) => {
        this.controlPlane.stop();
        reject(err);
      };
      (srv as HttpServer | https.Server).once("error", onError);
    });

    this.httpServer = server;
    this.wss = new WebSocketServer({ noServer: true });

    server.on("upgrade", (req, socket, head) => {
      let reqUrl: URL;
      try {
        reqUrl = new URL(req.url ?? "/", "http://localhost");
      } catch {
        socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
        socket.destroy();
        return;
      }
      if (
        reqUrl.pathname !== "/ws/client" &&
        reqUrl.pathname !== "/ws/node" &&
        reqUrl.pathname !== "/ws/terminal"
      ) {
        socket.destroy();
        return;
      }

      let boundInboundNodeId: string | undefined;
      const headerToken = parseBearerToken(req.headers.authorization);

      if (reqUrl.pathname === "/ws/node") {
        // Remote nodes authenticate via a per-node token (from one-time pairing code exchange)
        // OR the hub bearer token (legacy/local mode).
        if (headerToken) {
          const perNodeId = this.controlPlane.authenticateInboundNodeToken(headerToken);
          if (perNodeId) {
            boundInboundNodeId = perNodeId;
          } else if (
            headerToken.startsWith("vnt_") ||
            (this.authToken && !constantTimeEquals(headerToken, this.authToken))
          ) {
            socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
            socket.destroy();
            return;
          }
        } else if (this.authToken) {
          const ticketOk = this.wsTickets.consume(reqUrl.searchParams.get("ticket"));
          if (!ticketOk) {
            socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
            socket.destroy();
            return;
          }
        }
      } else if (this.authToken) {
        // Headers (CLI) or a single-use ticket (browsers). The long-lived token is never
        // accepted in the URL, where it would end up in logs and browser history.
        const authorized = headerToken
          ? constantTimeEquals(headerToken, this.authToken)
          : this.wsTickets.consume(reqUrl.searchParams.get("ticket"));
        if (!authorized) {
          socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
          socket.destroy();
          return;
        }
      }

      this.wss?.handleUpgrade(req, socket, head, (ws) => {
        attachWsLiveness(ws, {
          pingIntervalMs: this.wsPingIntervalMs,
          timeoutMs: this.wsPongTimeoutMs,
          messageTimeoutMs:
            reqUrl.pathname === "/ws/node"
              ? (this.wsNodeHeartbeatTimeoutMs ?? DEFAULT_NODE_HEARTBEAT_TIMEOUT_MS)
              : undefined,
        });
        if (reqUrl.pathname === "/ws/node") {
          this.handleNodeWebSocket(ws, {
            connectionMode: "node_outbound",
            expectedNodeId: boundInboundNodeId,
            preserveHubMetadata: true,
          });
        } else if (reqUrl.pathname === "/ws/terminal") {
          void this.handleTerminalWebSocket(ws, reqUrl);
        } else {
          this.handleClientWebSocket(ws);
        }
      });
    });

    this.subscribeControlPlaneEvents();

    const addr = server.address() as AddressInfo;
    const boundHost = addr.address === "::" ? "127.0.0.1" : addr.address;
    const httpScheme = tlsMaterial ? "https" : "http";
    const wsScheme = tlsMaterial ? "wss" : "ws";
    const url = `${httpScheme}://${boundHost}:${addr.port}`;
    this.boundUrl = url;
    this.controlPlane.setHubUrl(url);
    if (!this.migratedState) {
      this.outboundNodes.startAll();
    }
    this.updateService.start();
    if (tlsMaterial) {
      this.startTlsWatchers();
    }

    return {
      host: boundHost,
      port: addr.port,
      url,
      wsUrl: `${wsScheme}://${boundHost}:${addr.port}/ws/client`,
    };
  }

  private subscribeControlPlaneEvents(): void {
    this.unsubscribeEvents?.();
    this.unsubscribeTransient?.();

    this.unsubscribeEvents = this.controlPlane.subscribe((event) => {
      if (this.wsClients.size === 0) return;
      // Summary events carry the records they touched so clients can apply them without a
      // refetch; detail events are high-volume and self-describing.
      const snapshot = isDetailEvent(event)
        ? undefined
        : this.controlPlane.getClientEventSnapshot(event);
      const live = snapshot ? { ...event, snapshot } : event;
      const msg = JSON.stringify({
        jsonrpc: "2.0",
        method: "vael.event",
        params: live,
      });
      for (const client of this.wsClients) {
        this.clientSync.deliver(client, live, msg);
      }
    });

    this.unsubscribeTransient = this.controlPlane.subscribeTransient((payload) => {
      const msg = JSON.stringify({
        jsonrpc: "2.0",
        method: payload.method,
        params: payload.params,
      });
      // Run streams are detail traffic: only clients subscribed to the task receive them.
      const streamTaskId =
        payload.method === "vael.runStream"
          ? ((payload.params as { taskId?: string } | null)?.taskId ?? null)
          : undefined;
      for (const client of this.wsClients) {
        if (client.readyState !== client.OPEN) continue;
        if (streamTaskId !== undefined && !this.clientSync.wantsTaskDetail(client, streamTaskId)) {
          continue;
        }
        client.send(msg);
      }
    });
  }

  private broadcastTransientToClients(method: string, params: unknown): void {
    if (this.wsClients.size === 0) return;
    const msg = JSON.stringify({ jsonrpc: "2.0", method, params });
    for (const client of this.wsClients) {
      if (client.readyState === client.OPEN) {
        client.send(msg);
      }
    }
  }

  private assertNotMigrated(): void {
    if (this.migratedState) {
      throw new VaelError(
        "CONFLICT",
        `This Hub was migrated to ${this.migratedState.migratedToUrl}. Open the new Hub or unlock this Hub in Settings → General to resume writing here.`,
        { migrated: this.migratedState },
      );
    }
  }

  private getHubHandoffStatus(): HubHandoffStatusResponse {
    const health = this.controlPlane.getRuntimeHealth();
    const allNodes = this.controlPlane.listNodes();
    const pairedMachines: HubHandoffPairedMachineHint[] = allNodes
      .filter((n) => n.transport !== "in_process" && n.id !== health.localNodeId)
      .map((n) => ({
        nodeId: n.id,
        name: n.name,
        status: n.status,
        connectionMode: n.connectionMode,
        endpointUrl: n.endpointUrl,
        suggestedHubUrl: suggestHubUrlFromNodeEndpoint(n.endpointUrl),
      }));
    return {
      migrated: this.migratedState,
      localNodeId: health.localNodeId,
      mode: health.mode,
      activeRuns: health.activeRuns,
      pairedMachines,
    };
  }

  private async issueHandoffReceiveCode(options?: {
    ttlSeconds?: number;
    hostHeader?: string;
  }): Promise<HubHandoffReceiveCodeResponse> {
    const ttlMs = Math.max(
      60_000,
      Math.min(3_600_000, options?.ttlSeconds ? options.ttlSeconds * 1000 : DEFAULT_PAIRING_TTL_MS),
    );
    const code = generatePairingCode();
    const expiresAt = Date.now() + ttlMs;
    this.activeHandoffReceiveCode = {
      codeHash: sha256Hex(code),
      expiresAt,
      failedAttempts: 0,
    };

    const addr = this.httpServer?.address();
    const listenPort =
      addr && typeof addr === "object" && typeof addr.port === "number" ? addr.port : this.port;
    const protocol = this.tlsStatus.enabled ? "https" : "http";
    const discovered = await discoverHostAddresses({
      boundHost: this.host,
      port: listenPort,
      protocol,
    });

    const hostHeaderUrl = (() => {
      const rawHost = options?.hostHeader?.trim();
      if (!rawHost) return null;
      try {
        return normalizeNodeHttpUrl(`${protocol}://${rawHost}`);
      } catch {
        return null;
      }
    })();

    const isLoopbackUrl = (url: string): boolean => {
      try {
        const h = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "");
        return h === "127.0.0.1" || h === "localhost" || h === "::1";
      } catch {
        return false;
      }
    };

    // Prefer a reachable non-loopback candidate over a loopback browser Host header so
    // copying a receive code from the target machine's own browser works remotely.
    const discoveredPrimary = discovered.candidates[0]?.url ?? null;
    const primaryUrl =
      hostHeaderUrl && !isLoopbackUrl(hostHeaderUrl)
        ? hostHeaderUrl
        : (discoveredPrimary ?? hostHeaderUrl ?? `${protocol}://127.0.0.1:${listenPort}`);

    const alternateUrls = selectAlternateCandidateUrls(discovered.candidates, primaryUrl, 3);
    const handoffUri = buildHubHandoffUri(primaryUrl, code, alternateUrls);

    return {
      code,
      handoffUri,
      url: primaryUrl,
      alternateUrls,
      expiresAt,
      targetNodeId: this.controlPlane.localNodeId,
    };
  }

  private consumeHandoffReceiveCode(rawCode: string): void {
    const active = this.activeHandoffReceiveCode;
    if (!active) {
      throw new VaelError(
        "UNAUTHORIZED",
        "No active Hub handoff receive code on this Hub. Generate a fresh receive code on the target Hub first.",
      );
    }
    if (Date.now() > active.expiresAt) {
      this.activeHandoffReceiveCode = null;
      throw new VaelError(
        "UNAUTHORIZED",
        "Hub handoff receive code has expired. Generate a new code on the target Hub.",
      );
    }
    const normalized = normalizePairingCode(rawCode);
    if (!normalized) {
      active.failedAttempts += 1;
      if (active.failedAttempts >= MAX_HANDOFF_CODE_ATTEMPTS) {
        this.activeHandoffReceiveCode = null;
      }
      throw new VaelError("UNAUTHORIZED", "Invalid Hub handoff receive code format.");
    }
    const providedHash = sha256Hex(normalized);
    if (!constantTimeHexEquals(providedHash, active.codeHash)) {
      active.failedAttempts += 1;
      if (active.failedAttempts >= MAX_HANDOFF_CODE_ATTEMPTS) {
        this.activeHandoffReceiveCode = null;
      }
      throw new VaelError("UNAUTHORIZED", "Invalid Hub handoff receive code.");
    }
    // Single-use: consume immediately once verified.
    this.activeHandoffReceiveCode = null;
  }

  private async importAndReloadHubBundle(
    bundleBuffer: Buffer,
    options: { force: boolean },
  ): Promise<HubBundleImportResponse> {
    if (this.reloadingControlPlane) {
      throw new VaelError("CONFLICT", "A Hub bundle import/reload is already in progress.");
    }

    const health = this.controlPlane.getRuntimeHealth();
    if (health.activeRuns > 0) {
      throw new VaelError(
        "CONFLICT",
        `Cannot import Hub bundle while ${health.activeRuns} run(s) are active on this Hub.`,
      );
    }

    // Validate the entire bundle in memory BEFORE stopping the running ControlPlane so
    // malformed bundles or force conflicts never disrupt a healthy Hub.
    parseAndVerifyHubBundle(bundleBuffer);

    const dataDir = this.controlPlane.dataDir;
    const targetDbPath = path.join(path.resolve(dataDir), `${BRAND.cli}.db`);
    if (existsSync(targetDbPath) && !options.force) {
      throw new VaelError(
        "CONFLICT",
        `Target Hub database already exists at ${targetDbPath}. Pass force=1 to back it up and replace it.`,
      );
    }

    this.reloadingControlPlane = true;
    const oldControlPlane = this.controlPlane;
    const wasStarted = this.httpServer !== null;
    let backupDbPath: string | null = null;

    try {
      // Tear down live ControlPlane and close SQLite cleanly BEFORE replacing `vael.db`
      // (essential on Windows where open SQLite files cannot be atomically overwritten).
      this.outboundNodes.stopAll();
      this.unsubscribeEvents?.();
      this.unsubscribeEvents = null;
      this.unsubscribeTransient?.();
      this.unsubscribeTransient = null;

      for (const client of this.wsClients) {
        client.close(1012, "Hub Reloading");
      }
      this.wsClients.clear();
      for (const nodeWs of this.wsNodes) {
        nodeWs.close(1012, "Hub Reloading");
      }
      this.wsNodes.clear();
      this.wsNodeById.clear();
      for (const termWs of this.wsTerminals) {
        termWs.close(1012, "Hub Reloading");
      }
      this.wsTerminals.clear();

      oldControlPlane.stop();

      const imported = importHubBundle({
        targetDataDir: dataDir,
        bundleBuffer,
        force: options.force,
      });
      backupDbPath = imported.backupDbPath;

      const nextControlPlane = oldControlPlane.recreateForReload();
      await nextControlPlane.start();
      if (this.boundUrl) {
        nextControlPlane.setHubUrl(this.boundUrl);
      }

      this.controlPlane = nextControlPlane;
      this.migratedState = null;

      if (wasStarted) {
        this.subscribeControlPlaneEvents();
        this.outboundNodes.startAll();
      }

      return {
        ...imported,
        reloaded: true,
        restartRequired: false,
      };
    } catch (err) {
      // Best-effort recovery: restore backup DB (if written) and bring the ControlPlane back online.
      try {
        if (backupDbPath && existsSync(backupDbPath)) {
          copyFileSync(backupDbPath, targetDbPath);
        }
        const recovered = oldControlPlane.recreateForReload();
        await recovered.start();
        if (this.boundUrl) {
          recovered.setHubUrl(this.boundUrl);
        }
        this.controlPlane = recovered;
        if (wasStarted) {
          this.subscribeControlPlaneEvents();
          if (!this.migratedState) {
            this.outboundNodes.startAll();
          }
        }
      } catch (recoveryErr) {
        oldControlPlane.logger.error(
          { err: recoveryErr },
          "Failed to recover ControlPlane after aborted Hub bundle import",
        );
      }
      throw err;
    } finally {
      this.reloadingControlPlane = false;
    }
  }

  private async pushHubHandoffToTarget(input: {
    targetUrl: string;
    alternateUrls?: string[];
    handoffCode?: string;
    targetAuthToken?: string;
    force?: boolean;
    allowActiveRuns?: boolean;
    markMigrated?: boolean;
  }): Promise<HubHandoffPushResult> {
    // Allow pasting a combined `vael-handoff://host:port?alt=...#CODE` URI directly in `targetUrl`
    const parsedTarget = parseHubHandoffInput(input.targetUrl);
    const candidateRawUrls: string[] = [];
    if (parsedTarget.urls.length > 0) {
      candidateRawUrls.push(...parsedTarget.urls);
    } else {
      candidateRawUrls.push(input.targetUrl);
    }
    if (input.alternateUrls?.length) {
      candidateRawUrls.push(...input.alternateUrls);
    }

    const candidates: string[] = [];
    const seen = new Set<string>();
    for (const raw of candidateRawUrls) {
      try {
        const normalized = normalizeNodeHttpUrl(raw);
        if (!seen.has(normalized)) {
          seen.add(normalized);
          candidates.push(normalized);
        }
      } catch {
        // Ignore malformed secondary candidate; primary checked below
      }
    }
    if (candidates.length === 0) {
      throw new VaelError("VALIDATION_ERROR", `Invalid target Hub URL: '${input.targetUrl}'.`);
    }

    const effectiveHandoffCode = input.handoffCode?.trim() || parsedTarget.code || undefined;
    const effectiveAuthToken = input.targetAuthToken?.trim() || undefined;

    // 1. Probe target Hub candidates in order via `/health`
    let reachableUrl: string | null = null;
    let targetHealth: { ok?: boolean; localNodeId?: string | null } | null = null;
    const probeErrors: string[] = [];

    for (const candidate of candidates) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), HANDOFF_PROBE_TIMEOUT_MS);
      try {
        const res = await fetch(`${candidate}/health`, {
          method: "GET",
          signal: controller.signal,
        });
        if (!res.ok) {
          probeErrors.push(`${candidate} (HTTP ${res.status})`);
          continue;
        }
        const json = (await res.json().catch(() => null)) as {
          ok?: boolean;
          localNodeId?: string | null;
        } | null;
        if (!json?.ok) {
          probeErrors.push(`${candidate} (not a ${BRAND.name} Hub)`);
          continue;
        }
        reachableUrl = candidate;
        targetHealth = json;
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        probeErrors.push(`${candidate} (${msg})`);
      } finally {
        clearTimeout(timer);
      }
    }

    if (!reachableUrl || !targetHealth) {
      throw new VaelError(
        "NODE_OFFLINE",
        `Could not reach target Hub: ${probeErrors.join("; ") || "connection failed"}.`,
      );
    }

    // Refuse self-push (same persistent machine nodeId or same bound URL)
    const selfLocalId = this.controlPlane.localNodeId;
    if (
      (selfLocalId && targetHealth.localNodeId && targetHealth.localNodeId === selfLocalId) ||
      (this.boundUrl && normalizeNodeHttpUrl(this.boundUrl) === reachableUrl)
    ) {
      throw new VaelError(
        "VALIDATION_ERROR",
        "Target Hub resolves to this same Hub instance. Enter the URL of the new Hub host instead.",
      );
    }

    // 2. Export a clean atomic snapshot of this Hub (without mutating live DB)
    const exported = exportHubBundle({
      dataDir: this.controlPlane.dataDir,
      sqlite: this.controlPlane.sqlite,
      allowActiveRuns: input.allowActiveRuns === true,
    });

    // 3. Push bundle directly server-to-server to the target Hub
    const headers: Record<string, string> = {
      "Content-Type": "application/octet-stream",
      Accept: "application/json",
    };
    if (effectiveHandoffCode) {
      headers["X-Vael-Handoff-Code"] = effectiveHandoffCode;
    }
    if (effectiveAuthToken) {
      headers.Authorization = `Bearer ${effectiveAuthToken}`;
    }

    const pushController = new AbortController();
    const pushTimer = setTimeout(() => pushController.abort(), HANDOFF_PUSH_TIMEOUT_MS);
    let importPayload: HubBundleImportResponse & { error?: { code?: string; message?: string } };
    let importStatus: number;
    try {
      const importUrl = `${reachableUrl}/api/system/hub-bundle/import?force=${input.force === false ? "0" : "1"}`;
      const res = await fetch(importUrl, {
        method: "POST",
        headers,
        body: new Uint8Array(exported.buffer),
        signal: pushController.signal,
      });
      importStatus = res.status;
      importPayload = (await res.json().catch(() => ({}))) as HubBundleImportResponse & {
        error?: { code?: string; message?: string };
      };
    } catch (err) {
      throw new VaelError(
        "NODE_OFFLINE",
        `Failed to upload Hub bundle to ${reachableUrl}: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      clearTimeout(pushTimer);
    }

    if (importStatus < 200 || importStatus >= 300) {
      const remoteMsg =
        importPayload.error?.message ?? `Target Hub rejected import (HTTP ${importStatus}).`;
      const code =
        importStatus === 401
          ? "UNAUTHORIZED"
          : importStatus === 409
            ? "CONFLICT"
            : importStatus === 400
              ? "VALIDATION_ERROR"
              : "INTERNAL_ERROR";
      throw new VaelError(code, remoteMsg);
    }

    const targetNodeId = importPayload.newMachineNodeId ?? targetHealth.localNodeId ?? null;
    const reattachCommand = `${BRAND.cli} node serve --mode join ${reachableUrl} --code ${importPayload.reattachPairingCode}`;

    let migrated: HubMigrationState | null = null;
    if (input.markMigrated !== false) {
      migrated = {
        migratedToUrl: reachableUrl,
        targetNodeId,
        migratedAt: Date.now(),
        reattachPairingCode: importPayload.reattachPairingCode,
        reattachCodeExpiresAt: importPayload.reattachCodeExpiresAt,
      };
      writeHubMigrationState(this.controlPlane.dataDir, migrated);
      this.migratedState = migrated;

      // Stop dialing remote direct-link nodes from this retired Hub so the new Hub owns them cleanly.
      this.outboundNodes.stopAll();

      // If the promoted target machine was connected to this Hub as a standalone worker node,
      // disconnect it with 4003 so it stops trying to reconnect to the retired Hub.
      if (targetNodeId) {
        const promotedNodeWs = this.wsNodeById.get(targetNodeId);
        if (promotedNodeWs) {
          try {
            promotedNodeWs.close(4003, "Promoted to Hub");
          } catch {
            promotedNodeWs.terminate();
          }
        }
      }

      this.broadcastTransientToClients("vael.hubMigrated", { migrated });
    }

    return {
      ok: true,
      targetUrl: reachableUrl,
      targetNodeId,
      importedSourceNodeId: importPayload.importedSourceNodeId ?? null,
      promotedExistingNode: Boolean(importPayload.promotedExistingNode),
      reattachPairingCode: importPayload.reattachPairingCode,
      reattachCodeExpiresAt: importPayload.reattachCodeExpiresAt,
      reattachCommand,
      tasksImported: importPayload.tasksImported,
      nodesImported: importPayload.nodesImported,
      reposImported: importPayload.reposImported,
      attachmentsRestored: importPayload.attachmentsRestored,
      reloaded: Boolean(importPayload.reloaded),
      restartRequired: Boolean(importPayload.restartRequired),
      migrated,
    };
  }

  private clearMigratedState(): boolean {
    const hadState = this.migratedState !== null;
    const removed = clearHubMigrationState(this.controlPlane.dataDir);
    this.migratedState = null;
    if (this.httpServer) {
      this.outboundNodes.startAll();
    }
    this.broadcastTransientToClients("vael.hubMigrated", { migrated: null });
    return hadState || removed;
  }

  private async handleNodeMcpProxy(rawParams: unknown): Promise<NodeMcpProxyResponse> {
    const req = NodeMcpProxyRequestSchema.parse(rawParams);
    if (!req.path.startsWith("/") || req.path.startsWith("//") || req.path.includes("\\")) {
      throw new VaelError("VALIDATION_ERROR", "Invalid MCP proxy path");
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.path, "http://vael-hub.internal");
    } catch {
      throw new VaelError("VALIDATION_ERROR", "Malformed MCP proxy path");
    }
    if (
      parsedUrl.origin !== "http://vael-hub.internal" ||
      !parsedUrl.pathname.startsWith("/api/mcp/") ||
      /(?:^|\/)(?:\.\.?|%2e%2e?)(?:\/|$)/i.test(parsedUrl.pathname)
    ) {
      throw new VaelError("FORBIDDEN", "MCP proxy path must remain under /api/mcp/");
    }
    const safePath = `${parsedUrl.pathname}${parsedUrl.search}`;
    const headers: Record<string, string> = {
      Authorization: req.authorization,
      Accept: "application/json",
    };
    if (req.contentType) {
      headers["Content-Type"] = req.contentType;
    }
    const fetchReq = new Request(`http://vael-hub.internal${safePath}`, {
      method: req.method,
      headers,
      body:
        req.method !== "GET" && req.method !== "DELETE" && req.bodyText !== undefined
          ? req.bodyText
          : undefined,
    });
    const res = await this.app.fetch(fetchReq);
    const buf = Buffer.from(await res.arrayBuffer());
    return {
      status: res.status,
      contentType: res.headers.get("content-type") ?? undefined,
      bodyBase64: buf.toString("base64"),
    };
  }

  private handleNodeWebSocket(
    ws: WebSocket,
    options?: {
      connectionMode?: NodeConnectionMode;
      expectedNodeId?: string;
      endpointUrl?: string | null;
      preserveHubMetadata?: boolean;
      onRegistered?: () => void;
    },
  ): void {
    this.wsNodes.add(ws);
    let remoteExecutor: RemoteWsNodeExecutor | null = null;

    ws.on("close", () => {
      this.wsNodes.delete(ws);
      if (remoteExecutor) {
        const exec = remoteExecutor;
        const nodeId = exec.descriptor.id;
        if (this.wsNodeById.get(nodeId) === ws) {
          this.wsNodeById.delete(nodeId);
        }
        exec.rejectAllPending();
        try {
          if (this.controlPlane.isCurrentExecutor(nodeId, exec)) {
            this.controlPlane.setNodeOffline(nodeId);
          }
        } catch {
          // Ignore if control plane is shutting down
        }
        remoteExecutor = null;
      }
    });

    ws.on("message", async (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      } catch {
        return;
      }

      // Response to a Hub-initiated RPC call
      if (!("method" in msg) && typeof msg.id === "number") {
        remoteExecutor?.handleRpcResponse(
          msg.id,
          msg.result,
          msg.error as { message?: string } | undefined,
        );
        return;
      }

      // Node-initiated notification
      if (typeof msg.method === "string" && !("id" in msg)) {
        if (msg.method === "node.heartbeat" && remoteExecutor) {
          this.controlPlane.touchNodeHeartbeat(remoteExecutor.descriptor.id);
        } else if (msg.method === "node.statusUpdate" && remoteExecutor) {
          const params = msg.params as { status?: string } | undefined;
          if (params?.status === "draining") {
            this.controlPlane.setNodeDraining(remoteExecutor.descriptor.id);
          }
        } else if (msg.method === "node.runEvent" && remoteExecutor) {
          const params = msg.params as
            | {
                runId?: string;
                dispatchId?: string;
                seq?: number;
                event?: NormalizedRunEvent;
              }
            | undefined;
          if (params?.runId && params.event) {
            if (remoteExecutor.hasRunEventListener(params.runId)) {
              await remoteExecutor.handleRunEventNotification(params.runId, params.event);
            } else if (params.dispatchId) {
              await this.controlPlane.handleNodeRunEvent(
                remoteExecutor.descriptor.id,
                params.runId,
                params.dispatchId,
                params.event,
                typeof params.seq === "number" ? params.seq : undefined,
              );
            }
          }
        } else if (msg.method === "node.permissionRequest" && remoteExecutor) {
          const params = msg.params as
            | {
                runId?: string;
                dispatchId?: string;
                request?: PendingPermissionRequest;
              }
            | undefined;
          if (params?.runId && params.request) {
            if (remoteExecutor.hasPermissionListener(params.runId)) {
              await remoteExecutor.handlePermissionRequestNotification(
                params.runId,
                params.request,
              );
            } else {
              this.controlPlane.handleNodePermissionRequest(
                remoteExecutor.descriptor.id,
                params.runId,
                params.dispatchId ?? "",
                params.request,
              );
            }
          }
        } else if (msg.method === "node.agentProgress" && remoteExecutor) {
          const params = msg.params as { progress?: AgentSetupProgress } | undefined;
          if (params?.progress) {
            remoteExecutor.handleAgentProgressNotification(params.progress);
          }
        } else if (msg.method === "node.agentAuth" && remoteExecutor) {
          const params = msg.params as { sessionId?: string; state?: AuthSessionState } | undefined;
          if (params?.sessionId && params.state) {
            remoteExecutor.handleAgentAuthNotification(params.sessionId, params.state);
          }
        } else if (msg.method === "node.terminalOutput" && remoteExecutor) {
          const params = msg.params as Partial<NodeTerminalOutputEvent> | undefined;
          if (params?.sessionId && typeof params.dataBase64 === "string") {
            remoteExecutor.handleTerminalOutputNotification({
              sessionId: params.sessionId,
              dataBase64: params.dataBase64,
            });
          }
        } else if (msg.method === "node.terminalExit" && remoteExecutor) {
          const params = msg.params as Partial<NodeTerminalExitEvent> | undefined;
          if (params?.sessionId && typeof params.exitedAt === "number") {
            remoteExecutor.handleTerminalExitNotification({
              sessionId: params.sessionId,
              exitCode: typeof params.exitCode === "number" ? params.exitCode : null,
              exitedAt: params.exitedAt,
            });
          }
        }
        return;
      }

      // Node-initiated JSON-RPC request (node.register, hub.mcpProxy)
      const parsedReq = JsonRpcRequestSchema.safeParse(msg);
      if (!parsedReq.success) return;
      const req = parsedReq.data;

      if (req.method === "hub.mcpProxy") {
        try {
          if (!remoteExecutor) {
            throw new VaelError("UNAUTHORIZED", "Node must register before proxying MCP calls");
          }
          const result = await this.handleNodeMcpProxy(req.params);
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }));
        } catch (err) {
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              error: {
                code: isVaelError(err) ? err.rpcCode : -32603,
                message: err instanceof Error ? err.message : String(err),
              },
            }),
          );
        }
        return;
      }

      if (req.method === "node.register") {
        try {
          const p = req.params as {
            protocolVersion?: number;
            minProtocolVersion?: number;
            appVersion?: string | null;
            capabilities?: string[];
            updateStrategy?: UpdateStrategy;
            descriptor?: NodeDescriptor;
            draining?: boolean;
            activeRuns?: NodeManagedRunSummary[];
          };
          if (!p?.descriptor?.id || !p.descriptor.name) {
            throw new VaelError(
              "VALIDATION_ERROR",
              "node.register requires descriptor.id and name",
            );
          }
          if (options?.expectedNodeId && p.descriptor.id !== options.expectedNodeId) {
            throw new VaelError(
              "UNAUTHORIZED",
              `Credential is bound to node '${options.expectedNodeId}', not '${p.descriptor.id}'`,
            );
          }

          const peerProtocol =
            typeof p.protocolVersion === "number"
              ? p.protocolVersion
              : (p.descriptor.protocolVersion ?? 1);
          const peerMinProtocol =
            typeof p.minProtocolVersion === "number"
              ? p.minProtocolVersion
              : (p.descriptor.minProtocolVersion ?? 1);
          const mergedDescriptor: NodeDescriptor = {
            ...p.descriptor,
            appVersion: p.appVersion ?? p.descriptor.appVersion ?? null,
            protocolVersion: peerProtocol,
            minProtocolVersion: peerMinProtocol,
            capabilities: Array.isArray(p.capabilities)
              ? p.capabilities.filter((c): c is string => typeof c === "string")
              : (p.descriptor.capabilities ?? []),
            updateStrategy: p.updateStrategy ?? p.descriptor.updateStrategy ?? "manual",
          };

          const compat = isProtocolCompatible({
            localProtocol: PROTOCOL_VERSION,
            localMinProtocol: MIN_PROTOCOL_VERSION,
            peerProtocol,
            peerMinProtocol,
          });
          if (!compat.compatible) {
            const reason =
              compat.reason ??
              `Incompatible protocol version (machine v${peerProtocol}, hub v${PROTOCOL_VERSION}).`;
            this.controlPlane.markNodeIncompatible(mergedDescriptor, reason, {
              connectionMode: options?.connectionMode,
              endpointUrl: options?.endpointUrl,
            });
            const err = new VaelError("PROTOCOL_INCOMPATIBLE", reason, {
              peerProtocol,
              peerMinProtocol,
              hubProtocol: PROTOCOL_VERSION,
              hubMinProtocol: MIN_PROTOCOL_VERSION,
            });
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: req.id,
                error: { code: err.rpcCode, message: err.message, data: err.toJSON() },
              }),
            );
            ws.close(4002, "Protocol incompatible");
            return;
          }

          const draining = Boolean(p.draining);
          const activeRuns = Array.isArray(p.activeRuns) ? p.activeRuns : [];
          remoteExecutor = new RemoteWsNodeExecutor(mergedDescriptor, ws);
          const prevWs = this.wsNodeById.get(mergedDescriptor.id);
          this.wsNodeById.set(mergedDescriptor.id, ws);
          if (prevWs && prevWs !== ws) {
            try {
              prevWs.close(1000, "Superseded by new connection");
            } catch {
              prevWs.terminate();
            }
          }
          this.controlPlane.registerNodeExecutor(remoteExecutor, {
            draining,
            activeRuns,
            connectionMode: options?.connectionMode,
            endpointUrl: options?.endpointUrl,
            preserveHubMetadata: options?.preserveHubMetadata,
          });

          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                ok: true,
                protocolVersion: PROTOCOL_VERSION,
                minProtocolVersion: MIN_PROTOCOL_VERSION,
                appVersion: this.updateService.appVersion,
                hubCapabilities: [...HUB_CAPABILITIES],
                nodeId: mergedDescriptor.id,
              },
            }),
          );
          options?.onRegistered?.();

          // First reattach any live/un-acked runs seamlessly, then reconcile & flush delayed outbox
          const joinedNodeId = mergedDescriptor.id;
          void this.controlPlane
            .reattachRunsForNode(joinedNodeId, activeRuns, { draining })
            .then(() => this.controlPlane.reconcileNode(joinedNodeId))
            .then(() => this.controlPlane.flushOutbox())
            .catch((err) => {
              this.controlPlane.logger.warn(
                { err, nodeId: joinedNodeId },
                "Post-join node reattach/reconcile/outbox flush failed",
              );
            });
        } catch (err) {
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              error: {
                code: isVaelError(err) ? err.rpcCode : -32603,
                message: err instanceof Error ? err.message : String(err),
              },
            }),
          );
        }
      }
    });
  }

  private async handleTerminalWebSocket(ws: WebSocket, reqUrl: URL): Promise<void> {
    this.wsTerminals.add(ws);
    const taskId = reqUrl.searchParams.get("taskId") ?? "";
    const sessionId = reqUrl.searchParams.get("sessionId") ?? "";

    let unsubscribe: (() => void) | null = null;
    let closed = false;
    let activeExecutor: NodeExecutor | null = null;
    const earlyMessages: Array<{ raw: RawData; isBinary: boolean }> = [];

    const dispatchClientMessage = (raw: RawData, isBinary: boolean) => {
      if (closed) return;
      if (!activeExecutor) {
        earlyMessages.push({ raw, isBinary });
        return;
      }
      if (isBinary) {
        const buf = Buffer.isBuffer(raw)
          ? raw
          : Array.isArray(raw)
            ? Buffer.concat(raw)
            : Buffer.from(raw);
        if (buf.length > 0) {
          void activeExecutor.writeTerminal?.(sessionId, buf.toString("base64")).catch(() => {});
        }
        return;
      }
      try {
        const msg = JSON.parse(raw.toString("utf8")) as {
          type?: string;
          data?: string;
          cols?: number;
          rows?: number;
        };
        if (msg.type === "input" && typeof msg.data === "string" && msg.data.length > 0) {
          const b64 = Buffer.from(msg.data, "utf8").toString("base64");
          void activeExecutor.writeTerminal?.(sessionId, b64).catch(() => {});
        } else if (
          msg.type === "resize" &&
          typeof msg.cols === "number" &&
          typeof msg.rows === "number"
        ) {
          void activeExecutor.resizeTerminal?.(sessionId, msg.cols, msg.rows).catch(() => {});
        }
      } catch {
        // Ignore malformed client control frame
      }
    };

    const cleanup = () => {
      if (closed) return;
      closed = true;
      this.wsTerminals.delete(ws);
      unsubscribe?.();
      unsubscribe = null;
    };

    ws.on("message", dispatchClientMessage);
    ws.on("close", cleanup);
    ws.on("error", cleanup);

    if (!taskId || !sessionId) {
      ws.send(JSON.stringify({ type: "error", message: "taskId and sessionId are required" }));
      ws.close(1008, "Missing taskId or sessionId");
      return;
    }

    try {
      const { executor } = await this.controlPlane.resolveTerminalExecutor(taskId, sessionId);
      if (closed) return;
      if (!executor.attachTerminal) {
        throw new VaelError(
          "VALIDATION_ERROR",
          "Target node does not support interactive terminals",
        );
      }

      let attached = false;
      const bufferedLive: Buffer[] = [];
      let bufferedExit: NodeTerminalExitEvent | null = null;

      if (executor.subscribeTerminalEvents) {
        unsubscribe = executor.subscribeTerminalEvents({
          onOutput: (ev) => {
            if (closed || ev.sessionId !== sessionId) return;
            const buf = Buffer.from(ev.dataBase64, "base64");
            if (buf.length === 0) return;
            if (!attached) {
              bufferedLive.push(buf);
            } else if (ws.readyState === ws.OPEN) {
              ws.send(buf);
            }
          },
          onExit: (ev) => {
            if (closed || ev.sessionId !== sessionId) return;
            if (!attached) {
              bufferedExit = ev;
            } else if (ws.readyState === ws.OPEN) {
              ws.send(
                JSON.stringify({
                  type: "exit",
                  exitCode: ev.exitCode,
                  exitedAt: ev.exitedAt,
                }),
              );
            }
          },
        });
      }

      const attach = await executor.attachTerminal(sessionId);
      if (closed || ws.readyState !== ws.OPEN) return;

      ws.send(JSON.stringify({ type: "ready", session: attach.session }));
      if (attach.replayBase64.length > 0) {
        const replayBuf = Buffer.from(attach.replayBase64, "base64");
        if (replayBuf.length > 0 && ws.readyState === ws.OPEN) {
          ws.send(replayBuf);
        }
      }
      attached = true;

      for (const chunk of bufferedLive) {
        if (ws.readyState === ws.OPEN) {
          ws.send(chunk);
        }
      }
      bufferedLive.length = 0;

      if (bufferedExit && ws.readyState === ws.OPEN) {
        const exitEv = bufferedExit as NodeTerminalExitEvent;
        ws.send(
          JSON.stringify({
            type: "exit",
            exitCode: exitEv.exitCode,
            exitedAt: exitEv.exitedAt,
          }),
        );
      }

      activeExecutor = executor;
      for (const item of earlyMessages) {
        dispatchClientMessage(item.raw, item.isBinary);
      }
      earlyMessages.length = 0;
    } catch (err) {
      if (!closed && ws.readyState === ws.OPEN) {
        ws.send(
          JSON.stringify({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          }),
        );
        ws.close(1011, "Terminal attach failed");
      }
      cleanup();
    }
  }

  private handleClientWebSocket(ws: WebSocket): void {
    this.wsClients.add(ws);
    this.clientSync.register(ws);

    ws.on("close", () => {
      this.wsClients.delete(ws);
      this.clientSync.unregister(ws);
    });

    ws.on("message", async (raw) => {
      let id: string | number | null = null;
      try {
        const parsed = JSON.parse(raw.toString("utf8")) as unknown;
        const req = JsonRpcRequestSchema.parse(parsed);
        id = req.id;

        const result = await this.dispatchJsonRpc(req.method, req.params, ws);
        const resp: JsonRpcSuccessResponse = {
          jsonrpc: "2.0",
          id: req.id,
          result,
        };
        ws.send(JSON.stringify(resp));
      } catch (err) {
        const rpcErr: JsonRpcErrorResponse = {
          jsonrpc: "2.0",
          id,
          error: isVaelError(err)
            ? { code: err.rpcCode, message: err.message, data: err.toJSON() }
            : err instanceof ZodError
              ? { code: -32602, message: "Invalid params", data: err.issues }
              : {
                  code: -32603,
                  message: err instanceof Error ? err.message : "Internal error",
                },
        };
        ws.send(JSON.stringify(rpcErr));
      }
    });
  }

  private async dispatchJsonRpc(method: string, params: unknown, ws: WebSocket): Promise<unknown> {
    switch (method) {
      case "hello": {
        const p = (params ?? {}) as HelloParams;
        const hello = this.clientSync.handleHello(ws, {
          lastSeq: typeof p.lastSeq === "number" ? p.lastSeq : 0,
          replay: p.replay !== false,
          ...(p.taskIds === undefined ? {} : { taskIds: parseTaskIdScope(p.taskIds) }),
        });
        return {
          ...hello,
          serverVersion: this.updateService.appVersion,
          webBuildHash: this.updateService.currentWebBuildHash,
          hubCapabilities: [...HUB_CAPABILITIES],
          migrated: this.migratedState,
        };
      }
      case "subscribe": {
        const p = (params ?? {}) as { taskIds?: unknown };
        const taskIds = parseTaskIdScope(p.taskIds);
        this.clientSync.subscribe(ws, taskIds);
        return { ok: true, taskIds };
      }
      case "ping":
        return { ok: true, serverTime: Date.now() };
      case "inbox.get":
        return { inbox: this.controlPlane.getInbox() };
      case "nodes.list":
        return { nodes: this.controlPlane.listNodes() };
      case "agents.list": {
        const p = (params ?? {}) as { nodeId?: string; refreshRegistry?: boolean };
        return { agents: await this.controlPlane.listAgents(p) };
      }
      case "agents.unconfigure": {
        const p = (params ?? {}) as { agentId?: string; nodeId?: string };
        if (!p.agentId) throw new VaelError("VALIDATION_ERROR", "agentId is required");
        return { result: this.controlPlane.unconfigureAgent(p.agentId, p.nodeId) };
      }
      case "fs.browse": {
        const input = BrowseDirectoryInputSchema.parse(params ?? {});
        return await this.controlPlane.browseNodeDirectory(input);
      }
      case "repos.list": {
        const p = (params ?? {}) as { q?: string };
        return { repos: this.controlPlane.listRepos(p.q) };
      }
      case "repos.clone": {
        const input = CloneRepoInputSchema.parse(params);
        return { repo: await this.controlPlane.cloneAndRegisterRepo(input) };
      }
      case "repos.create": {
        const input = CreateRepoInputSchema.parse(params);
        return { repo: await this.controlPlane.createAndRegisterRepo(input) };
      }
      case "tasks.list": {
        const p = (params ?? {}) as { status?: string };
        const status = p.status ? TaskStatusSchema.parse(p.status) : undefined;
        return { tasks: this.controlPlane.listTasks(status) };
      }
      case "tasks.create": {
        this.assertNotMigrated();
        const input = CreateTaskInputSchema.parse(params);
        return { task: await this.controlPlane.createTask(input) };
      }
      case "tasks.update": {
        const p = (params ?? {}) as { taskId?: string };
        if (!p.taskId) throw new VaelError("VALIDATION_ERROR", "taskId is required");
        const input = UpdateTaskInputSchema.parse(params);
        return { task: this.controlPlane.updateTask(p.taskId, input) };
      }
      case "tasks.mountRepo": {
        const p = (params ?? {}) as { taskId?: string };
        if (!p.taskId) throw new VaelError("VALIDATION_ERROR", "taskId is required");
        const input = MountTaskRepoInputSchema.parse(params);
        return await this.controlPlane.mountTaskRepoDetailed(p.taskId, input);
      }
      case "tasks.getDiff": {
        const p = (params ?? {}) as { taskId?: string };
        if (!p.taskId) throw new VaelError("VALIDATION_ERROR", "taskId is required");
        return { diffs: await this.controlPlane.getTaskDiff(p.taskId) };
      }
      case "tasks.listFiles": {
        const p = (params ?? {}) as { taskId?: string };
        if (!p.taskId) throw new VaelError("VALIDATION_ERROR", "taskId is required");
        const input = ListTaskFilesInputSchema.parse(params);
        return await this.controlPlane.listTaskFiles(p.taskId, input);
      }
      case "tasks.readFile": {
        const p = (params ?? {}) as { taskId?: string };
        if (!p.taskId) throw new VaelError("VALIDATION_ERROR", "taskId is required");
        const input = ReadTaskFileInputSchema.parse(params);
        return { file: await this.controlPlane.readTaskFile(p.taskId, input) };
      }
      case "tasks.startRun": {
        this.assertNotMigrated();
        const p = (params ?? {}) as { taskId?: string };
        if (!p.taskId) throw new VaelError("VALIDATION_ERROR", "taskId is required");
        const input = StartRunInputSchema.parse(params);
        return { run: await this.controlPlane.startRun(p.taskId, input) };
      }
      case "decisions.respond": {
        const p = (params ?? {}) as { decisionId?: string };
        if (!p.decisionId) throw new VaelError("VALIDATION_ERROR", "decisionId is required");
        const input = RespondDecisionInputSchema.parse(params);
        return await this.controlPlane.respondDecision(p.decisionId, input);
      }
      case "tasks.close": {
        const p = (params ?? {}) as { taskId?: string };
        if (!p.taskId) throw new VaelError("VALIDATION_ERROR", "taskId is required");
        const input = CloseTaskInputSchema.parse(params);
        return { task: await this.controlPlane.closeTask(p.taskId, input) };
      }
      case "tasks.reopen": {
        const p = (params ?? {}) as { taskId?: string };
        if (!p.taskId) throw new VaelError("VALIDATION_ERROR", "taskId is required");
        return await this.controlPlane.reopenTask(p.taskId);
      }
      case "tasks.delete": {
        const p = (params ?? {}) as { taskId?: string };
        if (!p.taskId) throw new VaelError("VALIDATION_ERROR", "taskId is required");
        const input = DeleteTaskInputSchema.parse(params);
        return await this.controlPlane.deleteTask(p.taskId, input);
      }
      default:
        throw new VaelError("NOT_FOUND", `Unknown JSON-RPC method '${method}'`);
    }
  }

  async stop(): Promise<void> {
    this.stopTlsWatchers();
    this.updateService.stop();
    this.controlPlane.setHubDraining(true);
    this.outboundNodes.stopAll();
    this.unsubscribeEvents?.();
    this.unsubscribeEvents = null;
    this.unsubscribeTransient?.();
    this.unsubscribeTransient = null;

    // Close with 1012 (Service Restart) so Web clients & vael-node reconnect swiftly
    for (const client of this.wsClients) {
      client.close(1012, "Service Restart");
    }
    this.wsClients.clear();

    for (const nodeWs of this.wsNodes) {
      nodeWs.close(1012, "Service Restart");
    }
    this.wsNodes.clear();
    this.wsNodeById.clear();

    for (const termWs of this.wsTerminals) {
      termWs.close(1012, "Service Restart");
    }
    this.wsTerminals.clear();

    if (this.wss) {
      await new Promise<void>((resolve) => this.wss?.close(() => resolve()));
      this.wss = null;
    }

    if (this.httpServer) {
      const srv = this.httpServer;
      this.httpServer = null;
      srv.closeIdleConnections?.();
      await new Promise<void>((resolve, reject) =>
        srv.close((err) => (err ? reject(err) : resolve())),
      );
    }

    this.controlPlane.stop();
  }
}

/** Parses a client's detail-event scope: a list of task ids, or null for every task. */
function parseTaskIdScope(raw: unknown): string[] | null {
  if (raw === null) return null;
  if (!Array.isArray(raw) || raw.some((id) => typeof id !== "string")) {
    throw new VaelError("VALIDATION_ERROR", "taskIds must be an array of task ids or null");
  }
  return raw as string[];
}
