import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { ensureWindowsIco } from "./scripts/prepare-icons.mjs";

const repoRoot = path.resolve(import.meta.dirname, "../..");

function loadBrand() {
  const envFile = process.env.VAEL_BRAND_FILE?.trim();
  const candidates = [
    ...(envFile ? [path.resolve(envFile), path.resolve(repoRoot, envFile)] : []),
    path.join(repoRoot, "brand.json"),
  ];
  let raw = {};
  let brandBaseDir = repoRoot;
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      try {
        raw = JSON.parse(readFileSync(candidate, "utf8"));
        brandBaseDir = path.dirname(candidate);
        break;
      } catch {
        raw = {};
      }
    }
  }
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : "Vael";
  const cli =
    typeof raw.cli === "string" && raw.cli.trim()
      ? raw.cli.trim().toLowerCase()
      : name.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "vael";
  const reverseDomain =
    typeof raw.reverseDomain === "string" && raw.reverseDomain.trim()
      ? raw.reverseDomain.trim()
      : `io.${cli}`;
  const pairScheme =
    typeof raw.pairScheme === "string" && raw.pairScheme.trim()
      ? raw.pairScheme.trim()
      : `${cli}-pair`;
  const iconsDir =
    typeof raw.iconsDir === "string" && raw.iconsDir.trim()
      ? path.isAbsolute(raw.iconsDir.trim())
        ? raw.iconsDir.trim()
        : existsSync(path.resolve(brandBaseDir, raw.iconsDir.trim()))
          ? path.resolve(brandBaseDir, raw.iconsDir.trim())
          : path.resolve(repoRoot, raw.iconsDir.trim())
      : path.join(repoRoot, "packages/web/public/icons");

  return { name, cli, reverseDomain, pairScheme, iconsDir };
}

export function resolveDesktopAppIcons(iconsDir) {
  const pickFirst = (candidates) => {
    for (const filename of candidates) {
      const fullPath = path.join(iconsDir, filename);
      if (existsSync(fullPath)) return fullPath;
    }
    return undefined;
  };

  return {
    // Prefer prebuilt .icns or native 1024px Retina squircle master before falling back to 512px.
    mac: pickFirst(["icon.icns", "icon-macos-1024.png", "icon-512.png"]),
    win: pickFirst(["icon.ico", "icon-512.png", "icon-macos-1024.png"]),
  };
}

const brand = loadBrand();
const appIcons = resolveDesktopAppIcons(brand.iconsDir);
const generatedWinIcoPath = path.join(import.meta.dirname, "dist/build/icon.ico");
const winIconPath = appIcons.win?.toLowerCase().endsWith(".ico")
  ? appIcons.win
  : appIcons.win
    ? (ensureWindowsIco(appIcons.win, generatedWinIcoPath) ?? appIcons.win)
    : undefined;
const sidecarDir = path.join(import.meta.dirname, "resources/sidecar");

/** @type {import('electron-builder').Configuration} */
const config = {
  appId: `${brand.reverseDomain}.desktop`,
  productName: brand.name,
  asar: true,
  directories: {
    output: "release",
  },
  files: ["dist/**/*", "!dist/build/**", "package.json"],
  ...(existsSync(sidecarDir)
    ? {
        extraResources: [
          {
            from: "resources/sidecar",
            to: "sidecar",
            filter: ["**/*"],
          },
        ],
      }
    : {}),
  protocols: [
    {
      name: `${brand.name} Deep Link`,
      schemes: [brand.cli, brand.pairScheme, `${brand.pairScheme}s`],
    },
  ],
  mac: {
    category: "public.app-category.developer-tools",
    icon: appIcons.mac,
    target: [
      { target: "dmg", arch: ["arm64", "x64"] },
      { target: "zip", arch: ["arm64", "x64"] },
    ],
  },
  win: {
    icon: winIconPath,
    target: [{ target: "nsis", arch: ["x64"] }],
  },
  nsis: {
    oneClick: false,
    allowToChangeInstallationDirectory: true,
    ...(winIconPath?.toLowerCase().endsWith(".ico")
      ? {
          installerIcon: winIconPath,
          uninstallerIcon: winIconPath,
          installerHeaderIcon: winIconPath,
        }
      : {}),
  },
};

export default config;
