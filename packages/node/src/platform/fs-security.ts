import { chmod, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type ExecManagedFn, execManaged } from "./exec.js";

/**
 * Creates a directory link that works without elevated privileges on all platforms:
 * - POSIX: directory symlink (`"dir"`).
 * - Windows: NTFS directory junction (`"junction"`), which requires neither Admin nor Developer Mode.
 */
export async function linkDirectory(
  targetDir: string,
  linkPath: string,
  options?: {
    platform?: NodeJS.Platform;
    symlinkFn?: (target: string, p: string, type: "dir" | "junction") => Promise<void>;
  },
): Promise<void> {
  const platform = options?.platform ?? process.platform;
  const doSymlink = options?.symlinkFn ?? ((t, p, type) => symlink(t, p, type));
  const resolvedTarget = path.resolve(targetDir);
  await doSymlink(resolvedTarget, linkPath, platform === "win32" ? "junction" : "dir");
}

/**
 * Restricts permissions on a sensitive file or directory (tokens, config, IPC sockets):
 * - POSIX: `chmod 0o600` (file) or `0o700` (directory).
 * - Windows: best-effort NTFS ACL restriction via `icacls` granting access solely to the current user.
 */
export async function hardenSecretPath(
  targetPath: string,
  options?: {
    isDirectory?: boolean;
    platform?: NodeJS.Platform;
    username?: string;
    execFn?: ExecManagedFn;
  },
): Promise<void> {
  const platform = options?.platform ?? process.platform;
  if (platform !== "win32") {
    try {
      await chmod(targetPath, options?.isDirectory ? 0o700 : 0o600);
    } catch {
      // Best-effort on non-POSIX filesystems
    }
    return;
  }

  let user = options?.username?.trim();
  if (!user) {
    try {
      user = os.userInfo().username;
    } catch {
      user = process.env.USERNAME?.trim();
    }
  }
  if (!user) return;

  const grantArg = options?.isDirectory ? `${user}:(OI)(CI)F` : `${user}:F`;
  try {
    await execManaged(
      "icacls",
      [targetPath, "/inheritance:r", "/grant:r", grantArg],
      { platform: "win32", timeout: 5_000 },
      options?.execFn,
    );
  } catch {
    // Best-effort on non-NTFS volumes or restricted environments
  }
}

/**
 * Marks a downloaded binary executable on POSIX; no-op on Windows.
 */
export async function makeExecutable(
  filePath: string,
  options?: { platform?: NodeJS.Platform },
): Promise<void> {
  const platform = options?.platform ?? process.platform;
  if (platform === "win32") return;
  await chmod(filePath, 0o755);
}
