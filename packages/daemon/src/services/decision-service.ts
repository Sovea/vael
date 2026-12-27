import type {
  DecisionOption,
  DecisionRecord,
  RequestDecisionInput,
  RespondDecisionInput,
  RunRecord,
  RunStatus,
  SupersedeDecisionInput,
  WaitRunsInput,
} from "@vael/shared";
import { BRAND, createPrefixedId, VaelError } from "@vael/shared";
import { and, asc, desc, eq, getTableColumns, inArray, isNull } from "drizzle-orm";
import { decisions, events, runs, tasks } from "../db/index.js";
import { isClosedTaskStatus, isLiveRunStatus, terminalRunPatch } from "../run-lifecycle.js";
import { ControlPlaneService } from "./base.js";
import { continuationInput, parseJsonArray } from "./support.js";

export class DecisionService extends ControlPlaneService {
  // --- Async Suspend & Reactive Wakeup for Delegated Child Runs ---

  // A scoped worker keeps its unique alias through decision resumes and nested wakeups.
  // Follow that lane so a suspended child's replacement must itself finish before we wake.
  private waitTargets(parent: typeof runs.$inferSelect, ids: string[]) {
    const targets = this.ctx.db
      .select()
      .from(runs)
      .where(and(eq(runs.taskId, parent.taskId), inArray(runs.id, ids)))
      .all();
    if (!parent.integrationTurnId) return targets;
    if (
      targets.length !== ids.length ||
      targets.some(
        (r) => r.integrationTurnId !== parent.integrationTurnId || r.parentRunId !== parent.id,
      )
    )
      throw new VaelError("FORBIDDEN", "Only direct children of this turn can be awaited");
    const turnId = parent.integrationTurnId;
    return targets.map(
      (child) =>
        this.ctx.db
          .select(getTableColumns(runs))
          .from(runs)
          .innerJoin(events, and(eq(events.runId, runs.id), eq(events.type, "run.started")))
          .where(
            and(
              eq(runs.integrationTurnId, turnId),
              eq(runs.parentRunId, parent.id),
              eq(runs.alias, child.alias),
            ),
          )
          .orderBy(desc(events.seq))
          .limit(1)
          .get() ?? child,
    );
  }

  waitForRuns(
    taskId: string,
    parentRunId: string,
    input: WaitRunsInput,
  ): {
    status: "waiting" | "already_settled";
    runIds: string[];
    runs: Array<{
      id: string;
      alias: string;
      profileId: string | null;
      status: RunStatus;
      summary: string | null;
      errorMessage: string | null;
    }>;
    instruction: string;
  } {
    const uniqueRunIds = [...new Set(input.runIds)];
    if (uniqueRunIds.includes(parentRunId)) {
      throw new VaelError("VALIDATION_ERROR", "A run cannot wait on itself");
    }

    const parent = this.ctx.db.select().from(runs).where(eq(runs.id, parentRunId)).get();
    if (!parent || parent.taskId !== taskId) {
      throw new VaelError("NOT_FOUND", `Parent run '${parentRunId}' not found in task '${taskId}'`);
    }

    if (parent.integrationTurnId && !isLiveRunStatus(parent.status))
      throw new VaelError("CONFLICT", "Parent is no longer live");
    const targets = this.waitTargets(parent, uniqueRunIds);
    if (targets.length !== uniqueRunIds.length) {
      const found = new Set(targets.map((r) => r.id));
      const missing = uniqueRunIds.filter((id) => !found.has(id));
      throw new VaelError(
        "NOT_FOUND",
        `Unknown run ID(s) in task '${taskId}': ${missing.join(", ")}`,
      );
    }

    const terminal = new Set<string>(["completed", "failed", "cancelled"]);
    const summaries = targets.map((r) => ({
      id: r.id,
      alias: r.alias,
      profileId: r.profileId ?? null,
      status: r.status as RunStatus,
      summary: r.summary,
      errorMessage: r.errorMessage,
    }));

    if (targets.every((r) => terminal.has(r.status))) {
      return {
        status: "already_settled",
        runIds: uniqueRunIds,
        runs: summaries,
        instruction: "All requested child runs have already settled. You may continue immediately.",
      };
    }

    const now = Date.now();
    this.ctx.uow.run(() => {
      // Record the wait intent without mutating status out of "running".
      // The run transitions to "waiting_children" only once its ACP turn truly exits ("finished").
      this.ctx.db
        .update(runs)
        .set({
          waitingForRunIdsJson: JSON.stringify(uniqueRunIds),
          resumeNote: input.note?.trim() || null,
        })
        .where(eq(runs.id, parentRunId))
        .run();

      this.ctx.insertEventInTx({
        taskId,
        runId: parentRunId,
        nodeId: parent.nodeId,
        type: "run.waiting_children",
        payload: {
          runId: parentRunId,
          waitingForRunIds: uniqueRunIds,
          note: input.note?.trim() || null,
        },
        now,
      });
    });

    return {
      status: "waiting",
      runIds: uniqueRunIds,
      runs: summaries,
      instruction: `Stop your turn cleanly now. ${BRAND.name} has recorded your wait set and will automatically resume your session with full results once your current turn exits and all delegated runs finish.`,
    };
  }

  async maybeWakeWaitingParents(taskId: string): Promise<void> {
    if (!this.ctx.sqlite.open) return;
    await this.ctx.withTaskLock(taskId, async () => {
      if (!this.ctx.sqlite.open) return;
      const task = this.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
      if (!task || task.status === "completed" || task.status === "killed") return;

      const waitingParents = this.ctx.db
        .select()
        .from(runs)
        .where(
          and(
            eq(runs.taskId, taskId),
            eq(runs.status, "waiting_children"),
            isNull(runs.supersededByRewindId),
          ),
        )
        .all();

      const terminal = new Set<string>(["completed", "failed", "cancelled"]);

      for (const parent of waitingParents) {
        // Wait until the parent's own ACP turn has completely unwound
        if (this.services.runs.activeRunPromises.has(parent.id)) continue;

        const waitIds = parseJsonArray(parent.waitingForRunIdsJson);
        if (waitIds.length === 0) continue;

        const children = this.waitTargets(parent, waitIds);
        if (children.length < waitIds.length) continue;
        if (!children.every((c) => terminal.has(c.status))) continue;

        const resultLines = children.map((c) => {
          const label = c.profileId ? `${c.alias} [profile:${c.profileId}]` : c.alias;
          const detail =
            c.status === "failed"
              ? `ERROR: ${c.errorMessage ?? "unknown error"}`
              : (c.summary ?? "completed");
          return `- **${label}** (\`${c.id}\`, ${c.agentId}/${c.model}, cwd=\`${c.cwdScope}\`) → **${c.status}**:\n  ${detail}`;
        });

        const resumePrompt = [
          "All delegated child runs you were waiting on have settled:",
          "",
          ...resultLines,
          ...(parent.resumeNote ? ["", `Your continuation note: ${parent.resumeNote}`] : []),
          "",
          "Please synthesize these results and continue the task.",
        ].join("\n");

        try {
          await this.services.runs.startRun(
            taskId,
            continuationInput(parent, "child_wakeup", resumePrompt),
            {
              integrationTurnId: parent.integrationTurnId,
              suppressHandoff: Boolean(parent.integrationTurnId),
              // Claim the wait in the same commit as the new run and start command.
              afterRunInsertInTx: (resumedRunId, now) => {
                this.ctx.transitionRunInTx(parent, "completed", terminalRunPatch("completed", now));
                this.ctx.insertEventInTx({
                  taskId,
                  runId: parent.id,
                  nodeId: parent.nodeId,
                  type: "run.children_settled",
                  payload: { parentRunId: parent.id, settledRunIds: waitIds, resumedRunId },
                  now,
                });
              },
            },
          );
        } catch (err) {
          this.ctx.logger.warn(
            { err, taskId, parentRunId: parent.id },
            "Failed to automatically resume parent run after children settled",
          );
        }
      }
    });
  }

  // --- Async Suspend & Resume Decisions ---

  requestDecision(
    taskId: string,
    runId: string,
    input: RequestDecisionInput,
  ): { decision: DecisionRecord; status: "pending"; instruction: string } {
    const task = this.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!task) throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
    const run = this.ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
    if (!run || run.taskId !== taskId) {
      throw new VaelError("NOT_FOUND", `Run '${runId}' not found in task '${taskId}'`);
    }

    if (
      run.integrationTurnId &&
      (!isLiveRunStatus(run.status) ||
        input.options.some((o) => o.id.length > 256) ||
        new Set(input.options.map((o) => o.id)).size !== input.options.length ||
        (!input.options.length && !input.allowFreeform))
    ) {
      throw new VaelError("VALIDATION_ERROR", "Invalid integration decision");
    }

    const decisionId = createPrefixedId("dec");
    const now = Date.now();

    this.ctx.uow.run(() => {
      this.ctx.db
        .insert(decisions)
        .values({
          id: decisionId,
          taskId,
          runId,
          title: input.title,
          contextMd: input.contextMd,
          optionsJson: JSON.stringify(input.options),
          allowFreeform: input.allowFreeform ? 1 : 0,
          status: "pending",
          selectedOption: null,
          answerText: null,
          createdAt: now,
          answeredAt: null,
        })
        .run();

      // Leave runs.status as "running" while the turn is still executing; it will transition
      // cleanly to "waiting_decision" when the ACP turn emits "finished".
      this.ctx.transitionTaskInTx(taskId, "needs_decision", { updatedAt: now });

      this.ctx.insertEventInTx({
        taskId,
        runId,
        nodeId: run.nodeId,
        type: "decision.requested",
        payload: {
          decisionId,
          title: input.title,
          options: input.options,
        },
        now,
      });
    });

    return {
      decision: this.getDecision(decisionId),
      status: "pending",
      instruction: `Decision card submitted to the human Decision Inbox. End your current turn cleanly; ${BRAND.name} will automatically resume your session with the user's decision.`,
    };
  }

  getDecision(decisionId: string): DecisionRecord {
    const row = this.ctx.db.select().from(decisions).where(eq(decisions.id, decisionId)).get();
    if (!row) throw new VaelError("NOT_FOUND", `Decision '${decisionId}' not found`);
    return this.mapDecisionRow(row);
  }

  listDecisions(taskId: string): DecisionRecord[] {
    const activeRunIds = new Set(
      this.ctx.db
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.taskId, taskId), isNull(runs.supersededByRewindId)))
        .all()
        .map((r) => r.id),
    );
    return this.ctx.db
      .select()
      .from(decisions)
      .where(eq(decisions.taskId, taskId))
      .orderBy(asc(decisions.createdAt))
      .all()
      .filter((r) => activeRunIds.has(r.runId))
      .map((r) => this.mapDecisionRow(r));
  }

  async respondDecision(
    decisionId: string,
    input: RespondDecisionInput,
  ): Promise<{ decision: DecisionRecord; resumedRun: RunRecord | null }> {
    const initialDecision = this.ctx.db
      .select({ taskId: decisions.taskId })
      .from(decisions)
      .where(eq(decisions.id, decisionId))
      .get();
    if (!initialDecision) {
      throw new VaelError("NOT_FOUND", `Decision '${decisionId}' not found`);
    }

    // Answer atomically under the task lock so concurrent answers cannot both resume the run.
    const { existing, originalRun } = await this.ctx.withTaskLock(
      initialDecision.taskId,
      async () => {
        const existing = this.ctx.db
          .select()
          .from(decisions)
          .where(eq(decisions.id, decisionId))
          .get();
        if (!existing) {
          throw new VaelError("NOT_FOUND", `Decision '${decisionId}' not found`);
        }
        if (existing.status !== "pending") {
          throw new VaelError(
            "CONFLICT",
            `Decision '${decisionId}' is already '${existing.status}'`,
          );
        }
        if (!input.selectedOption && !input.answerText) {
          throw new VaelError(
            "VALIDATION_ERROR",
            "Either selectedOption or answerText must be provided",
          );
        }

        const originalRun = this.ctx.db
          .select()
          .from(runs)
          .where(eq(runs.id, existing.runId))
          .get();
        const task = this.ctx.db.select().from(tasks).where(eq(tasks.id, existing.taskId)).get();
        if (
          !task ||
          isClosedTaskStatus(task.status) ||
          !originalRun ||
          originalRun.supersededByRewindId
        ) {
          throw new VaelError(
            "CONFLICT",
            "Cannot answer a decision from a closed or superseded turn",
          );
        }
        const now = Date.now();
        let selectedOptionLabel: string | null = null;
        let selectedOptionDescription: string | null = null;
        if (input.selectedOption) {
          try {
            const parsed = JSON.parse(existing.optionsJson) as unknown;
            if (Array.isArray(parsed)) {
              const matched = (parsed as DecisionOption[]).find(
                (opt) => opt.id === input.selectedOption,
              );
              if (matched) {
                selectedOptionLabel = matched.label;
                selectedOptionDescription = matched.description ?? null;
              }
            }
          } catch {
            // Keep null metadata if stored options JSON is malformed
          }
        }

        this.ctx.uow.run(() => {
          this.ctx.db
            .update(decisions)
            .set({
              status: "answered",
              resumePending: 1,
              selectedOption: input.selectedOption ?? null,
              answerText: input.answerText ?? null,
              answeredAt: now,
            })
            .where(eq(decisions.id, decisionId))
            .run();

          const remainingPending = this.ctx.db
            .select({ id: decisions.id })
            .from(decisions)
            .innerJoin(runs, eq(decisions.runId, runs.id))
            .where(
              and(
                eq(decisions.taskId, existing.taskId),
                eq(decisions.status, "pending"),
                isNull(runs.supersededByRewindId),
              ),
            )
            .all();

          if (remainingPending.length === 0) {
            this.ctx.transitionTaskInTx(existing.taskId, "active", { updatedAt: now });
          }

          this.ctx.insertEventInTx({
            taskId: existing.taskId,
            runId: existing.runId,
            nodeId: originalRun.nodeId,
            type: "decision.answered",
            payload: {
              decisionId,
              title: existing.title,
              selectedOption: input.selectedOption ?? null,
              ...(selectedOptionLabel ? { selectedOptionLabel } : {}),
              ...(selectedOptionDescription ? { selectedOptionDescription } : {}),
              answerText: input.answerText ?? null,
            },
            now,
          });
        });

        return { existing, originalRun };
      },
    );

    // If the original turn is still winding down (in-process or remote WS node), wait briefly
    // for graceful exit and cancel it if it stayed open so the resumed run never races it.
    if (isLiveRunStatus(originalRun.status)) {
      await Promise.race([
        this.services.runs.waitForRun(existing.runId).catch(() => undefined),
        new Promise<void>((resolve) => setTimeout(resolve, 3_000)),
      ]);
      const latestOriginal = this.ctx.db
        .select()
        .from(runs)
        .where(eq(runs.id, existing.runId))
        .get();
      if (latestOriginal && isLiveRunStatus(latestOriginal.status)) {
        await this.services.runs.cancelRun(existing.runId, { preserveDecisionResume: true });
      }
    } else {
      const pendingPromise = this.services.runs.activeRunPromises.get(existing.runId);
      if (pendingPromise) {
        await pendingPromise;
      }
    }

    const resumedRun = await this.resumeAnsweredRun(existing.taskId, existing.runId);
    return { decision: this.getDecision(decisionId), resumedRun };
  }

  private async resumeAnsweredRun(taskId: string, runId: string): Promise<RunRecord | null> {
    return this.ctx.withTaskLock(taskId, async () => {
      if (!this.ctx.sqlite.open) return null;
      const originalRun = this.ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
      if (
        !originalRun ||
        originalRun.supersededByRewindId ||
        isLiveRunStatus(originalRun.status) ||
        !this.ctx.executors.has(originalRun.nodeId)
      )
        return null;
      const rows = this.ctx.db
        .select()
        .from(decisions)
        .where(eq(decisions.runId, runId))
        .orderBy(asc(decisions.createdAt))
        .all();
      const answers = rows.filter((row) => row.resumePending === 1);
      if (answers.length === 0 || rows.some((row) => row.status === "pending")) return null;
      const answerLines = answers.flatMap((answer) => [
        `Human decision for "${answer.title}" (${answer.id}):`,
        ...(answer.selectedOption ? [`- Selected option: ${answer.selectedOption}`] : []),
        ...(answer.answerText ? [`- Additional guidance: ${answer.answerText}`] : []),
        "",
      ]);
      answerLines.push("Please continue the task based on this decision.");

      return this.services.runs.startRun(
        taskId,
        continuationInput(originalRun, "decision_resume", answerLines.join("\n")),
        {
          integrationTurnId: originalRun.integrationTurnId,
          suppressHandoff: Boolean(originalRun.integrationTurnId),
          afterRunInsertInTx: (_resumeId, now) => {
            if (originalRun.status === "waiting_decision") {
              this.ctx.transitionRunInTx(
                originalRun,
                "completed",
                terminalRunPatch("completed", now),
              );
            }
            this.ctx.db
              .update(decisions)
              .set({ resumePending: 0 })
              .where(eq(decisions.runId, runId))
              .run();
          },
        },
      );
    });
  }

  /** Revisit durable wait sets and answered decisions when their node is available again. */
  async recoverContinuations(nodeId: string): Promise<void> {
    const waiting = this.ctx.db
      .selectDistinct({ taskId: runs.taskId })
      .from(runs)
      .where(
        and(
          eq(runs.nodeId, nodeId),
          eq(runs.status, "waiting_children"),
          isNull(runs.supersededByRewindId),
        ),
      )
      .all();
    for (const row of waiting) await this.maybeWakeWaitingParents(row.taskId);
    if (!this.ctx.sqlite.open) return;
    const answered = this.ctx.db
      .selectDistinct({ taskId: runs.taskId, runId: runs.id, status: runs.status })
      .from(decisions)
      .innerJoin(runs, eq(runs.id, decisions.runId))
      .innerJoin(tasks, eq(tasks.id, runs.taskId))
      .where(
        and(
          eq(decisions.resumePending, 1),
          eq(runs.nodeId, nodeId),
          isNull(runs.supersededByRewindId),
          isNull(tasks.closedAt),
        ),
      )
      .all();
    for (const { taskId, runId, status } of answered) {
      // A reattached agent may still be winding down after the answer was
      // committed. Do not block reconnect and outbox delivery on that turn.
      if (isLiveRunStatus(status)) {
        this.ctx.runDetached(async () => {
          await this.services.runs.waitForRun(runId);
          await this.resumeAnsweredRun(taskId, runId);
        });
        continue;
      }
      try {
        await this.resumeAnsweredRun(taskId, runId);
      } catch (err) {
        this.ctx.logger.warn({ err, taskId, runId }, "Could not resume answered decision");
      }
    }
  }

  supersedeDecision(decisionId: string, input?: SupersedeDecisionInput): DecisionRecord {
    const existing = this.ctx.db.select().from(decisions).where(eq(decisions.id, decisionId)).get();
    if (!existing) {
      throw new VaelError("NOT_FOUND", `Decision '${decisionId}' not found`);
    }
    if (existing.status !== "answered") {
      throw new VaelError(
        "CONFLICT",
        `Only answered decisions can be superseded (current status: '${existing.status}')`,
      );
    }

    const now = Date.now();
    const reason = input?.reason?.trim() || null;

    this.ctx.uow.run(() => {
      this.ctx.db
        .update(decisions)
        .set({
          status: "superseded",
          supersededReason: reason,
          supersededAt: now,
        })
        .where(eq(decisions.id, decisionId))
        .run();

      this.ctx.insertEventInTx({
        taskId: existing.taskId,
        runId: existing.runId,
        type: "decision.superseded",
        payload: {
          decisionId,
          title: existing.title,
          reason,
        },
        now,
      });
    });

    return this.getDecision(decisionId);
  }

  restoreDecision(decisionId: string): DecisionRecord {
    const existing = this.ctx.db.select().from(decisions).where(eq(decisions.id, decisionId)).get();
    if (!existing) {
      throw new VaelError("NOT_FOUND", `Decision '${decisionId}' not found`);
    }
    if (existing.status !== "superseded") {
      throw new VaelError(
        "CONFLICT",
        `Only superseded decisions can be restored (current status: '${existing.status}')`,
      );
    }

    const now = Date.now();

    this.ctx.uow.run(() => {
      this.ctx.db
        .update(decisions)
        .set({
          status: "answered",
          supersededReason: null,
          supersededAt: null,
        })
        .where(eq(decisions.id, decisionId))
        .run();

      this.ctx.insertEventInTx({
        taskId: existing.taskId,
        runId: existing.runId,
        type: "decision.restored",
        payload: {
          decisionId,
          title: existing.title,
        },
        now,
      });
    });

    return this.getDecision(decisionId);
  }

  private mapDecisionRow(row: typeof decisions.$inferSelect): DecisionRecord {
    let options: DecisionOption[] = [];
    try {
      const parsed = JSON.parse(row.optionsJson) as unknown;
      if (Array.isArray(parsed)) options = parsed as DecisionOption[];
    } catch {
      options = [];
    }
    return {
      id: row.id,
      taskId: row.taskId,
      runId: row.runId,
      title: row.title,
      contextMd: row.contextMd,
      options,
      allowFreeform: row.allowFreeform === 1,
      status: row.status as DecisionRecord["status"],
      selectedOption: row.selectedOption,
      answerText: row.answerText,
      createdAt: row.createdAt,
      answeredAt: row.answeredAt,
      supersededReason: row.supersededReason ?? null,
      supersededAt: row.supersededAt ?? null,
    };
  }
}
