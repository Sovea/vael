import crypto from "node:crypto";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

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
}): Promise<ResolvedDaemonAuth> {
  const trimmed = input.explicitToken?.trim();
  if (trimmed) {
    return { token: trimmed, source: "explicit", tokenFilePath: null };
  }
  if (isLoopbackBindHost(input.host) || input.allowInsecureNoAuth) {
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

  const generated = `vael_tok_${crypto.randomBytes(24).toString("hex")}`;
  await writeFile(tokenFilePath, `${generated}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    await chmod(tokenFilePath, 0o600);
  } catch {
    // Best-effort permission tightening on non-POSIX filesystems
  }
  return { token: generated, source: "generated", tokenFilePath };
}

export interface DaemonPidInfo {
  pid: number;
  host: string;
  port: number;
  url: string;
  startedAt: number;
}

export function daemonPidFilePath(dataDir: string): string {
  return path.join(dataDir, "vaeld.pid");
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
      port: typeof parsed.port === "number" ? parsed.port : 7420,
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
