/**
 * Coordinates the static HTML `#vael-boot-splash` overlay with React hydration
 * so startup transitions smoothly from initial paint to the hydrated workspace
 * with zero icon displacement or duplicate loading screens.
 */

export const BOOT_SPLASH_ID = "vael-boot-splash";
export const BOOT_STYLE_ID = "vael-boot-style";
const BOOT_LABEL_SELECTOR = ".vael-boot-label";
const BOOT_EXIT_FALLBACK_MS = 220;

export interface BootSplashElementLike {
  dataset: Record<string, string | undefined>;
  querySelector(selector: string): { textContent: string | null } | null;
  addEventListener(type: string, listener: (event: Event) => void): void;
  removeEventListener(type: string, listener: (event: Event) => void): void;
  remove(): void;
}

export interface BootSplashDocumentLike {
  getElementById(id: string): BootSplashElementLike | { remove(): void } | null;
}

export interface BootSplashWindowLike {
  matchMedia?: (query: string) => { matches: boolean };
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
}

function isSplashElement(
  el: BootSplashElementLike | { remove(): void } | null,
): el is BootSplashElementLike {
  return Boolean(el && "dataset" in el && "querySelector" in el);
}

/**
 * Updates the status caption inside `#vael-boot-splash` in-place while the app
 * is still bootstrapping, keeping the splash mark and sweep bar completely still.
 */
export function updateBootSplashLabel(label: string, doc: BootSplashDocumentLike = document): void {
  const splash = doc.getElementById(BOOT_SPLASH_ID);
  if (!isSplashElement(splash) || splash.dataset.exiting === "true") return;
  const labelEl = splash.querySelector(BOOT_LABEL_SELECTOR);
  if (labelEl && labelEl.textContent !== label) {
    labelEl.textContent = label;
  }
}

/**
 * Fades out `#vael-boot-splash` once React has committed the initial app view
 * underneath it, then removes both `#vael-boot-splash` and `#vael-boot-style`.
 * Safe to invoke multiple times (idempotent under React StrictMode).
 */
export function dismissBootSplash(
  doc: BootSplashDocumentLike = document,
  win: BootSplashWindowLike = window,
): void {
  const rawSplash = doc.getElementById(BOOT_SPLASH_ID);
  const style = doc.getElementById(BOOT_STYLE_ID);

  if (!isSplashElement(rawSplash)) {
    style?.remove();
    return;
  }

  const splash = rawSplash;
  if (splash.dataset.exiting === "true") {
    return;
  }

  splash.dataset.exiting = "true";

  const cleanup = () => {
    splash.remove();
    doc.getElementById(BOOT_STYLE_ID)?.remove();
  };

  const prefersReducedMotion = Boolean(
    win.matchMedia?.("(prefers-reduced-motion: reduce)").matches,
  );
  if (prefersReducedMotion) {
    cleanup();
    return;
  }

  let settled = false;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

  const finish = () => {
    if (settled) return;
    settled = true;
    splash.removeEventListener("transitionend", onTransitionEnd);
    if (fallbackTimer !== null) {
      win.clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    cleanup();
  };

  const onTransitionEnd = (event: Event) => {
    if ((event.target as unknown) !== splash) return;
    if (
      "propertyName" in event &&
      typeof event.propertyName === "string" &&
      event.propertyName !== "opacity"
    ) {
      return;
    }
    finish();
  };

  splash.addEventListener("transitionend", onTransitionEnd);
  fallbackTimer = win.setTimeout(finish, BOOT_EXIT_FALLBACK_MS);
}
