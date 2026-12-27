import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type BrandConfig, type BrandConfigInput, resolveBrandConfig } from "@vael/shared";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import {
  applyBrandIconsToDist,
  type BrandIconOverrides,
  renderBrandedIconSvg,
  renderBrandedIndexHtml,
  renderBrandedManifest,
  renderBrandedServiceWorker,
  resolveBrandIconOverrides,
} from "./brand-icons.js";

const webDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(webDir, "../..");

function loadBuildBrand(): { brand: BrandConfig; brandBaseDir: string | null } {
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

function brandAssetsPlugin(brand: BrandConfig, iconOverrides: BrandIconOverrides): Plugin {
  const outDir = path.join(webDir, "dist");
  const publicDir = path.join(webDir, "public");

  return {
    name: "vael-brand-assets",
    transformIndexHtml(html) {
      return renderBrandedIndexHtml(html, brand, iconOverrides);
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const reqPath = (req.url ?? "").split("?")[0] ?? "";
        if (reqPath === "/manifest.webmanifest") {
          const src = path.join(publicDir, "manifest.webmanifest");
          if (existsSync(src)) {
            res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
            res.end(renderBrandedManifest(readFileSync(src, "utf8"), brand, iconOverrides));
            return;
          }
        }
        if (reqPath === "/sw.js") {
          const src = path.join(publicDir, "sw.js");
          if (existsSync(src)) {
            res.setHeader("Content-Type", "application/javascript; charset=utf-8");
            res.end(renderBrandedServiceWorker(readFileSync(src, "utf8"), brand, iconOverrides));
            return;
          }
        }
        const overrideFile = iconOverrides.routeToFile.get(reqPath);
        if (overrideFile && existsSync(overrideFile)) {
          if (reqPath.endsWith(".svg")) {
            res.setHeader("Content-Type", "image/svg+xml; charset=utf-8");
            res.end(renderBrandedIconSvg(readFileSync(overrideFile, "utf8"), brand));
          } else {
            res.setHeader("Content-Type", "image/png");
            res.end(readFileSync(overrideFile));
          }
          return;
        }
        if (reqPath === "/icons/icon.svg") {
          const src = path.join(publicDir, "icons/icon.svg");
          if (existsSync(src)) {
            res.setHeader("Content-Type", "image/svg+xml; charset=utf-8");
            res.end(renderBrandedIconSvg(readFileSync(src, "utf8"), brand));
            return;
          }
        }
        next();
      });
    },
    closeBundle() {
      const manifestOut = path.join(outDir, "manifest.webmanifest");
      if (existsSync(manifestOut)) {
        writeFileSync(
          manifestOut,
          renderBrandedManifest(readFileSync(manifestOut, "utf8"), brand, iconOverrides),
          "utf8",
        );
      }
      const swOut = path.join(outDir, "sw.js");
      if (existsSync(swOut)) {
        writeFileSync(
          swOut,
          renderBrandedServiceWorker(readFileSync(swOut, "utf8"), brand, iconOverrides),
          "utf8",
        );
      }
      applyBrandIconsToDist(outDir, brand, iconOverrides);
    },
  };
}

const publicDir = path.join(webDir, "public");
const { brand, brandBaseDir } = loadBuildBrand();
const iconOverrides = resolveBrandIconOverrides(brand, { repoRoot, brandBaseDir, publicDir });

export default defineConfig({
  plugins: [react(), brandAssetsPlugin(brand, iconOverrides)],
  define: {
    __VAEL_BRAND__: JSON.stringify(brand),
    __VAEL_BRAND_MARK_URL__: JSON.stringify(iconOverrides.brandMarkUrl),
  },
  server: {
    host: "0.0.0.0",
    port: 5173,
    proxy: {
      "/api": {
        target: `http://127.0.0.1:${brand.defaultHubPort}`,
        changeOrigin: true,
      },
      "/health": {
        target: `http://127.0.0.1:${brand.defaultHubPort}`,
        changeOrigin: true,
      },
      "/ws": {
        target: `ws://127.0.0.1:${brand.defaultHubPort}`,
        ws: true,
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
  },
});
