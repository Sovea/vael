import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  extractExecErrorOutput,
  filterAllowlistedServiceEnv,
  isProcessAlive,
  resolveManagedServiceEnv,
} from "@vael/node";
import {
  type BackendRuntimeDeps,
  type BackendStartOutcome,
  type BackendStatusOutcome,
  defaultSleep,
  isUsingDefaultDataDir,
  type LaunchdControlDeps,
  type ManagedServiceSpec,
  type ServiceBackend,
} from "../types.js";
import { stopDetachedProcess } from "./detached.js";

const execFileAsync = promisify(execFile);

const DEFAULT_LAUNCHD_UNLOAD_TIMEOUT_MS = 5_000;
const DEFAULT_LAUNCHD_UNLOAD_POLL_MS = 100;
const DEFAULT_LAUNCHD_BOOTSTRAP_ATTEMPTS = 5;
const DEFAULT_LAUNCHD_BOOTSTRAP_RETRY_DELAY_MS = 300;

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function launchdPlistFilePath(label: string, homeDir = os.homedir()): string {
  return path.join(homeDir, "Library", "LaunchAgents", `${label}.plist`);
}

function launchdDomain(): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return `gui/${uid}`;
}

function defaultExecLaunchctl(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync("launchctl", args, { encoding: "utf8" });
}

function parseLaunchctlPrintPid(output: string): number | null {
  const match = /\bpid\s*=\s*(\d+)\b/.exec(output);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function unescapeXml(value: string): string {
  return value
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}

/**
 * Extracts user-configured `<key>EnvironmentVariables</key>` entries and `--data-dir` from an
 * existing macOS `launchd` plist so `restart()` preserves custom configuration across upgrades.
 */
export function parseLaunchdPlistUserMetadata(xml: string): {
  env: Record<string, string>;
  dataDir: string | null;
} {
  const env: Record<string, string> = {};
  let dataDir: string | null = null;

  const envBlockMatch = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(xml);
  if (envBlockMatch?.[1]) {
    const pairRe = /<key>([\s\S]*?)<\/key>\s*<string>([\s\S]*?)<\/string>/g;
    for (const match of envBlockMatch[1].matchAll(pairRe)) {
      const key = unescapeXml(match[1] ?? "").trim();
      const val = unescapeXml(match[2] ?? "");
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        env[key] = val;
      }
    }
  }

  const argsBlockMatch = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(xml);
  if (argsBlockMatch?.[1]) {
    const args: string[] = [];
    const strRe = /<string>([\s\S]*?)<\/string>/g;
    for (const match of argsBlockMatch[1].matchAll(strRe)) {
      args.push(unescapeXml(match[1] ?? ""));
    }
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i];
      if (arg === "--data-dir") {
        const next = args[i + 1];
        if (next?.trim()) dataDir = next.trim();
        break;
      }
      if (arg?.startsWith("--data-dir=")) {
        const val = arg.slice("--data-dir=".length).trim();
        if (val) dataDir = val;
        break;
      }
    }
  }

  return { env, dataDir };
}

/**
 * Generates a macOS launchd user agent plist pointing only to `--data-dir`.
 * Uses `KeepAlive -> { SuccessfulExit: false }` so clean stops/drains stay stopped while crashes recover.
 * Persists strictly allowlisted non-secret path variables (`PATH`, `PNPM_HOME`) when provided,
 * and preserves user-authored `EnvironmentVariables` entries when `preservedEnv` is supplied
 * during upgrade `restart()`.
 */
export function renderLaunchdPlist(options: {
  label: string;
  nodeExecutable: string;
  entryScript: string;
  dataDir: string;
  logPath: string;
  autostart: boolean;
  env?: Record<string, string>;
  preservedEnv?: Record<string, string>;
}): string {
  const resolvedDir = path.resolve(options.dataDir);
  const resolvedLog = path.resolve(options.logPath);
  const safeEnv = filterAllowlistedServiceEnv(options.env);
  const mergedEnv: Record<string, string> = {};
  if (options.preservedEnv) {
    for (const [key, val] of Object.entries(options.preservedEnv)) {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && val.length > 0 && !(key in safeEnv)) {
        mergedEnv[key] = val;
      }
    }
  }
  for (const [key, val] of Object.entries(safeEnv)) {
    mergedEnv[key] = val;
  }
  const envEntries = Object.entries(mergedEnv);
  const envBlock =
    envEntries.length > 0
      ? [
          "  <key>EnvironmentVariables</key>",
          "  <dict>",
          ...envEntries.flatMap(([key, val]) => [
            `    <key>${escapeXml(key)}</key>`,
            `    <string>${escapeXml(val)}</string>`,
          ]),
          "  </dict>",
        ]
      : [];

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    "<dict>",
    "  <key>Label</key>",
    `  <string>${escapeXml(options.label)}</string>`,
    "  <key>ProgramArguments</key>",
    "  <array>",
    `    <string>${escapeXml(options.nodeExecutable)}</string>`,
    `    <string>${escapeXml(options.entryScript)}</string>`,
    "    <string>--data-dir</string>",
    `    <string>${escapeXml(resolvedDir)}</string>`,
    "  </array>",
    ...envBlock,
    "  <key>RunAtLoad</key>",
    options.autostart ? "  <true/>" : "  <false/>",
    "  <key>KeepAlive</key>",
    "  <dict>",
    "    <key>SuccessfulExit</key>",
    "    <false/>",
    "  </dict>",
    "  <key>StandardOutPath</key>",
    `  <string>${escapeXml(resolvedLog)}</string>`,
    "  <key>StandardErrorPath</key>",
    `  <string>${escapeXml(resolvedLog)}</string>`,
    "</dict>",
    "</plist>",
    "",
  ].join("\n");
}

export function isTransientLaunchdBootstrapError(err: unknown): boolean {
  const { stdout, stderr, message } = extractExecErrorOutput(err);
  const combined = `${message}\n${stderr}\n${stdout}`;
  return /Bootstrap failed:\s*5\b|Input\/output error/i.test(combined);
}

/**
 * Unloads a macOS launchd job and waits for both the previous process to terminate and
 * launchd to finish unloading the service label (verified via `launchctl print`).
 */
export async function bootoutLaunchdService(
  domain: string,
  label: string,
  options?: {
    readPid?: () => Promise<number | null>;
    deps?: LaunchdControlDeps;
  },
): Promise<{ bootedOut: boolean }> {
  const execLaunchctl = options?.deps?.execLaunchctl ?? defaultExecLaunchctl;
  const isAlive = options?.deps?.isAlive ?? isProcessAlive;
  const sleep = options?.deps?.sleep ?? defaultSleep;
  const now = options?.deps?.now ?? Date.now;
  const timeoutMs = options?.deps?.unloadTimeoutMs ?? DEFAULT_LAUNCHD_UNLOAD_TIMEOUT_MS;
  const pollMs = options?.deps?.unloadPollMs ?? DEFAULT_LAUNCHD_UNLOAD_POLL_MS;
  const target = `${domain}/${label}`;

  let pid = options?.readPid ? await options.readPid() : null;
  if (!pid) {
    try {
      const printed = await execLaunchctl(["print", target]);
      pid = parseLaunchctlPrintPid(printed.stdout);
    } catch {
      // Service is not currently loaded in launchd
    }
  }

  let bootedOut = false;
  try {
    await execLaunchctl(["bootout", target]);
    bootedOut = true;
  } catch {
    // Ignore "Could not find service" / "No such process" when already unloaded
  }

  const deadline = now() + timeoutMs;

  if (pid && isAlive(pid)) {
    while (now() < deadline && isAlive(pid)) {
      await sleep(pollMs);
    }
  }

  // Poll `launchctl print` until launchd confirms the job is completely unloaded.
  while (now() < deadline) {
    try {
      await execLaunchctl(["print", target]);
    } catch {
      return { bootedOut };
    }
    await sleep(pollMs);
  }

  return { bootedOut };
}

/**
 * Bootstraps a macOS launchd plist with short retries when launchd returns transient
 * `Bootstrap failed: 5: Input/output error` right after an unload.
 */
export async function bootstrapLaunchdService(
  domain: string,
  plistPath: string,
  options?: { deps?: LaunchdControlDeps },
): Promise<void> {
  const execLaunchctl = options?.deps?.execLaunchctl ?? defaultExecLaunchctl;
  const sleep = options?.deps?.sleep ?? defaultSleep;
  const maxAttempts = Math.max(
    1,
    options?.deps?.bootstrapAttempts ?? DEFAULT_LAUNCHD_BOOTSTRAP_ATTEMPTS,
  );
  const retryDelayMs =
    options?.deps?.bootstrapRetryDelayMs ?? DEFAULT_LAUNCHD_BOOTSTRAP_RETRY_DELAY_MS;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      await execLaunchctl(["bootstrap", domain, plistPath]);
      return;
    } catch (err) {
      if (attempt < maxAttempts && isTransientLaunchdBootstrapError(err)) {
        await sleep(retryDelayMs);
        continue;
      }
      const { stderr, stdout, message } = extractExecErrorOutput(err);
      const detail = stderr || stdout || message;
      throw new Error(
        `Failed to bootstrap launchd service (${plistPath}) after ${attempt} attempt${attempt === 1 ? "" : "s"}: ${detail}`,
        { cause: err },
      );
    }
  }
}

async function readPlistAutostart(filePath: string | null): Promise<boolean> {
  if (!filePath) return false;
  try {
    const xml = await readFile(filePath, "utf8");
    return /<key>RunAtLoad<\/key>\s*<true\/>/.test(xml);
  } catch {
    return false;
  }
}

export const launchdBackend: ServiceBackend = {
  name: "launchd",

  async isAvailable(spec: ManagedServiceSpec): Promise<boolean> {
    if (!isUsingDefaultDataDir(spec)) return false;
    return (spec.platform ?? process.platform) === "darwin";
  },

  isInstalled(spec: ManagedServiceSpec): { installed: boolean; filePath: string | null } {
    if ((spec.platform ?? process.platform) !== "darwin") {
      return { installed: false, filePath: null };
    }
    const filePath = launchdPlistFilePath(spec.launchdLabel, spec.homeDir ?? os.homedir());
    if (!existsSync(filePath)) {
      return { installed: false, filePath: null };
    }
    if (isUsingDefaultDataDir(spec)) {
      return { installed: true, filePath };
    }
    try {
      const meta = parseLaunchdPlistUserMetadata(readFileSync(filePath, "utf8"));
      if (meta.dataDir && path.resolve(meta.dataDir) === path.resolve(spec.dataDir)) {
        return { installed: true, filePath };
      }
    } catch {
      // Ignore unreadable plist
    }
    return { installed: false, filePath: null };
  },

  async start(
    spec: ManagedServiceSpec,
    options: { autostart: boolean; deps?: BackendRuntimeDeps },
  ): Promise<BackendStartOutcome> {
    const domain = launchdDomain();
    const ldeps = options.deps?.launchdDeps;
    const execLaunchctl = ldeps?.execLaunchctl ?? defaultExecLaunchctl;
    const homeDir = spec.homeDir ?? os.homedir();
    const resolvedDir = path.resolve(spec.dataDir);

    // Unload any existing launchd job first so KeepAlive never races with SIGTERM,
    // then clean up any stray detached PID before writing the plist and bootstrapping.
    await bootoutLaunchdService(domain, spec.launchdLabel, {
      readPid: spec.readPid,
      deps: ldeps,
    });
    await stopDetachedProcess(spec);

    const serviceFilePath = launchdPlistFilePath(spec.launchdLabel, homeDir);
    await mkdir(path.dirname(serviceFilePath), { recursive: true });
    const serviceEnv = await resolveManagedServiceEnv({ nodeExecutable: process.execPath });
    await writeFile(
      serviceFilePath,
      renderLaunchdPlist({
        label: spec.launchdLabel,
        nodeExecutable: process.execPath,
        entryScript: spec.entryScript,
        dataDir: resolvedDir,
        logPath: spec.logPath,
        autostart: options.autostart,
        env: serviceEnv,
      }),
      "utf8",
    );
    await bootstrapLaunchdService(domain, serviceFilePath, { deps: ldeps });
    if (!options.autostart) {
      await execLaunchctl(["kickstart", "-k", `${domain}/${spec.launchdLabel}`]);
    }
    return {
      pid: await spec.readPid(),
      autostart: options.autostart,
      serviceFilePath,
      lingerWarning: null,
    };
  },

  async stop(
    spec: ManagedServiceSpec,
    options?: { deps?: BackendRuntimeDeps },
  ): Promise<{ stopped: boolean }> {
    const domain = launchdDomain();
    const { bootedOut } = await bootoutLaunchdService(domain, spec.launchdLabel, {
      readPid: spec.readPid,
      deps: options?.deps?.launchdDeps,
    });
    if (bootedOut) {
      await spec.clearPid();
      return { stopped: true };
    }
    return { stopped: false };
  },

  async restart(
    spec: ManagedServiceSpec,
    options?: { deps?: BackendRuntimeDeps },
  ): Promise<BackendStartOutcome> {
    const domain = launchdDomain();
    const ldeps = options?.deps?.launchdDeps;
    const execLaunchctl = ldeps?.execLaunchctl ?? defaultExecLaunchctl;
    const installed = this.isInstalled(spec);
    const autostart = await readPlistAutostart(installed.filePath);

    if (installed.filePath) {
      let preservedEnv: Record<string, string> | undefined;
      try {
        const existingXml = await readFile(installed.filePath, "utf8");
        const existingMeta = parseLaunchdPlistUserMetadata(existingXml);
        if (Object.keys(existingMeta.env).length > 0) {
          preservedEnv = existingMeta.env;
        }
      } catch {
        // Proceed without preserved env if plist cannot be read
      }
      await bootoutLaunchdService(domain, spec.launchdLabel, {
        readPid: spec.readPid,
        deps: ldeps,
      });
      await stopDetachedProcess(spec);
      await spec.clearPid();
      const serviceEnv = await resolveManagedServiceEnv({ nodeExecutable: process.execPath });
      const refreshedPlist = renderLaunchdPlist({
        label: spec.launchdLabel,
        nodeExecutable: process.execPath,
        entryScript: spec.entryScript,
        dataDir: spec.dataDir,
        logPath: spec.logPath,
        autostart,
        env: serviceEnv,
        preservedEnv,
      });
      await writeFile(installed.filePath, refreshedPlist, "utf8");
      await bootstrapLaunchdService(domain, installed.filePath, { deps: ldeps });
      if (!autostart) {
        await execLaunchctl(["kickstart", "-k", `${domain}/${spec.launchdLabel}`]);
      }
    } else {
      try {
        await execLaunchctl(["kickstart", "-k", `${domain}/${spec.launchdLabel}`]);
      } catch {
        if (installed.filePath) {
          await bootstrapLaunchdService(domain, installed.filePath, { deps: ldeps });
        }
      }
    }

    return {
      pid: await spec.readPid(),
      autostart,
      serviceFilePath: installed.filePath,
      lingerWarning: null,
    };
  },

  async cleanup(
    spec: ManagedServiceSpec,
    options?: { deps?: BackendRuntimeDeps },
  ): Promise<{ stopped: boolean; removedServiceFile: string | null }> {
    const stopRes = await this.stop(spec, options);
    const installed = this.isInstalled(spec);
    let removedServiceFile: string | null = null;
    if (installed.filePath) {
      await rm(installed.filePath, { force: true });
      removedServiceFile = installed.filePath;
    }
    return { stopped: stopRes.stopped, removedServiceFile };
  },

  async status(
    spec: ManagedServiceSpec,
    options?: { deps?: BackendRuntimeDeps },
  ): Promise<BackendStatusOutcome> {
    const installed = this.isInstalled(spec);
    const ldeps = options?.deps?.launchdDeps;
    const isAlive = ldeps?.isAlive ?? isProcessAlive;
    const trackedPid = await spec.readPid();
    let pid = trackedPid && isAlive(trackedPid) ? trackedPid : null;
    if (!pid && installed.installed) {
      try {
        const execLaunchctl = ldeps?.execLaunchctl ?? defaultExecLaunchctl;
        const printed = await execLaunchctl(["print", `${launchdDomain()}/${spec.launchdLabel}`]);
        const launchdPid = parseLaunchctlPrintPid(printed.stdout);
        if (launchdPid && isAlive(launchdPid)) {
          pid = launchdPid;
        }
      } catch {
        // Not currently loaded
      }
    }
    const autostart = await readPlistAutostart(installed.filePath);
    return {
      running: pid !== null,
      pid,
      serviceInstalled: installed.installed,
      serviceFilePath: installed.filePath,
      autostart,
      lingerWarning: null,
    };
  },
};
