import { copyFileSync, existsSync, type FSWatcher, watch } from "node:fs";
import type { Server as HttpServer } from "node:http";
import http2, { type Http2SecureServer, type ServerHttp2Session } from "node:http2";
import type https from "node:https";
import type { AddressInfo } from "node:net";
import path from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import {
  type AgentSetupProgress,
  type AuthSessionState,
  BOT_API,
  BRAND,
  BrowseDirectoryInputSchema,
  CloneRepoInputSchema,
  CloseTaskInputSchema,
  CreateRepoInputSchema,
  CreateTaskInputSchema,
  DeleteTaskInputSchema,
  HUB_CAPABILITIES,
  type HubBundleImportResponse,
  type HubTlsStatus,
  INTEGRATION_API,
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
  type NodeExecutor,
  type NodeManagedRunSummary,
  NodeMcpProxyRequestSchema,
  type NodeMcpProxyResponse,
  type NodeTerminalExitEvent,
  type NodeTerminalOutputEvent,
  type NormalizedRunEvent,
  type PendingElicitationRequest,
  type PendingPermissionRequest,
  PROTOCOL_VERSION,
  ReadTaskFileInputSchema,
  RespondDecisionInputSchema,
  StartRunInputSchema,
  TaskStatusSchema,
  type UpdateStrategy,
  UpdateTaskInputSchema,
  VaelError,
} from "@vael/shared";
import { Hono } from "hono";
import { type RawData, type WebSocket, WebSocketServer } from "ws";
import { ZodError } from "zod";
import { registerBotRoutes } from "./bot-routes.js";
import { ClientEventSync, type HelloParams, isDetailEvent } from "./client-event-sync.js";
import type { RunTokenClaims, VaelControlPlane } from "./control-plane.js";
import { httpCompressionMiddleware } from "./http-compression.js";
import { importHubBundle, parseAndVerifyHubBundle } from "./hub-migration.js";
import { registerIntegrationAdmin, registerIntegrationRoutes } from "./integration-routes.js";
import { HubOutboundNodeManager } from "./outbound-node-manager.js";
import { RemoteWsNodeExecutor } from "./remote-node.js";
import { registerAttachmentRoutes } from "./routes/attachments.js";
import type { ServerRouteContext } from "./routes/context.js";
import { registerMcpRoutes } from "./routes/mcp.js";
import { registerNodesAndAgentsRoutes } from "./routes/nodes-agents.js";
import { registerStaticWebRoutes } from "./routes/static-web.js";
import { registerSystemRoutes } from "./routes/system.js";
import { registerTasksAndReposRoutes } from "./routes/tasks-repos.js";
import { HubHandoffService } from "./services/hub-handoff-service.js";
import { UpdateService } from "./services/update-service.js";
import {
  type DaemonTlsPaths,
  disabledHubTlsStatus,
  loadAndValidateTlsMaterial,
  refreshHubTlsExpiry,
} from "./tls.js";
import {
  attachWsLiveness,
  DEFAULT_CLIENT_WS_PING_INTERVAL_MS,
  DEFAULT_CLIENT_WS_PONG_TIMEOUT_MS,
  DEFAULT_NODE_HEARTBEAT_TIMEOUT_MS,
} from "./ws-liveness.js";
import { constantTimeEquals, parseBearerToken, WsTicketStore } from "./ws-tickets.js";

export interface VaelServerOptions {
  host?: string;
  port?: number;
  authToken?: string;
  webDistDir?: string | null;
  wsPingIntervalMs?: number;
  wsPongTimeoutMs?: number;
  clientWsPingIntervalMs?: number;
  clientWsPongTimeoutMs?: number;
  wsNodeHeartbeatTimeoutMs?: number;
  /** How long a `/ws/client` connection may stay silent before live events flow without `hello`. */
  helloGraceMs?: number;
  updateService?: UpdateService;
  disableAutoUpdateCheck?: boolean;
  /** Optional native TLS certificate/key paths. When set, serves HTTPS and WSS directly. */
  tls?: DaemonTlsPaths;
}

function defaultWebDistDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const bundledWebDir = path.resolve(here, "../web");
  if (existsSync(path.join(bundledWebDir, "index.html"))) {
    return bundledWebDir;
  }
  return path.resolve(here, "../../web/dist");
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
  private readonly clientWsPingIntervalMs?: number;
  private readonly clientWsPongTimeoutMs?: number;
  private readonly wsNodeHeartbeatTimeoutMs?: number;
  private readonly tlsConfig?: DaemonTlsPaths;
  private tlsStatus: HubTlsStatus = disabledHubTlsStatus();
  private tlsWatchers: FSWatcher[] = [];
  private tlsReloadTimer: NodeJS.Timeout | null = null;
  private httpServer: HttpServer | https.Server | Http2SecureServer | null = null;
  private readonly h2Sessions = new Set<ServerHttp2Session>();
  private boundUrl: string | null = null;
  private hubCertificate?: string;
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
  private readonly hubHandoff: HubHandoffService;
  private reloadingControlPlane = false;

  get appVersion(): string {
    return this.updateService.appVersion;
  }
  private readonly pairExchangeAttempts: number[] = [];

  constructor(controlPlane: VaelControlPlane, options: VaelServerOptions = {}) {
    this.controlPlane = controlPlane;
    this.clientSync = new ClientEventSync(
      {
        getLatestEventSeq: () => this.controlPlane.getLatestEventSeq(),
        listEvents: (opts) => this.controlPlane.listEvents(opts),
        countEventsSince: (sinceSeq) => this.controlPlane.countEventsSince(sinceSeq),
        getSyncEpoch: () => this.controlPlane.getSyncEpoch(),
        buildSyncDelta: (input) => this.controlPlane.buildClientSyncDelta(input),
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
    this.clientWsPingIntervalMs = options.clientWsPingIntervalMs;
    this.clientWsPongTimeoutMs = options.clientWsPongTimeoutMs;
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
    this.hubHandoff = new HubHandoffService({
      getControlPlane: () => this.controlPlane,
      getListenInfo: () => {
        const addr = this.httpServer?.address();
        const listenPort =
          addr && typeof addr === "object" && typeof addr.port === "number" ? addr.port : this.port;
        return {
          host: this.host,
          port: listenPort,
          tlsEnabled: this.tlsStatus.enabled,
          boundUrl: this.boundUrl,
        };
      },
      onMigratedOut: (migrated) => {
        this.controlPlane.bots.stop();
        this.outboundNodes.stopAll();
        if (migrated.targetNodeId) {
          const promotedNodeWs = this.wsNodeById.get(migrated.targetNodeId);
          if (promotedNodeWs) {
            try {
              promotedNodeWs.close(4003, "Promoted to Hub");
            } catch {
              promotedNodeWs.terminate();
            }
          }
        }
        this.broadcastTransientToClients("vael.hubMigrated", { migrated });
      },
      onClearedMigration: () => {
        if (this.httpServer) {
          this.startHubConnections();
        }
        this.broadcastTransientToClients("vael.hubMigrated", { migrated: null });
      },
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
    options?: { allowAdviser?: boolean; allowIntegration?: boolean },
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
    if (!options?.allowIntegration && this.controlPlane.integrations.turnForRun(claims.runId)) {
      throw new VaelError("FORBIDDEN", "Tool unavailable to integration runs");
    }
    return claims;
  }

  private buildHttpApp(): Hono {
    const app = new Hono();
    const server = this;

    // Async br/gzip compression for compressible JSON and text responses.
    app.use("*", httpCompressionMiddleware());

    // Local structured request timing observer (zero telemetry): logs slow (>=1s) or 5xx
    // API requests at warn/error level while keeping fast requests quiet at debug level.
    app.use("/api/*", async (c, next) => {
      const startedAt = Date.now();
      await next();
      const durationMs = Date.now() - startedAt;
      const status = c.res.status;
      if (status >= 500) {
        server.controlPlane.logger.error(
          { method: c.req.method, path: c.req.path, status, durationMs },
          "HTTP request failed",
        );
      } else if (durationMs >= 1_000) {
        server.controlPlane.logger.warn(
          { method: c.req.method, path: c.req.path, status, durationMs },
          "Slow HTTP request",
        );
      } else {
        server.controlPlane.logger.debug(
          { method: c.req.method, path: c.req.path, status, durationMs },
          "HTTP request",
        );
      }
    });

    const routeCtx: ServerRouteContext = {
      get controlPlane() {
        return server.controlPlane;
      },
      host: this.host,
      port: this.port,
      webDistDir: this.webDistDir,
      updateService: this.updateService,
      hubHandoff: this.hubHandoff,
      outboundNodes: this.outboundNodes,
      wsNodeById: this.wsNodeById,
      pairExchangeAttempts: this.pairExchangeAttempts,
      getListenPort: () => {
        const addr = this.httpServer?.address();
        return addr && typeof addr === "object" && typeof addr.port === "number"
          ? addr.port
          : this.port;
      },
      isTlsEnabled: () => this.tlsStatus.enabled,
      getTlsStatus: () => this.getTlsStatus(),
      reloadTlsCertificate: () => this.reloadTlsCertificate(),
      importAndReloadHubBundle: (buf, opts) => this.importAndReloadHubBundle(buf, opts),
      authenticateMcpHeader: (header, opts) => this.authenticateMcpHeader(header, opts),
    };

    registerIntegrationRoutes(app, routeCtx, this.authToken);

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
        const hasBearer = Boolean(parseBearerToken(c.req.header("authorization")));
        return c.json(
          {
            error: {
              code: "UNAUTHORIZED",
              message: "Invalid auth token",
              i18n: { key: hasBearer ? "errors.auth.invalidToken" : "errors.auth.required" },
            },
          },
          401,
        );
      }
      const migrated = this.hubHandoff.getMigratedState();
      if (
        migrated &&
        !this.hubHandoff.isHttpRequestAllowedWhileMigrated(c.req.method, c.req.path)
      ) {
        return c.json(
          {
            error: {
              code: "CONFLICT",
              message: `This Hub was migrated to ${migrated.migratedToUrl}. Open the new Hub or unlock this Hub in Settings → General to resume writing here.`,
              details: { migrated },
            },
          },
          409,
        );
      }
      await next();
    });

    registerIntegrationAdmin(app, routeCtx, this.authToken);
    registerBotRoutes(app, routeCtx, Boolean(this.authToken));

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
      if (c.req.path === BOT_API || c.req.path.startsWith(`${BOT_API}/`)) {
        if (isVaelError(err) && (err.httpStatus < 500 || err.code === "CAPABILITY_UNSUPPORTED"))
          return c.json(
            { error: { code: err.code, message: err.message } },
            err.httpStatus as 400 | 401 | 403 | 404 | 409 | 501,
          );
        // Never echo submitted secrets, paths or raw worker failures.
        return c.json(
          {
            error: {
              code: "INTERNAL_ERROR",
              message: "Bot operation failed. Check the Hub installation and storage permissions.",
            },
          },
          500,
        );
      }
      // Executor and Git errors can contain local paths, credentials and provider output.
      const integration =
        c.req.path.startsWith(`${INTEGRATION_API}/`) || c.req.path === "/api/integration-clients";
      if (
        integration &&
        !(err instanceof ZodError) &&
        (!isVaelError(err) || err.httpStatus >= 500)
      ) {
        const code = isVaelError(err) ? err.code : "INTERNAL_ERROR";
        const status = isVaelError(err) ? err.httpStatus : 500;
        this.controlPlane.logger.error({ err }, "Integration request failed");
        return c.json(
          { error: { code, message: "Integration request failed" } },
          status as 500 | 503,
        );
      }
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

    registerSystemRoutes(app, routeCtx);
    registerNodesAndAgentsRoutes(app, routeCtx);
    registerTasksAndReposRoutes(app, routeCtx);
    registerMcpRoutes(app, routeCtx);
    registerAttachmentRoutes(app, routeCtx);
    registerStaticWebRoutes(app, routeCtx);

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
    if (!this.tlsConfig || !(this.httpServer instanceof tls.Server)) {
      throw new VaelError("VALIDATION_ERROR", "Native HTTPS is not enabled on this hub.");
    }
    try {
      const loaded = await loadAndValidateTlsMaterial(this.tlsConfig);
      this.httpServer.setSecureContext({
        cert: loaded.cert,
        key: loaded.key,
        ...(loaded.ca ? { ca: loaded.ca } : {}),
      });
      this.hubCertificate = loaded.leafCertificate;
      this.controlPlane.bots.updateHubCertificate(loaded.leafCertificate);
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

    const server = await new Promise<HttpServer | https.Server | Http2SecureServer>(
      (resolve, reject) => {
        const srv = tlsMaterial
          ? serve(
              {
                fetch: this.app.fetch,
                hostname: this.host,
                port: this.port,
                createServer: http2.createSecureServer,
                serverOptions: {
                  allowHTTP1: true,
                  cert: tlsMaterial.cert,
                  key: tlsMaterial.key,
                  ...(tlsMaterial.ca ? { ca: tlsMaterial.ca } : {}),
                },
              },
              () => {
                (srv as Http2SecureServer).off("error", onError);
                resolve(srv as Http2SecureServer);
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
          void this.controlPlane.stopAsync().finally(() => reject(err));
        };
        (srv as HttpServer | https.Server | Http2SecureServer).once("error", onError);
      },
    );

    this.httpServer = server;
    if (tlsMaterial) {
      (server as Http2SecureServer).on("session", (session) => {
        this.h2Sessions.add(session);
        session.once("close", () => {
          this.h2Sessions.delete(session);
        });
      });
    }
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
        const isNodeSocket = reqUrl.pathname === "/ws/node";
        attachWsLiveness(ws, {
          pingIntervalMs: isNodeSocket
            ? this.wsPingIntervalMs
            : (this.clientWsPingIntervalMs ??
              this.wsPingIntervalMs ??
              DEFAULT_CLIENT_WS_PING_INTERVAL_MS),
          timeoutMs: isNodeSocket
            ? this.wsPongTimeoutMs
            : (this.clientWsPongTimeoutMs ??
              this.wsPongTimeoutMs ??
              DEFAULT_CLIENT_WS_PONG_TIMEOUT_MS),
          messageTimeoutMs: isNodeSocket
            ? (this.wsNodeHeartbeatTimeoutMs ?? DEFAULT_NODE_HEARTBEAT_TIMEOUT_MS)
            : undefined,
        });
        if (isNodeSocket) {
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
    this.hubCertificate = tlsMaterial?.leafCertificate;
    this.boundUrl = url;
    this.controlPlane.setHubUrl(url);
    if (!this.hubHandoff.getMigratedState()) {
      this.startHubConnections();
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
        this.clientSync.deliverTransient(client, msg, streamTaskId);
      }
    });
  }

  private startHubConnections(): void {
    this.outboundNodes.startAll();
    const addr = this.httpServer?.address();
    if (!this.authToken || !addr || typeof addr === "string") return;
    if (!["127.0.0.1", "::1", "::", "0.0.0.0"].includes(addr.address)) return;
    const loopback = addr.address === "::1" ? "[::1]" : "127.0.0.1";
    const scheme = this.hubCertificate ? "https" : "http";
    this.controlPlane.bots.start(`${scheme}://${loopback}:${addr.port}`, this.hubCertificate);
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
      this.wsTickets.clear();
      this.unsubscribeEvents?.();
      this.unsubscribeEvents = null;
      this.unsubscribeTransient?.();
      this.unsubscribeTransient = null;

      for (const client of this.wsClients) {
        this.clientSync.unregister(client);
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
      // Rotate sync epoch so reconnecting clients detect the replaced DB and perform a full resync.
      nextControlPlane.rotateSyncEpoch();
      if (this.boundUrl) {
        nextControlPlane.setHubUrl(this.boundUrl);
      }

      this.controlPlane = nextControlPlane;
      this.hubHandoff.resetAfterImport();

      if (wasStarted) {
        this.subscribeControlPlaneEvents();
        this.startHubConnections();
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
          if (!this.hubHandoff.getMigratedState()) {
            this.startHubConnections();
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
          } else if (params?.status === "online") {
            this.controlPlane.setNodeOnline(remoteExecutor.descriptor.id);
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
        } else if (msg.method === "node.elicitationRequest" && remoteExecutor) {
          const params = msg.params as
            | {
                runId?: string;
                dispatchId?: string;
                request?: PendingElicitationRequest;
              }
            | undefined;
          if (params?.runId && params.request) {
            if (remoteExecutor.hasElicitationListener(params.runId)) {
              await remoteExecutor.handleElicitationRequestNotification(
                params.runId,
                params.request,
              );
            } else {
              this.controlPlane.handleNodeElicitationRequest(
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

      if (req.method === "hub.getRunFallbackHandoff") {
        try {
          if (!remoteExecutor) {
            throw new VaelError(
              "UNAUTHORIZED",
              "Node must register before requesting run fallback handoff",
            );
          }
          const p = (req.params ?? {}) as { runId?: unknown; dispatchId?: unknown };
          if (typeof p.runId !== "string" || typeof p.dispatchId !== "string") {
            throw new VaelError(
              "VALIDATION_ERROR",
              "hub.getRunFallbackHandoff requires runId and dispatchId strings",
            );
          }
          const markdown = this.controlPlane.getRunFallbackHandoff(p.runId, p.dispatchId);
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { markdown } }));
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
          remoteExecutor = new RemoteWsNodeExecutor(
            mergedDescriptor,
            ws,
            this.controlPlane.logger.child({ component: "remote-node" }),
          );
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
      const postSendHooks: Array<() => void> = [];
      try {
        const parsed = JSON.parse(raw.toString("utf8")) as unknown;
        const req = JsonRpcRequestSchema.parse(parsed);
        id = req.id;

        const result = await this.dispatchJsonRpc(req.method, req.params, ws, postSendHooks);
        const resp: JsonRpcSuccessResponse = {
          jsonrpc: "2.0",
          id: req.id,
          result,
        };
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify(resp));
        }
        for (const hook of postSendHooks) {
          hook();
        }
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
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify(rpcErr));
        }
      }
    });
  }

  private async dispatchJsonRpc(
    method: string,
    params: unknown,
    ws: WebSocket,
    postSendHooks: Array<() => void> = [],
  ): Promise<unknown> {
    this.hubHandoff.assertJsonRpcAllowed(method);
    switch (method) {
      case "hello": {
        const p = (params ?? {}) as HelloParams;
        const parsedParams: HelloParams = {
          lastSeq: typeof p.lastSeq === "number" ? p.lastSeq : 0,
          replay: p.replay !== false,
          ...(p.syncStrategy === "delta" || p.syncStrategy === "replay"
            ? { syncStrategy: p.syncStrategy }
            : {}),
          ...(typeof p.syncEpoch === "string" ? { syncEpoch: p.syncEpoch } : {}),
          ...(p.taskIds === undefined ? {} : { taskIds: parseTaskIdScope(p.taskIds) }),
          ...(typeof p.selectedTaskId === "string" ? { selectedTaskId: p.selectedTaskId } : {}),
          ...(p.liveRunCursors && typeof p.liveRunCursors === "object"
            ? { liveRunCursors: p.liveRunCursors }
            : {}),
        };
        const hello =
          parsedParams.syncStrategy === "delta"
            ? await (async () => {
                const { result, complete } = await this.clientSync.handleDeltaHello(
                  ws,
                  parsedParams,
                );
                postSendHooks.push(complete);
                return result;
              })()
            : this.clientSync.handleHello(ws, parsedParams);
        return {
          ...hello,
          botConnectionRequests: this.controlPlane.bots.connectionRequests(),
          serverVersion: this.updateService.appVersion,
          webBuildHash: this.updateService.currentWebBuildHash,
          hubCapabilities: [...HUB_CAPABILITIES],
          migrated: this.hubHandoff.getMigratedState(),
        };
      }
      case "subscribe": {
        const p = (params ?? {}) as { taskIds?: unknown };
        const taskIds = parseTaskIdScope(p.taskIds);
        this.clientSync.subscribe(ws, taskIds);
        return { ok: true, taskIds };
      }
      case "ping":
        return {
          ok: true,
          serverTime: Date.now(),
          lastDeliveredSeq: this.clientSync.getLastDeliveredSeq(ws),
        };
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
    this.controlPlane.bots.stop();
    this.controlPlane.setHubDraining(true);
    this.outboundNodes.stopAll();
    this.unsubscribeEvents?.();
    this.unsubscribeEvents = null;
    this.unsubscribeTransient?.();
    this.unsubscribeTransient = null;

    // Close with 1012 (Service Restart) so Web clients & vael-node reconnect swiftly.
    const activeSockets = [...this.wsClients, ...this.wsNodes, ...this.wsTerminals];
    for (const socket of activeSockets) {
      try {
        socket.close(1012, "Service Restart");
      } catch {
        // Ignore already-closed sockets during shutdown.
      }
    }
    this.wsClients.clear();
    this.wsNodes.clear();
    this.wsNodeById.clear();
    this.wsTerminals.clear();

    const SHUTDOWN_FORCE_CLOSE_MS = 2_000;

    if (this.wss) {
      const wss = this.wss;
      this.wss = null;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          for (const socket of activeSockets) {
            try {
              socket.terminate();
            } catch {
              // Ignore sockets that already terminated.
            }
          }
          resolve();
        }, SHUTDOWN_FORCE_CLOSE_MS);
        timer.unref();
        wss.close(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }

    if (this.httpServer) {
      const srv = this.httpServer;
      this.httpServer = null;
      for (const session of this.h2Sessions) {
        try {
          session.destroy();
        } catch {
          // Ignore already-closed HTTP/2 sessions during shutdown
        }
      }
      this.h2Sessions.clear();
      if ("closeIdleConnections" in srv && typeof srv.closeIdleConnections === "function") {
        srv.closeIdleConnections();
      }
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          if ("closeAllConnections" in srv && typeof srv.closeAllConnections === "function") {
            srv.closeAllConnections();
          }
          resolve();
        }, SHUTDOWN_FORCE_CLOSE_MS);
        timer.unref();
        srv.close((err) => {
          clearTimeout(timer);
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        });
      });
    }

    await this.controlPlane.stopAsync();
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
