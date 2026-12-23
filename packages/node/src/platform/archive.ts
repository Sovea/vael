import { type ExecManagedFn, execManaged } from "./exec.js";

export interface ExtractArchiveOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  platform?: NodeJS.Platform;
  execFn?: ExecManagedFn;
}

function escapePowerShellLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

/**
 * Extracts a `.zip` or `.tar.gz`/`.tgz` archive cleanly on Linux, macOS, and Windows.
 * - Windows `.zip`: uses built-in `tar.exe -xf` (Win10 1803+), falling back to PowerShell `Expand-Archive`.
 * - POSIX `.zip`: prefers `unzip -o`, falling back to `tar -xf` when `unzip` is unavailable.
 * - `.tar.gz` / `.tgz`: uses `tar -xzf` across all platforms.
 */
export async function extractArchive(
  archivePath: string,
  destDir: string,
  options: ExtractArchiveOptions = {},
): Promise<void> {
  const platform = options.platform ?? process.platform;
  const lower = archivePath.toLowerCase();
  const isZip = lower.endsWith(".zip");
  const common = {
    timeout: options.timeoutMs ?? 120_000,
    signal: options.signal,
    platform,
  };

  if (!isZip) {
    await execManaged("tar", ["-xzf", archivePath, "-C", destDir], common, options.execFn);
    return;
  }

  if (platform === "win32") {
    try {
      await execManaged("tar", ["-xf", archivePath, "-C", destDir], common, options.execFn);
      return;
    } catch (tarErr) {
      if (options.signal?.aborted) throw tarErr;
      const psScript = `Expand-Archive -LiteralPath '${escapePowerShellLiteral(archivePath)}' -DestinationPath '${escapePowerShellLiteral(destDir)}' -Force`;
      await execManaged(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", psScript],
        common,
        options.execFn,
      );
      return;
    }
  }

  try {
    await execManaged("unzip", ["-o", archivePath, "-d", destDir], common, options.execFn);
  } catch (unzipErr) {
    if (options.signal?.aborted) throw unzipErr;
    const cause =
      typeof unzipErr === "object" && unzipErr !== null && "cause" in unzipErr
        ? (unzipErr as { cause?: NodeJS.ErrnoException }).cause
        : (unzipErr as NodeJS.ErrnoException);
    if (cause?.code === "ENOENT") {
      await execManaged("tar", ["-xf", archivePath, "-C", destDir], common, options.execFn);
      return;
    }
    throw unzipErr;
  }
}
