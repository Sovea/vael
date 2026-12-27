#!/usr/bin/env node
import crypto from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  daemonConfigFilePath,
  daemonLogFilePath,
  exportHubBundle,
  importHubBundle,
  loadAndValidateTlsMaterial,
  readDaemonConfig,
  readDaemonPidFile,
  readPersistedDaemonAuthToken,
  removeDaemonPidFile,
  resolveDaemonAuthToken,
  resolveDaemonTlsPaths,
  VaelControlPlane,
  VaelServer,
  writeDaemonConfig,
  writeDaemonPidFile,
  writePersistedDaemonAuthToken,
} from "@vael/daemon";
import {
  type IssuedNodePairingCode,
  installGlobalPackageVersion,
  isProcessAlive,
  nodeConfigFilePath,
  nodeLogFilePath,
  queryLatestPackageVersion,
  readNodeConfig,
  readNodePidFile,
  readRuntimePackageMetadata,
  removeNodeConfig,
  removeNodePidFile,
  resolveOrCreateMachineIdentitySync,
  VaelNodeServer,
  VaelNodeWsClient,
  writeNodeConfig,
  writeNodePidFile,
} from "@vael/node";
import type {
  AgentCatalogEntry,
  DecisionRecord,
  ExchangeHubPairingCodeResult,
  HubHandoffPushResult,
  HubHandoffReceiveCodeResponse,
  NodeRecord,
  NodeSelfUpdateResult,
  RepoWithLocations,
  RunRecord,
  TaskDetail,
  TaskRepoRecord,
} from "@vael/shared";
import {
  BRAND,
  buildNodeReattachCommand,
  DEFAULT_NODE_LISTEN_PORT,
  daemonLaunchdLabel,
  daemonServiceName,
  daemonWindowsTaskName,
  defaultHubUrl,
  isNewerVersion,
  isValidUpdateVersionTarget,
  nodeLaunchdLabel,
  nodeServiceName,
  nodeWindowsTaskName,
  parsePairingInput,
  readBrandEnv,
  resolveEffectiveRegistry,
} from "@vael/shared";
import { Command } from "commander";
import { normalizeCliArgv, resolveUpdateTargetVersion } from "./argv.js";
import { VaelHttpClient } from "./client.js";
import { requestJsonWithLoopbackHttps } from "./runtime/loopback-https.js";
import {
  assertPostRestartHealth,
  classifyLiveListenerBackend,
  cleanupManagedService,
  evaluateDaemonReadiness,
  evaluateNodeServerReadiness,
  fetchDaemonHealth,
  fetchNodeServerHealth,
  getManagedStatus,
  type ManagedServiceSpec,
  restartManagedProcess,
  runPostUpgradeRestarts,
  startManagedProcess,
  stopManagedProcess,
  viewManagedLogs,
} from "./runtime-manager.js";
import { renderTerminalQr } from "./terminal-qr.js";

const require = createRequire(import.meta.url);
const DEFAULT_DAEMON_DATA_DIR = path.join(os.homedir(), BRAND.dataDirName);
const DEFAULT_NODE_DATA_DIR = path.join(os.homedir(), BRAND.nodeDataDirName);

function resolvePackageBinScript(pkgName: "@vael/daemon" | "@vael/node"): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const bundledName = pkgName === "@vael/daemon" ? "daemon.js" : "node.js";
  const bundledCandidate = path.join(here, bundledName);
  if (existsSync(bundledCandidate)) {
    return bundledCandidate;
  }
  let binPath: string;
  try {
    binPath = require.resolve(`${pkgName}/bin`);
  } catch {
    const mainEntry = require.resolve(pkgName);
    binPath = path.join(path.dirname(mainEntry), "bin.js");
  }
  if (!existsSync(binPath)) {
    throw new Error(
      `Missing built entry script for ${pkgName} at ${binPath}. Run 'pnpm build' first.`,
    );
  }
  return binPath;
}

function buildDaemonServiceSpec(dataDir: string): ManagedServiceSpec {
  const resolved = path.resolve(dataDir);
  return {
    kind: "daemon",
    description: `${BRAND.name} Control Plane Daemon`,
    systemdUnit: daemonServiceName(),
    launchdLabel: daemonLaunchdLabel(),
    windowsTaskName: daemonWindowsTaskName(),
    defaultDataDir: DEFAULT_DAEMON_DATA_DIR,
    dataDir: resolved,
    entryScript: resolvePackageBinScript("@vael/daemon"),
    logPath: daemonLogFilePath(resolved),
    readPid: async () => (await readDaemonPidFile(resolved))?.pid ?? null,
    clearPid: () => removeDaemonPidFile(resolved),
  };
}

function buildNodeServiceSpec(dataDir: string): ManagedServiceSpec {
  const resolved = path.resolve(dataDir);
  return {
    kind: "node",
    description: `${BRAND.name} Remote Execution Node`,
    systemdUnit: nodeServiceName(),
    launchdLabel: nodeLaunchdLabel(),
    windowsTaskName: nodeWindowsTaskName(),
    defaultDataDir: DEFAULT_NODE_DATA_DIR,
    dataDir: resolved,
    entryScript: resolvePackageBinScript("@vael/node"),
    logPath: nodeLogFilePath(resolved),
    readPid: async () => (await readNodePidFile(resolved))?.pid ?? null,
    clearPid: () => removeNodePidFile(resolved),
  };
}

function normalizeHubWsUrl(hubUrl: string): string {
  const wsBase = hubUrl
    .replace(/^http:\/\//i, "ws://")
    .replace(/^https:\/\//i, "wss://")
    .replace(/\/+$/, "");
  return wsBase.endsWith("/ws/node") ? wsBase : `${wsBase}/ws/node`;
}

function wsUrlToHttpBase(wsUrl: string): string {
  return wsUrl
    .replace(/^ws:\/\//i, "http://")
    .replace(/^wss:\/\//i, "https://")
    .replace(/\/ws\/node\/?$/i, "")
    .replace(/\/+$/, "");
}

function nodeServerLocalBase(port: number): string {
  return `http://127.0.0.1:${port}`;
}

async function isNodeServerHealthy(
  port: number,
  expected?: {
    expectedNodeId?: string;
    expectedVersion?: string;
    previousPid?: number | null;
  },
): Promise<boolean> {
  const health = await fetchNodeServerHealth(port);
  return evaluateNodeServerReadiness(health, { port, ...expected }).status === "ready";
}

async function requestNodeServerPairCode(
  port: number,
  controlToken: string,
  options?: { ttlSeconds?: number; rebind?: boolean; advertiseUrl?: string; iface?: string },
): Promise<IssuedNodePairingCode> {
  const res = await fetch(`${nodeServerLocalBase(port)}/control/pair-code`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Bearer ${controlToken}`,
    },
    body: JSON.stringify(options ?? {}),
    signal: AbortSignal.timeout(5_000),
  });
  const payload = (await res.json().catch(() => ({}))) as IssuedNodePairingCode & {
    error?: { message?: string };
  };
  if (!res.ok) {
    throw new Error(payload.error?.message ?? `Failed to issue pairing code (HTTP ${res.status})`);
  }
  return payload;
}

function printPairingInstructions(
  issued: IssuedNodePairingCode,
  options: { ttlSeconds: number; showQr: boolean; showHubHint?: boolean },
): void {
  if (issued.alreadyPaired && !issued.rebind) {
    const hubLabel = issued.pairedHubLabel ? `"${issued.pairedHubLabel}"` : "another hub";
    console.log("");
    console.log(
      `Note: Already paired with ${hubLabel}. Re-run with --rebind if moving this machine to a different hub.`,
    );
  }

  if (options.showQr && process.stdout.isTTY) {
    try {
      const qr = renderTerminalQr(issued.pairingUri, { ansi: !process.env.NO_COLOR });
      console.log("");
      console.log(`Scan with ${BRAND.name} mobile PWA (or paste the string below):`);
      console.log(qr);
    } catch {
      // Ignore QR rendering failures on exotic terminals
    }
  }

  console.log("");
  console.log(`Machine URL:  ${issued.url}`);
  console.log(`Pairing code: ${issued.code}  (expires in ${Math.round(options.ttlSeconds / 60)}m)`);
  console.log(`Quick paste:  ${issued.pairingUri}`);

  const candidates = issued.candidates ?? [];
  if (candidates.length > 0) {
    console.log("");
    console.log("Candidate endpoints (ranked):");
    candidates.forEach((cand, idx) => {
      console.log(`  ${idx + 1}. ${cand.url.padEnd(28)} ${cand.label}`);
    });
  }
  const skipped = issued.skippedInterfaces ?? [];
  if (skipped.length > 0) {
    const preview = skipped.slice(0, 4).join(", ");
    const extra = skipped.length > 4 ? ` (+${skipped.length - 4} more)` : "";
    console.log(`Skipped virtual/proxy NICs: ${preview}${extra}`);
  }

  if (options.showHubHint) {
    console.log("");
    console.log(
      `Add this machine in ${BRAND.name} Hub -> Settings -> Machines -> Connect machine.`,
    );
  }
}

async function fetchNodeServerControlStatus(
  port: number,
  controlToken: string,
): Promise<{
  nodeId: string;
  name: string;
  advertiseUrl: string;
  paired: boolean;
  pairedHubId: string | null;
  pairedHubLabel: string | null;
  connected: boolean;
  draining: boolean;
  activeRuns: number;
} | null> {
  try {
    const res = await fetch(`${nodeServerLocalBase(port)}/control/status`, {
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${controlToken}`,
      },
      signal: AbortSignal.timeout(2_500),
    });
    if (!res.ok) return null;
    return (await res.json()) as {
      nodeId: string;
      name: string;
      advertiseUrl: string;
      paired: boolean;
      pairedHubId: string | null;
      pairedHubLabel: string | null;
      connected: boolean;
      draining: boolean;
      activeRuns: number;
    };
  } catch {
    return null;
  }
}

async function exchangeHubPairingCodeForToken(
  hubHttpBase: string,
  input: { pairingCode: string; nodeId?: string; name?: string },
): Promise<ExchangeHubPairingCodeResult> {
  const res = await fetch(`${hubHttpBase}/api/nodes/pair-exchange`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(10_000),
  });
  const payload = (await res.json().catch(() => ({}))) as ExchangeHubPairingCodeResult & {
    error?: { message?: string };
  };
  if (!res.ok) {
    throw new Error(payload.error?.message ?? `Hub rejected pairing code (HTTP ${res.status})`);
  }
  return payload;
}

function daemonProbeUrl(host: string, port: number, tlsEnabled = false): string {
  const probeHost = host === "0.0.0.0" || host === "::" || host === "[::]" ? "127.0.0.1" : host;
  const formattedHost =
    probeHost.includes(":") && !probeHost.startsWith("[") ? `[${probeHost}]` : probeHost;
  return `${tlsEnabled ? "https" : "http"}://${formattedHost}:${port}`;
}

function formatTlsSummary(meta: {
  sans: string[];
  subject: string | null;
  issuer: string | null;
  validTo: string | null;
  daysRemaining: number | null;
  expired: boolean;
}): string {
  const target = meta.sans.length > 0 ? meta.sans.join(", ") : (meta.subject ?? "configured");
  const expiresDate = meta.validTo ? meta.validTo.slice(0, 10) : "unknown";
  const expiryHint = meta.expired
    ? `expired ${expiresDate}`
    : meta.daysRemaining !== null
      ? `expires ${expiresDate} · ${meta.daysRemaining}d left`
      : `expires ${expiresDate}`;
  const issuerPart = meta.issuer ? ` · ${meta.issuer}` : "";
  return `${target} (${expiryHint}${issuerPart})`;
}

async function fetchDaemonAuthStatus(
  baseUrl: string,
): Promise<{ authRequired: boolean; authenticated: boolean } | null> {
  try {
    const res = await requestJsonWithLoopbackHttps(`${baseUrl}/api/auth/status`, {
      headers: { Accept: "application/json" },
      timeoutMs: 2_500,
    });
    if (!res.ok) return null;
    return res.json() as { authRequired: boolean; authenticated: boolean };
  } catch {
    return null;
  }
}

async function preflightHubAuth(hubHttpBase: string, token?: string): Promise<void> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  let res: Response;
  try {
    res = await fetch(`${hubHttpBase}/api/auth/status`, {
      headers,
      signal: AbortSignal.timeout(8_000),
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Cannot reach ${BRAND.name} hub at ${hubHttpBase} (${detail}). Confirm ${BRAND.daemonBin} is running and reachable from this machine.`,
    );
  }
  if (!res.ok) {
    // Older hub without /api/auth/status — fall back cleanly and let WS handshake validate
    return;
  }
  const status = (await res.json()) as { authRequired?: boolean; authenticated?: boolean };
  if (status.authRequired && !status.authenticated) {
    if (!token) {
      throw new Error(
        [
          `Hub ${hubHttpBase} requires a bearer token (HTTP 401).`,
          `Pass --token <token> (or set ${BRAND.envPrefix}AUTH_TOKEN).`,
          `On the hub machine, retrieve it with: ${BRAND.cli} daemon token  (or: cat ~/${BRAND.dataDirName}/auth.token)`,
        ].join("\n"),
      );
    }
    throw new Error(
      [
        `Authentication failed (HTTP 401): the provided bearer token does not match ${hubHttpBase}.`,
        `Verify the current token on the hub machine with: ${BRAND.cli} daemon token  (or: cat ~/${BRAND.dataDirName}/auth.token)`,
      ].join("\n"),
    );
  }
}

async function isNodeOnlineOnHub(
  hubHttpBase: string,
  nodeId: string,
  token?: string,
  options?: { expectedVersion?: string },
): Promise<boolean> {
  try {
    const client = new VaelHttpClient({ baseUrl: hubHttpBase, authToken: token });
    const { nodes } = await client.request<{ nodes: NodeRecord[] }>("GET", "/api/nodes");
    const matched = nodes.find((n) => n.id === nodeId && n.status === "online");
    if (!matched) return false;
    if (
      options?.expectedVersion &&
      matched.appVersion &&
      matched.appVersion.replace(/^v/i, "") !== options.expectedVersion.replace(/^v/i, "")
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function createProgram(): Command {
  const runtimeMeta = readRuntimePackageMetadata({ fromModuleUrl: import.meta.url });
  const program = new Command();
  program
    .name(BRAND.cli)
    .description(`${BRAND.description} CLI`)
    .version(runtimeMeta.currentVersion)
    .option("--url <url>", `${BRAND.daemonBin} HTTP URL`, readBrandEnv("URL") ?? defaultHubUrl())
    .option("--token <token>", "Auth bearer token", readBrandEnv("AUTH_TOKEN"))
    .option("--json", "Output raw JSON", false);

  const getClient = () => {
    const opts = program.opts<{ url: string; token?: string }>();
    return new VaelHttpClient({ baseUrl: opts.url, authToken: opts.token });
  };

  const printOutput = (data: unknown, humanFormatter: () => void) => {
    const opts = program.opts<{ json: boolean }>();
    if (opts.json) {
      console.log(JSON.stringify(data, null, 2));
    } else {
      humanFormatter();
    }
  };

  // --- daemon ---
  const daemonCmd = program
    .command("daemon")
    .description(`Manage the local ${BRAND.daemonBin} control plane`);
  daemonCmd
    .command("start")
    .description(
      `Start ${BRAND.daemonBin} persistently in the background (uses systemd --user / launchd when available, or detached daemon)`,
    )
    .option("--host <host>", "Bind host", readBrandEnv("HOST"))
    .option("--port <port>", "Bind port", readBrandEnv("PORT"))
    .option(
      "--data-dir <dir>",
      "Data directory",
      readBrandEnv("DATA_DIR") ?? DEFAULT_DAEMON_DATA_DIR,
    )
    .option("--token <token>", "Explicit bearer token (persisted to auth.token 0600)")
    .option("--no-local-node", "Run hub-only without an embedded local execution node")
    .option(
      "--reattach-grace-ms <ms>",
      "Grace window for remote node reattach after hub restart",
      readBrandEnv("REATTACH_GRACE_MS"),
    )
    .option(
      "--allow-insecure-no-auth",
      "Allow unauthenticated binding on non-loopback hosts",
      false,
    )
    .option(
      "--tls-cert <path>",
      "Path to TLS certificate or fullchain PEM file (enables native HTTPS/WSS)",
      readBrandEnv("TLS_CERT"),
    )
    .option("--tls-key <path>", "Path to TLS private key PEM file", readBrandEnv("TLS_KEY"))
    .option("--tls-ca <path>", "Optional CA chain PEM file", readBrandEnv("TLS_CA"))
    .option("--no-tls", "Disable persisted native TLS configuration and serve plain HTTP")
    .option(
      "--foreground",
      "Stay attached in the foreground instead of running in background",
      false,
    )
    .option("--no-autostart", "Do not enable auto-start on login/boot when managed by OS service")
    .action(
      async (
        opts: {
          host?: string;
          port?: string;
          dataDir: string;
          token?: string;
          localNode: boolean;
          reattachGraceMs?: string;
          allowInsecureNoAuth: boolean;
          tlsCert?: string;
          tlsKey?: string;
          tlsCa?: string;
          tls: boolean;
          foreground: boolean;
          autostart: boolean;
        },
        cmd: Command,
      ) => {
        const globalOpts = program.opts<{ token?: string }>();
        const prev = await readDaemonConfig(opts.dataDir);
        const host = opts.host ?? prev?.host ?? "127.0.0.1";
        const port = opts.port ? Number(opts.port) : (prev?.port ?? BRAND.defaultHubPort);
        const localNodeFromCli = cmd.getOptionValueSource("localNode") === "cli";
        const noLocalNode = localNodeFromCli
          ? !opts.localNode
          : (prev?.noLocalNode ?? readBrandEnv("NO_LOCAL_NODE") === "1");
        const allowInsecureFromCli = cmd.getOptionValueSource("allowInsecureNoAuth") === "cli";
        const allowInsecureNoAuth = allowInsecureFromCli
          ? opts.allowInsecureNoAuth
          : (prev?.allowInsecureNoAuth ?? false);
        const globalTokenFromCli = program.getOptionValueSource("token") === "cli";
        const explicitToken =
          opts.token?.trim() ||
          (globalTokenFromCli ? globalOpts.token?.trim() : undefined) ||
          undefined;
        const requireAuth =
          (Boolean(explicitToken) || Boolean(prev?.requireAuth)) && !allowInsecureNoAuth;
        const reattachGraceMs = opts.reattachGraceMs
          ? Number(opts.reattachGraceMs)
          : prev?.reattachGraceMs;

        const tlsDisabledByCli = cmd.getOptionValueSource("tls") === "cli" && opts.tls === false;
        const tlsCertFromInput = opts.tlsCert?.trim() || undefined;
        const tlsKeyFromInput = opts.tlsKey?.trim() || undefined;
        const tlsCaFromInput = opts.tlsCa?.trim() || undefined;
        const hasNewCertOrKey = Boolean(tlsCertFromInput || tlsKeyFromInput);
        const tlsPaths = tlsDisabledByCli
          ? undefined
          : resolveDaemonTlsPaths({
              certPath: tlsCertFromInput ?? prev?.tlsCertPath,
              keyPath: tlsKeyFromInput ?? prev?.tlsKeyPath,
              caPath: tlsCaFromInput ?? (hasNewCertOrKey ? undefined : prev?.tlsCaPath),
            });

        // Pre-flight validate certificate and key pair BEFORE modifying daemon.json or
        // stopping any currently running daemon process.
        const validatedTls = tlsPaths ? await loadAndValidateTlsMaterial(tlsPaths) : null;

        if (explicitToken && !allowInsecureNoAuth) {
          await writePersistedDaemonAuthToken(opts.dataDir, explicitToken);
        }

        const auth = await resolveDaemonAuthToken({
          host,
          dataDir: opts.dataDir,
          explicitToken,
          allowInsecureNoAuth,
          requireAuth,
        });

        const configPath = await writeDaemonConfig(opts.dataDir, {
          host,
          port,
          noLocalNode,
          allowInsecureNoAuth,
          requireAuth,
          reattachGraceMs:
            reattachGraceMs && Number.isFinite(reattachGraceMs) ? reattachGraceMs : undefined,
          tlsCertPath: tlsPaths?.certPath,
          tlsKeyPath: tlsPaths?.keyPath,
          tlsCaPath: tlsPaths?.caPath,
          updatedAt: Date.now(),
        });

        if (opts.foreground) {
          const spec = buildDaemonServiceSpec(opts.dataDir);
          await stopManagedProcess(spec);

          const cp = new VaelControlPlane({
            dataDir: opts.dataDir,
            disableLocalNode: noLocalNode,
            reattachGraceMs:
              reattachGraceMs && Number.isFinite(reattachGraceMs) ? reattachGraceMs : undefined,
          });
          const server = new VaelServer(cp, {
            host,
            port,
            authToken: auth.token,
            tls: tlsPaths,
          });
          const bound = await server.start();
          await writeDaemonPidFile(opts.dataDir, {
            pid: process.pid,
            host: bound.host,
            port: bound.port,
            url: bound.url,
            startedAt: Date.now(),
          });
          console.log(
            `${BRAND.daemonBin} listening on ${bound.url} (ws: ${bound.wsUrl}) [foreground]`,
          );
          if (validatedTls) {
            console.log(`TLS: active — ${formatTlsSummary(validatedTls.metadata)}`);
          }
          console.log(`dataDir: ${opts.dataDir}`);
          if (auth.token) {
            console.log(`Auth token (${auth.source}): ${auth.token}`);
            if (auth.tokenFilePath) {
              console.log(`Token file: ${auth.tokenFilePath}`);
            }
          }

          const shutdown = async () => {
            await removeDaemonPidFile(opts.dataDir, process.pid);
            await server.stop();
            process.exit(0);
          };
          process.on("SIGINT", () => void shutdown());
          process.on("SIGTERM", () => void shutdown());
          if (process.platform !== "win32" && tlsPaths) {
            process.on("SIGHUP", () => {
              void server.reloadTlsCertificate().catch((err) => {
                console.error(
                  `TLS reload failed (keeping active certificate): ${err instanceof Error ? err.message : String(err)}`,
                );
              });
            });
          }
          return;
        }

        const spec = buildDaemonServiceSpec(opts.dataDir);
        const probeBase = daemonProbeUrl(host, port, Boolean(tlsPaths));
        const started = await startManagedProcess(spec, {
          autostart: opts.autostart,
          waitReady: async () => Boolean((await fetchDaemonHealth(probeBase))?.ok),
        });

        const pidInfo = await readDaemonPidFile(opts.dataDir);
        const displayUrl = pidInfo?.url ?? `${tlsPaths ? "https" : "http"}://${host}:${port}`;
        printOutput(
          {
            started: true,
            ready: started.ready,
            backend: started.backend,
            pid: started.pid,
            autostart: started.autostart,
            url: displayUrl,
            tls: validatedTls ? validatedTls.metadata : { enabled: false },
            authRequired: Boolean(auth.token),
            authSource: auth.source,
            configPath,
            logPath: started.logPath,
            serviceFilePath: started.serviceFilePath,
            lingerWarning: started.lingerWarning,
          },
          () => {
            console.log(
              `${BRAND.daemonBin} started on ${displayUrl} (${started.backend}, pid=${started.pid ?? "?"}${started.autostart ? ", autostart=on" : ""})${started.ready ? " — healthy" : " — starting..."}`,
            );
            if (validatedTls) {
              console.log(`TLS: active — ${formatTlsSummary(validatedTls.metadata)}`);
            }
            if (auth.token) {
              console.log(
                `Auth protected (${auth.source}): run '${BRAND.cli} daemon token' or read ${auth.tokenFilePath ?? path.join(opts.dataDir, "auth.token")}`,
              );
            }
            console.log(`Logs: ${started.logPath}`);
            if (started.lingerWarning) {
              console.log(`Note: ${started.lingerWarning}`);
            }
          },
        );
      },
    );

  daemonCmd
    .command("status")
    .description(`Check local ${BRAND.daemonBin} daemon status, supervisor backend, and health`)
    .option(
      "--data-dir <dir>",
      "Data directory",
      readBrandEnv("DATA_DIR") ?? DEFAULT_DAEMON_DATA_DIR,
    )
    .action(async (opts: { dataDir: string }) => {
      const spec = buildDaemonServiceSpec(opts.dataDir);
      const [status, pidInfo, cfg] = await Promise.all([
        getManagedStatus(spec),
        readDaemonPidFile(opts.dataDir),
        readDaemonConfig(opts.dataDir),
      ]);
      const tlsConfigured =
        Boolean(pidInfo?.url.startsWith("https://")) ||
        Boolean(cfg?.tlsCertPath && cfg?.tlsKeyPath);
      const probeBase = pidInfo
        ? daemonProbeUrl(pidInfo.host, pidInfo.port, tlsConfigured)
        : cfg
          ? daemonProbeUrl(cfg.host, cfg.port, tlsConfigured)
          : defaultHubUrl();
      const [health, authStatus] = status.running
        ? await Promise.all([fetchDaemonHealth(probeBase), fetchDaemonAuthStatus(probeBase)])
        : [null, null];

      let tlsMeta: Awaited<ReturnType<typeof loadAndValidateTlsMaterial>>["metadata"] | null = null;
      let tlsError: string | null = null;
      if (cfg?.tlsCertPath && cfg?.tlsKeyPath) {
        try {
          const loaded = await loadAndValidateTlsMaterial({
            certPath: cfg.tlsCertPath,
            keyPath: cfg.tlsKeyPath,
            caPath: cfg.tlsCaPath,
          });
          tlsMeta = loaded.metadata;
        } catch (err) {
          tlsError = err instanceof Error ? err.message : String(err);
        }
      }

      const url =
        pidInfo?.url ??
        (cfg ? `${tlsConfigured ? "https" : "http"}://${cfg.host}:${cfg.port}` : null);
      printOutput(
        {
          running: status.running,
          backend: status.backend,
          pid: status.pid,
          autostart: status.autostart,
          url,
          health,
          tls: tlsMeta ?? {
            enabled: Boolean(health?.tls?.enabled ?? tlsConfigured),
            error: tlsError,
          },
          authRequired: authStatus?.authRequired ?? null,
          configPath: daemonConfigFilePath(opts.dataDir),
          logPath: status.logPath,
          serviceFilePath: status.serviceFilePath,
          lingerWarning: status.lingerWarning,
        },
        () => {
          if (status.running) {
            const authLabel =
              authStatus?.authRequired === true
                ? "token protected"
                : authStatus?.authRequired === false
                  ? "local open"
                  : "unknown";
            const healthLabel = health?.ok
              ? `healthy (${health.onlineNodes ?? 0} online node(s), ${health.activeRuns ?? 0} active run(s))`
              : "not responding to /health";
            console.log(
              `${BRAND.daemonBin} is running (${status.backend}, pid=${status.pid ?? "?"}${status.autostart ? ", autostart=on" : ""})`,
            );
            if (url) console.log(`URL:    ${url} (${authLabel})`);
            if (tlsMeta) {
              console.log(`TLS:    active — ${formatTlsSummary(tlsMeta)}`);
            } else if (tlsError) {
              console.log(`TLS:    configured (certificate error: ${tlsError})`);
            } else if (health?.tls?.enabled) {
              console.log("TLS:    active");
            }
            console.log(`Health: ${healthLabel}`);
            console.log(`Logs:   ${status.logPath}`);
            if (status.lingerWarning) {
              console.log(`Note:   ${status.lingerWarning}`);
            }
          } else {
            console.log(
              `${BRAND.daemonBin} is stopped${status.serviceInstalled ? ` (${status.backend} service installed)` : ""}. Run '${BRAND.cli} daemon start' to launch.`,
            );
          }
        },
      );
    });

  daemonCmd
    .command("stop")
    .description(
      `Stop the local ${BRAND.daemonBin} daemon cleanly (handles OS service or background process)`,
    )
    .option(
      "--data-dir <dir>",
      "Data directory",
      readBrandEnv("DATA_DIR") ?? DEFAULT_DAEMON_DATA_DIR,
    )
    .action(async (opts: { dataDir: string }) => {
      const spec = buildDaemonServiceSpec(opts.dataDir);
      const res = await stopManagedProcess(spec);
      printOutput(res, () => {
        console.log(
          res.stopped
            ? `Stopped ${BRAND.daemonBin} (${res.backend}).`
            : `${BRAND.daemonBin} is not running.`,
        );
      });
    });

  daemonCmd
    .command("restart")
    .description(`Restart the local ${BRAND.daemonBin} daemon using its saved configuration`)
    .option(
      "--data-dir <dir>",
      "Data directory",
      readBrandEnv("DATA_DIR") ?? DEFAULT_DAEMON_DATA_DIR,
    )
    .action(async (opts: { dataDir: string }) => {
      const spec = buildDaemonServiceSpec(opts.dataDir);
      const [cfg, prevStatus] = await Promise.all([
        readDaemonConfig(opts.dataDir),
        getManagedStatus(spec),
      ]);
      const probeBase = cfg
        ? daemonProbeUrl(cfg.host, cfg.port, Boolean(cfg.tlsCertPath && cfg.tlsKeyPath))
        : defaultHubUrl();
      const expectedVersion = runtimeMeta.currentVersion;
      const previousPid = prevStatus.pid;
      const res = await restartManagedProcess(spec, {
        waitReady: async () =>
          evaluateDaemonReadiness(await fetchDaemonHealth(probeBase), {
            expectedVersion,
            previousPid,
          }).status === "ready",
      });
      if (!res.ready) {
        const finalHealth = await fetchDaemonHealth(probeBase);
        assertPostRestartHealth({
          serviceLabel: BRAND.daemonBin,
          ready: res.ready,
          evaluation: evaluateDaemonReadiness(finalHealth, { expectedVersion, previousPid }),
          newPid: res.pid,
          isNewPidAlive: Boolean(res.pid && isProcessAlive(res.pid)),
          logPath: res.logPath,
          expectedVersion,
        });
      }
      printOutput({ restarted: true, ...res }, () => {
        console.log(
          `Restarted ${BRAND.daemonBin} (${res.backend}, pid=${res.pid ?? "?"})${res.ready ? " — healthy" : " — starting..."}`,
        );
      });
    });

  daemonCmd
    .command("logs")
    .description(`Show or follow local ${BRAND.daemonBin} daemon logs`)
    .option("-n, --lines <n>", "Number of trailing lines to print", "80")
    .option("-f, --follow", "Stream log output continuously", false)
    .option(
      "--data-dir <dir>",
      "Data directory",
      readBrandEnv("DATA_DIR") ?? DEFAULT_DAEMON_DATA_DIR,
    )
    .action(async (opts: { lines: string; follow: boolean; dataDir: string }) => {
      const spec = buildDaemonServiceSpec(opts.dataDir);
      await viewManagedLogs(spec, { lines: Number(opts.lines) || 80, follow: opts.follow });
    });

  daemonCmd
    .command("token")
    .description(
      `Print the bearer token used by this ${BRAND.daemonBin} hub for remote browser & node access`,
    )
    .option(
      "--data-dir <dir>",
      "Data directory",
      readBrandEnv("DATA_DIR") ?? DEFAULT_DAEMON_DATA_DIR,
    )
    .action(async (opts: { dataDir: string }) => {
      const envToken = readBrandEnv("AUTH_TOKEN")?.trim();
      const persisted = await readPersistedDaemonAuthToken(opts.dataDir);
      if (envToken) {
        printOutput({ token: envToken, source: "env", tokenFilePath: null }, () => {
          console.log(envToken);
        });
        return;
      }
      if (persisted) {
        printOutput(
          { token: persisted.token, source: "persisted", tokenFilePath: persisted.tokenFilePath },
          () => {
            console.log(persisted.token);
          },
        );
        return;
      }
      const info = await readDaemonPidFile(opts.dataDir);
      printOutput(
        {
          token: null,
          source: "none",
          tokenFilePath: path.join(opts.dataDir, "auth.token"),
          runningHost: info?.host ?? null,
        },
        () => {
          console.log(
            `No auth token file found at ${path.join(opts.dataDir, "auth.token")}.` +
              (info
                ? ` ${BRAND.daemonBin} is currently bound to ${info.host}:${info.port}.`
                : ` A token is generated automatically when ${BRAND.daemonBin} binds to a non-loopback host (e.g. --host 0.0.0.0).`),
          );
        },
      );
    });

  // --- health ---
  program
    .command("health")
    .description(`Check ${BRAND.daemonBin} health`)
    .action(async () => {
      const res = await getClient().request<{
        ok: boolean;
        protocolVersion: number;
        nodes: number;
      }>("GET", "/health");
      printOutput(res, () => {
        console.log(`ok=${res.ok} protocol=v${res.protocolVersion} nodes=${res.nodes}`);
      });
    });

  // --- new (Quick repo-less task delegate + auto-start Lead Agent) ---
  program
    .command("new <title>")
    .description("Delegate a new repo-less task and launch the Lead Agent")
    .option("--spec <md>", "Task specification markdown", "")
    .option("--agent <agentId>", "Lead ACP agent ID (defaults to configured hub lead agent)")
    .option("--model <model>", "Lead model name", "default")
    .option("--cwd-scope <scope>", "Initial cwd scope ('.' or 'repos/<slug>')", ".")
    .action(
      async (
        title: string,
        opts: { spec: string; agent?: string; model: string; cwdScope: string },
      ) => {
        const res = await getClient().request<{ task: TaskDetail }>("POST", "/api/tasks", {
          title,
          specMd: opts.spec,
          ...(opts.agent ? { defaultAgentId: opts.agent } : {}),
          defaultModel: opts.model,
          cwdScope: opts.cwdScope,
          autoStart: true,
        });
        printOutput(res, () => {
          console.log(
            `Delegated ${res.task.id} [${res.task.status}] lead=${res.task.defaultAgentId ?? "default"}/${opts.model} — ${res.task.title}`,
          );
        });
      },
    );

  // --- inbox (Attention-First view) ---
  program
    .command("inbox")
    .description("Show the Attention-First Decision Inbox")
    .action(async () => {
      const res = await getClient().request<{
        inbox: {
          needsDecision: TaskDetail[];
          failed: TaskDetail[];
          active: TaskDetail[];
        };
      }>("GET", "/api/inbox");
      printOutput(res, () => {
        const { inbox } = res;
        const printSection = (label: string, list: TaskDetail[]) => {
          console.log(`${label} (${list.length})`);
          for (const t of list) {
            const pendingDecs = t.decisions.filter((d) => d.status === "pending");
            const decSuffix =
              pendingDecs.length > 0
                ? `  -> pending decisions: ${pendingDecs.map((d) => `${d.id}("${d.title}")`).join(", ")}`
                : "";
            console.log(`  ${t.id}  ${t.title}${decSuffix}`);
          }
        };
        printSection("NEEDS DECISION", inbox.needsDecision);
        printSection("FAILED", inbox.failed);
        printSection("ACTIVE", inbox.active);
      });
    });

  // --- decide ---
  program
    .command("decide <decisionId>")
    .description("Answer a pending Decision Card and resume the suspended agent session")
    .option("--option <optionId>", "Selected option ID")
    .option("--answer <text>", "Freeform answer or guidance")
    .action(async (decisionId: string, opts: { option?: string; answer?: string }) => {
      const res = await getClient().request<{
        decision: DecisionRecord;
        resumedRun: RunRecord | null;
      }>("POST", `/api/decisions/${encodeURIComponent(decisionId)}/respond`, {
        selectedOption: opts.option,
        answerText: opts.answer,
      });
      printOutput(res, () => {
        console.log(
          `Answered ${res.decision.id} -> resumed run: ${res.resumedRun?.id ?? "none"} (${res.resumedRun?.status ?? "-"})`,
        );
      });
    });

  // --- agent ---
  const agentCmd = program.command("agent").description("Inspect available ACP Registry agents");
  agentCmd
    .command("list")
    .description("List builtin & ACP Registry coding agents")
    .option("--refresh", "Force refresh from official ACP Registry CDN", false)
    .action(async (opts: { refresh: boolean }) => {
      const qs = opts.refresh ? "?refresh=true" : "";
      const res = await getClient().request<{ agents: AgentCatalogEntry[] }>(
        "GET",
        `/api/agents${qs}`,
      );
      printOutput(res, () => {
        console.log(`Available agents (${res.agents.length}):`);
        for (const a of res.agents) {
          console.log(
            `  ${a.id.padEnd(22)} v${a.version.padEnd(10)} [${a.source}] (${a.distributionKinds.join(",")}) — ${a.name}`,
          );
        }
      });
    });

  // --- node ---
  const nodeCmd = program
    .command("node")
    .description("Serve, pair, connect, and manage execution nodes");

  nodeCmd
    .command("list")
    .description("List registered execution nodes on the hub")
    .action(async () => {
      const res = await getClient().request<{ nodes: NodeRecord[] }>("GET", "/api/nodes");
      printOutput(res, () => {
        for (const n of res.nodes) {
          const modeLabel =
            n.connectionMode === "hub_outbound"
              ? `direct (${n.endpointUrl ?? "unconfigured"})`
              : n.connectionMode === "node_outbound"
                ? "nat-join"
                : "local";
          console.log(
            `${n.id}  ${n.name}  [${n.status}]  ${n.os}/${n.arch}  mode=${modeLabel}  tags=${n.tags.join(",")}`,
          );
        }
      });
    });

  nodeCmd
    .command("serve")
    .description(
      `Run this machine as a pairable ${BRAND.name} execution node (add it directly from Hub UI via URL + pairing code)`,
    )
    .option("--host <host>", "Bind interface", "0.0.0.0")
    .option("--port <port>", "Listening port", String(DEFAULT_NODE_LISTEN_PORT))
    .option(
      "--advertise-url <url>",
      "Reachable URL shown in pairing output (e.g. https://box.ts.net:7421)",
    )
    .option("--iface <name>", "Prefer a specific network interface (e.g. en0, eth0, tailscale0)")
    .option("--no-qr", "Suppress terminal QR code output")
    .option("--id <nodeId>", "Stable node ID (default derived from hostname)")
    .option("--name <name>", "Human-readable node alias", os.hostname())
    .option("--tags <csv>", "Comma-separated capability tags", `${process.platform},remote`)
    .option("--ssh-host <host>", "Optional SSH host alias for remote IDE open")
    .option("--ttl <seconds>", "Initial pairing code lifetime in seconds", "600")
    .option("--rebind", "Allow replacing an existing hub pairing with the initial code", false)
    .option(
      "--foreground",
      "Stay attached in the foreground instead of running in background",
      false,
    )
    .option("--no-autostart", "Do not enable auto-start on login/boot when managed by OS service")
    .option(
      "--data-dir <dir>",
      "Local node data directory",
      readBrandEnv("NODE_DATA_DIR") ?? DEFAULT_NODE_DATA_DIR,
    )
    .action(
      async (opts: {
        host: string;
        port: string;
        advertiseUrl?: string;
        iface?: string;
        qr: boolean;
        id?: string;
        name: string;
        tags: string;
        sshHost?: string;
        ttl: string;
        rebind: boolean;
        foreground: boolean;
        autostart: boolean;
        dataDir: string;
      }) => {
        const port = Number(opts.port) || DEFAULT_NODE_LISTEN_PORT;
        const ttlSeconds = Number(opts.ttl) || 600;
        const existingCfg = await readNodeConfig(opts.dataDir);
        const nodeId =
          opts.id ??
          existingCfg?.nodeId ??
          resolveOrCreateMachineIdentitySync({
            dataDir: opts.dataDir,
            hostname: opts.name,
          }).nodeId;
        const controlToken =
          existingCfg?.controlToken ?? `vnc_${crypto.randomBytes(24).toString("hex")}`;
        const tags = opts.tags
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean);

        const configPath = await writeNodeConfig(opts.dataDir, {
          mode: "serve",
          listenHost: opts.host,
          listenPort: port,
          advertiseUrl: opts.advertiseUrl?.trim() || null,
          controlToken,
          pairing: existingCfg?.pairing ?? null,
          nodeId,
          name: opts.name,
          tags,
          sshHost: opts.sshHost ?? existingCfg?.sshHost ?? null,
          updatedAt: Date.now(),
        });

        const spec = buildNodeServiceSpec(opts.dataDir);

        if (opts.foreground) {
          await stopManagedProcess(spec);
          const server = new VaelNodeServer({
            nodeId,
            name: opts.name,
            dataDir: opts.dataDir,
            sshHost: opts.sshHost ?? existingCfg?.sshHost ?? null,
            tags,
            host: opts.host,
            port,
            advertiseUrl: opts.advertiseUrl?.trim() || undefined,
            preferredInterface: opts.iface?.trim() || undefined,
            initialPairing: existingCfg?.pairing ?? null,
            controlToken,
            keepProcessAlive: true,
            onPaired: async (pairing) => {
              await writeNodeConfig(opts.dataDir, {
                mode: "serve",
                listenHost: opts.host,
                listenPort: port,
                advertiseUrl: opts.advertiseUrl?.trim() || null,
                controlToken,
                pairing,
                nodeId,
                name: opts.name,
                tags,
                sshHost: opts.sshHost ?? existingCfg?.sshHost ?? null,
                updatedAt: Date.now(),
              });
            },
            onUnpaired: async () => {
              await writeNodeConfig(opts.dataDir, {
                mode: "serve",
                listenHost: opts.host,
                listenPort: port,
                advertiseUrl: opts.advertiseUrl?.trim() || null,
                controlToken,
                pairing: null,
                nodeId,
                name: opts.name,
                tags,
                sshHost: opts.sshHost ?? existingCfg?.sshHost ?? null,
                updatedAt: Date.now(),
              });
            },
          });

          const bound = await server.start();
          await writeNodePidFile(opts.dataDir, {
            pid: process.pid,
            mode: "serve",
            nodeId,
            name: opts.name,
            hubWsUrl: bound.wsUrl,
            listenHost: bound.host,
            listenPort: bound.port,
            advertiseUrl: bound.advertiseUrl,
            dataDir: path.resolve(opts.dataDir),
            startedAt: Date.now(),
          });

          const issued = await server.issuePairingCodeAsync({
            ttlMs: ttlSeconds * 1000,
            rebind: opts.rebind,
            advertiseUrl: opts.advertiseUrl?.trim() || undefined,
            preferredInterface: opts.iface?.trim() || undefined,
          });
          console.log(
            `${BRAND.nodeBin} listening on ${bound.url} (${nodeId}, ${opts.name}) (foreground)`,
          );
          printPairingInstructions(issued, {
            ttlSeconds,
            showQr: opts.qr,
            showHubHint: true,
          });
          console.log(`Config saved: ${configPath} (0600)`);

          const shutdown = async () => {
            await server.stop();
            await removeNodePidFile(opts.dataDir, process.pid);
            process.exit(0);
          };
          process.on("SIGINT", () => void shutdown());
          process.on("SIGTERM", () => void shutdown());
          return;
        }

        const started = await startManagedProcess(spec, {
          autostart: opts.autostart,
          waitReady: () =>
            isNodeServerHealthy(port, {
              expectedNodeId: nodeId,
              expectedVersion: runtimeMeta.currentVersion,
            }),
        });

        let issued: IssuedNodePairingCode | null = null;
        if (started.ready) {
          try {
            issued = await requestNodeServerPairCode(port, controlToken, {
              ttlSeconds,
              rebind: opts.rebind,
              advertiseUrl: opts.advertiseUrl?.trim() || undefined,
              iface: opts.iface?.trim() || undefined,
            });
          } catch {
            // Fall through; user can run `vael node pair`
          }
        }

        printOutput(
          {
            serving: true,
            backend: started.backend,
            autostart: started.autostart,
            ready: started.ready,
            pid: started.pid,
            nodeId,
            name: opts.name,
            listenHost: opts.host,
            listenPort: port,
            configPath,
            logPath: started.logPath,
            serviceFilePath: started.serviceFilePath,
            lingerWarning: started.lingerWarning,
            pairing: issued,
          },
          () => {
            console.log(
              `Started ${BRAND.nodeBin} server (${started.backend}, pid=${started.pid ?? "?"}${started.autostart ? ", autostart=on" : ""})${started.ready ? " — listening" : " — starting..."}`,
            );
            if (issued) {
              printPairingInstructions(issued, {
                ttlSeconds,
                showQr: opts.qr,
                showHubHint: true,
              });
            } else {
              console.log(
                `Run '${BRAND.cli} node pair' once ready to print a one-time pairing code.`,
              );
            }
            console.log(`Config: ${configPath} (0600)`);
            console.log(`Logs:   ${started.logPath}`);
            if (started.lingerWarning) {
              console.log(`Note:   ${started.lingerWarning}`);
            }
          },
        );
      },
    );

  nodeCmd
    .command("pair")
    .description(`Generate a fresh one-time pairing code for the local ${BRAND.nodeBin} server`)
    .option("--ttl <seconds>", "Code lifetime in seconds", "600")
    .option("--rebind", `Allow pairing with a different ${BRAND.name} hub`, false)
    .option("--advertise-url <url>", "Override the advertised machine URL")
    .option("--iface <name>", "Prefer a specific network interface (e.g. en0, eth0, tailscale0)")
    .option("--no-qr", "Suppress terminal QR code output")
    .option(
      "--data-dir <dir>",
      "Local node data directory",
      readBrandEnv("NODE_DATA_DIR") ?? DEFAULT_NODE_DATA_DIR,
    )
    .action(
      async (opts: {
        ttl: string;
        rebind: boolean;
        advertiseUrl?: string;
        iface?: string;
        qr: boolean;
        dataDir: string;
      }) => {
        const cfg = await readNodeConfig(opts.dataDir);
        if (cfg?.mode !== "serve" || !cfg.controlToken) {
          throw new Error(
            `No local ${BRAND.nodeBin} server config found at ${nodeConfigFilePath(opts.dataDir)}. Run '${BRAND.cli} node serve' first.`,
          );
        }
        const port = cfg.listenPort ?? DEFAULT_NODE_LISTEN_PORT;
        const ttlSeconds = Number(opts.ttl) || 600;
        const issued = await requestNodeServerPairCode(port, cfg.controlToken, {
          ttlSeconds,
          rebind: opts.rebind,
          advertiseUrl: opts.advertiseUrl?.trim() || undefined,
          iface: opts.iface?.trim() || undefined,
        });
        printOutput(issued, () => {
          printPairingInstructions(issued, {
            ttlSeconds,
            showQr: opts.qr,
          });
        });
      },
    );

  nodeCmd
    .command("connect <urlOrPairingUri>")
    .description(
      `Connect this ${BRAND.name} hub to a remote listening ${BRAND.nodeBin} using its URL and pairing code`,
    )
    .option(
      "--code <pairingCode>",
      `One-time pairing code printed by '${BRAND.cli} node serve' / 'pair'`,
    )
    .option("--name <name>", "Optional friendly alias for this machine")
    .option("--tags <csv>", "Optional comma-separated capability tags")
    .option("--ssh-host <host>", "Optional SSH host alias")
    .action(
      async (
        urlOrPairingUri: string,
        opts: { code?: string; name?: string; tags?: string; sshHost?: string },
      ) => {
        const parsed = parsePairingInput(urlOrPairingUri);
        const url = parsed.url ?? urlOrPairingUri;
        const alternateUrls = parsed.urls.slice(1);
        const pairingCode = opts.code?.trim() || parsed.code;
        if (!pairingCode) {
          throw new Error(
            `Pairing code is required. Pass --code <XXXX-XXXX-XXXX> or a full ${BRAND.pairScheme}:// URI.`,
          );
        }
        const tags = opts.tags
          ? opts.tags
              .split(",")
              .map((t) => t.trim())
              .filter(Boolean)
          : undefined;
        const res = await getClient().request<{ node: NodeRecord }>("POST", "/api/nodes/connect", {
          url,
          ...(alternateUrls.length > 0 ? { alternateUrls } : {}),
          pairingCode,
          ...(opts.name ? { name: opts.name } : {}),
          ...(tags ? { tags } : {}),
          ...(opts.sshHost !== undefined ? { sshHost: opts.sshHost } : {}),
        });
        printOutput(res, () => {
          console.log(
            `Connected machine ${res.node.name} (${res.node.id}) [${res.node.status}] at ${res.node.endpointUrl ?? url}`,
          );
        });
      },
    );

  nodeCmd
    .command("remove <nodeId>")
    .description(`Unpair and remove a remote machine from this ${BRAND.name} hub`)
    .action(async (nodeId: string) => {
      const res = await getClient().request<{ removed: boolean; id: string }>(
        "DELETE",
        `/api/nodes/${encodeURIComponent(nodeId)}`,
      );
      printOutput(res, () => {
        console.log(`Removed machine ${res.id}`);
      });
    });

  nodeCmd
    .command("join <hubUrl>")
    .description(
      `Pair this machine outbound to a ${BRAND.name} hub (for machines behind NAT) and run persistently`,
    )
    .option("--id <nodeId>", "Stable node ID (default derived from hostname)")
    .option("--name <name>", "Human-readable node alias", os.hostname())
    .option("--tags <csv>", "Comma-separated capability tags", `${process.platform},remote`)
    .option("--ssh-host <host>", "Optional SSH host alias for remote IDE open")
    .option(
      "--code <pairingCode>",
      "One-time Hub pairing code from Settings -> Machines -> Behind NAT",
    )
    .option("--token <token>", "Hub bearer token (legacy; prefer --code)")
    .option(
      "--foreground",
      "Stay attached in the foreground instead of running in background",
      false,
    )
    .option("--no-autostart", "Do not enable auto-start on login/boot when managed by OS service")
    .option(
      "--data-dir <dir>",
      "Local node data directory",
      readBrandEnv("NODE_DATA_DIR") ?? DEFAULT_NODE_DATA_DIR,
    )
    .action(
      async (
        hubUrl: string,
        opts: {
          id?: string;
          name: string;
          tags: string;
          sshHost?: string;
          code?: string;
          token?: string;
          foreground: boolean;
          autostart: boolean;
          dataDir: string;
        },
      ) => {
        const globalOpts = program.opts<{ token?: string }>();
        const hubWsUrl = normalizeHubWsUrl(hubUrl);
        const hubHttpBase = wsUrlToHttpBase(hubWsUrl);
        const existingCfg = await readNodeConfig(opts.dataDir);
        let nodeId =
          opts.id ??
          existingCfg?.nodeId ??
          resolveOrCreateMachineIdentitySync({
            dataDir: opts.dataDir,
            hostname: opts.name,
          }).nodeId;
        const tags = opts.tags
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean);

        let effectiveToken: string | undefined;
        let usedPairingCode = false;
        if (opts.code?.trim()) {
          const exchanged = await exchangeHubPairingCodeForToken(hubHttpBase, {
            pairingCode: opts.code.trim(),
            nodeId,
            name: opts.name,
          });
          nodeId = exchanged.nodeId;
          effectiveToken = exchanged.nodeToken;
          usedPairingCode = true;
        } else {
          effectiveToken = opts.token?.trim() || globalOpts.token?.trim() || undefined;
          await preflightHubAuth(hubHttpBase, effectiveToken);
        }

        const configPath = await writeNodeConfig(opts.dataDir, {
          mode: "join",
          hubWsUrl,
          nodeId,
          name: opts.name,
          tags,
          sshHost: opts.sshHost ?? null,
          authToken: effectiveToken,
          updatedAt: Date.now(),
        });

        const spec = buildNodeServiceSpec(opts.dataDir);

        if (opts.foreground) {
          await stopManagedProcess(spec);
          await writeNodePidFile(opts.dataDir, {
            pid: process.pid,
            mode: "join",
            nodeId,
            name: opts.name,
            hubWsUrl,
            dataDir: path.resolve(opts.dataDir),
            startedAt: Date.now(),
          });

          const client = new VaelNodeWsClient({
            nodeId,
            name: opts.name,
            dataDir: opts.dataDir,
            sshHost: opts.sshHost ?? null,
            tags,
            hubWsUrl,
            authToken: effectiveToken,
            autoReconnect: true,
            keepProcessAlive: true,
          });

          await client.connect();
          console.log(
            `Joined ${BRAND.daemonBin} hub at ${hubWsUrl} as ${nodeId} (${opts.name}) [tags: ${tags.join(",")}] (foreground)`,
          );
          console.log(`Config saved: ${configPath} (0600)`);

          const shutdown = async () => {
            await client.disconnect();
            await removeNodePidFile(opts.dataDir, process.pid);
            process.exit(0);
          };
          process.on("SIGINT", () => void shutdown());
          process.on("SIGTERM", () => void shutdown());
          return;
        }

        const started = await startManagedProcess(spec, {
          autostart: opts.autostart,
          waitReady: usedPairingCode
            ? undefined
            : () => isNodeOnlineOnHub(hubHttpBase, nodeId, effectiveToken),
        });
        printOutput(
          {
            joined: true,
            usedPairingCode,
            backend: started.backend,
            autostart: started.autostart,
            confirmedOnline: started.ready,
            pid: started.pid,
            nodeId,
            name: opts.name,
            hubWsUrl,
            configPath,
            logPath: started.logPath,
            serviceFilePath: started.serviceFilePath,
            lingerWarning: started.lingerWarning,
          },
          () => {
            console.log(
              `Joined ${hubWsUrl} as ${nodeId} (${opts.name}) (${started.backend}, pid=${started.pid ?? "?"}${started.autostart ? ", autostart=on" : ""})${started.ready ? " — online" : " — connecting..."}`,
            );
            console.log(`Config: ${configPath} (0600)`);
            console.log(`Logs:   ${started.logPath}`);
            if (started.lingerWarning) {
              console.log(`Note:   ${started.lingerWarning}`);
            }
            console.log(
              `Manage with: ${BRAND.cli} node status | ${BRAND.cli} node logs | ${BRAND.cli} node stop | ${BRAND.cli} node leave`,
            );
          },
        );
      },
    );

  nodeCmd
    .command("start")
    .description(`Start the local execution node from saved ~/${BRAND.nodeDataDirName}/node.json`)
    .option("--foreground", "Run in foreground instead of background", false)
    .option("--no-autostart", "Do not enable auto-start on login/boot when managed by OS service")
    .option(
      "--data-dir <dir>",
      "Local node data directory",
      readBrandEnv("NODE_DATA_DIR") ?? DEFAULT_NODE_DATA_DIR,
    )
    .action(async (opts: { foreground: boolean; autostart: boolean; dataDir: string }) => {
      const cfg = await readNodeConfig(opts.dataDir);
      if (!cfg) {
        throw new Error(
          `No saved node config found at ${nodeConfigFilePath(opts.dataDir)}. Run '${BRAND.cli} node serve' or '${BRAND.cli} node join <hubUrl>' first.`,
        );
      }
      const spec = buildNodeServiceSpec(opts.dataDir);

      if (cfg.mode === "serve") {
        const port = cfg.listenPort ?? DEFAULT_NODE_LISTEN_PORT;
        if (opts.foreground) {
          await stopManagedProcess(spec);
          const server = new VaelNodeServer({
            nodeId: cfg.nodeId,
            name: cfg.name,
            dataDir: opts.dataDir,
            sshHost: cfg.sshHost,
            tags: cfg.tags,
            host: cfg.listenHost ?? "0.0.0.0",
            port,
            advertiseUrl: cfg.advertiseUrl ?? undefined,
            initialPairing: cfg.pairing ?? null,
            controlToken: cfg.controlToken,
            keepProcessAlive: true,
          });
          const bound = await server.start();
          await writeNodePidFile(opts.dataDir, {
            pid: process.pid,
            mode: "serve",
            nodeId: cfg.nodeId,
            name: cfg.name,
            hubWsUrl: bound.wsUrl,
            listenHost: bound.host,
            listenPort: bound.port,
            advertiseUrl: bound.advertiseUrl,
            dataDir: path.resolve(opts.dataDir),
            startedAt: Date.now(),
          });
          console.log(
            `${BRAND.nodeBin} server listening in foreground on ${bound.url} (${cfg.nodeId})`,
          );
          const shutdown = async () => {
            await server.stop();
            await removeNodePidFile(opts.dataDir, process.pid);
            process.exit(0);
          };
          process.on("SIGINT", () => void shutdown());
          process.on("SIGTERM", () => void shutdown());
          return;
        }
        const started = await startManagedProcess(spec, {
          autostart: opts.autostart,
          waitReady: () =>
            isNodeServerHealthy(port, {
              expectedNodeId: cfg.nodeId,
              expectedVersion: runtimeMeta.currentVersion,
            }),
        });
        printOutput(
          {
            started: true,
            mode: "serve",
            backend: started.backend,
            autostart: started.autostart,
            pid: started.pid,
            nodeId: cfg.nodeId,
            listenPort: port,
            logPath: started.logPath,
            ready: started.ready,
          },
          () => {
            console.log(
              `Started ${BRAND.nodeBin} server (${started.backend}, pid=${started.pid ?? "?"}, node=${cfg.nodeId}, port=${port})${started.ready ? " — listening" : " — starting..."}`,
            );
            console.log(`Logs: ${started.logPath}`);
          },
        );
        return;
      }

      const hubWsUrl = cfg.hubWsUrl ?? "";
      const hubHttpBase = wsUrlToHttpBase(hubWsUrl);

      if (opts.foreground) {
        await stopManagedProcess(spec);
        await writeNodePidFile(opts.dataDir, {
          pid: process.pid,
          mode: "join",
          nodeId: cfg.nodeId,
          name: cfg.name,
          hubWsUrl,
          dataDir: path.resolve(opts.dataDir),
          startedAt: Date.now(),
        });
        const client = new VaelNodeWsClient({
          nodeId: cfg.nodeId,
          name: cfg.name,
          dataDir: opts.dataDir,
          sshHost: cfg.sshHost,
          tags: cfg.tags,
          hubWsUrl,
          authToken: cfg.authToken,
          autoReconnect: true,
          keepProcessAlive: true,
        });
        await client.connect();
        console.log(`${BRAND.nodeBin} running in foreground (${cfg.nodeId} -> ${hubWsUrl})`);
        const shutdown = async () => {
          await client.disconnect();
          await removeNodePidFile(opts.dataDir, process.pid);
          process.exit(0);
        };
        process.on("SIGINT", () => void shutdown());
        process.on("SIGTERM", () => void shutdown());
        return;
      }

      const started = await startManagedProcess(spec, {
        autostart: opts.autostart,
        waitReady: () => isNodeOnlineOnHub(hubHttpBase, cfg.nodeId, cfg.authToken),
      });
      printOutput(
        {
          started: true,
          mode: "join",
          backend: started.backend,
          autostart: started.autostart,
          pid: started.pid,
          nodeId: cfg.nodeId,
          hubWsUrl,
          logPath: started.logPath,
          confirmedOnline: started.ready,
          serviceFilePath: started.serviceFilePath,
          lingerWarning: started.lingerWarning,
        },
        () => {
          console.log(
            `Started ${BRAND.nodeBin} (${started.backend}, pid=${started.pid ?? "?"}, node=${cfg.nodeId}, hub=${hubWsUrl})${started.ready ? " — online" : " — connecting..."}`,
          );
          console.log(`Logs: ${started.logPath}`);
          if (started.lingerWarning) {
            console.log(`Note: ${started.lingerWarning}`);
          }
        },
      );
    });

  nodeCmd
    .command("status")
    .description(`Show local ${BRAND.nodeBin} status, supervisor backend, and saved pairing`)
    .option(
      "--data-dir <dir>",
      "Local node data directory",
      readBrandEnv("NODE_DATA_DIR") ?? DEFAULT_NODE_DATA_DIR,
    )
    .action(async (opts: { dataDir: string }) => {
      const spec = buildNodeServiceSpec(opts.dataDir);
      const [status, cfg, pidInfo] = await Promise.all([
        getManagedStatus(spec),
        readNodeConfig(opts.dataDir),
        readNodePidFile(opts.dataDir),
      ]);
      const configPath = nodeConfigFilePath(opts.dataDir);
      const mode = cfg?.mode ?? pidInfo?.mode ?? "join";
      const nodeId = cfg?.nodeId ?? pidInfo?.nodeId ?? null;

      if (mode === "serve") {
        const port = cfg?.listenPort ?? pidInfo?.listenPort ?? DEFAULT_NODE_LISTEN_PORT;
        const [liveHealth, liveStatus] = await Promise.all([
          fetchNodeServerHealth(port),
          cfg?.controlToken ? fetchNodeServerControlStatus(port, cfg.controlToken) : null,
        ]);
        const classification = classifyLiveListenerBackend({
          status,
          liveHealth,
          expectedNodeId: nodeId,
        });
        const effectiveRunning = classification.effectiveRunning;
        const effectivePid = status.pid ?? liveHealth?.pid ?? null;
        const appVersion = liveHealth?.appVersion ?? null;
        const versionMismatch = Boolean(
          appVersion &&
            appVersion.replace(/^v/i, "") !== runtimeMeta.currentVersion.replace(/^v/i, ""),
        );
        const orphanedListener = classification.orphanedListener;
        printOutput(
          {
            running: effectiveRunning,
            mode: "serve",
            backend: classification.backend,
            pid: effectivePid,
            appVersion,
            cliVersion: runtimeMeta.currentVersion,
            versionMismatch,
            orphanedListener,
            ...(classification.ownershipUnverified ? { ownershipUnverified: true } : {}),
            autostart: status.autostart,
            configured: Boolean(cfg),
            nodeId,
            name: cfg?.name ?? pidInfo?.name ?? null,
            listenHost: cfg?.listenHost ?? pidInfo?.listenHost ?? "0.0.0.0",
            listenPort: port,
            advertiseUrl:
              liveStatus?.advertiseUrl ?? cfg?.advertiseUrl ?? pidInfo?.advertiseUrl ?? null,
            paired: liveStatus?.paired ?? liveHealth?.paired ?? Boolean(cfg?.pairing),
            connected: liveStatus?.connected ?? liveHealth?.connected ?? false,
            configPath,
            logPath: status.logPath,
            serviceFilePath: status.serviceFilePath,
            lingerWarning: status.lingerWarning,
          },
          () => {
            if (effectiveRunning) {
              const backendLabel = orphanedListener
                ? "untracked/orphaned"
                : classification.ownershipUnverified
                  ? `${classification.backend}, ownership unverified`
                  : classification.backend;
              console.log(
                `${BRAND.nodeBin} server is running (${backendLabel}, pid=${effectivePid ?? "?"}${status.autostart ? ", autostart=on" : ""})`,
              );
              if (appVersion) {
                console.log(
                  `Version: v${appVersion}${versionMismatch ? ` (installed CLI is v${runtimeMeta.currentVersion} — run '${BRAND.cli} node restart')` : ""}`,
                );
              }
              console.log(
                `Listen:  ${liveStatus?.advertiseUrl ?? cfg?.advertiseUrl ?? `port ${port}`}`,
              );
              console.log(
                `Hub:     ${liveStatus?.connected || liveHealth?.connected ? "connected" : liveStatus?.paired || liveHealth?.paired || cfg?.pairing ? "paired (waiting for hub)" : `unpaired — run '${BRAND.cli} node pair'`}`,
              );
              console.log(`Logs:    ${status.logPath}`);
              if (status.lingerWarning) {
                console.log(`Note:    ${status.lingerWarning}`);
              }
            } else if (cfg) {
              console.log(
                `${BRAND.nodeBin} server is stopped (${cfg.nodeId}, port ${port}). Run '${BRAND.cli} node start' to resume.`,
              );
            } else {
              console.log(
                `${BRAND.nodeBin} is not configured. Run '${BRAND.cli} node serve' or '${BRAND.cli} node join <hubUrl>'.`,
              );
            }
          },
        );
        return;
      }

      const hubWsUrl = cfg?.hubWsUrl ?? pidInfo?.hubWsUrl ?? null;
      const hubOnline =
        status.running && hubWsUrl && nodeId
          ? await isNodeOnlineOnHub(wsUrlToHttpBase(hubWsUrl), nodeId, cfg?.authToken)
          : null;

      printOutput(
        {
          running: status.running,
          mode: "join",
          backend: status.backend,
          pid: status.pid,
          autostart: status.autostart,
          configured: Boolean(cfg),
          nodeId,
          name: cfg?.name ?? pidInfo?.name ?? null,
          hubWsUrl,
          hubOnline,
          hasAuthToken: Boolean(cfg?.authToken),
          configPath,
          logPath: status.logPath,
          serviceFilePath: status.serviceFilePath,
          lingerWarning: status.lingerWarning,
        },
        () => {
          if (status.running) {
            console.log(
              `${BRAND.nodeBin} is running (${status.backend}, pid=${status.pid ?? "?"}${status.autostart ? ", autostart=on" : ""})`,
            );
            if (nodeId && hubWsUrl) {
              console.log(
                `Node:   ${nodeId} -> ${hubWsUrl}${hubOnline === true ? " (online on hub)" : hubOnline === false ? " (connecting)" : ""}`,
              );
            }
            console.log(`Logs:   ${status.logPath}`);
            if (status.lingerWarning) {
              console.log(`Note:   ${status.lingerWarning}`);
            }
          } else if (cfg) {
            console.log(
              `${BRAND.nodeBin} is stopped (configured for ${cfg.nodeId} -> ${cfg.hubWsUrl}). Run '${BRAND.cli} node start' to reconnect.`,
            );
          } else {
            console.log(
              "vael-node is not configured. Run 'vael node serve' or 'vael node join <hubUrl>'.",
            );
          }
        },
      );
    });

  nodeCmd
    .command("stop")
    .description("Stop the local execution node cleanly (handles OS service or background process)")
    .option("--drain", "Drain active runs gracefully (SIGUSR1) before exiting", false)
    .option(
      "--data-dir <dir>",
      "Local node data directory",
      readBrandEnv("NODE_DATA_DIR") ?? DEFAULT_NODE_DATA_DIR,
    )
    .action(async (opts: { drain: boolean; dataDir: string }) => {
      const spec = buildNodeServiceSpec(opts.dataDir);
      const res = await stopManagedProcess(spec, { drain: opts.drain });
      printOutput(res, () => {
        if (res.drained) {
          console.log(
            `Sent drain signal (SIGUSR1) to ${BRAND.nodeBin} (${res.backend}); it will exit once active runs finish.`,
          );
        } else {
          console.log(
            res.stopped
              ? `Stopped ${BRAND.nodeBin} (${res.backend}).`
              : `${BRAND.nodeBin} is not running.`,
          );
        }
      });
    });

  nodeCmd
    .command("restart")
    .description("Restart the local execution node")
    .option(
      "--data-dir <dir>",
      "Local node data directory",
      readBrandEnv("NODE_DATA_DIR") ?? DEFAULT_NODE_DATA_DIR,
    )
    .action(async (opts: { dataDir: string }) => {
      const cfg = await readNodeConfig(opts.dataDir);
      if (!cfg) {
        throw new Error(
          `No saved node config found at ${nodeConfigFilePath(opts.dataDir)}. Run '${BRAND.cli} node serve' or '${BRAND.cli} node join <hubUrl>' first.`,
        );
      }
      const spec = buildNodeServiceSpec(opts.dataDir);
      const prevStatus = await getManagedStatus(spec);
      const expectedVersion = runtimeMeta.currentVersion;
      const previousPid = prevStatus.pid;
      const servePort = cfg.listenPort ?? DEFAULT_NODE_LISTEN_PORT;
      const waitReady =
        cfg.mode === "serve"
          ? () =>
              isNodeServerHealthy(servePort, {
                expectedNodeId: cfg.nodeId,
                expectedVersion,
                previousPid,
              })
          : cfg.hubWsUrl
            ? () =>
                isNodeOnlineOnHub(wsUrlToHttpBase(cfg.hubWsUrl ?? ""), cfg.nodeId, cfg.authToken, {
                  expectedVersion,
                })
            : undefined;
      const res = await restartManagedProcess(spec, { waitReady });
      if (cfg.mode === "serve" && !res.ready) {
        const finalHealth = await fetchNodeServerHealth(servePort);
        assertPostRestartHealth({
          serviceLabel: BRAND.nodeBin,
          ready: res.ready,
          evaluation: evaluateNodeServerReadiness(finalHealth, {
            port: servePort,
            expectedNodeId: cfg.nodeId,
            expectedVersion,
            previousPid,
          }),
          newPid: res.pid,
          isNewPidAlive: Boolean(res.pid && isProcessAlive(res.pid)),
          logPath: res.logPath,
          expectedVersion,
        });
      } else if (cfg.mode === "join" && !res.ready) {
        assertPostRestartHealth({
          serviceLabel: BRAND.nodeBin,
          ready: res.ready,
          evaluation: { status: "waiting" },
          newPid: res.pid,
          isNewPidAlive: Boolean(res.pid && isProcessAlive(res.pid)),
          logPath: res.logPath,
          expectedVersion,
        });
      }
      printOutput({ restarted: true, appVersion: expectedVersion, ...res }, () => {
        console.log(
          `Restarted ${BRAND.nodeBin} (${res.backend}, pid=${res.pid ?? "?"}, v${expectedVersion})${res.ready ? " — ready" : " — starting..."}`,
        );
      });
    });

  nodeCmd
    .command("logs")
    .description(`Show or follow local ${BRAND.nodeBin} logs`)
    .option("-n, --lines <n>", "Number of trailing lines to print", "80")
    .option("-f, --follow", "Stream log output continuously", false)
    .option(
      "--data-dir <dir>",
      "Local node data directory",
      readBrandEnv("NODE_DATA_DIR") ?? DEFAULT_NODE_DATA_DIR,
    )
    .action(async (opts: { lines: string; follow: boolean; dataDir: string }) => {
      const spec = buildNodeServiceSpec(opts.dataDir);
      await viewManagedLogs(spec, { lines: Number(opts.lines) || 80, follow: opts.follow });
    });

  nodeCmd
    .command("leave")
    .description(
      `Stop local ${BRAND.nodeBin}, remove any managed OS service, and delete saved pairing`,
    )
    .option(
      "--data-dir <dir>",
      "Local node data directory",
      readBrandEnv("NODE_DATA_DIR") ?? DEFAULT_NODE_DATA_DIR,
    )
    .action(async (opts: { dataDir: string }) => {
      const spec = buildNodeServiceSpec(opts.dataDir);
      const cleaned = await cleanupManagedService(spec);
      await removeNodeConfig(opts.dataDir);
      printOutput(
        {
          left: true,
          stopped: cleaned.stopped,
          removedServiceFile: cleaned.removedServiceFile,
        },
        () => {
          console.log(
            `Removed local node pairing (${nodeConfigFilePath(opts.dataDir)})${cleaned.stopped ? ` and stopped ${BRAND.nodeBin}` : ""}.`,
          );
          if (cleaned.removedServiceFile) {
            console.log(`Removed OS service unit: ${cleaned.removedServiceFile}`);
          }
        },
      );
    });

  // --- repo ---
  const repoCmd = program.command("repo").description("Manage local & remote repository registry");

  repoCmd
    .command("add")
    .description("Register a local Git repository or a remote URL")
    .option("--path <dir>", "Local directory path")
    .option("--remote <url>", "Git remote URL")
    .option("--slug <slug>", "Custom slug")
    .option("--branch <branch>", "Default branch override")
    .option("--env-copy <files...>", "Untracked env files to copy into worktrees")
    .action(
      async (opts: {
        path?: string;
        remote?: string;
        slug?: string;
        branch?: string;
        envCopy?: string[];
      }) => {
        const res = await getClient().request<{ repo: RepoWithLocations }>("POST", "/api/repos", {
          localPath: opts.path ? path.resolve(opts.path) : undefined,
          remoteUrl: opts.remote,
          slug: opts.slug,
          defaultBranch: opts.branch,
          envCopyPatterns: opts.envCopy,
        });
        printOutput(res, () => {
          console.log(`Registered ${res.repo.slug} (${res.repo.id})`);
        });
      },
    );

  repoCmd
    .command("clone <url>")
    .description("Clone a Git repository into a local folder and register it")
    .option("--into <dir>", "Parent directory to clone into", process.cwd())
    .option("--name <folder>", "Target folder name override")
    .option("--slug <slug>", "Custom slug")
    .action(async (url: string, opts: { into: string; name?: string; slug?: string }) => {
      const res = await getClient().request<{ repo: RepoWithLocations }>(
        "POST",
        "/api/repos/clone",
        {
          remoteUrl: url,
          parentDir: path.resolve(opts.into),
          folderName: opts.name,
          slug: opts.slug,
        },
      );
      printOutput(res, () => {
        console.log(`Cloned and registered ${res.repo.slug} (${res.repo.id})`);
      });
    });

  repoCmd
    .command("create <name>")
    .description("Create a new local Git repository and register it")
    .option("--into <dir>", "Parent directory to create the repository in", process.cwd())
    .option("--slug <slug>", "Custom slug")
    .action(async (name: string, opts: { into: string; slug?: string }) => {
      const res = await getClient().request<{ repo: RepoWithLocations }>(
        "POST",
        "/api/repos/create",
        {
          parentDir: path.resolve(opts.into),
          name,
          slug: opts.slug,
        },
      );
      printOutput(res, () => {
        console.log(`Created and registered ${res.repo.slug} (${res.repo.id})`);
      });
    });

  repoCmd
    .command("list")
    .description("List registered repositories")
    .option("-q, --query <q>", "Filter query")
    .action(async (opts: { query?: string }) => {
      const qs = opts.query ? `?q=${encodeURIComponent(opts.query)}` : "";
      const res = await getClient().request<{ repos: RepoWithLocations[] }>(
        "GET",
        `/api/repos${qs}`,
      );
      printOutput(res, () => {
        if (res.repos.length === 0) {
          console.log(
            `No repositories registered. Run \`${BRAND.cli} repo add --path <dir>\` or \`${BRAND.cli} repo clone <url>\`.`,
          );
          return;
        }
        for (const r of res.repos) {
          const locs = r.locations
            .map((l) => `${l.nodeId}:${l.sourceMode}(${l.localPath ?? l.barePath ?? "remote"})`)
            .join(", ");
          console.log(`${r.slug}  (${r.defaultBranch})  ${locs}`);
        }
      });
    });

  // --- task ---
  const taskCmd = program.command("task").description("Manage Task-First containers and mounts");
  taskCmd
    .command("create <title>")
    .description("Create a repo-less Task container")
    .option("--spec <md>", "Task specification markdown", "")
    .action(async (title: string, opts: { spec: string }) => {
      const res = await getClient().request<{ task: TaskDetail }>("POST", "/api/tasks", {
        title,
        specMd: opts.spec,
      });
      printOutput(res, () => {
        const slot = res.task.portLeases[0];
        const portInfo = slot ? `ports=${slot.portBase}-${slot.portEnd} (slot ${slot.slotId})` : "";
        console.log(`Created ${res.task.id}  [${res.task.status}]  ${portInfo}`);
      });
    });

  taskCmd
    .command("list")
    .description("List tasks")
    .option("--status <status>", "Filter by task status")
    .action(async (opts: { status?: string }) => {
      const qs = opts.status ? `?status=${encodeURIComponent(opts.status)}` : "";
      const res = await getClient().request<{ tasks: TaskDetail[] }>("GET", `/api/tasks${qs}`);
      printOutput(res, () => {
        if (res.tasks.length === 0) {
          console.log("No tasks found.");
          return;
        }
        for (const t of res.tasks) {
          const mounted = t.mounts
            .filter((m) => m.status === "mounted")
            .map((m) => m.mountSlug)
            .join(",");
          const slot = t.portLeases[0];
          const ports = slot ? `${slot.portBase}-${slot.portEnd}` : "-";
          console.log(`${t.id}  [${t.status}]  ports=${ports}  repos=[${mounted}]  ${t.title}`);
        }
      });
    });

  taskCmd
    .command("show <taskId>")
    .description("Show task details")
    .action(async (taskId: string) => {
      const res = await getClient().request<{ task: TaskDetail }>("GET", `/api/tasks/${taskId}`);
      printOutput(res, () => {
        const t = res.task;
        console.log(`${t.id} — ${t.title} [${t.status}]`);
        for (const l of t.portLeases) {
          console.log(`  Port Lease (${l.nodeId}): slot=${l.slotId} (${l.portBase}-${l.portEnd})`);
        }
        for (const m of t.mounts) {
          console.log(
            `  Mount (${m.status}): ${m.mountSlug} -> ${m.worktreePath} [${m.branchName} @ ${m.baseRef}]`,
          );
        }
        for (const r of t.runs) {
          console.log(
            `  Run ${r.id} (${r.alias}/${r.role}) [${r.status}] ${r.agentId}/${r.model} cwd=${r.cwdScope}`,
          );
        }
        for (const d of t.decisions) {
          console.log(`  Decision ${d.id} [${d.status}]: ${d.title}`);
        }
        for (const a of t.artifacts) {
          console.log(`  Artifact ${a.id} [${a.kind}/${a.status ?? "-"}]: ${a.title}`);
        }
      });
    });

  taskCmd
    .command("mount <taskId> <repoRef>")
    .description("Dynamically mount a repo worktree into a task workspace")
    .option("--base <ref>", "Base git ref")
    .option("--slug <slug>", "Custom mount folder slug")
    .option("--fetch", "Fetch origin before mounting", false)
    .action(
      async (
        taskId: string,
        repoRef: string,
        opts: { base?: string; slug?: string; fetch: boolean },
      ) => {
        const res = await getClient().request<{
          mount: TaskRepoRecord;
          discoveredInstructions: string[];
          discoveredSkills: Array<{ namespacedName: string }>;
        }>("POST", `/api/tasks/${taskId}/mounts`, {
          repoRef,
          baseRef: opts.base,
          mountSlug: opts.slug,
          fetchRemote: opts.fetch,
        });
        printOutput(res, () => {
          console.log(
            `Mounted ${res.mount.mountSlug} -> ${res.mount.worktreePath} (branch: ${res.mount.branchName})`,
          );
          if (res.discoveredInstructions.length > 0) {
            console.log(`  Instructions: ${res.discoveredInstructions.join(", ")}`);
          }
          if (res.discoveredSkills.length > 0) {
            console.log(
              `  Skills: ${res.discoveredSkills.map((s) => s.namespacedName).join(", ")}`,
            );
          }
        });
      },
    );

  taskCmd
    .command("unmount <taskId> <mountSlug>")
    .description("Unmount a single repo worktree from a task")
    .option("--delete-branch", "Also delete the worktree branch", false)
    .action(async (taskId: string, mountSlug: string, opts: { deleteBranch: boolean }) => {
      const qs = opts.deleteBranch ? "?deleteBranch=true" : "";
      const res = await getClient().request<{ ok: boolean }>(
        "DELETE",
        `/api/tasks/${taskId}/mounts/${encodeURIComponent(mountSlug)}${qs}`,
      );
      printOutput(res, () => {
        console.log(`Unmounted ${mountSlug} from ${taskId}`);
      });
    });

  taskCmd
    .command("complete <taskId>")
    .description("Mark task completed and trigger burn-after-use GC")
    .option("--reason <text>", "Completion note")
    .action(async (taskId: string, opts: { reason?: string }) => {
      const res = await getClient().request<{ task: TaskDetail }>(
        "POST",
        `/api/tasks/${taskId}/close`,
        { mode: "completed", reason: opts.reason, deleteBranches: false },
      );
      printOutput(res, () => {
        console.log(`Completed ${res.task.id} (workspace cleaned, artifacts preserved).`);
      });
    });

  taskCmd
    .command("kill <taskId>")
    .description("Kill task and trigger burn-after-use GC")
    .option("--reason <text>", "Kill reason")
    .option("--keep-branches", `Keep temporary ${BRAND.branchPrefix}/* git branches`, false)
    .action(async (taskId: string, opts: { reason?: string; keepBranches: boolean }) => {
      const res = await getClient().request<{ task: TaskDetail }>(
        "POST",
        `/api/tasks/${taskId}/close`,
        { mode: "killed", reason: opts.reason, deleteBranches: !opts.keepBranches },
      );
      printOutput(res, () => {
        console.log(`Killed ${res.task.id} (processes terminated, worktrees & slots released).`);
      });
    });

  // --- run ---
  const runCmd = program.command("run").description("Inspect and start agent runs within a task");
  runCmd
    .command("start <taskId> <prompt>")
    .description("Start a new agent run inside a task (supports mixing agents/models & cwdScope)")
    .option("--agent <agentId>", "ACP agent ID (defaults to task or hub lead agent)")
    .option("--model <model>", "Model name", "default")
    .option("--alias <alias>", "Logical role handle", "worker")
    .option("--role <role>", "Role: lead|worker|reviewer|researcher", "worker")
    .option("--cwd-scope <scope>", "'.' or 'repos/<slug>'", ".")
    .action(
      async (
        taskId: string,
        prompt: string,
        opts: { agent?: string; model: string; alias: string; role: string; cwdScope: string },
      ) => {
        const res = await getClient().request<{ run: RunRecord }>(
          "POST",
          `/api/tasks/${encodeURIComponent(taskId)}/runs`,
          {
            prompt,
            ...(opts.agent ? { agentId: opts.agent } : {}),
            model: opts.model,
            alias: opts.alias,
            role: opts.role,
            cwdScope: opts.cwdScope,
          },
        );
        printOutput(res, () => {
          console.log(
            `Started run ${res.run.id} (${res.run.alias}) ${res.run.agentId}/${res.run.model} cwd=${res.run.cwdScope}`,
          );
        });
      },
    );

  runCmd
    .command("list <taskId>")
    .description("List runs for a task")
    .action(async (taskId: string) => {
      const res = await getClient().request<{ runs: RunRecord[] }>(
        "GET",
        `/api/tasks/${encodeURIComponent(taskId)}/runs`,
      );
      printOutput(res, () => {
        for (const r of res.runs) {
          console.log(
            `${r.id}  [${r.status}]  ${r.alias}/${r.role}  ${r.agentId}/${r.model}  cwd=${r.cwdScope}`,
          );
        }
      });
    });

  // --- update ---
  program
    .command("update")
    .description(
      `Check for or install ${BRAND.name} updates via npm/pnpm (respects publishConfig.registry)`,
    )
    .argument("[target]", "Target semver or dist-tag (default: latest)")
    .option("--check", "Only check for available updates without installing", false)
    .option("--target <target>", "Target semver or dist-tag (alias: --version, default: latest)")
    .option("--version <target>", "Alias for --target <target>")
    .option("--registry <url>", "Override npm registry URL (defaults to publishConfig.registry)")
    .option("--node <nodeId>", "Trigger self-update on a remote connected machine via the hub")
    .option("--force", "Restart embedded hub even if runs are currently active", false)
    .option(
      "--data-dir <dir>",
      "Local daemon data directory",
      readBrandEnv("DATA_DIR") ?? DEFAULT_DAEMON_DATA_DIR,
    )
    .option(
      "--node-data-dir <dir>",
      "Local node data directory",
      readBrandEnv("NODE_DATA_DIR") ?? DEFAULT_NODE_DATA_DIR,
    )
    .action(
      async (
        targetArg: string | undefined,
        opts: {
          check: boolean;
          target?: string;
          version?: string;
          registry?: string;
          node?: string;
          force: boolean;
          dataDir: string;
          nodeDataDir: string;
        },
      ) => {
        const meta = readRuntimePackageMetadata({ fromModuleUrl: import.meta.url });
        const registryUrl = resolveEffectiveRegistry({
          envRegistry: opts.registry ?? readBrandEnv("UPDATE_REGISTRY"),
          publishConfigRegistry: meta.publishRegistry,
        });

        if (opts.node) {
          const targetVersion = resolveUpdateTargetVersion(targetArg, opts.target, opts.version);
          if (!isValidUpdateVersionTarget(targetVersion)) {
            throw new Error(`Invalid target version '${targetVersion}'`);
          }
          const res = await getClient().request<{ result: NodeSelfUpdateResult }>(
            "POST",
            `/api/nodes/${encodeURIComponent(opts.node)}/update`,
            {
              targetVersion,
              registryUrl,
              waitForIdle: !opts.force,
            },
          );
          printOutput(res, () => {
            console.log(res.result.message);
          });
          return;
        }

        if (opts.check) {
          const latestVersion = await queryLatestPackageVersion({
            packageName: meta.packageName,
            registryUrl,
            updateStrategy: meta.updateStrategy,
          }).catch(() => null);
          const updateAvailable = isNewerVersion(latestVersion, meta.currentVersion);
          const payload = {
            packageName: meta.packageName,
            currentVersion: meta.currentVersion,
            latestVersion,
            updateAvailable,
            registryUrl,
            updateStrategy: meta.updateStrategy,
          };
          printOutput(payload, () => {
            console.log(`Package:  ${meta.packageName}`);
            console.log(`Current:  v${meta.currentVersion}`);
            console.log(`Latest:   ${latestVersion ? `v${latestVersion}` : "unknown"}`);
            console.log(`Registry: ${registryUrl}`);
            console.log(`Strategy: ${meta.updateStrategy}`);
            if (updateAvailable && latestVersion) {
              console.log(`Run '${BRAND.cli} update' to upgrade to v${latestVersion}.`);
            } else if (latestVersion) {
              console.log("Already up to date.");
            }
          });
          return;
        }

        const targetVersion = resolveUpdateTargetVersion(targetArg, opts.target, opts.version);
        if (!isValidUpdateVersionTarget(targetVersion)) {
          throw new Error(`Invalid target version '${targetVersion}'`);
        }

        if (meta.updateStrategy === "manual") {
          throw new Error(
            `This ${BRAND.name} installation (${meta.packageName}@${meta.currentVersion}) is running from a local source checkout rather than a global npm/pnpm package.\n` +
              "Update from source with 'pnpm upgrade:local', or install globally with:\n" +
              `  npm install -g ${meta.packageName}@${targetVersion} --registry ${registryUrl}`,
          );
        }

        const daemonSpec = buildDaemonServiceSpec(opts.dataDir);
        const daemonStatus = await getManagedStatus(daemonSpec);
        const nodeSpec = buildNodeServiceSpec(opts.nodeDataDir);
        const nodeStatus = await getManagedStatus(nodeSpec);

        if (daemonStatus.running && !opts.force) {
          const cfg = await readDaemonConfig(opts.dataDir);
          const probe = daemonProbeUrl(
            cfg?.host ?? "127.0.0.1",
            cfg?.port ?? BRAND.defaultHubPort,
            Boolean(cfg?.tlsCertPath && cfg?.tlsKeyPath),
          );
          const health = await fetchDaemonHealth(probe);
          if (health && (health.activeRuns ?? 0) > 0) {
            throw new Error(
              `Refusing to restart ${BRAND.daemonBin} while ${health.activeRuns} run(s) are active. Re-run with --force to override.`,
            );
          }
        }

        const jsonMode = Boolean(program.opts<{ json?: boolean }>().json);
        if (!jsonMode) {
          console.log(
            `Installing ${meta.packageName}@${targetVersion} via ${meta.updateStrategy} (${registryUrl})...`,
          );
        }
        await installGlobalPackageVersion({
          packageName: meta.packageName,
          targetVersion,
          registryUrl,
          updateStrategy: meta.updateStrategy,
        });

        const daemonCfg = daemonStatus.running ? await readDaemonConfig(opts.dataDir) : null;
        const daemonProbe = daemonProbeUrl(
          daemonCfg?.host ?? "127.0.0.1",
          daemonCfg?.port ?? BRAND.defaultHubPort,
          Boolean(daemonCfg?.tlsCertPath && daemonCfg?.tlsKeyPath),
        );
        const restarted = await runPostUpgradeRestarts({
          cliBinName: BRAND.cli,
          daemonLabel: BRAND.daemonBin,
          nodeLabel: BRAND.nodeBin,
          daemonRunning: daemonStatus.running,
          daemonDataDir: opts.dataDir,
          nodeRunning: nodeStatus.running,
          nodeDataDir: opts.nodeDataDir,
          waitDaemonReady: daemonStatus.running
            ? async () => Boolean((await fetchDaemonHealth(daemonProbe))?.ok)
            : undefined,
        });

        printOutput(
          {
            ok: true,
            packageName: meta.packageName,
            targetVersion,
            registryUrl,
            restarted,
          },
          () => {
            console.log(`Updated ${meta.packageName} to ${targetVersion}.`);
            if (restarted.length > 0) {
              console.log(`Restarted services: ${restarted.join(", ")}`);
            }
          },
        );
      },
    );

  // --- hub (migration / handoff) ---
  const hubCmd = program
    .command("hub")
    .description("Export or import Hub state bundles for machine-to-machine migration");

  hubCmd
    .command("export [outputPath]")
    .description("Export Hub ledger & attachments into a portable .vael-hub bundle")
    .option("--data-dir <dir>", "Hub data directory", DEFAULT_DAEMON_DATA_DIR)
    .option("--allow-active-runs", "Allow export even while runs are active", false)
    .action(
      async (
        outputPath: string | undefined,
        opts: { dataDir: string; allowActiveRuns: boolean },
      ) => {
        const defaultName = `${BRAND.cli}-hub-${new Date().toISOString().slice(0, 10)}.vael-hub`;
        const targetOut = path.resolve(outputPath ?? defaultName);
        const exported = exportHubBundle({
          dataDir: opts.dataDir,
          outputPath: targetOut,
          allowActiveRuns: opts.allowActiveRuns,
        });
        printOutput(
          {
            ok: true,
            outputPath: exported.outputPath,
            bundleBytes: exported.bundleBytes,
            bundleSha256: exported.bundleSha256,
            manifest: exported.manifest,
          },
          () => {
            console.log(`Exported Hub bundle to ${exported.outputPath}`);
            console.log(
              `  Size: ${(exported.bundleBytes / 1024).toFixed(1)} KB · Attachments: ${exported.manifest.attachmentCount}`,
            );
            if (exported.manifest.sourceNodeId) {
              console.log(
                `  Preserved source machine nodeId: ${exported.manifest.sourceNodeId}${exported.manifest.remappedFromLegacy ? " (remapped from legacy node_local)" : ""}`,
              );
            }
            console.log("");
            console.log("Next steps:");
            console.log(
              `  1. Copy ${path.basename(targetOut)} to the new Hub machine (e.g. Mac mini) and run:`,
            );
            console.log(`     ${BRAND.cli} hub import ${path.basename(targetOut)}`);
            console.log(
              `  2. Keep this machine's ${opts.dataDir}/tasks/ intact, then re-attach it as a worker node using the printed '${BRAND.cli} node join' command.`,
            );
          },
        );
      },
    );

  hubCmd
    .command("import <bundlePath>")
    .description("Import a .vael-hub migration bundle onto this Hub machine")
    .option("--data-dir <dir>", "Target Hub data directory", DEFAULT_DAEMON_DATA_DIR)
    .option("--force", "Back up and replace an existing Hub database in --data-dir", false)
    .action(async (bundlePath: string, opts: { dataDir: string; force: boolean }) => {
      const spec = buildDaemonServiceSpec(opts.dataDir);
      const status = await getManagedStatus(spec);
      if (status.running) {
        throw new Error(
          `Stop the running local ${BRAND.daemonBin} first ('${BRAND.cli} down') before importing a Hub bundle.`,
        );
      }

      const imported = importHubBundle({
        targetDataDir: opts.dataDir,
        bundlePath,
        force: opts.force,
      });

      printOutput({ ok: true, ...imported }, () => {
        console.log(`Imported Hub bundle into ${imported.targetDataDir}`);
        console.log(
          `  Tasks: ${imported.tasksImported} · Repos: ${imported.reposImported} · Nodes: ${imported.nodesImported} · Attachments: ${imported.attachmentsRestored}`,
        );
        console.log(
          `  New Hub machine nodeId: ${imported.newMachineNodeId}${imported.promotedExistingNode ? " (promoted existing paired node)" : ""}`,
        );
        if (imported.backupDbPath) {
          console.log(`  Previous DB backed up to: ${imported.backupDbPath}`);
        }
        console.log("");
        console.log("Next steps:");
        console.log(`  1. Start this new Hub:  ${BRAND.cli} up`);
        if (imported.importedSourceNodeId) {
          console.log(
            "  2. On the old machine, stop its local Hub and attach it as a worker node:",
          );
          console.log(
            `     ${buildNodeReattachCommand({
              hubUrl: "<NEW_HUB_URL>",
              pairingCode: imported.reattachPairingCode,
              nodeId: imported.importedSourceNodeId,
              dataDir: DEFAULT_DAEMON_DATA_DIR,
            })}`,
          );
        }
      });
    });

  hubCmd
    .command("receive")
    .description(
      "Generate a one-time handoff receive link on this target Hub to accept a live migration push",
    )
    .option("--ttl <seconds>", "Receive code lifetime in seconds (default 600)")
    .option("--no-qr", "Suppress terminal QR output")
    .action(async (opts: { ttl?: string; qr?: boolean }) => {
      const ttlSeconds = opts.ttl ? Number(opts.ttl) : undefined;
      const issued = await getClient().request<HubHandoffReceiveCodeResponse>(
        "POST",
        "/api/system/hub-handoff/receive-code",
        ttlSeconds && Number.isFinite(ttlSeconds) ? { ttlSeconds } : {},
      );
      printOutput({ ok: true, ...issued }, () => {
        console.log("Hub handoff receive link ready (single-use):");
        console.log(`  ${issued.handoffUri}`);
        console.log(`  Code: ${issued.code}`);
        console.log(`  Expires: ${new Date(issued.expiresAt).toLocaleTimeString()}`);
        if (opts.qr !== false && process.stdout.isTTY) {
          console.log("");
          console.log(renderTerminalQr(issued.handoffUri));
        }
        console.log("");
        console.log(
          "Paste this link into the old Hub's Settings → General → Hub Migration, or run:",
        );
        console.log(`  ${BRAND.cli} hub push "${issued.handoffUri}"`);
      });
    });

  hubCmd
    .command("push <target>")
    .description(
      "Push this running Hub directly to a target Hub (accepts vael-handoff://...#CODE or a Hub URL)",
    )
    .option("--code <code>", "One-time handoff receive code issued by the target Hub")
    .option("--target-token <token>", "Bearer auth token for the target Hub (if not using --code)")
    .option("--no-force", "Fail instead of backing up and replacing an existing target DB")
    .option("--allow-active-runs", "Allow export even while runs are active", false)
    .option("--keep-active", "Do not mark this Hub as migrated after push", false)
    .action(
      async (
        target: string,
        opts: {
          code?: string;
          targetToken?: string;
          force: boolean;
          allowActiveRuns: boolean;
          keepActive: boolean;
        },
      ) => {
        const res = await getClient().request<HubHandoffPushResult>(
          "POST",
          "/api/system/hub-handoff/push",
          {
            targetUrl: target,
            handoffCode: opts.code,
            targetAuthToken: opts.targetToken,
            force: opts.force,
            allowActiveRuns: opts.allowActiveRuns,
            markMigrated: !opts.keepActive,
          },
        );
        printOutput(res, () => {
          console.log(`Hub migrated to ${res.targetUrl}`);
          console.log(
            `  Tasks: ${res.tasksImported} · Repos: ${res.reposImported} · Nodes: ${res.nodesImported} · Attachments: ${res.attachmentsRestored}`,
          );
          if (res.promotedExistingNode) {
            console.log(
              "  Target machine's existing paired node was promoted to the local Hub node.",
            );
          }
          console.log(
            res.reloaded
              ? "  Target Hub hot-reloaded in place — ready immediately."
              : "  Restart the target Hub to activate the imported database.",
          );
          console.log("");
          console.log("Re-attach this old machine as a worker node:");
          console.log(`  ${res.reattachCommand}`);
        });
      },
    );

  hubCmd
    .command("unlock")
    .description("Clear the retired/migrated lock on this Hub and resume local writes")
    .action(async () => {
      const res = await getClient().request<{ ok: true; cleared: boolean }>(
        "POST",
        "/api/system/hub-handoff/clear",
      );
      printOutput(res, () => {
        console.log(
          res.cleared
            ? "Cleared Hub migration lock — this Hub can now accept new tasks and runs again."
            : "This Hub is not locked.",
        );
      });
    });

  // --- reconcile ---
  program
    .command("reconcile")
    .description("Run crash-recovery reconciliation on the local node")
    .action(async () => {
      const res = await getClient().request<{ result: Record<string, unknown> }>(
        "POST",
        "/api/reconcile",
      );
      printOutput(res, () => {
        console.log("Reconciliation complete:", JSON.stringify(res.result));
      });
    });

  return program;
}

async function main() {
  const program = createProgram();
  await program.parseAsync(normalizeCliArgv(process.argv));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
