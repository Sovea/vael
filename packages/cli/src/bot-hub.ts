import os from "node:os";
import path from "node:path";
import { isPidAlive, readDaemonPidFile, readPersistedDaemonAuthToken } from "@vael/daemon";
import { BRAND, readBrandEnv } from "@vael/shared";
import type { Command } from "commander";
import { VaelHttpClient } from "./client.js";
import { fetchDaemonHealth } from "./runtime/health.js";

// Rebuild a loopback origin from the live PID file. Never trust its URL as a token destination.
function localOrigin(host: string, port: number, url: string): string | undefined {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return;
  const scheme = url === `https://${host}:${port}` ? "https" : "http";
  if (host === "::1" || host === "[::1]") return `${scheme}://[::1]:${port}`;
  if (["127.0.0.1", "0.0.0.0", "localhost", "::", "[::]"].includes(host))
    return `${scheme}://127.0.0.1:${port}`;
}

export async function botOrigin(program: Command) {
  const { hubOrigin } = await import("@vael/bot");
  const dataDir = readBrandEnv("DATA_DIR")?.trim() || path.join(os.homedir(), BRAND.dataDirName);
  const configured =
    program.getOptionValueSource("url") === "cli" || Boolean(readBrandEnv("URL")?.trim());
  const { url } = program.opts<{ url: string }>();
  const pid = await readDaemonPidFile(dataDir);
  const local = pid && isPidAlive(pid.pid) ? localOrigin(pid.host, pid.port, pid.url) : undefined;
  const origin = hubOrigin(configured ? url : (local ?? url));
  if (pid && origin === local) {
    const health = await fetchDaemonHealth(origin, { redirect: "error" });
    if (health?.ok && health.pid === pid.pid) return { origin, localDir: dataDir };
    if (!configured) {
      throw new Error(
        `Cannot verify ${BRAND.daemonBin} at ${origin}. Check '${BRAND.cli} daemon status' or set --url explicitly.`,
      );
    }
  }
  return { origin };
}

export async function botAdmin(program: Command) {
  const { origin, localDir } = await botOrigin(program);
  let token = program.opts<{ token?: string }>().token?.trim();
  // A run-scoped shell or foreground gateway must never pick up ambient administrator access.
  if (
    !token &&
    localDir &&
    !readBrandEnv("RUN_TOKEN") &&
    program.getOptionValueSource("token") !== "cli"
  ) {
    token = (await readPersistedDaemonAuthToken(localDir))?.token;
  }
  const client = new VaelHttpClient({
    baseUrl: origin,
    authToken: token,
    redirect: "error",
    timeoutMs: 30000,
  });
  // Do this before creating a token file or requesting a platform secret.
  const status = await client
    .request<{ authRequired: boolean; authenticated: boolean }>("GET", "/api/auth/status")
    .catch(() => {
      throw new Error(
        `Cannot verify authentication at ${origin}. Check '${BRAND.cli} daemon status' and --url.`,
      );
    });
  if (status.authRequired !== true)
    throw new Error(
      `Bot management requires authentication. Enable bearer authentication on ${origin} first.`,
    );
  if (!token || status.authenticated !== true) {
    throw new Error(
      `[UNAUTHORIZED] ${token ? "Invalid" : "Missing"} administrator token for ${origin}. Check --url and ${BRAND.envPrefix}AUTH_TOKEN.`,
    );
  }
  return { origin, client };
}
