#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { VaelNodeWsClient } from "./remote-client.js";

interface NodeCliOptions {
  hubWsUrl: string;
  nodeId: string;
  name: string;
  dataDir: string;
  authToken?: string;
  tags: string[];
  enableMockAgent: boolean;
}

function parseArgs(argv: string[]): NodeCliOptions {
  const defaultHost = process.env.VAEL_HOST ?? "127.0.0.1";
  const defaultPort = process.env.VAEL_PORT ?? "7420";
  let hubWsUrl = process.env.VAEL_HUB_WS_URL ?? `ws://${defaultHost}:${defaultPort}/ws/node`;
  let nodeId = process.env.VAEL_NODE_ID ?? "node_local";
  let name = process.env.VAEL_NODE_NAME ?? os.hostname();
  let dataDir = process.env.VAEL_DATA_DIR ?? path.join(os.homedir(), ".vael");
  let authToken = process.env.VAEL_AUTH_TOKEN;
  let tags = (process.env.VAEL_NODE_TAGS ?? "local")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  let enableMockAgent = process.env.VAEL_ENABLE_MOCK_AGENT === "1";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if ((arg === "--hub-url" || arg === "--hub-ws-url") && next) {
      hubWsUrl = next.replace(/^http:\/\//i, "ws://").replace(/^https:\/\//i, "wss://");
      if (!hubWsUrl.endsWith("/ws/node")) {
        hubWsUrl = `${hubWsUrl.replace(/\/+$/, "")}/ws/node`;
      }
      i += 1;
    } else if (arg === "--node-id" && next) {
      nodeId = next;
      i += 1;
    } else if (arg === "--name" && next) {
      name = next;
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

  return { hubWsUrl, nodeId, name, dataDir, authToken, tags, enableMockAgent };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const logger = pino({
    name: "vael-node",
    level: process.env.VAEL_LOG_LEVEL ?? "info",
  });

  let shuttingDown = false;
  const client = new VaelNodeWsClient({
    nodeId: opts.nodeId,
    name: opts.name,
    dataDir: opts.dataDir,
    hubWsUrl: opts.hubWsUrl,
    authToken: opts.authToken,
    tags: opts.tags,
    enableMockAgent: opts.enableMockAgent,
    autoReconnect: true,
    keepProcessAlive: true,
    onDrainComplete: () => {
      logger.info({ nodeId: opts.nodeId }, "vael-node drain complete; exiting cleanly");
      process.exit(0);
    },
  });

  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(
      { signal, nodeId: opts.nodeId, activeRuns: client.getActiveRunCount() },
      "Shutting down vael-node",
    );
    await client.disconnect();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGUSR1", () => {
    const res = client.requestDrain(true);
    logger.info(
      { nodeId: opts.nodeId, activeRuns: res.activeRuns, exiting: res.exiting },
      "vael-node entered drain mode via SIGUSR1",
    );
  });

  logger.info(
    {
      nodeId: opts.nodeId,
      name: opts.name,
      hubWsUrl: opts.hubWsUrl,
      dataDir: opts.dataDir,
    },
    "vael-node starting",
  );

  // Initial connect retry loop (handles concurrent systemd boot with vaeld)
  let attempt = 0;
  while (!shuttingDown) {
    attempt += 1;
    try {
      await client.connect();
      logger.info({ nodeId: opts.nodeId, hubWsUrl: opts.hubWsUrl }, "vael-node connected to hub");
      return;
    } catch (err) {
      const delayMs = Math.min(5_000, 500 * attempt);
      logger.warn(
        {
          attempt,
          delayMs,
          error: err instanceof Error ? err.message : String(err),
        },
        "Failed to connect to vaeld hub; retrying",
      );
      await sleep(delayMs);
    }
  }
}

void main();
