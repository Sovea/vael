import { BRAND } from "@vael/shared";

/**
 * PWA helpers: Service Worker registration, Web Push subscription lifecycle,
 * dynamic theme-color sync, Window Controls Overlay sync, install prompts,
 * and App Badging API.
 */

export interface BeforeInstallPromptEvent extends Event {
  readonly platforms?: string[];
  readonly userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
  prompt(): Promise<void>;
}

export type PwaInstallCapability =
  | "installed"
  | "native"
  | "safari-ios"
  | "safari-macos"
  | "insecure"
  | "unsupported";

export interface PwaInstallSnapshot {
  capability: PwaInstallCapability;
  isStandalone: boolean;
  isWindowControlsOverlay: boolean;
  supportsWindowControlsOverlay: boolean;
  isSecureContext: boolean;
  isIos: boolean;
  isMacosSafari: boolean;
  dismissed: boolean;
  canShowProactivePrompt: boolean;
  wcoHintDismissed: boolean;
  canShowWcoHint: boolean;
  installing: boolean;
}

export const PWA_INSTALL_DISMISS_STORAGE_KEY = "vael.pwa.installDismissedUntil.v1";
export const PWA_INSTALL_DISMISS_COOLDOWN_MS = 14 * 24 * 60 * 60 * 1000;
export const PWA_WCO_HINT_DISMISS_STORAGE_KEY = "vael.pwa.wcoHintDismissed.v1";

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

export interface PwaPlatformSignals {
  userAgent: string;
  maxTouchPoints?: number;
  hasTouchEnd?: boolean;
}

export function detectSafariPlatform(signals: PwaPlatformSignals): {
  isIos: boolean;
  isMacosSafari: boolean;
} {
  const ua = signals.userAgent ?? "";
  const isIos =
    /iPad|iPhone|iPod/i.test(ua) ||
    (ua.includes("Macintosh") &&
      (Boolean(signals.hasTouchEnd) || (signals.maxTouchPoints ?? 0) > 1));
  const isSafariEngine =
    ua.includes("Safari") && !/Chrome|Chromium|CriOS|Edg|EdgiOS|OPR|Firefox|FxiOS|Arc/i.test(ua);
  const isMacosSafari = !isIos && ua.includes("Macintosh") && isSafariEngine;
  return { isIos, isMacosSafari };
}

export function resolvePwaInstallCapability(input: {
  isStandalone: boolean;
  installedInSession: boolean;
  isSecureContext: boolean;
  hasDeferredPrompt: boolean;
  isIos: boolean;
  isMacosSafari: boolean;
}): PwaInstallCapability {
  if (input.isStandalone || input.installedInSession) return "installed";
  if (!input.isSecureContext) return "insecure";
  if (input.hasDeferredPrompt) return "native";
  if (input.isIos) return "safari-ios";
  if (input.isMacosSafari) return "safari-macos";
  return "unsupported";
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

function getBrowserLocalStorage(): StorageLike | null {
  try {
    return typeof window !== "undefined" ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function isPwaInstallDismissed(
  nowMs = Date.now(),
  storage: StorageLike | null = getBrowserLocalStorage(),
): boolean {
  if (!storage) return false;
  try {
    const raw = storage.getItem(PWA_INSTALL_DISMISS_STORAGE_KEY);
    if (!raw) return false;
    const until = Number(raw);
    return Number.isFinite(until) && until > nowMs;
  } catch {
    return false;
  }
}

export function savePwaInstallDismissal(
  nowMs = Date.now(),
  storage: StorageLike | null = getBrowserLocalStorage(),
  cooldownMs = PWA_INSTALL_DISMISS_COOLDOWN_MS,
): number {
  const until = nowMs + cooldownMs;
  if (storage) {
    try {
      storage.setItem(PWA_INSTALL_DISMISS_STORAGE_KEY, String(until));
    } catch {
      // Ignore storage quota / privacy mode errors
    }
  }
  return until;
}

export function isPwaWcoHintDismissed(
  storage: StorageLike | null = getBrowserLocalStorage(),
): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(PWA_WCO_HINT_DISMISS_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function savePwaWcoHintDismissal(
  storage: StorageLike | null = getBrowserLocalStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(PWA_WCO_HINT_DISMISS_STORAGE_KEY, "1");
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

export function shouldShowPwaWcoHint(input: {
  isStandalone: boolean;
  supportsWindowControlsOverlay: boolean;
  isWindowControlsOverlay: boolean;
  isIos: boolean;
  wcoHintDismissed: boolean;
}): boolean {
  return (
    input.isStandalone &&
    input.supportsWindowControlsOverlay &&
    !input.isWindowControlsOverlay &&
    !input.isIos &&
    !input.wcoHintDismissed
  );
}

const SERVER_PWA_INSTALL_SNAPSHOT: PwaInstallSnapshot = {
  capability: "unsupported",
  isStandalone: false,
  isWindowControlsOverlay: false,
  supportsWindowControlsOverlay: false,
  isSecureContext: false,
  isIos: false,
  isMacosSafari: false,
  dismissed: false,
  canShowProactivePrompt: false,
  wcoHintDismissed: false,
  canShowWcoHint: false,
  installing: false,
};

let pwaInstallInitialized = false;
let deferredInstallPrompt: BeforeInstallPromptEvent | null = null;
let pwaInstalledInSession = false;
let pwaInstalling = false;
let currentInstallSnapshot: PwaInstallSnapshot = SERVER_PWA_INSTALL_SNAPSHOT;
const pwaInstallListeners = new Set<() => void>();

function buildPwaInstallSnapshot(): PwaInstallSnapshot {
  if (typeof window === "undefined") {
    return SERVER_PWA_INSTALL_SNAPSHOT;
  }

  const env = getPwaEnvironment();
  const nav = window.navigator as Navigator & {
    windowControlsOverlay?: WindowControlsOverlayLike;
  };
  const supportsWindowControlsOverlay = Boolean(nav.windowControlsOverlay);
  const { isIos, isMacosSafari } = detectSafariPlatform({
    userAgent: window.navigator.userAgent ?? "",
    maxTouchPoints: window.navigator.maxTouchPoints ?? 0,
    hasTouchEnd: typeof document !== "undefined" && "ontouchend" in document,
  });
  const capability = resolvePwaInstallCapability({
    isStandalone: env.isStandalone,
    installedInSession: pwaInstalledInSession,
    isSecureContext: env.isSecureContext,
    hasDeferredPrompt: deferredInstallPrompt !== null,
    isIos,
    isMacosSafari,
  });
  const dismissed = isPwaInstallDismissed();
  const canShowProactivePrompt =
    !dismissed &&
    (capability === "native" || capability === "safari-ios" || capability === "safari-macos");
  const wcoHintDismissed = isPwaWcoHintDismissed();
  const isStandalone = env.isStandalone || pwaInstalledInSession;
  const canShowWcoHint = shouldShowPwaWcoHint({
    isStandalone,
    supportsWindowControlsOverlay,
    isWindowControlsOverlay: env.isWindowControlsOverlay,
    isIos,
    wcoHintDismissed,
  });

  return {
    capability,
    isStandalone,
    isWindowControlsOverlay: env.isWindowControlsOverlay,
    supportsWindowControlsOverlay,
    isSecureContext: env.isSecureContext,
    isIos,
    isMacosSafari,
    dismissed,
    canShowProactivePrompt,
    wcoHintDismissed,
    canShowWcoHint,
    installing: pwaInstalling,
  };
}

function snapshotsEqual(a: PwaInstallSnapshot, b: PwaInstallSnapshot): boolean {
  return (
    a.capability === b.capability &&
    a.isStandalone === b.isStandalone &&
    a.isWindowControlsOverlay === b.isWindowControlsOverlay &&
    a.supportsWindowControlsOverlay === b.supportsWindowControlsOverlay &&
    a.isSecureContext === b.isSecureContext &&
    a.isIos === b.isIos &&
    a.isMacosSafari === b.isMacosSafari &&
    a.dismissed === b.dismissed &&
    a.canShowProactivePrompt === b.canShowProactivePrompt &&
    a.wcoHintDismissed === b.wcoHintDismissed &&
    a.canShowWcoHint === b.canShowWcoHint &&
    a.installing === b.installing
  );
}

function refreshPwaInstallSnapshot(): void {
  const next = buildPwaInstallSnapshot();
  if (!snapshotsEqual(currentInstallSnapshot, next)) {
    currentInstallSnapshot = next;
    for (const listener of pwaInstallListeners) {
      listener();
    }
  }
}

export function initPwaInstallController(): void {
  if (typeof window === "undefined") return;
  if (pwaInstallInitialized) {
    refreshPwaInstallSnapshot();
    return;
  }
  pwaInstallInitialized = true;

  window.addEventListener("beforeinstallprompt", (event) => {
    const promptEvent = event as BeforeInstallPromptEvent;
    if (typeof promptEvent.prompt !== "function") return;
    promptEvent.preventDefault();
    deferredInstallPrompt = promptEvent;
    refreshPwaInstallSnapshot();
  });

  window.addEventListener("appinstalled", () => {
    deferredInstallPrompt = null;
    pwaInstalledInSession = true;
    pwaInstalling = false;
    refreshPwaInstallSnapshot();
  });

  window.addEventListener("storage", (event) => {
    if (
      event.key === null ||
      event.key === PWA_INSTALL_DISMISS_STORAGE_KEY ||
      event.key === PWA_WCO_HINT_DISMISS_STORAGE_KEY
    ) {
      refreshPwaInstallSnapshot();
    }
  });

  const nav = window.navigator as Navigator & {
    windowControlsOverlay?: WindowControlsOverlayLike;
  };
  nav.windowControlsOverlay?.addEventListener?.("geometrychange", refreshPwaInstallSnapshot);

  const standaloneMq = window.matchMedia?.("(display-mode: standalone)");
  standaloneMq?.addEventListener?.("change", refreshPwaInstallSnapshot);
  const wcoMq = window.matchMedia?.("(display-mode: window-controls-overlay)");
  wcoMq?.addEventListener?.("change", refreshPwaInstallSnapshot);

  currentInstallSnapshot = buildPwaInstallSnapshot();
}

export function subscribePwaInstall(listener: () => void): () => void {
  initPwaInstallController();
  pwaInstallListeners.add(listener);
  return () => {
    pwaInstallListeners.delete(listener);
  };
}

export function getPwaInstallSnapshot(): PwaInstallSnapshot {
  initPwaInstallController();
  return currentInstallSnapshot;
}

export function getServerPwaInstallSnapshot(): PwaInstallSnapshot {
  return SERVER_PWA_INSTALL_SNAPSHOT;
}

export function dismissPwaInstallPrompt(): void {
  savePwaInstallDismissal();
  refreshPwaInstallSnapshot();
}

export function dismissPwaWcoHint(): void {
  savePwaWcoHintDismissal();
  refreshPwaInstallSnapshot();
}

export async function triggerNativePwaInstall(): Promise<"accepted" | "dismissed" | "unavailable"> {
  const promptEvent = deferredInstallPrompt;
  if (!promptEvent || pwaInstalling) return "unavailable";

  pwaInstalling = true;
  refreshPwaInstallSnapshot();

  try {
    await promptEvent.prompt();
    const choice = await promptEvent.userChoice;
    deferredInstallPrompt = null;
    if (choice.outcome === "accepted") {
      pwaInstalledInSession = true;
    }
    return choice.outcome;
  } catch {
    deferredInstallPrompt = null;
    return "dismissed";
  } finally {
    pwaInstalling = false;
    refreshPwaInstallSnapshot();
  }
}
