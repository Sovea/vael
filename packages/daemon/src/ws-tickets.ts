import crypto from "node:crypto";

/** Lifetime of a WebSocket ticket: long enough for one connect attempt, short enough to be useless if leaked. */
export const WS_TICKET_TTL_MS = 30_000;
const MAX_OUTSTANDING_TICKETS = 1_000;

/**
 * Compares two secrets in constant time. Both sides are hashed first so neither the content nor
 * the length of the expected secret leaks through timing.
 */
export function constantTimeEquals(provided: string, expected: string): boolean {
  const a = crypto.createHash("sha256").update(provided).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

/** Extracts the token from an `Authorization: Bearer <token>` header value. */
export function parseBearerToken(header: string | undefined): string {
  const match = /^Bearer\s+(.+)$/i.exec((header ?? "").trim());
  return match?.[1]?.trim() ?? "";
}

/**
 * Single-use, short-lived tickets that let browsers (which cannot set headers on a WebSocket
 * handshake) authenticate `/ws/*` upgrades without putting the long-lived hub token in the URL.
 */
export class WsTicketStore {
  private readonly tickets = new Map<string, number>();

  constructor(
    private readonly ttlMs = WS_TICKET_TTL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  issue(): { ticket: string; expiresAt: number } {
    this.prune();
    if (this.tickets.size >= MAX_OUTSTANDING_TICKETS) {
      // Drop the oldest outstanding ticket (Map preserves insertion order).
      const oldest = this.tickets.keys().next().value;
      if (oldest !== undefined) this.tickets.delete(oldest);
    }
    const ticket = `vwt_${crypto.randomBytes(24).toString("hex")}`;
    const expiresAt = this.now() + this.ttlMs;
    this.tickets.set(ticket, expiresAt);
    return { ticket, expiresAt };
  }

  /** Returns true exactly once for a valid, unexpired ticket. */
  consume(ticket: string | null | undefined): boolean {
    if (!ticket) return false;
    const expiresAt = this.tickets.get(ticket);
    if (expiresAt === undefined) return false;
    this.tickets.delete(ticket);
    return expiresAt > this.now();
  }

  get size(): number {
    return this.tickets.size;
  }

  clear(): void {
    this.tickets.clear();
  }

  private prune(): void {
    const now = this.now();
    for (const [ticket, expiresAt] of this.tickets) {
      if (expiresAt <= now) this.tickets.delete(ticket);
    }
  }
}
