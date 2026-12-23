import { closeSync, openSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import {
  isProcessAlive,
  probeProcessLiveness,
  sendLocalControlCommand,
  spawnManaged,
  terminateProcessTree,
} from "@vael/node";
import {
  type BackendStartOutcome,
  type BackendStatusOutcome,
  defaultSleep,
  type ManagedServiceSpec,
  type ServiceBackend,
} from "../types.js";

async function waitForPidExit(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await defaultSleep(100);
  }
  return !isProcessAlive(pid);
}

/**
 * Stops a detached daemon or node process gracefully across all platforms:
 * 1. Sends a `shutdown` command over the cross-platform Local Control IPC socket/pipe
 *    so the process checkpoints SQLite and cleans up cleanly (critical on Windows where
 *    `SIGTERM` hard-kills without running JS handlers).
 * 2. Falls back to `terminateProcessTree` if the process is unreachable or does not exit in time.
 */
export async function stopDetachedProcess(spec: ManagedServiceSpec): Promise<boolean> {
  const pid = await spec.readPid();
  const alive = pid ? isProcessAlive(pid) : false;
  if (!pid || !alive) {
    await spec.clearPid();
    return false;
  }

  const ipc = await sendLocalControlCommand(spec.kind, spec.dataDir, "shutdown", {
    timeoutMs: 1_500,
    platform: spec.platform ?? process.platform,
  });
  if (ipc.reachable && ipc.response.ok) {
    const exited = await waitForPidExit(pid, 5_000);
    if (exited) {
      await spec.clearPid();
      return true;
    }
  }

  await terminateProcessTree(pid, 5_000, { platform: spec.platform ?? process.platform });
  await spec.clearPid();
  return true;
}

export const detachedBackend: ServiceBackend = {
  name: "detached",

  async isAvailable(): Promise<boolean> {
    return true;
  },

  isInstalled(): { installed: boolean; filePath: string | null } {
    return { installed: false, filePath: null };
  },

  async start(spec: ManagedServiceSpec): Promise<BackendStartOutcome> {
    const resolvedDir = path.resolve(spec.dataDir);
    await mkdir(resolvedDir, { recursive: true });
    await stopDetachedProcess(spec);

    const outFd = openSync(spec.logPath, "a");
    const child = spawnManaged(process.execPath, [spec.entryScript, "--data-dir", resolvedDir], {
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
    return {
      pid: child.pid,
      autostart: false,
      serviceFilePath: null,
      lingerWarning: null,
    };
  },

  async stop(spec: ManagedServiceSpec): Promise<{ stopped: boolean }> {
    const stopped = await stopDetachedProcess(spec);
    return { stopped };
  },

  async restart(spec: ManagedServiceSpec): Promise<BackendStartOutcome> {
    await stopDetachedProcess(spec);
    return await this.start(spec, { autostart: false });
  },

  async cleanup(
    spec: ManagedServiceSpec,
  ): Promise<{ stopped: boolean; removedServiceFile: string | null }> {
    const stopped = await stopDetachedProcess(spec);
    return { stopped, removedServiceFile: null };
  },

  async status(spec: ManagedServiceSpec): Promise<BackendStatusOutcome> {
    const platform = spec.platform ?? process.platform;
    const trackedPid = await spec.readPid();
    let pidAlive = false;
    let resolvedPid: number | null = null;

    if (trackedPid) {
      const liveness = probeProcessLiveness(trackedPid);
      if (liveness === "alive") {
        pidAlive = true;
        resolvedPid = trackedPid;
      } else if (liveness === "permission_denied") {
        if (platform === "win32") {
          // On Windows, EPERM is inconclusive; verify against Local Control IPC.
          const ipc = await sendLocalControlCommand(spec.kind, spec.dataDir, "status", {
            timeoutMs: 1_500,
            platform,
          });
          if (ipc.reachable && ipc.response.ok && typeof ipc.response.data?.pid === "number") {
            pidAlive = true;
            resolvedPid = ipc.response.data.pid;
          }
        } else {
          pidAlive = true;
          resolvedPid = trackedPid;
        }
      }
    }

    return {
      running: pidAlive,
      pid: resolvedPid,
      serviceInstalled: false,
      serviceFilePath: null,
      autostart: false,
      lingerWarning: null,
    };
  },
};
