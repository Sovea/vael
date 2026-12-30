#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import {
  createVaelLogger,
  extractDataDirFromArgv,
  installProcessErrorLogging,
  type LocalControlServerHandle,
  loadDataDirEnvFileSync,
  setGitCommandLogger,
  startLocalControlServer,
} from "@vael/node";
import { BRAND, readBrandEnv } from "@vael/shared";
import { VaelControlPlane } from "./control-plane.js";
import {
  readDaemonConfig,
  removeDaemonPidFile,
  resolveDaemonAuthToken,
  writeDaemonPidFile,
} from "./runtime-security.js";
import { VaelServer } from "./server.js";
import { resolveDaemonTlsPaths } from "./tls.js";

function parseArgs(argv: string[]): {
  host?: string;
  port?: number;
  dataDir: string;
  logFile?: string;
  authToken?: string;
  allowInsecureNoAuth?: boolean;
  noLocalNode?: boolean;
  reattachGraceMs?: number;
  tlsCertPath?: string;
  tlsKeyPath?: string;
  tlsCaPath?: string;
} {
  let host = readBrandEnv("HOST");
  const portEnv = readBrandEnv("PORT");
  let port = portEnv ? Number(portEnv) : undefined;
  let dataDir = readBrandEnv("DATA_DIR") ?? path.join(os.homedir(), BRAND.dataDirName);
  let logFile = readBrandEnv("LOG_FILE");
  let authToken = readBrandEnv("AUTH_TOKEN");
  let allowInsecureNoAuth: boolean | undefined;
  let noLocalNode = readBrandEnv("NO_LOCAL_NODE") === "1" ? true : undefined;
  const graceEnv = readBrandEnv("REATTACH_GRACE_MS");
  let reattachGraceMs = graceEnv ? Number(graceEnv) : undefined;
  let tlsCertPath = readBrandEnv("TLS_CERT");
  let tlsKeyPath = readBrandEnv("TLS_KEY");
  let tlsCaPath = readBrandEnv("TLS_CA");

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--host" && next) {
      host = next;
      i += 1;
    } else if (arg === "--port" && next) {
      port = Number(next);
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
    } else if (arg === "--allow-insecure-no-auth") {
      allowInsecureNoAuth = true;
    } else if (arg === "--no-local-node") {
      noLocalNode = true;
    } else if (arg === "--reattach-grace-ms" && next) {
      reattachGraceMs = Number(next);
      i += 1;
    } else if (arg === "--tls-cert" && next) {
      tlsCertPath = next;
      i += 1;
    } else if (arg === "--tls-key" && next) {
      tlsKeyPath = next;
      i += 1;
    } else if (arg === "--tls-ca" && next) {
      tlsCaPath = next;
      i += 1;
    }
  }

  return {
    host,
    port,
    dataDir,
    logFile,
    authToken,
    allowInsecureNoAuth,
    noLocalNode,
    reattachGraceMs,
    tlsCertPath,
    tlsKeyPath,
    tlsCaPath,
  };
}

async function main() {
  const rawArgv = process.argv.slice(2);
  const initialDataDir =
    extractDataDirFromArgv(rawArgv) ??
    readBrandEnv("DATA_DIR") ??
    path.join(os.homedir(), BRAND.dataDirName);
  loadDataDirEnvFileSync(initialDataDir);

  const cli = parseArgs(rawArgv);
  const persisted = await readDaemonConfig(cli.dataDir);

  const host = cli.host ?? persisted?.host ?? "127.0.0.1";
  const port = cli.port ?? persisted?.port ?? BRAND.defaultHubPort;
  const allowInsecureNoAuth = cli.allowInsecureNoAuth ?? persisted?.allowInsecureNoAuth ?? false;
  const noLocalNode = cli.noLocalNode ?? persisted?.noLocalNode ?? false;
  const reattachGraceMs = cli.reattachGraceMs ?? persisted?.reattachGraceMs;
  const requireAuth = persisted?.requireAuth ?? false;
  const tls = resolveDaemonTlsPaths({
    certPath: cli.tlsCertPath ?? persisted?.tlsCertPath,
    keyPath: cli.tlsKeyPath ?? persisted?.tlsKeyPath,
    caPath: cli.tlsCaPath ?? persisted?.tlsCaPath,
  });

  const logger = createVaelLogger({
    name: BRAND.daemonBin,
    level: readBrandEnv("LOG_LEVEL") ?? "info",
    logFile: cli.logFile,
  });
  installProcessErrorLogging(logger, BRAND.daemonBin);
  setGitCommandLogger(logger.child({ component: "git" }));

  const auth = await resolveDaemonAuthToken({
    host,
    dataDir: cli.dataDir,
    explicitToken: cli.authToken,
    allowInsecureNoAuth,
    requireAuth,
  });

  const controlPlane = new VaelControlPlane({
    dataDir: cli.dataDir,
    disableLocalNode: noLocalNode,
    reattachGraceMs:
      reattachGraceMs && Number.isFinite(reattachGraceMs) ? reattachGraceMs : undefined,
    logger,
  });
  const server = new VaelServer(controlPlane, {
    host,
    port,
    authToken: auth.token,
    tls,
  });

  const bound = await server.start();
  await writeDaemonPidFile(cli.dataDir, {
    pid: process.pid,
    host: bound.host,
    port: bound.port,
    url: bound.url,
    startedAt: Date.now(),
  });

  logger.info(
    {
      url: bound.url,
      wsUrl: bound.wsUrl,
      dataDir: cli.dataDir,
      mode: noLocalNode ? "hub-only" : "embedded",
      authSource: auth.source,
      tlsEnabled: Boolean(tls),
      configSource: persisted ? "daemon.json" : "cli/env",
    },
    `${BRAND.daemonBin} started`,
  );
  if (auth.source === "generated" || auth.source === "persisted") {
    console.log(
      `[${BRAND.daemonBin} security] Non-loopback host (${host}) protected with bearer token (${auth.source}): ${auth.token}`,
    );
    if (auth.tokenFilePath) {
      console.log(`[${BRAND.daemonBin} security] Token file: ${auth.tokenFilePath}`);
    }
  }

  let shuttingDown = false;
  let controlIpc: LocalControlServerHandle | null = null;
  const shutdown = async (signal: string, exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal, exitCode }, `Shutting down ${BRAND.daemonBin}`);
    const forceExitTimer = setTimeout(() => {
      void removeDaemonPidFile(cli.dataDir, process.pid).finally(() => process.exit(exitCode));
    }, 5_000);
    forceExitTimer.unref();
    await server.stop().catch(() => {});
    await controlIpc?.close().catch(() => {});
    await removeDaemonPidFile(cli.dataDir, process.pid);
    clearTimeout(forceExitTimer);
    process.exit(exitCode);
  };

  controlPlane.setHubDrainRestartHandler(({ reason }) => {
    // Exit code 75 (EX_TEMPFAIL) signals OS supervisors configured with Restart=on-failure
    // (systemd) or KeepAlive.SuccessfulExit=false (launchd) to immediately restart vaeld.
    logger.info(
      { reason, exitCode: 75 },
      `${BRAND.daemonBin} post-turn drain complete; restarting`,
    );
    void shutdown("DRAIN_RESTART", 75);
  });

  try {
    controlIpc = await startLocalControlServer({
      kind: "daemon",
      dataDir: cli.dataDir,
      handlers: {
        status: () => {
          const runtime = controlPlane.getRuntimeHealth();
          return {
            kind: "daemon",
            pid: process.pid,
            dataDir: path.resolve(cli.dataDir),
            host: bound.host,
            port: bound.port,
            appVersion: server.appVersion,
            activeRuns: runtime.activeRuns,
            draining: runtime.draining,
            mode: runtime.mode,
          };
        },
        drain: (opts) => {
          const drain = controlPlane.scheduleHubDrainRestart({
            reason: "restart",
            waitForIdle: true,
            triggerExit: opts?.exitWhenIdle ?? false,
          });
          return {
            draining: drain.draining,
            activeRuns: drain.activeRuns,
            exiting: drain.draining && drain.activeRuns === 0 && Boolean(opts?.exitWhenIdle),
          };
        },
        undrain: () => {
          const drain = controlPlane.cancelHubDrainRestart();
          return {
            draining: drain.draining,
            activeRuns: drain.activeRuns,
            exiting: false,
          };
        },
        shutdown: () => void shutdown("IPC_SHUTDOWN"),
      },
    });
  } catch (err) {
    logger.warn({ err }, "Failed to start local control IPC socket (continuing without IPC)");
  }

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  if (process.platform !== "win32" && tls) {
    process.on("SIGHUP", () => {
      void server.reloadTlsCertificate().catch((err) => {
        logger.warn({ err }, "SIGHUP TLS certificate reload failed; keeping active certificate");
      });
    });
  }
}

void main();
