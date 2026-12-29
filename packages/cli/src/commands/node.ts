import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import {
  type IssuedNodePairingCode,
  isProcessAlive,
  nodeConfigFilePath,
  readNodeConfig,
  readNodePidFile,
  removeNodeConfig,
  removeNodePidFile,
  resolveOrCreateMachineIdentitySync,
  VaelNodeServer,
  VaelNodeWsClient,
  writeNodeConfig,
  writeNodePidFile,
} from "@vael/node";
import type { NodeRecord } from "@vael/shared";
import {
  BRAND,
  DEFAULT_NODE_LISTEN_PORT,
  parseHttpHeaderEntry,
  parsePairingInput,
  readBrandEnv,
  sanitizeCustomHttpHeaders,
} from "@vael/shared";
import type { Command } from "commander";
import {
  assertPostRestartHealth,
  classifyLiveListenerBackend,
  cleanupManagedService,
  drainLocalServiceUntilIdle,
  evaluateNodeServerReadiness,
  fetchNodeServerHealth,
  getManagedStatus,
  restartManagedProcess,
  startManagedProcess,
  stopManagedProcess,
  viewManagedLogs,
} from "../runtime-manager.js";
import {
  type CliCommandContext,
  DEFAULT_NODE_DATA_DIR,
  exchangeHubPairingCodeForToken,
  fetchNodeServerControlStatus,
  isNodeOnlineOnHub,
  isNodeServerHealthy,
  normalizeHubWsUrl,
  preflightHubAuth,
  printPairingInstructions,
  requestNodeServerPairCode,
  wsUrlToHttpBase,
} from "./context.js";

export function registerNodeCommands(program: Command, ctx: CliCommandContext): void {
  const { runtimeMeta, getClient, printOutput, buildNodeServiceSpec, i18n } = ctx;
  const { t } = i18n;

  // --- node ---
  const nodeCmd = program.command("node").description(t("cli.cmd.node.description"));

  nodeCmd
    .command("list")
    .description(t("cli.cmd.node.list.description"))
    .action(async () => {
      const res = await getClient().request<{ nodes: NodeRecord[] }>("GET", "/api/nodes");
      printOutput(res, () => {
        for (const n of res.nodes) {
          const modeLabel =
            n.connectionMode === "hub_outbound"
              ? `direct (${n.endpointUrl ?? "unconfigured"})`
              : n.connectionMode === "node_outbound"
                ? "nat-join"
                : "local";
          console.log(
            `${n.id}  ${n.name}  [${n.status}]  ${n.os}/${n.arch}  mode=${modeLabel}  tags=${n.tags.join(",")}`,
          );
        }
      });
    });

  nodeCmd
    .command("serve")
    .description(t("cli.cmd.node.serve.description"))
    .option("--host <host>", "Bind interface", "0.0.0.0")
    .option("--port <port>", "Listening port", String(DEFAULT_NODE_LISTEN_PORT))
    .option(
      "--advertise-url <url>",
      "Reachable URL shown in pairing output (e.g. https://box.ts.net:7421)",
    )
    .option("--iface <name>", "Prefer a specific network interface (e.g. en0, eth0, tailscale0)")
    .option("--no-qr", "Suppress terminal QR code output")
    .option("--id <nodeId>", "Stable node ID (default derived from hostname)")
    .option("--name <name>", "Human-readable node alias", os.hostname())
    .option("--tags <csv>", "Comma-separated capability tags", `${process.platform},remote`)
    .option("--ssh-host <host>", "Optional SSH host alias for remote IDE open")
    .option("--ttl <seconds>", "Initial pairing code lifetime in seconds", "600")
    .option("--rebind", "Allow replacing an existing hub pairing with the initial code", false)
    .option(
      "--foreground",
      "Stay attached in the foreground instead of running in background",
      false,
    )
    .option("--no-autostart", "Do not enable auto-start on login/boot when managed by OS service")
    .option(
      "--data-dir <dir>",
      "Local node data directory",
      readBrandEnv("NODE_DATA_DIR") ?? DEFAULT_NODE_DATA_DIR,
    )
    .action(
      async (opts: {
        host: string;
        port: string;
        advertiseUrl?: string;
        iface?: string;
        qr: boolean;
        id?: string;
        name: string;
        tags: string;
        sshHost?: string;
        ttl: string;
        rebind: boolean;
        foreground: boolean;
        autostart: boolean;
        dataDir: string;
      }) => {
        const port = Number(opts.port) || DEFAULT_NODE_LISTEN_PORT;
        const ttlSeconds = Number(opts.ttl) || 600;
        const existingCfg = await readNodeConfig(opts.dataDir);
        const nodeId =
          opts.id ??
          existingCfg?.nodeId ??
          resolveOrCreateMachineIdentitySync({
            dataDir: opts.dataDir,
            hostname: opts.name,
          }).nodeId;
        const controlToken =
          existingCfg?.controlToken ?? `vnc_${crypto.randomBytes(24).toString("hex")}`;
        const tags = opts.tags
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean);

        const configPath = await writeNodeConfig(opts.dataDir, {
          mode: "serve",
          listenHost: opts.host,
          listenPort: port,
          advertiseUrl: opts.advertiseUrl?.trim() || null,
          controlToken,
          pairing: existingCfg?.pairing ?? null,
          nodeId,
          name: opts.name,
          tags,
          sshHost: opts.sshHost ?? existingCfg?.sshHost ?? null,
          updatedAt: Date.now(),
        });

        const spec = buildNodeServiceSpec(opts.dataDir);

        if (opts.foreground) {
          await stopManagedProcess(spec);
          const server = new VaelNodeServer({
            nodeId,
            name: opts.name,
            dataDir: opts.dataDir,
            sshHost: opts.sshHost ?? existingCfg?.sshHost ?? null,
            tags,
            host: opts.host,
            port,
            advertiseUrl: opts.advertiseUrl?.trim() || undefined,
            preferredInterface: opts.iface?.trim() || undefined,
            initialPairing: existingCfg?.pairing ?? null,
            controlToken,
            keepProcessAlive: true,
            onPaired: async (pairing) => {
              await writeNodeConfig(opts.dataDir, {
                mode: "serve",
                listenHost: opts.host,
                listenPort: port,
                advertiseUrl: opts.advertiseUrl?.trim() || null,
                controlToken,
                pairing,
                nodeId,
                name: opts.name,
                tags,
                sshHost: opts.sshHost ?? existingCfg?.sshHost ?? null,
                updatedAt: Date.now(),
              });
            },
            onUnpaired: async () => {
              await writeNodeConfig(opts.dataDir, {
                mode: "serve",
                listenHost: opts.host,
                listenPort: port,
                advertiseUrl: opts.advertiseUrl?.trim() || null,
                controlToken,
                pairing: null,
                nodeId,
                name: opts.name,
                tags,
                sshHost: opts.sshHost ?? existingCfg?.sshHost ?? null,
                updatedAt: Date.now(),
              });
            },
          });

          const bound = await server.start();
          await writeNodePidFile(opts.dataDir, {
            pid: process.pid,
            mode: "serve",
            nodeId,
            name: opts.name,
            hubWsUrl: bound.wsUrl,
            listenHost: bound.host,
            listenPort: bound.port,
            advertiseUrl: bound.advertiseUrl,
            dataDir: path.resolve(opts.dataDir),
            startedAt: Date.now(),
          });

          const issued = await server.issuePairingCodeAsync({
            ttlMs: ttlSeconds * 1000,
            rebind: opts.rebind,
            advertiseUrl: opts.advertiseUrl?.trim() || undefined,
            preferredInterface: opts.iface?.trim() || undefined,
          });
          console.log(
            `${BRAND.nodeBin} listening on ${bound.url} (${nodeId}, ${opts.name}) (foreground)`,
          );
          printPairingInstructions(issued, {
            ttlSeconds,
            showQr: opts.qr,
            showHubHint: true,
          });
          console.log(`Config saved: ${configPath} (0600)`);

          const shutdown = async () => {
            await server.stop();
            await removeNodePidFile(opts.dataDir, process.pid);
            process.exit(0);
          };
          process.on("SIGINT", () => void shutdown());
          process.on("SIGTERM", () => void shutdown());
          return;
        }

        const started = await startManagedProcess(spec, {
          autostart: opts.autostart,
          waitReady: () =>
            isNodeServerHealthy(port, {
              expectedNodeId: nodeId,
              expectedVersion: runtimeMeta.currentVersion,
            }),
        });

        let issued: IssuedNodePairingCode | null = null;
        if (started.ready) {
          try {
            issued = await requestNodeServerPairCode(port, controlToken, {
              ttlSeconds,
              rebind: opts.rebind,
              advertiseUrl: opts.advertiseUrl?.trim() || undefined,
              iface: opts.iface?.trim() || undefined,
            });
          } catch {
            // Fall through; user can run `vael node pair`
          }
        }

        printOutput(
          {
            serving: true,
            backend: started.backend,
            autostart: started.autostart,
            ready: started.ready,
            pid: started.pid,
            nodeId,
            name: opts.name,
            listenHost: opts.host,
            listenPort: port,
            configPath,
            logPath: started.logPath,
            serviceFilePath: started.serviceFilePath,
            lingerWarning: started.lingerWarning,
            pairing: issued,
          },
          () => {
            console.log(
              `Started ${BRAND.nodeBin} server (${started.backend}, pid=${started.pid ?? "?"}${started.autostart ? ", autostart=on" : ""})${started.ready ? " — listening" : " — starting..."}`,
            );
            if (issued) {
              printPairingInstructions(issued, {
                ttlSeconds,
                showQr: opts.qr,
                showHubHint: true,
              });
            } else {
              console.log(
                `Run '${BRAND.cli} node pair' once ready to print a one-time pairing code.`,
              );
            }
            console.log(`Config: ${configPath} (0600)`);
            console.log(`Logs:   ${started.logPath}`);
            if (started.lingerWarning) {
              console.log(`Note:   ${started.lingerWarning}`);
            }
          },
        );
      },
    );

  nodeCmd
    .command("pair")
    .description(t("cli.cmd.node.pair.description"))
    .option("--ttl <seconds>", "Code lifetime in seconds", "600")
    .option("--rebind", `Allow pairing with a different ${BRAND.name} hub`, false)
    .option("--advertise-url <url>", "Override the advertised machine URL")
    .option("--iface <name>", "Prefer a specific network interface (e.g. en0, eth0, tailscale0)")
    .option("--no-qr", "Suppress terminal QR code output")
    .option(
      "--data-dir <dir>",
      "Local node data directory",
      readBrandEnv("NODE_DATA_DIR") ?? DEFAULT_NODE_DATA_DIR,
    )
    .action(
      async (opts: {
        ttl: string;
        rebind: boolean;
        advertiseUrl?: string;
        iface?: string;
        qr: boolean;
        dataDir: string;
      }) => {
        const cfg = await readNodeConfig(opts.dataDir);
        if (cfg?.mode !== "serve" || !cfg.controlToken) {
          throw new Error(
            `No local ${BRAND.nodeBin} server config found at ${nodeConfigFilePath(opts.dataDir)}. Run '${BRAND.cli} node serve' first.`,
          );
        }
        const port = cfg.listenPort ?? DEFAULT_NODE_LISTEN_PORT;
        const ttlSeconds = Number(opts.ttl) || 600;
        const issued = await requestNodeServerPairCode(port, cfg.controlToken, {
          ttlSeconds,
          rebind: opts.rebind,
          advertiseUrl: opts.advertiseUrl?.trim() || undefined,
          iface: opts.iface?.trim() || undefined,
        });
        printOutput(issued, () => {
          printPairingInstructions(issued, {
            ttlSeconds,
            showQr: opts.qr,
          });
        });
      },
    );

  nodeCmd
    .command("connect <urlOrPairingUri>")
    .description(t("cli.cmd.node.connect.description"))
    .option(
      "--code <pairingCode>",
      `One-time pairing code printed by '${BRAND.cli} node serve' / 'pair'`,
    )
    .option("--name <name>", "Optional friendly alias for this machine")
    .option("--tags <csv>", "Optional comma-separated capability tags")
    .option("--ssh-host <host>", "Optional SSH host alias")
    .action(
      async (
        urlOrPairingUri: string,
        opts: { code?: string; name?: string; tags?: string; sshHost?: string },
      ) => {
        const parsed = parsePairingInput(urlOrPairingUri);
        const url = parsed.url ?? urlOrPairingUri;
        const alternateUrls = parsed.urls.slice(1);
        const pairingCode = opts.code?.trim() || parsed.code;
        if (!pairingCode) {
          throw new Error(
            `Pairing code is required. Pass --code <XXXX-XXXX-XXXX> or a full ${BRAND.pairScheme}:// URI.`,
          );
        }
        const tags = opts.tags
          ? opts.tags
              .split(",")
              .map((t) => t.trim())
              .filter(Boolean)
          : undefined;
        const res = await getClient().request<{ node: NodeRecord }>("POST", "/api/nodes/connect", {
          url,
          ...(alternateUrls.length > 0 ? { alternateUrls } : {}),
          pairingCode,
          ...(opts.name ? { name: opts.name } : {}),
          ...(tags ? { tags } : {}),
          ...(opts.sshHost !== undefined ? { sshHost: opts.sshHost } : {}),
        });
        printOutput(res, () => {
          console.log(
            `Connected machine ${res.node.name} (${res.node.id}) [${res.node.status}] at ${res.node.endpointUrl ?? url}`,
          );
        });
      },
    );

  nodeCmd
    .command("remove <nodeId>")
    .description(t("cli.cmd.node.remove.description"))
    .action(async (nodeId: string) => {
      const res = await getClient().request<{ removed: boolean; id: string }>(
        "DELETE",
        `/api/nodes/${encodeURIComponent(nodeId)}`,
      );
      printOutput(res, () => {
        console.log(`Removed machine ${res.id}`);
      });
    });

  nodeCmd
    .command("join <hubUrl>")
    .description(t("cli.cmd.node.join.description"))
    .option("--id <nodeId>", "Stable node ID (default derived from hostname)")
    .option("--name <name>", "Human-readable node alias", os.hostname())
    .option("--tags <csv>", "Comma-separated capability tags", `${process.platform},remote`)
    .option("--ssh-host <host>", "Optional SSH host alias for remote IDE open")
    .option(
      "--code <pairingCode>",
      "One-time Hub pairing code from Settings -> Machines -> Behind NAT",
    )
    .option("--token <token>", "Hub bearer token (legacy; prefer --code)")
    .option(
      "-H, --header <header>",
      "Custom HTTP header for authenticating proxies (repeatable, e.g. 'CF-Access-Client-Id: ...')",
      (val: string, prev: string[]) => [...prev, val],
      [] as string[],
    )
    .option(
      "--foreground",
      "Stay attached in the foreground instead of running in background",
      false,
    )
    .option("--no-autostart", "Do not enable auto-start on login/boot when managed by OS service")
    .option(
      "--data-dir <dir>",
      "Local node data directory",
      readBrandEnv("NODE_DATA_DIR") ?? DEFAULT_NODE_DATA_DIR,
    )
    .action(
      async (
        hubUrl: string,
        opts: {
          id?: string;
          name: string;
          tags: string;
          sshHost?: string;
          code?: string;
          token?: string;
          header: string[];
          foreground: boolean;
          autostart: boolean;
          dataDir: string;
        },
      ) => {
        const globalOpts = program.opts<{ token?: string }>();
        const hubWsUrl = normalizeHubWsUrl(hubUrl);
        const hubHttpBase = wsUrlToHttpBase(hubWsUrl);
        const existingCfg = await readNodeConfig(opts.dataDir);
        const parsedExtraHeaders: Record<string, string> = {};
        for (const rawHeader of opts.header ?? []) {
          const [hName, hVal] = parseHttpHeaderEntry(rawHeader);
          parsedExtraHeaders[hName] = hVal;
        }
        const effectiveHeaders = sanitizeCustomHttpHeaders(parsedExtraHeaders);
        const hasExtraHeaders = Object.keys(effectiveHeaders).length > 0;
        let nodeId =
          opts.id ??
          existingCfg?.nodeId ??
          resolveOrCreateMachineIdentitySync({
            dataDir: opts.dataDir,
            hostname: opts.name,
          }).nodeId;
        const tags = opts.tags
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean);

        let effectiveToken: string | undefined;
        let usedPairingCode = false;
        if (opts.code?.trim()) {
          const exchanged = await exchangeHubPairingCodeForToken(
            hubHttpBase,
            {
              pairingCode: opts.code.trim(),
              nodeId,
              name: opts.name,
            },
            hasExtraHeaders ? effectiveHeaders : undefined,
          );
          nodeId = exchanged.nodeId;
          effectiveToken = exchanged.nodeToken;
          usedPairingCode = true;
        } else {
          effectiveToken = opts.token?.trim() || globalOpts.token?.trim() || undefined;
          await preflightHubAuth(
            hubHttpBase,
            effectiveToken,
            hasExtraHeaders ? effectiveHeaders : undefined,
          );
        }

        const configPath = await writeNodeConfig(opts.dataDir, {
          mode: "join",
          hubWsUrl,
          nodeId,
          name: opts.name,
          tags,
          sshHost: opts.sshHost ?? null,
          authToken: effectiveToken,
          ...(hasExtraHeaders ? { extraHeaders: effectiveHeaders } : {}),
          updatedAt: Date.now(),
        });

        const spec = buildNodeServiceSpec(opts.dataDir);

        if (opts.foreground) {
          await stopManagedProcess(spec);
          await writeNodePidFile(opts.dataDir, {
            pid: process.pid,
            mode: "join",
            nodeId,
            name: opts.name,
            hubWsUrl,
            dataDir: path.resolve(opts.dataDir),
            startedAt: Date.now(),
          });

          const client = new VaelNodeWsClient({
            nodeId,
            name: opts.name,
            dataDir: opts.dataDir,
            sshHost: opts.sshHost ?? null,
            tags,
            hubWsUrl,
            authToken: effectiveToken,
            ...(hasExtraHeaders ? { extraHeaders: effectiveHeaders } : {}),
            autoReconnect: true,
            keepProcessAlive: true,
          });

          await client.connect();
          console.log(
            `Joined ${BRAND.daemonBin} hub at ${hubWsUrl} as ${nodeId} (${opts.name}) [tags: ${tags.join(",")}] (foreground)`,
          );
          console.log(`Config saved: ${configPath} (0600)`);

          const shutdown = async () => {
            await client.disconnect();
            await removeNodePidFile(opts.dataDir, process.pid);
            process.exit(0);
          };
          process.on("SIGINT", () => void shutdown());
          process.on("SIGTERM", () => void shutdown());
          return;
        }

        const started = await startManagedProcess(spec, {
          autostart: opts.autostart,
          waitReady: usedPairingCode
            ? undefined
            : () =>
                isNodeOnlineOnHub(hubHttpBase, nodeId, effectiveToken, {
                  extraHeaders: hasExtraHeaders ? effectiveHeaders : undefined,
                }),
        });
        printOutput(
          {
            joined: true,
            usedPairingCode,
            backend: started.backend,
            autostart: started.autostart,
            confirmedOnline: started.ready,
            pid: started.pid,
            nodeId,
            name: opts.name,
            hubWsUrl,
            configPath,
            logPath: started.logPath,
            serviceFilePath: started.serviceFilePath,
            lingerWarning: started.lingerWarning,
          },
          () => {
            console.log(
              `Joined ${hubWsUrl} as ${nodeId} (${opts.name}) (${started.backend}, pid=${started.pid ?? "?"}${started.autostart ? ", autostart=on" : ""})${started.ready ? " — online" : " — connecting..."}`,
            );
            console.log(`Config: ${configPath} (0600)`);
            console.log(`Logs:   ${started.logPath}`);
            if (started.lingerWarning) {
              console.log(`Note:   ${started.lingerWarning}`);
            }
            console.log(
              `Manage with: ${BRAND.cli} node status | ${BRAND.cli} node logs | ${BRAND.cli} node stop | ${BRAND.cli} node leave`,
            );
          },
        );
      },
    );

  nodeCmd
    .command("start")
    .description(t("cli.cmd.node.start.description"))
    .option("--foreground", "Run in foreground instead of background", false)
    .option("--no-autostart", "Do not enable auto-start on login/boot when managed by OS service")
    .option(
      "--data-dir <dir>",
      "Local node data directory",
      readBrandEnv("NODE_DATA_DIR") ?? DEFAULT_NODE_DATA_DIR,
    )
    .action(async (opts: { foreground: boolean; autostart: boolean; dataDir: string }) => {
      const cfg = await readNodeConfig(opts.dataDir);
      if (!cfg) {
        throw new Error(
          `No saved node config found at ${nodeConfigFilePath(opts.dataDir)}. Run '${BRAND.cli} node serve' or '${BRAND.cli} node join <hubUrl>' first.`,
        );
      }
      const spec = buildNodeServiceSpec(opts.dataDir);

      if (cfg.mode === "serve") {
        const port = cfg.listenPort ?? DEFAULT_NODE_LISTEN_PORT;
        if (opts.foreground) {
          await stopManagedProcess(spec);
          const server = new VaelNodeServer({
            nodeId: cfg.nodeId,
            name: cfg.name,
            dataDir: opts.dataDir,
            sshHost: cfg.sshHost,
            tags: cfg.tags,
            host: cfg.listenHost ?? "0.0.0.0",
            port,
            advertiseUrl: cfg.advertiseUrl ?? undefined,
            initialPairing: cfg.pairing ?? null,
            controlToken: cfg.controlToken,
            keepProcessAlive: true,
          });
          const bound = await server.start();
          await writeNodePidFile(opts.dataDir, {
            pid: process.pid,
            mode: "serve",
            nodeId: cfg.nodeId,
            name: cfg.name,
            hubWsUrl: bound.wsUrl,
            listenHost: bound.host,
            listenPort: bound.port,
            advertiseUrl: bound.advertiseUrl,
            dataDir: path.resolve(opts.dataDir),
            startedAt: Date.now(),
          });
          console.log(
            `${BRAND.nodeBin} server listening in foreground on ${bound.url} (${cfg.nodeId})`,
          );
          const shutdown = async () => {
            await server.stop();
            await removeNodePidFile(opts.dataDir, process.pid);
            process.exit(0);
          };
          process.on("SIGINT", () => void shutdown());
          process.on("SIGTERM", () => void shutdown());
          return;
        }
        const started = await startManagedProcess(spec, {
          autostart: opts.autostart,
          waitReady: () =>
            isNodeServerHealthy(port, {
              expectedNodeId: cfg.nodeId,
              expectedVersion: runtimeMeta.currentVersion,
            }),
        });
        printOutput(
          {
            started: true,
            mode: "serve",
            backend: started.backend,
            autostart: started.autostart,
            pid: started.pid,
            nodeId: cfg.nodeId,
            listenPort: port,
            logPath: started.logPath,
            ready: started.ready,
          },
          () => {
            console.log(
              `Started ${BRAND.nodeBin} server (${started.backend}, pid=${started.pid ?? "?"}, node=${cfg.nodeId}, port=${port})${started.ready ? " — listening" : " — starting..."}`,
            );
            console.log(`Logs: ${started.logPath}`);
          },
        );
        return;
      }

      const hubWsUrl = cfg.hubWsUrl ?? "";
      const hubHttpBase = wsUrlToHttpBase(hubWsUrl);

      if (opts.foreground) {
        await stopManagedProcess(spec);
        await writeNodePidFile(opts.dataDir, {
          pid: process.pid,
          mode: "join",
          nodeId: cfg.nodeId,
          name: cfg.name,
          hubWsUrl,
          dataDir: path.resolve(opts.dataDir),
          startedAt: Date.now(),
        });
        const client = new VaelNodeWsClient({
          nodeId: cfg.nodeId,
          name: cfg.name,
          dataDir: opts.dataDir,
          sshHost: cfg.sshHost,
          tags: cfg.tags,
          hubWsUrl,
          authToken: cfg.authToken,
          ...(cfg.extraHeaders ? { extraHeaders: cfg.extraHeaders } : {}),
          autoReconnect: true,
          keepProcessAlive: true,
        });
        await client.connect();
        console.log(`${BRAND.nodeBin} running in foreground (${cfg.nodeId} -> ${hubWsUrl})`);
        const shutdown = async () => {
          await client.disconnect();
          await removeNodePidFile(opts.dataDir, process.pid);
          process.exit(0);
        };
        process.on("SIGINT", () => void shutdown());
        process.on("SIGTERM", () => void shutdown());
        return;
      }

      const started = await startManagedProcess(spec, {
        autostart: opts.autostart,
        waitReady: () =>
          isNodeOnlineOnHub(hubHttpBase, cfg.nodeId, cfg.authToken, {
            extraHeaders: cfg.extraHeaders,
          }),
      });
      printOutput(
        {
          started: true,
          mode: "join",
          backend: started.backend,
          autostart: started.autostart,
          pid: started.pid,
          nodeId: cfg.nodeId,
          hubWsUrl,
          logPath: started.logPath,
          confirmedOnline: started.ready,
          serviceFilePath: started.serviceFilePath,
          lingerWarning: started.lingerWarning,
        },
        () => {
          console.log(
            `Started ${BRAND.nodeBin} (${started.backend}, pid=${started.pid ?? "?"}, node=${cfg.nodeId}, hub=${hubWsUrl})${started.ready ? " — online" : " — connecting..."}`,
          );
          console.log(`Logs: ${started.logPath}`);
          if (started.lingerWarning) {
            console.log(`Note: ${started.lingerWarning}`);
          }
        },
      );
    });

  nodeCmd
    .command("status")
    .description(t("cli.cmd.node.status.description"))
    .option(
      "--data-dir <dir>",
      "Local node data directory",
      readBrandEnv("NODE_DATA_DIR") ?? DEFAULT_NODE_DATA_DIR,
    )
    .action(async (opts: { dataDir: string }) => {
      const spec = buildNodeServiceSpec(opts.dataDir);
      const [status, cfg, pidInfo] = await Promise.all([
        getManagedStatus(spec),
        readNodeConfig(opts.dataDir),
        readNodePidFile(opts.dataDir),
      ]);
      const configPath = nodeConfigFilePath(opts.dataDir);
      const mode = cfg?.mode ?? pidInfo?.mode ?? "join";
      const nodeId = cfg?.nodeId ?? pidInfo?.nodeId ?? null;

      if (mode === "serve") {
        const port = cfg?.listenPort ?? pidInfo?.listenPort ?? DEFAULT_NODE_LISTEN_PORT;
        const [liveHealth, liveStatus] = await Promise.all([
          fetchNodeServerHealth(port),
          cfg?.controlToken ? fetchNodeServerControlStatus(port, cfg.controlToken) : null,
        ]);
        const classification = classifyLiveListenerBackend({
          status,
          liveHealth,
          expectedNodeId: nodeId,
        });
        const effectiveRunning = classification.effectiveRunning;
        const effectivePid = status.pid ?? liveHealth?.pid ?? null;
        const appVersion = liveHealth?.appVersion ?? null;
        const versionMismatch = Boolean(
          appVersion &&
            appVersion.replace(/^v/i, "") !== runtimeMeta.currentVersion.replace(/^v/i, ""),
        );
        const orphanedListener = classification.orphanedListener;
        printOutput(
          {
            running: effectiveRunning,
            mode: "serve",
            backend: classification.backend,
            pid: effectivePid,
            appVersion,
            cliVersion: runtimeMeta.currentVersion,
            versionMismatch,
            orphanedListener,
            ...(classification.ownershipUnverified ? { ownershipUnverified: true } : {}),
            autostart: status.autostart,
            configured: Boolean(cfg),
            nodeId,
            name: cfg?.name ?? pidInfo?.name ?? null,
            listenHost: cfg?.listenHost ?? pidInfo?.listenHost ?? "0.0.0.0",
            listenPort: port,
            advertiseUrl:
              liveStatus?.advertiseUrl ?? cfg?.advertiseUrl ?? pidInfo?.advertiseUrl ?? null,
            paired: liveStatus?.paired ?? liveHealth?.paired ?? Boolean(cfg?.pairing),
            connected: liveStatus?.connected ?? liveHealth?.connected ?? false,
            configPath,
            logPath: status.logPath,
            serviceFilePath: status.serviceFilePath,
            lingerWarning: status.lingerWarning,
          },
          () => {
            if (effectiveRunning) {
              const backendLabel = orphanedListener
                ? "untracked/orphaned"
                : classification.ownershipUnverified
                  ? `${classification.backend}, ownership unverified`
                  : classification.backend;
              console.log(
                `${BRAND.nodeBin} server is running (${backendLabel}, pid=${effectivePid ?? "?"}${status.autostart ? ", autostart=on" : ""})`,
              );
              if (appVersion) {
                console.log(
                  `Version: v${appVersion}${versionMismatch ? ` (installed CLI is v${runtimeMeta.currentVersion} — run '${BRAND.cli} node restart')` : ""}`,
                );
              }
              console.log(
                `Listen:  ${liveStatus?.advertiseUrl ?? cfg?.advertiseUrl ?? `port ${port}`}`,
              );
              console.log(
                `Hub:     ${liveStatus?.connected || liveHealth?.connected ? "connected" : liveStatus?.paired || liveHealth?.paired || cfg?.pairing ? "paired (waiting for hub)" : `unpaired — run '${BRAND.cli} node pair'`}`,
              );
              console.log(`Logs:    ${status.logPath}`);
              if (status.lingerWarning) {
                console.log(`Note:    ${status.lingerWarning}`);
              }
            } else if (cfg) {
              console.log(
                `${BRAND.nodeBin} server is stopped (${cfg.nodeId}, port ${port}). Run '${BRAND.cli} node start' to resume.`,
              );
            } else {
              console.log(
                `${BRAND.nodeBin} is not configured. Run '${BRAND.cli} node serve' or '${BRAND.cli} node join <hubUrl>'.`,
              );
            }
          },
        );
        return;
      }

      const hubWsUrl = cfg?.hubWsUrl ?? pidInfo?.hubWsUrl ?? null;
      const hubOnline =
        status.running && hubWsUrl && nodeId
          ? await isNodeOnlineOnHub(wsUrlToHttpBase(hubWsUrl), nodeId, cfg?.authToken)
          : null;

      printOutput(
        {
          running: status.running,
          mode: "join",
          backend: status.backend,
          pid: status.pid,
          autostart: status.autostart,
          configured: Boolean(cfg),
          nodeId,
          name: cfg?.name ?? pidInfo?.name ?? null,
          hubWsUrl,
          hubOnline,
          hasAuthToken: Boolean(cfg?.authToken),
          configPath,
          logPath: status.logPath,
          serviceFilePath: status.serviceFilePath,
          lingerWarning: status.lingerWarning,
        },
        () => {
          if (status.running) {
            console.log(
              `${BRAND.nodeBin} is running (${status.backend}, pid=${status.pid ?? "?"}${status.autostart ? ", autostart=on" : ""})`,
            );
            if (nodeId && hubWsUrl) {
              console.log(
                `Node:   ${nodeId} -> ${hubWsUrl}${hubOnline === true ? " (online on hub)" : hubOnline === false ? " (connecting)" : ""}`,
              );
            }
            console.log(`Logs:   ${status.logPath}`);
            if (status.lingerWarning) {
              console.log(`Note:   ${status.lingerWarning}`);
            }
          } else if (cfg) {
            console.log(
              `${BRAND.nodeBin} is stopped (configured for ${cfg.nodeId} -> ${cfg.hubWsUrl}). Run '${BRAND.cli} node start' to reconnect.`,
            );
          } else {
            console.log(
              "vael-node is not configured. Run 'vael node serve' or 'vael node join <hubUrl>'.",
            );
          }
        },
      );
    });

  nodeCmd
    .command("stop")
    .description(t("cli.cmd.node.stop.description"))
    .option("--drain", "Drain active runs gracefully (SIGUSR1) before exiting", false)
    .option(
      "--data-dir <dir>",
      "Local node data directory",
      readBrandEnv("NODE_DATA_DIR") ?? DEFAULT_NODE_DATA_DIR,
    )
    .action(async (opts: { drain: boolean; dataDir: string }) => {
      const spec = buildNodeServiceSpec(opts.dataDir);
      const res = await stopManagedProcess(spec, { drain: opts.drain });
      printOutput(res, () => {
        if (res.drained) {
          console.log(
            `Sent drain signal (SIGUSR1) to ${BRAND.nodeBin} (${res.backend}); it will exit once active runs finish.`,
          );
        } else {
          console.log(
            res.stopped
              ? `Stopped ${BRAND.nodeBin} (${res.backend}).`
              : `${BRAND.nodeBin} is not running.`,
          );
        }
      });
    });

  nodeCmd
    .command("restart")
    .description(t("cli.cmd.node.restart.description"))
    .option(
      "--data-dir <dir>",
      "Local node data directory",
      readBrandEnv("NODE_DATA_DIR") ?? DEFAULT_NODE_DATA_DIR,
    )
    .option(
      "--wait-idle",
      "Enter draining mode and wait for active runs to finish before restarting",
      false,
    )
    .option(
      "--timeout <seconds>",
      "Maximum seconds to wait for idle when --wait-idle is set",
      "1800",
    )
    .action(async (opts: { dataDir: string; waitIdle: boolean; timeout: string }) => {
      const cfg = await readNodeConfig(opts.dataDir);
      if (!cfg) {
        throw new Error(
          `No saved node config found at ${nodeConfigFilePath(opts.dataDir)}. Run '${BRAND.cli} node serve' or '${BRAND.cli} node join <hubUrl>' first.`,
        );
      }
      const spec = buildNodeServiceSpec(opts.dataDir);
      const prevStatus = await getManagedStatus(spec);
      const servePort = cfg.listenPort ?? DEFAULT_NODE_LISTEN_PORT;
      const jsonMode = Boolean(program.opts<{ json?: boolean }>().json);

      if (opts.waitIdle) {
        await drainLocalServiceUntilIdle({
          kind: "node",
          label: BRAND.nodeBin,
          dataDir: opts.dataDir,
          timeoutSec: Number(opts.timeout) || 1800,
          onProgress: (activeRuns) => {
            if (!jsonMode) {
              console.log(
                `Draining ${BRAND.nodeBin}: waiting for ${activeRuns} active run(s) to finish before restart...`,
              );
            }
          },
          fallbackActiveRuns:
            cfg.mode === "serve" && cfg.controlToken
              ? async () => {
                  const st = await fetchNodeServerControlStatus(servePort, cfg.controlToken ?? "");
                  return st ? st.activeRuns : null;
                }
              : undefined,
        });
      }

      const expectedVersion = runtimeMeta.currentVersion;
      const previousPid = prevStatus.pid;
      const waitReady =
        cfg.mode === "serve"
          ? () =>
              isNodeServerHealthy(servePort, {
                expectedNodeId: cfg.nodeId,
                expectedVersion,
                previousPid,
              })
          : cfg.hubWsUrl
            ? () =>
                isNodeOnlineOnHub(wsUrlToHttpBase(cfg.hubWsUrl ?? ""), cfg.nodeId, cfg.authToken, {
                  expectedVersion,
                })
            : undefined;
      const res = await restartManagedProcess(spec, { waitReady });
      if (cfg.mode === "serve" && !res.ready) {
        const finalHealth = await fetchNodeServerHealth(servePort);
        assertPostRestartHealth({
          serviceLabel: BRAND.nodeBin,
          ready: res.ready,
          evaluation: evaluateNodeServerReadiness(finalHealth, {
            port: servePort,
            expectedNodeId: cfg.nodeId,
            expectedVersion,
            previousPid,
          }),
          newPid: res.pid,
          isNewPidAlive: Boolean(res.pid && isProcessAlive(res.pid)),
          logPath: res.logPath,
          expectedVersion,
        });
      } else if (cfg.mode === "join" && !res.ready) {
        assertPostRestartHealth({
          serviceLabel: BRAND.nodeBin,
          ready: res.ready,
          evaluation: { status: "waiting" },
          newPid: res.pid,
          isNewPidAlive: Boolean(res.pid && isProcessAlive(res.pid)),
          logPath: res.logPath,
          expectedVersion,
        });
      }
      printOutput({ restarted: true, appVersion: expectedVersion, ...res }, () => {
        console.log(
          `Restarted ${BRAND.nodeBin} (${res.backend}, pid=${res.pid ?? "?"}, v${expectedVersion})${res.ready ? " — ready" : " — starting..."}`,
        );
      });
    });

  nodeCmd
    .command("logs")
    .description(t("cli.cmd.node.logs.description"))
    .option("-n, --lines <n>", "Number of trailing lines to print", "80")
    .option("-f, --follow", "Stream log output continuously", false)
    .option("--pretty", "Format JSON log lines for human reading (default on TTY)")
    .option("--raw", "Print raw NDJSON log lines without formatting", false)
    .option("--level <level>", "Filter by minimum log level (trace|debug|info|warn|error|fatal)")
    .option("--grep <text>", "Filter log lines containing text (case-insensitive)")
    .option(
      "--data-dir <dir>",
      "Local node data directory",
      readBrandEnv("NODE_DATA_DIR") ?? DEFAULT_NODE_DATA_DIR,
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
        const spec = buildNodeServiceSpec(opts.dataDir);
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

  nodeCmd
    .command("leave")
    .description(t("cli.cmd.node.leave.description"))
    .option(
      "--data-dir <dir>",
      "Local node data directory",
      readBrandEnv("NODE_DATA_DIR") ?? DEFAULT_NODE_DATA_DIR,
    )
    .action(async (opts: { dataDir: string }) => {
      const spec = buildNodeServiceSpec(opts.dataDir);
      const cleaned = await cleanupManagedService(spec);
      await removeNodeConfig(opts.dataDir);
      printOutput(
        {
          left: true,
          stopped: cleaned.stopped,
          removedServiceFile: cleaned.removedServiceFile,
        },
        () => {
          console.log(
            `Removed local node pairing (${nodeConfigFilePath(opts.dataDir)})${cleaned.stopped ? ` and stopped ${BRAND.nodeBin}` : ""}.`,
          );
          if (cleaned.removedServiceFile) {
            console.log(`Removed OS service unit: ${cleaned.removedServiceFile}`);
          }
        },
      );
    });
}
