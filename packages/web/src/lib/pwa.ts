import { BRAND } from "@vael/shared";

/**
 * PWA helpers: Service Worker registration, Web Push subscription lifecycle,
 * dynamic theme-color sync, Window Controls Overlay sync, and App Badging API.
 */

export interface WindowControlsOverlayRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowControlsOverlayMetrics {
  active: boolean;
  leftInset: number;
  rightInset: number;
  height: number;
}

export interface WindowControlsOverlayLike {
  readonly visible: boolean;
  getTitlebarAreaRect(): WindowControlsOverlayRect;
  addEventListener?(type: "geometrychange", listener: EventListenerOrEventListenerObject): void;
  removeEventListener?(type: "geometrychange", listener: EventListenerOrEventListenerObject): void;
}

export interface PwaEnvironment {
  isSecureContext: boolean;
  isStandalone: boolean;
  isWindowControlsOverlay: boolean;
  isIos: boolean;
  serviceWorkerSupported: boolean;
  pushSupported: boolean;
  notificationPermission: NotificationPermission | "unsupported";
}

let swRegistrationPromise: Promise<ServiceWorkerRegistration | null> | null = null;
let cachedPushSubscribed = false;

export function isWebPushSubscribedInSession(): boolean {
  return cachedPushSubscribed;
}

export function setWebPushSubscribedInSession(value: boolean): void {
  cachedPushSubscribed = value;
}

export function getPwaEnvironment(): PwaEnvironment {
  if (typeof window === "undefined") {
    return {
      isSecureContext: false,
      isStandalone: false,
      isWindowControlsOverlay: false,
      isIos: false,
      serviceWorkerSupported: false,
      pushSupported: false,
      notificationPermission: "unsupported",
    };
  }

  const nav = window.navigator as Navigator & {
    standalone?: boolean;
    windowControlsOverlay?: WindowControlsOverlayLike;
  };
  const ua = nav.userAgent ?? "";
  const isIos =
    /iPad|iPhone|iPod/i.test(ua) ||
    (ua.includes("Macintosh") && typeof document !== "undefined" && "ontouchend" in document);
  const isWindowControlsOverlay =
    Boolean(nav.windowControlsOverlay?.visible) ||
    window.matchMedia("(display-mode: window-controls-overlay)").matches;
  const isStandalone =
    Boolean(nav.standalone) ||
    isWindowControlsOverlay ||
    window.matchMedia("(display-mode: standalone)").matches;
  const serviceWorkerSupported = "serviceWorker" in nav;
  const pushSupported =
    window.isSecureContext &&
    serviceWorkerSupported &&
    "PushManager" in window &&
    "Notification" in window;

  return {
    isSecureContext: window.isSecureContext,
    isStandalone,
    isWindowControlsOverlay,
    isIos,
    serviceWorkerSupported,
    pushSupported,
    notificationPermission: "Notification" in window ? Notification.permission : "unsupported",
  };
}

export function registerVaelServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof window === "undefined") return Promise.resolve(null);
  if (!window.isSecureContext || !("serviceWorker" in window.navigator)) {
    return Promise.resolve(null);
  }
  if (!swRegistrationPromise) {
    swRegistrationPromise = window.navigator.serviceWorker
      .register("/sw.js", { scope: "/" })
      .then(async (reg) => {
        try {
          const existing = await reg.pushManager?.getSubscription();
          cachedPushSubscribed = Boolean(existing);
        } catch {
          // Ignore pushManager probe failure
        }
        return reg;
      })
      .catch(() => null);
  }
  return swRegistrationPromise;
}

export async function getExistingPushSubscription(): Promise<PushSubscription | null> {
  const reg = await registerVaelServiceWorker();
  if (!reg?.pushManager) return null;
  try {
    const sub = await reg.pushManager.getSubscription();
    cachedPushSubscribed = Boolean(sub);
    return sub;
  } catch {
    return null;
  }
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = window.atob(base64);
  const output = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i += 1) {
    output[i] = raw.charCodeAt(i);
  }
  return output;
}

export async function subscribeBrowserWebPush(vapidPublicKey: string): Promise<{
  endpoint: string;
  keys: { p256dh: string; auth: string };
}> {
  if (typeof window === "undefined" || !("Notification" in window)) {
    throw new Error("This browser does not support Web Push notifications.");
  }

  let permission = Notification.permission;
  if (permission === "default") {
    permission = await Notification.requestPermission();
  }
  if (permission !== "granted") {
    throw new Error(
      `Notification permission was denied. Enable notifications for ${BRAND.name} in your device or browser settings.`,
    );
  }

  const reg = await registerVaelServiceWorker();
  if (!reg?.pushManager) {
    throw new Error(
      `Service Worker PushManager is unavailable. Ensure ${BRAND.name} is opened over HTTPS (and installed to Home Screen on iOS).`,
    );
  }

  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
    });
  }

  const json = sub.toJSON();
  const p256dh = json.keys?.p256dh;
  const auth = json.keys?.auth;
  if (!sub.endpoint || !p256dh || !auth) {
    throw new Error("Browser returned an incomplete PushSubscription payload.");
  }

  cachedPushSubscribed = true;
  return {
    endpoint: sub.endpoint,
    keys: { p256dh, auth },
  };
}

export async function unsubscribeBrowserWebPush(): Promise<string | null> {
  const existing = await getExistingPushSubscription();
  if (!existing) {
    cachedPushSubscribed = false;
    return null;
  }
  const endpoint = existing.endpoint;
  try {
    await existing.unsubscribe();
  } catch {
    // Still clear server subscription if local unsubscribe fails
  }
  cachedPushSubscribed = false;
  return endpoint;
}

export function syncBrowserAppBadge(count: number): void {
  if (typeof window === "undefined") return;
  const nav = window.navigator as Navigator & {
    setAppBadge?: (contents?: number) => Promise<void>;
    clearAppBadge?: () => Promise<void>;
  };
  if (count > 0 && typeof nav.setAppBadge === "function") {
    void nav.setAppBadge(count).catch(() => {});
  } else if (count <= 0 && typeof nav.clearAppBadge === "function") {
    void nav.clearAppBadge().catch(() => {});
  }
}

export function syncThemeColorMeta(theme: "dark" | "light", customColor?: string): void {
  if (typeof document === "undefined") return;
  const color = customColor ?? (theme === "dark" ? "#0E0F14" : "#FDFDFF");
  // Browsers honor the first matching `<meta name="theme-color">`, so update/remove
  // any media-qualified static tags or place the active override first.
  const existing = Array.from(
    document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'),
  );
  let meta = existing.find((el) => !el.media) ?? null;
  for (const el of existing) {
    if (el !== meta) el.remove();
  }
  if (!meta) {
    meta = document.createElement("meta");
    meta.name = "theme-color";
    document.head.prepend(meta);
  }
  meta.content = color;
}

export interface MobileKeyboardEvaluationInput {
  innerHeight: number;
  visualHeight: number;
  visualWidth: number;
  visualScale: number;
  lastWidth: number;
  baselineHeight: number;
  hasEditableFocus: boolean;
}

export interface MobileKeyboardEvaluationResult {
  isKeyboardOpen: boolean;
  nextLastWidth: number;
  nextBaselineHeight: number;
}

const KEYBOARD_HEIGHT_DROP_THRESHOLD_PX = 120;
const WIDTH_RESET_THRESHOLD_PX = 40;

/**
 * Pure virtual-keyboard detector that distinguishes software keyboards from
 * foldable split-screen / multi-window resizes:
 * - iOS / overlay keyboards shrink `visualViewport.height` relative to `window.innerHeight`.
 * - Android `resizes-content` shrinks both `window.innerHeight` and `visualViewport.height`
 *   while an editable element has focus.
 * - Split-screen / freeform multi-window resizes shrink both without an editable focus,
 *   so `baselineHeight` recalibrates downward instead of getting stuck open.
 */
export function evaluateMobileKeyboardState({
  innerHeight,
  visualHeight,
  visualWidth,
  visualScale,
  lastWidth,
  baselineHeight,
  hasEditableFocus,
}: MobileKeyboardEvaluationInput): MobileKeyboardEvaluationResult {
  let nextLastWidth = lastWidth;
  let nextBaselineHeight = baselineHeight;
  const currentMaxHeight = Math.max(innerHeight, visualHeight);
  const zoomed = visualScale > 1.05;

  if (Math.abs(visualWidth - lastWidth) > WIDTH_RESET_THRESHOLD_PX) {
    nextLastWidth = visualWidth;
    nextBaselineHeight = currentMaxHeight;
  } else if (!zoomed) {
    const visualDeltaFromWindow = innerHeight - visualHeight;
    const baselineDrop = nextBaselineHeight - visualHeight;
    // Window itself shrank (e.g. foldable split-screen or freeform resize) while
    // no text control is focused -> adopt the new smaller window height as baseline.
    if (
      !hasEditableFocus &&
      visualDeltaFromWindow <= KEYBOARD_HEIGHT_DROP_THRESHOLD_PX &&
      baselineDrop > KEYBOARD_HEIGHT_DROP_THRESHOLD_PX
    ) {
      nextBaselineHeight = currentMaxHeight;
    } else {
      nextBaselineHeight = Math.max(nextBaselineHeight, currentMaxHeight);
    }
  }

  const visualDeltaFromWindow = innerHeight - visualHeight;
  const baselineDrop = nextBaselineHeight - visualHeight;
  const isKeyboardOpen =
    !zoomed &&
    (visualDeltaFromWindow > KEYBOARD_HEIGHT_DROP_THRESHOLD_PX ||
      (hasEditableFocus && baselineDrop > KEYBOARD_HEIGHT_DROP_THRESHOLD_PX));

  return {
    isKeyboardOpen,
    nextLastWidth,
    nextBaselineHeight,
  };
}

function isEditableActiveElement(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName?.toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA") return true;
  const htmlEl = el as HTMLElement;
  return htmlEl.isContentEditable === true || htmlEl.getAttribute?.("contenteditable") === "true";
}

/**
 * Syncs mobile virtual-keyboard viewport metrics (`--app-height`, `--app-offset-top`,
 * and `data-keyboard-open`) on touch devices so both iOS (which ignores
 * `interactive-widget=resizes-content`) and Android keep the composer and terminal
 * shortcut bar docked flush above the software keyboard without breaking iOS
 * standalone PWA full-bleed `100vh` sizing when the keyboard is closed, and without
 * misclassifying foldable split-screen resizes as an open keyboard.
 */
export function installMobileViewportSync(): () => void {
  if (typeof window === "undefined") return () => {};
  const vv = window.visualViewport;
  const isTouchDevice =
    window.matchMedia?.("(pointer: coarse)").matches || (navigator.maxTouchPoints ?? 0) > 0;
  if (!vv || !isTouchDevice) return () => {};

  const docEl = document.documentElement;
  let lastWidth = vv.width;
  let baselineHeight = Math.max(window.innerHeight, vv.height);
  let wasKeyboardOpen = false;
  let blurTimer: number | null = null;

  const sync = () => {
    const result = evaluateMobileKeyboardState({
      innerHeight: window.innerHeight,
      visualHeight: vv.height,
      visualWidth: vv.width,
      visualScale: vv.scale,
      lastWidth,
      baselineHeight,
      hasEditableFocus: isEditableActiveElement(document.activeElement),
    });
    lastWidth = result.nextLastWidth;
    baselineHeight = result.nextBaselineHeight;

    const { isKeyboardOpen } = result;
    const prevKeyboardOpen = docEl.dataset.keyboardOpen === "true";

    if (isKeyboardOpen) {
      wasKeyboardOpen = true;
      docEl.dataset.keyboardOpen = "true";
      docEl.style.setProperty("--app-height", `${Math.round(vv.height)}px`);
      docEl.style.setProperty("--app-offset-top", `${Math.max(0, Math.round(vv.offsetTop))}px`);
    } else {
      delete docEl.dataset.keyboardOpen;
      docEl.style.removeProperty("--app-height");
      docEl.style.setProperty("--app-offset-top", "0px");
      if (wasKeyboardOpen) {
        wasKeyboardOpen = false;
        if (window.scrollY !== 0) {
          window.scrollTo(0, 0);
        }
      }
    }

    if (prevKeyboardOpen !== isKeyboardOpen) {
      window.dispatchEvent(new Event("vael:viewport-sync"));
    }
  };

  const onOrientation = () => {
    lastWidth = vv.width;
    baselineHeight = Math.max(window.innerHeight, vv.height);
    window.setTimeout(sync, 120);
  };

  const onFocusOut = () => {
    if (blurTimer !== null) window.clearTimeout(blurTimer);
    blurTimer = window.setTimeout(() => {
      blurTimer = null;
      sync();
    }, 120);
  };

  vv.addEventListener("resize", sync);
  vv.addEventListener("scroll", sync);
  window.addEventListener("orientationchange", onOrientation);
  window.addEventListener("focusout", onFocusOut);
  sync();

  return () => {
    if (blurTimer !== null) window.clearTimeout(blurTimer);
    vv.removeEventListener("resize", sync);
    vv.removeEventListener("scroll", sync);
    window.removeEventListener("orientationchange", onOrientation);
    window.removeEventListener("focusout", onFocusOut);
    delete docEl.dataset.keyboardOpen;
    docEl.style.removeProperty("--app-height");
    docEl.style.removeProperty("--app-offset-top");
  };
}

export function computeWindowControlsOverlayMetrics(
  visible: boolean,
  rect: WindowControlsOverlayRect | null | undefined,
  viewportWidth: number,
): WindowControlsOverlayMetrics {
  if (!visible || !rect) {
    return { active: false, leftInset: 0, rightInset: 0, height: 0 };
  }

  const height = Number.isFinite(rect.height) ? Math.max(0, Math.round(rect.height)) : 0;
  if (height <= 0) {
    return { active: false, leftInset: 0, rightInset: 0, height: 0 };
  }

  const x = Number.isFinite(rect.x) ? Math.max(0, rect.x) : 0;
  const width = Number.isFinite(rect.width) ? Math.max(0, rect.width) : 0;
  const safeViewportWidth = Number.isFinite(viewportWidth) ? Math.max(0, viewportWidth) : 0;
  const leftInset = Math.round(x);
  const rightInset =
    safeViewportWidth > 0 ? Math.max(0, Math.round(safeViewportWidth - (x + width))) : 0;

  return {
    active: true,
    leftInset,
    rightInset,
    height,
  };
}

interface WcoTargetRoot {
  dataset: Record<string, string | undefined>;
  style: {
    setProperty(name: string, value: string): void;
    removeProperty(name: string): void;
  };
}

export function applyWindowControlsOverlayMetrics(
  root: WcoTargetRoot,
  metrics: WindowControlsOverlayMetrics,
): void {
  if (metrics.active) {
    root.dataset.windowControlsOverlay = "true";
    if (metrics.leftInset > 0) {
      root.dataset.wcoLeft = "true";
    } else {
      delete root.dataset.wcoLeft;
    }
    if (metrics.rightInset > 0) {
      root.dataset.wcoRight = "true";
    } else {
      delete root.dataset.wcoRight;
    }
    root.style.setProperty("--wco-left", `${metrics.leftInset}px`);
    root.style.setProperty("--wco-right", `${metrics.rightInset}px`);
    root.style.setProperty("--wco-height", `${metrics.height}px`);
  } else {
    delete root.dataset.windowControlsOverlay;
    delete root.dataset.wcoLeft;
    delete root.dataset.wcoRight;
    root.style.setProperty("--wco-left", "0px");
    root.style.setProperty("--wco-right", "0px");
    root.style.setProperty("--wco-height", "0px");
  }
}

/**
 * Keeps desktop PWA Window Controls Overlay insets (`--wco-left`, `--wco-right`,
 * `--wco-height`) and root data attributes in sync with OS window controls across
 * macOS (left traffic lights + right browser menu) and Windows (right window buttons).
 */
export function installWindowControlsOverlaySync(): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }

  const nav = window.navigator as Navigator & {
    windowControlsOverlay?: WindowControlsOverlayLike;
  };
  const wco = nav.windowControlsOverlay;
  if (!wco || typeof wco.getTitlebarAreaRect !== "function") {
    return () => {};
  }

  const docEl = document.documentElement;
  const sync = () => {
    let rect: WindowControlsOverlayRect | null = null;
    if (wco.visible) {
      try {
        rect = wco.getTitlebarAreaRect();
      } catch {
        rect = null;
      }
    }
    const metrics = computeWindowControlsOverlayMetrics(wco.visible, rect, window.innerWidth);
    applyWindowControlsOverlayMetrics(docEl, metrics);
  };

  wco.addEventListener?.("geometrychange", sync);
  window.addEventListener("resize", sync);
  sync();

  return () => {
    wco.removeEventListener?.("geometrychange", sync);
    window.removeEventListener("resize", sync);
    delete docEl.dataset.windowControlsOverlay;
    delete docEl.dataset.wcoLeft;
    delete docEl.dataset.wcoRight;
    docEl.style.removeProperty("--wco-left");
    docEl.style.removeProperty("--wco-right");
    docEl.style.removeProperty("--wco-height");
  };
}
