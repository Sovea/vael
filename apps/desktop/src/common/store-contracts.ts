import type { StoreLike } from "@sovea/mirel";
import type {
  DesktopHubEntry,
  DesktopHubsState,
  DesktopPrefsState,
  DesktopRuntimeState,
} from "./types.js";

export const DESKTOP_HUBS_STORE_NAME = "desktop-hubs" as const;
export const DESKTOP_RUNTIME_STORE_NAME = "desktop-runtime" as const;
export const DESKTOP_PREFS_STORE_NAME = "desktop-prefs" as const;

export type DesktopHubsStoreContract = StoreLike<
  typeof DESKTOP_HUBS_STORE_NAME,
  DesktopHubsState,
  {
    setActiveHub(hubId: string | null, mode: "launcher" | "hub"): void;
    upsertHub(entry: DesktopHubEntry): void;
    removeHub(hubId: string): void;
    setProbing(probing: boolean, error?: string | null): void;
  }
>;

export type DesktopRuntimeStoreContract = StoreLike<
  typeof DESKTOP_RUNTIME_STORE_NAME,
  DesktopRuntimeState,
  {
    updateLocalProbe(patch: Partial<DesktopRuntimeState>): void;
  }
>;

export type DesktopPrefsStoreContract = StoreLike<
  typeof DESKTOP_PREFS_STORE_NAME,
  DesktopPrefsState,
  {
    updatePrefs(patch: Partial<DesktopPrefsState>): DesktopPrefsState;
  }
>;
