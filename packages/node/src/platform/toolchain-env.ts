import { spawn } from "node:child_process";
import path from "node:path";

/**
 * Strict allowlist of non-secret runtime/toolchain environment variables that may be
 * persisted into OS service definitions (`launchd` plists, `systemd --user` units) or
 * imported from a POSIX login-shell probe.
 *
 * Security invariant: secrets, tokens, API keys, credentials, and arbitrary shell variables
 * MUST NEVER appear in this allowlist or be written to managed service files.
 */
export const ALLOWLISTED_TOOLCHAIN_ENV_KEYS = [
  "PATH",
  "LANG",
  "LC_ALL",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "PNPM_HOME",
  "NPM_CONFIG_PREFIX",
  "COREPACK_HOME",
  "VOLTA_HOME",
  "NVM_DIR",
  "FNM_DIR",
  "MISE_DATA_DIR",
  "ASDF_DATA_DIR",
  "BUN_INSTALL",
] as const;

const POSIX_DEFAULT_SYSTEM_PATHS = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"] as const;
const POSIX_SYSTEM_ONLY_SET = new Set<string>([
  ...POSIX_DEFAULT_SYSTEM_PATHS,
  "/usr/local/bin",
  "/usr/local/sbin",
]);

const ENV_START_SENTINEL = "__VAEL_ENV_START__";
const ENV_END_SENTINEL = "__VAEL_ENV_END__";
const POSIX_COMPAT_SHELLS = new Set(["sh", "bash", "zsh", "ksh", "dash"]);

let cachedLoginShellEnv: Record<string, string> | null = null;
let inFlightLoginShellProbe: Promise<Record<string, string>> | null = null;

/**
 * Filters a candidate environment record down to strictly allowlisted non-secret keys
 * with non-empty values, returned in deterministic key order.
 */
export function filterAllowlistedServiceEnv(
  env?: Record<string, string | undefined>,
): Record<string, string> {
  if (!env) return {};
  const out: Record<string, string> = {};
  for (const key of ALLOWLISTED_TOOLCHAIN_ENV_KEYS) {
    const val = env[key]?.trim();
    if (val) {
      out[key] = val;
    }
  }
  return out;
}

function normalizePathSegmentKey(entry: string, platform: NodeJS.Platform): string {
  const trimmed = entry.trim();
  if (platform === "win32") {
    const withoutTrailing = trimmed.replace(/[\\/]+$/, "");
    const canonical = /^[A-Za-z]:$/.test(withoutTrailing)
      ? `${withoutTrailing}\\`
      : withoutTrailing;
    return canonical.toLowerCase();
  }
  const withoutTrailing = trimmed.replace(/\/+$/, "");
  return withoutTrailing || "/";
}

/**
 * Merges and deduplicates PATH lists in priority order using the target platform's delimiter.
 */
export function mergeEnvPath(
  pathLists: Array<string | undefined>,
  platform: NodeJS.Platform = process.platform,
): string {
  const delimiter = platform === "win32" ? ";" : ":";
  const seen = new Set<string>();
  const result: string[] = [];

  for (const list of pathLists) {
    if (!list) continue;
    for (const raw of list.split(delimiter)) {
      const entry = raw.trim();
      if (!entry) continue;
      const key = normalizePathSegmentKey(entry, platform);
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(entry);
    }
  }

  return result.join(delimiter);
}

/**
 * Finds the active PATH key in an env object, preserving Windows `Path` casing when present.
 */
export function findPathEnvKey(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== "win32") return "PATH";
  return Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
}

/**
 * Returns true when running on POSIX inside a stripped service manager environment
 * (e.g. macOS `launchd` `/usr/bin:/bin:/usr/sbin:/sbin` or minimal `systemd --user` `PATH`)
 * where user-installed toolchains (`nvm`, `fnm`, `volta`, `Homebrew`, `pnpm`, etc.) are missing.
 */
export function isStrippedPosixEnv(
  env: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === "win32") return false;
  const rawPath = env.PATH?.trim() ?? "";
  if (!rawPath) return true;

  const segments = rawPath
    .split(":")
    .map((s) => normalizePathSegmentKey(s, platform))
    .filter(Boolean);
  if (segments.length === 0) return true;

  const allSystemOnly = segments.every((seg) => POSIX_SYSTEM_ONLY_SET.has(seg));
  if (allSystemOnly) return true;

  const nodeBinDir = execPath ? path.posix.dirname(execPath) : "";
  if (nodeBinDir && nodeBinDir !== ".") {
    const normalizedNodeDir = normalizePathSegmentKey(nodeBinDir, platform);
    if (!segments.includes(normalizedNodeDir)) {
      return true;
    }
  }

  return false;
}

/**
 * Parses null-delimited `env -0` output wrapped between sentinel markers, immune to any
 * MOTD/banner noise printed by shell startup files, and filters strictly to the non-secret allowlist.
 */
export function parseSentinelEnvOutput(raw: string): Record<string, string> {
  const startIdx = raw.indexOf(ENV_START_SENTINEL);
  if (startIdx === -1) return {};
  const contentStart = startIdx + ENV_START_SENTINEL.length;
  const endIdx = raw.indexOf(ENV_END_SENTINEL, contentStart);
  if (endIdx === -1) return {};

  const body = raw.slice(contentStart, endIdx);
  const parsed: Record<string, string> = {};
  for (const entry of body.split("\0")) {
    const eqIdx = entry.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = entry.slice(0, eqIdx);
    const val = entry.slice(eqIdx + 1);
    parsed[key] = val;
  }
  return filterAllowlistedServiceEnv(parsed);
}

function selectLoginShellInvocation(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): { shell: string; args: string[] } {
  const fallbackShell = platform === "darwin" ? "/bin/zsh" : "/bin/bash";
  const candidate = env.SHELL?.trim() || fallbackShell;
  const base = path.posix.basename(candidate).toLowerCase();
  const cmd = `printf '${ENV_START_SENTINEL}'; env -0; printf '${ENV_END_SENTINEL}'`;

  if (base === "fish") {
    return { shell: candidate, args: ["-lc", cmd] };
  }
  if (POSIX_COMPAT_SHELLS.has(base)) {
    return { shell: candidate, args: ["-lic", cmd] };
  }
  return { shell: fallbackShell, args: ["-lic", cmd] };
}

function runShellCommand(shell: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    let stdout = "";
    let settled = false;
    const finish = (value: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(shell, args, {
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
    } catch {
      finish("");
      return;
    }

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited
      }
      finish("");
    }, timeoutMs);
    timer.unref();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < 512 * 1024) {
        stdout += chunk.toString("utf8");
      }
    });
    child.on("error", () => finish(""));
    child.on("close", () => finish(stdout));
  });
}

export interface LoginShellProbeOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  bypassCache?: boolean;
  runShell?: (shell: string, args: string[], timeoutMs: number) => Promise<string>;
}

/**
 * Probes the user's POSIX login shell once (cached in-process, bounded by a 3s timeout,
 * with `stdin: "ignore"` and sentinel framing) and returns strictly allowlisted non-secret
 * toolchain variables (`PATH`, `PNPM_HOME`, `VOLTA_HOME`, `XDG_*`, etc.).
 */
export async function probeLoginShellEnv(
  options: LoginShellProbeOptions = {},
): Promise<Record<string, string>> {
  const platform = options.platform ?? process.platform;
  if (platform === "win32") return {};

  const useCache = !options.bypassCache && !options.runShell && !options.env;
  if (useCache && cachedLoginShellEnv !== null) {
    return cachedLoginShellEnv;
  }
  if (useCache && inFlightLoginShellProbe) {
    return await inFlightLoginShellProbe;
  }

  const run = async (): Promise<Record<string, string>> => {
    const env = options.env ?? process.env;
    const timeoutMs = options.timeoutMs ?? 3_000;
    const { shell, args } = selectLoginShellInvocation(env, platform);
    const runner = options.runShell ?? runShellCommand;
    try {
      const raw = await runner(shell, args, timeoutMs);
      return parseSentinelEnvOutput(raw);
    } catch {
      return {};
    }
  };

  if (!useCache) {
    return await run();
  }

  inFlightLoginShellProbe = run()
    .then((res) => {
      cachedLoginShellEnv = res;
      return res;
    })
    .finally(() => {
      inFlightLoginShellProbe = null;
    });
  return await inFlightLoginShellProbe;
}

/** Returns the previously cached login-shell allowlisted env if already probed. */
export function getCachedLoginShellEnv(): Record<string, string> | null {
  return cachedLoginShellEnv;
}

/** Fires a background login-shell probe only when running inside a stripped POSIX service env. */
export function primeToolchainEnvIfStripped(
  env: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath,
  platform: NodeJS.Platform = process.platform,
): void {
  if (isStrippedPosixEnv(env, execPath, platform)) {
    void probeLoginShellEnv({ platform });
  }
}

/**
 * Builds the strictly allowlisted, non-secret environment record persisted into `launchd`
 * plists and `systemd --user` unit files.
 *
 * When invoked inside a stripped service environment (for example during a Web UI self-update
 * restart from an older plist), automatically probes the user's login shell once to self-heal
 * the full `PATH` and toolchain directory pointers.
 */
export async function resolveManagedServiceEnv(options: {
  nodeExecutable: string;
  baseEnv?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  probeLoginShell?: () => Promise<Record<string, string>>;
}): Promise<Record<string, string>> {
  const platform = options.platform ?? process.platform;
  const baseEnv = options.baseEnv ?? process.env;
  const pathImpl = platform === "win32" ? path.win32 : path.posix;
  const nodeBinDir = options.nodeExecutable ? pathImpl.dirname(options.nodeExecutable) : "";

  const allowlistedBase = filterAllowlistedServiceEnv(baseEnv);
  const probed = isStrippedPosixEnv(baseEnv, options.nodeExecutable, platform)
    ? filterAllowlistedServiceEnv(
        options.probeLoginShell
          ? await options.probeLoginShell()
          : await probeLoginShellEnv({ platform }),
      )
    : {};

  const merged: Record<string, string> = { ...probed, ...allowlistedBase };
  const mergedPath = mergeEnvPath(
    [
      nodeBinDir && nodeBinDir !== "." ? nodeBinDir : undefined,
      allowlistedBase.PATH,
      probed.PATH,
      ...(platform === "win32" ? [] : POSIX_DEFAULT_SYSTEM_PATHS),
    ],
    platform,
  );
  if (mergedPath) {
    merged.PATH = mergedPath;
  }

  return filterAllowlistedServiceEnv(merged);
}

/**
 * Synchronously augments a process environment with `dirname(execPath)` and any supplied
 * (or previously cached) allowlisted toolchain variables, preserving all existing entries
 * and Windows `Path` key casing.
 */
export function augmentRuntimeToolchainEnvSync(
  baseEnv: NodeJS.ProcessEnv = process.env,
  options?: {
    execPath?: string;
    platform?: NodeJS.Platform;
    extraToolchainEnv?: Record<string, string> | null;
  },
): NodeJS.ProcessEnv {
  const platform = options?.platform ?? process.platform;
  const execPath = options?.execPath ?? process.execPath;
  const pathImpl = platform === "win32" ? path.win32 : path.posix;
  const nodeBinDir = execPath ? pathImpl.dirname(execPath) : "";

  const env: NodeJS.ProcessEnv = { ...baseEnv };
  const extra = filterAllowlistedServiceEnv(
    options?.extraToolchainEnv === undefined
      ? (cachedLoginShellEnv ?? undefined)
      : (options.extraToolchainEnv ?? undefined),
  );

  for (const [key, val] of Object.entries(extra)) {
    if (key === "PATH") continue;
    if (!env[key]?.trim()) {
      env[key] = val;
    }
  }

  const pathKey = findPathEnvKey(env, platform);
  env[pathKey] = mergeEnvPath(
    [
      nodeBinDir && nodeBinDir !== "." ? nodeBinDir : undefined,
      env[pathKey],
      extra.PATH,
      ...(platform === "win32" ? [] : POSIX_DEFAULT_SYSTEM_PATHS),
    ],
    platform,
  );

  return env;
}

/**
 * Resolves a complete runtime process environment for child toolchains (`npm`, `pnpm`, CLI
 * restarts, etc.), automatically running a one-shot cached POSIX login-shell probe only when
 * the current process is running inside a stripped service environment.
 */
export async function resolveRuntimeToolchainEnv(options?: {
  baseEnv?: NodeJS.ProcessEnv;
  execPath?: string;
  platform?: NodeJS.Platform;
  probeLoginShell?: () => Promise<Record<string, string>>;
}): Promise<NodeJS.ProcessEnv> {
  const platform = options?.platform ?? process.platform;
  const baseEnv = options?.baseEnv ?? process.env;
  const execPath = options?.execPath ?? process.execPath;

  const extra = isStrippedPosixEnv(baseEnv, execPath, platform)
    ? options?.probeLoginShell
      ? await options.probeLoginShell()
      : await probeLoginShellEnv({ platform })
    : null;

  return augmentRuntimeToolchainEnvSync(baseEnv, {
    execPath,
    platform,
    extraToolchainEnv: extra,
  });
}
