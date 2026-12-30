import { createHash, randomUUID } from "node:crypto";
import {
  type BotPolicy,
  CreateTaskInputSchema,
  createTaskId,
  type IntegrationClient,
  IntegrationClientSchema,
  type IntegrationCommand,
  type IntegrationEventPage,
  type IntegrationGrantInput,
  type IntegrationLive,
  type IntegrationPermission,
  type IntegrationReceipt,
  type PendingPermissionRequest,
  type StartRunInput,
  VaelError,
} from "@vael/shared";
import { KeyedAsyncLock } from "@vael/shared/locks";
import { and, asc, desc, eq, inArray, isNotNull, isNull, notInArray, or, sql } from "drizzle-orm";
import {
  decisions,
  events,
  idempotencyKeys,
  integrationAttachments,
  integrationClients,
  integrationTurns,
  runs,
  taskRepos,
  tasks,
} from "../db/index.js";
import { integrationActivity, integrationReply } from "../integration-reply.js";
import {
  isLiveRunStatus,
  LIVE_RUN_STATUSES,
  SUSPENDED_RUN_STATUSES,
  TERMINAL_RUN_STATUSES,
} from "../run-lifecycle.js";
import { ControlPlaneService } from "./base.js";
import { hashRunToken, parseJsonArray, parseStringRecord, type RunTokenClaims } from "./support.js";

type Submit = Extract<IntegrationCommand, { kind: "submit" }>;
type ClientRow = typeof integrationClients.$inferSelect;

function deletedRequestKey(clientId: string, requestId: string) {
  return `integration:deleted:${hashRunToken(JSON.stringify([clientId, requestId]))}`;
}

function clientView(row: ClientRow): IntegrationClient {
  return IntegrationClientSchema.parse({
    ...JSON.parse(row.configJson),
    // Use pinned IDs in access editors even if the original grant used slugs.
    initialRepos: parseJsonArray(row.repoIdsJson),
    createdAt: row.createdAt,
    revokedAt: row.revokedAt,
  });
}

function onceOptions(pending: PendingPermissionRequest): IntegrationPermission["options"] {
  const options: IntegrationPermission["options"] = [];
  for (const { optionId, name, kind } of pending.options) {
    if (
      (kind === "allow_once" || kind === "reject_once") &&
      optionId &&
      optionId.length <= 256 &&
      pending.options.filter((o) => o.optionId === optionId).length === 1
    ) {
      options.push({ id: optionId, label: name, kind });
    }
  }
  return options;
}

export class IntegrationService extends ControlPlaneService {
  private readonly requests = new KeyedAsyncLock();
  private readonly replyWaiters = new Map<string, Set<() => void>>();

  /** Wake only requests that were authorized to see this lead in their last snapshot. */
  replyChanged(runId: string) {
    const waiting = this.replyWaiters.get(runId);
    if (waiting) for (const wake of waiting) wake();
  }

  private waitForReply(live: IntegrationLive[], signal: AbortSignal) {
    return new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", wake);
        for (const { runId } of live) {
          const group = this.replyWaiters.get(runId);
          group?.delete(wake);
          if (!group?.size) this.replyWaiters.delete(runId);
        }
        resolve();
      };
      // Bound the wait to the regular gateway cycle, including for revocation and shutdown.
      const timer = setTimeout(wake, 1000);
      for (const { runId } of live) {
        const group = this.replyWaiters.get(runId) ?? new Set();
        group.add(wake);
        this.replyWaiters.set(runId, group);
      }
      signal.addEventListener("abort", wake, { once: true });
      if (signal.aborted) wake();
    });
  }

  async watchReplies(
    clientId: string,
    after: number,
    revision: string,
    signal: AbortSignal,
    activity = false,
  ) {
    const read = () => {
      const page = this.events(clientId, after, true, activity);
      page.liveRevision = createHash("sha256")
        .update(JSON.stringify([page.live, page.permissions]))
        .digest("hex");
      return page;
    };
    const page = read();
    if (
      !page.live?.length ||
      page.hasMore ||
      page.events.length ||
      page.deletedTaskIds?.length ||
      page.liveRevision !== revision
    )
      return page;
    await this.waitForReply(page.live, signal);
    // Never release an earlier snapshot after a wait. Recheck the grant and current actors.
    this.activeGrant(clientId);
    return read();
  }

  private resolvePolicy(config: BotPolicy) {
    if (config.nodeId) this.services.nodes.getNode(config.nodeId);
    if (config.profileId) this.services.agents.getProfile(config.profileId);
    // Resolve registered slugs once. A deleted slug reused by a different repo cannot extend a grant.
    const repoIds = config.initialRepos.map((ref) => this.services.repos.getRepo(ref).id);
    return JSON.stringify([...new Set(repoIds)]);
  }

  grant({ tokenHash, ...config }: IntegrationGrantInput): IntegrationClient {
    const { db } = this.ctx;
    const row = {
      id: config.id,
      tokenHash,
      configJson: JSON.stringify({ ...config, startSeq: this.ctx.getLatestEventSeq() }),
      repoIdsJson: this.resolvePolicy(config),
      createdAt: Date.now(),
      revokedAt: null,
    };
    return this.ctx.uow.run(() => {
      const result = db.insert(integrationClients).values(row).onConflictDoNothing().run();
      if (!result.changes) throw new VaelError("CONFLICT", "Integration client already registered");
      return clientView(row);
    });
  }

  updatePolicy(id: string, policy: BotPolicy) {
    this.ctx.uow.run(() => {
      const current = clientView(this.activeGrant(id));
      const config = {
        ...policy,
        id,
        label: current.label,
        permissionMode: "ask",
        startSeq: current.startSeq,
      };
      this.ctx.db
        .update(integrationClients)
        .set({ configJson: JSON.stringify(config), repoIdsJson: this.resolvePolicy(policy) })
        .where(eq(integrationClients.id, id))
        .run();
    });
  }

  list(): IntegrationClient[] {
    return this.ctx.db
      .select()
      .from(integrationClients)
      .orderBy(asc(integrationClients.createdAt))
      .all()
      .map(clientView);
  }

  revoke(id: string): void {
    this.ctx.uow.run((tx) => {
      this.ctx.db
        .update(integrationClients)
        .set({ revokedAt: Date.now() })
        .where(and(eq(integrationClients.id, id), isNull(integrationClients.revokedAt)))
        .run();
      tx.afterCommit(() => this.services.bots.onRevoke(id));
    });
  }

  authenticate(token: string): IntegrationClient {
    const row =
      token &&
      this.ctx.db
        .select()
        .from(integrationClients)
        .where(
          and(
            eq(integrationClients.tokenHash, hashRunToken(token)),
            isNull(integrationClients.revokedAt),
          ),
        )
        .get();
    if (!row) throw new VaelError("UNAUTHORIZED", "Invalid integration token");
    return clientView(row);
  }

  private activeGrant(id: string) {
    const row = this.ctx.db
      .select()
      .from(integrationClients)
      .where(and(eq(integrationClients.id, id), isNull(integrationClients.revokedAt)))
      .get();
    if (!row) throw new VaelError("UNAUTHORIZED", "Integration client revoked");
    return row;
  }

  async upload(clientId: string, actorId: string, file: File) {
    this.services.bots.assertActor(clientId, actorId);
    const attachment = await this.services.attachments.createAttachmentFromStream(
      {
        stream: file.stream(),
        name: file.name,
        mimeType: file.type,
      },
      (attachmentId) => {
        this.activeGrant(clientId);
        this.services.bots.assertActor(clientId, actorId);
        this.ctx.db
          .insert(integrationAttachments)
          .values({ attachmentId, clientId, actorId })
          .run();
      },
    );
    return { id: attachment.id };
  }

  private assertOwner(clientId: string, actorId: string, taskId: string) {
    const owner = this.ctx.db
      .select({ id: integrationTurns.id })
      .from(integrationTurns)
      .where(
        and(
          eq(integrationTurns.taskId, taskId),
          eq(integrationTurns.clientId, clientId),
          eq(integrationTurns.actorId, actorId),
          isNotNull(integrationTurns.firstRunId),
        ),
      )
      .get();
    if (!owner) throw new VaelError("NOT_FOUND", "Task not found");
  }

  private assertIdle(taskId: string) {
    const busy = this.ctx.db
      .select({ id: runs.id })
      .from(runs)
      .leftJoin(decisions, eq(decisions.runId, runs.id))
      .where(
        and(
          eq(runs.taskId, taskId),
          isNull(runs.supersededByRewindId),
          or(
            notInArray(runs.status, [...TERMINAL_RUN_STATUSES]),
            eq(decisions.status, "pending"),
            eq(decisions.resumePending, 1),
          ),
        ),
      )
      .get();
    if (busy)
      throw new VaelError("CONFLICT", "Task has an unfinished turn", { reason: "task_busy" });
  }

  private grantedMounts(taskId: string, nodeId: string, repoIds: string[]) {
    const mounted = this.ctx.db
      .select({
        repoId: taskRepos.repoId,
        nodeId: taskRepos.nodeId,
        mountMode: taskRepos.mountMode,
      })
      .from(taskRepos)
      .where(and(eq(taskRepos.taskId, taskId), eq(taskRepos.status, "mounted")))
      .all();
    if (
      mounted.some(
        (m) => !repoIds.includes(m.repoId) || m.nodeId !== nodeId || m.mountMode !== "worktree",
      )
    )
      throw new VaelError("CONFLICT", "Task mounts outside the integration grant");
    return mounted;
  }

  /** A task belongs to one grant. Keep only opaque retry keys after removing its turns. */
  deleteTaskTurnsInTx(taskId: string, now: number) {
    const { db } = this.ctx;
    const turns = db
      .delete(integrationTurns)
      .where(eq(integrationTurns.taskId, taskId))
      .returning({ clientId: integrationTurns.clientId, requestId: integrationTurns.requestId })
      .all();
    for (const { clientId, requestId } of turns) {
      db.insert(idempotencyKeys)
        .values({
          key: deletedRequestKey(clientId, requestId),
          responseJson: "null",
          createdAt: now,
        })
        .run();
    }
    return turns[0]?.clientId;
  }

  private async submit(client: IntegrationClient, input: Submit): Promise<IntegrationReceipt> {
    const { db } = this.ctx;
    const { actorId, requestId } = input;
    const clientId = client.id;
    // The strict command schema gives the parsed fields a stable order.
    const inputHash = hashRunToken(JSON.stringify(input));
    const grant = this.activeGrant(clientId);
    const assertCurrent = () => {
      const fresh = this.activeGrant(clientId);
      if (
        fresh.configJson !== grant.configJson ||
        fresh.repoIdsJson !== grant.repoIdsJson ||
        JSON.stringify(clientView(fresh)) !== JSON.stringify(client)
      )
        throw new VaelError("CONFLICT", "The grant changed. Submit the message again.");
      return this.services.bots.assertActor(clientId, actorId);
    };
    const prior = db
      .select()
      .from(integrationTurns)
      .where(
        and(eq(integrationTurns.clientId, clientId), eq(integrationTurns.requestId, requestId)),
      )
      .get();
    if (prior && prior.inputHash !== inputHash)
      throw new VaelError("CONFLICT", "Request ID already used for different input");
    if (prior?.firstRunId)
      return {
        taskId: prior.taskId,
        turnId: prior.id,
        runId: prior.firstRunId,
        status: "accepted",
      };

    // A lost admission response must not let a retry recreate a deleted task.
    if (
      !prior &&
      db
        .select({ key: idempotencyKeys.key })
        .from(idempotencyKeys)
        .where(eq(idempotencyKeys.key, deletedRequestKey(clientId, requestId)))
        .get()
    )
      throw new VaelError("NOT_FOUND", "Task not found");

    const taskId = prior?.taskId ?? input.taskId ?? createTaskId();
    const turnId = prior?.id ?? randomUUID();
    const reserve = () => {
      assertCurrent();
      db.insert(integrationTurns)
        .values({ id: turnId, taskId, clientId, actorId, requestId, inputHash })
        .run();
    };
    return this.ctx.withTaskLock(taskId, async () => {
      const bot = assertCurrent();
      if (input.taskId) this.assertOwner(clientId, actorId, taskId);
      for (const id of input.attachmentIds ?? []) {
        const owned = db
          .select()
          .from(integrationAttachments)
          .where(
            and(
              eq(integrationAttachments.attachmentId, id),
              eq(integrationAttachments.clientId, clientId),
              eq(integrationAttachments.actorId, actorId),
            ),
          )
          .get();
        if (!owned) throw new VaelError("NOT_FOUND", "Attachment not found");
        const attachment = this.services.attachments.getAttachment(id);
        if (attachment.taskId && attachment.taskId !== taskId)
          throw new VaelError("CONFLICT", "Attachment already bound");
      }

      // A browser's last provider selection is not a Hub default. Reject before
      // reserving a new task, port lease or workspace. Follow-ups can use the task's lead.
      if (!input.taskId && !client.profileId) {
        const settings = this.services.agents.getSettings();
        if (!this.services.agents.defaultLeadAgentId(settings))
          throw new VaelError("VALIDATION_ERROR", "No default lead provider configured.", {
            reason: "lead_unconfigured",
          });
        this.services.agents.assertAutomaticLeadAvailable(client.nodeId, settings);
      }

      // Persist the reservation with task.created, before any workspace I/O. A retry can
      // finish missing mounts and admission without allocating a second workspace.
      if (!input.taskId && !prior) {
        await this.services.tasks.createTask(
          CreateTaskInputSchema.parse({
            prompt: input.prompt,
            profileId: client.profileId,
            preferredNodeId: client.nodeId,
          }),
          { taskId, ...bot, afterTaskInsertInTx: reserve },
        );
      }
      this.assertIdle(taskId);
      const task = db.select().from(tasks).where(eq(tasks.id, taskId)).get();
      if (!task?.preferredNodeId || task.closedAt !== null)
        throw new VaelError("CONFLICT", "Task unavailable");
      const nodeId = client.nodeId ?? task.preferredNodeId;
      const repoIds = parseJsonArray(grant.repoIdsJson);
      const mounted = this.grantedMounts(taskId, nodeId, repoIds);
      if (!input.taskId) {
        for (const repoRef of repoIds) {
          if (mounted.some((m) => m.repoId === repoRef)) continue;
          assertCurrent();
          if (this.services.repos.getRepo(repoRef).id !== repoRef)
            throw new VaelError("CONFLICT", "Repository unavailable");
          await this.services.tasks.mountTaskRepo(taskId, {
            repoRef,
            nodeId,
            mountMode: "worktree",
          });
        }
      }
      const settings = this.services.agents.getSettings();
      const profile = client.profileId ? this.services.agents.getProfile(client.profileId) : null;
      if (!profile) this.services.agents.assertAutomaticLeadAvailable(nodeId, settings);
      const run = await this.services.runs.startRun(
        taskId,
        {
          role: "lead",
          alias: "integration-lead",
          nodeId,
          profileId: client.profileId,
          agentId: profile?.agentId ?? settings.defaultLeadAgentId,
          model: profile?.model ?? settings.defaultLeadModel,
          prompt: input.prompt,
          attachmentIds: input.attachmentIds,
          cwdScope: ".",
          permissionMode: "ask",
          readOnly: client.readOnly,
          providerOptions: {},
          reuseSession: true,
        },
        {
          integrationTurnId: turnId,
          suppressHandoff: true,
          beforeRunInsertInTx: () => {
            if (input.taskId) reserve();
            else assertCurrent();
          },
          afterRunInsertInTx: (firstRunId) => {
            db.update(integrationTurns)
              .set({ firstRunId })
              .where(eq(integrationTurns.id, turnId))
              .run();
          },
        },
      );
      return { taskId, turnId, runId: run.id, status: "accepted" };
    });
  }

  async command(client: IntegrationClient, input: IntegrationCommand): Promise<IntegrationReceipt> {
    this.services.bots.assertActor(client.id, input.actorId);
    if (input.kind === "submit") {
      return this.requests.withLock(JSON.stringify([client.id, input.requestId]), () =>
        this.submit(client, input),
      );
    }
    const { taskId, actorId } = input;
    return this.ctx.withTaskLock(taskId, async () => {
      this.activeGrant(client.id);
      this.services.bots.assertActor(client.id, actorId);
      this.assertOwner(client.id, actorId, taskId);
      if (input.kind === "cancel") {
        // Use durable admission order even if the continuation and its source share a timestamp.
        const lead = this.ctx.db
          .select({
            id: runs.id,
            role: runs.role,
            status: runs.status,
            integrationTurnId: runs.integrationTurnId,
          })
          .from(events)
          .innerJoin(runs, eq(runs.id, events.runId))
          .where(
            and(
              eq(events.taskId, taskId),
              eq(events.type, "run.started"),
              isNull(runs.parentRunId),
              isNull(runs.supersededByRewindId),
              notInArray(runs.triggerKind, ["review", "counsel"]),
            ),
          )
          .orderBy(desc(events.seq))
          .get();
        if (
          lead?.integrationTurnId !== input.turnId ||
          lead.role !== "lead" ||
          (!isLiveRunStatus(lead.status) &&
            !["waiting_decision", "waiting_children"].includes(lead.status))
        ) {
          throw new VaelError("CONFLICT", "Turn is no longer current");
        }
        const members = this.ctx.db
          .select()
          .from(runs)
          .where(
            and(
              eq(runs.integrationTurnId, input.turnId),
              eq(runs.taskId, taskId),
              notInArray(runs.status, [...TERMINAL_RUN_STATUSES]),
            ),
          )
          .all();
        this.ctx.uow.run(() => {
          for (const member of members) this.services.runs.cancelInTx(member);
        });
        return { taskId, turnId: input.turnId, runId: lead.id, status: "cancelled" };
      }
      if (input.kind === "permission") {
        const pending = this.services.runs.pendingPermissions.get(input.permissionId);
        const permission = pending && this.permission(client.id, pending);
        if (
          !permission ||
          permission.taskId !== taskId ||
          permission.runId !== input.runId ||
          permission.actorId !== actorId
        )
          throw new VaelError("CONFLICT", "Permission is no longer pending");
        if (!permission.options.some((o) => o.id === input.optionId))
          throw new VaelError("VALIDATION_ERROR", "Invalid one-time option");
        await this.services.runs.respondRunPermission(input.runId, input.permissionId, {
          optionId: input.optionId,
        });
        return { taskId, turnId: permission.turnId, runId: input.runId, status: "answered" };
      }
      const decision = this.services.decisions
        .listDecisions(taskId)
        .find((d) => d.id === input.decisionId);
      const origin = decision && this.origin(client.id, decision.runId);
      if (
        !decision ||
        !origin ||
        origin.actorId !== actorId ||
        decision.status !== "pending" ||
        !(isLiveRunStatus(origin.status) || origin.status === "waiting_decision")
      )
        throw new VaelError("CONFLICT", "Decision is no longer pending");
      if (
        (input.optionId && !decision.options.some((o) => o.id === input.optionId)) ||
        (input.answerText && !decision.allowFreeform)
      )
        throw new VaelError("VALIDATION_ERROR", "Invalid decision answer");
      const { resumedRun } = await this.services.decisions.respondDecision(input.decisionId, {
        selectedOption: input.optionId,
        answerText: input.answerText,
      });
      return { taskId, turnId: origin.turnId, runId: resumedRun?.id ?? null, status: "answered" };
    });
  }

  turnForRun(runId: string) {
    return this.ctx.db
      .select({ id: runs.integrationTurnId })
      .from(runs)
      .where(eq(runs.id, runId))
      .get()?.id;
  }

  // Recheck the grant at delivery, including queued commands and automatic continuations.
  assertDispatchAllowed(turnId: string, taskId: string, nodeId: string, readOnly: boolean) {
    const turn = this.ctx.db
      .select()
      .from(integrationTurns)
      .where(eq(integrationTurns.id, turnId))
      .get();
    if (!turn || turn.taskId !== taskId)
      throw new VaelError("FORBIDDEN", "Integration turn unavailable");
    const grant = this.activeGrant(turn.clientId);
    const client = clientView(grant);
    if (client.readOnly && !readOnly)
      throw new VaelError("FORBIDDEN", "Write access is no longer available.");
    if (client.nodeId && client.nodeId !== nodeId)
      throw new VaelError("FORBIDDEN", "Node outside integration grant");
    this.grantedMounts(taskId, nodeId, parseJsonArray(grant.repoIdsJson));
  }

  /** Delegate only within the original node, model, permission ceiling and mounted workspace. */
  async spawn(claims: RunTokenClaims, input: StartRunInput) {
    const { taskId, runId, dispatchId } = claims;
    return this.ctx.withTaskLock(taskId, async () => {
      this.services.runs.verifyDispatchFence(runId, dispatchId);
      const parent = this.ctx.db.select().from(runs).where(eq(runs.id, runId)).get();
      if (
        !parent?.integrationTurnId ||
        parent.taskId !== taskId ||
        !isLiveRunStatus(parent.status) ||
        input.profileId ||
        input.retriedFromRunId ||
        input.attachmentIds?.length ||
        (input.role && input.role !== "worker") ||
        (input.nodeId && input.nodeId !== parent.nodeId) ||
        (input.model && input.model !== parent.model) ||
        (input.agentId && input.agentId !== parent.agentId) ||
        Object.keys(input.providerOptions).length ||
        (input.permissionMode && input.permissionMode !== "ask") ||
        (input.cwdScope !== "." && !/^repos\/[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(input.cwdScope))
      ) {
        throw new VaelError("FORBIDDEN", "Delegation outside integration scope");
      }
      this.assertDispatchAllowed(
        parent.integrationTurnId,
        taskId,
        parent.nodeId,
        Boolean(parent.readOnly || input.readOnly),
      );
      return this.services.runs.startRun(
        taskId,
        {
          prompt: input.prompt,
          parentRunId: runId,
          role: "worker",
          alias: randomUUID(),
          nodeId: parent.nodeId,
          agentId: parent.agentId,
          model: parent.model,
          providerOptions: parseStringRecord(parent.providerOptionsJson),
          reuseSession: false,
          permissionMode: "ask",
          readOnly: Boolean(parent.readOnly || input.readOnly),
          cwdScope: input.cwdScope,
        },
        { integrationTurnId: parent.integrationTurnId },
      );
    });
  }

  private origin(clientId: string, runId: string) {
    return this.ctx.db
      .select({
        actorId: integrationTurns.actorId,
        taskId: integrationTurns.taskId,
        turnId: integrationTurns.id,
        firstRunId: integrationTurns.firstRunId,
        requestId: integrationTurns.requestId,
        status: runs.status,
        nodeId: runs.nodeId,
        parentRunId: runs.parentRunId,
        role: runs.role,
      })
      .from(runs)
      .innerJoin(
        integrationTurns,
        and(
          eq(runs.integrationTurnId, integrationTurns.id),
          eq(runs.taskId, integrationTurns.taskId),
        ),
      )
      .where(
        and(
          eq(runs.id, runId),
          eq(integrationTurns.clientId, clientId),
          isNull(runs.supersededByRewindId),
        ),
      )
      .get();
  }

  private permission(
    clientId: string,
    pending: PendingPermissionRequest,
  ): IntegrationPermission | null {
    const { taskId, runId, requestId, toolTitle } = pending;
    const origin = this.origin(clientId, runId);
    if (
      !origin ||
      !isLiveRunStatus(origin.status) ||
      origin.taskId !== taskId ||
      origin.nodeId !== pending.nodeId ||
      !requestId ||
      requestId.length > 256
    )
      return null;
    return {
      actorId: origin.actorId,
      taskId,
      turnId: origin.turnId,
      runId,
      permissionId: requestId,
      toolTitle,
      options: onceOptions(pending),
    };
  }

  private live(
    clientId: string,
    permissions: IntegrationPermission[],
    activity: boolean,
  ): IntegrationLive[] {
    // Start with the indexed live statuses. No event replay, transcript loads or journal reads.
    const leads = this.ctx.db
      .select({
        actorId: integrationTurns.actorId,
        turnId: integrationTurns.id,
        taskId: runs.taskId,
        runId: runs.id,
        startedAt: sql<number>`coalesce(${runs.startedAt}, ${runs.createdAt})`,
        status: runs.status,
        dispatchId: runs.currentDispatchId,
        waiting: sql<number>`exists (
          select 1 from ${decisions} where ${decisions.runId} = ${runs.id}
            and (${decisions.status} = 'pending' or ${decisions.resumePending} = 1)
        )`,
      })
      .from(runs)
      // SQLite keeps CROSS JOIN order. A regular join can walk every turn of this grant first.
      .crossJoin(integrationTurns)
      .where(
        and(
          eq(runs.integrationTurnId, integrationTurns.id),
          eq(runs.taskId, integrationTurns.taskId),
          inArray(runs.status, [...LIVE_RUN_STATUSES, ...SUSPENDED_RUN_STATUSES]),
          eq(runs.role, "lead"),
          isNull(runs.parentRunId),
          isNull(runs.supersededByRewindId),
          eq(integrationTurns.clientId, clientId),
          isNotNull(integrationTurns.firstRunId),
        ),
      )
      .all();
    if (!leads.length) return [];
    const actors = this.services.bots.activeActorIds(clientId);
    const pending = new Set(permissions.map((p) => p.runId));
    // Publish only the waiting state. Forms and sign-in links stay in the authenticated UI.
    for (const request of this.services.runs.pendingElicitations.values())
      pending.add(request.runId);
    const live: IntegrationLive[] = [];
    for (const { status, dispatchId, waiting, ...origin } of leads) {
      if (actors && !actors.has(origin.actorId)) continue;
      if (waiting || status === "waiting_decision" || pending.has(origin.runId)) {
        live.push({ ...origin, state: "waiting" });
      } else if (status === "waiting_children") {
        live.push({ ...origin, state: "tools" });
      } else {
        const progress = this.services.runs.integrationProgress(origin.runId, dispatchId, activity);
        live.push({ ...origin, state: "working", ...progress });
      }
    }
    return live;
  }

  events(clientId: string, after: number, live = false, activity = false): IntegrationEventPage {
    const scanned = this.ctx.listEvents({ sinceSeq: after, limit: 200 });
    const page: IntegrationEventPage = {
      cursor: scanned.at(-1)?.seq ?? after,
      hasMore: scanned.length === 200,
      events: [],
      permissions: [],
    };
    for (const { seq, runId, taskId, type, payload } of scanned) {
      if (type === "task.deleted") {
        if (payload.integrationClientId === clientId && typeof payload.taskId === "string") {
          page.deletedTaskIds ??= [];
          page.deletedTaskIds.push(payload.taskId);
        }
        continue;
      }
      if (
        !runId ||
        !taskId ||
        ![
          "run.started",
          "run.completed",
          "run.cancelled",
          "run.failed",
          "decision.requested",
          "decision.answered",
        ].includes(type)
      )
        continue;
      const origin = this.origin(clientId, runId);
      if (!origin || origin.taskId !== taskId) continue;
      const base = { seq, runId, taskId, actorId: origin.actorId, turnId: origin.turnId };
      if (type === "decision.requested" || type === "decision.answered") {
        const decisionId = String(payload.decisionId);
        if (type === "decision.answered") {
          page.events.push({ ...base, kind: type, decisionId });
        } else {
          const decision = this.services.decisions.getDecision(decisionId);
          if (decision.status !== "pending" || decision.runId !== runId) continue;
          page.events.push({
            ...base,
            kind: type,
            decisionId,
            title: decision.title,
            options: decision.options.map(({ id, label }) => ({ id, label })),
            allowFreeform: decision.allowFreeform,
          });
        }
      } else if (!origin.parentRunId && origin.role === "lead") {
        if (type === "run.started") {
          if (origin.firstRunId === runId)
            page.events.push({ ...base, kind: "turn.started", requestId: origin.requestId });
        } else if (!payload.preserveDecisionResume) {
          const kind =
            origin.status === "cancelled"
              ? "turn.cancelled"
              : type === "run.failed"
                ? "turn.failed"
                : "turn.completed";
          const transcript =
            kind === "turn.completed"
              ? this.services.runs.getRun(runId, { compactTools: true }).transcript
              : null;
          const text = transcript ? integrationReply(transcript) : "";
          page.events.push({
            ...base,
            kind,
            text,
            ...(activity && transcript?.blocks && integrationActivity(transcript.blocks, true)),
          });
        }
      }
    }
    for (const pending of this.services.runs.pendingPermissions.values()) {
      const permission = this.permission(clientId, pending);
      if (permission) page.permissions.push(permission);
    }
    if (live) page.live = this.live(clientId, page.permissions, activity);
    return page;
  }
}
