import { describe, expect, it } from "vitest";
import {
  applyWindowControlsOverlayMetrics,
  computeWindowControlsOverlayMetrics,
  detectSafariPlatform,
  isPwaInstallDismissed,
  isPwaWcoHintDismissed,
  PWA_INSTALL_DISMISS_COOLDOWN_MS,
  PWA_INSTALL_DISMISS_STORAGE_KEY,
  PWA_WCO_HINT_DISMISS_STORAGE_KEY,
  resolvePwaInstallCapability,
  savePwaInstallDismissal,
  savePwaWcoHintDismissal,
  shouldShowPwaWcoHint,
} from "./pwa.js";

function createFakeRoot() {
  const dataset: Record<string, string | undefined> = {};
  const properties = new Map<string, string>();
  return {
    dataset,
    properties,
    style: {
      setProperty(name: string, value: string) {
        properties.set(name, value);
      },
      removeProperty(name: string) {
        properties.delete(name);
      },
    },
  };
}

describe("Window Controls Overlay metrics", () => {
  it("computes both left traffic-light inset and right browser controls inset on macOS", () => {
    const metrics = computeWindowControlsOverlayMetrics(
      true,
      { x: 78, y: 0, width: 1272, height: 38 },
      1440,
    );

    expect(metrics).toEqual({
      active: true,
      leftInset: 78,
      rightInset: 90,
      height: 38,
    });
  });

  it("computes right-only window button inset on Windows", () => {
    const metrics = computeWindowControlsOverlayMetrics(
      true,
      { x: 0, y: 0, width: 1245, height: 33 },
      1440,
    );

    expect(metrics).toEqual({
      active: true,
      leftInset: 0,
      rightInset: 195,
      height: 33,
    });
  });

  it("returns inactive zero metrics when overlay is hidden or has zero height", () => {
    expect(
      computeWindowControlsOverlayMetrics(false, { x: 78, y: 0, width: 1200, height: 38 }, 1440),
    ).toEqual({
      active: false,
      leftInset: 0,
      rightInset: 0,
      height: 0,
    });

    expect(
      computeWindowControlsOverlayMetrics(true, { x: 0, y: 0, width: 1440, height: 0 }, 1440),
    ).toEqual({
      active: false,
      leftInset: 0,
      rightInset: 0,
      height: 0,
    });

    expect(computeWindowControlsOverlayMetrics(true, null, 1440)).toEqual({
      active: false,
      leftInset: 0,
      rightInset: 0,
      height: 0,
    });
  });

  it("clamps negative or overflowing rect geometry safely", () => {
    const metrics = computeWindowControlsOverlayMetrics(
      true,
      { x: -12, y: 0, width: 1600, height: 36.4 },
      1440,
    );

    expect(metrics).toEqual({
      active: true,
      leftInset: 0,
      rightInset: 0,
      height: 36,
    });
  });

  it("applies and clears root data attributes and CSS custom properties", () => {
    const root = createFakeRoot();

    applyWindowControlsOverlayMetrics(root, {
      active: true,
      leftInset: 76,
      rightInset: 84,
      height: 38,
    });

    expect(root.dataset.windowControlsOverlay).toBe("true");
    expect(root.dataset.wcoLeft).toBe("true");
    expect(root.dataset.wcoRight).toBe("true");
    expect(root.properties.get("--wco-left")).toBe("76px");
    expect(root.properties.get("--wco-right")).toBe("84px");
    expect(root.properties.get("--wco-height")).toBe("38px");

    applyWindowControlsOverlayMetrics(root, {
      active: true,
      leftInset: 0,
      rightInset: 185,
      height: 34,
    });

    expect(root.dataset.windowControlsOverlay).toBe("true");
    expect(root.dataset.wcoLeft).toBeUndefined();
    expect(root.dataset.wcoRight).toBe("true");
    expect(root.properties.get("--wco-left")).toBe("0px");
    expect(root.properties.get("--wco-right")).toBe("185px");
    expect(root.properties.get("--wco-height")).toBe("34px");

    applyWindowControlsOverlayMetrics(root, {
      active: false,
      leftInset: 0,
      rightInset: 0,
      height: 0,
    });

    expect(root.dataset.windowControlsOverlay).toBeUndefined();
    expect(root.dataset.wcoLeft).toBeUndefined();
    expect(root.dataset.wcoRight).toBeUndefined();
    expect(root.properties.get("--wco-left")).toBe("0px");
    expect(root.properties.get("--wco-right")).toBe("0px");
    expect(root.properties.get("--wco-height")).toBe("0px");
  });
});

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

  it("shows the one-time WCO collapse hint only on desktop standalone PWAs before WCO is enabled", () => {
    expect(
      shouldShowPwaWcoHint({
        isStandalone: true,
        supportsWindowControlsOverlay: true,
        isWindowControlsOverlay: false,
        isIos: false,
        wcoHintDismissed: false,
      }),
    ).toBe(true);

    // Hidden once WCO is active
    expect(
      shouldShowPwaWcoHint({
        isStandalone: true,
        supportsWindowControlsOverlay: true,
        isWindowControlsOverlay: true,
        isIos: false,
        wcoHintDismissed: false,
      }),
    ).toBe(false);

    // Hidden in browser tabs, non-WCO browsers, iOS, or after dismissal
    expect(
      shouldShowPwaWcoHint({
        isStandalone: false,
        supportsWindowControlsOverlay: true,
        isWindowControlsOverlay: false,
        isIos: false,
        wcoHintDismissed: false,
      }),
    ).toBe(false);
    expect(
      shouldShowPwaWcoHint({
        isStandalone: true,
        supportsWindowControlsOverlay: false,
        isWindowControlsOverlay: false,
        isIos: false,
        wcoHintDismissed: false,
      }),
    ).toBe(false);
    expect(
      shouldShowPwaWcoHint({
        isStandalone: true,
        supportsWindowControlsOverlay: true,
        isWindowControlsOverlay: false,
        isIos: true,
        wcoHintDismissed: false,
      }),
    ).toBe(false);
    expect(
      shouldShowPwaWcoHint({
        isStandalone: true,
        supportsWindowControlsOverlay: true,
        isWindowControlsOverlay: false,
        isIos: false,
        wcoHintDismissed: true,
      }),
    ).toBe(false);

    const map = new Map<string, string>();
    const storage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
    };
    expect(isPwaWcoHintDismissed(storage)).toBe(false);
    savePwaWcoHintDismissal(storage);
    expect(map.get(PWA_WCO_HINT_DISMISS_STORAGE_KEY)).toBe("1");
    expect(isPwaWcoHintDismissed(storage)).toBe(true);
  });
});
