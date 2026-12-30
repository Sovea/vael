import { existsSync } from "node:fs";
import path from "node:path";
import { readDaemonConfig } from "@vael/daemon";
import {
  installGlobalPackageVersion,
  queryLatestPackageVersion,
  readNodeConfig,
  readRuntimePackageMetadata,
} from "@vael/node";
import type { NodeRecord, NodeSelfUpdateResult } from "@vael/shared";
import {
  BRAND,
  DEFAULT_NODE_LISTEN_PORT,
  isNewerVersion,
  isPrereleaseVersion,
  isValidUpdateVersionTarget,
  readBrandEnv,
  resolveEffectiveRegistry,
} from "@vael/shared";
import type { Command } from "commander";
import { resolveUpdateTargetVersion } from "../argv.js";
import {
  discoverInstalledServiceDataDir,
  drainLocalServiceUntilIdle,
  fetchDaemonHealth,
  fetchNodeServerHealth,
  type LocalServiceSnapshot,
  probeLocalService,
  runPostUpgradeRestarts,
  startManagedProcess,
  stopManagedProcess,
} from "../runtime-manager.js";
import {
  type CliCommandContext,
  DEFAULT_DAEMON_DATA_DIR,
  DEFAULT_NODE_DATA_DIR,
  daemonProbeUrl,
  fetchNodeServerControlStatus,
} from "./context.js";

export interface LocalUpdateDrainPlan {
  daemonNeedsDrain: boolean;
  nodeNeedsDrain: boolean;
  blockingDescriptions: string[];
}

/**
 * Evaluates which running local services require active-run protection before restarting:
 * - Decoupled `daemon (hub-only)` can restart immediately without interrupting runs on `node`.
 * - `daemon (embedded)` and `node` with `activeRuns > 0` must either drain (`--wait`) or be forced (`--force`).
 */
export function evaluateLocalUpdateDrainPlan(
  daemonSnap: Pick<LocalServiceSnapshot, "running" | "mode" | "activeRuns">,
  nodeSnap: Pick<LocalServiceSnapshot, "running" | "activeRuns">,
  labels: { daemonLabel: string; nodeLabel: string } = {
    daemonLabel: BRAND.daemonBin,
    nodeLabel: BRAND.nodeBin,
  },
): LocalUpdateDrainPlan {
  const daemonNeedsDrain =
    daemonSnap.running && daemonSnap.mode !== "hub-only" && daemonSnap.activeRuns > 0;
  const nodeNeedsDrain = nodeSnap.running && nodeSnap.activeRuns > 0;
  const blockingDescriptions: string[] = [];
  if (daemonNeedsDrain) {
    blockingDescriptions.push(`${labels.daemonLabel} (${daemonSnap.activeRuns} active run(s))`);
  }
  if (nodeNeedsDrain) {
    blockingDescriptions.push(`${labels.nodeLabel} (${nodeSnap.activeRuns} active run(s))`);
  }
  return { daemonNeedsDrain, nodeNeedsDrain, blockingDescriptions };
}

export function evaluateOrphanedDaemonRestartGuard(options: {
  daemonSnap: Pick<LocalServiceSnapshot, "running" | "orphanedListener" | "pid">;
  daemonDataDir: string;
  hasDaemonConfig: boolean;
  hasDaemonDb: boolean;
  cliBin?: string;
  daemonBin?: string;
}): { blocked: boolean; reason: string | null } {
  if (!options.daemonSnap.running || !options.daemonSnap.orphanedListener) {
    return { blocked: false, reason: null };
  }
  if (options.hasDaemonConfig || options.hasDaemonDb) {
    return { blocked: false, reason: null };
  }
  const cliBin = options.cliBin ?? BRAND.cli;
  const daemonBin = options.daemonBin ?? BRAND.daemonBin;
  const pidPart = options.daemonSnap.pid ? ` (pid=${options.daemonSnap.pid})` : "";
  return {
    blocked: true,
    reason:
      `Detected a running ${daemonBin} listener${pidPart}, but '${path.resolve(options.daemonDataDir)}' has no existing daemon.json or database and does not own its control socket. ` +
      `Refusing to restart into an uninitialized data directory (which would lose settings). ` +
      `Re-run with '${cliBin} update --data-dir <actual-data-dir>' or '${cliBin} update --no-restart'.`,
  };
}

export interface FleetNodeUpdateOutcome {
  nodeId: string;
  name: string;
  ok: boolean;
  status: NodeSelfUpdateResult["status"] | "error";
  currentVersion: string | null;
  targetVersion: string;
  message: string;
}

async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const runWorker = async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      const item = items[idx];
      if (item !== undefined) {
        results[idx] = await worker(item);
      }
    }
  };
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, () =>
    runWorker(),
  );
  await Promise.all(workers);
  return results;
}

export function registerUpdateCommands(program: Command, ctx: CliCommandContext): void {
  const {
    entryModuleUrl,
    getClient,
    printOutput,
    buildDaemonServiceSpec,
    buildNodeServiceSpec,
    i18n,
  } = ctx;
  const { t } = i18n;

  // --- update ---
  program
    .command("update")
    .description(t("cli.cmd.update.description"))
    .argument("[target]", "Target semver or dist-tag (default: latest)")
    .option("--check", "Only check for available updates without installing", false)
    .option("--target <target>", "Target semver or dist-tag (alias: --version, default: latest)")
    .option("--version <target>", "Alias for --target <target>")
    .option("--registry <url>", "Override npm registry URL (defaults to publishConfig.registry)")
    .option("--node <nodeId>", "Trigger self-update on a remote connected machine via the hub")
    .option(
      "--all-nodes",
      "Trigger graceful rolling self-update on all online remote machines via the hub",
      false,
    )
    .option(
      "--wait",
      "Wait for active runs on local services to finish draining before restarting",
      false,
    )
    .option("--timeout <seconds>", "Maximum seconds to wait for idle when --wait is set", "1800")
    .option("--no-restart", "Install the package without restarting local daemon or node services")
    .option("--force", "Restart services immediately even if runs are currently active", false)
    .option(
      "--data-dir <dir>",
      "Local daemon data directory",
      readBrandEnv("DATA_DIR") ?? DEFAULT_DAEMON_DATA_DIR,
    )
    .option(
      "--node-data-dir <dir>",
      "Local node data directory",
      readBrandEnv("NODE_DATA_DIR") ?? DEFAULT_NODE_DATA_DIR,
    )
    .action(
      async (
        targetArg: string | undefined,
        opts: {
          check: boolean;
          target?: string;
          version?: string;
          registry?: string;
          node?: string;
          allNodes: boolean;
          wait: boolean;
          timeout: string;
          restart: boolean;
          force: boolean;
          dataDir: string;
          nodeDataDir: string;
        },
        cmd: Command,
      ) => {
        const meta = readRuntimePackageMetadata({ fromModuleUrl: entryModuleUrl });
        const registryUrl = resolveEffectiveRegistry({
          envRegistry: opts.registry ?? readBrandEnv("UPDATE_REGISTRY"),
          publishConfigRegistry: meta.publishRegistry,
        });

        if (opts.node && opts.allNodes) {
          throw new Error("Cannot combine --node <nodeId> with --all-nodes.");
        }

        if (opts.node) {
          const targetVersion = resolveUpdateTargetVersion(targetArg, opts.target, opts.version);
          if (!isValidUpdateVersionTarget(targetVersion)) {
            throw new Error(`Invalid target version '${targetVersion}'`);
          }
          const res = await getClient().request<{ result: NodeSelfUpdateResult }>(
            "POST",
            `/api/nodes/${encodeURIComponent(opts.node)}/update`,
            {
              targetVersion,
              registryUrl,
              waitForIdle: !opts.force,
            },
          );
          printOutput(res, () => {
            console.log(res.result.message);
          });
          return;
        }

        if (opts.allNodes) {
          const targetVersion = resolveUpdateTargetVersion(targetArg, opts.target, opts.version);
          if (!isValidUpdateVersionTarget(targetVersion)) {
            throw new Error(`Invalid target version '${targetVersion}'`);
          }
          const { nodes } = await getClient().request<{ nodes: NodeRecord[] }>("GET", "/api/nodes");
          const remoteOnline = nodes.filter(
            (n) =>
              n.status === "online" &&
              n.transport !== "in_process" &&
              n.connectionMode !== "in_process",
          );
          if (remoteOnline.length === 0) {
            printOutput({ ok: true, targetVersion, results: [] }, () => {
              console.log("No online remote nodes found on the hub.");
            });
            return;
          }

          const results = await runWithConcurrency<NodeRecord, FleetNodeUpdateOutcome>(
            remoteOnline,
            4,
            async (node) => {
              try {
                const res = await getClient().request<{ result: NodeSelfUpdateResult }>(
                  "POST",
                  `/api/nodes/${encodeURIComponent(node.id)}/update`,
                  {
                    targetVersion,
                    registryUrl,
                    waitForIdle: !opts.force,
                  },
                );
                return {
                  nodeId: node.id,
                  name: node.name,
                  ok: res.result.ok,
                  status: res.result.status,
                  currentVersion: res.result.currentVersion,
                  targetVersion: res.result.targetVersion,
                  message: res.result.message,
                };
              } catch (err) {
                return {
                  nodeId: node.id,
                  name: node.name,
                  ok: false,
                  status: "error",
                  currentVersion: node.appVersion ?? null,
                  targetVersion,
                  message: err instanceof Error ? err.message : String(err),
                };
              }
            },
          );

          const allOk = results.every((r) => r.ok);
          printOutput({ ok: allOk, targetVersion, registryUrl, results }, () => {
            for (const item of results) {
              console.log(`${item.nodeId} (${item.name})  [${item.status}]  ${item.message}`);
            }
          });
          if (!allOk) {
            process.exitCode = 1;
          }
          return;
        }

        if (opts.check) {
          const latestVersion = await queryLatestPackageVersion({
            packageName: meta.packageName,
            registryUrl,
            updateStrategy: meta.updateStrategy,
            currentVersion: meta.currentVersion,
          }).catch(() => null);
          const updateAvailable = isNewerVersion(latestVersion, meta.currentVersion);
          const payload = {
            packageName: meta.packageName,
            currentVersion: meta.currentVersion,
            latestVersion,
            updateAvailable,
            registryUrl,
            updateStrategy: meta.updateStrategy,
          };
          printOutput(payload, () => {
            console.log(`Package:  ${meta.packageName}`);
            console.log(`Current:  v${meta.currentVersion}`);
            console.log(`Latest:   ${latestVersion ? `v${latestVersion}` : "unknown"}`);
            console.log(`Registry: ${registryUrl}`);
            console.log(`Strategy: ${meta.updateStrategy}`);
            if (updateAvailable && latestVersion) {
              const upgradeCmd = isPrereleaseVersion(latestVersion)
                ? `${BRAND.cli} update next`
                : `${BRAND.cli} update`;
              console.log(`Run '${upgradeCmd}' to upgrade to v${latestVersion}.`);
            } else if (latestVersion) {
              console.log("Already up to date.");
            }
          });
          return;
        }

        const targetVersion = resolveUpdateTargetVersion(targetArg, opts.target, opts.version);
        if (!isValidUpdateVersionTarget(targetVersion)) {
          throw new Error(`Invalid target version '${targetVersion}'`);
        }

        if (meta.updateStrategy === "manual") {
          throw new Error(
            `This ${BRAND.name} installation (${meta.packageName}@${meta.currentVersion}) is running from a local source checkout rather than a global npm/pnpm package.\n` +
              "Update from source with 'pnpm upgrade:local', or install globally with:\n" +
              `  npm install -g ${meta.packageName}@${targetVersion} --registry ${registryUrl}`,
          );
        }

        const explicitDaemonDir =
          cmd.getOptionValueSource("dataDir") === "cli" || Boolean(readBrandEnv("DATA_DIR"));
        const explicitNodeDir =
          cmd.getOptionValueSource("nodeDataDir") === "cli" ||
          Boolean(readBrandEnv("NODE_DATA_DIR"));

        const discoveredDaemonDir = explicitDaemonDir
          ? null
          : discoverInstalledServiceDataDir(buildDaemonServiceSpec(opts.dataDir));
        const discoveredNodeDir = explicitNodeDir
          ? null
          : discoverInstalledServiceDataDir(buildNodeServiceSpec(opts.nodeDataDir));

        const effectiveDaemonDataDir = discoveredDaemonDir ?? opts.dataDir;
        const effectiveNodeDataDir = discoveredNodeDir ?? opts.nodeDataDir;

        const daemonSpec = buildDaemonServiceSpec(effectiveDaemonDataDir);
        const nodeSpec = buildNodeServiceSpec(effectiveNodeDataDir);
        const [daemonCfg, nodeCfg] = await Promise.all([
          readDaemonConfig(effectiveDaemonDataDir),
          readNodeConfig(effectiveNodeDataDir),
        ]);
        const daemonProbe = daemonProbeUrl(
          daemonCfg?.host ?? "127.0.0.1",
          daemonCfg?.port ?? BRAND.defaultHubPort,
          Boolean(daemonCfg?.tlsCertPath && daemonCfg?.tlsKeyPath),
        );
        const nodeServePort = nodeCfg?.listenPort ?? DEFAULT_NODE_LISTEN_PORT;

        const [daemonSnap, nodeSnap] = await Promise.all([
          probeLocalService(daemonSpec, {
            fetchDaemonHealthFn: () => fetchDaemonHealth(daemonProbe),
          }),
          probeLocalService(nodeSpec, {
            expectedNodeId: nodeCfg?.nodeId ?? null,
            fetchNodeHealthFn:
              nodeCfg?.mode === "serve" ? () => fetchNodeServerHealth(nodeServePort) : undefined,
            fetchNodeActiveRunsFn:
              nodeCfg?.mode === "serve" && nodeCfg.controlToken
                ? async () => {
                    const st = await fetchNodeServerControlStatus(
                      nodeServePort,
                      nodeCfg.controlToken ?? "",
                    );
                    return st ? st.activeRuns : null;
                  }
                : undefined,
          }),
        ]);

        const orphanGuard = evaluateOrphanedDaemonRestartGuard({
          daemonSnap,
          daemonDataDir: effectiveDaemonDataDir,
          hasDaemonConfig: Boolean(daemonCfg),
          hasDaemonDb: existsSync(
            path.join(path.resolve(effectiveDaemonDataDir), `${BRAND.cli}.db`),
          ),
        });
        if (opts.restart && orphanGuard.blocked && orphanGuard.reason) {
          throw new Error(orphanGuard.reason);
        }

        const drainPlan = evaluateLocalUpdateDrainPlan(daemonSnap, nodeSnap, {
          daemonLabel: BRAND.daemonBin,
          nodeLabel: BRAND.nodeBin,
        });

        if (
          opts.restart &&
          !opts.force &&
          !opts.wait &&
          drainPlan.blockingDescriptions.length > 0
        ) {
          throw new Error(
            `Refusing to restart while runs are active on ${drainPlan.blockingDescriptions.join(" and ")}. Re-run with --wait to drain gracefully or --force to interrupt immediately.`,
          );
        }

        const jsonMode = Boolean(program.opts<{ json?: boolean }>().json);
        const waitTimeoutSec = Math.max(5, Number(opts.timeout) || 1800);
        const stopBeforeInstall =
          opts.restart &&
          process.platform === "win32" &&
          meta.updateStrategy === "npm" &&
          (daemonSnap.running || nodeSnap.running);

        let stoppedDaemonBeforeInstall = false;
        let stoppedNodeBeforeInstall = false;

        if (stopBeforeInstall) {
          if (opts.wait && drainPlan.daemonNeedsDrain) {
            await drainLocalServiceUntilIdle({
              kind: "daemon",
              label: BRAND.daemonBin,
              dataDir: effectiveDaemonDataDir,
              timeoutSec: waitTimeoutSec,
              onProgress: (runs) => {
                if (!jsonMode) {
                  console.log(
                    `Draining ${BRAND.daemonBin}: waiting for ${runs} active run(s) to finish before installing...`,
                  );
                }
              },
              fallbackActiveRuns: async () =>
                (await fetchDaemonHealth(daemonProbe))?.activeRuns ?? null,
            });
          }
          if (opts.wait && drainPlan.nodeNeedsDrain) {
            await drainLocalServiceUntilIdle({
              kind: "node",
              label: BRAND.nodeBin,
              dataDir: effectiveNodeDataDir,
              timeoutSec: waitTimeoutSec,
              onProgress: (runs) => {
                if (!jsonMode) {
                  console.log(
                    `Draining ${BRAND.nodeBin}: waiting for ${runs} active run(s) to finish before installing...`,
                  );
                }
              },
              fallbackActiveRuns:
                nodeCfg?.mode === "serve" && nodeCfg.controlToken
                  ? async () => {
                      const st = await fetchNodeServerControlStatus(
                        nodeServePort,
                        nodeCfg.controlToken ?? "",
                      );
                      return st ? st.activeRuns : null;
                    }
                  : undefined,
            });
          }
          if (daemonSnap.running) {
            try {
              const res = await stopManagedProcess(daemonSpec);
              stoppedDaemonBeforeInstall = res.stopped;
            } catch {
              // Best-effort pre-install stop; post-upgrade restart via newly installed CLI will retry
            }
          }
          if (nodeSnap.running) {
            try {
              const res = await stopManagedProcess(nodeSpec);
              stoppedNodeBeforeInstall = res.stopped;
            } catch {
              // Best-effort pre-install stop; post-upgrade restart via newly installed CLI will retry
            }
          }
        }

        if (!jsonMode) {
          console.log(
            `Installing ${meta.packageName}@${targetVersion} via ${meta.updateStrategy} (${registryUrl})...`,
          );
        }

        try {
          await installGlobalPackageVersion({
            packageName: meta.packageName,
            targetVersion,
            registryUrl,
            updateStrategy: meta.updateStrategy,
          });
        } catch (err) {
          if (stoppedDaemonBeforeInstall) {
            await startManagedProcess(daemonSpec, {
              autostart: daemonSnap.managedStatus.autostart,
            }).catch(() => {});
          }
          if (stoppedNodeBeforeInstall) {
            await startManagedProcess(nodeSpec, {
              autostart: nodeSnap.managedStatus.autostart,
            }).catch(() => {});
          }
          throw err;
        }

        const restartOutcome = opts.restart
          ? await runPostUpgradeRestarts({
              cliBinName: BRAND.cli,
              daemonLabel: BRAND.daemonBin,
              nodeLabel: BRAND.nodeBin,
              daemonRunning: daemonSnap.running,
              daemonDataDir: effectiveDaemonDataDir,
              daemonWaitIdle: opts.wait && drainPlan.daemonNeedsDrain && !stopBeforeInstall,
              nodeRunning: nodeSnap.running,
              nodeDataDir: effectiveNodeDataDir,
              nodeWaitIdle: opts.wait && drainPlan.nodeNeedsDrain && !stopBeforeInstall,
              waitTimeoutSec,
              waitDaemonReady: daemonSnap.running
                ? async () => Boolean((await fetchDaemonHealth(daemonProbe))?.ok)
                : undefined,
            })
          : { restarted: [], details: [] };

        let outdatedRemoteCount = 0;
        if (!jsonMode && daemonSnap.running) {
          try {
            const newDaemonVersion =
              restartOutcome.details.find((d) => d.kind === "daemon")?.appVersion ?? null;
            const { nodes } = await getClient().request<{ nodes: NodeRecord[] }>(
              "GET",
              "/api/nodes",
            );
            outdatedRemoteCount = nodes.filter(
              (n) =>
                n.status === "online" &&
                n.transport !== "in_process" &&
                n.connectionMode !== "in_process" &&
                Boolean(
                  newDaemonVersion &&
                    n.appVersion &&
                    n.appVersion.replace(/^v/i, "") !== newDaemonVersion.replace(/^v/i, ""),
                ),
            ).length;
          } catch {
            // Best-effort hint only (hub may require auth token or still be starting)
          }
        }

        printOutput(
          {
            ok: true,
            packageName: meta.packageName,
            targetVersion,
            registryUrl,
            restarted: restartOutcome.restarted,
            services: restartOutcome.details,
          },
          () => {
            console.log(`Updated ${meta.packageName} to ${targetVersion}.`);
            if (restartOutcome.details.length > 0) {
              const summary = restartOutcome.details
                .map((d) =>
                  d.appVersion ? `${d.label} (v${d.appVersion}, pid=${d.pid ?? "?"})` : d.label,
                )
                .join(", ");
              console.log(`Restarted services: ${summary}`);
            } else if (!opts.restart) {
              console.log("Skipped service restarts (--no-restart).");
            }
            if (outdatedRemoteCount > 0) {
              console.log(
                `Hint: ${outdatedRemoteCount} connected remote node(s) are on an older version. Run '${BRAND.cli} update ${targetVersion} --all-nodes' to roll out.`,
              );
            }
          },
        );
      },
    );
}
