import { X509Certificate } from "node:crypto";
import https from "node:https";
import { Readable } from "node:stream";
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

// A managed worker always uses a numeric loopback address. The Hub certificate
// may only name its LAN host, so verify the exact leaf supplied via private IPC.
async function fetchManagedHub(request: Request, certificate: string): Promise<Response> {
  const url = new URL(request.url);
  if (url.protocol !== "https:" || !["127.0.0.1", "[::1]"].includes(url.hostname)) {
    throw new Error("Managed HTTPS requires a loopback address.");
  }
  const leaf = new X509Certificate(certificate);
  return new Promise((resolve, reject) => {
    const outgoing = https.request(
      url,
      {
        agent: false,
        method: request.method,
        headers: Object.fromEntries(request.headers),
        signal: request.signal,
        rejectUnauthorized: true,
        ca: leaf.toString(),
        allowPartialTrustChain: true,
        checkServerIdentity: (_, peer) =>
          leaf.raw.equals(peer.raw) ? undefined : new Error("Hub certificate mismatch"),
      },
      (res) => {
        const status = res.statusCode ?? 500;
        if (status >= 300 && status < 400) {
          res.resume();
          reject(new Error("Hub redirects are not allowed."));
          return;
        }
        if (status === 204 || status === 205) {
          res.resume();
          resolve(new Response(null, { status }));
          return;
        }
        resolve(new Response(Readable.toWeb(res) as ReadableStream<Uint8Array>, { status }));
      },
    );
    outgoing.on("error", reject);
    if (request.body)
      Readable.fromWeb(request.body)
        .on("error", (err) => outgoing.destroy(err))
        .pipe(outgoing);
    else outgoing.end();
  });
}

export async function connectHub(
  baseUrl: string,
  token: string,
  identityOrigin?: string,
  getHubCertificate?: () => string | undefined,
): Promise<Integration> {
  const origin = hubOrigin(baseUrl);
  async function request(path: string, body?: string | FormData) {
    const headers = new Headers({ Authorization: `Bearer ${token}` });
    if (typeof body === "string") headers.set("Content-Type", "application/json");
    const url = origin + INTEGRATION_API + path;
    const init: RequestInit = {
      method: body === undefined ? "GET" : "POST",
      headers,
      body,
      signal: AbortSignal.timeout(30000),
      redirect: "error",
    };
    const certificate = getHubCertificate?.();
    const response = certificate
      ? await fetchManagedHub(new Request(url, init), certificate)
      : await fetch(url, init);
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
