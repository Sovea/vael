import type { BotChatHealth } from "@vael/shared";
import { botActor } from "@vael/shared/bot-identity";
import {
  type Address,
  type Channel,
  type Delivery,
  GroupDeliveryError,
  type Incoming,
} from "./channel.js";
import type { Store } from "./store.js";

type Group = {
  actor: string;
  address: Address;
  health: BotChatHealth;
  removedAt: number | null;
  epoch: number;
  deniedUntil: number;
};

const checkInterval = 30 * 60_000;
const permissionBackoff = 12 * 60 * 60_000;
const needsMention = (health: BotChatHealth) =>
  health.state === "absent" || health.state === "awaiting_mention";

/** An active group is scoped to the same installation and actor as its inbox.
 * Authorization is owned by the channel, never inferred from membership. */
export class GroupHealth {
  private readonly active = new Map<string, Group>();
  private nextProbe = Date.now() + 30_000;
  private probing = false;

  constructor(
    private readonly channel: Channel,
    private readonly store: Store,
    private readonly report?: (id: string, health: BotChatHealth) => void,
  ) {
    this.sync();
  }

  private actor({ tenant, sender, conversation }: Address) {
    return botActor(this.channel.installation, tenant, sender, conversation);
  }

  sync() {
    const addresses = this.channel.groups?.() ?? [];
    const authorized = new Set(addresses.map((address) => this.actor(address)));
    for (const actor of this.active.keys()) {
      if (!authorized.has(actor)) this.active.delete(actor);
    }
    for (const address of addresses) {
      const actor = this.actor(address);
      if (this.active.has(actor)) continue;
      const saved = this.store.group(actor);
      this.active.set(actor, {
        actor,
        address,
        health: saved?.health ?? { state: "unverified" },
        removedAt: saved?.removedAt ?? null,
        epoch: 0,
        deniedUntil:
          saved?.health.checkIssue === "permission"
            ? (saved.health.checkedAt ?? 0) + permissionBackoff
            : 0,
      });
      if (saved) {
        if (needsMention(saved.health)) this.channel.forgetGroup?.(address);
        this.report?.(address.conversation, saved.health);
      }
    }
  }

  close() {
    this.active.clear();
  }

  private current(group: Group) {
    return this.active.get(group.actor) === group && this.channel.allows?.(group.address) !== false;
  }

  private update(group: Group, health: BotChatHealth) {
    const retire = health.state === "absent" && group.health.state !== "absent";
    const removedAt = retire ? Date.now() : group.removedAt;
    this.store.saveGroup(group.actor, health, removedAt, retire);
    if (retire) {
      group.epoch++;
      group.removedAt = removedAt;
      this.channel.forgetGroup?.(group.address);
    }
    group.health = health;
    this.report?.(group.address.conversation, health);
  }

  /** Persist proof of a fresh mention inside the inbox transaction. Publish only after commit. */
  receive(message: Incoming, route: (fresh?: () => void) => void) {
    const group = this.active.get(this.actor(message.address));
    if (!group) {
      route();
      return true;
    }
    if (
      group.removedAt !== null &&
      message.sentAt !== undefined &&
      message.sentAt <= group.removedAt
    )
      return false;
    let confirmed: BotChatHealth | undefined;
    route(() => {
      confirmed = {
        state: "available",
        lastConfirmedAt: Date.now(),
        checkedAt: group.health.checkedAt,
      };
      this.store.saveGroup(group.actor, confirmed, group.removedAt);
    });
    if (!confirmed) return false;
    group.health = confirmed;
    this.report?.(group.address.conversation, confirmed);
    return true;
  }

  /** Manual checks bypass background backoff. Newer evidence always wins. */
  async check(address: Address) {
    const group = this.active.get(this.actor(address));
    if (!group || !this.current(group) || !this.channel.checkMembership) return false;
    const previous = group.health;
    const result = await this.channel.checkMembership(address).catch(() => "unavailable" as const);
    if (!this.current(group) || group.health !== previous) return false;
    const checkedAt = Date.now();
    if (result === "absent") {
      group.deniedUntil = 0;
      this.update(group, { state: "absent", checkedAt, lastConfirmedAt: previous.lastConfirmedAt });
    } else if (result === "present") {
      group.deniedUntil = 0;
      // Being listed does not fix a send restriction or authorize proactive sends after removal.
      this.update(group, {
        state: needsMention(previous)
          ? "awaiting_mention"
          : previous.state === "delivery_issue"
            ? "delivery_issue"
            : "available",
        issue: previous.state === "delivery_issue" ? previous.issue : undefined,
        checkedAt,
        lastConfirmedAt: checkedAt,
      });
    } else {
      if (result === "permission") group.deniedUntil = checkedAt + permissionBackoff;
      this.update(group, {
        ...previous,
        state: previous.state === "available" ? "unverified" : previous.state,
        checkedAt,
        checkIssue: result,
      });
    }
    return true;
  }

  // Spread requests across groups. A denial can be specific to one conversation.
  async probe() {
    const now = Date.now();
    if (!this.channel.checkMembership || this.probing || now < this.nextProbe) return;
    this.nextProbe = now + 30_000;
    for (const { address, health, deniedUntil } of this.active.values()) {
      if (now < deniedUntil) continue;
      const last = Math.max(health.lastConfirmedAt ?? 0, health.checkedAt ?? 0);
      if (last > now - checkInterval) continue;
      this.probing = true;
      try {
        await this.check(address);
      } finally {
        this.probing = false;
      }
      return;
    }
  }

  async send(address: Address, message: Delivery) {
    const group = this.active.get(this.actor(address));
    if (!group) return this.channel.send(address, message);
    const { epoch, health } = group;
    const current = () =>
      this.current(group) && epoch === group.epoch && !needsMention(group.health);
    if (!current()) throw new GroupDeliveryError("unreachable");
    // Card updates can succeed after removal, and a missing card scope says nothing
    // about membership. Keep the same epoch fence without changing group health.
    if (message.card) return this.channel.send(address, message, current);
    let receipt: { messageId?: string };
    try {
      receipt = await this.channel.send(address, message, current);
    } catch (error) {
      const failure =
        error instanceof GroupDeliveryError ? error : new GroupDeliveryError("transient");
      if (current() && group.health === health) {
        const { issue } = failure;
        this.update(group, {
          ...health,
          state: issue === "disbanded" ? "absent" : "delivery_issue",
          issue,
        });
        if (
          issue !== "transient" &&
          issue !== "disbanded" &&
          Date.now() >= group.deniedUntil &&
          Date.now() - (health.checkedAt ?? 0) > 60_000
        ) {
          await this.check(address);
        }
      }
      throw failure;
    }
    if (current())
      this.update(group, {
        state: "available",
        lastConfirmedAt: Date.now(),
        checkedAt: group.health.checkedAt,
      });
    return receipt;
  }
}
