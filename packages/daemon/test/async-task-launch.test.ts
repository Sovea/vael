import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import type { VaelEvent } from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";

const execFileAsync = promisify(execFile);

async function initTempGitRepo(repoDir: string, files: Record<string, string>): Promise<void> {
  await execFileAsync("git", ["init", "-b", "main", repoDir]);
  await execFileAsync("git", ["config", "user.email", "test@vael.dev"], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.name", "Vael Test"], { cwd: repoDir });
  for (const [rel, content] of Object.entries(files)) {
    await writeFile(path.join(repoDir, rel), content, "utf8");
  }
  await execFileAsync("git", ["add", "."], { cwd: repoDir });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir });
}

describe("Async task launch (atomic admission + background provisioning)", () => {
  let tmpRoot: string;
  let dataDir: string;
  let mockAdapter: MockProviderAdapter;
  let localNode: LocalInProcessNode;
  let cp: VaelControlPlane;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-async-launch-"));
    dataDir = path.join(tmpRoot, "vael-data");
    mockAdapter = new MockProviderAdapter();
    localNode = new LocalInProcessNode({
      dataDir,
      mockAdapter,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
    });
    cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    await cp.start();
  });

  afterEach(async () => {
    cp.stop();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("returns immediately before slow remote repo mount finishes, emits task.created with the queued run, and avoids duplicate workspace RPCs", async () => {
    const repoDir = path.join(tmpRoot, "slow-repo");
    await initTempGitRepo(repoDir, { "README.md": "# slow repo\n" });
    cp.registerRepo({ localPath: repoDir, slug: "slow-repo" });

    // Gate mountRepo behind a deferred promise to simulate a slow remote node.
    let releaseMount!: () => void;
    const mountGate = new Promise<void>((resolve) => {
      releaseMount = resolve;
    });
    let mountStarted = false;
    let ensureWorkspaceCalls = 0;

    const origEnsure = localNode.ensureTaskWorkspace.bind(localNode);
    localNode.ensureTaskWorkspace = async (input) => {
      ensureWorkspaceCalls += 1;
      return origEnsure(input);
    };

    const origMount = localNode.mountRepo.bind(localNode);
    localNode.mountRepo = async (input) => {
      mountStarted = true;
      await mountGate;
      return origMount(input);
    };

    const observedEvents: Array<{ event: VaelEvent; snapshot: VaelEvent["snapshot"] }> = [];
    const unsubscribe = cp.subscribe((ev) => {
      observedEvents.push({ event: ev, snapshot: cp.getClientEventSnapshot(ev) });
    });

    try {
      const created = await cp.createTask({
        prompt: "Inspect slow-repo architecture",
        initialRepos: [{ repoRef: "slow-repo", fetchRemote: false }],
        autoStart: true,
        asyncStart: true,
        defaultAgentId: "mock",
        clientRequestId: "req_fast_1",
      });

      // Returned before mountRepo finished — zero remote RPC wait on the HTTP path.
      expect(created.status).toBe("active");
      expect(created.mounts).toHaveLength(0);
      expect(created.runs).toHaveLength(1);
      const leadRun = created.runs[0];
      expect(leadRun?.status).toBe("queued");

      // The `task.created` broadcast snapshot already carries the queued run (never flashes Idle).
      const createdEvent = observedEvents.find((e) => e.event.type === "task.created");
      expect(createdEvent?.event.payload.clientRequestId).toBe("req_fast_1");
      expect(createdEvent?.snapshot?.task?.runs).toHaveLength(1);
      expect(createdEvent?.snapshot?.task?.runs[0]?.status).toBe("queued");

      // Summary query also includes queued runs.
      const summary = cp.getTask(created.id, { summary: true });
      expect(summary.runs.some((r) => r.id === leadRun?.id && r.status === "queued")).toBe(true);

      // Release the simulated remote mount and wait for the run to complete.
      releaseMount();
      expect(leadRun).toBeDefined();
      if (!leadRun) return;
      const settled = await cp.waitForRun(leadRun.id, 10_000);
      expect(mountStarted).toBe(true);
      expect(settled.status).toBe("completed");

      const finalTask = cp.getTask(created.id);
      expect(finalTask.mounts.map((m) => m.mountSlug)).toEqual(["slow-repo"]);

      // `mountRepo` ensured the workspace once internally; neither `createTask` nor `deliverStartRun`
      // should issue a redundant remote `ensureTaskWorkspace` RPC on top of it.
      expect(ensureWorkspaceCalls).toBe(0);
    } finally {
      unsubscribe();
    }
  });

  it("rejects unknown registry repo references synchronously before creating any task", async () => {
    const beforeCount = cp.listTasks().length;
    await expect(
      cp.createTask({
        prompt: "Use missing repo",
        initialRepos: ["does-not-exist-repo"],
        autoStart: true,
        asyncStart: true,
        defaultAgentId: "mock",
      }),
    ).rejects.toThrow(/not found in registry/i);
    expect(cp.listTasks().length).toBe(beforeCount);
  });

  it("fails the admitted run cleanly when async repo mounting hits a deterministic error", async () => {
    const repoDir = path.join(tmpRoot, "conflict-repo");
    await initTempGitRepo(repoDir, { "index.ts": "export const x = 1;\n" });
    cp.registerRepo({ localPath: repoDir, slug: "conflict-repo" });

    // Trigger a deterministic git error during async mount (invalid baseRef).
    const created = await cp.createTask({
      prompt: "Mount non-existent branch",
      initialRepos: [
        { repoRef: "conflict-repo", baseRef: "refs/heads/no-such-branch", fetchRemote: false },
      ],
      autoStart: true,
      asyncStart: true,
      defaultAgentId: "mock",
    });

    const leadRun = created.runs[0];
    expect(leadRun?.status).toBe("queued");
    if (!leadRun) return;

    const settled = await cp.waitForRun(leadRun.id, 10_000);
    expect(settled.status).toBe("failed");
    expect(settled.errorMessage).toMatch(/no-such-branch|not found|failed/i);
  });

  it("mounts multiple distinct initial repositories concurrently rather than serially", async () => {
    const repoADir = path.join(tmpRoot, "large-repo-a");
    const repoBDir = path.join(tmpRoot, "large-repo-b");
    await initTempGitRepo(repoADir, { "a.txt": "repo-a\n" });
    await initTempGitRepo(repoBDir, { "b.txt": "repo-b\n" });
    cp.registerRepo({ localPath: repoADir, slug: "large-repo-a" });
    cp.registerRepo({ localPath: repoBDir, slug: "large-repo-b" });

    // Barrier that only releases once BOTH mountRepo calls are in-flight simultaneously.
    // Serial mounting would deadlock here and fail the timeout.
    const entered = new Set<string>();
    let releaseBoth!: () => void;
    const bothEntered = new Promise<void>((resolve) => {
      releaseBoth = resolve;
    });

    const origMount = localNode.mountRepo.bind(localNode);
    localNode.mountRepo = async (input) => {
      entered.add(input.repoSlug);
      if (entered.size === 2) {
        releaseBoth();
      }
      await Promise.race([
        bothEntered,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("Expected concurrent mountRepo calls")), 3_000),
        ),
      ]);
      return origMount(input);
    };

    const created = await cp.createTask({
      prompt: "Analyze both large repos together",
      initialRepos: [
        { repoRef: "large-repo-a", fetchRemote: false },
        { repoRef: "large-repo-b", fetchRemote: false },
      ],
      autoStart: true,
      asyncStart: true,
      defaultAgentId: "mock",
    });

    const leadRun = created.runs[0];
    expect(leadRun?.status).toBe("queued");
    if (!leadRun) return;

    const settled = await cp.waitForRun(leadRun.id, 10_000);
    expect(settled.status).toBe("completed");
    expect(entered).toEqual(new Set(["large-repo-a", "large-repo-b"]));

    const finalTask = cp.getTask(created.id);
    expect(finalTask.mounts.map((m) => m.mountSlug).sort()).toEqual([
      "large-repo-a",
      "large-repo-b",
    ]);
  });
});
