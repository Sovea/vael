import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import type { ForkTaskResult, HubDrainStatus, TaskForkSummaryResult } from "@vael/shared";
import { afterEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { VaelServer } from "../src/server.js";

const execFileAsync = promisify(execFile);

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout.trim();
}

async function createSampleRepo(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  await git(["init", "-b", "main"], dir);
  await git(["config", "user.email", "test@vael.dev"], dir);
  await git(["config", "user.name", "Vael Test"], dir);
  await writeFile(path.join(dir, "README.md"), "# Sample\n", "utf8");
  await git(["add", "."], dir);
  await git(["commit", "-m", "initial commit"], dir);
}

function createGate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("Undo Send retraction, Summarize & Fork, and Hub Post-Turn Drain Restart", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("tracelessly retracts a freshly sent run before tool execution and rejects retracting once tools have run", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "vael-retract-"));
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }));

    const hold1 = createGate();
    const reached1 = createGate();
    const hold2 = createGate();
    const reached2 = createGate();
    let mode: "early" | "with_tool" = "early";

    const mockAdapter = new MockProviderAdapter();
    mockAdapter.setHandler(async (ctx) => {
      if (mode === "early") {
        await ctx.onEvent({ kind: "delta", channel: "assistant", text: "Starting..." });
        reached1.open();
        await hold1.promise;
        await ctx.onEvent({ kind: "finished", stopReason: "end_turn" });
      } else {
        await ctx.onEvent({
          kind: "tool_use",
          toolCallId: "t1",
          name: "bash",
          input: { cmd: "ls" },
        });
        await ctx.onEvent({
          kind: "tool_result",
          toolCallId: "t1",
          status: "completed",
          output: "ok",
        });
        reached2.open();
        await hold2.promise;
        await ctx.onEvent({ kind: "finished", stopReason: "end_turn" });
      }
    });

    const dataDir = path.join(tmpDir, "data");
    const localNode = new LocalInProcessNode({
      dataDir,
      mockAdapter,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
    });
    const cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    const server = new VaelServer(cp, {
      host: "127.0.0.1",
      port: 0,
      webDistDir: null,
      disableAutoUpdateCheck: true,
    });
    const bound = await server.start();
    cleanups.push(() => server.stop());

    const task = await cp.createTask({ title: "Undo Send Test", defaultAgentId: "mock" });

    // 1. Retracting an early live run cancels it and hides it cleanly from task.runs
    const run1 = await cp.startRun(task.id, {
      agentId: "mock",
      prompt: "oops typo message",
      cwdScope: ".",
      providerOptions: {},
    });
    await reached1.promise;

    const retractRes = await fetch(`${bound.url}/api/runs/${encodeURIComponent(run1.id)}/retract`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(retractRes.status).toBe(200);
    const retractJson = (await retractRes.json()) as { retracted: true; task: { runs: unknown[] } };
    expect(retractJson.retracted).toBe(true);
    expect(retractJson.task.runs).toHaveLength(0);
    expect(cp.getTask(task.id).runs).toHaveLength(0);
    hold1.open();

    // 2. Once a run has invoked tools, retracting MUST fail closed with 409 CONFLICT
    mode = "with_tool";
    const run2 = await cp.startRun(task.id, {
      agentId: "mock",
      prompt: "run shell tool",
      cwdScope: ".",
      providerOptions: {},
    });
    await reached2.promise;

    const rejectRes = await fetch(`${bound.url}/api/runs/${encodeURIComponent(run2.id)}/retract`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(rejectRes.status).toBe(409);
    hold2.open();
    await cp.waitForRun(run2.id);
    expect(cp.getTask(task.id).runs).toHaveLength(1);
  });

  it("summarizes a multi-turn task and forks it into a fresh task with inherited repo and optional source archive", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "vael-fork-task-"));
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }));

    const repoDir = path.join(tmpDir, "demo-repo");
    await createSampleRepo(repoDir);

    const mockAdapter = new MockProviderAdapter();
    mockAdapter.setHandler(async (ctx) => {
      await ctx.onEvent({
        kind: "delta",
        channel: "assistant",
        text: "Implemented storage compaction and verified tests pass.",
      });
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn" });
    });

    const dataDir = path.join(tmpDir, "data");
    const localNode = new LocalInProcessNode({
      dataDir,
      mockAdapter,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
    });
    const cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    const server = new VaelServer(cp, {
      host: "127.0.0.1",
      port: 0,
      webDistDir: null,
      disableAutoUpdateCheck: true,
    });
    const bound = await server.start();
    cleanups.push(() => server.stop());

    const repo = await cp.registerLocalOrRemoteRepo({ localPath: repoDir });
    const source = await cp.createTask({
      title: "Long Engineering Session",
      defaultAgentId: "mock",
      initialRepos: [{ repoRef: repo.slug, mountMode: "worktree" }],
    });

    const run = await cp.startRun(source.id, {
      agentId: "mock",
      prompt: "Optimize SQLite compaction",
      cwdScope: ".",
      providerOptions: {},
    });
    await cp.waitForRun(run.id);

    // 1. Preview fork summary (falls back cleanly to structured handoff when utility model is off)
    cp.updateSettings({ utilityModel: { mode: "off" } });
    const previewRes = await fetch(
      `${bound.url}/api/tasks/${encodeURIComponent(source.id)}/fork-summary`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
    );
    expect(previewRes.status).toBe(200);
    const { summary } = (await previewRes.json()) as { summary: TaskForkSummaryResult };
    expect(summary.sourceTaskId).toBe(source.id);
    expect(summary.suggestedTitle).toContain("Long Engineering Session");
    expect(summary.sourceRunCount).toBe(1);
    expect(summary.usedUtilityModel).toBe(false);
    expect(summary.summaryMd).toContain("Optimize SQLite compaction");
    expect(summary.mountedRepos).toHaveLength(1);

    // 2. Fork into a new task on a fresh branch and archive the original task
    const forkRes = await fetch(`${bound.url}/api/tasks/${encodeURIComponent(source.id)}/fork`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: "Continue Compaction Work",
        summaryMd: "## Next Steps\nShip Phase 4 UX improvements.",
        mountStrategy: "fresh_branch",
        archiveSource: true,
      }),
    });
    expect(forkRes.status).toBe(201);
    const forked = (await forkRes.json()) as ForkTaskResult;
    expect(forked.sourceTaskId).toBe(source.id);
    expect(forked.sourceArchived).toBe(true);
    expect(forked.task.title).toBe("Continue Compaction Work");
    expect(forked.task.specMd).toContain(source.id);
    expect(forked.task.specMd).toContain("Ship Phase 4 UX improvements.");
    expect(forked.mountedRepos).toEqual([repo.slug]);
    expect(cp.getTask(source.id).status).toBe("completed");
  });

  it("blocks new runs while Hub is draining, cancels cleanly, and triggers post-turn restart once active runs settle", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "vael-hub-drain-"));
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }));

    const hold = createGate();
    const reached = createGate();
    const mockAdapter = new MockProviderAdapter();
    mockAdapter.setHandler(async (ctx) => {
      await ctx.onEvent({ kind: "delta", channel: "assistant", text: "Working..." });
      reached.open();
      await hold.promise;
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn" });
    });

    const dataDir = path.join(tmpDir, "data");
    const localNode = new LocalInProcessNode({
      dataDir,
      mockAdapter,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
    });
    const cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    const restartEvents: Array<{ reason: string; targetVersion: string | null }> = [];
    cp.setHubDrainRestartHandler((info) => {
      restartEvents.push(info);
    });

    const server = new VaelServer(cp, {
      host: "127.0.0.1",
      port: 0,
      webDistDir: null,
      disableAutoUpdateCheck: true,
    });
    const bound = await server.start();
    cleanups.push(() => server.stop());

    const taskA = await cp.createTask({ title: "Active Turn", defaultAgentId: "mock" });
    const taskB = await cp.createTask({ title: "Blocked While Draining", defaultAgentId: "mock" });

    const runA = await cp.startRun(taskA.id, {
      agentId: "mock",
      prompt: "finish cleanly",
      cwdScope: ".",
      providerOptions: {},
    });
    await reached.promise;

    // 1. Schedule drain-restart while runA is active
    const drainRes = await fetch(`${bound.url}/api/system/drain-restart`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ waitForIdle: true }),
    });
    expect(drainRes.status).toBe(200);
    const { drain } = (await drainRes.json()) as { drain: HubDrainStatus };
    expect(drain.draining).toBe(true);
    expect(drain.activeRuns).toBe(1);
    expect(drain.pendingRestart?.reason).toBe("restart");
    expect(restartEvents).toHaveLength(0);

    // 2. New top-level runs are rejected with 409 CONFLICT while draining
    await expect(
      cp.startRun(taskB.id, {
        agentId: "mock",
        prompt: "should be blocked",
        cwdScope: ".",
        providerOptions: {},
      }),
    ).rejects.toThrow(/draining/i);

    // 3. Cancelling drain clears draining state and prevents restart
    const cancelRes = await fetch(`${bound.url}/api/system/drain-restart`, { method: "DELETE" });
    expect(cancelRes.status).toBe(200);
    const cancelledJson = (await cancelRes.json()) as { drain: HubDrainStatus };
    expect(cancelledJson.drain.draining).toBe(false);
    expect(cancelledJson.drain.pendingRestart).toBeNull();

    // 4. Re-schedule drain-restart, then let runA finish -> restart handler fires automatically!
    const drainRes2 = await fetch(`${bound.url}/api/system/drain-restart`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ waitForIdle: true }),
    });
    expect(drainRes2.status).toBe(200);
    expect(restartEvents).toHaveLength(0);

    hold.open();
    await cp.waitForRun(runA.id);
    await waitUntil(() => restartEvents.length === 1, 3_000);
    expect(restartEvents[0]).toEqual({ reason: "restart", targetVersion: null });
  });
});
