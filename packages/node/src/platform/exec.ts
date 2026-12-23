import { type ChildProcess, execFile, type SpawnOptions, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const WINDOWS_CMD_SHIMS = new Set(["npm", "pnpm", "npx", "yarn", "corepack"]);
const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });
const UTF8_LENIENT_DECODER = new TextDecoder("utf-8", { fatal: false });

export interface DecodeOutputOptions {
  platform?: NodeJS.Platform;
  locale?: string;
  fallbackEncoding?: string;
}

/**
 * Maps a BCP-47 locale tag to the legacy Windows OEM/ANSI code page used by native Windows tools
 * (`cmd.exe`, `schtasks.exe`, `icacls.exe`, `taskkill.exe`, batch shims) when they emit non-UTF-8 bytes.
 */
export function resolveWindowsLegacyEncoding(locale?: string): string {
  const raw = (locale ?? Intl.DateTimeFormat().resolvedOptions().locale ?? "").trim().toLowerCase();
  if (raw === "zh" || /^zh-(?:hans|cn|sg)\b/.test(raw)) return "gb18030";
  if (/^zh-(?:hant|tw|hk|mo)\b/.test(raw)) return "big5";
  if (/^ja\b/.test(raw)) return "shift_jis";
  if (/^ko\b/.test(raw)) return "euc-kr";
  if (/^(?:ru|uk|be|bg|mk|sr)\b/.test(raw)) return "windows-1251";
  return "windows-1252";
}

/**
 * Decodes stdout/stderr bytes from a child process cleanly across platforms:
 * - Fast path: strict UTF-8 validation (`fatal: true`) — preserves 100% of UTF-8 output from
 *   Node.js, Git, Rust/Go binaries, and ACP agents across all platforms.
 * - Windows fallback: when strict UTF-8 fails (e.g. localized GBK/Big5/Shift_JIS output from
 *   `cmd.exe`, `schtasks.exe`, or batch scripts), decodes using the host locale's legacy Windows
 *   code page via Node's built-in ICU `TextDecoder`.
 */
export function decodeProcessOutput(
  input: Buffer | Uint8Array | string,
  options?: DecodeOutputOptions,
): string {
  if (typeof input === "string") return input;
  if (input.byteLength === 0) return "";
  try {
    return UTF8_FATAL_DECODER.decode(input);
  } catch {
    const platform = options?.platform ?? process.platform;
    if (platform === "win32") {
      const enc = options?.fallbackEncoding ?? resolveWindowsLegacyEncoding(options?.locale);
      try {
        return new TextDecoder(enc, { fatal: false }).decode(input);
      } catch {
        // Fall through to lenient UTF-8 if an unrecognized encoding name was passed
      }
    }
    return UTF8_LENIENT_DECODER.decode(input);
  }
}

export interface ExecErrorOutput {
  stdout: string;
  stderr: string;
  message: string;
}

function decodeMaybeBuffer(value: unknown, options?: DecodeOutputOptions): string {
  if (typeof value === "string") return value.trim();
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return decodeProcessOutput(value, options).trim();
  }
  return "";
}

export function extractExecErrorOutput(
  err: unknown,
  options?: DecodeOutputOptions,
): ExecErrorOutput {
  if (typeof err === "object" && err !== null) {
    const rec = err as { stdout?: unknown; stderr?: unknown; message?: unknown };
    const stdout = decodeMaybeBuffer(rec.stdout, options);
    const stderr = decodeMaybeBuffer(rec.stderr, options);
    const message = typeof rec.message === "string" ? rec.message.trim() : String(err);
    return { stdout, stderr, message };
  }
  return { stdout: "", stderr: "", message: String(err) };
}

export function formatExecError(
  command: string,
  args: string[],
  err: unknown,
  options?: DecodeOutputOptions,
): Error {
  const { stderr, stdout, message } = extractExecErrorOutput(err, options);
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

export interface ResolvedSpawnInvocation {
  command: string;
  args: string[];
  shell: boolean;
}

const WINDOWS_DIRECT_NPM_CLI_SCRIPTS: Record<string, string> = {
  npx: "npx-cli.js",
  "npx.cmd": "npx-cli.js",
  npm: "npm-cli.js",
  "npm.cmd": "npm-cli.js",
};

/**
 * Resolves the exact command, argv, and `shell` flag for a managed child process.
 *
 * On Windows, `npx` / `npm` prefer invoking the bundled `npx-cli.js` / `npm-cli.js` directly
 * via `node.exe` (`process.execPath`) whenever present, completely bypassing `cmd.exe` and
 * `shell: true` (eliminating console flashes, batch quoting hazards, and `^C` broken-pipe spam).
 * Falls back cleanly to `<cmd>.cmd` with `shell: true` when no bundled CLI JS is found.
 */
export function resolveSpawnInvocation(
  command: string,
  args: string[],
  options?: {
    platform?: NodeJS.Platform;
    extraWinShims?: Iterable<string>;
    shell?: boolean;
    nodeExecutable?: string;
    env?: NodeJS.ProcessEnv;
    fileExists?: (filePath: string) => boolean;
  },
): ResolvedSpawnInvocation {
  const platform = options?.platform ?? process.platform;
  const trimmed = command.trim();

  if (platform === "win32" && options?.shell !== true && trimmed) {
    const isBareName = !trimmed.includes("/") && !trimmed.includes("\\");
    const cliFile = isBareName ? WINDOWS_DIRECT_NPM_CLI_SCRIPTS[trimmed.toLowerCase()] : undefined;
    if (cliFile) {
      const nodeExe = options?.nodeExecutable ?? process.execPath;
      const checkExists = options?.fileExists ?? existsSync;
      const env = options?.env ?? process.env;
      const winPath = path.win32;
      const candidates = [
        winPath.join(winPath.dirname(nodeExe), "node_modules", "npm", "bin", cliFile),
      ];
      if (env.APPDATA?.trim()) {
        candidates.push(
          winPath.join(env.APPDATA.trim(), "npm", "node_modules", "npm", "bin", cliFile),
        );
      }
      for (const candidate of candidates) {
        if (checkExists(candidate)) {
          return {
            command: nodeExe,
            args: [candidate, ...args],
            shell: false,
          };
        }
      }
    }
  }

  const resolvedCommand = resolveCommandForPlatform(command, {
    platform,
    extraWinShims: options?.extraWinShims,
  });
  const useShell = options?.shell ?? needsWindowsShell(resolvedCommand, platform);
  return { command: resolvedCommand, args, shell: useShell };
}

/**
 * Quotes a single argument safely for Windows `cmd.exe` when `shell: true` is required
 * (e.g. `.cmd` / `.bat` shims). Prevents space-splitting (like `C:\Users\John Doe\.vael`)
 * and `cmd.exe` metacharacter interpretation (`&`, `|`, `<`, `>`, `(`, `)`, `^`, `%`).
 */
export function quoteWindowsShellArg(arg: string): string {
  if (arg.length === 0) return '""';
  if (!/[\s"&|<>()^%!]/.test(arg)) return arg;
  const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

export interface SpawnManagedOptions extends SpawnOptions {
  platform?: NodeJS.Platform;
  extraWinShims?: Iterable<string>;
}

/**
 * Cross-platform `spawn` wrapper that resolves Windows `.cmd` shims (preferring direct
 * `node.exe` execution for `npx`/`npm` to avoid `cmd.exe`), enables `windowsHide: true`,
 * and sets `shell: true` only when invoking `.cmd`/`.bat` wrappers on Windows (quoting
 * command & arguments safely so paths containing spaces never split inside `cmd.exe`).
 */
export function spawnManaged(
  command: string,
  args: string[],
  options: SpawnManagedOptions = {},
): ChildProcess {
  const { platform = process.platform, extraWinShims, ...spawnOpts } = options;
  const resolved = resolveSpawnInvocation(command, args, {
    platform,
    extraWinShims,
    shell: typeof spawnOpts.shell === "boolean" ? spawnOpts.shell : undefined,
    env: spawnOpts.env,
  });
  const finalCommand =
    resolved.shell && platform === "win32"
      ? quoteWindowsShellArg(resolved.command)
      : resolved.command;
  const finalArgs =
    resolved.shell && platform === "win32"
      ? resolved.args.map(quoteWindowsShellArg)
      : resolved.args;
  return spawn(finalCommand, finalArgs, {
    windowsHide: true,
    ...spawnOpts,
    ...(resolved.shell ? { shell: resolved.shell } : {}),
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
 * decodes stdout/stderr cleanly (UTF-8 with Windows OEM code page fallback), and enriches thrown
 * errors with decoded stderr/stdout details.
 */
export async function execManaged(
  command: string,
  args: string[],
  options: ExecManagedOptions = {},
  execFn?: ExecManagedFn,
): Promise<{ stdout: string; stderr: string }> {
  const platform = options.platform ?? process.platform;
  const resolved = resolveSpawnInvocation(command, args, {
    platform,
    extraWinShims: options.extraWinShims,
    shell: options.shell,
    env: options.env,
  });
  const runExec: ExecManagedFn =
    execFn ??
    (async (file, execArgs, execOpts) => {
      if (platform === "win32") {
        const execFileTarget = execOpts.shell ? quoteWindowsShellArg(file) : file;
        const execFileArgs = execOpts.shell ? execArgs.map(quoteWindowsShellArg) : execArgs;
        const res = await execFileAsync(execFileTarget, execFileArgs, {
          ...execOpts,
          encoding: "buffer",
        });
        return {
          stdout: decodeProcessOutput(res.stdout, { platform }),
          stderr: decodeProcessOutput(res.stderr, { platform }),
        };
      }
      return await execFileAsync(file, execArgs, { ...execOpts, encoding: "utf8" });
    });

  try {
    return await runExec(resolved.command, resolved.args, {
      cwd: options.cwd,
      env: options.env,
      timeout: options.timeout,
      maxBuffer: options.maxBuffer,
      signal: options.signal,
      windowsHide: true,
      ...(resolved.shell ? { shell: true } : {}),
    });
  } catch (err) {
    throw formatExecError(resolved.command, resolved.args, err, { platform });
  }
}
