import { createService } from "@sovea/electron-ipc-service/preload";
import { createBridge } from "@sovea/mirel/preload";
import {
  BRAND,
  DEFAULT_HOST_WINDOW_CHROME_STATE,
  HOST_BRIDGE_GLOBAL_KEY,
  HOST_BRIDGE_PROTOCOL_VERSION,
  type HostBridge,
  type HostLifecycleEvent,
  type HostNavigationEvent,
  type HostPlatform,
  type HostWindowChromeState,
} from "@vael/shared";
import { contextBridge, webUtils } from "electron";
import {
  DESKTOP_ADMIN_GLOBAL_KEY,
  DESKTOP_IPC_NAMESPACE,
  DESKTOP_MIREL_NAMESPACE,
  LAUNCHER_ORIGIN,
} from "../common/constants/window.js";
import type { DesktopIpcSchema } from "../common/ipc-schema.js";
import type { DesktopAdminApi } from "../common/types.js";
import { extractOrigin } from "../common/utils/window.js";

function mapPlatform(platform: NodeJS.Platform): HostPlatform {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  if (platform === "linux") return "linux";
  return "unknown";
}

const ipc = createService<DesktopIpcSchema, "workspace">({
  namespace: DESKTOP_IPC_NAMESPACE,
});

const hostPlatform = mapPlatform(process.platform);
const customTitlebar = hostPlatform === "macos" || hostPlatform === "windows";

function isLauncherPage(): boolean {
  const currentOrigin = extractOrigin(window.location.href);
  if (!currentOrigin) return false;
  if (currentOrigin === LAUNCHER_ORIGIN) return true;
  const devOrigin = extractOrigin(process.env.VITE_DEV_SERVER_URL);
  return Boolean(devOrigin && currentOrigin === devOrigin);
}

if (isLauncherPage()) {
  const adminApi: DesktopAdminApi = {
    platform: hostPlatform,
    appVersion: process.env.npm_package_version ?? "0.1.0",
    brandName: BRAND.name,
    brandCli: BRAND.cli,
    defaultHubPort: BRAND.defaultHubPort,
    mirel: createBridge({ namespace: DESKTOP_MIREL_NAMESPACE }),
    probeHub: (url, hubId) => ipc.invoke("admin:probeHub", url, hubId),
    probeLocalHub: () => ipc.invoke("admin:probeLocalHub"),
    startLocalHub: (input) => ipc.invoke("admin:startLocalHub", input),
    stopLocalHub: () => ipc.invoke("admin:stopLocalHub"),
    upgradeLocalService: () => ipc.invoke("admin:upgradeLocalService"),
    enableLocalNodeForHub: (input) => ipc.invoke("admin:enableLocalNodeForHub", input),
    disableLocalNode: () => ipc.invoke("admin:disableLocalNode"),
    addHub: (input) => ipc.invoke("admin:addHub", input),
    removeHub: (hubId) => ipc.invoke("admin:removeHub", hubId),
    connectHub: (hubId) => ipc.invoke("admin:connectHub", hubId),
    authenticateHub: (hubId) => ipc.invoke("admin:authenticateHub", hubId),
    clearHubSession: (hubId) => ipc.invoke("admin:clearHubSession", hubId),
    updateHubTransport: (input) => ipc.invoke("admin:updateHubTransport", input),
    openNewWindow: (hubId) => ipc.invoke("admin:openNewWindow", hubId),
    setHubToken: (input) => ipc.invoke("admin:setHubToken", input),
    deleteHubToken: (hubId) => ipc.invoke("admin:deleteHubToken", hubId),
    trustPendingCertificate: () => ipc.invoke("admin:trustPendingCertificate"),
    dismissPendingCertificate: () => ipc.invoke("admin:dismissPendingCertificate"),
    revokeCertificate: (origin) => ipc.invoke("admin:revokeCertificate", origin),
    exportLocalHubBundle: () => ipc.invoke("admin:exportLocalHubBundle"),
    migrateLocalHubToRemote: (input) => ipc.invoke("admin:migrateLocalHubToRemote", input),
    openExternalUrl: (url) => ipc.invoke("host:openExternalUrl", url),
    setTitleBarTheme: (input) => ipc.invoke("host:setTitleBarTheme", input),
  };

  contextBridge.exposeInMainWorld(DESKTOP_ADMIN_GLOBAL_KEY, Object.freeze(adminApi));
} else {
  let latestChromeState: HostWindowChromeState = {
    ...DEFAULT_HOST_WINDOW_CHROME_STATE,
    insetLeft: hostPlatform === "macos" ? 78 : 0,
    insetRight: hostPlatform === "windows" ? 138 : 0,
  };

  let latestLocalePreference = "system";

  const chromeListeners = new Set<(state: HostWindowChromeState) => void>();
  const navigationListeners = new Set<(event: HostNavigationEvent) => void>();
  const lifecycleListeners = new Set<(event: HostLifecycleEvent) => void>();
  const localeListeners = new Set<(preference: string) => void>();

  ipc.on("chromeChanged", (_ctx, state) => {
    latestChromeState = state;
    for (const listener of chromeListeners) {
      try {
        listener(state);
      } catch {
        // Isolate subscriber errors
      }
    }
  });

  ipc.on("focusTask", (_ctx, taskId) => {
    if (typeof taskId !== "string" || !taskId) return;
    const event: HostNavigationEvent = { type: "open-task", taskId };
    for (const listener of navigationListeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors
      }
    }
  });

  ipc.on("lifecycleChanged", (_ctx, event) => {
    if (!event || (event.type !== "resume" && event.type !== "suspend")) return;
    for (const listener of lifecycleListeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors
      }
    }
  });

  ipc.on("localeChanged", (_ctx, preference) => {
    if (typeof preference !== "string" || !preference) return;
    latestLocalePreference = preference;
    for (const listener of localeListeners) {
      try {
        listener(preference);
      } catch {
        // Isolate subscriber errors
      }
    }
  });

  void ipc
    .invoke("host:getLocale")
    .then((preference) => {
      if (typeof preference !== "string" || !preference) return;
      latestLocalePreference = preference;
      for (const listener of localeListeners) {
        try {
          listener(preference);
        } catch {
          // Isolate subscriber errors
        }
      }
    })
    .catch(() => {
      // Ignore on untrusted origins where Main rejects the IPC call
    });

  void ipc
    .invoke("host:getChromeState")
    .then((state) => {
      latestChromeState = state;
      for (const listener of chromeListeners) {
        try {
          listener(state);
        } catch {
          // Isolate subscriber errors
        }
      }
    })
    .catch(() => {
      // Ignore on untrusted origins where Main rejects the IPC call
    });

  const hostBridge: HostBridge = {
    protocolVersion: HOST_BRIDGE_PROTOCOL_VERSION,
    capabilities: Object.freeze({
      kind: "electron" as const,
      platform: hostPlatform,
      customTitlebar,
      nativeNotifications: true,
      nativeBadge: hostPlatform === "macos" || hostPlatform === "windows",
      nativeDirectoryPicker: true,
      nativeFileDropPath: true,
      openInExternalApp: true,
      multiHubManagement: true,
      skipWebServiceWorker: true,
    }),
    getChromeState: () => latestChromeState,
    subscribeChromeState: (listener) => {
      chromeListeners.add(listener);
      return () => {
        chromeListeners.delete(listener);
      };
    },
    subscribeNavigation: (listener) => {
      navigationListeners.add(listener);
      return () => {
        navigationListeners.delete(listener);
      };
    },
    openExternalUrl: (url) => ipc.invoke("host:openExternalUrl", url),
    notify: (input) => ipc.invoke("host:notify", input),
    setBadgeCount: (count) => ipc.invoke("host:setBadgeCount", count),
    openHubSwitcher: () => ipc.invoke("host:openHubSwitcher"),
    pickLocalDirectory: (options) => ipc.invoke("host:pickLocalDirectory", options),
    resolveDroppedFilePath: (file) => {
      try {
        const resolved = webUtils.getPathForFile(file);
        return typeof resolved === "string" && resolved.trim().length > 0 ? resolved : null;
      } catch {
        return null;
      }
    },
    revealInFileManager: (absolutePath) => ipc.invoke("host:revealInFileManager", absolutePath),
    openInEditor: (input) => ipc.invoke("host:openInEditor", input),
    openInTerminal: (absolutePath) => ipc.invoke("host:openInTerminal", absolutePath),
    reauthenticate: () => ipc.invoke("host:reauthenticate"),
    setTitleBarTheme: (input) => ipc.invoke("host:setTitleBarTheme", input),
    getLocale: () => latestLocalePreference,
    setLocale: (preference) => {
      latestLocalePreference = preference;
      return ipc.invoke("host:setLocale", preference);
    },
    subscribeLocale: (listener) => {
      localeListeners.add(listener);
      return () => {
        localeListeners.delete(listener);
      };
    },
    subscribeLifecycle: (listener) => {
      lifecycleListeners.add(listener);
      return () => {
        lifecycleListeners.delete(listener);
      };
    },
  };

  contextBridge.exposeInMainWorld(HOST_BRIDGE_GLOBAL_KEY, Object.freeze(hostBridge));
}
