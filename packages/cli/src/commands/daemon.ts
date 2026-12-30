import path from "node:path";
import {
  compactVaelDatabase,
  daemonConfigFilePath,
  loadAndValidateTlsMaterial,
  openVaelDatabase,
  readDaemonConfig,
  readDaemonPidFile,
  readPersistedDaemonAuthToken,
  removeDaemonPidFile,
  resolveDaemonAuthToken,
  resolveDaemonTlsPaths,
  VaelControlPlane,
  VaelServer,
  writeDaemonConfig,
  writeDaemonPidFile,
  writePersistedDaemonAuthToken,
} from "@vael/daemon";
import { isProcessAlive } from "@vael/node";
import { BRAND, defaultHubUrl, readBrandEnv } from "@vael/shared";
import type { Command } from "commander";
import {
  assertPostRestartHealth,
  evaluateDaemonReadiness,
  fetchDaemonHealth,
  getManagedStatus,
  restartManagedProcess,
  startManagedProcess,
  stopManagedProcess,
  viewManagedLogs,
} from "../runtime-manager.js";
import {
  type CliCommandContext,
  DEFAULT_DAEMON_DATA_DIR,
  daemonProbeUrl,
  fetchDaemonAuthStatus,
  formatTlsSummary,
} from "./context.js";

export function registerDaemonCommands(program: Command, ctx: CliCommandContext): void {
  const { runtimeMeta, printOutput, buildDaemonServiceSpec, i18n } = ctx;
  const { t } = i18n;

  // --- daemon ---
  const daemonCmd = program.command("daemon").description(t("cli.cmd.daemon.description"));
  daemonCmd
    .command("start")
    .description(t("cli.cmd.daemon.start.description"))
    .option("--host <host>", "Bind host", readBrandEnv("HOST"))
    .option("--port <port>", "Bind port", readBrandEnv("PORT"))
    .option(
      "--data-dir <dir>",
      "Data directory",
      readBrandEnv("DATA_DIR") ?? DEFAULT_DAEMON_DATA_DIR,
    )
    .option("--token <token>", "Explicit bearer token (persisted to auth.token 0600)")
    .option("--no-local-node", "Run hub-only without an embedded local execution node")
    .option(
      "--reattach-grace-ms <ms>",
      "Grace window for remote node reattach after hub restart",
      readBrandEnv("REATTACH_GRACE_MS"),
    )
    .option(
      "--allow-insecure-no-auth",
      "Allow unauthenticated binding on non-loopback hosts",
      false,
    )
    .option(
      "--tls-cert <path>",
      "Path to TLS certificate or fullchain PEM file (enables native HTTPS/WSS)",
      readBrandEnv("TLS_CERT"),
    )
    .option("--tls-key <path>", "Path to TLS private key PEM file", readBrandEnv("TLS_KEY"))
    .option("--tls-ca <path>", "Optional CA chain PEM file", readBrandEnv("TLS_CA"))
    .option("--no-tls", "Disable persisted native TLS configuration and serve plain HTTP")
    .option(
      "--foreground",
      "Stay attached in the foreground instead of running in background",
      false,
    )
    .option("--no-autostart", "Do not enable auto-start on login/boot when managed by OS service")
    .action(
      async (
        opts: {
          host?: string;
          port?: string;
          dataDir: string;
          token?: string;
          localNode: boolean;
          reattachGraceMs?: string;
          allowInsecureNoAuth: boolean;
          tlsCert?: string;
          tlsKey?: string;
          tlsCa?: string;
          tls: boolean;
          foreground: boolean;
          autostart: boolean;
        },
        cmd: Command,
      ) => {
        const globalOpts = program.opts<{ token?: string }>();
        const prev = await readDaemonConfig(opts.dataDir);
        const host = opts.host ?? prev?.host ?? "127.0.0.1";
        const port = opts.port ? Number(opts.port) : (prev?.port ?? BRAND.defaultHubPort);
        const localNodeFromCli = cmd.getOptionValueSource("localNode") === "cli";
        const noLocalNode = localNodeFromCli
          ? !opts.localNode
          : (prev?.noLocalNode ?? readBrandEnv("NO_LOCAL_NODE") === "1");
        const allowInsecureFromCli = cmd.getOptionValueSource("allowInsecureNoAuth") === "cli";
        const allowInsecureNoAuth = allowInsecureFromCli
          ? opts.allowInsecureNoAuth
          : (prev?.allowInsecureNoAuth ?? false);
        const globalTokenFromCli = program.getOptionValueSource("token") === "cli";
        const explicitToken =
          opts.token?.trim() ||
          (globalTokenFromCli ? globalOpts.token?.trim() : undefined) ||
          undefined;
        const requireAuth =
          (Boolean(explicitToken) || Boolean(prev?.requireAuth)) && !allowInsecureNoAuth;
        const reattachGraceMs = opts.reattachGraceMs
          ? Number(opts.reattachGraceMs)
          : prev?.reattachGraceMs;

        const tlsDisabledByCli = cmd.getOptionValueSource("tls") === "cli" && opts.tls === false;
        const tlsCertFromInput = opts.tlsCert?.trim() || undefined;
        const tlsKeyFromInput = opts.tlsKey?.trim() || undefined;
        const tlsCaFromInput = opts.tlsCa?.trim() || undefined;
        const hasNewCertOrKey = Boolean(tlsCertFromInput || tlsKeyFromInput);
        const tlsPaths = tlsDisabledByCli
          ? undefined
          : resolveDaemonTlsPaths({
              certPath: tlsCertFromInput ?? prev?.tlsCertPath,
              keyPath: tlsKeyFromInput ?? prev?.tlsKeyPath,
              caPath: tlsCaFromInput ?? (hasNewCertOrKey ? undefined : prev?.tlsCaPath),
            });

        // Pre-flight validate certificate and key pair BEFORE modifying daemon.json or
        // stopping any currently running daemon process.
        const validatedTls = tlsPaths ? await loadAndValidateTlsMaterial(tlsPaths) : null;

        if (explicitToken && !allowInsecureNoAuth) {
          await writePersistedDaemonAuthToken(opts.dataDir, explicitToken);
        }

        const auth = await resolveDaemonAuthToken({
          host,
          dataDir: opts.dataDir,
          explicitToken,
          allowInsecureNoAuth,
          requireAuth,
        });

        const configPath = await writeDaemonConfig(opts.dataDir, {
          host,
          port,
          noLocalNode,
          allowInsecureNoAuth,
          requireAuth,
          reattachGraceMs:
            reattachGraceMs && Number.isFinite(reattachGraceMs) ? reattachGraceMs : undefined,
          tlsCertPath: tlsPaths?.certPath,
          tlsKeyPath: tlsPaths?.keyPath,
          tlsCaPath: tlsPaths?.caPath,
          updatedAt: Date.now(),
        });

        if (opts.foreground) {
          const spec = buildDaemonServiceSpec(opts.dataDir);
          await stopManagedProcess(spec);

          const cp = new VaelControlPlane({
            dataDir: opts.dataDir,
            disableLocalNode: noLocalNode,
            reattachGraceMs:
              reattachGraceMs && Number.isFinite(reattachGraceMs) ? reattachGraceMs : undefined,
          });
          const server = new VaelServer(cp, {
            host,
            port,
            authToken: auth.token,
            tls: tlsPaths,
          });
          const bound = await server.start();
          await writeDaemonPidFile(opts.dataDir, {
            pid: process.pid,
            host: bound.host,
            port: bound.port,
            url: bound.url,
            startedAt: Date.now(),
          });
          console.log(
            `${BRAND.daemonBin} listening on ${bound.url} (ws: ${bound.wsUrl}) [foreground]`,
          );
          if (validatedTls) {
            console.log(`TLS: active — ${formatTlsSummary(validatedTls.metadata)}`);
          }
          console.log(`dataDir: ${opts.dataDir}`);
          if (auth.token) {
            console.log(`Auth token (${auth.source}): ${auth.token}`);
            if (auth.tokenFilePath) {
              console.log(`Token file: ${auth.tokenFilePath}`);
            }
          }

          const shutdown = async () => {
            await removeDaemonPidFile(opts.dataDir, process.pid);
            await server.stop();
            process.exit(0);
          };
          process.on("SIGINT", () => void shutdown());
          process.on("SIGTERM", () => void shutdown());
          if (process.platform !== "win32" && tlsPaths) {
            process.on("SIGHUP", () => {
              void server.reloadTlsCertificate().catch((err) => {
                console.error(
                  `TLS reload failed (keeping active certificate): ${err instanceof Error ? err.message : String(err)}`,
                );
              });
            });
          }
          return;
        }

        const spec = buildDaemonServiceSpec(opts.dataDir);
        const probeBase = daemonProbeUrl(host, port, Boolean(tlsPaths));
        const started = await startManagedProcess(spec, {
          autostart: opts.autostart,
          waitReady: async () => Boolean((await fetchDaemonHealth(probeBase))?.ok),
        });

        const pidInfo = await readDaemonPidFile(opts.dataDir);
        const displayUrl = pidInfo?.url ?? `${tlsPaths ? "https" : "http"}://${host}:${port}`;
        printOutput(
          {
            started: true,
            ready: started.ready,
            backend: started.backend,
            pid: started.pid,
            autostart: started.autostart,
            url: displayUrl,
            tls: validatedTls ? validatedTls.metadata : { enabled: false },
            authRequired: Boolean(auth.token),
            authSource: auth.source,
            configPath,
            logPath: started.logPath,
            serviceFilePath: started.serviceFilePath,
            lingerWarning: started.lingerWarning,
          },
          () => {
            console.log(
              `${BRAND.daemonBin} started on ${displayUrl} (${started.backend}, pid=${started.pid ?? "?"}${started.autostart ? ", autostart=on" : ""})${started.ready ? " — healthy" : " — starting..."}`,
            );
            if (validatedTls) {
              console.log(`TLS: active — ${formatTlsSummary(validatedTls.metadata)}`);
            }
            if (auth.token) {
              console.log(
                `Auth protected (${auth.source}): run '${BRAND.cli} daemon token' or read ${auth.tokenFilePath ?? path.join(opts.dataDir, "auth.token")}`,
              );
            }
            console.log(`Logs: ${started.logPath}`);
            if (started.lingerWarning) {
              console.log(`Note: ${started.lingerWarning}`);
            }
          },
        );
      },
    );

  daemonCmd
    .command("status")
    .description(t("cli.cmd.daemon.status.description"))
    .option(
      "--data-dir <dir>",
      "Data directory",
      readBrandEnv("DATA_DIR") ?? DEFAULT_DAEMON_DATA_DIR,
    )
    .action(async (opts: { dataDir: string }) => {
      const spec = buildDaemonServiceSpec(opts.dataDir);
      const [status, pidInfo, cfg] = await Promise.all([
        getManagedStatus(spec),
        readDaemonPidFile(opts.dataDir),
        readDaemonConfig(opts.dataDir),
      ]);
      const tlsConfigured =
        Boolean(pidInfo?.url.startsWith("https://")) ||
        Boolean(cfg?.tlsCertPath && cfg?.tlsKeyPath);
      const probeBase = pidInfo
        ? daemonProbeUrl(pidInfo.host, pidInfo.port, tlsConfigured)
        : cfg
          ? daemonProbeUrl(cfg.host, cfg.port, tlsConfigured)
          : defaultHubUrl();
      const [health, authStatus] = status.running
        ? await Promise.all([fetchDaemonHealth(probeBase), fetchDaemonAuthStatus(probeBase)])
        : [null, null];

      let tlsMeta: Awaited<ReturnType<typeof loadAndValidateTlsMaterial>>["metadata"] | null = null;
      let tlsError: string | null = null;
      if (cfg?.tlsCertPath && cfg?.tlsKeyPath) {
        try {
          const loaded = await loadAndValidateTlsMaterial({
            certPath: cfg.tlsCertPath,
            keyPath: cfg.tlsKeyPath,
            caPath: cfg.tlsCaPath,
          });
          tlsMeta = loaded.metadata;
        } catch (err) {
          tlsError = err instanceof Error ? err.message : String(err);
        }
      }

      const url =
        pidInfo?.url ??
        (cfg ? `${tlsConfigured ? "https" : "http"}://${cfg.host}:${cfg.port}` : null);
      printOutput(
        {
          running: status.running,
          backend: status.backend,
          pid: status.pid,
          autostart: status.autostart,
          url,
          health,
          tls: tlsMeta ?? {
            enabled: Boolean(health?.tls?.enabled ?? tlsConfigured),
            error: tlsError,
          },
          authRequired: authStatus?.authRequired ?? null,
          configPath: daemonConfigFilePath(opts.dataDir),
          logPath: status.logPath,
          serviceFilePath: status.serviceFilePath,
          lingerWarning: status.lingerWarning,
        },
        () => {
          if (status.running) {
            const authLabel =
              authStatus?.authRequired === true
                ? "token protected"
                : authStatus?.authRequired === false
                  ? "local open"
                  : "unknown";
            const healthLabel = health?.ok
              ? `healthy (${health.onlineNodes ?? 0} online node(s), ${health.activeRuns ?? 0} active run(s))`
              : "not responding to /health";
            console.log(
              `${BRAND.daemonBin} is running (${status.backend}, pid=${status.pid ?? "?"}${status.autostart ? ", autostart=on" : ""})`,
            );
            if (url) console.log(`URL:    ${url} (${authLabel})`);
            if (tlsMeta) {
              console.log(`TLS:    active — ${formatTlsSummary(tlsMeta)}`);
            } else if (tlsError) {
              console.log(`TLS:    configured (certificate error: ${tlsError})`);
            } else if (health?.tls?.enabled) {
              console.log("TLS:    active");
            }
            console.log(`Health: ${healthLabel}`);
            console.log(`Logs:   ${status.logPath}`);
            if (status.lingerWarning) {
              console.log(`Note:   ${status.lingerWarning}`);
            }
          } else {
            console.log(
              `${BRAND.daemonBin} is stopped${status.serviceInstalled ? ` (${status.backend} service installed)` : ""}. Run '${BRAND.cli} daemon start' to launch.`,
            );
          }
        },
      );
    });

  daemonCmd
    .command("stop")
    .description(t("cli.cmd.daemon.stop.description"))
    .option(
      "--data-dir <dir>",
      "Data directory",
      readBrandEnv("DATA_DIR") ?? DEFAULT_DAEMON_DATA_DIR,
    )
    .action(async (opts: { dataDir: string }) => {
      const spec = buildDaemonServiceSpec(opts.dataDir);
      const res = await stopManagedProcess(spec);
      printOutput(res, () => {
        console.log(
          res.stopped
            ? `Stopped ${BRAND.daemonBin} (${res.backend}).`
            : `${BRAND.daemonBin} is not running.`,
        );
      });
    });

  daemonCmd
    .command("restart")
    .description(t("cli.cmd.daemon.restart.description"))
    .option(
      "--data-dir <dir>",
      "Data directory",
      readBrandEnv("DATA_DIR") ?? DEFAULT_DAEMON_DATA_DIR,
    )
    .option(
      "--wait-idle",
      "Drain new runs and wait for all active runs to finish before restarting",
      false,
    )
    .option(
      "--timeout <seconds>",
      "Maximum seconds to wait for idle when --wait-idle is set",
      "1800",
    )
    .action(async (opts: { dataDir: string; waitIdle: boolean; timeout: string }) => {
      const spec = buildDaemonServiceSpec(opts.dataDir);
      const [cfg, prevStatus] = await Promise.all([
        readDaemonConfig(opts.dataDir),
        getManagedStatus(spec),
      ]);
      const probeBase = cfg
        ? daemonProbeUrl(cfg.host, cfg.port, Boolean(cfg.tlsCertPath && cfg.tlsKeyPath))
        : defaultHubUrl();

      const jsonMode = Boolean(program.opts<{ json?: boolean }>().json);
      if (opts.waitIdle && prevStatus.running) {
        const persistedToken = await readPersistedDaemonAuthToken(opts.dataDir).catch(() => null);
        const token = readBrandEnv("AUTH_TOKEN")?.trim() || persistedToken?.token || "";
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        };
        const drainRes = await fetch(`${probeBase}/api/system/drain-restart`, {
          method: "POST",
          headers,
          body: JSON.stringify({ waitForIdle: true, triggerExit: false }),
          signal: AbortSignal.timeout(10_000),
        }).catch(() => null);
        if (drainRes && !drainRes.ok) {
          throw new Error(
            `Failed to put ${BRAND.daemonBin} into draining mode (HTTP ${drainRes.status})`,
          );
        }
        const timeoutMs = Math.max(5, Number(opts.timeout) || 1800) * 1000;
        const deadline = Date.now() + timeoutMs;
        let lastReportedRuns = -1;
        while (true) {
          const health = await fetchDaemonHealth(probeBase);
          const activeRuns = health?.activeRuns ?? 0;
          if (activeRuns === 0) break;
          if (activeRuns !== lastReportedRuns) {
            if (!jsonMode) {
              console.log(
                `Draining ${BRAND.daemonBin}: waiting for ${activeRuns} active run(s) to finish before restart...`,
              );
            }
            lastReportedRuns = activeRuns;
          }
          if (Date.now() >= deadline) {
            await fetch(`${probeBase}/api/system/drain-restart`, {
              method: "DELETE",
              headers,
              signal: AbortSignal.timeout(5_000),
            }).catch(() => {});
            throw new Error(
              `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${activeRuns} active run(s) to finish; cancelled drain.`,
            );
          }
          await new Promise((r) => setTimeout(r, 1_000));
        }
      }

      const expectedVersion = runtimeMeta.currentVersion;
      const previousPid = prevStatus.pid;
      const res = await restartManagedProcess(spec, {
        waitReady: async () =>
          evaluateDaemonReadiness(await fetchDaemonHealth(probeBase), {
            expectedVersion,
            previousPid,
          }).status === "ready",
      });
      if (!res.ready) {
        const finalHealth = await fetchDaemonHealth(probeBase);
        assertPostRestartHealth({
          serviceLabel: BRAND.daemonBin,
          ready: res.ready,
          evaluation: evaluateDaemonReadiness(finalHealth, { expectedVersion, previousPid }),
          newPid: res.pid,
          isNewPidAlive: Boolean(res.pid && isProcessAlive(res.pid)),
          logPath: res.logPath,
          expectedVersion,
        });
      }
      printOutput({ restarted: true, appVersion: expectedVersion, ...res }, () => {
        console.log(
          `Restarted ${BRAND.daemonBin} (${res.backend}, pid=${res.pid ?? "?"}, v${expectedVersion})${res.ready ? " — healthy" : " — starting..."}`,
        );
      });
    });

  daemonCmd
    .command("logs")
    .description(t("cli.cmd.daemon.logs.description"))
    .option("-n, --lines <n>", "Number of trailing lines to print", "80")
    .option("-f, --follow", "Stream log output continuously", false)
    .option("--pretty", "Format JSON log lines for human reading (default on TTY)")
    .option("--raw", "Print raw NDJSON log lines without formatting", false)
    .option("--level <level>", "Filter by minimum log level (trace|debug|info|warn|error|fatal)")
    .option("--grep <text>", "Filter log lines containing text (case-insensitive)")
    .option(
      "--data-dir <dir>",
      "Data directory",
      readBrandEnv("DATA_DIR") ?? DEFAULT_DAEMON_DATA_DIR,
    )
    .action(
      async (opts: {
        lines: string;
        follow: boolean;
        pretty?: boolean;
        raw?: boolean;
        level?: string;
        grep?: string;
        dataDir: string;
      }) => {
        const spec = buildDaemonServiceSpec(opts.dataDir);
        await viewManagedLogs(spec, {
          lines: Number(opts.lines) || 80,
          follow: opts.follow,
          pretty: opts.pretty,
          raw: opts.raw,
          level: opts.level,
          grep: opts.grep,
        });
      },
    );

  daemonCmd
    .command("token")
    .description(t("cli.cmd.daemon.token.description"))
    .option(
      "--data-dir <dir>",
      "Data directory",
      readBrandEnv("DATA_DIR") ?? DEFAULT_DAEMON_DATA_DIR,
    )
    .action(async (opts: { dataDir: string }) => {
      const envToken = readBrandEnv("AUTH_TOKEN")?.trim();
      const persisted = await readPersistedDaemonAuthToken(opts.dataDir);
      if (envToken) {
        printOutput({ token: envToken, source: "env", tokenFilePath: null }, () => {
          console.log(envToken);
        });
        return;
      }
      if (persisted) {
        printOutput(
          { token: persisted.token, source: "persisted", tokenFilePath: persisted.tokenFilePath },
          () => {
            console.log(persisted.token);
          },
        );
        return;
      }
      const info = await readDaemonPidFile(opts.dataDir);
      printOutput(
        {
          token: null,
          source: "none",
          tokenFilePath: path.join(opts.dataDir, "auth.token"),
          runningHost: info?.host ?? null,
        },
        () => {
          console.log(
            `No auth token file found at ${path.join(opts.dataDir, "auth.token")}.` +
              (info
                ? ` ${BRAND.daemonBin} is currently bound to ${info.host}:${info.port}.`
                : ` A token is generated automatically when ${BRAND.daemonBin} binds to a non-loopback host (e.g. --host 0.0.0.0).`),
          );
        },
      );
    });

  daemonCmd
    .command("compact")
    .description(t("cli.cmd.daemon.compact.description"))
    .option(
      "--data-dir <dir>",
      "Data directory",
      readBrandEnv("DATA_DIR") ?? DEFAULT_DAEMON_DATA_DIR,
    )
    .option("--force", "Run full VACUUM even when fragmentation is below 20%", false)
    .action(async (opts: { dataDir: string; force: boolean }) => {
      const dbPath = path.join(path.resolve(opts.dataDir), `${BRAND.cli}.db`);
      const handle = openVaelDatabase(dbPath);
      try {
        const result = compactVaelDatabase(handle.sqlite, { forceVacuum: opts.force });
        const fmtMb = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
        printOutput({ dbPath, ...result }, () => {
          console.log(`Compacted ${dbPath}`);
          console.log(
            `  Size:      ${fmtMb(result.logicalBytesBefore)} -> ${fmtMb(result.logicalBytesAfter)}`,
          );
          console.log(
            `  Freelist:  ${result.freelistPagesBefore} -> ${result.freelistPagesAfter} pages (auto_vacuum=${result.autoVacuumAfter})`,
          );
          console.log(
            `  Cleaned:   ${result.compactedTranscripts} transcripts split/compressed, ${result.prunedToolEvents} settled tool events pruned, ${result.compactedEvents} oversized events capped, ${result.scrubbedOutbox} outbox payloads scrubbed, ${result.deletedOutbox} expired outbox rows deleted`,
          );
        });
      } finally {
        handle.close();
      }
    });
}
