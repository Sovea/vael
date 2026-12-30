import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startLocalControlServer } from "@vael/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  evaluateLocalUpdateDrainPlan,
  evaluateOrphanedDaemonRestartGuard,
} from "../src/commands/update.js";
import {
  discoverInstalledServiceDataDir,
  drainLocalServiceUntilIdle,
  launchdPlistFilePath,
  type ManagedServiceSpec,
  parseLaunchdPlistUserMetadata,
  parseSystemdUnitUserMetadata,
  probeLocalService,
  renderLaunchdPlist,
  renderSystemdUserUnit,
  restartManagedProcess,
  systemdUnitFilePath,
} from "../src/runtime-manager.js";

describe("Unified local update lifecycle (probe, drain plan, and wait-idle rollback)", () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-update-lifecycle-"));
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  function makeSpec(kind: "daemon" | "node", dataDir: string): ManagedServiceSpec {
    return {
      kind,
      description: `Test ${kind}`,
      systemdUnit: `vael-test-${kind}.service`,
      launchdLabel: `dev.vael.test.${kind}`,
      windowsTaskName: `VaelTest-${kind}`,
      defaultDataDir: dataDir,
      dataDir,
      entryScript: path.join(dataDir, `${kind}.js`),
      logPath: path.join(dataDir, `${kind}.log`),
      readPid: async () => null,
      clearPid: async () => {},
    };
  }

  it("detects a running local node via Control IPC even when OS service status reports stopped", async () => {
    const nodeDir = path.join(tmpRoot, "node-ipc");
    const ipc = await startLocalControlServer({
      kind: "node",
      dataDir: nodeDir,
      handlers: {
        status: () => ({
          kind: "node",
          pid: process.pid,
          nodeId: "node_local_ipc",
          appVersion: "0.1.0-beta.7",
          activeRuns: 2,
          draining: false,
          mode: "join",
        }),
        shutdown: () => {},
      },
    });

    try {
      const snap = await probeLocalService(makeSpec("node", nodeDir));
      expect(snap.running).toBe(true);
      expect(snap.pid).toBe(process.pid);
      expect(snap.appVersion).toBe("0.1.0-beta.7");
      expect(snap.activeRuns).toBe(2);
      expect(snap.draining).toBe(false);
      expect(snap.mode).toBe("join");
      expect(snap.nodeId).toBe("node_local_ipc");
    } finally {
      await ipc.close();
    }
  });

  it("detects an orphaned serve-mode node listener via /health when OS service and IPC are unavailable", async () => {
    const nodeDir = path.join(tmpRoot, "node-orphaned");
    const snap = await probeLocalService(makeSpec("node", nodeDir), {
      expectedNodeId: "node_serve_1",
      fetchNodeHealthFn: async () => ({
        ok: true,
        mode: "node_server",
        nodeId: "node_serve_1",
        pid: 8888,
        appVersion: "0.1.0-beta.6",
      }),
      fetchNodeActiveRunsFn: async () => 1,
    });

    expect(snap.running).toBe(true);
    expect(snap.orphanedListener).toBe(true);
    expect(snap.backend).toBe("orphaned");
    expect(snap.pid).toBe(8888);
    expect(snap.appVersion).toBe("0.1.0-beta.6");
    expect(snap.activeRuns).toBe(1);
  });

  it("evaluates active-run drain plan accurately for hub-only vs embedded daemon and standalone node", () => {
    // Decoupled hub-only daemon can restart without interrupting active runs on remote/separate node
    const decoupled = evaluateLocalUpdateDrainPlan(
      { running: true, mode: "hub-only", activeRuns: 3 },
      { running: false, activeRuns: 0 },
    );
    expect(decoupled.daemonNeedsDrain).toBe(false);
    expect(decoupled.nodeNeedsDrain).toBe(false);
    expect(decoupled.blockingDescriptions).toEqual([]);

    // Embedded daemon with active runs requires drain
    const embedded = evaluateLocalUpdateDrainPlan(
      { running: true, mode: "embedded", activeRuns: 2 },
      { running: false, activeRuns: 0 },
    );
    expect(embedded.daemonNeedsDrain).toBe(true);
    expect(embedded.blockingDescriptions).toHaveLength(1);

    // Standalone node with active runs requires drain
    const standaloneNode = evaluateLocalUpdateDrainPlan(
      { running: false, mode: null, activeRuns: 0 },
      { running: true, activeRuns: 1 },
    );
    expect(standaloneNode.daemonNeedsDrain).toBe(false);
    expect(standaloneNode.nodeNeedsDrain).toBe(true);
    expect(standaloneNode.blockingDescriptions).toHaveLength(1);
  });

  it("drains a local node via IPC until activeRuns reaches 0 without exiting", async () => {
    const nodeDir = path.join(tmpRoot, "node-drain-ok");
    let draining = false;
    let exitWhenIdleSeen: boolean | undefined;
    let remainingRuns = 2;

    const ipc = await startLocalControlServer({
      kind: "node",
      dataDir: nodeDir,
      handlers: {
        status: () => {
          const current = remainingRuns;
          if (remainingRuns > 0) remainingRuns -= 1;
          return {
            kind: "node",
            pid: process.pid,
            activeRuns: current,
            draining,
          };
        },
        drain: (opts) => {
          draining = true;
          exitWhenIdleSeen = opts?.exitWhenIdle;
          return { draining: true, activeRuns: remainingRuns, exiting: false };
        },
        undrain: () => {
          draining = false;
          return { draining: false, activeRuns: remainingRuns, exiting: false };
        },
        shutdown: () => {},
      },
    });

    const reported: number[] = [];
    try {
      await drainLocalServiceUntilIdle({
        kind: "node",
        label: "vael-node",
        dataDir: nodeDir,
        timeoutSec: 10,
        onProgress: (n) => reported.push(n),
        sleep: async () => {},
      });

      expect(draining).toBe(true);
      expect(exitWhenIdleSeen).toBe(false);
      expect(reported).toEqual([2, 1]);
    } finally {
      await ipc.close();
    }
  });

  it("automatically sends undrain over IPC if waiting for idle times out", async () => {
    const nodeDir = path.join(tmpRoot, "node-drain-timeout");
    let draining = false;
    let undrained = false;

    const ipc = await startLocalControlServer({
      kind: "node",
      dataDir: nodeDir,
      handlers: {
        status: () => ({
          kind: "node",
          pid: process.pid,
          activeRuns: 1,
          draining,
        }),
        drain: () => {
          draining = true;
          return { draining: true, activeRuns: 1, exiting: false };
        },
        undrain: () => {
          draining = false;
          undrained = true;
          return { draining: false, activeRuns: 1, exiting: false };
        },
        shutdown: () => {},
      },
    });

    try {
      let calls = 0;
      const realNow = Date.now;
      const base = realNow();
      Date.now = () => base + calls * 6_000;
      try {
        await expect(
          drainLocalServiceUntilIdle({
            kind: "node",
            label: "vael-node",
            dataDir: nodeDir,
            timeoutSec: 5,
            sleep: async () => {
              calls += 1;
            },
          }),
        ).rejects.toThrow(/Timed out.*cancelled drain/);
      } finally {
        Date.now = realNow;
      }

      expect(undrained).toBe(true);
      expect(draining).toBe(false);
    } finally {
      await ipc.close();
    }
  });

  it("extracts and preserves user-authored env vars and custom --data-dir across systemd and launchd restarts", async () => {
    const homeDir = path.join(tmpRoot, "home");
    const defaultDataDir = path.join(homeDir, ".vael");
    const customDataDir = path.join(tmpRoot, "custom-hub-data");
    await mkdir(customDataDir, { recursive: true });

    // 1. systemd unit round-trip with user-added Environment= lines and custom --data-dir
    const escapedCustomDataDir = customDataDir.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const rawSystemdUnit = [
      "[Unit]",
      "Description=Vael Daemon",
      "",
      "[Service]",
      "Type=simple",
      `ExecStart="/usr/bin/node" "/opt/vael-v1/dist/bin.js" "--data-dir" "${escapedCustomDataDir}"`,
      'Environment="PATH=/usr/local/bin:/usr/bin"',
      'Environment="HTTP_PROXY=http://127.0.0.1:7890"',
      "Environment=VAEL_LOG_LEVEL=debug",
      `EnvironmentFile=-${path.join(customDataDir, "env")}`,
      "",
      "[Install]",
      "WantedBy=default.target",
    ].join("\n");

    const parsedSystemd = parseSystemdUnitUserMetadata(rawSystemdUnit);
    expect(parsedSystemd.dataDir).toBe(customDataDir);
    expect(parsedSystemd.env).toEqual({
      PATH: "/usr/local/bin:/usr/bin",
      HTTP_PROXY: "http://127.0.0.1:7890",
      VAEL_LOG_LEVEL: "debug",
    });

    const rerenderedSystemd = renderSystemdUserUnit({
      description: "Vael Daemon",
      nodeExecutable: "/usr/bin/node",
      entryScript: "/opt/vael-v2/dist/bin.js",
      dataDir: customDataDir,
      logPath: path.join(customDataDir, "vaeld.log"),
      env: { PATH: "/opt/node/bin:/usr/bin" },
      preservedEnv: parsedSystemd.env,
    });
    expect(rerenderedSystemd).toContain('Environment="PATH=/opt/node/bin:/usr/bin"');
    expect(rerenderedSystemd).toContain('Environment="HTTP_PROXY=http://127.0.0.1:7890"');
    expect(rerenderedSystemd).toContain('Environment="VAEL_LOG_LEVEL=debug"');

    // Discover custom --data-dir from installed systemd unit
    const unitPath = systemdUnitFilePath("vaeld.service", homeDir);
    await mkdir(path.dirname(unitPath), { recursive: true });
    await writeFile(unitPath, rawSystemdUnit, "utf8");
    const discoveredLinux = await discoverInstalledServiceDataDir({
      systemdUnit: "vaeld.service",
      launchdLabel: "io.vael.daemon",
      homeDir,
      platform: "linux",
    });
    expect(discoveredLinux).toBe(path.resolve(customDataDir));

    // 2. launchd plist round-trip + restartManagedProcess preserves user-added EnvironmentVariables
    const rawPlist = renderLaunchdPlist({
      label: "io.vael.daemon",
      nodeExecutable: "/usr/local/bin/node",
      entryScript: "/opt/vael-v1/dist/bin.js",
      dataDir: defaultDataDir,
      logPath: path.join(defaultDataDir, "vaeld.log"),
      autostart: true,
      env: { PATH: "/usr/local/bin:/usr/bin" },
      preservedEnv: {
        HTTP_PROXY: "http://127.0.0.1:7890",
        NO_PROXY: "localhost,127.0.0.1",
      },
    });
    const parsedPlist = parseLaunchdPlistUserMetadata(rawPlist);
    expect(parsedPlist.dataDir).toBe(path.resolve(defaultDataDir));
    expect(parsedPlist.env).toEqual({
      PATH: "/usr/local/bin:/usr/bin",
      HTTP_PROXY: "http://127.0.0.1:7890",
      NO_PROXY: "localhost,127.0.0.1",
    });

    const plistPath = launchdPlistFilePath("io.vael.daemon", homeDir);
    await mkdir(path.dirname(plistPath), { recursive: true });
    await writeFile(plistPath, rawPlist, "utf8");

    const discoveredDarwin = await discoverInstalledServiceDataDir({
      systemdUnit: "vaeld.service",
      launchdLabel: "io.vael.daemon",
      homeDir,
      platform: "darwin",
    });
    expect(discoveredDarwin).toBe(path.resolve(defaultDataDir));

    const spec: ManagedServiceSpec = {
      kind: "daemon",
      description: "Vael Daemon",
      systemdUnit: "vaeld.service",
      launchdLabel: "io.vael.daemon",
      defaultDataDir,
      dataDir: defaultDataDir,
      entryScript: "/opt/vael-v2/dist/bin.js",
      logPath: path.join(defaultDataDir, "vaeld.log"),
      readPid: async () => null,
      clearPid: async () => {},
      homeDir,
      platform: "darwin",
    };

    const restartRes = await restartManagedProcess(spec, {
      waitReady: async () => true,
      launchdDeps: {
        execLaunchctl: async (args) => {
          if (args[0] === "print") throw new Error("Could not find service");
          return { stdout: "", stderr: "" };
        },
        isAlive: () => false,
        sleep: async () => {},
      },
    });
    expect(restartRes.backend).toBe("launchd");
    const updatedPlist = await readFile(plistPath, "utf8");
    expect(updatedPlist).toContain("/opt/vael-v2/dist/bin.js");
    expect(updatedPlist).toContain("<key>HTTP_PROXY</key>");
    expect(updatedPlist).toContain("<string>http://127.0.0.1:7890</string>");
    expect(updatedPlist).toContain("<key>NO_PROXY</key>");
    expect(updatedPlist).toContain("<string>localhost,127.0.0.1</string>");
  });

  it("blocks orphaned daemon restart when effective dataDir has neither daemon.json nor SQLite DB", async () => {
    const emptyDir = path.join(tmpRoot, "empty-default-dir");
    await mkdir(emptyDir, { recursive: true });

    const blocked = evaluateOrphanedDaemonRestartGuard({
      daemonSnap: { running: true, orphanedListener: true, pid: 4321 },
      daemonDataDir: emptyDir,
      hasDaemonConfig: false,
      hasDaemonDb: false,
    });
    expect(blocked.blocked).toBe(true);
    expect(blocked.reason).toContain("Refusing to restart into an uninitialized data directory");

    // Once daemon.json or DB exists, restart is allowed
    const allowedWithConfig = evaluateOrphanedDaemonRestartGuard({
      daemonSnap: { running: true, orphanedListener: true, pid: 4321 },
      daemonDataDir: emptyDir,
      hasDaemonConfig: true,
      hasDaemonDb: false,
    });
    expect(allowedWithConfig.blocked).toBe(false);

    const allowedWithDb = evaluateOrphanedDaemonRestartGuard({
      daemonSnap: { running: true, orphanedListener: true, pid: 4321 },
      daemonDataDir: emptyDir,
      hasDaemonConfig: false,
      hasDaemonDb: true,
    });
    expect(allowedWithDb.blocked).toBe(false);

    // Non-orphaned running daemon is never blocked by this guard
    const allowedManaged = evaluateOrphanedDaemonRestartGuard({
      daemonSnap: { running: true, orphanedListener: false, pid: 4321 },
      daemonDataDir: emptyDir,
      hasDaemonConfig: false,
      hasDaemonDb: false,
    });
    expect(allowedManaged.blocked).toBe(false);
  });
});
