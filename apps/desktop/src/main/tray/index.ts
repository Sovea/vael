import { isLocalePreference, resolveLocale } from "@vael/i18n";
import { createSyncTranslator } from "@vael/i18n/sync";
import { BRAND } from "@vael/shared";
import { app, Menu, nativeImage, Tray } from "electron";
import type { DesktopStores } from "../stores/index.js";
import { loadTrayNativeImage, resolveTrayIconCandidate } from "./tray-icon.js";

export interface DesktopTrayOptions {
  readonly stores: DesktopStores;
  readonly onShowWindow: () => void;
  readonly onNewWindow: () => void;
  readonly onOpenLauncher: () => void;
  readonly onProbeLocal: () => void;
  readonly onQuit: () => void;
}

function resolveTrayIcon() {
  const candidate = resolveTrayIconCandidate({ appPath: app.getAppPath() });
  return loadTrayNativeImage(candidate, nativeImage);
}

export class DesktopTrayManager {
  private tray: Tray | null = null;
  private readonly unsubscribers: Array<() => void> = [];

  constructor(private readonly options: DesktopTrayOptions) {}

  start(): void {
    if (this.tray) return;
    const icon = resolveTrayIcon();
    this.tray = new Tray(icon);
    this.tray.setToolTip(BRAND.name);
    this.tray.on("click", () => this.options.onShowWindow());

    this.refreshMenu();
    this.unsubscribers.push(
      this.options.stores.hubsStore.subscribe(() => this.refreshMenu()),
      this.options.stores.runtimeStore.subscribe(() => this.refreshMenu()),
      this.options.stores.prefsStore.subscribe(() => this.refreshMenu()),
    );
  }

  refreshMenu(): void {
    if (!this.tray) return;
    const hubsState = this.options.stores.hubsStore.getState();
    const runtimeState = this.options.stores.runtimeStore.getState();
    const rawLocale = this.options.stores.prefsStore.getState().locale;
    const resolvedLocale = resolveLocale(isLocalePreference(rawLocale) ? rawLocale : "system", [
      app.getLocale(),
    ]);
    const { t } = createSyncTranslator(resolvedLocale, BRAND);
    const activeHub = hubsState.hubs.find((h) => h.id === hubsState.activeHubId);

    const roleLabels = {
      "all-in-one": t("desktop.role.allInOne"),
      "panel-node": t("desktop.role.panelNode"),
      "panel-server": t("desktop.role.panelServer"),
      "panel-only": t("desktop.role.panelOnly"),
    } as const;
    const roleLabel = roleLabels[runtimeState.roleSummary];

    const statusLine =
      hubsState.activeWindowMode === "hub" && activeHub
        ? t("desktop.tray.status.activeHub", { label: activeHub.label, role: roleLabel })
        : runtimeState.localHubStatus === "attached" || runtimeState.localHubStatus === "managed"
          ? t("desktop.tray.status.localReady", { role: roleLabel })
          : t("desktop.tray.status.launcher", { role: roleLabel });

    const menu = Menu.buildFromTemplate([
      { label: `${BRAND.name} — ${statusLine}`, enabled: false },
      { type: "separator" },
      { label: t("desktop.tray.openApp"), click: () => this.options.onShowWindow() },
      { label: t("desktop.menu.file.newWindow"), click: () => this.options.onNewWindow() },
      { label: t("desktop.menu.file.switchHub"), click: () => this.options.onOpenLauncher() },
      { label: t("desktop.tray.recheckLocalHub"), click: () => this.options.onProbeLocal() },
      { type: "separator" },
      { label: t("desktop.tray.quitApp"), click: () => this.options.onQuit() },
    ]);

    this.tray.setContextMenu(menu);
  }

  dispose(): void {
    for (const unsub of this.unsubscribers.splice(0)) {
      unsub();
    }
    this.tray?.destroy();
    this.tray = null;
  }
}
