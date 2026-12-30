import { discoverHostAddresses } from "@vael/node";
import {
  AgentConfigInputSchema,
  BrowseDirectoryInputSchema,
  ConnectNodeInputSchema,
  CreateHubPairingCodeInputSchema,
  ExchangeHubPairingCodeInputSchema,
  NodeDrainRequestSchema,
  NodeProxyTestInputSchema,
  NodeSelfUpdateRequestSchema,
  ProbeNodeEndpointsInputSchema,
  RelayAuthCallbackInputSchema,
  RespondAuthElicitationInputSchema,
  StartAgentAuthInputSchema,
  UpdateNodeInputSchema,
  UpsertAgentProfileInputSchema,
  VaelError,
} from "@vael/shared";
import type { Hono } from "hono";
import type { ServerRouteContext } from "./context.js";

/**
 * Registers execution machine (node) management, Hub address discovery,
 * ACP agent catalog/auth, agent profiles, global skills, and filesystem browsing routes.
 */
export function registerNodesAndAgentsRoutes(app: Hono, ctx: ServerRouteContext): void {
  // --- Nodes & Hub Addresses ---
  app.get("/api/nodes", (c) => c.json({ nodes: ctx.controlPlane.listNodes() }));

  app.get("/api/hub/addresses", async (c) => {
    const listenPort = ctx.getListenPort();
    const discovered = await discoverHostAddresses({
      boundHost: ctx.host,
      port: listenPort,
      protocol: ctx.isTlsEnabled() ? "https" : "http",
    });
    return c.json({
      listenHost: ctx.host,
      listenPort,
      loopbackOnly: discovered.loopbackOnly,
      candidates: discovered.candidates,
      skippedInterfaces: discovered.skippedInterfaces,
    });
  });

  app.post("/api/nodes/probe", async (c) => {
    const body = ProbeNodeEndpointsInputSchema.parse(await c.req.json());
    const result = await ctx.controlPlane.probeNodeEndpoints(body);
    return c.json(result, 200);
  });

  app.post("/api/nodes/connect", async (c) => {
    const body = ConnectNodeInputSchema.parse(await c.req.json());
    const paired = await ctx.controlPlane.connectRemoteNode(body);
    await ctx.outboundNodes.connectNode(
      {
        nodeId: paired.node.id,
        endpointUrl: paired.endpointUrl,
        outboundToken: paired.outboundToken,
      },
      { waitConnectedMs: 3_500 },
    );
    const latest = ctx.controlPlane.getNode(paired.node.id);
    return c.json({ node: latest }, 201);
  });

  app.post("/api/nodes/pairing-codes", async (c) => {
    const body = CreateHubPairingCodeInputSchema.parse(await c.req.json().catch(() => ({})));
    const pairingCode = ctx.controlPlane.issueHubPairingCode(body.ttlSeconds);
    return c.json({ pairingCode }, 201);
  });

  app.post("/api/nodes/pair-exchange", async (c) => {
    const now = Date.now();
    while (
      ctx.pairExchangeAttempts.length > 0 &&
      (ctx.pairExchangeAttempts[0] ?? 0) < now - 60_000
    ) {
      ctx.pairExchangeAttempts.shift();
    }
    if (ctx.pairExchangeAttempts.length >= 15) {
      throw new VaelError(
        "UNAUTHORIZED",
        "Too many pairing attempts; wait a moment and try again.",
      );
    }
    ctx.pairExchangeAttempts.push(now);
    const body = ExchangeHubPairingCodeInputSchema.parse(await c.req.json());
    const result = ctx.controlPlane.exchangeHubPairingCode(body);
    return c.json(result, 200);
  });

  app.patch("/api/nodes/:id", async (c) => {
    const nodeId = c.req.param("id");
    const body = UpdateNodeInputSchema.parse(await c.req.json());
    const { endpointChanged } = ctx.controlPlane.updateNode(nodeId, body);
    if (endpointChanged) {
      await ctx.outboundNodes.reconnectNode(nodeId, { waitConnectedMs: 2_500 });
    }
    return c.json({ node: ctx.controlPlane.getNode(nodeId) });
  });

  app.post("/api/nodes/:id/proxy/test", async (c) => {
    const nodeId = c.req.param("id");
    const body = NodeProxyTestInputSchema.parse(await c.req.json().catch(() => ({})));
    const result = await ctx.controlPlane.testNodeProxy(nodeId, body);
    return c.json({ result });
  });

  app.post("/api/nodes/:id/reconnect", async (c) => {
    const nodeId = c.req.param("id");
    const link = ctx.controlPlane.getOutboundNodeLink(nodeId);
    if (!link) {
      throw new VaelError(
        "VALIDATION_ERROR",
        "Only direct-link (hub_outbound) machines can be reconnected from the hub",
      );
    }
    await ctx.outboundNodes.connectNode(link, { waitConnectedMs: 3_500 });
    return c.json({ node: ctx.controlPlane.getNode(nodeId) });
  });

  app.delete("/api/nodes/:id", async (c) => {
    const nodeId = c.req.param("id");
    const unpaired = ctx.controlPlane.unpairNode(nodeId);
    ctx.outboundNodes.disconnectNode(nodeId);
    const existingSock = ctx.wsNodeById.get(nodeId);
    if (existingSock) {
      ctx.wsNodeById.delete(nodeId);
      try {
        existingSock.close(4003, "Node unpaired");
      } catch {
        existingSock.terminate();
      }
    }
    if (unpaired.endpointUrl && unpaired.outboundToken) {
      // Best-effort notify remote node server so it clears its hub binding cleanly
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4_000);
      timer.unref();
      void fetch(`${unpaired.endpointUrl}/unpair`, {
        method: "POST",
        headers: { Authorization: `Bearer ${unpaired.outboundToken}` },
        signal: controller.signal,
      })
        .catch(() => {})
        .finally(() => clearTimeout(timer));
    }
    return c.json({ removed: true, id: nodeId });
  });

  app.post("/api/nodes/:id/drain", async (c) => {
    const body = NodeDrainRequestSchema.parse(await c.req.json().catch(() => ({})));
    const result = await ctx.controlPlane.drainNode(c.req.param("id"), body);
    return c.json({ result });
  });

  app.post("/api/nodes/:id/prune-merged-branches", async (c) => {
    const result = await ctx.controlPlane.pruneNodeMergedBranches(c.req.param("id"));
    return c.json({ result });
  });

  app.post("/api/nodes/:id/update", async (c) => {
    const raw = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const status = ctx.updateService.getStatus();
    const body = NodeSelfUpdateRequestSchema.parse({
      targetVersion: raw.targetVersion ?? status.latestVersion ?? status.currentVersion,
      registryUrl: raw.registryUrl ?? status.registryUrl,
      waitForIdle: raw.waitForIdle ?? true,
    });
    const result = await ctx.controlPlane.updateRemoteNode(c.req.param("id"), body);
    return c.json({ result });
  });

  // --- ACP Agent Catalog & Auth ---
  app.get("/api/agents", async (c) => {
    const refresh = c.req.query("refresh") === "true";
    const nodeId = c.req.query("nodeId");
    const agents = await ctx.controlPlane.listAgents({ nodeId, refreshRegistry: refresh });
    return c.json({ agents });
  });

  app.get("/api/agents/setup-progress", (c) => {
    const nodeId = c.req.query("nodeId") || undefined;
    return c.json({ progress: ctx.controlPlane.listActiveAgentSetupProgress(nodeId) });
  });

  app.post("/api/agents/:id/install", async (c) => {
    const agentId = c.req.param("id");
    const nodeId = c.req.query("nodeId");
    if (c.req.query("async") === "true") {
      void ctx.controlPlane.installAgent(agentId, nodeId).catch((err) => {
        ctx.controlPlane.logger.warn({ err, agentId, nodeId }, "Async agent install ended");
      });
      return c.json({ accepted: true, agentId }, 202);
    }
    const result = await ctx.controlPlane.installAgent(agentId, nodeId);
    return c.json({ result });
  });

  app.post("/api/agents/:id/probe", async (c) => {
    const nodeId = c.req.query("nodeId");
    const result = await ctx.controlPlane.probeAgent(c.req.param("id"), nodeId);
    return c.json({ result });
  });

  app.post("/api/agents/:id/setup", async (c) => {
    const agentId = c.req.param("id");
    const nodeId = c.req.query("nodeId");
    if (c.req.query("async") === "true") {
      void ctx.controlPlane.setupAgent(agentId, nodeId).catch((err) => {
        ctx.controlPlane.logger.warn({ err, agentId, nodeId }, "Async agent setup ended");
      });
      return c.json({ accepted: true, agentId }, 202);
    }
    const result = await ctx.controlPlane.setupAgent(agentId, nodeId);
    return c.json({ result });
  });

  app.post("/api/agents/:id/setup/cancel", async (c) => {
    const nodeId = c.req.query("nodeId");
    const result = await ctx.controlPlane.cancelAgentSetup(c.req.param("id"), nodeId);
    return c.json({ result });
  });

  app.post("/api/agents/:id/auth/start", async (c) => {
    const body = StartAgentAuthInputSchema.parse(await c.req.json());
    const session = await ctx.controlPlane.startAgentAuth(c.req.param("id"), body);
    return c.json({ session });
  });

  app.get("/api/agents/auth/:sessionId", (c) => {
    const session = ctx.controlPlane.getAuthSession(c.req.param("sessionId"));
    return c.json({ session });
  });

  app.post("/api/agents/auth/:sessionId/respond", async (c) => {
    const body = RespondAuthElicitationInputSchema.parse(await c.req.json());
    const session = await ctx.controlPlane.respondAgentAuth(c.req.param("sessionId"), body);
    return c.json({ session });
  });

  app.post("/api/agents/auth/:sessionId/relay-callback", async (c) => {
    const body = RelayAuthCallbackInputSchema.parse(await c.req.json());
    const relayed = await ctx.controlPlane.relayAgentAuthCallback(c.req.param("sessionId"), body);
    return c.json(relayed);
  });

  app.post("/api/agents/auth/:sessionId/cancel", async (c) => {
    const session = await ctx.controlPlane.cancelAgentAuth(c.req.param("sessionId"));
    return c.json({ session });
  });

  app.post("/api/agents/:id/auth/logout", async (c) => {
    const nodeId = c.req.query("nodeId");
    const result = await ctx.controlPlane.logoutAgent(c.req.param("id"), nodeId);
    return c.json({ result });
  });

  app.put("/api/agents/:id/config", async (c) => {
    const body = AgentConfigInputSchema.parse(await c.req.json());
    const result = ctx.controlPlane.configureAgent(c.req.param("id"), body);
    return c.json({ result });
  });

  app.delete("/api/agents/:id/config", (c) => {
    const nodeId = c.req.query("nodeId");
    const result = ctx.controlPlane.unconfigureAgent(c.req.param("id"), nodeId);
    return c.json({ result });
  });

  // --- Agent Profiles (Universal Models Orchestrator) ---
  app.get("/api/profiles", (c) => {
    const enabledOnly = c.req.query("enabledOnly") === "true";
    return c.json({ profiles: ctx.controlPlane.listProfiles({ enabledOnly }) });
  });

  app.post("/api/profiles", async (c) => {
    const body = UpsertAgentProfileInputSchema.parse(await c.req.json());
    const profile = ctx.controlPlane.upsertProfile(body);
    return c.json({ profile }, 201);
  });

  app.put("/api/profiles/:id", async (c) => {
    const body = UpsertAgentProfileInputSchema.parse({
      ...(await c.req.json()),
      id: c.req.param("id"),
    });
    const profile = ctx.controlPlane.upsertProfile(body);
    return c.json({ profile });
  });

  app.delete("/api/profiles/:id", (c) => {
    const result = ctx.controlPlane.deleteProfile(c.req.param("id"));
    return c.json(result);
  });

  // --- Global Skills & Filesystem Browser ---
  app.get("/api/skills", async (c) => {
    const nodeId = c.req.query("nodeId") ?? undefined;
    const skills = await ctx.controlPlane.listGlobalSkills(nodeId);
    return c.json({ skills });
  });

  app.post("/api/fs/browse", async (c) => {
    const body = BrowseDirectoryInputSchema.parse(await c.req.json().catch(() => ({})));
    const result = await ctx.controlPlane.browseNodeDirectory(body);
    return c.json(result);
  });
}
