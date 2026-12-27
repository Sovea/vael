import { describe, expect, it } from "vitest";
import { constantTimeHexEquals, OneTimeCodeGate, sha256Hex } from "../src/one-time-code.js";

describe("OneTimeCodeGate & crypto helpers", () => {
  it("computes sha256Hex and constant-time equality safely", () => {
    const h = sha256Hex("hello-vael");
    expect(h).toHaveLength(64);
    expect(constantTimeHexEquals(h, sha256Hex("hello-vael"))).toBe(true);
    expect(constantTimeHexEquals(h, sha256Hex("other"))).toBe(false);
    expect(constantTimeHexEquals(h, "short")).toBe(false);
  });

  it("enforces single-use consumption, expiration, and brute-force lockout", () => {
    let clock = 1_000_000;
    const gate = new OneTimeCodeGate<{ rebind: boolean }>({
      maxAttempts: 3,
      now: () => clock,
    });

    expect(gate.verify("ABCD-EFGH-JKLM")).toEqual({ ok: false, reason: "inactive" });

    // Single-use happy path
    const issued = gate.issue({ ttlMs: 60_000, meta: { rebind: true } });
    expect(gate.verify(issued.code)).toEqual({ ok: true, meta: { rebind: true } });
    expect(gate.verify(issued.code)).toEqual({ ok: false, reason: "inactive" });

    // Deferred consume (`consume: false` + `clear()`)
    const deferred = gate.issue({ ttlMs: 60_000, meta: { rebind: false } });
    expect(gate.verify(deferred.code, { consume: false })).toEqual({
      ok: true,
      meta: { rebind: false },
    });
    expect(gate.verify(deferred.code, { consume: false })).toEqual({
      ok: true,
      meta: { rebind: false },
    });
    gate.clear();
    expect(gate.verify(deferred.code)).toEqual({ ok: false, reason: "inactive" });

    // Expiration
    const expiring = gate.issue({ ttlMs: 30_000, meta: { rebind: false } });
    clock += 30_001;
    expect(gate.verify(expiring.code)).toEqual({ ok: false, reason: "expired" });

    // Brute-force lockout after 3 bad attempts
    const locked = gate.issue({ ttlMs: 60_000, meta: { rebind: false } });
    expect(gate.verify("2222-2222-2222")).toEqual({ ok: false, reason: "invalid" });
    expect(gate.verify("2222-2222-2222")).toEqual({ ok: false, reason: "invalid" });
    expect(gate.verify("2222-2222-2222")).toEqual({ ok: false, reason: "locked_out" });
    expect(gate.verify(locked.code)).toEqual({ ok: false, reason: "inactive" });
  });
});
