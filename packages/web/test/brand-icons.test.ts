import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_BRAND, resolveBrandConfig } from "@vael/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyBrandIconsToDist,
  renderBrandedIndexHtml,
  renderBrandedManifest,
  renderBrandedServiceWorker,
  resolveBrandIconOverrides,
} from "../brand-icons.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

const SAMPLE_INDEX_HTML = `<!doctype html>
<html>
  <head>
    <meta name="apple-mobile-web-app-title" content="Vael" />
    <link rel="manifest" href="/manifest.webmanifest?v=5" />
    <link rel="icon" type="image/svg+xml" href="/icons/icon.svg?v=5" />
    <link rel="apple-touch-icon" href="/icons/apple-touch-icon-v4.png" />
    <title>Vael</title>
  </head>
  <body>
    <div id="vael-boot-splash" aria-label="Loading Vael">
      <div class="vael-boot-mark" aria-hidden="true">
        <svg viewBox="0 0 32 32"><title>Vael</title><rect width="32" height="32" /></svg>
      </div>
      <div class="vael-boot-label">Starting Vael…</div>
    </div>
  </body>
</html>`;

const SAMPLE_MANIFEST = JSON.stringify(
  {
    name: "Vael",
    short_name: "Vael",
    description: "Default description",
    icons: [
      { src: "/icons/icon-192-v4.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icons/icon-512-v4.png", sizes: "512x512", type: "image/png", purpose: "any" },
      {
        src: "/icons/icon-maskable-512-v4.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
  },
  null,
  2,
);

const SAMPLE_SW = `const CACHE_NAME = "vael-shell-v6";
const fallback = { title: "Vael", body: "You have an update waiting in Vael.", tag: "vael-general" };
const title = payload.title || "Vael";`;

describe("multi-brand icon overrides", () => {
  it("keeps default Vael assets and markup untouched when iconsDir is omitted", () => {
    const repoRoot = makeTempDir("vael-icons-default-");
    const overrides = resolveBrandIconOverrides(DEFAULT_BRAND, { repoRoot });

    expect(overrides.iconsDir).toBeNull();
    expect(overrides.svgFile).toBeNull();
    expect(overrides.brandMarkUrl).toBeNull();
    expect(overrides.cacheVersion).toBeNull();
    expect(overrides.distTargets.size).toBe(0);

    const html = renderBrandedIndexHtml(SAMPLE_INDEX_HTML, DEFAULT_BRAND, overrides);
    expect(html).toContain('href="/icons/icon.svg?v=5"');
    expect(html).toContain('href="/icons/apple-touch-icon-v4.png"');
    expect(html).toContain("<title>Vael</title>");

    const manifest = JSON.parse(
      renderBrandedManifest(SAMPLE_MANIFEST, DEFAULT_BRAND, overrides),
    ) as { icons: Array<{ src: string }> };
    expect(manifest.icons[0]?.src).toBe("/icons/icon-192-v4.png");

    const sw = renderBrandedServiceWorker(SAMPLE_SW, DEFAULT_BRAND, overrides);
    expect(sw).toContain('const CACHE_NAME = "vael-shell-v6"');
  });

  it("throws a clear error when a configured iconsDir does not exist", () => {
    const repoRoot = makeTempDir("vael-icons-missing-");
    const brand = resolveBrandConfig({ name: "Auren", iconsDir: "./missing-icons" });
    expect(() => resolveBrandIconOverrides(brand, { repoRoot })).toThrow(/does not exist/i);
  });

  it("resolves icons relative to brandBaseDir, rewrites HTML/manifest/SW, and writes all dist icon targets", () => {
    const repoRoot = makeTempDir("vael-icons-repo-");
    const publicDir = path.join(repoRoot, "public");
    mkdirSync(path.join(publicDir, "icons"), { recursive: true });
    for (const existing of [
      "icon.svg",
      "icon-512.png",
      "icon-512-v4.png",
      "icon-512-v5.png",
      "icon-maskable-512.png",
      "icon-maskable-512-v4.png",
      "icon-192.png",
      "icon-192-v4.png",
      "icon-192-v5.png",
      "apple-touch-icon.png",
      "apple-touch-icon-v4.png",
    ]) {
      writeFileSync(path.join(publicDir, "icons", existing), Buffer.from("default"));
    }

    const externalBrandDir = makeTempDir("vael-icons-auren-");
    const iconsDir = path.join(externalBrandDir, "brand-icons");
    mkdirSync(iconsDir, { recursive: true });

    const customSvg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><title>Original</title><circle cx="16" cy="16" r="10" /></svg>';
    const png512 = Buffer.from("png-512-bytes");
    const pngMaskable = Buffer.from("png-maskable-bytes");
    const png192 = Buffer.from("png-192-bytes");
    const pngApple = Buffer.from("png-apple-bytes");

    writeFileSync(path.join(iconsDir, "icon.svg"), customSvg, "utf8");
    writeFileSync(path.join(iconsDir, "icon-512.png"), png512);
    writeFileSync(path.join(iconsDir, "icon-maskable-512.png"), pngMaskable);
    writeFileSync(path.join(iconsDir, "icon-192.png"), png192);
    writeFileSync(path.join(iconsDir, "apple-touch-icon.png"), pngApple);

    const brand = resolveBrandConfig({ name: "Auren", iconsDir: "./brand-icons" });
    const overrides = resolveBrandIconOverrides(brand, {
      repoRoot,
      brandBaseDir: externalBrandDir,
      publicDir,
    });

    expect(overrides.iconsDir).toBe(iconsDir);
    expect(overrides.svgFile).toBe(path.join(iconsDir, "icon.svg"));
    expect(overrides.cacheVersion).toMatch(/^b-[a-f0-9]{8}$/);
    expect(overrides.brandMarkUrl).toBe(`/icons/icon.svg?v=${overrides.cacheVersion}`);

    // HTML rewrites favicon, apple-touch-icon, manifest, title, and inline boot splash SVG
    const html = renderBrandedIndexHtml(SAMPLE_INDEX_HTML, brand, overrides);
    expect(html).toContain("<title>Auren</title>");
    expect(html).toContain(`href="/icons/icon.svg?v=${overrides.cacheVersion}"`);
    expect(html).toContain(`href="/icons/apple-touch-icon-v4.png?v=${overrides.cacheVersion}"`);
    expect(html).toContain('<circle cx="16" cy="16" r="10" />');
    expect(html).toContain('aria-hidden="true" focusable="false"');
    expect(html).toContain('width="44" height="44"');
    expect(html).not.toContain("<title>Original</title>");

    // Manifest appends cache-bust query param to icon sources
    const manifest = JSON.parse(renderBrandedManifest(SAMPLE_MANIFEST, brand, overrides)) as {
      name: string;
      icons: Array<{ src: string }>;
    };
    expect(manifest.name).toBe("Auren");
    expect(manifest.icons[0]?.src).toBe(`/icons/icon-192-v4.png?v=${overrides.cacheVersion}`);
    expect(manifest.icons[2]?.src).toBe(
      `/icons/icon-maskable-512-v4.png?v=${overrides.cacheVersion}`,
    );

    // Service worker bumps cache name with brand CLI + icon hash
    const sw = renderBrandedServiceWorker(SAMPLE_SW, brand, overrides);
    expect(sw).toContain(`"auren-shell-v6-${overrides.cacheVersion}"`);
    expect(sw).toContain('"auren-general"');

    // Dist writer copies all legacy & versioned icon paths
    const distDir = path.join(repoRoot, "dist");
    mkdirSync(path.join(distDir, "icons"), { recursive: true });
    applyBrandIconsToDist(distDir, brand, overrides);

    expect(readFileSync(path.join(distDir, "icons/icon.svg"), "utf8")).toContain(
      "<title>Auren</title>",
    );
    expect(readFileSync(path.join(distDir, "icons/icon-512.png"))).toEqual(png512);
    expect(readFileSync(path.join(distDir, "icons/icon-512-v4.png"))).toEqual(png512);
    expect(readFileSync(path.join(distDir, "icons/icon-512-v5.png"))).toEqual(png512);
    expect(readFileSync(path.join(distDir, "icons/icon-maskable-512.png"))).toEqual(pngMaskable);
    expect(readFileSync(path.join(distDir, "icons/icon-maskable-512-v4.png"))).toEqual(pngMaskable);
    expect(readFileSync(path.join(distDir, "icons/icon-192.png"))).toEqual(png192);
    expect(readFileSync(path.join(distDir, "icons/icon-192-v4.png"))).toEqual(png192);
    expect(readFileSync(path.join(distDir, "icons/icon-192-v5.png"))).toEqual(png192);
    expect(readFileSync(path.join(distDir, "apple-touch-icon.png"))).toEqual(pngApple);
    expect(readFileSync(path.join(distDir, "icons/apple-touch-icon.png"))).toEqual(pngApple);
    expect(readFileSync(path.join(distDir, "icons/apple-touch-icon-v4.png"))).toEqual(pngApple);
  });

  it("falls back to PNG brand mark when iconsDir only supplies PNG files", () => {
    const repoRoot = makeTempDir("vael-icons-pngonly-");
    const iconsDir = path.join(repoRoot, "brand-icons");
    mkdirSync(iconsDir, { recursive: true });
    writeFileSync(path.join(iconsDir, "icon-192.png"), Buffer.from("png-only"));

    const brand = resolveBrandConfig({ name: "Auren", iconsDir: "./brand-icons" });
    const overrides = resolveBrandIconOverrides(brand, { repoRoot });

    expect(overrides.svgFile).toBeNull();
    expect(overrides.brandMarkUrl).toBe(`/icons/icon-192.png?v=${overrides.cacheVersion}`);

    const html = renderBrandedIndexHtml(SAMPLE_INDEX_HTML, brand, overrides);
    expect(html).toContain(
      `<img src="/icons/icon-192.png?v=${overrides.cacheVersion}" width="44" height="44"`,
    );
  });
});
