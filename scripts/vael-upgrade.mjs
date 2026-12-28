#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function loadBrand() {
  const sharedBrandEntry = path.join(repoRoot, "packages/shared/dist/brand.js");
  if (existsSync(sharedBrandEntry)) {
    const mod = await import(pathToFileURL(sharedBrandEntry).href);
    return {
      brand: mod.BRAND,
      readBrandEnv: mod.readBrandEnv,
      daemonService: mod.daemonServiceName(),
      nodeService: mod.nodeServiceName(),
      defaultHubUrl: mod.defaultHubUrl(),
    };
  }
  return {
    brand: {
      cli: "vael",
      daemonBin: "vaeld",
      nodeBin: "vael-node",
      dataDirName: ".vael",
      envPrefix: "VAEL_",
    },
    readBrandEnv: (suffix) => process.env[`VAEL_${suffix}`],
    daemonService: "vaeld.service",
    nodeService: "vael-node.service",
    defaultHubUrl: "http://127.0.0.1:7420",
  };
}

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

function readPrevHashes(stateFile) {
  if (!existsSync(stateFile)) return {};
  try {
    return JSON.parse(readFileSync(stateFile, "utf8"));
  } catch {
    return {};
  }
}

function writeHashes(stateFile, hashes) {
  writeFileSync(stateFile, `${JSON.stringify(hashes, null, 2)}\n`, "utf8");
}

async function fetchHealth(hubUrl) {
  try {
    const res = await fetch(`${hubUrl}/health`, { headers: { Accept: "application/json" } });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function waitForHubReady(hubUrl, daemonBin, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const health = await fetchHealth(hubUrl);
    if (health?.ok) return health;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for ${daemonBin} health at ${hubUrl}/health`);
}

function systemctl(action, unit) {
  execFileSync("systemctl", ["--user", action, unit], { stdio: "inherit" });
}

async function resolveLocalNodeId(hubUrl) {
  try {
    const res = await fetch(`${hubUrl}/api/nodes`, { headers: { Accept: "application/json" } });
    if (!res.ok) return "node_local";
    const data = await res.json();
    const nodes = Array.isArray(data?.nodes) ? data.nodes : [];
    const online = nodes.filter((n) => n && n.status === "online");
    const taggedLocal = online.find((n) => Array.isArray(n.tags) && n.tags.includes("local"));
    if (taggedLocal?.id) return taggedLocal.id;
    const legacyLocal = online.find((n) => n.id === "node_local");
    if (legacyLocal?.id) return legacyLocal.id;
    if (online.length === 1 && online[0]?.id) return online[0].id;
  } catch {
    // Fall back to legacy default when discovery fails.
  }
  return "node_local";
}

function getSystemdRestartPolicy(unit) {
  try {
    return execFileSync("systemctl", ["--user", "show", "-p", "Restart", "--value", unit], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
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
    console.log("[upgrade] Building workspace...");
    execFileSync("pnpm", ["build"], { cwd: repoRoot, stdio: "inherit" });
  }

  const { brand, readBrandEnv, daemonService, nodeService, defaultHubUrl } = await loadBrand();
  const tag = `[${brand.cli}-upgrade]`;
  const dataDir = readBrandEnv("DATA_DIR") ?? path.join(os.homedir(), brand.dataDirName);
  const hubUrl = (readBrandEnv("HUB_URL") ?? defaultHubUrl).replace(/\/+$/, "");
  const stateFile = path.join(dataDir, ".deployed-hashes.json");

  const prev = readPrevHashes(stateFile);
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
        `${tag} Only Web UI / MCP changed — served dynamically on disk. Zero daemon restarts needed.`,
      );
    } else {
      console.log(`${tag} Already up to date. Nothing to restart.`);
    }
    writeHashes(stateFile, next);
    return;
  }

  const hasSeparateNodeService = isUnitEnabledOrActive(nodeService);

  if (needDaemonRestart) {
    if (!hasSeparateNodeService) {
      const health = await fetchHealth(hubUrl);
      if (health && health.activeRuns > 0 && !forceNodeRestart) {
        console.error(
          `${tag} Refusing to restart embedded ${brand.daemonBin} while ${health.activeRuns} run(s) are active. ` +
            `Switch to decoupled ${brand.daemonBin} + ${brand.nodeBin} services or pass --force.`,
        );
        process.exit(2);
      }
    }
    console.log(`${tag} Restarting ${daemonService} (active node runs remain alive)...`);
    systemctl("restart", daemonService);
    const health = await waitForHubReady(hubUrl, brand.daemonBin);
    console.log(
      `${tag} ${brand.daemonBin} is healthy (mode=${health.mode}, onlineNodes=${health.onlineNodes}, activeRuns=${health.activeRuns}).`,
    );
  }

  if (needNodeRestart && hasSeparateNodeService) {
    const health = await fetchHealth(hubUrl);
    const activeRuns = health?.activeRuns ?? 0;
    if (activeRuns === 0 || forceNodeRestart) {
      console.log(
        `${tag} Restarting ${nodeService} (activeRuns=${activeRuns}${forceNodeRestart ? ", forced" : ""})...`,
      );
      systemctl("restart", nodeService);
    } else {
      const localNodeId = await resolveLocalNodeId(hubUrl);
      const restartPolicy = getSystemdRestartPolicy(nodeService);
      const needsExplicitStartAfterDrain =
        restartPolicy === "on-failure" || restartPolicy === "no" || restartPolicy === "";
      console.log(
        `${tag} ${activeRuns} active run(s) in flight on ${localNodeId} — initiating graceful drain (exitWhenIdle=true, restartOnExit=true).`,
      );
      const res = await fetch(`${hubUrl}/api/nodes/${encodeURIComponent(localNodeId)}/drain`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ exitWhenIdle: true, restartOnExit: true }),
      });
      if (!res.ok) {
        throw new Error(`Failed to drain ${localNodeId}: HTTP ${res.status}`);
      }
      const payload = await res.json();
      console.log(
        `${tag} ${localNodeId} is draining (activeRuns=${payload.result?.activeRuns ?? activeRuns}).`,
      );
      if (waitForDrain || needsExplicitStartAfterDrain) {
        if (needsExplicitStartAfterDrain && !waitForDrain) {
          console.log(
            `${tag} ${nodeService} uses Restart=${restartPolicy || "default"} — waiting for drain to complete so it can be restarted cleanly...`,
          );
        } else {
          console.log(`${tag} Waiting for ${localNodeId} to drain and reconnect...`);
        }
        const deadline = Date.now() + 10 * 60 * 1000;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 1_500));
          if (needsExplicitStartAfterDrain && !isUnitEnabledOrActive(nodeService)) {
            console.log(
              `${tag} ${localNodeId} drained and exited; starting updated ${nodeService}...`,
            );
            systemctl("start", nodeService);
          }
          const h = await fetchHealth(hubUrl);
          if (h && h.activeRuns === 0 && h.onlineNodes > 0 && isUnitEnabledOrActive(nodeService)) {
            console.log(`${tag} Updated ${brand.nodeBin} is online and ready.`);
            break;
          }
        }
      }
    }
  }

  writeHashes(stateFile, next);
}

main().catch((err) => {
  console.error("[upgrade] Error:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
