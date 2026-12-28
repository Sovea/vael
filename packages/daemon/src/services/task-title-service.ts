import crypto from "node:crypto";
import {
  buildTaskTitlePrompt,
  isPromptInformativeForImmediateTitle,
  isSideRunTrigger,
  parseStoredTranscript,
  parseTaskTitleResponse,
  pickLowestReasoningOptions,
  type RunTranscript,
  rankUtilityModelCandidates,
  type SelectedUtilityModel,
  type TaskDetail,
  type TaskTitlePromptTurn,
  type TaskTitleSource,
  VaelError,
} from "@vael/shared";
import { KeyedAsyncLock } from "@vael/shared/locks";
import { and, asc, eq, isNull, ne } from "drizzle-orm";
import { attachments, runs, taskRepos, tasks } from "../db/index.js";
import { extractFinalAssistantText } from "../review-policy.js";
import { isClosedTaskStatus } from "../run-lifecycle.js";
import { ControlPlaneService } from "./base.js";
import { parseJsonArray, parseJsonRecord } from "./support.js";

export type TitleRefinementReason = "turn_settled" | "repo_mounted" | "rewind";

export interface UtilityTextCompletionResult {
  text: string;
  nodeId: string;
  agentId: string;
  model: string;
}

/**
 * Automatic dynamic titles converge within the first N settled user turns (plus repositories
 * mounted before that window closes). Later turns, system continuations (`child_wakeup`,
 * `decision_resume`), and late repo mounts leave the origin snapshot unchanged, guaranteeing
 * zero long-conversation drift while manual regeneration still summarizes the full task.
 */
const ORIGIN_WINDOW_TURNS = 2;

function isSettledRunStatus(status: string): boolean {
  return status === "completed" || status === "waiting_decision" || status === "waiting_children";
}

function hashTitleSnapshot(
  mountedRepos: readonly string[],
  turns: readonly TaskTitlePromptTurn[],
): string {
  const sortedRepos = [...mountedRepos].sort();
  return crypto
    .createHash("sha256")
    .update(JSON.stringify({ repos: sortedRepos, turns }))
    .digest("hex")
    .slice(0, 32);
}

function parseTranscript(raw: string | null): RunTranscript | null {
  return parseStoredTranscript(raw);
}

const DEFAULT_UTILITY_TIMEOUT_MS = 28_000;
const UTILITY_FAILURE_COOLDOWN_MS = 2 * 60_000;
const MAX_AUTO_UTILITY_ATTEMPTS = 3;

function utilityCandidateKey(nodeId: string, agentId: string): string {
  return `${nodeId}\0${agentId}`;
}

/**
 * Owns stateless utility text inference (via `NodeExecutor.completeText`) and the origin-anchored
 * dynamic task title lifecycle:
 * - T0: synchronous heuristic fallback on task creation
 * - T1: immediate async naming when the initial prompt is informative (otherwise deferred to turn 1)
 * - T2: pure memoized KEEP-or-replace calibration over the bounded origin window (first 2 settled
 *       user turns + repos mounted before that window closes), guarded by CAS `titleVersion` and
 *       permanent `titleSource === "user"` ownership lock without mutating `tasks.updatedAt`.
 */
export class TaskTitleService extends ControlPlaneService {
  private readonly taskTitleLock = new KeyedAsyncLock();
  private readonly activeControllers = new Set<AbortController>();
  private readonly utilityCooldownUntil = new Map<string, number>();
  private disposed = false;

  dispose(): void {
    this.disposed = true;
    for (const controller of this.activeControllers) {
      controller.abort();
    }
    this.activeControllers.clear();
    this.utilityCooldownUntil.clear();
  }

  private orderCandidatesByHealth(
    candidates: readonly SelectedUtilityModel[],
    now: number,
  ): SelectedUtilityModel[] {
    const healthy: SelectedUtilityModel[] = [];
    const coolingDown: SelectedUtilityModel[] = [];
    for (const candidate of candidates) {
      const key = utilityCandidateKey(candidate.nodeId, candidate.agentId);
      const until = this.utilityCooldownUntil.get(key);
      if (until !== undefined && until > now) {
        coolingDown.push(candidate);
      } else {
        if (until !== undefined) {
          this.utilityCooldownUntil.delete(key);
        }
        healthy.push(candidate);
      }
    }
    return [...healthy, ...coolingDown];
  }

  /**
   * General control-plane gateway for stateless, tool-less utility text completion across any
   * online node using the configured `utilityModel` policy (`auto` / `custom` / `off`).
   * In `auto` mode, automatically fails over across ranked providers and temporarily deprioritizes
   * recently failed/timed-out providers.
   */
  async completeUtilityText(
    prompt: string,
    options?: {
      preferredNodeId?: string | null;
      preferredAgentId?: string | null;
      timeoutMs?: number;
      maxOutputChars?: number;
      signal?: AbortSignal;
      validate?: (text: string) => boolean;
    },
  ): Promise<UtilityTextCompletionResult | null> {
    if (this.disposed || options?.signal?.aborted) return null;

    const settings = this.services.agents.getSettings();
    if (settings.utilityModel.mode === "off") return null;

    const caps = await this.services.agents.listOrchestrationCapabilities();
    const ranked = rankUtilityModelCandidates(
      caps.readyAgents,
      settings.utilityModel,
      options?.preferredNodeId,
      options?.preferredAgentId,
    ).filter((candidate) => Boolean(this.ctx.executors.get(candidate.nodeId)?.completeText));
    if (ranked.length === 0) return null;

    const ordered =
      settings.utilityModel.mode === "auto"
        ? this.orderCandidatesByHealth(ranked, Date.now())
        : ranked;
    const maxAttempts =
      settings.utilityModel.mode === "auto"
        ? Math.min(ordered.length, MAX_AUTO_UTILITY_ATTEMPTS)
        : 1;

    let lastError: unknown = null;
    let lastInvalidResult: UtilityTextCompletionResult | null = null;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (this.disposed || options?.signal?.aborted) return null;
      const candidate = ordered[attempt];
      if (!candidate) break;

      const executor = this.ctx.executors.get(candidate.nodeId);
      if (!executor?.completeText) continue;

      const cfg = this.services.agents.getAgentConfigRow(candidate.nodeId, candidate.agentId);
      const hostEnv: Record<string, string> = {
        ...this.services.nodes.getNodeProxyChildEnv(candidate.nodeId),
      };
      if (cfg) {
        for (const [k, v] of Object.entries(parseJsonRecord(cfg.envJson))) {
          if (typeof v === "string") hostEnv[k] = v;
        }
      }

      const commandOverride = cfg?.commandOverride ?? null;
      const argsOverride = cfg?.argsOverrideJson ? parseJsonArray(cfg.argsOverrideJson) : null;
      const providerOptions = pickLowestReasoningOptions(candidate.configOptions);

      const controller = new AbortController();
      this.activeControllers.add(controller);
      const onExternalAbort = () => controller.abort();
      if (options?.signal) {
        if (options.signal.aborted) {
          controller.abort();
        } else {
          options.signal.addEventListener("abort", onExternalAbort, { once: true });
        }
      }

      const candidateKey = utilityCandidateKey(candidate.nodeId, candidate.agentId);
      try {
        const res = await executor.completeText(
          {
            agentId: candidate.agentId,
            model: candidate.model,
            prompt,
            providerOptions,
            commandOverride,
            argsOverride,
            hostEnv,
            timeoutMs: options?.timeoutMs ?? DEFAULT_UTILITY_TIMEOUT_MS,
            maxOutputChars: options?.maxOutputChars ?? 512,
          },
          { signal: controller.signal },
        );
        const result: UtilityTextCompletionResult = {
          text: res.text,
          nodeId: candidate.nodeId,
          agentId: res.agentId,
          model: res.model,
        };
        if (options?.validate && !options.validate(result.text)) {
          lastInvalidResult = result;
          this.utilityCooldownUntil.set(candidateKey, Date.now() + UTILITY_FAILURE_COOLDOWN_MS);
          if (attempt + 1 < maxAttempts) {
            this.ctx.logger.warn(
              {
                nodeId: candidate.nodeId,
                agentId: candidate.agentId,
                model: candidate.model,
                attempt: attempt + 1,
                maxAttempts,
              },
              "Utility completion returned unusable output; falling back to next candidate",
            );
            continue;
          }
          return result;
        }
        this.utilityCooldownUntil.delete(candidateKey);
        return result;
      } catch (err) {
        if (this.disposed || options?.signal?.aborted) {
          throw err;
        }
        lastError = err;
        this.utilityCooldownUntil.set(candidateKey, Date.now() + UTILITY_FAILURE_COOLDOWN_MS);
        if (attempt + 1 < maxAttempts) {
          this.ctx.logger.warn(
            {
              err,
              nodeId: candidate.nodeId,
              agentId: candidate.agentId,
              model: candidate.model,
              attempt: attempt + 1,
              maxAttempts,
            },
            "Utility completion candidate failed; falling back to next candidate",
          );
        }
      } finally {
        this.activeControllers.delete(controller);
        if (options?.signal) {
          options.signal.removeEventListener("abort", onExternalAbort);
        }
      }
    }

    if (lastInvalidResult) return lastInvalidResult;
    if (lastError !== null) throw lastError;
    return null;
  }

  /**
   * T1 entry point: schedules immediate async naming right after task creation when the initial
   * prompt carries enough signal. Vague or attachment-only tasks wait for turn 1 to settle.
   */
  scheduleInitialTitle(taskId: string): void {
    if (this.disposed) return;
    this.ctx.runDetached(async () => {
      await this.evaluateTaskTitle(taskId, "initial");
    });
  }

  /**
   * T2 entry point: schedules throttled KEEP-or-replace refinement after semantic milestones
   * (turn settled, repository mounted, or conversation rewound).
   */
  scheduleRefinementCheck(taskId: string, reason: TitleRefinementReason): void {
    if (this.disposed) return;
    this.ctx.runDetached(async () => {
      await this.evaluateTaskTitle(taskId, reason);
    });
  }

  /**
   * Explicit user-initiated title regeneration. Bypasses `titleSource === "user"` lock to
   * synthesize a fresh title from the task's full anchored conversation history, while storing the
   * current origin snapshot hash so later turns do not automatically overwrite the result.
   */
  async regenerateTaskTitle(taskId: string): Promise<{ task: TaskDetail; updated: boolean }> {
    const existing = this.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
    if (!existing) {
      throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
    }

    const settings = this.services.agents.getSettings();
    if (settings.utilityModel.mode === "off") {
      throw new VaelError(
        "CONFLICT",
        "Utility model is disabled in Settings. Enable Auto or pick a custom utility model to generate titles.",
      );
    }

    return this.taskTitleLock.withLock(taskId, async () => {
      const task = this.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
      if (!task) {
        throw new VaelError("NOT_FOUND", `Task '${taskId}' not found`);
      }
      const { origin, full } = this.collectTaskTitleSnapshots(task);
      if (full.turns.length === 0) {
        throw new VaelError("CONFLICT", "Task has no prompt or conversation context to summarize.");
      }

      const prompt = buildTaskTitlePrompt({
        mode: "initial",
        currentTitle: task.title,
        turns: full.turns,
        mountedRepos: full.mountedRepos,
      });

      const completion = await this.completeUtilityText(prompt, {
        preferredNodeId: task.preferredNodeId,
        preferredAgentId: origin.preferredAgentId ?? task.defaultAgentId,
        validate: (text) => parseTaskTitleResponse(text, "initial").action !== "invalid",
      });
      if (!completion) {
        throw new VaelError(
          "CONFLICT",
          "No ready agent is available on any online node to generate a title.",
        );
      }

      const parsed = parseTaskTitleResponse(completion.text, "initial");
      if (parsed.action !== "replace") {
        throw new VaelError(
          "INTERNAL_ERROR",
          "The utility model did not return a usable title. Please try again.",
        );
      }

      const updated = this.applyTitleUpdateInTx({
        taskId,
        nextTitle: parsed.title,
        expectedVersion: task.titleVersion,
        contextHash: origin.hash,
        originLocked: origin.windowClosed,
        allowOverwriteUser: true,
      });

      return { task: this.services.tasks.getTask(taskId), updated };
    });
  }

  private collectTaskTitleSnapshots(
    task: typeof tasks.$inferSelect,
    scope: "origin" | "full" = "full",
  ): {
    origin: {
      turns: TaskTitlePromptTurn[];
      mountedRepos: string[];
      settledUserTurnCount: number;
      hasAssistantOutcome: boolean;
      windowClosed: boolean;
      hash: string;
      preferredAgentId: string | null;
    };
    full: {
      turns: TaskTitlePromptTurn[];
      mountedRepos: string[];
    };
  } {
    const mountRows = this.ctx.db
      .select({ mountSlug: taskRepos.mountSlug, mountedAt: taskRepos.mountedAt })
      .from(taskRepos)
      .where(and(eq(taskRepos.taskId, task.id), eq(taskRepos.status, "mounted")))
      .orderBy(asc(taskRepos.mountedAt))
      .all();
    const allMountedRepos = mountRows.map((m) => m.mountSlug);

    const runRows = this.ctx.db
      .select()
      .from(runs)
      .where(
        and(eq(runs.taskId, task.id), isNull(runs.parentRunId), isNull(runs.supersededByRewindId)),
      )
      .orderBy(asc(runs.createdAt))
      .all()
      .filter((r) => !isSideRunTrigger(r.triggerKind));

    const latestRunAgentId = runRows[runRows.length - 1]?.agentId ?? task.defaultAgentId ?? null;

    // When only evaluating the origin window, stop collecting runs as soon as we have moved past
    // the first ORIGIN_WINDOW_TURNS settled user turns (plus any continuation directly following
    // the closing origin turn), so long 50-100 turn tasks never load or parse all transcripts.
    let runsForTranscript: Array<typeof runs.$inferSelect> = runRows;
    let totalSettledUserTurns = 0;
    if (scope === "origin") {
      const originSlice: Array<typeof runs.$inferSelect> = [];
      let settledUsersSeen = 0;
      for (const run of runRows) {
        if (run.triggerKind === "user" && isSettledRunStatus(run.status)) {
          totalSettledUserTurns += 1;
          if (settledUsersSeen < ORIGIN_WINDOW_TURNS) {
            settledUsersSeen += 1;
            originSlice.push(run);
          } else {
            // Past the origin window; stop adding runs to transcript hydration.
            settledUsersSeen += 1;
          }
        } else if (settledUsersSeen <= ORIGIN_WINDOW_TURNS) {
          originSlice.push(run);
        }
      }
      runsForTranscript = originSlice;
    }

    const attRows = this.ctx.db
      .select({ runId: attachments.runId, name: attachments.name })
      .from(attachments)
      .where(eq(attachments.taskId, task.id))
      .orderBy(asc(attachments.createdAt))
      .all();
    const attByRun = new Map<string, string[]>();
    const unlinkedAttachments: string[] = [];
    for (const att of attRows) {
      if (att.runId) {
        const list = attByRun.get(att.runId) ?? [];
        list.push(att.name);
        attByRun.set(att.runId, list);
      } else {
        unlinkedAttachments.push(att.name);
      }
    }

    const transcriptMap = this.ctx.getRunTranscriptJsonMap(runsForTranscript);
    const settledUserEntries: Array<{
      run: typeof runs.$inferSelect;
      turn: TaskTitlePromptTurn;
    }> = [];
    let firstDraftUserTurn: TaskTitlePromptTurn | null = null;

    for (const run of runsForTranscript) {
      const transcript = parseTranscript(transcriptMap.get(run.id) ?? run.transcriptJson);
      const assistantText = transcript
        ? extractFinalAssistantText(transcript).trim()
        : (run.summary ?? "").trim();

      if (run.triggerKind === "user") {
        const runAttachments = attByRun.get(run.id);
        if (isSettledRunStatus(run.status)) {
          settledUserEntries.push({
            run,
            turn: {
              turnNumber: settledUserEntries.length + 1,
              userPrompt: run.prompt,
              ...(assistantText ? { assistantSummary: assistantText } : {}),
              ...(runAttachments && runAttachments.length > 0
                ? { attachmentNames: runAttachments }
                : {}),
            },
          });
        } else if (run.status !== "failed" && run.status !== "cancelled" && !firstDraftUserTurn) {
          firstDraftUserTurn = {
            turnNumber: 1,
            userPrompt: run.prompt,
            ...(runAttachments && runAttachments.length > 0
              ? { attachmentNames: runAttachments }
              : {}),
          };
        }
      } else if (isSettledRunStatus(run.status) && assistantText && settledUserEntries.length > 0) {
        // System continuations (`child_wakeup`, `decision_resume`) never create synthetic User
        // turns or advance the turn counter; only backfill an empty assistant outcome on the
        // preceding user turn (e.g. a vague Turn 1 that immediately delegated or asked a decision).
        const latestUser = settledUserEntries[settledUserEntries.length - 1];
        if (latestUser && !latestUser.turn.assistantSummary) {
          latestUser.turn = { ...latestUser.turn, assistantSummary: assistantText };
        }
      }
    }

    const fallbackTurns: TaskTitlePromptTurn[] = [];
    if (firstDraftUserTurn) {
      fallbackTurns.push(firstDraftUserTurn);
    } else if (task.specMd.trim() || unlinkedAttachments.length > 0) {
      fallbackTurns.push({
        turnNumber: 1,
        userPrompt: task.specMd,
        ...(unlinkedAttachments.length > 0 ? { attachmentNames: unlinkedAttachments } : {}),
      });
    }

    const originEntries = settledUserEntries.slice(0, ORIGIN_WINDOW_TURNS);
    const originTurns =
      originEntries.length > 0 ? originEntries.map((entry) => entry.turn) : fallbackTurns;

    const closingRun =
      originEntries.length >= ORIGIN_WINDOW_TURNS
        ? originEntries[ORIGIN_WINDOW_TURNS - 1]?.run
        : undefined;
    const windowClosedAt =
      closingRun && closingRun.status === "completed" && closingRun.endedAt !== null
        ? closingRun.endedAt
        : null;
    const originRepos =
      windowClosedAt !== null
        ? mountRows.filter((m) => m.mountedAt <= windowClosedAt).map((m) => m.mountSlug)
        : allMountedRepos;

    const fullTurns =
      settledUserEntries.length > 0 ? settledUserEntries.map((entry) => entry.turn) : fallbackTurns;

    return {
      origin: {
        turns: originTurns,
        mountedRepos: originRepos,
        settledUserTurnCount:
          scope === "origin" ? totalSettledUserTurns : settledUserEntries.length,
        hasAssistantOutcome: originTurns.some((t) => Boolean(t.assistantSummary)),
        windowClosed: windowClosedAt !== null,
        hash: hashTitleSnapshot(originRepos, originTurns),
        preferredAgentId: latestRunAgentId,
      },
      full: {
        turns: fullTurns,
        mountedRepos: allMountedRepos,
      },
    };
  }

  private async evaluateTaskTitle(
    taskId: string,
    trigger: "initial" | TitleRefinementReason,
  ): Promise<void> {
    if (this.disposed) return;

    await this.taskTitleLock.withLock(taskId, async () => {
      if (this.disposed) return;

      const task = this.ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get();
      if (!task) return;
      if (isClosedTaskStatus(task.status)) return;
      const source = (task.titleSource as TaskTitleSource) || "heuristic";
      if (source === "user") return;
      // O(1) short-circuit: once the 2-turn origin window has closed and been hashed for an
      // auto-titled task, subsequent turns never alter the origin snapshot unless a rewind
      // explicitly clears `titleOriginLocked`.
      if (source === "auto" && task.titleOriginLocked === 1 && trigger !== "rewind") {
        return;
      }

      const { origin } = this.collectTaskTitleSnapshots(task, "origin");
      if (origin.turns.length === 0) return;

      if (source === "auto" && task.titleContextHash === origin.hash) {
        if (origin.windowClosed && task.titleOriginLocked !== 1) {
          this.recordContextHashInTx(taskId, task.titleVersion, origin.hash, true);
        }
        return;
      }

      const firstPrompt = origin.turns[0]?.userPrompt ?? task.specMd;
      if (
        origin.settledUserTurnCount === 0 &&
        !origin.hasAssistantOutcome &&
        !isPromptInformativeForImmediateTitle(firstPrompt)
      ) {
        // Wait for turn 1 to settle before naming vague or attachment-only tasks.
        return;
      }

      if (source === "auto" && trigger === "initial") {
        return;
      }
      const promptMode: "initial" | "refine" = source === "heuristic" ? "initial" : "refine";

      const expectedVersion = task.titleVersion;
      const prompt = buildTaskTitlePrompt({
        mode: promptMode,
        currentTitle: task.title,
        turns: origin.turns,
        mountedRepos: origin.mountedRepos,
      });

      let completion: UtilityTextCompletionResult | null;
      try {
        completion = await this.completeUtilityText(prompt, {
          preferredNodeId: task.preferredNodeId,
          preferredAgentId: origin.preferredAgentId ?? task.defaultAgentId,
          validate: (text) => parseTaskTitleResponse(text, promptMode).action !== "invalid",
        });
      } catch (err) {
        this.ctx.logger.warn(
          { err, taskId, trigger },
          "Background task title completion failed; keeping current title",
        );
        return;
      }
      if (!completion?.text.trim()) return;

      const parsed = parseTaskTitleResponse(completion.text, promptMode);
      if (parsed.action === "invalid") return;

      if (parsed.action === "keep" || parsed.title === task.title) {
        this.recordContextHashInTx(taskId, expectedVersion, origin.hash, origin.windowClosed);
        return;
      }

      this.applyTitleUpdateInTx({
        taskId,
        nextTitle: parsed.title,
        expectedVersion,
        contextHash: origin.hash,
        originLocked: origin.windowClosed,
        allowOverwriteUser: false,
      });
    });
  }

  private recordContextHashInTx(
    taskId: string,
    expectedVersion: number,
    contextHash: string,
    originLocked: boolean,
  ): void {
    this.ctx.uow.run(() => {
      this.ctx.db
        .update(tasks)
        .set({
          titleContextHash: contextHash,
          titleOriginLocked: originLocked ? 1 : 0,
        })
        .where(
          and(
            eq(tasks.id, taskId),
            ne(tasks.titleSource, "user"),
            eq(tasks.titleVersion, expectedVersion),
          ),
        )
        .run();
    });
  }

  /**
   * Atomically updates a task's title without touching `tasks.updatedAt` (preventing sidebar
   * timestamp jumps and spurious Diff/Workspace refetches) and emits `task.updated`.
   */
  private applyTitleUpdateInTx(input: {
    taskId: string;
    nextTitle: string;
    expectedVersion: number;
    contextHash: string;
    originLocked: boolean;
    allowOverwriteUser: boolean;
  }): boolean {
    const now = Date.now();
    return this.ctx.uow.run(() => {
      const current = this.ctx.db.select().from(tasks).where(eq(tasks.id, input.taskId)).get();
      if (!current) return false;
      if (!input.allowOverwriteUser && current.titleSource === "user") return false;
      if (current.titleVersion !== input.expectedVersion) return false;

      const nextVersion = current.titleVersion + 1;
      const whereClause = input.allowOverwriteUser
        ? and(eq(tasks.id, input.taskId), eq(tasks.titleVersion, input.expectedVersion))
        : and(
            eq(tasks.id, input.taskId),
            ne(tasks.titleSource, "user"),
            eq(tasks.titleVersion, input.expectedVersion),
          );

      const res = this.ctx.db
        .update(tasks)
        .set({
          title: input.nextTitle,
          titleSource: "auto",
          titleVersion: nextVersion,
          titleContextHash: input.contextHash,
          titleOriginLocked: input.originLocked ? 1 : 0,
        })
        .where(whereClause)
        .run();

      if (res.changes !== 1) return false;

      this.ctx.insertEventInTx({
        taskId: input.taskId,
        type: "task.updated",
        payload: {
          taskId: input.taskId,
          title: input.nextTitle,
          titleSource: "auto",
          titleVersion: nextVersion,
          defaultAgentId: current.defaultAgentId,
          defaultModel: current.defaultModel,
        },
        now,
      });
      return true;
    });
  }
}
