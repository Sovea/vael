import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export type SidecarKind = "bundled" | "monorepo" | "none";

export interface SidecarRuntimePaths {
  readonly kind: SidecarKind;
  readonly nodeBinaryPath: string | null;
  readonly daemonEntryPath: string | null;
  readonly nodeEntryPath: string | null;
  readonly cliEntryPath: string | null;
  readonly bundledVersion: string | null;
}

export interface LocateSidecarOptions {
  readonly platform?: NodeJS.Platform;
  /** Packaged Electron resources directory (`process.resourcesPath`). */
  readonly resourcesPath?: string | null;
  /** Desktop app root (`apps/desktop`) used to detect monorepo dev builds. */
  readonly appRoot?: string | null;
  /** Host node binary path fallback during monorepo development. */
  readonly devNodeBinary?: string;
}

function readPackageVersion(packageJsonPath: string): string | null {
  try {
    const raw = JSON.parse(readFileSync(packageJsonPath, "utf8")) as { version?: unknown };
    return typeof raw.version === "string" && raw.version.trim() ? raw.version.trim() : null;
  } catch {
    return null;
  }
}

function resolveBundledNodeBinary(sidecarDir: string, platform: NodeJS.Platform): string | null {
  const candidates =
    platform === "win32"
      ? [
          path.join(sidecarDir, "node", "node.exe"),
          path.join(sidecarDir, "node", "bin", "node.exe"),
        ]
      : [path.join(sidecarDir, "node", "bin", "node"), path.join(sidecarDir, "node", "node")];

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Locates the Option B standalone Node Sidecar payload:
 * 1. Bundled sidecar under `<resourcesPath>/sidecar/` (standalone Node binary + `pnpm pack:npm` payload)
 * 2. Local monorepo build under `../../packages/{daemon,node,cli}/dist/bin.js` (during development)
 */
export function locateSidecarRuntime(options: LocateSidecarOptions = {}): SidecarRuntimePaths {
  const platform = options.platform ?? process.platform;
  const sidecarCandidates: string[] = [];

  if (options.resourcesPath) {
    sidecarCandidates.push(path.join(options.resourcesPath, "sidecar"));
  }
  if (options.appRoot) {
    sidecarCandidates.push(path.join(options.appRoot, "resources", "sidecar"));
  }

  for (const sidecarDir of sidecarCandidates) {
    const vaelDir = path.join(sidecarDir, "vael");
    const nodeBinaryPath = resolveBundledNodeBinary(sidecarDir, platform);
    const daemonEntryPath = path.join(vaelDir, "dist", "daemon.js");
    const nodeEntryPath = path.join(vaelDir, "dist", "node.js");
    const cliEntryPath = path.join(vaelDir, "dist", "cli.js");

    if (nodeBinaryPath && existsSync(daemonEntryPath) && existsSync(nodeEntryPath)) {
      return {
        kind: "bundled",
        nodeBinaryPath,
        daemonEntryPath,
        nodeEntryPath,
        cliEntryPath: existsSync(cliEntryPath) ? cliEntryPath : null,
        bundledVersion: readPackageVersion(path.join(vaelDir, "package.json")),
      };
    }
  }

  if (options.appRoot) {
    const repoRoot = path.resolve(options.appRoot, "../..");
    const daemonEntryPath = path.join(repoRoot, "packages", "daemon", "dist", "bin.js");
    const nodeEntryPath = path.join(repoRoot, "packages", "node", "dist", "bin.js");
    const cliEntryPath = path.join(repoRoot, "packages", "cli", "dist", "bin.js");

    if (existsSync(daemonEntryPath) && existsSync(nodeEntryPath)) {
      const devNodeBinary = options.devNodeBinary ?? (platform === "win32" ? "node.exe" : "node");
      return {
        kind: "monorepo",
        nodeBinaryPath: devNodeBinary,
        daemonEntryPath,
        nodeEntryPath,
        cliEntryPath: existsSync(cliEntryPath) ? cliEntryPath : null,
        bundledVersion: readPackageVersion(path.join(repoRoot, "packages", "cli", "package.json")),
      };
    }
  }

  return {
    kind: "none",
    nodeBinaryPath: null,
    daemonEntryPath: null,
    nodeEntryPath: null,
    cliEntryPath: null,
    bundledVersion: null,
  };
}
