import { execFile, spawn } from "node:child_process";
import { closeSync, existsSync, openSync, unwatchFile, watchFile } from "node:fs";
import { mkdir, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type RuntimeBackend = "systemd-user" | "launchd" | "detached";

export interface ManagedServiceSpec {
  kind: "daemon" | "node";
  description: string;
  systemdUnit: string;
  launchdLabel: string;
  defaultDataDir: string;
  dataDir: string;
  entryScript: string;
  logPath: string;
  readPid: () => Promise<number | null>;
  clearPid: () => Promise<void>;
  /** Optional home directory override for isolated unit tests. */
  homeDir?: string;
  /** Optional platform override for isolated unit tests. */
  platform?: NodeJS.Platform;
}

export interface ManagedStartResult {
  backend: RuntimeBackend;
  pid: number | null;
  autostart: boolean;
  ready: boolean;
  logPath: string;
  serviceFilePath: string | null;
  lingerWarning: string | null;
}

export interface ManagedStatusResult {
  running: boolean;
  backend: RuntimeBackend | "none";
  pid: number | null;
  serviceInstalled: boolean;
  serviceFilePath: string | null;
  autostart: boolean;
  logPath: string;
  lingerWarning: string | null;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

function escapeSystemdArg(arg: string): string {
  if (/^[A-Za-z0-9_./:-]+$/.test(arg)) return arg;
  return `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function systemdUnitFilePath(unitName: string, homeDir = os.homedir()): string {
  return path.join(homeDir, ".config", "systemd", "user", unitName);
}

export function launchdPlistFilePath(label: string, homeDir = os.homedir()): string {
  return path.join(homeDir, "Library", "LaunchAgents", `${label}.plist`);
}

/**
 * Generates a systemd --user unit file pointing only to `--data-dir` (never embedding tokens).
 * Uses `Restart=on-failure` so intentional stops or graceful `--drain` exits (code 0) stay stopped
 * while crashes restart automatically.
 */
export function renderSystemdUserUnit(options: {
  description: string;
  nodeExecutable: string;
  entryScript: string;
  dataDir: string;
  logPath?: string;
}): string {
  const resolvedDataDir = path.resolve(options.dataDir);
  const execStart = [options.nodeExecutable, options.entryScript, "--data-dir", resolvedDataDir]
    .map(escapeSystemdArg)
    .join(" ");

  const envFile = path.join(resolvedDataDir, "env");
  const lines = [
    "[Unit]",
    `Description=${options.description}`,
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    `EnvironmentFile=-${escapeSystemdArg(envFile)}`,
    `ExecStart=${execStart}`,
    "Restart=on-failure",
    "RestartSec=3",
    "KillMode=process",
  ];
  if (options.logPath) {
    lines.push(`StandardOutput=append:${path.resolve(options.logPath)}`);
    lines.push(`StandardError=append:${path.resolve(options.logPath)}`);
  }
  lines.push("", "[Install]", "WantedBy=default.target", "");
  return lines.join("\n");
}

/**
 * Generates a macOS launchd user agent plist pointing only to `--data-dir`.
 * Uses `KeepAlive -> { SuccessfulExit: false }` so clean stops/drains stay stopped while crashes recover.
 */
export function renderLaunchdPlist(options: {
  label: string;
  nodeExecutable: string;
  entryScript: string;
  dataDir: string;
  logPath: string;
  autostart: boolean;
}): string {
  const resolvedDir = path.resolve(options.dataDir);
  const resolvedLog = path.resolve(options.logPath);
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

function isUsingDefaultDataDir(spec: ManagedServiceSpec): boolean {
  return path.resolve(spec.dataDir) === path.resolve(spec.defaultDataDir);
}

async function isSystemdUserAvailable(): Promise<boolean> {
  try {
    await execFileAsync("systemctl", ["--user", "show-environment"], { timeout: 2_000 });
    return true;
  } catch {
    return false;
  }
}

async function checkLinuxLingerWarning(): Promise<string | null> {
  try {
    const user = os.userInfo().username;
    const { stdout } = await execFileAsync(
      "loginctl",
      ["show-user", user, "--property=Linger", "--value"],
      { timeout: 2_000 },
    );
    if (stdout.trim().toLowerCase() === "yes") {
      return null;
    }
    return `Linux user linger is off — SSH logout may stop user services until you run: sudo loginctl enable-linger ${user}`;
  } catch {
    return null;
  }
}

export async function detectRuntimeBackend(
  spec: ManagedServiceSpec,
  options?: { probeSystemd?: () => Promise<boolean> },
): Promise<RuntimeBackend> {
  if (!isUsingDefaultDataDir(spec)) {
    return "detached";
  }
  const platform = spec.platform ?? process.platform;
  if (platform === "linux") {
    const available = options?.probeSystemd
      ? await options.probeSystemd()
      : await isSystemdUserAvailable();
    return available ? "systemd-user" : "detached";
  }
  if (platform === "darwin") {
    return "launchd";
  }
  return "detached";
}

function getInstalledServiceInfo(spec: ManagedServiceSpec): {
  backend: "systemd-user" | "launchd" | null;
  filePath: string | null;
} {
  if (!isUsingDefaultDataDir(spec)) {
    return { backend: null, filePath: null };
  }
  const platform = spec.platform ?? process.platform;
  const homeDir = spec.homeDir ?? os.homedir();
  if (platform === "linux") {
    const p = systemdUnitFilePath(spec.systemdUnit, homeDir);
    if (existsSync(p)) return { backend: "systemd-user", filePath: p };
  } else if (platform === "darwin") {
    const p = launchdPlistFilePath(spec.launchdLabel, homeDir);
    if (existsSync(p)) return { backend: "launchd", filePath: p };
  }
  return { backend: null, filePath: null };
}

async function getSystemdUnitStatus(unit: string): Promise<{
  active: boolean;
  pid: number | null;
  enabled: boolean;
}> {
  let active = false;
  let pid: number | null = null;
  let enabled = false;
  try {
    const { stdout } = await execFileAsync(
      "systemctl",
      ["--user", "show", unit, "--property=ActiveState,MainPID,UnitFileState"],
      { timeout: 2_000 },
    );
    for (const line of stdout.split(/\r?\n/)) {
      const [key, val] = line.split("=", 2);
      if (key === "ActiveState") {
        active = val === "active" || val === "activating";
      } else if (key === "MainPID") {
        const parsed = Number(val);
        if (Number.isInteger(parsed) && parsed > 0) pid = parsed;
      } else if (key === "UnitFileState") {
        enabled = val === "enabled";
      }
    }
  } catch {
    // Service not loaded or systemd unreachable
  }
  return { active, pid, enabled };
}

function launchdDomain(): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return `gui/${uid}`;
}

async function waitForPidExit(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return !isProcessAlive(pid);
}

async function stopDetachedPid(spec: ManagedServiceSpec, signal: NodeJS.Signals): Promise<boolean> {
  const pid = await spec.readPid();
  if (!pid || !isProcessAlive(pid)) {
    await spec.clearPid();
    return false;
  }
  try {
    process.kill(pid, signal);
  } catch {
    await spec.clearPid();
    return false;
  }
  if (signal === "SIGTERM") {
    await waitForPidExit(pid, 5_000);
    await spec.clearPid();
  }
  return true;
}

export interface LaunchdControlDeps {
  execLaunchctl?: (args: string[]) => Promise<{ stdout: string; stderr: string }>;
  isAlive?: (pid: number) => boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  unloadTimeoutMs?: number;
  unloadPollMs?: number;
  bootstrapAttempts?: number;
  bootstrapRetryDelayMs?: number;
}

export type InstalledCliExecFn = (
  file: string,
  args: string[],
  options: { timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv; shell?: boolean },
) => Promise<{ stdout: string; stderr: string }>;

const DEFAULT_LAUNCHD_UNLOAD_TIMEOUT_MS = 5_000;
const DEFAULT_LAUNCHD_UNLOAD_POLL_MS = 100;
const DEFAULT_LAUNCHD_BOOTSTRAP_ATTEMPTS = 5;
const DEFAULT_LAUNCHD_BOOTSTRAP_RETRY_DELAY_MS = 300;

function extractExecErrorOutput(err: unknown): {
  stdout: string;
  stderr: string;
  message: string;
} {
  if (typeof err === "object" && err !== null) {
    const rec = err as { stdout?: unknown; stderr?: unknown; message?: unknown };
    const stdout = typeof rec.stdout === "string" ? rec.stdout.trim() : "";
    const stderr = typeof rec.stderr === "string" ? rec.stderr.trim() : "";
    const message = typeof rec.message === "string" ? rec.message.trim() : String(err);
    return { stdout, stderr, message };
  }
  return { stdout: "", stderr: "", message: String(err) };
}

function defaultExecLaunchctl(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync("launchctl", args, { encoding: "utf8" });
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseLaunchctlPrintPid(output: string): number | null {
  const match = /\bpid\s*=\s*(\d+)\b/.exec(output);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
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

/**
 * Restarts a managed daemon or node service by invoking the newly installed CLI binary,
 * ensuring service units/plists are rewritten with the newly installed package paths.
 */
export async function restartServiceViaInstalledCli(options: {
  cliBinName: string;
  kind: "daemon" | "node";
  dataDir: string;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  execFileFn?: InstalledCliExecFn;
}): Promise<{ stdout: string; stderr: string }> {
  const platform = options.platform ?? process.platform;
  const bin = platform === "win32" ? `${options.cliBinName}.cmd` : options.cliBinName;
  const resolvedDir = path.resolve(options.dataDir);
  const args = [options.kind, "restart", "--data-dir", resolvedDir];
  const runExec: InstalledCliExecFn =
    options.execFileFn ??
    ((file, execArgs, execOpts) =>
      execFileAsync(file, execArgs, { ...execOpts, encoding: "utf8" }));

  try {
    return await runExec(bin, args, {
      timeout: options.timeoutMs ?? 30_000,
      maxBuffer: 1024 * 1024,
      env: process.env,
      ...(platform === "win32" ? { shell: true } : {}),
    });
  } catch (err) {
    const { stderr, stdout, message } = extractExecErrorOutput(err);
    const detail = stderr || stdout || message;
    throw new Error(`Failed to restart ${options.kind} via '${bin} ${args.join(" ")}': ${detail}`, {
      cause: err,
    });
  }
}

/**
 * Restarts running local daemon and/or node services after a global package upgrade by
 * delegating to the newly installed CLI binary instead of restarting in-process with stale paths.
 */
export async function runPostUpgradeRestarts(options: {
  cliBinName: string;
  daemonLabel: string;
  nodeLabel: string;
  daemonRunning: boolean;
  daemonDataDir: string;
  nodeRunning: boolean;
  nodeDataDir: string;
  waitDaemonReady?: () => Promise<boolean>;
  daemonReadyTimeoutMs?: number;
  platform?: NodeJS.Platform;
  execFileFn?: InstalledCliExecFn;
  sleep?: (ms: number) => Promise<void>;
}): Promise<string[]> {
  const restarted: string[] = [];
  const sleep = options.sleep ?? defaultSleep;

  if (options.daemonRunning) {
    await restartServiceViaInstalledCli({
      cliBinName: options.cliBinName,
      kind: "daemon",
      dataDir: options.daemonDataDir,
      platform: options.platform,
      execFileFn: options.execFileFn,
    });
    if (options.waitDaemonReady) {
      const deadline = Date.now() + (options.daemonReadyTimeoutMs ?? 8_000);
      while (Date.now() < deadline) {
        try {
          if (await options.waitDaemonReady()) break;
        } catch {
          // Keep polling until ready
        }
        await sleep(200);
      }
    }
    restarted.push(options.daemonLabel);
  }

  if (options.nodeRunning) {
    await restartServiceViaInstalledCli({
      cliBinName: options.cliBinName,
      kind: "node",
      dataDir: options.nodeDataDir,
      platform: options.platform,
      execFileFn: options.execFileFn,
    });
    restarted.push(options.nodeLabel);
  }

  return restarted;
}

export async function startManagedProcess(
  spec: ManagedServiceSpec,
  options: {
    autostart: boolean;
    waitReady?: () => Promise<boolean>;
    launchdDeps?: LaunchdControlDeps;
  },
): Promise<ManagedStartResult> {
  const resolvedDir = path.resolve(spec.dataDir);
  await mkdir(resolvedDir, { recursive: true });
  const backend = await detectRuntimeBackend(spec);
  const homeDir = spec.homeDir ?? os.homedir();

  let serviceFilePath: string | null = null;
  let lingerWarning: string | null = null;
  let spawnedPid: number | null = null;

  if (backend === "systemd-user") {
    // Stop any legacy detached process before handing off to systemd so no duplicate binds occur.
    const unitState = await getSystemdUnitStatus(spec.systemdUnit);
    if (!unitState.active) {
      await stopDetachedPid(spec, "SIGTERM");
    }

    serviceFilePath = systemdUnitFilePath(spec.systemdUnit, homeDir);
    await mkdir(path.dirname(serviceFilePath), { recursive: true });
    await writeFile(
      serviceFilePath,
      renderSystemdUserUnit({
        description: spec.description,
        nodeExecutable: process.execPath,
        entryScript: spec.entryScript,
        dataDir: resolvedDir,
        logPath: spec.logPath,
      }),
      "utf8",
    );
    await execFileAsync("systemctl", ["--user", "daemon-reload"]);
    if (options.autostart) {
      await execFileAsync("systemctl", ["--user", "enable", spec.systemdUnit]);
    } else {
      await execFileAsync("systemctl", ["--user", "disable", spec.systemdUnit]).catch(() => {});
    }
    await execFileAsync("systemctl", ["--user", "restart", spec.systemdUnit]);
    lingerWarning = await checkLinuxLingerWarning();
  } else if (backend === "launchd") {
    const domain = launchdDomain();
    const execLaunchctl = options.launchdDeps?.execLaunchctl ?? defaultExecLaunchctl;
    // Unload any existing launchd job first so KeepAlive never races with SIGTERM,
    // then clean up any stray detached PID before writing the plist and bootstrapping.
    await bootoutLaunchdService(domain, spec.launchdLabel, {
      readPid: spec.readPid,
      deps: options.launchdDeps,
    });
    await stopDetachedPid(spec, "SIGTERM");
    serviceFilePath = launchdPlistFilePath(spec.launchdLabel, homeDir);
    await mkdir(path.dirname(serviceFilePath), { recursive: true });
    await writeFile(
      serviceFilePath,
      renderLaunchdPlist({
        label: spec.launchdLabel,
        nodeExecutable: process.execPath,
        entryScript: spec.entryScript,
        dataDir: resolvedDir,
        logPath: spec.logPath,
        autostart: options.autostart,
      }),
      "utf8",
    );
    await bootstrapLaunchdService(domain, serviceFilePath, { deps: options.launchdDeps });
    if (!options.autostart) {
      await execLaunchctl(["kickstart", "-k", `${domain}/${spec.launchdLabel}`]);
    }
  } else {
    await stopDetachedPid(spec, "SIGTERM");
    const outFd = openSync(spec.logPath, "a");
    const child = spawn(process.execPath, [spec.entryScript, "--data-dir", resolvedDir], {
      detached: true,
      windowsHide: true,
      stdio: ["ignore", outFd, outFd],
      env: process.env,
    });
    closeSync(outFd);
    child.unref();
    if (!child.pid) {
      throw new Error(`Failed to spawn background ${spec.kind} process.`);
    }
    spawnedPid = child.pid;
  }

  let ready = false;
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (backend === "detached" && spawnedPid && !isProcessAlive(spawnedPid)) {
      throw new Error(`Background ${spec.kind} exited early. Inspect logs at: ${spec.logPath}`);
    }
    if (options.waitReady) {
      try {
        if (await options.waitReady()) {
          ready = true;
          break;
        }
      } catch {
        // Keep polling
      }
    } else {
      const pid = await spec.readPid();
      if (pid && isProcessAlive(pid)) {
        ready = true;
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  let finalPid = spawnedPid ?? (await spec.readPid());
  if (backend === "systemd-user") {
    const unitState = await getSystemdUnitStatus(spec.systemdUnit);
    if (unitState.pid) finalPid = unitState.pid;
  }

  return {
    backend,
    pid: finalPid && isProcessAlive(finalPid) ? finalPid : finalPid,
    autostart: backend === "detached" ? false : options.autostart,
    ready,
    logPath: spec.logPath,
    serviceFilePath,
    lingerWarning,
  };
}

export async function stopManagedProcess(
  spec: ManagedServiceSpec,
  options?: { drain?: boolean; launchdDeps?: LaunchdControlDeps },
): Promise<{ stopped: boolean; drained: boolean; backend: RuntimeBackend | "none" }> {
  const installed = getInstalledServiceInfo(spec);

  if (options?.drain) {
    // Graceful drain via SIGUSR1: unit uses Restart=on-failure / SuccessfulExit=false so clean exit won't revive it.
    let pid = await spec.readPid();
    if (!pid && installed.backend === "systemd-user") {
      pid = (await getSystemdUnitStatus(spec.systemdUnit)).pid;
    }
    if (!pid || !isProcessAlive(pid)) {
      return { stopped: false, drained: false, backend: installed.backend ?? "none" };
    }
    process.kill(pid, "SIGUSR1");
    return { stopped: true, drained: true, backend: installed.backend ?? "detached" };
  }

  if (installed.backend === "systemd-user") {
    const state = await getSystemdUnitStatus(spec.systemdUnit);
    if (state.active) {
      await execFileAsync("systemctl", ["--user", "stop", spec.systemdUnit]);
      if (state.pid) {
        await waitForPidExit(state.pid, 5_000);
      }
      await spec.clearPid();
      return { stopped: true, drained: false, backend: "systemd-user" };
    }
  } else if (installed.backend === "launchd") {
    const domain = launchdDomain();
    const { bootedOut } = await bootoutLaunchdService(domain, spec.launchdLabel, {
      readPid: spec.readPid,
      deps: options?.launchdDeps,
    });
    if (bootedOut) {
      await spec.clearPid();
      return { stopped: true, drained: false, backend: "launchd" };
    }
  }

  const stoppedDetached = await stopDetachedPid(spec, "SIGTERM");
  return {
    stopped: stoppedDetached,
    drained: false,
    backend: stoppedDetached ? "detached" : (installed.backend ?? "none"),
  };
}

export async function restartManagedProcess(
  spec: ManagedServiceSpec,
  options?: { waitReady?: () => Promise<boolean>; launchdDeps?: LaunchdControlDeps },
): Promise<ManagedStartResult> {
  const status = await getManagedStatus(spec);
  if (status.serviceInstalled && status.backend === "systemd-user") {
    // Refresh the installed unit's ExecStart so upgrades that change the package install path take effect
    if (status.serviceFilePath && isUsingDefaultDataDir(spec)) {
      const refreshedUnit = renderSystemdUserUnit({
        description: spec.description,
        nodeExecutable: process.execPath,
        entryScript: spec.entryScript,
        dataDir: spec.dataDir,
        logPath: spec.logPath,
      });
      await writeFile(status.serviceFilePath, refreshedUnit, "utf8");
      await execFileAsync("systemctl", ["--user", "daemon-reload"]);
    }
    await execFileAsync("systemctl", ["--user", "restart", spec.systemdUnit]);
    let ready = false;
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      if (options?.waitReady) {
        try {
          if (await options.waitReady()) {
            ready = true;
            break;
          }
        } catch {
          // Retry until ready
        }
      } else {
        const s = await getSystemdUnitStatus(spec.systemdUnit);
        if (s.active && s.pid) {
          ready = true;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    const after = await getSystemdUnitStatus(spec.systemdUnit);
    return {
      backend: "systemd-user",
      pid: after.pid,
      autostart: after.enabled,
      ready,
      logPath: spec.logPath,
      serviceFilePath: status.serviceFilePath,
      lingerWarning: await checkLinuxLingerWarning(),
    };
  }

  if (status.serviceInstalled && status.backend === "launchd") {
    const domain = launchdDomain();
    const execLaunchctl = options?.launchdDeps?.execLaunchctl ?? defaultExecLaunchctl;
    if (status.serviceFilePath && isUsingDefaultDataDir(spec)) {
      await bootoutLaunchdService(domain, spec.launchdLabel, {
        readPid: spec.readPid,
        deps: options?.launchdDeps,
      });
      const refreshedPlist = renderLaunchdPlist({
        label: spec.launchdLabel,
        nodeExecutable: process.execPath,
        entryScript: spec.entryScript,
        dataDir: spec.dataDir,
        logPath: spec.logPath,
        autostart: status.autostart,
      });
      await writeFile(status.serviceFilePath, refreshedPlist, "utf8");
      await bootstrapLaunchdService(domain, status.serviceFilePath, {
        deps: options?.launchdDeps,
      });
      if (!status.autostart) {
        await execLaunchctl(["kickstart", "-k", `${domain}/${spec.launchdLabel}`]);
      }
    } else {
      try {
        await execLaunchctl(["kickstart", "-k", `${domain}/${spec.launchdLabel}`]);
      } catch {
        if (status.serviceFilePath) {
          await bootstrapLaunchdService(domain, status.serviceFilePath, {
            deps: options?.launchdDeps,
          });
        }
      }
    }
    let ready = false;
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      if (options?.waitReady) {
        try {
          if (await options.waitReady()) {
            ready = true;
            break;
          }
        } catch {
          // Retry until ready
        }
      } else {
        const pid = await spec.readPid();
        if (pid && isProcessAlive(pid)) {
          ready = true;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    return {
      backend: "launchd",
      pid: await spec.readPid(),
      autostart: status.autostart,
      ready,
      logPath: spec.logPath,
      serviceFilePath: status.serviceFilePath,
      lingerWarning: null,
    };
  }

  await stopManagedProcess(spec);
  return startManagedProcess(spec, {
    autostart: status.serviceInstalled ? status.autostart : true,
    waitReady: options?.waitReady,
  });
}

export async function cleanupManagedService(spec: ManagedServiceSpec): Promise<{
  stopped: boolean;
  removedServiceFile: string | null;
}> {
  const stopRes = await stopManagedProcess(spec);
  const installed = getInstalledServiceInfo(spec);
  let removedServiceFile: string | null = null;

  if (installed.backend === "systemd-user" && installed.filePath) {
    await execFileAsync("systemctl", ["--user", "disable", "--now", spec.systemdUnit]).catch(
      () => {},
    );
    await rm(installed.filePath, { force: true });
    await execFileAsync("systemctl", ["--user", "daemon-reload"]).catch(() => {});
    removedServiceFile = installed.filePath;
  } else if (installed.backend === "launchd" && installed.filePath) {
    await bootoutLaunchdService(launchdDomain(), spec.launchdLabel, { readPid: spec.readPid });
    await rm(installed.filePath, { force: true });
    removedServiceFile = installed.filePath;
  }

  await spec.clearPid();
  return { stopped: stopRes.stopped, removedServiceFile };
}

export async function getManagedStatus(spec: ManagedServiceSpec): Promise<ManagedStatusResult> {
  const installed = getInstalledServiceInfo(spec);
  const trackedPid = await spec.readPid();
  const pidAlive = trackedPid ? isProcessAlive(trackedPid) : false;

  if (installed.backend === "systemd-user") {
    const unitState = await getSystemdUnitStatus(spec.systemdUnit);
    const pid = unitState.pid ?? (pidAlive ? trackedPid : null);
    const running = unitState.active || pidAlive;
    return {
      running,
      backend: "systemd-user",
      pid,
      serviceInstalled: true,
      serviceFilePath: installed.filePath,
      autostart: unitState.enabled,
      logPath: spec.logPath,
      lingerWarning: running ? await checkLinuxLingerWarning() : null,
    };
  }

  if (installed.backend === "launchd") {
    let autostart = false;
    if (installed.filePath) {
      try {
        const xml = await readFile(installed.filePath, "utf8");
        autostart = /<key>RunAtLoad<\/key>\s*<true\/>/.test(xml);
      } catch {
        // Ignore read error
      }
    }
    return {
      running: pidAlive,
      backend: "launchd",
      pid: pidAlive ? trackedPid : null,
      serviceInstalled: true,
      serviceFilePath: installed.filePath,
      autostart,
      logPath: spec.logPath,
      lingerWarning: null,
    };
  }

  return {
    running: pidAlive,
    backend: pidAlive ? "detached" : "none",
    pid: pidAlive ? trackedPid : null,
    serviceInstalled: false,
    serviceFilePath: null,
    autostart: false,
    logPath: spec.logPath,
    lingerWarning: null,
  };
}

export async function viewManagedLogs(
  spec: ManagedServiceSpec,
  options: { lines: number; follow: boolean },
): Promise<void> {
  const hasLogFile = existsSync(spec.logPath);
  const installed = getInstalledServiceInfo(spec);

  if (!hasLogFile && installed.backend === "systemd-user") {
    const args = ["--user", "-u", spec.systemdUnit, "-n", String(options.lines), "--no-pager"];
    if (options.follow) args.push("-f");
    await new Promise<void>((resolve, reject) => {
      const child = spawn("journalctl", args, { stdio: "inherit" });
      child.on("error", reject);
      child.on("exit", () => resolve());
    });
    return;
  }

  if (!hasLogFile) {
    console.log(`No log file found at ${spec.logPath}.`);
    return;
  }

  if (options.follow) {
    if (process.platform !== "win32") {
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn("tail", ["-n", String(options.lines), "-f", spec.logPath], {
            stdio: "inherit",
          });
          child.on("error", reject);
          child.on("exit", () => resolve());
        });
        return;
      } catch {
        // Fall through to cross-platform pure-Node follower
      }
    }

    const initial = await readFile(spec.logPath, "utf8");
    const initialLines = initial.split(/\r?\n/);
    const tail = initialLines.slice(-Math.max(1, options.lines)).join("\n");
    if (tail) process.stdout.write(`${tail}\n`);

    let offset = (await stat(spec.logPath)).size;
    await new Promise<void>((resolve) => {
      const cleanup = () => {
        unwatchFile(spec.logPath);
        process.off("SIGINT", cleanup);
        process.off("SIGTERM", cleanup);
        resolve();
      };
      process.on("SIGINT", cleanup);
      process.on("SIGTERM", cleanup);
      watchFile(spec.logPath, { interval: 400 }, (curr) => {
        if (curr.size < offset) {
          offset = 0;
        }
        if (curr.size <= offset) return;
        const length = curr.size - offset;
        const start = offset;
        offset = curr.size;
        void open(spec.logPath, "r")
          .then(async (fh) => {
            try {
              const buf = Buffer.alloc(length);
              await fh.read(buf, 0, length, start);
              process.stdout.write(buf.toString("utf8"));
            } finally {
              await fh.close();
            }
          })
          .catch(() => {});
      });
    });
    return;
  }

  const content = await readFile(spec.logPath, "utf8");
  const allLines = content.split(/\r?\n/);
  const tail = allLines.slice(-Math.max(1, options.lines)).join("\n");
  if (tail) {
    console.log(tail);
  }
}
