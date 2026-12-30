import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import type { NodePruneMergedBranchesResult, SystemStorageReport } from "@vael/shared";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { events, runToolBlobs, runTranscripts } from "../src/db/schema.js";
import { VaelServer } from "../src/server.js";

const execFileAsync = promisify(execFile);

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout.trim();
}

async function hasGitRef(cwd: string, ref: string): Promise<boolean> {
  try {
    await execFileAsync("git", ["show-ref", "--verify", "--quiet", ref], { cwd });
    return true;
  } catch {
    return false;
  }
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

describe("Storage compaction, cold transcripts, and safe branch pruning", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("migrates legacy uncompressed run_transcripts into hot+cold gzipped blobs and prunes settled tool events via compactDatabase", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "vael-storage-compact-"));
    cleanups.push(() =>
      rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
    );

    const mockAdapter = new MockProviderAdapter();
    const localNode = new LocalInProcessNode({
      dataDir: path.join(tmpDir, "data"),
      mockAdapter,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
    });
    const cp = new VaelControlPlane({
      dataDir: path.join(tmpDir, "data"),
      localNode,
      outboxPollIntervalMs: 60_000,
    });
    await cp.start();
    cleanups.push(() => cp.stopAsync());

    const task = await cp.createTask({ title: "Legacy Migration", defaultAgentId: "mock" });
    const run = await cp.startRun(task.id, {
      agentId: "mock",
      prompt: "run once",
      cwdScope: ".",
      providerOptions: {},
    });
    await cp.waitForRun(run.id);

    // Overwrite the run's transcript back into legacy uncompressed format and inject legacy tool events
    const hugeOutput = "LEGACY_BIG_TOOL_OUTPUT_".repeat(500);
    const legacyTranscript = JSON.stringify({
      assistantText: "Done",
      thoughtText: "",
      blocks: [
        {
          kind: "tool",
          tool: {
            id: "tc_legacy",
            name: "shell",
            status: "completed",
            input: { cmd: "cat huge.log" },
            output: hugeOutput,
          },
        },
        { kind: "text", text: "Done" },
      ],
    });
    cp.db.delete(runToolBlobs).where(eq(runToolBlobs.runId, run.id)).run();
    cp.db
      .update(runTranscripts)
      .set({ transcriptJson: legacyTranscript, compactBlob: null })
      .where(eq(runTranscripts.runId, run.id))
      .run();
    const now = Date.now();
    cp.db
      .insert(events)
      .values([
        {
          taskId: task.id,
          runId: run.id,
          type: "run.tool_use",
          payloadJson: JSON.stringify({ toolCallId: "tc_legacy", name: "shell" }),
          createdAt: now,
        },
        {
          taskId: task.id,
          runId: run.id,
          type: "run.tool_result",
          payloadJson: JSON.stringify({ toolCallId: "tc_legacy", output: "preview" }),
          createdAt: now,
        },
      ])
      .run();

    // Compact migrates legacy row -> hot compact_blob + cold run_tool_blobs & prunes settled tool events
    const compactResult = cp.compactDatabase({ forceVacuum: true });
    expect(compactResult.compactedTranscripts).toBe(1);
    expect(compactResult.prunedToolEvents).toBeGreaterThanOrEqual(2);
    expect(compactResult.vacuumed).toBe(true);

    const migratedHot = cp.db
      .select()
      .from(runTranscripts)
      .where(eq(runTranscripts.runId, run.id))
      .get();
    expect(migratedHot?.transcriptJson).toBe("");
    expect(migratedHot?.compactBlob).toBeTruthy();
    const hotJson = gunzipSync(migratedHot?.compactBlob as Buffer).toString("utf8");
    expect(hotJson).not.toContain(hugeOutput);

    const migratedCold = cp.db
      .select()
      .from(runToolBlobs)
      .where(eq(runToolBlobs.runId, run.id))
      .get();
    expect(migratedCold?.payloadGz).toBeTruthy();

    const remainingTypes = cp.listEvents({ runId: run.id, limit: 100 }).map((e) => e.type);
    expect(remainingTypes).not.toContain("run.tool_use");
    expect(remainingTypes).not.toContain("run.tool_result");

    // Full hydration still returns the exact untruncated output
    expect(cp.getRun(run.id).transcript?.tools[0]?.output).toBe(hugeOutput);
    expect(cp.getRunToolCall(run.id, "tc_legacy").output).toBe(hugeOutput);
  });

  it("prunes merged and squash-merged vael branches on archive while preserving unmerged branches", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "vael-branch-prune-"));
    cleanups.push(() =>
      rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
    );

    const repoDir = path.join(tmpDir, "demo-repo");
    await createSampleRepo(repoDir);

    const localNode = new LocalInProcessNode({
      dataDir: path.join(tmpDir, "data"),
      mockAdapter: new MockProviderAdapter(),
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
    });
    const cp = new VaelControlPlane({
      dataDir: path.join(tmpDir, "data"),
      localNode,
      outboxPollIntervalMs: 60_000,
    });
    await cp.start();
    cleanups.push(() => cp.stopAsync());

    const repo = await cp.registerLocalOrRemoteRepo({ localPath: repoDir });

    // 1. Standard merge into main -> pruned on archive
    const taskMerged = await cp.createTask({
      title: "Standard merged feature",
      defaultAgentId: "mock",
      initialRepos: [{ repoRef: repo.slug, mountMode: "worktree" }],
    });
    const mergedMount = taskMerged.mounts[0];
    if (!mergedMount) throw new Error("expected merged mount");
    await writeFile(path.join(mergedMount.worktreePath, "merged.txt"), "merged\n", "utf8");
    await git(["add", "merged.txt"], mergedMount.worktreePath);
    await git(["commit", "-m", "feat: merged"], mergedMount.worktreePath);
    await git(["merge", "--ff-only", mergedMount.branchName], repoDir);

    await cp.closeTask(taskMerged.id, { mode: "completed", deleteBranches: false, force: false });
    expect(await hasGitRef(repoDir, `refs/heads/${mergedMount.branchName}`)).toBe(false);

    // 2. Squash-merged into main (and main advances further) -> pruned on archive
    const taskSquashed = await cp.createTask({
      title: "Squash merged feature",
      defaultAgentId: "mock",
      initialRepos: [{ repoRef: repo.slug, mountMode: "worktree" }],
    });
    const squashedMount = taskSquashed.mounts[0];
    if (!squashedMount) throw new Error("expected squashed mount");
    await writeFile(path.join(squashedMount.worktreePath, "squash.txt"), "part 1\n", "utf8");
    await git(["add", "squash.txt"], squashedMount.worktreePath);
    await git(["commit", "-m", "wip 1"], squashedMount.worktreePath);
    await writeFile(
      path.join(squashedMount.worktreePath, "squash.txt"),
      "part 1\npart 2\n",
      "utf8",
    );
    await git(["add", "squash.txt"], squashedMount.worktreePath);
    await git(["commit", "-m", "wip 2"], squashedMount.worktreePath);

    // Simulate GitHub Squash & Merge + an unrelated later commit on main
    await git(["merge", "--squash", squashedMount.branchName], repoDir);
    await git(["commit", "-m", "feat: squash merged (#42)"], repoDir);
    await writeFile(path.join(repoDir, "later.txt"), "unrelated later commit\n", "utf8");
    await git(["add", "later.txt"], repoDir);
    await git(["commit", "-m", "chore: unrelated"], repoDir);

    await cp.closeTask(taskSquashed.id, { mode: "completed", deleteBranches: false, force: false });
    expect(await hasGitRef(repoDir, `refs/heads/${squashedMount.branchName}`)).toBe(false);

    // 3. Unmerged commits -> preserved on archive
    const taskUnmerged = await cp.createTask({
      title: "Unmerged feature",
      defaultAgentId: "mock",
      initialRepos: [{ repoRef: repo.slug, mountMode: "worktree" }],
    });
    const unmergedMount = taskUnmerged.mounts[0];
    if (!unmergedMount) throw new Error("expected unmerged mount");
    await writeFile(path.join(unmergedMount.worktreePath, "unmerged.txt"), "still wip\n", "utf8");
    await git(["add", "unmerged.txt"], unmergedMount.worktreePath);
    await git(["commit", "-m", "wip unmerged"], unmergedMount.worktreePath);

    await cp.closeTask(taskUnmerged.id, { mode: "completed", deleteBranches: false, force: false });
    expect(await hasGitRef(repoDir, `refs/heads/${unmergedMount.branchName}`)).toBe(true);

    // 4. Explicit branchCleanupPolicy: "keep" preserves even a merged branch
    const taskKeep = await cp.createTask({
      title: "Keep merged branch",
      defaultAgentId: "mock",
      initialRepos: [{ repoRef: repo.slug, mountMode: "worktree" }],
    });
    const keepMount = taskKeep.mounts[0];
    if (!keepMount) throw new Error("expected keep mount");
    await cp.closeTask(taskKeep.id, {
      mode: "completed",
      deleteBranches: false,
      branchCleanupPolicy: "keep",
      force: false,
    });
    expect(await hasGitRef(repoDir, `refs/heads/${keepMount.branchName}`)).toBe(true);
  });

  it("exposes multi-node storage observability, DB compaction, and one-click merged branch pruning over HTTP", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "vael-storage-http-"));
    cleanups.push(() =>
      rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }),
    );

    const repoDir = path.join(tmpDir, "demo-repo");
    await createSampleRepo(repoDir);

    const localNode = new LocalInProcessNode({
      dataDir: path.join(tmpDir, "data"),
      mockAdapter: new MockProviderAdapter(),
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
    });
    const cp = new VaelControlPlane({
      dataDir: path.join(tmpDir, "data"),
      localNode,
      outboxPollIntervalMs: 60_000,
    });
    const server = new VaelServer(cp, {
      host: "127.0.0.1",
      port: 0,
      webDistDir: null,
      disableAutoUpdateCheck: true,
    });
    const bound = await server.start();
    cleanups.push(() => server.stop());

    const repo = await cp.registerLocalOrRemoteRepo({ localPath: repoDir });

    // Create one stale merged vael/* branch (archived with policy=keep), one unmerged vael/* branch,
    // and one active worktree branch (which must NOT be pruned even though it has 0 commits ahead).
    const tMerged = await cp.createTask({
      title: "Stale merged",
      defaultAgentId: "mock",
      initialRepos: [{ repoRef: repo.slug, mountMode: "worktree" }],
    });
    const mergedBranch = tMerged.mounts[0]?.branchName ?? "";
    await cp.closeTask(tMerged.id, {
      mode: "completed",
      deleteBranches: false,
      branchCleanupPolicy: "keep",
      force: false,
    });

    const tUnmerged = await cp.createTask({
      title: "Stale unmerged",
      defaultAgentId: "mock",
      initialRepos: [{ repoRef: repo.slug, mountMode: "worktree" }],
    });
    const unmergedMount = tUnmerged.mounts[0];
    if (!unmergedMount) throw new Error("expected unmerged mount");
    await writeFile(path.join(unmergedMount.worktreePath, "keep.txt"), "unmerged\n", "utf8");
    await git(["add", "keep.txt"], unmergedMount.worktreePath);
    await git(["commit", "-m", "keep"], unmergedMount.worktreePath);
    await cp.closeTask(tUnmerged.id, { mode: "completed", deleteBranches: false, force: false });

    const tActive = await cp.createTask({
      title: "Active worktree",
      defaultAgentId: "mock",
      initialRepos: [{ repoRef: repo.slug, mountMode: "worktree" }],
    });
    const activeBranch = tActive.mounts[0]?.branchName ?? "";

    // Also create a user branch at main -> must never be touched
    await git(["branch", "feature/user-owned"], repoDir);

    // 1. GET /api/system/storage
    const storageRes = await fetch(`${bound.url}/api/system/storage`);
    expect(storageRes.status).toBe(200);
    const storageJson = (await storageRes.json()) as { storage: SystemStorageReport };
    expect(storageJson.storage.hub.dbBytes).toBeGreaterThan(0);
    expect(storageJson.storage.nodes).toHaveLength(1);
    const localReport = storageJson.storage.nodes[0];
    expect(localReport?.supported).toBe(true);
    const prunableNames = (localReport?.usage?.prunableMergedBranches ?? []).map(
      (b) => b.branchName,
    );
    expect(prunableNames).toContain(mergedBranch);
    expect(prunableNames).not.toContain(activeBranch);
    expect(prunableNames).not.toContain(unmergedMount.branchName);
    expect(localReport?.usage?.worktrees.some((w) => w.taskId === tActive.id && w.active)).toBe(
      true,
    );

    // 2. POST /api/nodes/:id/prune-merged-branches
    const pruneRes = await fetch(
      `${bound.url}/api/nodes/${encodeURIComponent(cp.localNodeId)}/prune-merged-branches`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
    );
    expect(pruneRes.status).toBe(200);
    const pruneJson = (await pruneRes.json()) as { result: NodePruneMergedBranchesResult };
    const deletedNames = pruneJson.result.deletedBranches.map((b) => b.branchName);
    expect(deletedNames).toContain(mergedBranch);
    expect(deletedNames).not.toContain(activeBranch);
    expect(deletedNames).not.toContain(unmergedMount.branchName);
    expect(pruneJson.result.preservedCount).toBeGreaterThanOrEqual(2);
    expect(await hasGitRef(repoDir, `refs/heads/${mergedBranch}`)).toBe(false);
    expect(await hasGitRef(repoDir, `refs/heads/${unmergedMount.branchName}`)).toBe(true);
    expect(await hasGitRef(repoDir, `refs/heads/${activeBranch}`)).toBe(true);
    expect(await hasGitRef(repoDir, "refs/heads/feature/user-owned")).toBe(true);

    // 3. POST /api/system/compact-db
    const compactRes = await fetch(`${bound.url}/api/system/compact-db`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ forceVacuum: true }),
    });
    expect(compactRes.status).toBe(200);
    const compactJson = (await compactRes.json()) as {
      result: { vacuumed: boolean };
      storage: SystemStorageReport;
    };
    expect(compactJson.result.vacuumed).toBe(true);
    expect(compactJson.storage.hub.dbBytes).toBeGreaterThan(0);
  });
});
