import { setTimeout as sleep } from "node:timers/promises";
import type { BotWorkerEvent } from "@vael/shared";
import { z } from "zod";

// The source is assigned by DingTalk. It must be supplied by this deployment.
// Only the verification URI crosses the public API. Device codes stay in this worker.
const value = z.string().trim().min(1);
const success = z.object({ errcode: z.literal(0) });
const challenge = success.extend({
  device_code: value,
  verification_uri_complete: value.max(1536).refine((link) => {
    const url = URL.parse(link);
    return (
      url &&
      !url.username &&
      !url.password &&
      !url.port &&
      ((url.protocol === "https:" &&
        (url.hostname === "dingtalk.com" || url.hostname.endsWith(".dingtalk.com"))) ||
        (url.protocol === "dingtalk:" && url.hostname === "dingtalkclient"))
    );
  }),
  expires_in: z.coerce.number().int().positive().default(180),
  interval: z.coerce.number().int().positive().default(3),
});
const response = success.extend({ status: z.enum(["SUCCESS", "WAITING", "FAIL", "EXPIRED"]) });

async function exchange(step: "init" | "begin" | "poll", body: Record<string, string>) {
  const reply = await fetch(`https://oapi.dingtalk.com/app/registration/${step}`, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!reply.ok) throw new Error("DingTalk registration failed.");
  return reply.json() as Promise<unknown>;
}
export async function registerDingTalk(source: string, emit: (event: BotWorkerEvent) => void) {
  const { nonce } = success.extend({ nonce: value }).parse(await exchange("init", { source }));
  const session = challenge.parse(await exchange("begin", { nonce }));
  const expiresAt = Date.now() + 1000 * Math.min(180, session.expires_in);
  emit({ type: "registration", verificationUrl: session.verification_uri_complete, expiresAt });
  while (Date.now() < expiresAt) {
    await sleep(Math.min(session.interval * 1000, expiresAt - Date.now()));
    if (Date.now() >= expiresAt) break;
    const raw = await exchange("poll", { device_code: session.device_code });
    const { status } = response.parse(raw);
    if (status === "EXPIRED") break;
    if (status === "FAIL") return emit({ type: "registrationEnded", status: "failed" });
    if (status === "SUCCESS") {
      const app = z.object({ client_id: value.max(512), client_secret: value.max(512) }).parse(raw);
      return emit({ type: "registered", clientId: app.client_id, clientSecret: app.client_secret });
    }
  }
  emit({ type: "registrationEnded", status: "expired" });
}
