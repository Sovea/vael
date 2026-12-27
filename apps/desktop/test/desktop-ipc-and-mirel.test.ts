import { createTestEnv } from "@sovea/electron-ipc-service/testing";
import { createTestRuntime } from "@sovea/mirel/testing";
import { describe, expect, it, vi } from "vitest";
import {
  DESKTOP_IPC_NAMESPACE,
  DESKTOP_MIREL_NAMESPACE,
  LAUNCHER_ORIGIN,
} from "../src/common/constants/window.js";
import type { DesktopIpcSchema } from "../src/common/ipc-schema.js";
import {
  DESKTOP_HUBS_STORE_NAME,
  DESKTOP_PREFS_STORE_NAME,
  DESKTOP_RUNTIME_STORE_NAME,
  type DesktopHubsStoreContract,
  type DesktopPrefsStoreContract,
  type DesktopRuntimeStoreContract,
} from "../src/common/store-contracts.js";
import type { DesktopHubEntry, HubProbeResult } from "../src/common/types.js";
import { extractOrigin } from "../src/common/utils/window.js";
import { applyLocalProbeToStores, registerDesktopIpcHandlers } from "../src/main/ipc/index.js";
import { OriginAuthorizer } from "../src/main/security/origin-authorizer.js";
import { createDesktopStores } from "../src/main/stores/index.js";

function makeReachableProbe(url: string, version = "0.2.0"): HubProbeResult {
  return {
    reachable: true,
    status: "ready",
    authRequired: false,
    authHint: null,
    url,
    resolvedUrl: url,
    redirectTarget: null,
    httpStatus: 200,
    latencyMs: 6,
    appVersion: version,
    protocolVersion: 3,
    localNodeId: "node_macbook_abcd1234",
    mode: "embedded",
    tlsEnabled: url.startsWith("https://"),
    error: null,
  };
}

function navigateTestWindow(
  win: ReturnType<ReturnType<typeof createTestEnv>["createWindow"]>,
  url: string,
): void {
  // Workaround for @sovea/electron-ipc-service@0.2.0-beta.0 testing harness:
  // `TestWindow.navigate(url)` emits `did-start-navigation` without updating `mainFrame.url`.
  (win.webContents.mainFrame as { url: string }).url = url;
  win.navigate(url);
}

describe("Desktop IPC + Mirel integration (Electron-free harness)", () => {
  it("enforces Launcher vs Hub vs Untrusted boundaries across both electron-ipc-service and mirel", async () => {
    const persistedSnapshots: Array<{ hubs: DesktopHubEntry[] }> = [];
    let storesRef: ReturnType<typeof createDesktopStores> | null = null;

    const authorizer = new OriginAuthorizer({
      getTrustedHubOrigins: () => {
        const origins = new Set<string>();
        for (const hub of storesRef?.hubsStore.getState().hubs ?? []) {
          const origin = extractOrigin(hub.url);
          if (origin) origins.add(origin);
        }
        return origins;
      },
    });

    // 1. Wire real Mirel test runtime
    const mirelTest = createTestRuntime({
      namespace: DESKTOP_MIREL_NAMESPACE,
      authorize: (ctx) => authorizer.authorizeMirel(ctx),
    });

    const stores = createDesktopStores({
      runtime: mirelTest.runtime,
      onPersist: (snapshot) => {
        persistedSnapshots.push({ hubs: snapshot.hubs });
      },
    });
    storesRef = stores;

    // 2. Wire real electron-ipc-service test environment
    const ipcEnv = createTestEnv();
    const launcherWin = ipcEnv.createWindow();
    const hubWin = ipcEnv.createWindow();
    const evilWin = ipcEnv.createWindow();

    navigateTestWindow(launcherWin, `${LAUNCHER_ORIGIN}/index.html`);
    navigateTestWindow(hubWin, "http://127.0.0.1:7420/?task=tsk_1");
    navigateTestWindow(evilWin, "https://evil.example/phish");

    const ipc = ipcEnv.createMainService<DesktopIpcSchema>({
      namespace: DESKTOP_IPC_NAMESPACE,
      authorize: (ctx) => authorizer.authorizeIpc(ctx),
      resolveTarget: {
        workspace: (key) => {
          if (key === "launcher") return launcherWin.id;
          if (key === "hub") return hubWin.id;
          return undefined;
        },
      },
      resolveScope: {
        all: () => [launcherWin.id, hubWin.id],
        hub: () => [hubWin.id],
      },
    });

    const connectedLog: Array<{ webContentsId: number; url: string }> = [];
    const openedExternal: string[] = [];
    const notifications: Array<{ title: string; taskId?: string }> = [];
    const badgeCounts: number[] = [];

    registerDesktopIpcHandlers({
      ipc,
      stores,
      probeHub: vi.fn(async (url) => makeReachableProbe(url)),
      probeLocal: vi.fn(async () => makeReachableProbe("http://127.0.0.1:7420", "0.3.0")),
      connectWindowToHub: async (webContentsId, hub) => {
        connectedLog.push({ webContentsId, url: hub.url });
      },
      openLauncherInWindow: async () => {},
      getWindowChromeState: () => ({
        insetLeft: 78,
        insetRight: 0,
        insetTop: 0,
        isFullscreen: false,
        isFocused: true,
      }),
      openExternalUrl: async (url) => {
        openedExternal.push(url);
      },
      showNotification: async (_wcId, input) => {
        notifications.push({ title: input.title, taskId: input.taskId });
      },
      setBadgeCount: async (count) => {
        badgeCounts.push(count);
      },
    });

    const launcherPreload = launcherWin.createPreloadService<DesktopIpcSchema, "workspace">({
      namespace: DESKTOP_IPC_NAMESPACE,
    });
    const hubPreload = hubWin.createPreloadService<DesktopIpcSchema, "workspace">({
      namespace: DESKTOP_IPC_NAMESPACE,
    });
    const evilPreload = evilWin.createPreloadService<DesktopIpcSchema, "workspace">({
      namespace: DESKTOP_IPC_NAMESPACE,
    });

    // --- Launcher: Mirel store sync + Admin IPC ---
    const launcherMirelWin = mirelTest.createWindow({ url: `${LAUNCHER_ORIGIN}/index.html` });
    const hubsClient =
      launcherMirelWin.createStore<DesktopHubsStoreContract>(DESKTOP_HUBS_STORE_NAME);
    const runtimeClient = launcherMirelWin.createStore<DesktopRuntimeStoreContract>(
      DESKTOP_RUNTIME_STORE_NAME,
    );
    const prefsClient =
      launcherMirelWin.createStore<DesktopPrefsStoreContract>(DESKTOP_PREFS_STORE_NAME);
    const unsubHubs = hubsClient.subscribe(() => {});
    const unsubRuntime = runtimeClient.subscribe(() => {});
    const unsubPrefs = prefsClient.subscribe(() => {});

    await Promise.all([hubsClient.ready(), runtimeClient.ready(), prefsClient.ready()]);

    const localProbe = await launcherPreload.invoke("admin:probeLocalHub");
    expect(localProbe.reachable).toBe(true);
    expect(localProbe.localNodeId).toBe("node_macbook_abcd1234");
    expect(stores.runtimeStore.getState().localHubStatus).toBe("attached");

    const added = await launcherPreload.invoke("admin:addHub", {
      label: "Mac mini",
      url: "https://mac-mini.ts.net/",
    });
    expect(added.url).toBe("https://mac-mini.ts.net");
    expect(persistedSnapshots.length).toBeGreaterThan(0);

    await launcherPreload.invoke("admin:connectHub", added.id);
    expect(connectedLog).toEqual([
      { webContentsId: launcherWin.id, url: "https://mac-mini.ts.net" },
    ]);

    // Launcher can mutate Desktop Prefs via Mirel
    const updatedPrefs = await prefsClient.actions.updatePrefs({ closeToTray: false });
    expect(updatedPrefs.closeToTray).toBe(false);
    expect(stores.prefsStore.getState().closeToTray).toBe(false);

    // --- Trusted Hub window: narrow HostBridge allowed, admin IPC & Mirel forbidden ---
    const chrome = await hubPreload.invoke("host:getChromeState");
    expect(chrome.insetLeft).toBe(78);

    await hubPreload.invoke("host:notify", {
      title: "Approval needed",
      body: "Run tests",
      taskId: "tsk_42",
    });
    expect(notifications).toEqual([{ title: "Approval needed", taskId: "tsk_42" }]);

    await hubPreload.invoke("host:setBadgeCount", 4);
    expect(badgeCounts).toEqual([4]);

    await hubPreload.invoke("host:openExternalUrl", "https://github.com/Sovea/Vael");
    expect(openedExternal).toEqual(["https://github.com/Sovea/Vael"]);

    await expect(hubPreload.invoke("host:openExternalUrl", "javascript:alert(1)")).rejects.toThrow(
      /Blocked/,
    );

    await expect(
      hubPreload.invoke("admin:addHub", { label: "Rogue", url: "https://rogue.example" }),
    ).rejects.toThrow();

    // Hub origin cannot subscribe to Mirel desktop stores
    const hubMirelWin = mirelTest.createWindow({ url: "http://127.0.0.1:7420/" });
    const hubMirelPrefs =
      hubMirelWin.createStore<DesktopPrefsStoreContract>(DESKTOP_PREFS_STORE_NAME);
    await expect(hubMirelPrefs.actions.updatePrefs({ closeToTray: true })).rejects.toThrow();

    // --- Main-to-Hub window routing works for focusTask and lifecycleChanged ---
    const focusedTasks: string[] = [];
    hubPreload.on("focusTask", (_ctx, taskId) => {
      focusedTasks.push(taskId);
    });
    ipc.to("workspace", "hub").send("focusTask", "tsk_99");

    const lifecycleEvents: string[] = [];
    hubPreload.on("lifecycleChanged", (_ctx, event) => {
      lifecycleEvents.push(event.type);
    });
    ipc.broadcast("lifecycleChanged", { type: "resume" });
    await new Promise((r) => setTimeout(r, 0));
    expect(focusedTasks).toEqual(["tsk_99"]);
    expect(lifecycleEvents).toEqual(["resume"]);

    // --- Untrusted origin: all IPC blocked ---
    await expect(evilPreload.invoke("host:getChromeState")).rejects.toThrow();
    await expect(evilPreload.invoke("admin:probeLocalHub")).rejects.toThrow();

    // --- Cross-origin navigation revokes Launcher admin IPC ---
    navigateTestWindow(launcherWin, "http://127.0.0.1:7420/");
    await expect(launcherPreload.invoke("admin:removeHub", added.id)).rejects.toThrow();

    unsubHubs();
    unsubRuntime();
    unsubPrefs();
    ipc.dispose();
    mirelTest.dispose();
  });

  it("keeps runtimeStore.lastError null when local Hub is simply not running on startup", () => {
    const mirelTest = createTestRuntime({
      namespace: DESKTOP_MIREL_NAMESPACE,
    });
    const stores = createDesktopStores({
      runtime: mirelTest.runtime,
      onPersist: () => {},
    });

    applyLocalProbeToStores(
      stores,
      {
        reachable: false,
        status: "unreachable",
        authRequired: false,
        authHint: null,
        url: "http://127.0.0.1:7420",
        resolvedUrl: "http://127.0.0.1:7420",
        redirectTarget: null,
        httpStatus: null,
        latencyMs: null,
        appVersion: null,
        protocolVersion: null,
        localNodeId: null,
        mode: null,
        tlsEnabled: false,
        error: "fetch failed",
      },
      null,
      null,
    );

    const state = stores.runtimeStore.getState();
    expect(state.localHubStatus).toBe("unavailable");
    expect(state.lastError).toBeNull();

    mirelTest.dispose();
  });

  it("triggers isolated AuthWindow on auth_required connect, updates transport headers, and supports host:reauthenticate", async () => {
    const authorizer = new OriginAuthorizer({
      getTrustedHubOrigins: () => new Set(["https://vael-cael.sovea.top"]),
    });
    const mirelTest = createTestRuntime({
      namespace: DESKTOP_MIREL_NAMESPACE,
      authorize: (ctx) => authorizer.authorizeMirel(ctx),
    });
    const stores = createDesktopStores({
      runtime: mirelTest.runtime,
      onPersist: () => {},
    });

    const ipcEnv = createTestEnv();
    const launcherWin = ipcEnv.createWindow();
    const hubWin = ipcEnv.createWindow();
    navigateTestWindow(launcherWin, `${LAUNCHER_ORIGIN}/index.html`);
    navigateTestWindow(hubWin, "https://vael-cael.sovea.top/");

    const ipc = ipcEnv.createMainService<DesktopIpcSchema>({
      namespace: DESKTOP_IPC_NAMESPACE,
      authorize: (ctx) => authorizer.authorizeIpc(ctx),
      resolveTarget: { workspace: () => launcherWin.id },
      resolveScope: { all: () => [launcherWin.id, hubWin.id], hub: () => [hubWin.id] },
    });

    let authenticated = false;
    const savedHeaders = new Map<string, Record<string, string>>();
    const syncedUrls: string[] = [];
    const connectedUrls: string[] = [];

    registerDesktopIpcHandlers({
      ipc,
      stores,
      probeHub: async (url) => {
        if (!authenticated) {
          return {
            reachable: false,
            status: "auth_required",
            authRequired: true,
            authHint: "sso_redirect",
            url,
            resolvedUrl: "https://vael-cael.sovea.top",
            redirectTarget: "https://team.cloudflareaccess.com/cdn-cgi/access/login/vael",
            httpStatus: 200,
            latencyMs: 35,
            appVersion: null,
            protocolVersion: null,
            localNodeId: null,
            mode: null,
            tlsEnabled: true,
            error: "Authentication required",
          };
        }
        return makeReachableProbe("https://vael-cael.sovea.top", "0.7.0");
      },
      probeLocal: async () => makeReachableProbe("http://127.0.0.1:7420"),
      authenticateHub: async () => {
        authenticated = true;
        return {
          authenticated: true,
          probe: makeReachableProbe("https://vael-cael.sovea.top", "0.7.0"),
        };
      },
      setHubProxyHeaders: (hubId, headers) => {
        savedHeaders.set(hubId, headers);
      },
      deleteHubProxyHeaders: (hubId) => {
        savedHeaders.delete(hubId);
      },
      syncHubSessionHeaders: (_hubId, url) => {
        syncedUrls.push(url);
      },
      getHubIdForWindow: (wcId) =>
        wcId === hubWin.id
          ? (stores.hubsStore.getState().hubs.find((h) => h.url === "https://vael-cael.sovea.top")
              ?.id ?? null)
          : null,
      connectWindowToHub: async (_wcId, hub) => {
        connectedUrls.push(hub.url);
      },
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

    const launcherPreload = launcherWin.createPreloadService<DesktopIpcSchema, "workspace">({
      namespace: DESKTOP_IPC_NAMESPACE,
    });
    const hubPreload = hubWin.createPreloadService<DesktopIpcSchema, "workspace">({
      namespace: DESKTOP_IPC_NAMESPACE,
    });

    // Adding bare hostname auto-normalizes to HTTPS
    const added = await launcherPreload.invoke("admin:addHub", {
      label: "Cloudflare Hub",
      url: "vael-cael.sovea.top",
    });
    expect(added.url).toBe("https://vael-cael.sovea.top");

    // Connecting triggers AuthWindow automatically instead of failing with a JSON parse error
    await launcherPreload.invoke("admin:connectHub", added.id);
    expect(connectedUrls).toEqual(["https://vael-cael.sovea.top"]);

    // Configuring Proxy Headers + Direct Node URL persists metadata and syncs session headers
    const updated = await launcherPreload.invoke("admin:updateHubTransport", {
      hubId: added.id,
      nodeUrl: "100.88.12.4:7420",
      proxyHeaders: {
        "CF-Access-Client-Id": "id.access",
        "CF-Access-Client-Secret": "secret",
      },
    });
    expect(updated.nodeUrl).toBe("http://100.88.12.4:7420");
    expect(updated.hasProxyHeaders).toBe(true);
    expect(updated.proxyHeaderNames).toEqual(["CF-Access-Client-Id", "CF-Access-Client-Secret"]);
    expect(savedHeaders.get(added.id)).toEqual({
      "CF-Access-Client-Id": "id.access",
      "CF-Access-Client-Secret": "secret",
    });
    expect(syncedUrls).toContain("https://vael-cael.sovea.top");

    // Trusted Hub origin can invoke `host:reauthenticate` on mid-session proxy expiry
    const reauthed = await hubPreload.invoke("host:reauthenticate");
    expect(reauthed).toBe(true);

    ipc.dispose();
    mirelTest.dispose();
  });
});
