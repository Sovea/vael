#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { VaelControlPlane } from "./control-plane.js";
import { VaelServer } from "./server.js";

function parseArgs(argv: string[]): {
  host: string;
  port: number;
  dataDir: string;
  authToken?: string;
} {
  let host = process.env.VAEL_HOST ?? "127.0.0.1";
  let port = Number(process.env.VAEL_PORT ?? "7420");
  let dataDir = process.env.VAEL_DATA_DIR ?? path.join(os.homedir(), ".vael");
  let authToken = process.env.VAEL_AUTH_TOKEN;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--host" && next) {
      host = next;
      i += 1;
    } else if (arg === "--port" && next) {
      port = Number(next);
      i += 1;
    } else if (arg === "--data-dir" && next) {
      dataDir = next;
      i += 1;
    } else if (arg === "--token" && next) {
      authToken = next;
      i += 1;
    }
  }

  return { host, port, dataDir, authToken };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const logger = pino({
    name: "vaeld",
    level: process.env.VAEL_LOG_LEVEL ?? "info",
  });

  const controlPlane = new VaelControlPlane({
    dataDir: opts.dataDir,
    logger,
  });
  const server = new VaelServer(controlPlane, {
    host: opts.host,
    port: opts.port,
    authToken: opts.authToken,
  });

  const bound = await server.start();
  logger.info({ url: bound.url, wsUrl: bound.wsUrl, dataDir: opts.dataDir }, "vaeld started");

  const shutdown = async (signal: string) => {
    logger.info({ signal }, "Shutting down vaeld");
    await server.stop();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

void main();
