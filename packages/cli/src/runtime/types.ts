import path from "node:path";
import type { ProcessLivenessState } from "@vael/node";
import { BRAND } from "@vael/shared";

export type RuntimeBackend = "systemd-user" | "launchd" | "windows-task" | "detached";

export interface WindowsProcessInfo {
  pid: number;
  name: string;
  commandLine: string | null;
}

export interface WindowsProcessSnapshot {
  /** Whether process enumeration succeeded. When `false`, callers stay conservative. */
  available: boolean;
  processes: WindowsProcessInfo[];
  /** Which Windows enumeration backend produced this snapshot. */
  source?: "cim" | "tasklist" | "dotnet" | "none";
}

export interface HealthPidProbeResult {
  pid: number;
  appVersion?: string | null;
  /**
   * When true, HTTP health proved unique identity for this dataDir (e.g. matching `nodeId`
   * from `node.json`), so ownership holds even if the PID file is stale or missing.
   * When false, the PID is only accepted when it matches the tracked PID from `<kind>.pid`.
   */
  strictIdentity?: boolean;
}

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
  /** Optional loopback HTTP `/health` identity probe used as fallback when IPC and CIM are unavailable. */
  probeHealthPid?: () => Promise<HealthPidProbeResult | null>;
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
  /** True when a tracked PID could not be verified via process enumeration/IPC due to restricted permissions. */
  ownershipUnverified?: boolean;
  /** Tracked PID whose ownership could not be verified due to restricted permissions. */
  unverifiedPid?: number | null;
  /** Independent Task Scheduler running state on Windows (`null` when unavailable or non-Windows). */
  taskRunning?: boolean | null;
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
  ownershipUnverified?: boolean;
  unverifiedPid?: number | null;
  taskRunning?: boolean | null;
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
  /** 3-state liveness probe (`"alive" | "dead" | "permission_denied"`). */
  probeLiveness?: (pid: number) => ProcessLivenessState;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  stopGracefully?: (spec: ManagedServiceSpec) => Promise<boolean>;
  /** Probes live process metadata over Local Control IPC (returns null if unreachable). */
  probeControlStatus?: (
    spec: ManagedServiceSpec,
  ) => Promise<{ pid: number; appVersion?: string | null } | null>;
  /** Optional override for loopback HTTP `/health` identity verification. */
  probeHealthPid?: () => Promise<HealthPidProbeResult | null>;
  /** Lists Windows processes (including any queried PIDs) for existence & identity verification. */
  listProcesses?: (
    spec: ManagedServiceSpec,
    pidsOfInterest: readonly number[],
  ) => Promise<WindowsProcessSnapshot>;
  /** Optional command executor override for Windows process/task queries (CIM, tasklist, .NET, Get-ScheduledTask). */
  execProcessQuery?: (
    command: string,
    args: string[],
  ) => Promise<{ stdout: string; stderr: string }>;
  /** Legacy test hook: returns PIDs of orphaned managed Windows processes. */
  findOrphanPids?: (spec: ManagedServiceSpec) => Promise<number[]>;
  /** Terminates a surviving process tree (defaults to `terminateProcessTree`). */
  terminatePid?: (pid: number, timeoutMs: number) => Promise<void>;
  /**
   * Optional detached-spawn fallback when Task Scheduler denies `/Create` or `/Run`
   * without administrator privileges.
   */
  startDetachedFallback?: (spec: ManagedServiceSpec) => Promise<{ pid: number | null }>;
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
  const resolved = path.resolve(spec.dataDir);
  const defaultResolved = path.resolve(spec.defaultDataDir);
  if ((spec.platform ?? process.platform) === "win32") {
    return resolved.toLowerCase() === defaultResolved.toLowerCase();
  }
  return resolved === defaultResolved;
}

export function resolveWindowsTaskName(spec: ManagedServiceSpec): string {
  if (spec.windowsTaskName?.trim()) return spec.windowsTaskName.trim();
  const base = spec.systemdUnit.replace(/\.service$/i, "");
  return `${BRAND.name}-${base}`;
}

export function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
