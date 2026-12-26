import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const repoRoot = path.resolve(import.meta.dirname, "../..");

function loadBrand() {
  const brandPath = path.join(repoRoot, "brand.json");
  let raw = {};
  if (existsSync(brandPath)) {
    try {
      raw = JSON.parse(readFileSync(brandPath, "utf8"));
    } catch {
      raw = {};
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
      ? path.resolve(repoRoot, raw.iconsDir.trim())
      : path.join(repoRoot, "packages/web/public/icons");

  return { name, cli, reverseDomain, pairScheme, iconsDir };
}

const brand = loadBrand();
const iconPngPath = path.join(brand.iconsDir, "icon-512.png");
const sidecarDir = path.join(import.meta.dirname, "resources/sidecar");

/** @type {import('electron-builder').Configuration} */
const config = {
  appId: `${brand.reverseDomain}.desktop`,
  productName: brand.name,
  asar: true,
  directories: {
    output: "release",
  },
  files: ["dist/**/*", "package.json"],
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
    icon: existsSync(iconPngPath) ? iconPngPath : undefined,
    target: [
      { target: "dmg", arch: ["arm64", "x64"] },
      { target: "zip", arch: ["arm64", "x64"] },
    ],
  },
  win: {
    icon: existsSync(iconPngPath) ? iconPngPath : undefined,
    target: [{ target: "nsis", arch: ["x64"] }],
  },
  nsis: {
    oneClick: false,
    allowToChangeInstallationDirectory: true,
  },
};

export default config;
