import {
  DEFAULT_HOST_WINDOW_CHROME_STATE,
  HOST_BRIDGE_PROTOCOL_VERSION,
  type HostBridge,
  type HostCapabilities,
  type HostLifecycleEvent,
  type HostNavigationEvent,
  type HostNotificationInput,
  type HostPlatform,
  type HostWindowChromeState,
} from "@vael/shared";
import { isWebPushSubscribedInSession, syncBrowserAppBadge } from "../lib/pwa.js";

function detectWebHostPlatform(): HostPlatform {
  if (typeof window === "undefined") return "unknown";
  const ua = window.navigator.userAgent ?? "";
  if (
    /iPad|iPhone|iPod/i.test(ua) ||
    (ua.includes("Macintosh") && typeof document !== "undefined" && "ontouchend" in document)
  ) {
    return "ios";
  }
  if (/Android/i.test(ua)) return "android";
  if (/Mac OS X|Macintosh/i.test(ua)) return "macos";
  if (/Windows/i.test(ua)) return "windows";
  if (/Linux/i.test(ua)) return "linux";
  return "unknown";
}

function readWebChromeState(): HostWindowChromeState {
  if (typeof document === "undefined") {
    return DEFAULT_HOST_WINDOW_CHROME_STATE;
  }
  return {
    insetLeft: 0,
    insetRight: 0,
    insetTop: 0,
    isFullscreen: Boolean(document.fullscreenElement),
    isFocused: typeof document.hasFocus === "function" ? document.hasFocus() : true,
  };
}

function isAllowedExternalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(
      rawUrl,
      typeof window !== "undefined" ? window.location.href : "https://localhost",
    );
    return (
      parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:"
    );
  } catch {
    return false;
  }
}

export function createWebHostAdapter(): HostBridge {
  const navigationListeners = new Set<(event: HostNavigationEvent) => void>();
  const capabilities: HostCapabilities = Object.freeze({
    kind: "web",
    platform: detectWebHostPlatform(),
    customTitlebar: false,
    nativeNotifications: false,
    nativeBadge: false,
    nativeDirectoryPicker: false,
    nativeFileDropPath: false,
    openInExternalApp: false,
    multiHubManagement: false,
    skipWebServiceWorker: false,
  });

  return {
    protocolVersion: HOST_BRIDGE_PROTOCOL_VERSION,
    capabilities,

    getChromeState(): HostWindowChromeState {
      return readWebChromeState();
    },

    subscribeChromeState(listener: (state: HostWindowChromeState) => void): () => void {
      if (typeof window === "undefined" || typeof document === "undefined") {
        return () => {};
      }
      const emit = () => listener(readWebChromeState());
      window.addEventListener("focus", emit);
      window.addEventListener("blur", emit);
      document.addEventListener("fullscreenchange", emit);
      return () => {
        window.removeEventListener("focus", emit);
        window.removeEventListener("blur", emit);
        document.removeEventListener("fullscreenchange", emit);
      };
    },

    subscribeNavigation(listener: (event: HostNavigationEvent) => void): () => void {
      if (typeof window === "undefined") return () => {};
      navigationListeners.add(listener);
      const serviceWorker = window.navigator.serviceWorker;
      const onSwMessage = (event: MessageEvent) => {
        const data = event.data as { type?: unknown; taskId?: unknown } | null;
        if (data?.type === "vael:open-task" && typeof data.taskId === "string" && data.taskId) {
          listener({ type: "open-task", taskId: data.taskId });
        }
      };
      serviceWorker?.addEventListener("message", onSwMessage);
      return () => {
        navigationListeners.delete(listener);
        serviceWorker?.removeEventListener("message", onSwMessage);
      };
    },

    subscribeLifecycle(listener: (event: HostLifecycleEvent) => void): () => void {
      if (typeof document === "undefined" || typeof document.addEventListener !== "function") {
        return () => {};
      }
      const onResume = () => listener({ type: "resume" });
      const onFreeze = () => listener({ type: "suspend" });
      document.addEventListener("resume", onResume);
      document.addEventListener("freeze", onFreeze);
      return () => {
        document.removeEventListener("resume", onResume);
        document.removeEventListener("freeze", onFreeze);
      };
    },

    async openExternalUrl(url: string): Promise<void> {
      if (typeof window === "undefined" || !isAllowedExternalUrl(url)) return;
      window.open(url, "_blank", "noopener,noreferrer");
    },

    async notify(input: HostNotificationInput): Promise<void> {
      if (typeof window === "undefined" || !("Notification" in window)) return;
      // Avoid duplicate OS notifications when Service Worker Web Push is already subscribed.
      if (isWebPushSubscribedInSession()) return;
      if (Notification.permission === "granted") {
        const notification = new Notification(input.title, {
          body: input.body,
          ...(input.tag ? { tag: input.tag } : {}),
        });
        const { taskId } = input;
        if (taskId) {
          notification.onclick = () => {
            window.focus();
            for (const listener of navigationListeners) listener({ type: "open-task", taskId });
          };
        }
      }
    },

    async setBadgeCount(count: number): Promise<void> {
      syncBrowserAppBadge(count);
    },
  };
}
