import { StrictMode, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { initPwaInstallController } from "./lib/pwa.js";
import { TooltipProvider, VaelMotionProvider, VaelToastProvider } from "./ui/index.js";
import "./styles/tokens.css";
import "./styles/global.css";

initPwaInstallController();

function BootShell() {
  // Remove the inline boot stylesheet only after React commits the app tree and
  // replaces `#vael-boot-splash`, avoiding an unstyled flash of the splash SVG.
  useLayoutEffect(() => {
    document.getElementById("vael-boot-style")?.remove();
  }, []);

  return <App />;
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <VaelMotionProvider>
        <VaelToastProvider>
          <TooltipProvider>
            <BootShell />
          </TooltipProvider>
        </VaelToastProvider>
      </VaelMotionProvider>
    </StrictMode>,
  );
}
