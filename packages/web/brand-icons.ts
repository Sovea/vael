import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { BrandConfig } from "@vael/shared";

interface IconSlotSpec {
  readonly sourceName: string;
  /** Matches versioned and unversioned icon filenames inside `public/icons/`. */
  readonly publicIconPattern: RegExp;
  /** Always-included routes and dist targets even when `publicDir` is not scanned. */
  readonly defaultTargets: readonly string[];
}

/**
 * Standard icon files recognized inside a brand's `iconsDir`.
 * Each entry maps a clean source filename to every matching versioned (`-vN`) and legacy
 * route/output present in `packages/web/public/icons/` (and root `apple-touch-icon.png`).
 */
const ICON_SLOTS: readonly IconSlotSpec[] = [
  {
    sourceName: "icon.svg",
    publicIconPattern: /^icon\.svg$/i,
    defaultTargets: ["icons/icon.svg"],
  },
  {
    sourceName: "icon-512.png",
    publicIconPattern: /^icon-512(?:-v\d+)?\.png$/i,
    defaultTargets: ["icons/icon-512.png"],
  },
  {
    sourceName: "icon-maskable-512.png",
    publicIconPattern: /^icon-maskable-512(?:-v\d+)?\.png$/i,
    defaultTargets: ["icons/icon-maskable-512.png"],
  },
  {
    sourceName: "icon-192.png",
    publicIconPattern: /^icon-192(?:-v\d+)?\.png$/i,
    defaultTargets: ["icons/icon-192.png"],
  },
  {
    sourceName: "apple-touch-icon.png",
    publicIconPattern: /^apple-touch-icon(?:-v\d+)?\.png$/i,
    defaultTargets: ["apple-touch-icon.png", "icons/apple-touch-icon.png"],
  },
];

export interface BrandIconOverrides {
  /** Resolved absolute `iconsDir` path when configured, otherwise `null` (default Vael icons). */
  readonly iconsDir: string | null;
  /** Map of dev-server URL path -> absolute source file path. */
  readonly routeToFile: ReadonlyMap<string, string>;
  /** Map of output path relative to `dist/` -> absolute source file path. */
  readonly distTargets: ReadonlyMap<string, string>;
  /** Absolute path to custom `icon.svg` when provided in `iconsDir`. */
  readonly svgFile: string | null;
  /** URL injected into `__VAEL_BRAND_MARK_URL__` for in-app brand marks (`null` uses default SVG). */
  readonly brandMarkUrl: string | null;
  /** Content-derived short cache-bust token when overrides are active, or `null` for default Vael. */
  readonly cacheVersion: string | null;
}

const EMPTY_OVERRIDES: BrandIconOverrides = {
  iconsDir: null,
  routeToFile: new Map(),
  distTargets: new Map(),
  svgFile: null,
  brandMarkUrl: null,
  cacheVersion: null,
};

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isReadableDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function isReadableFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function listPublicIconNames(publicDir?: string | null): string[] {
  if (!publicDir) return [];
  const iconsSubdir = path.join(publicDir, "icons");
  if (!isReadableDirectory(iconsSubdir)) return [];
  try {
    return readdirSync(iconsSubdir).sort();
  } catch {
    return [];
  }
}

/**
 * Resolves a brand's optional `iconsDir` relative to the directory containing `brand.json`
 * (falling back to `repoRoot`), discovers recognized icon overrides plus all matching versioned
 * filenames under `publicDir/icons`, and computes a stable content hash for cache busting.
 */
export function resolveBrandIconOverrides(
  brand: BrandConfig,
  options: { repoRoot: string; brandBaseDir?: string | null; publicDir?: string | null },
): BrandIconOverrides {
  const rawDir = brand.iconsDir?.trim();
  if (!rawDir) return EMPTY_OVERRIDES;

  const candidates = path.isAbsolute(rawDir)
    ? [rawDir]
    : [
        ...(options.brandBaseDir ? [path.resolve(options.brandBaseDir, rawDir)] : []),
        path.resolve(options.repoRoot, rawDir),
      ];

  const resolvedDir = candidates.find((candidate) => isReadableDirectory(candidate)) ?? null;
  if (!resolvedDir) {
    throw new Error(
      `Brand iconsDir "${rawDir}" does not exist or is not a directory (checked: ${candidates.join(", ")})`,
    );
  }

  const publicIconNames = listPublicIconNames(options.publicDir);
  const routeToFile = new Map<string, string>();
  const distTargets = new Map<string, string>();
  const hash = createHash("sha256");
  let svgFile: string | null = null;
  let hasIcon192 = false;
  let hasIcon512 = false;
  let matchedCount = 0;

  for (const slot of ICON_SLOTS) {
    const candidate = path.join(resolvedDir, slot.sourceName);
    if (!isReadableFile(candidate)) continue;
    matchedCount += 1;
    hash.update(slot.sourceName);
    hash.update(readFileSync(candidate));

    if (slot.sourceName === "icon.svg") svgFile = candidate;
    if (slot.sourceName === "icon-192.png") hasIcon192 = true;
    if (slot.sourceName === "icon-512.png") hasIcon512 = true;

    const targetRelPaths = new Set<string>(slot.defaultTargets);
    for (const existingName of publicIconNames) {
      if (slot.publicIconPattern.test(existingName)) {
        targetRelPaths.add(`icons/${existingName}`);
      }
    }

    for (const relTarget of targetRelPaths) {
      distTargets.set(relTarget, candidate);
      routeToFile.set(`/${relTarget}`, candidate);
    }
  }

  if (matchedCount === 0) {
    return {
      ...EMPTY_OVERRIDES,
      iconsDir: resolvedDir,
    };
  }

  const cacheVersion = `b-${hash.digest("hex").slice(0, 8)}`;
  const brandMarkUrl = svgFile
    ? `/icons/icon.svg?v=${cacheVersion}`
    : hasIcon192
      ? `/icons/icon-192.png?v=${cacheVersion}`
      : hasIcon512
        ? `/icons/icon-512.png?v=${cacheVersion}`
        : null;

  return {
    iconsDir: resolvedDir,
    routeToFile,
    distTargets,
    svgFile,
    brandMarkUrl,
    cacheVersion,
  };
}

export function renderBrandedIconSvg(raw: string, brand: BrandConfig): string {
  const safeName = escapeHtml(brand.name);
  if (/<title>[^<]*<\/title>/.test(raw)) {
    return raw.replace(/<title>[^<]*<\/title>/, `<title>${safeName}</title>`);
  }
  return raw.replace(/(<svg\b[^>]*>)/, `$1\n  <title>${safeName}</title>`);
}

function renderBootSplashMarkMarkup(
  brand: BrandConfig,
  overrides: BrandIconOverrides,
): string | null {
  if (overrides.svgFile) {
    const raw = renderBrandedIconSvg(readFileSync(overrides.svgFile, "utf8"), brand)
      .replace(/^\s*<\?xml[^>]*\?>\s*/i, "")
      .trim();
    return raw.replace(/<svg\b([^>]*)>/, (_match, attrs: string) => {
      const hasAriaHidden = /\baria-hidden\s*=/.test(attrs);
      const hasFocusable = /\bfocusable\s*=/.test(attrs);
      const hasWidth = /\bwidth\s*=/.test(attrs);
      const hasHeight = /\bheight\s*=/.test(attrs);
      const extra =
        `${hasAriaHidden ? "" : ' aria-hidden="true"'}` +
        `${hasFocusable ? "" : ' focusable="false"'}` +
        `${hasWidth ? "" : ' width="44"'}` +
        `${hasHeight ? "" : ' height="44"'}`;
      return `<svg${attrs}${extra}>`;
    });
  }
  if (overrides.brandMarkUrl) {
    return `<img src="${escapeHtml(overrides.brandMarkUrl)}" width="44" height="44" alt="" aria-hidden="true" />`;
  }
  return null;
}

export function renderBrandedIndexHtml(
  html: string,
  brand: BrandConfig,
  overrides: BrandIconOverrides,
): string {
  const safeName = escapeHtml(brand.name);
  let next = html
    .replace(/<title>[^<]*<\/title>/, `<title>${safeName}</title>`)
    .replace(/aria-label="Loading Vael"/, `aria-label="Loading ${safeName}"`)
    .replace(/>Starting Vael…</, `>Starting ${safeName}…<`)
    .replace(
      /(<meta\s+name="apple-mobile-web-app-title"\s+content=")[^"]*("\s*\/>)/,
      `$1${safeName}$2`,
    );

  if (overrides.cacheVersion) {
    const ver = encodeURIComponent(overrides.cacheVersion);
    next = next
      .replace(/href="\/manifest\.webmanifest\?v=[^"]*"/, `href="/manifest.webmanifest?v=${ver}"`)
      .replace(/href="\/icons\/icon\.svg\?v=[^"]*"/, `href="/icons/icon.svg?v=${ver}"`)
      .replace(
        /<link\s+rel="icon"\s+type="image\/png"([^>]*)href="(\/icons\/icon-192(?:-v\d+)?\.png)(?:\?v=[^"]*)?"\s*\/>/,
        overrides.svgFile
          ? `<link rel="icon" type="image/svg+xml" href="/icons/icon.svg?v=${ver}" />`
          : `<link rel="icon" type="image/png"$1href="$2?v=${ver}" />`,
      )
      .replace(/href="(\/icons\/icon-192(?:-v\d+)?\.png)(?:\?v=[^"]*)?"/g, `href="$1?v=${ver}"`)
      .replace(
        /href="(\/icons\/apple-touch-icon(?:-v\d+)?\.png)(?:\?v=[^"]*)?"/g,
        `href="$1?v=${ver}"`,
      );
  }

  const splashMark = renderBootSplashMarkMarkup(brand, overrides);
  if (splashMark) {
    next = next.replace(
      /(<div class="vael-boot-mark" aria-hidden="true">\s*)(?:<svg[\s\S]*?<\/svg>|<img\b[^>]*\/?>)(\s*<\/div>)/,
      `$1${splashMark}$2`,
    );
  }

  return next;
}

export function renderBrandedManifest(
  raw: string,
  brand: BrandConfig,
  overrides: BrandIconOverrides,
): string {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  parsed.name = brand.name;
  parsed.short_name = brand.name;
  parsed.description = brand.description;

  if (overrides.cacheVersion && Array.isArray(parsed.icons)) {
    const ver = encodeURIComponent(overrides.cacheVersion);
    parsed.icons = parsed.icons.map((entry) => {
      if (!entry || typeof entry !== "object") return entry;
      const iconObj = entry as Record<string, unknown>;
      if (typeof iconObj.src === "string" && iconObj.src.startsWith("/icons/")) {
        const cleanSrc = iconObj.src.split("?")[0] ?? iconObj.src;
        return { ...iconObj, src: `${cleanSrc}?v=${ver}` };
      }
      return iconObj;
    });
  }

  return `${JSON.stringify(parsed, null, 2)}\n`;
}

export function renderBrandedServiceWorker(
  raw: string,
  brand: BrandConfig,
  overrides: BrandIconOverrides,
): string {
  const cacheSuffix = overrides.cacheVersion ? `-${overrides.cacheVersion}` : "";
  return raw
    .replace(/"vael-shell-v(\d+)"/g, (_m, v: string) =>
      JSON.stringify(`${brand.cli}-shell-v${v}${cacheSuffix}`),
    )
    .replace(/"vael-general"/g, JSON.stringify(`${brand.cli}-general`))
    .replace(
      /"You have an update waiting in Vael\."/g,
      JSON.stringify(`You have an update waiting in ${brand.name}.`),
    )
    .replace(/title: "Vael"/g, `title: ${JSON.stringify(brand.name)}`)
    .replace(/payload\.title \|\| "Vael"/g, `payload.title || ${JSON.stringify(brand.name)}`);
}

/**
 * Applies any configured brand icon overrides into the built Vite `outDir`.
 */
export function applyBrandIconsToDist(
  outDir: string,
  brand: BrandConfig,
  overrides: BrandIconOverrides,
): void {
  for (const [relTarget, srcPath] of overrides.distTargets.entries()) {
    const destPath = path.join(outDir, relTarget);
    mkdirSync(path.dirname(destPath), { recursive: true });
    if (relTarget.endsWith(".svg")) {
      const brandedSvg = renderBrandedIconSvg(readFileSync(srcPath, "utf8"), brand);
      writeFileSync(destPath, brandedSvg, "utf8");
    } else {
      copyFileSync(srcPath, destPath);
    }
  }

  // Always ensure icons/icon.svg carries the active brand title even when using default Vael icons.
  if (!overrides.svgFile) {
    const iconSvgOut = path.join(outDir, "icons/icon.svg");
    if (existsSync(iconSvgOut)) {
      writeFileSync(
        iconSvgOut,
        renderBrandedIconSvg(readFileSync(iconSvgOut, "utf8"), brand),
        "utf8",
      );
    }
  }
}
