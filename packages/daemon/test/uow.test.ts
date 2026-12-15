import type { VaelEvent } from "@vael/shared";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openVaelDatabase, type VaelDatabaseHandle } from "../src/db/index.js";
import { UnitOfWork } from "../src/uow.js";

describe("UnitOfWork", () => {
  let handle: VaelDatabaseHandle;
  let published: VaelEvent[][];
  let kicked: string[][];
  let order: string[];
  let uow: UnitOfWork;

  const countRows = (table: string): number =>
    (handle.sqlite.prepare(`SELECT COUNT(*) as cnt FROM ${table}`).get() as { cnt: number }).cnt;

  beforeEach(() => {
    handle = openVaelDatabase(":memory:");
    const insertNode = handle.sqlite.prepare(
      `INSERT INTO nodes (id, name, transport, os, arch, status, created_at, updated_at)
       VALUES (?, ?, 'ws', 'linux', 'x64', 'online', 0, 0)`,
    );
    insertNode.run("node_a", "node-a");
    insertNode.run("node_b", "node-b");
    published = [];
    kicked = [];
    order = [];
    uow = new UnitOfWork(handle.sqlite, {
      logger: pino({ level: "silent" }),
      publish: (events) => {
        order.push("publish");
        published.push(events);
      },
      kickOutbox: (nodeIds) => {
        order.push("kick");
        kicked.push(nodeIds);
      },
    });
  });

  afterEach(() => {
    handle.close();
  });

  it("publishes events only after commit, after hooks, in insertion order", () => {
    const result = uow.run((tx) => {
      const a = tx.event({ type: "a", payload: {} });
      const b = tx.event({ type: "b", payload: { n: 1 } });
      tx.afterCommit(() => order.push("hook"));
      expect(published).toHaveLength(0);
      return [a.seq, b.seq];
    });
    expect(result[1]).toBeGreaterThan(result[0] ?? 0);
    expect(order).toEqual(["hook", "publish"]);
    expect(published[0]?.map((e) => e.type)).toEqual(["a", "b"]);
    expect(countRows("events")).toBe(2);
  });

  it("rolls back writes and skips every side effect when the unit throws", () => {
    expect(() =>
      uow.run((tx) => {
        tx.event({ type: "lost", payload: {} });
        tx.enqueue({ nodeId: "node_a", commandType: "cleanup_task", payload: {} });
        tx.afterCommit(() => order.push("hook"));
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(order).toEqual([]);
    expect(countRows("events")).toBe(0);
    expect(countRows("outbox_commands")).toBe(0);
    expect(uow.inTransaction).toBe(false);
  });

  it("joins nested units and discards only a failed nested unit's effects", () => {
    uow.run((tx) => {
      tx.event({ type: "outer", payload: {} });
      expect(() =>
        uow.run((inner) => {
          inner.event({ type: "inner-lost", payload: {} });
          inner.afterCommit(() => order.push("inner-hook"));
          throw new Error("nested");
        }),
      ).toThrow("nested");
      uow.run((inner) => {
        inner.event({ type: "inner-kept", payload: {} });
      });
    });
    expect(published).toHaveLength(1);
    expect(published[0]?.map((e) => e.type)).toEqual(["outer", "inner-kept"]);
    expect(order).toEqual(["publish"]);
    expect(countRows("events")).toBe(2);
  });

  it("enqueues outbox commands and kicks each node once after commit", () => {
    uow.run((tx) => {
      tx.enqueue({ nodeId: "node_a", commandType: "cleanup_task", payload: { x: 1 } });
      tx.enqueue({ nodeId: "node_b", commandType: "cleanup_task", payload: {} });
      tx.enqueue({ nodeId: "node_a", commandType: "cleanup_task", payload: {} });
    });
    expect(kicked).toEqual([["node_a", "node_b"]]);
    const rows = handle.sqlite
      .prepare("SELECT node_id, status, payload_json FROM outbox_commands ORDER BY created_at")
      .all() as Array<{ node_id: string; status: string; payload_json: string }>;
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.status === "pending")).toBe(true);
  });

  it("rejects async callbacks instead of committing half-done work", () => {
    expect(() =>
      uow.run(async (tx) => {
        tx.event({ type: "async", payload: {} });
      }),
    ).toThrow("synchronous");
    expect(countRows("events")).toBe(0);
    expect(published).toHaveLength(0);
  });

  it("exposes the open transaction only inside run", () => {
    expect(() => uow.requireTx()).toThrow("no transaction");
    uow.run(() => {
      expect(uow.inTransaction).toBe(true);
      uow.requireTx().event({ type: "via-require", payload: {} });
    });
    expect(published[0]?.[0]?.type).toBe("via-require");
  });
});
