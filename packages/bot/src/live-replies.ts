import type { BotConnection, BotResponse, IntegrationLive } from "@vael/shared";
import { type Address, CardRejected, type Channel, digest, type ReplyCard } from "./channel.js";
import type { GroupHealth } from "./group-health.js";
import type { Store } from "./store.js";

type Status = NonNullable<BotConnection["cardStatus"]>;
type Target = {
  address: string;
  trackId: string | null;
  format: BotResponse["format"] | null;
  revision: number | null;
  signature: string | null;
};

const progress = {
  working: "Working…",
  tools: "Using tools…",
  writing: "Writing…",
  waiting: "Waiting for your response…",
};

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
      this.store.response?.()?.streaming !== "off" &&
      Date.now() >= this.retryAfter
    );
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
    for (const snapshot of snapshots) {
      if (!this.enabled) break;
      const { actorId, taskId, turnId, startedAt, state } = snapshot;
      const now = Date.now();
      if (now - startedAt < 1000) continue;
      const settings = this.store.response?.();
      const answer = state === "writing" && snapshot.text?.trim() ? snapshot.text : undefined;
      if (!answer && settings?.progress === false) continue;
      const { db } = this.store;
      const target = db
        .prepare(`SELECT c.address,r.trackId,r.format,r.revision,r.signature
        FROM tasks t JOIN contacts c USING(actor)
        LEFT JOIN reply_cards r ON r.turnId=t.turnId AND r.actor=t.actor
        WHERE t.actor=? AND t.taskId=? AND t.turnId=? AND t.state='running'
          AND contact_allowed(c.address) AND (r.turnId IS NULL OR (r.disabled=0 AND r.nextTry<=?))`)
        .get(actorId, taskId, turnId, now) as Target | undefined;
      if (!target) continue;
      const format = target.format ?? settings?.format ?? "auto";
      const part = this.channel.renderCard?.(answer ?? progress[state], format);
      if (!part) continue;
      const signature = digest(state, part.text);
      if (target.signature === signature) continue;
      const trackId = target.trackId ?? digest(this.channel.installation, actorId, turnId);
      const revision = (target.revision ?? 0) + 1;
      const id = digest(trackId, String(revision), signature);
      const card: ReplyCard = { ...part, trackId, phase: state, create: !target.trackId };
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
        await this.groups.send(JSON.parse(target.address) as Address, {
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
        this.setStatus("available");
      } catch (error) {
        if (error instanceof CardRejected) {
          db.prepare("UPDATE reply_cards SET disabled=1 WHERE turnId=?").run(turnId);
          this.rejected(error);
        }
        // A network failure is ambiguous. Leave the reservation in place.
      }
    }
  }
}
