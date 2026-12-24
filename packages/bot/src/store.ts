import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, openSync } from "node:fs";
import type {
  BotChatHealth,
  BotResponse,
  IntegrationCommand,
  IntegrationEvent,
  IntegrationEventPage,
  IntegrationLive,
  IntegrationPermission,
} from "@vael/shared";
import Database from "better-sqlite3";
import {
  type Address,
  type Channel,
  type Delivery,
  digest,
  type Incoming,
  type ReplyCard,
  type ReplyPart,
} from "./channel.js";

import { presentation, presentFinal, splitText } from "./presentation.js";

export interface Task {
  number: number;
  actor: string;
  title: string;
  taskId: string | null;
  turnId: string | null;
  state: string;
}
type Question = (
  | Extract<IntegrationEvent, { kind: "decision.requested" }>
  | IntegrationPermission
) & { cardIssued?: boolean };
export interface Pending {
  id: string;
  number: number;
  actor: string;
  address: string;
  command: string;
  media: string | null;
  busy: number;
  attempted: number;
  attempts: number;
}
export interface Outgoing {
  id: string;
  address: string;
  payload: string;
  attempts: number;
}

export class Store {
  readonly db: Database.Database;

  constructor(
    path: string,
    identity: string,
    private readonly channel: Channel,
    readonly response?: () => BotResponse | undefined,
  ) {
    if (path !== ":memory:") {
      const fd = openSync(
        path,
        constants.O_CREAT | constants.O_RDWR | (constants.O_NOFOLLOW ?? 0),
        0o600,
      );
      try {
        const info = fstatSync(fd);
        if (!info.isFile() || (process.platform !== "win32" && (info.mode & 0o077) !== 0)) {
          throw new Error("Use a private gateway database with mode 0600.");
        }
      } finally {
        closeSync(fd);
      }
    }
    const db = new Database(path);
    this.db = db;
    try {
      // Filter before both queue limits without persisting the channel's policy.
      db.function("contact_allowed", (address: string) =>
        !channel.allows || channel.allows(JSON.parse(address) as Address) ? 1 : 0,
      );
      // One consumer owns both the local checkpoint and all pending deliveries.
      db.pragma("locking_mode = EXCLUSIVE");
      db.pragma("synchronous = FULL");
      const existing = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .pluck()
        .all();
      if (existing.length && !existing.includes("checkpoint")) {
        throw new Error("Expected a dedicated gateway database.");
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS checkpoint (
          id INTEGER PRIMARY KEY CHECK(id = 1), identity TEXT NOT NULL, cursor INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS contacts (
          actor TEXT PRIMARY KEY, address TEXT NOT NULL, focus INTEGER
        );
        CREATE TABLE IF NOT EXISTS group_health (
          actor TEXT PRIMARY KEY, health TEXT NOT NULL, removedAt INTEGER
        );
        CREATE TABLE IF NOT EXISTS tasks (
          number INTEGER PRIMARY KEY, actor TEXT NOT NULL, title TEXT NOT NULL,
          taskId TEXT UNIQUE, turnId TEXT, state TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS inbox (
          id TEXT PRIMARY KEY, number INTEGER, actor TEXT NOT NULL, command TEXT, media TEXT,
          busy INTEGER NOT NULL DEFAULT 0, attempted INTEGER NOT NULL DEFAULT 0,
          attempts INTEGER NOT NULL DEFAULT 0, nextTry INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS pending ON inbox(number) WHERE command IS NOT NULL;
        CREATE TABLE IF NOT EXISTS questions (
          code TEXT PRIMARY KEY, actor TEXT NOT NULL, number INTEGER NOT NULL,
          kind TEXT NOT NULL, ref TEXT NOT NULL, details TEXT NOT NULL,
          UNIQUE(actor, kind, ref)
        );
        CREATE TABLE IF NOT EXISTS reply_cards (
          turnId TEXT PRIMARY KEY, actor TEXT NOT NULL, trackId TEXT NOT NULL,
          format TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, signature TEXT,
          nextTry INTEGER NOT NULL DEFAULT 0, disabled INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS outbox (
          id TEXT PRIMARY KEY, actor TEXT NOT NULL, number INTEGER, payload TEXT, code TEXT,
          attempts INTEGER NOT NULL DEFAULT 0, nextTry INTEGER NOT NULL DEFAULT 0, receipt TEXT
        );
        CREATE INDEX IF NOT EXISTS outgoing ON outbox(actor, receipt);
        CREATE INDEX IF NOT EXISTS delivery_due ON outbox(nextTry) WHERE payload IS NOT NULL;
      `);
      db.prepare("INSERT OR IGNORE INTO checkpoint VALUES (1,?,0)").run(identity);
      if (db.prepare("SELECT 1 FROM checkpoint WHERE identity=?").get(identity) === undefined) {
        throw new Error("This gateway database belongs to another Hub, client or channel.");
      }
    } catch (error) {
      db.close();
      throw error;
    }
  }

  group(actor: string) {
    const row = this.db
      .prepare("SELECT health,removedAt FROM group_health WHERE actor=?")
      .get(actor) as { health: string; removedAt: number | null } | undefined;
    return row && { health: JSON.parse(row.health) as BotChatHealth, removedAt: row.removedAt };
  }

  saveGroup(actor: string, health: BotChatHealth, removedAt: number | null, retire = false) {
    this.db.transaction(() => {
      this.db
        .prepare("INSERT OR REPLACE INTO group_health VALUES (?,?,?)")
        .run(actor, JSON.stringify(health), removedAt);
      if (!retire) return;
      // Keep deduplication keys and task bindings. A return to the group must not release
      // old commands, buttons, multipart replies or a result still being produced by the Hub.
      this.db
        .prepare("UPDATE inbox SET command=NULL,media=NULL WHERE actor=? AND command IS NOT NULL")
        .run(actor);
      this.db
        .prepare("UPDATE outbox SET payload=NULL WHERE actor=? AND payload IS NOT NULL")
        .run(actor);
      this.db.prepare("DELETE FROM questions WHERE actor=?").run(actor);
      this.db.prepare("DELETE FROM reply_cards WHERE actor=?").run(actor);
      this.db
        .prepare("UPDATE tasks SET state='rejected' WHERE actor=? AND taskId IS NULL")
        .run(actor);
      this.db
        .prepare("UPDATE tasks SET state='web_only' WHERE actor=? AND turnId IS NOT NULL")
        .run(actor);
    })();
  }

  pending(id: string) {
    return !!this.db.prepare("SELECT 1 FROM inbox WHERE id=? AND command IS NOT NULL").get(id);
  }

  get cursor() {
    return this.db.prepare("SELECT cursor FROM checkpoint").pluck().get() as number;
  }

  task(actor: string, number: number) {
    return this.db
      .prepare("SELECT * FROM tasks WHERE actor=? AND number=? AND state!='deleted'")
      .get(actor, number) as Task | undefined;
  }

  out(actor: string, key: string, text: string, number?: number, action?: Delivery["action"]) {
    this.enqueue(
      actor,
      key,
      splitText(text, this.channel.capabilities.maxTextBytes).map((text) => ({ text })),
      number,
      action,
    );
  }

  private enqueue(
    actor: string,
    key: string,
    parts: ReplyPart[],
    number?: number,
    action?: Delivery["action"],
    card?: ReplyCard,
  ) {
    const batch = parts.length > 1 ? digest(actor, key) : undefined;
    for (const [index, part] of parts.entries()) {
      const id = digest(actor, key, String(index));
      this.db
        .prepare("INSERT OR IGNORE INTO outbox(id,actor,number,payload,code) VALUES (?,?,?,?,?)")
        .run(
          id,
          actor,
          number ?? null,
          JSON.stringify({
            id,
            batch,
            ...part,
            card: index === 0 ? card : undefined,
            action: parts.length === 1 ? action : undefined,
          }),
          action?.code ?? null,
        );
    }
  }

  queue(id: string, number: number, command: IntegrationCommand, media?: Incoming["media"]) {
    this.db
      .prepare("UPDATE inbox SET number=?,command=?,media=? WHERE id=?")
      .run(number, JSON.stringify(command), media ? JSON.stringify(media) : null, id);
  }

  clear(id: string) {
    this.db.prepare("UPDATE inbox SET command=NULL,media=NULL WHERE id=?").run(id);
  }

  ready(now: number) {
    // Controls bypass pending prompts. Only the oldest prompt for each idle task can run.
    return this.db
      .prepare(`
        SELECT i.*, c.address FROM inbox i JOIN tasks t USING(number)
        JOIN contacts c ON c.actor = i.actor
        WHERE i.command IS NOT NULL AND i.nextTry <= ? AND contact_allowed(c.address) AND (
          json_extract(i.command, '$.kind') != 'submit' OR (
            t.turnId IS NULL AND NOT EXISTS (
              SELECT 1 FROM inbox prev WHERE prev.number = i.number AND prev.rowid < i.rowid
                AND prev.command IS NOT NULL AND json_extract(prev.command, '$.kind') = 'submit'
            )
          )
        )
        ORDER BY json_extract(i.command, '$.kind') = 'submit', i.rowid LIMIT 32
      `)
      .all(now) as Pending[];
  }

  // Let later messages through after eight failures so one invalid delivery
  // cannot indefinitely block decisions or the results of unrelated tasks.
  nextDelivery(now: number) {
    return this.db
      .prepare(`
      SELECT o.*, c.address FROM outbox o JOIN contacts c USING(actor)
      WHERE payload IS NOT NULL AND nextTry <= ? AND contact_allowed(c.address) AND NOT EXISTS (
        SELECT 1 FROM outbox old WHERE old.actor = o.actor AND old.rowid < o.rowid
          AND old.payload IS NOT NULL AND (old.attempts < 8 OR
            json_extract(old.payload,'$.batch') = json_extract(o.payload,'$.batch'))
      )
      ORDER BY o.rowid LIMIT 1
    `)
      .get(now) as Outgoing | undefined;
  }

  // Never send a suffix of a group reply after permanently abandoning its prefix.
  discardDelivery(id: string, batch?: string) {
    if (batch) {
      this.db
        .prepare(
          "UPDATE outbox SET payload=NULL WHERE payload IS NOT NULL AND json_extract(payload,'$.batch')=?",
        )
        .run(batch);
    } else this.db.prepare("UPDATE outbox SET payload=NULL WHERE id=?").run(id);
  }

  question(actor: string, code: string) {
    const data = this.db
      .prepare("SELECT details FROM questions WHERE actor=? AND code=?")
      .pluck()
      .get(actor, code);
    return typeof data === "string" ? (JSON.parse(data) as Question) : undefined;
  }

  removeQuestion(
    actor: string,
    kind: string,
    ref: string,
    result?: { expired?: boolean; optionId?: string },
  ) {
    const row = this.db
      .prepare(
        "DELETE FROM questions WHERE actor=? AND kind=? AND ref=? RETURNING number,code,details",
      )
      .get(actor, kind, ref) as { number: number; code: string; details: string } | undefined;
    if (!row || kind !== "decision") return false;
    const question = JSON.parse(row.details) as Question;
    if (!question.cardIssued) return false;
    const label = question.options.find((option) => option.id === result?.optionId)?.label;
    const text = result?.expired
      ? "This question is closed."
      : label
        ? `Selected “${label}”.`
        : "Answer recorded.";
    this.enqueue(actor, `close:${row.code}`, [{ text }], row.number, undefined, {
      text,
      trackId: `decision-${row.code}`,
      phase: result?.expired ? "cancelled" : "completed",
      decision: { closed: true },
    });
    return true;
  }

  private closeQuestions(task: Task, turnId: string) {
    for (const row of this.db
      .prepare(
        "SELECT ref,kind FROM questions WHERE number=? AND json_extract(details,'$.turnId')=?",
      )
      .all(task.number, turnId) as { kind: string; ref: string }[]) {
      this.removeQuestion(task.actor, row.kind, row.ref, { expired: true });
    }
  }

  // A restart after a lost POST acknowledgement must only update the reserved card.
  reserveCard(id: string, card: ReplyCard) {
    this.db.transaction(() => {
      this.db
        .prepare("UPDATE outbox SET payload=json_remove(payload,'$.card.create') WHERE id=?")
        .run(id);
      if (card.decision && !("closed" in card.decision)) {
        this.db
          .prepare(
            "UPDATE questions SET details=json_set(details,'$.cardIssued',json('true')) WHERE code=? AND kind='decision'",
          )
          .run(card.decision.code);
      }
    })();
  }

  rejectCard(id: string, card: ReplyCard) {
    this.db.transaction(() => {
      if (card.decision && "closed" in card.decision) {
        this.discardDelivery(id);
        return;
      }
      if (card.decision)
        this.db
          .prepare("UPDATE questions SET details=json_remove(details,'$.cardIssued') WHERE code=?")
          .run(card.decision.code);
      this.db
        .prepare(
          "UPDATE outbox SET payload=json_remove(payload,'$.card'),attempts=0,nextTry=0 WHERE id=?",
        )
        .run(id);
    })();
  }

  pendingQuestions(number: number) {
    const rows = this.db
      .prepare("SELECT code,details FROM questions WHERE number=?")
      .all(number) as { code: string; details: string }[];
    return rows.map(
      ({ code, details }) =>
        this.renderQuestion(number, code, JSON.parse(details) as Question).text,
    );
  }

  private ask(task: Task, q: Question) {
    if (task.state === "web_only") return;
    const perm = "permissionId" in q;
    const kind = perm ? "permission" : "decision";
    const ref = perm ? q.permissionId : q.decisionId;
    const code = randomBytes(8).toString("hex");
    const created = this.db
      .prepare("INSERT OR IGNORE INTO questions VALUES (?,?,?,?,?,?)")
      .run(code, q.actorId, task.number, kind, ref, JSON.stringify(q));
    if (!created.changes) return;
    const { title, labels, text } = this.renderQuestion(task.number, code, q);
    const parts = splitText(text, this.channel.capabilities.maxTextBytes).map((text) => ({ text }));
    const limits = presentation(this.channel, this.destination(q.actorId)).decisions;
    const rich =
      !perm &&
      limits !== undefined &&
      parts.length === 1 &&
      labels.length > 0 &&
      labels.length <= limits.maxChoices &&
      labels.every((label) => label.trim() && label.length <= limits.maxLabelLength) &&
      this.response?.()?.format !== "plain";
    const card: ReplyCard | undefined = rich
      ? {
          trackId: `decision-${code}`,
          create: true,
          phase: "waiting",
          text,
          decision: { code, title, labels, freeform: q.allowFreeform },
        }
      : undefined;
    this.enqueue(q.actorId, `question:${code}`, parts, task.number, { code, labels }, card);
  }

  private renderQuestion(number: number, code: string, q: Question) {
    const perm = "permissionId" in q;
    const labels = q.options.map((opt) => opt.label + ("kind" in opt ? ` (${opt.kind})` : ""));
    const title = this.withTopic(
      q.actorId,
      number,
      perm ? `Permission requested for ${q.toolTitle}` : q.title,
    );
    const lines = [title, ...labels.map((label, i) => `${i + 1}. ${label}`)];
    if (labels.length) lines.push(`/answer ${code} <number>`);
    if (!perm && q.allowFreeform) lines.push(`/reply ${code} <text>`);
    if (!labels.length && perm) lines.push("No one-time choice available. Use /stop to cancel.");
    return { title, labels, text: lines.join("\n") };
  }

  // Only a reply to a different topic needs context. Never strip or rewrite model output.
  private withTopic(actor: string, number: number, text: string) {
    const focus = this.db.prepare("SELECT focus FROM contacts WHERE actor=?").pluck().get(actor);
    if (focus === number) return text;
    const title = this.task(actor, number)?.title;
    if (!title) return text;
    const chars = Array.from(title);
    const subject = chars.length > 28 ? `${chars.slice(0, 28).join("")}…` : title;
    return `Earlier topic “${subject}”\n${text}`;
  }

  private resolve(q: { actorId: string; taskId: string }) {
    return this.db
      .prepare("SELECT * FROM tasks WHERE actor=? AND taskId=?")
      .get(q.actorId, q.taskId) as Task | undefined;
  }

  // A committed turn may first become visible in the event feed if the response
  // to submit was lost. Reconcile by request ID before checkpointing later events.
  admitted(actor: string, id: string, taskId: string, turnId: string) {
    const number = this.db
      .prepare(
        "SELECT number FROM inbox WHERE actor=? AND id=? AND json_extract(command,'$.kind')='submit'",
      )
      .pluck()
      .get(actor, id);
    if (typeof number !== "number") return;
    const task = this.task(actor, number);
    if (!task || (task.taskId !== null && task.taskId !== taskId))
      throw new Error("Unexpected turn binding.");
    this.db
      .prepare("UPDATE tasks SET taskId=?,turnId=?,state='running' WHERE number=?")
      .run(taskId, turnId, number);
    // Admission is durable and visible in /status. The first chat reply is the answer.
    this.clear(id);
  }

  private destination(actor: string) {
    const address = this.db
      .prepare("SELECT address FROM contacts WHERE actor=?")
      .pluck()
      .get(actor);
    if (typeof address !== "string") throw new Error("Missing contact");
    return JSON.parse(address) as Address;
  }

  private finish(
    task: Task,
    turnId: string,
    text: string,
    phase: "completed" | "failed" | "cancelled",
    activity?: IntegrationLive["activity"],
  ) {
    const { actor, number } = task;
    const row = this.db
      .prepare(
        "DELETE FROM reply_cards WHERE turnId=? AND actor=? RETURNING trackId,format,disabled",
      )
      .get(turnId, actor) as
      | { trackId: string; format: BotResponse["format"]; disabled: number }
      | undefined;
    const { parts, card } = presentFinal(this.channel, {
      to: this.destination(actor),
      actor,
      turnId,
      phase,
      activity,
      existing: row,
      text: this.withTopic(actor, number, text),
      settings: this.response?.(),
    });
    // Store the final update and a normal multipart fallback in one transaction.
    this.enqueue(actor, `final:${turnId}`, parts, number, undefined, card);
  }

  private event(event: IntegrationEvent) {
    if (event.kind === "turn.started") {
      this.admitted(event.actorId, event.requestId, event.taskId, event.turnId);
      return;
    }
    const task = this.resolve(event);
    if (!task) return;
    const actor = event.actorId;
    switch (event.kind) {
      case "decision.requested":
        if (task.turnId === event.turnId) this.ask(task, event);
        return;
      case "decision.answered":
        this.removeQuestion(actor, "decision", event.decisionId);
        return;
      default: {
        // An abandoned request can still be admitted by the Hub after removal.
        // Only the locally admitted, matching turn may produce an answer.
        if (task.turnId !== event.turnId) return;
        this.closeQuestions(task, event.turnId);
        const state = event.kind.slice(5);
        this.db
          .prepare("UPDATE tasks SET state=?,turnId=NULL WHERE number=? AND turnId=?")
          .run(state, task.number, event.turnId);
        if (task.state === "web_only") return;
        const answer =
          event.kind === "turn.failed"
            ? "The run failed. Open the task for details."
            : event.kind === "turn.cancelled"
              ? "Stopped."
              : event.text.trim()
                ? event.text
                : "Finished without a text reply.";
        this.finish(
          task,
          event.turnId,
          answer,
          event.kind === "turn.failed"
            ? "failed"
            : event.kind === "turn.cancelled"
              ? "cancelled"
              : "completed",
          event.activity,
        );
      }
    }
  }

  private retireTask(taskId: string) {
    const { db } = this;
    const task = db
      .prepare("SELECT * FROM tasks WHERE taskId=? AND state!='deleted'")
      .get(taskId) as Task | undefined;
    if (!task) return;
    const { actor, number, turnId } = task;
    // Reserve the number so a stale #N or quoted reply can never target another topic.
    db.prepare("UPDATE tasks SET title='',turnId=NULL,state='deleted' WHERE number=?").run(number);
    db.prepare("UPDATE contacts SET focus=NULL WHERE actor=? AND focus=?").run(actor, number);
    db.prepare(
      "UPDATE inbox SET command=NULL,media=NULL WHERE number=? AND command IS NOT NULL",
    ).run(number);
    db.prepare("UPDATE outbox SET payload=NULL,receipt=NULL WHERE number=?").run(number);
    if (turnId && task.state !== "web_only") this.closeQuestions(task, turnId);
    db.prepare("DELETE FROM questions WHERE number=?").run(number);
    // Settle an existing preview without announcing historical deletions in chat.
    if (!turnId || task.state === "web_only") return;
    db.prepare("DELETE FROM reply_cards WHERE turnId=? AND disabled=1").run(turnId);
    if (db.prepare("SELECT 1 FROM reply_cards WHERE turnId=?").get(turnId))
      this.finish(task, turnId, "Task deleted.", "cancelled");
  }

  apply(page: IntegrationEventPage) {
    this.db.transaction(() => {
      const after = this.cursor;
      if (page.cursor < after) throw new Error("Integration cursor moved backwards.");
      for (const event of page.events) {
        if (event.seq > after) this.event(event);
      }
      for (const taskId of page.deletedTaskIds ?? []) this.retireTask(taskId);
      // Permission requests are live state. A reconnect can invalidate an old button.
      const keys = new Set(page.permissions.map((p) => digest(p.actorId, p.permissionId, p.runId)));
      for (const row of this.db
        .prepare("SELECT code,details FROM questions WHERE kind='permission'")
        .all() as { code: string; details: string }[]) {
        const p = JSON.parse(row.details) as IntegrationPermission;
        if (!keys.has(digest(p.actorId, p.permissionId, p.runId)))
          this.db.prepare("DELETE FROM questions WHERE code=?").run(row.code);
      }
      for (const p of page.permissions) {
        const task = this.resolve(p);
        if (task?.turnId === p.turnId) this.ask(task, p);
      }
      this.db
        .prepare(
          "UPDATE outbox SET payload=NULL WHERE payload IS NOT NULL AND code IS NOT NULL AND code NOT IN (SELECT code FROM questions)",
        )
        .run();
      this.db.prepare("UPDATE checkpoint SET cursor=?").run(page.cursor);
    })();
  }

  contact(actor: string, address: Address) {
    this.db
      .prepare("INSERT OR IGNORE INTO contacts(actor,address) VALUES (?,?)")
      .run(actor, JSON.stringify(address));
  }
}
