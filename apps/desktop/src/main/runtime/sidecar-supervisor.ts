import { type ChildProcess, execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { RuntimeLocale } from "@vael/i18n";
import { createSyncTranslator } from "@vael/i18n/sync";
import {
  BRAND,
  isNewerVersion,
  isProtocolCompatible,
  MIN_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  sanitizeCustomHttpHeaders,
} from "@vael/shared";
import type { HubProbeResult } from "../../common/types.js";
import { normalizeHubUrl } from "../../common/utils/window.js";
import { probeHubHealth, probeLocalHub } from "./hub-probe.js";
import { resolveSidecarChildEnv } from "./shell-env.js";
import type { SidecarRuntimePaths } from "./sidecar-locator.js";

const execFileAsync = promisify(execFile);

export type SpawnLike = typeof spawn;

export interface StartManagedServerOptions {
  readonly includeLocalNode: boolean;
  readonly port?: number;
  readonly dataDir?: string;
  readonly keepAliveOnQuit?: boolean;
  readonly signal?: AbortSignal;
  readonly locale?: RuntimeLocale;
}

export interface JoinRemoteHubNodeOptions {
  readonly hubUrl: string;
  readonly hubToken?: string;
  readonly pairingCode?: string;
  /** Optional custom HTTP headers (e.g. Cloudflare Access Service Token) passed to Hub API and vael-node. */
  readonly proxyHeaders?: Record<string, string>;
  /** Optional fetch override (e.g. Electron per-Hub session.fetch). */
  readonly fetchFn?: typeof fetch;
  readonly nodeName?: string;
  readonly tags?: readonly string[];
  readonly dataDir?: string;
  readonly keepAliveOnQuit?: boolean;
  readonly signal?: AbortSignal;
  readonly locale?: RuntimeLocale;
}

export interface ManagedServerInfo {
  readonly pid: number;
  readonly url: string;
  readonly mode: "embedded" | "hub-only";
  readonly appVersion: string | null;
  readonly localNodeId: string | null;
}

export interface ManagedNodeInfo {
  readonly pid: number;
  readonly nodeId: string;
  readonly hubUrl: string;
  readonly hubWsUrl: string;
}

export interface LocalVersionAssessment {
  readonly updateAvailable: boolean;
  readonly incompatible: boolean;
  readonly incompatibilityReason: string | null;
}

export function assessHubVersionCompatibility(
  probe: HubProbeResult,
  bundledVersion: string | null,
  locale: RuntimeLocale = "en",
): LocalVersionAssessment {
  if (!probe.reachable) {
    return { updateAvailable: false, incompatible: false, incompatibilityReason: null };
  }

  let incompatible = false;
  let incompatibilityReason: string | null = null;
  if (typeof probe.protocolVersion === "number") {
    const compat = isProtocolCompatible({
      localProtocol: PROTOCOL_VERSION,
      localMinProtocol: MIN_PROTOCOL_VERSION,
      peerProtocol: probe.protocolVersion,
    });
    if (!compat.compatible) {
      incompatible = true;
      const { t } = createSyncTranslator(locale, BRAND);
      incompatibilityReason = compat.reason ?? t("desktop.sidecar.incompatibleProtocol");
    }
  }

  const updateAvailable =
    Boolean(bundledVersion && probe.appVersion) && isNewerVersion(bundledVersion, probe.appVersion);

  return { updateAvailable, incompatible, incompatibilityReason };
}

function httpUrlToNodeWsUrl(hubHttpUrl: string): string {
  const parsed = new URL(hubHttpUrl);
  parsed.protocol = parsed.protocol === "https:" ? "wss:" : "ws:";
  parsed.pathname = "/ws/node";
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

function resolveMachineNodeIdSync(dataDir: string): string {
  const candidates = [
    path.join(path.resolve(dataDir), "machine-identity.json"),
    path.join(os.homedir(), BRAND.dataDirName, "machine-identity.json"),
    path.join(os.homedir(), BRAND.nodeDataDirName, "machine-identity.json"),
  ];
  for (const file of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { nodeId?: unknown };
      if (
        typeof parsed.nodeId === "string" &&
        parsed.nodeId.trim() &&
        parsed.nodeId.trim() !== "node_local"
      ) {
        return parsed.nodeId.trim();
      }
    } catch {
      // Ignore missing or unreadable identity files
    }
  }
  const hostSlug = os
    .hostname()
    .toLowerCase()
    .replace(/\.local$/i, "")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  const nodeId = hostSlug
    ? `node_${hostSlug}_${crypto.randomBytes(4).toString("hex")}`
    : `node_${crypto.randomBytes(6).toString("hex")}`;

  try {
    const targetDir = path.resolve(dataDir);
    mkdirSync(targetDir, { recursive: true });
    const target = path.join(targetDir, "machine-identity.json");
    const tmp = `${target}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
    writeFileSync(tmp, `${JSON.stringify({ nodeId, createdAt: Date.now() }, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    renameSync(tmp, target);
  } catch {
    // Non-fatal if persistence fails; generated ID still works for this session
  }
  return nodeId;
}

async function terminateProcessTree(
  child: ChildProcess,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  if (child.exitCode !== null || child.killed) return;
  const pid = child.pid;
  if (!pid) return;

  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });

  if (platform === "win32") {
    try {
      await execFileAsync("taskkill", ["/PID", String(pid), "/T", "/F"], { timeout: 5_000 });
    } catch {
      try {
        child.kill();
      } catch {
        // Already exited
      }
    }
    await Promise.race([exited, new Promise((r) => setTimeout(r, 2_000))]);
    return;
  }

  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      child.kill("SIGTERM");
    } catch {
      return;
    }
  }

  const graceHit = await Promise.race([
    exited.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 4_000)),
  ]);

  if (!graceHit && child.exitCode === null) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore
      }
    }
  }
}

export interface SidecarSupervisorDeps {
  readonly sidecar: SidecarRuntimePaths;
  readonly spawnFn?: SpawnLike;
  readonly fetchFn?: typeof fetch;
  readonly resolveEnvFn?: () => Promise<NodeJS.ProcessEnv>;
  readonly probeLocalFn?: (signal?: AbortSignal) => Promise<HubProbeResult>;
  readonly probeHubFn?: (url: string, signal?: AbortSignal) => Promise<HubProbeResult>;
  readonly platform?: NodeJS.Platform;
  readonly defaultDaemonDataDir?: string;
  readonly defaultNodeDataDir?: string;
  readonly getLocale?: () => RuntimeLocale;
}

/**
 * Supervises Option B standalone Node Sidecar processes for both `vaeld` (local Server)
 * and `vael-node` (standalone Execution Node).
 *
 * Processes run as true OS child processes with standard Node ABI, supporting:
 * - Graceful detaching (`keepLocalServiceOnQuit`) so running agents survive app exit
 * - Anti-duplicate guard preventing a standalone `vael-node` when a local `embedded` `vaeld` is active
 * - One-click remote Hub pairing-code minting & exchange for Panel + Node mode
 */
export class SidecarSupervisor {
  private serverChild: ChildProcess | null = null;
  private serverInfo: ManagedServerInfo | null = null;
  private nodeChild: ChildProcess | null = null;
  private nodeInfo: ManagedNodeInfo | null = null;

  constructor(private readonly deps: SidecarSupervisorDeps) {}

  get sidecar(): SidecarRuntimePaths {
    return this.deps.sidecar;
  }

  getManagedServer(): ManagedServerInfo | null {
    return this.serverInfo;
  }

  getManagedNode(): ManagedNodeInfo | null {
    return this.nodeInfo;
  }

  private getSpawn(): SpawnLike {
    return this.deps.spawnFn ?? spawn;
  }

  private getFetch(): typeof fetch {
    return this.deps.fetchFn ?? globalThis.fetch;
  }

  private getPlatform(): NodeJS.Platform {
    return this.deps.platform ?? process.platform;
  }

  private resolveLocale(locale?: RuntimeLocale): RuntimeLocale {
    return locale ?? this.deps.getLocale?.() ?? "en";
  }

  private getTranslator(locale?: RuntimeLocale) {
    return createSyncTranslator(this.resolveLocale(locale), BRAND);
  }

  private async buildChildEnv(): Promise<NodeJS.ProcessEnv> {
    if (this.deps.resolveEnvFn) {
      return this.deps.resolveEnvFn();
    }
    return resolveSidecarChildEnv({ platform: this.getPlatform() });
  }

  async startManagedServer(options: StartManagedServerOptions): Promise<ManagedServerInfo> {
    const effectiveLocale = this.resolveLocale(options.locale);
    const { t } = this.getTranslator(effectiveLocale);
    const port = options.port ?? BRAND.defaultHubPort;
    const expectedUrl = `http://127.0.0.1:${port}`;
    const probeLocal =
      this.deps.probeLocalFn ??
      ((signal?: AbortSignal) => probeLocalHub({ signal, locale: effectiveLocale }));

    // Attach-first: if a local Hub is already live, do not spawn a conflicting second instance.
    const existing = await probeLocal(options.signal);
    if (existing.reachable) {
      if (this.serverInfo && this.serverChild && this.serverChild.exitCode === null) {
        return this.serverInfo;
      }
      throw new Error(t("desktop.sidecar.localAlreadyRunning", { url: existing.url }));
    }

    const { nodeBinaryPath, daemonEntryPath } = this.deps.sidecar;
    if (!nodeBinaryPath || !daemonEntryPath) {
      throw new Error(t("desktop.sidecar.daemonRuntimeUnavailable"));
    }

    const dataDir =
      options.dataDir ??
      this.deps.defaultDaemonDataDir ??
      path.join(os.homedir(), BRAND.dataDirName);
    const logFile = path.join(dataDir, `${BRAND.daemonBin}.log`);
    mkdirSync(dataDir, { recursive: true });

    const args = [
      daemonEntryPath,
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--data-dir",
      dataDir,
      "--log-file",
      logFile,
    ];
    if (!options.includeLocalNode) {
      args.push("--no-local-node");
    }

    const env = await this.buildChildEnv();
    const spawnFn = this.getSpawn();
    const child = spawnFn(nodeBinaryPath, args, {
      env,
      detached: this.getPlatform() !== "win32" || Boolean(options.keepAliveOnQuit),
      stdio: "ignore",
      windowsHide: true,
    });

    this.serverChild = child;
    let spawnError: Error | null = null;
    child.once("error", (err) => {
      spawnError = err;
    });
    child.once("exit", () => {
      if (this.serverChild === child) {
        this.serverChild = null;
        this.serverInfo = null;
      }
    });

    const probeHub =
      this.deps.probeHubFn ??
      ((url: string, signal?: AbortSignal) =>
        probeHubHealth(url, { signal, fetchFn: this.getFetch(), locale: effectiveLocale }));

    const deadline = Date.now() + 12_000;
    let readyProbe: HubProbeResult | null = null;
    while (Date.now() < deadline) {
      if (options.signal?.aborted) {
        await terminateProcessTree(child, this.getPlatform());
        throw new Error(t("desktop.sidecar.startCancelled"));
      }
      if (spawnError) {
        throw spawnError;
      }
      if (child.exitCode !== null) {
        throw new Error(t("desktop.sidecar.daemonExitedEarly", { code: child.exitCode, logFile }));
      }
      const probe = await probeHub(expectedUrl, options.signal);
      if (probe.reachable) {
        readyProbe = probe;
        break;
      }
      await new Promise((r) => setTimeout(r, 200));
    }

    if (!readyProbe) {
      await terminateProcessTree(child, this.getPlatform());
      throw new Error(t("desktop.sidecar.daemonStartTimeout", { logFile }));
    }

    const info: ManagedServerInfo = {
      pid: child.pid ?? 0,
      url: readyProbe.url,
      mode: readyProbe.mode ?? (options.includeLocalNode ? "embedded" : "hub-only"),
      appVersion: readyProbe.appVersion,
      localNodeId: readyProbe.localNodeId,
    };
    this.serverInfo = info;

    // Anti-duplicate guard: if the newly started local server embeds a local node, stop any
    // standalone managed vael-node pointing at the same local hub.
    if (info.mode === "embedded" && this.nodeInfo?.hubUrl === info.url) {
      await this.stopManagedNode();
    }

    return info;
  }

  async stopManagedServer(): Promise<void> {
    const child = this.serverChild;
    this.serverChild = null;
    this.serverInfo = null;
    if (child) {
      await terminateProcessTree(child, this.getPlatform());
    }
  }

  /**
   * Registers this machine as a standalone execution node against a target Hub
   * (typically a remote Hub or a local `hub-only` server) and launches the `vael-node` Sidecar.
   */
  async startManagedNodeForHub(options: JoinRemoteHubNodeOptions): Promise<ManagedNodeInfo> {
    const effectiveLocale = this.resolveLocale(options.locale);
    const { t } = this.getTranslator(effectiveLocale);
    const normalizedHubUrl = normalizeHubUrl(options.hubUrl);
    if (!normalizedHubUrl) {
      throw new Error(t("desktop.sidecar.invalidTargetHubUrl"));
    }

    const fetchFn = options.fetchFn ?? this.getFetch();
    const proxyHeaders = sanitizeCustomHttpHeaders(options.proxyHeaders);
    const hasProxyHeaders = Object.keys(proxyHeaders).length > 0;

    const probeHub =
      this.deps.probeHubFn && !options.fetchFn && !hasProxyHeaders
        ? this.deps.probeHubFn
        : (url: string, signal?: AbortSignal) =>
            probeHubHealth(url, {
              signal,
              fetchFn,
              headers: hasProxyHeaders ? proxyHeaders : undefined,
              locale: effectiveLocale,
            });
    const hubProbe = await probeHub(normalizedHubUrl, options.signal);
    if (!hubProbe.reachable) {
      if (hubProbe.authRequired) {
        throw new Error(t("desktop.sidecar.nodeAuthProxyRequired"));
      }
      throw new Error(
        hubProbe.error ?? t("desktop.sidecar.targetHubUnreachable", { url: normalizedHubUrl }),
      );
    }

    const effectiveHubUrl = hubProbe.resolvedUrl || normalizedHubUrl;

    // Anti-duplicate guard: if targeting the local loopback Hub and it already runs in `embedded`
    // mode, refuse to spawn a duplicate local execution node.
    const isLoopback = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(effectiveHubUrl);
    if (isLoopback && hubProbe.mode === "embedded") {
      throw new Error(t("desktop.sidecar.localHubAlreadyEmbedded"));
    }

    const { nodeBinaryPath, nodeEntryPath } = this.deps.sidecar;
    if (!nodeBinaryPath || !nodeEntryPath) {
      throw new Error(t("desktop.sidecar.nodeRuntimeUnavailable"));
    }

    const dataDir =
      options.dataDir ??
      this.deps.defaultNodeDataDir ??
      path.join(os.homedir(), BRAND.nodeDataDirName);
    mkdirSync(dataDir, { recursive: true });
    const logFile = path.join(dataDir, `${BRAND.nodeBin}.log`);
    const nodeName = options.nodeName?.trim() || os.hostname();
    let nodeId = resolveMachineNodeIdSync(dataDir);

    let nodeToken: string | undefined = options.hubToken?.trim() || undefined;
    let pairingCode = options.pairingCode?.trim() || undefined;

    // 1. If no explicit pairing code was supplied, mint a one-time pairing code via the Hub API.
    if (!pairingCode) {
      const headers: Record<string, string> = {
        ...proxyHeaders,
        "Content-Type": "application/json",
        Accept: "application/json",
      };
      if (nodeToken) {
        headers.Authorization = `Bearer ${nodeToken}`;
      }
      const mintRes = await fetchFn(`${effectiveHubUrl}/api/nodes/pairing-codes`, {
        method: "POST",
        headers,
        body: JSON.stringify({ ttlSeconds: 300 }),
        signal: options.signal,
      });
      if (mintRes.ok) {
        const minted = (await mintRes.json().catch(() => null)) as {
          pairingCode?: { code?: string };
        } | null;
        if (minted?.pairingCode?.code) {
          pairingCode = minted.pairingCode.code;
        }
      } else if (mintRes.status === 401 || mintRes.status === 403) {
        throw new Error(t("desktop.sidecar.remoteHubAuthRequired"));
      } else {
        throw new Error(t("desktop.sidecar.pairingCodeRefused", { status: mintRes.status }));
      }
    }

    // 2. Exchange the one-time pairing code for a dedicated node-scoped token.
    if (pairingCode) {
      const exRes = await fetchFn(`${effectiveHubUrl}/api/nodes/pair-exchange`, {
        method: "POST",
        headers: {
          ...proxyHeaders,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          pairingCode,
          nodeId,
          name: nodeName,
        }),
        signal: options.signal,
      });
      if (!exRes.ok) {
        const errBody = (await exRes.json().catch(() => null)) as {
          error?: { message?: string };
        } | null;
        throw new Error(
          errBody?.error?.message ??
            t("desktop.sidecar.pairingExchangeFailed", { status: exRes.status }),
        );
      }
      const exchanged = (await exRes.json()) as { nodeId?: string; nodeToken?: string };
      if (typeof exchanged.nodeId === "string" && exchanged.nodeId) {
        nodeId = exchanged.nodeId;
      }
      if (typeof exchanged.nodeToken === "string" && exchanged.nodeToken) {
        nodeToken = exchanged.nodeToken;
      }
    }

    // Stop any previous managed node before launching the new target connection.
    await this.stopManagedNode();

    const hubWsUrl = httpUrlToNodeWsUrl(effectiveHubUrl);
    const tags = options.tags?.length ? [...options.tags] : [this.getPlatform(), "desktop"];
    const args = [
      nodeEntryPath,
      "--mode",
      "join",
      "--hub-url",
      hubWsUrl,
      "--node-id",
      nodeId,
      "--name",
      nodeName,
      "--tags",
      tags.join(","),
      "--data-dir",
      dataDir,
      "--log-file",
      logFile,
    ];
    if (nodeToken) {
      args.push("--token", nodeToken);
    }

    const env = await this.buildChildEnv();
    if (hasProxyHeaders) {
      env[`${BRAND.envPrefix}PROXY_HEADERS`] = JSON.stringify(proxyHeaders);
    }
    const spawnFn = this.getSpawn();
    const child = spawnFn(nodeBinaryPath, args, {
      env,
      detached: this.getPlatform() !== "win32" || Boolean(options.keepAliveOnQuit),
      stdio: "ignore",
      windowsHide: true,
    });

    this.nodeChild = child;
    child.once("exit", () => {
      if (this.nodeChild === child) {
        this.nodeChild = null;
        this.nodeInfo = null;
      }
    });

    const info: ManagedNodeInfo = {
      pid: child.pid ?? 0,
      nodeId,
      hubUrl: effectiveHubUrl,
      hubWsUrl,
    };
    this.nodeInfo = info;
    return info;
  }

  async stopManagedNode(): Promise<void> {
    const child = this.nodeChild;
    this.nodeChild = null;
    this.nodeInfo = null;
    if (child) {
      await terminateProcessTree(child, this.getPlatform());
    }
  }

  /**
   * Triggers a non-interactive CLI upgrade (`vael update --yes`) for an externally deployed
   * local Vael service when Level 1 probing detects an older version.
   */
  async upgradeExternalLocalService(
    locale?: RuntimeLocale,
  ): Promise<{ ok: boolean; message: string }> {
    const { t } = this.getTranslator(locale);
    const env = await this.buildChildEnv();
    const cliCommand = this.getPlatform() === "win32" ? `${BRAND.cli}.cmd` : BRAND.cli;
    try {
      const { stdout } = await execFileAsync(cliCommand, ["update", "--yes"], {
        env,
        timeout: 120_000,
        maxBuffer: 2 * 1024 * 1024,
      });
      const summary = stdout.trim().split("\n").slice(-2).join(" ").trim();
      return {
        ok: true,
        message: summary || t("desktop.sidecar.upgradeSucceeded"),
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        message: t("desktop.sidecar.upgradeFailed", { error: message }),
      };
    }
  }

  /**
   * Called on Electron `will-quit`. Either unrefs managed sidecars so running agents continue
   * uninterrupted in the background, or terminates them cleanly according to user preference.
   */
  async shutdownOnAppQuit(keepAlive: boolean): Promise<void> {
    if (keepAlive) {
      this.serverChild?.unref();
      this.nodeChild?.unref();
      this.serverChild = null;
      this.nodeChild = null;
      return;
    }
    await Promise.all([this.stopManagedNode(), this.stopManagedServer()]);
  }
}
