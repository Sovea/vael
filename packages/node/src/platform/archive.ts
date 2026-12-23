import { existsSync } from "node:fs";
import path from "node:path";
import { type ExecManagedFn, execManaged } from "./exec.js";

export type DownloadedArtifactFormat = "zip" | "tar.gz" | "tar.bz2" | "tar.xz" | "raw-binary";

export interface ExtractArchiveOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  platform?: NodeJS.Platform;
  execFn?: ExecManagedFn;
}

function escapePowerShellLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

function hasMagic(bytes: Uint8Array, prefix: readonly number[]): boolean {
  if (bytes.byteLength < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[i] !== prefix[i]) return false;
  }
  return true;
}

const ZIP_MAGICS: ReadonlyArray<readonly number[]> = [
  [0x50, 0x4b, 0x03, 0x04], // PK\x03\x04 (standard zip)
  [0x50, 0x4b, 0x05, 0x06], // PK\x05\x06 (empty zip)
  [0x50, 0x4b, 0x07, 0x08], // PK\x07\x08 (spanned zip)
];

const GZIP_MAGIC = [0x1f, 0x8b] as const;
const BZIP2_MAGIC = [0x42, 0x5a, 0x68] as const; // BZh
const XZ_MAGIC = [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00] as const; // \xfd7zXZ\x00

const RAW_BINARY_MAGICS: ReadonlyArray<readonly number[]> = [
  [0x4d, 0x5a], // Windows PE (MZ)
  [0x7f, 0x45, 0x4c, 0x46], // Linux ELF (\x7fELF)
  [0xfe, 0xed, 0xfa, 0xce], // Mach-O 32-bit big-endian
  [0xce, 0xfa, 0xed, 0xfe], // Mach-O 32-bit little-endian
  [0xfe, 0xed, 0xfa, 0xcf], // Mach-O 64-bit big-endian
  [0xcf, 0xfa, 0xed, 0xfe], // Mach-O 64-bit little-endian
  [0xca, 0xfe, 0xba, 0xbe], // Mach-O Universal (fat 32-bit)
  [0xca, 0xfe, 0xba, 0xbf], // Mach-O Universal (fat 64-bit)
  [0x23, 0x21], // Script shebang (#!)
];

function extractPathname(urlOrPath: string): string {
  const trimmed = urlOrPath.trim();
  if (!trimmed) return "";
  try {
    return new URL(trimmed).pathname;
  } catch {
    return trimmed.split(/[?#]/, 1)[0] ?? trimmed;
  }
}

/**
 * Detects whether a downloaded ACP artifact is an archive (`.zip`, `.tar.gz`, `.tar.bz2`,
 * `.tar.xz`) or a raw executable binary (`raw-binary`) using magic bytes first (reliable for
 * extensionless download URLs) with a pathname-extension fallback.
 */
export function detectDownloadedArtifactFormat(
  bytes: Uint8Array,
  urlOrPath?: string,
  expectedCmd?: string,
): DownloadedArtifactFormat {
  // 1. Magic-byte detection (authoritative, immune to extensionless or redirected URLs)
  if (ZIP_MAGICS.some((m) => hasMagic(bytes, m))) return "zip";
  if (hasMagic(bytes, GZIP_MAGIC)) return "tar.gz";
  if (hasMagic(bytes, BZIP2_MAGIC)) return "tar.bz2";
  if (hasMagic(bytes, XZ_MAGIC)) return "tar.xz";
  if (RAW_BINARY_MAGICS.some((m) => hasMagic(bytes, m))) return "raw-binary";

  // 2. Fallback to URL/path extension (stripping query and hash)
  const pathname = urlOrPath ? extractPathname(urlOrPath) : "";
  const lower = pathname.toLowerCase();
  if (lower.endsWith(".zip")) return "zip";
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) return "tar.gz";
  if (lower.endsWith(".tar.bz2") || lower.endsWith(".tbz2")) return "tar.bz2";
  if (lower.endsWith(".tar.xz") || lower.endsWith(".txz")) return "tar.xz";
  if (lower.endsWith(".exe")) return "raw-binary";

  if (expectedCmd && pathname) {
    const urlBase = path.posix.basename(pathname.replace(/\\/g, "/")).toLowerCase();
    const cmdBase = path.posix.basename(expectedCmd.replace(/\\/g, "/")).toLowerCase();
    if (urlBase && cmdBase && urlBase === cmdBase) {
      return "raw-binary";
    }
  }

  return "tar.gz";
}

/**
 * Extracts a `.zip`, `.tar.gz`/`.tgz`, `.tar.bz2`/`.tbz2`, or `.tar.xz`/`.txz` archive
 * cleanly across Linux, macOS, and Windows.
 * - Windows `.zip`: uses built-in `tar.exe -xf` (Win10 1803+), falling back to PowerShell `Expand-Archive`.
 * - POSIX `.zip`: prefers `unzip -o`, falling back to `tar -xf` when `unzip` is unavailable.
 * - `.tar.gz` / `.tgz`: uses `tar -xzf`.
 * - `.tar.bz2` / `.tbz2`: uses `tar -xjf`.
 * - `.tar.xz` / `.txz`: uses `tar -xJf`.
 */
function resolveTarCommand(platform: NodeJS.Platform): string {
  if (platform === "win32") {
    const systemRoot =
      process.env.SystemRoot?.trim() || process.env.WINDIR?.trim() || "C:\\Windows";
    const builtInTar = `${systemRoot.replace(/[\\/]+$/, "")}\\System32\\tar.exe`;
    if (existsSync(builtInTar)) {
      return builtInTar;
    }
  }
  return "tar";
}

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
  const tarCmd = resolveTarCommand(platform);

  if (!isZip) {
    const tarFlag =
      lower.endsWith(".tar.bz2") || lower.endsWith(".tbz2")
        ? "-xjf"
        : lower.endsWith(".tar.xz") || lower.endsWith(".txz")
          ? "-xJf"
          : "-xzf";
    await execManaged(tarCmd, [tarFlag, archivePath, "-C", destDir], common, options.execFn);
    return;
  }

  if (platform === "win32") {
    try {
      await execManaged(tarCmd, ["-xf", archivePath, "-C", destDir], common, options.execFn);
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
