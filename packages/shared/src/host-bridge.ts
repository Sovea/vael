/**
 * Versioned host-capability contract between `@vael/web` and its runtime container
 * (plain browser / PWA via `WebHostAdapter`, or an Electron desktop shell via `window.__VAEL_HOST__`).
 *
 * Pure TypeScript definitions + runtime guard only — zero Electron or DOM runtime dependencies.
 */

export const HOST_BRIDGE_PROTOCOL_VERSION = 1;
export const HOST_BRIDGE_GLOBAL_KEY = "__VAEL_HOST__" as const;

export type HostKind = "web" | "electron";

export type HostPlatform = "macos" | "windows" | "linux" | "ios" | "android" | "unknown";

export interface HostCapabilities {
  readonly kind: HostKind;
  readonly platform: HostPlatform;
  /** True when the host renders a frameless / inset native titlebar requiring topbar safe-area insets. */
  readonly customTitlebar: boolean;
  /** True when notifications are delivered via the native host shell rather than browser Notification API. */
  readonly nativeNotifications: boolean;
  /** True when unread/attention counts are rendered via native Dock / taskbar / tray badges. */
  readonly nativeBadge: boolean;
  /** True when the host can open an OS-native local directory picker dialog. */
  readonly nativeDirectoryPicker: boolean;
  /** True when dropped File objects can be resolved to absolute local filesystem paths. */
  readonly nativeFileDropPath: boolean;
  /** True when the host can reveal paths in Finder/Explorer or launch external editors/terminals. */
  readonly openInExternalApp: boolean;
  /** True when the host provides native multi-Hub switching / Launcher management. */
  readonly multiHubManagement: boolean;
  /** True when `@vael/web` must skip Service Worker registration and browser PWA install prompts. */
  readonly skipWebServiceWorker: boolean;
}

export interface HostWindowChromeState {
  /** Safe-area inset on the leading (left) edge of the top chrome in CSS pixels (e.g. macOS traffic lights). */
  readonly insetLeft: number;
  /** Safe-area inset on the trailing (right) edge of the top chrome in CSS pixels (e.g. Windows titleBarOverlay). */
  readonly insetRight: number;
  /** Safe-area inset on the top edge in CSS pixels. */
  readonly insetTop: number;
  readonly isFullscreen: boolean;
  readonly isFocused: boolean;
}

export const DEFAULT_HOST_WINDOW_CHROME_STATE: HostWindowChromeState = Object.freeze({
  insetLeft: 0,
  insetRight: 0,
  insetTop: 0,
  isFullscreen: false,
  isFocused: true,
});

export interface HostNotificationInput {
  readonly title: string;
  readonly body: string;
  readonly taskId?: string;
  readonly tag?: string;
}

export type HostNavigationEvent = {
  readonly type: "open-task";
  readonly taskId: string;
};

export type HostLifecycleEvent = {
  readonly type: "resume" | "suspend";
};

export interface HostOpenInEditorInput {
  readonly path: string;
  readonly editorId?: string;
  readonly line?: number;
}

export interface HostTitleBarThemeInput {
  readonly theme: "dark" | "light";
  readonly backgroundColor?: string;
  readonly symbolColor?: string;
  readonly height?: number;
}

export interface HostBridge {
  readonly protocolVersion: number;
  readonly capabilities: HostCapabilities;
  getChromeState(): HostWindowChromeState;
  subscribeChromeState(listener: (state: HostWindowChromeState) => void): () => void;
  subscribeNavigation(listener: (event: HostNavigationEvent) => void): () => void;
  openExternalUrl(url: string): Promise<void>;
  notify(input: HostNotificationInput): Promise<void>;
  setBadgeCount(count: number): Promise<void>;
  pickLocalDirectory?(options?: { readonly title?: string }): Promise<string | null>;
  resolveDroppedFilePath?(file: File): string | null;
  revealInFileManager?(absolutePath: string): Promise<void>;
  openInEditor?(input: HostOpenInEditorInput): Promise<void>;
  openInTerminal?(absolutePath: string): Promise<void>;
  openHubSwitcher?(): Promise<void>;
  /** Triggers an isolated sign-in flow when an auth reverse proxy expires mid-session. */
  reauthenticate?(): Promise<boolean>;
  /** Synchronizes native desktop window chrome (e.g. Windows titleBarOverlay) with the active Web theme. */
  setTitleBarTheme?(input: HostTitleBarThemeInput): Promise<void>;
  /** Returns the persisted desktop locale preference (`"system" | SupportedLocale`). */
  getLocale?(): string;
  /** Synchronizes locale preference from Web settings to the desktop shell (menus, tray, launcher). */
  setLocale?(preference: string): Promise<void>;
  /** Subscribes to locale preference changes initiated from the desktop shell. */
  subscribeLocale?(listener: (preference: string) => void): () => void;
  /** Subscribes to OS/container lifecycle transitions such as system sleep resume. */
  subscribeLifecycle?(listener: (event: HostLifecycleEvent) => void): () => void;
}

const VALID_HOST_KINDS = new Set<string>(["web", "electron"]);
const VALID_HOST_PLATFORMS = new Set<string>([
  "macos",
  "windows",
  "linux",
  "ios",
  "android",
  "unknown",
]);

/**
 * Runtime structural guard for an externally injected `window.__VAEL_HOST__` bridge.
 * Rejects malformed or incompatible objects so `@vael/web` falls back cleanly to `WebHostAdapter`.
 */
export function isHostBridge(value: unknown): value is HostBridge {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.protocolVersion !== "number" ||
    !Number.isInteger(candidate.protocolVersion) ||
    candidate.protocolVersion < 1
  ) {
    return false;
  }

  const caps = candidate.capabilities;
  if (!caps || typeof caps !== "object") return false;
  const capObj = caps as Record<string, unknown>;
  if (
    typeof capObj.kind !== "string" ||
    !VALID_HOST_KINDS.has(capObj.kind) ||
    typeof capObj.platform !== "string" ||
    !VALID_HOST_PLATFORMS.has(capObj.platform)
  ) {
    return false;
  }

  const requiredBooleanCaps = [
    "customTitlebar",
    "nativeNotifications",
    "nativeBadge",
    "nativeDirectoryPicker",
    "nativeFileDropPath",
    "openInExternalApp",
    "multiHubManagement",
    "skipWebServiceWorker",
  ] as const;
  for (const key of requiredBooleanCaps) {
    if (typeof capObj[key] !== "boolean") return false;
  }

  const requiredMethods = [
    "getChromeState",
    "subscribeChromeState",
    "subscribeNavigation",
    "openExternalUrl",
    "notify",
    "setBadgeCount",
  ] as const;
  for (const key of requiredMethods) {
    if (typeof candidate[key] !== "function") return false;
  }

  return true;
}
