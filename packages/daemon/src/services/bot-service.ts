import { randomBytes, randomInt, randomUUID } from "node:crypto";
import {
  type BotAction,
  type BotChatHealth,
  BotChatHealthSchema,
  type BotConnect,
  type BotConnection,
  type BotConnectionRequest,
  type BotConversationTurn,
  type BotList,
  type BotPairing,
  type BotPairingNotice,
  type BotPolicy,
  BotPolicySchema,
  type BotPreferences,
  BotPreferencesSchema,
  type BotWorkerConfig,
  BRAND,
  type IntegrationClient,
  RunTranscriptSchema,
  VaelError,
} from "@vael/shared";
import { botConversationId, botInstallation } from "@vael/shared/bot-identity";
import { KeyedAsyncLock } from "@vael/shared/locks";
import { eq } from "drizzle-orm";
import { BotVault } from "../bot-credentials.js";
import { backfillPairedChat, pairedChat, readBotOrigin } from "../bot-origin.js";
import { BotRegistration } from "../bot-registration.js";
import { type BindEvent, BotRuntime } from "../bot-runtime.js";
import { botConnections, tasks } from "../db/index.js";
import { integrationReply } from "../integration-reply.js";
import { ControlPlaneService } from "./base.js";
import type { ControlPlaneContext } from "./context.js";
import { hashRunToken, parseJsonRecord } from "./support.js";

type BotState = Pick<BotConnection, "label" | "clientId" | "channel" | "owner" | "chats"> & {
  paused: boolean;
  identityOrigin: string;
  preferences: BotPreferences;
};
type RecordState = BotState & { id: string; grantId?: string };
type Review = {
  request: BotPairing;
  messageId: string;
  additional: boolean;
  reminded: boolean;
  timer: NodeJS.Timeout;
};
type Session = {
  runtime: BotRuntime;
  pairing?: BotConnection["pairing"];
  pending?: Review;
  seen: Set<string>;
  attempts: number;
};
const lifetime = 5 * 60_000;
function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new VaelError("CONFLICT", message);
}
function policyOf(client?: IntegrationClient): BotPolicy {
  return BotPolicySchema.parse({
    profileId: client?.profileId,
    nodeId: client?.nodeId,
    readOnly: client?.readOnly,
    initialRepos: client?.initialRepos,
  });
}
function stateOf(row: typeof botConnections.$inferSelect): RecordState {
  const state: BotState = JSON.parse(row.stateJson);
  return {
    ...state,
    preferences: BotPreferencesSchema.parse(state.preferences ?? {}),
    id: row.id,
    grantId: row.grantId ?? undefined,
  };
}

const languages = {
  en: "English",
  zh: "Chinese",
  ja: "Japanese",
  ko: "Korean",
  fr: "French",
  es: "Spanish",
  de: "German",
};

function instructionsFor(preferences: BotPreferences, chat: BotState["chats"][number]) {
  const { language, style, detail, instructions } = preferences;
  const custom = chat.kind === "group" ? chat.instructions?.trim() : undefined;
  return [
    language !== "auto" && `Reply in ${languages[language]}.`,
    style !== "natural" && `Use a ${style} tone.`,
    detail !== "balanced" && `Give a ${detail} answer.`,
    custom || instructions,
  ]
    .filter(Boolean)
    .join("\n");
}

function* activePairings(record: RecordState) {
  if (record.paused) return;
  for (const chat of record.chats) {
    if (chat.paused) continue;
    const pairing = pairedChat(record, chat);
    if (pairing) yield { ...pairing, chat };
  }
}

function activeChat(record: RecordState, chatId: string) {
  if (record.paused || !record.owner || !record.grantId) return;
  return record.chats.find((chat) => chat.id === chatId && !chat.paused);
}
function rotate(session: Session) {
  const previous = session.pairing?.code;
  let code: string;
  do {
    code = randomInt(100000, 1000000).toString();
  } while (code === previous);
  session.pairing = { code, expiresAt: Date.now() + lifetime };
  session.attempts = 0;
}

function notice(review: Review, stage: BotPairingNotice["stage"]): BotPairingNotice {
  const { requestId, owner, chat, expiresAt } = review.request;
  return {
    type: "pairingNotice",
    requestId,
    messageId: review.messageId,
    owner,
    chatId: chat.id,
    expiresAt,
    additional: review.additional,
    stage,
  };
}

/** Only this administrator service may promote a verified channel callback into a grant. */
export class BotService extends ControlPlaneService {
  readonly registration = new BotRegistration((input) => this.connect(input));
  private readonly sessions = new Map<string, Session>();
  private readonly vault: BotVault;
  private readonly lock = new KeyedAsyncLock();
  private endpoint?: string;
  private hubCertificate?: string;
  constructor(ctx: ControlPlaneContext) {
    super(ctx);
    this.vault = new BotVault(ctx.dataDir);
  }

  updateHubCertificate(certificate: string) {
    if (!this.endpoint || certificate === this.hubCertificate) return;
    this.hubCertificate = certificate;
    for (const { runtime } of this.sessions.values()) runtime.syncIfRunning();
  }

  start(endpoint: string, certificate?: string) {
    if (this.endpoint === endpoint && this.hubCertificate === certificate) return;
    this.endpoint = endpoint;
    this.hubCertificate = certificate;
    for (const row of this.ctx.db.select().from(botConnections).all()) {
      this.open(stateOf(row));
    }
  }
  stop() {
    this.registration.stop();
    this.endpoint = undefined;
    for (const session of this.sessions.values()) {
      clearTimeout(session.pending?.timer);
      session.runtime.stop();
    }
    this.sessions.clear();
  }

  private open(record: RecordState) {
    const { id } = record;
    const previous = this.sessions.get(id);
    if (previous) {
      this.clearReview(previous);
      previous.runtime.stop();
    }
    const runtime = new BotRuntime(
      () => this.configuration(id),
      (ev) => this.receive(id, ev),
      (chatId, health) => this.cacheChatHealth(id, chatId, health),
    );
    const session: Session = { runtime, seen: new Set(), attempts: 0 };
    this.sessions.set(id, session);
    if (!record.owner) rotate(session);
    if (!record.paused) runtime.sync();
    return session;
  }

  private get(id: string) {
    const row = this.ctx.db.select().from(botConnections).where(eq(botConnections.id, id)).get();
    if (!row) throw new VaelError("NOT_FOUND", "Bot connection not found.");
    return stateOf(row);
  }
  private save({ id, grantId, ...state }: RecordState) {
    const values = {
      installation: JSON.stringify([state.channel, state.clientId]),
      grantId: grantId ?? null,
      stateJson: JSON.stringify(state),
    };
    this.ctx.db
      .insert(botConnections)
      .values({ id, ...values })
      .onConflictDoUpdate({ target: botConnections.id, set: values })
      .run();
  }

  private configuration(id: string): BotWorkerConfig {
    const { clientId, channel, owner, chats, grantId, identityOrigin, paused, preferences } =
      this.get(id);
    check(!paused && this.endpoint, "The bot is paused.");
    const credentials = this.vault.read(id);
    const config: BotWorkerConfig = { channel, clientId, clientSecret: credentials.clientSecret };
    if (owner) {
      check(
        this.services.integrations.authenticate(credentials.token).id === grantId,
        "This bot needs a valid grant.",
      );
      config.active = {
        hubUrl: this.endpoint,
        ...(this.hubCertificate && { hubCertificate: this.hubCertificate }),
        token: credentials.token,
        identityOrigin,
        database: this.vault.database(id, credentials),
        owner,
        response: preferences.response,
        chats: chats.filter((c) => !c.paused).map(({ id, kind, name }) => ({ id, kind, name })),
      };
    }
    return config;
  }

  private cacheChatHealth(id: string, chatId: string, health: BotChatHealth) {
    // Only persist the normalized snapshot, never arbitrary worker diagnostics.
    const snapshot = BotChatHealthSchema.safeParse(health);
    if (!snapshot.success) return;
    try {
      this.ctx.uow.run(() => {
        const record = this.get(id);
        const chat = activeChat(record, chatId);
        if (chat?.kind !== "group") return;
        chat.health = snapshot.data;
        this.save(record);
      });
    } catch {
      this.ctx.logger.warn({ id }, "Failed to cache bot group availability");
    }
  }

  connectionRequests(): BotConnectionRequest[] {
    const requests: BotConnectionRequest[] = [];
    for (const [connectionId, session] of this.sessions) {
      const request = session.pending?.request;
      if (request && request.expiresAt > Date.now()) {
        requests.push({ connectionId, requestId: request.requestId, expiresAt: request.expiresAt });
      }
    }
    return requests;
  }

  private publishRequests() {
    this.ctx.emitTransient("vael.botConnectionRequests", this.connectionRequests());
  }

  private clearReview(session: Session) {
    if (!session.pending) return;
    clearTimeout(session.pending.timer);
    session.pending = undefined;
    session.runtime.clearDelivery();
    this.publishRequests();
  }

  private expire(session: Session, now = Date.now()) {
    const review = session.pending;
    if (!review || review.request.expiresAt > now) return;
    this.clearReview(session);
    session.runtime.notify(notice(review, "expired"));
  }

  private receive(id: string, event: BindEvent) {
    const session = this.sessions.get(id);
    if (!session || session.seen.has(event.messageId)) return;
    this.expire(session);
    const { owner, paused, chats } = this.get(id);
    if (paused || chats.some((c) => c.id === event.chat.id)) return;
    const review = session.pending;
    if (review) {
      const { request } = review;
      if (
        event.owner.tenant !== request.owner.tenant ||
        event.owner.sender !== request.owner.sender ||
        event.chat.id !== request.chat.id ||
        event.chat.kind !== request.chat.kind ||
        event.code !== (review.additional ? undefined : session.pairing?.code)
      )
        return;
      // A deliberate resend may get one reminder. Transport redelivery is silent,
      // and no resend can extend the review or create a second one.
      this.remember(session, event.messageId);
      if (!review.reminded && event.messageId !== review.messageId) {
        review.reminded = true;
        session.runtime.notify(notice(review, "reminder"));
      }
      return;
    }
    if (owner) {
      if (event.code || event.owner.sender !== owner.sender || event.owner.tenant !== owner.tenant)
        return;
    } else {
      if (!session.pairing || session.pairing.expiresAt <= Date.now() || !event.code) return;
      if (event.code !== session.pairing.code) {
        if (++session.attempts >= 10) session.pairing.expiresAt = 0;
        return;
      }
      // A code can create one request. Neither the code nor its sender can authorize execution.
      session.pairing.expiresAt = 0;
    }
    this.remember(session, event.messageId);
    const expiresAt = Date.now() + lifetime;
    session.pending = {
      request: {
        requestId: randomUUID(),
        owner: event.owner,
        chat: event.chat,
        expiresAt,
      },
      additional: !!owner,
      messageId: event.messageId,
      reminded: false,
      // The elapsed timeout also bounds the review if the wall clock moves back.
      timer: setTimeout(() => this.expire(session, expiresAt), lifetime).unref(),
    };
    session.runtime.notify(notice(session.pending, "pending"));
    this.publishRequests();
  }

  private remember(session: Session, messageId: string) {
    if (session.seen.size >= 128) session.seen.delete(session.seen.values().next().value ?? "");
    session.seen.add(messageId);
  }

  private view(
    record: RecordState,
    clients = this.services.integrations.list(),
    defaultLeadAgentId = this.services.agents.defaultLeadAgentId(),
  ): BotConnection {
    const { paused, identityOrigin: _, ...data } = record;
    const session = this.sessions.get(data.id);
    const client = clients.find((c) => c.id === record.grantId);
    if (session) this.expire(session);
    return {
      ...data,
      chats: record.chats.map((chat) => ({
        ...chat,
        conversationId: pairedChat(record, chat)?.origin.conversationId,
      })),
      policy: policyOf(client),
      defaultLeadAgentId,
      reused: Boolean(data.grantId && data.grantId !== data.id),
      status: paused ? "paused" : (session?.runtime.status ?? "error"),
      issue: paused ? undefined : session?.runtime.issue,
      cardStatus: session?.runtime.cardStatus,
      pending: session?.pending?.request,
      pairingDelivery: session?.runtime.pairingDelivery,
      pairing: !paused && !record.owner && !session?.pending ? session?.pairing : undefined,
    };
  }

  private reusable(rows = this.ctx.db.select().from(botConnections).all()) {
    const claims = new Map<string, { client: IntegrationClient; token: string; legacy: string }>();
    const taken = new Set(rows.map((c) => c.grantId));
    for (const credential of this.vault.discover()) {
      try {
        const client = this.services.integrations.authenticate(credential.token);
        if (!taken.has(client.id)) claims.set(client.id, { client, ...credential });
      } catch {
        // A token left by a failed grant does not authenticate on this Hub.
      }
    }
    return claims;
  }
  hasConnections() {
    return !!this.ctx.db.select({ id: botConnections.id }).from(botConnections).limit(1).get();
  }

  list(): BotList {
    const grants = this.services.integrations.list();
    const clients = this.ctx.db.select().from(botConnections).all();
    const linked = new Set(clients.map((c) => c.grantId));
    const candidates = grants.some((g) => g.revokedAt === null && !linked.has(g.id))
      ? [...this.reusable(clients).values()]
      : [];
    const defaultLeadAgentId = this.services.agents.defaultLeadAgentId();
    return {
      scanAvailable: Boolean(this.endpoint && this.registration.available),
      connections: clients.map((row) => this.view(stateOf(row), grants, defaultLeadAgentId)),
      reusable: candidates.map(({ client }) => ({
        id: client.id,
        label: client.label,
        policy: policyOf(client),
      })),
    };
  }

  taskTurns(taskId: string): BotConversationTurn[] {
    const { db } = this.ctx;
    const task = db
      .select({ origin: tasks.botOriginJson })
      .from(tasks)
      .where(eq(tasks.id, taskId))
      .get();
    const origin = readBotOrigin(task?.origin);
    if (!origin) throw new VaelError("NOT_FOUND", "Bot task not found.");

    // A resumed source is marked completed even when its text was only intermediate.
    // Pick the last lead by admission sequence before reading any transcript. A rewind
    // must never cause the source's intermediate text to become the final reply.
    type Row = Pick<BotConversationTurn, "id" | "prompt" | "createdAt" | "status"> & {
      clientId: string;
      actorId: string;
      endedAt: number | null;
      transcriptJson: string;
      compactBlob: Buffer | null;
    };
    const rows = this.ctx.sqlite
      .prepare<{ taskId: string }, Row>(`
        WITH leads AS (
          SELECT r.integration_turn_id AS turn_id, MIN(e.seq) AS first_seq, MAX(e.seq) AS last_seq
          FROM events e JOIN runs r ON r.id = e.run_id AND r.task_id = e.task_id
          WHERE e.task_id = @taskId AND e.type = 'run.started'
            AND r.integration_turn_id IS NOT NULL AND r.role = 'lead' AND r.parent_run_id IS NULL
            AND r.trigger_kind IN ('user', 'decision_resume', 'child_wakeup')
          GROUP BY r.integration_turn_id
          HAVING COUNT(r.superseded_by_rewind_id) = 0
        )
        SELECT t.id, t.client_id AS clientId, t.actor_id AS actorId,
               original.prompt, original.created_at AS createdAt, latest.status,
               latest.ended_at AS endedAt,
               CASE WHEN latest.status = 'completed'
                    THEN COALESCE(NULLIF(stored.transcript_json, ''), latest.transcript_json, '') ELSE '' END AS transcriptJson,
               CASE WHEN latest.status = 'completed' THEN stored.compact_blob END AS compactBlob
        FROM leads
        JOIN integration_turns t ON t.id = leads.turn_id AND t.task_id = @taskId
        JOIN events started ON started.seq = leads.first_seq AND started.run_id = t.first_run_id
        JOIN runs original ON original.id = started.run_id AND original.trigger_kind = 'user'
        JOIN events last ON last.seq = leads.last_seq
        JOIN runs latest ON latest.id = last.run_id
        LEFT JOIN run_transcripts stored ON stored.run_id = latest.id
        ORDER BY leads.first_seq
      `)
      .iterate({ taskId });

    const turns: BotConversationTurn[] = [];
    for (const row of rows) {
      const { id, clientId, actorId, prompt, createdAt, status, endedAt } = row;
      if (botConversationId(origin.connectionId, clientId, actorId) !== origin.conversationId)
        continue;
      const turn: BotConversationTurn = { id, prompt, createdAt, status };
      if (endedAt !== null) turn.completedAt = endedAt;
      const transcript = this.ctx.decodeHotTranscriptRow(row);
      if (transcript) {
        const parsed = RunTranscriptSchema.safeParse(parseJsonRecord(transcript)).data;
        const reply = integrationReply(parsed ?? null);
        if (reply) turn.reply = reply;
      }
      turns.push(turn);
    }
    return turns;
  }

  beginRegistration() {
    check(this.endpoint, "Bind the Hub to a loopback or wildcard address to run managed bots.");
    return this.registration.start();
  }

  connect(input: BotConnect) {
    return this.lock.withLock("connect", async () => {
      check(this.endpoint, "Bind the Hub to a loopback or wildcard address to run managed bots.");
      const installation = JSON.stringify([input.channel, input.clientId]);
      check(
        !this.ctx.db
          .select()
          .from(botConnections)
          .where(eq(botConnections.installation, installation))
          .get(),
        "This application is already connected. Manage the existing connection.",
      );
      const reused = input.reuse ? this.reusable().get(input.reuse) : undefined;
      check(!input.reuse || reused, "The selected grant is unavailable or already in use.");
      const id = `bot_${randomUUID()}`;
      const record: RecordState = {
        id,
        channel: input.channel,
        clientId: input.clientId,
        label: input.label ?? reused?.client.label ?? `${BRAND.name} Assistant`,
        grantId: reused?.client.id,
        identityOrigin: this.endpoint,
        preferences: BotPreferencesSchema.parse({}),
        chats: [],
        paused: false,
      };
      try {
        await this.vault.save(id, {
          clientSecret: input.clientSecret,
          legacy: reused?.legacy,
          token: reused?.token ?? BRAND.tokenPrefix + randomBytes(32).toString("base64url"),
        });
        check(this.endpoint, "The bot service stopped.");
        if (reused) this.services.integrations.authenticate(reused.token);
        this.ctx.uow.run(() => this.save(record));
      } catch (error) {
        this.removeSecrets(id);
        throw error;
      }
      this.open(record);
      return this.view(record);
    });
  }
  private removeSecrets(id: string) {
    try {
      this.vault.remove(id);
    } catch {
      this.ctx.logger.warn({ id }, "Failed to remove private bot credential file");
    }
  }
  onRevoke(grantId: string) {
    const row = this.ctx.db
      .select()
      .from(botConnections)
      .where(eq(botConnections.grantId, grantId))
      .get();
    const session = row && this.sessions.get(row.id);
    if (session) {
      this.clearReview(session);
      session.runtime.fail("The integration grant was revoked. Disconnect and pair again.");
    }
  }

  // A draft cannot change the rights of a pre-existing foreground client.
  private managedBot(grantId: string) {
    const row = this.ctx.db
      .select()
      .from(botConnections)
      .where(eq(botConnections.grantId, grantId))
      .get();
    if (!row) return;
    const record = stateOf(row);
    return record.owner ? record : undefined;
  }

  activeActorIds(grantId: string) {
    const record = this.managedBot(grantId);
    if (!record) return;
    const actors = new Set<string>();
    for (const { actorId } of activePairings(record)) actors.add(actorId);
    return actors;
  }

  assertActor(grantId: string, actor: string) {
    const record = this.managedBot(grantId);
    if (!record) return;
    for (const { actorId, origin, chat } of activePairings(record)) {
      if (actorId === actor)
        return { botOrigin: origin, botInstructions: instructionsFor(record.preferences, chat) };
    }
    throw new VaelError("FORBIDDEN", "This chat is not active.", { reason: "chat_inactive" });
  }

  private approve(record: RecordState, pending: BotPairing, policy?: BotPolicy) {
    const { owner, chat } = pending;
    check(!record.paused, "Resume this bot first.");
    check(!record.chats.some((c) => c.id === chat.id), "Chat already paired.");
    check(
      !record.owner ||
        (record.owner.sender === owner.sender && record.owner.tenant === owner.tenant),
      "Only the paired owner can add a chat.",
    );
    const credentials = this.vault.read(record.id);
    const { token } = credentials;
    if (record.grantId) {
      check(!policy, "Additional chats and existing grants keep their current policy.");
      const client = this.services.integrations.authenticate(token);
      check(client.id === record.grantId, "The existing grant is unavailable.");
      if (!record.owner && credentials.legacy) {
        record.identityOrigin = this.vault.legacyOrigin(
          record.id,
          credentials,
          client,
          record.identityOrigin,
          botInstallation(record.channel, record.clientId, owner.tenant, owner.sender),
        );
      }
    } else {
      this.services.integrations.grant({
        id: record.id,
        label: record.label,
        tokenHash: hashRunToken(token),
        permissionMode: "ask",
        ...(policy ?? policyOf()),
      });
      record.grantId = record.id;
    }
    record.owner ??= owner;
    record.chats.push({ ...chat, paused: false });
    this.save(record);
    if (record.grantId !== record.id) {
      for (const { id: taskId } of backfillPairedChat(this.ctx.sqlite, record, chat)) {
        this.ctx.insertEventInTx({ taskId, type: "task.updated", payload: { taskId } });
      }
    }
  }

  async act(id: string, input: BotAction) {
    if (input.action === "test" || input.action === "checkChat") {
      const record = this.get(id);
      const session = this.sessions.get(id);
      const chat = activeChat(record, input.chatId);
      check(session && chat, "Choose an active chat.");
      if (input.action === "checkChat") {
        check(chat.kind === "group", "Choose an active group.");
      } else {
        check(
          chat.health?.state !== "absent" && chat.health?.state !== "awaiting_mention",
          "Make sure the bot is in the group and mention it again before testing delivery.",
        );
      }
      const delivery = session.runtime.pairingDelivery;
      await session.runtime.request(input.action, chat.id);
      if (
        input.action === "test" &&
        delivery?.stage === "approved" &&
        delivery.status === "failed" &&
        delivery.chatId === chat.id &&
        session.runtime.pairingDelivery === delivery
      )
        session.runtime.clearDelivery();
      return this.view(this.get(id));
    }
    return this.lock.withLock(id, async () => {
      const record = this.get(id);
      const session = this.sessions.get(id);
      check(session && this.endpoint, "The bot service is not available.");
      this.expire(session);
      const { runtime } = session;
      switch (input.action) {
        case "disconnect": {
          this.ctx.uow.run(() => {
            this.ctx.db.delete(botConnections).where(eq(botConnections.id, id)).run();
            if (record.owner && record.grantId) this.services.integrations.revoke(record.grantId);
          });
          this.clearReview(session);
          runtime.stop();
          this.sessions.delete(id);
          this.removeSecrets(id);
          return null;
        }
        case "refresh": {
          check(!record.owner && !record.paused, "Only a new connection needs a code.");
          const review = session.pending;
          if (review) {
            this.clearReview(session);
            runtime.notify(notice(review, "expired"));
          } else runtime.clearDelivery();
          rotate(session);
          break;
        }
        case "approve":
        case "reject": {
          const review = session.pending;
          check(
            review &&
              review.request.requestId === input.requestId &&
              review.request.expiresAt > Date.now(),
            "The pairing request expired or was already handled.",
          );
          if (input.action === "approve") {
            check(runtime.status === "online", "Wait for the bot to come online.");
            this.ctx.uow.run(() => this.approve(record, review.request, input.policy));
            session.pairing = undefined;
            this.clearReview(session);
            runtime.sync(!review.additional);
            runtime.notify(notice(review, "approved"));
          } else {
            this.clearReview(session);
            if (!record.owner) rotate(session);
            runtime.notify(notice(review, "rejected"));
          }
          break;
        }
        case "preferences":
          record.preferences = BotPreferencesSchema.parse(input.preferences);
          this.ctx.uow.run(() => this.save(record));
          if (record.owner && !record.paused) runtime.sync();
          break;
        case "chatInstructions": {
          const chat = record.chats.find((c) => c.id === input.chatId);
          check(chat?.kind === "group", "Choose a paired group.");
          chat.instructions = input.instructions.trim() || undefined;
          this.ctx.uow.run(() => this.save(record));
          break;
        }
        case "policy": {
          check(
            record.owner && record.grantId === record.id,
            "Existing grants keep their original policy.",
          );
          this.services.integrations.updatePolicy(record.id, input.policy);
          break;
        }
        case "credentials":
          await this.vault.save(id, { ...this.vault.read(id), clientSecret: input.clientSecret });
          check(this.sessions.get(id) === session, "The bot service stopped.");
          this.clearReview(session);
          runtime.clearDelivery();
          if (!record.owner) rotate(session);
          runtime.stop();
          if (!record.paused) runtime.sync();
          break;
        case "retry":
          check(!record.paused, "Resume this bot first.");
          runtime.stop();
          runtime.sync();
          break;
        case "pause":
        case "resume":
          record.paused = input.action === "pause";
          this.ctx.uow.run(() => this.save(record));
          if (record.paused) {
            this.clearReview(session);
            runtime.clearDelivery();
            session.pairing = undefined;
            runtime.stop();
          } else {
            if (!record.owner && !session.pending) rotate(session);
            runtime.sync();
          }
          break;
        case "pauseChat":
        case "resumeChat":
        case "unbind": {
          const target = record.chats.find((c) => c.id === input.chatId);
          check(target, "Chat is no longer paired.");
          if (input.action === "unbind")
            record.chats = record.chats.filter((c) => c.id !== target.id);
          else target.paused = input.action === "pauseChat";
          this.ctx.uow.run(() => this.save(record));
          if (!record.paused) runtime.sync();
          break;
        }
      }
      return this.view(record);
    });
  }
}
