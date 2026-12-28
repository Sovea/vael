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

interface ParsedTitleFingerprint {
  settledTurns: number;
  reposSig: string;
  digest: string;
}

function parseTitleFingerprint(raw: string | null): ParsedTitleFingerprint | null {
  if (!raw?.startsWith("v1:")) return null;
  const parts = raw.split(":");
  if (parts.length < 4) return null;
  const settledTurns = Number(parts[1]);
  if (!Number.isFinite(settledTurns)) return null;
  const reposSig = parts[2] ?? "";
  const digest = parts.slice(3).join(":");
  return { settledTurns, reposSig, digest };
}

function buildTitleFingerprint(
  settledTurns: number,
  mountedRepos: readonly string[],
  turns: ReadonlyArray<{
    userPrompt: string;
    assistantSummary?: string;
    attachmentNames?: string[];
  }>,
): string {
  const sortedRepos = [...mountedRepos].sort();
  const reposSig = crypto
    .createHash("sha256")
    .update(sortedRepos.join("\0"))
    .digest("hex")
    .slice(0, 8);
  const digest = crypto
    .createHash("sha256")
    .update(JSON.stringify({ repos: sortedRepos, turns }))
    .digest("hex")
    .slice(0, 16);
  return `v1:${settledTurns}:${reposSig}:${digest}`;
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
 * Owns stateless utility text inference (via `NodeExecutor.completeText`) and the converged
 * two-phase dynamic task title lifecycle:
 * - T0: synchronous heuristic fallback on task creation
 * - T1: immediate async naming when the initial prompt is informative (otherwise deferred to turn 1)
 * - T2: throttled KEEP-or-replace refinement on semantic milestones, guarded by CAS `titleVersion`
 *       and permanent `titleSource === "user"` ownership lock without mutating `tasks.updatedAt`.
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
   * Explicit user-initiated title regeneration. Bypasses `titleSource === "user"` lock and
   * throttling to synthesize a fresh title from the task's full current context.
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
      const snapshot = this.collectTaskTitleContext(task);
      if (snapshot.turns.length === 0) {
        throw new VaelError("CONFLICT", "Task has no prompt or conversation context to summarize.");
      }

      const prompt = buildTaskTitlePrompt({
        mode: "initial",
        currentTitle: task.title,
        turns: snapshot.turns,
        mountedRepos: snapshot.mountedRepos,
      });

      const completion = await this.completeUtilityText(prompt, {
        preferredNodeId: task.preferredNodeId,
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
        contextHash: snapshot.fingerprint,
        allowOverwriteUser: true,
      });

      return { task: this.services.tasks.getTask(taskId), updated };
    });
  }

  private collectTaskTitleContext(task: typeof tasks.$inferSelect): {
    turns: Array<{
      userPrompt: string;
      assistantSummary?: string;
      attachmentNames?: string[];
    }>;
    mountedRepos: string[];
    settledTurnCount: number;
    hasAssistantOutcome: boolean;
    fingerprint: string;
  } {
    const mountRows = this.ctx.db
      .select({ mountSlug: taskRepos.mountSlug })
      .from(taskRepos)
      .where(and(eq(taskRepos.taskId, task.id), eq(taskRepos.status, "mounted")))
      .orderBy(asc(taskRepos.mountedAt))
      .all();
    const mountedRepos = mountRows.map((m) => m.mountSlug);

    const runRows = this.ctx.db
      .select()
      .from(runs)
      .where(
        and(eq(runs.taskId, task.id), isNull(runs.parentRunId), isNull(runs.supersededByRewindId)),
      )
      .orderBy(asc(runs.createdAt))
      .all()
      .filter((r) => !isSideRunTrigger(r.triggerKind));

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

    let settledTurnCount = 0;
    let hasAssistantOutcome = false;
    const turns: Array<{
      userPrompt: string;
      assistantSummary?: string;
      attachmentNames?: string[];
    }> = [];

    const transcriptMap = this.ctx.getRunTranscriptJsonMap(runRows);
    for (const run of runRows) {
      const isSettled =
        run.status === "completed" ||
        run.status === "waiting_decision" ||
        run.status === "waiting_children";
      if (isSettled) settledTurnCount += 1;

      const transcript = parseTranscript(transcriptMap.get(run.id) ?? run.transcriptJson);
      const assistantText = transcript
        ? extractFinalAssistantText(transcript).trim()
        : (run.summary ?? "").trim();
      if (assistantText) hasAssistantOutcome = true;

      const runAttachments = attByRun.get(run.id);
      turns.push({
        userPrompt: run.prompt,
        ...(assistantText ? { assistantSummary: assistantText } : {}),
        ...(runAttachments && runAttachments.length > 0 ? { attachmentNames: runAttachments } : {}),
      });
    }

    if (turns.length === 0 && (task.specMd.trim() || unlinkedAttachments.length > 0)) {
      turns.push({
        userPrompt: task.specMd,
        ...(unlinkedAttachments.length > 0 ? { attachmentNames: unlinkedAttachments } : {}),
      });
    }

    const fingerprint = buildTitleFingerprint(settledTurnCount, mountedRepos, turns);
    return {
      turns,
      mountedRepos,
      settledTurnCount,
      hasAssistantOutcome,
      fingerprint,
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

      const snapshot = this.collectTaskTitleContext(task);
      if (snapshot.turns.length === 0) return;

      const firstPrompt = snapshot.turns[0]?.userPrompt ?? task.specMd;
      if (trigger === "initial" && !isPromptInformativeForImmediateTitle(firstPrompt)) {
        // Wait for turn 1 to produce context before naming vague or attachment-only tasks.
        return;
      }

      const prevFp = parseTitleFingerprint(task.titleContextHash);
      if (source === "auto" && task.titleContextHash === snapshot.fingerprint) {
        return;
      }

      let promptMode: "initial" | "refine";
      if (source === "heuristic") {
        // Still on T0 fallback: generate initial title once we have either informative prompt or
        // a settled assistant outcome.
        if (
          !isPromptInformativeForImmediateTitle(firstPrompt) &&
          !snapshot.hasAssistantOutcome &&
          snapshot.settledTurnCount === 0
        ) {
          return;
        }
        promptMode = "initial";
      } else {
        // source === "auto": apply throttled, milestone-gated KEEP-or-replace refinement.
        const currentFp = parseTitleFingerprint(snapshot.fingerprint);
        if (trigger === "initial") {
          return;
        }
        if (trigger === "repo_mounted") {
          if (prevFp && currentFp && prevFp.reposSig === currentFp.reposSig) return;
        } else if (trigger === "turn_settled") {
          const prevSettled = prevFp?.settledTurns ?? 0;
          const postFirstTurnUpgrade = prevSettled === 0 && snapshot.settledTurnCount >= 1;
          const multiTurnMilestone = snapshot.settledTurnCount >= prevSettled + 2;
          if (!postFirstTurnUpgrade && !multiTurnMilestone) return;
        } else if (trigger === "rewind") {
          // Only refine an already-named task immediately on rewind when settled conversation
          // history actually changed. Rewinding an unsettled cancelled/failed turn defers
          // refinement until its replacement turn settles.
          if (prevFp && currentFp && prevFp.settledTurns === currentFp.settledTurns) {
            return;
          }
        }
        promptMode = "refine";
      }

      const expectedVersion = task.titleVersion;
      const prompt = buildTaskTitlePrompt({
        mode: promptMode,
        currentTitle: task.title,
        turns: snapshot.turns,
        mountedRepos: snapshot.mountedRepos,
      });

      let completion: UtilityTextCompletionResult | null;
      try {
        completion = await this.completeUtilityText(prompt, {
          preferredNodeId: task.preferredNodeId,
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

      if (parsed.action === "keep") {
        this.recordContextHashInTx(taskId, expectedVersion, snapshot.fingerprint);
        return;
      }

      if (parsed.title === task.title) {
        this.recordContextHashInTx(taskId, expectedVersion, snapshot.fingerprint);
        return;
      }

      this.applyTitleUpdateInTx({
        taskId,
        nextTitle: parsed.title,
        expectedVersion,
        contextHash: snapshot.fingerprint,
        allowOverwriteUser: false,
      });
    });
  }

  private recordContextHashInTx(
    taskId: string,
    expectedVersion: number,
    contextHash: string,
  ): void {
    this.ctx.uow.run(() => {
      this.ctx.db
        .update(tasks)
        .set({ titleContextHash: contextHash })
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
