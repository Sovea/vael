import crypto from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { BRAND, createPrefixedId } from "@vael/shared";
import { nodeConfigFilePath } from "./node-runtime.js";

/**
 * Legacy hardcoded node ID used by in-process local nodes prior to persistent machine identities.
 * Preserved only for backward-compatible adoption and transactional remapping.
 */
export const LEGACY_LOCAL_NODE_ID = "node_local";

export const MACHINE_IDENTITY_FILENAME = "machine-identity.json";

export interface MachineIdentity {
  readonly nodeId: string;
  readonly createdAt: number;
}

export interface ResolveMachineIdentityOptions {
  dataDir: string;
  /** Optional already-known node ID (e.g. from an existing DB row or CLI config) to adopt if absent. */
  preferredNodeId?: string | null;
  /**
   * Peer data directories on the same machine to inspect before generating a fresh ID
   * (defaults to pairing `~/.vael` and `~/.vael-node` only when `dataDir` is one of the default home dirs).
   */
  peerDataDirs?: readonly string[];
  hostname?: string;
  homeDir?: string;
}

export function machineIdentityFilePath(dataDir: string): string {
  return path.join(path.resolve(dataDir), MACHINE_IDENTITY_FILENAME);
}

export function isValidMachineNodeId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 128 && !/\s/.test(trimmed);
}

function sanitizeHostSlug(hostname: string): string {
  const withoutLocalSuffix = hostname
    .trim()
    .toLowerCase()
    .replace(/\.local$/i, "");
  const slug = withoutLocalSuffix
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24)
    .replace(/-+$/g, "");
  if (!slug || slug === "local" || slug === "localhost") return "";
  return slug;
}

/**
 * Generates a globally unique, human-readable persistent node ID for a physical machine.
 * Example: `node_macbook-pro_3f8a1b2c` (or `node_<nanoid>` when hostname is generic).
 */
export function generateMachineNodeId(hostname?: string): string {
  const slug = sanitizeHostSlug(hostname ?? os.hostname());
  if (!slug) {
    return createPrefixedId("node");
  }
  const suffix = crypto.randomBytes(4).toString("hex");
  return `node_${slug}_${suffix}`;
}

/**
 * When `dataDir` is one of the default home directories (`~/.vael` or `~/.vael-node`), returns
 * its sibling directory so `vaeld` and standalone `vael-node` on the same machine converge on
 * the same persistent `nodeId`. Custom / isolated directories return `[]` to prevent leakage.
 */
export function defaultPeerMachineIdentityDirs(dataDir: string, homeDir = os.homedir()): string[] {
  const resolved = path.resolve(dataDir);
  const defaultDaemonDir = path.resolve(homeDir, BRAND.dataDirName);
  const defaultNodeDir = path.resolve(homeDir, BRAND.nodeDataDirName);
  if (resolved === defaultDaemonDir) return [defaultNodeDir];
  if (resolved === defaultNodeDir) return [defaultDaemonDir];
  return [];
}

export function readMachineIdentitySync(dataDir: string): MachineIdentity | null {
  try {
    const raw = readFileSync(machineIdentityFilePath(dataDir), "utf8");
    const parsed = JSON.parse(raw) as Partial<MachineIdentity>;
    if (!isValidMachineNodeId(parsed.nodeId)) return null;
    const nodeId = parsed.nodeId.trim();
    if (nodeId === LEGACY_LOCAL_NODE_ID) return null;
    return {
      nodeId,
      createdAt:
        typeof parsed.createdAt === "number" && Number.isFinite(parsed.createdAt)
          ? parsed.createdAt
          : 0,
    };
  } catch {
    return null;
  }
}

export function writeMachineIdentitySync(dataDir: string, identity: MachineIdentity): string {
  const dir = path.resolve(dataDir);
  mkdirSync(dir, { recursive: true });
  const target = machineIdentityFilePath(dir);
  const tmp = `${target}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  const payload = `${JSON.stringify({ nodeId: identity.nodeId, createdAt: identity.createdAt }, null, 2)}\n`;
  try {
    writeFileSync(tmp, payload, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, target);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Ignore temp cleanup failure
    }
    throw err;
  }
  return target;
}

function readNodeIdFromPeerNodeConfigSync(peerDir: string): string | null {
  try {
    const raw = readFileSync(nodeConfigFilePath(peerDir), "utf8");
    const parsed = JSON.parse(raw) as { nodeId?: unknown };
    if (!isValidMachineNodeId(parsed.nodeId)) return null;
    const nodeId = parsed.nodeId.trim();
    return nodeId === LEGACY_LOCAL_NODE_ID ? null : nodeId;
  } catch {
    return null;
  }
}

/**
 * Resolves a stable, persistent `nodeId` for this machine and ensures it is saved in
 * `<dataDir>/machine-identity.json`.
 *
 * Precedence:
 * 1. Existing `<dataDir>/machine-identity.json`
 * 2. Valid non-legacy `preferredNodeId` (mirrored to `<dataDir>/machine-identity.json`)
 * 3. Sibling default data directory identity (`machine-identity.json` or `node.json`)
 * 4. Newly generated globally unique machine `nodeId`
 */
export function resolveOrCreateMachineIdentitySync(
  options: ResolveMachineIdentityOptions,
): MachineIdentity {
  const existing = readMachineIdentitySync(options.dataDir);
  if (existing) {
    return existing;
  }

  const now = Date.now();
  if (
    isValidMachineNodeId(options.preferredNodeId) &&
    options.preferredNodeId.trim() !== LEGACY_LOCAL_NODE_ID
  ) {
    const adopted: MachineIdentity = {
      nodeId: options.preferredNodeId.trim(),
      createdAt: now,
    };
    writeMachineIdentitySync(options.dataDir, adopted);
    return adopted;
  }

  const peerDirs =
    options.peerDataDirs ?? defaultPeerMachineIdentityDirs(options.dataDir, options.homeDir);
  for (const peerDir of peerDirs) {
    const peerIdentity = readMachineIdentitySync(peerDir);
    if (peerIdentity) {
      writeMachineIdentitySync(options.dataDir, peerIdentity);
      return peerIdentity;
    }
    const peerConfigNodeId = readNodeIdFromPeerNodeConfigSync(peerDir);
    if (peerConfigNodeId) {
      const adopted: MachineIdentity = { nodeId: peerConfigNodeId, createdAt: now };
      writeMachineIdentitySync(options.dataDir, adopted);
      return adopted;
    }
  }

  const created: MachineIdentity = {
    nodeId: generateMachineNodeId(options.hostname),
    createdAt: now,
  };
  writeMachineIdentitySync(options.dataDir, created);
  return created;
}
