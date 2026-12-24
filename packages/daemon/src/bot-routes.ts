import { BOT_API, BotActionSchema, BotConnectSchema, VaelError } from "@vael/shared";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { BotService } from "./services/bot-service.js";

// Installed only behind the ordinary Hub bearer gate. An open loopback instance
// must not allow an unauthenticated caller to configure a code-execution channel.
export function registerBotRoutes(app: Hono, service: BotService, authenticated: boolean) {
  app.use(
    `${BOT_API}/*`,
    async (c, next) => {
      c.header("Cache-Control", "no-store");
      if (!authenticated)
        throw new VaelError("FORBIDDEN", "Enable Hub authentication to manage bot connections.");
      await next();
    },
    bodyLimit({ maxSize: 16 * 1024 }),
  );
  app.get(BOT_API, (c) => c.json(service.list()));
  app.get(`${BOT_API}/tasks/:taskId/turns`, (c) =>
    c.json({ turns: service.taskTurns(c.req.param("taskId")) }),
  );
  app.post(`${BOT_API}/scan`, (c) => c.json(service.beginRegistration(), 201));
  app.get(`${BOT_API}/scan/:id`, (c) => c.json(service.registration.get(c.req.param("id"))));
  app.delete(`${BOT_API}/scan/:id`, (c) => {
    service.registration.remove(c.req.param("id"));
    return c.json({ ok: true });
  });
  app.post(BOT_API, async (c) => {
    const parsed = BotConnectSchema.safeParse(await body(c));
    if (!parsed.success)
      throw new VaelError("VALIDATION_ERROR", "Enter a valid channel, app ID and secret.");
    return c.json({ connection: await service.connect(parsed.data) }, 201);
  });
  app.post(`${BOT_API}/:id`, async (c) => {
    const parsed = BotActionSchema.safeParse(await body(c));
    if (!parsed.success) throw new VaelError("VALIDATION_ERROR", "Invalid connection action.");
    return c.json({ connection: await service.act(c.req.param("id"), parsed.data) });
  });
}

async function body(c: Context): Promise<unknown> {
  return c.req.json().catch(() => null);
}
