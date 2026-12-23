import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execGit, LocalInProcessNode } from "@vael/node";
import { BRAND } from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/index.js";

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
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content, "utf8");
  }
  await execGit(["add", "."], dir);
  await execGit(["commit", "-m", "initial commit"], dir);
}

describe("Repository onboarding: browse, clone, create, and Git-only registration", () => {
  let tmpRoot: string;
  let dataDir: string;
  let cp: VaelControlPlane;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-onboarding-"));
    dataDir = path.join(tmpRoot, "data");
    await mkdir(dataDir, { recursive: true });

    const localNode = new LocalInProcessNode({
      dataDir,
      registryUrl: "http://127.0.0.1:1/unreachable",
      enableMockAgent: true,
    });
    cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
  });

  afterEach(async () => {
    cp.stop();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("browses directories, identifies Git repos vs plain folders, and toggles hidden dirs", async () => {
    const root = path.join(tmpRoot, "workspace-root");
    await initTempGitRepo(path.join(root, "alpha-git"), { "README.md": "# Alpha\n" });
    await mkdir(path.join(root, "beta-plain"), { recursive: true });
    await mkdir(path.join(root, ".secret-dir"), { recursive: true });
    await writeFile(path.join(root, "plain-file.txt"), "not a dir\n", "utf8");

    const normal = await cp.browseNodeDirectory({ path: root, showHidden: false });
    expect(normal.currentPath).toBe(path.resolve(root));
    expect(normal.parentPath).toBe(path.resolve(tmpRoot));
    expect(normal.isGitRepo).toBe(false);
    expect(normal.entries.map((e) => ({ name: e.name, isGitRepo: e.isGitRepo }))).toEqual([
      { name: "alpha-git", isGitRepo: true },
      { name: "beta-plain", isGitRepo: false },
    ]);

    const withHidden = await cp.browseNodeDirectory({ path: root, showHidden: true });
    expect(withHidden.entries.map((e) => e.name)).toContain(".secret-dir");
  });

  it("clones a Git remote into a local directory, registers it, and mounts it as a worktree", async () => {
    const seedDir = path.join(tmpRoot, "seed-src");
    const bareRemote = path.join(tmpRoot, "remotes", "demo-lib.git");
    await initTempGitRepo(seedDir, { "README.md": "# Demo Lib\nFast library\n" });
    await mkdir(path.dirname(bareRemote), { recursive: true });
    await execGit(["clone", "--bare", seedDir, bareRemote], tmpRoot);

    const parentDir = path.join(tmpRoot, "cloned-projects");
    const repo = await cp.cloneAndRegisterRepo({
      remoteUrl: bareRemote,
      parentDir,
    });

    expect(repo.slug).toBe("demo-lib");
    expect(repo.defaultBranch).toBe("main");
    expect(repo.locations[0]?.localPath).toBe(path.join(parentDir, "demo-lib"));
    expect(await exists(path.join(parentDir, "demo-lib", "README.md"))).toBe(true);

    // Rejects cloning again into the same existing target directory
    await expect(cp.cloneAndRegisterRepo({ remoteUrl: bareRemote, parentDir })).rejects.toThrow(
      /already exists/i,
    );

    const task = await cp.createTask({ title: "Work on cloned repo", specMd: "" });
    const mount = await cp.mountTaskRepo(task.id, {
      repoRef: "demo-lib",
      mountMode: "worktree",
      fetchRemote: false,
    });
    expect(mount.branchName).toContain(`${BRAND.branchPrefix}/`);
    expect(await exists(path.join(mount.worktreePath, "README.md"))).toBe(true);
  });

  it("creates a new Git repository with an initial commit so worktrees and diffs work immediately", async () => {
    const parentDir = path.join(tmpRoot, "new-projects");
    const repo = await cp.createAndRegisterRepo({
      parentDir,
      name: "brand-new-app",
    });

    expect(repo.slug).toBe("brand-new-app");
    expect(repo.defaultBranch).toBe("main");
    expect(await exists(path.join(parentDir, "brand-new-app", ".git"))).toBe(true);

    const task = await cp.createTask({ title: "Scaffold brand-new-app", specMd: "" });
    const mount = await cp.mountTaskRepo(task.id, {
      repoRef: "brand-new-app",
      fetchRemote: false,
    });

    await writeFile(path.join(mount.worktreePath, "hello.txt"), "hi\n", "utf8");
    const diffs = await cp.getTaskDiff(task.id);
    expect(diffs).toHaveLength(1);
    expect(diffs[0]?.files.map((f) => f.path)).toEqual(["hello.txt"]);
  });

  it("rejects registering a plain folder that is not a Git repository", async () => {
    const plainDir = path.join(tmpRoot, "plain-projects", "scratch-notes");
    await mkdir(plainDir, { recursive: true });
    await writeFile(path.join(plainDir, "important.md"), "# Keep this safe\n", "utf8");

    await expect(cp.registerLocalOrRemoteRepo({ localPath: plainDir })).rejects.toThrow(
      /not a Git repository.*git init/i,
    );
    expect(cp.listRepos()).toEqual([]);
    expect(await readFile(path.join(plainDir, "important.md"), "utf8")).toBe("# Keep this safe\n");
  });
});
