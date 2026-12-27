#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { builtinModules } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isValidSemver } from "./version.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distPkgDir = path.join(repoRoot, "dist-pkg");
const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
const NODE_BUILTINS = new Set(builtinModules);

function runSync(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
    ...options,
    env: {
      ...process.env,
      NO_COLOR: "1",
      ...(options.env ?? {}),
    },
  });
  if (result.error) {
    throw result.error;
  }
  return result;
}

function parseNpmPackJson(stdout, stderr) {
  const output = stdout.trim();
  try {
    return JSON.parse(output);
  } catch {
    const jsonStart = output.lastIndexOf("\n[");
    if (jsonStart === -1) {
      if (stderr) process.stderr.write(stderr);
      throw new Error("npm pack did not return valid JSON");
    }
    return JSON.parse(output.slice(jsonStart + 1));
  }
}

function normalizeBarePackageName(specifier) {
  if (specifier.startsWith("@")) {
    const [scope, name] = specifier.split("/");
    return scope && name ? `${scope}/${name}` : specifier;
  }
  return specifier.split("/")[0] ?? specifier;
}

function extractStaticEsmSpecifiers(source) {
  const specifiers = new Set();
  const patterns = [
    /(?:^|[;\n}])\s*(?:import|export)\s+(?:[^"';]*?\s+from\s+)?["']([^"']+)["']/gm,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const re of patterns) {
    for (const match of source.matchAll(re)) {
      const spec = match[1];
      if (spec) specifiers.add(spec);
    }
  }
  return specifiers;
}

function collectJsFiles(dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectJsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".js")) {
      results.push(full);
    }
  }
  return results;
}

function verifyManifestAndStaticClosure({ expectName = null, expectVersion = null } = {}) {
  const pkgPath = path.join(distPkgDir, "package.json");
  const brandPath = path.join(distPkgDir, "brand.json");
  if (!existsSync(pkgPath) || !existsSync(brandPath)) {
    throw new Error(`Missing staged package in ${distPkgDir}. Run 'pnpm pack:npm' first.`);
  }

  const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
  const brand = JSON.parse(readFileSync(brandPath, "utf8"));

  if (pkg.type !== "module") {
    throw new Error(
      `Expected dist-pkg/package.json type="module", got ${JSON.stringify(pkg.type)}`,
    );
  }
  if (!isValidSemver(pkg.version)) {
    throw new Error(`Invalid SemVer in dist-pkg/package.json: ${JSON.stringify(pkg.version)}`);
  }
  if (expectName && pkg.name !== expectName) {
    throw new Error(`Expected package name ${expectName}, got ${pkg.name}`);
  }
  if (expectVersion && pkg.version !== expectVersion) {
    throw new Error(`Expected package version ${expectVersion}, got ${pkg.version}`);
  }

  for (const section of ["dependencies", "optionalDependencies"]) {
    for (const [dep, range] of Object.entries(pkg[section] ?? {})) {
      if (dep.startsWith("@vael/") || String(range).startsWith("workspace:")) {
        throw new Error(`Forbidden workspace dependency leaked into ${section}: ${dep}@${range}`);
      }
    }
  }

  const isDefaultPublic =
    pkg.name === "@sovea/vael" && brand.name === "Vael" && !brand.publishRegistry;
  if (isDefaultPublic) {
    if (pkg.license !== "MIT") {
      throw new Error(`Expected license="MIT" for ${pkg.name}, got ${JSON.stringify(pkg.license)}`);
    }
    if (pkg.repository?.url !== "git+https://github.com/Sovea/vael.git") {
      throw new Error(
        `Expected repository.url="git+https://github.com/Sovea/vael.git" for npm provenance, got ${JSON.stringify(pkg.repository)}`,
      );
    }
    if (pkg.publishConfig?.access !== "public") {
      throw new Error(
        `Expected publishConfig.access="public" for scoped public package ${pkg.name}`,
      );
    }
    if (pkg.publishConfig?.registry !== "https://registry.npmjs.org/") {
      throw new Error(
        `Expected publishConfig.registry="https://registry.npmjs.org/" for ${pkg.name}`,
      );
    }
  }

  // Run npm pack --dry-run --json to verify the exact tarball file list
  const packResult = runSync(npmCommand, ["pack", "--dry-run", "--json"], {
    cwd: distPkgDir,
    shell: process.platform === "win32",
  });
  if (packResult.status !== 0) {
    process.stderr.write(packResult.stdout);
    process.stderr.write(packResult.stderr);
    throw new Error(`npm pack --dry-run failed with exit code ${packResult.status}`);
  }

  const manifests = parseNpmPackJson(packResult.stdout, packResult.stderr);
  if (!Array.isArray(manifests) || manifests.length !== 1) {
    throw new Error("npm pack must produce exactly one package manifest");
  }

  const manifest = manifests[0];
  const files = new Set(manifest.files.map(({ path: filePath }) => filePath));

  const requiredFiles = [
    "README.md",
    "brand.json",
    "package.json",
    `bin/${brand.cli}.js`,
    `bin/${brand.daemonBin}.js`,
    `bin/${brand.nodeBin}.js`,
    "dist/cli.js",
    "dist/daemon.js",
    "dist/bot-worker.js",
    "docs/bot.md",
    "dist/node.js",
    "dist/mcp.js",
    "web/index.html",
    ...(isDefaultPublic ? ["LICENSE"] : []),
  ];

  const missingFiles = requiredFiles.filter((filePath) => !files.has(filePath));
  if (missingFiles.length > 0) {
    throw new Error(`npm tarball is missing required files: ${missingFiles.join(", ")}`);
  }

  const forbiddenExtensions = [".map", ".ts", ".mts", ".cts", ".db", ".db-wal", ".db-shm"];
  const unexpectedFiles = [...files].filter((filePath) => {
    if (forbiddenExtensions.some((ext) => filePath.endsWith(ext))) return true;
    return (
      filePath !== "LICENSE" &&
      filePath !== "README.md" &&
      filePath !== "docs/bot.md" &&
      filePath !== "brand.json" &&
      filePath !== "package.json" &&
      !filePath.startsWith("bin/") &&
      !filePath.startsWith("dist/") &&
      !filePath.startsWith("web/") &&
      !filePath.startsWith("docs/assets/")
    );
  });

  if (unexpectedFiles.length > 0) {
    throw new Error(
      `npm tarball contains unexpected or forbidden files: ${unexpectedFiles.join(", ")}`,
    );
  }

  // Verify ESM syntax and static external import closure for every bundled JS file
  const declaredDeps = new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
  ]);
  const jsFiles = [
    ...collectJsFiles(path.join(distPkgDir, "bin")),
    ...collectJsFiles(path.join(distPkgDir, "dist")),
  ];

  const undeclaredImports = [];
  for (const jsFile of jsFiles) {
    const syntaxCheck = runSync(process.execPath, ["--check", jsFile]);
    if (syntaxCheck.status !== 0) {
      process.stderr.write(syntaxCheck.stderr);
      throw new Error(`Node syntax check failed for ${path.relative(distPkgDir, jsFile)}`);
    }

    const source = readFileSync(jsFile, "utf8");
    for (const specifier of extractStaticEsmSpecifiers(source)) {
      if (specifier.startsWith(".") || specifier.startsWith("/")) continue;
      if (specifier.startsWith("node:") || NODE_BUILTINS.has(specifier)) continue;
      const barePkg = normalizeBarePackageName(specifier);
      if (!declaredDeps.has(barePkg)) {
        undeclaredImports.push(`${path.relative(distPkgDir, jsFile)} -> ${specifier}`);
      }
    }
  }

  if (undeclaredImports.length > 0) {
    throw new Error(
      `Bundled JS imports undeclared external package(s):\n  - ${undeclaredImports.join("\n  - ")}`,
    );
  }

  console.log(
    `[pack:check] Manifest & static closure verified: ${pkg.name}@${pkg.version} (${files.size} files, ${manifest.size} bytes packed, ${manifest.unpackedSize} bytes unpacked)`,
  );
  return { pkg, brand };
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

async function waitForHttpJson(url, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) {
        return await res.json();
      }
      lastError = new Error(`HTTP ${res.status} from ${url}`);
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw lastError ?? new Error(`Timed out waiting for ${url}`);
}

async function stopChildProcess(child, label) {
  if (child.exitCode !== null) return;
  const exited = new Promise((resolve) => {
    child.once("exit", resolve);
  });
  child.kill(process.platform === "win32" ? undefined : "SIGTERM");
  const timer = setTimeout(() => {
    if (child.exitCode === null) {
      child.kill("SIGKILL");
    }
  }, 5_000);
  timer.unref();
  await exited;
  clearTimeout(timer);
  if (child.exitCode !== 0 && child.signalCode !== "SIGTERM" && process.platform !== "win32") {
    throw new Error(
      `${label} exited abnormally (code=${child.exitCode}, signal=${child.signalCode})`,
    );
  }
}

async function runIsolatedTarballSmokeTest(pkg, brand) {
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "vael-pkg-smoke-"));
  const packDir = path.join(tmpRoot, "pack");
  const installDir = path.join(tmpRoot, "install");
  const daemonDataDir = path.join(tmpRoot, "daemon-data");
  const nodeDataDir = path.join(tmpRoot, "node-data");

  try {
    mkdirSync(packDir, { recursive: true });
    mkdirSync(installDir, { recursive: true });

    // 1. Pack real tarball outside the monorepo
    const packResult = runSync(npmCommand, ["pack", "--json", "--pack-destination", packDir], {
      cwd: distPkgDir,
      shell: process.platform === "win32",
    });
    if (packResult.status !== 0) {
      process.stderr.write(packResult.stdout);
      process.stderr.write(packResult.stderr);
      throw new Error(`npm pack failed with exit code ${packResult.status}`);
    }
    const packed = parseNpmPackJson(packResult.stdout, packResult.stderr);
    const tgzName = packed[0]?.filename;
    if (!tgzName) {
      throw new Error("npm pack did not report tarball filename");
    }
    const tgzPath = path.join(packDir, tgzName);

    // 2. Install packed tarball into a completely isolated temp directory (no access to monorepo node_modules)
    const initResult = runSync(npmCommand, ["init", "-y"], {
      cwd: installDir,
      shell: process.platform === "win32",
    });
    if (initResult.status !== 0) {
      throw new Error(`npm init failed in ${installDir}`);
    }

    const installResult = runSync(
      npmCommand,
      ["install", "--omit=dev", "--no-audit", "--no-fund", tgzPath],
      {
        cwd: installDir,
        shell: process.platform === "win32",
      },
    );
    if (installResult.status !== 0) {
      process.stderr.write(installResult.stdout);
      process.stderr.write(installResult.stderr);
      throw new Error(`Isolated npm install failed with exit code ${installResult.status}`);
    }

    const installedPkgDir = path.join(installDir, "node_modules", ...pkg.name.split("/"));
    const cliScript = path.join(installedPkgDir, "bin", `${brand.cli}.js`);
    const daemonScript = path.join(installedPkgDir, "bin", `${brand.daemonBin}.js`);
    const nodeScript = path.join(installedPkgDir, "bin", `${brand.nodeBin}.js`);
    const mcpScript = path.join(installedPkgDir, "dist", "mcp.js");

    // 3. Verify CLI --version and --help
    const versionOut = runSync(process.execPath, [cliScript, "--version"], { cwd: installDir });
    if (versionOut.status !== 0 || versionOut.stdout.trim() !== pkg.version) {
      throw new Error(
        `Installed CLI --version mismatch: status=${versionOut.status}, stdout=${JSON.stringify(versionOut.stdout)}, stderr=${JSON.stringify(versionOut.stderr)}`,
      );
    }

    const helpOut = runSync(process.execPath, [cliScript, "--help"], { cwd: installDir });
    if (
      helpOut.status !== 0 ||
      !helpOut.stdout.includes("daemon") ||
      !helpOut.stdout.includes("node") ||
      !helpOut.stdout.includes("update")
    ) {
      throw new Error(`Installed CLI --help check failed: ${helpOut.stdout}\n${helpOut.stderr}`);
    }

    // 4. Verify bundled MCP entrypoint resolves all runtime imports cleanly
    const mcpOut = runSync(process.execPath, [mcpScript], {
      cwd: installDir,
      env: { ...process.env, [`${brand.envPrefix}RUN_TOKEN`]: "", VAEL_RUN_TOKEN: "" },
    });
    if (mcpOut.status === 0 || !mcpOut.stderr.includes("RUN_TOKEN")) {
      throw new Error(
        `Installed MCP entrypoint check failed: status=${mcpOut.status}, stderr=${JSON.stringify(mcpOut.stderr)}`,
      );
    }

    // 5. Boot isolated vaeld (real SQLite + migrations + same-origin Web UI)
    const daemonPort = await getFreePort();
    const daemonLogs = [];
    const daemonProc = spawn(
      process.execPath,
      [
        daemonScript,
        "--host",
        "127.0.0.1",
        "--port",
        String(daemonPort),
        "--data-dir",
        daemonDataDir,
        "--no-local-node",
      ],
      {
        cwd: installDir,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    daemonProc.stdout.on("data", (chunk) => daemonLogs.push(chunk.toString()));
    daemonProc.stderr.on("data", (chunk) => daemonLogs.push(chunk.toString()));

    try {
      const health = await waitForHttpJson(`http://127.0.0.1:${daemonPort}/health`);
      if (!health?.ok || !(health.appliedMigrations > 0)) {
        throw new Error(`Unexpected daemon /health payload: ${JSON.stringify(health)}`);
      }
      const webRes = await fetch(`http://127.0.0.1:${daemonPort}/`);
      const webHtml = await webRes.text();
      if (!webRes.ok || !webHtml.includes('<div id="root">')) {
        throw new Error(`Daemon Web UI check failed: HTTP ${webRes.status}`);
      }
    } catch (err) {
      throw new Error(
        `Isolated daemon smoke test failed: ${err instanceof Error ? err.message : String(err)}\nLogs:\n${daemonLogs.join("")}`,
      );
    } finally {
      await stopChildProcess(daemonProc, brand.daemonBin);
    }

    // 6. Boot isolated vael-node in serve mode
    const nodePort = await getFreePort();
    const nodeLogs = [];
    const nodeProc = spawn(
      process.execPath,
      [
        nodeScript,
        "--mode",
        "serve",
        "--host",
        "127.0.0.1",
        "--port",
        String(nodePort),
        "--data-dir",
        nodeDataDir,
      ],
      {
        cwd: installDir,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    nodeProc.stdout.on("data", (chunk) => nodeLogs.push(chunk.toString()));
    nodeProc.stderr.on("data", (chunk) => nodeLogs.push(chunk.toString()));

    try {
      const nodeHealth = await waitForHttpJson(`http://127.0.0.1:${nodePort}/health`);
      if (!nodeHealth?.ok) {
        throw new Error(`Unexpected node /health payload: ${JSON.stringify(nodeHealth)}`);
      }
    } catch (err) {
      throw new Error(
        `Isolated node smoke test failed: ${err instanceof Error ? err.message : String(err)}\nLogs:\n${nodeLogs.join("")}`,
      );
    } finally {
      await stopChildProcess(nodeProc, brand.nodeBin);
    }

    console.log(
      `[pack:smoke] Isolated tarball E2E verified for ${pkg.name}@${pkg.version} (cli + mcp + ${brand.daemonBin} + ${brand.nodeBin} + web UI)`,
    );
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  let runSmoke = false;
  let expectName = null;
  let expectVersion = null;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--smoke") {
      runSmoke = true;
    } else if (arg === "--expect-name" && args[i + 1]) {
      expectName = args[i + 1];
      i += 1;
    } else if (arg === "--expect-version" && args[i + 1]) {
      expectVersion = args[i + 1];
      i += 1;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  const { pkg, brand } = verifyManifestAndStaticClosure({ expectName, expectVersion });
  if (runSmoke) {
    await runIsolatedTarballSmokeTest(pkg, brand);
  }
}

main().catch((err) => {
  console.error(`[pack:check] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
