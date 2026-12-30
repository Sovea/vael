import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  daemonLogFilePath,
  readDaemonConfig,
  readDaemonPidFile,
  removeDaemonPidFile,
} from "@vael/daemon";
import {
  type RuntimeLocale,
  resolveNodeLocale,
  type Translator,
  type VaelMessageCatalog,
} from "@vael/i18n";
import { createSyncTranslator } from "@vael/i18n/sync";
import {
  type IssuedNodePairingCode,
  nodeLogFilePath,
  readNodeConfig,
  readNodePidFile,
  readRuntimePackageMetadata,
  removeNodePidFile,
} from "@vael/node";
import type { ExchangeHubPairingCodeResult, NodeRecord } from "@vael/shared";
import {
  BRAND,
  DEFAULT_NODE_LISTEN_PORT,
  daemonLaunchdLabel,
  daemonServiceName,
  daemonWindowsTaskName,
  nodeLaunchdLabel,
  nodeServiceName,
  nodeWindowsTaskName,
} from "@vael/shared";
import type { Command } from "commander";
import { VaelHttpClient } from "../client.js";
import { requestJsonWithLoopbackHttps } from "../runtime/loopback-https.js";
import {
  evaluateNodeServerReadiness,
  fetchDaemonHealth,
  fetchNodeServerHealth,
  type ManagedServiceSpec,
} from "../runtime-manager.js";
import { renderTerminalQr } from "../terminal-qr.js";

const require = createRequire(import.meta.url);

export const DEFAULT_DAEMON_DATA_DIR = path.join(os.homedir(), BRAND.dataDirName);
export const DEFAULT_NODE_DATA_DIR = path.join(os.homedir(), BRAND.nodeDataDirName);

export interface CliCommandContext {
  readonly entryModuleUrl: string;
  readonly runtimeMeta: ReturnType<typeof readRuntimePackageMetadata>;
  readonly i18n: Translator<VaelMessageCatalog>;
  getClient(): VaelHttpClient;
  printOutput(data: unknown, humanFormatter: () => void): void;
  resolvePackageBinScript(pkgName: "@vael/daemon" | "@vael/node"): string;
  buildDaemonServiceSpec(dataDir: string): ManagedServiceSpec;
  buildNodeServiceSpec(dataDir: string): ManagedServiceSpec;
}

export function createCliCommandContext(
  program: Command,
  entryModuleUrl: string,
  locale?: RuntimeLocale,
): CliCommandContext {
  const runtimeMeta = readRuntimePackageMetadata({ fromModuleUrl: entryModuleUrl });
  const effectiveLocale = locale ?? resolveNodeLocale(process.env, BRAND);
  const i18n = createSyncTranslator(effectiveLocale, BRAND);

  const resolvePackageBinScript = (pkgName: "@vael/daemon" | "@vael/node"): string => {
    const here = path.dirname(fileURLToPath(entryModuleUrl));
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
  };

  const buildDaemonServiceSpec = (dataDir: string): ManagedServiceSpec => {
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
      probeHealthPid: async () => {
        const cfg = await readDaemonConfig(resolved);
        if (!cfg) return null;
        const probeBase = daemonProbeUrl(
          cfg.host,
          cfg.port,
          Boolean(cfg.tlsCertPath && cfg.tlsKeyPath),
        );
        const health = await fetchDaemonHealth(probeBase, { timeoutMs: 1_500 });
        if (
          !health?.ok ||
          typeof health.pid !== "number" ||
          !Number.isInteger(health.pid) ||
          health.pid <= 0 ||
          (health.mode !== "embedded" && health.mode !== "hub-only")
        ) {
          return null;
        }
        return {
          pid: health.pid,
          appVersion: health.appVersion ?? null,
          strictIdentity: false,
        };
      },
    };
  };

  const buildNodeServiceSpec = (dataDir: string): ManagedServiceSpec => {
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
      probeHealthPid: async () => {
        const cfg = await readNodeConfig(resolved);
        if (cfg?.mode !== "serve") return null;
        const port = cfg.listenPort ?? DEFAULT_NODE_LISTEN_PORT;
        const health = await fetchNodeServerHealth(port, { timeoutMs: 1_500 });
        if (
          !health?.ok ||
          health.mode !== "node_server" ||
          typeof health.pid !== "number" ||
          !Number.isInteger(health.pid) ||
          health.pid <= 0 ||
          !cfg.nodeId ||
          health.nodeId !== cfg.nodeId
        ) {
          return null;
        }
        return {
          pid: health.pid,
          appVersion: health.appVersion ?? null,
          strictIdentity: true,
        };
      },
    };
  };

  return {
    entryModuleUrl,
    runtimeMeta,
    i18n,
    getClient: () => {
      const opts = program.opts<{ url: string; token?: string }>();
      return new VaelHttpClient({ baseUrl: opts.url, authToken: opts.token });
    },
    printOutput: (data, humanFormatter) => {
      const opts = program.opts<{ json: boolean }>();
      if (opts.json) {
        console.log(JSON.stringify(data, null, 2));
      } else {
        humanFormatter();
      }
    },
    resolvePackageBinScript,
    buildDaemonServiceSpec,
    buildNodeServiceSpec,
  };
}

export function normalizeHubWsUrl(hubUrl: string): string {
  const wsBase = hubUrl
    .replace(/^http:\/\//i, "ws://")
    .replace(/^https:\/\//i, "wss://")
    .replace(/\/+$/, "");
  return wsBase.endsWith("/ws/node") ? wsBase : `${wsBase}/ws/node`;
}

export function wsUrlToHttpBase(wsUrl: string): string {
  return wsUrl
    .replace(/^ws:\/\//i, "http://")
    .replace(/^wss:\/\//i, "https://")
    .replace(/\/ws\/node\/?$/i, "")
    .replace(/\/+$/, "");
}

export function nodeServerLocalBase(port: number): string {
  return `http://127.0.0.1:${port}`;
}

export async function isNodeServerHealthy(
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

export async function requestNodeServerPairCode(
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

export function printPairingInstructions(
  issued: IssuedNodePairingCode,
  options: {
    ttlSeconds: number;
    showQr: boolean;
    showHubHint?: boolean;
    i18n?: Translator<VaelMessageCatalog>;
  },
): void {
  const tr = options.i18n ?? createSyncTranslator(resolveNodeLocale(process.env, BRAND), BRAND);

  if (issued.alreadyPaired && !issued.rebind) {
    const hubLabel = issued.pairedHubLabel ? `"${issued.pairedHubLabel}"` : "another hub";
    console.log("");
    console.log(tr.t("cli.pairing.alreadyPaired", { hubLabel }));
  }

  if (options.showQr && process.stdout.isTTY) {
    try {
      const qr = renderTerminalQr(issued.pairingUri, { ansi: !process.env.NO_COLOR });
      console.log("");
      console.log(tr.t("cli.pairing.scanQr"));
      console.log(qr);
    } catch {
      // Ignore QR rendering failures on exotic terminals
    }
  }

  console.log("");
  console.log(tr.t("cli.pairing.machineUrl", { url: issued.url }));
  console.log(
    tr.t("cli.pairing.pairingCode", {
      code: issued.code,
      minutes: Math.round(options.ttlSeconds / 60),
    }),
  );
  console.log(tr.t("cli.pairing.quickPaste", { uri: issued.pairingUri }));

  const candidates = issued.candidates ?? [];
  if (candidates.length > 0) {
    console.log("");
    console.log(tr.t("cli.pairing.candidatesHeader"));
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
    console.log(tr.t("cli.pairing.hubHint"));
  }
}

export async function fetchNodeServerControlStatus(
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

export async function exchangeHubPairingCodeForToken(
  hubHttpBase: string,
  input: { pairingCode: string; nodeId?: string; name?: string },
  extraHeaders?: Record<string, string>,
): Promise<ExchangeHubPairingCodeResult> {
  const res = await fetch(`${hubHttpBase}/api/nodes/pair-exchange`, {
    method: "POST",
    headers: {
      ...(extraHeaders ?? {}),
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

export function daemonProbeUrl(host: string, port: number, tlsEnabled = false): string {
  const probeHost = host === "0.0.0.0" || host === "::" || host === "[::]" ? "127.0.0.1" : host;
  const formattedHost =
    probeHost.includes(":") && !probeHost.startsWith("[") ? `[${probeHost}]` : probeHost;
  return `${tlsEnabled ? "https" : "http"}://${formattedHost}:${port}`;
}

export function formatTlsSummary(meta: {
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

export async function fetchDaemonAuthStatus(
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

export async function preflightHubAuth(
  hubHttpBase: string,
  token?: string,
  extraHeaders?: Record<string, string>,
): Promise<void> {
  const headers: Record<string, string> = { ...(extraHeaders ?? {}), Accept: "application/json" };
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
    return;
  }
  const ct = (res.headers.get("content-type") ?? "").toLowerCase();
  if (ct.includes("text/html")) {
    throw new Error(
      `Hub at ${hubHttpBase} returned an HTML login page instead of JSON. Pass --header "Name: Value" (e.g. Cloudflare Access Service Token headers) or connect via a direct LAN/Tailscale URL.`,
    );
  }
  const status = (await res.json().catch(() => ({}))) as {
    authRequired?: boolean;
    authenticated?: boolean;
  };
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

export async function isNodeOnlineOnHub(
  hubHttpBase: string,
  nodeId: string,
  token?: string,
  options?: { expectedVersion?: string; extraHeaders?: Record<string, string> },
): Promise<boolean> {
  try {
    const client = new VaelHttpClient({
      baseUrl: hubHttpBase,
      authToken: token,
      extraHeaders: options?.extraHeaders,
    });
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
