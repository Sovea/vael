import { readDaemonConfig } from "@vael/daemon";
import {
  installGlobalPackageVersion,
  queryLatestPackageVersion,
  readRuntimePackageMetadata,
} from "@vael/node";
import type { NodeSelfUpdateResult } from "@vael/shared";
import {
  BRAND,
  isNewerVersion,
  isValidUpdateVersionTarget,
  readBrandEnv,
  resolveEffectiveRegistry,
} from "@vael/shared";
import type { Command } from "commander";
import { resolveUpdateTargetVersion } from "../argv.js";
import { fetchDaemonHealth, getManagedStatus, runPostUpgradeRestarts } from "../runtime-manager.js";
import {
  type CliCommandContext,
  DEFAULT_DAEMON_DATA_DIR,
  DEFAULT_NODE_DATA_DIR,
  daemonProbeUrl,
} from "./context.js";

export function registerUpdateCommands(program: Command, ctx: CliCommandContext): void {
  const { entryModuleUrl, getClient, printOutput, buildDaemonServiceSpec, buildNodeServiceSpec } =
    ctx;

  // --- update ---
  program
    .command("update")
    .description(
      `Check for or install ${BRAND.name} updates via npm/pnpm (respects publishConfig.registry)`,
    )
    .argument("[target]", "Target semver or dist-tag (default: latest)")
    .option("--check", "Only check for available updates without installing", false)
    .option("--target <target>", "Target semver or dist-tag (alias: --version, default: latest)")
    .option("--version <target>", "Alias for --target <target>")
    .option("--registry <url>", "Override npm registry URL (defaults to publishConfig.registry)")
    .option("--node <nodeId>", "Trigger self-update on a remote connected machine via the hub")
    .option("--force", "Restart embedded hub even if runs are currently active", false)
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
          force: boolean;
          dataDir: string;
          nodeDataDir: string;
        },
      ) => {
        const meta = readRuntimePackageMetadata({ fromModuleUrl: entryModuleUrl });
        const registryUrl = resolveEffectiveRegistry({
          envRegistry: opts.registry ?? readBrandEnv("UPDATE_REGISTRY"),
          publishConfigRegistry: meta.publishRegistry,
        });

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

        if (opts.check) {
          const latestVersion = await queryLatestPackageVersion({
            packageName: meta.packageName,
            registryUrl,
            updateStrategy: meta.updateStrategy,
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
              console.log(`Run '${BRAND.cli} update' to upgrade to v${latestVersion}.`);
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

        const daemonSpec = buildDaemonServiceSpec(opts.dataDir);
        const daemonStatus = await getManagedStatus(daemonSpec);
        const nodeSpec = buildNodeServiceSpec(opts.nodeDataDir);
        const nodeStatus = await getManagedStatus(nodeSpec);

        if (daemonStatus.running && !opts.force) {
          const cfg = await readDaemonConfig(opts.dataDir);
          const probe = daemonProbeUrl(
            cfg?.host ?? "127.0.0.1",
            cfg?.port ?? BRAND.defaultHubPort,
            Boolean(cfg?.tlsCertPath && cfg?.tlsKeyPath),
          );
          const health = await fetchDaemonHealth(probe);
          if (health && (health.activeRuns ?? 0) > 0) {
            throw new Error(
              `Refusing to restart ${BRAND.daemonBin} while ${health.activeRuns} run(s) are active. Re-run with --force to override.`,
            );
          }
        }

        const jsonMode = Boolean(program.opts<{ json?: boolean }>().json);
        if (!jsonMode) {
          console.log(
            `Installing ${meta.packageName}@${targetVersion} via ${meta.updateStrategy} (${registryUrl})...`,
          );
        }
        await installGlobalPackageVersion({
          packageName: meta.packageName,
          targetVersion,
          registryUrl,
          updateStrategy: meta.updateStrategy,
        });

        const daemonCfg = daemonStatus.running ? await readDaemonConfig(opts.dataDir) : null;
        const daemonProbe = daemonProbeUrl(
          daemonCfg?.host ?? "127.0.0.1",
          daemonCfg?.port ?? BRAND.defaultHubPort,
          Boolean(daemonCfg?.tlsCertPath && daemonCfg?.tlsKeyPath),
        );
        const restarted = await runPostUpgradeRestarts({
          cliBinName: BRAND.cli,
          daemonLabel: BRAND.daemonBin,
          nodeLabel: BRAND.nodeBin,
          daemonRunning: daemonStatus.running,
          daemonDataDir: opts.dataDir,
          nodeRunning: nodeStatus.running,
          nodeDataDir: opts.nodeDataDir,
          waitDaemonReady: daemonStatus.running
            ? async () => Boolean((await fetchDaemonHealth(daemonProbe))?.ok)
            : undefined,
        });

        printOutput(
          {
            ok: true,
            packageName: meta.packageName,
            targetVersion,
            registryUrl,
            restarted,
          },
          () => {
            console.log(`Updated ${meta.packageName} to ${targetVersion}.`);
            if (restarted.length > 0) {
              console.log(`Restarted services: ${restarted.join(", ")}`);
            }
          },
        );
      },
    );
}
