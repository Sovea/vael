import { describe, expect, it } from "vitest";
import {
  LOCALE_STORAGE_KEY,
  loadLocalePreference,
  resolveBrowserLocale,
  saveLocalePreference,
} from "./locale.js";

function createMemoryStorage(initial: Record<string, string> = {}) {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

describe("web locale helpers", () => {
  it("loads and persists valid locale preferences with system default", () => {
    const empty = createMemoryStorage();
    expect(loadLocalePreference(empty)).toBe("system");

    saveLocalePreference("zh-CN", empty);
    expect(empty.getItem(LOCALE_STORAGE_KEY)).toBe("zh-CN");
    expect(loadLocalePreference(empty)).toBe("zh-CN");

    const invalid = createMemoryStorage({ [LOCALE_STORAGE_KEY]: "klingon" });
    expect(loadLocalePreference(invalid)).toBe("system");
  });

  it("resolves browser locales with BCP 47 matching", () => {
    expect(resolveBrowserLocale("system", ["zh-Hans-CN", "en-US"])).toBe("zh-CN");
    expect(resolveBrowserLocale("system", ["en-GB"])).toBe("en");
    expect(resolveBrowserLocale("en", ["zh-CN"])).toBe("en");
    expect(resolveBrowserLocale("pseudo", ["zh-CN"])).toBe("pseudo");
  });
});
