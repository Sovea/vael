import { existsSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  execManaged,
  extractExecErrorOutput,
  isProcessAlive,
  type LocalControlStatusPayload,
  type ParsedRestartCliResult,
  parseRestartCliJsonOutput,
  resolveUpdateProcessEnv,
  sendLocalControlCommand,
} from "@vael/node";
import { detachedBackend, stopDetachedProcess } from "./backends/detached.js";
import {
  launchdBackend,
  launchdPlistFilePath,
  parseLaunchdPlistUserMetadata,
} from "./backends/launchd.js";
import {
  getSystemdUnitStatus,
  parseSystemdUnitUserMetadata,
  systemdUnitFilePath,
  systemdUserBackend,
} from "./backends/systemd-user.js";
import { windowsTaskBackend } from "./backends/windows-task.js";
import {
  classifyLiveListenerBackend,
  type DaemonHealthPayload,
  type NodeServerHealthPayload,
} from "./health.js";
import {
  type BackendRuntimeDeps,
  defaultSleep,
  type InstalledCliExecFn,
  type LaunchdControlDeps,
  type ManagedServiceSpec,
  type ManagedStartResult,
  type ManagedStatusResult,
  type RuntimeBackend,
  type ServiceBackend,
  type SystemdDeps,
  type WindowsTaskDeps,
} from "./types.js";

export { filterAllowlistedServiceEnv, resolveManagedServiceEnv } from "@vael/node";
export { detachedBackend, stopDetachedProcess } from "./backends/detached.js";
export {
  bootoutLaunchdService,
  bootstrapLaunchdService,
  isTransientLaunchdBootstrapError,
  launchdBackend,
  launchdPlistFilePath,
  parseLaunchdPlistUserMetadata,
  renderLaunchdPlist,
} from "./backends/launchd.js";
export {
  checkLinuxLingerWarning,
  getSystemdUnitStatus,
  isSystemdUserAvailable,
  parseSystemdUnitUserMetadata,
  renderSystemdUserUnit,
  systemdUnitFilePath,
  systemdUserBackend,
} from "./backends/systemd-user.js";
export {
  decodeWindowsTaskXml,
  encodeWindowsTaskXml,
  listWindowsProcesses,
  matchWindowsManagedProcess,
  parseWindowsProcessListJson,
  parseWindowsProcessListJsonStrict,
  parseWindowsTasklistCsv,
  parseWindowsTaskStateOutput,
  renderWindowsTaskLauncherScript,
  renderWindowsTaskXml,
  resolveCurrentWindowsUserId,
  resolveWscriptExecutable,
  type WindowsTaskQueryState,
  windowsTaskBackend,
  windowsTaskLauncherFilePath,
  windowsTaskXmlFilePath,
} from "./backends/windows-task.js";
export {
  assertPostRestartHealth,
  classifyLiveListenerBackend,
  type DaemonHealthPayload,
  evaluateDaemonReadiness,
  evaluateNodeServerReadiness,
  fetchDaemonHealth,
  fetchNodeServerHealth,
  type LiveListenerClassification,
  type NodeServerHealthPayload,
  type ReadinessEvaluation,
} from "./health.js";
export {
  formatLogLine,
  matchesLogFilter,
  parseLogLevelThreshold,
  readTailLinesFromFile,
  viewManagedLogs,
} from "./logs.js";
export * from "./types.js";

const MANAGED_BACKENDS: readonly ServiceBackend[] = [
  systemdUserBackend,
  launchdBackend,
  windowsTaskBackend,
];

function findInstalledBackend(spec: ManagedServiceSpec): ServiceBackend | null {
  for (const backend of MANAGED_BACKENDS) {
    if (backend.isInstalled(spec).installed) {
      return backend;
    }
  }
  return null;
}

/**
 * Inspects an already-installed OS service definition (`systemd --user` unit on Linux or
 * `launchd` plist on macOS) and returns the `--data-dir` it is configured to run with, if any.
 * Used by `update` when `--data-dir` / `DATA_DIR` was not explicitly passed so upgrades restart
 * the exact data directory owned by the installed service instead of drifting back to defaults.
 */
export function discoverInstalledServiceDataDir(
  spec: Pick<ManagedServiceSpec, "systemdUnit" | "launchdLabel" | "platform" | "homeDir">,
): string | null {
  const platform = spec.platform ?? process.platform;
  const homeDir = spec.homeDir ?? os.homedir();

  if (platform === "linux") {
    const unitPath = systemdUnitFilePath(spec.systemdUnit, homeDir);
    if (!existsSync(unitPath)) return null;
    try {
      const meta = parseSystemdUnitUserMetadata(readFileSync(unitPath, "utf8"));
      return meta.dataDir ? path.resolve(meta.dataDir) : null;
    } catch {
      return null;
    }
  }

  if (platform === "darwin") {
    const plistPath = launchdPlistFilePath(spec.launchdLabel, homeDir);
    if (!existsSync(plistPath)) return null;
    try {
      const meta = parseLaunchdPlistUserMetadata(readFileSync(plistPath, "utf8"));
      return meta.dataDir ? path.resolve(meta.dataDir) : null;
    } catch {
      return null;
    }
  }

  return null;
}

export async function detectRuntimeBackend(
  spec: ManagedServiceSpec,
  options?: { probeSystemd?: () => Promise<boolean>; deps?: BackendRuntimeDeps },
): Promise<RuntimeBackend> {
  const deps: BackendRuntimeDeps = {
    ...options?.deps,
    ...(options?.probeSystemd
      ? {
          systemdDeps: {
            ...options.deps?.systemdDeps,
            execSystemctl: async (args: string[]) => {
              if (args.includes("show-environment")) {
                const ok = await options.probeSystemd?.();
                if (!ok) throw new Error("systemd unavailable");
                return { stdout: "", stderr: "" };
              }
              return { stdout: "", stderr: "" };
            },
          },
        }
      : {}),
  };

  for (const backend of MANAGED_BACKENDS) {
    if (await backend.isAvailable(spec, deps)) {
      return backend.name;
    }
  }
  return "detached";
}

function getBackendByName(name: RuntimeBackend): ServiceBackend {
  switch (name) {
    case "systemd-user":
      return systemdUserBackend;
    case "launchd":
      return launchdBackend;
    case "windows-task":
      return windowsTaskBackend;
    case "detached":
      return detachedBackend;
  }
}

async function waitForServiceReady(
  spec: ManagedServiceSpec,
  backendName: RuntimeBackend,
  spawnedPid: number | null,
  waitReady?: () => Promise<boolean>,
  deps?: BackendRuntimeDeps,
): Promise<boolean> {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (backendName === "detached" && spawnedPid && !isProcessAlive(spawnedPid)) {
      throw new Error(`Background ${spec.kind} exited early. Inspect logs at: ${spec.logPath}`);
    }
    if (waitReady) {
      try {
        if (await waitReady()) {
          return true;
        }
      } catch {
        // Keep polling
      }
    } else if (backendName === "systemd-user") {
      const s = await getSystemdUnitStatus(spec.systemdUnit, deps?.systemdDeps);
      if (s.active && s.pid) return true;
    } else {
      const pid = await spec.readPid();
      if (pid && isProcessAlive(pid)) return true;
    }
    await defaultSleep(200);
  }
  return false;
}

export async function startManagedProcess(
  spec: ManagedServiceSpec,
  options: {
    autostart: boolean;
    waitReady?: () => Promise<boolean>;
    launchdDeps?: LaunchdControlDeps;
    windowsTaskDeps?: WindowsTaskDeps;
    systemdDeps?: SystemdDeps;
  },
): Promise<ManagedStartResult> {
  const resolvedDir = path.resolve(spec.dataDir);
  await mkdir(resolvedDir, { recursive: true });
  const deps: BackendRuntimeDeps = {
    launchdDeps: options.launchdDeps,
    windowsTaskDeps: options.windowsTaskDeps,
    systemdDeps: options.systemdDeps,
  };

  const backendName = await detectRuntimeBackend(spec, { deps });
  const backend = getBackendByName(backendName);
  const outcome = await backend.start(spec, { autostart: options.autostart, deps });

  const ready = await waitForServiceReady(spec, backendName, outcome.pid, options.waitReady, deps);

  let finalPid = (await spec.readPid()) ?? outcome.pid;
  if (backendName === "systemd-user") {
    const unitState = await getSystemdUnitStatus(spec.systemdUnit, deps.systemdDeps);
    if (unitState.pid) finalPid = unitState.pid;
  }

  return {
    backend: backendName,
    pid: finalPid,
    autostart: outcome.autostart,
    ready,
    logPath: spec.logPath,
    serviceFilePath: outcome.serviceFilePath,
    lingerWarning: outcome.lingerWarning,
  };
}

export async function stopManagedProcess(
  spec: ManagedServiceSpec,
  options?: {
    drain?: boolean;
    launchdDeps?: LaunchdControlDeps;
    windowsTaskDeps?: WindowsTaskDeps;
    systemdDeps?: SystemdDeps;
  },
): Promise<{ stopped: boolean; drained: boolean; backend: RuntimeBackend | "none" }> {
  const deps: BackendRuntimeDeps = {
    launchdDeps: options?.launchdDeps,
    windowsTaskDeps: options?.windowsTaskDeps,
    systemdDeps: options?.systemdDeps,
  };
  const installedBackend = findInstalledBackend(spec);

  if (options?.drain) {
    // 1. Prefer cross-platform Local Control IPC (`drain`) — works identically on Linux, macOS, and Windows.
    const ipc = await sendLocalControlCommand(spec.kind, spec.dataDir, "drain", {
      timeoutMs: 2_000,
      platform: spec.platform ?? process.platform,
    });
    if (ipc.reachable && ipc.response.ok) {
      return {
        stopped: true,
        drained: true,
        backend: installedBackend?.name ?? "detached",
      };
    }

    // 2. Fallback on POSIX for older daemon/node builds that predate Local Control IPC.
    const platform = spec.platform ?? process.platform;
    if (platform !== "win32") {
      let pid = await spec.readPid();
      if (!pid && installedBackend?.name === "systemd-user") {
        pid = (await getSystemdUnitStatus(spec.systemdUnit, deps.systemdDeps)).pid;
      }
      if (pid && isProcessAlive(pid)) {
        process.kill(pid, "SIGUSR1");
        return {
          stopped: true,
          drained: true,
          backend: installedBackend?.name ?? "detached",
        };
      }
    }

    return { stopped: false, drained: false, backend: installedBackend?.name ?? "none" };
  }

  if (installedBackend) {
    const res = await installedBackend.stop(spec, { deps });
    if (res.stopped) {
      return { stopped: true, drained: false, backend: installedBackend.name };
    }
  }

  const stoppedDetached = await stopDetachedProcess(spec);
  return {
    stopped: stoppedDetached,
    drained: false,
    backend: stoppedDetached ? "detached" : (installedBackend?.name ?? "none"),
  };
}

export async function restartManagedProcess(
  spec: ManagedServiceSpec,
  options?: {
    waitReady?: () => Promise<boolean>;
    launchdDeps?: LaunchdControlDeps;
    windowsTaskDeps?: WindowsTaskDeps;
    systemdDeps?: SystemdDeps;
  },
): Promise<ManagedStartResult> {
  const deps: BackendRuntimeDeps = {
    launchdDeps: options?.launchdDeps,
    windowsTaskDeps: options?.windowsTaskDeps,
    systemdDeps: options?.systemdDeps,
  };
  const installedBackend = findInstalledBackend(spec);

  if (installedBackend) {
    const outcome = await installedBackend.restart(spec, { deps });
    const ready = await waitForServiceReady(
      spec,
      installedBackend.name,
      outcome.pid,
      options?.waitReady,
      deps,
    );
    let finalPid = (await spec.readPid()) ?? outcome.pid;
    if (installedBackend.name === "systemd-user") {
      const after = await getSystemdUnitStatus(spec.systemdUnit, deps.systemdDeps);
      if (after.pid) finalPid = after.pid;
    }
    return {
      backend: installedBackend.name,
      pid: finalPid,
      autostart: outcome.autostart,
      ready,
      logPath: spec.logPath,
      serviceFilePath: outcome.serviceFilePath,
      lingerWarning: outcome.lingerWarning,
    };
  }

  await stopManagedProcess(spec, options);
  return startManagedProcess(spec, {
    autostart: true,
    waitReady: options?.waitReady,
    launchdDeps: options?.launchdDeps,
    windowsTaskDeps: options?.windowsTaskDeps,
    systemdDeps: options?.systemdDeps,
  });
}

export async function cleanupManagedService(
  spec: ManagedServiceSpec,
  options?: {
    launchdDeps?: LaunchdControlDeps;
    windowsTaskDeps?: WindowsTaskDeps;
    systemdDeps?: SystemdDeps;
  },
): Promise<{
  stopped: boolean;
  removedServiceFile: string | null;
}> {
  const deps: BackendRuntimeDeps = {
    launchdDeps: options?.launchdDeps,
    windowsTaskDeps: options?.windowsTaskDeps,
    systemdDeps: options?.systemdDeps,
  };
  const installedBackend = findInstalledBackend(spec);
  let stopped = false;
  let removedServiceFile: string | null = null;

  if (installedBackend) {
    const res = await installedBackend.cleanup(spec, { deps });
    stopped = res.stopped;
    removedServiceFile = res.removedServiceFile;
  } else {
    stopped = await stopDetachedProcess(spec);
  }

  await spec.clearPid();
  return { stopped, removedServiceFile };
}

export async function getManagedStatus(
  spec: ManagedServiceSpec,
  options?: {
    launchdDeps?: LaunchdControlDeps;
    windowsTaskDeps?: WindowsTaskDeps;
    systemdDeps?: SystemdDeps;
  },
): Promise<ManagedStatusResult> {
  const deps: BackendRuntimeDeps = {
    launchdDeps: options?.launchdDeps,
    windowsTaskDeps: options?.windowsTaskDeps,
    systemdDeps: options?.systemdDeps,
  };
  const installedBackend = findInstalledBackend(spec);

  if (installedBackend) {
    const res = await installedBackend.status(spec, { deps });
    return {
      running: res.running,
      backend: installedBackend.name,
      pid: res.pid,
      serviceInstalled: res.serviceInstalled,
      serviceFilePath: res.serviceFilePath,
      autostart: res.autostart,
      logPath: spec.logPath,
      lingerWarning: res.lingerWarning,
      ...(res.ownershipUnverified !== undefined
        ? { ownershipUnverified: res.ownershipUnverified }
        : {}),
      ...(res.unverifiedPid !== undefined ? { unverifiedPid: res.unverifiedPid } : {}),
      ...(res.taskRunning !== undefined ? { taskRunning: res.taskRunning } : {}),
    };
  }

  const detachedStatus = await detachedBackend.status(spec);
  return {
    running: detachedStatus.running,
    backend: detachedStatus.running ? "detached" : "none",
    pid: detachedStatus.pid,
    serviceInstalled: false,
    serviceFilePath: null,
    autostart: false,
    logPath: spec.logPath,
    lingerWarning: null,
  };
}

export interface LocalServiceSnapshot {
  kind: "daemon" | "node";
  running: boolean;
  pid: number | null;
  appVersion: string | null;
  activeRuns: number;
  draining: boolean;
  mode: string | null;
  nodeId: string | null;
  backend: RuntimeBackend | "orphaned" | "none";
  orphanedListener: boolean;
  managedStatus: ManagedStatusResult;
}

/**
 * Unified 3-layer liveness and runtime-state probe for a local daemon or node service:
 * 1. OS service manager / PID file (`getManagedStatus`)
 * 2. Cross-platform Local Control IPC (`status` over UDS / Windows Named Pipe)
 * 3. Optional HTTP `/health` fallback (covers older binaries or IPC-disabled processes)
 */
export async function probeLocalService(
  spec: ManagedServiceSpec,
  options?: {
    expectedNodeId?: string | null;
    fetchDaemonHealthFn?: () => Promise<DaemonHealthPayload | null>;
    fetchNodeHealthFn?: () => Promise<NodeServerHealthPayload | null>;
    fetchNodeActiveRunsFn?: () => Promise<number | null>;
    sendIpcFn?: typeof sendLocalControlCommand;
    launchdDeps?: LaunchdControlDeps;
    windowsTaskDeps?: WindowsTaskDeps;
    systemdDeps?: SystemdDeps;
  },
): Promise<LocalServiceSnapshot> {
  const sendIpc = options?.sendIpcFn ?? sendLocalControlCommand;
  const [managedStatus, ipcRes, daemonHealth, nodeHealth] = await Promise.all([
    getManagedStatus(spec, {
      launchdDeps: options?.launchdDeps,
      windowsTaskDeps: options?.windowsTaskDeps,
      systemdDeps: options?.systemdDeps,
    }),
    sendIpc(spec.kind, spec.dataDir, "status", {
      timeoutMs: 1_500,
      platform: spec.platform ?? process.platform,
    }),
    spec.kind === "daemon" && options?.fetchDaemonHealthFn
      ? options.fetchDaemonHealthFn().catch(() => null)
      : Promise.resolve(null),
    spec.kind === "node" && options?.fetchNodeHealthFn
      ? options.fetchNodeHealthFn().catch(() => null)
      : Promise.resolve(null),
  ]);

  const ipcData =
    ipcRes.reachable && ipcRes.response.ok && ipcRes.response.data
      ? (ipcRes.response.data as Partial<LocalControlStatusPayload>)
      : null;

  const ipcRunning = Boolean(
    ipcData && typeof ipcData.pid === "number" && Number.isFinite(ipcData.pid),
  );

  let running = managedStatus.running || ipcRunning;
  let backend: RuntimeBackend | "orphaned" | "none" = managedStatus.backend;
  let orphanedListener = false;

  if (spec.kind === "node" && nodeHealth) {
    const classification = classifyLiveListenerBackend({
      status: managedStatus,
      liveHealth: nodeHealth,
      expectedNodeId: options?.expectedNodeId ?? null,
    });
    if (classification.effectiveRunning) {
      running = true;
      if (!managedStatus.running && !ipcRunning) {
        backend = classification.backend;
        orphanedListener = classification.orphanedListener;
      } else if (!managedStatus.running && ipcRunning && backend === "none") {
        backend = "detached";
      }
    }
  } else if (spec.kind === "daemon" && daemonHealth?.ok) {
    running = true;
    if (!managedStatus.running && backend === "none") {
      backend = ipcRunning ? "detached" : "orphaned";
      orphanedListener = !ipcRunning;
    }
  } else if (ipcRunning && !managedStatus.running && backend === "none") {
    backend = "detached";
  }

  const pid =
    (typeof ipcData?.pid === "number" && Number.isFinite(ipcData.pid) ? ipcData.pid : null) ??
    managedStatus.pid ??
    (spec.kind === "daemon" ? (daemonHealth?.pid ?? null) : (nodeHealth?.pid ?? null));

  const appVersion =
    (typeof ipcData?.appVersion === "string" && ipcData.appVersion.trim()
      ? ipcData.appVersion.trim()
      : null) ??
    (spec.kind === "daemon"
      ? (daemonHealth?.appVersion ?? null)
      : (nodeHealth?.appVersion ?? null));

  let activeRuns =
    typeof ipcData?.activeRuns === "number" && Number.isFinite(ipcData.activeRuns)
      ? ipcData.activeRuns
      : spec.kind === "daemon" && typeof daemonHealth?.activeRuns === "number"
        ? daemonHealth.activeRuns
        : 0;

  if (
    spec.kind === "node" &&
    running &&
    ipcData?.activeRuns === undefined &&
    options?.fetchNodeActiveRunsFn
  ) {
    const fallbackRuns = await options.fetchNodeActiveRunsFn().catch(() => null);
    if (typeof fallbackRuns === "number" && Number.isFinite(fallbackRuns)) {
      activeRuns = fallbackRuns;
    }
  }

  const draining = ipcData?.draining === true;
  const mode =
    (typeof ipcData?.mode === "string" ? ipcData.mode : null) ??
    (spec.kind === "daemon" ? (daemonHealth?.mode ?? null) : (nodeHealth?.mode ?? null));
  const nodeId =
    (typeof ipcData?.nodeId === "string" ? ipcData.nodeId : null) ??
    (spec.kind === "node" ? (nodeHealth?.nodeId ?? null) : null);

  return {
    kind: spec.kind,
    running,
    pid,
    appVersion,
    activeRuns,
    draining,
    mode,
    nodeId,
    backend,
    orphanedListener,
    managedStatus,
  };
}

/**
 * Places a local service (`node` or `daemon`) into non-exiting drain mode via Local Control IPC
 * and polls until `activeRuns === 0`. Automatically sends `undrain` on timeout or interruption so
 * a cancelled wait never leaves the service wedged in `draining`.
 */
export async function drainLocalServiceUntilIdle(options: {
  kind: "daemon" | "node";
  label: string;
  dataDir: string;
  timeoutSec?: number;
  platform?: NodeJS.Platform;
  onProgress?: (activeRuns: number) => void;
  fallbackActiveRuns?: () => Promise<number | null>;
  sendIpcFn?: typeof sendLocalControlCommand;
  sleep?: (ms: number) => Promise<void>;
}): Promise<void> {
  const sendIpc = options.sendIpcFn ?? sendLocalControlCommand;
  const sleep = options.sleep ?? defaultSleep;
  const platform = options.platform ?? process.platform;
  const timeoutMs = Math.max(5, options.timeoutSec ?? 1800) * 1000;

  const drainRes = await sendIpc(options.kind, options.dataDir, "drain", {
    timeoutMs: 5_000,
    platform,
    params: { exitWhenIdle: false, restartOnExit: false },
  });
  if (drainRes.reachable && !drainRes.response.ok) {
    throw new Error(
      `Failed to put ${options.label} into draining mode: ${drainRes.response.error ?? "unknown IPC error"}`,
    );
  }

  const rollbackUndrain = async () => {
    await sendIpc(options.kind, options.dataDir, "undrain", {
      timeoutMs: 2_000,
      platform,
    }).catch(() => {});
  };

  let aborted = false;
  const onSignal = () => {
    aborted = true;
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    const deadline = Date.now() + timeoutMs;
    let lastReportedRuns = -1;
    while (true) {
      if (aborted) {
        await rollbackUndrain();
        throw new Error(`Cancelled waiting for ${options.label} to drain; restored online state.`);
      }

      const statusRes = await sendIpc(options.kind, options.dataDir, "status", {
        timeoutMs: 2_000,
        platform,
      });

      let activeRuns: number | null = null;
      if (statusRes.reachable && statusRes.response.ok && statusRes.response.data) {
        const raw = statusRes.response.data.activeRuns;
        if (typeof raw === "number" && Number.isFinite(raw)) {
          activeRuns = raw;
        }
      }
      if (activeRuns === null && options.fallbackActiveRuns) {
        activeRuns = await options.fallbackActiveRuns().catch(() => null);
      }
      if (activeRuns === null) {
        // Process exited or stopped responding while draining — nothing left to wait for.
        if (!statusRes.reachable) return;
        activeRuns = 0;
      }
      if (activeRuns === 0) return;

      if (activeRuns !== lastReportedRuns) {
        options.onProgress?.(activeRuns);
        lastReportedRuns = activeRuns;
      }
      if (Date.now() >= deadline) {
        await rollbackUndrain();
        throw new Error(
          `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${activeRuns} active run(s) on ${options.label} to finish; cancelled drain.`,
        );
      }
      await sleep(1_000);
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

/**
 * Restarts a managed daemon or node service by invoking the newly installed CLI binary with
 * `--json`, ensuring service units/plists/tasks are rewritten with the newly installed package
 * paths and verifying structured restart confirmation (catching silent exit-0 no-ops).
 */
export async function restartServiceViaInstalledCli(options: {
  cliBinName: string;
  kind: "daemon" | "node";
  dataDir: string;
  waitIdle?: boolean;
  waitTimeoutSec?: number;
  platform?: NodeJS.Platform;
  timeoutMs?: number;
  execFileFn?: InstalledCliExecFn;
}): Promise<{ stdout: string; stderr: string; result: ParsedRestartCliResult }> {
  const platform = options.platform ?? process.platform;
  const resolvedDir = path.resolve(options.dataDir);
  const args = [
    "--json",
    options.kind,
    "restart",
    "--data-dir",
    resolvedDir,
    ...(options.waitIdle ? ["--wait-idle"] : []),
    ...(options.waitIdle && options.waitTimeoutSec
      ? ["--timeout", String(options.waitTimeoutSec)]
      : []),
  ];
  const binLabel = platform === "win32" ? `${options.cliBinName}.cmd` : options.cliBinName;
  const effectiveTimeoutMs =
    options.timeoutMs ??
    (options.waitIdle ? Math.max(60_000, ((options.waitTimeoutSec ?? 1800) + 60) * 1000) : 45_000);

  const childEnv = await resolveUpdateProcessEnv(process.env, undefined, { platform });

  let execResult: { stdout: string; stderr: string };
  try {
    execResult = await execManaged(
      options.cliBinName,
      args,
      {
        platform,
        extraWinShims: [options.cliBinName],
        timeout: effectiveTimeoutMs,
        maxBuffer: 1024 * 1024,
        env: childEnv,
      },
      options.execFileFn
        ? (file, execArgs, execOpts) =>
            options.execFileFn?.(file, execArgs, {
              timeout: execOpts.timeout ?? effectiveTimeoutMs,
              maxBuffer: execOpts.maxBuffer ?? 1024 * 1024,
              env: execOpts.env ?? process.env,
              shell: execOpts.shell,
            }) ?? Promise.resolve({ stdout: "", stderr: "" })
        : undefined,
    );
  } catch (err) {
    const { stderr, stdout, message } = extractExecErrorOutput(err);
    const detail = stderr || stdout || message;
    throw new Error(
      `Failed to restart ${options.kind} via '${binLabel} ${args.join(" ")}': ${detail}`,
      { cause: err },
    );
  }

  const parsed = parseRestartCliJsonOutput(execResult.stdout, `'${binLabel} ${args.join(" ")}'`);
  return { ...execResult, result: parsed };
}

export interface PostUpgradeRestartDetail {
  kind: "daemon" | "node";
  label: string;
  pid: number | null;
  appVersion: string | null;
  ready: boolean;
  backend: string | null;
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
  daemonWaitIdle?: boolean;
  nodeRunning: boolean;
  nodeDataDir: string;
  nodeWaitIdle?: boolean;
  waitTimeoutSec?: number;
  waitDaemonReady?: () => Promise<boolean>;
  daemonReadyTimeoutMs?: number;
  platform?: NodeJS.Platform;
  execFileFn?: InstalledCliExecFn;
  sleep?: (ms: number) => Promise<void>;
}): Promise<{ restarted: string[]; details: PostUpgradeRestartDetail[] }> {
  const restarted: string[] = [];
  const details: PostUpgradeRestartDetail[] = [];
  const sleep = options.sleep ?? defaultSleep;

  if (options.daemonRunning) {
    const res = await restartServiceViaInstalledCli({
      cliBinName: options.cliBinName,
      kind: "daemon",
      dataDir: options.daemonDataDir,
      waitIdle: options.daemonWaitIdle,
      waitTimeoutSec: options.waitTimeoutSec,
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
    details.push({
      kind: "daemon",
      label: options.daemonLabel,
      pid: res.result.pid,
      appVersion: res.result.appVersion,
      ready: res.result.ready,
      backend: res.result.backend,
    });
  }

  if (options.nodeRunning) {
    const res = await restartServiceViaInstalledCli({
      cliBinName: options.cliBinName,
      kind: "node",
      dataDir: options.nodeDataDir,
      waitIdle: options.nodeWaitIdle,
      waitTimeoutSec: options.waitTimeoutSec,
      platform: options.platform,
      execFileFn: options.execFileFn,
    });
    restarted.push(options.nodeLabel);
    details.push({
      kind: "node",
      label: options.nodeLabel,
      pid: res.result.pid,
      appVersion: res.result.appVersion,
      ready: res.result.ready,
      backend: res.result.backend,
    });
  }

  return { restarted, details };
}
