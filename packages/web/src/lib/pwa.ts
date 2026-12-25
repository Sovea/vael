import { BRAND } from "@vael/shared";

/**
 * PWA helpers: Service Worker registration, Web Push subscription lifecycle,
 * dynamic theme-color sync, and App Badging API.
 */

export interface PwaEnvironment {
  isSecureContext: boolean;
  isStandalone: boolean;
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
      isIos: false,
      serviceWorkerSupported: false,
      pushSupported: false,
      notificationPermission: "unsupported",
    };
  }

  const nav = window.navigator as Navigator & { standalone?: boolean };
  const ua = nav.userAgent ?? "";
  const isIos =
    /iPad|iPhone|iPod/i.test(ua) ||
    (ua.includes("Macintosh") && typeof document !== "undefined" && "ontouchend" in document);
  const isStandalone =
    Boolean(nav.standalone) || window.matchMedia("(display-mode: standalone)").matches;
  const serviceWorkerSupported = "serviceWorker" in nav;
  const pushSupported =
    window.isSecureContext &&
    serviceWorkerSupported &&
    "PushManager" in window &&
    "Notification" in window;

  return {
    isSecureContext: window.isSecureContext,
    isStandalone,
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

/**
 * Syncs mobile virtual-keyboard viewport metrics (`--app-height`, `--app-offset-top`,
 * and `data-keyboard-open`) on touch devices so both iOS (which ignores
 * `interactive-widget=resizes-content`) and Android keep the composer and terminal
 * shortcut bar docked flush above the software keyboard without breaking iOS
 * standalone PWA full-bleed `100vh` sizing when the keyboard is closed.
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
    // Reset baseline when rotating between portrait and landscape
    if (Math.abs(vv.width - lastWidth) > 40) {
      lastWidth = vv.width;
      baselineHeight = Math.max(window.innerHeight, vv.height);
    } else if (vv.scale <= 1.05) {
      baselineHeight = Math.max(baselineHeight, window.innerHeight, vv.height);
    }

    const zoomed = vv.scale > 1.05;
    const heightDrop = baselineHeight - vv.height;
    const isKeyboardOpen = !zoomed && heightDrop > 120;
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
