import { existsSync } from "node:fs";
import path from "node:path";

export interface TrayIconCandidate {
  readonly kind: "template" | "color";
  readonly path: string;
  readonly resizeTo: number | null;
}

export interface NativeImageInstanceLike {
  isEmpty(): boolean;
  resize(options: { width: number; height: number }): NativeImageInstanceLike;
  setTemplateImage(option: boolean): void;
}

export interface NativeImageFactoryLike {
  createFromPath(imagePath: string): NativeImageInstanceLike;
  createEmpty(): NativeImageInstanceLike;
}

const TRAY_ICON_SIZE = 18;

/**
 * Resolves the best tray icon file for the active platform and brand.
 *
 * Search order prioritizes brand-staged assets under `dist/assets/tray` (produced by
 * `apps/desktop/vite.config.mts` for both default Vael and custom `VAEL_BRAND_FILE` builds)
 * so packaged multi-brand builds never fall back to another brand's icons.
 */
export function resolveTrayIconCandidate(options: {
  readonly appPath: string;
  readonly platform?: NodeJS.Platform;
  readonly pathExists?: (candidate: string) => boolean;
}): TrayIconCandidate | null {
  const platform = options.platform ?? process.platform;
  const pathExists = options.pathExists ?? existsSync;

  const stagedDir = path.resolve(options.appPath, "dist/assets/tray");
  const fallbackDirs = [
    path.resolve(options.appPath, "../../packages/web/public/icons"),
    path.resolve(options.appPath, "dist/renderer"),
  ];

  // If the staged brand tray directory exists and contains any supported icon, stay strictly
  // inside it so a custom brand without a template icon never leaks default Vael glyphs.
  const searchDirs = hasAnyTrayAsset(stagedDir, pathExists) ? [stagedDir] : fallbackDirs;

  for (const dir of searchDirs) {
    if (platform === "darwin") {
      const template1x = path.join(dir, "trayTemplate.png");
      if (pathExists(template1x)) {
        // Electron automatically pairs sibling `trayTemplate@2x.png` when loading `trayTemplate.png`.
        return { kind: "template", path: template1x, resizeTo: null };
      }
      const template2x = path.join(dir, "trayTemplate@2x.png");
      if (pathExists(template2x)) {
        return { kind: "template", path: template2x, resizeTo: TRAY_ICON_SIZE };
      }
    }

    for (const colorName of ["icon-192.png", "icon-512.png"]) {
      const colorPath = path.join(dir, colorName);
      if (pathExists(colorPath)) {
        return { kind: "color", path: colorPath, resizeTo: TRAY_ICON_SIZE };
      }
    }
  }

  return null;
}

function hasAnyTrayAsset(dir: string, pathExists: (candidate: string) => boolean): boolean {
  return ["trayTemplate.png", "trayTemplate@2x.png", "icon-192.png", "icon-512.png"].some((name) =>
    pathExists(path.join(dir, name)),
  );
}

export function loadTrayNativeImage<T extends NativeImageInstanceLike>(
  candidate: TrayIconCandidate | null,
  factory: {
    createFromPath(imagePath: string): T;
    createEmpty(): T;
  },
): T {
  if (!candidate) return factory.createEmpty();

  const loaded = factory.createFromPath(candidate.path);
  if (loaded.isEmpty()) return factory.createEmpty();

  const finalImage =
    candidate.resizeTo !== null
      ? (loaded.resize({ width: candidate.resizeTo, height: candidate.resizeTo }) as T)
      : loaded;

  if (candidate.kind === "template") {
    finalImage.setTemplateImage(true);
  }
  return finalImage;
}
