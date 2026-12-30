import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TrashReaper } from "../src/trash-reaper.js";

describe("TrashReaper (O(1) rename + bounded async disposal)", () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-trash-reaper-"));
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("atomically moves a directory into .trash and removes it asynchronously", async () => {
    const reaped: string[] = [];
    const reaper = new TrashReaper(tmpRoot, {
      onReaped: ({ trashPath, error }) => {
        expect(error).toBeNull();
        reaped.push(trashPath);
      },
    });

    const targetDir = path.join(tmpRoot, "tasks", "tsk_big", "workspace");
    await mkdir(path.join(targetDir, "nested"), { recursive: true });
    await writeFile(path.join(targetDir, "nested", "a.txt"), "hello", "utf8");

    const res = await reaper.moveToTrash(targetDir, "ws-big");
    expect(res.trashed).toBe(true);
    expect(res.strategy).toBe("rename");
    expect(res.trashPath).toBeTruthy();
    // Original path disappears immediately after O(1) rename
    expect(existsSync(targetDir)).toBe(false);

    await reaper.drain();
    expect(reaper.getPendingCount()).toBe(0);
    expect(reaped).toEqual([res.trashPath]);
    expect(existsSync(res.trashPath ?? "")).toBe(false);
  });

  it("returns strategy='missing' cleanly when target does not exist", async () => {
    const reaper = new TrashReaper(tmpRoot);
    const res = await reaper.moveToTrash(path.join(tmpRoot, "does-not-exist"), "missing");
    expect(res).toEqual({ trashed: false, strategy: "missing", trashPath: null });
  });

  it("sweeps stale leftover entries from prior crashes in .trash/", async () => {
    const reaper = new TrashReaper(tmpRoot);
    const staleEntry = path.join(reaper.trashDir, "stale-leftover");
    await mkdir(staleEntry, { recursive: true });
    await writeFile(path.join(staleEntry, "old.txt"), "leftover", "utf8");

    const count = await reaper.sweepStaleTrash();
    expect(count).toBe(1);
    await reaper.drain();
    expect(existsSync(staleEntry)).toBe(false);
  });

  it("drains active workers on dispose() and refuses to enqueue new background removals", async () => {
    const reaper = new TrashReaper(tmpRoot);
    const targetDir = path.join(tmpRoot, "tasks", "tsk_dispose");
    await mkdir(targetDir, { recursive: true });
    await writeFile(path.join(targetDir, "file.txt"), "data", "utf8");

    const res = await reaper.moveToTrash(targetDir, "dispose-test");
    expect(res.trashed).toBe(true);
    await reaper.dispose();
    expect(reaper.getPendingCount()).toBe(0);

    const lateEntry = path.join(reaper.trashDir, "late-entry");
    await mkdir(lateEntry, { recursive: true });
    expect(await reaper.sweepStaleTrash()).toBe(0);
    expect(existsSync(lateEntry)).toBe(true);
  });
});
