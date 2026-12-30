import {
  HOST_BRIDGE_GLOBAL_KEY,
  HOST_BRIDGE_PROTOCOL_VERSION,
  type HostBridge,
  type HostLifecycleEvent,
  type HostNavigationEvent,
  type HostWindowChromeState,
} from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getPwaEnvironment, getPwaInstallSnapshot, registerVaelServiceWorker } from "../lib/pwa.js";
import { getHostBridge, installHostDocumentSync, resetHostBridgeForTesting } from "./index.js";

function installFakeDom(extraWindow: Record<string, unknown> = {}) {
  const dataset: Record<string, string> = {};
  const styleProps = new Map<string, string>();
  const eventListeners = new Map<string, Set<EventListener>>();

  const fakeDocument = {
    documentElement: {
      dataset,
      style: {
        setProperty: (name: string, value: string) => styleProps.set(name, value),
        getPropertyValue: (name: string) => styleProps.get(name) ?? "",
        removeProperty: (name: string) => {
          styleProps.delete(name);
        },
      },
    },
    fullscreenElement: null,
    hasFocus: () => true,
    addEventListener: () => {},
    removeEventListener: () => {},
  };

  const fakeWindow: Record<string, unknown> = {
    isSecureContext: true,
    navigator: {
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
      maxTouchPoints: 0,
    },
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
    addEventListener: (type: string, cb: EventListener) => {
      let set = eventListeners.get(type);
      if (!set) {
        set = new Set();
        eventListeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener: (type: string, cb: EventListener) => {
      eventListeners.get(type)?.delete(cb);
    },
    ...extraWindow,
  };

  vi.stubGlobal("window", fakeWindow);
  vi.stubGlobal("document", fakeDocument);

  return { dataset, styleProps, fakeWindow };
}

beforeEach(() => {
  resetHostBridgeForTesting();
});

afterEach(() => {
  resetHostBridgeForTesting();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("web host bridge", () => {
  it("falls back to WebHostAdapter when no valid __VAEL_HOST__ is injected", () => {
    installFakeDom();
    const bridge = getHostBridge();
    expect(bridge.capabilities.kind).toBe("web");
    expect(bridge.capabilities.platform).toBe("macos");
    expect(bridge.capabilities.skipWebServiceWorker).toBe(false);
    expect(bridge.capabilities.customTitlebar).toBe(false);
    expect(bridge.getChromeState()).toMatchObject({
      insetLeft: 0,
      insetRight: 0,
      insetTop: 0,
    });
  });

  it("routes foreground notification clicks through the host without a service worker", async () => {
    let current: TestNotification | undefined;
    class TestNotification {
      static permission = "granted";
      onclick?: () => void;
      constructor() {
        current = this;
      }
    }
    const focus = vi.fn();
    installFakeDom({ Notification: TestNotification, focus });
    vi.stubGlobal("Notification", TestNotification);
    const bridge = getHostBridge();
    const open = vi.fn();
    const unsubscribe = bridge.subscribeNavigation(open);
    await bridge.notify({ title: "Review", body: "Approval pending", taskId: "bot-topic" });
    current?.onclick?.();
    expect(focus).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledWith({ type: "open-task", taskId: "bot-topic" });
    unsubscribe();
    current?.onclick?.();
    expect(open).toHaveBeenCalledOnce();
  });

  it("falls back to WebHostAdapter when window.__VAEL_HOST__ is malformed", () => {
    installFakeDom({
      [HOST_BRIDGE_GLOBAL_KEY]: {
        protocolVersion: 1,
        capabilities: { kind: "electron" },
      },
    });
    const bridge = getHostBridge();
    expect(bridge.capabilities.kind).toBe("web");
  });

  it("wraps injected Electron host bridge, syncs CSS insets, routes navigation, and disables web SW/PWA install", async () => {
    const listeners: {
      chrome: ((state: HostWindowChromeState) => void) | null;
      nav: ((event: HostNavigationEvent) => void) | null;
      lifecycle: ((event: HostLifecycleEvent) => void) | null;
    } = { chrome: null, nav: null, lifecycle: null };
    const notifySpy = vi.fn(async () => {});
    const badgeSpy = vi.fn(async () => {});
    const openExternalSpy = vi.fn(async () => {});
    const pickDirSpy = vi.fn(async () => "/Users/alice/code/vael");

    const injected: HostBridge = {
      protocolVersion: HOST_BRIDGE_PROTOCOL_VERSION,
      capabilities: {
        kind: "electron",
        platform: "macos",
        customTitlebar: true,
        nativeNotifications: true,
        nativeBadge: true,
        nativeDirectoryPicker: true,
        nativeFileDropPath: true,
        openInExternalApp: true,
        multiHubManagement: true,
        skipWebServiceWorker: true,
      },
      getChromeState: () => ({
        insetLeft: 78.4,
        insetRight: -4,
        insetTop: 0,
        isFullscreen: false,
        isFocused: true,
      }),
      subscribeChromeState: (listener) => {
        listeners.chrome = listener;
        return () => {
          listeners.chrome = null;
        };
      },
      subscribeNavigation: (listener) => {
        listeners.nav = listener;
        return () => {
          listeners.nav = null;
        };
      },
      subscribeLifecycle: (listener) => {
        listeners.lifecycle = listener;
        return () => {
          listeners.lifecycle = null;
        };
      },
      openExternalUrl: openExternalSpy,
      notify: notifySpy,
      setBadgeCount: badgeSpy,
      pickLocalDirectory: pickDirSpy,
    };

    const { dataset, styleProps } = installFakeDom({
      [HOST_BRIDGE_GLOBAL_KEY]: injected,
    });

    const bridge = getHostBridge();
    expect(bridge.capabilities.kind).toBe("electron");
    expect(bridge.capabilities.skipWebServiceWorker).toBe(true);
    expect(bridge.getChromeState()).toEqual({
      insetLeft: 78,
      insetRight: 0,
      insetTop: 0,
      isFullscreen: false,
      isFocused: true,
    });

    const stopDocSync = installHostDocumentSync(bridge);
    expect(dataset.host).toBe("electron");
    expect(dataset.hostPlatform).toBe("macos");
    expect(dataset.hostTitlebar).toBe("custom");
    expect(styleProps.get("--host-inset-left")).toBe("78px");
    expect(styleProps.get("--host-inset-right")).toBe("0px");

    listeners.chrome?.({
      insetLeft: 0,
      insetRight: 138,
      insetTop: 0,
      isFullscreen: true,
      isFocused: true,
    });
    expect(styleProps.get("--host-inset-left")).toBe("0px");
    expect(styleProps.get("--host-inset-right")).toBe("138px");
    stopDocSync();

    const receivedNav: HostNavigationEvent[] = [];
    const stopNav = bridge.subscribeNavigation((ev) => receivedNav.push(ev));
    listeners.nav?.({ type: "open-task", taskId: "tsk_20261226_demo" });
    expect(receivedNav).toEqual([{ type: "open-task", taskId: "tsk_20261226_demo" }]);
    stopNav();

    const receivedLifecycle: HostLifecycleEvent[] = [];
    const stopLifecycle = bridge.subscribeLifecycle?.((ev) => receivedLifecycle.push(ev));
    listeners.lifecycle?.({ type: "suspend" });
    listeners.lifecycle?.({ type: "resume" });
    expect(receivedLifecycle).toEqual([{ type: "suspend" }, { type: "resume" }]);
    stopLifecycle?.();

    await bridge.notify({ title: "Decision Needed", body: "Approve deploy", taskId: "tsk_1" });
    expect(notifySpy).toHaveBeenCalledWith({
      title: "Decision Needed",
      body: "Approve deploy",
      taskId: "tsk_1",
    });

    await bridge.setBadgeCount(3.9);
    expect(badgeSpy).toHaveBeenCalledWith(3);
    await bridge.setBadgeCount(-2);
    expect(badgeSpy).toHaveBeenCalledWith(0);

    expect(await bridge.pickLocalDirectory?.({ title: "Select repo" })).toBe(
      "/Users/alice/code/vael",
    );

    // PWA SW registration and install banners must be skipped under Electron
    expect(await registerVaelServiceWorker()).toBeNull();
    expect(getPwaEnvironment().serviceWorkerSupported).toBe(false);
    expect(getPwaEnvironment().pushSupported).toBe(false);
    expect(getPwaInstallSnapshot().capability).toBe("installed");
    expect(getPwaInstallSnapshot().canShowProactivePrompt).toBe(false);
  });
});
