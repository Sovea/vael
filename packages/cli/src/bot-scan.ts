import { setTimeout as sleep } from "node:timers/promises";
import { BOT_API, type BotScan, BRAND, IntegrationIdSchema } from "@vael/shared";
import { renderUnicodeCompact } from "uqr";
import type { VaelHttpClient } from "./client.js";

const endpoint = `${BOT_API}/scan`;

function displayChallenge(scan: Extract<BotScan, { status: "waiting" }>) {
  // The verification URL is a temporary credential. Keep it out of stdout, errors and remote services.
  const code = renderUnicodeCompact(scan.verificationUrl, { border: 4 });
  const expiry = new Date(scan.expiresAt).toLocaleTimeString();
  process.stderr.write(
    `Scan with DingTalk before ${expiry}. Press Ctrl+C to cancel.\n\x1b[97;40m${code}\x1b[0m\n`,
  );
}

export async function scanDingTalk(client: VaelHttpClient) {
  const abort = new AbortController();
  const cancel = () => abort.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  let path: string | undefined;
  let expired = false;
  try {
    process.stderr.write("Requesting a DingTalk registration code…\n");
    let scan = await client.request<BotScan>("POST", endpoint);
    path = `${endpoint}/${IntegrationIdSchema.parse(scan.id)}`;
    let shown: string | undefined;
    while (!abort.signal.aborted && (scan.status === "starting" || scan.status === "waiting")) {
      if (scan.status === "waiting" && scan.verificationUrl !== shown) {
        displayChallenge(scan);
        shown = scan.verificationUrl;
      }
      await sleep(2000, undefined, { signal: abort.signal });
      scan = await client.request<BotScan>("GET", path);
    }
    if (!abort.signal.aborted && scan.status === "connected") return scan.connection;
    expired = scan.status === "expired";
  } catch {
    // A malformed registration response may contain the verification URL.
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
    if (abort.signal.aborted && path) await client.request("DELETE", path).catch(() => {});
  }
  if (abort.signal.aborted) throw new Error("DingTalk registration cancelled.");
  if (expired) throw new Error("The QR code expired. Start a new connection to try again.");
  throw new Error(
    `DingTalk registration failed. Check '${BRAND.cli} bot status' or connect an existing application with --client-id.`,
  );
}
