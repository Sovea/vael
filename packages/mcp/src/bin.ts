#!/usr/bin/env node
import { runVaelMcpStdio } from "./server.js";

function parseArgs(argv: string[]): { hubUrl: string; runToken: string } {
  let hubUrl = process.env.VAEL_HUB_URL ?? "http://127.0.0.1:7420";
  let runToken = process.env.VAEL_RUN_TOKEN ?? "";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--hub-url" && next) {
      hubUrl = next;
      i += 1;
    } else if (arg === "--run-token" && next) {
      runToken = next;
      i += 1;
    }
  }

  if (!runToken) {
    throw new Error("VAEL_RUN_TOKEN or --run-token is required for vael-mcp");
  }
  return { hubUrl, runToken };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  await runVaelMcpStdio(opts);
}

main().catch((err) => {
  process.stderr.write(`vael-mcp error: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
