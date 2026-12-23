import { type ChildProcess, execFile, type SpawnOptions, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const WINDOWS_CMD_SHIMS = new Set(["npm", "pnpm", "npx", "yarn", "corepack"]);

export interface ExecErrorOutput {
  stdout: string;
  stderr: string;
  message: string;
}

export function extractExecErrorOutput(err: unknown): ExecErrorOutput {
  if (typeof err === "object" && err !== null) {
    const rec = err as { stdout?: unknown; stderr?: unknown; message?: unknown };
    const stdout = typeof rec.stdout === "string" ? rec.stdout.trim() : "";
    const stderr = typeof rec.stderr === "string" ? rec.stderr.trim() : "";
    const message = typeof rec.message === "string" ? rec.message.trim() : String(err);
    return { stdout, stderr, message };
  }
  return { stdout: "", stderr: "", message: String(err) };
}

export function formatExecError(command: string, args: string[], err: unknown): Error {
  const { stderr, stdout, message } = extractExecErrorOutput(err);
  const detail = stderr || stdout;
  const cmdSummary = `${command} ${args.join(" ")}`.trim();
  if (detail) {
    return new Error(`Command failed: ${cmdSummary}\n${detail}`, { cause: err });
  }
  return new Error(message || `Command failed: ${cmdSummary}`, { cause: err });
}

/**
 * Resolves a command name for the target platform. On Windows, bare Node/package-manager shims
 * (such as `npx`, `npm`, `pnpm`) and explicit CLI shims map to `<cmd>.cmd`.
 */
export function resolveCommandForPlatform(
  command: string,
  options?: { platform?: NodeJS.Platform; extraWinShims?: Iterable<string> },
): string {
  const platform = options?.platform ?? process.platform;
  if (platform !== "win32") return command;
  const trimmed = command.trim();
  if (!trimmed) return command;
  if (/\.(?:exe|cmd|bat|com|ps1)$/i.test(trimmed)) return trimmed;
  // Bare basename (no path separators) matching known Windows .cmd shims
  if (!trimmed.includes("/") && !trimmed.includes("\\")) {
    const lower = trimmed.toLowerCase();
    if (WINDOWS_CMD_SHIMS.has(lower)) {
      return `${trimmed}.cmd`;
    }
    if (options?.extraWinShims) {
      for (const shim of options.extraWinShims) {
        if (shim.toLowerCase() === lower) {
          return `${trimmed}.cmd`;
        }
      }
    }
  }
  return trimmed;
}

/**
 * Returns true when Node.js on Windows requires `shell: true` to invoke `.cmd` / `.bat` files
 * safely (Node 22/24 rejects direct `spawn`/`execFile` on `.cmd`/`.bat` with EINVAL).
 */
export function needsWindowsShell(
  command: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === "win32" && /\.(?:cmd|bat)$/i.test(command.trim());
}

export interface SpawnManagedOptions extends SpawnOptions {
  platform?: NodeJS.Platform;
  extraWinShims?: Iterable<string>;
}

/**
 * Cross-platform `spawn` wrapper that resolves Windows `.cmd` shims, enables `windowsHide: true`,
 * and sets `shell: true` only when invoking `.cmd`/`.bat` wrappers on Windows.
 */
export function spawnManaged(
  command: string,
  args: string[],
  options: SpawnManagedOptions = {},
): ChildProcess {
  const { platform = process.platform, extraWinShims, ...spawnOpts } = options;
  const resolvedCommand = resolveCommandForPlatform(command, { platform, extraWinShims });
  const useShell = spawnOpts.shell ?? needsWindowsShell(resolvedCommand, platform);
  return spawn(resolvedCommand, args, {
    windowsHide: true,
    ...spawnOpts,
    ...(useShell ? { shell: useShell } : {}),
  });
}

export interface ExecManagedOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeout?: number;
  maxBuffer?: number;
  signal?: AbortSignal;
  platform?: NodeJS.Platform;
  extraWinShims?: Iterable<string>;
  shell?: boolean;
}

export type ExecManagedFn = (
  file: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeout?: number;
    maxBuffer?: number;
    signal?: AbortSignal;
    windowsHide?: boolean;
    shell?: boolean;
  },
) => Promise<{ stdout: string; stderr: string }>;

/**
 * Cross-platform `execFile` wrapper that resolves Windows `.cmd` shims, hides console windows,
 * captures UTF-8 stdout/stderr, and enriches thrown errors with stderr/stdout details.
 */
export async function execManaged(
  command: string,
  args: string[],
  options: ExecManagedOptions = {},
  execFn?: ExecManagedFn,
): Promise<{ stdout: string; stderr: string }> {
  const platform = options.platform ?? process.platform;
  const resolvedCommand = resolveCommandForPlatform(command, {
    platform,
    extraWinShims: options.extraWinShims,
  });
  const useShell = options.shell ?? needsWindowsShell(resolvedCommand, platform);
  const runExec: ExecManagedFn =
    execFn ??
    ((file, execArgs, execOpts) =>
      execFileAsync(file, execArgs, { ...execOpts, encoding: "utf8" }));

  try {
    return await runExec(resolvedCommand, args, {
      cwd: options.cwd,
      env: options.env,
      timeout: options.timeout,
      maxBuffer: options.maxBuffer,
      signal: options.signal,
      windowsHide: true,
      ...(useShell ? { shell: true } : {}),
    });
  } catch (err) {
    throw formatExecError(resolvedCommand, args, err);
  }
}
