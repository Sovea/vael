import { createStore, type MirelRuntime } from "@sovea/mirel/main";
import { isLocalePreference } from "@vael/i18n";
import {
  DESKTOP_HUBS_STORE_NAME,
  DESKTOP_PREFS_STORE_NAME,
  DESKTOP_RUNTIME_STORE_NAME,
  type DesktopHubsStoreContract,
  type DesktopPrefsStoreContract,
  type DesktopRuntimeStoreContract,
} from "../../common/store-contracts.js";
import type {
  DesktopHubEntry,
  DesktopHubsState,
  DesktopPrefsState,
  DesktopRoleSummary,
  DesktopRuntimeState,
} from "../../common/types.js";
import {
  createDefaultLocalHubEntry,
  DEFAULT_DESKTOP_PREFS,
  LOCAL_HUB_ID,
} from "../runtime/hub-persistence.js";
import { defaultLocalHubUrl } from "../runtime/hub-probe.js";
import type { SidecarKind } from "../runtime/sidecar-locator.js";

export function deriveDesktopRoleSummary(
  state: Pick<DesktopRuntimeState, "localHubStatus" | "localHubMode" | "localNodeStatus">,
): DesktopRoleSummary {
  const serverActive = state.localHubStatus === "attached" || state.localHubStatus === "managed";
  const nodeActive =
    state.localNodeStatus === "embedded_in_server" ||
    state.localNodeStatus === "managed" ||
    (serverActive && state.localHubMode === "embedded");

  if (serverActive && nodeActive) return "all-in-one";
  if (serverActive && !nodeActive) return "panel-server";
  if (!serverActive && nodeActive) return "panel-node";
  return "panel-only";
}

export interface CreateDesktopStoresOptions {
  readonly runtime: MirelRuntime;
  readonly initialHubs?: DesktopHubEntry[];
  readonly initialActiveHubId?: string | null;
  readonly initialPrefs?: DesktopPrefsState;
  readonly sidecarKind?: SidecarKind;
  readonly bundledVersion?: string | null;
  readonly keychainAvailable?: boolean;
  readonly initialTrustedCerts?: DesktopRuntimeState["trustedCerts"];
  readonly globalShortcut?: string | null;
  readonly onPersist?: (snapshot: {
    hubs: DesktopHubEntry[];
    lastActiveHubId: string | null;
    prefs: DesktopPrefsState;
  }) => void;
  readonly onThemeChange?: (theme: DesktopPrefsState["theme"]) => void;
  readonly onLocaleChange?: (locale: string) => void;
}

export function createDesktopStores(options: CreateDesktopStoresOptions) {
  const initialHubs = options.initialHubs?.length
    ? options.initialHubs
    : [createDefaultLocalHubEntry()];
  const initialPrefs: DesktopPrefsState = options.initialPrefs ?? { ...DEFAULT_DESKTOP_PREFS };
  const sidecarKind: SidecarKind = options.sidecarKind ?? "none";

  const persist = () => {
    options.onPersist?.({
      hubs: [...hubsStore.getState().hubs],
      lastActiveHubId: hubsStore.getState().activeHubId,
      prefs: { ...prefsStore.getState() },
    });
  };

  const initialHubsState: DesktopHubsState = {
    hubs: initialHubs,
    activeHubId: options.initialActiveHubId ?? null,
    activeWindowMode: "launcher",
    probing: false,
    lastError: null,
  };

  const hubsStore = createStore(DESKTOP_HUBS_STORE_NAME, {
    autoRegister: false,
    state: initialHubsState,
    actions: (set, get) => ({
      setActiveHub(hubId: string | null, mode: "launcher" | "hub"): void {
        set((draft) => {
          draft.activeHubId = hubId;
          draft.activeWindowMode = mode;
          draft.lastError = null;
        });
        persist();
      },
      upsertHub(entry: DesktopHubEntry): void {
        set((draft) => {
          const idx = draft.hubs.findIndex((h) => h.id === entry.id);
          if (idx >= 0) {
            draft.hubs[idx] = entry;
          } else {
            draft.hubs.push(entry);
          }
          draft.lastError = null;
        });
        persist();
      },
      removeHub(hubId: string): void {
        if (hubId === LOCAL_HUB_ID) {
          throw new Error("The local Hub entry cannot be removed.");
        }
        const current = get();
        if (!current.hubs.some((h) => h.id === hubId)) return;
        set((draft) => {
          draft.hubs = draft.hubs.filter((h) => h.id !== hubId);
          if (draft.activeHubId === hubId) {
            draft.activeHubId = null;
            draft.activeWindowMode = "launcher";
          }
        });
        persist();
      },
      setProbing(probing: boolean, error: string | null = null): void {
        set((draft) => {
          draft.probing = probing;
          draft.lastError = error;
        });
      },
    }),
  });

  const initialRuntimeState: DesktopRuntimeState = {
    roleSummary: "panel-only",
    localHubStatus: "unknown",
    localHubSource: null,
    localHubUrl: defaultLocalHubUrl(),
    localHubVersion: null,
    bundledVersion: options.bundledVersion ?? null,
    localHubUpdateAvailable: false,
    localHubIncompatible: false,
    localHubIncompatibilityReason: null,
    localNodeId: null,
    localHubMode: null,
    localNodeStatus: "idle",
    localNodeTargetHubUrl: null,
    localNodeError: null,
    sidecarKind,
    sidecarAvailable: sidecarKind !== "none",
    upgradingLocalService: false,
    keychainAvailable: options.keychainAvailable ?? false,
    trustedCerts: options.initialTrustedCerts ? [...options.initialTrustedCerts] : [],
    pendingCert: null,
    globalShortcut: options.globalShortcut ?? null,
    lastCheckedAt: null,
    lastError: null,
  };

  const runtimeStore = createStore(DESKTOP_RUNTIME_STORE_NAME, {
    autoRegister: false,
    state: initialRuntimeState,
    actions: (set) => ({
      updateLocalProbe(patch: Partial<DesktopRuntimeState>): void {
        set((draft) => {
          Object.assign(draft, patch);
          draft.roleSummary = deriveDesktopRoleSummary(draft);
        });
      },
    }),
  });

  const prefsStore = createStore(DESKTOP_PREFS_STORE_NAME, {
    autoRegister: false,
    state: initialPrefs,
    actions: (set, get) => ({
      updatePrefs(patch: Partial<DesktopPrefsState>): DesktopPrefsState {
        set((draft) => {
          if (typeof patch.closeToTray === "boolean") {
            draft.closeToTray = patch.closeToTray;
          }
          if (typeof patch.keepLocalServiceOnQuit === "boolean") {
            draft.keepLocalServiceOnQuit = patch.keepLocalServiceOnQuit;
          }
          if (typeof patch.reopenLastHubOnStartup === "boolean") {
            draft.reopenLastHubOnStartup = patch.reopenLastHubOnStartup;
          }
          if (patch.theme === "system" || patch.theme === "dark" || patch.theme === "light") {
            draft.theme = patch.theme;
          }
          if (isLocalePreference(patch.locale)) {
            draft.locale = patch.locale;
          }
          if (typeof patch.preferredEditor === "string" && patch.preferredEditor.trim()) {
            draft.preferredEditor = patch.preferredEditor.trim();
          }
        });
        if (patch.theme === "system" || patch.theme === "dark" || patch.theme === "light") {
          options.onThemeChange?.(patch.theme);
        }
        if (isLocalePreference(patch.locale)) {
          options.onLocaleChange?.(patch.locale);
        }
        persist();
        return get();
      },
    }),
  });

  // Compile-time contract verification against shared StoreLike types
  hubsStore satisfies DesktopHubsStoreContract;
  runtimeStore satisfies DesktopRuntimeStoreContract;
  prefsStore satisfies DesktopPrefsStoreContract;

  options.runtime.register(hubsStore);
  options.runtime.register(runtimeStore);
  options.runtime.register(prefsStore);

  return {
    hubsStore,
    runtimeStore,
    prefsStore,
  };
}

export type DesktopStores = ReturnType<typeof createDesktopStores>;
