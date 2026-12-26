import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BRAND } from "@vael/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  defaultPeerMachineIdentityDirs,
  generateMachineNodeId,
  LEGACY_LOCAL_NODE_ID,
  machineIdentityFilePath,
  readMachineIdentitySync,
  resolveOrCreateMachineIdentitySync,
  writeMachineIdentitySync,
} from "../src/machine-identity.js";
import { writeNodeConfig } from "../src/node-runtime.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("machine-identity", () => {
  it("generates human-readable unique node IDs and avoids legacy node_local", () => {
    const id1 = generateMachineNodeId("MacBook-Pro.local");
    const id2 = generateMachineNodeId("MacBook-Pro.local");

    expect(id1).toMatch(/^node_macbook-pro_[0-9a-f]{8}$/);
    expect(id2).toMatch(/^node_macbook-pro_[0-9a-f]{8}$/);
    expect(id1).not.toBe(id2);
    expect(id1).not.toBe(LEGACY_LOCAL_NODE_ID);

    const generic = generateMachineNodeId("localhost");
    expect(generic).toMatch(/^node_[0-9a-z]{12}$/);
  });

  it("persists and reuses the same identity across repeated resolutions", async () => {
    const dataDir = await makeTempDir("vael-machine-id-");

    const first = resolveOrCreateMachineIdentitySync({ dataDir, hostname: "studio-mac" });
    const second = resolveOrCreateMachineIdentitySync({ dataDir, hostname: "renamed-host" });

    expect(second.nodeId).toBe(first.nodeId);
    expect(second.createdAt).toBe(first.createdAt);
    expect(readMachineIdentitySync(dataDir)).toEqual(first);
  });

  it("adopts a valid non-legacy preferredNodeId and ignores legacy node_local", async () => {
    const dir1 = await makeTempDir("vael-machine-adopt-");
    const adopted = resolveOrCreateMachineIdentitySync({
      dataDir: dir1,
      preferredNodeId: "node_custom_abc123",
    });
    expect(adopted.nodeId).toBe("node_custom_abc123");
    expect(readMachineIdentitySync(dir1)?.nodeId).toBe("node_custom_abc123");

    const dir2 = await makeTempDir("vael-machine-legacy-");
    const fresh = resolveOrCreateMachineIdentitySync({
      dataDir: dir2,
      preferredNodeId: LEGACY_LOCAL_NODE_ID,
      hostname: "gpu-box",
    });
    expect(fresh.nodeId).toMatch(/^node_gpu-box_[0-9a-f]{8}$/);
    expect(fresh.nodeId).not.toBe(LEGACY_LOCAL_NODE_ID);
  });

  it("shares machine identity across default ~/.vael and ~/.vael-node peer dirs", async () => {
    const fakeHome = await makeTempDir("vael-machine-home-");
    const daemonDir = path.join(fakeHome, BRAND.dataDirName);
    const nodeDir = path.join(fakeHome, BRAND.nodeDataDirName);
    await mkdir(daemonDir, { recursive: true });
    await mkdir(nodeDir, { recursive: true });

    expect(defaultPeerMachineIdentityDirs(daemonDir, fakeHome)).toEqual([nodeDir]);
    expect(defaultPeerMachineIdentityDirs(nodeDir, fakeHome)).toEqual([daemonDir]);
    expect(defaultPeerMachineIdentityDirs(path.join(fakeHome, "isolated"), fakeHome)).toEqual([]);

    const fromDaemon = resolveOrCreateMachineIdentitySync({
      dataDir: daemonDir,
      homeDir: fakeHome,
      hostname: "dev-laptop",
    });
    const fromNode = resolveOrCreateMachineIdentitySync({
      dataDir: nodeDir,
      homeDir: fakeHome,
      hostname: "dev-laptop",
    });

    expect(fromNode.nodeId).toBe(fromDaemon.nodeId);
    expect(readMachineIdentitySync(nodeDir)?.nodeId).toBe(fromDaemon.nodeId);
  });

  it("adopts existing peer node.json identity when peer has no machine-identity.json yet", async () => {
    const fakeHome = await makeTempDir("vael-machine-peer-cfg-");
    const daemonDir = path.join(fakeHome, BRAND.dataDirName);
    const nodeDir = path.join(fakeHome, BRAND.nodeDataDirName);

    await writeNodeConfig(nodeDir, {
      mode: "join",
      hubWsUrl: "ws://127.0.0.1:7420/ws/node",
      nodeId: "node_existing_worker",
      name: "worker-1",
      tags: ["linux"],
      sshHost: null,
      updatedAt: Date.now(),
    });

    const resolved = resolveOrCreateMachineIdentitySync({
      dataDir: daemonDir,
      homeDir: fakeHome,
      hostname: "worker-1",
    });

    expect(resolved.nodeId).toBe("node_existing_worker");
    expect(readMachineIdentitySync(daemonDir)?.nodeId).toBe("node_existing_worker");
  });

  it("recovers cleanly if machine-identity.json contains corrupted JSON or legacy node_local", async () => {
    const dataDir = await makeTempDir("vael-machine-corrupt-");
    await writeFile(machineIdentityFilePath(dataDir), "{bad json", "utf8");
    expect(readMachineIdentitySync(dataDir)).toBeNull();

    writeMachineIdentitySync(dataDir, { nodeId: LEGACY_LOCAL_NODE_ID, createdAt: 1 });
    expect(readMachineIdentitySync(dataDir)).toBeNull();

    const regenerated = resolveOrCreateMachineIdentitySync({ dataDir, hostname: "mac-mini" });
    expect(regenerated.nodeId).toMatch(/^node_mac-mini_[0-9a-f]{8}$/);
  });
});
