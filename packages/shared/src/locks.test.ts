import { describe, expect, it } from "vitest";
import { KeyedAsyncLock } from "./locks.js";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

describe("KeyedAsyncLock", () => {
  it("serializes operations on the same key and parallelizes distinct keys", async () => {
    const lock = new KeyedAsyncLock();
    const order: string[] = [];
    await Promise.all([
      lock.withLock("a", async () => {
        order.push("a1:start");
        await tick();
        order.push("a1:end");
      }),
      lock.withLock("a", async () => {
        order.push("a2:start");
        order.push("a2:end");
      }),
      lock.withLock("b", async () => {
        order.push("b:start");
      }),
    ]);
    expect(order.indexOf("a1:end")).toBeLessThan(order.indexOf("a2:start"));
    expect(order.indexOf("b:start")).toBeLessThan(order.indexOf("a1:end"));
    expect(lock.isLocked("a")).toBe(false);
  });

  it("re-enters the same key within one call chain when reentrant", async () => {
    const lock = new KeyedAsyncLock({ reentrant: true });
    const result = await lock.withLock("task:1", async () => {
      expect(lock.isHeldByCurrentContext("task:1")).toBe(true);
      return lock.withLock("task:1", async () => lock.withLock("task:1", async () => 42));
    });
    expect(result).toBe(42);
    expect(lock.isLocked("task:1")).toBe(false);
  });

  it("does not let a different lock instance or key borrow ownership", async () => {
    const lockA = new KeyedAsyncLock({ reentrant: true });
    const lockB = new KeyedAsyncLock({ reentrant: true });
    const order: string[] = [];
    await Promise.all([
      lockA.withLock("k", async () => {
        expect(lockB.isHeldByCurrentContext("k")).toBe(false);
        expect(lockA.isHeldByCurrentContext("other")).toBe(false);
        await tick();
        order.push("owner");
      }),
      // A competing caller from an independent call chain must still wait
      lockA.withLock("k", async () => {
        order.push("competitor");
      }),
    ]);
    expect(order).toEqual(["owner", "competitor"]);
  });

  it("background work forked inside a critical section queues once the owner releases", async () => {
    const lock = new KeyedAsyncLock({ reentrant: true });
    const order: string[] = [];
    let forked: Promise<void> = Promise.resolve();
    await lock.withLock("k", async () => {
      forked = (async () => {
        // Runs after the owner released: must acquire normally (inherited lease is inert)
        await tick();
        await tick();
        await lock.withLock("k", async () => {
          order.push("forked");
        });
      })();
      order.push("owner");
    });
    const third = lock.withLock("k", async () => {
      order.push("third:start");
      await tick();
      await tick();
      await tick();
      order.push("third:end");
    });
    await Promise.all([forked, third]);
    expect(order).toEqual(["owner", "third:start", "third:end", "forked"]);
  });

  it("detached() drops lock ownership for fire-and-forget work", async () => {
    const lock = new KeyedAsyncLock({ reentrant: true });
    const order: string[] = [];
    let forked: Promise<void> = Promise.resolve();
    await lock.withLock("k", async () => {
      forked = KeyedAsyncLock.detached(() =>
        lock.withLock("k", async () => {
          order.push("detached");
        }),
      );
      await tick();
      order.push("owner");
    });
    await forked;
    expect(order).toEqual(["owner", "detached"]);
  });

  it("strict (non-reentrant) locks keep classic mutex semantics", async () => {
    const lock = new KeyedAsyncLock();
    await lock.withLock("k", async () => {
      expect(lock.isHeldByCurrentContext("k")).toBe(false);
    });
  });
});
