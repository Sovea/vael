import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { execManaged, type SpawnManagedOptions, spawnManaged } from "./exec.js";

export type ProcessLivenessState = "alive" | "dead" | "permission_denied";

export interface ProcessTreeDeps {
  platform?: NodeJS.Platform;
  kill?: (pid: number, signal?: NodeJS.Signals | number) => void;
  execTaskkill?: (args: string[]) => Promise<{ stdout: string; stderr: string }>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultKill(pid: number, signal?: NodeJS.Signals | number): void {
  process.kill(pid, signal);
}

/**
 * Probes a single PID via signal `0` while distinguishing:
 * - `"alive"`: signal `0` succeeded (process confirmed running and accessible)
 * - `"permission_denied"`: `EPERM` (on POSIX implies another user owns the PID; on Windows
 *   this is inconclusive and may occur for reused elevated PIDs or exited zombie handles)
 * - `"dead"`: `ESRCH` / invalid PID
 */
export function probeProcessLiveness(
  pid: number,
  killFn: typeof defaultKill = defaultKill,
): ProcessLivenessState {
  if (!Number.isInteger(pid) || pid <= 0) return "dead";
  try {
    killFn(pid, 0);
    return "alive";
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EPERM") return "permission_denied";
    return "dead";
  }
}

/**
 * Checks whether a single PID is alive on any platform (Linux, macOS, Windows).
 * Note: On Windows, callers that need to distinguish `EPERM` false positives or PID reuse
 * should use `probeProcessLiveness()` paired with process-table identity verification.
 */
export function isProcessAlive(pid: number, killFn: typeof defaultKill = defaultKill): boolean {
  const state = probeProcessLiveness(pid, killFn);
  return state === "alive" || state === "permission_denied";
}

/**
 * Checks whether a process group (POSIX) or root process (Windows) is alive.
 */
export function isProcessTreeAlive(pid: number, deps?: ProcessTreeDeps): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const platform = deps?.platform ?? process.platform;
  const killFn = deps?.kill ?? defaultKill;
  if (platform === "win32") {
    return isProcessAlive(pid, killFn);
  }
  try {
    killFn(-pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EPERM") return true;
    // If pid is not a process group leader (e.g. foreground or wrapper-spawned process),
    // kill(-pid, 0) returns ESRCH while the process itself is still alive.
    return isProcessAlive(pid, killFn);
  }
}

function isTaskkillNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as {
    code?: unknown;
    stderr?: unknown;
    stdout?: unknown;
    message?: unknown;
    cause?: { code?: unknown; stderr?: unknown; stdout?: unknown };
  };
  if (rec.code === 128 || rec.cause?.code === 128) return true;
  const combined = [rec.stderr, rec.stdout, rec.message, rec.cause?.stderr, rec.cause?.stdout]
    .filter((v) => v !== undefined && v !== null)
    .map(String)
    .join("\n");
  return /not found|没有找到进程|找不到處理程序|プロセス.*見つかりません/i.test(combined);
}

function resolveWindowsTaskkill(): string {
  const systemRoot = process.env.SystemRoot?.trim() || process.env.WINDIR?.trim() || "C:\\Windows";
  const builtIn = `${systemRoot.replace(/[\\/]+$/, "")}\\System32\\taskkill.exe`;
  return existsSync(builtIn) ? builtIn : "taskkill";
}

/**
 * Terminates a process and its entire descendant tree across Linux, macOS, and Windows.
 * - POSIX: sends SIGTERM to `-pgid`, waits up to `graceMs`, escalates to SIGKILL.
 * - Windows: sends `taskkill /PID <pid> /T`, waits up to `graceMs` if graceful signal was accepted,
 *   escalates to `/T /F`, and falls back to direct `process.kill(pid, "SIGKILL")` if still alive.
 */
export async function terminateProcessTree(
  pid: number,
  graceMs = 5_000,
  deps?: ProcessTreeDeps,
): Promise<boolean> {
  const platform = deps?.platform ?? process.platform;
  const killFn = deps?.kill ?? defaultKill;
  const sleep = deps?.sleep ?? defaultSleep;
  const now = deps?.now ?? Date.now;

  if (!isProcessTreeAlive(pid, deps)) return false;

  if (platform === "win32") {
    const taskkillCmd = resolveWindowsTaskkill();
    const runTaskkill =
      deps?.execTaskkill ??
      ((args: string[]) => execManaged(taskkillCmd, args, { platform: "win32", timeout: 5_000 }));

    let gracefulAccepted = false;
    try {
      await runTaskkill(["/PID", String(pid), "/T"]);
      gracefulAccepted = true;
    } catch (err) {
      // Only trust "not found" early-exit when liveness probe does not confirm the PID is alive
      // (preserves early exit on EPERM/stale handles while preventing false exits on live processes).
      if (isTaskkillNotFoundError(err) && probeProcessLiveness(pid, killFn) !== "alive") {
        return false;
      }
      // Consoleless processes cannot handle WM_CLOSE and require immediate /F escalation.
    }

    if (gracefulAccepted) {
      const deadline = now() + graceMs;
      while (now() < deadline) {
        if (!isProcessTreeAlive(pid, deps)) return true;
        await sleep(50);
      }
    }

    try {
      await runTaskkill(["/PID", String(pid), "/T", "/F"]);
    } catch (err) {
      if (isTaskkillNotFoundError(err) && probeProcessLiveness(pid, killFn) !== "alive") {
        return true;
      }
      // Process already exited or access denied
    }

    // Fallback to direct TerminateProcess via libuv if taskkill did not stop the root PID.
    if (isProcessTreeAlive(pid, deps)) {
      try {
        killFn(pid, "SIGKILL");
      } catch {
        // Ignore ESRCH/EPERM
      }
    }

    const killDeadline = now() + 1_500;
    while (now() < killDeadline) {
      if (!isProcessTreeAlive(pid, deps)) return true;
      await sleep(25);
    }
    return true;
  }

  let useGroupSignal = true;
  try {
    killFn(-pid, "SIGTERM");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") {
      useGroupSignal = false;
      try {
        killFn(pid, "SIGTERM");
      } catch (singleErr) {
        if ((singleErr as NodeJS.ErrnoException).code === "ESRCH") return false;
      }
    }
  }

  const deadline = now() + graceMs;
  while (now() < deadline) {
    if (!isProcessTreeAlive(pid, deps)) return true;
    await sleep(50);
  }

  try {
    killFn(useGroupSignal ? -pid : pid, "SIGKILL");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH" && useGroupSignal) {
      try {
        killFn(pid, "SIGKILL");
      } catch (singleErr) {
        if ((singleErr as NodeJS.ErrnoException).code === "ESRCH") return true;
      }
    } else if (code === "ESRCH") {
      return true;
    }
  }

  const killDeadline = now() + 1_000;
  while (now() < killDeadline) {
    if (!isProcessTreeAlive(pid, deps)) return true;
    await sleep(25);
  }
  return true;
}

export function spawnDetachedProcess(
  command: string,
  args: string[],
  options: Omit<SpawnManagedOptions, "detached"> = {},
): { child: ChildProcess; pgid: number } {
  const child = spawnManaged(command, args, {
    ...options,
    detached: true,
    windowsHide: true,
    stdio: options.stdio ?? "ignore",
  });
  if (!child.pid) {
    throw new Error(`Failed to spawn detached process: ${command}`);
  }
  return { child, pgid: child.pid };
}
