import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execGit, LocalInProcessNode, MockProviderAdapter, VaelNodeWsClient } from "@vael/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { VaelServer } from "../src/server.js";

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function initTempGitRepo(dir: string, files: Record<string, string>): Promise<void> {
  await mkdir(dir, { recursive: true });
  await execGit(["init", "-b", "main"], dir);
  await execGit(["config", "user.email", "test@vael.dev"], dir);
  await execGit(["config", "user.name", "Vael Test"], dir);
  await execGit(["config", "core.autocrlf", "false"], dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }
  await execGit(["add", "."], dir);
  await execGit(["commit", "-m", "initial commit"], dir);
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error("Timed out waiting for condition");
}

describe("Turn Checkpoints, Edit-from-here Rewind & Undo (Local + Remote WS)", () => {
  let tmpRoot: string;
  let dataDir: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-rewind-"));
    dataDir = path.join(tmpRoot, "vael-data");
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("captures pre-run Git checkpoints, previews diffs, rolls back edits/commits/untracked files while preserving gitignored files, and restores everything on Undo", async () => {
    const repoDir = path.join(tmpRoot, "repo-alpha");
    await initTempGitRepo(repoDir, {
      ".gitignore": "node_modules/\n",
      "src/app.ts": "export const version = 1;\n",
    });

    const observedForks: Array<{
      prompt: string;
      forkFromSessionId?: string | null;
      forkCursorId?: string | null;
      deltaContextMd?: string | null;
    }> = [];

    const mockAdapter = new MockProviderAdapter();
    let turnNum = 0;
    mockAdapter.setHandler(async (ctx) => {
      turnNum += 1;
      observedForks.push({
        prompt: ctx.request.prompt,
        forkFromSessionId: ctx.request.forkFromSessionId,
        forkCursorId: ctx.request.forkCursorId,
        deltaContextMd: ctx.request.deltaContextMd,
      });

      const worktreeAlpha = path.join(ctx.resolvedCwd, "repos", "repo-alpha");
      await ctx.onEvent({
        kind: "started",
        providerSessionId: ctx.request.forkFromSessionId
          ? "sess_forked_from_cursor"
          : "sess_primary",
        acpProtocolVersion: "1",
      });
      // Announce an ACP forkable turn cursor (just like codex-acp)
      await ctx.onEvent({
        kind: "cursor",
        cursorId: `before-turn:t_${turnNum}`,
        canFork: true,
      });

      if (turnNum === 1) {
        // Turn 1 edits app.ts + creates gitignored node_modules file
        await mkdir(path.join(worktreeAlpha, "node_modules", "pkg"), { recursive: true });
        await writeFile(
          path.join(worktreeAlpha, "node_modules", "pkg", "index.js"),
          "module.exports = 42;\n",
          "utf8",
        );
        await writeFile(
          path.join(worktreeAlpha, "src", "app.ts"),
          "export const version = 2;\n",
          "utf8",
        );
        await ctx.onEvent({
          kind: "finished",
          stopReason: "end_turn",
          summary: "Turn 1 updated app.ts to v2",
          providerSessionId: "sess_primary",
        });
        return;
      }

      if (turnNum === 2) {
        // Turn 2 commits a change AND leaves an untracked file on disk
        await writeFile(
          path.join(worktreeAlpha, "src", "app.ts"),
          "export const version = 3;\n",
          "utf8",
        );
        await execGit(["add", "src/app.ts"], worktreeAlpha);
        await execGit(
          [
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@vael.dev",
            "commit",
            "-m",
            "turn 2 commit",
          ],
          worktreeAlpha,
        );
        await writeFile(
          path.join(worktreeAlpha, "src", "extra.ts"),
          "export const extra = true;\n",
        );
        await ctx.onEvent({
          kind: "finished",
          stopReason: "end_turn",
          summary: "Turn 2 committed v3 and added extra.ts",
          providerSessionId: "sess_primary",
        });
        return;
      }

      await ctx.onEvent({
        kind: "finished",
        stopReason: "end_turn",
        summary: `Rewound turn executed: ${ctx.request.prompt}`,
        providerSessionId: ctx.request.forkFromSessionId
          ? "sess_forked_from_cursor"
          : "sess_primary",
      });
    });

    const cp = new VaelControlPlane({
      dataDir,
      localNode: new LocalInProcessNode({
        dataDir,
        registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
        mockAdapter,
        enableMockAgent: true,
      }),
      outboxPollIntervalMs: 60_000,
    });
    await cp.start();

    try {
      const repoAlpha = await cp.registerRepo({ localPath: repoDir, slug: "repo-alpha" });
      const task = await cp.createTask({ title: "Multi-repo time-travel test" });
      const mountAlpha = await cp.mountTaskRepo(task.id, { repoRef: repoAlpha.slug });

      // Turn 1
      const run1 = await cp.startRun(task.id, {
        agentId: "mock",
        model: "default",
        cwdScope: ".",
        prompt: "First turn: bump to v2",
        providerOptions: {},
        reuseSession: true,
      });
      await cp.waitForRun(run1.id);

      // Turn 2 (commits v3 + adds untracked extra.ts)
      const run2 = await cp.startRun(task.id, {
        agentId: "mock",
        model: "default",
        cwdScope: ".",
        prompt: "Second turn: bump to v3 and add extra.ts",
        providerOptions: {},
        reuseSession: true,
      });
      await cp.waitForRun(run2.id);

      const wt = mountAlpha.worktreePath;
      expect(await readFile(path.join(wt, "src", "app.ts"), "utf8")).toContain("version = 3");
      expect(await exists(path.join(wt, "src", "extra.ts"))).toBe(true);
      expect(await exists(path.join(wt, "node_modules", "pkg", "index.js"))).toBe(true);

      // Preview rewinding to Turn 2
      const preview = await cp.getRunRewindPreview(run2.id);
      expect(preview.turnNumber).toBe(2);
      expect(preview.supersededRunCount).toBe(1);
      expect(preview.hasCodeChanges).toBe(true);
      expect(preview.sessionMode).toBe("acp_fork");
      const alphaPreview = preview.repos.find((r) => r.mountSlug === "repo-alpha");
      expect(alphaPreview?.hasChanges).toBe(true);
      expect(alphaPreview?.headChanged).toBe(true);
      expect(alphaPreview?.changedFilesCount).toBeGreaterThanOrEqual(2);

      // Execute Rewind from Turn 2 with code rollback!
      const { rewind, run: replacementRun } = await cp.rewindFromRun(run2.id, {
        prompt: "Edited turn 2: stay on v2 cleanly",
        restoreCode: true,
      });
      await cp.waitForRun(replacementRun.id);

      expect(rewind.codeRestored).toBe(true);
      expect(rewind.sessionMode).toBe("acp_fork");
      expect(rewind.supersededCount).toBe(1);

      // Verify code was rolled back byte-for-byte to Turn 2 pre-run state (v2, no extra.ts, node_modules preserved!)
      expect(await readFile(path.join(wt, "src", "app.ts"), "utf8")).toContain("version = 2");
      expect(await exists(path.join(wt, "src", "extra.ts"))).toBe(false);
      expect(await exists(path.join(wt, "node_modules", "pkg", "index.js"))).toBe(true);

      // Verify ACP native fork cursor was passed cleanly to the node runtime
      const turn3Call = observedForks[2];
      expect(turn3Call?.forkFromSessionId).toBe("sess_primary");
      expect(turn3Call?.forkCursorId).toBe("before-turn:t_2");

      // Active task timeline hides old run2 and shows [run1, replacementRun] + active rewind marker
      const afterRewindTask = cp.getTask(task.id);
      expect(afterRewindTask.runs.map((r) => r.id)).toEqual([run1.id, replacementRun.id]);
      expect(afterRewindTask.rewinds).toHaveLength(1);
      expect(afterRewindTask.rewinds[0]?.id).toBe(rewind.id);

      // Now UNDO the rewind -> safety checkpoint brings back v3 + extra.ts + original [run1, run2]!
      const undone = await cp.undoRewind(rewind.id);
      expect(undone.rewind.undoneAt).not.toBeNull();
      expect(await readFile(path.join(wt, "src", "app.ts"), "utf8")).toContain("version = 3");
      expect(await exists(path.join(wt, "src", "extra.ts"))).toBe(true);
      expect(undone.task.runs.map((r) => r.id)).toEqual([run1.id, run2.id]);
      expect(undone.task.rewinds).toHaveLength(0);
    } finally {
      cp.stop();
    }
  });

  it("works over decoupled WS node and falls back to reconstructed prior context when agent has no ACP fork cursor", async () => {
    const wsDataDir = path.join(tmpRoot, "ws-node-data");
    const repoDir = path.join(tmpRoot, "ws-repo");
    await initTempGitRepo(repoDir, { "index.ts": "export const x = 'init';\n" });

    let capturedDelta: string | null = null;
    const wsMock = new MockProviderAdapter();
    let n = 0;
    wsMock.setHandler(async (ctx) => {
      n += 1;
      if (n === 3) {
        capturedDelta = ctx.request.deltaContextMd;
      }
      await ctx.onEvent({
        kind: "started",
        providerSessionId: `sess_ws_${n}`,
        acpProtocolVersion: "1",
      });
      await ctx.onEvent({
        kind: "finished",
        stopReason: "end_turn",
        summary: `WS turn ${n} reply`,
        providerSessionId: `sess_ws_${n}`,
      });
    });

    const cp = new VaelControlPlane({
      dataDir,
      disableLocalNode: true,
      enableMockAgent: true,
      outboxPollIntervalMs: 60_000,
    });
    await cp.start();
    const server = new VaelServer(cp, { host: "127.0.0.1", port: 0, webDistDir: null });
    const listening = await server.start();

    const wsClient = new VaelNodeWsClient({
      hubWsUrl: listening.wsUrl.replace("/ws/client", "/ws/node"),
      nodeId: "node_local",
      name: "ws-node",
      dataDir: wsDataDir,
      autoReconnect: false,
      enableMockAgent: true,
      mockAdapter: wsMock,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
    });

    try {
      await wsClient.connect();
      await waitUntil(() =>
        cp.listNodes().some((node) => node.id === "node_local" && node.status === "online"),
      );

      await cp.registerRepo({ localPath: repoDir, slug: "ws-repo", nodeId: "node_local" });
      const task = await cp.createTask({
        title: "WS context replay rewind test",
        preferredNodeId: "node_local",
      });
      await cp.mountTaskRepo(task.id, { repoRef: "ws-repo" });

      const r1 = await cp.startRun(task.id, {
        nodeId: "node_local",
        agentId: "mock",
        model: "default",
        cwdScope: ".",
        prompt: "Turn 1 instruction",
        providerOptions: {},
        reuseSession: true,
      });
      await cp.waitForRun(r1.id);

      const r2 = await cp.startRun(task.id, {
        nodeId: "node_local",
        agentId: "mock",
        model: "default",
        cwdScope: ".",
        prompt: "Turn 2 wrong instruction",
        providerOptions: {},
        reuseSession: true,
      });
      await cp.waitForRun(r2.id);

      // Rewind to Turn 2 via HTTP API (no cursor was emitted -> context_replay fallback!)
      const previewRes = await fetch(`${listening.url}/api/runs/${r2.id}/rewind-preview`);
      expect(previewRes.status).toBe(200);
      const { preview } = (await previewRes.json()) as {
        preview: { sessionMode: string; turnNumber: number; hasCodeChanges: boolean };
      };
      expect(preview.sessionMode).toBe("context_replay");
      expect(preview.turnNumber).toBe(2);
      expect(preview.hasCodeChanges).toBe(false);

      const rewindRes = await fetch(`${listening.url}/api/runs/${r2.id}/rewind`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "Turn 2 corrected instruction", restoreCode: false }),
      });
      expect(rewindRes.status).toBe(201);
      const { run: r2Fixed } = (await rewindRes.json()) as { run: { id: string } };
      await cp.waitForRun(r2Fixed.id);

      // Verify prior Turn 1 context was cleanly reconstructed & injected into fresh session
      expect(capturedDelta).toContain("Turn 1 instruction");
      expect(capturedDelta).toContain("WS turn 1 reply");
      expect(capturedDelta).not.toContain("Turn 2 wrong instruction");

      // Send a newer Turn 3 after the rewind -> Undo on the earlier rewind must now be blocked!
      const r3 = await cp.startRun(task.id, {
        nodeId: "node_local",
        agentId: "mock",
        model: "default",
        cwdScope: ".",
        prompt: "Turn 3 continuation",
        providerOptions: {},
        reuseSession: true,
      });
      await cp.waitForRun(r3.id);

      const latestTask = cp.getTask(task.id);
      const rwId = latestTask.rewinds[0]?.id;
      expect(rwId).toBeTruthy();

      const undoPreviewRes = await fetch(`${listening.url}/api/rewinds/${rwId}/undo-preview`);
      expect(undoPreviewRes.status).toBe(200);
      const undoPreviewBody = (await undoPreviewRes.json()) as {
        preview: { canUndo: boolean; reason: string | null };
      };
      expect(undoPreviewBody.preview.canUndo).toBe(false);
      expect(undoPreviewBody.preview.reason).toMatch(/newer turns/i);

      const undoRes = await fetch(`${listening.url}/api/rewinds/${rwId}/undo`, { method: "POST" });
      expect(undoRes.status).toBe(409);
    } finally {
      await wsClient.disconnect();
      await server.stop();
      cp.stop();
    }
  });

  it("restores pre-rewind safety snapshot on undo even when rewind had restoreCode=false if replacement run edited files", async () => {
    const repoDir = path.join(tmpRoot, "sync-repo");
    await initTempGitRepo(repoDir, { "app.txt": "before-rewind\n" });

    let wt = "";
    const mock = new MockProviderAdapter();
    mock.setHandler(async (ctx) => {
      await ctx.onEvent({ kind: "started", providerSessionId: "sess_sync" });
      if (ctx.request.prompt.includes("edited-turn") && wt) {
        await writeFile(path.join(wt, "app.txt"), "edited-by-replacement\n", "utf8");
      }
      await ctx.onEvent({
        kind: "finished",
        stopReason: "end_turn",
        summary: `done: ${ctx.request.prompt}`,
        providerSessionId: "sess_sync",
      });
    });

    const cp = new VaelControlPlane({
      dataDir,
      localNode: new LocalInProcessNode({
        dataDir,
        registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
        mockAdapter: mock,
        enableMockAgent: true,
      }),
      outboxPollIntervalMs: 60_000,
    });
    await cp.start();

    try {
      await cp.registerRepo({ localPath: repoDir, slug: "sync-repo", nodeId: cp.localNodeId });
      const task = await cp.createTask({ title: "Undo code sync test" });
      const mount = await cp.mountTaskRepo(task.id, { repoRef: "sync-repo" });
      wt = mount.worktreePath;

      const r1 = await cp.startRun(task.id, {
        nodeId: cp.localNodeId,
        agentId: "mock",
        model: "default",
        cwdScope: ".",
        prompt: "initial-turn",
        providerOptions: {},
        reuseSession: true,
      });
      await cp.waitForRun(r1.id);

      const { rewind, run: r1Replacement } = await cp.rewindFromRun(r1.id, {
        prompt: "edited-turn",
        restoreCode: false,
      });
      await cp.waitForRun(r1Replacement.id);

      // Replacement run modified app.txt even though rewind itself did not restore code
      expect(await readFile(path.join(wt, "app.txt"), "utf8")).toBe("edited-by-replacement\n");

      const undoPreview = await cp.getUndoRewindPreview(rewind.id);
      expect(undoPreview.canUndo).toBe(true);
      expect(undoPreview.hasCodeChanges).toBe(true);
      expect(undoPreview.repos.find((r) => r.mountSlug === "sync-repo")?.changedFilesCount).toBe(1);

      // Undoing restores both the original conversation and the pre-rewind file content
      const undone = await cp.undoRewind(rewind.id);
      expect(undone.task.runs.map((r) => r.id)).toEqual([r1.id]);
      expect(await readFile(path.join(wt, "app.txt"), "utf8")).toBe("before-rewind\n");
    } finally {
      cp.stop();
    }
  });

  it("reuses rewind safety/target snapshot as replacement pre_run checkpoint without redundant node capture", async () => {
    const repoDir = path.join(tmpRoot, "reuse-ckpt-repo");
    await initTempGitRepo(repoDir, { "app.txt": "v1\n" });

    const mock = new MockProviderAdapter();
    mock.setHandler(async (ctx) => {
      await ctx.onEvent({ kind: "started", providerSessionId: "sess_ckpt" });
      await ctx.onEvent({
        kind: "finished",
        stopReason: "end_turn",
        summary: `done: ${ctx.request.prompt}`,
        providerSessionId: "sess_ckpt",
      });
    });

    const localNode = new LocalInProcessNode({
      dataDir,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
      mockAdapter: mock,
      enableMockAgent: true,
    });
    const origCapture = localNode.captureCheckpoint.bind(localNode);
    let captureCalls = 0;
    localNode.captureCheckpoint = async (req) => {
      captureCalls += 1;
      return origCapture(req);
    };

    const cp = new VaelControlPlane({
      dataDir,
      localNode,
      outboxPollIntervalMs: 60_000,
    });
    await cp.start();

    try {
      await cp.registerRepo({
        localPath: repoDir,
        slug: "reuse-ckpt-repo",
        nodeId: cp.localNodeId,
      });
      const task = await cp.createTask({ title: "Reuse checkpoint test" });
      await cp.mountTaskRepo(task.id, { repoRef: "reuse-ckpt-repo" });

      const r1 = await cp.startRun(task.id, {
        nodeId: cp.localNodeId,
        agentId: "mock",
        model: "default",
        cwdScope: ".",
        prompt: "turn 1",
        providerOptions: {},
        reuseSession: true,
      });
      await cp.waitForRun(r1.id);
      expect(captureCalls).toBe(1);

      // Rewind with restoreCode=false: only pre_rewind should capture; replacement run must reuse it
      captureCalls = 0;
      const { run: r1EditA } = await cp.rewindFromRun(r1.id, {
        prompt: "turn 1 edited A",
        restoreCode: false,
      });
      await cp.waitForRun(r1EditA.id);
      expect(captureCalls).toBe(1);

      // Verify replacement run still got its own pre_run checkpoint row
      const preRunRow = cp.sqlite
        .prepare("SELECT id FROM run_checkpoints WHERE run_id = ? AND kind = 'pre_run'")
        .get(r1EditA.id) as { id: string } | undefined;
      expect(preRunRow?.id).toBeTruthy();

      // Rewind with restoreCode=true: again only pre_rewind captures; replacement run reuses restored snapshot
      captureCalls = 0;
      const { run: r1EditB } = await cp.rewindFromRun(r1EditA.id, {
        prompt: "turn 1 edited B",
        restoreCode: true,
      });
      await cp.waitForRun(r1EditB.id);
      expect(captureCalls).toBe(1);
    } finally {
      cp.stop();
    }
  });

  it("unblocks cancel_run during slow captureCheckpoint, preserves warm ACP session on rewind, and skips spurious title refinement", async () => {
    const repoDir = path.join(tmpRoot, "stop-rewind-repo");
    await initTempGitRepo(repoDir, { "main.ts": "export const n = 1;\n" });

    const observedCalls: Array<{
      prompt: string;
      resumeProviderSessionId: string | null;
      deltaContextMd: string | null;
    }> = [];
    const mock = new MockProviderAdapter();
    mock.setHandler(async (ctx) => {
      observedCalls.push({
        prompt: ctx.request.prompt,
        resumeProviderSessionId: ctx.request.resumeProviderSessionId,
        deltaContextMd: ctx.request.deltaContextMd,
      });
      await ctx.onEvent({ kind: "started", providerSessionId: "sess_warm_1" });
      await ctx.onEvent({
        kind: "finished",
        stopReason: "end_turn",
        summary: `Reply to ${ctx.request.prompt}`,
        providerSessionId: "sess_warm_1",
      });
    });

    const localNode = new LocalInProcessNode({
      dataDir,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
      mockAdapter: mock,
      enableMockAgent: true,
    });

    const origCapture = localNode.captureCheckpoint.bind(localNode);
    let captureCount = 0;
    let enteredTurn2Capture: () => void = () => {};
    const turn2CaptureEntered = new Promise<void>((resolve) => {
      enteredTurn2Capture = resolve;
    });
    let releaseTurn2Capture: () => void = () => {};
    const turn2CaptureGate = new Promise<void>((resolve) => {
      releaseTurn2Capture = resolve;
    });
    localNode.captureCheckpoint = async (req) => {
      captureCount += 1;
      if (captureCount === 2) {
        enteredTurn2Capture();
        await turn2CaptureGate;
      }
      return origCapture(req);
    };

    const titleCompletePrompts: string[] = [];
    localNode.completeText = async (req) => {
      titleCompletePrompts.push(req.prompt);
      if (req.prompt.includes("Review whether the current title")) {
        return { text: '{"action":"keep"}', agentId: "mock", model: "default" };
      }
      return { text: '{"title":"Initial settled task title"}', agentId: "mock", model: "default" };
    };

    const cp = new VaelControlPlane({
      dataDir,
      localNode,
      outboxPollIntervalMs: 60_000,
    });
    await cp.start();
    cp.configureAgent("mock", {
      enabled: true,
      defaultModel: "default",
    });
    await cp.probeAgent("mock");

    try {
      await cp.registerRepo({
        localPath: repoDir,
        slug: "stop-rewind-repo",
        nodeId: cp.localNodeId,
      });
      const task = await cp.createTask({ title: "Initial settled task title" });
      await cp.mountTaskRepo(task.id, { repoRef: "stop-rewind-repo" });

      // Turn 1 completes and establishes a warm provider session (without ACP fork cursor)
      const r1 = await cp.startRun(task.id, {
        nodeId: cp.localNodeId,
        agentId: "mock",
        model: "default",
        cwdScope: ".",
        prompt: "Turn 1 completed prompt",
        providerOptions: {},
        reuseSession: true,
      });
      await cp.waitForRun(r1.id);
      expect(observedCalls).toHaveLength(1);

      // Transition the task to an auto-managed title with Turn 1's real origin hash so a
      // spurious rewind refinement check would fire if unguarded.
      await cp.regenerateTaskTitle(task.id);
      titleCompletePrompts.length = 0;

      // Start Turn 2: blocks inside captureCheckpoint before dispatch claim
      const startTurn2Promise = cp.startRun(task.id, {
        nodeId: cp.localNodeId,
        agentId: "mock",
        model: "default",
        cwdScope: ".",
        prompt: "Turn 2 typo prompt",
        providerOptions: {},
        reuseSession: true,
      });
      await turn2CaptureEntered;

      const turn2Row = cp.sqlite
        .prepare(
          "SELECT id FROM runs WHERE task_id = ? AND id != ? ORDER BY created_at DESC LIMIT 1",
        )
        .get(task.id, r1.id) as { id: string } | undefined;
      expect(turn2Row?.id).toBeTruthy();
      const turn2Id = turn2Row?.id ?? "";

      // Stop Turn 2 WHILE captureCheckpoint is still blocked: cancel_run must NOT wait behind start_run!
      const cancelled = await cp.cancelRun(turn2Id);
      expect(cancelled.status).toBe("cancelled");
      const cancelCmd = cp.sqlite
        .prepare(
          "SELECT status FROM outbox_commands WHERE run_id = ? AND command_type = 'cancel_run'",
        )
        .get(turn2Id) as { status: string } | undefined;
      expect(cancelCmd?.status).toBe("acked");

      // Release Turn 2's checkpoint now; it must abort without dispatching or persisting a stale checkpoint
      releaseTurn2Capture();
      await startTurn2Promise;

      expect(observedCalls).toHaveLength(1);
      const staleCkpt = cp.sqlite
        .prepare("SELECT id FROM run_checkpoints WHERE run_id = ? AND kind = 'pre_run'")
        .get(turn2Id) as { id: string } | undefined;
      expect(staleCkpt).toBeUndefined();
      const dispatchedRow = cp.sqlite
        .prepare("SELECT dispatched_at FROM runs WHERE id = ?")
        .get(turn2Id) as { dispatched_at: number | null } | undefined;
      expect(dispatchedRow?.dispatched_at).toBeNull();

      // Rewind preview must recognize untouched warm session
      const preview = await cp.getRunRewindPreview(turn2Id);
      expect(preview.sessionMode).toBe("session_reuse");

      // Rewind Turn 2 -> keeps warm ACP session (no cold context_replay), zero deltaContextMd, no title refinement
      const { rewind, run: r2Fixed } = await cp.rewindFromRun(turn2Id, {
        prompt: "Turn 2 fixed prompt",
        restoreCode: false,
      });
      await cp.waitForRun(r2Fixed.id);

      expect(rewind.sessionMode).toBe("session_reuse");
      expect(observedCalls).toHaveLength(2);
      expect(observedCalls[1]?.resumeProviderSessionId).toBe("sess_warm_1");
      expect(observedCalls[1]?.deltaContextMd).toBeNull();

      // Give detached title calibration microtasks a moment: rewinding the unsettled cancelled
      // Turn 2 must NOT have triggered a spurious rewind call (only Turn 2 settling within the
      // 2-turn origin window runs a single calibration check with Turn 2's settled outcome).
      await new Promise((r) => setTimeout(r, 80));
      expect(titleCompletePrompts).toHaveLength(1);
      expect(titleCompletePrompts[0]).toContain("Turn 2: User: Turn 2 fixed prompt");
      expect(titleCompletePrompts[0]).toContain("Reply to Turn 2 fixed prompt");
    } finally {
      cp.stop();
    }
  });
});
