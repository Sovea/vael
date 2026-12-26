import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { initPwaInstallController } from "./lib/pwa.js";
import { TooltipProvider, VaelMotionProvider, VaelToastProvider } from "./ui/index.js";
import "./styles/tokens.css";
import "./styles/global.css";

initPwaInstallController();

const rootEl = document.getElementById("root");
if (rootEl) {
  document.getElementById("vael-boot-style")?.remove();
  createRoot(rootEl).render(
    <StrictMode>
      <VaelMotionProvider>
        <VaelToastProvider>
          <TooltipProvider>
            <App />
          </TooltipProvider>
        </VaelToastProvider>
      </VaelMotionProvider>
    </StrictMode>,
  );
}
