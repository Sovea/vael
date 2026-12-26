import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: { timeout?: number; maxBuffer?: number; env?: NodeJS.ProcessEnv },
) => Promise<{ stdout: string; stderr: string }>;

const LOGIN_ENV_CACHE = new Map<string, Record<string, string>>();

const SAFE_SHELL_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "NVM_DIR",
  "FNM_DIR",
  "FNM_MULTISHELL_PATH",
  "VOLTA_HOME",
  "PNPM_HOME",
  "HOMEBREW_PREFIX",
  "HOMEBREW_CELLAR",
  "HOMEBREW_REPOSITORY",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "SSH_AUTH_SOCK",
]);

/**
 * Parses null-delimited `env -0` output into a key/value record.
 */
export function parseNullDelimitedEnv(output: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const entry of output.split("\0")) {
    if (!entry) continue;
    const eqIndex = entry.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = entry.slice(0, eqIndex);
    const value = entry.slice(eqIndex + 1);
    result[key] = value;
  }
  return result;
}

function mergePathEntries(
  preferred: string | undefined,
  fallback: string | undefined,
  delimiter: string,
): string {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const raw of [preferred, fallback]) {
    if (!raw) continue;
    for (const part of raw.split(delimiter)) {
      const trimmed = part.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      merged.push(trimmed);
    }
  }
  return merged.join(delimiter);
}

export interface ResolveShellEnvOptions {
  readonly platform?: NodeJS.Platform;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly shellPath?: string;
  readonly timeoutMs?: number;
  readonly bypassCache?: boolean;
  readonly execFileFn?: ExecFileLike;
}

/**
 * Resolves a child-process environment suitable for spawning `vaeld` / `vael-node` and their
 * downstream coding agents (`git`, `claude`, `codex`, `pnpm`, etc.):
 * - macOS: GUI-launched Electron apps inherit a minimal launchd PATH; captures the user's login
 *   shell environment once via `$SHELL -ilc 'env -0'` with bounded timeout and merges safely.
 * - Windows: preserves `PATHEXT` / `ComSpec` / user profile variables and appends common Git/Node
 *   fallback locations without clobbering existing `PATH`.
 */
export async function resolveSidecarChildEnv(
  options: ResolveShellEnvOptions = {},
): Promise<NodeJS.ProcessEnv> {
  const platform = options.platform ?? process.platform;
  const baseEnv: NodeJS.ProcessEnv = { ...(options.baseEnv ?? process.env) };

  if (platform === "win32") {
    const programFiles = baseEnv.ProgramFiles ?? "C:\\Program Files";
    const localAppData = baseEnv.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
    const appData = baseEnv.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
    const fallbackWinPaths = [
      path.join(programFiles, "nodejs"),
      path.join(programFiles, "Git", "cmd"),
      path.join(appData, "npm"),
      path.join(localAppData, "pnpm"),
    ].join(";");

    const currentPath = baseEnv.Path ?? baseEnv.PATH ?? "";
    const mergedPath = mergePathEntries(currentPath, fallbackWinPaths, ";");
    return {
      ...baseEnv,
      PATH: mergedPath,
      Path: mergedPath,
    };
  }

  if (platform === "darwin") {
    const shell = options.shellPath ?? baseEnv.SHELL ?? "/bin/zsh";
    const cacheKey = `${platform}:${shell}`;
    let shellVars = options.bypassCache ? undefined : LOGIN_ENV_CACHE.get(cacheKey);

    if (!shellVars) {
      const runner: ExecFileLike =
        options.execFileFn ??
        ((file, args, execOpts) =>
          execFileAsync(file, [...args], {
            timeout: execOpts.timeout,
            maxBuffer: execOpts.maxBuffer,
            env: execOpts.env,
            encoding: "utf8",
          }));

      try {
        const { stdout } = await runner(shell, ["-ilc", "env -0"], {
          timeout: options.timeoutMs ?? 2_500,
          maxBuffer: 512 * 1024,
          env: baseEnv,
        });
        const parsed = parseNullDelimitedEnv(stdout);
        shellVars = {};
        for (const [key, value] of Object.entries(parsed)) {
          if (SAFE_SHELL_ENV_KEYS.has(key)) {
            shellVars[key] = value;
          }
        }
        if (!options.bypassCache) {
          LOGIN_ENV_CACHE.set(cacheKey, shellVars);
        }
      } catch {
        shellVars = {};
      }
    }

    const fallbackMacPath = [
      "/opt/homebrew/bin",
      "/opt/homebrew/sbin",
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
    ].join(":");

    const mergedPath = mergePathEntries(
      mergePathEntries(shellVars.PATH, baseEnv.PATH, ":"),
      fallbackMacPath,
      ":",
    );

    return {
      ...baseEnv,
      ...shellVars,
      PATH: mergedPath,
    };
  }

  return baseEnv;
}

export function clearShellEnvCacheForTesting(): void {
  LOGIN_ENV_CACHE.clear();
}
