import path from "node:path";

export type RuntimeBackend = "systemd-user" | "launchd" | "windows-task" | "detached";

export interface ManagedServiceSpec {
  kind: "daemon" | "node";
  description: string;
  systemdUnit: string;
  launchdLabel: string;
  /** Windows Task Scheduler task name (defaults to sanitized systemdUnit base when omitted). */
  windowsTaskName?: string;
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

export interface BackendStartOutcome {
  pid: number | null;
  autostart: boolean;
  serviceFilePath: string | null;
  lingerWarning: string | null;
}

export interface BackendStatusOutcome {
  running: boolean;
  pid: number | null;
  serviceInstalled: boolean;
  serviceFilePath: string | null;
  autostart: boolean;
  lingerWarning: string | null;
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

export interface WindowsTaskDeps {
  execSchtasks?: (args: string[]) => Promise<{ stdout: string; stderr: string }>;
  isAlive?: (pid: number) => boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  stopGracefully?: (spec: ManagedServiceSpec) => Promise<boolean>;
  /** Probes live process metadata over Local Control IPC (returns null if unreachable). */
  probeControlStatus?: (
    spec: ManagedServiceSpec,
  ) => Promise<{ pid: number; appVersion?: string | null } | null>;
  /** Discovers live orphaned Windows processes owned by this managed service spec. */
  findOrphanPids?: (spec: ManagedServiceSpec) => Promise<number[]>;
  /** Terminates a surviving process tree (defaults to `terminateProcessTree`). */
  terminatePid?: (pid: number, timeoutMs: number) => Promise<void>;
}

export interface SystemdDeps {
  execSystemctl?: (args: string[]) => Promise<{ stdout: string; stderr: string }>;
  checkLinger?: () => Promise<string | null>;
}

export interface BackendRuntimeDeps {
  launchdDeps?: LaunchdControlDeps;
  windowsTaskDeps?: WindowsTaskDeps;
  systemdDeps?: SystemdDeps;
}

export interface ServiceBackend {
  readonly name: RuntimeBackend;
  isAvailable(spec: ManagedServiceSpec, deps?: BackendRuntimeDeps): Promise<boolean>;
  isInstalled(spec: ManagedServiceSpec): { installed: boolean; filePath: string | null };
  start(
    spec: ManagedServiceSpec,
    options: { autostart: boolean; deps?: BackendRuntimeDeps },
  ): Promise<BackendStartOutcome>;
  stop(
    spec: ManagedServiceSpec,
    options?: { deps?: BackendRuntimeDeps },
  ): Promise<{ stopped: boolean }>;
  restart(
    spec: ManagedServiceSpec,
    options?: { deps?: BackendRuntimeDeps },
  ): Promise<BackendStartOutcome>;
  cleanup(
    spec: ManagedServiceSpec,
    options?: { deps?: BackendRuntimeDeps },
  ): Promise<{ stopped: boolean; removedServiceFile: string | null }>;
  status(
    spec: ManagedServiceSpec,
    options?: { deps?: BackendRuntimeDeps },
  ): Promise<BackendStatusOutcome>;
}

export type InstalledCliExecFn = (
  file: string,
  args: string[],
  options: { timeout: number; maxBuffer: number; env: NodeJS.ProcessEnv; shell?: boolean },
) => Promise<{ stdout: string; stderr: string }>;

export function isUsingDefaultDataDir(spec: ManagedServiceSpec): boolean {
  return path.resolve(spec.dataDir) === path.resolve(spec.defaultDataDir);
}

export function resolveWindowsTaskName(spec: ManagedServiceSpec): string {
  if (spec.windowsTaskName?.trim()) return spec.windowsTaskName.trim();
  const base = spec.systemdUnit.replace(/\.service$/i, "");
  return `Vael-${base}`;
}

export function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
