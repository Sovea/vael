import {
  INTEGRATION_API,
  IntegrationCommandSchema,
  IntegrationGrantInputSchema,
  VaelError,
} from "@vael/shared";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { MAX_ATTACHMENT_BYTES } from "./attachments.js";
import type { ServerRouteContext } from "./routes/context.js";
import { hashRunToken } from "./services/support.js";
import { constantTimeEquals, parseBearerToken } from "./ws-tickets.js";

async function json(c: Context) {
  return c.req.json().catch(() => {
    throw new VaelError("VALIDATION_ERROR", "Invalid JSON body");
  });
}

function requireHubAuth(token?: string): asserts token is string {
  if (!token) throw new VaelError("UNAUTHORIZED", "Integrations require Hub authentication");
}

/** Registered before the general Hub gate. Only these exact handlers accept a scoped bearer. */
export function registerIntegrationRoutes(app: Hono, ctx: ServerRouteContext, hubToken?: string) {
  const authenticate = (c: Context) => {
    requireHubAuth(hubToken);
    const token = parseBearerToken(c.req.header("authorization"));
    if (constantTimeEquals(token, hubToken))
      throw new VaelError("UNAUTHORIZED", "Integration token required");
    const client = ctx.controlPlane.integrations.authenticate(token);
    if (!ctx.hubHandoff.isHttpRequestAllowedWhileMigrated(c.req.method, c.req.path)) {
      throw new VaelError("CONFLICT", "This Hub has migrated. Connect to the active Hub.");
    }
    return client;
  };
  app.get(`${INTEGRATION_API}/me`, (c) => c.json({ client: authenticate(c) }));
  app.get(`${INTEGRATION_API}/events`, async (c) => {
    const client = authenticate(c);
    const after = z
      .string()
      .regex(/^\d+$/)
      .transform(Number)
      .pipe(z.number().int().nonnegative())
      .parse(c.req.query("after") ?? "0");
    const live = c.req.query("live") === "1";
    if (live) c.header("Cache-Control", "no-store");
    const cursor = Math.max(after, client.startSeq);
    const watch = c.req.query("watch");
    const activity = c.req.query("activity") === "1";
    const page =
      live && watch !== undefined
        ? await ctx.controlPlane.integrations.watchReplies(
            client.id,
            cursor,
            watch,
            c.req.raw.signal,
            activity,
          )
        : ctx.controlPlane.integrations.events(client.id, cursor, live, activity);
    // Earlier gateways validate the page with a strict schema.
    if (c.req.query("deleted") !== "1") delete page.deletedTaskIds;
    return c.json(page);
  });
  app.post(`${INTEGRATION_API}/commands`, async (c) => {
    const client = authenticate(c);
    const service = ctx.controlPlane.integrations;
    const command = IntegrationCommandSchema.parse(await json(c));
    return c.json(await service.command(client, command));
  });
  app.post(
    `${INTEGRATION_API}/attachments`,
    async (c, next) => {
      authenticate(c);
      await next();
    },
    bodyLimit({
      maxSize: MAX_ATTACHMENT_BYTES + 1024 * 1024,
      onError: () => {
        throw new VaelError("VALIDATION_ERROR", "Attachment too large");
      },
    }),
    async (c) => {
      const client = authenticate(c);
      const actorId = z.string().min(1).max(256).parse(c.req.query("actorId"));
      const service = ctx.controlPlane.integrations;
      const form = await c.req.formData().catch(() => null);
      const file = form?.get("file");
      if (!file || typeof file === "string")
        throw new VaelError("VALIDATION_ERROR", "Multipart upload requires a file");
      return c.json(await service.upload(client.id, actorId, file), 201);
    },
  );
}

/** Admin handlers also run behind the ordinary Hub bearer middleware. */
export function registerIntegrationAdmin(app: Hono, ctx: ServerRouteContext, hubToken?: string) {
  app.post("/api/integration-clients", async (c) => {
    requireHubAuth(hubToken);
    const grant = IntegrationGrantInputSchema.parse(await json(c));
    if (constantTimeEquals(grant.tokenHash, hashRunToken(hubToken)))
      throw new VaelError("VALIDATION_ERROR", "Use a separate integration credential");
    return c.json({ client: ctx.controlPlane.integrations.grant(grant) }, 201);
  });
  app.get("/api/integration-clients", (c) => {
    requireHubAuth(hubToken);
    return c.json({ clients: ctx.controlPlane.integrations.list() });
  });
  app.delete("/api/integration-clients/:id", (c) => {
    requireHubAuth(hubToken);
    ctx.controlPlane.integrations.revoke(c.req.param("id"));
    return c.json({ ok: true });
  });
}
