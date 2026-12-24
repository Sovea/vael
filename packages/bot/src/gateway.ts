import { setTimeout as sleep } from "node:timers/promises";
import {
  BOT_LEAD_SETUP,
  type BotChatHealth,
  type BotConnection,
  type BotResponse,
  type IntegrationCommand,
  type IntegrationLive,
} from "@vael/shared";
import {
  type Address,
  CardRejected,
  type Channel,
  type Delivery,
  digest,
  GroupDeliveryError,
  HubError,
  type Incoming,
  type Integration,
  MediaUnavailable,
} from "./channel.js";
import { GroupHealth } from "./group-health.js";
import { LiveReplies } from "./live-replies.js";
import { accept } from "./router.js";
import { type Pending, Store } from "./store.js";

export interface GatewayOptions {
  database: string;
  channel: Channel;
  hub: Integration;
  warn?: (message: string) => void;
  response?: () => BotResponse | undefined;
  onCardStatus?: (status: NonNullable<BotConnection["cardStatus"]>) => void;
  onChatHealth?: (chatId: string, health: BotChatHealth) => void;
}

// Replies may be visible to an entire group. Never relay a raw Hub error or reason.
function startFailure(error: unknown) {
  if (error instanceof MediaUnavailable)
    return "Could not download the attachment. Please send it again.";
  if (error instanceof HubError) {
    if (error.reason === "lead_unconfigured")
      return `No lead provider configured. ${BOT_LEAD_SETUP} Then send your message again.`;
    if (error.reason === "lead_unavailable")
      return "The default provider is unavailable. Check the machine and sign-in under Settings → Providers, then send your message again.";
    if (error.status === 413 || error.status === 415)
      return "Attachment rejected. Check its size and type, then send it again.";
    return `Could not start (HTTP ${error.status}). Check the bot's execution access and send your message again.`;
  }
  return "Could not start. Please send your message again.";
}

export class Gateway {
  private readonly store: Store;
  private ticking = false;
  private readonly live: LiveReplies;
  readonly groups: GroupHealth;
  constructor(private readonly options: GatewayOptions) {
    this.store = new Store(
      options.database,
      digest(options.hub.identity, options.channel.installation),
      options.channel,
      options.response,
    );
    this.groups = new GroupHealth(options.channel, this.store, options.onChatHealth);
    this.live = new LiveReplies(this.store, options.channel, this.groups, options.onCardStatus);
  }

  // This synchronous commit is the channel's ACK boundary.
  accept(message: Incoming) {
    const { channel } = this.options;
    if (channel.allows && !channel.allows(message.address)) return false;
    return this.groups.receive(message, (fresh) =>
      accept(this.store, channel.installation, message, fresh),
    );
  }

  private async dispatch(item: Pending) {
    const { hub, channel } = this.options;
    // Access may have changed while awaiting an earlier command in this batch.
    const address = JSON.parse(item.address) as Address;
    const allowed = () => !channel.allows || channel.allows(address);
    if (!allowed()) return;
    const store = this.store;
    const { db } = store;
    const task = store.task(item.actor, item.number);
    if (!task) throw new Error("Unknown task binding.");
    const command = JSON.parse(item.command) as IntegrationCommand;
    // A media transfer may yield to a management update. The Hub has not
    // received the command yet, so an owner can still withdraw it on resume.
    const paused = () => {
      if (!store.pending(item.id)) return true;
      if (allowed()) return false;
      db.prepare("UPDATE inbox SET attempted=0 WHERE id=?").run(item.id);
      return true;
    };
    const announce = (text: string) =>
      store.out(item.actor, `receipt:${item.id}`, text, item.number);
    // A withdrawal can arrive while another task in the ready batch is in flight.
    if (
      !db.prepare("UPDATE inbox SET attempted=1 WHERE id=? AND command IS NOT NULL").run(item.id)
        .changes
    )
      return;
    try {
      if (command.kind === "submit") {
        if (task.taskId) command.taskId = task.taskId;
        if (item.media) {
          if (!channel.download) throw new HubError(415);
          const media = JSON.parse(item.media) as NonNullable<Incoming["media"]>;
          const file = await channel.download(media.reference);
          if (paused()) return;
          command.attachmentIds = [await hub.upload(item.actor, file, media.name)];
          db.prepare(
            "UPDATE inbox SET command=?,media=NULL WHERE id=? AND command IS NOT NULL",
          ).run(JSON.stringify(command), item.id);
          if (paused()) return;
        }
      }
      const receipt = await hub.execute(command);
      if (!store.pending(item.id)) return;
      db.transaction(() => {
        if (command.kind === "submit") {
          store.admitted(item.actor, item.id, receipt.taskId, receipt.turnId);
          return;
        }
        const closed =
          command.kind === "decide" &&
          store.removeQuestion(item.actor, "decision", command.decisionId, {
            optionId: command.optionId,
          });
        if (command.kind === "permission")
          store.removeQuestion(item.actor, "permission", command.permissionId);
        if (!closed)
          announce(command.kind === "cancel" ? "Cancellation requested." : "Answer recorded.");
        store.clear(item.id);
      })();
    } catch (error) {
      if (error instanceof HubError && error.status === 401) throw error;
      if (!store.pending(item.id)) return;
      // A Hub-side pause can win the race with the local access update. Keep
      // the original request ID and any earlier uncertain attempt intact.
      if (
        error instanceof HubError &&
        error.status === 403 &&
        (error.reason === "chat_inactive" || !allowed())
      ) {
        db.prepare("UPDATE inbox SET attempted=?,nextTry=? WHERE id=?").run(
          item.attempted,
          Date.now() + 2000,
          item.id,
        );
        return;
      }
      // Retry the same request. A turn.started event can settle a lost response.
      if (
        !(error instanceof MediaUnavailable) &&
        (!(error instanceof HubError) ||
          error.status === 429 ||
          error.status >= 500 ||
          error.status === 408)
      ) {
        db.prepare("UPDATE inbox SET attempts=attempts+1,nextTry=? WHERE id=?").run(
          Date.now() + 1000 * 2 ** Math.min(6, item.attempts),
          item.id,
        );
        if (item.attempts === 0)
          store.out(
            item.actor,
            `retry:${item.id}`,
            "Waiting for confirmation. Retrying automatically.",
            item.number,
          );
        this.options.warn?.("Command delivery failed. Retrying the same request.");
        return;
      }
      db.transaction(() => {
        if (
          error instanceof HubError &&
          error.status === 409 &&
          command.kind === "submit" &&
          task.taskId &&
          error.reason === "task_busy"
        ) {
          db.prepare("UPDATE inbox SET busy=1,attempted=0,nextTry=? WHERE id=?").run(
            Date.now() + 3000,
            item.id,
          );
          if (!item.busy)
            store.out(item.actor, item.id, "Queued until the task is idle.", item.number);
          return;
        }
        if (!task.taskId) {
          db.prepare("UPDATE tasks SET state='rejected' WHERE number=?").run(item.number);
          db.prepare("UPDATE contacts SET focus=NULL WHERE actor=? AND focus=?").run(
            item.actor,
            item.number,
          );
          const cleared = db
            .prepare(
              "UPDATE inbox SET command=NULL,media=NULL WHERE number=? AND command IS NOT NULL",
            )
            .run(item.number);
          const note = cleared.changes > 1 ? " Queued follow-ups were not sent." : "";
          announce(startFailure(error) + note);
        } else {
          announce(
            command.kind === "submit"
              ? "Could not submit this message. Check the task and attachments."
              : "This action is no longer available.",
          );
        }
        store.clear(item.id);
      })();
    }
  }

  private async deliver() {
    const { channel, warn } = this.options;
    const { db } = this.store;
    for (let i = 0; i < 16; i++) {
      const delivery = this.store.nextDelivery(Date.now());
      if (!delivery) break;
      const { batch, ...message } = JSON.parse(delivery.payload) as Delivery & { batch?: string };
      if (!channel.capabilities.buttons) delete message.action;
      const address = JSON.parse(delivery.address) as Address;
      if (message.card?.create) {
        if (!this.live.available) {
          this.store.rejectCard(delivery.id, message.card);
          continue;
        }
        this.store.reserveCard(delivery.id, message.card);
      }
      try {
        const receipt = await this.groups.send(address, message);
        if (message.card) this.live.confirmed();
        if (message.card && !message.card.multipart) {
          this.store.discardDelivery(delivery.id, batch);
          continue;
        }
        db.prepare("UPDATE outbox SET payload=NULL,receipt=? WHERE id=?").run(
          channel.capabilities.replies ? (receipt.messageId ?? null) : null,
          delivery.id,
        );
      } catch (error) {
        if (message.card && error instanceof CardRejected) {
          this.live.rejected(error);
          this.store.rejectCard(delivery.id, message.card);
          continue;
        }
        if (
          error instanceof GroupDeliveryError &&
          (error.issue !== "transient" || delivery.attempts >= 7)
        ) {
          this.store.discardDelivery(delivery.id, batch);
          warn?.("Group delivery stopped. Check group access and review the task in the Hub.");
          continue;
        }
        const retryIn = 1000 * 2 ** Math.min(8, delivery.attempts);
        db.prepare("UPDATE outbox SET attempts=attempts+1,nextTry=? WHERE id=?").run(
          Date.now() + retryIn,
          delivery.id,
        );
        warn?.("Channel delivery failed. Retrying from the durable outbox.");
      }
    }
  }

  async tick(watch?: string) {
    if (this.ticking) throw new Error("A gateway cycle is already running.");
    this.ticking = true;
    try {
      for (const item of this.store.ready(Date.now())) await this.dispatch(item);
      // Poll also validates revocation before releasing any stored replies.
      let live: IntegrationLive[] | undefined;
      let revision: string | undefined;
      for (let n = 0; n < 8; n++) {
        const page =
          n === 0 && watch !== undefined && this.live.enabled
            ? await this.options.hub.poll(this.store.cursor, true, watch)
            : await this.options.hub.poll(this.store.cursor, this.live.enabled);
        this.store.apply(page);
        if (!page.hasMore) {
          live = page.live;
          revision = page.liveRevision;
          break;
        }
      }
      await this.deliver();
      if (live?.length) {
        const due = await this.live.update(live);
        if (revision) return { revision, due };
      }
    } finally {
      this.ticking = false;
    }
  }

  async run(signal: AbortSignal) {
    const { channel, warn } = this.options;
    try {
      await channel.start((message) => this.accept(message));
      let failures = 0;
      let watch = "";
      while (!signal.aborted) {
        let delay = 1000;
        try {
          const active = await this.tick(watch);
          // Long-poll only while an editable reply is active. A deferred frame
          // and an older Hub both need a regular nonblocking read on the next cycle.
          watch = active && !Number.isFinite(active.due) ? active.revision : "";
          if (active) delay = watch ? 25 : Math.max(25, Math.min(1000, active.due - Date.now()));
          void this.groups.probe().catch(() => warn?.("Group membership could not be recorded."));
          failures = 0;
        } catch (error) {
          if (error instanceof HubError && (error.status === 401 || error.status === 403))
            throw error;
          failures++;
          watch = "";
          delay = Math.min(30000, 1000 * 2 ** failures);
          warn?.("Gateway cycle failed. Retrying without discarding pending messages.");
        }
        await sleep(delay, undefined, { signal }).catch(() => {});
      }
    } finally {
      channel.stop();
      this.close();
    }
  }

  close() {
    this.groups.close();
    this.store.db.close();
  }
}
