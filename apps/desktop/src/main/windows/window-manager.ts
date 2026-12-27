import path from "node:path";
import type { MainService } from "@sovea/electron-ipc-service/main";
import type { MirelRuntime } from "@sovea/mirel/main";
import { BRAND, type HostTitleBarThemeInput, type HostWindowChromeState } from "@vael/shared";
import { BrowserWindow, nativeTheme, shell } from "electron";
import type { DesktopIpcSchema } from "../../common/ipc-schema.js";
import type { DesktopHubEntry } from "../../common/types.js";
import {
  getAppPageUrl,
  hubPartitionName,
  isAllowedExternalNavigationUrl,
} from "../../common/utils/window.js";
import { getRendererDevUrl } from "../runtime/dev-server.js";
import type { OriginAuthorizer } from "../security/origin-authorizer.js";
import type { DesktopStores } from "../stores/index.js";
import { resolveDesktopIconPath } from "../utils/app-icon.js";

export interface ManagedWindowRecord {
  readonly key: string;
  readonly window: BrowserWindow;
  readonly partition: string | null;
  hubId: string | null;
}

export interface WindowManagerOptions {
  readonly preloadPath: string;
  readonly authorizer: OriginAuthorizer;
  readonly mirelRuntime: MirelRuntime;
  readonly stores: DesktopStores;
  readonly getIpc: () => MainService<DesktopIpcSchema>;
  readonly isQuitting: () => boolean;
  /** Called before opening a Hub window so session-scoped proxy headers are bound first. */
  readonly onPrepareHubSession?: (hub: DesktopHubEntry) => void;
  /** Called when a Hub workspace window receives a top-level redirect to an external auth gateway. */
  readonly onHubAuthRedirect?: (webContentsId: number, hubId: string) => void;
}

export function computeChromeStateForWindow(
  win: BrowserWindow,
  platform: NodeJS.Platform = process.platform,
): HostWindowChromeState {
  const isFullscreen = win.isFullScreen();
  const isFocused = win.isFocused();
  if (platform === "darwin") {
    return {
      insetLeft: isFullscreen ? 0 : 78,
      insetRight: 0,
      insetTop: 0,
      isFullscreen,
      isFocused,
    };
  }
  if (platform === "win32") {
    return {
      insetLeft: 0,
      insetRight: isFullscreen ? 0 : 138,
      insetTop: 0,
      isFullscreen,
      isFocused,
    };
  }
  return {
    insetLeft: 0,
    insetRight: 0,
    insetTop: 0,
    isFullscreen,
    isFocused,
  };
}

export class DesktopWindowManager {
  private readonly windowsByKey = new Map<string, ManagedWindowRecord>();
  private readonly keyByWebContentsId = new Map<number, string>();
  private readonly swappingWindows = new WeakSet<BrowserWindow>();
  private nextWindowOrdinal = 1;

  constructor(private readonly options: WindowManagerOptions) {}

  isSwapping(): boolean {
    for (const rec of this.windowsByKey.values()) {
      if (this.swappingWindows.has(rec.window)) return true;
    }
    return false;
  }

  getWindowByWebContentsId(webContentsId: number): BrowserWindow | null {
    const key = this.keyByWebContentsId.get(webContentsId);
    const rec = key ? this.windowsByKey.get(key) : undefined;
    if (!rec || rec.window.isDestroyed()) return null;
    return rec.window;
  }

  getHubIdByWebContentsId(webContentsId: number): string | null {
    const key = this.keyByWebContentsId.get(webContentsId);
    const rec = key ? this.windowsByKey.get(key) : undefined;
    if (!rec || rec.window.isDestroyed()) return null;
    return rec.hubId;
  }

  getPrimaryWindow(): ManagedWindowRecord | null {
    return this.windowsByKey.get("main") ?? this.windowsByKey.values().next().value ?? null;
  }

  resolveWebContentsIdByKey(key: string): number | undefined {
    const rec = this.windowsByKey.get(key);
    if (!rec || rec.window.isDestroyed()) return undefined;
    return rec.window.webContents.id;
  }

  resolveWebContentsIdsForHubScope(hubId: string): number[] {
    const ids: number[] = [];
    for (const rec of this.windowsByKey.values()) {
      if (!rec.window.isDestroyed() && rec.hubId === hubId) {
        ids.push(rec.window.webContents.id);
      }
    }
    return ids;
  }

  getAllWebContentsIds(): number[] {
    const ids: number[] = [];
    for (const rec of this.windowsByKey.values()) {
      if (!rec.window.isDestroyed()) {
        ids.push(rec.window.webContents.id);
      }
    }
    return ids;
  }

  getKeyForWebContents(webContentsId: number): string | undefined {
    return this.keyByWebContentsId.get(webContentsId);
  }

  setTitleBarTheme(webContentsId: number, input: HostTitleBarThemeInput): void {
    const win = this.getWindowByWebContentsId(webContentsId);
    if (!win || win.isDestroyed()) return;
    const isLight = input.theme === "light";
    const bgColor = input.backgroundColor ?? (isLight ? "#fdfdff" : "#0e0f14");
    const symbolColor = input.symbolColor ?? (isLight ? "#151422" : "#a2a0b8");
    const height =
      typeof input.height === "number" && Number.isFinite(input.height) && input.height >= 28
        ? Math.min(64, Math.round(input.height))
        : 44;

    try {
      win.setBackgroundColor(bgColor);
    } catch {
      // Ignore invalid color strings
    }
    if (process.platform === "win32" && typeof win.setTitleBarOverlay === "function") {
      try {
        win.setTitleBarOverlay({
          color: "#00000000",
          symbolColor,
          height,
        });
      } catch {
        // Non-fatal on unsupported Windows builds
      }
    }
  }

  getChromeState(webContentsId: number): HostWindowChromeState {
    const key = this.keyByWebContentsId.get(webContentsId);
    const rec = key ? this.windowsByKey.get(key) : undefined;
    if (!rec || rec.window.isDestroyed()) {
      return {
        insetLeft: process.platform === "darwin" ? 78 : 0,
        insetRight: process.platform === "win32" ? 138 : 0,
        insetTop: 0,
        isFullscreen: false,
        isFocused: true,
      };
    }
    return computeChromeStateForWindow(rec.window);
  }

  getLauncherUrl(): string {
    return getRendererDevUrl() ?? getAppPageUrl("index.html");
  }

  createWindow(
    initialTarget?: { readonly hub: DesktopHubEntry } | null,
    options?: {
      readonly forcedKey?: string;
      readonly bounds?: Electron.Rectangle;
      readonly maximized?: boolean;
    },
  ): ManagedWindowRecord {
    const key =
      options?.forcedKey ??
      (this.windowsByKey.has("main") ? `win_${this.nextWindowOrdinal++}` : "main");
    const isMac = process.platform === "darwin";
    const isWin = process.platform === "win32";
    const partition = initialTarget ? hubPartitionName(initialTarget.hub.id) : null;

    if (initialTarget) {
      this.options.onPrepareHubSession?.(initialTarget.hub);
    }

    const prefTheme = this.options.stores.prefsStore.getState().theme;
    const isInitialLight =
      prefTheme === "light" || (prefTheme === "system" && !nativeTheme.shouldUseDarkColors);
    const windowIconPath = isMac ? null : resolveDesktopIconPath(["icon-512.png", "icon-192.png"]);

    const win = new BrowserWindow({
      title: BRAND.name,
      ...(windowIconPath ? { icon: windowIconPath } : {}),
      width: options?.bounds?.width ?? 1320,
      height: options?.bounds?.height ?? 860,
      ...(options?.bounds ? { x: options.bounds.x, y: options.bounds.y } : {}),
      minWidth: 880,
      minHeight: 560,
      show: false,
      backgroundColor: isInitialLight ? "#fdfdff" : "#0e0f14",
      ...(isMac
        ? {
            titleBarStyle: "hiddenInset" as const,
            trafficLightPosition: { x: 14, y: 14 },
          }
        : isWin
          ? {
              titleBarStyle: "hidden" as const,
              titleBarOverlay: {
                // Transparent backdrop blends natively over Light, Dark, and custom OKLCH surfaces.
                color: "#00000000",
                symbolColor: isInitialLight ? "#151422" : "#a2a0b8",
                height: initialTarget ? 44 : 38,
              },
            }
          : {}),
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        preload: path.resolve(this.options.preloadPath),
        ...(partition ? { partition } : {}),
      },
    });

    const record: ManagedWindowRecord = {
      key,
      window: win,
      partition,
      hubId: initialTarget?.hub.id ?? null,
    };
    const webContentsId = win.webContents.id;
    this.windowsByKey.set(key, record);
    this.keyByWebContentsId.set(webContentsId, key);

    win.once("ready-to-show", () => {
      if (!win.isDestroyed()) {
        if (options?.maximized) {
          win.maximize();
        }
        win.show();
      }
    });

    const emitChrome = () => {
      if (win.isDestroyed()) return;
      const state = computeChromeStateForWindow(win);
      this.options.getIpc().to("workspace", key).send("chromeChanged", state);
    };

    win.on("enter-full-screen", emitChrome);
    win.on("leave-full-screen", emitChrome);
    win.on("focus", emitChrome);
    win.on("blur", emitChrome);

    win.on("close", (event) => {
      if (this.swappingWindows.has(win)) {
        return;
      }
      if (
        !this.options.isQuitting() &&
        this.options.stores.prefsStore.getState().closeToTray &&
        this.windowsByKey.size === 1
      ) {
        event.preventDefault();
        win.hide();
      }
    });

    win.on("closed", () => {
      if (this.windowsByKey.get(key)?.window === win) {
        this.windowsByKey.delete(key);
      }
      this.keyByWebContentsId.delete(webContentsId);
      this.options.mirelRuntime.disconnect(webContentsId);
    });

    win.webContents.setWindowOpenHandler(({ url }) => {
      if (isAllowedExternalNavigationUrl(url)) {
        void shell.openExternal(url);
      }
      return { action: "deny" };
    });

    win.webContents.on("will-navigate", (event, targetUrl) => {
      if (!this.options.authorizer.isTrustedNavigationUrl(targetUrl)) {
        event.preventDefault();
        if (isAllowedExternalNavigationUrl(targetUrl)) {
          void shell.openExternal(targetUrl);
        }
      }
    });

    win.webContents.on("will-redirect", (event, targetUrl, _isInPlace, isMainFrame) => {
      if (!isMainFrame) return;
      if (!this.options.authorizer.isTrustedNavigationUrl(targetUrl) && record.hubId) {
        // Intercept top-level redirect from a Hub to an external SSO/auth gateway so we can run
        // the unprivileged AuthWindow instead of breaking the workspace or leaking preload/IPC.
        event.preventDefault();
        this.options.onHubAuthRedirect?.(webContentsId, record.hubId);
      }
    });

    win.webContents.on("did-navigate", (_event, url) => {
      if (this.options.authorizer.classifyUrl(url) !== "launcher") {
        // Release any Launcher Mirel subscriptions when transitioning to a Hub origin.
        this.options.mirelRuntime.disconnect(webContentsId);
      }
    });

    win.webContents.on(
      "did-fail-load",
      (_event, errorCode, _errorDescription, _url, isMainFrame) => {
        // ERR_ABORTED (-3) happens normally on intercepted SSO redirects or window replacement.
        if (!isMainFrame || errorCode === -3 || !record.hubId || this.swappingWindows.has(win)) {
          return;
        }
        this.options.stores.hubsStore.actions.setActiveHub(
          this.options.stores.hubsStore.getState().activeHubId,
          "launcher",
        );
        void this.openLauncherInWindow(webContentsId);
      },
    );

    const targetUrl = initialTarget ? initialTarget.hub.url : this.getLauncherUrl();
    void win.loadURL(targetUrl).catch(() => {
      // Aborted navigations (e.g. intercepted SSO redirect or cert prompt) are handled gracefully.
    });

    return record;
  }

  private replaceWindowPartition(
    existing: ManagedWindowRecord,
    target: { readonly hub: DesktopHubEntry } | null,
  ): ManagedWindowRecord {
    const oldWin = existing.window;
    const bounds = oldWin.isDestroyed() ? undefined : oldWin.getBounds();
    const maximized = oldWin.isDestroyed() ? false : oldWin.isMaximized();
    this.swappingWindows.add(oldWin);
    this.options.mirelRuntime.disconnect(oldWin.webContents.id);

    const next = this.createWindow(target, {
      forcedKey: existing.key,
      bounds,
      maximized,
    });

    const closeOld = () => {
      if (!oldWin.isDestroyed()) {
        oldWin.destroy();
      }
    };

    next.window.once("ready-to-show", closeOld);
    // Fallback cleanup in case the new window stays hidden due to a cert/auth prompt
    setTimeout(closeOld, 1_500);
    return next;
  }

  async connectWindowToHub(webContentsId: number, hub: DesktopHubEntry): Promise<void> {
    const key = this.keyByWebContentsId.get(webContentsId);
    const rec = key ? this.windowsByKey.get(key) : this.getPrimaryWindow();
    if (!rec || rec.window.isDestroyed()) {
      this.createWindow({ hub });
      return;
    }

    const desiredPartition = hubPartitionName(hub.id);
    if (rec.partition !== desiredPartition) {
      this.replaceWindowPartition(rec, { hub });
      return;
    }

    this.options.onPrepareHubSession?.(hub);
    rec.hubId = hub.id;
    this.options.mirelRuntime.disconnect(rec.window.webContents.id);
    await rec.window.loadURL(hub.url).catch(() => {});
    if (!rec.window.isDestroyed()) {
      rec.window.show();
      rec.window.focus();
    }
  }

  async openLauncherInWindow(webContentsId?: number): Promise<void> {
    const key =
      webContentsId !== undefined ? this.keyByWebContentsId.get(webContentsId) : undefined;
    const rec = (key ? this.windowsByKey.get(key) : null) ?? this.getPrimaryWindow();
    if (!rec || rec.window.isDestroyed()) {
      this.createWindow(null);
      return;
    }

    if (rec.partition !== null) {
      this.replaceWindowPartition(rec, null);
      return;
    }

    rec.hubId = null;
    await rec.window.loadURL(this.getLauncherUrl());
    if (!rec.window.isDestroyed()) {
      rec.window.show();
      rec.window.focus();
    }
  }

  focusOrCreatePrimaryWindow(): void {
    const primary = this.getPrimaryWindow();
    if (!primary || primary.window.isDestroyed()) {
      this.createWindow(null);
      return;
    }
    if (primary.window.isMinimized()) {
      primary.window.restore();
    }
    primary.window.show();
    primary.window.focus();
  }

  togglePrimaryWindowFocus(): void {
    const primary = this.getPrimaryWindow();
    if (!primary || primary.window.isDestroyed()) {
      this.createWindow(null);
      return;
    }
    if (primary.window.isVisible() && primary.window.isFocused()) {
      primary.window.hide();
      return;
    }
    this.focusOrCreatePrimaryWindow();
  }

  focusWindowAndTask(webContentsId?: number, taskId?: string): void {
    const key =
      webContentsId !== undefined ? this.keyByWebContentsId.get(webContentsId) : undefined;
    const rec = (key ? this.windowsByKey.get(key) : null) ?? this.getPrimaryWindow();
    if (!rec || rec.window.isDestroyed()) return;
    if (rec.window.isMinimized()) rec.window.restore();
    rec.window.show();
    rec.window.focus();
    if (taskId) {
      this.options.getIpc().to("workspace", rec.key).send("focusTask", taskId);
    }
  }
}
