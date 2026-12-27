import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  nodeConfigFilePath,
  readNodeConfig,
  readNodePidFile,
  removeNodeConfig,
  removeNodePidFile,
  writeNodeConfig,
  writeNodePidFile,
} from "../src/node-runtime.js";
import { installGlobalPackageVersion } from "../src/package-update.js";

describe("node-runtime config and PID persistence", () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-node-runtime-"));
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("persists node.json with 0600 mode, round-trips config, and cleans up cleanly", async () => {
    const dataDir = path.join(tmpRoot, "node-data");
    const savedPath = await writeNodeConfig(dataDir, {
      hubWsUrl: "wss://hub.example.com/ws/node",
      nodeId: "node_build_box",
      name: "build-box",
      tags: ["linux", "gpu"],
      sshHost: "build-box.ts",
      authToken: "vael_tok_secret_1234567890",
      updatedAt: 12345,
    });
    expect(savedPath).toBe(nodeConfigFilePath(dataDir));

    const st = await stat(savedPath);
    if (process.platform !== "win32") {
      expect(st.mode & 0o777).toBe(0o600);
    }

    const loaded = await readNodeConfig(dataDir);
    expect(loaded).toEqual({
      hubWsUrl: "wss://hub.example.com/ws/node",
      nodeId: "node_build_box",
      name: "build-box",
      tags: ["linux", "gpu"],
      sshHost: "build-box.ts",
      authToken: "vael_tok_secret_1234567890",
      updatedAt: 12345,
    });

    await removeNodeConfig(dataDir);
    expect(await readNodeConfig(dataDir)).toBeNull();
  });

  it("writes, reads, and conditionally removes vael-node.pid", async () => {
    const dataDir = path.join(tmpRoot, "pid-data");
    await writeNodePidFile(dataDir, {
      pid: 42424,
      nodeId: "node_test",
      name: "test-host",
      hubWsUrl: "ws://127.0.0.1:7420/ws/node",
      dataDir,
      startedAt: 999,
    });

    const info = await readNodePidFile(dataDir);
    expect(info?.pid).toBe(42424);
    expect(info?.nodeId).toBe("node_test");

    // Wrong expectedPid does not clobber another process's pid file
    await removeNodePidFile(dataDir, 11111);
    expect((await readNodePidFile(dataDir))?.pid).toBe(42424);

    await removeNodePidFile(dataDir, 42424);
    expect(await readNodePidFile(dataDir)).toBeNull();
  });

  it("installGlobalPackageVersion preserves stderr (and falls back to stdout) when package manager fails", async () => {
    await expect(
      installGlobalPackageVersion({
        packageName: "@acme/vael",
        targetVersion: "0.2.0",
        registryUrl: "https://registry.npmjs.org",
        updateStrategy: "pnpm",
        execFileFn: async () => {
          throw Object.assign(new Error("Command failed: pnpm add -g @acme/vael@0.2.0"), {
            stderr: "ERR_PNPM_NO_GLOBAL_BIN_DIR Unable to find the global bin directory\n",
            stdout: "",
          });
        },
      }),
    ).rejects.toThrow(/ERR_PNPM_NO_GLOBAL_BIN_DIR Unable to find the global bin directory/);

    await expect(
      installGlobalPackageVersion({
        packageName: "@acme/vael",
        targetVersion: "0.2.0",
        registryUrl: "https://registry.npmjs.org",
        updateStrategy: "npm",
        execFileFn: async () => {
          throw Object.assign(new Error("Command failed: npm install -g @acme/vael@0.2.0"), {
            stderr: "   ",
            stdout: "EACCES: permission denied, mkdir '/usr/local/lib/node_modules/@acme'\n",
          });
        },
      }),
    ).rejects.toThrow(/EACCES: permission denied/);
  });
});
