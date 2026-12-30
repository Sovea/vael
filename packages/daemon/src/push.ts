import { DEFAULT_LOCALE, matchSupportedLocale, type RuntimeLocale } from "@vael/i18n";
import {
  BRAND,
  createPrefixedId,
  type PushStatus,
  type PushSubscribeInput,
  type PushSubscriptionSummary,
  type PushTestResult,
  readBrandEnv,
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

const DISALLOWED_VAPID_TLDS = new Set(["localhost", "local", "internal", "invalid", "lan", "home"]);

function isPublicFqdn(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/\.$/, "");
  if (!normalized || normalized === "localhost" || !normalized.includes(".")) return false;
  if (/^[0-9.]+$/.test(normalized) || normalized.includes(":")) return false;
  const labels = normalized.split(".");
  if (labels.some((label) => !label || !/^[a-z0-9-]+$/.test(label))) return false;
  const tld = labels[labels.length - 1] ?? "";
  return tld.length >= 2 && !DISALLOWED_VAPID_TLDS.has(tld);
}

/**
 * Validates a VAPID `sub` claim per RFC 8292 and Apple Web Push rules.
 * Apple's push service (`web.push.apple.com`) rejects `mailto:...@localhost` and
 * `https://localhost` subjects with `403 BadJwtToken`.
 */
export function isValidVapidSubject(subject: string): boolean {
  const trimmed = subject.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("mailto:")) {
    const address = trimmed.slice("mailto:".length);
    const atIndex = address.indexOf("@");
    if (atIndex <= 0 || atIndex !== address.lastIndexOf("@")) return false;
    return isPublicFqdn(address.slice(atIndex + 1));
  }
  if (trimmed.startsWith("https://")) {
    try {
      const parsed = new URL(trimmed);
      return parsed.protocol === "https:" && isPublicFqdn(parsed.hostname);
    } catch {
      return false;
    }
  }
  return false;
}

export function defaultVapidSubject(): string {
  const envSubject = readBrandEnv("PUSH_SUBJECT")?.trim();
  if (envSubject && isValidVapidSubject(envSubject)) {
    return envSubject;
  }
  const parts = BRAND.reverseDomain
    .split(".")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  const candidateDomain = parts.length >= 2 ? parts.reverse().join(".") : `${BRAND.cli}.app`;
  const domain = isPublicFqdn(candidateDomain) ? candidateDomain : "vael.io";
  return `mailto:${BRAND.cli}@${domain}`;
}

function summarizePushError(err: unknown, statusCode: number | null): string {
  if (statusCode !== null) {
    const body =
      err &&
      typeof err === "object" &&
      "body" in err &&
      typeof (err as { body?: unknown }).body === "string"
        ? (err as { body: string }).body.trim()
        : "";
    if (body) {
      try {
        const parsed = JSON.parse(body) as { reason?: unknown; message?: unknown };
        const reason =
          typeof parsed.reason === "string"
            ? parsed.reason
            : typeof parsed.message === "string"
              ? parsed.message
              : "";
        if (reason) return `HTTP ${statusCode} (${reason})`;
      } catch {
        // Fall through to plain body snippet
      }
      return `HTTP ${statusCode}: ${body.slice(0, 120)}`;
    }
    return `HTTP ${statusCode}`;
  }
  return err instanceof Error ? err.message : String(err);
}

export interface VapidKeyPair {
  publicKey: string;
  privateKey: string;
  subject: string;
}

export interface PushNotificationPayload {
  title: string;
  body: string;
  /** Optional per-subscription locale renderer used when delivering to multi-locale devices. */
  localize?: (locale: RuntimeLocale) => { title: string; body: string };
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

const MAX_CONSECUTIVE_AUTH_PUSH_FAILURES = 3;
const MAX_CONSECUTIVE_PUSH_FAILURES = 5;

const defaultPushSender: PushSender = async (subscription, payloadJson, vapid) => {
  const proxyUrl =
    process.env.HTTPS_PROXY?.trim() ||
    process.env.https_proxy?.trim() ||
    process.env.HTTP_PROXY?.trim() ||
    process.env.http_proxy?.trim() ||
    undefined;
  await webpush.sendNotification(subscription, payloadJson, {
    vapidDetails: {
      subject: vapid.subject,
      publicKey: vapid.publicKey,
      privateKey: vapid.privateKey,
    },
    ...(proxyUrl ? { proxy: proxyUrl } : {}),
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

    const envSubject = readBrandEnv("PUSH_SUBJECT")?.trim();
    const overrideSubject = envSubject && isValidVapidSubject(envSubject) ? envSubject : null;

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
          const storedSubject = typeof parsed.subject === "string" ? parsed.subject.trim() : "";
          const resolvedSubject =
            overrideSubject ??
            (isValidVapidSubject(storedSubject) ? storedSubject : defaultVapidSubject());
          const pair: VapidKeyPair = {
            publicKey: parsed.publicKey,
            privateKey: parsed.privateKey,
            subject: resolvedSubject,
          };
          if (resolvedSubject !== parsed.subject) {
            const now = Date.now();
            this.sqlite.transaction(() => {
              this.db
                .update(vaelSettings)
                .set({ valueJson: JSON.stringify(pair), updatedAt: now })
                .where(eq(vaelSettings.key, VAPID_SETTINGS_KEY))
                .run();
            })();
            this.logger.info(
              { previousSubject: storedSubject || null, subject: resolvedSubject },
              "Upgraded persisted VAPID subject to a push-service-compliant address",
            );
          }
          this.cachedVapid = pair;
          return pair;
        }
      } catch {
        // Fall through and regenerate corrupt record
      }
    }

    const generated = webpush.generateVAPIDKeys();
    const pair: VapidKeyPair = {
      publicKey: generated.publicKey,
      privateKey: generated.privateKey,
      subject: overrideSubject ?? defaultVapidSubject(),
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
      ...(r.consecutiveFailures > 0 ? { consecutiveFailures: r.consecutiveFailures } : {}),
      ...(r.lastError ? { lastError: r.lastError } : {}),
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
    const locale = normalizePushLocale(input.locale);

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
            locale,
            consecutiveFailures: 0,
            lastError: null,
            lastFailedAt: null,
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
            locale,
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

  updateSubscriptionLocale(endpoint: string, locale: string): boolean {
    const trimmed = endpoint.trim();
    if (!trimmed) return false;
    const normalizedLocale = normalizePushLocale(locale);
    let updated = false;
    this.sqlite.transaction(() => {
      const existing = this.db
        .select()
        .from(pushSubscriptions)
        .where(eq(pushSubscriptions.endpoint, trimmed))
        .get();
      if (existing) {
        this.db
          .update(pushSubscriptions)
          .set({ locale: normalizedLocale, updatedAt: Date.now() })
          .where(eq(pushSubscriptions.id, existing.id))
          .run();
        updated = true;
      }
    })();
    return updated;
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
    const baseWireFields = {
      taskId: payload.taskId ?? null,
      tag:
        payload.tag ?? (payload.taskId ? `${BRAND.cli}-${payload.taskId}` : `${BRAND.cli}-general`),
      badgeCount: typeof payload.badgeCount === "number" ? payload.badgeCount : undefined,
      url: payload.url ?? (payload.taskId ? `/?task=${encodeURIComponent(payload.taskId)}` : "/"),
    };
    const localizedPayloads = new Map<RuntimeLocale, string>();
    const getWirePayloadForLocale = (rawLocale: string | null | undefined): string => {
      const locale = normalizePushLocale(rawLocale);
      let wire = localizedPayloads.get(locale);
      if (!wire) {
        const rendered = payload.localize ? payload.localize(locale) : payload;
        wire = JSON.stringify({
          title: rendered.title,
          body: rendered.body,
          ...baseWireFields,
        });
        localizedPayloads.set(locale, wire);
      }
      return wire;
    };

    let sent = 0;
    let failed = 0;
    let removed = 0;
    const sentIds: string[] = [];
    const staleIds: string[] = [];
    const failedUpdates: Array<{ id: string; consecutiveFailures: number; lastError: string }> = [];
    const errors = new Set<string>();

    await Promise.all(
      rows.map(async (row) => {
        try {
          await this.sender(
            {
              endpoint: row.endpoint,
              keys: { p256dh: row.p256dh, auth: row.auth },
            },
            getWirePayloadForLocale(row.locale),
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
            const summary = summarizePushError(err, statusCode);
            const failures = (row.consecutiveFailures ?? 0) + 1;
            const threshold =
              statusCode === 401 || statusCode === 403
                ? MAX_CONSECUTIVE_AUTH_PUSH_FAILURES
                : MAX_CONSECUTIVE_PUSH_FAILURES;
            errors.add(summary);
            if (failures >= threshold) {
              staleIds.push(row.id);
              removed += 1;
              this.logger.warn(
                { err, subscriptionId: row.id, statusCode, failures },
                "Removing Web Push subscription after repeated delivery failures",
              );
            } else {
              failed += 1;
              failedUpdates.push({ id: row.id, consecutiveFailures: failures, lastError: summary });
              this.logger.warn(
                { err, subscriptionId: row.id, statusCode, failures },
                "Failed to deliver Web Push notification",
              );
            }
          }
        }
      }),
    );

    if (
      this.sqlite.open &&
      (sentIds.length > 0 || staleIds.length > 0 || failedUpdates.length > 0)
    ) {
      const now = Date.now();
      this.sqlite.transaction(() => {
        for (const id of sentIds) {
          this.db
            .update(pushSubscriptions)
            .set({
              lastSentAt: now,
              consecutiveFailures: 0,
              lastError: null,
              lastFailedAt: null,
            })
            .where(eq(pushSubscriptions.id, id))
            .run();
        }
        for (const item of failedUpdates) {
          this.db
            .update(pushSubscriptions)
            .set({
              consecutiveFailures: item.consecutiveFailures,
              lastError: item.lastError,
              lastFailedAt: now,
              updatedAt: now,
            })
            .where(eq(pushSubscriptions.id, item.id))
            .run();
        }
        for (const id of staleIds) {
          this.db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, id)).run();
        }
      })();
    }

    return errors.size > 0
      ? { sent, failed, removed, errors: [...errors] }
      : { sent, failed, removed };
  }
}

function normalizePushLocale(raw: string | null | undefined): RuntimeLocale {
  if (!raw) return DEFAULT_LOCALE;
  return matchSupportedLocale(raw) ?? DEFAULT_LOCALE;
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
