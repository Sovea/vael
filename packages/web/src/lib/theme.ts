import { getHostBridge } from "../host/index.js";
import { syncThemeColorMeta } from "./pwa.js";

export type ThemePreference = "system" | "dark" | "light";
export type ResolvedTheme = "dark" | "light";

export const THEME_STORAGE_KEY = "vael.theme.v1";

const DARK_MEDIA_QUERY = "(prefers-color-scheme: dark)";

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === "system" || value === "dark" || value === "light";
}

export function loadThemePreference(storage?: Pick<Storage, "getItem"> | null): ThemePreference {
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    const raw = store?.getItem(THEME_STORAGE_KEY);
    return isThemePreference(raw) ? raw : "system";
  } catch {
    return "system";
  }
}

export function saveThemePreference(
  preference: ThemePreference,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    store?.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    // Ignore storage quota / private mode failures
  }
}

export function getSystemTheme(
  matchMediaFn?: ((query: string) => Pick<MediaQueryList, "matches">) | null,
): ResolvedTheme {
  const matcher =
    matchMediaFn ??
    (typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia.bind(window)
      : null);
  if (!matcher) return "dark";
  try {
    return matcher(DARK_MEDIA_QUERY).matches ? "dark" : "light";
  } catch {
    return "dark";
  }
}

export function resolveTheme(
  preference: ThemePreference,
  systemTheme: ResolvedTheme,
): ResolvedTheme {
  return preference === "system" ? systemTheme : preference;
}

export function applyResolvedTheme(theme: ResolvedTheme, customThemeColor?: string): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.setAttribute("data-theme", theme);
  root.style.colorScheme = theme;
  syncThemeColorMeta(theme, customThemeColor);

  const host = getHostBridge();
  if (host.setTitleBarTheme) {
    void host.setTitleBarTheme({
      theme,
      backgroundColor: theme === "light" ? "#fcfcfc" : "#101011",
      symbolColor: theme === "light" ? "#151518" : "#a2a2ac",
      height: 44,
    });
  }
}

export function subscribeSystemTheme(
  onChange: (systemTheme: ResolvedTheme) => void,
  matchMediaFn?: ((query: string) => MediaQueryList) | null,
): () => void {
  const matcher =
    matchMediaFn ??
    (typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia.bind(window)
      : null);
  if (!matcher) return () => {};

  const mql = matcher(DARK_MEDIA_QUERY);
  const handleChange = (event: MediaQueryListEvent | MediaQueryList) => {
    onChange(event.matches ? "dark" : "light");
  };

  if (typeof mql.addEventListener === "function") {
    mql.addEventListener("change", handleChange);
    return () => mql.removeEventListener("change", handleChange);
  }

  // Legacy Safari fallback
  const legacyMql = mql as MediaQueryList & {
    addListener?: (cb: (e: MediaQueryListEvent) => void) => void;
    removeListener?: (cb: (e: MediaQueryListEvent) => void) => void;
  };
  if (typeof legacyMql.addListener === "function") {
    legacyMql.addListener(handleChange);
    return () => legacyMql.removeListener?.(handleChange);
  }

  return () => {};
}

export function subscribeThemeStorage(onChange: (preference: ThemePreference) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handleStorage = (event: StorageEvent) => {
    if (event.key !== THEME_STORAGE_KEY) return;
    onChange(isThemePreference(event.newValue) ? event.newValue : "system");
  };
  window.addEventListener("storage", handleStorage);
  return () => window.removeEventListener("storage", handleStorage);
}
