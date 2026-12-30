import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  controlIpcDescriptorPath,
  controlIpcEndpoint,
  readLocalControlDescriptor,
  sendLocalControlCommand,
  startLocalControlServer,
} from "../src/control-ipc.js";
import { VaelNodeServer } from "../src/node-server.js";
import {
  decodeProcessOutput,
  detectDownloadedArtifactFormat,
  execManaged,
  extractArchive,
  extractExecErrorOutput,
  hardenSecretPath,
  isProcessTreeAlive,
  linkDirectory,
  needsWindowsShell,
  probeProcessLiveness,
  quoteWindowsShellArg,
  resolveCommandForPlatform,
  resolveSpawnInvocation,
  resolveWindowsLegacyEncoding,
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

  it("bypasses cmd.exe on Windows for npx/npm when bundled CLI JS exists alongside node.exe, and falls back to .cmd otherwise", () => {
    const bundledNpx = "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npx-cli.js";
    const direct = resolveSpawnInvocation("npx", ["-y", "@qoder-ai/qodercli@1.2.3", "--acp"], {
      platform: "win32",
      nodeExecutable: "C:\\Program Files\\nodejs\\node.exe",
      fileExists: (p) => p === bundledNpx,
    });
    expect(direct).toEqual({
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: [bundledNpx, "-y", "@qoder-ai/qodercli@1.2.3", "--acp"],
      shell: false,
    });

    const appDataNpm =
      "C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\npm\\bin\\npm-cli.js";
    const viaAppData = resolveSpawnInvocation("npm", ["--version"], {
      platform: "win32",
      nodeExecutable: "C:\\CustomNode\\node.exe",
      env: { APPDATA: "C:\\Users\\alice\\AppData\\Roaming" },
      fileExists: (p) => p === appDataNpm,
    });
    expect(viaAppData).toEqual({
      command: "C:\\CustomNode\\node.exe",
      args: [appDataNpm, "--version"],
      shell: false,
    });

    const fallback = resolveSpawnInvocation("npx", ["-y", "some-pkg"], {
      platform: "win32",
      nodeExecutable: "C:\\CustomNode\\node.exe",
      fileExists: () => false,
    });
    expect(fallback).toEqual({
      command: "npx.cmd",
      args: ["-y", "some-pkg"],
      shell: true,
    });
  });

  it("decodes valid UTF-8 cleanly and falls back to Windows OEM locale encoding for non-UTF-8 bytes", () => {
    expect(resolveWindowsLegacyEncoding("zh-CN")).toBe("gb18030");
    expect(resolveWindowsLegacyEncoding("zh-TW")).toBe("big5");
    expect(resolveWindowsLegacyEncoding("ja-JP")).toBe("shift_jis");
    expect(resolveWindowsLegacyEncoding("ko-KR")).toBe("euc-kr");
    expect(resolveWindowsLegacyEncoding("en-US")).toBe("windows-1252");

    // Valid UTF-8 text passes straight through on Windows without misdetection
    const utf8Text = "Status: \u72b6\u6001 OK";
    expect(
      decodeProcessOutput(Buffer.from(utf8Text, "utf8"), {
        platform: "win32",
        locale: "zh-CN",
      }),
    ).toBe(utf8Text);

    // Raw CP936/GBK bytes (0xB4 0xED 0xCE 0xF3 -> U+9519 U+8BEF) decode cleanly on win32 zh-CN
    const gbkErrorBytes = Buffer.from([0x5e, 0x43, 0x20, 0xb4, 0xed, 0xce, 0xf3]);
    expect(
      decodeProcessOutput(gbkErrorBytes, {
        platform: "win32",
        locale: "zh-CN",
      }),
    ).toBe("^C \u9519\u8bef");

    // Buffer stderr attached to exec errors is also decoded cleanly (real GBK "status: running")
    const extracted = extractExecErrorOutput(
      Object.assign(new Error("Command failed"), {
        stderr: Buffer.from([
          0xd7, 0xb4, 0xcc, 0xac, 0x3a, 0x20, 0xd5, 0xfd, 0xd4, 0xda, 0xd4, 0xcb, 0xd0, 0xd0,
        ]),
      }),
      { platform: "win32", locale: "zh-CN" },
    );
    expect(extracted.stderr).toBe("\u72b6\u6001: \u6b63\u5728\u8fd0\u884c");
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

  it("probeProcessLiveness distinguishes alive, dead (ESRCH), and permission_denied (EPERM) and terminateProcessTree exits early when Windows taskkill reports not found", async () => {
    expect(probeProcessLiveness(0)).toBe("dead");
    expect(probeProcessLiveness(-5)).toBe("dead");
    expect(probeProcessLiveness(1234, () => {})).toBe("alive");
    expect(
      probeProcessLiveness(1234, () => {
        throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      }),
    ).toBe("dead");
    expect(
      probeProcessLiveness(1234, () => {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      }),
    ).toBe("permission_denied");

    // Even when kill(pid, 0) throws EPERM, taskkill exit code 128 ("not found") terminates immediately
    const taskkillCalls: string[][] = [];
    const killed = await terminateProcessTree(8888, 5_000, {
      platform: "win32",
      kill: () => {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      },
      execTaskkill: async (args) => {
        taskkillCalls.push(args);
        throw Object.assign(new Error('ERROR: The process "8888" not found.'), { code: 128 });
      },
    });
    expect(killed).toBe(false);
    expect(taskkillCalls).toEqual([["/PID", "8888", "/T"]]);
  });

  it("quotes Windows shell arguments with spaces/metacharacters and terminates non-group-leader POSIX PIDs", async () => {
    expect(quoteWindowsShellArg("C:\\Users\\admin\\.vael")).toBe("C:\\Users\\admin\\.vael");
    expect(quoteWindowsShellArg("C:\\Users\\John Doe\\.vael")).toBe('"C:\\Users\\John Doe\\.vael"');
    expect(quoteWindowsShellArg("foo&bar")).toBe('"foo&bar"');

    // POSIX non-group-leader: kill(-pid) returns ESRCH, falls back to kill(pid)
    let singleAlive = true;
    const signals: Array<{ pid: number; sig: NodeJS.Signals | number | undefined }> = [];
    let fakeNow = 0;

    const stopped = await terminateProcessTree(9999, 100, {
      platform: "linux",
      kill: (pid, sig) => {
        if (pid < 0) {
          throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
        }
        if (sig === 0) {
          if (!singleAlive) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
          return;
        }
        signals.push({ pid, sig });
        if (sig === "SIGTERM") singleAlive = false;
      },
      sleep: async (ms) => {
        fakeNow += ms;
      },
      now: () => fakeNow,
    });
    expect(stopped).toBe(true);
    expect(signals).toEqual([{ pid: 9999, sig: "SIGTERM" }]);

    // Windows controlIpcEndpoint is case-insensitive on Windows paths
    expect(controlIpcEndpoint("node", "C:\\Users\\Alice\\.vael-node", { platform: "win32" })).toBe(
      controlIpcEndpoint("node", "c:\\users\\alice\\.vael-node", { platform: "win32" }),
    );
  });

  it("extractArchive uses built-in tar (with PowerShell fallback) for zip on Windows and unzip (with tar fallback) on POSIX", async () => {
    // Windows zip: tar fails -> falls back to powershell Expand-Archive
    const winCalls: Array<{ file: string; args: string[] }> = [];
    await extractArchive("C:\\tmp\\agent.zip", "C:\\tmp\\out", {
      platform: "win32",
      execFn: async (file, args) => {
        winCalls.push({ file, args });
        if (file === "tar" || /\\tar\.exe$/i.test(file)) {
          throw new Error("old windows without tar");
        }
        return { stdout: "", stderr: "" };
      },
    });
    expect(winCalls[0]?.file).toMatch(/^(?:tar|.*\\tar\.exe)$/i);
    expect(winCalls[0]?.args).toEqual(["-xf", "C:\\tmp\\agent.zip", "-C", "C:\\tmp\\out"]);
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

    // Tarball compression flags: .tar.gz (-xzf), .tar.bz2 (-xjf), .tar.xz (-xJf)
    const tarCalls: Array<{ file: string; args: string[] }> = [];
    const recordTar = async (file: string, args: string[]) => {
      tarCalls.push({ file, args });
      return { stdout: "", stderr: "" };
    };
    await extractArchive("/tmp/a.tar.gz", "/tmp/out", { platform: "linux", execFn: recordTar });
    await extractArchive("/tmp/b.tar.bz2", "/tmp/out", { platform: "darwin", execFn: recordTar });
    await extractArchive("C:\\tmp\\c.tar.xz", "C:\\tmp\\out", {
      platform: "win32",
      execFn: recordTar,
    });
    expect(tarCalls).toEqual([
      { file: "tar", args: ["-xzf", "/tmp/a.tar.gz", "-C", "/tmp/out"] },
      { file: "tar", args: ["-xjf", "/tmp/b.tar.bz2", "-C", "/tmp/out"] },
      {
        file: expect.stringMatching(/^(?:tar|.*\\tar\.exe)$/i),
        args: ["-xJf", "C:\\tmp\\c.tar.xz", "-C", "C:\\tmp\\out"],
      },
    ]);
  });

  it("detectDownloadedArtifactFormat classifies archives and raw binaries by magic bytes first, then URL pathname fallback", () => {
    // Magic bytes work even when URL has no file extension (e.g., muse-code)
    const extlessUrl = "https://cdn.example.com/lookaside/muse/download/?token=abc#frag";
    expect(
      detectDownloadedArtifactFormat(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00]), extlessUrl),
    ).toBe("zip");
    expect(
      detectDownloadedArtifactFormat(new Uint8Array([0x1f, 0x8b, 0x08, 0x00]), extlessUrl),
    ).toBe("tar.gz");
    expect(
      detectDownloadedArtifactFormat(new Uint8Array([0x42, 0x5a, 0x68, 0x39]), extlessUrl),
    ).toBe("tar.bz2");
    expect(
      detectDownloadedArtifactFormat(
        new Uint8Array([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]),
        extlessUrl,
      ),
    ).toBe("tar.xz");

    // Raw executable magic bytes: Windows PE (MZ), Linux ELF, macOS Mach-O / Universal, Shebang
    expect(
      detectDownloadedArtifactFormat(
        new Uint8Array([0x4d, 0x5a, 0x90, 0x00]),
        "https://cdn.example.com/cli_windows_x64.exe",
      ),
    ).toBe("raw-binary");
    expect(
      detectDownloadedArtifactFormat(
        new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x02]),
        "https://gitlab.example.com/packages/duo-linux-x64",
      ),
    ).toBe("raw-binary");
    expect(
      detectDownloadedArtifactFormat(new Uint8Array([0xcf, 0xfa, 0xed, 0xfe]), extlessUrl),
    ).toBe("raw-binary");
    expect(
      detectDownloadedArtifactFormat(new Uint8Array([0xca, 0xfe, 0xba, 0xbe]), extlessUrl),
    ).toBe("raw-binary");
    expect(detectDownloadedArtifactFormat(Buffer.from("#!/usr/bin/env node\n"), extlessUrl)).toBe(
      "raw-binary",
    );

    // Extension & cmd-basename fallback when bytes have unknown header
    const unknown = new Uint8Array([0x00, 0x01, 0x02, 0x03]);
    expect(detectDownloadedArtifactFormat(unknown, "https://example.com/a.tar.bz2?dl=1#top")).toBe(
      "tar.bz2",
    );
    expect(detectDownloadedArtifactFormat(unknown, "https://example.com/a.tar.xz?dl=1")).toBe(
      "tar.xz",
    );
    expect(detectDownloadedArtifactFormat(unknown, "https://example.com/a.zip")).toBe("zip");
    expect(detectDownloadedArtifactFormat(unknown, "https://example.com/tool.exe")).toBe(
      "raw-binary",
    );
    expect(
      detectDownloadedArtifactFormat(
        unknown,
        "https://example.com/releases/sigit-linux-amd64",
        "./sigit-linux-amd64",
      ),
    ).toBe("raw-binary");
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

  it("handles status, drain with params, undrain, and shutdown commands over live IPC socket and cleans up on close", async () => {
    let drained = false;
    let lastDrainOpts: { exitWhenIdle?: boolean; restartOnExit?: boolean } | undefined;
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
        drain: (opts) => {
          drained = true;
          lastDrainOpts = opts;
          return { draining: true, activeRuns: 2, exiting: false };
        },
        undrain: () => {
          drained = false;
          return { draining: false, activeRuns: 2, exiting: false };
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

      const drainRes = await sendLocalControlCommand("node", tmpRoot, "drain", {
        params: { exitWhenIdle: false, restartOnExit: false },
      });
      expect(drainRes.reachable).toBe(true);
      if (drainRes.reachable) {
        expect(drainRes.response).toEqual({
          ok: true,
          data: { draining: true, activeRuns: 2, exiting: false },
        });
      }
      expect(drained).toBe(true);
      expect(lastDrainOpts).toEqual({ exitWhenIdle: false, restartOnExit: false });

      const undrainRes = await sendLocalControlCommand("node", tmpRoot, "undrain");
      expect(undrainRes.reachable).toBe(true);
      if (undrainRes.reachable) {
        expect(undrainRes.response).toEqual({
          ok: true,
          data: { draining: false, activeRuns: 2, exiting: false },
        });
      }
      expect(drained).toBe(false);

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

  it("VaelNodeServer.stop() resolves promptly even when an HTTP keep-alive socket is open", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-node-stop-keepalive-"));

    const server = new VaelNodeServer({
      nodeId: "node_keepalive_test",
      name: "keepalive-test",
      dataDir: tmpRoot,
      host: "127.0.0.1",
      port: 0,
      enableMockAgent: true,
    });
    const bound = await server.start();
    const agent = new http.Agent({ keepAlive: true, keepAliveMsecs: 30_000 });
    try {
      await new Promise<void>((resolve, reject) => {
        const req = http.get(`http://127.0.0.1:${bound.port}/health`, { agent }, (res) => {
          res.resume();
          res.once("end", () => resolve());
        });
        req.once("error", reject);
      });

      const startedAt = Date.now();
      await server.stop();
      const elapsedMs = Date.now() - startedAt;
      expect(elapsedMs).toBeLessThan(2_000);
    } finally {
      agent.destroy();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("uses authenticated loopback TCP + descriptor file on Windows and rejects unauthorized clients", async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-win-tcp-ipc-"));
    let shutdownRequested = false;
    try {
      const handle = await startLocalControlServer({
        kind: "node",
        dataDir: tmpRoot,
        platform: "win32",
        handlers: {
          status: () => ({
            kind: "node",
            pid: process.pid,
            activeRuns: 1,
            draining: false,
            mode: "join",
          }),
          shutdown: () => {
            shutdownRequested = true;
          },
        },
      });

      try {
        expect(handle.endpoint).toMatch(/^tcp:\/\/127\.0\.0\.1:\d+$/);
        expect(handle.descriptorPath).toBe(
          controlIpcDescriptorPath("node", tmpRoot, { platform: process.platform }),
        );

        const desc = await readLocalControlDescriptor("node", tmpRoot, {
          platform: process.platform,
        });
        expect(desc).not.toBeNull();
        expect(desc?.host).toBe("127.0.0.1");
        expect(desc?.token.length).toBe(64);

        // Unauthenticated raw TCP client must be rejected
        const unauthRes = await new Promise<string>((resolve, reject) => {
          const sock = net.createConnection(desc?.port ?? 0, "127.0.0.1");
          let buf = "";
          sock.once("connect", () => {
            sock.write(`${JSON.stringify({ action: "status", token: "0".repeat(64) })}\n`);
          });
          sock.on("data", (chunk) => {
            buf += chunk.toString("utf8");
          });
          sock.once("end", () => resolve(buf.trim()));
          sock.once("error", reject);
        });
        expect(JSON.parse(unauthRes)).toEqual({ ok: false, error: "Unauthorized" });

        // Authenticated client via sendLocalControlCommand succeeds
        const statusRes = await sendLocalControlCommand("node", tmpRoot, "status", {
          platform: "win32",
        });
        expect(statusRes.reachable).toBe(true);
        if (statusRes.reachable) {
          expect(statusRes.response.ok).toBe(true);
          expect(statusRes.response.data?.pid).toBe(process.pid);
        }

        const shutRes = await sendLocalControlCommand("node", tmpRoot, "shutdown", {
          platform: "win32",
        });
        expect(shutRes.reachable).toBe(true);
        await new Promise((r) => setTimeout(r, 20));
        expect(shutdownRequested).toBe(true);

        // Overwriting descriptor with a newer instance's token prevents old handle.close() from deleting it
        const newerDesc = {
          version: 1 as const,
          transport: "tcp" as const,
          host: "127.0.0.1" as const,
          port: 49999,
          token: "f".repeat(64),
          pid: process.pid + 1,
          startedAt: Date.now(),
        };
        if (handle.descriptorPath) {
          await writeFile(handle.descriptorPath, JSON.stringify(newerDesc), "utf8");
        }
      } finally {
        await handle.close();
      }

      const afterCloseDesc = await readLocalControlDescriptor("node", tmpRoot, {
        platform: process.platform,
      });
      expect(afterCloseDesc?.token).toBe("f".repeat(64));
    } finally {
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
