import type { BotConnection, BotResponse, IntegrationLive } from "@vael/shared";
import { type Address, CardRejected, type Channel, digest, type ReplyCard } from "./channel.js";
import { parseReply } from "./content.js";
import type { GroupHealth } from "./group-health.js";
import { presentation, replyId } from "./presentation.js";
import type { Store } from "./store.js";

type Status = NonNullable<BotConnection["cardStatus"]>;
type Target = {
  address: string;
  trackId: string | null;
  format: BotResponse["format"] | null;
  revision: number | null;
  signature: string | null;
  nextTry: number | null;
};

const progress = {
  working: "Working…",
  tools: "Using tools…",
  writing: "Writing…",
  waiting: "Waiting for your response…",
};

function statusText(snapshot: IntegrationLive) {
  if (snapshot.state === "tools") {
    const running = snapshot.activity?.findLast((tool) => tool.status === "running");
    if (running)
      return {
        read: "Reading…",
        edit: "Editing…",
        search: "Searching…",
        execute: "Running a command…",
        fetch: "Fetching data…",
        tool: progress.tools,
      }[running.kind];
  }
  return progress[snapshot.state];
}

// Snapshots are replaceable. Keep only a fence and a digest on disk, never a
// transcript of partial replies. Terminal updates go through the durable outbox.
export class LiveReplies {
  private status?: Status;
  private retryAfter = 0;

  constructor(
    private readonly store: Store,
    private readonly channel: Channel,
    private readonly groups: GroupHealth,
    private readonly report?: (status: Status) => void,
  ) {}

  get enabled() {
    return (
      !!this.channel.renderCard &&
      this.channel.capabilities.editable !== false &&
      this.store.response?.()?.streaming !== "off" &&
      this.available
    );
  }

  get available() {
    return Date.now() >= this.retryAfter;
  }

  confirmed() {
    this.retryAfter = 0;
    this.setStatus("available");
  }

  private setStatus(status: Status) {
    if (this.status === status) return;
    this.status = status;
    this.report?.(status);
  }

  rejected(error: CardRejected) {
    if (error.reason === "missing") return;
    this.retryAfter = Date.now() + (error.reason === "permission" ? 15 * 60_000 : 60_000);
    this.setStatus(error.reason);
  }

  async update(snapshots: IntegrationLive[]) {
    // A deferred frame needs a fresh snapshot at the deadline even if the Hub stays quiet.
    let due = Infinity;
    for (const snapshot of snapshots) {
      if (!this.enabled) break;
      const { actorId, taskId, turnId, startedAt, state } = snapshot;
      const now = Date.now();
      if (now - startedAt < 1000) {
        due = Math.min(due, startedAt + 1000);
        continue;
      }
      const settings = this.store.response?.();
      const answer = state === "writing" && snapshot.text?.trim() ? snapshot.text : undefined;
      const clear = !answer && settings?.progress === false;
      const { db } = this.store;
      const target = db
        .prepare(`SELECT c.address,r.trackId,r.format,r.revision,r.signature,r.nextTry
        FROM tasks t JOIN contacts c USING(actor)
        LEFT JOIN reply_cards r ON r.turnId=t.turnId AND r.actor=t.actor
        WHERE t.actor=? AND t.taskId=? AND t.turnId=? AND t.state='running'
          AND contact_allowed(c.address) AND (r.turnId IS NULL OR r.disabled=0)`)
        .get(actorId, taskId, turnId) as Target | undefined;
      // A reset may clear an existing draft. It must never create an empty card.
      if (!target || (clear && !target.trackId)) continue;
      // The question is already a visible prompt. Don't bury it under a new status card.
      if (
        !target.trackId &&
        state === "waiting" &&
        db
          .prepare("SELECT 1 FROM questions WHERE actor=? AND json_extract(details,'$.turnId')=?")
          .get(actorId, turnId)
      )
        continue;
      const address = JSON.parse(target.address) as Address;
      const caps = presentation(this.channel, address);
      if (!caps.editable) continue;
      if (target.nextTry && target.nextTry > now) {
        due = Math.min(due, target.nextTry);
        continue;
      }
      const format = target.format ?? settings?.format ?? "auto";
      const part = clear
        ? { text: "" }
        : this.channel.renderCard?.(parseReply(answer ?? statusText(snapshot)), format);
      if (!part) continue;
      const showProgress = settings?.progress !== false;
      const activity =
        showProgress && format !== "plain" && caps.details ? snapshot.activity : undefined;
      const signature = digest(state, part.text, JSON.stringify([showProgress, activity]));
      if (target.signature === signature) continue;
      const trackId = target.trackId ?? replyId(this.channel, actorId, turnId);
      const revision = (target.revision ?? 0) + 1;
      const id = digest(trackId, String(revision), signature);
      const card: ReplyCard = {
        ...part,
        trackId,
        phase: state,
        create: !target.trackId,
        progress: showProgress,
        ...(activity && { activity }),
      };
      // Commit before POST. If the process dies after sending, only PUT is
      // allowed on recovery, even if no creation acknowledgement was received.
      // Advance the revision only after acknowledgement. A repeated snapshot
      // then retries the same update ID, including after a worker restart.
      db.prepare(`INSERT INTO reply_cards(turnId,actor,trackId,format,nextTry) VALUES (?,?,?,?,?)
        ON CONFLICT(turnId) DO UPDATE SET signature=NULL,nextTry=excluded.nextTry`).run(
        turnId,
        actorId,
        trackId,
        format,
        now + 5000,
      );
      try {
        await this.groups.send(address, {
          id,
          text: part.text,
          card,
        });
        db.prepare("UPDATE reply_cards SET revision=?,signature=?,nextTry=? WHERE turnId=?").run(
          revision,
          signature,
          now + 900,
          turnId,
        );
        this.confirmed();
      } catch (error) {
        if (error instanceof CardRejected) {
          db.prepare("UPDATE reply_cards SET disabled=1 WHERE turnId=?").run(turnId);
          this.rejected(error);
        }
        // A network failure is ambiguous. Leave the reservation in place.
      }
    }
    return due;
  }
}
