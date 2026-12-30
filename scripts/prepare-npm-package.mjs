#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build as rolldownBuild } from "rolldown";
import { resolveReadmeAssetPlan, rewriteReadmeAssets } from "./readme-assets.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(repoRoot, "dist-pkg");

const INTERNAL_PACKAGES = ["shared", "i18n", "node", "mcp", "daemon", "bot", "cli"];
const NODE_BUILTINS = new Set(builtinModules);
const DEFAULT_PUBLIC_REGISTRY = "https://registry.npmjs.org/";

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function readGitOriginUrl() {
  try {
    return execFileSync("git", ["remote", "get-url", "origin"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

function mergeDependencyMap(target, sources, sectionName, pkgName, depMap) {
  for (const [dep, range] of Object.entries(depMap ?? {})) {
    if (dep.startsWith("@vael/")) continue;
    const existing = target[dep];
    if (existing !== undefined && existing !== range) {
      throw new Error(
        `Conflicting ${sectionName} range for "${dep}": @vael/${sources.get(dep)} declares "${existing}", but @vael/${pkgName} declares "${range}". Align dependency ranges before packing.`,
      );
    }
    target[dep] = range;
    sources.set(dep, pkgName);
  }
}

async function loadBrandConfig() {
  const sharedBrandEntry = path.join(repoRoot, "packages/shared/dist/brand.js");
  if (!existsSync(sharedBrandEntry)) {
    throw new Error(`Missing build output at ${sharedBrandEntry}. Run 'pnpm build' first.`);
  }
  const { resolveBrandConfig } = await import(pathToFileURL(sharedBrandEntry).href);

  const envFile = (process.env.VAEL_BRAND_FILE || "").trim();
  const candidates = [
    ...(envFile ? [path.resolve(envFile)] : []),
    path.join(repoRoot, "brand.json"),
  ];
  let rawBrand = null;
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      rawBrand = readJson(candidate);
      break;
    }
  }
  return resolveBrandConfig(rawBrand);
}

async function main() {
  const cliPkg = readJson(path.join(repoRoot, "packages/cli/package.json"));
  const rootPkg = readJson(path.join(repoRoot, "package.json"));

  // Verify required build outputs exist
  for (const name of [...INTERNAL_PACKAGES, "web"]) {
    const distPath = path.join(repoRoot, "packages", name, "dist");
    if (!existsSync(distPath)) {
      throw new Error(`Missing build output at ${distPath}. Run 'pnpm build' first.`);
    }
  }

  const brand = await loadBrandConfig();

  const pkgName = (process.env.VAEL_PKG_NAME || brand.packageName || "@sovea/vael").trim();
  const version = (
    process.env.VAEL_PKG_VERSION ||
    rootPkg.version ||
    cliPkg.version ||
    "0.1.0"
  ).trim();
  const publishRegistry =
    (process.env.VAEL_PUBLISH_REGISTRY || brand.publishRegistry || "").trim() || null;
  const shouldMinify = process.env.VAEL_PACK_MINIFY !== "0";
  const isDefaultPublicPackage = !publishRegistry && brand.name === "Vael" && brand.cli === "vael";

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(path.join(outDir, "bin"), { recursive: true });
  mkdirSync(path.join(outDir, "dist"), { recursive: true });

  const mergedDeps = {};
  const mergedOptionalDeps = {};
  const depSources = new Map();
  const optionalDepSources = new Map();

  for (const name of INTERNAL_PACKAGES) {
    const srcPkgDir = path.join(repoRoot, "packages", name);
    const srcPkg = readJson(path.join(srcPkgDir, "package.json"));

    mergeDependencyMap(mergedDeps, depSources, "dependencies", name, srcPkg.dependencies);
    mergeDependencyMap(
      mergedOptionalDeps,
      optionalDepSources,
      "optionalDependencies",
      name,
      srcPkg.optionalDependencies,
    );
  }

  const thirdPartyExternals = [
    ...new Set([...Object.keys(mergedDeps), ...Object.keys(mergedOptionalDeps)]),
  ];

  // Bundle all internal @vael/* workspace code into flat ESM entrypoints + shared chunks under dist-pkg/dist/
  await rolldownBuild({
    input: {
      cli: path.join(repoRoot, "packages/cli/dist/bin.js"),
      daemon: path.join(repoRoot, "packages/daemon/dist/bin.js"),
      "bot-worker": path.join(repoRoot, "packages/bot/dist/worker.js"),
      node: path.join(repoRoot, "packages/node/dist/bin.js"),
      mcp: path.join(repoRoot, "packages/mcp/dist/bin.js"),
    },
    platform: "node",
    external: (id) => {
      if (id.startsWith("node:") || NODE_BUILTINS.has(id)) return true;
      for (const pkg of thirdPartyExternals) {
        if (id === pkg || id.startsWith(`${pkg}/`)) return true;
      }
      return false;
    },
    output: {
      dir: path.join(outDir, "dist"),
      format: "esm",
      entryFileNames: "[name].js",
      chunkFileNames: "chunk-[hash].js",
      minify: shouldMinify,
      sourcemap: false,
      comments: !shouldMinify,
    },
  });

  // Stage packages/web/dist under dist-pkg/web so daemon's defaultWebDistDir() resolves ../web/index.html
  cpSync(path.join(repoRoot, "packages/web/dist"), path.join(outDir, "web"), { recursive: true });

  // Persist resolved brand.json into the package root so Node entrypoints pick it up at runtime.
  // Clear build-time local iconsDir because custom icons are already baked into dist-pkg/web.
  const stagedBrand = {
    ...brand,
    packageName: pkgName,
    publishRegistry,
    iconsDir: null,
  };
  writeFileSync(
    path.join(outDir, "brand.json"),
    `${JSON.stringify(stagedBrand, null, 2)}\n`,
    "utf8",
  );

  // Thin ESM bin launchers matching brand binary names
  const bins = {
    [brand.cli]: "../dist/cli.js",
    [brand.daemonBin]: "../dist/daemon.js",
    [brand.nodeBin]: "../dist/node.js",
  };
  const binManifest = {};
  for (const [binName, target] of Object.entries(bins)) {
    const binPath = path.join(outDir, "bin", `${binName}.js`);
    writeFileSync(binPath, `#!/usr/bin/env node\nimport "${target}";\n`, {
      encoding: "utf8",
      mode: 0o755,
    });
    binManifest[binName] = `./bin/${binName}.js`;
  }

  // Stage README and rewrite image asset paths so packaged READMEs render cleanly on both
  // public npmjs.com and private/rebranded registries.
  const docsAssetsDir = path.join(repoRoot, "docs/assets");
  const readmeAssetPlan = resolveReadmeAssetPlan({
    brand,
    publishRegistry,
    env: process.env,
    originUrl: readGitOriginUrl(),
    hasDocsAssets: existsSync(docsAssetsDir),
  });
  const stagedFiles = ["bin", "brand.json", "dist", "web", "docs/bot.md", "README.md"];
  if (readmeAssetPlan.includeDocsAssets && existsSync(docsAssetsDir)) {
    cpSync(docsAssetsDir, path.join(outDir, "docs/assets"), { recursive: true });
    stagedFiles.splice(3, 0, "docs/assets");
  }

  const readmePath = path.join(repoRoot, "README.md");
  if (existsSync(readmePath)) {
    const rawReadme = readFileSync(readmePath, "utf8");
    writeFileSync(
      path.join(outDir, "README.md"),
      rewriteReadmeAssets(rawReadme, readmeAssetPlan),
      "utf8",
    );
  }
  cpSync(path.join(repoRoot, "docs/bot.md"), path.join(outDir, "docs/bot.md"));

  // Stage LICENSE for default public builds without leaking upstream license into private rebrands.
  const licensePath = path.join(repoRoot, "LICENSE");
  if (isDefaultPublicPackage && existsSync(licensePath)) {
    cpSync(licensePath, path.join(outDir, "LICENSE"));
    stagedFiles.push("LICENSE");
  }

  const publishConfig = publishRegistry
    ? { registry: publishRegistry }
    : isDefaultPublicPackage
      ? { access: "public", registry: DEFAULT_PUBLIC_REGISTRY }
      : undefined;

  const outPkg = {
    name: pkgName,
    version,
    description: brand.description,
    type: "module",
    ...(isDefaultPublicPackage && rootPkg.author ? { author: rootPkg.author } : {}),
    ...(isDefaultPublicPackage && rootPkg.license ? { license: rootPkg.license } : {}),
    ...(isDefaultPublicPackage && Array.isArray(rootPkg.keywords)
      ? { keywords: rootPkg.keywords }
      : {}),
    ...(isDefaultPublicPackage && rootPkg.homepage ? { homepage: rootPkg.homepage } : {}),
    ...(isDefaultPublicPackage && rootPkg.repository ? { repository: rootPkg.repository } : {}),
    ...(isDefaultPublicPackage && rootPkg.bugs ? { bugs: rootPkg.bugs } : {}),
    engines: rootPkg.engines ?? { node: ">=22.0.0" },
    bin: binManifest,
    files: stagedFiles,
    dependencies: Object.fromEntries(
      Object.entries(mergedDeps).sort(([a], [b]) => a.localeCompare(b)),
    ),
    ...(Object.keys(mergedOptionalDeps).length > 0
      ? {
          optionalDependencies: Object.fromEntries(
            Object.entries(mergedOptionalDeps).sort(([a], [b]) => a.localeCompare(b)),
          ),
        }
      : {}),
    ...(publishConfig ? { publishConfig } : {}),
  };

  writeFileSync(path.join(outDir, "package.json"), `${JSON.stringify(outPkg, null, 2)}\n`, "utf8");

  console.log(`[pack:npm] Staged publishable package in ${outDir}`);
  console.log(
    `  Brand:    ${brand.name} (cli=${brand.cli}, mcp=${brand.mcpServerName}/${brand.mcpToolPrefix}*)`,
  );
  if (brand.iconsDir) {
    console.log(`  Icons:    ${brand.iconsDir}`);
  }
  console.log(`  Name:     ${pkgName}@${version}`);
  console.log(`  Bins:     ${Object.keys(binManifest).join(", ")}`);
  console.log(`  Minify:   ${shouldMinify ? "enabled" : "disabled (VAEL_PACK_MINIFY=0)"}`);
  console.log(`  Registry: ${publishRegistry ?? `${DEFAULT_PUBLIC_REGISTRY} (default)`}`);
  console.log(
    `  README:   ${readmeAssetPlan.baseUrl ? `${readmeAssetPlan.mode} (${readmeAssetPlan.baseUrl})` : `${readmeAssetPlan.mode} (web/icons + docs/assets)`}`,
  );
  console.log(`  Next:     pnpm pack:check`);
}

await main();
