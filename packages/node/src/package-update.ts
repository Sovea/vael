import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BRAND,
  isValidUpdateVersionTarget,
  mergeNoProxyList,
  NODE_CAPABILITIES,
  type NodeCapability,
  type NodeProxyConfig,
  PROXY_ENV_KEYS,
  readBrandEnv,
  resolveEffectiveRegistry,
  selectLatestVersionFromDistTags,
  type UpdateStrategy,
  VaelError,
} from "@vael/shared";
import { controlIpcDescriptorPath, controlIpcEndpoint } from "./control-ipc.js";
import {
  type ExecManagedFn,
  execManaged,
  quoteWindowsShellArg,
  resolveSpawnInvocation,
} from "./platform/exec.js";
import {
  augmentRuntimeToolchainEnvSync,
  resolveRuntimeToolchainEnv,
} from "./platform/toolchain-env.js";
import { fetchWithProxy } from "./providers/acp/proxy-fetch.js";

export interface RuntimePackageMetadata {
  packageName: string;
  currentVersion: string;
  publishRegistry: string | null;
  registryUrl: string;
  isPrivate: boolean;
  updateStrategy: UpdateStrategy;
  packageDir: string;
}

interface RawPackageJson {
  name?: unknown;
  version?: unknown;
  private?: unknown;
  publishConfig?: {
    registry?: unknown;
  };
}

function detectInstallStrategy(
  packageDir: string,
  isPrivate: boolean,
  env: NodeJS.ProcessEnv,
): UpdateStrategy {
  const envOverride = readBrandEnv("UPDATE_STRATEGY", env)?.trim().toLowerCase();
  if (envOverride === "npm" || envOverride === "pnpm" || envOverride === "manual") {
    return envOverride;
  }
  if (isPrivate) {
    return "manual";
  }
  const normalized = packageDir.replace(/\\/g, "/");
  const pnpmHome = env.PNPM_HOME?.replace(/\\/g, "/");
  if (
    (pnpmHome && normalized.startsWith(pnpmHome)) ||
    normalized.includes("/pnpm/global/") ||
    normalized.includes("/.pnpm/") ||
    normalized.includes("/pnpm-global/")
  ) {
    return "pnpm";
  }
  if (normalized.includes("/node_modules/")) {
    return "npm";
  }
  return "manual";
}

function findRuntimePackageJson(startDir: string): { path: string; data: RawPackageJson } | null {
  let dir = path.resolve(startDir);
  let nearest: { path: string; data: RawPackageJson } | null = null;
  for (let i = 0; i < 8; i++) {
    const candidate = path.join(dir, "package.json");
    if (existsSync(candidate)) {
      try {
        const parsed = JSON.parse(readFileSync(candidate, "utf8")) as RawPackageJson;
        if (typeof parsed.name === "string" && typeof parsed.version === "string") {
          if (!nearest) {
            nearest = { path: candidate, data: parsed };
          }
          // When installed inside the single-entry publishable wrapper (`<pkg>/node_modules/@vael/<subpkg>`),
          // prefer the outer wrapper package.json that owns `name`, `version`, and `publishConfig.registry`.
          const normalized = candidate.replace(/\\/g, "/");
          if (!normalized.includes("/node_modules/@vael/")) {
            return { path: candidate, data: parsed };
          }
        }
      } catch {
        // Keep walking up
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return nearest;
}

/**
 * Resolves package name, version, effective npm registry (`VAEL_UPDATE_REGISTRY` >
 * `publishConfig.registry` > `https://registry.npmjs.org`), and update strategy from the
 * running package's `package.json`.
 */
export function readRuntimePackageMetadata(options?: {
  fromModuleUrl?: string;
  env?: NodeJS.ProcessEnv;
}): RuntimePackageMetadata {
  const env = options?.env ?? process.env;
  const startFile = options?.fromModuleUrl
    ? fileURLToPath(options.fromModuleUrl)
    : fileURLToPath(import.meta.url);
  const found = findRuntimePackageJson(path.dirname(startFile));

  const packageName =
    found && typeof found.data.name === "string" ? found.data.name : BRAND.packageName;
  const currentVersion =
    found && typeof found.data.version === "string" ? found.data.version : "0.1.0";
  const publishRegistry =
    found && typeof found.data.publishConfig?.registry === "string"
      ? found.data.publishConfig.registry
      : BRAND.publishRegistry;
  const isPrivate = found ? found.data.private === true : true;
  const packageDir = found ? path.dirname(found.path) : process.cwd();

  const registryUrl = resolveEffectiveRegistry({
    envRegistry: readBrandEnv("UPDATE_REGISTRY", env),
    publishConfigRegistry: publishRegistry,
  });

  const updateStrategy = detectInstallStrategy(packageDir, isPrivate, env);

  return {
    packageName,
    currentVersion,
    publishRegistry,
    registryUrl,
    isPrivate,
    updateStrategy,
    packageDir,
  };
}

let cachedPtyAvailable: boolean | null = null;

/** Checks once whether optional `node-pty` is resolvable in this node's environment. */
export function isNodePtyAvailable(): boolean {
  if (cachedPtyAvailable !== null) return cachedPtyAvailable;
  try {
    const req = createRequire(import.meta.url);
    req.resolve("node-pty");
    cachedPtyAvailable = true;
  } catch {
    cachedPtyAvailable = false;
  }
  return cachedPtyAvailable;
}

/** Computes the capability list advertised by this node build. */
export function detectNodeCapabilities(updateStrategy: UpdateStrategy): NodeCapability[] {
  const caps: NodeCapability[] = [];
  for (const cap of NODE_CAPABILITIES) {
    if (cap === "terminal.pty.v1" && !isNodePtyAvailable()) continue;
    if (cap === "node.self_update.v1" && updateStrategy === "manual") continue;
    caps.push(cap);
  }
  return caps;
}

export type PackageExecFileFn = ExecManagedFn;
export type RegistryFetchFn = typeof fetchWithProxy;

export interface BuildUpdateEnvOptions {
  platform?: NodeJS.Platform;
  execPath?: string;
  extraToolchainEnv?: Record<string, string> | null;
}

export interface ResolveUpdateEnvOptions {
  platform?: NodeJS.Platform;
  execPath?: string;
  probeLoginShell?: () => Promise<Record<string, string>>;
}

function applyProxyToEnv(env: NodeJS.ProcessEnv, proxy?: NodeProxyConfig): NodeJS.ProcessEnv {
  if (!proxy || proxy.mode === "system") {
    const hasSystemProxy = PROXY_ENV_KEYS.some((k) => Boolean(env[k]?.trim()));
    if (hasSystemProxy) {
      const merged = mergeNoProxyList(env.NO_PROXY, env.no_proxy, proxy?.noProxy);
      env.NO_PROXY = merged;
      env.no_proxy = merged;
    }
    return env;
  }
  if (proxy.mode === "direct") {
    for (const k of PROXY_ENV_KEYS) {
      delete env[k];
    }
    return env;
  }
  if (proxy.mode === "custom" && proxy.url) {
    for (const k of PROXY_ENV_KEYS) {
      env[k] = proxy.url;
    }
    const merged = mergeNoProxyList(proxy.noProxy);
    env.NO_PROXY = merged;
    env.no_proxy = merged;
  }
  return env;
}

/**
 * Synchronously produces a child-process environment for npm/pnpm updates and CLI restarts:
 * - Ensures `dirname(process.execPath)` and any cached/provided non-secret toolchain variables
 *   (from `toolchain-env.ts`) are merged into `env`.
 * - Applies the node's configured outbound proxy (`system` / `direct` / `custom` + `NO_PROXY`).
 */
export function buildUpdateProcessEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  proxy?: NodeProxyConfig,
  options?: BuildUpdateEnvOptions,
): NodeJS.ProcessEnv {
  const env = augmentRuntimeToolchainEnvSync(baseEnv, {
    platform: options?.platform,
    execPath: options?.execPath,
    extraToolchainEnv: options?.extraToolchainEnv,
  });
  return applyProxyToEnv(env, proxy);
}

/**
 * Asynchronously resolves a complete update child-process environment, running a one-shot
 * cached POSIX login-shell probe only when running inside a stripped service environment.
 */
export async function resolveUpdateProcessEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  proxy?: NodeProxyConfig,
  options?: ResolveUpdateEnvOptions,
): Promise<NodeJS.ProcessEnv> {
  const env = await resolveRuntimeToolchainEnv({
    baseEnv,
    platform: options?.platform,
    execPath: options?.execPath,
    probeLoginShell: options?.probeLoginShell,
  });
  return applyProxyToEnv(env, proxy);
}

function encodeRegistryPackageName(packageName: string): string {
  const trimmed = packageName.trim();
  if (trimmed.startsWith("@")) {
    return `@${encodeURIComponent(trimmed.slice(1))}`;
  }
  return encodeURIComponent(trimmed);
}

async function queryLatestVersionViaRegistryHttp(options: {
  packageName: string;
  registryUrl: string;
  currentVersion?: string;
  timeoutMs: number;
  proxy?: NodeProxyConfig;
  fetchFn: RegistryFetchFn;
}): Promise<{ ok: true; version: string | null } | { ok: false; status: number | null }> {
  const base = options.registryUrl.trim().replace(/\/+$/, "");
  const url = `${base}/${encodeRegistryPackageName(options.packageName)}`;
  try {
    const res = await options.fetchFn(url, {
      method: "GET",
      headers: {
        Accept: "application/vnd.npm.install-v1+json, application/json",
      },
      signal: AbortSignal.timeout(options.timeoutMs),
      proxy: options.proxy,
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, status: res.status };
    }
    const payload = (await res.json()) as {
      "dist-tags"?: Record<string, unknown>;
      version?: unknown;
    };
    return {
      ok: true,
      version: selectLatestVersionFromDistTags(payload["dist-tags"], {
        currentVersion: options.currentVersion,
        fallbackVersion: payload.version,
      }),
    };
  } catch {
    return { ok: false, status: null };
  }
}

/**
 * Queries the latest published version of a package from the configured npm registry:
 * 1. Primary (tool-agnostic, zero-subprocess): queries the npm registry HTTP API directly
 *    via `fetchWithProxy` (abbreviated packument `dist-tags`), avoiding `spawn ENOENT`
 *    even in stripped service environments.
 * 2. Fallback: falls back to the local package manager CLI (`pnpm`/`npm`) when direct HTTP
 *    fails (e.g. private registry requiring `.npmrc` auth tokens or custom enterprise CAs).
 */
export async function queryLatestPackageVersion(options: {
  packageName: string;
  registryUrl: string;
  updateStrategy: UpdateStrategy;
  currentVersion?: string;
  timeoutMs?: number;
  proxy?: NodeProxyConfig;
  fetchFn?: RegistryFetchFn;
  execFileFn?: PackageExecFileFn;
  probeLoginShell?: () => Promise<Record<string, string>>;
}): Promise<string | null> {
  const timeoutMs = options.timeoutMs ?? 12_000;

  if (options.fetchFn || !options.execFileFn) {
    const httpRes = await queryLatestVersionViaRegistryHttp({
      packageName: options.packageName,
      registryUrl: options.registryUrl,
      currentVersion: options.currentVersion,
      timeoutMs,
      proxy: options.proxy,
      fetchFn: options.fetchFn ?? fetchWithProxy,
    });
    if (httpRes.ok) {
      return httpRes.version;
    }
  }

  const pm: "npm" | "pnpm" = options.updateStrategy === "pnpm" ? "pnpm" : "npm";
  const args = [
    "view",
    options.packageName,
    "dist-tags",
    "--registry",
    options.registryUrl,
    "--json",
  ];
  const env = await resolveUpdateProcessEnv(process.env, options.proxy, {
    probeLoginShell: options.probeLoginShell,
  });
  const { stdout } = await execManaged(
    pm,
    args,
    {
      timeout: timeoutMs,
      maxBuffer: 512 * 1024,
      env,
    },
    options.execFileFn,
  );
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  const parsed = JSON.parse(trimmed) as unknown;
  if (typeof parsed === "string") return parsed.trim() || null;
  if (parsed && typeof parsed === "object") {
    return selectLatestVersionFromDistTags(parsed as Record<string, unknown>, {
      currentVersion: options.currentVersion,
    });
  }
  return null;
}

/**
 * Installs a validated package version globally via npm or pnpm against the resolved registry.
 */
export async function installGlobalPackageVersion(options: {
  packageName: string;
  targetVersion: string;
  registryUrl: string;
  updateStrategy: "npm" | "pnpm";
  timeoutMs?: number;
  proxy?: NodeProxyConfig;
  execFileFn?: PackageExecFileFn;
  probeLoginShell?: () => Promise<Record<string, string>>;
}): Promise<void> {
  if (!isValidUpdateVersionTarget(options.targetVersion)) {
    throw new VaelError(
      "VALIDATION_ERROR",
      `Invalid update target version '${options.targetVersion}'`,
    );
  }
  const spec = `${options.packageName}@${options.targetVersion.trim()}`;
  const args =
    options.updateStrategy === "pnpm"
      ? ["add", "-g", spec, "--registry", options.registryUrl]
      : ["install", "-g", spec, "--registry", options.registryUrl];

  const env = await resolveUpdateProcessEnv(process.env, options.proxy, {
    probeLoginShell: options.probeLoginShell,
  });
  await execManaged(
    options.updateStrategy,
    args,
    {
      timeout: options.timeoutMs ?? 180_000,
      maxBuffer: 4 * 1024 * 1024,
      env,
    },
    options.execFileFn,
  );
}

export interface ParsedRestartCliResult {
  restarted: true;
  pid: number | null;
  appVersion: string | null;
  ready: boolean;
  backend: string | null;
}

/**
 * Parses and validates the JSON payload printed by `<cli> --json <daemon|node> restart`.
 * Rejects silent exit-0 no-ops (empty stdout) and malformed responses so broken CLI builds
 * never look like a successful restart.
 */
export function parseRestartCliJsonOutput(stdout: string, label: string): ParsedRestartCliResult {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new Error(
      `${label} exited with code 0 but produced no output (the newly installed CLI may have failed to execute).`,
    );
  }

  let parsed: unknown = null;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const lastBrace = trimmed.lastIndexOf("\n{");
    if (lastBrace >= 0) {
      try {
        parsed = JSON.parse(trimmed.slice(lastBrace + 1));
      } catch {
        parsed = null;
      }
    }
  }

  if (!parsed || typeof parsed !== "object") {
    throw new Error(
      `${label} did not return valid JSON restart confirmation (stdout: ${trimmed.slice(-300)}).`,
    );
  }

  const rec = parsed as Record<string, unknown>;
  if (rec.restarted !== true) {
    throw new Error(
      `${label} did not confirm restart (expected restarted=true, got ${JSON.stringify(rec.restarted)}).`,
    );
  }

  return {
    restarted: true,
    pid: typeof rec.pid === "number" && Number.isFinite(rec.pid) ? rec.pid : null,
    appVersion:
      typeof rec.appVersion === "string" && rec.appVersion.trim() ? rec.appVersion.trim() : null,
    ready: rec.ready === true,
    backend: typeof rec.backend === "string" ? rec.backend : null,
  };
}

export interface DetachedPackageUpdaterOptions {
  kind: "daemon" | "node";
  packageName: string;
  targetVersion: string;
  registryUrl: string;
  updateStrategy: "npm" | "pnpm";
  dataDir: string;
  coLocatedNodeDataDir?: string | null;
  delayMs?: number;
  proxy?: NodeProxyConfig;
}

/**
 * Builds the self-contained Node helper script executed by `spawnDetachedPackageUpdater`.
 * Exported for deterministic unit testing.
 */
export function buildDetachedUpdaterHelperScript(
  options: DetachedPackageUpdaterOptions & {
    childEnv: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
  },
): string {
  const platform = options.platform ?? process.platform;
  const spec = `${options.packageName}@${options.targetVersion.trim()}`;
  const rawInstallArgs =
    options.updateStrategy === "pnpm"
      ? ["add", "-g", spec, "--registry", options.registryUrl]
      : ["install", "-g", spec, "--registry", options.registryUrl];
  const pmInvocation = resolveSpawnInvocation(options.updateStrategy, rawInstallArgs, {
    platform,
    env: options.childEnv,
  });
  const resolvedDataDir = path.resolve(options.dataDir);
  const restartInvocation = resolveSpawnInvocation(
    BRAND.cli,
    ["--json", options.kind, "restart", "--data-dir", resolvedDataDir],
    { platform, extraWinShims: [BRAND.cli], env: options.childEnv },
  );
  const stopInvocation = resolveSpawnInvocation(
    BRAND.cli,
    [options.kind, "stop", "--data-dir", resolvedDataDir],
    { platform, extraWinShims: [BRAND.cli], env: options.childEnv },
  );
  const startInvocation = resolveSpawnInvocation(
    BRAND.cli,
    [options.kind, "start", "--data-dir", resolvedDataDir],
    { platform, extraWinShims: [BRAND.cli], env: options.childEnv },
  );

  const fmtInvocation = (inv: { command: string; args: string[]; shell: boolean }) => ({
    command: inv.shell && platform === "win32" ? quoteWindowsShellArg(inv.command) : inv.command,
    args: inv.shell && platform === "win32" ? inv.args.map(quoteWindowsShellArg) : inv.args,
    shell: inv.shell,
  });

  const pmRun = fmtInvocation(pmInvocation);
  const restartRun = fmtInvocation(restartInvocation);
  const stopRun = fmtInvocation(stopInvocation);
  const startRun = fmtInvocation(startInvocation);
  const primaryIpcEndpoint = controlIpcEndpoint(options.kind, resolvedDataDir, { platform });
  const primaryIpcDescriptor =
    platform === "win32"
      ? controlIpcDescriptorPath(options.kind, resolvedDataDir, { platform })
      : null;

  const resolvedCoLocatedNodeDir =
    options.kind === "daemon" && options.coLocatedNodeDataDir
      ? path.resolve(options.coLocatedNodeDataDir)
      : null;
  const coLocatedNode = resolvedCoLocatedNodeDir
    ? {
        dataDir: resolvedCoLocatedNodeDir,
        ipcEndpoint: controlIpcEndpoint("node", resolvedCoLocatedNodeDir, { platform }),
        ipcDescriptor:
          platform === "win32"
            ? controlIpcDescriptorPath("node", resolvedCoLocatedNodeDir, { platform })
            : null,
        restartRun: fmtInvocation(
          resolveSpawnInvocation(
            BRAND.cli,
            ["--json", "node", "restart", "--wait-idle", "--data-dir", resolvedCoLocatedNodeDir],
            { platform, extraWinShims: [BRAND.cli], env: options.childEnv },
          ),
        ),
        stopRun: fmtInvocation(
          resolveSpawnInvocation(
            BRAND.cli,
            ["node", "stop", "--data-dir", resolvedCoLocatedNodeDir],
            { platform, extraWinShims: [BRAND.cli], env: options.childEnv },
          ),
        ),
        startRun: fmtInvocation(
          resolveSpawnInvocation(
            BRAND.cli,
            ["node", "start", "--data-dir", resolvedCoLocatedNodeDir],
            { platform, extraWinShims: [BRAND.cli], env: options.childEnv },
          ),
        ),
      }
    : null;

  const stopBeforeInstall = platform === "win32" && options.updateStrategy === "npm";
  const updaterLogPath = path.join(resolvedDataDir, "updater.log");
  const delayMs = options.delayMs ?? 400;

  return `
    const fs = require("node:fs");
    const net = require("node:net");
    const path = require("node:path");
    const { execFileSync } = require("node:child_process");
    const logPath = ${JSON.stringify(updaterLogPath)};
    const log = (msg) => {
      try {
        fs.mkdirSync(path.dirname(logPath), { recursive: true });
        fs.appendFileSync(logPath, "[" + new Date().toISOString() + "] " + msg + "\\n");
      } catch {}
    };
    const sendIpcRaw = (target, payload) => new Promise((resolve) => {
      let settled = false;
      let buf = "";
      const finish = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { sock.destroy(); } catch {}
        resolve(val);
      };
      const sock = typeof target === "string" ? net.createConnection(target) : net.createConnection(target.port, target.host);
      const timer = setTimeout(() => finish(null), 2000);
      sock.once("connect", () => {
        sock.write(JSON.stringify(payload) + "\\n", "utf8");
      });
      sock.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        const nl = buf.indexOf("\\n");
        if (nl >= 0) {
          try { finish(JSON.parse(buf.slice(0, nl).trim())); } catch { finish(null); }
        }
      });
      sock.once("end", () => {
        if (!settled && buf.trim()) {
          try { finish(JSON.parse(buf.trim())); return; } catch {}
        }
        finish(null);
      });
      sock.once("error", () => finish(null));
    });
    const sendIpc = async (endpoint, payload, descriptorPath) => {
      if (descriptorPath) {
        try {
          const desc = JSON.parse(fs.readFileSync(descriptorPath, "utf8"));
          if (desc && desc.transport === "tcp" && desc.host === "127.0.0.1" && Number.isInteger(desc.port) && desc.port > 0 && typeof desc.token === "string") {
            const tcpRes = await sendIpcRaw({ host: "127.0.0.1", port: desc.port }, { ...payload, token: desc.token });
            if (tcpRes) return tcpRes;
          }
        } catch {}
      }
      return await sendIpcRaw(endpoint, payload);
    };
    const parseRestartJson = (label, rawOut) => {
      const trimmed = String(rawOut || "").trim();
      if (!trimmed) {
        throw new Error(label + " exited with code 0 but produced no output (silent CLI no-op).");
      }
      let parsed = null;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        const idx = trimmed.lastIndexOf("\\n{");
        if (idx >= 0) {
          try { parsed = JSON.parse(trimmed.slice(idx + 1)); } catch {}
        }
      }
      if (!parsed || typeof parsed !== "object" || parsed.restarted !== true) {
        throw new Error(label + " did not confirm restart via JSON output: " + trimmed.slice(-300));
      }
      return parsed;
    };
    const run = (label, inv) => {
      log("Running " + label + ": " + inv.command + " " + inv.args.join(" "));
      const out = execFileSync(inv.command, inv.args, {
        encoding: "utf8",
        windowsHide: true,
        shell: inv.shell,
        stdio: ["ignore", "pipe", "pipe"],
      });
      if (out && out.trim()) log(label + " stdout: " + out.trim().slice(-2000));
      return out;
    };
    setTimeout(async () => {
      const coLocated = ${JSON.stringify(coLocatedNode)};
      let stoppedBeforeInstall = false;
      let stoppedCoLocatedBeforeInstall = false;
      let coLocatedRunning = false;
      try {
        if (coLocated) {
          const st = await sendIpc(coLocated.ipcEndpoint, { action: "status" }, coLocated.ipcDescriptor);
          coLocatedRunning = Boolean(st && st.ok);
        }
        if (${JSON.stringify(stopBeforeInstall)}) {
          try {
            run("pre-install-stop", ${JSON.stringify(stopRun)});
            stoppedBeforeInstall = true;
          } catch (stopErr) {
            log("pre-install-stop warning: " + (stopErr && stopErr.message ? stopErr.message : String(stopErr)));
          }
          if (coLocated && coLocatedRunning) {
            try {
              run("pre-install-stop-node", coLocated.stopRun);
              stoppedCoLocatedBeforeInstall = true;
            } catch (stopErr) {
              log("pre-install-stop-node warning: " + (stopErr && stopErr.message ? stopErr.message : String(stopErr)));
            }
          }
        }
        run("install", ${JSON.stringify(pmRun)});
        const restartOut = run("restart", ${JSON.stringify(restartRun)});
        const restartInfo = parseRestartJson("restart", restartOut);
        log("Primary restart verified: pid=" + (restartInfo.pid ?? "?") + ", version=" + (restartInfo.appVersion ?? "?"));

        if (coLocated && coLocatedRunning) {
          try {
            const nodeOut = run("restart-co-located-node", coLocated.restartRun);
            const nodeInfo = parseRestartJson("restart-co-located-node", nodeOut);
            log("Co-located node restart verified: pid=" + (nodeInfo.pid ?? "?") + ", version=" + (nodeInfo.appVersion ?? "?"));
          } catch (nodeErr) {
            const nStderr = nodeErr && nodeErr.stderr ? String(nodeErr.stderr).trim() : "";
            log("Co-located node restart failed: " + (nodeErr && nodeErr.message ? nodeErr.message : String(nodeErr)) + (nStderr ? " | stderr: " + nStderr.slice(-2000) : ""));
            if (stoppedCoLocatedBeforeInstall) {
              try { run("recovery-start-node", coLocated.startRun); } catch {}
            } else {
              await sendIpc(coLocated.ipcEndpoint, { action: "undrain" }, coLocated.ipcDescriptor);
            }
          }
        }
        log("Update completed successfully.");
      } catch (err) {
        const stderr = err && err.stderr ? String(err.stderr).trim() : "";
        log("Update failed: " + (err && err.message ? err.message : String(err)) + (stderr ? " | stderr: " + stderr.slice(-2000) : ""));
        if (stoppedBeforeInstall) {
          try {
            run("recovery-start", ${JSON.stringify(startRun)});
          } catch (recErr) {
            log("Recovery start failed: " + (recErr && recErr.message ? recErr.message : String(recErr)));
          }
        } else {
          const undrainRes = await sendIpc(${JSON.stringify(primaryIpcEndpoint)}, { action: "undrain" }, ${JSON.stringify(primaryIpcDescriptor)});
          if (undrainRes && undrainRes.ok) {
            log("Cleared draining state on existing process after update failure.");
          }
        }
        if (coLocated && stoppedCoLocatedBeforeInstall) {
          try { run("recovery-start-node", coLocated.startRun); } catch {}
        }
        process.exitCode = 1;
      }
    }, ${delayMs});
  `;
}

/**
 * Spawns a detached background helper that installs the requested version, verifies the
 * restarted service via structured `--json` output, optionally restarts a co-located node
 * with `--wait-idle`, and clears draining on failure so no service is ever left wedged.
 */
export function spawnDetachedPackageUpdater(options: DetachedPackageUpdaterOptions): void {
  if (!isValidUpdateVersionTarget(options.targetVersion)) {
    throw new VaelError(
      "VALIDATION_ERROR",
      `Invalid update target version '${options.targetVersion}'`,
    );
  }
  const childEnv = buildUpdateProcessEnv(process.env, options.proxy);
  const helperScript = buildDetachedUpdaterHelperScript({
    ...options,
    childEnv,
  });

  const child = spawn(process.execPath, ["-e", helperScript], {
    detached: true,
    windowsHide: true,
    stdio: "ignore",
    env: childEnv,
  });
  child.unref();
}
