import { createReadStream } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import {
  CloneRepoInputSchema,
  CloseTaskInputSchema,
  CreateRepoInputSchema,
  CreateTaskInputSchema,
  CreateTerminalInputSchema,
  DeleteTaskInputSchema,
  EnqueueMessageInputSchema,
  ForkTaskInputSchema,
  ListTaskFilesInputSchema,
  MountTaskRepoInputSchema,
  PublishArtifactInputSchema,
  ReadTaskFileInputSchema,
  RegisterRepoInputSchema,
  RespondDecisionInputSchema,
  RespondPermissionInputSchema,
  RespondRunElicitationInputSchema,
  RetargetTaskMountInputSchema,
  RewindRunInputSchema,
  SeekCounselInputSchema,
  StartReviewInputSchema,
  StartRunInputSchema,
  SteerTaskInputSchema,
  SupersedeDecisionInputSchema,
  TaskStatusSchema,
  UpdateQueuedMessageInputSchema,
  UpdateRepoInputSchema,
  UpdateRunPermissionModeInputSchema,
  UpdateTaskInputSchema,
  VaelError,
} from "@vael/shared";
import type { Hono } from "hono";
import { buildSafeContentDisposition, type ServerRouteContext } from "./context.js";

/**
 * Registers inbox, repository registry & co-change topology, task lifecycle,
 * workspace file streaming, interactive terminals, runs, queue/steer, reviews,
 * counsel, rewinds, permissions, decisions, and artifact endpoints.
 */
export function registerTasksAndReposRoutes(app: Hono, ctx: ServerRouteContext): void {
  // --- Inbox ---
  app.get("/api/inbox", (c) => c.json({ inbox: ctx.controlPlane.getInbox() }));

  // --- Repos & Co-change Edges ---
  app.get("/api/repos", (c) => {
    const q = c.req.query("q");
    return c.json({ repos: ctx.controlPlane.listRepos(q) });
  });

  app.post("/api/repos", async (c) => {
    const body = RegisterRepoInputSchema.parse(await c.req.json());
    const repo = await ctx.controlPlane.registerLocalOrRemoteRepo(body);
    return c.json({ repo }, 201);
  });

  app.post("/api/repos/clone", async (c) => {
    const body = CloneRepoInputSchema.parse(await c.req.json());
    const repo = await ctx.controlPlane.cloneAndRegisterRepo(body);
    return c.json({ repo }, 201);
  });

  app.post("/api/repos/create", async (c) => {
    const body = CreateRepoInputSchema.parse(await c.req.json());
    const repo = await ctx.controlPlane.createAndRegisterRepo(body);
    return c.json({ repo }, 201);
  });

  app.get("/api/repos/:id/refs", async (c) => {
    const fetchRemote = c.req.query("fetch") === "true" || c.req.query("fetch") === "1";
    const nodeId = c.req.query("nodeId") || undefined;
    const excludeTaskId = c.req.query("excludeTaskId") || undefined;
    const result = await ctx.controlPlane.listRepoRefs(c.req.param("id"), {
      nodeId,
      fetchRemote,
      excludeTaskId,
    });
    return c.json(result);
  });

  app.patch("/api/repos/:id", async (c) => {
    const body = UpdateRepoInputSchema.parse(await c.req.json());
    const repo = ctx.controlPlane.updateRepo(c.req.param("id"), body);
    return c.json({ repo });
  });

  app.delete("/api/repos/:id", (c) => {
    const result = ctx.controlPlane.deleteRepo(c.req.param("id"));
    return c.json(result);
  });

  app.delete("/api/repos/:id/locations/:nodeId", (c) => {
    const repo = ctx.controlPlane.removeRepoLocation(c.req.param("id"), c.req.param("nodeId"));
    return c.json({ repo });
  });

  app.get("/api/repo-edges", (c) => {
    const repo = c.req.query("repo");
    return c.json({ edges: ctx.controlPlane.listRepoEdges(repo) });
  });

  // --- Tasks ---
  app.get("/api/tasks", (c) => {
    const rawStatus = c.req.query("status");
    const status = rawStatus ? TaskStatusSchema.parse(rawStatus) : undefined;
    const summary = c.req.query("summary") === "true";
    return c.json({
      tasks: ctx.controlPlane.listTasks(status, { summary }),
      ...(summary ? { hasBotConnections: ctx.controlPlane.bots.hasConnections() } : {}),
    });
  });

  app.post("/api/tasks", async (c) => {
    const body = CreateTaskInputSchema.parse(await c.req.json());
    const task = await ctx.controlPlane.createTask(body);
    return c.json({ task }, 201);
  });

  app.get("/api/tasks/:id", (c) => {
    const rawLimit = c.req.query("runLimit");
    const parsedLimit = rawLimit !== undefined ? Number(rawLimit) : undefined;
    const runLimit =
      parsedLimit !== undefined && Number.isFinite(parsedLimit) && parsedLimit > 0
        ? parsedLimit
        : undefined;
    const includeRunIndex = c.req.query("includeRunIndex") === "true" || runLimit !== undefined;
    const targetRunId = (c.req.query("targetRunId") ?? "").trim() || undefined;
    const compactTools = c.req.query("fullTools") !== "true" && c.req.query("fullTools") !== "1";
    const task = ctx.controlPlane.getTask(c.req.param("id"), {
      runLimit,
      includeRunIndex,
      targetRunId,
      compactTools,
    });
    return c.json({ task });
  });

  app.patch("/api/tasks/:id", async (c) => {
    const body = UpdateTaskInputSchema.parse(await c.req.json());
    const task = ctx.controlPlane.updateTask(c.req.param("id"), body);
    return c.json({ task });
  });

  app.post("/api/tasks/:id/regenerate-title", async (c) => {
    const result = await ctx.controlPlane.regenerateTaskTitle(c.req.param("id"));
    return c.json(result);
  });

  app.get("/api/tasks/:id/diff", async (c) => {
    const rawIncludePatches = c.req.query("includePatches");
    const includePatches = rawIncludePatches !== "false" && rawIncludePatches !== "0";
    const diffs = await ctx.controlPlane.getTaskDiff(c.req.param("id"), { includePatches });
    return c.json({ diffs });
  });

  app.get("/api/tasks/:id/git-status", async (c) => {
    const statuses = await ctx.controlPlane.getTaskGitStatus(c.req.param("id"));
    return c.json({ statuses });
  });

  app.get("/api/permissions", (c) => {
    const taskId = c.req.query("taskId");
    return c.json({ permissions: ctx.controlPlane.listPendingPermissions(taskId) });
  });

  app.post("/api/runs/:runId/permissions/:requestId/respond", async (c) => {
    const body = RespondPermissionInputSchema.parse(await c.req.json());
    const result = await ctx.controlPlane.respondRunPermission(
      c.req.param("runId"),
      c.req.param("requestId"),
      body,
    );
    return c.json(result);
  });

  app.get("/api/elicitations", (c) => {
    const taskId = c.req.query("taskId");
    return c.json({ elicitations: ctx.controlPlane.listPendingElicitations(taskId) });
  });

  app.post("/api/runs/:runId/elicitations/:requestId/respond", async (c) => {
    const body = RespondRunElicitationInputSchema.parse(await c.req.json());
    const result = await ctx.controlPlane.respondRunElicitation(
      c.req.param("runId"),
      c.req.param("requestId"),
      body,
    );
    return c.json(result);
  });

  app.patch("/api/runs/:runId/permission-mode", async (c) => {
    const body = UpdateRunPermissionModeInputSchema.parse(await c.req.json());
    const result = await ctx.controlPlane.updateRunPermissionMode(c.req.param("runId"), body);
    return c.json(result);
  });

  app.post("/api/tasks/:id/mounts", async (c) => {
    const body = MountTaskRepoInputSchema.parse(await c.req.json());
    const detailed = await ctx.controlPlane.mountTaskRepoDetailed(c.req.param("id"), body);
    return c.json(detailed, 201);
  });

  app.post("/api/tasks/:id/mounts/:slug/retarget", async (c) => {
    const body = RetargetTaskMountInputSchema.parse(await c.req.json());
    const result = await ctx.controlPlane.retargetTaskMount(
      c.req.param("id"),
      c.req.param("slug"),
      body,
    );
    return c.json(result);
  });

  app.delete("/api/tasks/:id/mounts/:slug", async (c) => {
    const deleteBranch = c.req.query("deleteBranch") === "true";
    const mountId = c.req.query("mountId")?.trim() || undefined;
    const nodeId = c.req.query("nodeId")?.trim() || undefined;
    await ctx.controlPlane.unmountTaskRepo(c.req.param("id"), c.req.param("slug"), deleteBranch, {
      mountId,
      nodeId,
    });
    return c.json({ ok: true });
  });

  app.post("/api/tasks/:id/close", async (c) => {
    const body = CloseTaskInputSchema.parse(await c.req.json());
    const task = await ctx.controlPlane.closeTask(c.req.param("id"), body);
    return c.json({ task });
  });

  app.post("/api/tasks/:id/reopen", async (c) => {
    const result = await ctx.controlPlane.reopenTask(c.req.param("id"));
    return c.json(result);
  });

  app.delete("/api/tasks/:id", async (c) => {
    const rawBody = await c.req.json().catch(() => ({}));
    const body = DeleteTaskInputSchema.parse(rawBody);
    const result = await ctx.controlPlane.deleteTask(c.req.param("id"), body);
    return c.json(result);
  });

  app.post("/api/tasks/:id/files/list", async (c) => {
    const body = ListTaskFilesInputSchema.parse(await c.req.json().catch(() => ({})));
    const result = await ctx.controlPlane.listTaskFiles(c.req.param("id"), body);
    return c.json(result);
  });

  app.post("/api/tasks/:id/files/read", async (c) => {
    const body = ReadTaskFileInputSchema.parse(await c.req.json());
    const file = await ctx.controlPlane.readTaskFile(c.req.param("id"), body);
    return c.json({ file });
  });

  app.get("/api/tasks/:id/files/raw", async (c) => {
    const filePath = c.req.query("path")?.trim() ?? "";
    if (!filePath) {
      throw new VaelError("VALIDATION_ERROR", "Query parameter 'path' is required");
    }
    const nodeId = c.req.query("nodeId")?.trim() || undefined;
    const forceDownload = c.req.query("download") === "1" || c.req.query("download") === "true";
    const ifNoneMatch = forceDownload ? undefined : (c.req.header("if-none-match") ?? undefined);
    const maxDownloadBytes = forceDownload
      ? ctx.controlPlane.getSettings().maxFileDownloadSizeMb * 1024 * 1024
      : undefined;
    const result = await ctx.controlPlane.readTaskFileRaw(c.req.param("id"), {
      filePath,
      nodeId,
      maxBytes: maxDownloadBytes,
      ifNoneMatch,
    });

    const headers: Record<string, string> = {
      ETag: result.etag,
      "Cache-Control": "private, no-cache",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy":
        "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
      "X-Vael-Display-Path": encodeURIComponent(result.displayPath),
      "X-Vael-Absolute-Path": encodeURIComponent(result.absolutePath),
      "X-Vael-Size-Bytes": String(result.sizeBytes),
    };
    if (result.mountSlug) {
      headers["X-Vael-Mount-Slug"] = encodeURIComponent(result.mountSlug);
    }
    if (result.repoRelativePath) {
      headers["X-Vael-Repo-Relative-Path"] = encodeURIComponent(result.repoRelativePath);
    }
    if (forceDownload) {
      headers["Content-Disposition"] = buildSafeContentDisposition(
        "attachment",
        path.basename(result.displayPath) || "download",
      );
    }

    if (result.notModified) {
      return new Response(null, { status: 304, headers });
    }

    headers["Content-Type"] = result.mimeType || "application/octet-stream";
    headers["Content-Length"] = String(result.sizeBytes);

    if (result.localFilePath) {
      const stream = Readable.toWeb(createReadStream(result.localFilePath)) as ReadableStream;
      return new Response(stream, { status: 200, headers });
    }

    const buf = Buffer.from(result.contentBase64 ?? "", "base64");
    headers["Content-Length"] = String(buf.byteLength);
    return new Response(buf, { status: 200, headers });
  });

  app.get("/api/tasks/:id/terminals", async (c) => {
    const terminals = await ctx.controlPlane.listTaskTerminals(c.req.param("id"));
    return c.json({ terminals });
  });

  app.post("/api/tasks/:id/terminals", async (c) => {
    const body = CreateTerminalInputSchema.parse(await c.req.json().catch(() => ({})));
    const terminal = await ctx.controlPlane.openTaskTerminal(c.req.param("id"), body);
    return c.json({ terminal }, 201);
  });

  app.delete("/api/tasks/:id/terminals/:sessionId", async (c) => {
    await ctx.controlPlane.closeTaskTerminal(c.req.param("id"), c.req.param("sessionId"));
    return c.json({ ok: true });
  });

  // --- Runs, Queue/Steer, Reviews, Counsel, Rewinds, Decisions & Artifacts ---
  app.get("/api/tasks/:id/runs", (c) => {
    const beforeRunId = c.req.query("beforeRunId");
    const upToRunId = c.req.query("upToRunId");
    const rawLimit = c.req.query("limit");
    const compactTools = c.req.query("fullTools") !== "true" && c.req.query("fullTools") !== "1";
    if (beforeRunId || upToRunId || rawLimit !== undefined) {
      const parsedLimit = rawLimit !== undefined ? Number(rawLimit) : undefined;
      const page = ctx.controlPlane.listRunsPage(c.req.param("id"), {
        beforeRunId: beforeRunId || undefined,
        upToRunId: upToRunId || undefined,
        limit: parsedLimit !== undefined && Number.isFinite(parsedLimit) ? parsedLimit : undefined,
        compactTools,
      });
      return c.json(page);
    }
    return c.json({ runs: ctx.controlPlane.listRuns(c.req.param("id"), { compactTools }) });
  });

  app.post("/api/tasks/:id/runs", async (c) => {
    const body = StartRunInputSchema.parse(await c.req.json());
    const run = await ctx.controlPlane.startRun(c.req.param("id"), body);
    return c.json({ run }, 201);
  });

  app.post("/api/tasks/:id/queue", async (c) => {
    const body = EnqueueMessageInputSchema.parse(await c.req.json());
    const result = await ctx.controlPlane.enqueueMessage(c.req.param("id"), body);
    return c.json(result, 201);
  });

  app.patch("/api/tasks/:id/queue/:itemId", async (c) => {
    const body = UpdateQueuedMessageInputSchema.parse(await c.req.json());
    const task = await ctx.controlPlane.updateQueuedMessage(
      c.req.param("id"),
      c.req.param("itemId"),
      body,
    );
    return c.json({ task });
  });

  app.delete("/api/tasks/:id/queue/:itemId", async (c) => {
    const task = await ctx.controlPlane.deleteQueuedMessage(
      c.req.param("id"),
      c.req.param("itemId"),
    );
    return c.json({ task });
  });

  app.delete("/api/tasks/:id/queue", async (c) => {
    const task = await ctx.controlPlane.clearQueuedMessages(c.req.param("id"));
    return c.json({ task });
  });

  app.post("/api/tasks/:id/queue/:itemId/steer", async (c) => {
    const result = await ctx.controlPlane.steerFromQueuedMessage(
      c.req.param("id"),
      c.req.param("itemId"),
    );
    return c.json(result, 201);
  });

  app.post("/api/tasks/:id/queue/resume", async (c) => {
    const result = await ctx.controlPlane.resumeQueuedMessages(c.req.param("id"));
    return c.json(result);
  });

  app.post("/api/tasks/:id/steer", async (c) => {
    const body = SteerTaskInputSchema.parse(await c.req.json());
    const result = await ctx.controlPlane.steerTask(c.req.param("id"), body);
    return c.json(result, 201);
  });

  app.post("/api/tasks/:id/reviews", async (c) => {
    const body = StartReviewInputSchema.parse(await c.req.json());
    const review = await ctx.controlPlane.startReview(c.req.param("id"), body);
    return c.json({ review }, 201);
  });

  app.post("/api/reviews/:reviewId/hand-to-lead", async (c) => {
    const review = await ctx.controlPlane.handReviewToLead(c.req.param("reviewId"));
    return c.json({ review });
  });

  app.post("/api/reviews/:reviewId/dismiss", (c) => {
    const review = ctx.controlPlane.dismissReview(c.req.param("reviewId"));
    return c.json({ review });
  });

  app.get("/api/tasks/:id/counsel/options", async (c) => {
    const options = await ctx.controlPlane.getCounselOptions(c.req.param("id"));
    return c.json({ options });
  });

  app.post("/api/tasks/:id/counsel", async (c) => {
    const body = SeekCounselInputSchema.parse(await c.req.json());
    const counsel = await ctx.controlPlane.seekCounsel(c.req.param("id"), body);
    return c.json({ counsel }, 201);
  });

  app.post("/api/counsel/:counselId/weigh", async (c) => {
    const counsel = await ctx.controlPlane.weighCounsel(c.req.param("counselId"));
    return c.json({ counsel });
  });

  app.post("/api/counsel/:counselId/dismiss", (c) => {
    const counsel = ctx.controlPlane.dismissCounsel(c.req.param("counselId"));
    return c.json({ counsel });
  });

  app.get("/api/runs/:runId", (c) => {
    return c.json({ run: ctx.controlPlane.getRun(c.req.param("runId")) });
  });

  app.get("/api/runs/:runId/tools/:toolId", (c) => {
    const tool = ctx.controlPlane.getRunToolCall(c.req.param("runId"), c.req.param("toolId"));
    return c.json({ tool });
  });

  app.get("/api/runs/:runId/live", async (c) => {
    const rawSince = c.req.query("sinceStreamSeq");
    const parsedSince = rawSince !== undefined ? Number(rawSince) : undefined;
    const sinceStreamSeq =
      parsedSince !== undefined && Number.isFinite(parsedSince) && parsedSince > 0
        ? parsedSince
        : undefined;
    const snapshot = await ctx.controlPlane.getRunLiveSnapshot(c.req.param("runId"), {
      sinceStreamSeq,
    });
    return c.json({ snapshot });
  });

  app.post("/api/tasks/:id/fork-summary", async (c) => {
    const summary = await ctx.controlPlane.previewTaskForkSummary(c.req.param("id"));
    return c.json({ summary });
  });

  app.post("/api/tasks/:id/fork", async (c) => {
    const body = ForkTaskInputSchema.parse(await c.req.json());
    const result = await ctx.controlPlane.forkTask(c.req.param("id"), body);
    return c.json(result, 201);
  });

  app.post("/api/runs/:runId/cancel", async (c) => {
    const run = await ctx.controlPlane.cancelRun(c.req.param("runId"));
    return c.json({ run });
  });

  app.post("/api/runs/:runId/retract", async (c) => {
    const result = await ctx.controlPlane.retractRun(c.req.param("runId"));
    return c.json(result);
  });

  app.post("/api/runs/:runId/retry", async (c) => {
    const run = await ctx.controlPlane.retryRun(c.req.param("runId"));
    return c.json({ run }, 201);
  });

  app.get("/api/runs/:runId/rewind-preview", async (c) => {
    const preview = await ctx.controlPlane.getRunRewindPreview(c.req.param("runId"));
    return c.json({ preview });
  });

  app.post("/api/runs/:runId/rewind", async (c) => {
    const body = RewindRunInputSchema.parse(await c.req.json());
    const result = await ctx.controlPlane.rewindFromRun(c.req.param("runId"), body);
    return c.json(result, 201);
  });

  app.get("/api/rewinds/:rewindId/undo-preview", async (c) => {
    const preview = await ctx.controlPlane.getUndoRewindPreview(c.req.param("rewindId"));
    return c.json({ preview });
  });

  app.post("/api/rewinds/:rewindId/undo", async (c) => {
    const result = await ctx.controlPlane.undoRewind(c.req.param("rewindId"));
    return c.json(result);
  });

  app.post("/api/decisions/:id/respond", async (c) => {
    const body = RespondDecisionInputSchema.parse(await c.req.json());
    const result = await ctx.controlPlane.respondDecision(c.req.param("id"), body);
    return c.json(result);
  });

  app.post("/api/decisions/:id/supersede", async (c) => {
    const rawBody = await c.req.json().catch(() => ({}));
    const body = SupersedeDecisionInputSchema.parse(rawBody);
    const decision = ctx.controlPlane.supersedeDecision(c.req.param("id"), body);
    return c.json({ decision });
  });

  app.post("/api/decisions/:id/restore", (c) => {
    const decision = ctx.controlPlane.restoreDecision(c.req.param("id"));
    return c.json({ decision });
  });

  app.post("/api/tasks/:id/artifacts", async (c) => {
    const body = PublishArtifactInputSchema.parse(await c.req.json());
    const artifact = await ctx.controlPlane.publishArtifact(c.req.param("id"), body);
    return c.json({ artifact }, 201);
  });
}
