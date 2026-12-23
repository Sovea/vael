import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  controlIpcEndpoint,
  sendLocalControlCommand,
  startLocalControlServer,
} from "../src/control-ipc.js";
import {
  execManaged,
  extractArchive,
  hardenSecretPath,
  isProcessTreeAlive,
  linkDirectory,
  needsWindowsShell,
  resolveCommandForPlatform,
  terminateProcessTree,
} from "../src/platform/index.js";

describe("Layer 1: cross-platform OS primitives", () => {
  it("resolves Windows .cmd shims and shell requirements without affecting POSIX or native executables", () => {
    expect(resolveCommandForPlatform("npx", { platform: "win32" })).toBe("npx.cmd");
    expect(resolveCommandForPlatform("pnpm", { platform: "win32" })).toBe("pnpm.cmd");
    expect(resolveCommandForPlatform("vael", { platform: "win32", extraWinShims: ["vael"] })).toBe(
      "vael.cmd",
    );
    expect(resolveCommandForPlatform("node.exe", { platform: "win32" })).toBe("node.exe");
    expect(resolveCommandForPlatform("C:\\Tools\\agent.exe", { platform: "win32" })).toBe(
      "C:\\Tools\\agent.exe",
    );
    expect(resolveCommandForPlatform("npx", { platform: "linux" })).toBe("npx");

    expect(needsWindowsShell("npx.cmd", "win32")).toBe(true);
    expect(needsWindowsShell("run.BAT", "win32")).toBe(true);
    expect(needsWindowsShell("node.exe", "win32")).toBe(false);
    expect(needsWindowsShell("npx.cmd", "darwin")).toBe(false);
  });

  it("execManaged passes windowsHide + shell on win32 .cmd and formats stderr on failure", async () => {
    let observed: { file: string; args: string[]; shell?: boolean; windowsHide?: boolean } | null =
      null;
    const res = await execManaged(
      "pnpm",
      ["--version"],
      { platform: "win32" },
      async (file, args, opts) => {
        observed = { file, args, shell: opts.shell, windowsHide: opts.windowsHide };
        return { stdout: "10.0.0\n", stderr: "" };
      },
    );
    expect(res.stdout).toBe("10.0.0\n");
    expect(observed).toEqual({
      file: "pnpm.cmd",
      args: ["--version"],
      shell: true,
      windowsHide: true,
    });

    await expect(
      execManaged("npm", ["install", "-g", "vael"], { platform: "linux" }, async () => {
        throw Object.assign(new Error("Command failed"), { stderr: "EACCES denied\n" });
      }),
    ).rejects.toThrow(/EACCES denied/);
  });

  it("terminateProcessTree uses POSIX -pgid signals on Linux/macOS and taskkill /T (/F) on Windows", async () => {
    // Windows escalation: /T -> grace wait -> /T /F
    const taskkillCalls: string[][] = [];
    let winAlive = true;
    let fakeNow = 0;

    const winKilled = await terminateProcessTree(4321, 150, {
      platform: "win32",
      kill: (pid, sig) => {
        expect(pid).toBe(4321);
        expect(sig).toBe(0);
        if (!winAlive) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      },
      execTaskkill: async (args) => {
        taskkillCalls.push(args);
        if (args.includes("/F")) {
          winAlive = false;
        }
        return { stdout: "", stderr: "" };
      },
      sleep: async (ms) => {
        fakeNow += ms;
      },
      now: () => fakeNow,
    });

    expect(winKilled).toBe(true);
    expect(taskkillCalls).toEqual([
      ["/PID", "4321", "/T"],
      ["/PID", "4321", "/T", "/F"],
    ]);

    // POSIX escalation: -pgid SIGTERM -> SIGKILL
    const posixSignals: Array<{ pid: number; sig: NodeJS.Signals | number | undefined }> = [];
    let posixAlive = true;
    fakeNow = 0;

    expect(
      isProcessTreeAlive(7777, {
        platform: "linux",
        kill: (pid) => {
          expect(pid).toBe(-7777);
        },
      }),
    ).toBe(true);

    const posixKilled = await terminateProcessTree(7777, 100, {
      platform: "darwin",
      kill: (pid, sig) => {
        if (sig !== 0) posixSignals.push({ pid, sig });
        if (sig === "SIGKILL") posixAlive = false;
        if (sig === 0 && !posixAlive) {
          throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
        }
      },
      sleep: async (ms) => {
        fakeNow += ms;
      },
      now: () => fakeNow,
    });

    expect(posixKilled).toBe(true);
    expect(posixSignals).toEqual([
      { pid: -7777, sig: "SIGTERM" },
      { pid: -7777, sig: "SIGKILL" },
    ]);
  });

  it("extractArchive uses built-in tar (with PowerShell fallback) for zip on Windows and unzip (with tar fallback) on POSIX", async () => {
    // Windows zip: tar fails -> falls back to powershell Expand-Archive
    const winCalls: Array<{ file: string; args: string[] }> = [];
    await extractArchive("C:\\tmp\\agent.zip", "C:\\tmp\\out", {
      platform: "win32",
      execFn: async (file, args) => {
        winCalls.push({ file, args });
        if (file === "tar") throw new Error("old windows without tar");
        return { stdout: "", stderr: "" };
      },
    });
    expect(winCalls[0]).toEqual({
      file: "tar",
      args: ["-xf", "C:\\tmp\\agent.zip", "-C", "C:\\tmp\\out"],
    });
    expect(winCalls[1]?.file).toBe("powershell.exe");
    expect(winCalls[1]?.args.join(" ")).toContain("Expand-Archive");

    // POSIX zip: unzip ENOENT -> falls back to tar -xf
    const posixCalls: Array<{ file: string; args: string[] }> = [];
    await extractArchive("/tmp/agent.zip", "/tmp/out", {
      platform: "linux",
      execFn: async (file, args) => {
        posixCalls.push({ file, args });
        if (file === "unzip") throw Object.assign(new Error("not found"), { code: "ENOENT" });
        return { stdout: "", stderr: "" };
      },
    });
    expect(posixCalls).toEqual([
      { file: "unzip", args: ["-o", "/tmp/agent.zip", "-d", "/tmp/out"] },
      { file: "tar", args: ["-xf", "/tmp/agent.zip", "-C", "/tmp/out"] },
    ]);
  });

  it("linkDirectory uses NTFS junction on Windows and dir symlink on POSIX, and hardenSecretPath invokes icacls on Windows", async () => {
    const linkCalls: Array<{ type: string }> = [];
    await linkDirectory("/src/skill", "/ws/skill", {
      platform: "win32",
      symlinkFn: async (_t, _p, type) => {
        linkCalls.push({ type });
      },
    });
    await linkDirectory("/src/skill", "/ws/skill", {
      platform: "darwin",
      symlinkFn: async (_t, _p, type) => {
        linkCalls.push({ type });
      },
    });
    expect(linkCalls).toEqual([{ type: "junction" }, { type: "dir" }]);

    const icaclsCalls: string[][] = [];
    await hardenSecretPath("C:\\Users\\alice\\.vael\\auth.token", {
      platform: "win32",
      username: "alice",
      execFn: async (file, args) => {
        expect(file).toBe("icacls");
        icaclsCalls.push(args);
        return { stdout: "", stderr: "" };
      },
    });
    expect(icaclsCalls).toEqual([
      ["C:\\Users\\alice\\.vael\\auth.token", "/inheritance:r", "/grant:r", "alice:F"],
    ]);
  });
});

describe("Layer 2: cross-platform Local Control IPC", () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-ipc-"));
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("computes Named Pipe paths on Windows and length-safe Unix socket paths on POSIX", () => {
    const winPipe = controlIpcEndpoint("daemon", "/tmp/data", {
      platform: "win32",
      cliName: "vael",
    });
    expect(winPipe).toMatch(/^\\\\\.\\pipe\\vael-daemon-[0-9a-f]{12}$/);

    const shortSock = controlIpcEndpoint("node", "/tmp/v", {
      platform: "linux",
      cliName: "vael",
    });
    expect(shortSock).toBe("/tmp/v/node.ctl.sock");

    const deepDir = `/tmp/${"very-long-segment-".repeat(8)}data`;
    const fallbackSock = controlIpcEndpoint("daemon", deepDir, {
      platform: "darwin",
      tmpDir: "/tmp",
      cliName: "vael",
    });
    expect(fallbackSock).toMatch(/^\/tmp\/vael-daemon-[0-9a-f]{12}\.sock$/);
  });

  it("handles status, drain, and shutdown commands over live IPC socket and cleans up on close", async () => {
    let drained = false;
    let shutdownRequested = false;

    const handle = await startLocalControlServer({
      kind: "node",
      dataDir: tmpRoot,
      handlers: {
        status: () => ({
          kind: "node",
          pid: process.pid,
          activeRuns: 2,
          draining: drained,
          mode: "serve",
        }),
        drain: () => {
          drained = true;
          return { draining: true, activeRuns: 2, exiting: false };
        },
        shutdown: () => {
          shutdownRequested = true;
        },
      },
    });

    try {
      const statusRes = await sendLocalControlCommand("node", tmpRoot, "status");
      expect(statusRes.reachable).toBe(true);
      if (statusRes.reachable) {
        expect(statusRes.response).toEqual({
          ok: true,
          data: {
            kind: "node",
            pid: process.pid,
            activeRuns: 2,
            draining: false,
            mode: "serve",
          },
        });
      }

      const drainRes = await sendLocalControlCommand("node", tmpRoot, "drain");
      expect(drainRes.reachable).toBe(true);
      if (drainRes.reachable) {
        expect(drainRes.response).toEqual({
          ok: true,
          data: { draining: true, activeRuns: 2, exiting: false },
        });
      }
      expect(drained).toBe(true);

      const shutRes = await sendLocalControlCommand("node", tmpRoot, "shutdown");
      expect(shutRes.reachable).toBe(true);
      if (shutRes.reachable) {
        expect(shutRes.response.ok).toBe(true);
      }
      await new Promise((r) => setTimeout(r, 20));
      expect(shutdownRequested).toBe(true);
    } finally {
      await handle.close();
    }

    const afterClose = await sendLocalControlCommand("node", tmpRoot, "status");
    expect(afterClose.reachable).toBe(false);
  });
});
