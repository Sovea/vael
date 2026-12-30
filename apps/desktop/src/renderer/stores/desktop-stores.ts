import { configureRenderer, createStore } from "@sovea/mirel/react";
import { DESKTOP_ADMIN_GLOBAL_KEY } from "../../common/constants/window.js";
import {
  DESKTOP_HUBS_STORE_NAME,
  DESKTOP_PREFS_STORE_NAME,
  DESKTOP_RUNTIME_STORE_NAME,
  type DesktopHubsStoreContract,
  type DesktopPrefsStoreContract,
  type DesktopRuntimeStoreContract,
} from "../../common/store-contracts.js";
import type { DesktopAdminApi } from "../../common/types.js";

export function getDesktopAdminApi(): DesktopAdminApi | null {
  if (typeof window === "undefined") return null;
  return window[DESKTOP_ADMIN_GLOBAL_KEY] ?? null;
}

const adminApi = getDesktopAdminApi();
if (adminApi) {
  configureRenderer({ bridge: () => adminApi.mirel });
}

export const useDesktopHubs = createStore<DesktopHubsStoreContract>(DESKTOP_HUBS_STORE_NAME, {
  initialState: {
    hubs: [],
    activeHubId: null,
    activeWindowMode: "launcher",
    probing: false,
    lastError: null,
  },
});

export const useDesktopRuntime = createStore<DesktopRuntimeStoreContract>(
  DESKTOP_RUNTIME_STORE_NAME,
  {
    initialState: {
      roleSummary: "panel-only",
      localHubStatus: "unknown",
      localHubSource: null,
      localHubUrl: "http://127.0.0.1:7420",
      localHubVersion: null,
      bundledVersion: null,
      localHubUpdateAvailable: false,
      localHubIncompatible: false,
      localHubIncompatibilityReason: null,
      localNodeId: null,
      localHubMode: null,
      localNodeStatus: "idle",
      localNodeTargetHubUrl: null,
      localNodeError: null,
      sidecarKind: "none",
      sidecarAvailable: false,
      upgradingLocalService: false,
      keychainAvailable: false,
      trustedCerts: [],
      pendingCert: null,
      globalShortcut: null,
      lastCheckedAt: null,
      lastError: null,
    },
  },
);

export const useDesktopPrefs = createStore<DesktopPrefsStoreContract>(DESKTOP_PREFS_STORE_NAME, {
  initialState: {
    closeToTray: true,
    keepLocalServiceOnQuit: false,
    reopenLastHubOnStartup: true,
    theme: "system",
    locale: "system",
    preferredEditor: "vscode",
  },
});
