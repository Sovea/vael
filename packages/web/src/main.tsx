import { I18nProvider } from "@vael/i18n/react";
import { webEnMessages } from "@vael/i18n/web";
import { type ReactNode, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { initPwaInstallController } from "./lib/pwa.js";
import { useVaelStore } from "./store/vael-store.js";
import { TooltipProvider, VaelMotionProvider, VaelToastProvider } from "./ui/index.js";
import "./styles/tokens.css";
import "./styles/global.css";

initPwaInstallController();

function VaelI18nRoot({ children }: { readonly children: ReactNode }) {
  const locale = useVaelStore((s) => s.locale);
  const localeMessages = useVaelStore((s) => s.localeMessages);
  return (
    <I18nProvider locale={locale} messages={localeMessages} fallbackMessages={webEnMessages}>
      {children}
    </I18nProvider>
  );
}

async function mountApp(): Promise<void> {
  try {
    await useVaelStore.getState().ensureLocaleCatalogLoaded();
  } catch {
    // Fall back gracefully to built-in English catalog
  }

  const rootEl = document.getElementById("root");
  if (!rootEl) return;

  createRoot(rootEl).render(
    <StrictMode>
      <VaelI18nRoot>
        <VaelMotionProvider>
          <VaelToastProvider>
            <TooltipProvider>
              <App />
            </TooltipProvider>
          </VaelToastProvider>
        </VaelMotionProvider>
      </VaelI18nRoot>
    </StrictMode>,
  );
}

void mountApp();
