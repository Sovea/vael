#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = process.env.VAEL_DATA_DIR ?? path.join(os.homedir(), ".vael");
const hubUrl = (process.env.VAEL_HUB_URL ?? "http://127.0.0.1:7420").replace(/\/+$/, "");
const stateFile = path.join(dataDir, ".deployed-hashes.json");

const args = new Set(process.argv.slice(2));
const skipBuild = args.has("--no-build");
const forceNodeRestart = args.has("--force");
const restartAll = args.has("--all");
const waitForDrain = args.has("--wait");

function hashDir(dirPath) {
  const hash = crypto.createHash("sha256");
  if (!existsSync(dirPath)) return "missing";
  const walk = (dir) => {
    const entries = readdirSync(dir).sort();
    for (const entry of entries) {
      const full = path.join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) {
        hash.update(`dir:${path.relative(dirPath, full)}\n`);
        walk(full);
      } else if (st.isFile()) {
        hash.update(`file:${path.relative(dirPath, full)}\n`);
        hash.update(readFileSync(full));
      }
    }
  };
  walk(dirPath);
  return hash.digest("hex");
}

function readPrevHashes() {
  if (!existsSync(stateFile)) return {};
  try {
    return JSON.parse(readFileSync(stateFile, "utf8"));
  } catch {
    return {};
  }
}

function writeHashes(hashes) {
  writeFileSync(stateFile, `${JSON.stringify(hashes, null, 2)}\n`, "utf8");
}

async function fetchHealth() {
  try {
    const res = await fetch(`${hubUrl}/health`, { headers: { Accept: "application/json" } });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function waitForHubReady(timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const health = await fetchHealth();
    if (health?.ok) return health;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for vaeld health at ${hubUrl}/health`);
}

function systemctl(action, unit) {
  execFileSync("systemctl", ["--user", action, unit], { stdio: "inherit" });
}

function isUnitEnabledOrActive(unit) {
  try {
    const out = execFileSync("systemctl", ["--user", "is-active", unit], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out === "active" || out === "activating";
  } catch {
    return false;
  }
}

async function main() {
  if (!skipBuild) {
    console.log("[vael-upgrade] Building workspace...");
    execFileSync("pnpm", ["build"], { cwd: repoRoot, stdio: "inherit" });
  }

  const prev = readPrevHashes();
  const next = {
    shared: hashDir(path.join(repoRoot, "packages/shared/dist")),
    daemon: hashDir(path.join(repoRoot, "packages/daemon/dist")),
    node: hashDir(path.join(repoRoot, "packages/node/dist")),
    mcp: hashDir(path.join(repoRoot, "packages/mcp/dist")),
    web: hashDir(path.join(repoRoot, "packages/web/dist")),
  };

  const changed = {
    shared: restartAll || prev.shared !== next.shared,
    daemon: restartAll || prev.daemon !== next.daemon,
    node: restartAll || prev.node !== next.node,
    mcp: restartAll || prev.mcp !== next.mcp,
    web: restartAll || prev.web !== next.web,
  };

  const needDaemonRestart = changed.shared || changed.daemon;
  const needNodeRestart = changed.shared || changed.node;

  if (!needDaemonRestart && !needNodeRestart) {
    if (changed.web || changed.mcp) {
      console.log(
        "[vael-upgrade] Only Web UI / MCP changed — served dynamically on disk. Zero daemon restarts needed.",
      );
    } else {
      console.log("[vael-upgrade] Already up to date. Nothing to restart.");
    }
    writeHashes(next);
    return;
  }

  const hasSeparateNodeService = isUnitEnabledOrActive("vael-node.service");

  if (needDaemonRestart) {
    if (!hasSeparateNodeService) {
      const health = await fetchHealth();
      if (health && health.activeRuns > 0 && !forceNodeRestart) {
        console.error(
          `[vael-upgrade] Refusing to restart embedded vaeld while ${health.activeRuns} run(s) are active. ` +
            "Switch to decoupled vaeld + vael-node services or pass --force.",
        );
        process.exit(2);
      }
    }
    console.log("[vael-upgrade] Restarting vaeld.service (active node runs remain alive)...");
    systemctl("restart", "vaeld.service");
    const health = await waitForHubReady();
    console.log(
      `[vael-upgrade] vaeld is healthy (mode=${health.mode}, onlineNodes=${health.onlineNodes}, activeRuns=${health.activeRuns}).`,
    );
  }

  if (needNodeRestart && hasSeparateNodeService) {
    const health = await fetchHealth();
    const activeRuns = health?.activeRuns ?? 0;
    if (activeRuns === 0 || forceNodeRestart) {
      console.log(
        `[vael-upgrade] Restarting vael-node.service (activeRuns=${activeRuns}${forceNodeRestart ? ", forced" : ""})...`,
      );
      systemctl("restart", "vael-node.service");
    } else {
      console.log(
        `[vael-upgrade] ${activeRuns} active run(s) in flight on node_local — initiating graceful drain (exitWhenIdle=true).`,
      );
      const res = await fetch(`${hubUrl}/api/nodes/node_local/drain`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ exitWhenIdle: true }),
      });
      if (!res.ok) {
        throw new Error(`Failed to drain node_local: HTTP ${res.status}`);
      }
      const payload = await res.json();
      console.log(
        `[vael-upgrade] node_local is draining (activeRuns=${payload.result?.activeRuns ?? activeRuns}). ` +
          "systemd will automatically start the updated vael-node as soon as active runs complete.",
      );
      if (waitForDrain) {
        console.log("[vael-upgrade] Waiting for node_local to drain and reconnect...");
        const deadline = Date.now() + 10 * 60 * 1000;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 1_500));
          const h = await fetchHealth();
          if (h && h.activeRuns === 0 && h.onlineNodes > 0) {
            console.log("[vael-upgrade] Updated vael-node is online and ready.");
            break;
          }
        }
      }
    }
  }

  writeHashes(next);
}

main().catch((err) => {
  console.error("[vael-upgrade] Error:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
