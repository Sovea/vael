import { describe, expect, it } from "vitest";
import {
  detectSafariPlatform,
  isPwaInstallDismissed,
  PWA_INSTALL_DISMISS_COOLDOWN_MS,
  PWA_INSTALL_DISMISS_STORAGE_KEY,
  resolvePwaInstallCapability,
  savePwaInstallDismissal,
} from "./pwa.js";

describe("PWA install capability & dismissal cooldown", () => {
  it("distinguishes macOS Safari, iPadOS Safari, iOS Safari, Chrome, Edge, and Firefox", () => {
    expect(
      detectSafariPlatform({
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
        maxTouchPoints: 0,
      }),
    ).toEqual({ isIos: false, isMacosSafari: true });

    expect(
      detectSafariPlatform({
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
        maxTouchPoints: 5,
      }),
    ).toEqual({ isIos: true, isMacosSafari: false });

    expect(
      detectSafariPlatform({
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
      }),
    ).toEqual({ isIos: true, isMacosSafari: false });

    expect(
      detectSafariPlatform({
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      }),
    ).toEqual({ isIos: false, isMacosSafari: false });

    expect(
      detectSafariPlatform({
        userAgent:
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
      }),
    ).toEqual({ isIos: false, isMacosSafari: false });

    expect(
      detectSafariPlatform({
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:133.0) Gecko/20100101 Firefox/133.0",
      }),
    ).toEqual({ isIos: false, isMacosSafari: false });
  });

  it("resolves install capability cleanly across all browser/security states", () => {
    expect(
      resolvePwaInstallCapability({
        isStandalone: true,
        installedInSession: false,
        isSecureContext: true,
        hasDeferredPrompt: false,
        isIos: false,
        isMacosSafari: false,
      }),
    ).toBe("installed");

    expect(
      resolvePwaInstallCapability({
        isStandalone: false,
        installedInSession: true,
        isSecureContext: true,
        hasDeferredPrompt: false,
        isIos: false,
        isMacosSafari: false,
      }),
    ).toBe("installed");

    expect(
      resolvePwaInstallCapability({
        isStandalone: false,
        installedInSession: false,
        isSecureContext: false,
        hasDeferredPrompt: true,
        isIos: true,
        isMacosSafari: false,
      }),
    ).toBe("insecure");

    expect(
      resolvePwaInstallCapability({
        isStandalone: false,
        installedInSession: false,
        isSecureContext: true,
        hasDeferredPrompt: true,
        isIos: false,
        isMacosSafari: false,
      }),
    ).toBe("native");

    expect(
      resolvePwaInstallCapability({
        isStandalone: false,
        installedInSession: false,
        isSecureContext: true,
        hasDeferredPrompt: false,
        isIos: true,
        isMacosSafari: false,
      }),
    ).toBe("safari-ios");

    expect(
      resolvePwaInstallCapability({
        isStandalone: false,
        installedInSession: false,
        isSecureContext: true,
        hasDeferredPrompt: false,
        isIos: false,
        isMacosSafari: true,
      }),
    ).toBe("safari-macos");

    expect(
      resolvePwaInstallCapability({
        isStandalone: false,
        installedInSession: false,
        isSecureContext: true,
        hasDeferredPrompt: false,
        isIos: false,
        isMacosSafari: false,
      }),
    ).toBe("unsupported");
  });

  it("persists and expires the 14-day install prompt dismissal cooldown", () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
    };

    const t0 = 1_700_000_000_000;
    expect(isPwaInstallDismissed(t0, storage)).toBe(false);

    const until = savePwaInstallDismissal(t0, storage);
    expect(until).toBe(t0 + PWA_INSTALL_DISMISS_COOLDOWN_MS);
    expect(map.get(PWA_INSTALL_DISMISS_STORAGE_KEY)).toBe(String(until));

    expect(isPwaInstallDismissed(t0 + 1000, storage)).toBe(true);
    expect(isPwaInstallDismissed(until - 1, storage)).toBe(true);
    expect(isPwaInstallDismissed(until, storage)).toBe(false);
    expect(isPwaInstallDismissed(until + 1, storage)).toBe(false);

    map.set(PWA_INSTALL_DISMISS_STORAGE_KEY, "not-a-number");
    expect(isPwaInstallDismissed(t0, storage)).toBe(false);
  });
});
