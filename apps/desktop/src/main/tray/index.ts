import { existsSync } from "node:fs";
import path from "node:path";
import { BRAND } from "@vael/shared";
import { app, Menu, nativeImage, Tray } from "electron";
import type { DesktopStores } from "../stores/index.js";

export interface DesktopTrayOptions {
  readonly stores: DesktopStores;
  readonly onShowWindow: () => void;
  readonly onNewWindow: () => void;
  readonly onOpenLauncher: () => void;
  readonly onProbeLocal: () => void;
  readonly onQuit: () => void;
}

function resolveTrayIcon() {
  const candidates = [
    path.resolve(app.getAppPath(), "../../packages/web/public/icons/icon-192.png"),
    path.resolve(app.getAppPath(), "dist/renderer/icon-192.png"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      const img = nativeImage.createFromPath(candidate);
      if (!img.isEmpty()) {
        return img.resize({ width: 18, height: 18 });
      }
    }
  }
  return nativeImage.createEmpty();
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
    );
  }

  refreshMenu(): void {
    if (!this.tray) return;
    const hubsState = this.options.stores.hubsStore.getState();
    const runtimeState = this.options.stores.runtimeStore.getState();
    const activeHub = hubsState.hubs.find((h) => h.id === hubsState.activeHubId);

    const roleLabels = {
      "all-in-one": "Hub + Local Node",
      "panel-node": "Panel + Local Node",
      "panel-server": "Hub Only",
      "panel-only": "Panel Only",
    } as const;
    const roleLabel = roleLabels[runtimeState.roleSummary];

    const statusLine =
      hubsState.activeWindowMode === "hub" && activeHub
        ? `${activeHub.label} (${roleLabel})`
        : runtimeState.localHubStatus === "attached" || runtimeState.localHubStatus === "managed"
          ? `Local Hub ready · ${roleLabel}`
          : `Launcher · ${roleLabel}`;

    const menu = Menu.buildFromTemplate([
      { label: `${BRAND.name} — ${statusLine}`, enabled: false },
      { type: "separator" },
      { label: `Open ${BRAND.name}`, click: () => this.options.onShowWindow() },
      { label: "New Window", click: () => this.options.onNewWindow() },
      { label: "Switch Hub / Launcher…", click: () => this.options.onOpenLauncher() },
      { label: "Re-check Local Hub", click: () => this.options.onProbeLocal() },
      { type: "separator" },
      { label: `Quit ${BRAND.name}`, click: () => this.options.onQuit() },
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
