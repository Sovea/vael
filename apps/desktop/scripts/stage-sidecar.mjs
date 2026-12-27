#!/usr/bin/env node
/**
 * Stages the Option B standalone Node Sidecar payload into `apps/desktop/resources/sidecar/`:
 *   - `vael/` : Built directly via root `pnpm pack:npm` (`dist-pkg/` + production `node_modules`)
 *   - `node/` : Target standalone Node.js binary (`VAEL_SIDECAR_NODE_BIN` or current `process.execPath`)
 *
 * This guarantees the desktop bundle runs `vaeld` and `vael-node` with standard Node ABI
 * (100% isomorphic with the npm package, zero Electron ABI native-module rebuilds).
 */
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";

const desktopRoot = path.resolve(import.meta.dirname, "..");
const repoRoot = path.resolve(desktopRoot, "../..");
const distPkgDir = path.join(repoRoot, "dist-pkg");
const sidecarRoot = path.join(desktopRoot, "resources", "sidecar");
const sidecarVaelDir = path.join(sidecarRoot, "vael");
const sidecarNodeDir = path.join(sidecarRoot, "node");

const pnpmBin = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
const skipPack = process.env.VAEL_SKIP_PACK_NPM === "1";

if (!skipPack || !existsSync(path.join(distPkgDir, "dist", "daemon.js"))) {
  console.log("[stage-sidecar] Running root 'pnpm pack:npm'...");
  execFileSync(pnpmBin, ["pack:npm"], { cwd: repoRoot, stdio: "inherit" });
}

rmSync(sidecarRoot, { recursive: true, force: true });
mkdirSync(sidecarVaelDir, { recursive: true });
mkdirSync(sidecarNodeDir, { recursive: true });

console.log("[stage-sidecar] Copying dist-pkg payload...");
cpSync(distPkgDir, sidecarVaelDir, { recursive: true });

console.log("[stage-sidecar] Installing production dependencies for sidecar runtime...");
execFileSync(pnpmBin, ["install", "--prod", "--ignore-workspace"], {
  cwd: sidecarVaelDir,
  stdio: "inherit",
});

const sourceNodeBin = (process.env.VAEL_SIDECAR_NODE_BIN || process.execPath).trim();
if (!existsSync(sourceNodeBin)) {
  throw new Error(`Node binary not found at ${sourceNodeBin}`);
}

const isWin = process.platform === "win32" || sourceNodeBin.toLowerCase().endsWith(".exe");
const targetNodeBin = isWin
  ? path.join(sidecarNodeDir, "node.exe")
  : path.join(sidecarNodeDir, "bin", "node");

mkdirSync(path.dirname(targetNodeBin), { recursive: true });
copyFileSync(sourceNodeBin, targetNodeBin);
if (!isWin) {
  chmodSync(targetNodeBin, 0o755);
}

console.log(`[stage-sidecar] Staged standalone Node sidecar at ${sidecarRoot}`);
