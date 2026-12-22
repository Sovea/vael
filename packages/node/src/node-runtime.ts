import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export interface PersistedNodeConfig {
  hubWsUrl: string;
  nodeId: string;
  name: string;
  tags: string[];
  sshHost: string | null;
  authToken?: string;
  updatedAt: number;
}

export interface NodePidInfo {
  pid: number;
  nodeId: string;
  name: string;
  hubWsUrl: string;
  dataDir: string;
  startedAt: number;
}

export function nodeConfigFilePath(dataDir: string): string {
  return path.join(path.resolve(dataDir), "node.json");
}

export function nodePidFilePath(dataDir: string): string {
  return path.join(path.resolve(dataDir), "vael-node.pid");
}

export function nodeLogFilePath(dataDir: string): string {
  return path.join(path.resolve(dataDir), "vael-node.log");
}

export async function writeNodeConfig(
  dataDir: string,
  config: PersistedNodeConfig,
): Promise<string> {
  const dir = path.resolve(dataDir);
  await mkdir(dir, { recursive: true });
  const filePath = nodeConfigFilePath(dir);
  await writeFile(filePath, `${JSON.stringify(config, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    await chmod(filePath, 0o600);
  } catch {
    // Best-effort permission tightening on non-POSIX filesystems
  }
  return filePath;
}

export async function readNodeConfig(dataDir: string): Promise<PersistedNodeConfig | null> {
  try {
    const raw = await readFile(nodeConfigFilePath(dataDir), "utf8");
    const parsed = JSON.parse(raw) as Partial<PersistedNodeConfig>;
    if (typeof parsed.hubWsUrl !== "string" || typeof parsed.nodeId !== "string") {
      return null;
    }
    return {
      hubWsUrl: parsed.hubWsUrl,
      nodeId: parsed.nodeId,
      name: typeof parsed.name === "string" && parsed.name.trim() ? parsed.name : os.hostname(),
      tags: Array.isArray(parsed.tags)
        ? parsed.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
        : [process.platform, "remote"],
      sshHost: typeof parsed.sshHost === "string" ? parsed.sshHost : null,
      authToken:
        typeof parsed.authToken === "string" && parsed.authToken.trim().length > 0
          ? parsed.authToken.trim()
          : undefined,
      updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
    };
  } catch {
    return null;
  }
}

export async function removeNodeConfig(dataDir: string): Promise<void> {
  try {
    await rm(nodeConfigFilePath(dataDir), { force: true });
  } catch {
    // Ignore cleanup errors
  }
}

export async function writeNodePidFile(dataDir: string, info: NodePidInfo): Promise<void> {
  const dir = path.resolve(dataDir);
  await mkdir(dir, { recursive: true });
  await writeFile(nodePidFilePath(dir), `${JSON.stringify(info, null, 2)}\n`, "utf8");
}

export async function readNodePidFile(dataDir: string): Promise<NodePidInfo | null> {
  try {
    const raw = await readFile(nodePidFilePath(dataDir), "utf8");
    const parsed = JSON.parse(raw) as Partial<NodePidInfo>;
    if (typeof parsed.pid !== "number" || typeof parsed.hubWsUrl !== "string") return null;
    return {
      pid: parsed.pid,
      nodeId: typeof parsed.nodeId === "string" ? parsed.nodeId : "node_local",
      name: typeof parsed.name === "string" ? parsed.name : os.hostname(),
      hubWsUrl: parsed.hubWsUrl,
      dataDir: typeof parsed.dataDir === "string" ? parsed.dataDir : path.resolve(dataDir),
      startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : 0,
    };
  } catch {
    return null;
  }
}

export async function removeNodePidFile(dataDir: string, expectedPid?: number): Promise<void> {
  if (expectedPid !== undefined) {
    const current = await readNodePidFile(dataDir);
    if (current && current.pid !== expectedPid) return;
  }
  try {
    await rm(nodePidFilePath(dataDir), { force: true });
  } catch {
    // Ignore cleanup errors
  }
}

export function isNodePidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}
