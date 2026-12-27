import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveDesktopAppIcons } from "../electron-builder.config.mjs";
import {
  loadTrayNativeImage,
  type NativeImageInstanceLike,
  resolveTrayIconCandidate,
} from "../src/main/tray/tray-icon.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(testDir, "..");
const repoRoot = path.resolve(desktopRoot, "../..");
const defaultIcon512 = path.join(repoRoot, "packages/web/public/icons/icon-512.png");
const prepareIconsUrl = pathToFileURL(path.join(desktopRoot, "scripts/prepare-icons.mjs")).href;
const builderConfigUrl = pathToFileURL(path.join(desktopRoot, "electron-builder.config.mjs")).href;

interface PrepareIconsModule {
  buildWindowsIcoFromPng: (pngBuffer: Buffer) => Buffer;
  ensureWindowsIco: (sourcePngPath: string, outIcoPath: string) => string | null;
}

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("resolveDesktopAppIcons (electron-builder packaging)", () => {
  it("prefers icon.icns, then icon-macos-1024.png, then icon-512.png on macOS", async () => {
    const dir = await makeTempDir("vael-eb-icons-");
    expect(resolveDesktopAppIcons(dir)).toEqual({ mac: undefined, win: undefined });

    await writeFile(path.join(dir, "icon-512.png"), "512");
    expect(resolveDesktopAppIcons(dir)).toEqual({
      mac: path.join(dir, "icon-512.png"),
      win: path.join(dir, "icon-512.png"),
    });

    await writeFile(path.join(dir, "icon-macos-1024.png"), "1024");
    expect(resolveDesktopAppIcons(dir)).toEqual({
      mac: path.join(dir, "icon-macos-1024.png"),
      win: path.join(dir, "icon-512.png"),
    });

    await writeFile(path.join(dir, "icon.icns"), "icns");
    await writeFile(path.join(dir, "icon.ico"), "ico");
    expect(resolveDesktopAppIcons(dir)).toEqual({
      mac: path.join(dir, "icon.icns"),
      win: path.join(dir, "icon.ico"),
    });
  });
});

describe("desktop Windows ICO packaging & icon wiring", () => {
  it("generates a Vista/Win11 & NSIS-compliant multi-resolution ICO (BMP/DIB <=128px + PNG 256px)", async () => {
    const mod = (await import(prepareIconsUrl)) as PrepareIconsModule;
    const ico = mod.buildWindowsIcoFromPng(readFileSync(defaultIcon512));

    expect(ico.readUInt16LE(0)).toBe(0); // Reserved
    expect(ico.readUInt16LE(2)).toBe(1); // Type = ICO
    const count = ico.readUInt16LE(4);
    expect(count).toBe(7);

    const expectedSizes = [16, 24, 32, 48, 64, 128, 256];
    const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    for (let i = 0; i < count; i++) {
      const off = 6 + i * 16;
      const expected = expectedSizes[i];
      const w = ico[off] === 0 ? 256 : ico[off];
      const h = ico[off + 1] === 0 ? 256 : ico[off + 1];
      const bpp = ico.readUInt16LE(off + 6);
      const dataSize = ico.readUInt32LE(off + 8);
      const dataOff = ico.readUInt32LE(off + 12);

      expect(w).toBe(expected);
      expect(h).toBe(expected);
      expect(bpp).toBe(32);
      expect(dataOff + dataSize).toBeLessThanOrEqual(ico.length);

      const entryData = ico.subarray(dataOff, dataOff + dataSize);
      if (expected === 256) {
        expect(entryData.subarray(0, 8).equals(pngSig)).toBe(true);
        expect(entryData.readUInt32BE(16)).toBe(256);
        expect(entryData.readUInt32BE(20)).toBe(256);
      } else {
        // Must be uncompressed 32-bit BGRA BITMAPINFOHEADER for NSIS MUI_ICON compatibility
        expect(entryData.readUInt32LE(0)).toBe(40);
        expect(entryData.readInt32LE(4)).toBe(expected);
        expect(entryData.readInt32LE(8)).toBe((expected ?? 0) * 2);
        expect(entryData.readUInt16LE(12)).toBe(1);
        expect(entryData.readUInt16LE(14)).toBe(32);
        expect(entryData.readUInt32LE(16)).toBe(0);
      }
    }
  });

  it("writes dist/build/icon.ico and wires win.icon + nsis installer/uninstaller icons in electron-builder config", async () => {
    const tmpDir = await makeTempDir("vael-ico-unit-");
    const mod = (await import(prepareIconsUrl)) as PrepareIconsModule;
    const outPath = path.join(tmpDir, "icon.ico");
    expect(mod.ensureWindowsIco(defaultIcon512, outPath)).toBe(outPath);
    expect(existsSync(outPath)).toBe(true);

    const cfgMod = (await import(builderConfigUrl)) as {
      default: {
        files?: string[];
        win?: { icon?: string };
        nsis?: {
          installerIcon?: string;
          uninstallerIcon?: string;
          installerHeaderIcon?: string;
        };
      };
    };
    const cfg = cfgMod.default;
    expect(cfg.win?.icon).toMatch(/\.ico$/);
    expect(cfg.win?.icon && existsSync(cfg.win.icon)).toBe(true);
    expect(cfg.nsis?.installerIcon).toBe(cfg.win?.icon);
    expect(cfg.nsis?.uninstallerIcon).toBe(cfg.win?.icon);
    expect(cfg.nsis?.installerHeaderIcon).toBe(cfg.win?.icon);
    expect(cfg.files).toContain("!dist/build/**");
  });
});

describe("desktop tray icon resolution and macOS Template handling", () => {
  it("selects trayTemplate.png on macOS without resizing so Electron pairs @2x automatically", async () => {
    const appPath = await makeTempDir("vael-tray-mac-");
    const stagedDir = path.join(appPath, "dist/assets/tray");
    await mkdir(stagedDir, { recursive: true });
    await writeFile(path.join(stagedDir, "trayTemplate.png"), "1x");
    await writeFile(path.join(stagedDir, "trayTemplate@2x.png"), "2x");
    await writeFile(path.join(stagedDir, "icon-192.png"), "color");

    const macCandidate = resolveTrayIconCandidate({ appPath, platform: "darwin" });
    expect(macCandidate).toEqual({
      kind: "template",
      path: path.join(stagedDir, "trayTemplate.png"),
      resizeTo: null,
    });

    // Windows skips macOS monochrome template silhouettes and uses full-color icon
    const winCandidate = resolveTrayIconCandidate({ appPath, platform: "win32" });
    expect(winCandidate).toEqual({
      kind: "color",
      path: path.join(stagedDir, "icon-192.png"),
      resizeTo: 18,
    });
  });

  it("resizes standalone trayTemplate@2x.png to 18px on macOS", async () => {
    const appPath = await makeTempDir("vael-tray-2x-");
    const stagedDir = path.join(appPath, "dist/assets/tray");
    await mkdir(stagedDir, { recursive: true });
    await writeFile(path.join(stagedDir, "trayTemplate@2x.png"), "2x");

    const candidate = resolveTrayIconCandidate({ appPath, platform: "darwin" });
    expect(candidate).toEqual({
      kind: "template",
      path: path.join(stagedDir, "trayTemplate@2x.png"),
      resizeTo: 18,
    });
  });

  it("isolates staged brand tray icons so a custom brand without template never leaks default Vael glyphs", async () => {
    const root = await makeTempDir("vael-tray-iso-");
    const appPath = path.join(root, "apps/desktop");
    const stagedDir = path.join(appPath, "dist/assets/tray");
    const defaultIconsDir = path.join(root, "packages/web/public/icons");
    await mkdir(stagedDir, { recursive: true });
    await mkdir(defaultIconsDir, { recursive: true });

    // Default Vael has trayTemplate.png, while custom brand staged only icon-192.png
    await writeFile(path.join(defaultIconsDir, "trayTemplate.png"), "vael-template");
    await writeFile(path.join(stagedDir, "icon-192.png"), "brand-color");

    const candidate = resolveTrayIconCandidate({ appPath, platform: "darwin" });
    expect(candidate).toEqual({
      kind: "color",
      path: path.join(stagedDir, "icon-192.png"),
      resizeTo: 18,
    });
  });

  it("marks template images with setTemplateImage(true) and leaves color images untouched", () => {
    const makeFakeImage = (empty = false) => {
      const img: NativeImageInstanceLike & {
        resizedTo: { width: number; height: number } | null;
        template: boolean;
      } = {
        resizedTo: null,
        template: false,
        isEmpty: () => empty,
        resize(opts) {
          this.resizedTo = opts;
          return this;
        },
        setTemplateImage(option) {
          this.template = option;
        },
      };
      return img;
    };

    const templateImg = makeFakeImage();
    const emptyImg = makeFakeImage(true);
    const factory = {
      createFromPath: vi.fn(() => templateImg),
      createEmpty: vi.fn(() => emptyImg),
    };

    const loadedTemplate = loadTrayNativeImage(
      { kind: "template", path: "/tmp/trayTemplate.png", resizeTo: null },
      factory,
    );
    expect(loadedTemplate).toBe(templateImg);
    expect(templateImg.resizedTo).toBeNull();
    expect(templateImg.template).toBe(true);

    const colorImg = makeFakeImage();
    factory.createFromPath.mockReturnValueOnce(colorImg);
    const loadedColor = loadTrayNativeImage(
      { kind: "color", path: "/tmp/icon-192.png", resizeTo: 18 },
      factory,
    );
    expect(loadedColor).toBe(colorImg);
    expect(colorImg.resizedTo).toEqual({ width: 18, height: 18 });
    expect(colorImg.template).toBe(false);

    expect(loadTrayNativeImage(null, factory)).toBe(emptyImg);
  });
});
