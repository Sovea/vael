#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import { VaelError } from "@vael/shared";
import pino from "pino";
import { readNodeConfig, removeNodePidFile, writeNodePidFile } from "./node-runtime.js";
import { VaelNodeWsClient } from "./remote-client.js";

interface NodeCliOptions {
  hubWsUrl?: string;
  nodeId?: string;
  name?: string;
  sshHost?: string | null;
  dataDir: string;
  authToken?: string;
  tags?: string[];
  enableMockAgent: boolean;
}

function normalizeHubWsUrl(raw: string): string {
  const converted = raw.replace(/^http:\/\//i, "ws://").replace(/^https:\/\//i, "wss://");
  if (converted.endsWith("/ws/node")) return converted;
  return `${converted.replace(/\/+$/, "")}/ws/node`;
}

function parseArgs(argv: string[]): NodeCliOptions {
  let hubWsUrl = process.env.VAEL_HUB_WS_URL;
  let nodeId = process.env.VAEL_NODE_ID;
  let name = process.env.VAEL_NODE_NAME;
  let sshHost: string | null | undefined = process.env.VAEL_NODE_SSH_HOST;
  let dataDir =
    process.env.VAEL_NODE_DATA_DIR ?? process.env.VAEL_DATA_DIR ?? path.join(os.homedir(), ".vael");
  let authToken = process.env.VAEL_AUTH_TOKEN;
  let tags = process.env.VAEL_NODE_TAGS
    ? process.env.VAEL_NODE_TAGS.split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : undefined;
  let enableMockAgent = process.env.VAEL_ENABLE_MOCK_AGENT === "1";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if ((arg === "--hub-url" || arg === "--hub-ws-url") && next) {
      hubWsUrl = normalizeHubWsUrl(next);
      i += 1;
    } else if (arg === "--node-id" && next) {
      nodeId = next;
      i += 1;
    } else if (arg === "--name" && next) {
      name = next;
      i += 1;
    } else if (arg === "--ssh-host" && next) {
      sshHost = next;
      i += 1;
    } else if (arg === "--data-dir" && next) {
      dataDir = next;
      i += 1;
    } else if (arg === "--token" && next) {
      authToken = next;
      i += 1;
    } else if (arg === "--tags" && next) {
      tags = next
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      i += 1;
    } else if (arg === "--enable-mock-agent") {
      enableMockAgent = true;
    }
  }

  return { hubWsUrl, nodeId, name, sshHost, dataDir, authToken, tags, enableMockAgent };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
  const cli = parseArgs(process.argv.slice(2));
  const persisted = await readNodeConfig(cli.dataDir);
  const defaultHost = process.env.VAEL_HOST ?? "127.0.0.1";
  const defaultPort = process.env.VAEL_PORT ?? "7420";

  const resolvedHubWsUrl =
    cli.hubWsUrl ?? persisted?.hubWsUrl ?? `ws://${defaultHost}:${defaultPort}/ws/node`;
  const resolvedNodeId = cli.nodeId ?? persisted?.nodeId ?? "node_local";
  const resolvedName = cli.name ?? persisted?.name ?? os.hostname();
  const resolvedSshHost = cli.sshHost !== undefined ? cli.sshHost : (persisted?.sshHost ?? null);
  const resolvedTags = cli.tags ?? persisted?.tags ?? ["local"];
  const resolvedAuthToken = cli.authToken ?? persisted?.authToken;

  const logger = pino({
    name: "vael-node",
    level: process.env.VAEL_LOG_LEVEL ?? "info",
  });

  await writeNodePidFile(cli.dataDir, {
    pid: process.pid,
    nodeId: resolvedNodeId,
    name: resolvedName,
    hubWsUrl: resolvedHubWsUrl,
    dataDir: path.resolve(cli.dataDir),
    startedAt: Date.now(),
  });

  let shuttingDown = false;
  const client = new VaelNodeWsClient({
    nodeId: resolvedNodeId,
    name: resolvedName,
    dataDir: cli.dataDir,
    sshHost: resolvedSshHost,
    hubWsUrl: resolvedHubWsUrl,
    authToken: resolvedAuthToken,
    tags: resolvedTags,
    enableMockAgent: cli.enableMockAgent,
    autoReconnect: true,
    keepProcessAlive: true,
    onDrainComplete: () => {
      logger.info({ nodeId: resolvedNodeId }, "vael-node drain complete; exiting cleanly");
      void removeNodePidFile(cli.dataDir, process.pid).finally(() => process.exit(0));
    },
  });

  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(
      { signal, nodeId: resolvedNodeId, activeRuns: client.getActiveRunCount() },
      "Shutting down vael-node",
    );
    await client.disconnect();
    await removeNodePidFile(cli.dataDir, process.pid);
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGUSR1", () => {
    const res = client.requestDrain(true);
    logger.info(
      { nodeId: resolvedNodeId, activeRuns: res.activeRuns, exiting: res.exiting },
      "vael-node entered drain mode via SIGUSR1",
    );
  });

  logger.info(
    {
      nodeId: resolvedNodeId,
      name: resolvedName,
      hubWsUrl: resolvedHubWsUrl,
      dataDir: cli.dataDir,
      configSource: persisted ? "node.json" : "cli/env",
    },
    "vael-node starting",
  );

  // Initial connect retry loop (handles concurrent systemd boot with vaeld)
  let attempt = 0;
  while (!shuttingDown) {
    attempt += 1;
    try {
      await client.connect();
      logger.info(
        { nodeId: resolvedNodeId, hubWsUrl: resolvedHubWsUrl },
        "vael-node connected to hub",
      );
      return;
    } catch (err) {
      const isAuthErr = err instanceof VaelError && err.code === "UNAUTHORIZED";
      const delayMs = isAuthErr ? 10_000 : Math.min(5_000, 500 * attempt);
      logger.warn(
        {
          attempt,
          delayMs,
          error: err instanceof Error ? err.message : String(err),
          ...(isAuthErr
            ? {
                hint: "Run 'vael node join <hubUrl> --token <token>' to update saved credentials.",
              }
            : {}),
        },
        isAuthErr
          ? "Hub rejected bearer token (HTTP 401); retrying"
          : "Failed to connect to vaeld hub; retrying",
      );
      await sleep(delayMs);
    }
  }
}

void main();
