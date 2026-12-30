import crypto from "node:crypto";
import { lstat, mkdir, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";

const TRANSIENT_LOCK_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const DEFAULT_RENAME_RETRY_DELAYS_MS = [50, 150, 300] as const;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function sanitizeLabel(label: string): string {
  return label.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 48) || "entry";
}

export interface MoveToTrashResult {
  trashed: boolean;
  strategy: "rename" | "rm" | "missing";
  trashPath: string | null;
}

export interface TrashReaperOptions {
  /** Maximum concurrent background `rm -rf` jobs (default: 1 to protect foreground IOPS). */
  concurrency?: number;
  /** Retry delays (ms) when `rename` hits transient Windows file-lock errors. */
  renameRetryDelaysMs?: readonly number[];
  /** Optional callback invoked when a background deletion finishes or fails. */
  onReaped?: (info: { trashPath: string; durationMs: number; error: Error | null }) => void;
}

/**
 * O(1) directory disposal via same-filesystem atomic rename into `<dataDir>/.trash/`
 * followed by bounded background recursive removal.
 *
 * - Keeps synchronous `unmount` / `archive` / `delete` latencies in the millisecond range
 *   even for repositories containing hundreds of thousands of files (`node_modules`, build dirs).
 * - Handles Windows transient handle locks (`EPERM`/`EBUSY`/`EACCES`) with short retries and
 *   gracefully falls back to `rm` on cross-device links (`EXDEV`) or persistent locks.
 * - `sweepStaleTrash()` cleans up any leftover entries after crashes or restarts.
 */
export class TrashReaper {
  readonly trashDir: string;
  private readonly concurrency: number;
  private readonly renameRetryDelaysMs: readonly number[];
  private readonly onReaped?: TrashReaperOptions["onReaped"];
  private readonly queue: string[] = [];
  private readonly queuedSet = new Set<string>();
  private activeWorkers = 0;
  private disposed = false;
  private drainWaiters: Array<() => void> = [];

  constructor(dataDir: string, options: TrashReaperOptions = {}) {
    this.trashDir = path.join(path.resolve(dataDir), ".trash");
    this.concurrency = Math.max(1, options.concurrency ?? 1);
    this.renameRetryDelaysMs = options.renameRetryDelaysMs ?? DEFAULT_RENAME_RETRY_DELAYS_MS;
    this.onReaped = options.onReaped;
  }

  getPendingCount(): number {
    return this.queue.length + this.activeWorkers;
  }

  /**
   * Atomically moves `targetPath` into `<dataDir>/.trash/` and schedules asynchronous removal.
   * Falls back to synchronous `rm` only on `EXDEV` or persistent lock errors.
   */
  async moveToTrash(targetPath: string, label = "item"): Promise<MoveToTrashResult> {
    const resolved = path.resolve(targetPath);
    const st = await lstat(resolved).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    if (!st) {
      return { trashed: false, strategy: "missing", trashPath: null };
    }

    await mkdir(this.trashDir, { recursive: true });
    const uniqueName = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}-${sanitizeLabel(label)}`;
    const dest = path.join(this.trashDir, uniqueName);

    let lastErr: NodeJS.ErrnoException | null = null;
    const totalAttempts = this.renameRetryDelaysMs.length + 1;
    for (let attempt = 0; attempt < totalAttempts; attempt += 1) {
      try {
        await rename(resolved, dest);
        this.enqueueReap(dest);
        return { trashed: true, strategy: "rename", trashPath: dest };
      } catch (err) {
        const errno = err as NodeJS.ErrnoException;
        if (errno.code === "ENOENT") {
          return { trashed: false, strategy: "missing", trashPath: null };
        }
        if (errno.code === "EXDEV") {
          lastErr = errno;
          break;
        }
        if (errno.code && TRANSIENT_LOCK_CODES.has(errno.code)) {
          lastErr = errno;
          const delay = this.renameRetryDelaysMs[attempt];
          if (delay !== undefined) {
            await sleep(delay);
            continue;
          }
          break;
        }
        lastErr = errno;
        break;
      }
    }

    // Fallback: direct recursive removal (e.g., cross-device mount or stubborn file handle).
    void lastErr;
    await rm(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    return { trashed: true, strategy: "rm", trashPath: null };
  }

  /**
   * Enqueues any leftover entries under `<dataDir>/.trash/` from prior crashes/restarts.
   */
  async sweepStaleTrash(): Promise<number> {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await readdir(this.trashDir, { withFileTypes: true });
    } catch {
      return 0;
    }
    let enqueued = 0;
    for (const entry of entries) {
      const fullPath = path.join(this.trashDir, entry.name);
      if (this.enqueueReap(fullPath)) {
        enqueued += 1;
      }
    }
    return enqueued;
  }

  /** Resolves once all currently queued background deletions have completed. */
  async drain(): Promise<void> {
    if (this.queue.length === 0 && this.activeWorkers === 0) return;
    await new Promise<void>((resolve) => {
      this.drainWaiters.push(resolve);
    });
  }

  /**
   * Stops scheduling new background deletions and waits for any in-flight `rm` workers to finish
   * (bounded by `timeoutMs`) so shutdown / teardown does not race with active `.trash/` handles
   * on Windows. Unstarted queued entries stay safely in `.trash/` for the next `sweepStaleTrash()`.
   */
  async dispose(timeoutMs = 5_000): Promise<void> {
    this.disposed = true;
    for (const queuedPath of this.queue.splice(0)) {
      this.queuedSet.delete(queuedPath);
    }
    if (this.activeWorkers === 0) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        this.drain(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(0, timeoutMs));
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private enqueueReap(trashPath: string): boolean {
    if (this.disposed || this.queuedSet.has(trashPath)) return false;
    this.queuedSet.add(trashPath);
    this.queue.push(trashPath);
    this.pump();
    return true;
  }

  private pump(): void {
    if (this.disposed) return;
    while (this.activeWorkers < this.concurrency && this.queue.length > 0) {
      const next = this.queue.shift();
      if (!next) break;
      this.activeWorkers += 1;
      void this.reapOne(next);
    }
  }

  private async reapOne(trashPath: string): Promise<void> {
    const startedAt = Date.now();
    let caughtError: Error | null = null;
    try {
      await rm(trashPath, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
    } catch (err) {
      caughtError = err instanceof Error ? err : new Error(String(err));
    } finally {
      this.queuedSet.delete(trashPath);
      this.activeWorkers -= 1;
      this.onReaped?.({
        trashPath,
        durationMs: Date.now() - startedAt,
        error: caughtError,
      });
      if (this.queue.length > 0) {
        this.pump();
      } else if (this.activeWorkers === 0 && this.drainWaiters.length > 0) {
        const waiters = this.drainWaiters;
        this.drainWaiters = [];
        for (const resolve of waiters) resolve();
      }
    }
  }
}
