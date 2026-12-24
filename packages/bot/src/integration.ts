import {
  INTEGRATION_API,
  IntegrationClientSchema,
  type IntegrationCommand,
  IntegrationCommandSchema,
  IntegrationEventPageSchema,
  IntegrationReceiptSchema,
} from "@vael/shared";
import { z } from "zod";
import { HubError, type Integration } from "./channel.js";

export function hubOrigin(baseUrl: string) {
  const url = new URL(baseUrl);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    (url.protocol !== "https:" && !(loopback && url.protocol === "http:"))
  ) {
    throw new Error("Use an HTTPS Hub origin or a loopback HTTP origin.");
  }
  return url.origin;
}

export async function connectHub(
  baseUrl: string,
  token: string,
  identityOrigin?: string,
): Promise<Integration> {
  const origin = hubOrigin(baseUrl);
  async function request(path: string, body?: string | FormData) {
    const headers = new Headers({ Authorization: `Bearer ${token}` });
    if (typeof body === "string") headers.set("Content-Type", "application/json");
    const response = await fetch(origin + INTEGRATION_API + path, {
      method: body === undefined ? "GET" : "POST",
      headers,
      body,
      signal: AbortSignal.timeout(30000),
      redirect: "error",
    });
    if (!response.ok) {
      const detail = (await response.json().catch(() => null)) as {
        error?: { details?: { reason?: string } };
      } | null;
      const reason = detail?.error?.details?.reason;
      throw new HubError(response.status, typeof reason === "string" ? reason : undefined);
    }
    return response.json();
  }
  const { client } = z.object({ client: IntegrationClientSchema }).parse(await request("/me"));
  if (client.revokedAt !== null) throw new HubError(401);
  return {
    // A local daemon can move ports. This value identifies the original SQLite
    // checkpoint only. Every network request must use the current Hub origin.
    identity: JSON.stringify([
      identityOrigin ? hubOrigin(identityOrigin) : origin,
      client.id,
      client.createdAt,
    ]),
    async execute(command: IntegrationCommand) {
      return IntegrationReceiptSchema.parse(
        await request("/commands", JSON.stringify(IntegrationCommandSchema.parse(command))),
      );
    },
    async poll(after, live, watch) {
      const query = new URLSearchParams({ after: String(after), deleted: "1", activity: "1" });
      if (live) query.set("live", "1");
      if (live && watch !== undefined) query.set("watch", watch);
      return IntegrationEventPageSchema.parse(await request(`/events?${query}`));
    },
    async upload(actorId, file, name) {
      const body = new FormData();
      body.append("file", file, name);
      return z
        .object({ id: z.string().min(1) })
        .parse(await request(`/attachments?actorId=${encodeURIComponent(actorId)}`, body)).id;
    },
  };
}
