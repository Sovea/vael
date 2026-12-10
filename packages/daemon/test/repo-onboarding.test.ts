import { access, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execGit, LocalInProcessNode } from "@vael/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openVaelDatabase, VaelControlPlane } from "../src/index.js";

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

describe("Repository onboarding: browse, clone, create, and non-Git direct mount", () => {
  let tmpRoot: string;
  let dataDir: string;
  let sqlite: ReturnType<typeof openVaelDatabase>["sqlite"];
  let cp: VaelControlPlane;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-onboarding-"));
    dataDir = path.join(tmpRoot, "data");
    await mkdir(dataDir, { recursive: true });

    const opened = openVaelDatabase(path.join(dataDir, "vael.db"));
    sqlite = opened.sqlite;
    const localNode = new LocalInProcessNode({
      dataDir,
      registryUrl: "http://127.0.0.1:1/unreachable",
      enableMockAgent: true,
    });
    cp = new VaelControlPlane({ db: opened.db, sqlite, localNode });
  });

  afterEach(async () => {
    sqlite.close();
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
    expect(repo.vcsKind).toBe("git");
    expect(repo.defaultBranch).toBe("main");
    expect(repo.locations[0]?.localPath).toBe(path.join(parentDir, "demo-lib"));
    expect(await exists(path.join(parentDir, "demo-lib", "README.md"))).toBe(true);

    // Rejects cloning again into the same existing target directory
    await expect(cp.cloneAndRegisterRepo({ remoteUrl: bareRemote, parentDir })).rejects.toThrow(
      /already exists/i,
    );

    const task = await cp.createTask({ title: "Work on cloned repo", specMd: "" });
    const mount = await cp.mountTaskRepo(task.id, { repoRef: "demo-lib", fetchRemote: false });
    expect(mount.mountKind).toBe("worktree");
    expect(mount.branchName).toContain("vael/");
    expect(await exists(path.join(mount.worktreePath, "README.md"))).toBe(true);
  });

  it("creates a new Git repository with an initial commit so worktrees and diffs work immediately", async () => {
    const parentDir = path.join(tmpRoot, "new-projects");
    const repo = await cp.createAndRegisterRepo({
      parentDir,
      name: "brand-new-app",
      initGit: true,
    });

    expect(repo.slug).toBe("brand-new-app");
    expect(repo.vcsKind).toBe("git");
    expect(repo.defaultBranch).toBe("main");
    expect(await exists(path.join(parentDir, "brand-new-app", ".git"))).toBe(true);

    const task = await cp.createTask({ title: "Scaffold brand-new-app", specMd: "" });
    const mount = await cp.mountTaskRepo(task.id, {
      repoRef: "brand-new-app",
      fetchRemote: false,
    });
    expect(mount.mountKind).toBe("worktree");

    await writeFile(path.join(mount.worktreePath, "hello.txt"), "hi\n", "utf8");
    const diffs = await cp.getTaskDiff(task.id);
    expect(diffs).toHaveLength(1);
    expect(diffs[0]?.mountKind).toBe("worktree");
    expect(diffs[0]?.files.map((f) => f.path)).toEqual(["hello.txt"]);
  });

  it("supports non-Git directories via direct symlink mount, projects instructions/skills, degrades diff/ship, and NEVER deletes original files on cleanup", async () => {
    const parentDir = path.join(tmpRoot, "plain-projects");
    const repo = await cp.createAndRegisterRepo({
      parentDir,
      name: "scratch-notes",
      initGit: false,
    });

    expect(repo.slug).toBe("scratch-notes");
    expect(repo.vcsKind).toBe("none");
    expect(repo.defaultBranch).toBe("");

    const originalDir = path.join(parentDir, "scratch-notes");
    const importantFile = path.join(originalDir, "important.md");
    await writeFile(importantFile, "# Keep this safe\n", "utf8");
    await writeFile(path.join(originalDir, "AGENTS.md"), "# Scratch Rules\n", "utf8");
    await mkdir(path.join(originalDir, ".agents", "skills", "summarize"), { recursive: true });
    await writeFile(
      path.join(originalDir, ".agents", "skills", "summarize", "SKILL.md"),
      "---\ndescription: Summarize notes\n---\n# Summarize\n",
      "utf8",
    );

    const task = await cp.createTask({ title: "Organize scratch notes", specMd: "" });
    const detailed = await cp.mountTaskRepoDetailed(task.id, {
      repoRef: "scratch-notes",
      fetchRemote: false,
    });

    expect(detailed.mount.mountKind).toBe("direct");
    expect(detailed.mount.branchName).toBe("");
    expect((await lstat(detailed.mount.worktreePath)).isSymbolicLink()).toBe(true);
    // Instructions and skills inside the symlinked non-Git dir are still discovered and projected!
    expect(detailed.discoveredInstructions).toEqual(["repos/scratch-notes/AGENTS.md"]);
    expect(detailed.discoveredSkills.map((s) => s.namespacedName)).toEqual([
      "scratch-notes--summarize",
    ]);

    // Diff & ship status degrade cleanly without errors
    const diffs = await cp.getTaskDiff(task.id);
    expect(diffs).toHaveLength(1);
    expect(diffs[0]?.mountKind).toBe("direct");
    expect(diffs[0]?.error).toBeNull();
    expect(diffs[0]?.files).toEqual([]);

    const statuses = await cp.getTaskShipStatus(task.id);
    expect(statuses).toHaveLength(1);
    expect(statuses[0]?.mountKind).toBe("direct");
    expect(statuses[0]?.error).toBeNull();

    // Shipping a non-Git mount fails cleanly with a clear validation error
    await expect(
      cp.shipTaskMount(task.id, detailed.mount.id, { action: "commit", draft: false }),
    ).rejects.toThrow(/non-Git/i);

    // Unmounting removes only the symlink and preserves the user's original directory
    await cp.unmountTaskRepo(task.id, "scratch-notes");
    expect(await exists(detailed.mount.worktreePath)).toBe(false);
    expect(await readFile(importantFile, "utf8")).toBe("# Keep this safe\n");

    // Re-mount and kill task (burn-after-use GC) -> MUST still preserve the original directory!
    const remount = await cp.mountTaskRepo(task.id, {
      repoRef: "scratch-notes",
      fetchRemote: false,
    });
    expect(remount.mountKind).toBe("direct");

    await cp.closeTask(task.id, { mode: "killed", deleteBranches: true });
    expect(await exists(path.join(dataDir, "tasks", task.id, "workspace"))).toBe(false);
    expect(await readFile(importantFile, "utf8")).toBe("# Keep this safe\n");
  });
});
