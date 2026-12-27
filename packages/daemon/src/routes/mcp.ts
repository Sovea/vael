import {
  MountTaskRepoInputSchema,
  PublishArtifactInputSchema,
  RequestDecisionInputSchema,
  StartRunInputSchema,
  VaelError,
  WaitRunsInputSchema,
} from "@vael/shared";
import type { Hono } from "hono";
import { type ServerRouteContext, streamAttachmentResponse } from "./context.js";

/**
 * Registers run-scoped MCP bridge endpoints (`/api/mcp/*`), authenticated via
 * per-run bearer tokens rather than the user Hub auth token.
 */
export function registerMcpRoutes(app: Hono, ctx: ServerRouteContext): void {
  app.get("/api/mcp/nodes", (c) => {
    ctx.authenticateMcpHeader(c.req.header("authorization"));
    return c.json({ nodes: ctx.controlPlane.listNodes() });
  });

  app.get("/api/mcp/profiles", async (c) => {
    ctx.authenticateMcpHeader(c.req.header("authorization"));
    const caps = await ctx.controlPlane.listOrchestrationCapabilities();
    return c.json(caps);
  });

  app.get("/api/mcp/repos", (c) => {
    ctx.authenticateMcpHeader(c.req.header("authorization"));
    return c.json(ctx.controlPlane.searchReposWithTopology(c.req.query("q")));
  });

  app.get("/api/mcp/repos/refs", async (c) => {
    const claims = ctx.authenticateMcpHeader(c.req.header("authorization"));
    const repoRef = c.req.query("repoRef");
    if (!repoRef) {
      throw new VaelError("VALIDATION_ERROR", "Query parameter 'repoRef' is required");
    }
    const fetchRemote = c.req.query("fetch") === "true" || c.req.query("fetch") === "1";
    const nodeId = c.req.query("nodeId") || undefined;
    const result = await ctx.controlPlane.listRepoRefs(repoRef, {
      nodeId,
      fetchRemote,
      excludeTaskId: claims.taskId,
    });
    return c.json(result);
  });

  app.post("/api/mcp/mount-repo", async (c) => {
    const claims = ctx.authenticateMcpHeader(c.req.header("authorization"));
    const body = MountTaskRepoInputSchema.parse(await c.req.json());
    const detailed = await ctx.controlPlane.mountTaskRepoDetailed(claims.taskId, body, {
      runId: claims.runId,
    });
    return c.json(detailed);
  });

  app.post("/api/mcp/spawn-run", async (c) => {
    const claims = ctx.authenticateMcpHeader(c.req.header("authorization"), {
      allowIntegration: true,
    });
    const body = StartRunInputSchema.parse({
      ...(await c.req.json()),
      parentRunId: claims.runId,
      triggerKind: "delegation",
    });
    const run = ctx.controlPlane.integrations.turnForRun(claims.runId)
      ? await ctx.controlPlane.integrations.spawn(claims, body)
      : await ctx.controlPlane.startRun(claims.taskId, body);
    return c.json({ run }, 201);
  });

  app.post("/api/mcp/wait-runs", async (c) => {
    const claims = ctx.authenticateMcpHeader(c.req.header("authorization"), {
      allowIntegration: true,
    });
    const body = WaitRunsInputSchema.parse(await c.req.json());
    ctx.controlPlane.verifyDispatchFence(claims.runId, claims.dispatchId);
    const result = ctx.controlPlane.waitForRuns(claims.taskId, claims.runId, body);
    return c.json(result);
  });

  app.get("/api/mcp/runs/:runId", (c) => {
    const claims = ctx.authenticateMcpHeader(c.req.header("authorization"));
    const run = ctx.controlPlane.getRun(c.req.param("runId"));
    if (run.taskId !== claims.taskId) {
      throw new VaelError("UNAUTHORIZED", "Cannot inspect a run belonging to another task");
    }
    return c.json({ run });
  });

  app.get("/api/mcp/events", (c) => {
    const claims = ctx.authenticateMcpHeader(c.req.header("authorization"));
    const sinceSeq = Number(c.req.query("sinceSeq") ?? "0");
    const limit = Number(c.req.query("limit") ?? "100");
    return c.json({
      events: ctx.controlPlane.listEvents({
        taskId: claims.taskId,
        sinceSeq: Number.isFinite(sinceSeq) ? sinceSeq : 0,
        limit: Number.isFinite(limit) ? limit : 100,
      }),
    });
  });

  app.get("/api/mcp/tasks", (c) => {
    ctx.authenticateMcpHeader(c.req.header("authorization"));
    const query = c.req.query("q") || undefined;
    const repoSlug = c.req.query("repo") || undefined;
    const status = c.req.query("status") || undefined;
    const limitRaw = c.req.query("limit");
    const limit = limitRaw !== undefined ? Number(limitRaw) : undefined;
    return c.json(
      ctx.controlPlane.listTasksForMcp({
        query,
        repoSlug,
        status,
        limit: limit !== undefined && Number.isFinite(limit) ? limit : undefined,
      }),
    );
  });

  app.get("/api/mcp/task/history", (c) => {
    const claims = ctx.authenticateMcpHeader(c.req.header("authorization"));
    const targetTaskId = c.req.query("taskId")?.trim() || claims.taskId;
    const runId = c.req.query("runId") || undefined;
    const rawField = c.req.query("field");
    const field =
      rawField === "prompt" ||
      rawField === "assistant" ||
      rawField === "tools" ||
      rawField === "all"
        ? rawField
        : undefined;
    const includeTools =
      c.req.query("includeTools") === "true" || c.req.query("includeTools") === "1";
    const textOffsetRaw = c.req.query("textOffset");
    const maxCharsRaw = c.req.query("maxChars");
    const limitRaw = c.req.query("limit");
    const textOffset = textOffsetRaw !== undefined ? Number(textOffsetRaw) : undefined;
    const maxChars = maxCharsRaw !== undefined ? Number(maxCharsRaw) : undefined;
    const limit = limitRaw !== undefined ? Number(limitRaw) : undefined;

    return c.json(
      ctx.controlPlane.readTaskHistory(targetTaskId, {
        runId,
        field,
        includeTools,
        textOffset:
          textOffset !== undefined && Number.isFinite(textOffset) ? textOffset : undefined,
        maxChars: maxChars !== undefined && Number.isFinite(maxChars) ? maxChars : undefined,
        limit: limit !== undefined && Number.isFinite(limit) ? limit : undefined,
      }),
    );
  });

  app.post("/api/mcp/request-decision", async (c) => {
    const claims = ctx.authenticateMcpHeader(c.req.header("authorization"), {
      allowIntegration: true,
    });
    const body = RequestDecisionInputSchema.parse(await c.req.json());
    ctx.controlPlane.verifyDispatchFence(claims.runId, claims.dispatchId);
    const result = ctx.controlPlane.requestDecision(claims.taskId, claims.runId, body);
    return c.json(result, 201);
  });

  app.post("/api/mcp/artifacts", async (c) => {
    const claims = ctx.authenticateMcpHeader(c.req.header("authorization"));
    const body = PublishArtifactInputSchema.parse(await c.req.json());
    const artifact = await ctx.controlPlane.publishArtifact(claims.taskId, body, {
      runId: claims.runId,
      nodeId: claims.nodeId,
    });
    return c.json({ artifact }, 201);
  });

  app.get("/api/mcp/attachments/:id", async (c) => {
    const claims = ctx.authenticateMcpHeader(c.req.header("authorization"), {
      allowAdviser: true,
      allowIntegration: true,
    });
    const turnId = ctx.controlPlane.integrations.turnForRun(claims.runId);
    if (turnId && ctx.controlPlane.getAttachment(c.req.param("id")).runId !== claims.runId)
      throw new VaelError("FORBIDDEN", "Attachment outside this run");
    const { record, filePath, sizeBytes } = await ctx.controlPlane.openAttachmentFile(
      c.req.param("id"),
      { requiredTaskId: claims.taskId },
    );
    return streamAttachmentResponse(filePath, sizeBytes, c.req.header("range"), {
      "Content-Type": record.mimeType || "application/octet-stream",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    });
  });
}
