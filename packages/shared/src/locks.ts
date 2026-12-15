import { AsyncLocalStorage } from "node:async_hooks";

interface HeldLease {
  readonly lock: KeyedAsyncLock;
  readonly key: string;
  released: boolean;
}

/**
 * Tracks the leases held by the current async call chain so that nested `withLock` calls on the
 * same lock + key re-enter instead of deadlocking.
 *
 * A lease is flagged `released` the moment its critical section ends. Async work that was forked
 * inside a critical section (for example a `void` background promise) inherits the store, but once
 * the owner releases, that work no longer counts as a holder and has to queue like everyone else.
 * While the owner is still running, forked work would share its ownership, so fire-and-forget work
 * that takes the same lock must be started through `KeyedAsyncLock.detached()`.
 */
const heldLeases = new AsyncLocalStorage<readonly HeldLease[]>();

export interface KeyedAsyncLockOptions {
  /**
   * When true, a call chain already holding `key` may call other functions that lock the same
   * `key` on the same instance without deadlocking. Defaults to false (strict mutex).
   */
  reentrant?: boolean;
}

/**
 * Keyed async mutex that serializes operations sharing the same key
 * (e.g., per-repo git operations or per-task state transitions)
 * while allowing distinct keys to run in parallel.
 *
 * Node-only: import from `@vael/shared/locks` (it relies on `node:async_hooks`).
 */
export class KeyedAsyncLock {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly reentrant: boolean;

  constructor(options: KeyedAsyncLockOptions = {}) {
    this.reentrant = options.reentrant ?? false;
  }

  /**
   * Runs `fn` outside of any held lock context. Use this for fire-and-forget background work
   * started from inside a critical section, so the background work never borrows the caller's
   * lock ownership while the caller is still running.
   */
  static detached<T>(fn: () => T): T {
    return heldLeases.exit(fn);
  }

  async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const held = this.reentrant ? heldLeases.getStore() : undefined;
    if (held?.some((lease) => lease.lock === this && lease.key === key && !lease.released)) {
      return fn();
    }

    const previous = this.tails.get(key) ?? Promise.resolve();
    let release: () => void = () => {};
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.tails.set(key, tail);

    await previous;
    const lease: HeldLease = { lock: this, key, released: false };
    try {
      if (!this.reentrant) {
        return await fn();
      }
      const nextHeld = [...(held ?? []).filter((l) => !l.released), lease];
      return await heldLeases.run(nextHeld, fn);
    } finally {
      lease.released = true;
      release();
      if (this.tails.get(key) === tail) {
        this.tails.delete(key);
      }
    }
  }

  isLocked(key: string): boolean {
    return this.tails.has(key);
  }

  /** True when the current async call chain holds `key` on this lock instance. */
  isHeldByCurrentContext(key: string): boolean {
    const held = heldLeases.getStore();
    return Boolean(held?.some((l) => l.lock === this && l.key === key && !l.released));
  }
}
