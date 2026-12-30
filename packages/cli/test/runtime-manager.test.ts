import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { startLocalControlServer } from "@vael/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bootoutLaunchdService,
  bootstrapLaunchdService,
  cleanupManagedService,
  decodeWindowsTaskXml,
  detectRuntimeBackend,
  getManagedStatus,
  type InstalledCliExecFn,
  launchdPlistFilePath,
  listWindowsProcesses,
  type ManagedServiceSpec,
  matchWindowsManagedProcess,
  parseWindowsProcessListJson,
  parseWindowsProcessListJsonStrict,
  parseWindowsTasklistCsv,
  parseWindowsTaskStateOutput,
  renderLaunchdPlist,
  renderSystemdUserUnit,
  renderWindowsTaskLauncherScript,
  renderWindowsTaskXml,
  resolveManagedServiceEnv,
  restartManagedProcess,
  restartServiceViaInstalledCli,
  runPostUpgradeRestarts,
  startManagedProcess,
  stopManagedProcess,
  windowsTaskLauncherFilePath,
  windowsTaskXmlFilePath,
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

    const escapedDataDir = path.resolve(dataDir).replace(/\\/g, "\\\\");
    expect(unit).toContain("Description=Vael Control Plane Daemon");
    expect(unit).toContain("--data-dir");
    expect(unit).toContain(`"${escapedDataDir}"`);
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
    expect(manualPlist).not.toContain("<key>EnvironmentVariables</key>");
  });

  it("persists strictly allowlisted PATH and toolchain vars in launchd plist and systemd unit while excluding secrets", async () => {
    const dataDir = path.join(tmpRoot, "env-service");
    const serviceEnv = await resolveManagedServiceEnv({
      nodeExecutable: "/Users/alice/.nvm/versions/node/v24.0.0/bin/node",
      platform: "darwin",
      baseEnv: {
        PATH: "/Users/alice/.nvm/versions/node/v24.0.0/bin:/opt/homebrew/bin:/usr/bin:/bin",
        PNPM_HOME: "/Users/alice/Library/pnpm",
        VOLTA_HOME: "/Users/alice/.volta",
        VAEL_AUTH_TOKEN: "vael_secret_token",
        OPENAI_API_KEY: "sk-secret-key",
        ANTHROPIC_API_KEY: "sk-ant-secret",
      },
    });
    expect(Object.keys(serviceEnv)).toEqual(["PATH", "PNPM_HOME", "VOLTA_HOME"]);
    expect(serviceEnv.PNPM_HOME).toBe("/Users/alice/Library/pnpm");
    expect(serviceEnv.VOLTA_HOME).toBe("/Users/alice/.volta");
    expect(serviceEnv.PATH).toBe(
      "/Users/alice/.nvm/versions/node/v24.0.0/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    );

    const poisonedEnv: Record<string, string> = {
      ...serviceEnv,
      VAEL_AUTH_TOKEN: "vael_must_never_appear",
      OPENAI_API_KEY: "sk_must_never_appear",
      CUSTOM_SECRET: "top_secret",
    };

    const plist = renderLaunchdPlist({
      label: "io.vael.daemon",
      nodeExecutable: "/Users/alice/.nvm/versions/node/v24.0.0/bin/node",
      entryScript: "/Users/alice/Library/pnpm/global/5/node_modules/vael/dist/bin.js",
      dataDir,
      logPath: path.join(dataDir, "vaeld.log"),
      autostart: true,
      env: poisonedEnv,
    });
    expect(plist).toContain("<key>EnvironmentVariables</key>");
    expect(plist).toContain("<key>PATH</key>");
    expect(plist).toContain(`<string>${serviceEnv.PATH}</string>`);
    expect(plist).toContain("<key>PNPM_HOME</key>");
    expect(plist).toContain("<string>/Users/alice/Library/pnpm</string>");
    expect(plist).not.toContain("VAEL_AUTH_TOKEN");
    expect(plist).not.toContain("vael_must_never_appear");
    expect(plist).not.toContain("OPENAI_API_KEY");
    expect(plist).not.toContain("sk_must_never_appear");
    expect(plist).not.toContain("CUSTOM_SECRET");

    const unit = renderSystemdUserUnit({
      description: "Vael Control Plane Daemon",
      nodeExecutable: "/home/alice/.nvm/versions/node/v24.0.0/bin/node",
      entryScript: "/home/alice/.local/share/pnpm/global/5/node_modules/vael/dist/bin.js",
      dataDir,
      logPath: path.join(dataDir, "vaeld.log"),
      env: {
        PATH: "/home/alice/.nvm/versions/node/v24.0.0/bin:/home/alice/.local/share/pnpm:/usr/bin",
        PNPM_HOME: "/home/alice/.local/share/pnpm",
        VAEL_AUTH_TOKEN: "vael_must_never_appear",
        OPENAI_API_KEY: "sk_must_never_appear",
      },
    });
    const pathEnvLine =
      'Environment="PATH=/home/alice/.nvm/versions/node/v24.0.0/bin:/home/alice/.local/share/pnpm:/usr/bin"';
    const pnpmEnvLine = 'Environment="PNPM_HOME=/home/alice/.local/share/pnpm"';
    expect(unit).toContain(pathEnvLine);
    expect(unit).toContain(pnpmEnvLine);
    // Environment= lines must precede EnvironmentFile= so user overrides in <dataDir>/env win
    expect(unit.indexOf(pathEnvLine)).toBeLessThan(unit.indexOf("EnvironmentFile="));
    expect(unit.indexOf(pnpmEnvLine)).toBeLessThan(unit.indexOf("EnvironmentFile="));
    expect(unit).not.toContain("VAEL_AUTH_TOKEN");
    expect(unit).not.toContain("vael_must_never_appear");
    expect(unit).not.toContain("OPENAI_API_KEY");
    expect(unit).not.toContain("sk_must_never_appear");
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

    // Windows on default dataDir -> windows-task
    expect(await detectRuntimeBackend(makeSpec({ platform: "win32" }))).toBe("windows-task");

    // Custom --data-dir always uses detached so isolated dev/test instances never touch global user units
    expect(
      await detectRuntimeBackend(makeSpec({ platform: "linux", dataDir: customDir }), {
        probeSystemd: async () => true,
      }),
    ).toBe("detached");
    expect(await detectRuntimeBackend(makeSpec({ platform: "darwin", dataDir: customDir }))).toBe(
      "detached",
    );
    expect(await detectRuntimeBackend(makeSpec({ platform: "win32", dataDir: customDir }))).toBe(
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

  it("bootoutLaunchdService waits for old PID exit and polls launchctl print until unloaded", async () => {
    const calls: string[][] = [];
    let aliveChecks = 0;
    let printChecks = 0;
    let fakeNow = 1_000;

    const result = await bootoutLaunchdService("gui/501", "io.vael.daemon", {
      readPid: async () => 99999,
      deps: {
        execLaunchctl: async (args) => {
          calls.push(args);
          if (args[0] === "bootout") {
            return { stdout: "", stderr: "" };
          }
          if (args[0] === "print") {
            printChecks += 1;
            if (printChecks < 3) {
              return { stdout: "state = running\npid = 99999\n", stderr: "" };
            }
            throw Object.assign(new Error("Could not find service"), {
              stderr: 'Could not find service "io.vael.daemon" in domain for user gui: 501',
            });
          }
          return { stdout: "", stderr: "" };
        },
        isAlive: () => {
          aliveChecks += 1;
          return aliveChecks <= 2;
        },
        sleep: async (ms) => {
          fakeNow += ms;
        },
        now: () => fakeNow,
      },
    });

    expect(result).toEqual({ bootedOut: true });
    expect(aliveChecks).toBeGreaterThanOrEqual(3);
    expect(printChecks).toBe(3);
    expect(calls[0]).toEqual(["bootout", "gui/501/io.vael.daemon"]);
    expect(calls.slice(1)).toEqual([
      ["print", "gui/501/io.vael.daemon"],
      ["print", "gui/501/io.vael.daemon"],
      ["print", "gui/501/io.vael.daemon"],
    ]);
  });

  it("bootstrapLaunchdService retries transient EIO Bootstrap failed: 5 errors and fails fast on non-EIO errors", async () => {
    let attempts = 0;
    const sleeps: number[] = [];

    await bootstrapLaunchdService("gui/501", "/tmp/io.vael.daemon.plist", {
      deps: {
        execLaunchctl: async () => {
          attempts += 1;
          if (attempts < 3) {
            throw Object.assign(new Error("Command failed: launchctl bootstrap"), {
              stderr: "Bootstrap failed: 5: Input/output error\n",
            });
          }
          return { stdout: "", stderr: "" };
        },
        sleep: async (ms) => {
          sleeps.push(ms);
        },
        bootstrapAttempts: 5,
        bootstrapRetryDelayMs: 250,
      },
    });

    expect(attempts).toBe(3);
    expect(sleeps).toEqual([250, 250]);

    // Non-EIO error should not be retried and should include stderr
    let nonEioAttempts = 0;
    await expect(
      bootstrapLaunchdService("gui/501", "/tmp/bad.plist", {
        deps: {
          execLaunchctl: async () => {
            nonEioAttempts += 1;
            throw Object.assign(new Error("Command failed"), {
              stderr: "Malformed plist XML",
            });
          },
          sleep: async () => {},
          bootstrapAttempts: 5,
        },
      }),
    ).rejects.toThrow(/Malformed plist XML/);
    expect(nonEioAttempts).toBe(1);
  });

  it("startManagedProcess and restartManagedProcess unload launchd before writing plist, retry EIO bootstrap, and kickstart when autostart is false", async () => {
    const homeDir = path.join(tmpRoot, "home");
    const dataDir = path.join(homeDir, ".vael");
    const plistPath = launchdPlistFilePath("io.vael.daemon", homeDir);
    const events: string[] = [];
    let bootstrapTry = 0;

    const makeSpec = (entryScript: string): ManagedServiceSpec => ({
      kind: "daemon",
      description: "Vael Daemon",
      systemdUnit: "vaeld.service",
      launchdLabel: "io.vael.daemon",
      defaultDataDir: dataDir,
      dataDir,
      entryScript,
      logPath: path.join(dataDir, "vaeld.log"),
      readPid: async () => null,
      clearPid: async () => {
        events.push("clearPid");
      },
      homeDir,
      platform: "darwin",
    });

    const launchdDeps = {
      execLaunchctl: async (args: string[]) => {
        events.push(`launchctl:${args[0]}`);
        if (args[0] === "print") {
          throw new Error("Could not find service");
        }
        if (args[0] === "bootstrap") {
          bootstrapTry += 1;
          if (bootstrapTry === 1) {
            throw Object.assign(new Error("Command failed"), {
              stderr: "Bootstrap failed: 5: Input/output error",
            });
          }
        }
        return { stdout: "", stderr: "" };
      },
      isAlive: () => false,
      sleep: async () => {},
    };

    const startRes = await startManagedProcess(makeSpec("/opt/vael-v1/dist/bin.js"), {
      autostart: false,
      waitReady: async () => true,
      launchdDeps,
    });
    expect(startRes.backend).toBe("launchd");
    expect(startRes.ready).toBe(true);
    // Bootout must happen before clearPid (stopDetachedPid), then bootstrap (with retry), then kickstart
    expect(events.indexOf("launchctl:bootout")).toBeLessThan(events.indexOf("clearPid"));
    expect(events.filter((e) => e === "launchctl:bootstrap")).toHaveLength(2);
    expect(events[events.length - 1]).toBe("launchctl:kickstart");

    // Restart with a refreshed entryScript rewrites plist, bootouts, bootstraps, and kickstarts because RunAtLoad is false
    events.length = 0;
    bootstrapTry = 0;
    await mkdir(path.dirname(plistPath), { recursive: true });
    await writeFile(
      plistPath,
      renderLaunchdPlist({
        label: "io.vael.daemon",
        nodeExecutable: process.execPath,
        entryScript: "/opt/vael-v1/dist/bin.js",
        dataDir,
        logPath: path.join(dataDir, "vaeld.log"),
        autostart: false,
      }),
      "utf8",
    );

    const restartRes = await restartManagedProcess(makeSpec("/opt/vael-v2/dist/bin.js"), {
      waitReady: async () => true,
      launchdDeps,
    });
    expect(restartRes.backend).toBe("launchd");
    expect(restartRes.ready).toBe(true);
    expect(await readFile(plistPath, "utf8")).toContain("/opt/vael-v2/dist/bin.js");
    expect(events.filter((e) => e === "launchctl:bootstrap")).toHaveLength(2);
    expect(events[events.length - 1]).toBe("launchctl:kickstart");
  });

  it("runPostUpgradeRestarts delegates restarts via --json to newly installed CLI binary, verifies confirmation, and rejects silent exit-0 no-ops", async () => {
    const calls: Array<{ file: string; args: string[]; shell?: boolean }> = [];
    const execMock: InstalledCliExecFn = vi.fn(async (file, args, opts) => {
      calls.push({ file, args, shell: opts.shell });
      const kind = args.includes("daemon") ? "daemon" : "node";
      return {
        stdout: `${JSON.stringify({
          restarted: true,
          pid: kind === "daemon" ? 1001 : 2002,
          appVersion: "0.2.0",
          ready: true,
          backend: "launchd",
        })}\n`,
        stderr: "",
      };
    });

    const daemonDir = path.join(tmpRoot, "daemon-data");
    const nodeDir = path.join(tmpRoot, "node-data");
    let healthChecks = 0;

    const outcome = await runPostUpgradeRestarts({
      cliBinName: "vael",
      daemonLabel: "vaeld",
      nodeLabel: "vael-node",
      daemonRunning: true,
      daemonDataDir: daemonDir,
      nodeRunning: true,
      nodeDataDir: nodeDir,
      nodeWaitIdle: true,
      waitTimeoutSec: 300,
      waitDaemonReady: async () => {
        healthChecks += 1;
        return healthChecks >= 2;
      },
      platform: "darwin",
      execFileFn: execMock,
      sleep: async () => {},
    });

    expect(outcome.restarted).toEqual(["vaeld", "vael-node"]);
    expect(outcome.details).toEqual([
      {
        kind: "daemon",
        label: "vaeld",
        pid: 1001,
        appVersion: "0.2.0",
        ready: true,
        backend: "launchd",
      },
      {
        kind: "node",
        label: "vael-node",
        pid: 2002,
        appVersion: "0.2.0",
        ready: true,
        backend: "launchd",
      },
    ]);
    expect(healthChecks).toBe(2);
    expect(calls).toEqual([
      {
        file: "vael",
        args: ["--json", "daemon", "restart", "--data-dir", path.resolve(daemonDir)],
        shell: undefined,
      },
      {
        file: "vael",
        args: [
          "--json",
          "node",
          "restart",
          "--data-dir",
          path.resolve(nodeDir),
          "--wait-idle",
          "--timeout",
          "300",
        ],
        shell: undefined,
      },
    ]);

    // Rejects silent exit-0 no-op (empty stdout, e.g. broken CLI entrypoint guard)
    await expect(
      restartServiceViaInstalledCli({
        cliBinName: "vael",
        kind: "node",
        dataDir: nodeDir,
        platform: "win32",
        execFileFn: async () => ({ stdout: "", stderr: "" }),
      }),
    ).rejects.toThrow(/produced no output/);

    // Windows uses .cmd + shell: true and surfaces stderr clearly on failure
    await expect(
      restartServiceViaInstalledCli({
        cliBinName: "vael",
        kind: "daemon",
        dataDir: daemonDir,
        platform: "win32",
        execFileFn: async (file, args, opts) => {
          expect(file).toBe("vael.cmd");
          expect(args).toEqual([
            "--json",
            "daemon",
            "restart",
            "--data-dir",
            path.resolve(daemonDir),
          ]);
          expect(opts.shell).toBe(true);
          throw Object.assign(new Error("Command failed"), {
            stderr: "Bootstrap failed: permission denied\n",
          });
        },
      }),
    ).rejects.toThrow(/Bootstrap failed: permission denied/);
  });

  it("renders Windows Task Scheduler XML with wscript.exe hidden launcher, unlimited runtime, crash recovery, and autostart toggle", () => {
    const dataDir = path.join(tmpRoot, "win data");
    const launcherScript = path.join(dataDir, "daemon.launcher.js");

    const autostartXml = renderWindowsTaskXml({
      description: "Vael Control Plane Daemon",
      launcherScript,
      dataDir,
      autostart: true,
      userId: "DESKTOP-1\\alice",
      wscriptExecutable: "C:\\Windows\\System32\\wscript.exe",
    });
    expect(autostartXml).toContain('<?xml version="1.0" encoding="UTF-16"?>');
    expect(autostartXml).toContain("<UserId>DESKTOP-1\\alice</UserId>");
    expect(autostartXml).toContain("<LogonType>InteractiveToken</LogonType>");
    expect(autostartXml).toContain("<RunLevel>LeastPrivilege</RunLevel>");
    expect(autostartXml).toContain("<LogonTrigger>");
    expect(autostartXml).toContain("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>");
    expect(autostartXml).toContain("<RestartOnFailure>");
    expect(autostartXml).toContain("<Hidden>true</Hidden>");
    expect(autostartXml).toContain("<Command>C:\\Windows\\System32\\wscript.exe</Command>");
    expect(autostartXml).toContain("//B //NoLogo //E:JScript");
    expect(autostartXml).toContain("daemon.launcher.js");

    const manualXml = renderWindowsTaskXml({
      description: "Vael Control Plane Daemon",
      launcherScript,
      dataDir,
      autostart: false,
      wscriptExecutable: "C:\\Windows\\System32\\wscript.exe",
    });
    expect(manualXml).toContain("<Triggers />");
    expect(manualXml).not.toContain("<LogonTrigger>");

    const launcher = renderWindowsTaskLauncherScript({
      nodeExecutable: "C:\\Program Files\\nodejs\\node.exe",
      entryScript: "C:\\Users\\caf\u00e9\\AppData\\Local\\pnpm\\vael\\dist\\bin.js",
      dataDir,
      logPath: path.join(dataDir, "vaeld.log"),
    });
    // Launcher must be pure ASCII so WSH JScript never trips over Windows OEM code pages
    expect(/^[\t\n\r -~]+$/.test(launcher)).toBe(true);
    expect(launcher).toContain('WScript.CreateObject("WScript.Shell")');
    expect(launcher).toContain(", 0, true)");
    expect(launcher).toContain("WScript.Quit(exitCode);");
    expect(launcher).toContain("\\u00e9");
    expect(launcher).toContain("--data-dir");
    expect(launcher).toContain("--log-file");
  });

  it("runs full windows-task backend lifecycle (start, status, restart with refreshed script, stop via IPC, cleanup)", async () => {
    const dataDir = path.join(tmpRoot, "win-default");
    const schtasksCalls: string[][] = [];
    let taskRunning = false;
    let taskExists = false;
    let gracefulStopCount = 0;

    const makeSpec = (entryScript: string): ManagedServiceSpec => ({
      kind: "daemon",
      description: "Vael Control Plane Daemon",
      systemdUnit: "vaeld.service",
      launchdLabel: "io.vael.daemon",
      windowsTaskName: "Vael-vaeld",
      defaultDataDir: dataDir,
      dataDir,
      entryScript,
      logPath: path.join(dataDir, "vaeld.log"),
      readPid: async () => (taskRunning ? 55555 : null),
      clearPid: async () => {},
      platform: "win32",
    });

    const windowsTaskDeps = {
      execSchtasks: async (args: string[]) => {
        schtasksCalls.push(args);
        if (args[0] === "/Create") {
          taskExists = true;
          return { stdout: "SUCCESS", stderr: "" };
        }
        if (args[0] === "/Run") {
          taskRunning = true;
          return { stdout: "SUCCESS", stderr: "" };
        }
        if (args[0] === "/End") {
          taskRunning = false;
          return { stdout: "SUCCESS", stderr: "" };
        }
        if (args[0] === "/Delete") {
          taskExists = false;
          taskRunning = false;
          return { stdout: "SUCCESS", stderr: "" };
        }
        if (args[0] === "/Query") {
          if (!taskExists) throw new Error("ERROR: The system cannot find the file specified.");
          return {
            stdout: `TaskName: \\Vael-vaeld\nStatus: ${taskRunning ? "Running" : "Ready"}\n`,
            stderr: "",
          };
        }
        return { stdout: "", stderr: "" };
      },
      isAlive: () => taskRunning,
      sleep: async () => {},
      stopGracefully: async () => {
        if (!taskRunning) return false;
        gracefulStopCount += 1;
        taskRunning = false;
        return true;
      },
    };

    const startRes = await startManagedProcess(makeSpec("C:\\vael-v1\\bin.js"), {
      autostart: true,
      waitReady: async () => true,
      windowsTaskDeps,
    });
    const launcherPath = windowsTaskLauncherFilePath(makeSpec("C:\\vael-v1\\bin.js"));
    expect(startRes.backend).toBe("windows-task");
    expect(startRes.autostart).toBe(true);
    expect(startRes.ready).toBe(true);
    expect(startRes.serviceFilePath).toBe(windowsTaskXmlFilePath(makeSpec("C:\\vael-v1\\bin.js")));
    const rawXmlV1 = await readFile(startRes.serviceFilePath ?? "");
    // Verify UTF-16 LE BOM (required by Windows schtasks.exe /Create /XML)
    expect(rawXmlV1[0]).toBe(0xff);
    expect(rawXmlV1[1]).toBe(0xfe);
    expect(decodeWindowsTaskXml(rawXmlV1)).toContain("wscript.exe");
    expect(decodeWindowsTaskXml(rawXmlV1)).toContain("daemon.launcher.js");
    expect(await readFile(launcherPath, "utf8")).toContain("C:\\\\vael-v1\\\\bin.js");

    const status = await getManagedStatus(makeSpec("C:\\vael-v1\\bin.js"), { windowsTaskDeps });
    expect(status).toMatchObject({
      running: true,
      backend: "windows-task",
      serviceInstalled: true,
      autostart: true,
    });

    // Restart with a newer entryScript rewrites UTF-16 XML + JScript launcher and re-registers task
    const restartRes = await restartManagedProcess(makeSpec("C:\\vael-v2\\bin.js"), {
      waitReady: async () => true,
      windowsTaskDeps,
    });
    expect(restartRes.backend).toBe("windows-task");
    expect(gracefulStopCount).toBe(1);
    const rawXmlV2 = await readFile(restartRes.serviceFilePath ?? "");
    expect(rawXmlV2[0]).toBe(0xff);
    expect(rawXmlV2[1]).toBe(0xfe);
    expect(await readFile(launcherPath, "utf8")).toContain("C:\\\\vael-v2\\\\bin.js");

    const stopRes = await stopManagedProcess(makeSpec("C:\\vael-v2\\bin.js"), { windowsTaskDeps });
    expect(stopRes).toEqual({ stopped: true, drained: false, backend: "windows-task" });
    expect(gracefulStopCount).toBe(2);

    const cleanRes = await cleanupManagedService(makeSpec("C:\\vael-v2\\bin.js"), {
      windowsTaskDeps,
    });
    expect(cleanRes.removedServiceFile).toBe(
      windowsTaskXmlFilePath(makeSpec("C:\\vael-v2\\bin.js")),
    );
    expect(existsSync(cleanRes.removedServiceFile ?? "")).toBe(false);
    expect(existsSync(launcherPath)).toBe(false);
    expect(schtasksCalls.some((c) => c[0] === "/Delete" && c.includes("Vael-vaeld"))).toBe(true);
  });

  it("falls back to on-demand Windows scheduled task with a warning when LogonTrigger creation is denied", async () => {
    const dataDir = path.join(tmpRoot, "win-non-elevated");
    let createCalls = 0;
    let taskRunning = false;

    const spec: ManagedServiceSpec = {
      kind: "daemon",
      description: "Vael Control Plane Daemon",
      systemdUnit: "vaeld.service",
      launchdLabel: "io.vael.daemon",
      windowsTaskName: "Vael-vaeld",
      defaultDataDir: dataDir,
      dataDir,
      entryScript: "C:\\vael\\bin.js",
      logPath: path.join(dataDir, "vaeld.log"),
      readPid: async () => (taskRunning ? 60001 : null),
      clearPid: async () => {},
      platform: "win32",
    };

    const windowsTaskDeps = {
      execSchtasks: async (args: string[]) => {
        if (args[0] === "/Create") {
          createCalls += 1;
          const xmlPath = args[args.indexOf("/XML") + 1] ?? "";
          const xml = decodeWindowsTaskXml(await readFile(xmlPath));
          if (xml.includes("<LogonTrigger>")) {
            throw new Error("ERROR: Access is denied.");
          }
          return { stdout: "SUCCESS", stderr: "" };
        }
        if (args[0] === "/Run") {
          taskRunning = true;
          return { stdout: "SUCCESS", stderr: "" };
        }
        if (args[0] === "/Query") {
          throw new Error("not found");
        }
        return { stdout: "", stderr: "" };
      },
      isAlive: () => taskRunning,
      sleep: async () => {},
    };

    const startRes = await startManagedProcess(spec, {
      autostart: true,
      waitReady: async () => true,
      windowsTaskDeps,
    });

    expect(createCalls).toBe(2);
    expect(startRes.backend).toBe("windows-task");
    expect(startRes.autostart).toBe(false);
    expect(startRes.ready).toBe(true);
    expect(startRes.lingerWarning).toMatch(/Run as Administrator/i);
    const savedXml = decodeWindowsTaskXml(await readFile(startRes.serviceFilePath ?? ""));
    expect(savedXml).toContain("<Triggers />");
    expect(savedXml).not.toContain("<LogonTrigger>");
  });

  it("stopManagedProcess({ drain: true }) uses Local Control IPC cross-platform without requiring SIGUSR1", async () => {
    const dataDir = path.join(tmpRoot, "ipc-drain");
    let drainCalled = false;
    const ipc = await startLocalControlServer({
      kind: "node",
      dataDir,
      handlers: {
        status: () => ({ kind: "node", pid: process.pid, activeRuns: 1, draining: drainCalled }),
        drain: () => {
          drainCalled = true;
          return { draining: true, activeRuns: 1, exiting: false };
        },
        shutdown: () => {},
      },
    });

    try {
      const spec: ManagedServiceSpec = {
        kind: "node",
        description: "Vael Node",
        systemdUnit: "vael-node.service",
        launchdLabel: "io.vael.node",
        defaultDataDir: path.join(tmpRoot, "other-default"),
        dataDir,
        entryScript: "/opt/vael/node.js",
        logPath: path.join(dataDir, "vael-node.log"),
        readPid: async () => process.pid,
        clearPid: async () => {},
      };

      const res = await stopManagedProcess(spec, { drain: true });
      expect(res).toEqual({ stopped: true, drained: true, backend: "detached" });
      expect(drainCalled).toBe(true);
    } finally {
      await ipc.close();
    }
  });

  it("matches Windows managed processes strictly by exact --data-dir or launcher path without prefix collisions", () => {
    const dataDir = path.join(tmpRoot, ".vael");
    const nodeDataDir = path.join(tmpRoot, ".vael-node");
    const nodeSpec: ManagedServiceSpec = {
      kind: "node",
      description: "Vael Node",
      systemdUnit: "vael-node.service",
      launchdLabel: "io.vael.node",
      windowsTaskName: "Vael-vael-node",
      defaultDataDir: nodeDataDir,
      dataDir: nodeDataDir,
      entryScript:
        "C:\\pnpm\\global\\5\\.pnpm\\vael@0.1.0-beta.9\\node_modules\\vael\\dist\\node.js",
      logPath: path.join(nodeDataDir, "vael-node.log"),
      readPid: async () => null,
      clearPid: async () => {},
      platform: "win32",
    };

    // Matches old version node.exe serving the same --data-dir
    expect(
      matchWindowsManagedProcess(
        {
          pid: 4100,
          name: "node.exe",
          commandLine: `"C:\\Program Files\\nodejs\\node.exe" "C:\\pnpm\\global\\5\\.pnpm\\vael@0.1.0-beta.5\\node_modules\\vael\\dist\\node.js" --data-dir "${nodeDataDir}" --log-file "${path.join(nodeDataDir, "vael-node.log")}"`,
        },
        nodeSpec,
      ),
    ).toBe(true);

    // Matches wscript.exe executing the generated node.launcher.js
    expect(
      matchWindowsManagedProcess(
        {
          pid: 4101,
          name: "wscript.exe",
          commandLine: `C:\\Windows\\System32\\wscript.exe //B //NoLogo //E:JScript "${windowsTaskLauncherFilePath(nodeSpec)}"`,
        },
        nodeSpec,
      ),
    ).toBe(true);

    // Rejects daemon process whose --data-dir is a prefix (`.vael` vs `.vael-node`)
    expect(
      matchWindowsManagedProcess(
        {
          pid: 4102,
          name: "node.exe",
          commandLine: `node.exe "C:\\pnpm\\dist\\daemon.js" --data-dir "${dataDir}"`,
        },
        nodeSpec,
      ),
    ).toBe(false);

    // Rejects unrelated node.exe processes
    expect(
      matchWindowsManagedProcess(
        {
          pid: 4103,
          name: "node.exe",
          commandLine: `node.exe "C:\\projects\\app\\server.js" --port 3000`,
        },
        nodeSpec,
      ),
    ).toBe(false);

    // Parses single-object and array ConvertTo-Json outputs from PowerShell
    expect(
      parseWindowsProcessListJson(
        JSON.stringify({ ProcessId: 4100, Name: "node.exe", CommandLine: "node.exe --data-dir x" }),
      ),
    ).toEqual([{ pid: 4100, name: "node.exe", commandLine: "node.exe --data-dir x" }]);
  });

  it("reconciles and terminates orphaned Windows node processes when node.pid is missing or stale", async () => {
    const dataDir = path.join(tmpRoot, "win-orphan-node");
    await mkdir(dataDir, { recursive: true });

    const alivePids = new Set<number>([4200]); // Orphaned 0.1.0-beta.5 process
    let trackedPid: number | null = 99999; // Stale PID in node.pid
    let clearPidCalled = false;
    const terminated: number[] = [];
    const schtasksCalls: string[][] = [];

    const spec: ManagedServiceSpec = {
      kind: "node",
      description: "Vael Node",
      systemdUnit: "vael-node.service",
      launchdLabel: "io.vael.node",
      windowsTaskName: "Vael-vael-node",
      defaultDataDir: dataDir,
      dataDir,
      entryScript: "C:\\pnpm\\vael@0.1.0-beta.9\\dist\\node.js",
      logPath: path.join(dataDir, "vael-node.log"),
      readPid: async () => trackedPid,
      clearPid: async () => {
        clearPidCalled = true;
        trackedPid = null;
      },
      platform: "win32",
    };

    // Pre-create XML so windows-task backend is recognized as installed
    await writeFile(
      windowsTaskXmlFilePath(spec),
      renderWindowsTaskXml({
        description: spec.description,
        launcherScript: windowsTaskLauncherFilePath(spec),
        dataDir,
        autostart: true,
      }),
      "utf8",
    );

    let fakeNow = 0;
    const winDeps = {
      execSchtasks: async (args: string[]) => {
        schtasksCalls.push(args);
        if (args[0] === "/Query") {
          // Task Scheduler reports Ready because wscript.exe already exited, leaving orphan node.exe
          return { stdout: "Status: Ready\r\n", stderr: "" };
        }
        if (args[0] === "/Run") {
          // Replacement 0.1.0-beta.9 process starts cleanly once orphan 4200 is terminated
          expect(alivePids.has(4200)).toBe(false);
          alivePids.add(5300);
          trackedPid = 5300;
        }
        return { stdout: "SUCCESS", stderr: "" };
      },
      isAlive: (pid: number) => alivePids.has(pid),
      sleep: async (ms: number) => {
        fakeNow += ms;
      },
      now: () => fakeNow,
      stopGracefully: async () => false, // Simulates older beta.5 without reachable IPC
      probeControlStatus: async () => null,
      findOrphanPids: async () => Array.from(alivePids),
      terminatePid: async (pid: number) => {
        terminated.push(pid);
        alivePids.delete(pid);
      },
    };

    // Before restart: status() must report running=true with reconciled orphan PID 4200 (not stopped!)
    const beforeStatus = await getManagedStatus(spec, { windowsTaskDeps: winDeps });
    expect(beforeStatus.running).toBe(true);
    expect(beforeStatus.pid).toBe(4200);

    // During restart: orphan 4200 is terminated BEFORE /Run launches 5300
    const restartRes = await restartManagedProcess(spec, {
      windowsTaskDeps: winDeps,
      waitReady: async () => alivePids.has(5300) && !alivePids.has(4200),
    });
    expect(terminated).toEqual([4200]);
    expect(clearPidCalled).toBe(true);
    expect(restartRes.ready).toBe(true);
    expect(restartRes.pid).toBe(5300);
    expect(schtasksCalls.some((c) => c[0] === "/Run")).toBe(true);
  });

  it("throws explicitly on Windows restart when an existing process refuses to terminate", async () => {
    const dataDir = path.join(tmpRoot, "win-stubborn-node");
    await mkdir(dataDir, { recursive: true });
    let runInvoked = false;
    let fakeNow = 0;

    const spec: ManagedServiceSpec = {
      kind: "node",
      description: "Vael Node",
      systemdUnit: "vael-node.service",
      launchdLabel: "io.vael.node",
      windowsTaskName: "Vael-vael-node",
      defaultDataDir: dataDir,
      dataDir,
      entryScript: "C:\\pnpm\\vael@0.1.0-beta.9\\dist\\node.js",
      logPath: path.join(dataDir, "vael-node.log"),
      readPid: async () => null,
      clearPid: async () => {},
      platform: "win32",
    };

    await writeFile(
      windowsTaskXmlFilePath(spec),
      renderWindowsTaskXml({
        description: spec.description,
        launcherScript: windowsTaskLauncherFilePath(spec),
        dataDir,
        autostart: true,
      }),
      "utf8",
    );

    await expect(
      restartManagedProcess(spec, {
        windowsTaskDeps: {
          execSchtasks: async (args) => {
            if (args[0] === "/Run") runInvoked = true;
            return { stdout: "Status: Ready\r\n", stderr: "" };
          },
          isAlive: (pid) => pid === 4200, // Refuses to exit
          sleep: async (ms) => {
            fakeNow += ms;
          },
          now: () => fakeNow,
          stopGracefully: async () => false,
          probeControlStatus: async () => ({ pid: 4200, appVersion: "0.1.0-beta.5" }),
          findOrphanPids: async () => [4200],
          terminatePid: async () => {
            // Termination fails to kill PID 4200
          },
        },
      }),
    ).rejects.toThrow(/Failed to terminate existing node process \(pid=4200\)/);

    expect(runInvoked).toBe(false);
  });

  it("auto-cleans stale Windows PID file when kill(0) returns EPERM for an absent process and allows repeated restarts", async () => {
    const dataDir = path.join(tmpRoot, "win-eperm-absent");
    await mkdir(dataDir, { recursive: true });

    let trackedPid: number | null = 4200; // Dead process whose kill(0) throws EPERM on Windows
    let clearCount = 0;
    const terminated: number[] = [];
    const runningProcs = new Map<number, { name: string; commandLine: string | null }>();
    let nextSpawnPid = 6000;
    let fakeNow = 0;

    const spec: ManagedServiceSpec = {
      kind: "node",
      description: "Vael Node",
      systemdUnit: "vael-node.service",
      launchdLabel: "io.vael.node",
      windowsTaskName: "Vael-vael-node",
      defaultDataDir: dataDir,
      dataDir,
      entryScript: "C:\\pnpm\\vael@0.1.0-beta.9\\dist\\node.js",
      logPath: path.join(dataDir, "vael-node.log"),
      readPid: async () => trackedPid,
      clearPid: async () => {
        clearCount += 1;
        trackedPid = null;
      },
      platform: "win32",
    };

    await writeFile(
      windowsTaskXmlFilePath(spec),
      renderWindowsTaskXml({
        description: spec.description,
        launcherScript: windowsTaskLauncherFilePath(spec),
        dataDir,
        autostart: true,
      }),
      "utf8",
    );

    const winDeps = {
      execSchtasks: async (args: string[]) => {
        if (args[0] === "/Query") {
          return { stdout: "Status: Ready\r\n", stderr: "" };
        }
        if (args[0] === "/Run") {
          nextSpawnPid += 1;
          trackedPid = nextSpawnPid;
          runningProcs.set(nextSpawnPid, {
            name: "node.exe",
            commandLine: `node.exe "C:\\pnpm\\vael@0.1.0-beta.9\\dist\\node.js" --data-dir "${dataDir}"`,
          });
        }
        return { stdout: "SUCCESS", stderr: "" };
      },
      probeLiveness: (pid: number) => {
        if (pid === 4200) return "permission_denied" as const;
        return runningProcs.has(pid) ? ("alive" as const) : ("dead" as const);
      },
      sleep: async (ms: number) => {
        fakeNow += ms;
      },
      now: () => fakeNow,
      stopGracefully: async () => false,
      probeControlStatus: async () => null,
      listProcesses: async () => ({
        available: true,
        processes: Array.from(runningProcs.entries()).map(([pid, info]) => ({
          pid,
          name: info.name,
          commandLine: info.commandLine,
        })),
      }),
      terminatePid: async (pid: number) => {
        terminated.push(pid);
        runningProcs.delete(pid);
      },
    };

    // Status recognizes PID 4200 is absent despite EPERM, auto-clears stale PID file, and reports stopped
    const st = await getManagedStatus(spec, { windowsTaskDeps: winDeps });
    expect(st.running).toBe(false);
    expect(st.pid).toBeNull();
    expect(trackedPid).toBeNull();
    expect(clearCount).toBe(1);

    // Re-seed stale EPERM PID and run restart: cleans up stale PID without trying to kill 4200
    trackedPid = 4200;
    const first = await restartManagedProcess(spec, {
      windowsTaskDeps: winDeps,
      waitReady: async () => trackedPid === 6001 && runningProcs.has(6001),
    });
    expect(first.ready).toBe(true);
    expect(first.pid).toBe(6001);
    expect(terminated).toEqual([]);

    // Repeated restart cleanly replaces 6001 with 6002
    const second = await restartManagedProcess(spec, {
      windowsTaskDeps: winDeps,
      waitReady: async () => trackedPid === 6002 && runningProcs.has(6002),
    });
    expect(second.ready).toBe(true);
    expect(second.pid).toBe(6002);
    expect(terminated).toEqual([6001]);
  });

  it("protects against Windows PID reuse (svchost.exe with EPERM and unrelated node.exe) and never kills unrelated processes", async () => {
    const dataDir = path.join(tmpRoot, "win-pid-reuse");
    await mkdir(dataDir, { recursive: true });

    let trackedPid: number | null = 4200;
    const terminated: number[] = [];
    const runningProcs = new Map<number, { name: string; commandLine: string | null }>([
      // Case 1: PID 4200 was reused by elevated Windows svchost.exe (kill(0) returns EPERM)
      [4200, { name: "svchost.exe", commandLine: "C:\\Windows\\System32\\svchost.exe -k netsvcs" }],
      // Case 2: PID 4201 was reused by an unrelated user-space node.exe (kill(0) returns alive)
      [4201, { name: "node.exe", commandLine: 'node.exe "C:\\projects\\other-app\\index.js"' }],
    ]);
    let spawnedPid = 7000;
    let fakeNow = 0;

    const spec: ManagedServiceSpec = {
      kind: "node",
      description: "Vael Node",
      systemdUnit: "vael-node.service",
      launchdLabel: "io.vael.node",
      windowsTaskName: "Vael-vael-node",
      defaultDataDir: dataDir,
      dataDir,
      entryScript: "C:\\pnpm\\vael@0.1.0-beta.9\\dist\\node.js",
      logPath: path.join(dataDir, "vael-node.log"),
      readPid: async () => trackedPid,
      clearPid: async () => {
        trackedPid = null;
      },
      platform: "win32",
    };

    await writeFile(
      windowsTaskXmlFilePath(spec),
      renderWindowsTaskXml({
        description: spec.description,
        launcherScript: windowsTaskLauncherFilePath(spec),
        dataDir,
        autostart: true,
      }),
      "utf8",
    );

    const winDeps = {
      execSchtasks: async (args: string[]) => {
        if (args[0] === "/Query") return { stdout: "Status: Ready\r\n", stderr: "" };
        if (args[0] === "/Run") {
          spawnedPid += 1;
          trackedPid = spawnedPid;
          runningProcs.set(spawnedPid, {
            name: "node.exe",
            commandLine: `node.exe "C:\\pnpm\\vael@0.1.0-beta.9\\dist\\node.js" --data-dir "${dataDir}"`,
          });
        }
        return { stdout: "SUCCESS", stderr: "" };
      },
      probeLiveness: (pid: number) => {
        if (pid === 4200) return "permission_denied" as const;
        return runningProcs.has(pid) ? ("alive" as const) : ("dead" as const);
      },
      sleep: async (ms: number) => {
        fakeNow += ms;
      },
      now: () => fakeNow,
      stopGracefully: async () => false,
      probeControlStatus: async () => null,
      listProcesses: async () => ({
        available: true,
        processes: Array.from(runningProcs.entries()).map(([pid, info]) => ({
          pid,
          name: info.name,
          commandLine: info.commandLine,
        })),
      }),
      terminatePid: async (pid: number) => {
        terminated.push(pid);
        runningProcs.delete(pid);
      },
    };

    // svchost.exe PID reuse: status reports stopped, restart does NOT kill 4200, starts 7001
    const res1 = await restartManagedProcess(spec, {
      windowsTaskDeps: winDeps,
      waitReady: async () => runningProcs.has(7001),
    });
    expect(res1.ready).toBe(true);
    expect(res1.pid).toBe(7001);
    expect(terminated).toEqual([]);
    expect(runningProcs.has(4200)).toBe(true);

    // Unrelated node.exe PID reuse (4201): stop 7001 first, point node.pid to 4201, restart must NOT kill 4201
    runningProcs.delete(7001);
    trackedPid = 4201;
    const res2 = await restartManagedProcess(spec, {
      windowsTaskDeps: winDeps,
      waitReady: async () => runningProcs.has(7002),
    });
    expect(res2.ready).toBe(true);
    expect(res2.pid).toBe(7002);
    expect(terminated).toEqual([]);
    expect(runningProcs.has(4201)).toBe(true);
  });

  it("preserves conservative behavior when EPERM occurs and Windows process enumeration is unavailable", async () => {
    const dataDir = path.join(tmpRoot, "win-eperm-unverified");
    await mkdir(dataDir, { recursive: true });

    let trackedPid: number | null = 4200;
    const terminated: number[] = [];
    let runCalled = false;

    const spec: ManagedServiceSpec = {
      kind: "node",
      description: "Vael Node",
      systemdUnit: "vael-node.service",
      launchdLabel: "io.vael.node",
      windowsTaskName: "Vael-vael-node",
      defaultDataDir: dataDir,
      dataDir,
      entryScript: "C:\\pnpm\\vael@0.1.0-beta.9\\dist\\node.js",
      logPath: path.join(dataDir, "vael-node.log"),
      readPid: async () => trackedPid,
      clearPid: async () => {
        trackedPid = null;
      },
      platform: "win32",
    };

    await writeFile(
      windowsTaskXmlFilePath(spec),
      renderWindowsTaskXml({
        description: spec.description,
        launcherScript: windowsTaskLauncherFilePath(spec),
        dataDir,
        autostart: true,
      }),
      "utf8",
    );

    await expect(
      restartManagedProcess(spec, {
        windowsTaskDeps: {
          execSchtasks: async (args) => {
            if (args[0] === "/Run") runCalled = true;
            return { stdout: "Status: Ready\r\n", stderr: "" };
          },
          probeLiveness: () => "permission_denied",
          stopGracefully: async () => false,
          probeControlStatus: async () => null,
          listProcesses: async () => ({ available: false, processes: [] }),
          terminatePid: async (pid) => {
            terminated.push(pid);
          },
        },
      }),
    ).rejects.toThrow(/received EPERM and process identity could not be confirmed/);

    expect(terminated).toEqual([]);
    expect(runCalled).toBe(false);
    expect(trackedPid).toBe(4200);
  });

  it("handles post-termination EPERM zombie handles and parses tasklist CSV output cleanly", async () => {
    const dataDir = path.join(tmpRoot, "win-postkill-eperm");
    await mkdir(dataDir, { recursive: true });

    let trackedPid: number | null = 4200;
    let procStillInTable = true;
    let fakeNow = 0;

    const spec: ManagedServiceSpec = {
      kind: "node",
      description: "Vael Node",
      systemdUnit: "vael-node.service",
      launchdLabel: "io.vael.node",
      windowsTaskName: "Vael-vael-node",
      defaultDataDir: dataDir,
      dataDir,
      entryScript: "C:\\pnpm\\vael@0.1.0-beta.9\\dist\\node.js",
      logPath: path.join(dataDir, "vael-node.log"),
      readPid: async () => trackedPid,
      clearPid: async () => {
        trackedPid = null;
      },
      platform: "win32",
    };

    await writeFile(
      windowsTaskXmlFilePath(spec),
      renderWindowsTaskXml({
        description: spec.description,
        launcherScript: windowsTaskLauncherFilePath(spec),
        dataDir,
        autostart: true,
      }),
      "utf8",
    );

    const res = await restartManagedProcess(spec, {
      windowsTaskDeps: {
        execSchtasks: async (args) => {
          if (args[0] === "/Query") return { stdout: "Status: Ready\r\n", stderr: "" };
          if (args[0] === "/Run") trackedPid = 8100;
          return { stdout: "SUCCESS", stderr: "" };
        },
        probeLiveness: (pid) => {
          // After termination, Windows kill(4200, 0) lingers with EPERM even though process is gone
          if (pid === 4200) return procStillInTable ? "alive" : "permission_denied";
          return pid === 8100 ? "alive" : "dead";
        },
        sleep: async (ms) => {
          fakeNow += ms;
        },
        now: () => fakeNow,
        stopGracefully: async () => false,
        probeControlStatus: async () => null,
        listProcesses: async () => ({
          available: true,
          processes: procStillInTable
            ? [
                {
                  pid: 4200,
                  name: "node.exe",
                  commandLine: `node.exe "C:\\pnpm\\vael@0.1.0-beta.5\\dist\\node.js" --data-dir "${dataDir}"`,
                },
              ]
            : [],
        }),
        terminatePid: async () => {
          procStillInTable = false;
        },
      },
      waitReady: async () => trackedPid === 8100,
    });

    expect(res.ready).toBe(true);
    expect(res.pid).toBe(8100);

    expect(
      parseWindowsTasklistCsv(
        [
          '"node.exe","4200","Console","1","45,120 K"',
          '"svchost.exe","912","Services","0","12,400 K"',
          "INFO: No tasks are running which match the specified criteria.",
        ].join("\r\n"),
      ),
    ).toEqual([
      { pid: 4200, name: "node.exe", commandLine: null },
      { pid: 912, name: "svchost.exe", commandLine: null },
    ]);
  });

  it("falls back through CIM -> tasklist.exe -> .NET System.Diagnostics.Process and rejects invalid outputs", async () => {
    const dataDir = path.join(tmpRoot, "win-enum-chain");
    await mkdir(dataDir, { recursive: true });
    const spec: ManagedServiceSpec = {
      kind: "node",
      description: "Vael Node",
      systemdUnit: "vael-node.service",
      launchdLabel: "io.vael.node",
      windowsTaskName: "Vael-vael-node",
      defaultDataDir: dataDir,
      dataDir,
      entryScript: "C:\\pnpm\\vael@0.1.0-beta.9\\dist\\node.js",
      logPath: path.join(dataDir, "vael-node.log"),
      readPid: async () => 4200,
      clearPid: async () => {},
      platform: "win32",
    };

    // 1. CIM fails (Access denied) -> tasklist.exe succeeds
    const calls1: string[] = [];
    const snap1 = await listWindowsProcesses(spec, [4200], {
      execProcessQuery: async (cmd, args) => {
        calls1.push(`${cmd}:${args[args.length - 1]}`);
        if (cmd === "powershell.exe" && args.join(" ").includes("Get-CimInstance")) {
          throw new Error("Access denied");
        }
        if (cmd === "tasklist.exe") {
          return {
            stdout:
              '"System","4","Services","0","120 K"\r\n"svchost.exe","912","Services","0","12,400 K"\r\n',
            stderr: "",
          };
        }
        throw new Error("unexpected call");
      },
    });
    expect(snap1.available).toBe(true);
    expect(snap1.source).toBe("tasklist");
    expect(snap1.processes.map((p) => p.pid)).toEqual([4, 912]);
    expect(calls1.length).toBe(2);

    // 2. CIM fails AND tasklist.exe fails (Access denied) -> .NET GetProcesses() succeeds (ignoring PID 0 Idle)
    const snap2 = await listWindowsProcesses(spec, [4200], {
      execProcessQuery: async (cmd, args) => {
        if (cmd === "tasklist.exe") throw new Error("ERROR: Access is denied.");
        if (args.join(" ").includes("Get-CimInstance")) throw new Error("Access denied");
        if (args.join(" ").includes("System.Diagnostics.Process")) {
          return {
            stdout: JSON.stringify([
              { ProcessId: 0, Name: "Idle.exe" },
              { ProcessId: 4, Name: "System.exe" },
              { ProcessId: 1200, Name: "explorer.exe" },
            ]),
            stderr: "",
          };
        }
        throw new Error("unexpected");
      },
    });
    expect(snap2.available).toBe(true);
    expect(snap2.source).toBe("dotnet");
    expect(snap2.processes).toEqual([
      { pid: 4, name: "System.exe", commandLine: null },
      { pid: 1200, name: "explorer.exe", commandLine: null },
    ]);

    // 3. Invalid / incomplete outputs across all 3 tiers -> treated as unavailable (not empty!)
    const snap3 = await listWindowsProcesses(spec, [4200], {
      execProcessQuery: async (cmd, args) => {
        if (cmd === "tasklist.exe") return { stdout: "ERROR: Access is denied.\r\n", stderr: "" };
        if (args.join(" ").includes("Get-CimInstance")) {
          return { stdout: "", stderr: "Get-CimInstance : Access denied" };
        }
        return { stdout: '{"broken": true}', stderr: "" };
      },
    });
    expect(snap3).toEqual({ available: false, processes: [], source: "none" });

    // Strict JSON parser rejects malformed / non-process JSON while accepting valid rows
    expect(parseWindowsProcessListJsonStrict("null")).toBeNull();
    expect(parseWindowsProcessListJsonStrict('{"foo":"bar"}')).toBeNull();
    expect(parseWindowsProcessListJsonStrict("not-json")).toBeNull();
    expect(
      parseWindowsProcessListJsonStrict(
        JSON.stringify([
          { ProcessId: 0, Name: "Idle" },
          { ProcessId: 88, Name: "svchost.exe" },
        ]),
      ),
    ).toEqual([{ pid: 88, name: "svchost.exe", commandLine: null }]);
  });

  it("reconciles stale EPERM PID and unrelated PID reuse via .NET GetProcesses() when CIM and tasklist fail", async () => {
    const dataDir = path.join(tmpRoot, "win-dotnet-reconcile");
    await mkdir(dataDir, { recursive: true });

    let trackedPid: number | null = 4200;
    let clearCount = 0;
    const terminated: number[] = [];
    let dotnetProcesses: Array<{ ProcessId: number; Name: string }> = [
      { ProcessId: 4, Name: "System.exe" },
      { ProcessId: 912, Name: "svchost.exe" },
    ];
    let nextPid = 9000;
    let fakeNow = 0;

    const spec: ManagedServiceSpec = {
      kind: "node",
      description: "Vael Node",
      systemdUnit: "vael-node.service",
      launchdLabel: "io.vael.node",
      windowsTaskName: "Vael-vael-node",
      defaultDataDir: dataDir,
      dataDir,
      entryScript: "C:\\pnpm\\vael@0.1.0-beta.9\\dist\\node.js",
      logPath: path.join(dataDir, "vael-node.log"),
      readPid: async () => trackedPid,
      clearPid: async () => {
        clearCount += 1;
        trackedPid = null;
      },
      platform: "win32",
    };

    await writeFile(
      windowsTaskXmlFilePath(spec),
      renderWindowsTaskXml({
        description: spec.description,
        launcherScript: windowsTaskLauncherFilePath(spec),
        dataDir,
        autostart: true,
      }),
      "utf8",
    );

    const execProcessQuery = async (cmd: string, args: string[]) => {
      if (cmd === "tasklist.exe") throw new Error("Access is denied");
      if (args.join(" ").includes("Get-CimInstance")) throw new Error("Access denied");
      if (args.join(" ").includes("System.Diagnostics.Process")) {
        return { stdout: JSON.stringify(dotnetProcesses), stderr: "" };
      }
      throw new Error(`Unexpected query: ${cmd}`);
    };

    const winDeps = {
      execSchtasks: async (args: string[]) => {
        if (args[0] === "/Query") return { stdout: "Status: Ready\r\n", stderr: "" };
        if (args[0] === "/Run") {
          nextPid += 1;
          trackedPid = nextPid;
          dotnetProcesses = [...dotnetProcesses, { ProcessId: nextPid, Name: "node.exe" }];
        }
        return { stdout: "SUCCESS", stderr: "" };
      },
      execProcessQuery,
      probeLiveness: (pid: number) => {
        if (pid === 4200 || pid === 912) return "permission_denied" as const;
        return dotnetProcesses.some((p) => p.ProcessId === pid)
          ? ("alive" as const)
          : ("dead" as const);
      },
      sleep: async (ms: number) => {
        fakeNow += ms;
      },
      now: () => fakeNow,
      stopGracefully: async () => false,
      probeControlStatus: async () => null,
      terminatePid: async (pid: number) => {
        terminated.push(pid);
      },
    };

    // Case 1: Stale PID 4200 absent in .NET GetProcesses() -> auto-cleared and restart succeeds
    const res1 = await restartManagedProcess(spec, {
      windowsTaskDeps: winDeps,
      waitReady: async () => trackedPid === 9001,
    });
    expect(res1.ready).toBe(true);
    expect(res1.pid).toBe(9001);
    expect(clearCount).toBeGreaterThanOrEqual(1);
    expect(terminated).toEqual([]);

    // Case 2: Tracked PID 912 reused by unrelated svchost.exe -> cleared without killing 912
    trackedPid = 912;
    const res2 = await restartManagedProcess(spec, {
      windowsTaskDeps: winDeps,
      waitReady: async () => trackedPid === 9002,
    });
    expect(res2.ready).toBe(true);
    expect(res2.pid).toBe(9002);
    expect(terminated).toEqual([]);
  });

  it("never terminates an existing node.exe based on executable name alone when CIM and IPC are unavailable", async () => {
    const dataDir = path.join(tmpRoot, "win-dotnet-unverified-node");
    await mkdir(dataDir, { recursive: true });

    let trackedPid: number | null = 4200;
    const terminated: number[] = [];
    let runCalled = false;

    const spec: ManagedServiceSpec = {
      kind: "node",
      description: "Vael Node",
      systemdUnit: "vael-node.service",
      launchdLabel: "io.vael.node",
      windowsTaskName: "Vael-vael-node",
      defaultDataDir: dataDir,
      dataDir,
      entryScript: "C:\\pnpm\\vael@0.1.0-beta.9\\dist\\node.js",
      logPath: path.join(dataDir, "vael-node.log"),
      readPid: async () => trackedPid,
      clearPid: async () => {
        trackedPid = null;
      },
      platform: "win32",
    };

    await writeFile(
      windowsTaskXmlFilePath(spec),
      renderWindowsTaskXml({
        description: spec.description,
        launcherScript: windowsTaskLauncherFilePath(spec),
        dataDir,
        autostart: true,
      }),
      "utf8",
    );

    const execProcessQuery = async (cmd: string, args: string[]) => {
      if (cmd === "tasklist.exe") throw new Error("Access denied");
      if (args.join(" ").includes("Get-CimInstance")) throw new Error("Access denied");
      if (args.join(" ").includes("System.Diagnostics.Process")) {
        return {
          stdout: JSON.stringify([{ ProcessId: 4200, Name: "node.exe" }]),
          stderr: "",
        };
      }
      throw new Error(`Unexpected query: ${cmd}`);
    };

    // Even when probeLiveness returns "alive", .NET fallback lacks CommandLine so ownership cannot be confirmed
    await expect(
      restartManagedProcess(spec, {
        windowsTaskDeps: {
          execSchtasks: async (args) => {
            if (args[0] === "/Run") runCalled = true;
            return { stdout: "Status: Ready\r\n", stderr: "" };
          },
          execProcessQuery,
          probeLiveness: () => "alive",
          stopGracefully: async () => false,
          probeControlStatus: async () => null,
          terminatePid: async (pid) => {
            terminated.push(pid);
          },
        },
      }),
    ).rejects.toThrow(/Unable to verify ownership of existing node process \(pid=4200\)/);

    expect(terminated).toEqual([]);
    expect(runCalled).toBe(false);
    expect(trackedPid).toBe(4200);
  });

  it("reports windows-task backend as running when Task Scheduler confirms Running despite restricted process enumeration", async () => {
    const dataDir = path.join(tmpRoot, "win-restricted-status");
    await mkdir(dataDir, { recursive: true });

    const trackedPid = 4200;
    const spec: ManagedServiceSpec = {
      kind: "node",
      description: "Vael Node",
      systemdUnit: "vael-node.service",
      launchdLabel: "io.vael.node",
      windowsTaskName: "Vael-vael-node",
      defaultDataDir: dataDir,
      dataDir,
      entryScript: "C:\\pnpm\\vael@0.1.0-beta.9\\dist\\node.js",
      logPath: path.join(dataDir, "vael-node.log"),
      readPid: async () => trackedPid,
      clearPid: async () => {},
      platform: "win32",
    };

    await writeFile(
      windowsTaskXmlFilePath(spec),
      renderWindowsTaskXml({
        description: spec.description,
        launcherScript: windowsTaskLauncherFilePath(spec),
        dataDir,
        autostart: true,
      }),
      "utf8",
    );

    // Subcase 1: schtasks outputs localized/padded status or falls back to Get-ScheduledTask -> Running
    expect(parseWindowsTaskStateOutput("状态：  运行中   \r\n")).toBe("running");
    expect(parseWindowsTaskStateOutput("Status:   Running   \r\n")).toBe("running");
    expect(parseWindowsTaskStateOutput("Status:   Ready   \r\n")).toBe("stopped");

    const statusViaPsFallback = await getManagedStatus(spec, {
      windowsTaskDeps: {
        execSchtasks: async () => ({
          // Simulates garbled/unrecognized OEM schtasks output
          stdout: "????: ????\r\n",
          stderr: "",
        }),
        execProcessQuery: async (_cmd, args) => {
          const joined = args.join(" ");
          if (joined.includes("Get-ScheduledTask")) {
            return { stdout: "Running\r\n", stderr: "" };
          }
          throw new Error("Access denied");
        },
        probeLiveness: () => "permission_denied",
        probeControlStatus: async () => null,
      },
    });

    expect(statusViaPsFallback.running).toBe(true);
    expect(statusViaPsFallback.backend).toBe("windows-task");
    expect(statusViaPsFallback.pid).toBe(4200);
    expect(statusViaPsFallback.taskRunning).toBe(true);
    expect(statusViaPsFallback.ownershipUnverified).toBe(true);
    expect(statusViaPsFallback.unverifiedPid).toBe(4200);

    // Subcase 2: Both schtasks and Get-ScheduledTask are denied, and process enumeration is denied
    const statusAllRestricted = await getManagedStatus(spec, {
      windowsTaskDeps: {
        execSchtasks: async () => {
          throw new Error("Access is denied");
        },
        execProcessQuery: async () => {
          throw new Error("Access is denied");
        },
        probeLiveness: () => "permission_denied",
        probeControlStatus: async () => null,
      },
    });

    expect(statusAllRestricted.running).toBe(false);
    expect(statusAllRestricted.backend).toBe("windows-task");
    expect(statusAllRestricted.serviceInstalled).toBe(true);
    expect(statusAllRestricted.taskRunning).toBeNull();
    expect(statusAllRestricted.ownershipUnverified).toBe(true);
    expect(statusAllRestricted.unverifiedPid).toBe(4200);
  });

  it("recovers restart by ending a Running Windows Scheduled Task when CIM and IPC are unavailable, while never force-killing an unverified survivor", async () => {
    const dataDir = path.join(tmpRoot, "win-running-task-unverified-recovery");
    await mkdir(dataDir, { recursive: true });

    let trackedPid: number | null = 4200;
    let taskRunning = true;
    let pidAlive = true;
    let nextPid = 9100;
    let fakeNow = 0;
    const terminated: number[] = [];
    const schtasksCalls: string[][] = [];

    const spec: ManagedServiceSpec = {
      kind: "node",
      description: "Vael Node",
      systemdUnit: "vael-node.service",
      launchdLabel: "io.vael.node",
      windowsTaskName: "Vael-vael-node",
      defaultDataDir: dataDir,
      dataDir,
      entryScript: "C:\\pnpm\\vael@0.1.0-beta.9\\dist\\node.js",
      logPath: path.join(dataDir, "vael-node.log"),
      readPid: async () => trackedPid,
      clearPid: async () => {
        trackedPid = null;
      },
      platform: "win32",
    };

    await writeFile(
      windowsTaskXmlFilePath(spec),
      renderWindowsTaskXml({
        description: spec.description,
        launcherScript: windowsTaskLauncherFilePath(spec),
        dataDir,
        autostart: true,
      }),
      "utf8",
    );

    const execProcessQuery = async (cmd: string, args: string[]) => {
      if (args.join(" ").includes("Get-CimInstance")) {
        throw new Error("CIM timed out");
      }
      if (cmd === "tasklist.exe") {
        const rows = ['"System","4","Services","0","120 K"'];
        if (pidAlive) {
          rows.push(`"node.exe","${trackedPid ?? 4200}","Console","1","45,000 K"`);
        }
        return { stdout: `${rows.join("\r\n")}\r\n`, stderr: "" };
      }
      throw new Error(`Unexpected query: ${cmd}`);
    };

    // Case 1: Ending our own Running task stops PID 4200 -> restart succeeds without taskkill
    const res = await restartManagedProcess(spec, {
      waitReady: async () => trackedPid === 9101,
      windowsTaskDeps: {
        execSchtasks: async (args) => {
          schtasksCalls.push(args);
          if (args[0] === "/Query") {
            return {
              stdout: taskRunning ? "Status: Running\r\n" : "Status: Ready\r\n",
              stderr: "",
            };
          }
          if (args[0] === "/End") {
            taskRunning = false;
            pidAlive = false;
            return { stdout: "SUCCESS", stderr: "" };
          }
          if (args[0] === "/Run") {
            nextPid += 1;
            trackedPid = nextPid;
            taskRunning = true;
            pidAlive = true;
            return { stdout: "SUCCESS", stderr: "" };
          }
          return { stdout: "SUCCESS", stderr: "" };
        },
        execProcessQuery,
        probeLiveness: (pid) => (pidAlive && pid === trackedPid ? "alive" : "dead"),
        probeControlStatus: async () => null,
        sleep: async (ms) => {
          fakeNow += ms;
        },
        now: () => fakeNow,
        terminatePid: async (pid) => {
          terminated.push(pid);
        },
      },
    });

    expect(res.ready).toBe(true);
    expect(res.pid).toBe(9101);
    expect(terminated).toEqual([]);
    expect(schtasksCalls.some((a) => a[0] === "/End" && a[2] === "Vael-vael-node")).toBe(true);

    // Case 2: Ending our Running task does NOT stop PID 4300 (unrelated/escaped node.exe) ->
    // still refuses to terminate PID 4300 and throws conservative ownership error
    trackedPid = 4300;
    taskRunning = true;
    pidAlive = true;
    await expect(
      restartManagedProcess(spec, {
        windowsTaskDeps: {
          execSchtasks: async (args) => {
            if (args[0] === "/Query") {
              return {
                stdout: taskRunning ? "Status: Running\r\n" : "Status: Ready\r\n",
                stderr: "",
              };
            }
            if (args[0] === "/End") {
              taskRunning = false;
              // PID 4300 survives ending the task
              return { stdout: "SUCCESS", stderr: "" };
            }
            return { stdout: "SUCCESS", stderr: "" };
          },
          execProcessQuery,
          probeLiveness: () => "alive",
          probeControlStatus: async () => null,
          sleep: async (ms) => {
            fakeNow += ms;
          },
          now: () => fakeNow,
          terminatePid: async (pid) => {
            terminated.push(pid);
          },
        },
      }),
    ).rejects.toThrow(/Unable to verify ownership of existing node process \(pid=4300\)/);
    expect(terminated).toEqual([]);
  });

  it("verifies ownership via loopback HTTP health probe when CIM and IPC are unavailable, and surfaces elevation hint on EPERM", async () => {
    const dataDir = path.join(tmpRoot, "win-health-and-elevation");
    await mkdir(dataDir, { recursive: true });

    let trackedPid: number | null = 4400;
    let alivePids = new Set<number>([4400]);
    const terminated: number[] = [];
    let fakeNow = 0;

    const spec: ManagedServiceSpec = {
      kind: "node",
      description: "Vael Node",
      systemdUnit: "vael-node.service",
      launchdLabel: "io.vael.node",
      windowsTaskName: "Vael-vael-node",
      defaultDataDir: dataDir,
      dataDir,
      entryScript: "C:\\pnpm\\vael@0.1.0-beta.9\\dist\\node.js",
      logPath: path.join(dataDir, "vael-node.log"),
      readPid: async () => trackedPid,
      clearPid: async () => {
        trackedPid = null;
      },
      platform: "win32",
    };

    await writeFile(
      windowsTaskXmlFilePath(spec),
      renderWindowsTaskXml({
        description: spec.description,
        launcherScript: windowsTaskLauncherFilePath(spec),
        dataDir,
        autostart: true,
      }),
      "utf8",
    );

    // UTF-8 BOM-prefixed JSON from PowerShell is parsed cleanly
    expect(
      parseWindowsProcessListJsonStrict(
        `\uFEFF${JSON.stringify([{ ProcessId: 4400, Name: "node.exe", CommandLine: null }])}`,
      ),
    ).toEqual([{ pid: 4400, name: "node.exe", commandLine: null }]);

    // Case 1: CIM returns CommandLine=null and IPC is unreachable, but strict HTTP health confirms PID 4400
    const res = await restartManagedProcess(spec, {
      waitReady: async () => trackedPid === 9200,
      windowsTaskDeps: {
        execSchtasks: async (args) => {
          if (args[0] === "/Query") return { stdout: "Status: Ready\r\n", stderr: "" };
          if (args[0] === "/Run") {
            trackedPid = 9200;
            alivePids.add(9200);
          }
          return { stdout: "SUCCESS", stderr: "" };
        },
        execProcessQuery: async (_cmd, args) => {
          expect(args.join(" ")).toContain("Get-WmiObject");
          return {
            stdout: JSON.stringify(
              Array.from(alivePids).map((pid) => ({
                ProcessId: pid,
                Name: "node.exe",
                CommandLine: null,
              })),
            ),
            stderr: "",
          };
        },
        probeLiveness: (pid) => (alivePids.has(pid) ? "alive" : "dead"),
        probeControlStatus: async () => null,
        probeHealthPid: async () =>
          alivePids.has(4400) ? { pid: 4400, appVersion: "0.2.0", strictIdentity: true } : null,
        stopGracefully: async () => false,
        terminatePid: async (pid) => {
          terminated.push(pid);
          alivePids.delete(pid);
        },
        sleep: async (ms) => {
          fakeNow += ms;
        },
        now: () => fakeNow,
      },
    });

    expect(res.ready).toBe(true);
    expect(res.pid).toBe(9200);
    expect(terminated).toEqual([4400]);

    // Case 2: Non-strict health PID mismatch is ignored, and EPERM + CommandLine=null surfaces Administrator hint
    trackedPid = 4500;
    alivePids = new Set([4500]);
    await expect(
      restartManagedProcess(spec, {
        windowsTaskDeps: {
          execSchtasks: async () => ({ stdout: "Status: Ready\r\n", stderr: "" }),
          execProcessQuery: async () => ({
            stdout: JSON.stringify([{ ProcessId: 4500, Name: "node.exe", CommandLine: null }]),
            stderr: "",
          }),
          probeLiveness: () => "permission_denied",
          probeControlStatus: async () => null,
          probeHealthPid: async () => ({ pid: 9999, strictIdentity: false }),
          stopGracefully: async () => false,
          sleep: async (ms) => {
            fakeNow += ms;
          },
          now: () => fakeNow,
        },
      }),
    ).rejects.toThrow(
      /Unable to verify ownership of existing node process \(pid=4500\)[\s\S]*Administrator/i,
    );
  });

  it("restarts an elevated Windows process without admin privileges via authenticated loopback TCP IPC and falls back to detached when schtasks denies access", async () => {
    const dataDir = path.join(tmpRoot, "win-zero-admin-tcp-fallback");
    await mkdir(dataDir, { recursive: true });

    let trackedPid: number | null = 4600;
    let elevatedAlive = true;
    let detachedSpawned = false;
    const terminated: number[] = [];
    let fakeNow = 0;

    const spec: ManagedServiceSpec = {
      kind: "node",
      description: "Vael Node",
      systemdUnit: "vael-node.service",
      launchdLabel: "io.vael.node",
      windowsTaskName: "Vael-vael-node",
      defaultDataDir: dataDir,
      dataDir,
      entryScript: "C:\\pnpm\\vael@0.2.0\\dist\\node.js",
      logPath: path.join(dataDir, "vael-node.log"),
      readPid: async () => trackedPid,
      clearPid: async () => {
        trackedPid = null;
      },
      platform: "win32",
    };

    await writeFile(
      windowsTaskXmlFilePath(spec),
      renderWindowsTaskXml({
        description: spec.description,
        launcherScript: windowsTaskLauncherFilePath(spec),
        dataDir,
        autostart: true,
      }),
      "utf8",
    );

    const ipc = await startLocalControlServer({
      kind: "node",
      dataDir,
      platform: "win32",
      handlers: {
        status: () => ({
          kind: "node",
          pid: 4600,
          mode: "join",
          appVersion: "0.1.9",
        }),
        shutdown: () => {
          elevatedAlive = false;
          void ipc.close();
        },
      },
    });

    try {
      // Simulate non-elevated shell talking to an elevated process + admin-owned scheduled task:
      // - kill(0) returns EPERM while alive, ESRCH once it self-exits
      // - CIM returns CommandLine: null
      // - schtasks /Query, /End, /Create, /Run all fail with Access is denied
      const res = await restartManagedProcess(spec, {
        waitReady: async () => trackedPid === 9300,
        windowsTaskDeps: {
          execSchtasks: async () => {
            throw new Error("ERROR: Access is denied.");
          },
          execProcessQuery: async () => ({
            stdout: JSON.stringify(
              elevatedAlive ? [{ ProcessId: 4600, Name: "node.exe", CommandLine: null }] : [],
            ),
            stderr: "",
          }),
          probeLiveness: (pid) => {
            if (pid === 4600) return elevatedAlive ? "permission_denied" : "dead";
            if (pid === 9300) return "alive";
            return "dead";
          },
          terminatePid: async (pid) => {
            terminated.push(pid);
          },
          startDetachedFallback: async () => {
            detachedSpawned = true;
            trackedPid = 9300;
            return { pid: 9300 };
          },
          sleep: async (ms) => {
            fakeNow += ms;
          },
          now: () => fakeNow,
        },
      });

      expect(res.ready).toBe(true);
      expect(res.pid).toBe(9300);
      expect(res.autostart).toBe(false);
      expect(res.lingerWarning).toMatch(/detached background process/i);
      expect(elevatedAlive).toBe(false);
      expect(detachedSpawned).toBe(true);
      expect(terminated).toEqual([]);
    } finally {
      await ipc.close();
    }

    // Subcase 2: schtasks /Create is denied on an existing admin-owned task, but /Run succeeds
    // and launches the updated launcher.js without needing detached fallback
    let ranExistingTask = false;
    trackedPid = null;
    const resExistingRun = await startManagedProcess(spec, {
      autostart: true,
      waitReady: async () => trackedPid === 9301,
      windowsTaskDeps: {
        execSchtasks: async (args) => {
          if (args[0] === "/Create") throw new Error("ERROR: Access is denied.");
          if (args[0] === "/Run") {
            ranExistingTask = true;
            trackedPid = 9301;
            return { stdout: "SUCCESS", stderr: "" };
          }
          if (args[0] === "/Query") return { stdout: "Status: Ready\r\n", stderr: "" };
          return { stdout: "", stderr: "" };
        },
        execProcessQuery: async () => ({ stdout: "[]", stderr: "" }),
        probeLiveness: (pid) => (pid === 9301 ? "alive" : "dead"),
        probeControlStatus: async () => null,
        startDetachedFallback: async () => {
          throw new Error("Should not fall back to detached when /Run succeeded");
        },
        sleep: async (ms) => {
          fakeNow += ms;
        },
        now: () => fakeNow,
      },
    });

    expect(ranExistingTask).toBe(true);
    expect(resExistingRun.ready).toBe(true);
    expect(resExistingRun.pid).toBe(9301);
    expect(resExistingRun.lingerWarning).toMatch(/launched the existing task/i);
  });

  it("stopDetachedProcess falls back to Local Control IPC when PID file is missing", async () => {
    const dataDir = path.join(tmpRoot, "detached-missing-pid-ipc");
    await mkdir(dataDir, { recursive: true });

    let shutdownCalled = false;
    let clearPidCalled = false;
    const ipc = await startLocalControlServer({
      kind: "node",
      dataDir,
      platform: "win32",
      handlers: {
        status: () => ({
          kind: "node",
          pid: 999_999,
          mode: "join",
        }),
        shutdown: () => {
          shutdownCalled = true;
          void ipc.close();
        },
      },
    });

    try {
      const spec: ManagedServiceSpec = {
        kind: "node",
        description: "Vael Node",
        systemdUnit: "vael-node.service",
        launchdLabel: "io.vael.node",
        defaultDataDir: path.join(tmpRoot, "other-default"),
        dataDir,
        entryScript: "C:\\pnpm\\vael\\dist\\node.js",
        logPath: path.join(dataDir, "vael-node.log"),
        readPid: async () => null,
        clearPid: async () => {
          clearPidCalled = true;
        },
        platform: "win32",
      };

      const res = await stopManagedProcess(spec);
      expect(res.stopped).toBe(true);
      expect(res.backend).toBe("detached");
      expect(shutdownCalled).toBe(true);
      expect(clearPidCalled).toBe(true);
    } finally {
      await ipc.close();
    }
  });
});
