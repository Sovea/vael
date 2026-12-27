import crypto from "node:crypto";
import { DEFAULT_PAIRING_TTL_MS, generatePairingCode, normalizePairingCode } from "@vael/shared";

/** Computes lowercase hex SHA-256 digest of a UTF-8 string or Buffer. */
export function sha256Hex(value: Buffer | string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

/** Constant-time comparison of two hex strings (returns false on length mismatch). */
export function constantTimeHexEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export type OneTimeCodeVerifyResult<TMeta> =
  | { readonly ok: true; readonly meta: TMeta }
  | { readonly ok: false; readonly reason: "inactive" | "expired" | "invalid" | "locked_out" };

interface ActiveOneTimeCode<TMeta> {
  codeHash: string;
  expiresAt: number;
  failedAttempts: number;
  meta: TMeta;
}

/**
 * Reusable single-use, short-lived verification code gate with SHA-256 storage,
 * constant-time comparison, expiration, and brute-force lockout.
 *
 * Shared by node pairing (`VaelNodeServer`) and Hub migration handoff (`HubHandoffService`).
 */
export class OneTimeCodeGate<TMeta = undefined> {
  private active: ActiveOneTimeCode<TMeta> | null = null;
  private readonly maxAttempts: number;
  private readonly minTtlMs: number;
  private readonly maxTtlMs: number;
  private readonly now: () => number;

  constructor(
    options: {
      maxAttempts?: number;
      minTtlMs?: number;
      maxTtlMs?: number;
      now?: () => number;
    } = {},
  ) {
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 5);
    this.minTtlMs = options.minTtlMs ?? 30_000;
    this.maxTtlMs = options.maxTtlMs ?? 3_600_000;
    this.now = options.now ?? Date.now;
  }

  issue(options: { ttlMs?: number; meta: TMeta }): { code: string; expiresAt: number } {
    const ttlMs = Math.max(
      this.minTtlMs,
      Math.min(this.maxTtlMs, options.ttlMs ?? DEFAULT_PAIRING_TTL_MS),
    );
    const code = generatePairingCode();
    const expiresAt = this.now() + ttlMs;
    this.active = {
      codeHash: sha256Hex(code),
      expiresAt,
      failedAttempts: 0,
      meta: options.meta,
    };
    return { code, expiresAt };
  }

  /**
   * Verifies `rawCode` against the active code. By default consumes the code immediately
   * upon success (`consume: true`); pass `consume: false` when additional domain checks
   * must pass before calling `clear()`.
   */
  verify(rawCode: string, options?: { consume?: boolean }): OneTimeCodeVerifyResult<TMeta> {
    const active = this.active;
    if (!active) {
      return { ok: false, reason: "inactive" };
    }
    if (this.now() >= active.expiresAt) {
      this.active = null;
      return { ok: false, reason: "expired" };
    }
    const normalized = normalizePairingCode(rawCode);
    if (!normalized || !constantTimeHexEquals(sha256Hex(normalized), active.codeHash)) {
      active.failedAttempts += 1;
      if (active.failedAttempts >= this.maxAttempts) {
        this.active = null;
        return { ok: false, reason: "locked_out" };
      }
      return { ok: false, reason: "invalid" };
    }
    const meta = active.meta;
    if (options?.consume !== false) {
      this.active = null;
    }
    return { ok: true, meta };
  }

  getActiveExpiry(): number | null {
    if (!this.active) return null;
    if (this.now() >= this.active.expiresAt) {
      this.active = null;
      return null;
    }
    return this.active.expiresAt;
  }

  clear(): void {
    this.active = null;
  }
}
