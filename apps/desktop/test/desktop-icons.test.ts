import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveDesktopAppIcons } from "../electron-builder.config.mjs";
import {
  loadTrayNativeImage,
  type NativeImageInstanceLike,
  resolveTrayIconCandidate,
} from "../src/main/tray/tray-icon.js";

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
