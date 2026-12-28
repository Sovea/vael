import {
  DEFAULT_HOST_WINDOW_CHROME_STATE,
  type HostBridge,
  type HostLifecycleEvent,
  type HostNavigationEvent,
  type HostNotificationInput,
  type HostTitleBarThemeInput,
  type HostWindowChromeState,
} from "@vael/shared";

function clampInset(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  return Math.round(value);
}

function normalizeChromeState(raw: unknown): HostWindowChromeState {
  if (!raw || typeof raw !== "object") {
    return DEFAULT_HOST_WINDOW_CHROME_STATE;
  }
  const obj = raw as Partial<HostWindowChromeState>;
  return {
    insetLeft: clampInset(obj.insetLeft),
    insetRight: clampInset(obj.insetRight),
    insetTop: clampInset(obj.insetTop),
    isFullscreen: Boolean(obj.isFullscreen),
    isFocused: obj.isFocused === undefined ? true : Boolean(obj.isFocused),
  };
}

/**
 * Wraps the preload-injected `window.__VAEL_HOST__` bridge with defensive normalization
 * and graceful error handling so `@vael/web` remains resilient across shell versions.
 */
export function createElectronHostAdapter(injected: HostBridge): HostBridge {
  const adapter: HostBridge = {
    protocolVersion: injected.protocolVersion,
    capabilities: Object.freeze({ ...injected.capabilities }),

    getChromeState(): HostWindowChromeState {
      try {
        return normalizeChromeState(injected.getChromeState());
      } catch {
        return DEFAULT_HOST_WINDOW_CHROME_STATE;
      }
    },

    subscribeChromeState(listener: (state: HostWindowChromeState) => void): () => void {
      try {
        const unsub = injected.subscribeChromeState((next) => {
          listener(normalizeChromeState(next));
        });
        return typeof unsub === "function" ? unsub : () => {};
      } catch {
        return () => {};
      }
    },

    subscribeNavigation(listener: (event: HostNavigationEvent) => void): () => void {
      try {
        const unsub = injected.subscribeNavigation((event) => {
          if (
            event &&
            typeof event === "object" &&
            event.type === "open-task" &&
            typeof event.taskId === "string" &&
            event.taskId.length > 0
          ) {
            listener({ type: "open-task", taskId: event.taskId });
          }
        });
        return typeof unsub === "function" ? unsub : () => {};
      } catch {
        return () => {};
      }
    },

    async openExternalUrl(url: string): Promise<void> {
      await injected.openExternalUrl(url);
    },

    async notify(input: HostNotificationInput): Promise<void> {
      try {
        await injected.notify(input);
      } catch {
        // Non-fatal host notification error
      }
    },

    async setBadgeCount(count: number): Promise<void> {
      const normalized = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
      try {
        await injected.setBadgeCount(normalized);
      } catch {
        // Non-fatal host badge error
      }
    },

    ...(typeof injected.pickLocalDirectory === "function"
      ? {
          pickLocalDirectory: (options?: { readonly title?: string }) =>
            injected.pickLocalDirectory
              ? injected.pickLocalDirectory(options)
              : Promise.resolve(null),
        }
      : {}),

    ...(typeof injected.resolveDroppedFilePath === "function"
      ? {
          resolveDroppedFilePath: (file: File) => {
            try {
              return injected.resolveDroppedFilePath ? injected.resolveDroppedFilePath(file) : null;
            } catch {
              return null;
            }
          },
        }
      : {}),

    ...(typeof injected.revealInFileManager === "function"
      ? {
          revealInFileManager: (absolutePath: string) =>
            injected.revealInFileManager
              ? injected.revealInFileManager(absolutePath)
              : Promise.resolve(),
        }
      : {}),

    ...(typeof injected.openInEditor === "function"
      ? {
          openInEditor: (input: {
            readonly path: string;
            readonly editorId?: string;
            readonly line?: number;
          }) => (injected.openInEditor ? injected.openInEditor(input) : Promise.resolve()),
        }
      : {}),

    ...(typeof injected.openInTerminal === "function"
      ? {
          openInTerminal: (absolutePath: string) =>
            injected.openInTerminal ? injected.openInTerminal(absolutePath) : Promise.resolve(),
        }
      : {}),

    ...(typeof injected.openHubSwitcher === "function"
      ? {
          openHubSwitcher: () =>
            injected.openHubSwitcher ? injected.openHubSwitcher() : Promise.resolve(),
        }
      : {}),

    ...(typeof injected.reauthenticate === "function"
      ? {
          reauthenticate: () =>
            injected.reauthenticate ? injected.reauthenticate() : Promise.resolve(false),
        }
      : {}),

    ...(typeof injected.setTitleBarTheme === "function"
      ? {
          setTitleBarTheme: async (input: HostTitleBarThemeInput) => {
            try {
              await injected.setTitleBarTheme?.(input);
            } catch {
              // Non-fatal window chrome theme sync failure
            }
          },
        }
      : {}),

    ...(typeof injected.getLocale === "function"
      ? {
          getLocale: () => {
            try {
              const raw = injected.getLocale?.();
              return typeof raw === "string" ? raw : "system";
            } catch {
              return "system";
            }
          },
        }
      : {}),

    ...(typeof injected.setLocale === "function"
      ? {
          setLocale: async (preference: string) => {
            try {
              await injected.setLocale?.(preference);
            } catch {
              // Non-fatal desktop locale sync failure
            }
          },
        }
      : {}),

    ...(typeof injected.subscribeLocale === "function"
      ? {
          subscribeLocale: (listener: (preference: string) => void): (() => void) => {
            try {
              const unsub = injected.subscribeLocale?.((pref) => {
                if (typeof pref === "string" && pref.length > 0) {
                  listener(pref);
                }
              });
              return typeof unsub === "function" ? unsub : () => {};
            } catch {
              return () => {};
            }
          },
        }
      : {}),

    ...(typeof injected.subscribeLifecycle === "function"
      ? {
          subscribeLifecycle: (listener: (event: HostLifecycleEvent) => void): (() => void) => {
            try {
              const unsub = injected.subscribeLifecycle?.((event) => {
                if (
                  event &&
                  typeof event === "object" &&
                  (event.type === "resume" || event.type === "suspend")
                ) {
                  listener({ type: event.type });
                }
              });
              return typeof unsub === "function" ? unsub : () => {};
            } catch {
              return () => {};
            }
          },
        }
      : {}),
  };

  return adapter;
}
