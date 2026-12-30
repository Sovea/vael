import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { NodeRpcSession } from "../src/node-rpc-session.js";
import {
  buildDetachedUpdaterHelperScript,
  buildUpdateProcessEnv,
  parseRestartCliJsonOutput,
  queryLatestPackageVersion,
  resolveUpdateProcessEnv,
} from "../src/package-update.js";
import {
  isStrippedPosixEnv,
  parseSentinelEnvOutput,
  probeLoginShellEnv,
  resolveManagedServiceEnv,
} from "../src/platform/toolchain-env.js";

describe("Unified toolchain environment & registry update resolution", () => {
  it("parses sentinel-framed null-delimited login-shell output ignoring MOTD noise and secrets", () => {
    const raw = [
      "Welcome to zsh! (MOTD banner noise)",
      "__VAEL_ENV_START__",
      [
        "PATH=/Users/alice/.volta/bin:/Users/alice/Library/pnpm:/opt/homebrew/bin:/usr/bin",
        "PNPM_HOME=/Users/alice/Library/pnpm",
        "VOLTA_HOME=/Users/alice/.volta",
        "XDG_DATA_HOME=/Users/alice/.local/share",
        "VAEL_AUTH_TOKEN=vael_secret_must_be_dropped",
        "OPENAI_API_KEY=sk-must-be-dropped",
        "AWS_SECRET_ACCESS_KEY=aws-secret",
      ].join("\0"),
      "__VAEL_ENV_END__",
      "trailing noise",
    ].join("");

    const parsed = parseSentinelEnvOutput(raw);
    expect(parsed).toEqual({
      PATH: "/Users/alice/.volta/bin:/Users/alice/Library/pnpm:/opt/homebrew/bin:/usr/bin",
      XDG_DATA_HOME: "/Users/alice/.local/share",
      PNPM_HOME: "/Users/alice/Library/pnpm",
      VOLTA_HOME: "/Users/alice/.volta",
    });
    expect(parsed.VAEL_AUTH_TOKEN).toBeUndefined();
    expect(parsed.OPENAI_API_KEY).toBeUndefined();
    expect(parsed.AWS_SECRET_ACCESS_KEY).toBeUndefined();
  });

  it("detects stripped POSIX service environments and skips probing in rich user shells or Windows", async () => {
    expect(
      isStrippedPosixEnv(
        { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
        "/opt/homebrew/bin/node",
        "darwin",
      ),
    ).toBe(true);
    expect(
      isStrippedPosixEnv(
        { PATH: "/usr/local/bin:/usr/bin:/bin" },
        "/home/alice/.nvm/versions/node/v24.0.0/bin/node",
        "linux",
      ),
    ).toBe(true);
    expect(
      isStrippedPosixEnv(
        {
          PATH: "/home/alice/.nvm/versions/node/v24.0.0/bin:/home/alice/.local/share/pnpm:/usr/bin",
        },
        "/home/alice/.nvm/versions/node/v24.0.0/bin/node",
        "linux",
      ),
    ).toBe(false);
    expect(
      isStrippedPosixEnv({ Path: "C:\\Windows\\System32" }, "C:\\node\\node.exe", "win32"),
    ).toBe(false);

    // Rich shell -> probeLoginShell is never invoked
    let probeCalls = 0;
    const richEnv = await resolveManagedServiceEnv({
      nodeExecutable: "/Users/alice/.nvm/versions/node/v24.0.0/bin/node",
      platform: "darwin",
      baseEnv: {
        PATH: "/Users/alice/.nvm/versions/node/v24.0.0/bin:/opt/homebrew/bin:/usr/bin:/bin",
        PNPM_HOME: "/Users/alice/Library/pnpm",
        VAEL_AUTH_TOKEN: "secret",
      },
      probeLoginShell: async () => {
        probeCalls += 1;
        return { PATH: "/should/not/be/called" };
      },
    });
    expect(probeCalls).toBe(0);
    expect(richEnv.PNPM_HOME).toBe("/Users/alice/Library/pnpm");
    expect(richEnv.VAEL_AUTH_TOKEN).toBeUndefined();

    // Stripped launchd env -> self-heals via one-shot login shell probe
    const healed = await resolveManagedServiceEnv({
      nodeExecutable: "/opt/homebrew/bin/node",
      platform: "darwin",
      baseEnv: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
      probeLoginShell: async () => {
        probeCalls += 1;
        return {
          PATH: "/Users/alice/Library/pnpm:/Users/alice/.volta/bin:/opt/homebrew/bin:/usr/bin:/bin",
          PNPM_HOME: "/Users/alice/Library/pnpm",
          VOLTA_HOME: "/Users/alice/.volta",
          OPENAI_API_KEY: "sk-must-not-leak",
        };
      },
    });
    expect(probeCalls).toBe(1);
    expect(healed.PNPM_HOME).toBe("/Users/alice/Library/pnpm");
    expect(healed.VOLTA_HOME).toBe("/Users/alice/.volta");
    expect(healed.OPENAI_API_KEY).toBeUndefined();
    expect(healed.PATH?.split(":")).toEqual([
      "/opt/homebrew/bin",
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
      "/Users/alice/Library/pnpm",
      "/Users/alice/.volta/bin",
    ]);
  });

  it("probeLoginShellEnv selects appropriate flags for POSIX and fish shells", async () => {
    const invocations: Array<{ shell: string; args: string[] }> = [];
    const res = await probeLoginShellEnv({
      platform: "darwin",
      env: { SHELL: "/opt/homebrew/bin/fish" },
      runShell: async (shell, args) => {
        invocations.push({ shell, args });
        return "__VAEL_ENV_START__PATH=/opt/homebrew/bin:/usr/bin\0PNPM_HOME=/Users/a/Library/pnpm__VAEL_ENV_END__";
      },
    });
    expect(invocations[0]?.shell).toBe("/opt/homebrew/bin/fish");
    expect(invocations[0]?.args[0]).toBe("-lc");
    expect(res).toEqual({
      PATH: "/opt/homebrew/bin:/usr/bin",
      PNPM_HOME: "/Users/a/Library/pnpm",
    });
  });

  it("preserves Windows Path casing, proxy modes, and login-shell fallback in update env", async () => {
    const winEnv = buildUpdateProcessEnv(
      { Path: "C:\\Windows\\System32;C:\\Program Files\\nodejs\\" },
      undefined,
      {
        platform: "win32",
        execPath: "C:\\Program Files\\nodejs\\node.exe",
        extraToolchainEnv: null,
      },
    );
    expect(winEnv.PATH).toBeUndefined();
    expect(winEnv.Path).toBe("C:\\Program Files\\nodejs;C:\\Windows\\System32");

    const custom = await resolveUpdateProcessEnv(
      { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
      { mode: "custom", url: "http://proxy.corp:8080", noProxy: "registry.corp" },
      {
        platform: "darwin",
        execPath: "/opt/node/bin/node",
        probeLoginShell: async () => ({
          PATH: "/Users/alice/Library/pnpm:/opt/node/bin:/usr/bin",
          PNPM_HOME: "/Users/alice/Library/pnpm",
        }),
      },
    );
    expect(custom.PNPM_HOME).toBe("/Users/alice/Library/pnpm");
    expect(custom.PATH).toContain("/opt/node/bin");
    expect(custom.PATH).toContain("/Users/alice/Library/pnpm");
    expect(custom.HTTPS_PROXY).toBe("http://proxy.corp:8080");
    expect(custom.NO_PROXY).toContain("registry.corp");

    const direct = buildUpdateProcessEnv(
      { PATH: "/usr/bin", HTTPS_PROXY: "http://127.0.0.1:7890" },
      { mode: "direct", url: null, noProxy: null },
      { platform: "linux", execPath: "/opt/node/bin/node", extraToolchainEnv: null },
    );
    expect(direct.HTTPS_PROXY).toBeUndefined();
    expect(direct.PATH).toContain("/opt/node/bin");
  });

  it("queryLatestPackageVersion uses direct registry HTTP first (zero subprocess) and falls back to CLI on 401/403", async () => {
    let execCalled = false;
    const directLatest = await queryLatestPackageVersion({
      packageName: "@vael/cli",
      registryUrl: "https://registry.npmjs.org/",
      updateStrategy: "pnpm",
      fetchFn: async (url) => {
        expect(url).toBe("https://registry.npmjs.org/@vael%2Fcli");
        return new Response(JSON.stringify({ "dist-tags": { latest: "0.9.5" } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
      execFileFn: async () => {
        execCalled = true;
        return { stdout: "", stderr: "" };
      },
    });
    expect(directLatest).toBe("0.9.5");
    expect(execCalled).toBe(false);

    // Private registry returning 401 -> falls back cleanly to local package manager CLI
    const fallbackLatest = await queryLatestPackageVersion({
      packageName: "@corp/vael",
      registryUrl: "https://npm.corp.internal",
      updateStrategy: "pnpm",
      fetchFn: async () => new Response("Unauthorized", { status: 401 }),
      probeLoginShell: async () => ({
        PATH: "/opt/homebrew/bin:/usr/bin",
        PNPM_HOME: "/Users/alice/Library/pnpm",
      }),
      execFileFn: async (file, args) => {
        execCalled = true;
        expect(file).toBe(process.platform === "win32" ? "pnpm.cmd" : "pnpm");
        expect(args).toContain("view");
        return { stdout: JSON.stringify({ latest: "1.2.3" }), stderr: "" };
      },
    });
    expect(execCalled).toBe(true);
    expect(fallbackLatest).toBe("1.2.3");

    // Prerelease install tracks dist-tags.next when newer than dist-tags.latest
    const prereleaseLatest = await queryLatestPackageVersion({
      packageName: "@sovea/vael",
      registryUrl: "https://registry.npmjs.org/",
      updateStrategy: "npm",
      currentVersion: "0.1.0-alpha.0",
      fetchFn: async () =>
        new Response(
          JSON.stringify({ "dist-tags": { latest: "0.0.1-stage.0", next: "0.1.0-alpha.1" } }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          },
        ),
    });
    expect(prereleaseLatest).toBe("0.1.0-alpha.1");
  });

  it("validates structured JSON restart output and rejects silent empty exit-0 no-ops", () => {
    expect(
      parseRestartCliJsonOutput(
        JSON.stringify({
          restarted: true,
          pid: 4321,
          appVersion: "0.2.0-beta.8",
          ready: true,
          backend: "windows-task",
        }),
        "node restart",
      ),
    ).toEqual({
      restarted: true,
      pid: 4321,
      appVersion: "0.2.0-beta.8",
      ready: true,
      backend: "windows-task",
    });

    // Tolerates leading log lines before trailing JSON object
    expect(
      parseRestartCliJsonOutput(
        'Draining vael-node...\n{\n  "restarted": true,\n  "pid": 99,\n  "appVersion": "0.3.0",\n  "ready": true\n}\n',
        "node restart",
      ),
    ).toEqual({
      restarted: true,
      pid: 99,
      appVersion: "0.3.0",
      ready: true,
      backend: null,
    });

    expect(() => parseRestartCliJsonOutput("", "node restart")).toThrow(/produced no output/);
    expect(() => parseRestartCliJsonOutput("   \n", "node restart")).toThrow(/produced no output/);
    expect(() => parseRestartCliJsonOutput("plain text", "node restart")).toThrow(
      /did not return valid JSON/,
    );
    expect(() =>
      parseRestartCliJsonOutput(JSON.stringify({ restarted: false }), "node restart"),
    ).toThrow(/did not confirm restart/);
  });

  it("generates detached updater script with --json verification, undrain recovery, and co-located node restart", () => {
    const script = buildDetachedUpdaterHelperScript({
      kind: "daemon",
      packageName: "@sovea/vael",
      targetVersion: "beta",
      registryUrl: "https://registry.npmjs.org",
      updateStrategy: "pnpm",
      dataDir: "/tmp/vael-daemon",
      coLocatedNodeDataDir: "/tmp/vael-node",
      childEnv: { PATH: "/usr/local/bin:/usr/bin" },
      platform: "linux",
    });

    expect(script).toContain('"--json"');
    expect(script).toContain('"restart"');
    expect(script).toContain('"--wait-idle"');
    expect(script).toContain('"undrain"');
    expect(script).toContain("parseRestartJson");
    expect(script).toContain("restart-co-located-node");
  });

  it("clears node draining state via self-update watchdog when updater fails to restart process", async () => {
    const dataDir = mkdtempSync(path.join(os.tmpdir(), "vael-node-watchdog-"));
    const session = new NodeRpcSession({
      nodeId: "node_watchdog",
      name: "Watchdog Node",
      dataDir,
      selfUpdateWatchdogMs: 40,
      spawnUpdaterFn: () => {
        // Simulate detached updater that fails silently without restarting the node
      },
    });
    // Override runtime strategy so self-update schedules instead of returning unsupported
    session.descriptor.updateStrategy = "pnpm";

    try {
      const res = await (
        session as unknown as {
          handleSelfUpdate: (input: {
            targetVersion: string;
            waitForIdle: boolean;
          }) => Promise<{ status: string }>;
        }
      ).handleSelfUpdate({ targetVersion: "beta", waitForIdle: false });

      expect(res.status).toBe("scheduled");
      expect(session.isDraining()).toBe(true);

      await new Promise((r) => setTimeout(r, 90));
      expect(session.isDraining()).toBe(false);
    } finally {
      await session.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
