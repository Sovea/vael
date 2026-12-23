import { describe, expect, it } from "vitest";
import {
  getSystemTheme,
  isThemePreference,
  loadThemePreference,
  resolveTheme,
  saveThemePreference,
  subscribeSystemTheme,
  THEME_STORAGE_KEY,
} from "./theme.js";

describe("theme preference helpers", () => {
  it("defaults to system when storage is empty or contains an invalid value", () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => {
        map.set(k, v);
      },
    };

    expect(loadThemePreference(storage)).toBe("system");

    map.set(THEME_STORAGE_KEY, "sepia");
    expect(loadThemePreference(storage)).toBe("system");

    saveThemePreference("light", storage);
    expect(map.get(THEME_STORAGE_KEY)).toBe("light");
    expect(loadThemePreference(storage)).toBe("light");

    saveThemePreference("dark", storage);
    expect(loadThemePreference(storage)).toBe("dark");

    saveThemePreference("system", storage);
    expect(loadThemePreference(storage)).toBe("system");
  });

  it("validates preferences and resolves effective theme across all combinations", () => {
    expect(isThemePreference("system")).toBe(true);
    expect(isThemePreference("dark")).toBe(true);
    expect(isThemePreference("light")).toBe(true);
    expect(isThemePreference("auto")).toBe(false);
    expect(isThemePreference(null)).toBe(false);

    expect(resolveTheme("system", "dark")).toBe("dark");
    expect(resolveTheme("system", "light")).toBe("light");
    expect(resolveTheme("dark", "light")).toBe("dark");
    expect(resolveTheme("dark", "dark")).toBe("dark");
    expect(resolveTheme("light", "dark")).toBe("light");
    expect(resolveTheme("light", "light")).toBe("light");
  });

  it("reads and subscribes to OS color-scheme changes cleanly", () => {
    expect(getSystemTheme(() => ({ matches: true }))).toBe("dark");
    expect(getSystemTheme(() => ({ matches: false }))).toBe("light");

    const listeners = new Set<(event: MediaQueryListEvent) => void>();
    const fakeMql = {
      matches: true,
      media: "(prefers-color-scheme: dark)",
      onchange: null,
      addEventListener: (_type: string, cb: (event: MediaQueryListEvent) => void) => {
        listeners.add(cb);
      },
      removeEventListener: (_type: string, cb: (event: MediaQueryListEvent) => void) => {
        listeners.delete(cb);
      },
      dispatchEvent: () => true,
      addListener: () => {},
      removeListener: () => {},
    } as unknown as MediaQueryList;

    const observed: Array<"dark" | "light"> = [];
    const unsubscribe = subscribeSystemTheme(
      (next) => observed.push(next),
      () => fakeMql,
    );

    const emit = (matches: boolean) => {
      for (const cb of listeners) {
        cb({ matches } as MediaQueryListEvent);
      }
    };

    emit(false);
    emit(true);
    unsubscribe();
    emit(false);

    expect(observed).toEqual(["light", "dark"]);
  });
});
