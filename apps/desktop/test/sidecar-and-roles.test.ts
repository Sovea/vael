import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createTestEnv } from "@sovea/electron-ipc-service/testing";
import { createTestRuntime } from "@sovea/mirel/testing";
import { BRAND } from "@vael/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DESKTOP_IPC_NAMESPACE,
  DESKTOP_MIREL_NAMESPACE,
  LAUNCHER_ORIGIN,
} from "../src/common/constants/window.js";
import type { DesktopIpcSchema } from "../src/common/ipc-schema.js";
import type { HubProbeResult } from "../src/common/types.js";
import { registerDesktopIpcHandlers } from "../src/main/ipc/index.js";
import {
  clearShellEnvCacheForTesting,
  parseNullDelimitedEnv,
  resolveSidecarChildEnv,
} from "../src/main/runtime/shell-env.js";
import { locateSidecarRuntime } from "../src/main/runtime/sidecar-locator.js";
import {
  assessHubVersionCompatibility,
  SidecarSupervisor,
  type SpawnLike,
} from "../src/main/runtime/sidecar-supervisor.js";
import { OriginAuthorizer } from "../src/main/security/origin-authorizer.js";
import { createDesktopStores, deriveDesktopRoleSummary } from "../src/main/stores/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class FakeChildProcess extends EventEmitter {
  pid = 42424;
  exitCode: number | null = null;
  killed = false;
  unreffed = false;

  unref() {
    this.unreffed = true;
    return this;
  }

  kill() {
    this.killed = true;
    this.exitCode = 0;
    this.emit("exit", 0, "SIGTERM");
    return true;
  }
}

afterEach(async () => {
  clearShellEnvCacheForTesting();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("shell-env and sidecar-locator", () => {
  it("parses macOS login-shell env and merges Homebrew/NVM PATH cleanly", async () => {
    expect(parseNullDelimitedEnv("PATH=/opt/nvm/bin:/usr/bin\0FOO=bar\0")).toEqual({
      PATH: "/opt/nvm/bin:/usr/bin",
      FOO: "bar",
    });

    const env = await resolveSidecarChildEnv({
      platform: "darwin",
      baseEnv: { PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" },
      bypassCache: true,
      execFileFn: async () => ({
        stdout:
          "PATH=/Users/dev/.nvm/versions/node/v24/bin:/opt/homebrew/bin\0HTTP_PROXY=http://127.0.0.1:7890\0SECRET_IGNORED=1\0",
        stderr: "",
      }),
    });

    expect(env.PATH).toContain("/Users/dev/.nvm/versions/node/v24/bin");
    expect(env.PATH).toContain("/opt/homebrew/bin");
    expect(env.HTTP_PROXY).toBe("http://127.0.0.1:7890");
    expect(env.SECRET_IGNORED).toBeUndefined();
  });

  it("merges Windows Git and Node fallback paths without clobbering existing PATH", async () => {
    const env = await resolveSidecarChildEnv({
      platform: "win32",
      baseEnv: {
        PATH: "C:\\CustomTools",
        ProgramFiles: "C:\\Program Files",
        APPDATA: "C:\\Users\\dev\\AppData\\Roaming",
        LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local",
      },
    });

    expect(env.PATH).toContain("C:\\CustomTools");
    expect(env.PATH).toContain("nodejs");
    expect(env.PATH).toContain("Git");
  });

  it("prefers bundled sidecar over monorepo fallback", async () => {
    const resourcesDir = await makeTempDir("vael-sidecar-res-");
    const nodeBin = path.join(resourcesDir, "sidecar", "node", "bin", "node");
    const vaelDist = path.join(resourcesDir, "sidecar", "vael", "dist");
    await mkdir(path.dirname(nodeBin), { recursive: true });
    await mkdir(vaelDist, { recursive: true });
    await writeFile(nodeBin, "", "utf8");
    await writeFile(path.join(vaelDist, "daemon.js"), "", "utf8");
    await writeFile(path.join(vaelDist, "node.js"), "", "utf8");
    await writeFile(
      path.join(resourcesDir, "sidecar", "vael", "package.json"),
      JSON.stringify({ version: "0.9.0" }),
      "utf8",
    );

    const located = locateSidecarRuntime({
      platform: "darwin",
      resourcesPath: resourcesDir,
    });
    expect(located.kind).toBe("bundled");
    expect(located.nodeBinaryPath).toBe(nodeBin);
    expect(located.bundledVersion).toBe("0.9.0");
  });
});

describe("version assessment, 4-quadrant role model, and SidecarSupervisor", () => {
  it("flags outdated external services and incompatible protocols accurately", () => {
    const baseProbe: HubProbeResult = {
      reachable: true,
      status: "ready",
      authRequired: false,
      authHint: null,
      url: "http://127.0.0.1:7420",
      resolvedUrl: "http://127.0.0.1:7420",
      redirectTarget: null,
      httpStatus: 200,
      latencyMs: 3,
      appVersion: "0.2.0",
      protocolVersion: 3,
      localNodeId: "node_mac_1",
      mode: "embedded",
      tlsEnabled: false,
      error: null,
    };

    expect(assessHubVersionCompatibility(baseProbe, "0.3.0")).toEqual({
      updateAvailable: true,
      incompatible: false,
      incompatibilityReason: null,
    });
    expect(assessHubVersionCompatibility(baseProbe, "0.2.0")).toEqual({
      updateAvailable: false,
      incompatible: false,
      incompatibilityReason: null,
    });
    expect(
      assessHubVersionCompatibility({ ...baseProbe, protocolVersion: 0 }, "0.3.0").incompatible,
    ).toBe(true);
  });

  it("derives all 4 Panel/Server/Node role summaries cleanly", () => {
    expect(
      deriveDesktopRoleSummary({
        localHubStatus: "managed",
        localHubMode: "embedded",
        localNodeStatus: "embedded_in_server",
      }),
    ).toBe("all-in-one");

    expect(
      deriveDesktopRoleSummary({
        localHubStatus: "managed",
        localHubMode: "hub-only",
        localNodeStatus: "idle",
      }),
    ).toBe("panel-server");

    expect(
      deriveDesktopRoleSummary({
        localHubStatus: "unavailable",
        localHubMode: null,
        localNodeStatus: "managed",
      }),
    ).toBe("panel-node");

    expect(
      deriveDesktopRoleSummary({
        localHubStatus: "unavailable",
        localHubMode: null,
        localNodeStatus: "idle",
      }),
    ).toBe("panel-only");
  });

  it("manages server startup, anti-duplicate local node guard, remote auto-join, and quit keep-alive", async () => {
    const daemonDataDir = await makeTempDir("vael-sup-daemon-");
    const nodeDataDir = await makeTempDir("vael-sup-node-");
    const spawnCalls: Array<{ bin: string; args: readonly string[] }> = [];
    const children: FakeChildProcess[] = [];

    const fakeSpawn = ((bin: string, args: readonly string[]) => {
      spawnCalls.push({ bin, args: [...args] });
      const child = new FakeChildProcess();
      children.push(child);
      return child as unknown as ChildProcess;
    }) as unknown as SpawnLike;

    let localHubLive = false;
    const localHubUrl = `http://127.0.0.1:${BRAND.defaultHubPort}`;
    const supervisor = new SidecarSupervisor({
      sidecar: {
        kind: "bundled",
        nodeBinaryPath: "/opt/vael/node",
        daemonEntryPath: "/opt/vael/dist/daemon.js",
        nodeEntryPath: "/opt/vael/dist/node.js",
        cliEntryPath: "/opt/vael/dist/cli.js",
        bundledVersion: "0.5.0",
      },
      platform: "darwin",
      defaultDaemonDataDir: daemonDataDir,
      defaultNodeDataDir: nodeDataDir,
      spawnFn: fakeSpawn,
      resolveEnvFn: async () => ({ PATH: "/usr/bin" }),
      probeLocalFn: async () => ({
        reachable: localHubLive,
        status: localHubLive ? "ready" : "unreachable",
        authRequired: false,
        authHint: null,
        url: localHubUrl,
        resolvedUrl: localHubUrl,
        redirectTarget: null,
        httpStatus: localHubLive ? 200 : null,
        latencyMs: localHubLive ? 4 : null,
        appVersion: localHubLive ? "0.5.0" : null,
        protocolVersion: localHubLive ? 3 : null,
        localNodeId: localHubLive ? "node_local_host_1111" : null,
        mode: localHubLive ? "embedded" : null,
        tlsEnabled: false,
        error: localHubLive ? null : "ECONNREFUSED",
      }),
      probeHubFn: async (url) => {
        if (url === localHubUrl) {
          localHubLive = true;
          return {
            reachable: true,
            status: "ready",
            authRequired: false,
            authHint: null,
            url,
            resolvedUrl: url,
            redirectTarget: null,
            httpStatus: 200,
            latencyMs: 5,
            appVersion: "0.5.0",
            protocolVersion: 3,
            localNodeId: "node_local_host_1111",
            mode: "embedded",
            tlsEnabled: false,
            error: null,
          };
        }
        return {
          reachable: true,
          status: "ready",
          authRequired: false,
          authHint: null,
          url,
          resolvedUrl: url,
          redirectTarget: null,
          httpStatus: 200,
          latencyMs: 9,
          appVersion: "0.5.0",
          protocolVersion: 3,
          localNodeId: "node_macmini_2222",
          mode: "embedded",
          tlsEnabled: true,
          error: null,
        };
      },
      fetchFn: async (input) => {
        const url = String(input);
        if (url.endsWith("/api/nodes/pairing-codes")) {
          return new Response(JSON.stringify({ pairingCode: { code: "ABCD-EFGH-IJKL" } }), {
            status: 201,
          });
        }
        if (url.endsWith("/api/nodes/pair-exchange")) {
          return new Response(
            JSON.stringify({ nodeId: "node_desktop_9999", nodeToken: "vael_tok_node_secret" }),
            { status: 200 },
          );
        }
        return new Response("not found", { status: 404 });
      },
    });

    // 1. Start local managed Hub (embedded)
    const serverInfo = await supervisor.startManagedServer({
      includeLocalNode: true,
      keepAliveOnQuit: true,
    });
    expect(serverInfo.mode).toBe("embedded");
    expect(serverInfo.localNodeId).toBe("node_local_host_1111");
    expect(spawnCalls[0]?.args).not.toContain("--no-local-node");

    // 2. Anti-duplicate guard blocks starting standalone node against local embedded Hub
    await expect(supervisor.startManagedNodeForHub({ hubUrl: localHubUrl })).rejects.toThrow(
      /already includes an embedded execution node/,
    );

    // 3. One-click remote Hub auto-join mints code, exchanges token, spawns vael-node --mode join
    const nodeInfo = await supervisor.startManagedNodeForHub({
      hubUrl: "https://mac-mini.ts.net",
      keepAliveOnQuit: true,
    });
    expect(nodeInfo.nodeId).toBe("node_desktop_9999");
    expect(nodeInfo.hubWsUrl).toBe("wss://mac-mini.ts.net/ws/node");
    const nodeSpawn = spawnCalls[1];
    expect(nodeSpawn?.args).toContain("--mode");
    expect(nodeSpawn?.args).toContain("join");
    expect(nodeSpawn?.args).toContain("vael_tok_node_secret");

    // 4. Keep-alive on quit unrefs both children without killing them
    await supervisor.shutdownOnAppQuit(true);
    expect(children[0]?.unreffed).toBe(true);
    expect(children[1]?.unreffed).toBe(true);
    expect(children[0]?.killed).toBe(false);
  });

  it("updates Mirel runtime store across IPC start/stop/upgrade/node lifecycle", async () => {
    const authorizer = new OriginAuthorizer({
      getTrustedHubOrigins: () => new Set(["http://127.0.0.1:7420", "https://mac-mini.ts.net"]),
    });
    const mirelTest = createTestRuntime({
      namespace: DESKTOP_MIREL_NAMESPACE,
      authorize: (ctx) => authorizer.authorizeMirel(ctx),
    });
    const stores = createDesktopStores({
      runtime: mirelTest.runtime,
      sidecarKind: "bundled",
      bundledVersion: "0.6.0",
    });

    const ipcEnv = createTestEnv();
    const launcherWin = ipcEnv.createWindow();
    (launcherWin.webContents.mainFrame as { url: string }).url = `${LAUNCHER_ORIGIN}/index.html`;
    launcherWin.navigate(`${LAUNCHER_ORIGIN}/index.html`);

    const ipc = ipcEnv.createMainService<DesktopIpcSchema>({
      namespace: DESKTOP_IPC_NAMESPACE,
      authorize: (ctx) => authorizer.authorizeIpc(ctx),
      resolveTarget: { workspace: () => launcherWin.id },
      resolveScope: { all: () => [launcherWin.id], hub: () => [] },
    });

    const upgradeSpy = vi.fn(async () => ({ ok: true, message: "Upgraded to 0.6.0" }));
    let externalVersion = "0.4.0";

    registerDesktopIpcHandlers({
      ipc,
      stores,
      probeHub: async (url) => ({
        reachable: true,
        status: "ready",
        authRequired: false,
        authHint: null,
        url,
        resolvedUrl: url,
        redirectTarget: null,
        httpStatus: 200,
        latencyMs: 5,
        appVersion: "0.6.0",
        protocolVersion: 3,
        localNodeId: "node_remote_1",
        mode: "embedded",
        tlsEnabled: true,
        error: null,
      }),
      probeLocal: async () => ({
        reachable: true,
        status: "ready",
        authRequired: false,
        authHint: null,
        url: "http://127.0.0.1:7420",
        resolvedUrl: "http://127.0.0.1:7420",
        redirectTarget: null,
        httpStatus: 200,
        latencyMs: 2,
        appVersion: externalVersion,
        protocolVersion: 3,
        localNodeId: "node_local_1",
        mode: "embedded",
        tlsEnabled: false,
        error: null,
      }),
      upgradeLocalService: async () => {
        externalVersion = "0.6.0";
        return upgradeSpy();
      },
      startLocalHub: async ({ includeLocalNode }) => ({
        pid: 1234,
        url: "http://127.0.0.1:7420",
        mode: includeLocalNode ? "embedded" : "hub-only",
        appVersion: "0.6.0",
        localNodeId: includeLocalNode ? "node_local_1" : null,
      }),
      stopLocalHub: async () => {},
      enableLocalNodeForHub: async (hub) => ({
        pid: 5678,
        nodeId: "node_macbook_1",
        hubUrl: hub.url,
        hubWsUrl: "wss://mac-mini.ts.net/ws/node",
      }),
      disableLocalNode: async () => {},
      connectWindowToHub: async () => {},
      openLauncherInWindow: async () => {},
      getWindowChromeState: () => ({
        insetLeft: 0,
        insetRight: 0,
        insetTop: 0,
        isFullscreen: false,
        isFocused: true,
      }),
      openExternalUrl: async () => {},
      showNotification: async () => {},
      setBadgeCount: async () => {},
    });

    const preload = launcherWin.createPreloadService<DesktopIpcSchema, "workspace">({
      namespace: DESKTOP_IPC_NAMESPACE,
    });

    // External older local service detected -> flags updateAvailable
    await preload.invoke("admin:probeLocalHub");
    expect(stores.runtimeStore.getState().localHubStatus).toBe("attached");
    expect(stores.runtimeStore.getState().localHubUpdateAvailable).toBe(true);
    expect(stores.runtimeStore.getState().roleSummary).toBe("all-in-one");

    // Upgrade clears updateAvailable flag
    const upg = await preload.invoke("admin:upgradeLocalService");
    expect(upg.ok).toBe(true);
    expect(stores.runtimeStore.getState().localHubVersion).toBe("0.6.0");
    expect(stores.runtimeStore.getState().localHubUpdateAvailable).toBe(false);

    // Stop local hub & mount as standalone node on remote Hub -> transitions to panel-node
    await preload.invoke("admin:stopLocalHub");
    expect(stores.runtimeStore.getState().roleSummary).toBe("panel-only");

    const remote = await preload.invoke("admin:addHub", {
      label: "Mac mini",
      url: "https://mac-mini.ts.net",
    });
    await preload.invoke("admin:enableLocalNodeForHub", { hubId: remote.id });
    expect(stores.runtimeStore.getState().localNodeStatus).toBe("managed");
    expect(stores.runtimeStore.getState().roleSummary).toBe("panel-node");

    await preload.invoke("admin:disableLocalNode");
    expect(stores.runtimeStore.getState().roleSummary).toBe("panel-only");

    ipc.dispose();
    mirelTest.dispose();
  });
});
