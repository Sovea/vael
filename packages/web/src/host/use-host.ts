import {
  DEFAULT_HOST_WINDOW_CHROME_STATE,
  type HostBridge,
  type HostWindowChromeState,
} from "@vael/shared";
import { useSyncExternalStore } from "react";
import { getHostBridge } from "./index.js";

function chromeStatesEqual(a: HostWindowChromeState, b: HostWindowChromeState): boolean {
  return (
    a.insetLeft === b.insetLeft &&
    a.insetRight === b.insetRight &&
    a.insetTop === b.insetTop &&
    a.isFullscreen === b.isFullscreen &&
    a.isFocused === b.isFocused
  );
}

let lastSnapshot: HostWindowChromeState = DEFAULT_HOST_WINDOW_CHROME_STATE;

function getStableChromeSnapshot(): HostWindowChromeState {
  const next = getHostBridge().getChromeState();
  if (!chromeStatesEqual(lastSnapshot, next)) {
    lastSnapshot = next;
  }
  return lastSnapshot;
}

function subscribeChromeSnapshot(onStoreChange: () => void): () => void {
  return getHostBridge().subscribeChromeState((next) => {
    if (!chromeStatesEqual(lastSnapshot, next)) {
      lastSnapshot = next;
      onStoreChange();
    }
  });
}

export function useHost(): HostBridge {
  return getHostBridge();
}

export function useHostChromeState(): HostWindowChromeState {
  return useSyncExternalStore(
    subscribeChromeSnapshot,
    getStableChromeSnapshot,
    () => DEFAULT_HOST_WINDOW_CHROME_STATE,
  );
}
