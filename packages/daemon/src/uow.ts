import { createPrefixedId, type OutboxCommandRecord, type VaelEvent } from "@vael/shared";
import type Database from "better-sqlite3";
import type { Logger } from "pino";

export interface UowEventInput {
  taskId?: string | null;
  runId?: string | null;
  nodeId?: string | null;
  type: string;
  payload: Record<string, unknown>;
  now?: number;
}

export interface UowOutboxInput {
  nodeId: string;
  commandType: OutboxCommandRecord["commandType"];
  payload: unknown;
  taskId?: string | null;
  runId?: string | null;
  dispatchId?: string | null;
  now?: number;
  /** Earliest delivery time (defaults to now: deliver immediately after commit). */
  nextRetryAt?: number;
}

/** Handle for the transaction currently in progress. Only valid inside `UnitOfWork.run`. */
export interface UnitOfWorkTx {
  /** Appends an event to the `events` log; it is broadcast only once the transaction commits. */
  event(input: UowEventInput): VaelEvent;
  /** Enqueues a node command in `outbox_commands`; delivery is kicked right after commit. */
  enqueue(input: UowOutboxInput): string;
  /** Runs `fn` after a successful commit (before events are broadcast). Skipped on rollback. */
  afterCommit(fn: () => void): void;
}

export interface UnitOfWorkHooks {
  /** Broadcasts committed events to subscribers, in commit order. */
  publish(events: VaelEvent[]): void;
  /** Starts delivery for nodes that received outbox commands in the committed transaction. */
  kickOutbox(nodeIds: string[]): void;
  logger: Logger;
}

interface TxState {
  readonly tx: UnitOfWorkTx;
  events: VaelEvent[];
  afterCommit: Array<() => void>;
  outboxNodeIds: string[];
}

/**
 * Unit of Work for control-plane mutations: state writes, `events` rows, and `outbox_commands`
 * commit in one synchronous better-sqlite3 transaction; side effects (in-memory cleanup, event
 * broadcast, outbox delivery) run only after that transaction commits, in that order.
 *
 * Nested `run` calls join the outer unit (as a SAVEPOINT): if a nested unit throws, its events,
 * hooks, and outbox kicks are discarded together with its writes.
 */
export class UnitOfWork {
  private current: TxState | null = null;
  private readonly insertEventStmt: Database.Statement;
  private readonly insertOutboxStmt: Database.Statement;

  constructor(
    private readonly sqlite: Database.Database,
    private readonly hooks: UnitOfWorkHooks,
  ) {
    this.insertEventStmt = sqlite.prepare(
      `INSERT INTO events (task_id, run_id, node_id, type, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    this.insertOutboxStmt = sqlite.prepare(
      `INSERT INTO outbox_commands
         (id, node_id, task_id, run_id, dispatch_id, command_type, payload_json, status,
          attempts, next_retry_at, last_error, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, NULL, ?, ?)`,
    );
  }

  /** True while a unit of work is open on this call stack. */
  get inTransaction(): boolean {
    return this.current !== null;
  }

  /** The open transaction handle; throws when called outside `run`. */
  requireTx(): UnitOfWorkTx {
    if (!this.current) {
      throw new Error("UnitOfWork: no transaction in progress");
    }
    return this.current.tx;
  }

  run<T>(fn: (tx: UnitOfWorkTx) => T): T {
    const outer = this.current;
    if (outer) {
      return this.runNested(outer, fn);
    }

    const state = this.createState();
    this.current = state;
    let result: T;
    try {
      result = this.sqlite.transaction(() => assertSync(fn(state.tx)))();
    } finally {
      this.current = null;
    }

    for (const hook of state.afterCommit) {
      try {
        hook();
      } catch (err) {
        this.hooks.logger.error({ err }, "UnitOfWork afterCommit hook failed");
      }
    }
    if (state.events.length > 0) {
      this.hooks.publish(state.events);
    }
    if (state.outboxNodeIds.length > 0) {
      this.hooks.kickOutbox([...new Set(state.outboxNodeIds)]);
    }
    return result;
  }

  private runNested<T>(state: TxState, fn: (tx: UnitOfWorkTx) => T): T {
    const marks = {
      events: state.events.length,
      afterCommit: state.afterCommit.length,
      outbox: state.outboxNodeIds.length,
    };
    try {
      // better-sqlite3 turns a nested transaction into a SAVEPOINT
      return this.sqlite.transaction(() => assertSync(fn(state.tx)))();
    } catch (err) {
      state.events.length = marks.events;
      state.afterCommit.length = marks.afterCommit;
      state.outboxNodeIds.length = marks.outbox;
      throw err;
    }
  }

  private createState(): TxState {
    const state: TxState = {
      events: [],
      afterCommit: [],
      outboxNodeIds: [],
      tx: {
        event: (input) => {
          const createdAt = input.now ?? Date.now();
          const res = this.insertEventStmt.run(
            input.taskId ?? null,
            input.runId ?? null,
            input.nodeId ?? null,
            input.type,
            JSON.stringify(input.payload),
            createdAt,
          );
          const event: VaelEvent = {
            seq: Number(res.lastInsertRowid),
            taskId: input.taskId ?? null,
            runId: input.runId ?? null,
            nodeId: input.nodeId ?? null,
            type: input.type,
            payload: input.payload,
            createdAt,
          };
          state.events.push(event);
          return event;
        },
        enqueue: (input) => {
          const now = input.now ?? Date.now();
          const id = createPrefixedId("cmd");
          this.insertOutboxStmt.run(
            id,
            input.nodeId,
            input.taskId ?? null,
            input.runId ?? null,
            input.dispatchId ?? createPrefixedId("dsp"),
            input.commandType,
            JSON.stringify(input.payload),
            input.nextRetryAt ?? now,
            now,
            now,
          );
          state.outboxNodeIds.push(input.nodeId);
          return id;
        },
        afterCommit: (hook) => {
          state.afterCommit.push(hook);
        },
      },
    };
    return state;
  }
}

function assertSync<T>(value: T): T {
  if (value && typeof (value as { then?: unknown }).then === "function") {
    throw new Error(
      "UnitOfWork callbacks must be synchronous (no async/await inside a transaction)",
    );
  }
  return value;
}
