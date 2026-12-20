import {
  createPrefixedId,
  modelFamilyLabel,
  modelFamilyOf,
  type OrchestratorReviewStats,
  type PermissionMode,
  type ReviewOutcome,
  type ReviewRecord,
  ReviewTriggerSchema,
  ReviewVerdictSchema,
  type RunRole,
  type RunTranscript,
  VaelError,
} from "@vael/shared";
import { KeyedAsyncLock } from "@vael/shared/locks";
import { and, asc, desc, eq, gte, isNotNull, isNull } from "drizzle-orm";
import { events, reviews, runs, taskRepos, tasks } from "../db/index.js";
import {
  buildHandToLeadPrompt,
  buildReviewPrompt,
  extractFinalAssistantText,
  parseReviewResult,
  selectReviewer,
} from "../review-policy.js";
import { isClosedTaskStatus, isLiveRunStatus } from "../run-lifecycle.js";
import { ControlPlaneService } from "./base.js";
import { parseJsonArray, parseJsonRecord, parseStringRecord } from "./support.js";

type ReviewRow = typeof reviews.$inferSelect;
type RunRow = typeof runs.$inferSelect;

/** Why a review was not started; manual requests surface it, automatic ones log it. */
class ReviewSkipped extends Error {}

function describeAgentModel(agentId: string, model: string): string {
  return model === "default" ? agentId : `${agentId} · ${model}`;
}

/**
 * Automatic cross-family review: when a top-level turn ends with new commits in a mounted repo,
 * a read-only run on a different model family reviews them. The user decides whether the Lead
 * acts on the findings; nothing is fed back automatically.
 */
export class ReviewService extends ControlPlaneService {
  private readonly startLock = new KeyedAsyncLock();

  listReviews(taskId: string): ReviewRecord[] {
    const rows = this.ctx.db
      .select({ review: reviews, mountSlug: taskRepos.mountSlug })
      .from(reviews)
      .innerJoin(taskRepos, eq(taskRepos.id, reviews.mountId))
      .innerJoin(runs, eq(runs.id, reviews.runId))
      .where(and(eq(reviews.taskId, taskId), isNull(runs.supersededByRewindId)))
      .orderBy(asc(reviews.createdAt))
      .all();
    return rows.map((r) => this.mapReviewRow(r.review, r.mountSlug));
  }

  getReview(reviewId: string): ReviewRecord {
    const row = this.ctx.db
      .select({ review: reviews, mountSlug: taskRepos.mountSlug })
      .from(reviews)
      .innerJoin(taskRepos, eq(taskRepos.id, reviews.mountId))
      .where(eq(reviews.id, reviewId))
      .get();
    if (!row) throw new VaelError("NOT_FOUND", `Review '${reviewId}' not found`);
    return this.mapReviewRow(row.review, row.mountSlug);
  }

  /** Keep the latest trigger per mount until review admission or a definitive skip. */
  queueAutoReviewInTx(taskId: string, runId: string): void {
    if (!this.services.agents.getSettings().autoReview) return;
    this.ctx.db
      .update(taskRepos)
      .set({ pendingReviewRunId: runId })
      .where(and(eq(taskRepos.taskId, taskId), eq(taskRepos.status, "mounted")))
      .run();
  }

  private clearPendingReview(mountId: string, runId: string): void {
    this.ctx.db
      .update(taskRepos)
      .set({ pendingReviewRunId: null })
      .where(and(eq(taskRepos.id, mountId), eq(taskRepos.pendingReviewRunId, runId)))
      .run();
  }

  async recoverPendingReviews(nodeId: string): Promise<void> {
    const pending = this.ctx.db
      .select({ id: taskRepos.id, runId: taskRepos.pendingReviewRunId })
      .from(taskRepos)
      .where(
        and(
          eq(taskRepos.nodeId, nodeId),
          eq(taskRepos.status, "mounted"),
          isNotNull(taskRepos.pendingReviewRunId),
        ),
      )
      .all();
    for (const mount of pending) {
      if (mount.runId) await this.maybeAutoReview(mount.runId, mount.id);
    }
  }

  /** Called after a run completes; reviews new commits when it was an editing top-level turn. */
  async maybeAutoReview(runId: string, onlyMountId?: string): Promise<void> {
    if (!this.ctx.sqlite.open) return;
    const run = this.ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
    if (
      !run ||
      run.parentRunId ||
      run.readOnly === 1 ||
      run.triggerKind === "review" ||
      run.status !== "completed" ||
      run.supersededByRewindId
    ) {
      return;
    }
    const mounts = this.ctx.db
      .select()
      .from(taskRepos)
      .where(
        and(
          eq(taskRepos.taskId, run.taskId),
          eq(taskRepos.pendingReviewRunId, runId),
          eq(taskRepos.status, "mounted"),
          onlyMountId ? eq(taskRepos.id, onlyMountId) : undefined,
        ),
      )
      .all();
    for (const mount of mounts) {
      try {
        if (!this.services.agents.getSettings().autoReview)
          throw new ReviewSkipped("Automatic review disabled.");
        await this.startReviewInternal(run.taskId, mount.mountSlug, "auto", run, mount.id);
      } catch (err) {
        if (err instanceof ReviewSkipped) {
          this.ctx.uow.run(() => this.clearPendingReview(mount.id, runId));
          this.ctx.logger.debug(
            { taskId: run.taskId, mount: mount.mountSlug, reason: err.message },
            "Automatic review skipped",
          );
        } else {
          this.ctx.logger.warn(
            { err, taskId: run.taskId, mount: mount.mountSlug },
            "Automatic review failed to start",
          );
        }
      }
    }
  }

  /** Coalesce overlapping turns per mount, including across a reviewer reattach. */
  async resumeDeferredReview(reviewRunId: string): Promise<void> {
    if (!this.ctx.sqlite.open) return;
    const deferred = this.ctx.db
      .select({ payloadJson: events.payloadJson })
      .from(events)
      .where(and(eq(events.runId, reviewRunId), eq(events.type, "review.deferred")))
      .orderBy(desc(events.seq))
      .get();
    if (!deferred) return;
    const { triggerRunId, mountId } = parseJsonRecord(deferred.payloadJson);
    if (typeof triggerRunId === "string" && typeof mountId === "string") {
      await this.maybeAutoReview(triggerRunId, mountId);
    }
  }

  /** Manual review of the commits a mounted repository gained since its last review. */
  async startManualReview(taskId: string, mountSlug: string): Promise<ReviewRecord> {
    try {
      return await this.startReviewInternal(taskId, mountSlug, "manual", null);
    } catch (err) {
      if (err instanceof ReviewSkipped) throw new VaelError("CONFLICT", err.message);
      throw err;
    }
  }

  private async startReviewInternal(
    taskId: string,
    mountSlug: string,
    trigger: "auto" | "manual",
    triggerRun: RunRow | null,
    expectedMountId?: string,
  ): Promise<ReviewRecord> {
    return this.startLock.withLock(`${taskId}:${mountSlug}`, async () => {
      const task = this.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
      if (!task) throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
      if (isClosedTaskStatus(task.status)) throw new ReviewSkipped("The task is closed.");
      const mount = this.ctx.db
        .select()
        .from(taskRepos)
        .where(
          and(
            eq(taskRepos.taskId, taskId),
            eq(taskRepos.mountSlug, mountSlug),
            expectedMountId ? eq(taskRepos.id, expectedMountId) : undefined,
            eq(taskRepos.status, "mounted"),
          ),
        )
        .get();
      if (!mount) throw new VaelError("NOT_FOUND", `Repository '${mountSlug}' is not mounted`);

      if (triggerRun && mount.pendingReviewRunId !== triggerRun.id) {
        throw new ReviewSkipped("The automatic review was superseded.");
      }

      const executor = this.services.nodes.getOnlineExecutor(mount.nodeId);
      const mountRef = {
        mountId: mount.id,
        mountSlug: mount.mountSlug,
        nodeId: mount.nodeId,
        worktreePath: mount.worktreePath,
        branchName: mount.branchName,
        baseRef: mount.baseRef,
      };
      const status = await executor.getMountGitStatus?.(mountRef);
      const headSha = status?.headSha ?? null;
      // The reviewer can settle during the node call. Check and record the pending
      // turn synchronously so its completion cannot miss the request.
      const previous = this.latestEffectiveReview(mount.id);
      if (previous && isLiveRunStatus(previous.runStatus)) {
        if (triggerRun && headSha && previous.review.headSha !== headSha) {
          this.ctx.insertEventInTx({
            taskId,
            runId: previous.review.runId,
            type: "review.deferred",
            payload: { triggerRunId: triggerRun.id, mountId: mount.id, headSha },
            now: Date.now(),
          });
          return this.getReview(previous.review.id);
        }
        throw new ReviewSkipped(`A review of '${mountSlug}' is already running.`);
      }
      if (!headSha) throw new ReviewSkipped(`Could not read HEAD of '${mountSlug}'.`);
      if (previous?.review.headSha === headSha) {
        throw new ReviewSkipped(`No new commits in '${mountSlug}' since the last review.`);
      }
      const baseRef = previous?.review.headSha ?? mount.baseRef;
      const diff = await executor.getRepoDiff({ ...mountRef, baseRef, headRef: headSha });
      if (diff.error) throw new ReviewSkipped(diff.error);
      if (diff.commits.length === 0) {
        throw new ReviewSkipped(`No new commits in '${mountSlug}' since the last review.`);
      }

      const parentRun = triggerRun ?? this.latestTopLevelRun(taskId);
      if (!parentRun) throw new ReviewSkipped("Start a turn before requesting a review.");

      // Everyone who could have written these commits: editing runs since the previous review.
      const implementerRuns = this.ctx.db
        .select({ agentId: runs.agentId, model: runs.model, triggerKind: runs.triggerKind })
        .from(runs)
        .where(
          and(
            eq(runs.taskId, taskId),
            eq(runs.readOnly, 0),
            isNull(runs.supersededByRewindId),
            gte(runs.createdAt, previous?.review.createdAt ?? 0),
          ),
        )
        .all()
        .filter((r) => r.triggerKind !== "review");
      if (implementerRuns.length === 0) {
        implementerRuns.push({
          agentId: parentRun.agentId,
          model: parentRun.model,
          triggerKind: parentRun.triggerKind,
        });
      }
      const implementerFamilies = new Set(
        implementerRuns.map((r) => modelFamilyOf(r.agentId, r.model)),
      );
      const implementerModels = new Set(implementerRuns.map((r) => `${r.agentId}/${r.model}`));

      const caps = await this.services.agents.listOrchestrationCapabilities();
      const reviewer = selectReviewer({
        candidates: caps.readyAgents.filter(
          (a) => a.nodeId === mount.nodeId && (a.status === null || a.status === "ready"),
        ),
        implementerFamilies,
        implementerModels,
      });
      if (!reviewer) {
        throw new ReviewSkipped(
          `No ready model other than the ones that wrote these commits is available on node '${mount.nodeId}'.`,
        );
      }

      const latestRequest =
        this.ctx.db
          .select({ prompt: runs.prompt })
          .from(runs)
          .where(
            and(
              eq(runs.taskId, taskId),
              isNull(runs.parentRunId),
              eq(runs.triggerKind, "user"),
              isNull(runs.supersededByRewindId),
            ),
          )
          .orderBy(desc(runs.createdAt))
          .get()?.prompt ?? null;
      const implementerLabels = [
        ...new Set(implementerRuns.map((r) => describeAgentModel(r.agentId, r.model))),
      ];
      const prompt = buildReviewPrompt({
        taskTitle: task.title,
        latestRequest,
        mountSlug,
        implementers: implementerLabels,
        baseRef,
        headSha,
        diff,
      });

      const familyNote = reviewer.crossFamily
        ? `${modelFamilyLabel(reviewer.family)}, a different family from ${[...implementerFamilies].map(modelFamilyLabel).join(" and ")}`
        : `no other model family is ready, so the same family (${modelFamilyLabel(reviewer.family)})`;
      const reviewId = createPrefixedId("rev");
      const run = await this.services.runs.startRun(
        taskId,
        {
          parentRunId: parentRun.id,
          nodeId: mount.nodeId,
          alias: `review:${mountSlug}`,
          role: "reviewer",
          triggerKind: "review",
          agentId: reviewer.agentId,
          model: reviewer.model,
          cwdScope: `repos/${mountSlug}`,
          prompt,
          readOnly: true,
          providerOptions: {},
          reuseSession: true,
        },
        {
          routing: {
            source: "policy_review",
            reason: `${trigger === "auto" ? "Automatic" : "Requested"} review of ${diff.commits.length} commit${diff.commits.length === 1 ? "" : "s"} in ${mountSlug}; ${familyNote}`,
          },
          suppressHandoff: true,
          afterRunInsertInTx: (runId, now) => {
            if (triggerRun) this.clearPendingReview(mount.id, triggerRun.id);
            this.ctx.db
              .insert(reviews)
              .values({
                id: reviewId,
                taskId,
                mountId: mount.id,
                runId,
                trigger,
                baseRef,
                headSha,
                commitCount: diff.commits.length,
                reviewerFamily: reviewer.family,
                implementerFamiliesJson: JSON.stringify([...implementerFamilies]),
                crossFamily: reviewer.crossFamily ? 1 : 0,
                verdict: null,
                findings: null,
                outcome: "pending",
                outcomeAt: null,
                handedRunId: null,
                createdAt: now,
                completedAt: null,
              })
              .run();
          },
        },
      );
      this.ctx.logger.info(
        { taskId, reviewId, runId: run.id, mountSlug, reviewer: run.agentId, model: run.model },
        "Started review",
      );
      return this.getReview(reviewId);
    });
  }

  /** Records the verdict and findings of a completed review run, inside its completion tx. */
  recordReviewResultInTx(runId: string, transcript: RunTranscript | null, now: number): void {
    const row = this.ctx.db.select().from(reviews).where(eq(reviews.runId, runId)).get();
    if (!row) return;
    const { verdict, findings } = parseReviewResult(extractFinalAssistantText(transcript));
    this.ctx.db
      .update(reviews)
      .set({ verdict, findings, completedAt: now })
      .where(eq(reviews.id, row.id))
      .run();
    this.ctx.insertEventInTx({
      taskId: row.taskId,
      runId,
      type: "review.completed",
      payload: { reviewId: row.id, verdict },
      now,
    });
  }

  /** Starts a Lead turn, as the user, that quotes the review's findings. */
  async handToLead(reviewId: string): Promise<ReviewRecord> {
    const review = this.getReview(reviewId);
    if (review.outcome !== "pending") {
      throw new VaelError("CONFLICT", `Review '${reviewId}' was already ${review.outcome}`);
    }
    if (review.verdict === null) {
      throw new VaelError("CONFLICT", `Review '${reviewId}' has not finished`);
    }
    const reviewRun = this.ctx.db.select().from(runs).where(eq(runs.id, review.runId)).get();
    const lane = this.latestTopLevelRun(review.taskId);
    if (!reviewRun || !lane) {
      throw new VaelError("CONFLICT", "There is no Lead conversation to hand the findings to");
    }
    if (isLiveRunStatus(lane.status)) {
      throw new VaelError(
        "CONFLICT",
        "The Lead is still working. Hand the findings over when its turn ends.",
      );
    }
    const prompt = buildHandToLeadPrompt({
      reviewer: describeAgentModel(reviewRun.agentId, reviewRun.model),
      mountSlug: review.mountSlug,
      commitCount: review.commitCount,
      baseRef: review.baseRef,
      headSha: review.headSha,
      findings: review.findings ?? "",
    });
    await this.services.runs.startRun(
      review.taskId,
      {
        profileId: lane.profileId ?? undefined,
        nodeId: lane.nodeId,
        alias: lane.alias,
        role: lane.role as RunRole,
        triggerKind: "user",
        agentId: lane.agentId,
        model: lane.model,
        cwdScope: lane.cwdScope,
        prompt,
        permissionMode: (lane.permissionMode as PermissionMode) || "auto_edits",
        readOnly: lane.readOnly === 1,
        providerOptions: parseStringRecord(lane.providerOptionsJson),
        reuseSession: true,
      },
      {
        routing: {
          source: lane.profileId ? "user_preset" : "user_selected",
          reason: `Review findings handed to ${describeAgentModel(lane.agentId, lane.model)}`,
        },
        afterRunInsertInTx: (runId, now) => {
          const updated = this.ctx.db
            .update(reviews)
            .set({ outcome: "handed", outcomeAt: now, handedRunId: runId })
            .where(and(eq(reviews.id, reviewId), eq(reviews.outcome, "pending")))
            .run();
          if (updated.changes === 0) {
            throw new VaelError("CONFLICT", `Review '${reviewId}' was already handled`);
          }
        },
      },
    );
    return this.getReview(reviewId);
  }

  dismiss(reviewId: string): ReviewRecord {
    const review = this.getReview(reviewId);
    if (review.outcome !== "pending") {
      throw new VaelError("CONFLICT", `Review '${reviewId}' was already ${review.outcome}`);
    }
    const now = Date.now();
    this.ctx.uow.run(() => {
      this.ctx.db
        .update(reviews)
        .set({ outcome: "dismissed", outcomeAt: now })
        .where(and(eq(reviews.id, reviewId), eq(reviews.outcome, "pending")))
        .run();
      this.ctx.insertEventInTx({
        taskId: review.taskId,
        runId: review.runId,
        type: "review.dismissed",
        payload: { reviewId },
        now,
      });
    });
    return this.getReview(reviewId);
  }

  getStats(since: number): OrchestratorReviewStats {
    const rows = this.ctx.db
      .select({ review: reviews, runStatus: runs.status })
      .from(reviews)
      .innerJoin(runs, eq(runs.id, reviews.runId))
      .where(gte(reviews.createdAt, since))
      .all();
    const stats: OrchestratorReviewStats = {
      total: rows.length,
      crossFamily: 0,
      running: 0,
      failed: 0,
      byVerdict: { clean: 0, issues: 0, blocking: 0, unknown: 0 },
      withFindings: 0,
      handed: 0,
      dismissed: 0,
    };
    for (const { review, runStatus } of rows) {
      if (review.crossFamily === 1) stats.crossFamily += 1;
      const verdict = ReviewVerdictSchema.safeParse(review.verdict);
      if (verdict.success) {
        stats.byVerdict[verdict.data] += 1;
        if (verdict.data !== "clean") {
          stats.withFindings += 1;
          if (review.outcome === "handed") stats.handed += 1;
          if (review.outcome === "dismissed") stats.dismissed += 1;
        }
      } else if (runStatus === "failed" || runStatus === "cancelled") {
        stats.failed += 1;
      } else {
        stats.running += 1;
      }
    }
    return stats;
  }

  /** Latest review of a mount whose run did not fail, i.e. the one that covers its head. */
  private latestEffectiveReview(mountId: string): { review: ReviewRow; runStatus: string } | null {
    const rows = this.ctx.db
      .select({ review: reviews, runStatus: runs.status })
      .from(reviews)
      .innerJoin(runs, eq(runs.id, reviews.runId))
      .where(and(eq(reviews.mountId, mountId), isNull(runs.supersededByRewindId)))
      .orderBy(desc(reviews.createdAt))
      .all();
    return rows.find((r) => r.runStatus !== "failed" && r.runStatus !== "cancelled") ?? null;
  }

  private latestTopLevelRun(taskId: string): RunRow | null {
    return (
      this.ctx.db
        .select()
        .from(runs)
        .where(
          and(eq(runs.taskId, taskId), isNull(runs.parentRunId), isNull(runs.supersededByRewindId)),
        )
        .orderBy(desc(runs.createdAt))
        .get() ?? null
    );
  }

  private mapReviewRow(row: ReviewRow, mountSlug: string): ReviewRecord {
    const trigger = ReviewTriggerSchema.safeParse(row.trigger);
    const verdict = ReviewVerdictSchema.safeParse(row.verdict);
    return {
      id: row.id,
      taskId: row.taskId,
      mountId: row.mountId,
      mountSlug,
      runId: row.runId,
      trigger: trigger.success ? trigger.data : "auto",
      baseRef: row.baseRef,
      headSha: row.headSha,
      commitCount: row.commitCount,
      reviewerFamily: row.reviewerFamily,
      implementerFamilies: parseJsonArray(row.implementerFamiliesJson),
      crossFamily: row.crossFamily === 1,
      verdict: verdict.success ? verdict.data : null,
      findings: row.findings,
      outcome: (row.outcome as ReviewOutcome) || "pending",
      outcomeAt: row.outcomeAt,
      handedRunId: row.handedRunId,
      createdAt: row.createdAt,
      completedAt: row.completedAt,
    };
  }
}
