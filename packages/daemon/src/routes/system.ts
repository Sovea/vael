import {
  BRAND,
  GlobalSettingsPatchSchema,
  HUB_CAPABILITIES,
  HubHandoffPushInputSchema,
  MIN_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  PushSubscribeInputSchema,
  PushUnsubscribeInputSchema,
  PushUpdateLocaleInputSchema,
  VaelError,
} from "@vael/shared";
import type { Hono } from "hono";
import { exportHubBundle } from "../hub-migration.js";
import type { ServerRouteContext } from "./context.js";

/**
 * Registers system health, TLS, self-update, Hub migration/handoff, settings,
 * Web Push, orchestrator telemetry, and events/outbox/reconcile endpoints.
 */
export function registerSystemRoutes(app: Hono, ctx: ServerRouteContext): void {
  app.get("/health", (c) => {
    return c.json({
      ok: true,
      pid: process.pid,
      appVersion: ctx.updateService.appVersion,
      protocolVersion: PROTOCOL_VERSION,
      minProtocolVersion: MIN_PROTOCOL_VERSION,
      webBuildHash: ctx.updateService.currentWebBuildHash,
      hubCapabilities: [...HUB_CAPABILITIES],
      tls: { enabled: ctx.isTlsEnabled() },
      migrated: ctx.hubHandoff.getMigratedState(),
      ...ctx.controlPlane.getRuntimeHealth(),
    });
  });

  // --- Native TLS Status & Zero-Downtime Reload ---
  app.get("/api/system/tls", (c) => {
    return c.json({ tls: ctx.getTlsStatus() });
  });

  app.post("/api/system/tls/reload", async (c) => {
    const tls = await ctx.reloadTlsCertificate();
    return c.json({ tls });
  });

  // --- Storage Health & Database Compaction ---
  app.get("/api/system/storage", async (c) => {
    const storage = await ctx.controlPlane.getSystemStorageReport();
    return c.json({ storage });
  });

  app.post("/api/system/compact-db", async (c) => {
    const raw = (await c.req.json().catch(() => ({}))) as { forceVacuum?: unknown };
    const result = ctx.controlPlane.compactDatabase({
      forceVacuum: raw.forceVacuum === true,
    });
    const storage = await ctx.controlPlane.getSystemStorageReport();
    return c.json({ result, storage });
  });

  // --- System Version & Self-Update ---
  app.get("/api/system/update", (c) => {
    return c.json({ update: ctx.updateService.getStatus() });
  });

  app.post("/api/system/update/check", async (c) => {
    const update = await ctx.updateService.checkNow();
    return c.json({ update });
  });

  app.get("/api/system/drain", (c) => {
    return c.json({ drain: ctx.controlPlane.getHubDrainStatus() });
  });

  app.post("/api/system/drain-restart", async (c) => {
    const raw = (await c.req.json().catch(() => ({}))) as {
      waitForIdle?: unknown;
      triggerExit?: unknown;
    };
    const drain = ctx.controlPlane.scheduleHubDrainRestart({
      reason: "restart",
      waitForIdle: raw.waitForIdle !== false,
      triggerExit: raw.triggerExit !== false,
    });
    return c.json({ drain });
  });

  app.delete("/api/system/drain-restart", (c) => {
    const drain = ctx.controlPlane.cancelHubDrainRestart();
    return c.json({ drain });
  });

  app.post("/api/system/update/apply", async (c) => {
    const raw = (await c.req.json().catch(() => ({}))) as {
      targetVersion?: unknown;
      force?: unknown;
      waitForIdle?: unknown;
    };
    const health = ctx.controlPlane.getRuntimeHealth();
    const targetVersion = typeof raw.targetVersion === "string" ? raw.targetVersion : undefined;
    const force = raw.force === true;
    const waitForIdle = raw.waitForIdle === true;

    if (waitForIdle && health.activeRuns > 0 && !force) {
      const updateStatus = ctx.updateService.getStatus();
      if (updateStatus.updateStrategy === "manual") {
        const result = ctx.updateService.applyHubUpdate({
          targetVersion,
          force: false,
          activeRuns: health.activeRuns,
          mode: health.mode,
        });
        return c.json({ result });
      }
      const requested = (targetVersion ?? updateStatus.latestVersion ?? "latest").trim();
      const drain = ctx.controlPlane.scheduleHubDrainRestart({
        reason: "update",
        targetVersion: requested,
        waitForIdle: true,
        onReady: () => {
          ctx.updateService.applyHubUpdate({
            targetVersion: requested,
            force: true,
            activeRuns: 0,
            mode: health.mode,
          });
        },
      });
      return c.json({
        result: {
          ok: true,
          status: "draining",
          currentVersion: updateStatus.currentVersion,
          targetVersion: requested,
          message: `Draining ${health.activeRuns} active run(s); will install ${updateStatus.packageName}@${requested} and restart once idle.`,
        },
        drain,
      });
    }

    const result = ctx.updateService.applyHubUpdate({
      targetVersion,
      force,
      activeRuns: health.activeRuns,
      mode: health.mode,
    });
    return c.json({ result });
  });

  // --- Hub Migration Bundle Export / Import & Seamless Handoff ---
  app.get("/api/system/hub-handoff/status", (c) => {
    return c.json(ctx.hubHandoff.getStatus());
  });

  app.post("/api/system/hub-handoff/receive-code", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { ttlSeconds?: unknown };
    const ttlSeconds =
      typeof body.ttlSeconds === "number" && Number.isFinite(body.ttlSeconds)
        ? body.ttlSeconds
        : undefined;
    const hostHeader = c.req.header("host") ?? undefined;
    const issued = await ctx.hubHandoff.issueReceiveCode({ ttlSeconds, hostHeader });
    return c.json(issued, 201);
  });

  app.post("/api/system/hub-handoff/push", async (c) => {
    const input = HubHandoffPushInputSchema.parse(await c.req.json());
    const result = await ctx.hubHandoff.pushToTarget(input);
    return c.json(result, 200);
  });

  app.post("/api/system/hub-handoff/clear", (c) => {
    const cleared = ctx.hubHandoff.clearMigratedState();
    return c.json({ ok: true, cleared, migrated: ctx.hubHandoff.getMigratedState() });
  });

  app.post("/api/system/hub-bundle/export", async (c) => {
    const allowActiveRuns = c.req.query("allowActiveRuns") === "1";
    const exported = exportHubBundle({
      dataDir: ctx.controlPlane.dataDir,
      sqlite: ctx.controlPlane.sqlite,
      allowActiveRuns,
    });
    const headers: Record<string, string> = {
      "Content-Type": "application/octet-stream",
      "Content-Disposition": `attachment; filename="${BRAND.cli}-hub.vael-hub"`,
      "Content-Length": String(exported.bundleBytes),
      "X-Vael-Bundle-Sha256": exported.bundleSha256,
      "X-Vael-Remapped-Legacy": exported.manifest.remappedFromLegacy ? "1" : "0",
    };
    if (exported.manifest.sourceNodeId) {
      headers["X-Vael-Source-Node-Id"] = exported.manifest.sourceNodeId;
    }
    return new Response(new Uint8Array(exported.buffer), {
      status: 200,
      headers,
    });
  });

  app.post("/api/system/hub-bundle/import", async (c) => {
    const handoffCodeHeader = c.req.header("x-vael-handoff-code");
    if (handoffCodeHeader !== undefined) {
      ctx.hubHandoff.consumeReceiveCode(handoffCodeHeader);
    }
    const force = c.req.query("force") === "1";
    const arrayBuf = await c.req.arrayBuffer();
    if (arrayBuf.byteLength === 0) {
      throw new VaelError("VALIDATION_ERROR", "Request body must contain a .vael-hub bundle.");
    }
    const result = await ctx.importAndReloadHubBundle(Buffer.from(arrayBuf), { force });
    return c.json(result, 201);
  });

  // --- Settings ---
  app.get("/api/settings", (c) => c.json({ settings: ctx.controlPlane.getSettings() }));

  app.put("/api/settings", async (c) => {
    const body = GlobalSettingsPatchSchema.parse(await c.req.json());
    const settings = ctx.controlPlane.updateSettings(body);
    return c.json({ settings });
  });
  app.post("/api/settings/undo-auto-lead", (c) =>
    c.json({ settings: ctx.controlPlane.undoAutomaticLead() }),
  );

  // --- Web Push (PWA Background Notifications) ---
  app.get("/api/push/status", (c) => {
    const endpoint = c.req.query("endpoint") || undefined;
    return c.json(ctx.controlPlane.getPushStatus(endpoint));
  });

  app.post("/api/push/subscribe", async (c) => {
    const body = PushSubscribeInputSchema.parse(await c.req.json());
    const ua = c.req.header("user-agent") ?? "";
    const subscription = ctx.controlPlane.subscribePush(body, ua);
    return c.json({ subscription, status: ctx.controlPlane.getPushStatus(body.endpoint) }, 201);
  });

  app.post("/api/push/unsubscribe", async (c) => {
    const body = PushUnsubscribeInputSchema.parse(await c.req.json());
    const res = ctx.controlPlane.unsubscribePush(body.endpoint);
    return c.json({ ...res, status: ctx.controlPlane.getPushStatus() });
  });

  app.patch("/api/push/locale", async (c) => {
    const body = PushUpdateLocaleInputSchema.parse(await c.req.json());
    const res = ctx.controlPlane.updatePushLocale(body.endpoint, body.locale);
    return c.json(res);
  });

  app.post("/api/push/test", async (c) => {
    const result = await ctx.controlPlane.sendTestPush();
    return c.json({ result });
  });

  // --- Orchestrator Telemetry ---
  app.get("/api/orchestrator/preview", async (c) => {
    const preview = await ctx.controlPlane.getOrchestratorPreview();
    return c.json({ preview });
  });

  app.get("/api/orchestrator/stats", (c) => {
    const days = Number(c.req.query("days"));
    const stats = ctx.controlPlane.getOrchestratorStats(
      Number.isFinite(days) && days > 0 ? days : undefined,
    );
    return c.json({ stats });
  });

  // --- Events / Outbox / Reconcile ---
  app.get("/api/events", (c) => {
    const sinceSeq = Number(c.req.query("sinceSeq") ?? "0");
    const limit = Number(c.req.query("limit") ?? "200");
    const taskId = c.req.query("taskId") || undefined;
    const runId = c.req.query("runId") || undefined;
    const tailParam = c.req.query("tail");
    const tail = tailParam === "true" || tailParam === "1";
    return c.json({
      events: ctx.controlPlane.listEvents({
        sinceSeq: Number.isFinite(sinceSeq) ? sinceSeq : 0,
        limit: Number.isFinite(limit) ? limit : 200,
        taskId,
        runId,
        tail,
      }),
    });
  });

  app.get("/api/outbox", (c) => {
    const status = c.req.query("status");
    return c.json({ commands: ctx.controlPlane.listOutboxCommands(status) });
  });

  app.post("/api/reconcile", async (c) => {
    const result = await ctx.controlPlane.reconcileNode();
    return c.json({ result });
  });
}
