import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startLocalControlServer } from "@vael/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { evaluateLocalUpdateDrainPlan } from "../src/commands/update.js";
import {
  drainLocalServiceUntilIdle,
  type ManagedServiceSpec,
  probeLocalService,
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
});
