import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execGit, LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import { BRAND } from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";

async function initTempGitRepo(dir: string, files: Record<string, string>) {
  await mkdir(dir, { recursive: true });
  await execGit(["init", "-b", "main"], dir);
  await execGit(["config", "user.email", "test@vael.dev"], dir);
  await execGit(["config", "user.name", "Vael Test"], dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
  }
  await execGit(["add", "."], dir);
  await execGit(["commit", "-m", "initial commit"], dir);
}

describe("Direct local checkout mount mode with automatic worktree fallback", () => {
  let tmpRoot: string;
  let dataDir: string;
  let repoDir: string;
  let cp: VaelControlPlane;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-direct-mode-"));
    dataDir = path.join(tmpRoot, "vael-data");
    repoDir = path.join(tmpRoot, "dev", "my-app");
    await initTempGitRepo(repoDir, {
      "README.md": "# my-app\n",
      "AGENTS.md": "Always keep tests fast.\n",
    });

    const localNode = new LocalInProcessNode({
      dataDir,
      mockAdapter: new MockProviderAdapter(),
      registryUrl: "http://127.0.0.1:1/unreachable",
    });
    cp = new VaelControlPlane({
      dataDir,
      localNode,
      outboxPollIntervalMs: 60_000,
    });
    await cp.start();
  });

  afterEach(async () => {
    await cp.stopAsync();
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("defaults to direct local mode, auto-falls back to worktree on conflict, and rejects explicit direct conflicts", async () => {
    expect(cp.getSettings().defaultMountMode).toBe("direct");

    const repo = cp.registerRepo({ localPath: repoDir, slug: "my-app" });

    // Task 1 mounts in default mode -> gets direct local mount
    const task1 = await cp.createTask({ title: "Primary local task" });
    const res1 = await cp.mountTaskRepoDetailed(task1.id, {
      repoRef: repo.id,
      fetchRemote: false,
    });
    expect(res1.mount.mountMode).toBe("direct");
    expect(res1.mount.branchName).toBe("main");
    expect(res1.mountModeFallbackReason).toBeUndefined();
    expect((await lstat(res1.mount.worktreePath)).isSymbolicLink()).toBe(true);
    expect(await realpath(res1.mount.worktreePath)).toBe(await realpath(repoDir));

    // listRepoRefs must NOT hijack 'main' as an active_task worktree branch
    const refs = await cp.listRepoRefs(repo.id, { fetchRemote: false });
    const mainRef = refs.refs.find((r) => r.ref === "main");
    expect(mainRef?.kind).not.toBe("active_task");

    // Task 2 mounts in default mode while Task 1 holds local checkout -> auto-falls back to worktree
    const task2 = await cp.createTask({ title: "Parallel task" });
    const res2 = await cp.mountTaskRepoDetailed(task2.id, {
      repoRef: repo.id,
      fetchRemote: false,
    });
    expect(res2.mount.mountMode).toBe("worktree");
    expect(res2.mountModeFallbackReason).toBe("local_mount_in_use");
    expect(res2.mount.branchName).toContain(`${BRAND.branchPrefix}/`);
    expect((await lstat(res2.mount.worktreePath)).isSymbolicLink()).toBe(false);

    // Task 3 explicitly requests direct mode while Task 1 holds it -> fails clearly with CONFLICT
    const task3 = await cp.createTask({ title: "Explicit direct conflict" });
    await expect(
      cp.mountTaskRepoDetailed(task3.id, {
        repoRef: repo.id,
        mountMode: "direct",
        fetchRemote: false,
      }),
    ).rejects.toThrow(/Primary local task/);

    // Once Task 1 closes, Task 3 can claim the direct mount cleanly
    await writeFile(path.join(repoDir, "dirty-local.txt"), "keep me\n", "utf8");
    await cp.closeTask(task1.id, { mode: "completed", deleteBranches: false });
    expect(await readFile(path.join(repoDir, "dirty-local.txt"), "utf8")).toBe("keep me\n");

    const res3 = await cp.mountTaskRepoDetailed(task3.id, {
      repoRef: repo.id,
      mountMode: "direct",
      fetchRemote: false,
    });
    expect(res3.mount.mountMode).toBe("direct");

    // Killing Task 3 with deleteBranches=true must NEVER touch local files or branch
    await cp.closeTask(task3.id, { mode: "killed", deleteBranches: true });
    expect(await readFile(path.join(repoDir, "dirty-local.txt"), "utf8")).toBe("keep me\n");
    const branchCheck = await execGit(["rev-parse", "--verify", "refs/heads/main"], repoDir);
    expect(branchCheck.stdout.length).toBeGreaterThan(0);
  });

  it("handles concurrent default mounts safely so only one task gets direct and the other falls back to worktree", async () => {
    const repo = cp.registerRepo({ localPath: repoDir, slug: "my-app" });
    const [t1, t2] = await Promise.all([
      cp.createTask({ title: "Concurrent A" }),
      cp.createTask({ title: "Concurrent B" }),
    ]);

    const [m1, m2] = await Promise.all([
      cp.mountTaskRepoDetailed(t1.id, { repoRef: repo.id, fetchRemote: false }),
      cp.mountTaskRepoDetailed(t2.id, { repoRef: repo.id, fetchRemote: false }),
    ]);

    const modes = [m1.mount.mountMode, m2.mount.mountMode].sort();
    expect(modes).toEqual(["direct", "worktree"]);
    const fallback = [m1, m2].find((m) => m.mount.mountMode === "worktree");
    expect(fallback?.mountModeFallbackReason).toBe("local_mount_in_use");
  });

  it("auto-falls back to worktree for custom baseRef, bare-pool repos, and settings=worktree, and rejects retarget on direct", async () => {
    const repo = cp.registerRepo({ localPath: repoDir, slug: "my-app" });

    // Custom baseRef implies worktree in default mode
    const taskBase = await cp.createTask({ title: "Custom base task" });
    const baseRes = await cp.mountTaskRepoDetailed(taskBase.id, {
      repoRef: repo.id,
      baseRef: "main",
      fetchRemote: false,
    });
    expect(baseRes.mount.mountMode).toBe("worktree");
    expect(baseRes.mountModeFallbackReason).toBe("custom_base_ref");

    // Direct mount rejects retargetTaskMount with CONFLICT
    const taskDirect = await cp.createTask({ title: "Direct retarget guard" });
    const directRes = await cp.mountTaskRepoDetailed(taskDirect.id, {
      repoRef: repo.id,
      fetchRemote: false,
    });
    expect(directRes.mount.mountMode).toBe("direct");
    await expect(
      cp.retargetTaskMount(taskDirect.id, directRes.mount.mountSlug, { baseRef: "main" }),
    ).rejects.toThrow(/local directory mount/i);

    // Switching global defaultMountMode to 'worktree' forces worktrees by default
    cp.updateSettings({ defaultMountMode: "worktree" });
    const taskWtPref = await cp.createTask({ title: "Worktree preference" });
    const wtRes = await cp.mountTaskRepoDetailed(taskWtPref.id, {
      repoRef: repo.id,
      fetchRemote: false,
    });
    expect(wtRes.mount.mountMode).toBe("worktree");
    expect(wtRes.mountModeFallbackReason).toBeUndefined();

    // Remote-only bare-pool repo auto-falls back to worktree even when defaultMountMode='direct'
    cp.updateSettings({ defaultMountMode: "direct" });
    const bareRemote = path.join(tmpRoot, "remotes", "remote-only.git");
    await mkdir(path.dirname(bareRemote), { recursive: true });
    await execGit(["clone", "--bare", repoDir, bareRemote], tmpRoot);
    const remoteRepo = cp.registerRepo({ remoteUrl: bareRemote, slug: "remote-only" });
    const taskRemote = await cp.createTask({ title: "Bare pool fallback" });
    const remoteRes = await cp.mountTaskRepoDetailed(taskRemote.id, {
      repoRef: remoteRepo.id,
      fetchRemote: false,
    });
    expect(remoteRes.mount.mountMode).toBe("worktree");
    expect(remoteRes.mountModeFallbackReason).toBe("no_local_checkout");
  });

  it("auto-falls back when target node lacks mounts.direct.v1 capability and rejects explicit direct mount", async () => {
    const legacyNode = new LocalInProcessNode({
      nodeId: "node_legacy_cap",
      name: "legacy-node",
      dataDir: path.join(tmpRoot, "legacy-data"),
      capabilities: ["terminal.pty.v1"],
      registryUrl: "http://127.0.0.1:1/unreachable",
    });
    cp.registerNodeExecutor(legacyNode);
    const repo = cp.registerRepo({
      localPath: repoDir,
      slug: "legacy-app",
      nodeId: "node_legacy_cap",
    });

    const t1 = await cp.createTask({
      title: "Legacy fallback",
      preferredNodeId: "node_legacy_cap",
    });
    const res1 = await cp.mountTaskRepoDetailed(t1.id, {
      repoRef: repo.id,
      nodeId: "node_legacy_cap",
      fetchRemote: false,
    });
    expect(res1.mount.mountMode).toBe("worktree");
    expect(res1.mountModeFallbackReason).toBe("node_unsupported");

    const t2 = await cp.createTask({
      title: "Legacy explicit",
      preferredNodeId: "node_legacy_cap",
    });
    await expect(
      cp.mountTaskRepoDetailed(t2.id, {
        repoRef: repo.id,
        nodeId: "node_legacy_cap",
        mountMode: "direct",
        fetchRemote: false,
      }),
    ).rejects.toThrow(/does not support direct local directory mounts/i);
  });
});
