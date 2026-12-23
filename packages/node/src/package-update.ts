import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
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
  type UpdateStrategy,
  VaelError,
} from "@vael/shared";

const execFileAsync = promisify(execFile);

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

function packageManagerBinary(strategy: "npm" | "pnpm"): string {
  const base = strategy === "pnpm" ? "pnpm" : "npm";
  return process.platform === "win32" ? `${base}.cmd` : base;
}

export type PackageExecFileFn = (
  file: string,
  args: string[],
  options: { timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv; shell?: boolean },
) => Promise<{ stdout: string; stderr: string }>;

function formatPackageManagerError(bin: string, args: string[], err: unknown): Error {
  let stderr = "";
  let stdout = "";
  let message = String(err);
  if (typeof err === "object" && err !== null) {
    const rec = err as { stderr?: unknown; stdout?: unknown; message?: unknown };
    if (typeof rec.stderr === "string") stderr = rec.stderr.trim();
    if (typeof rec.stdout === "string") stdout = rec.stdout.trim();
    if (typeof rec.message === "string") message = rec.message.trim();
  }
  const detail = stderr || stdout;
  const cmdSummary = `${bin} ${args.join(" ")}`;
  if (detail) {
    return new Error(`Command failed: ${cmdSummary}\n${detail}`, { cause: err });
  }
  return new Error(message || `Command failed: ${cmdSummary}`, { cause: err });
}

/**
 * Produces a child-process environment for npm/pnpm update checks and global installs,
 * applying the node's configured outbound proxy (or clearing inherited proxy env in direct mode).
 */
export function buildUpdateProcessEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  proxy?: NodeProxyConfig,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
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
 * Queries the configured npm registry via the local package manager so user `.npmrc` auth
 * tokens, scoped registries, proxies, and enterprise CAs are respected automatically.
 */
export async function queryLatestPackageVersion(options: {
  packageName: string;
  registryUrl: string;
  updateStrategy: UpdateStrategy;
  timeoutMs?: number;
  proxy?: NodeProxyConfig;
  execFileFn?: PackageExecFileFn;
}): Promise<string | null> {
  const pm: "npm" | "pnpm" = options.updateStrategy === "pnpm" ? "pnpm" : "npm";
  const bin = packageManagerBinary(pm);
  const args = [
    "view",
    options.packageName,
    "dist-tags",
    "--registry",
    options.registryUrl,
    "--json",
  ];
  const runExec: PackageExecFileFn =
    options.execFileFn ??
    ((file, execArgs, execOpts) =>
      execFileAsync(file, execArgs, { ...execOpts, encoding: "utf8" }));
  let stdout: string;
  try {
    ({ stdout } = await runExec(bin, args, {
      timeout: options.timeoutMs ?? 12_000,
      maxBuffer: 512 * 1024,
      env: buildUpdateProcessEnv(process.env, options.proxy),
      ...(process.platform === "win32" ? { shell: true } : {}),
    }));
  } catch (err) {
    throw formatPackageManagerError(bin, args, err);
  }
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  const parsed = JSON.parse(trimmed) as unknown;
  if (typeof parsed === "string") return parsed.trim() || null;
  if (parsed && typeof parsed === "object") {
    const rec = parsed as Record<string, unknown>;
    if (typeof rec.latest === "string" && rec.latest.trim()) {
      return rec.latest.trim();
    }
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
}): Promise<void> {
  if (!isValidUpdateVersionTarget(options.targetVersion)) {
    throw new VaelError(
      "VALIDATION_ERROR",
      `Invalid update target version '${options.targetVersion}'`,
    );
  }
  const bin = packageManagerBinary(options.updateStrategy);
  const spec = `${options.packageName}@${options.targetVersion.trim()}`;
  const args =
    options.updateStrategy === "pnpm"
      ? ["add", "-g", spec, "--registry", options.registryUrl]
      : ["install", "-g", spec, "--registry", options.registryUrl];
  const runExec: PackageExecFileFn =
    options.execFileFn ??
    ((file, execArgs, execOpts) =>
      execFileAsync(file, execArgs, { ...execOpts, encoding: "utf8" }));

  try {
    await runExec(bin, args, {
      timeout: options.timeoutMs ?? 180_000,
      maxBuffer: 4 * 1024 * 1024,
      env: buildUpdateProcessEnv(process.env, options.proxy),
      ...(process.platform === "win32" ? { shell: true } : {}),
    });
  } catch (err) {
    throw formatPackageManagerError(bin, args, err);
  }
}

/**
 * Spawns a detached background helper that installs the requested version and restarts the
 * managed Vael service (refreshing systemd/launchd unit paths via the newly installed CLI).
 */
export function spawnDetachedPackageUpdater(options: {
  kind: "daemon" | "node";
  packageName: string;
  targetVersion: string;
  registryUrl: string;
  updateStrategy: "npm" | "pnpm";
  dataDir: string;
  delayMs?: number;
  proxy?: NodeProxyConfig;
}): void {
  if (!isValidUpdateVersionTarget(options.targetVersion)) {
    throw new VaelError(
      "VALIDATION_ERROR",
      `Invalid update target version '${options.targetVersion}'`,
    );
  }
  const pmBin = packageManagerBinary(options.updateStrategy);
  const spec = `${options.packageName}@${options.targetVersion.trim()}`;
  const installArgs =
    options.updateStrategy === "pnpm"
      ? ["add", "-g", spec, "--registry", options.registryUrl]
      : ["install", "-g", spec, "--registry", options.registryUrl];
  const cliBin = process.platform === "win32" ? `${BRAND.cli}.cmd` : BRAND.cli;
  const restartArgs = [options.kind, "restart", "--data-dir", path.resolve(options.dataDir)];
  const delayMs = options.delayMs ?? 400;

  const helperScript = `
    const { execFileSync } = require("node:child_process");
    setTimeout(() => {
      try {
        execFileSync(${JSON.stringify(pmBin)}, ${JSON.stringify(installArgs)}, { stdio: "ignore" });
        execFileSync(${JSON.stringify(cliBin)}, ${JSON.stringify(restartArgs)}, { stdio: "ignore" });
      } catch {
        process.exitCode = 1;
      }
    }, ${delayMs});
  `;

  const child = spawn(process.execPath, ["-e", helperScript], {
    detached: true,
    stdio: "ignore",
    env: buildUpdateProcessEnv(process.env, options.proxy),
  });
  child.unref();
}
