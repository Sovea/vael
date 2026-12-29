import {
  getLocaleDirection,
  isLocalePreference,
  type MessageCatalog,
  PSEUDO_LOCALE,
  resolveLocale,
} from "@vael/i18n";
import {
  desktopRendererEnMessages,
  getCachedDesktopRendererLocaleCatalog,
  loadDesktopRendererLocaleCatalog,
} from "@vael/i18n/desktop-renderer";
import { I18nProvider } from "@vael/i18n/react";
import { type ReactNode, StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { useDesktopPrefs } from "../../stores/desktop-stores.js";
import { LauncherApp } from "./LauncherApp.js";
import "./index.css";

function getNavigatorLocales(): string[] {
  if (typeof navigator === "undefined") return [];
  return [
    ...(Array.isArray(navigator.languages) ? navigator.languages : []),
    ...(navigator.language ? [navigator.language] : []),
  ];
}

function DesktopI18nRoot({ children }: { readonly children: ReactNode }) {
  const prefs = useDesktopPrefs();
  const pref = isLocalePreference(prefs.locale) ? prefs.locale : "system";
  const resolved = resolveLocale(pref, getNavigatorLocales());
  const [messages, setMessages] = useState<MessageCatalog>(
    () => getCachedDesktopRendererLocaleCatalog(resolved) ?? desktopRendererEnMessages,
  );

  useEffect(() => {
    const root = document.documentElement;
    root.lang = resolved === PSEUDO_LOCALE ? "en" : resolved;
    root.dir = getLocaleDirection(resolved);
    const cached = getCachedDesktopRendererLocaleCatalog(resolved);
    if (cached) {
      setMessages(cached);
      return;
    }
    let active = true;
    void loadDesktopRendererLocaleCatalog(resolved).then((loaded) => {
      if (active) setMessages(loaded);
    });
    return () => {
      active = false;
    };
  }, [resolved]);

  return (
    <I18nProvider
      locale={resolved}
      messages={messages}
      fallbackMessages={desktopRendererEnMessages}
    >
      {children}
    </I18nProvider>
  );
}

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <DesktopI18nRoot>
        <LauncherApp />
      </DesktopI18nRoot>
    </StrictMode>,
  );
}
