import { existsSync } from "node:fs";
import path from "node:path";
import { app } from "electron";

/**
 * Resolves a bundled PNG app icon for BrowserWindow on Windows/Linux.
 * Prioritizes brand-staged assets under `dist/assets/tray` (produced by Vite build),
 * falling back to monorepo `packages/web/public/icons` during local development.
 */
export function resolveDesktopIconPath(
  preferredNames: readonly string[] = ["icon-512.png", "icon-192.png"],
): string | null {
  const appPath = app.getAppPath();
  const stagedDir = path.resolve(appPath, "dist/assets/tray");
  const fallbackDirs = [
    path.resolve(appPath, "../../packages/web/public/icons"),
    path.resolve(appPath, "dist/renderer"),
  ];
  const searchDirs = [stagedDir, ...fallbackDirs];
  for (const dir of searchDirs) {
    for (const name of preferredNames) {
      const candidate = path.join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}
