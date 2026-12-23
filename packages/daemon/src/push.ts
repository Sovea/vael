import {
  BRAND,
  createPrefixedId,
  type PushStatus,
  type PushSubscribeInput,
  type PushSubscriptionSummary,
  type PushTestResult,
} from "@vael/shared";
import type Database from "better-sqlite3";
import { desc, eq } from "drizzle-orm";
import type { Logger } from "pino";
import * as webpushNamespace from "web-push";
import type { VaelDrizzleDb } from "./db/index.js";
import { pushSubscriptions, vaelSettings } from "./db/schema.js";

const webpush =
  (webpushNamespace as unknown as { default?: typeof webpushNamespace }).default ??
  webpushNamespace;

const VAPID_SETTINGS_KEY = "web_push_vapid";

export interface VapidKeyPair {
  publicKey: string;
  privateKey: string;
  subject: string;
}

export interface PushNotificationPayload {
  title: string;
  body: string;
  taskId?: string | null;
  tag?: string;
  badgeCount?: number;
  url?: string;
}

export type PushSender = (
  subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
  payloadJson: string,
  vapid: VapidKeyPair,
) => Promise<void>;

const defaultPushSender: PushSender = async (subscription, payloadJson, vapid) => {
  await webpush.sendNotification(subscription, payloadJson, {
    vapidDetails: {
      subject: vapid.subject,
      publicKey: vapid.publicKey,
      privateKey: vapid.privateKey,
    },
    TTL: 60 * 60 * 12,
    urgency: "high",
  });
};

export class VaelPushService {
  private readonly db: VaelDrizzleDb;
  private readonly sqlite: Database.Database;
  private readonly logger: Logger;
  private readonly sender: PushSender;
  private cachedVapid: VapidKeyPair | null = null;

  constructor(options: {
    db: VaelDrizzleDb;
    sqlite: Database.Database;
    logger: Logger;
    sender?: PushSender;
  }) {
    this.db = options.db;
    this.sqlite = options.sqlite;
    this.logger = options.logger;
    this.sender = options.sender ?? defaultPushSender;
  }

  getOrCreateVapidKeys(): VapidKeyPair {
    if (this.cachedVapid) return this.cachedVapid;

    const row = this.db
      .select()
      .from(vaelSettings)
      .where(eq(vaelSettings.key, VAPID_SETTINGS_KEY))
      .get();

    if (row) {
      try {
        const parsed = JSON.parse(row.valueJson) as Partial<VapidKeyPair>;
        if (
          typeof parsed.publicKey === "string" &&
          parsed.publicKey.length > 0 &&
          typeof parsed.privateKey === "string" &&
          parsed.privateKey.length > 0
        ) {
          this.cachedVapid = {
            publicKey: parsed.publicKey,
            privateKey: parsed.privateKey,
            subject:
              typeof parsed.subject === "string" && parsed.subject.length > 0
                ? parsed.subject
                : `mailto:${BRAND.cli}@localhost`,
          };
          return this.cachedVapid;
        }
      } catch {
        // Fall through and regenerate corrupt record
      }
    }

    const generated = webpush.generateVAPIDKeys();
    const pair: VapidKeyPair = {
      publicKey: generated.publicKey,
      privateKey: generated.privateKey,
      subject: `mailto:${BRAND.cli}@localhost`,
    };
    const now = Date.now();
    this.sqlite.transaction(() => {
      if (row) {
        this.db
          .update(vaelSettings)
          .set({ valueJson: JSON.stringify(pair), updatedAt: now })
          .where(eq(vaelSettings.key, VAPID_SETTINGS_KEY))
          .run();
      } else {
        this.db
          .insert(vaelSettings)
          .values({
            key: VAPID_SETTINGS_KEY,
            valueJson: JSON.stringify(pair),
            updatedAt: now,
          })
          .run();
      }
    })();

    this.cachedVapid = pair;
    return pair;
  }

  getStatus(currentEndpoint?: string): PushStatus {
    const vapid = this.getOrCreateVapidKeys();
    const rows = this.db
      .select()
      .from(pushSubscriptions)
      .orderBy(desc(pushSubscriptions.updatedAt))
      .all();

    const subscriptions: PushSubscriptionSummary[] = rows.map((r) => ({
      id: r.id,
      deviceLabel: r.deviceLabel || "Browser device",
      createdAt: r.createdAt,
      lastSentAt: r.lastSentAt ?? null,
    }));

    const subscribed = Boolean(
      currentEndpoint && rows.some((r) => r.endpoint === currentEndpoint.trim()),
    );

    return {
      vapidPublicKey: vapid.publicKey,
      subscriptionCount: rows.length,
      subscribed,
      subscriptions,
    };
  }

  upsertSubscription(input: PushSubscribeInput, userAgent = ""): PushSubscriptionSummary {
    const now = Date.now();
    const endpoint = input.endpoint.trim();
    const label = input.deviceLabel?.trim() || inferDeviceLabel(userAgent);

    let savedId = "";
    let createdAt = now;
    let lastSentAt: number | null = null;

    this.sqlite.transaction(() => {
      const existing = this.db
        .select()
        .from(pushSubscriptions)
        .where(eq(pushSubscriptions.endpoint, endpoint))
        .get();

      if (existing) {
        savedId = existing.id;
        createdAt = existing.createdAt;
        lastSentAt = existing.lastSentAt ?? null;
        this.db
          .update(pushSubscriptions)
          .set({
            p256dh: input.keys.p256dh,
            auth: input.keys.auth,
            deviceLabel: label,
            userAgent: userAgent.slice(0, 240),
            updatedAt: now,
          })
          .where(eq(pushSubscriptions.id, existing.id))
          .run();
      } else {
        savedId = createPrefixedId("push");
        this.db
          .insert(pushSubscriptions)
          .values({
            id: savedId,
            endpoint,
            p256dh: input.keys.p256dh,
            auth: input.keys.auth,
            deviceLabel: label,
            userAgent: userAgent.slice(0, 240),
            createdAt: now,
            updatedAt: now,
            lastSentAt: null,
          })
          .run();
      }
    })();

    return {
      id: savedId,
      deviceLabel: label,
      createdAt,
      lastSentAt,
    };
  }

  removeSubscription(endpoint: string): boolean {
    const trimmed = endpoint.trim();
    if (!trimmed) return false;
    let removed = false;
    this.sqlite.transaction(() => {
      const existing = this.db
        .select()
        .from(pushSubscriptions)
        .where(eq(pushSubscriptions.endpoint, trimmed))
        .get();
      if (existing) {
        this.db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, existing.id)).run();
        removed = true;
      }
    })();
    return removed;
  }

  async sendNotification(payload: PushNotificationPayload): Promise<PushTestResult> {
    if (!this.sqlite.open) {
      return { sent: 0, failed: 0, removed: 0 };
    }

    const rows = this.db.select().from(pushSubscriptions).all();
    if (rows.length === 0) {
      return { sent: 0, failed: 0, removed: 0 };
    }

    const vapid = this.getOrCreateVapidKeys();
    const wirePayload = JSON.stringify({
      title: payload.title,
      body: payload.body,
      taskId: payload.taskId ?? null,
      tag:
        payload.tag ?? (payload.taskId ? `${BRAND.cli}-${payload.taskId}` : `${BRAND.cli}-general`),
      badgeCount: typeof payload.badgeCount === "number" ? payload.badgeCount : undefined,
      url: payload.url ?? (payload.taskId ? `/?task=${encodeURIComponent(payload.taskId)}` : "/"),
    });

    let sent = 0;
    let failed = 0;
    let removed = 0;
    const sentIds: string[] = [];
    const staleIds: string[] = [];

    await Promise.all(
      rows.map(async (row) => {
        try {
          await this.sender(
            {
              endpoint: row.endpoint,
              keys: { p256dh: row.p256dh, auth: row.auth },
            },
            wirePayload,
            vapid,
          );
          sent += 1;
          sentIds.push(row.id);
        } catch (err) {
          const statusCode =
            err && typeof err === "object" && "statusCode" in err
              ? Number((err as { statusCode?: unknown }).statusCode)
              : null;
          if (statusCode === 404 || statusCode === 410) {
            staleIds.push(row.id);
            removed += 1;
          } else {
            failed += 1;
            this.logger.warn(
              { err, subscriptionId: row.id, statusCode },
              "Failed to deliver Web Push notification",
            );
          }
        }
      }),
    );

    if (this.sqlite.open && (sentIds.length > 0 || staleIds.length > 0)) {
      const now = Date.now();
      this.sqlite.transaction(() => {
        for (const id of sentIds) {
          this.db
            .update(pushSubscriptions)
            .set({ lastSentAt: now })
            .where(eq(pushSubscriptions.id, id))
            .run();
        }
        for (const id of staleIds) {
          this.db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, id)).run();
        }
      })();
    }

    return { sent, failed, removed };
  }
}

function inferDeviceLabel(userAgent: string): string {
  const ua = userAgent.toLowerCase();
  if (ua.includes("iphone")) return "iPhone";
  if (ua.includes("ipad")) return "iPad";
  if (ua.includes("android")) return "Android";
  if (ua.includes("macintosh") || ua.includes("mac os")) return "macOS Browser";
  if (ua.includes("windows")) return "Windows Browser";
  if (ua.includes("linux")) return "Linux Browser";
  return "Browser device";
}
