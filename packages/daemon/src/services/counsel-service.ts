import {
  type CounselAdviser,
  type CounselAnswerRecord,
  type CounselOptions,
  CounselOutcomeSchema,
  CounselPositionSchema,
  type CounselRecord,
  createPrefixedId,
  modelFamilyLabel,
  modelFamilyOf,
  type OrchestratorCounselStats,
  parseCounselAnswer,
  parseCounselWeighing,
  type RunRecord,
  type RunStatus,
  type RunTranscript,
  type SeekCounselInput,
  VaelError,
} from "@vael/shared";
import { and, asc, eq, gte, isNull } from "drizzle-orm";
import {
  buildAdviserPrompt,
  buildWeighPrompt,
  findQuestionRun,
  selectAdvisers,
} from "../counsel-policy.js";
import { counselAnswers, counselRequests, runs, tasks } from "../db/index.js";
import { extractFinalAssistantText } from "../review-policy.js";
import { isClosedTaskStatus, isLiveRunStatus, isTerminalRunStatus } from "../run-lifecycle.js";
import { ControlPlaneService } from "./base.js";
import { continuationInput, describeAgentModel } from "./support.js";

type CounselRow = typeof counselRequests.$inferSelect;
type RunRow = typeof runs.$inferSelect;

/** Everything an adviser needs besides the question itself. */
interface AdviserBrief {
  target: RunRow;
  question: string;
  context: string;
  attachmentIds: string[];
}

function describeAdviser(family: string, agentId: string, model: string): string {
  return `${modelFamilyLabel(family)} (${describeAgentModel(agentId, model)})`;
}

/**
 * Counsel: after the Lead answered, the user can put the same question to other model families.
 * Advisers run blind to the Lead's answer in fresh sessions without Vael's orchestration MCP
 * tools, and nothing reaches the Lead until the user asks it to weigh the answers.
 */
export class CounselService extends ControlPlaneService {
  listCounsels(taskId: string): CounselRecord[] {
    return this.ctx.db
      .select({ request: counselRequests })
      .from(counselRequests)
      .innerJoin(runs, eq(runs.id, counselRequests.targetRunId))
      .where(and(eq(counselRequests.taskId, taskId), isNull(runs.supersededByRewindId)))
      .orderBy(asc(counselRequests.createdAt))
      .all()
      .map(({ request }) => this.mapCounselRow(request));
  }

  getCounsel(counselId: string): CounselRecord {
    return this.mapCounselRow(this.getRow(counselId));
  }

  /** The question to start from and the models that can answer it independently. */
  async getOptions(taskId: string): Promise<CounselOptions> {
    this.requireEnabled();
    const target = this.requireAnsweredTurn(taskId);
    const { question } = this.questionOf(target);
    const leadFamily = modelFamilyOf(target.agentId, target.model);
    const caps = await this.services.agents.listOrchestrationCapabilities();
    return {
      targetRunId: target.id,
      question,
      leadFamily,
      advisers: selectAdvisers(
        caps.readyAgents.filter(
          (a) => a.nodeId === target.nodeId && (a.status === null || a.status === "ready"),
        ),
        leadFamily,
      ),
    };
  }

  async seek(taskId: string, input: SeekCounselInput): Promise<CounselRecord> {
    this.requireEnabled();
    const options = await this.getOptions(taskId);
    const advisers = [...new Set(input.families)].map((family) => {
      const adviser = options.advisers.find((a) => a.family === family);
      if (!adviser) {
        throw new VaelError("CONFLICT", `No ${modelFamilyLabel(family)} model is ready to advise`);
      }
      return adviser;
    });

    return this.ctx.withTaskLock(taskId, async () => {
      const target = this.requireAnsweredTurn(taskId);
      if (target.id !== input.targetRunId) {
        throw new VaelError(
          "CONFLICT",
          "The conversation moved on. Seek counsel on the latest answer.",
        );
      }
      const open = this.listCounsels(taskId).find(
        (c) => c.targetRunId === target.id && c.outcome !== "dismissed",
      );
      if (open) throw new VaelError("CONFLICT", "Counsel on this answer was already requested");

      const counselId = createPrefixedId("cns");
      const brief = this.buildBrief(target, input.question);
      for (const [ordinal, adviser] of advisers.entries()) {
        const answerId = createPrefixedId("cna");
        try {
          await this.startAdviser(brief, adviser, (runId, now) => {
            if (ordinal === 0) {
              this.ctx.db
                .insert(counselRequests)
                .values({
                  id: counselId,
                  taskId,
                  targetRunId: target.id,
                  question: brief.question,
                  createdAt: now,
                })
                .run();
              this.ctx.insertEventInTx({
                taskId,
                runId: target.id,
                type: "counsel.requested",
                payload: { counselId, families: advisers.map((a) => a.family) },
                now,
              });
            }
            this.ctx.db
              .insert(counselAnswers)
              .values({ id: answerId, counselId, ordinal, runId, family: adviser.family })
              .run();
          });
        } catch (err) {
          // An adviser that was admitted but could not be dispatched is a failed run, and its
          // card already says why. Anything earlier left no trace, so the user has to hear it.
          const admitted = this.ctx.db
            .select({ id: counselAnswers.id })
            .from(counselAnswers)
            .where(eq(counselAnswers.id, answerId))
            .get();
          if (!admitted) throw err;
        }
      }
      return this.getCounsel(counselId);
    });
  }

  /** Puts the same question to an adviser again after its run failed or was stopped. */
  async askAgain(runId: string): Promise<RunRecord> {
    const found = this.answerOfRun(runId);
    if (!found) throw new VaelError("NOT_FOUND", `Run '${runId}' does not belong to any counsel`);
    return this.ctx.withTaskLock(found.request.taskId, async () => {
      const current = this.answerOfRun(runId);
      const counsel = current ? this.mapCounselRow(current.request) : null;
      const target = counsel ? this.getRunRow(counsel.targetRunId) : null;
      if (!current || !counsel || !target) {
        throw new VaelError("CONFLICT", "This adviser was already asked again");
      }
      const { run, answer } = current;
      if (counsel.outcome !== "pending") {
        throw new VaelError("CONFLICT", `This counsel was already ${counsel.outcome}`);
      }
      if (!isTerminalRunStatus(run.status) || answer.answer !== null) {
        throw new VaelError("CONFLICT", "This adviser is still working or has already answered");
      }
      return this.startAdviser(
        this.buildBrief(target, counsel.question),
        { agentId: run.agentId, model: run.model, family: answer.family },
        (retryId) => {
          this.ctx.db
            .update(counselAnswers)
            .set({ runId: retryId })
            .where(and(eq(counselAnswers.id, answer.id), eq(counselAnswers.runId, runId)))
            .run();
        },
        runId,
      );
    });
  }

  /** Starts a Lead turn, as the user, that quotes the answers in full. */
  async weigh(counselId: string): Promise<CounselRecord> {
    const row = this.getRow(counselId);
    const counsel = this.requirePending(row);
    if (counsel.answers.some((a) => !isTerminalRunStatus(a.status))) {
      throw new VaelError("CONFLICT", "An adviser is still working");
    }
    const answers = counsel.answers.flatMap((a) =>
      a.answer
        ? [{ adviser: describeAdviser(a.family, a.agentId, a.model), answer: a.answer }]
        : [],
    );
    if (answers.length === 0) throw new VaelError("CONFLICT", "No adviser has answered yet");

    const lane = this.services.runs.latestTopLevelRun(row.taskId);
    if (!lane) throw new VaelError("CONFLICT", "There is no Lead conversation to continue");
    if (isLiveRunStatus(lane.status)) {
      throw new VaelError(
        "CONFLICT",
        "The Lead is still working. Ask it to weigh the answers when its turn ends.",
      );
    }
    await this.services.runs.startRun(
      row.taskId,
      continuationInput(lane, "user", buildWeighPrompt({ question: row.question, answers })),
      {
        routing: {
          source: lane.profileId ? "user_preset" : "user_selected",
          reason: `Counsel handed to ${describeAgentModel(lane.agentId, lane.model)}`,
        },
        afterRunInsertInTx: (runId, now) =>
          this.settleInTx(row, { outcome: "weighed", outcomeAt: now, weighedRunId: runId }),
      },
    );
    return this.getCounsel(counselId);
  }

  dismiss(counselId: string): CounselRecord {
    const row = this.getRow(counselId);
    this.requirePending(row);
    const now = Date.now();
    this.ctx.uow.run(() => {
      this.settleInTx(row, { outcome: "dismissed", outcomeAt: now, weighedRunId: null });
      this.ctx.insertEventInTx({
        taskId: row.taskId,
        runId: row.targetRunId,
        type: "counsel.dismissed",
        payload: { counselId },
        now,
      });
    });
    return this.getCounsel(counselId);
  }

  /** Extracts an adviser's trimmed answer text from its transcript, or "" if empty. */
  extractAnswer(transcript: RunTranscript | null): string {
    // The reply is usually the text after the last tool call; look further back only when the
    // requested headings are there instead.
    const tail = extractFinalAssistantText(transcript).trim();
    const whole = transcript?.assistantText.trim() ?? "";
    return !parseCounselAnswer(tail) && parseCounselAnswer(whole) ? whole : tail;
  }

  /** Records an adviser's non-empty reply inside its run's completion transaction. */
  recordAnswerInTx(runId: string, answer: string, now: number): void {
    const found = this.answerOfRun(runId);
    if (!found) return;
    const trimmed = answer.trim();
    if (!trimmed) return;
    this.ctx.db
      .update(counselAnswers)
      .set({ answer: trimmed, completedAt: now })
      .where(eq(counselAnswers.id, found.answer.id))
      .run();
    this.ctx.insertEventInTx({
      taskId: found.request.taskId,
      runId,
      type: "counsel.answered",
      payload: { counselId: found.request.id, family: found.answer.family },
      now,
    });
  }

  /** Records where the Lead ended up, when a completed Lead turn was a weighing. */
  recordWeighingInTx(runId: string, transcript: RunTranscript | null, now: number): void {
    const row = this.ctx.db
      .select()
      .from(counselRequests)
      .where(eq(counselRequests.weighedRunId, runId))
      .get();
    if (!row) return;
    const { position, conclusion } = parseCounselWeighing(extractFinalAssistantText(transcript));
    this.ctx.db
      .update(counselRequests)
      .set({ position, conclusion })
      .where(eq(counselRequests.id, row.id))
      .run();
    this.ctx.insertEventInTx({
      taskId: row.taskId,
      runId,
      type: "counsel.weighed",
      payload: { counselId: row.id, position },
      now,
    });
  }

  /** Keeps a weighing attached to its counsel when the user retries a failed Lead turn. */
  moveWeighingInTx(fromRunId: string, toRunId: string): void {
    this.ctx.db
      .update(counselRequests)
      .set({ weighedRunId: toRunId, position: null, conclusion: null })
      .where(eq(counselRequests.weighedRunId, fromRunId))
      .run();
  }

  getStats(since: number): OrchestratorCounselStats {
    const stats: OrchestratorCounselStats = {
      total: 0,
      pending: 0,
      weighed: 0,
      dismissed: 0,
      byPosition: { kept: 0, revised: 0, changed: 0, unknown: 0 },
    };
    const rows = this.ctx.db
      .select()
      .from(counselRequests)
      .where(gte(counselRequests.createdAt, since))
      .all();
    for (const row of rows) {
      stats.total += 1;
      stats[CounselOutcomeSchema.catch("pending").parse(row.outcome)] += 1;
      const position = CounselPositionSchema.safeParse(row.position);
      if (position.success) stats.byPosition[position.data] += 1;
    }
    return stats;
  }

  private startAdviser(
    brief: AdviserBrief,
    adviser: Pick<CounselAdviser, "agentId" | "model" | "family">,
    afterRunInsertInTx: (runId: string, now: number) => void,
    retriedFromRunId?: string,
  ): Promise<RunRecord> {
    const { target } = brief;
    return this.services.runs.startRun(
      target.taskId,
      {
        parentRunId: target.id,
        retriedFromRunId,
        nodeId: target.nodeId,
        alias: `counsel:${adviser.family}`,
        role: "reviewer",
        triggerKind: "counsel",
        agentId: adviser.agentId,
        model: adviser.model,
        cwdScope: target.cwdScope,
        prompt: buildAdviserPrompt(brief.question),
        attachmentIds: brief.attachmentIds,
        readOnly: false,
        permissionMode: "full_auto",
        providerOptions: {},
        // A fresh session every time: an earlier one would already know the conversation.
        reuseSession: false,
      },
      {
        routing: {
          source: "user_selected",
          reason: `Counsel from ${modelFamilyLabel(adviser.family)}, independent of the Lead's ${modelFamilyLabel(modelFamilyOf(target.agentId, target.model))}`,
        },
        suppressHandoff: true,
        initialDeltaContextMd: brief.context,
        afterRunInsertInTx,
      },
    );
  }

  private requireEnabled(): void {
    if (!this.services.agents.getSettings().counselEnabled) {
      throw new VaelError(
        "CONFLICT",
        "Counsel is an experimental feature and is currently disabled. Enable it in Settings › General.",
      );
    }
  }

  /** The latest Lead turn, which must have ended with an answer. */
  private requireAnsweredTurn(taskId: string): RunRow {
    const task = this.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!task) throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
    if (isClosedTaskStatus(task.status)) throw new VaelError("CONFLICT", "The task is closed");
    const target = this.services.runs.latestTopLevelRun(taskId);
    if (target?.status !== "completed") {
      throw new VaelError("CONFLICT", "Counsel is available once the Lead has answered");
    }
    return target;
  }

  /**
   * The question a Lead turn answered, the run that asked it, and the conversation before it.
   */
  private questionOf(target: RunRow): { question: string; asked: RunRow; prior: RunRow[] } {
    const topLevel = this.ctx.db
      .select()
      .from(runs)
      .where(
        and(
          eq(runs.taskId, target.taskId),
          isNull(runs.parentRunId),
          isNull(runs.supersededByRewindId),
        ),
      )
      .orderBy(asc(runs.createdAt), asc(runs.id))
      .all();
    const weighings = this.ctx.db
      .select()
      .from(counselRequests)
      .where(and(eq(counselRequests.taskId, target.taskId), eq(counselRequests.outcome, "weighed")))
      .all();
    const weighedTargets = new Map(
      weighings.flatMap((w) => (w.weighedRunId ? [[w.weighedRunId, w.targetRunId] as const] : [])),
    );
    const asked = findQuestionRun(topLevel, target.id, weighedTargets) ?? target;
    // The user may have reworded the question last time; start from that wording.
    const reworded = weighings.find((w) => w.weighedRunId === target.id)?.question;
    return {
      question: reworded ?? asked.prompt,
      asked,
      prior: topLevel.slice(
        0,
        topLevel.findIndex((r) => r.id === asked.id),
      ),
    };
  }

  private buildBrief(target: RunRow, question: string): AdviserBrief {
    const { asked, prior } = this.questionOf(target);
    const attachments = this.services.attachments.getAttachmentsByRunIds([asked.id]).get(asked.id);
    return {
      target,
      question,
      context: this.services.prompts.buildCounselContextForTask(target.taskId, prior),
      attachmentIds: (attachments ?? []).map((a) => a.id),
    };
  }

  private getRow(counselId: string): CounselRow {
    const row = this.ctx.db
      .select()
      .from(counselRequests)
      .where(eq(counselRequests.id, counselId))
      .get();
    if (!row) throw new VaelError("NOT_FOUND", `Counsel '${counselId}' not found`);
    return row;
  }

  private getRunRow(runId: string): RunRow | null {
    return this.ctx.db.select().from(runs).where(eq(runs.id, runId)).get() ?? null;
  }

  private requirePending(row: CounselRow): CounselRecord {
    const counsel = this.mapCounselRow(row);
    if (counsel.outcome !== "pending") {
      throw new VaelError("CONFLICT", `This counsel was already ${counsel.outcome}`);
    }
    return counsel;
  }

  /** Records what the user did, refusing when someone else decided since `seen` was read. */
  private settleInTx(
    seen: CounselRow,
    patch: Pick<CounselRow, "outcome" | "outcomeAt" | "weighedRunId">,
  ): void {
    const updated = this.ctx.db
      .update(counselRequests)
      .set({ ...patch, position: null, conclusion: null })
      .where(
        and(
          eq(counselRequests.id, seen.id),
          eq(counselRequests.outcome, seen.outcome),
          seen.weighedRunId
            ? eq(counselRequests.weighedRunId, seen.weighedRunId)
            : isNull(counselRequests.weighedRunId),
        ),
      )
      .run();
    if (updated.changes === 0) {
      throw new VaelError("CONFLICT", "This counsel was already handled");
    }
  }

  private answerOfRun(runId: string) {
    return this.ctx.db
      .select({ answer: counselAnswers, request: counselRequests, run: runs })
      .from(counselAnswers)
      .innerJoin(counselRequests, eq(counselRequests.id, counselAnswers.counselId))
      .innerJoin(runs, eq(runs.id, counselAnswers.runId))
      .where(eq(counselAnswers.runId, runId))
      .get();
  }

  private mapCounselRow(row: CounselRow): CounselRecord {
    const answers = this.ctx.db
      .select({ answer: counselAnswers, run: runs })
      .from(counselAnswers)
      .innerJoin(runs, eq(runs.id, counselAnswers.runId))
      .where(eq(counselAnswers.counselId, row.id))
      .orderBy(asc(counselAnswers.ordinal))
      .all()
      .map(
        ({ answer, run }): CounselAnswerRecord => ({
          id: answer.id,
          runId: run.id,
          agentId: run.agentId,
          model: run.model,
          family: answer.family,
          status: run.status as RunStatus,
          errorMessage: run.errorMessage,
          answer: answer.answer,
          completedAt: answer.completedAt,
        }),
      );
    // A weighing the user rewound never happened as far as the conversation is concerned.
    const weighed = row.weighedRunId ? this.getRunRow(row.weighedRunId) : null;
    const active = weighed && !weighed.supersededByRewindId ? weighed : null;
    const outcome = CounselOutcomeSchema.catch("pending").parse(row.outcome);
    const rewound = outcome === "weighed" && !active;
    return {
      id: row.id,
      taskId: row.taskId,
      targetRunId: row.targetRunId,
      question: row.question,
      outcome: rewound ? "pending" : outcome,
      outcomeAt: rewound ? null : row.outcomeAt,
      weighedRunId: active?.id ?? null,
      weighedRunStatus: (active?.status as RunStatus | undefined) ?? null,
      position: active ? CounselPositionSchema.nullable().catch(null).parse(row.position) : null,
      conclusion: active ? row.conclusion : null,
      createdAt: row.createdAt,
      answers,
    };
  }
}
