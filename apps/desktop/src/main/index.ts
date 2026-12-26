import path from "node:path";
import { createService, type MainService } from "@sovea/electron-ipc-service/main";
import { createRuntime } from "@sovea/mirel/main";
import { BRAND } from "@vael/shared";
import { app, Notification, shell } from "electron";
import { DESKTOP_IPC_NAMESPACE, DESKTOP_MIREL_NAMESPACE } from "../common/constants/window.js";
import type { DesktopIpcSchema } from "../common/ipc-schema.js";
import { extractOrigin } from "../common/utils/window.js";
import { applyLocalProbeToStores, registerDesktopIpcHandlers } from "./ipc/index.js";
import { handleAppSchema } from "./modules/protocol/privilege/app.js";
import { registerSchemesAsPrivileged } from "./modules/protocol/privilege/index.js";
import { getRendererDevUrl } from "./runtime/dev-server.js";
import { DesktopConfigStore, LOCAL_HUB_ID } from "./runtime/hub-persistence.js";
import { probeHubHealth, probeLocalHub } from "./runtime/hub-probe.js";
import { locateSidecarRuntime } from "./runtime/sidecar-locator.js";
import { SidecarSupervisor } from "./runtime/sidecar-supervisor.js";
import { OriginAuthorizer } from "./security/origin-authorizer.js";
import { createDesktopStores } from "./stores/index.js";
import { DesktopTrayManager } from "./tray/index.js";
import { DesktopWindowManager } from "./windows/window-manager.js";

registerSchemesAsPrivileged();

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
}

let isQuitting = false;

app.setName(BRAND.name);

app.on("before-quit", () => {
  isQuitting = true;
});

app.whenReady().then(async () => {
  handleAppSchema();

  const configStore = new DesktopConfigStore(app.getPath("userData"));
  const persisted = configStore.load();

  const sidecarPaths = locateSidecarRuntime({
    resourcesPath: process.resourcesPath,
    appRoot: app.getAppPath(),
  });
  const sidecarSupervisor = new SidecarSupervisor({
    sidecar: sidecarPaths,
  });

  let storesRef: ReturnType<typeof createDesktopStores> | null = null;

  const authorizer = new OriginAuthorizer({
    devLauncherUrl: getRendererDevUrl(),
    getTrustedHubOrigins: () => {
      const origins = new Set<string>();
      const hubs = storesRef ? storesRef.hubsStore.getState().hubs : persisted.hubs;
      for (const hub of hubs) {
        const origin = extractOrigin(hub.url);
        if (origin) origins.add(origin);
      }
      return origins;
    },
  });

  const mirelRuntime = createRuntime({
    namespace: DESKTOP_MIREL_NAMESPACE,
    authorize: (ctx) => authorizer.authorizeMirel(ctx),
  });

  const stores = createDesktopStores({
    runtime: mirelRuntime,
    initialHubs: persisted.hubs,
    initialActiveHubId: persisted.lastActiveHubId,
    initialPrefs: persisted.prefs,
    sidecarKind: sidecarPaths.kind,
    bundledVersion: sidecarPaths.bundledVersion,
    onPersist: (snapshot) => {
      configStore.save(snapshot);
    },
  });
  storesRef = stores;

  let ipcRef: MainService<DesktopIpcSchema> | null = null;
  const preloadPath = path.resolve(import.meta.dirname, "../preload/index.cjs");

  const windowManager = new DesktopWindowManager({
    preloadPath,
    authorizer,
    mirelRuntime,
    stores,
    getIpc: () => {
      if (!ipcRef) throw new Error("Desktop IPC service not initialized.");
      return ipcRef;
    },
    isQuitting: () => isQuitting,
  });

  const ipc = createService<DesktopIpcSchema>({
    namespace: DESKTOP_IPC_NAMESPACE,
    authorize: (ctx) => authorizer.authorizeIpc(ctx),
    resolveTarget: {
      workspace: (key) => windowManager.resolveWebContentsIdByKey(key),
    },
    resolveScope: {
      all: () => windowManager.getAllWebContentsIds(),
      hub: (hubId) => windowManager.resolveWebContentsIdsForHubScope(hubId),
    },
  });
  ipcRef = ipc;

  const runLocalProbe = async () => {
    stores.runtimeStore.actions.updateLocalProbe({
      localHubStatus: "probing",
      lastError: null,
    });
    const probe = await probeLocalHub();
    applyLocalProbeToStores(
      stores,
      probe,
      sidecarSupervisor.getManagedServer(),
      sidecarSupervisor.getManagedNode(),
    );
    return probe;
  };

  registerDesktopIpcHandlers({
    ipc,
    stores,
    probeHub: (url, signal) => probeHubHealth(url, { signal }),
    probeLocal: (signal) => probeLocalHub({ signal }),
    getManagedServer: () => sidecarSupervisor.getManagedServer(),
    getManagedNode: () => sidecarSupervisor.getManagedNode(),
    startLocalHub: (input, signal) =>
      sidecarSupervisor.startManagedServer({
        includeLocalNode: input.includeLocalNode,
        keepAliveOnQuit: stores.prefsStore.getState().keepLocalServiceOnQuit,
        signal,
      }),
    stopLocalHub: () => sidecarSupervisor.stopManagedServer(),
    upgradeLocalService: () => sidecarSupervisor.upgradeExternalLocalService(),
    enableLocalNodeForHub: (hub, input, signal) =>
      sidecarSupervisor.startManagedNodeForHub({
        hubUrl: hub.url,
        pairingCode: input.pairingCode,
        hubToken: input.hubToken,
        keepAliveOnQuit: stores.prefsStore.getState().keepLocalServiceOnQuit,
        signal,
      }),
    disableLocalNode: () => sidecarSupervisor.stopManagedNode(),
    connectWindowToHub: (webContentsId, hub) =>
      windowManager.connectWindowToHub(webContentsId, hub),
    openLauncherInWindow: (webContentsId) => windowManager.openLauncherInWindow(webContentsId),
    getWindowChromeState: (webContentsId) => windowManager.getChromeState(webContentsId),
    openExternalUrl: (url) => shell.openExternal(url),
    showNotification: async (webContentsId, input) => {
      if (!Notification.isSupported()) return;
      const notification = new Notification({
        title: input.title,
        body: input.body,
      });
      notification.on("click", () => {
        windowManager.focusWindowAndTask(webContentsId, input.taskId);
      });
      notification.show();
    },
    setBadgeCount: async (count) => {
      if (process.platform === "darwin" && app.dock) {
        app.dock.setBadge(count > 0 ? String(count) : "");
      } else if (process.platform === "win32") {
        app.setBadgeCount(count);
      }
    },
  });

  const tray = new DesktopTrayManager({
    stores,
    onShowWindow: () => windowManager.focusOrCreatePrimaryWindow(),
    onOpenLauncher: () => {
      stores.hubsStore.actions.setActiveHub(stores.hubsStore.getState().activeHubId, "launcher");
      void windowManager.openLauncherInWindow();
    },
    onProbeLocal: () => {
      void runLocalProbe();
    },
    onQuit: () => {
      isQuitting = true;
      app.quit();
    },
  });
  tray.start();

  app.on("second-instance", () => {
    windowManager.focusOrCreatePrimaryWindow();
  });

  app.on("activate", () => {
    windowManager.focusOrCreatePrimaryWindow();
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin" && !stores.prefsStore.getState().closeToTray) {
      app.quit();
    }
  });

  app.once("will-quit", () => {
    tray.dispose();
    ipc.dispose();
    mirelRuntime.dispose();
    void sidecarSupervisor.shutdownOnAppQuit(stores.prefsStore.getState().keepLocalServiceOnQuit);
  });

  // Attach-first startup: if a compatible local `vaeld` is already running, jump straight into it
  // unless `--launcher` was explicitly passed or the service requires an incompatible protocol upgrade.
  const forceLauncher = process.argv.includes("--launcher");
  const localProbe = await runLocalProbe();
  const localEntry = stores.hubsStore.getState().hubs.find((h) => h.id === LOCAL_HUB_ID);
  const runtimeSnapshot = stores.runtimeStore.getState();

  if (
    !forceLauncher &&
    localProbe.reachable &&
    localEntry &&
    !runtimeSnapshot.localHubIncompatible
  ) {
    stores.hubsStore.actions.setActiveHub(localEntry.id, "hub");
    windowManager.createWindow({ hub: localEntry });
  } else {
    stores.hubsStore.actions.setActiveHub(stores.hubsStore.getState().activeHubId, "launcher");
    windowManager.createWindow(null);
  }
});
