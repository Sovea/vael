import { describe, expect, it, vi } from "vitest";
import {
  BOOT_SPLASH_ID,
  BOOT_STYLE_ID,
  type BootSplashDocumentLike,
  type BootSplashElementLike,
  type BootSplashWindowLike,
  dismissBootSplash,
  updateBootSplashLabel,
} from "./boot-splash.js";

function createFakeEnv(opts: { reducedMotion?: boolean; withSplash?: boolean } = {}) {
  const listeners = new Map<string, Set<(event: Event) => void>>();
  let splashRemoved = false;
  let styleRemoved = false;
  const labelNode = { textContent: "Starting Vael…" as string | null };

  const splash: BootSplashElementLike = {
    dataset: {},
    querySelector(selector: string) {
      return selector === ".vael-boot-label" ? labelNode : null;
    },
    addEventListener(type, listener) {
      const set = listeners.get(type) ?? new Set();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener);
    },
    remove() {
      splashRemoved = true;
    },
  };

  const style = {
    remove() {
      styleRemoved = true;
    },
  };

  const doc: BootSplashDocumentLike = {
    getElementById(id: string) {
      if (id === BOOT_SPLASH_ID) {
        return opts.withSplash === false || splashRemoved ? null : splash;
      }
      if (id === BOOT_STYLE_ID) {
        return styleRemoved ? null : style;
      }
      return null;
    },
  };

  const win: BootSplashWindowLike = {
    matchMedia: () => ({ matches: Boolean(opts.reducedMotion) }),
    setTimeout,
    clearTimeout,
  };

  const dispatchTransitionEnd = (propertyName: string, target: unknown = splash) => {
    for (const listener of [...(listeners.get("transitionend") ?? [])]) {
      listener({ target, propertyName } as unknown as Event);
    }
  };

  return {
    splash,
    labelNode,
    doc,
    win,
    dispatchTransitionEnd,
    isSplashRemoved: () => splashRemoved,
    isStyleRemoved: () => styleRemoved,
  };
}

describe("boot-splash controller", () => {
  it("updates caption text in-place until splash begins exiting", () => {
    const env = createFakeEnv();
    updateBootSplashLabel("Loading workspace…", env.doc);
    expect(env.labelNode.textContent).toBe("Loading workspace…");

    env.splash.dataset.exiting = "true";
    updateBootSplashLabel("Should not overwrite", env.doc);
    expect(env.labelNode.textContent).toBe("Loading workspace…");
  });

  it("fades out on dismiss and removes splash + style only after opacity transitionend", () => {
    vi.useFakeTimers();
    try {
      const env = createFakeEnv();
      dismissBootSplash(env.doc, env.win);

      expect(env.splash.dataset.exiting).toBe("true");
      expect(env.isSplashRemoved()).toBe(false);
      expect(env.isStyleRemoved()).toBe(false);

      // Ignore unrelated transition properties
      env.dispatchTransitionEnd("transform");
      expect(env.isSplashRemoved()).toBe(false);

      // Opacity transition completion removes both splash and inline boot stylesheet
      env.dispatchTransitionEnd("opacity");
      expect(env.isSplashRemoved()).toBe(true);
      expect(env.isStyleRemoved()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cleans up via fallback timer if transitionend never fires and stays idempotent", () => {
    vi.useFakeTimers();
    try {
      const env = createFakeEnv();
      dismissBootSplash(env.doc, env.win);
      // Repeated call under StrictMode is a no-op
      dismissBootSplash(env.doc, env.win);

      expect(env.isSplashRemoved()).toBe(false);
      vi.advanceTimersByTime(230);
      expect(env.isSplashRemoved()).toBe(true);
      expect(env.isStyleRemoved()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("removes splash and style immediately when prefers-reduced-motion is enabled", () => {
    const env = createFakeEnv({ reducedMotion: true });
    dismissBootSplash(env.doc, env.win);
    expect(env.isSplashRemoved()).toBe(true);
    expect(env.isStyleRemoved()).toBe(true);
  });

  it("still cleans up inline boot style if splash element is already absent", () => {
    const env = createFakeEnv({ withSplash: false });
    dismissBootSplash(env.doc, env.win);
    expect(env.isStyleRemoved()).toBe(true);
  });
});
