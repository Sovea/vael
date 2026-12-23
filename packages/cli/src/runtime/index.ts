import { mkdir } from "node:fs/promises";
import path from "node:path";
import {
  execManaged,
  extractExecErrorOutput,
  isProcessAlive,
  resolveUpdateProcessEnv,
  sendLocalControlCommand,
} from "@vael/node";
import { detachedBackend, stopDetachedProcess } from "./backends/detached.js";
import { launchdBackend } from "./backends/launchd.js";
import { getSystemdUnitStatus, systemdUserBackend } from "./backends/systemd-user.js";
import { windowsTaskBackend } from "./backends/windows-task.js";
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
  renderLaunchdPlist,
} from "./backends/launchd.js";
export {
  checkLinuxLingerWarning,
  getSystemdUnitStatus,
  isSystemdUserAvailable,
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
export { viewManagedLogs } from "./logs.js";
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

/**
 * Restarts a managed daemon or node service by invoking the newly installed CLI binary,
 * ensuring service units/plists/tasks are rewritten with the newly installed package paths.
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
  const resolvedDir = path.resolve(options.dataDir);
  const args = [options.kind, "restart", "--data-dir", resolvedDir];
  const binLabel = platform === "win32" ? `${options.cliBinName}.cmd` : options.cliBinName;

  const childEnv = await resolveUpdateProcessEnv(process.env, undefined, { platform });

  try {
    return await execManaged(
      options.cliBinName,
      args,
      {
        platform,
        extraWinShims: [options.cliBinName],
        timeout: options.timeoutMs ?? 30_000,
        maxBuffer: 1024 * 1024,
        env: childEnv,
      },
      options.execFileFn
        ? (file, execArgs, execOpts) =>
            options.execFileFn?.(file, execArgs, {
              timeout: execOpts.timeout ?? 30_000,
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
