import path from "node:path";
import type { MainService } from "@sovea/electron-ipc-service/main";
import type { MirelRuntime } from "@sovea/mirel/main";
import { BRAND, type HostWindowChromeState } from "@vael/shared";
import { BrowserWindow, shell } from "electron";
import type { DesktopIpcSchema } from "../../common/ipc-schema.js";
import type { DesktopHubEntry } from "../../common/types.js";
import { getAppPageUrl, isAllowedExternalNavigationUrl } from "../../common/utils/window.js";
import { getRendererDevUrl } from "../runtime/dev-server.js";
import type { OriginAuthorizer } from "../security/origin-authorizer.js";
import type { DesktopStores } from "../stores/index.js";

export interface ManagedWindowRecord {
  readonly key: string;
  readonly window: BrowserWindow;
  hubId: string | null;
}

export interface WindowManagerOptions {
  readonly preloadPath: string;
  readonly authorizer: OriginAuthorizer;
  readonly mirelRuntime: MirelRuntime;
  readonly stores: DesktopStores;
  readonly getIpc: () => MainService<DesktopIpcSchema>;
  readonly isQuitting: () => boolean;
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
  private nextWindowOrdinal = 1;

  constructor(private readonly options: WindowManagerOptions) {}

  getWindowByWebContentsId(webContentsId: number): BrowserWindow | null {
    const key = this.keyByWebContentsId.get(webContentsId);
    const rec = key ? this.windowsByKey.get(key) : undefined;
    if (!rec || rec.window.isDestroyed()) return null;
    return rec.window;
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

  createWindow(initialTarget?: { readonly hub: DesktopHubEntry } | null): ManagedWindowRecord {
    const key = this.windowsByKey.has("main") ? `win_${this.nextWindowOrdinal++}` : "main";
    const isMac = process.platform === "darwin";
    const isWin = process.platform === "win32";

    const win = new BrowserWindow({
      title: BRAND.name,
      width: 1320,
      height: 860,
      minWidth: 880,
      minHeight: 560,
      show: false,
      backgroundColor: "#0e0f14",
      ...(isMac
        ? {
            titleBarStyle: "hiddenInset" as const,
            trafficLightPosition: { x: 14, y: 14 },
          }
        : isWin
          ? {
              titleBarStyle: "hidden" as const,
              titleBarOverlay: {
                color: "#0e0f14",
                symbolColor: "#a2a0b8",
                height: 38,
              },
            }
          : {}),
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        preload: path.resolve(this.options.preloadPath),
      },
    });

    const record: ManagedWindowRecord = {
      key,
      window: win,
      hubId: initialTarget?.hub.id ?? null,
    };
    const webContentsId = win.webContents.id;
    this.windowsByKey.set(key, record);
    this.keyByWebContentsId.set(webContentsId, key);

    win.once("ready-to-show", () => {
      if (!win.isDestroyed()) win.show();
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
      this.windowsByKey.delete(key);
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

    win.webContents.on("did-navigate", (_event, url) => {
      if (this.options.authorizer.classifyUrl(url) !== "launcher") {
        // Release any Launcher Mirel subscriptions when transitioning to a Hub origin.
        this.options.mirelRuntime.disconnect(webContentsId);
      }
    });

    const targetUrl = initialTarget ? initialTarget.hub.url : this.getLauncherUrl();
    void win.loadURL(targetUrl);

    return record;
  }

  async connectWindowToHub(webContentsId: number, hub: DesktopHubEntry): Promise<void> {
    const key = this.keyByWebContentsId.get(webContentsId);
    const rec = key ? this.windowsByKey.get(key) : this.getPrimaryWindow();
    if (!rec || rec.window.isDestroyed()) return;
    rec.hubId = hub.id;
    this.options.mirelRuntime.disconnect(rec.window.webContents.id);
    await rec.window.loadURL(hub.url);
    rec.window.show();
    rec.window.focus();
  }

  async openLauncherInWindow(webContentsId?: number): Promise<void> {
    const key =
      webContentsId !== undefined ? this.keyByWebContentsId.get(webContentsId) : undefined;
    const rec = (key ? this.windowsByKey.get(key) : null) ?? this.getPrimaryWindow();
    if (!rec || rec.window.isDestroyed()) {
      this.createWindow(null);
      return;
    }
    rec.hubId = null;
    await rec.window.loadURL(this.getLauncherUrl());
    rec.window.show();
    rec.window.focus();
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
