import {
  DEFAULT_HOST_WINDOW_CHROME_STATE,
  HOST_BRIDGE_GLOBAL_KEY,
  type HostBridge,
  type HostWindowChromeState,
  isHostBridge,
} from "@vael/shared";
import { createElectronHostAdapter } from "./electron-host-adapter.js";
import { createWebHostAdapter } from "./web-host-adapter.js";

let cachedBridge: HostBridge | null = null;

function readInjectedHostBridge(): HostBridge | null {
  if (typeof window === "undefined") return null;
  const raw = (window as unknown as Record<string, unknown>)[HOST_BRIDGE_GLOBAL_KEY];
  return isHostBridge(raw) ? raw : null;
}

/**
 * Returns the active `HostBridge` singleton for the current runtime environment
 * (`ElectronHostAdapter` when preload injected a valid `window.__VAEL_HOST__`,
 * otherwise `WebHostAdapter`).
 */
export function getHostBridge(): HostBridge {
  if (cachedBridge) return cachedBridge;
  const injected = readInjectedHostBridge();
  cachedBridge = injected ? createElectronHostAdapter(injected) : createWebHostAdapter();
  return cachedBridge;
}

/** Test-only helper to clear the cached host bridge between test cases. */
export function resetHostBridgeForTesting(): void {
  cachedBridge = null;
}

function applyChromeToDocument(bridge: HostBridge, chrome: HostWindowChromeState): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.host = bridge.capabilities.kind;
  root.dataset.hostPlatform = bridge.capabilities.platform;
  root.dataset.hostTitlebar = bridge.capabilities.customTitlebar ? "custom" : "native";
  root.style.setProperty("--host-inset-left", `${chrome.insetLeft}px`);
  root.style.setProperty("--host-inset-right", `${chrome.insetRight}px`);
  root.style.setProperty("--host-inset-top", `${chrome.insetTop}px`);
}

/**
 * Synchronizes host identity attributes (`data-host`, `data-host-platform`, `data-host-titlebar`)
 * and titlebar safe-area CSS variables (`--host-inset-*`) onto `document.documentElement`.
 */
export function installHostDocumentSync(bridge: HostBridge = getHostBridge()): () => void {
  if (typeof document === "undefined") return () => {};
  applyChromeToDocument(bridge, bridge.getChromeState());
  if (bridge.setTitleBarTheme) {
    const currentTheme =
      document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
    void bridge.setTitleBarTheme({
      theme: currentTheme,
      backgroundColor: currentTheme === "light" ? "#fcfcfc" : "#101011",
      symbolColor: currentTheme === "light" ? "#151518" : "#a2a2ac",
      height: 44,
    });
  }
  return bridge.subscribeChromeState((next) => {
    applyChromeToDocument(bridge, next);
  });
}

export { useHost, useHostChromeState } from "./use-host.js";
export { DEFAULT_HOST_WINDOW_CHROME_STATE };
