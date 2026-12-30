#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import {
  BRAND,
  DEFAULT_NODE_LISTEN_PORT,
  parseCustomHttpHeadersJson,
  parseHttpHeaderEntry,
  readBrandEnv,
  sanitizeCustomHttpHeaders,
  VaelError,
} from "@vael/shared";
import type { Logger } from "pino";
import { type LocalControlServerHandle, startLocalControlServer } from "./control-ipc.js";
import { setGitCommandLogger } from "./git.js";
import { resolveOrCreateMachineIdentitySync } from "./machine-identity.js";
import {
  type NodeRuntimeMode,
  readNodeConfig,
  removeNodePidFile,
  writeNodeConfig,
  writeNodePidFile,
} from "./node-runtime.js";
import { VaelNodeServer } from "./node-server.js";
import {
  createVaelLogger,
  extractDataDirFromArgv,
  installProcessErrorLogging,
  loadDataDirEnvFileSync,
} from "./platform/index.js";
import { VaelNodeWsClient } from "./remote-client.js";

interface NodeCliOptions {
  mode?: NodeRuntimeMode;
  hubWsUrl?: string;
  listenHost?: string;
  listenPort?: number;
  advertiseUrl?: string;
  nodeId?: string;
  name?: string;
  sshHost?: string | null;
  dataDir: string;
  logFile?: string;
  authToken?: string;
  extraHeaders?: Record<string, string>;
  tags?: string[];
  enableMockAgent: boolean;
}

function normalizeHubWsUrl(raw: string): string {
  const converted = raw.replace(/^http:\/\//i, "ws://").replace(/^https:\/\//i, "wss://");
  if (converted.endsWith("/ws/node")) return converted;
  return `${converted.replace(/\/+$/, "")}/ws/node`;
}

function parseArgs(argv: string[]): NodeCliOptions {
  const modeEnv = readBrandEnv("NODE_MODE");
  let mode: NodeRuntimeMode | undefined =
    modeEnv === "serve" ? "serve" : modeEnv === "join" ? "join" : undefined;
  let hubWsUrl = readBrandEnv("HUB_WS_URL");
  let listenHost = readBrandEnv("NODE_HOST");
  const portEnv = readBrandEnv("NODE_PORT");
  let listenPort = portEnv ? Number(portEnv) : undefined;
  let advertiseUrl = readBrandEnv("NODE_ADVERTISE_URL");
  let nodeId = readBrandEnv("NODE_ID");
  let name = readBrandEnv("NODE_NAME");
  let sshHost: string | null | undefined = readBrandEnv("NODE_SSH_HOST");
  let dataDir =
    readBrandEnv("NODE_DATA_DIR") ??
    readBrandEnv("DATA_DIR") ??
    path.join(os.homedir(), BRAND.nodeDataDirName);
  let logFile = readBrandEnv("LOG_FILE");
  let authToken = readBrandEnv("AUTH_TOKEN");
  const envHeaders = parseCustomHttpHeadersJson(readBrandEnv("PROXY_HEADERS"));
  const extraHeaders: Record<string, string> = { ...envHeaders };
  const tagsEnv = readBrandEnv("NODE_TAGS");
  let tags = tagsEnv
    ? tagsEnv
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
  let enableMockAgent = readBrandEnv("ENABLE_MOCK_AGENT") === "1";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--serve") {
      mode = "serve";
    } else if (arg === "--mode" && next) {
      if (next === "serve" || next === "join") {
        mode = next;
      }
      i += 1;
    } else if (arg === "--host" && next) {
      listenHost = next;
      i += 1;
    } else if (arg === "--port" && next) {
      listenPort = Number(next);
      i += 1;
    } else if (arg === "--advertise-url" && next) {
      advertiseUrl = next;
      i += 1;
    } else if ((arg === "--hub" || arg === "--hub-url" || arg === "--hub-ws-url") && next) {
      hubWsUrl = normalizeHubWsUrl(next);
      mode = "join";
      i += 1;
    } else if ((arg === "--id" || arg === "--node-id") && next) {
      nodeId = next;
      i += 1;
    } else if (arg === "--name" && next) {
      name = next;
      i += 1;
    } else if (arg === "--ssh-host" && next) {
      sshHost = next;
      i += 1;
    } else if (arg === "--data-dir" && next) {
      dataDir = next;
      i += 1;
    } else if (arg === "--log-file" && next) {
      logFile = next;
      i += 1;
    } else if (arg === "--token" && next) {
      authToken = next;
      i += 1;
    } else if ((arg === "--header" || arg === "-H") && next) {
      const [hName, hVal] = parseHttpHeaderEntry(next);
      extraHeaders[hName] = hVal;
      i += 1;
    } else if (arg === "--tags" && next) {
      tags = next
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      i += 1;
    } else if (arg === "--enable-mock-agent") {
      enableMockAgent = true;
    }
  }

  const cleanedHeaders = sanitizeCustomHttpHeaders(extraHeaders);
  return {
    mode,
    hubWsUrl,
    listenHost,
    listenPort,
    advertiseUrl,
    nodeId,
    name,
    sshHost,
    dataDir,
    logFile,
    authToken,
    ...(Object.keys(cleanedHeaders).length > 0 ? { extraHeaders: cleanedHeaders } : {}),
    tags,
    enableMockAgent,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runServeMode(
  cli: NodeCliOptions,
  persisted: Awaited<ReturnType<typeof readNodeConfig>>,
  logger: Logger,
): Promise<void> {
  const resolvedName = cli.name ?? persisted?.name ?? os.hostname();
  const resolvedNodeId =
    cli.nodeId ??
    persisted?.nodeId ??
    resolveOrCreateMachineIdentitySync({ dataDir: cli.dataDir, hostname: resolvedName }).nodeId;
  const resolvedSshHost = cli.sshHost !== undefined ? cli.sshHost : (persisted?.sshHost ?? null);
  const resolvedTags = cli.tags ?? persisted?.tags ?? [process.platform, "remote"];
  const resolvedHost = cli.listenHost ?? persisted?.listenHost ?? "0.0.0.0";
  const resolvedPort = cli.listenPort ?? persisted?.listenPort ?? DEFAULT_NODE_LISTEN_PORT;
  const resolvedAdvertiseUrl = cli.advertiseUrl ?? persisted?.advertiseUrl ?? undefined;

  let shuttingDown = false;
  let controlIpc: LocalControlServerHandle | null = null;
  const server = new VaelNodeServer({
    nodeId: resolvedNodeId,
    name: resolvedName,
    dataDir: cli.dataDir,
    sshHost: resolvedSshHost,
    tags: resolvedTags,
    host: resolvedHost,
    port: resolvedPort,
    advertiseUrl: resolvedAdvertiseUrl,
    initialPairing: persisted?.pairing ?? null,
    controlToken: persisted?.controlToken,
    enableMockAgent: cli.enableMockAgent,
    keepProcessAlive: true,
    logger,
    onPaired: async (pairing) => {
      await writeNodeConfig(cli.dataDir, {
        mode: "serve",
        listenHost: resolvedHost,
        listenPort: resolvedPort,
        advertiseUrl: resolvedAdvertiseUrl ?? null,
        controlToken: server.controlToken,
        pairing,
        nodeId: resolvedNodeId,
        name: resolvedName,
        tags: resolvedTags,
        sshHost: resolvedSshHost,
        updatedAt: Date.now(),
      });
    },
    onUnpaired: async () => {
      await writeNodeConfig(cli.dataDir, {
        mode: "serve",
        listenHost: resolvedHost,
        listenPort: resolvedPort,
        advertiseUrl: resolvedAdvertiseUrl ?? null,
        controlToken: server.controlToken,
        pairing: null,
        nodeId: resolvedNodeId,
        name: resolvedName,
        tags: resolvedTags,
        sshHost: resolvedSshHost,
        updatedAt: Date.now(),
      });
    },
    onDrainComplete: ({ restartOnExit }) => {
      // Exit code 75 (EX_TEMPFAIL) signals OS supervisors configured with Restart=on-failure
      // (systemd) or KeepAlive.SuccessfulExit=false (launchd) to immediately start the updated node.
      const exitCode = restartOnExit ? 75 : 0;
      logger.info(
        { nodeId: resolvedNodeId, restartOnExit, exitCode },
        `${BRAND.nodeBin} drain complete; exiting`,
      );
      void Promise.all([
        controlIpc?.close().catch(() => {}),
        removeNodePidFile(cli.dataDir, process.pid),
      ]).finally(() => process.exit(exitCode));
    },
  });

  // Persist controlToken if newly generated so local CLI (`vael node pair`) can talk to us
  if (!persisted?.controlToken || persisted.mode !== "serve") {
    await writeNodeConfig(cli.dataDir, {
      mode: "serve",
      listenHost: resolvedHost,
      listenPort: resolvedPort,
      advertiseUrl: resolvedAdvertiseUrl ?? null,
      controlToken: server.controlToken,
      pairing: persisted?.pairing ?? null,
      nodeId: resolvedNodeId,
      name: resolvedName,
      tags: resolvedTags,
      sshHost: resolvedSshHost,
      updatedAt: Date.now(),
    });
  }

  const bound = await server.start();

  await writeNodePidFile(cli.dataDir, {
    pid: process.pid,
    mode: "serve",
    nodeId: resolvedNodeId,
    name: resolvedName,
    hubWsUrl: bound.wsUrl,
    listenHost: bound.host,
    listenPort: bound.port,
    advertiseUrl: bound.advertiseUrl,
    dataDir: path.resolve(cli.dataDir),
    startedAt: Date.now(),
  });

  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(
      { signal, nodeId: resolvedNodeId, activeRuns: server.getActiveRunCount() },
      `Shutting down ${BRAND.nodeBin} server`,
    );
    const forceExitTimer = setTimeout(() => {
      void removeNodePidFile(cli.dataDir, process.pid).finally(() => process.exit(0));
    }, 5_000);
    forceExitTimer.unref();
    await server.stop().catch(() => {});
    await controlIpc?.close().catch(() => {});
    await removeNodePidFile(cli.dataDir, process.pid);
    clearTimeout(forceExitTimer);
    process.exit(0);
  };

  try {
    controlIpc = await startLocalControlServer({
      kind: "node",
      dataDir: cli.dataDir,
      handlers: {
        status: () => ({
          kind: "node",
          pid: process.pid,
          dataDir: path.resolve(cli.dataDir),
          nodeId: resolvedNodeId,
          appVersion: server.descriptor.appVersion ?? null,
          activeRuns: server.getActiveRunCount(),
          draining: server.isDraining(),
          mode: "serve",
        }),
        drain: (opts) =>
          server.requestDrain(opts?.exitWhenIdle ?? true, opts?.restartOnExit ?? false),
        undrain: () => server.cancelDrain(),
        shutdown: () => void shutdown("IPC_SHUTDOWN"),
      },
    });
  } catch (err) {
    logger.warn({ err }, "Failed to start local control IPC socket (continuing without IPC)");
  }

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  if (process.platform !== "win32") {
    process.on("SIGUSR1", () => {
      const res = server.requestDrain(true);
      logger.info(
        { nodeId: resolvedNodeId, activeRuns: res.activeRuns, exiting: res.exiting },
        `${BRAND.nodeBin} entered drain mode via SIGUSR1`,
      );
    });
  }

  logger.info(
    {
      nodeId: resolvedNodeId,
      name: resolvedName,
      listenUrl: bound.url,
      advertiseUrl: bound.advertiseUrl,
      paired: Boolean(server.getPairingState()),
      dataDir: cli.dataDir,
    },
    `${BRAND.nodeBin} listening for hub connection`,
  );
}

async function main(): Promise<void> {
  const rawArgv = process.argv.slice(2);
  const initialDataDir =
    extractDataDirFromArgv(rawArgv) ??
    readBrandEnv("NODE_DATA_DIR") ??
    readBrandEnv("DATA_DIR") ??
    path.join(os.homedir(), BRAND.nodeDataDirName);
  loadDataDirEnvFileSync(initialDataDir);

  const cli = parseArgs(rawArgv);
  const persisted = await readNodeConfig(cli.dataDir);
  const logger = createVaelLogger({
    name: BRAND.nodeBin,
    level: readBrandEnv("LOG_LEVEL") ?? "info",
    logFile: cli.logFile,
  });
  installProcessErrorLogging(logger, BRAND.nodeBin);
  setGitCommandLogger(logger.child({ component: "git" }));

  const effectiveMode: NodeRuntimeMode = cli.mode ?? persisted?.mode ?? "join";
  if (effectiveMode === "serve") {
    await runServeMode(cli, persisted, logger);
    return;
  }

  const defaultHost = readBrandEnv("HOST") ?? "127.0.0.1";
  const defaultPort = readBrandEnv("PORT") ?? String(BRAND.defaultHubPort);

  const resolvedHubWsUrl =
    cli.hubWsUrl ?? persisted?.hubWsUrl ?? `ws://${defaultHost}:${defaultPort}/ws/node`;
  const resolvedName = cli.name ?? persisted?.name ?? os.hostname();
  const resolvedNodeId =
    cli.nodeId ??
    persisted?.nodeId ??
    resolveOrCreateMachineIdentitySync({ dataDir: cli.dataDir, hostname: resolvedName }).nodeId;
  const resolvedSshHost = cli.sshHost !== undefined ? cli.sshHost : (persisted?.sshHost ?? null);
  const resolvedTags = cli.tags ?? persisted?.tags ?? ["local"];
  const resolvedAuthToken = cli.authToken ?? persisted?.authToken;
  const resolvedExtraHeaders = sanitizeCustomHttpHeaders({
    ...(persisted?.extraHeaders ?? {}),
    ...(cli.extraHeaders ?? {}),
  });

  await writeNodePidFile(cli.dataDir, {
    pid: process.pid,
    mode: "join",
    nodeId: resolvedNodeId,
    name: resolvedName,
    hubWsUrl: resolvedHubWsUrl,
    dataDir: path.resolve(cli.dataDir),
    startedAt: Date.now(),
  });

  let shuttingDown = false;
  let controlIpc: LocalControlServerHandle | null = null;
  const client = new VaelNodeWsClient({
    nodeId: resolvedNodeId,
    name: resolvedName,
    dataDir: cli.dataDir,
    sshHost: resolvedSshHost,
    hubWsUrl: resolvedHubWsUrl,
    authToken: resolvedAuthToken,
    ...(Object.keys(resolvedExtraHeaders).length > 0 ? { extraHeaders: resolvedExtraHeaders } : {}),
    tags: resolvedTags,
    enableMockAgent: cli.enableMockAgent,
    autoReconnect: true,
    keepProcessAlive: true,
    logger,
    onDrainComplete: ({ restartOnExit }) => {
      // Exit code 75 (EX_TEMPFAIL) signals OS supervisors configured with Restart=on-failure
      // (systemd) or KeepAlive.SuccessfulExit=false (launchd) to immediately start the updated node.
      const exitCode = restartOnExit ? 75 : 0;
      logger.info(
        { nodeId: resolvedNodeId, restartOnExit, exitCode },
        `${BRAND.nodeBin} drain complete; exiting`,
      );
      void Promise.all([
        controlIpc?.close().catch(() => {}),
        removeNodePidFile(cli.dataDir, process.pid),
      ]).finally(() => process.exit(exitCode));
    },
  });

  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(
      { signal, nodeId: resolvedNodeId, activeRuns: client.getActiveRunCount() },
      `Shutting down ${BRAND.nodeBin}`,
    );
    const forceExitTimer = setTimeout(() => {
      void removeNodePidFile(cli.dataDir, process.pid).finally(() => process.exit(0));
    }, 5_000);
    forceExitTimer.unref();
    await client.disconnect().catch(() => {});
    await controlIpc?.close().catch(() => {});
    await removeNodePidFile(cli.dataDir, process.pid);
    clearTimeout(forceExitTimer);
    process.exit(0);
  };

  try {
    controlIpc = await startLocalControlServer({
      kind: "node",
      dataDir: cli.dataDir,
      handlers: {
        status: () => ({
          kind: "node",
          pid: process.pid,
          dataDir: path.resolve(cli.dataDir),
          nodeId: resolvedNodeId,
          appVersion: client.descriptor.appVersion ?? null,
          activeRuns: client.getActiveRunCount(),
          draining: client.isDraining(),
          mode: "join",
        }),
        drain: (opts) =>
          client.requestDrain(opts?.exitWhenIdle ?? true, opts?.restartOnExit ?? false),
        undrain: () => client.cancelDrain(),
        shutdown: () => void shutdown("IPC_SHUTDOWN"),
      },
    });
  } catch (err) {
    logger.warn({ err }, "Failed to start local control IPC socket (continuing without IPC)");
  }

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  if (process.platform !== "win32") {
    process.on("SIGUSR1", () => {
      const res = client.requestDrain(true);
      logger.info(
        { nodeId: resolvedNodeId, activeRuns: res.activeRuns, exiting: res.exiting },
        `${BRAND.nodeBin} entered drain mode via SIGUSR1`,
      );
    });
  }

  logger.info(
    {
      nodeId: resolvedNodeId,
      name: resolvedName,
      hubWsUrl: resolvedHubWsUrl,
      dataDir: cli.dataDir,
      configSource: persisted ? "node.json" : "cli/env",
    },
    `${BRAND.nodeBin} starting`,
  );

  // Initial connect retry loop (handles concurrent systemd boot with vaeld)
  let attempt = 0;
  while (!shuttingDown) {
    attempt += 1;
    try {
      await client.connect();
      logger.info(
        { nodeId: resolvedNodeId, hubWsUrl: resolvedHubWsUrl },
        `${BRAND.nodeBin} connected to hub`,
      );
      return;
    } catch (err) {
      const isAuthErr = err instanceof VaelError && err.code === "UNAUTHORIZED";
      const delayMs = isAuthErr ? 10_000 : Math.min(5_000, 500 * attempt);
      logger.warn(
        {
          attempt,
          delayMs,
          error: err instanceof Error ? err.message : String(err),
          ...(isAuthErr
            ? {
                hint: `Run '${BRAND.cli} node join <hubUrl> --code <code>' to update saved credentials.`,
              }
            : {}),
        },
        isAuthErr
          ? "Hub rejected bearer token (HTTP 401); retrying"
          : `Failed to connect to ${BRAND.daemonBin} hub; retrying`,
      );
      await sleep(delayMs);
    }
  }
}

void main();
