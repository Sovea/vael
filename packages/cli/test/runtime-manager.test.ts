import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  detectRuntimeBackend,
  type ManagedServiceSpec,
  renderLaunchdPlist,
  renderSystemdUserUnit,
} from "../src/runtime-manager.js";

describe("CLI unified RuntimeManager (daemon & node)", () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-cli-runtime-"));
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("renders systemd --user unit referencing --data-dir and Restart=on-failure without tokens", () => {
    const dataDir = path.join(tmpRoot, "vael data");
    const logPath = path.join(dataDir, "vaeld.log");
    const unit = renderSystemdUserUnit({
      description: "Vael Control Plane Daemon",
      nodeExecutable: "/usr/bin/node",
      entryScript: "/opt/vael/daemon/dist/bin.js",
      dataDir,
      logPath,
    });

    expect(unit).toContain("Description=Vael Control Plane Daemon");
    expect(unit).toContain("--data-dir");
    expect(unit).toContain(`"${path.resolve(dataDir)}"`);
    expect(unit).toContain("Restart=on-failure");
    expect(unit).toContain(`StandardOutput=append:${path.resolve(logPath)}`);
    expect(unit).not.toContain("--token");
  });

  it("renders launchd plist with SuccessfulExit=false so clean stops/drains stay stopped", () => {
    const dataDir = path.join(tmpRoot, "node-data");
    const autostartPlist = renderLaunchdPlist({
      label: "io.vael.node",
      nodeExecutable: "/usr/local/bin/node",
      entryScript: "/opt/vael/node/dist/bin.js",
      dataDir,
      logPath: path.join(dataDir, "vael-node.log"),
      autostart: true,
    });
    expect(autostartPlist).toContain("<string>io.vael.node</string>");
    expect(autostartPlist).toContain("<key>RunAtLoad</key>\n  <true/>");
    expect(autostartPlist).toContain("<key>SuccessfulExit</key>\n    <false/>");
    expect(autostartPlist).not.toContain("--token");

    const manualPlist = renderLaunchdPlist({
      label: "io.vael.daemon",
      nodeExecutable: "/usr/local/bin/node",
      entryScript: "/opt/vael/daemon/dist/bin.js",
      dataDir,
      logPath: path.join(dataDir, "vaeld.log"),
      autostart: false,
    });
    expect(manualPlist).toContain("<key>RunAtLoad</key>\n  <false/>");
  });

  it("selects OS backend for default dataDir and falls back to detached for custom dataDir or headless Linux without systemd", async () => {
    const defaultDir = path.join(tmpRoot, "default-vael");
    const customDir = path.join(tmpRoot, "custom-vael");

    const makeSpec = (overrides: Partial<ManagedServiceSpec>): ManagedServiceSpec => ({
      kind: "daemon",
      description: "Vael Control Plane Daemon",
      systemdUnit: "vaeld.service",
      launchdLabel: "io.vael.daemon",
      defaultDataDir: defaultDir,
      dataDir: defaultDir,
      entryScript: "/opt/vael/daemon/dist/bin.js",
      logPath: path.join(defaultDir, "vaeld.log"),
      readPid: async () => null,
      clearPid: async () => {},
      ...overrides,
    });

    // Linux with systemd --user on default dataDir -> systemd-user
    expect(
      await detectRuntimeBackend(makeSpec({ platform: "linux" }), {
        probeSystemd: async () => true,
      }),
    ).toBe("systemd-user");

    // Linux without systemd (e.g. Docker / WSL) -> detached
    expect(
      await detectRuntimeBackend(makeSpec({ platform: "linux" }), {
        probeSystemd: async () => false,
      }),
    ).toBe("detached");

    // macOS on default dataDir -> launchd
    expect(await detectRuntimeBackend(makeSpec({ platform: "darwin" }))).toBe("launchd");

    // Custom --data-dir always uses detached so isolated dev/test instances never touch global user units
    expect(
      await detectRuntimeBackend(makeSpec({ platform: "linux", dataDir: customDir }), {
        probeSystemd: async () => true,
      }),
    ).toBe("detached");
    expect(await detectRuntimeBackend(makeSpec({ platform: "darwin", dataDir: customDir }))).toBe(
      "detached",
    );
  });

  it("resolves exported @vael/daemon/bin and @vael/node/bin entrypoints cleanly", () => {
    const req = createRequire(import.meta.url);
    const daemonBin = req.resolve("@vael/daemon/bin");
    const nodeBin = req.resolve("@vael/node/bin");
    expect(daemonBin).toMatch(/dist[\\/]bin\.js$/);
    expect(nodeBin).toMatch(/dist[\\/]bin\.js$/);
    expect(existsSync(daemonBin)).toBe(true);
    expect(existsSync(nodeBin)).toBe(true);
  });
});
