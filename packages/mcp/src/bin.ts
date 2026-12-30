#!/usr/bin/env node
import { BRAND, defaultHubUrl, readBrandEnv } from "@vael/shared";
import { runVaelMcpStdio } from "./server.js";

function parseArgs(argv: string[]): { hubUrl: string; runToken?: string; runTokenFile?: string } {
  let hubUrl = readBrandEnv("HUB_URL") ?? defaultHubUrl();
  let runToken = readBrandEnv("RUN_TOKEN") ?? "";
  let runTokenFile = readBrandEnv("RUN_TOKEN_FILE") ?? "";

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--hub-url" && next) {
      hubUrl = next;
      i += 1;
    } else if (arg === "--run-token" && next) {
      runToken = next;
      i += 1;
    } else if (arg === "--run-token-file" && next) {
      runTokenFile = next;
      i += 1;
    }
  }

  if (!runToken && !runTokenFile) {
    throw new Error(
      `${BRAND.envPrefix}RUN_TOKEN, --run-token, or --run-token-file is required for ${BRAND.cli}-mcp`,
    );
  }
  return {
    hubUrl,
    ...(runToken ? { runToken } : {}),
    ...(runTokenFile ? { runTokenFile } : {}),
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  await runVaelMcpStdio(opts);
}

main().catch((err) => {
  process.stderr.write(
    `${BRAND.cli}-mcp error: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  process.exit(1);
});
