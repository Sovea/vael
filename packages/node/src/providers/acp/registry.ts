import crypto from "node:crypto";
import { access, mkdir, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type AgentCatalogEntry,
  type AgentInstallResult,
  type AgentSetupProgress,
  BRAND,
  type NodeProxyConfig,
  type NodeProxyTestResult,
  VaelError,
} from "@vael/shared";
import { resolveUpdateProcessEnv } from "../../package-update.js";
import {
  decodeProcessOutput,
  detectDownloadedArtifactFormat,
  extractArchive,
  makeExecutable,
  spawnManaged,
  terminateProcessTree,
} from "../../platform/index.js";
import { BoundedStderrBuffer, shouldDetachAcpChild, stripHostCredentialEnv } from "./connection.js";
import { fetchWithProxy, resolveEffectiveProxyForUrl } from "./proxy-fetch.js";

export const OFFICIAL_ACP_REGISTRY_URL =
  "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";

export interface AcpBinaryPlatformEntry {
  archive: string;
  cmd: string;
  args?: string[];
  sha256?: string;
}

export interface AcpRegistryAgentRecord {
  id: string;
  name: string;
  version: string;
  description?: string;
  icon?: string;
  distribution?: {
    binary?: Record<string, AcpBinaryPlatformEntry>;
    npx?: { package: string; args?: string[] };
    uvx?: { package: string; args?: string[] };
    command?: { cmd: string; args?: string[]; env?: Record<string, string> };
  };
}

export interface AcpRegistryDocument {
  version?: string;
  agents: AcpRegistryAgentRecord[];
}

export interface ResolvedAcpLaunchSpec {
  agentId: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** Sorts version strings newest-first using SemVer precedence (a release outranks its prereleases). */
function compareVersionStringsDesc(a: string, b: string): number {
  return compareSemverAsc(b, a);
}

function compareSemverAsc(a: string, b: string): number {
  const [coreA, preA] = splitVersion(a);
  const [coreB, preB] = splitVersion(b);
  const len = Math.max(coreA.length, coreB.length);
  for (let i = 0; i < len; i++) {
    const diff = compareIdentifiers(coreA[i] ?? "0", coreB[i] ?? "0");
    if (diff !== 0) return diff;
  }
  if (preA.length === 0 || preB.length === 0) {
    // A version without a prerelease tag has higher precedence than one with it.
    return preB.length - preA.length;
  }
  const preLen = Math.max(preA.length, preB.length);
  for (let i = 0; i < preLen; i++) {
    const ia = preA[i];
    const ib = preB[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    const diff = compareIdentifiers(ia, ib);
    if (diff !== 0) return diff;
  }
  return 0;
}

function splitVersion(version: string): [string[], string[]] {
  const withoutBuild = version.replace(/^v/, "").split("+")[0] ?? "";
  const dash = withoutBuild.indexOf("-");
  const core = dash === -1 ? withoutBuild : withoutBuild.slice(0, dash);
  const pre = dash === -1 ? "" : withoutBuild.slice(dash + 1);
  return [core.split("."), pre ? pre.split(".") : []];
}

function compareIdentifiers(a: string, b: string): number {
  const numA = /^\d+$/.test(a);
  const numB = /^\d+$/.test(b);
  if (numA && numB) return Number(a) - Number(b);
  if (numA) return -1;
  if (numB) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function extractNpmPackageName(pkgSpec: string): string {
  const trimmed = pkgSpec.trim();
  if (trimmed.startsWith("@")) {
    const secondAt = trimmed.indexOf("@", 1);
    return secondAt > 0 ? trimmed.slice(0, secondAt) : trimmed;
  }
  const atIdx = trimmed.indexOf("@");
  return atIdx > 0 ? trimmed.slice(0, atIdx) : trimmed;
}

export function resolveNpxCacheRoots(options?: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
}): string[] {
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  const homeDir = options?.homeDir ?? os.homedir();
  const pathImpl = platform === "win32" ? path.win32 : path.posix;
  const seen = new Set<string>();
  const roots: string[] = [];

  const add = (dir: string | undefined) => {
    const trimmed = dir?.trim();
    if (!trimmed) return;
    const key = platform === "win32" ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) return;
    seen.add(key);
    roots.push(trimmed);
  };

  const explicitCache = env.npm_config_cache?.trim() || env.NPM_CONFIG_CACHE?.trim();
  if (explicitCache) {
    add(pathImpl.join(explicitCache, "_npx"));
  }

  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData) {
      add(pathImpl.join(localAppData, "npm-cache", "_npx"));
    } else if (homeDir) {
      add(pathImpl.join(homeDir, "AppData", "Local", "npm-cache", "_npx"));
    }
    if (homeDir) {
      add(pathImpl.join(homeDir, ".npm", "_npx"));
    }
  } else if (homeDir) {
    add(pathImpl.join(homeDir, ".npm", "_npx"));
  }

  return roots;
}

export async function purgeNpxCacheForPackage(
  pkgSpec: string,
  options?: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    homeDir?: string;
  },
): Promise<void> {
  const pkgName = extractNpmPackageName(pkgSpec);
  if (!pkgName) return;
  const cacheRoots = resolveNpxCacheRoots(options);
  for (const npxCacheRoot of cacheRoots) {
    let entries: string[];
    try {
      entries = await readdir(npxCacheRoot);
    } catch {
      continue;
    }
    for (const dirName of entries) {
      const dirPath = path.join(npxCacheRoot, dirName);
      const pkgJsonPath = path.join(dirPath, "package.json");
      try {
        const raw = await readFile(pkgJsonPath, "utf8");
        const parsed = JSON.parse(raw) as { dependencies?: Record<string, unknown> };
        if (parsed.dependencies && Object.hasOwn(parsed.dependencies, pkgName)) {
          await rm(dirPath, { recursive: true, force: true });
        }
      } catch {
        // Ignore unrelated or malformed _npx cache entry
      }
    }
  }
}

interface ManagedNpmInstallMarker {
  packageSpec: string;
  packageName: string;
  version: string;
  entryPath: string;
  isNodeScript: boolean;
}

const MANAGED_NPM_MARKER_FILE = ".vael-installed.json";

async function detectNodeScriptEntry(filePath: string): Promise<boolean> {
  if (/\.(?:mjs|cjs|js)$/i.test(filePath)) return true;
  if (/\.(?:exe|cmd|bat|com)$/i.test(filePath)) return false;
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(filePath, "r");
    const buf = Buffer.alloc(128);
    const { bytesRead } = await handle.read(buf, 0, 128, 0);
    const head = buf.subarray(0, bytesRead).toString("utf8");
    const firstLine = head.split(/\r?\n/, 1)[0] ?? "";
    return firstLine.startsWith("#!") && /\bnode\b/i.test(firstLine);
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function resolveInstalledNpmEntrypoint(
  installDir: string,
  pkgName: string,
): Promise<{ entryPath: string; isNodeScript: boolean } | null> {
  const resolvedInstallDir = path.resolve(installDir);
  const pkgDir = path.join(resolvedInstallDir, "node_modules", ...pkgName.split("/"));
  const pkgJsonPath = path.join(pkgDir, "package.json");
  const unscopedName = pkgName.includes("/") ? (pkgName.split("/").pop() ?? pkgName) : pkgName;

  try {
    const raw = await readFile(pkgJsonPath, "utf8");
    const parsed = JSON.parse(raw) as { bin?: string | Record<string, unknown> };
    let relBin: string | null = null;
    if (typeof parsed.bin === "string" && parsed.bin.trim()) {
      relBin = parsed.bin.trim();
    } else if (parsed.bin && typeof parsed.bin === "object") {
      const preferred = parsed.bin[unscopedName];
      if (typeof preferred === "string" && preferred.trim()) {
        relBin = preferred.trim();
      } else {
        for (const candidate of Object.values(parsed.bin)) {
          if (typeof candidate === "string" && candidate.trim()) {
            relBin = candidate.trim();
            break;
          }
        }
      }
    }

    if (relBin) {
      const candidatePath = path.resolve(pkgDir, relBin);
      const isInsideInstallDir =
        candidatePath === resolvedInstallDir ||
        candidatePath.startsWith(`${resolvedInstallDir}${path.sep}`);
      if (isInsideInstallDir && (await fileExists(candidatePath))) {
        const isNodeScript = await detectNodeScriptEntry(candidatePath);
        return { entryPath: candidatePath, isNodeScript };
      }
    }
  } catch {
    // Fall through to node_modules/.bin lookup
  }

  const dotBinCandidates =
    process.platform === "win32"
      ? [
          path.join(resolvedInstallDir, "node_modules", ".bin", `${unscopedName}.cmd`),
          path.join(resolvedInstallDir, "node_modules", ".bin", unscopedName),
        ]
      : [path.join(resolvedInstallDir, "node_modules", ".bin", unscopedName)];

  for (const candidate of dotBinCandidates) {
    if (await fileExists(candidate)) {
      const isNodeScript = await detectNodeScriptEntry(candidate);
      return { entryPath: candidate, isNodeScript };
    }
  }

  return null;
}

export interface ManagedNpmInstallRunnerOptions {
  agentId: string;
  agentName: string;
  version: string;
  packageSpec: string;
  installDir: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
  onLogLine?: (line: string) => void;
}

export type ManagedNpmInstallRunner = (options: ManagedNpmInstallRunnerOptions) => Promise<void>;

async function defaultManagedNpmInstallRunner(
  options: ManagedNpmInstallRunnerOptions,
): Promise<void> {
  if (options.signal?.aborted) {
    throw new VaelError("INTERNAL_ERROR", `Installation cancelled for '${options.agentId}'`, {
      reason: "cancelled",
      agentId: options.agentId,
    });
  }

  const args = [
    "install",
    "--prefix",
    options.installDir,
    "--no-audit",
    "--no-fund",
    "--loglevel=http",
    options.packageSpec,
  ];
  const child = spawnManaged("npm", args, {
    cwd: options.installDir,
    env: options.env,
    detached: shouldDetachAcpChild(),
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const stderrTail = new BoundedStderrBuffer(16 * 1024);

  const handleChunk = (chunk: Buffer, isStderr: boolean) => {
    if (isStderr) stderrTail.append(chunk);
    const decoded = decodeProcessOutput(chunk);
    const lines = decoded
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const latest = lines[lines.length - 1];
    if (latest) {
      options.onLogLine?.(latest.slice(0, 140));
    }
  };

  child.stderr?.on("data", (chunk: Buffer) => handleChunk(chunk, true));
  child.stdout?.on("data", (chunk: Buffer) => handleChunk(chunk, false));

  let timedOut = false;
  let cancelled = false;
  const pid = child.pid;

  const killChild = () => {
    if (pid) {
      void terminateProcessTree(pid, 1_500);
    } else {
      try {
        child.kill();
      } catch {
        // Ignore
      }
    }
  };

  const onAbort = () => {
    cancelled = true;
    killChild();
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    killChild();
  }, options.timeoutMs);
  timer.unref();

  try {
    await new Promise<void>((resolve, reject) => {
      child.once("error", (err) => reject(err));
      child.once("close", (code) => {
        if (cancelled || options.signal?.aborted) {
          reject(
            new VaelError("INTERNAL_ERROR", `Installation cancelled for '${options.agentId}'`, {
              reason: "cancelled",
              agentId: options.agentId,
            }),
          );
          return;
        }
        if (timedOut) {
          reject(
            new VaelError(
              "INTERNAL_ERROR",
              `npm install timed out after ${Math.round(options.timeoutMs / 1_000)}s for '${options.packageSpec}'`,
              { reason: "timeout", agentId: options.agentId },
            ),
          );
          return;
        }
        if (code !== 0) {
          const tail = stderrTail.toString().trim();
          const detail = tail ? ` | ${tail.slice(-400)}` : "";
          reject(
            new VaelError(
              "INTERNAL_ERROR",
              `npm install failed (exit ${code ?? "unknown"}) for '${options.packageSpec}'${detail}`,
              { agentId: options.agentId, exitCode: code },
            ),
          );
          return;
        }
        resolve();
      });
    });
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

export function currentAcpPlatformKey(): string {
  const osPart =
    process.platform === "darwin" ? "darwin" : process.platform === "win32" ? "windows" : "linux";
  const archPart = process.arch === "arm64" ? "aarch64" : "x86_64";
  return `${osPart}-${archPart}`;
}

export interface AcpDownloadTimeouts {
  /** Max time to wait for initial HTTP response headers (default: 30_000ms). */
  connectTimeoutMs?: number;
  /** Idle duration before marking a download as stalled and showing countdown (default: 5_000ms). */
  stallGraceMs?: number;
  /** Max time with zero forward byte progress before aborting download (default: 45_000ms). */
  stallTimeoutMs?: number;
  /** Timeout for archive extraction commands (default: 120_000ms). */
  extractTimeoutMs?: number;
  /** Timeout for managed npm package installation (default: 300_000ms). */
  npmInstallTimeoutMs?: number;
  /** Watchdog polling interval during streaming download (default: 1_000ms). */
  stallCheckIntervalMs?: number;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const DEFAULT_STALL_GRACE_MS = 5_000;
const DEFAULT_STALL_TIMEOUT_MS = 45_000;
const DEFAULT_EXTRACT_TIMEOUT_MS = 120_000;
const DEFAULT_NPM_INSTALL_TIMEOUT_MS = 300_000;
const DEFAULT_STALL_CHECK_INTERVAL_MS = 1_000;

export class AcpRegistryManager {
  private readonly agentsDir: string;
  private readonly binDir: string;
  private readonly npmDir: string;
  private readonly cacheFilePath: string;
  private readonly customFilePath: string;
  private readonly registryUrl: string;
  private readonly cacheTtlMs: number;
  private readonly enableMockAgent: boolean;
  private readonly connectTimeoutMs: number;
  private readonly stallGraceMs: number;
  private readonly stallTimeoutMs: number;
  private readonly extractTimeoutMs: number;
  private readonly npmInstallTimeoutMs: number;
  private readonly stallCheckIntervalMs: number;
  private readonly npmInstallRunner: ManagedNpmInstallRunner;
  private memoryCache: { fetchedAt: number; doc: AcpRegistryDocument } | null = null;
  private inFlightRegistryFetch: Promise<AcpRegistryDocument> | null = null;

  constructor(
    dataDir: string,
    options: {
      registryUrl?: string;
      cacheTtlMs?: number;
      enableMockAgent?: boolean;
      downloadTimeouts?: AcpDownloadTimeouts;
      npmInstallRunner?: ManagedNpmInstallRunner;
    } = {},
  ) {
    this.agentsDir = path.join(path.resolve(dataDir), "agents");
    this.binDir = path.join(this.agentsDir, "bin");
    this.npmDir = path.join(this.agentsDir, "npm");
    this.cacheFilePath = path.join(this.agentsDir, "registry.json");
    this.customFilePath = path.join(this.agentsDir, "custom.json");
    this.registryUrl = options.registryUrl ?? OFFICIAL_ACP_REGISTRY_URL;
    this.cacheTtlMs = options.cacheTtlMs ?? 6 * 60 * 60 * 1000;
    this.enableMockAgent = Boolean(options.enableMockAgent);
    this.connectTimeoutMs =
      options.downloadTimeouts?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.stallGraceMs = options.downloadTimeouts?.stallGraceMs ?? DEFAULT_STALL_GRACE_MS;
    this.stallTimeoutMs = options.downloadTimeouts?.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS;
    this.extractTimeoutMs =
      options.downloadTimeouts?.extractTimeoutMs ?? DEFAULT_EXTRACT_TIMEOUT_MS;
    this.npmInstallTimeoutMs =
      options.downloadTimeouts?.npmInstallTimeoutMs ?? DEFAULT_NPM_INSTALL_TIMEOUT_MS;
    this.stallCheckIntervalMs =
      options.downloadTimeouts?.stallCheckIntervalMs ?? DEFAULT_STALL_CHECK_INTERVAL_MS;
    this.npmInstallRunner = options.npmInstallRunner ?? defaultManagedNpmInstallRunner;
  }

  private async loadCustomAgents(): Promise<AcpRegistryAgentRecord[]> {
    if (!(await fileExists(this.customFilePath))) return [];
    try {
      const raw = await readFile(this.customFilePath, "utf8");
      const parsed = JSON.parse(raw) as { agents?: AcpRegistryAgentRecord[] };
      return Array.isArray(parsed.agents) ? parsed.agents : [];
    } catch {
      return [];
    }
  }

  private getInstalledBinaryPath(
    agentId: string,
    version: string,
    cmdRel: string,
  ): { installDir: string; binaryPath: string } {
    const installDir = path.join(this.binDir, agentId, version);
    const cleaned = cmdRel.replace(/^\.\//, "");
    return { installDir, binaryPath: path.resolve(installDir, cleaned) };
  }

  /**
   * Locate the installed binary for an agent. Prefers the exact registry targetVersion,
   * and falls back to the highest semver already installed on disk so upstream registry
   * version bumps never break an existing working provider until the user chooses to upgrade.
   */
  private async findInstalledBinaryPath(
    agentId: string,
    targetVersion: string,
    cmdRel: string,
  ): Promise<{ version: string; binaryPath: string } | null> {
    const exact = this.getInstalledBinaryPath(agentId, targetVersion, cmdRel);
    if (await fileExists(exact.binaryPath)) {
      return { version: targetVersion, binaryPath: exact.binaryPath };
    }

    const agentBinRoot = path.join(this.binDir, agentId);
    let versionDirs: string[];
    try {
      versionDirs = await readdir(agentBinRoot);
    } catch {
      return null;
    }

    versionDirs.sort(compareVersionStringsDesc);
    for (const ver of versionDirs) {
      if (ver === targetVersion) continue;
      const candidate = this.getInstalledBinaryPath(agentId, ver, cmdRel);
      if (await fileExists(candidate.binaryPath)) {
        return { version: ver, binaryPath: candidate.binaryPath };
      }
    }
    return null;
  }

  private getManagedNpmInstallDir(agentId: string, version: string): string {
    return path.join(this.npmDir, agentId, version);
  }

  /**
   * Best-effort cleanup of older version directories for an agent after a newer version
   * has been installed and verified. Failures (e.g. a binary currently in use on Windows)
   * are ignored so installation never fails due to cleanup.
   */
  private async pruneOldInstalledVersions(
    rootDir: string,
    agentId: string,
    keepVersion: string,
  ): Promise<void> {
    const agentRoot = path.join(rootDir, agentId);
    let entries: string[];
    try {
      entries = await readdir(agentRoot);
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry === keepVersion) continue;
      await rm(path.join(agentRoot, entry), { recursive: true, force: true }).catch(() => {});
    }
  }

  private async readVerifiedNpmMarker(installDir: string): Promise<ManagedNpmInstallMarker | null> {
    const markerPath = path.join(installDir, MANAGED_NPM_MARKER_FILE);
    try {
      const raw = await readFile(markerPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<ManagedNpmInstallMarker>;
      if (
        typeof parsed.entryPath === "string" &&
        typeof parsed.version === "string" &&
        typeof parsed.packageName === "string" &&
        typeof parsed.packageSpec === "string" &&
        typeof parsed.isNodeScript === "boolean" &&
        (await fileExists(parsed.entryPath))
      ) {
        return parsed as ManagedNpmInstallMarker;
      }
      return null;
    } catch {
      return null;
    }
  }

  /**
   * Locates a pre-installed managed npm package for an `npx`-distributed agent.
   * Prefers the exact target version and falls back to the highest installed semver
   * so upstream version bumps never break an already-working provider.
   */
  private async findInstalledNpmPackage(
    agentId: string,
    targetVersion: string,
  ): Promise<{
    version: string;
    installDir: string;
    entryPath: string;
    isNodeScript: boolean;
  } | null> {
    const exactDir = this.getManagedNpmInstallDir(agentId, targetVersion);
    const exactMarker = await this.readVerifiedNpmMarker(exactDir);
    if (exactMarker) {
      return {
        version: targetVersion,
        installDir: exactDir,
        entryPath: exactMarker.entryPath,
        isNodeScript: exactMarker.isNodeScript,
      };
    }

    const agentNpmRoot = path.join(this.npmDir, agentId);
    let versionDirs: string[];
    try {
      versionDirs = await readdir(agentNpmRoot);
    } catch {
      return null;
    }

    versionDirs.sort(compareVersionStringsDesc);
    for (const ver of versionDirs) {
      if (ver === targetVersion) continue;
      const candidateDir = this.getManagedNpmInstallDir(agentId, ver);
      const marker = await this.readVerifiedNpmMarker(candidateDir);
      if (marker) {
        return {
          version: ver,
          installDir: candidateDir,
          entryPath: marker.entryPath,
          isNodeScript: marker.isNodeScript,
        };
      }
    }
    return null;
  }

  private async writeCacheFileAtomic(payload: string): Promise<void> {
    await mkdir(path.dirname(this.cacheFilePath), { recursive: true });
    const tmpPath = `${this.cacheFilePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      await writeFile(tmpPath, payload, "utf8");
      await rename(tmpPath, this.cacheFilePath);
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => {});
      throw err;
    }
  }

  async getRegistry(
    options: { refresh?: boolean; proxy?: NodeProxyConfig } = {},
  ): Promise<AcpRegistryDocument> {
    const now = Date.now();
    let staleDoc: AcpRegistryDocument | null = null;

    if (!options.refresh && this.memoryCache) {
      if (now - this.memoryCache.fetchedAt < this.cacheTtlMs) {
        return this.memoryCache.doc;
      }
      staleDoc = this.memoryCache.doc;
    }

    if (!options.refresh && !staleDoc && (await fileExists(this.cacheFilePath))) {
      try {
        const raw = await readFile(this.cacheFilePath, "utf8");
        const parsed = JSON.parse(raw) as { fetchedAt?: number; doc?: AcpRegistryDocument };
        if (parsed.doc && Array.isArray(parsed.doc.agents)) {
          const age = now - (parsed.fetchedAt ?? 0);
          if (age < this.cacheTtlMs) {
            this.memoryCache = { fetchedAt: parsed.fetchedAt ?? now, doc: parsed.doc };
            return parsed.doc;
          }
          staleDoc = parsed.doc;
        }
      } catch {
        // Fall through to remote fetch
      }
    }

    const startNetworkRefresh = (): Promise<AcpRegistryDocument> => {
      // Coalesce concurrent registry refreshes into a single network request + atomic write.
      if (this.inFlightRegistryFetch) {
        return this.inFlightRegistryFetch;
      }

      const fetchPromise = (async (): Promise<AcpRegistryDocument> => {
        const fetchNow = Date.now();
        try {
          const res = await fetchWithProxy(this.registryUrl, {
            headers: { Accept: "application/json" },
            signal: AbortSignal.timeout(10_000),
            proxy: options.proxy,
          });
          if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
          }
          const doc = (await res.json()) as AcpRegistryDocument;
          if (!Array.isArray(doc.agents)) {
            throw new Error("Invalid ACP registry payload");
          }
          await this.writeCacheFileAtomic(JSON.stringify({ fetchedAt: fetchNow, doc }, null, 2));
          this.memoryCache = { fetchedAt: fetchNow, doc };
          return doc;
        } catch {
          if (staleDoc) {
            this.memoryCache = { fetchedAt: fetchNow, doc: staleDoc };
            return staleDoc;
          }
          if (await fileExists(this.cacheFilePath)) {
            try {
              const raw = await readFile(this.cacheFilePath, "utf8");
              const parsed = JSON.parse(raw) as { doc?: AcpRegistryDocument };
              if (parsed.doc && Array.isArray(parsed.doc.agents)) {
                this.memoryCache = { fetchedAt: fetchNow, doc: parsed.doc };
                return parsed.doc;
              }
            } catch {
              // Ignore corrupted cache
            }
          }
          return { agents: [] };
        }
      })();

      this.inFlightRegistryFetch = fetchPromise;
      void fetchPromise.finally(() => {
        if (this.inFlightRegistryFetch === fetchPromise) {
          this.inFlightRegistryFetch = null;
        }
      });
      return fetchPromise;
    };

    // Stale-while-revalidate: when a cached registry exists on disk or in memory, return it
    // immediately and refresh in the background so startup never blocks on a 10s network timeout.
    if (staleDoc && !options.refresh) {
      this.memoryCache = { fetchedAt: now, doc: staleDoc };
      void startNetworkRefresh();
      return staleDoc;
    }

    return await startNetworkRefresh();
  }

  async testProxy(options?: {
    proxy?: NodeProxyConfig;
    targetUrl?: string;
    timeoutMs?: number;
  }): Promise<NodeProxyTestResult> {
    const targetUrl = options?.targetUrl?.trim() || this.registryUrl;
    const timeoutMs = options?.timeoutMs ?? 12_000;
    const resolved = resolveEffectiveProxyForUrl(targetUrl, options?.proxy);
    const startedAt = Date.now();
    try {
      const res = await fetchWithProxy(targetUrl, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
        proxy: options?.proxy,
      });
      await res.body?.cancel().catch(() => {});
      const latencyMs = Math.max(0, Date.now() - startedAt);
      if (!res.ok) {
        return {
          ok: false,
          targetUrl,
          effectiveMode: resolved.mode,
          effectiveProxy: resolved.displayProxyUrl,
          statusCode: res.status,
          latencyMs,
          error: `Target server returned HTTP ${res.status}`,
        };
      }
      return {
        ok: true,
        targetUrl,
        effectiveMode: resolved.mode,
        effectiveProxy: resolved.displayProxyUrl,
        statusCode: res.status,
        latencyMs,
        error: null,
      };
    } catch (err) {
      const latencyMs = Math.max(0, Date.now() - startedAt);
      return {
        ok: false,
        targetUrl,
        effectiveMode: resolved.mode,
        effectiveProxy: resolved.displayProxyUrl,
        statusCode: null,
        latencyMs,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async listCatalog(
    options: { refresh?: boolean; proxy?: NodeProxyConfig } = {},
  ): Promise<AgentCatalogEntry[]> {
    const [reg, custom] = await Promise.all([
      this.getRegistry({ refresh: options.refresh, proxy: options.proxy }),
      this.loadCustomAgents(),
    ]);

    const platKey = currentAcpPlatformKey();
    const entries = new Map<string, AgentCatalogEntry>();
    if (this.enableMockAgent) {
      entries.set("mock", {
        id: "mock",
        name: `${BRAND.name} Mock Agent`,
        version: "0.1.0",
        description: "Zero-token deterministic agent runtime for testing & offline development",
        source: "builtin",
        distributionKinds: ["builtin"],
        icon: null,
        installed: true,
        installPath: null,
        configured: false,
        enabled: false,
        permissionMode: "auto_edits",
        defaultModel: "default",
        models: ["default", "claude-opus-4-6", "gpt-5.3-codex", "gemini-3-pro"],
        customModels: [],
        configOptions: [],
        commands: [],
        defaultOptions: {},
        authMethods: [],
        supportsLogout: false,
        lastProbeStatus: null,
        lastProbeError: null,
        lastProbedAt: null,
        commandOverride: null,
        argsOverride: null,
        envKeys: [],
      });
    }

    const addRecord = async (agent: AcpRegistryAgentRecord, source: "acp_registry" | "custom") => {
      const dist = agent.distribution ?? {};
      const distKinds = Object.keys(dist);
      let installed = Boolean(dist.uvx || dist.command);
      let installPath: string | null = dist.command?.cmd ?? null;

      const binEntry = dist.binary?.[platKey];
      if (binEntry) {
        const found = await this.findInstalledBinaryPath(agent.id, agent.version, binEntry.cmd);
        if (found) {
          installed = true;
          installPath = found.binaryPath;
        }
      } else if (dist.npx) {
        const foundNpm = await this.findInstalledNpmPackage(agent.id, agent.version);
        if (foundNpm) {
          installed = true;
          installPath = foundNpm.entryPath;
        }
      }

      entries.set(agent.id, {
        id: agent.id,
        name: agent.name,
        version: agent.version,
        description: agent.description ?? "",
        source,
        distributionKinds: distKinds,
        icon: agent.icon ?? null,
        installed,
        installPath,
        configured: false,
        enabled: false,
        permissionMode: "auto_edits",
        defaultModel: null,
        models: [],
        customModels: [],
        configOptions: [],
        commands: [],
        defaultOptions: {},
        authMethods: [],
        supportsLogout: false,
        lastProbeStatus: null,
        lastProbeError: null,
        lastProbedAt: null,
        commandOverride: null,
        argsOverride: null,
        envKeys: [],
      });
    };

    for (const agent of reg.agents) {
      await addRecord(agent, "acp_registry");
    }
    for (const agent of custom) {
      await addRecord(agent, "custom");
    }

    return Array.from(entries.values());
  }

  async installBinaryAgent(
    agentId: string,
    onProgress?: (progress: AgentSetupProgress) => void,
    options?: { signal?: AbortSignal; proxy?: NodeProxyConfig },
  ): Promise<AgentInstallResult> {
    const externalSignal = options?.signal;
    const assertNotCancelled = () => {
      if (externalSignal?.aborted) {
        throw new VaelError("INTERNAL_ERROR", `Installation cancelled for '${agentId}'`, {
          reason: "cancelled",
          agentId,
        });
      }
    };
    assertNotCancelled();

    const [reg, custom] = await Promise.all([
      this.getRegistry({ refresh: true, proxy: options?.proxy }),
      this.loadCustomAgents(),
    ]);
    assertNotCancelled();

    const record = custom.find((a) => a.id === agentId) ?? reg.agents.find((a) => a.id === agentId);
    if (!record) {
      throw new VaelError("NOT_FOUND", `ACP agent '${agentId}' not found in registry`);
    }

    const platKey = currentAcpPlatformKey();
    const binEntry = record.distribution?.binary?.[platKey];
    if (!binEntry) {
      if (record.distribution?.npx) {
        const pkgSpec = record.distribution.npx.package;
        const pkgName = extractNpmPackageName(pkgSpec);
        const installDir = this.getManagedNpmInstallDir(agentId, record.version);

        onProgress?.({
          agentId,
          stage: "downloading",
          message: `Installing ${record.name} v${record.version} via npm`,
          detail: `Preparing package ${pkgSpec}...`,
          downloadedBytes: 0,
          totalBytes: null,
          percent: null,
          cancellable: true,
        });

        await rm(installDir, { recursive: true, force: true });
        await mkdir(installDir, { recursive: true });

        let latestLogLine: string | null = `Installing ${pkgSpec}...`;
        const heartbeat = setInterval(() => {
          onProgress?.({
            agentId,
            stage: "downloading",
            message: `Installing ${record.name} v${record.version} via npm`,
            detail: latestLogLine,
            downloadedBytes: 0,
            totalBytes: null,
            percent: null,
            cancellable: true,
          });
        }, 3_000);
        heartbeat.unref();

        try {
          const env = stripHostCredentialEnv(
            await resolveUpdateProcessEnv(process.env, options?.proxy),
          );
          await this.npmInstallRunner({
            agentId,
            agentName: record.name,
            version: record.version,
            packageSpec: pkgSpec,
            installDir,
            env,
            timeoutMs: this.npmInstallTimeoutMs,
            signal: externalSignal,
            onLogLine: (line) => {
              latestLogLine = line;
              onProgress?.({
                agentId,
                stage: "downloading",
                message: `Installing ${record.name} v${record.version} via npm`,
                detail: line,
                downloadedBytes: 0,
                totalBytes: null,
                percent: null,
                cancellable: true,
              });
            },
          });

          assertNotCancelled();

          onProgress?.({
            agentId,
            stage: "verifying",
            message: `Verifying ${record.name} v${record.version} binary`,
            detail: null,
            downloadedBytes: 0,
            totalBytes: null,
            percent: 100,
            cancellable: false,
          });

          const entry = await resolveInstalledNpmEntrypoint(installDir, pkgName);
          if (!entry) {
            throw new VaelError(
              "INTERNAL_ERROR",
              `Installed npm package '${pkgSpec}' for '${agentId}' did not expose a runnable binary entrypoint`,
              { agentId, packageSpec: pkgSpec },
            );
          }

          await makeExecutable(entry.entryPath);
          const marker: ManagedNpmInstallMarker = {
            packageSpec: pkgSpec,
            packageName: pkgName,
            version: record.version,
            entryPath: entry.entryPath,
            isNodeScript: entry.isNodeScript,
          };
          await writeFile(
            path.join(installDir, MANAGED_NPM_MARKER_FILE),
            JSON.stringify(marker, null, 2),
            "utf8",
          );
          await purgeNpxCacheForPackage(pkgSpec).catch(() => {});
          await this.pruneOldInstalledVersions(this.npmDir, agentId, record.version);

          onProgress?.({
            agentId,
            stage: "completed",
            message: `Installed ${record.name} v${record.version}`,
            downloadedBytes: 0,
            totalBytes: null,
            percent: 100,
            cancellable: false,
          });

          return {
            agentId,
            version: record.version,
            platform: platKey,
            installDir,
            binaryPath: entry.entryPath,
            sha256Verified: false,
          };
        } catch (err) {
          await rm(installDir, { recursive: true, force: true }).catch(() => {});
          if (externalSignal?.aborted) {
            throw new VaelError("INTERNAL_ERROR", `Installation cancelled for '${agentId}'`, {
              reason: "cancelled",
              agentId,
            });
          }
          throw err;
        } finally {
          clearInterval(heartbeat);
        }
      }
      throw new VaelError(
        "VALIDATION_ERROR",
        `Agent '${agentId}' does not provide a binary archive for platform '${platKey}'`,
      );
    }

    const { installDir, binaryPath } = this.getInstalledBinaryPath(
      agentId,
      record.version,
      binEntry.cmd,
    );

    const fmtMb = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

    onProgress?.({
      agentId,
      stage: "downloading",
      message: `Downloading ${record.name} v${record.version}`,
      detail: "Connecting to download server...",
      downloadedBytes: 0,
      totalBytes: null,
      percent: 0,
      bytesPerSec: null,
      stalled: false,
      stallDeadlineAt: null,
      cancellable: true,
    });

    const controller = new AbortController();
    let abortReason: "connect_timeout" | "stall_timeout" | "cancelled" | null = null;
    const onExternalAbort = () => {
      abortReason = "cancelled";
      controller.abort();
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        onExternalAbort();
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    let connectTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      abortReason = "connect_timeout";
      controller.abort();
    }, this.connectTimeoutMs);
    connectTimer.unref();

    let stallInterval: ReturnType<typeof setInterval> | null = null;
    let downloadedBytes = 0;
    let totalBytes: number | null = null;

    const cleanupDownloadWatchers = () => {
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      if (stallInterval) {
        clearInterval(stallInterval);
        stallInterval = null;
      }
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    };

    const raceWithAbort = <T>(promise: Promise<T>): Promise<T> => {
      if (controller.signal.aborted) {
        return Promise.reject(new Error("Download aborted"));
      }
      return new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(new Error("Download aborted"));
        controller.signal.addEventListener("abort", onAbort, { once: true });
        promise.then(
          (val) => {
            controller.signal.removeEventListener("abort", onAbort);
            resolve(val);
          },
          (err) => {
            controller.signal.removeEventListener("abort", onAbort);
            reject(err);
          },
        );
      });
    };

    let archiveBytes: Buffer;
    try {
      const res = await fetchWithProxy(binEntry.archive, {
        signal: controller.signal,
        proxy: options?.proxy,
      });
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      if (!res.ok) {
        throw new VaelError(
          "INTERNAL_ERROR",
          `Failed to download archive for '${agentId}': HTTP ${res.status}`,
        );
      }

      const contentLengthHeader = res.headers.get("content-length");
      totalBytes =
        contentLengthHeader &&
        Number.isFinite(Number(contentLengthHeader)) &&
        Number(contentLengthHeader) > 0
          ? Number(contentLengthHeader)
          : null;

      let lastProgressAt = Date.now();
      let wasStalled = false;
      const speedSamples: Array<{ at: number; bytes: number }> = [];

      const computeBytesPerSec = (now: number): number | null => {
        const cutoff = now - 3_000;
        while (speedSamples.length > 0 && (speedSamples[0]?.at ?? 0) < cutoff) {
          speedSamples.shift();
        }
        if (speedSamples.length === 0) return null;
        let sum = 0;
        for (const s of speedSamples) sum += s.bytes;
        const spanMs = Math.max(250, now - (speedSamples[0]?.at ?? now));
        return Math.round((sum / spanMs) * 1_000);
      };

      const computePercent = (): number | null =>
        totalBytes && totalBytes > 0
          ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100))
          : null;

      // Stall watchdog: only counts down when zero forward bytes arrive.
      stallInterval = setInterval(() => {
        if (controller.signal.aborted) return;
        const now = Date.now();
        const idleMs = now - lastProgressAt;
        if (idleMs >= this.stallTimeoutMs) {
          abortReason = "stall_timeout";
          controller.abort();
          return;
        }
        if (idleMs >= this.stallGraceMs) {
          wasStalled = true;
          const remainingSec = Math.max(1, Math.ceil((this.stallTimeoutMs - idleMs) / 1_000));
          onProgress?.({
            agentId,
            stage: "downloading",
            message: `Transfer stalled — ${record.name} v${record.version}`,
            detail: `No data received for ${Math.floor(idleMs / 1_000)}s · timing out in ${remainingSec}s unless transfer resumes`,
            downloadedBytes,
            totalBytes,
            percent: computePercent(),
            bytesPerSec: 0,
            stalled: true,
            stalledForMs: idleMs,
            stallDeadlineAt: lastProgressAt + this.stallTimeoutMs,
            cancellable: true,
          });
        }
      }, this.stallCheckIntervalMs);
      stallInterval.unref();

      if (res.body) {
        const reader = res.body.getReader();
        const chunks: Uint8Array[] = [];
        let lastReportAt = 0;

        try {
          while (true) {
            const { done, value } = await raceWithAbort(reader.read());
            if (done) break;
            if (value && value.byteLength > 0) {
              const now = Date.now();
              chunks.push(value);
              downloadedBytes += value.byteLength;
              lastProgressAt = now;
              speedSamples.push({ at: now, bytes: value.byteLength });
              const recoveredFromStall = wasStalled;
              wasStalled = false;

              if (recoveredFromStall || now - lastReportAt >= 150) {
                lastReportAt = now;
                onProgress?.({
                  agentId,
                  stage: "downloading",
                  message: `Downloading ${record.name} v${record.version}`,
                  detail: null,
                  downloadedBytes,
                  totalBytes,
                  percent: computePercent(),
                  bytesPerSec: computeBytesPerSec(now),
                  stalled: false,
                  stalledForMs: 0,
                  stallDeadlineAt: null,
                  cancellable: true,
                });
              }
            }
          }
        } finally {
          void reader.cancel().catch(() => {});
        }
        archiveBytes = Buffer.concat(chunks);
      } else {
        archiveBytes = Buffer.from(await raceWithAbort(res.arrayBuffer()));
        downloadedBytes = archiveBytes.byteLength;
      }
    } catch (err) {
      cleanupDownloadWatchers();
      if (abortReason === "cancelled" || externalSignal?.aborted) {
        throw new VaelError("INTERNAL_ERROR", `Installation cancelled for '${agentId}'`, {
          reason: "cancelled",
          agentId,
        });
      }
      if (abortReason === "connect_timeout") {
        throw new VaelError(
          "INTERNAL_ERROR",
          `Download timed out waiting for server response (${Math.round(this.connectTimeoutMs / 1_000)}s)`,
          { reason: "connect_timeout", agentId },
        );
      }
      if (abortReason === "stall_timeout") {
        const atPos =
          downloadedBytes > 0
            ? ` at ${fmtMb(downloadedBytes)}${totalBytes ? ` / ${fmtMb(totalBytes)}` : ""}`
            : "";
        throw new VaelError(
          "INTERNAL_ERROR",
          `Download stalled — no data received for ${Math.round(this.stallTimeoutMs / 1_000)}s${atPos}`,
          {
            reason: "stall_timeout",
            agentId,
            downloadedBytes,
            totalBytes,
            stallTimeoutMs: this.stallTimeoutMs,
          },
        );
      }
      if (err instanceof VaelError) throw err;
      throw new VaelError(
        "INTERNAL_ERROR",
        `Download failed for '${agentId}': ${err instanceof Error ? err.message : String(err)}`,
        { agentId },
      );
    } finally {
      cleanupDownloadWatchers();
    }

    assertNotCancelled();

    onProgress?.({
      agentId,
      stage: "verifying",
      message: `Verifying SHA-256 checksum (${fmtMb(archiveBytes.byteLength)})`,
      detail: null,
      downloadedBytes: archiveBytes.byteLength,
      totalBytes: totalBytes ?? archiveBytes.byteLength,
      percent: 100,
      bytesPerSec: null,
      stalled: false,
      stallDeadlineAt: null,
      cancellable: false,
    });

    // Verify SHA-256 checksum when provided by registry
    let sha256Verified = false;
    if (binEntry.sha256) {
      const actualHash = crypto.createHash("sha256").update(archiveBytes).digest("hex");
      if (actualHash.toLowerCase() !== binEntry.sha256.toLowerCase()) {
        throw new VaelError(
          "VALIDATION_ERROR",
          `SHA-256 mismatch for '${agentId}': expected ${binEntry.sha256}, got ${actualHash}`,
          { agentId, expected: binEntry.sha256, actual: actualHash },
        );
      }
      sha256Verified = true;
    }

    assertNotCancelled();

    const artifactFormat = detectDownloadedArtifactFormat(
      archiveBytes,
      binEntry.archive,
      binEntry.cmd,
    );

    onProgress?.({
      agentId,
      stage: "extracting",
      message:
        artifactFormat === "raw-binary"
          ? `Installing ${record.name} v${record.version}`
          : `Extracting ${record.name} v${record.version}`,
      detail: null,
      downloadedBytes: archiveBytes.byteLength,
      totalBytes: totalBytes ?? archiveBytes.byteLength,
      percent: 100,
      bytesPerSec: null,
      stalled: false,
      stallDeadlineAt: null,
      cancellable: true,
    });

    await rm(installDir, { recursive: true, force: true });
    await mkdir(installDir, { recursive: true });

    if (artifactFormat === "raw-binary") {
      const resolvedInstallDir = path.resolve(installDir);
      const isInsideInstallDir =
        binaryPath === resolvedInstallDir ||
        binaryPath.startsWith(`${resolvedInstallDir}${path.sep}`);
      if (!isInsideInstallDir) {
        await rm(installDir, { recursive: true, force: true }).catch(() => {});
        throw new VaelError(
          "VALIDATION_ERROR",
          `Invalid binary target path '${binEntry.cmd}' for '${agentId}'`,
        );
      }
      try {
        await mkdir(path.dirname(binaryPath), { recursive: true });
        await writeFile(binaryPath, archiveBytes);
        await makeExecutable(binaryPath);
      } catch (err) {
        await rm(installDir, { recursive: true, force: true }).catch(() => {});
        throw err;
      }
    } else {
      const archiveFilename =
        artifactFormat === "zip"
          ? "__archive.zip"
          : artifactFormat === "tar.bz2"
            ? "__archive.tar.bz2"
            : artifactFormat === "tar.xz"
              ? "__archive.tar.xz"
              : "__archive.tar.gz";
      const tmpArchivePath = path.join(installDir, archiveFilename);
      await writeFile(tmpArchivePath, archiveBytes);

      // Emit gentle heartbeats during large archive extraction so remote-node RPC idle timers stay alive.
      const extractHeartbeat = setInterval(() => {
        onProgress?.({
          agentId,
          stage: "extracting",
          message: `Extracting ${record.name} v${record.version}`,
          detail: "Unpacking archive files...",
          downloadedBytes: archiveBytes.byteLength,
          totalBytes: totalBytes ?? archiveBytes.byteLength,
          percent: 100,
          bytesPerSec: null,
          stalled: false,
          stallDeadlineAt: null,
          cancellable: true,
        });
      }, 3_000);
      extractHeartbeat.unref();

      try {
        await extractArchive(tmpArchivePath, installDir, {
          timeoutMs: this.extractTimeoutMs,
          signal: externalSignal,
        });
      } catch (err) {
        await rm(installDir, { recursive: true, force: true }).catch(() => {});
        if (externalSignal?.aborted) {
          throw new VaelError("INTERNAL_ERROR", `Installation cancelled for '${agentId}'`, {
            reason: "cancelled",
            agentId,
          });
        }
        throw err;
      } finally {
        clearInterval(extractHeartbeat);
        await rm(tmpArchivePath, { force: true });
      }

      if (!(await fileExists(binaryPath))) {
        await rm(installDir, { recursive: true, force: true }).catch(() => {});
        throw new VaelError(
          "INTERNAL_ERROR",
          `Extracted archive for '${agentId}' did not contain expected binary '${binEntry.cmd}'`,
        );
      }
      await makeExecutable(binaryPath);
    }

    await this.pruneOldInstalledVersions(this.binDir, agentId, record.version);

    return {
      agentId,
      version: record.version,
      platform: platKey,
      installDir,
      binaryPath,
      sha256Verified,
    };
  }

  async resolveLaunchSpec(
    agentId: string,
    overrides?: { commandOverride?: string | null; argsOverride?: string[] | null },
  ): Promise<ResolvedAcpLaunchSpec> {
    if (overrides?.commandOverride) {
      return {
        agentId,
        command: overrides.commandOverride,
        args: overrides.argsOverride ?? [],
        env: {},
      };
    }

    const [reg, custom] = await Promise.all([this.getRegistry(), this.loadCustomAgents()]);
    const record = custom.find((a) => a.id === agentId) ?? reg.agents.find((a) => a.id === agentId);

    if (!record) {
      throw new VaelError(
        "NOT_FOUND",
        `ACP agent '${agentId}' not found in registry or custom.json`,
      );
    }

    const dist = record.distribution ?? {};

    // 1. Custom direct command override
    if (dist.command) {
      return {
        agentId,
        command: dist.command.cmd,
        args: overrides?.argsOverride ?? dist.command.args ?? [],
        env: dist.command.env ?? {},
      };
    }

    // 2. Installed platform binary (fast native startup, with semver fallback to previously installed version)
    const platKey = currentAcpPlatformKey();
    const binEntry = dist.binary?.[platKey];
    if (binEntry) {
      const found = await this.findInstalledBinaryPath(agentId, record.version, binEntry.cmd);
      if (found) {
        return {
          agentId,
          command: found.binaryPath,
          args: overrides?.argsOverride ?? binEntry.args ?? [],
          env: {},
        };
      }
    }

    // 3. Managed pre-installed npm package (zero npx/cmd.exe startup overhead), falling back to npx
    if (dist.npx) {
      const foundNpm = await this.findInstalledNpmPackage(agentId, record.version);
      if (foundNpm) {
        const extraArgs = overrides?.argsOverride ?? dist.npx.args ?? [];
        if (foundNpm.isNodeScript) {
          return {
            agentId,
            command: process.execPath,
            args: [foundNpm.entryPath, ...extraArgs],
            env: {},
          };
        }
        return {
          agentId,
          command: foundNpm.entryPath,
          args: extraArgs,
          env: {},
        };
      }
      return {
        agentId,
        command: "npx",
        args: overrides?.argsOverride ?? ["-y", dist.npx.package, ...(dist.npx.args ?? [])],
        env: {},
      };
    }

    // 4. uvx distribution
    if (dist.uvx) {
      return {
        agentId,
        command: "uvx",
        args: overrides?.argsOverride ?? [dist.uvx.package, ...(dist.uvx.args ?? [])],
        env: {},
      };
    }

    // 5. Binary-only agent not yet installed
    if (binEntry) {
      throw new VaelError(
        "NOT_FOUND",
        `Agent '${agentId}' binary is not installed yet. Call installAgent('${agentId}') first.`,
        { agentId, platform: platKey, archive: binEntry.archive, reason: "not_installed" },
      );
    }

    throw new VaelError(
      "VALIDATION_ERROR",
      `Agent '${agentId}' has no supported distribution for platform '${platKey}'`,
    );
  }
}
