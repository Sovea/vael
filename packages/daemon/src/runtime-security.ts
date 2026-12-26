import crypto from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { hardenSecretPath } from "@vael/node";
import { BRAND } from "@vael/shared";

const LOOPBACK_BIND_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function isLoopbackBindHost(host: string): boolean {
  return LOOPBACK_BIND_HOSTS.has(host.trim().toLowerCase());
}

export interface ResolvedDaemonAuth {
  token: string | undefined;
  source: "explicit" | "persisted" | "generated" | "none";
  tokenFilePath: string | null;
}

/**
 * Prevents accidentally exposing an unauthenticated vaeld hub when binding to
 * non-loopback interfaces (e.g. 0.0.0.0, LAN, or Tailscale).
 */
export async function resolveDaemonAuthToken(input: {
  host: string;
  dataDir: string;
  explicitToken?: string;
  allowInsecureNoAuth?: boolean;
  requireAuth?: boolean;
}): Promise<ResolvedDaemonAuth> {
  const trimmed = input.explicitToken?.trim();
  if (trimmed) {
    return { token: trimmed, source: "explicit", tokenFilePath: null };
  }
  if ((isLoopbackBindHost(input.host) && !input.requireAuth) || input.allowInsecureNoAuth) {
    return { token: undefined, source: "none", tokenFilePath: null };
  }

  const tokenFilePath = path.join(input.dataDir, "auth.token");
  await mkdir(input.dataDir, { recursive: true });
  try {
    const existing = (await readFile(tokenFilePath, "utf8")).trim();
    if (existing.length >= 16) {
      return { token: existing, source: "persisted", tokenFilePath };
    }
  } catch {
    // Token file does not exist yet
  }

  const generated = `${BRAND.tokenPrefix}${crypto.randomBytes(24).toString("hex")}`;
  await writeFile(tokenFilePath, `${generated}\n`, { encoding: "utf8", mode: 0o600 });
  await hardenSecretPath(tokenFilePath);
  return { token: generated, source: "generated", tokenFilePath };
}

const RUN_TOKEN_KEY_FILE = "run-token.key";
const RUN_TOKEN_KEY_BYTES = 32;

/**
 * Loads (or creates on first use) the hub-local secret used to derive run tokens. The key never
 * leaves the hub: it is not projected into task workspaces and never returned by any API.
 */
export function loadOrCreateRunTokenKey(dataDir: string): Buffer {
  const keyPath = path.join(dataDir, RUN_TOKEN_KEY_FILE);
  const readKey = (): Buffer | null => {
    try {
      const key = Buffer.from(readFileSync(keyPath, "utf8").trim(), "hex");
      return key.length === RUN_TOKEN_KEY_BYTES ? key : null;
    } catch {
      return null;
    }
  };
  const existing = readKey();
  if (existing) return existing;

  mkdirSync(dataDir, { recursive: true });
  const generated = crypto.randomBytes(RUN_TOKEN_KEY_BYTES);
  try {
    // `wx`: never clobber a key another process created concurrently.
    writeFileSync(keyPath, `${generated.toString("hex")}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    });
  } catch (err) {
    const concurrent = (err as NodeJS.ErrnoException).code === "EEXIST" ? readKey() : null;
    if (concurrent) return concurrent;
    throw err;
  }
  try {
    chmodSync(keyPath, 0o600);
  } catch {
    // Best-effort permission tightening on non-POSIX filesystems
  }
  return generated;
}

/**
 * Derives the run token for one dispatch. It is stable across delivery retries and hub restarts
 * (a node that already accepted the dispatch keeps a valid token), and changes with every new
 * dispatch, so fencing and revocation still apply.
 */
export function deriveRunToken(key: Buffer, runId: string, dispatchId: string): string {
  const mac = crypto.createHmac("sha256", key).update(`vael-run-token:v1\0${runId}\0${dispatchId}`);
  return `vrt_${mac.digest("hex")}`;
}

export function daemonAuthTokenFilePath(dataDir: string): string {
  return path.join(path.resolve(dataDir), "auth.token");
}

export async function writePersistedDaemonAuthToken(
  dataDir: string,
  token: string,
): Promise<string> {
  const dir = path.resolve(dataDir);
  await mkdir(dir, { recursive: true });
  const tokenFilePath = daemonAuthTokenFilePath(dir);
  await writeFile(tokenFilePath, `${token.trim()}\n`, { encoding: "utf8", mode: 0o600 });
  await hardenSecretPath(tokenFilePath);
  return tokenFilePath;
}

export async function readPersistedDaemonAuthToken(
  dataDir: string,
): Promise<{ token: string; tokenFilePath: string } | null> {
  const tokenFilePath = daemonAuthTokenFilePath(dataDir);
  try {
    const existing = (await readFile(tokenFilePath, "utf8")).trim();
    if (existing.length > 0) {
      return { token: existing, tokenFilePath };
    }
  } catch {
    // Token file does not exist
  }
  return null;
}

/**
 * Non-secret daemon launch configuration persisted to `daemon.json` so background restarts
 * and OS services remember host, port, and node mode without placing secrets in config or argv.
 */
export interface PersistedDaemonConfig {
  host: string;
  port: number;
  noLocalNode: boolean;
  allowInsecureNoAuth: boolean;
  requireAuth: boolean;
  reattachGraceMs?: number;
  tlsCertPath?: string;
  tlsKeyPath?: string;
  tlsCaPath?: string;
  updatedAt: number;
}

export function daemonConfigFilePath(dataDir: string): string {
  return path.join(path.resolve(dataDir), "daemon.json");
}

export function daemonLogFilePath(dataDir: string): string {
  return path.join(path.resolve(dataDir), `${BRAND.daemonBin}.log`);
}

export async function writeDaemonConfig(
  dataDir: string,
  config: PersistedDaemonConfig,
): Promise<string> {
  const dir = path.resolve(dataDir);
  await mkdir(dir, { recursive: true });
  const filePath = daemonConfigFilePath(dir);
  await writeFile(filePath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  return filePath;
}

export async function readDaemonConfig(dataDir: string): Promise<PersistedDaemonConfig | null> {
  try {
    const raw = await readFile(daemonConfigFilePath(dataDir), "utf8");
    const parsed = JSON.parse(raw) as Partial<PersistedDaemonConfig>;
    if (typeof parsed.host !== "string" || typeof parsed.port !== "number") return null;
    return {
      host: parsed.host,
      port: parsed.port,
      noLocalNode: Boolean(parsed.noLocalNode),
      allowInsecureNoAuth: Boolean(parsed.allowInsecureNoAuth),
      requireAuth: Boolean(parsed.requireAuth),
      reattachGraceMs:
        typeof parsed.reattachGraceMs === "number" && Number.isFinite(parsed.reattachGraceMs)
          ? parsed.reattachGraceMs
          : undefined,
      tlsCertPath:
        typeof parsed.tlsCertPath === "string" && parsed.tlsCertPath.trim().length > 0
          ? parsed.tlsCertPath.trim()
          : undefined,
      tlsKeyPath:
        typeof parsed.tlsKeyPath === "string" && parsed.tlsKeyPath.trim().length > 0
          ? parsed.tlsKeyPath.trim()
          : undefined,
      tlsCaPath:
        typeof parsed.tlsCaPath === "string" && parsed.tlsCaPath.trim().length > 0
          ? parsed.tlsCaPath.trim()
          : undefined,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
    };
  } catch {
    return null;
  }
}

export interface DaemonPidInfo {
  pid: number;
  host: string;
  port: number;
  url: string;
  startedAt: number;
}

export function daemonPidFilePath(dataDir: string): string {
  return path.join(dataDir, `${BRAND.daemonBin}.pid`);
}

export async function writeDaemonPidFile(dataDir: string, info: DaemonPidInfo): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  await writeFile(daemonPidFilePath(dataDir), `${JSON.stringify(info, null, 2)}\n`, "utf8");
}

export async function readDaemonPidFile(dataDir: string): Promise<DaemonPidInfo | null> {
  try {
    const raw = await readFile(daemonPidFilePath(dataDir), "utf8");
    const parsed = JSON.parse(raw) as Partial<DaemonPidInfo>;
    if (typeof parsed.pid !== "number" || typeof parsed.url !== "string") return null;
    return {
      pid: parsed.pid,
      host: typeof parsed.host === "string" ? parsed.host : "127.0.0.1",
      port: typeof parsed.port === "number" ? parsed.port : BRAND.defaultHubPort,
      url: parsed.url,
      startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : 0,
    };
  } catch {
    return null;
  }
}

export async function removeDaemonPidFile(dataDir: string, expectedPid?: number): Promise<void> {
  if (expectedPid !== undefined) {
    const current = await readDaemonPidFile(dataDir);
    if (current && current.pid !== expectedPid) return;
  }
  try {
    await rm(daemonPidFilePath(dataDir), { force: true });
  } catch {
    // Ignore cleanup errors
  }
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}
