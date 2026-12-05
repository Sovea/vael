import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";

export function isProcessGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means the process group exists, even if owned by another user.
    return code === "EPERM";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function terminateProcessGroup(pgid: number, graceMs = 5_000): Promise<boolean> {
  if (!isProcessGroupAlive(pgid)) return false;

  try {
    process.kill(-pgid, "SIGTERM");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
  }

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isProcessGroupAlive(pgid)) return true;
    await sleep(50);
  }

  try {
    process.kill(-pgid, "SIGKILL");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return true;
  }

  // Wait briefly for OS reap
  const killDeadline = Date.now() + 1_000;
  while (Date.now() < killDeadline) {
    if (!isProcessGroupAlive(pgid)) return true;
    await sleep(25);
  }
  return true;
}

export function spawnDetachedProcess(
  command: string,
  args: string[],
  options: Omit<SpawnOptions, "detached"> = {},
): { child: ChildProcess; pgid: number } {
  const child = spawn(command, args, {
    ...options,
    detached: true,
    stdio: options.stdio ?? "ignore",
  });
  if (!child.pid) {
    throw new Error(`Failed to spawn detached process: ${command}`);
  }
  return { child, pgid: child.pid };
}
