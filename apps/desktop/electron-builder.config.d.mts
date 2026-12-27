import type { Configuration } from "electron-builder";

export interface DesktopAppIcons {
  readonly mac: string | undefined;
  readonly win: string | undefined;
}

export function resolveDesktopAppIcons(iconsDir: string): DesktopAppIcons;

declare const config: Configuration;
export default config;
