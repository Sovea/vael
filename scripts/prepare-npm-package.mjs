#!/usr/bin/env node
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(repoRoot, "dist-pkg");

const INTERNAL_PACKAGES = ["shared", "node", "mcp", "daemon", "cli"];

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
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

  const pkgName = (process.env.VAEL_PKG_NAME || brand.packageName || "vael").trim();
  const version = (process.env.VAEL_PKG_VERSION || cliPkg.version || "0.1.0").trim();
  const publishRegistry =
    (process.env.VAEL_PUBLISH_REGISTRY || brand.publishRegistry || "").trim() || null;

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(path.join(outDir, "bin"), { recursive: true });

  const mergedDeps = {};
  const mergedOptionalDeps = {};

  for (const name of INTERNAL_PACKAGES) {
    const srcPkgDir = path.join(repoRoot, "packages", name);
    const srcPkg = readJson(path.join(srcPkgDir, "package.json"));
    const targetPkgDir = path.join(outDir, "node_modules", "@vael", name);
    mkdirSync(targetPkgDir, { recursive: true });

    cpSync(path.join(srcPkgDir, "dist"), path.join(targetPkgDir, "dist"), { recursive: true });

    const stagedSubPkg = {
      name: srcPkg.name,
      version,
      type: "module",
      exports: srcPkg.exports,
      bin: srcPkg.bin,
    };
    writeFileSync(
      path.join(targetPkgDir, "package.json"),
      `${JSON.stringify(stagedSubPkg, null, 2)}\n`,
      "utf8",
    );

    for (const [dep, range] of Object.entries(srcPkg.dependencies ?? {})) {
      if (dep.startsWith("@vael/")) continue;
      mergedDeps[dep] = range;
    }
    for (const [dep, range] of Object.entries(srcPkg.optionalDependencies ?? {})) {
      if (dep.startsWith("@vael/")) continue;
      mergedOptionalDeps[dep] = range;
    }
  }

  // Stage packages/web/dist under node_modules/@vael/web/dist so daemon's defaultWebDistDir() resolves identically
  const webTargetDir = path.join(outDir, "node_modules", "@vael", "web", "dist");
  mkdirSync(path.dirname(webTargetDir), { recursive: true });
  cpSync(path.join(repoRoot, "packages/web/dist"), webTargetDir, { recursive: true });

  // Persist resolved brand.json into the package root so Node entrypoints pick it up at runtime
  const stagedBrand = {
    ...brand,
    packageName: pkgName,
    publishRegistry,
  };
  writeFileSync(
    path.join(outDir, "brand.json"),
    `${JSON.stringify(stagedBrand, null, 2)}\n`,
    "utf8",
  );

  // Thin ESM bin launchers matching brand binary names
  const bins = {
    [brand.cli]: "../node_modules/@vael/cli/dist/bin.js",
    [brand.daemonBin]: "../node_modules/@vael/daemon/dist/bin.js",
    [brand.nodeBin]: "../node_modules/@vael/node/dist/bin.js",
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

  // Copy README if present
  const readmePath = path.join(repoRoot, "README.md");
  if (existsSync(readmePath)) {
    cpSync(readmePath, path.join(outDir, "README.md"));
  }

  const outPkg = {
    name: pkgName,
    version,
    description: brand.description,
    type: "module",
    engines: rootPkg.engines ?? { node: ">=22.0.0" },
    bin: binManifest,
    files: ["bin", "brand.json", "node_modules/@vael", "README.md"],
    bundleDependencies: INTERNAL_PACKAGES.map((n) => `@vael/${n}`).concat(["@vael/web"]),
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
    ...(publishRegistry
      ? {
          publishConfig: {
            registry: publishRegistry,
          },
        }
      : {}),
  };

  writeFileSync(path.join(outDir, "package.json"), `${JSON.stringify(outPkg, null, 2)}\n`, "utf8");

  console.log(`[pack:npm] Staged publishable package in ${outDir}`);
  console.log(
    `  Brand:    ${brand.name} (cli=${brand.cli}, mcp=${brand.mcpServerName}/${brand.mcpToolPrefix}*)`,
  );
  console.log(`  Name:     ${pkgName}@${version}`);
  console.log(`  Bins:     ${Object.keys(binManifest).join(", ")}`);
  console.log(`  Registry: ${publishRegistry ?? "https://registry.npmjs.org (default)"}`);
  console.log(`  Next:     cd dist-pkg && npm publish`);
}

await main();
