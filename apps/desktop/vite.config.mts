import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { type BrandConfig, type BrandConfigInput, resolveBrandConfig } from "@vael/shared";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import electron from "vite-plugin-electron/simple";

const projectRoot = import.meta.dirname;
const repoRoot = path.resolve(projectRoot, "../..");
let electronStarted = false;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function loadDesktopBuildBrand(): { brand: BrandConfig; brandBaseDir: string | null } {
  const envFile = process.env.VAEL_BRAND_FILE?.trim();
  const candidates = [
    ...(envFile ? [path.resolve(envFile), path.resolve(repoRoot, envFile)] : []),
    path.join(repoRoot, "brand.json"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      const parsed = JSON.parse(readFileSync(candidate, "utf8")) as BrandConfigInput;
      return {
        brand: resolveBrandConfig(parsed),
        brandBaseDir: path.dirname(candidate),
      };
    }
  }
  return {
    brand: resolveBrandConfig(),
    brandBaseDir: null,
  };
}

const TRAY_ICON_FILENAMES = [
  "trayTemplate.png",
  "trayTemplate@2x.png",
  "icon-192.png",
  "icon-512.png",
] as const;

function resolveDesktopBrandIconsDir(brand: BrandConfig, brandBaseDir: string | null): string {
  const rawDir = brand.iconsDir?.trim();
  if (rawDir) {
    const dirs = path.isAbsolute(rawDir)
      ? [rawDir]
      : [
          ...(brandBaseDir ? [path.resolve(brandBaseDir, rawDir)] : []),
          path.resolve(repoRoot, rawDir),
        ];
    for (const dir of dirs) {
      if (existsSync(dir)) return dir;
    }
  }
  return path.join(repoRoot, "packages/web/public/icons");
}

function stageDesktopTrayAssets(brand: BrandConfig, brandBaseDir: string | null): void {
  const sourceDir = resolveDesktopBrandIconsDir(brand, brandBaseDir);
  const targetDir = path.join(projectRoot, "dist/assets/tray");
  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(targetDir, { recursive: true });
  for (const filename of TRAY_ICON_FILENAMES) {
    const src = path.join(sourceDir, filename);
    if (existsSync(src)) {
      copyFileSync(src, path.join(targetDir, filename));
    }
  }
}

function resolveDesktopBrandMarkDataUrl(
  brand: BrandConfig,
  brandBaseDir: string | null,
): string | null {
  const rawDir = brand.iconsDir?.trim();
  if (!rawDir) return null;
  const dir = resolveDesktopBrandIconsDir(brand, brandBaseDir);
  const svgPath = path.join(dir, "icon.svg");
  if (existsSync(svgPath)) {
    const encoded = readFileSync(svgPath).toString("base64");
    return `data:image/svg+xml;base64,${encoded}`;
  }
  for (const pngName of ["icon-512.png", "icon-192.png"]) {
    const pngPath = path.join(dir, pngName);
    if (existsSync(pngPath)) {
      const encoded = readFileSync(pngPath).toString("base64");
      return `data:image/png;base64,${encoded}`;
    }
  }
  return null;
}

const { brand, brandBaseDir } = loadDesktopBuildBrand();
const brandMarkDataUrl = resolveDesktopBrandMarkDataUrl(brand, brandBaseDir);
const brandDefines = {
  __VAEL_BRAND__: JSON.stringify(brand),
  __VAEL_BRAND_MARK_URL__: JSON.stringify(brandMarkDataUrl),
};

function desktopBrandHtmlPlugin(): Plugin {
  return {
    name: "vael-desktop-brand-html",
    transformIndexHtml(html) {
      return html.replace(/<title>[^<]*<\/title>/, `<title>${escapeHtml(brand.name)}</title>`);
    },
  };
}

function desktopBrandTrayAssetsPlugin(): Plugin {
  return {
    name: "vael-desktop-brand-tray-assets",
    buildStart() {
      stageDesktopTrayAssets(brand, brandBaseDir);
    },
    closeBundle() {
      stageDesktopTrayAssets(brand, brandBaseDir);
    },
  };
}

export default defineConfig({
  base: "./",
  define: brandDefines,
  plugins: [
    react(),
    desktopBrandHtmlPlugin(),
    desktopBrandTrayAssetsPlugin(),
    electron({
      main: {
        entry: path.join(projectRoot, "src/main/index.ts"),
        async onstart({ startup }) {
          electronStarted = await startup(undefined, { cwd: projectRoot });
        },
        vite: {
          define: brandDefines,
          build: {
            outDir: path.join(projectRoot, "dist/main"),
            emptyOutDir: true,
            rolldownOptions: {
              external: ["electron"],
              output: {
                entryFileNames: "index.js",
              },
            },
          },
          resolve: {
            alias: {
              "@": path.join(projectRoot, "src"),
            },
          },
        },
      },
      preload: {
        input: {
          index: path.join(projectRoot, "src/preload/index.ts"),
        },
        async onstart({ reload, startup }) {
          if (electronStarted) {
            reload();
            return;
          }
          electronStarted = await startup(undefined, { cwd: projectRoot });
        },
        vite: {
          define: brandDefines,
          build: {
            outDir: path.join(projectRoot, "dist/preload"),
            emptyOutDir: true,
            // Sandboxed Electron preload scripts MUST be CommonJS (.cjs under "type": "module")
            rolldownOptions: {
              external: ["electron"],
              output: {
                format: "cjs",
                entryFileNames: "[name].cjs",
              },
            },
          },
          resolve: {
            alias: {
              "@": path.join(projectRoot, "src"),
            },
          },
        },
      },
    }),
  ],
  build: {
    outDir: path.join(projectRoot, "dist/renderer"),
    emptyOutDir: true,
  },
  resolve: {
    alias: {
      "@": path.join(projectRoot, "src"),
    },
    dedupe: ["react", "react-dom"],
  },
});
