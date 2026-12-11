#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { VaelControlPlane } from "./control-plane.js";
import {
  removeDaemonPidFile,
  resolveDaemonAuthToken,
  writeDaemonPidFile,
} from "./runtime-security.js";
import { VaelServer } from "./server.js";

function parseArgs(argv: string[]): {
  host: string;
  port: number;
  dataDir: string;
  authToken?: string;
  allowInsecureNoAuth: boolean;
  noLocalNode: boolean;
  reattachGraceMs?: number;
} {
  let host = process.env.VAEL_HOST ?? "127.0.0.1";
  let port = Number(process.env.VAEL_PORT ?? "7420");
  let dataDir = process.env.VAEL_DATA_DIR ?? path.join(os.homedir(), ".vael");
  let authToken = process.env.VAEL_AUTH_TOKEN;
  let allowInsecureNoAuth = false;
  let noLocalNode = process.env.VAEL_NO_LOCAL_NODE === "1";
  let reattachGraceMs = process.env.VAEL_REATTACH_GRACE_MS
    ? Number(process.env.VAEL_REATTACH_GRACE_MS)
    : undefined;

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
    } else if (arg === "--allow-insecure-no-auth") {
      allowInsecureNoAuth = true;
    } else if (arg === "--no-local-node") {
      noLocalNode = true;
    } else if (arg === "--reattach-grace-ms" && next) {
      reattachGraceMs = Number(next);
      i += 1;
    }
  }

  return { host, port, dataDir, authToken, allowInsecureNoAuth, noLocalNode, reattachGraceMs };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const logger = pino({
    name: "vaeld",
    level: process.env.VAEL_LOG_LEVEL ?? "info",
  });

  const auth = await resolveDaemonAuthToken({
    host: opts.host,
    dataDir: opts.dataDir,
    explicitToken: opts.authToken,
    allowInsecureNoAuth: opts.allowInsecureNoAuth,
  });

  const controlPlane = new VaelControlPlane({
    dataDir: opts.dataDir,
    disableLocalNode: opts.noLocalNode,
    reattachGraceMs:
      opts.reattachGraceMs && Number.isFinite(opts.reattachGraceMs)
        ? opts.reattachGraceMs
        : undefined,
    logger,
  });
  const server = new VaelServer(controlPlane, {
    host: opts.host,
    port: opts.port,
    authToken: auth.token,
  });

  const bound = await server.start();
  await writeDaemonPidFile(opts.dataDir, {
    pid: process.pid,
    host: bound.host,
    port: bound.port,
    url: bound.url,
    startedAt: Date.now(),
  });

  logger.info(
    {
      url: bound.url,
      wsUrl: bound.wsUrl,
      dataDir: opts.dataDir,
      mode: opts.noLocalNode ? "hub-only" : "embedded",
      authSource: auth.source,
    },
    "vaeld started",
  );
  if (auth.source === "generated" || auth.source === "persisted") {
    console.log(
      `[vaeld security] Non-loopback host (${opts.host}) protected with bearer token (${auth.source}): ${auth.token}`,
    );
    if (auth.tokenFilePath) {
      console.log(`[vaeld security] Token file: ${auth.tokenFilePath}`);
    }
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "Shutting down vaeld");
    await removeDaemonPidFile(opts.dataDir, process.pid);
    await server.stop();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

void main();
