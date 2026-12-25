import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type BrandConfig, type BrandConfigInput, resolveBrandConfig } from "@vael/shared";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const webDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(webDir, "../..");

function loadBuildBrand(): BrandConfig {
  const envFile = process.env.VAEL_BRAND_FILE?.trim();
  const candidates = [
    ...(envFile ? [path.resolve(envFile), path.resolve(repoRoot, envFile)] : []),
    path.join(repoRoot, "brand.json"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      const parsed = JSON.parse(readFileSync(candidate, "utf8")) as BrandConfigInput;
      return resolveBrandConfig(parsed);
    }
  }
  return resolveBrandConfig();
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderBrandedManifest(raw: string, brand: BrandConfig): string {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  parsed.name = brand.name;
  parsed.short_name = brand.name;
  parsed.description = brand.description;
  return `${JSON.stringify(parsed, null, 2)}\n`;
}

function renderBrandedServiceWorker(raw: string, brand: BrandConfig): string {
  return raw
    .replace(/"vael-shell-v(\d+)"/g, (_m, v: string) => JSON.stringify(`${brand.cli}-shell-v${v}`))
    .replace(/"vael-general"/g, JSON.stringify(`${brand.cli}-general`))
    .replace(
      /"You have an update waiting in Vael\."/g,
      JSON.stringify(`You have an update waiting in ${brand.name}.`),
    )
    .replace(/title: "Vael"/g, `title: ${JSON.stringify(brand.name)}`)
    .replace(/payload\.title \|\| "Vael"/g, `payload.title || ${JSON.stringify(brand.name)}`);
}

function renderBrandedIconSvg(raw: string, brand: BrandConfig): string {
  return raw.replace(/<title>[^<]*<\/title>/, `<title>${escapeHtml(brand.name)}</title>`);
}

function brandAssetsPlugin(brand: BrandConfig): Plugin {
  const outDir = path.join(webDir, "dist");
  const publicDir = path.join(webDir, "public");

  return {
    name: "vael-brand-assets",
    transformIndexHtml(html) {
      const safeName = escapeHtml(brand.name);
      return html
        .replace(/<title>[^<]*<\/title>/, `<title>${safeName}</title>`)
        .replace(/aria-label="Loading Vael"/, `aria-label="Loading ${safeName}"`)
        .replace(/>Starting Vael…</, `>Starting ${safeName}…<`)
        .replace(
          /(<meta\s+name="apple-mobile-web-app-title"\s+content=")[^"]*("\s*\/>)/,
          `$1${safeName}$2`,
        );
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const reqPath = (req.url ?? "").split("?")[0];
        if (reqPath === "/manifest.webmanifest") {
          const src = path.join(publicDir, "manifest.webmanifest");
          if (existsSync(src)) {
            res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
            res.end(renderBrandedManifest(readFileSync(src, "utf8"), brand));
            return;
          }
        }
        if (reqPath === "/sw.js") {
          const src = path.join(publicDir, "sw.js");
          if (existsSync(src)) {
            res.setHeader("Content-Type", "application/javascript; charset=utf-8");
            res.end(renderBrandedServiceWorker(readFileSync(src, "utf8"), brand));
            return;
          }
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
          renderBrandedManifest(readFileSync(manifestOut, "utf8"), brand),
          "utf8",
        );
      }
      const swOut = path.join(outDir, "sw.js");
      if (existsSync(swOut)) {
        writeFileSync(
          swOut,
          renderBrandedServiceWorker(readFileSync(swOut, "utf8"), brand),
          "utf8",
        );
      }
      const iconSvgOut = path.join(outDir, "icons/icon.svg");
      if (existsSync(iconSvgOut)) {
        writeFileSync(
          iconSvgOut,
          renderBrandedIconSvg(readFileSync(iconSvgOut, "utf8"), brand),
          "utf8",
        );
      }
    },
  };
}

const brand = loadBuildBrand();

export default defineConfig({
  plugins: [react(), brandAssetsPlugin(brand)],
  define: {
    __VAEL_BRAND__: JSON.stringify(brand),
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
  },
});
