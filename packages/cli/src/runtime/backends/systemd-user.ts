import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { filterAllowlistedServiceEnv, isProcessAlive, resolveManagedServiceEnv } from "@vael/node";
import {
  type BackendRuntimeDeps,
  type BackendStartOutcome,
  type BackendStatusOutcome,
  defaultSleep,
  isUsingDefaultDataDir,
  type ManagedServiceSpec,
  type ServiceBackend,
  type SystemdDeps,
} from "../types.js";
import { stopDetachedProcess } from "./detached.js";

const execFileAsync = promisify(execFile);

function escapeSystemdArg(arg: string): string {
  if (/^[A-Za-z0-9_./:-]+$/.test(arg)) return arg;
  return `"${arg.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function formatSystemdEnvironmentLine(key: string, value: string): string {
  // Escape backslashes, double quotes, and `%` specifiers inside quoted systemd Environment= entries.
  const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");
  return `Environment="${key}=${escaped}"`;
}

export function systemdUnitFilePath(unitName: string, homeDir = os.homedir()): string {
  return path.join(homeDir, ".config", "systemd", "user", unitName);
}

function unescapeSystemdQuoted(raw: string): string {
  return raw.replace(/%%/g, "%").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
}

function tokenizeSystemdExecStart(line: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inQuotes = false;
  let hasToken = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === undefined) break;
    if (inQuotes) {
      if (ch === "\\" && i + 1 < line.length) {
        current += line[i + 1];
        i += 1;
        hasToken = true;
        continue;
      }
      if (ch === '"') {
        inQuotes = false;
        hasToken = true;
        continue;
      }
      current += ch;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(current);
  return tokens;
}

/**
 * Extracts user-configured `Environment=` entries and `--data-dir` from an existing
 * `systemd --user` unit file so `restart()` preserves custom configuration across upgrades.
 */
export function parseSystemdUnitUserMetadata(content: string): {
  env: Record<string, string>;
  dataDir: string | null;
} {
  const env: Record<string, string> = {};
  let dataDir: string | null = null;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith(";")) continue;

    if (line.startsWith("Environment=")) {
      const rest = line.slice("Environment=".length).trim();
      const entry =
        rest.length >= 2 && rest.startsWith('"') && rest.endsWith('"')
          ? unescapeSystemdQuoted(rest.slice(1, -1))
          : rest;
      const eqIdx = entry.indexOf("=");
      if (eqIdx > 0) {
        const key = entry.slice(0, eqIdx).trim();
        const val = entry.slice(eqIdx + 1);
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
          env[key] = val;
        }
      }
      continue;
    }

    if (line.startsWith("ExecStart=")) {
      const tokens = tokenizeSystemdExecStart(line.slice("ExecStart=".length).trim());
      for (let i = 0; i < tokens.length; i += 1) {
        const tok = tokens[i];
        if (tok === "--data-dir") {
          const next = tokens[i + 1];
          if (next?.trim()) dataDir = next.trim();
          break;
        }
        if (tok?.startsWith("--data-dir=")) {
          const val = tok.slice("--data-dir=".length).trim();
          if (val) dataDir = val;
          break;
        }
      }
    }
  }

  return { env, dataDir };
}

/**
 * Generates a systemd --user unit file pointing only to `--data-dir` (never embedding tokens).
 * Persists strictly allowlisted non-secret path variables (`PATH`, `PNPM_HOME`) before
 * `EnvironmentFile=-<dataDir>/env` so user overrides in `<dataDir>/env` still take precedence.
 * When `preservedEnv` is supplied (only during upgrade `restart()` from an already-installed unit),
 * preserves existing user-authored `Environment=` entries that are not part of the refreshed
 * toolchain allowlist.
 * Uses `Restart=on-failure` so intentional stops or graceful `--drain` exits (code 0) stay stopped
 * while crashes restart automatically.
 */
export function renderSystemdUserUnit(options: {
  description: string;
  nodeExecutable: string;
  entryScript: string;
  dataDir: string;
  logPath?: string;
  env?: Record<string, string>;
  preservedEnv?: Record<string, string>;
}): string {
  const resolvedDataDir = path.resolve(options.dataDir);
  const execStart = [options.nodeExecutable, options.entryScript, "--data-dir", resolvedDataDir]
    .map(escapeSystemdArg)
    .join(" ");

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
  const envLines = Object.entries(mergedEnv).map(([key, val]) =>
    formatSystemdEnvironmentLine(key, val),
  );

  const envFile = path.join(resolvedDataDir, "env");
  const lines = [
    "[Unit]",
    `Description=${options.description}`,
    "After=network-online.target",
    "Wants=network-online.target",
    "",
    "[Service]",
    "Type=simple",
    ...envLines,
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

function defaultExecSystemctl(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync("systemctl", args, { encoding: "utf8" });
}

export async function isSystemdUserAvailable(deps?: SystemdDeps): Promise<boolean> {
  const execSystemctl = deps?.execSystemctl ?? defaultExecSystemctl;
  try {
    await execSystemctl(["--user", "show-environment"]);
    return true;
  } catch {
    return false;
  }
}

export async function checkLinuxLingerWarning(): Promise<string | null> {
  try {
    const user = os.userInfo().username;
    const { stdout } = await execFileAsync(
      "loginctl",
      ["show-user", user, "--property=Linger", "--value"],
      { timeout: 2_000, encoding: "utf8" },
    );
    if (stdout.trim().toLowerCase() === "yes") {
      return null;
    }
    return `Linux user linger is off — SSH logout may stop user services until you run: sudo loginctl enable-linger ${user}`;
  } catch {
    return null;
  }
}

export async function getSystemdUnitStatus(
  unit: string,
  deps?: SystemdDeps,
): Promise<{
  active: boolean;
  pid: number | null;
  enabled: boolean;
}> {
  const execSystemctl = deps?.execSystemctl ?? defaultExecSystemctl;
  let active = false;
  let pid: number | null = null;
  let enabled = false;
  try {
    const { stdout } = await execSystemctl([
      "--user",
      "show",
      unit,
      "--property=ActiveState,MainPID,UnitFileState",
    ]);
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

async function waitForPidExit(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await defaultSleep(100);
  }
  return !isProcessAlive(pid);
}

export const systemdUserBackend: ServiceBackend = {
  name: "systemd-user",

  async isAvailable(spec: ManagedServiceSpec, deps?: BackendRuntimeDeps): Promise<boolean> {
    if (!isUsingDefaultDataDir(spec)) return false;
    const platform = spec.platform ?? process.platform;
    if (platform !== "linux") return false;
    return await isSystemdUserAvailable(deps?.systemdDeps);
  },

  isInstalled(spec: ManagedServiceSpec): { installed: boolean; filePath: string | null } {
    const platform = spec.platform ?? process.platform;
    if (platform !== "linux") return { installed: false, filePath: null };
    const filePath = systemdUnitFilePath(spec.systemdUnit, spec.homeDir ?? os.homedir());
    if (!existsSync(filePath)) {
      return { installed: false, filePath: null };
    }
    if (isUsingDefaultDataDir(spec)) {
      return { installed: true, filePath };
    }
    try {
      const meta = parseSystemdUnitUserMetadata(readFileSync(filePath, "utf8"));
      if (meta.dataDir && path.resolve(meta.dataDir) === path.resolve(spec.dataDir)) {
        return { installed: true, filePath };
      }
    } catch {
      // Ignore unreadable unit file
    }
    return { installed: false, filePath: null };
  },

  async start(
    spec: ManagedServiceSpec,
    options: { autostart: boolean; deps?: BackendRuntimeDeps },
  ): Promise<BackendStartOutcome> {
    const sdeps = options.deps?.systemdDeps;
    const execSystemctl = sdeps?.execSystemctl ?? defaultExecSystemctl;
    const checkLinger = sdeps?.checkLinger ?? checkLinuxLingerWarning;
    const resolvedDir = path.resolve(spec.dataDir);
    const homeDir = spec.homeDir ?? os.homedir();

    // Stop any legacy detached process before handing off to systemd so no duplicate binds occur.
    const unitState = await getSystemdUnitStatus(spec.systemdUnit, sdeps);
    if (!unitState.active) {
      await stopDetachedProcess(spec);
    }

    const serviceFilePath = systemdUnitFilePath(spec.systemdUnit, homeDir);
    await mkdir(path.dirname(serviceFilePath), { recursive: true });
    const serviceEnv = await resolveManagedServiceEnv({ nodeExecutable: process.execPath });
    await writeFile(
      serviceFilePath,
      renderSystemdUserUnit({
        description: spec.description,
        nodeExecutable: process.execPath,
        entryScript: spec.entryScript,
        dataDir: resolvedDir,
        logPath: spec.logPath,
        env: serviceEnv,
      }),
      "utf8",
    );
    await execSystemctl(["--user", "daemon-reload"]);
    if (options.autostart) {
      await execSystemctl(["--user", "enable", spec.systemdUnit]);
    } else {
      await execSystemctl(["--user", "disable", spec.systemdUnit]).catch(() => {});
    }
    await execSystemctl(["--user", "restart", spec.systemdUnit]);

    const after = await getSystemdUnitStatus(spec.systemdUnit, sdeps);
    return {
      pid: after.pid,
      autostart: options.autostart,
      serviceFilePath,
      lingerWarning: await checkLinger(),
    };
  },

  async stop(
    spec: ManagedServiceSpec,
    options?: { deps?: BackendRuntimeDeps },
  ): Promise<{ stopped: boolean }> {
    const sdeps = options?.deps?.systemdDeps;
    const execSystemctl = sdeps?.execSystemctl ?? defaultExecSystemctl;
    const state = await getSystemdUnitStatus(spec.systemdUnit, sdeps);
    if (state.active) {
      await execSystemctl(["--user", "stop", spec.systemdUnit]);
      if (state.pid) {
        await waitForPidExit(state.pid, 5_000);
      }
      await spec.clearPid();
      return { stopped: true };
    }
    return { stopped: false };
  },

  async restart(
    spec: ManagedServiceSpec,
    options?: { deps?: BackendRuntimeDeps },
  ): Promise<BackendStartOutcome> {
    const sdeps = options?.deps?.systemdDeps;
    const execSystemctl = sdeps?.execSystemctl ?? defaultExecSystemctl;
    const checkLinger = sdeps?.checkLinger ?? checkLinuxLingerWarning;
    const installed = this.isInstalled(spec);

    if (installed.filePath) {
      let preservedEnv: Record<string, string> | undefined;
      try {
        const existingRaw = await readFile(installed.filePath, "utf8");
        const existingMeta = parseSystemdUnitUserMetadata(existingRaw);
        if (Object.keys(existingMeta.env).length > 0) {
          preservedEnv = existingMeta.env;
        }
      } catch {
        // Proceed without preserved env if existing unit cannot be read
      }
      const serviceEnv = await resolveManagedServiceEnv({ nodeExecutable: process.execPath });
      const refreshedUnit = renderSystemdUserUnit({
        description: spec.description,
        nodeExecutable: process.execPath,
        entryScript: spec.entryScript,
        dataDir: spec.dataDir,
        logPath: spec.logPath,
        env: serviceEnv,
        preservedEnv,
      });
      await writeFile(installed.filePath, refreshedUnit, "utf8");
      await execSystemctl(["--user", "daemon-reload"]);
    }
    await execSystemctl(["--user", "restart", spec.systemdUnit]);
    const after = await getSystemdUnitStatus(spec.systemdUnit, sdeps);
    return {
      pid: after.pid,
      autostart: after.enabled,
      serviceFilePath: installed.filePath,
      lingerWarning: await checkLinger(),
    };
  },

  async cleanup(
    spec: ManagedServiceSpec,
    options?: { deps?: BackendRuntimeDeps },
  ): Promise<{ stopped: boolean; removedServiceFile: string | null }> {
    const sdeps = options?.deps?.systemdDeps;
    const execSystemctl = sdeps?.execSystemctl ?? defaultExecSystemctl;
    const stopRes = await this.stop(spec, options);
    const installed = this.isInstalled(spec);
    let removedServiceFile: string | null = null;
    if (installed.filePath) {
      await execSystemctl(["--user", "disable", "--now", spec.systemdUnit]).catch(() => {});
      await rm(installed.filePath, { force: true });
      await execSystemctl(["--user", "daemon-reload"]).catch(() => {});
      removedServiceFile = installed.filePath;
    }
    return { stopped: stopRes.stopped, removedServiceFile };
  },

  async status(
    spec: ManagedServiceSpec,
    options?: { deps?: BackendRuntimeDeps },
  ): Promise<BackendStatusOutcome> {
    const sdeps = options?.deps?.systemdDeps;
    const checkLinger = sdeps?.checkLinger ?? checkLinuxLingerWarning;
    const installed = this.isInstalled(spec);
    const trackedPid = await spec.readPid();
    const pidAlive = trackedPid ? isProcessAlive(trackedPid) : false;
    const unitState = await getSystemdUnitStatus(spec.systemdUnit, sdeps);
    const pid = unitState.pid ?? (pidAlive ? trackedPid : null);
    const running = unitState.active || pidAlive;
    return {
      running,
      pid,
      serviceInstalled: installed.installed,
      serviceFilePath: installed.filePath,
      autostart: unitState.enabled,
      lingerWarning: running ? await checkLinger() : null,
    };
  },
};
