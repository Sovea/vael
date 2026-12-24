import type { IntegrationCommand } from "@vael/shared";
import { botActor } from "@vael/shared/bot-identity";
import { digest, type Incoming } from "./channel.js";
import type { Store, Task } from "./store.js";

const usage = "Send a prompt or /new <prompt>. Use /tasks, /use #N, /status, /withdraw or /stop.";
const unknown = "Select an available task with /use #N. See /tasks.";
const stateLabel = (task: Task) => (task.state === "web_only" ? "running in the Hub" : task.state);
const expired = "That action is invalid or has expired. Use /status for current choices.";

/** Resolve the recipient, target and action in the same transaction as deduplication.
 * A later focus change cannot redirect an admitted message. */
export function accept(
  store: Store,
  installation: string,
  message: Incoming,
  onFresh?: () => void,
) {
  const { db } = store;
  const { tenant, sender, conversation } = message.address;
  const actor = botActor(installation, tenant, sender, conversation);
  const id = digest(actor, message.messageId);
  db.transaction(() => {
    if (!db.prepare("INSERT OR IGNORE INTO inbox(id,actor) VALUES (?,?)").run(id, actor).changes)
      return;
    store.contact(actor, message.address);
    onFresh?.();
    const reply = (text: string, number?: number) => store.out(actor, id, text, number);
    const base = { actorId: actor, requestId: id };
    const body = message.text.trim();
    if (body.length > 64000) return reply("Please shorten the message to 64,000 characters.");
    const action = message.action;
    const answer = /^\/(answer|reply)\s+([a-f0-9]{16})\s+([\s\S]+)$/.exec(body);
    if (action || answer) {
      const code = action?.code ?? answer?.[2] ?? "";
      const q = store.question(actor, code);
      if (!q || message.media || message.replyTo !== undefined) return reply(expired);
      if (action?.decisionOnly && (!q.cardIssued || !("decisionId" in q))) return reply(expired);
      const number = db
        .prepare("SELECT number FROM tasks WHERE actor=? AND taskId=?")
        .pluck()
        .get(actor, q.taskId) as number | undefined;
      if (!number || store.task(actor, number)?.turnId !== q.turnId) return reply(expired);
      const value = answer?.[3]?.trim() ?? "";
      const choice = action?.choice ?? (/^[1-9]\d*$/.test(value) ? Number(value) : 0);
      const option = q.options[choice - 1];
      const target = { ...base, taskId: q.taskId };
      if (answer?.[1] === "reply") {
        if (!("decisionId" in q) || !q.allowFreeform || !value) return reply(expired);
        store.queue(id, number, {
          ...target,
          kind: "decide",
          decisionId: q.decisionId,
          answerText: value,
        });
      } else {
        if (!option) return reply(expired);
        const command: IntegrationCommand =
          "permissionId" in q
            ? {
                ...target,
                kind: "permission",
                runId: q.runId,
                permissionId: q.permissionId,
                optionId: option.id,
              }
            : { ...target, kind: "decide", decisionId: q.decisionId, optionId: option.id };
        store.queue(id, number, command);
      }
      return;
    }
    if (/^\/(?:answer|reply)\b/.test(body)) return reply(expired);
    // Recognize only an explicit topic reset, never infer one from a change of subject.
    const reset = /^(?:\/new(?=\s|$)|\u6362\u4e2a\u8bdd\u9898(?=[,\uff0c\s]|$)[,\uff0c]?)/u.exec(
      body,
    );
    const isNew = !!reset;
    const explicit = /^#(\d+)\s+([\s\S]+)/.exec(body);
    let selected = db.prepare("SELECT focus FROM contacts WHERE actor=?").pluck().get(actor) as
      | number
      | null;
    if (message.replyTo !== undefined) {
      const target = db
        .prepare("SELECT number FROM outbox WHERE actor=? AND receipt=?")
        .pluck()
        .get(actor, message.replyTo);
      if (
        typeof target !== "number" ||
        isNew ||
        body.startsWith("/") ||
        (explicit && Number(explicit[1]) !== target)
      )
        return reply(unknown);
      selected = target;
    }
    if (explicit) selected = Number(explicit[1]);
    const focus = (number: number | null) =>
      db.prepare("UPDATE contacts SET focus=? WHERE actor=?").run(number, actor);
    let task = selected ? store.task(actor, selected) : undefined;
    if (message.replyTo !== undefined && !task) return reply(unknown);
    if (body === "/tasks") {
      const tasks = db
        .prepare(
          "SELECT * FROM tasks WHERE actor=? AND state!='deleted' ORDER BY number DESC LIMIT 30",
        )
        .all(actor) as Task[];
      return reply(
        tasks
          .map(
            (t) => `${selected === t.number ? "* " : ""}#${t.number} ${t.title} · ${stateLabel(t)}`,
          )
          .join("\n") || usage,
      );
    }
    const use = /^\/use #?(\d+)$/.exec(body);
    if (use) {
      const target = store.task(actor, Number(use[1]));
      if (!target || target.state === "rejected") return reply(unknown);
      focus(target.number);
      return reply(`Selected #${target.number} ${target.title}`, target.number);
    }
    if (body === "/status" || body === "/withdraw" || body === "/stop") {
      if (!task) return reply(unknown);
      const number = task.number;
      const prefix = `#${number} `;
      if (body === "/stop") {
        if (!task.taskId || !task.turnId) return reply(`${prefix}No active turn.`, number);
        store.queue(id, number, {
          ...base,
          kind: "cancel",
          taskId: task.taskId,
          turnId: task.turnId,
        });
        return;
      }
      const queued = db
        .prepare(
          "SELECT id FROM inbox WHERE number=? AND attempted=0 AND json_extract(command,'$.kind')='submit' ORDER BY rowid DESC",
        )
        .all(number) as { id: string }[];
      if (body === "/withdraw") {
        const last = queued[0];
        if (!last || (!task.taskId && queued.length === 1))
          return reply(`${prefix}No waiting follow-up.`, number);
        store.clear(last.id);
        return reply(`${prefix}Last waiting follow-up withdrawn.`, number);
      }
      const lines = store.pendingQuestions(number);
      return reply(
        [`${prefix}${task.title} · ${stateLabel(task)} · ${queued.length} waiting`, ...lines].join(
          "\n",
        ),
        number,
      );
    }
    if (body.startsWith("/") && !isNew) return reply(usage);
    if ((body.startsWith("#") && /^#\d/.test(body) && !explicit) || (explicit && !task))
      return reply(unknown);
    const prompt = reset ? body.slice(reset[0].length).trim() : (explicit?.[2]?.trim() ?? body);
    if (!prompt && !message.media) {
      if (!isNew) return reply(usage);
      focus(null);
      return reply("Your next message will start a new topic.");
    }
    // Older gateways could leave a rejected first turn selected across restarts.
    // A quote or explicit task reference must never be silently redirected.
    if (task?.state === "rejected") {
      if (explicit || message.replyTo !== undefined) return reply(unknown);
      task = undefined;
    }
    const text = prompt || "Inspect the attached file.";
    if (!task || isNew) {
      const title = text.replace(/\s+/g, " ").slice(0, 64);
      const result = db
        .prepare("INSERT INTO tasks(actor,title,state) VALUES (?,?,'starting')")
        .run(actor, title);
      selected = Number(result.lastInsertRowid);
      focus(selected);
      task = store.task(actor, selected);
    }
    if (!task) throw new Error("Missing task binding.");
    const busy =
      task.turnId ||
      db.prepare("SELECT 1 FROM inbox WHERE number=? AND command IS NOT NULL").get(task.number);
    store.queue(id, task.number, { ...base, kind: "submit", prompt: text }, message.media);
    if (busy) {
      db.prepare("UPDATE inbox SET busy=1 WHERE id=?").run(id);
      reply("Queued for the next turn. Use /withdraw to remove the last follow-up.", task.number);
    }
  })();
}
