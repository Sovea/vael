import path from "node:path";
import { exportHubBundle, importHubBundle } from "@vael/daemon";
import type { HubHandoffPushResult, HubHandoffReceiveCodeResponse } from "@vael/shared";
import { BRAND, buildNodeReattachCommand } from "@vael/shared";
import type { Command } from "commander";
import { getManagedStatus } from "../runtime-manager.js";
import { renderTerminalQr } from "../terminal-qr.js";
import { type CliCommandContext, DEFAULT_DAEMON_DATA_DIR } from "./context.js";

export function registerHubCommands(program: Command, ctx: CliCommandContext): void {
  const { getClient, printOutput, buildDaemonServiceSpec } = ctx;

  // --- hub (migration / handoff) ---
  const hubCmd = program
    .command("hub")
    .description("Export or import Hub state bundles for machine-to-machine migration");

  hubCmd
    .command("export [outputPath]")
    .description("Export Hub ledger & attachments into a portable .vael-hub bundle")
    .option("--data-dir <dir>", "Hub data directory", DEFAULT_DAEMON_DATA_DIR)
    .option("--allow-active-runs", "Allow export even while runs are active", false)
    .action(
      async (
        outputPath: string | undefined,
        opts: { dataDir: string; allowActiveRuns: boolean },
      ) => {
        const defaultName = `${BRAND.cli}-hub-${new Date().toISOString().slice(0, 10)}.vael-hub`;
        const targetOut = path.resolve(outputPath ?? defaultName);
        const exported = exportHubBundle({
          dataDir: opts.dataDir,
          outputPath: targetOut,
          allowActiveRuns: opts.allowActiveRuns,
        });
        printOutput(
          {
            ok: true,
            outputPath: exported.outputPath,
            bundleBytes: exported.bundleBytes,
            bundleSha256: exported.bundleSha256,
            manifest: exported.manifest,
          },
          () => {
            console.log(`Exported Hub bundle to ${exported.outputPath}`);
            console.log(
              `  Size: ${(exported.bundleBytes / 1024).toFixed(1)} KB · Attachments: ${exported.manifest.attachmentCount}`,
            );
            if (exported.manifest.sourceNodeId) {
              console.log(
                `  Preserved source machine nodeId: ${exported.manifest.sourceNodeId}${exported.manifest.remappedFromLegacy ? " (remapped from legacy node_local)" : ""}`,
              );
            }
            console.log("");
            console.log("Next steps:");
            console.log(
              `  1. Copy ${path.basename(targetOut)} to the new Hub machine (e.g. Mac mini) and run:`,
            );
            console.log(`     ${BRAND.cli} hub import ${path.basename(targetOut)}`);
            console.log(
              `  2. Keep this machine's ${opts.dataDir}/tasks/ intact, then re-attach it as a worker node using the printed '${BRAND.cli} node join' command.`,
            );
          },
        );
      },
    );

  hubCmd
    .command("import <bundlePath>")
    .description("Import a .vael-hub migration bundle onto this Hub machine")
    .option("--data-dir <dir>", "Target Hub data directory", DEFAULT_DAEMON_DATA_DIR)
    .option("--force", "Back up and replace an existing Hub database in --data-dir", false)
    .action(async (bundlePath: string, opts: { dataDir: string; force: boolean }) => {
      const spec = buildDaemonServiceSpec(opts.dataDir);
      const status = await getManagedStatus(spec);
      if (status.running) {
        throw new Error(
          `Stop the running local ${BRAND.daemonBin} first ('${BRAND.cli} down') before importing a Hub bundle.`,
        );
      }

      const imported = importHubBundle({
        targetDataDir: opts.dataDir,
        bundlePath,
        force: opts.force,
      });

      printOutput({ ok: true, ...imported }, () => {
        console.log(`Imported Hub bundle into ${imported.targetDataDir}`);
        console.log(
          `  Tasks: ${imported.tasksImported} · Repos: ${imported.reposImported} · Nodes: ${imported.nodesImported} · Attachments: ${imported.attachmentsRestored}`,
        );
        console.log(
          `  New Hub machine nodeId: ${imported.newMachineNodeId}${imported.promotedExistingNode ? " (promoted existing paired node)" : ""}`,
        );
        if (imported.backupDbPath) {
          console.log(`  Previous DB backed up to: ${imported.backupDbPath}`);
        }
        console.log("");
        console.log("Next steps:");
        console.log(`  1. Start this new Hub:  ${BRAND.cli} up`);
        if (imported.importedSourceNodeId) {
          console.log(
            "  2. On the old machine, stop its local Hub and attach it as a worker node:",
          );
          console.log(
            `     ${buildNodeReattachCommand({
              hubUrl: "<NEW_HUB_URL>",
              pairingCode: imported.reattachPairingCode,
              nodeId: imported.importedSourceNodeId,
              dataDir: DEFAULT_DAEMON_DATA_DIR,
            })}`,
          );
        }
      });
    });

  hubCmd
    .command("receive")
    .description(
      "Generate a one-time handoff receive link on this target Hub to accept a live migration push",
    )
    .option("--ttl <seconds>", "Receive code lifetime in seconds (default 600)")
    .option("--no-qr", "Suppress terminal QR output")
    .action(async (opts: { ttl?: string; qr?: boolean }) => {
      const ttlSeconds = opts.ttl ? Number(opts.ttl) : undefined;
      const issued = await getClient().request<HubHandoffReceiveCodeResponse>(
        "POST",
        "/api/system/hub-handoff/receive-code",
        ttlSeconds && Number.isFinite(ttlSeconds) ? { ttlSeconds } : {},
      );
      printOutput({ ok: true, ...issued }, () => {
        console.log("Hub handoff receive link ready (single-use):");
        console.log(`  ${issued.handoffUri}`);
        console.log(`  Code: ${issued.code}`);
        console.log(`  Expires: ${new Date(issued.expiresAt).toLocaleTimeString()}`);
        if (opts.qr !== false && process.stdout.isTTY) {
          console.log("");
          console.log(renderTerminalQr(issued.handoffUri));
        }
        console.log("");
        console.log(
          "Paste this link into the old Hub's Settings → General → Hub Migration, or run:",
        );
        console.log(`  ${BRAND.cli} hub push "${issued.handoffUri}"`);
      });
    });

  hubCmd
    .command("push <target>")
    .description(
      "Push this running Hub directly to a target Hub (accepts vael-handoff://...#CODE or a Hub URL)",
    )
    .option("--code <code>", "One-time handoff receive code issued by the target Hub")
    .option("--target-token <token>", "Bearer auth token for the target Hub (if not using --code)")
    .option("--no-force", "Fail instead of backing up and replacing an existing target DB")
    .option("--allow-active-runs", "Allow export even while runs are active", false)
    .option("--keep-active", "Do not mark this Hub as migrated after push", false)
    .action(
      async (
        target: string,
        opts: {
          code?: string;
          targetToken?: string;
          force: boolean;
          allowActiveRuns: boolean;
          keepActive: boolean;
        },
      ) => {
        const res = await getClient().request<HubHandoffPushResult>(
          "POST",
          "/api/system/hub-handoff/push",
          {
            targetUrl: target,
            handoffCode: opts.code,
            targetAuthToken: opts.targetToken,
            force: opts.force,
            allowActiveRuns: opts.allowActiveRuns,
            markMigrated: !opts.keepActive,
          },
        );
        printOutput(res, () => {
          console.log(`Hub migrated to ${res.targetUrl}`);
          console.log(
            `  Tasks: ${res.tasksImported} · Repos: ${res.reposImported} · Nodes: ${res.nodesImported} · Attachments: ${res.attachmentsRestored}`,
          );
          if (res.promotedExistingNode) {
            console.log(
              "  Target machine's existing paired node was promoted to the local Hub node.",
            );
          }
          console.log(
            res.reloaded
              ? "  Target Hub hot-reloaded in place — ready immediately."
              : "  Restart the target Hub to activate the imported database.",
          );
          console.log("");
          console.log("Re-attach this old machine as a worker node:");
          console.log(`  ${res.reattachCommand}`);
        });
      },
    );

  hubCmd
    .command("unlock")
    .description("Clear the retired/migrated lock on this Hub and resume local writes")
    .action(async () => {
      const res = await getClient().request<{ ok: true; cleared: boolean }>(
        "POST",
        "/api/system/hub-handoff/clear",
      );
      printOutput(res, () => {
        console.log(
          res.cleared
            ? "Cleared Hub migration lock — this Hub can now accept new tasks and runs again."
            : "This Hub is not locked.",
        );
      });
    });
}
