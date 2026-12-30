import { isLocalePreference, type LocalePreference, PSEUDO_LOCALE } from "@vael/i18n";
import type {
  SyncedDiffDefaultExpand,
  SyncedDiffDefaultStyle,
  SyncedSendShortcut,
  SyncedSidebarGroupBy,
  SyncedTerminalDock,
  SyncedUiPreferences,
} from "@vael/shared";
import { LOCALE_STORAGE_KEY } from "./locale.js";
import {
  PALETTE_STORAGE_KEY,
  type PalettePreference,
  sanitizePalettePreference,
} from "./palette.js";
import { isThemePreference, THEME_STORAGE_KEY, type ThemePreference } from "./theme.js";

export const UI_PREFS_STORAGE_KEY = "vael.uiPreferences.v1";

export interface SyncedInterfacePrefsSlice {
  sendShortcut: SyncedSendShortcut;
  diffDefaultExpand: SyncedDiffDefaultExpand;
  diffDefaultStyle: SyncedDiffDefaultStyle;
  sidebarGroupBy: SyncedSidebarGroupBy;
  terminalDock: SyncedTerminalDock;
}

export interface ReconciledUiPreferences {
  /** Preferences present on the Hub that should be applied to local store & localStorage cache. */
  toApply: {
    locale?: LocalePreference;
    theme?: ThemePreference;
    palette?: PalettePreference;
    uiPatch?: Partial<SyncedInterfacePrefsSlice>;
  };
  /**
   * Sparse one-time backfill patch for preferences explicitly saved in localStorage
   * when the Hub does not have a value for those keys yet (first upgrade after sync rollout).
   */
  backfillPatch: SyncedUiPreferences | null;
}

function isSendShortcut(value: unknown): value is SyncedSendShortcut {
  return value === "mod_enter" || value === "enter";
}

function isDiffDefaultExpand(value: unknown): value is SyncedDiffDefaultExpand {
  return value === "auto" || value === "expanded" || value === "collapsed";
}

function isDiffDefaultStyle(value: unknown): value is SyncedDiffDefaultStyle {
  return value === "unified" || value === "split";
}

function isSidebarGroupBy(value: unknown): value is SyncedSidebarGroupBy {
  return value === "status" || value === "repo" || value === "machine";
}

function isTerminalDock(value: unknown): value is SyncedTerminalDock {
  return value === "right" || value === "bottom";
}

export function arePalettePreferencesEqual(a: PalettePreference, b: PalettePreference): boolean {
  return (
    a.id === b.id &&
    a.custom.hue === b.custom.hue &&
    a.custom.harmony === b.custom.harmony &&
    a.custom.chroma === b.custom.chroma &&
    a.custom.tint === b.custom.tint
  );
}

/**
 * Reads ONLY explicitly persisted user preferences from browser storage (never synthesized
 * defaults), excluding strictly device-local viewport geometry (`sidebarWidth`,
 * `sidebarCollapsed`, `inspectorWidth`, `terminalBottomHeight`).
 */
export function readExplicitLocalSyncedPreferences(
  storage?: Pick<Storage, "getItem"> | null,
): SyncedUiPreferences {
  const store = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
  if (!store) return {};

  const out: SyncedUiPreferences = {};

  try {
    const rawLocale = store.getItem(LOCALE_STORAGE_KEY);
    if (rawLocale && rawLocale !== PSEUDO_LOCALE && isLocalePreference(rawLocale)) {
      out.locale = rawLocale;
    }
  } catch {
    // Ignore storage read failures
  }

  try {
    const rawTheme = store.getItem(THEME_STORAGE_KEY);
    if (isThemePreference(rawTheme)) {
      out.theme = rawTheme;
    }
  } catch {
    // Ignore storage read failures
  }

  try {
    const rawPalette = store.getItem(PALETTE_STORAGE_KEY);
    if (rawPalette) {
      const parsed = JSON.parse(rawPalette) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        out.palette = sanitizePalettePreference(parsed);
      }
    }
  } catch {
    // Ignore malformed palette cache
  }

  try {
    const rawUiPrefs = store.getItem(UI_PREFS_STORAGE_KEY);
    if (rawUiPrefs) {
      const parsed = JSON.parse(rawUiPrefs) as Record<string, unknown>;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        if (isSendShortcut(parsed.sendShortcut)) {
          out.sendShortcut = parsed.sendShortcut;
        }
        if (isDiffDefaultExpand(parsed.diffDefaultExpand)) {
          out.diffDefaultExpand = parsed.diffDefaultExpand;
        }
        if (isDiffDefaultStyle(parsed.diffDefaultStyle)) {
          out.diffDefaultStyle = parsed.diffDefaultStyle;
        }
        if (isSidebarGroupBy(parsed.sidebarGroupBy)) {
          out.sidebarGroupBy = parsed.sidebarGroupBy;
        }
        if (isTerminalDock(parsed.terminalDock)) {
          out.terminalDock = parsed.terminalDock;
        }
      }
    }
  } catch {
    // Ignore malformed UI prefs cache
  }

  return out;
}

/**
 * Reconciles Hub-persisted `uiPreferences` against explicitly stored browser preferences:
 * - Any key defined on the Hub wins and is applied locally (updating localStorage boot cache).
 * - Any key still `undefined` on the Hub that is explicitly present in localStorage is
 *   preserved locally and scheduled for a one-time backfill to the Hub.
 * - Pending local keys currently awaiting debounced flush are never overwritten by stale echoes.
 */
export function reconcileHubUiPreferences(
  hubPrefs: SyncedUiPreferences | undefined,
  localExplicit: SyncedUiPreferences,
  options?: {
    hasUrlLocaleOverride?: boolean;
    pendingKeys?: ReadonlySet<keyof SyncedUiPreferences>;
  },
): ReconciledUiPreferences {
  const toApply: ReconciledUiPreferences["toApply"] = {};
  const uiPatch: Partial<SyncedInterfacePrefsSlice> = {};
  const backfill: SyncedUiPreferences = {};
  const pendingKeys = options?.pendingKeys;

  if (!options?.hasUrlLocaleOverride && !pendingKeys?.has("locale")) {
    if (hubPrefs?.locale !== undefined) {
      if (hubPrefs.locale !== PSEUDO_LOCALE && isLocalePreference(hubPrefs.locale)) {
        toApply.locale = hubPrefs.locale;
      }
    } else if (localExplicit.locale !== undefined) {
      backfill.locale = localExplicit.locale;
    }
  }

  if (!pendingKeys?.has("theme")) {
    if (hubPrefs?.theme !== undefined) {
      if (isThemePreference(hubPrefs.theme)) {
        toApply.theme = hubPrefs.theme;
      }
    } else if (localExplicit.theme !== undefined) {
      backfill.theme = localExplicit.theme;
    }
  }

  if (!pendingKeys?.has("palette")) {
    if (hubPrefs?.palette !== undefined) {
      toApply.palette = sanitizePalettePreference(hubPrefs.palette);
    } else if (localExplicit.palette !== undefined) {
      backfill.palette = localExplicit.palette;
    }
  }

  if (!pendingKeys?.has("sendShortcut")) {
    if (hubPrefs?.sendShortcut !== undefined && isSendShortcut(hubPrefs.sendShortcut)) {
      uiPatch.sendShortcut = hubPrefs.sendShortcut;
    } else if (hubPrefs?.sendShortcut === undefined && localExplicit.sendShortcut !== undefined) {
      backfill.sendShortcut = localExplicit.sendShortcut;
    }
  }

  if (!pendingKeys?.has("diffDefaultExpand")) {
    if (
      hubPrefs?.diffDefaultExpand !== undefined &&
      isDiffDefaultExpand(hubPrefs.diffDefaultExpand)
    ) {
      uiPatch.diffDefaultExpand = hubPrefs.diffDefaultExpand;
    } else if (
      hubPrefs?.diffDefaultExpand === undefined &&
      localExplicit.diffDefaultExpand !== undefined
    ) {
      backfill.diffDefaultExpand = localExplicit.diffDefaultExpand;
    }
  }

  if (!pendingKeys?.has("diffDefaultStyle")) {
    if (hubPrefs?.diffDefaultStyle !== undefined && isDiffDefaultStyle(hubPrefs.diffDefaultStyle)) {
      uiPatch.diffDefaultStyle = hubPrefs.diffDefaultStyle;
    } else if (
      hubPrefs?.diffDefaultStyle === undefined &&
      localExplicit.diffDefaultStyle !== undefined
    ) {
      backfill.diffDefaultStyle = localExplicit.diffDefaultStyle;
    }
  }

  if (!pendingKeys?.has("sidebarGroupBy")) {
    if (hubPrefs?.sidebarGroupBy !== undefined && isSidebarGroupBy(hubPrefs.sidebarGroupBy)) {
      uiPatch.sidebarGroupBy = hubPrefs.sidebarGroupBy;
    } else if (
      hubPrefs?.sidebarGroupBy === undefined &&
      localExplicit.sidebarGroupBy !== undefined
    ) {
      backfill.sidebarGroupBy = localExplicit.sidebarGroupBy;
    }
  }

  if (!pendingKeys?.has("terminalDock")) {
    if (hubPrefs?.terminalDock !== undefined && isTerminalDock(hubPrefs.terminalDock)) {
      uiPatch.terminalDock = hubPrefs.terminalDock;
    } else if (hubPrefs?.terminalDock === undefined && localExplicit.terminalDock !== undefined) {
      backfill.terminalDock = localExplicit.terminalDock;
    }
  }

  if (Object.keys(uiPatch).length > 0) {
    toApply.uiPatch = uiPatch;
  }

  return {
    toApply,
    backfillPatch: Object.keys(backfill).length > 0 ? backfill : null,
  };
}

/**
 * Extracts only the Hub-synced fields from a partial `UiPreferences` update,
 * returning `null` when the change only touches device-local viewport state.
 */
export function extractSyncedUiPreferencePatch(
  patch: Partial<SyncedInterfacePrefsSlice> & Record<string, unknown>,
): SyncedUiPreferences | null {
  const synced: SyncedUiPreferences = {};
  if (patch.sendShortcut !== undefined && isSendShortcut(patch.sendShortcut)) {
    synced.sendShortcut = patch.sendShortcut;
  }
  if (patch.diffDefaultExpand !== undefined && isDiffDefaultExpand(patch.diffDefaultExpand)) {
    synced.diffDefaultExpand = patch.diffDefaultExpand;
  }
  if (patch.diffDefaultStyle !== undefined && isDiffDefaultStyle(patch.diffDefaultStyle)) {
    synced.diffDefaultStyle = patch.diffDefaultStyle;
  }
  if (patch.sidebarGroupBy !== undefined && isSidebarGroupBy(patch.sidebarGroupBy)) {
    synced.sidebarGroupBy = patch.sidebarGroupBy;
  }
  if (patch.terminalDock !== undefined && isTerminalDock(patch.terminalDock)) {
    synced.terminalDock = patch.terminalDock;
  }
  return Object.keys(synced).length > 0 ? synced : null;
}
