import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BRAND, DEFAULT_NODE_LISTEN_PORT, sanitizeCustomHttpHeaders } from "@vael/shared";
import { hardenSecretPath } from "./platform/fs-security.js";

export type NodeRuntimeMode = "join" | "serve";

export interface PersistedNodePairing {
  hubId: string;
  hubLabel: string | null;
  tokenHash: string;
  pairedAt: number;
}

export interface PersistedNodeConfig {
  mode?: NodeRuntimeMode;
  hubWsUrl?: string;
  listenHost?: string;
  listenPort?: number;
  advertiseUrl?: string | null;
  controlToken?: string;
  pairing?: PersistedNodePairing | null;
  nodeId: string;
  name: string;
  tags: string[];
  sshHost: string | null;
  authToken?: string;
  extraHeaders?: Record<string, string>;
  updatedAt: number;
}

export interface NodePidInfo {
  pid: number;
  mode?: NodeRuntimeMode;
  nodeId: string;
  name: string;
  hubWsUrl: string;
  listenHost?: string;
  listenPort?: number;
  advertiseUrl?: string;
  dataDir: string;
  startedAt: number;
}

export function nodeConfigFilePath(dataDir: string): string {
  return path.join(path.resolve(dataDir), "node.json");
}

export function nodePidFilePath(dataDir: string): string {
  return path.join(path.resolve(dataDir), `${BRAND.nodeBin}.pid`);
}

export function nodeLogFilePath(dataDir: string): string {
  return path.join(path.resolve(dataDir), `${BRAND.nodeBin}.log`);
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
  await hardenSecretPath(filePath);
  return filePath;
}

export async function readNodeConfig(dataDir: string): Promise<PersistedNodeConfig | null> {
  try {
    const raw = await readFile(nodeConfigFilePath(dataDir), "utf8");
    const parsed = JSON.parse(raw) as Partial<PersistedNodeConfig>;
    if (typeof parsed.nodeId !== "string") {
      return null;
    }
    const mode: NodeRuntimeMode | undefined =
      parsed.mode === "serve" ? "serve" : parsed.mode === "join" ? "join" : undefined;

    if (mode === "serve") {
      const pairingRaw = parsed.pairing;
      const pairing: PersistedNodePairing | null =
        pairingRaw &&
        typeof pairingRaw.hubId === "string" &&
        typeof pairingRaw.tokenHash === "string"
          ? {
              hubId: pairingRaw.hubId,
              hubLabel: typeof pairingRaw.hubLabel === "string" ? pairingRaw.hubLabel : null,
              tokenHash: pairingRaw.tokenHash,
              pairedAt: typeof pairingRaw.pairedAt === "number" ? pairingRaw.pairedAt : 0,
            }
          : null;

      return {
        mode: "serve",
        listenHost:
          typeof parsed.listenHost === "string" && parsed.listenHost.trim()
            ? parsed.listenHost.trim()
            : "0.0.0.0",
        listenPort:
          typeof parsed.listenPort === "number" && Number.isFinite(parsed.listenPort)
            ? parsed.listenPort
            : DEFAULT_NODE_LISTEN_PORT,
        advertiseUrl:
          typeof parsed.advertiseUrl === "string" && parsed.advertiseUrl.trim()
            ? parsed.advertiseUrl.trim()
            : null,
        controlToken:
          typeof parsed.controlToken === "string" && parsed.controlToken.trim()
            ? parsed.controlToken.trim()
            : undefined,
        pairing,
        nodeId: parsed.nodeId,
        name: typeof parsed.name === "string" && parsed.name.trim() ? parsed.name : os.hostname(),
        tags: Array.isArray(parsed.tags)
          ? parsed.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
          : [process.platform, "remote"],
        sshHost: typeof parsed.sshHost === "string" ? parsed.sshHost : null,
        updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
      };
    }

    if (typeof parsed.hubWsUrl !== "string") {
      return null;
    }

    return {
      ...(mode ? { mode } : {}),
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
      ...(parsed.extraHeaders &&
      typeof parsed.extraHeaders === "object" &&
      !Array.isArray(parsed.extraHeaders)
        ? (() => {
            const clean = sanitizeCustomHttpHeaders(parsed.extraHeaders as Record<string, unknown>);
            return Object.keys(clean).length > 0 ? { extraHeaders: clean } : {};
          })()
        : {}),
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
      ...(parsed.mode === "serve" || parsed.mode === "join" ? { mode: parsed.mode } : {}),
      nodeId: typeof parsed.nodeId === "string" ? parsed.nodeId : "node_local",
      name: typeof parsed.name === "string" ? parsed.name : os.hostname(),
      hubWsUrl: parsed.hubWsUrl,
      ...(typeof parsed.listenHost === "string" ? { listenHost: parsed.listenHost } : {}),
      ...(typeof parsed.listenPort === "number" ? { listenPort: parsed.listenPort } : {}),
      ...(typeof parsed.advertiseUrl === "string" ? { advertiseUrl: parsed.advertiseUrl } : {}),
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
