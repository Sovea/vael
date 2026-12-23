import type { ChildProcess } from "node:child_process";
import { execManaged, type SpawnManagedOptions, spawnManaged } from "./exec.js";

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
 * Checks whether a single PID is alive on any platform (Linux, macOS, Windows).
 */
export function isProcessAlive(pid: number, killFn: typeof defaultKill = defaultKill): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    killFn(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means the process exists, even if owned by another user.
    return code === "EPERM";
  }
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
    return code === "EPERM";
  }
}

/**
 * Terminates a process and its entire descendant tree across Linux, macOS, and Windows.
 * - POSIX: sends SIGTERM to `-pgid`, waits up to `graceMs`, escalates to SIGKILL.
 * - Windows: sends `taskkill /PID <pid> /T`, waits up to `graceMs`, escalates to `/T /F`.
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
    const runTaskkill =
      deps?.execTaskkill ??
      ((args: string[]) => execManaged("taskkill", args, { platform: "win32", timeout: 5_000 }));

    try {
      await runTaskkill(["/PID", String(pid), "/T"]);
    } catch {
      // Process may already have exited or require /F
    }

    const deadline = now() + graceMs;
    while (now() < deadline) {
      if (!isProcessTreeAlive(pid, deps)) return true;
      await sleep(50);
    }

    try {
      await runTaskkill(["/PID", String(pid), "/T", "/F"]);
    } catch {
      // Process already exited
    }

    const killDeadline = now() + 1_000;
    while (now() < killDeadline) {
      if (!isProcessTreeAlive(pid, deps)) return true;
      await sleep(25);
    }
    return true;
  }

  try {
    killFn(-pid, "SIGTERM");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
  }

  const deadline = now() + graceMs;
  while (now() < deadline) {
    if (!isProcessTreeAlive(pid, deps)) return true;
    await sleep(50);
  }

  try {
    killFn(-pid, "SIGKILL");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return true;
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
