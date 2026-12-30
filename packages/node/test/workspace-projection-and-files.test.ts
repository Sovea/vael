import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { BRAND } from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { listTaskFiles, readTaskFile } from "../src/task-files.js";
import {
  discoverGlobalSkills,
  discoverRepoInstructionsAndSkills,
  projectWorkspaceContext,
} from "../src/workspace-projection.js";
import { initTempGitRepo, pathExists } from "./helpers.js";

describe("Workspace Projection & Skills Discovery", () => {
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-node-proj-"));
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("discovers instruction files and parses YAML frontmatter skill descriptions with root deduplication", async () => {
    const repoDir = path.join(tmpRoot, "repo-a");
    await mkdir(path.join(repoDir, ".github"), { recursive: true });
    await writeFile(path.join(repoDir, "AGENTS.md"), "# Agents", "utf8");
    await writeFile(path.join(repoDir, "CLAUDE.md"), "# Claude", "utf8");
    await writeFile(path.join(repoDir, ".github", "copilot-instructions.md"), "# Copilot", "utf8");

    // Inline quoted frontmatter in .agents/skills
    await mkdir(path.join(repoDir, ".agents", "skills", "deploy"), { recursive: true });
    await writeFile(
      path.join(repoDir, ".agents", "skills", "deploy", "SKILL.md"),
      '---\nname: deploy\ndescription: "Deploy production stack"\n---\n# Body\n',
      "utf8",
    );

    // Duplicate 'deploy' in .claude/skills must be deduplicated (.agents/skills wins)
    await mkdir(path.join(repoDir, ".claude", "skills", "deploy"), { recursive: true });
    await writeFile(
      path.join(repoDir, ".claude", "skills", "deploy", "SKILL.md"),
      "---\ndescription: Shadowed duplicate\n---\n",
      "utf8",
    );

    // Multi-line folded scalar '>' in .claude/skills
    await mkdir(path.join(repoDir, ".claude", "skills", "lint-fix"), { recursive: true });
    await writeFile(
      path.join(repoDir, ".claude", "skills", "lint-fix", "SKILL.md"),
      "---\ndescription: >\n  Run Biome formatting\n  and fix all lint issues.\n---\nBody",
      "utf8",
    );

    // Fallback to first non-empty heading line when no frontmatter description exists
    await mkdir(path.join(repoDir, ".gemini", "skills", "migrate"), { recursive: true });
    await writeFile(
      path.join(repoDir, ".gemini", "skills", "migrate", "SKILL.md"),
      "\n## Run database migrations safely\nDetails here.\n",
      "utf8",
    );

    // Directory without SKILL.md should be ignored
    await mkdir(path.join(repoDir, ".codex", "skills", "incomplete"), { recursive: true });

    const discovered = await discoverRepoInstructionsAndSkills(repoDir, "backend");

    expect(discovered.instructionsFiles).toEqual([
      "repos/backend/AGENTS.md",
      "repos/backend/CLAUDE.md",
      "repos/backend/.github/copilot-instructions.md",
    ]);
    expect(discovered.skills.map((s) => s.name)).toEqual(["deploy", "lint-fix", "migrate"]);
    expect(discovered.skills.find((s) => s.name === "deploy")).toMatchObject({
      namespacedName: "backend--deploy",
      description: "Deploy production stack",
      skillFilePath: "repos/backend/.agents/skills/deploy/SKILL.md",
    });
    expect(discovered.skills.find((s) => s.name === "lint-fix")?.description).toBe(
      "Run Biome formatting and fix all lint issues.",
    );
    expect(discovered.skills.find((s) => s.name === "migrate")?.description).toBe(
      "Run database migrations safely",
    );
  });

  it("projects an index (never merging full repo CLAUDE.md/AGENTS.md bodies) and creates namespaced skill symlinks that prune stale entries", async () => {
    const workspaceDir = path.join(tmpRoot, "workspace");
    const repoFront = path.join(workspaceDir, "repos", "frontend");
    const repoBack = path.join(workspaceDir, "repos", "backend");

    const frontSecretBody = "UNIQUE_FRONTEND_RULE_DO_NOT_MERGE_INTO_ROOT_BLOB";
    const backSecretBody = "UNIQUE_BACKEND_RULE_DO_NOT_MERGE_INTO_ROOT_BLOB";

    await initTempGitRepo(repoFront, {
      "CLAUDE.md": `# Frontend Claude\n${frontSecretBody}\n`,
      "AGENTS.md": `# Frontend Agents\n${frontSecretBody}\n`,
      ".claude/skills/release/SKILL.md": "---\ndescription: Frontend release\n---\n# FE\n",
    });
    await initTempGitRepo(repoBack, {
      "CLAUDE.md": `# Backend Claude\n${backSecretBody}\n`,
      "AGENTS.md": `# Backend Agents\n${backSecretBody}\n`,
      ".agents/skills/release/SKILL.md": "---\ndescription: Backend release\n---\n# BE\n",
    });

    const first = await projectWorkspaceContext({
      taskId: "task_proj01",
      workspaceDir,
      specMd: "Coordinate frontend and backend.",
      portSlot: { slotId: 3, portBase: 4300, portEnd: 4399 },
      mountMetaBySlug: {
        backend: { branchName: "vael/proj01/backend", baseRef: "main" },
      },
    });

    expect(first.repos.map((r) => r.repoSlug)).toEqual(["backend", "frontend"]);

    // Verify root index files exist and NEVER contain the merged body of either repo's CLAUDE.md/AGENTS.md
    for (const rootFile of [`.${BRAND.cli}-context.md`, "AGENTS.md", "CLAUDE.md", "GEMINI.md"]) {
      const content = await readFile(path.join(workspaceDir, rootFile), "utf8");
      expect(content).toContain("`repos/frontend/CLAUDE.md`");
      expect(content).toContain("`repos/backend/AGENTS.md`");
      expect(content).toContain("`frontend--release`");
      expect(content).toContain("`backend--release`");
      expect(content).toContain("`repos/backend/` (branch `main`, based on `main`, HEAD `");
      expect(content).not.toContain(frontSecretBody);
      expect(content).not.toContain(backSecretBody);
    }

    // Verify namespaced skill symlinks across all 4 skill roots avoid collisions
    const skillRoots = [".agents/skills", ".claude/skills", ".codex/skills", ".gemini/skills"];
    for (const relRoot of skillRoots) {
      const feLink = path.join(workspaceDir, relRoot, "frontend--release");
      const beLink = path.join(workspaceDir, relRoot, "backend--release");
      expect((await lstat(feLink)).isSymbolicLink()).toBe(true);
      expect((await lstat(beLink)).isSymbolicLink()).toBe(true);
      expect(await realpath(feLink)).toBe(
        await realpath(path.join(repoFront, ".claude", "skills", "release")),
      );
      expect(await realpath(beLink)).toBe(
        await realpath(path.join(repoBack, ".agents", "skills", "release")),
      );
    }

    // Remove frontend repo and re-project -> stale frontend--release symlinks must be pruned
    await rm(repoFront, { recursive: true, force: true });
    await projectWorkspaceContext({
      taskId: "task_proj01",
      workspaceDir,
      specMd: "Coordinate backend only.",
      portSlot: { slotId: 3, portBase: 4300, portEnd: 4399 },
    });

    for (const relRoot of skillRoots) {
      expect(await pathExists(path.join(workspaceDir, relRoot, "frontend--release"))).toBe(false);
      expect(await pathExists(path.join(workspaceDir, relRoot, "backend--release"))).toBe(true);
    }
  });

  it("discoverGlobalSkills scans homeDir, deduplicates by name and canonical realpath, and skips dotfiles", async () => {
    const fakeHome = path.join(tmpRoot, "home");
    const realSkillDir = path.join(fakeHome, ".agents", "skills", "zebra");
    await mkdir(realSkillDir, { recursive: true });
    await writeFile(
      path.join(realSkillDir, "SKILL.md"),
      "---\ndescription: Zebra helper\n---\n",
      "utf8",
    );

    // Hidden dotfile skill folder must be skipped
    await mkdir(path.join(fakeHome, ".agents", "skills", ".hidden"), { recursive: true });
    await writeFile(
      path.join(fakeHome, ".agents", "skills", ".hidden", "SKILL.md"),
      "---\ndescription: Hidden\n---\n",
      "utf8",
    );

    // Symlinked alias under another root pointing to the same canonical SKILL.md must be deduped
    await mkdir(path.join(fakeHome, ".claude", "skills"), { recursive: true });
    await symlink(realSkillDir, path.join(fakeHome, ".claude", "skills", "zebra-alias"), "dir");

    // Distinct skill in .gemini/config/skills
    await mkdir(path.join(fakeHome, ".gemini", "config", "skills", "alpha"), { recursive: true });
    await writeFile(
      path.join(fakeHome, ".gemini", "config", "skills", "alpha", "SKILL.md"),
      "---\ndescription: |-\n  Alpha first\n---\n",
      "utf8",
    );

    const globals = await discoverGlobalSkills(fakeHome);
    expect(globals.map((g) => g.name)).toEqual(["alpha", "zebra"]);
    expect(globals[0]?.rootLabel).toBe("~/.gemini/config/skills");
    expect(globals[0]?.description).toBe("Alpha first");
    expect(globals[1]?.rootLabel).toBe("~/.agents/skills");
    expect(globals[1]?.description).toBe("Zebra helper");
  });
});

describe("Task Files Sandbox (listTaskFiles & readTaskFile)", () => {
  let tmpRoot: string;
  let dataDir: string;
  const taskId = "task_files01";

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-node-files-"));
    dataDir = path.join(tmpRoot, "data");
    const taskDir = path.join(dataDir, "tasks", taskId);
    const wsDir = path.join(taskDir, "workspace");
    const repoDir = path.join(wsDir, "repos", "app");
    const artifactsDir = path.join(taskDir, "artifacts");

    await mkdir(path.join(repoDir, "src"), { recursive: true });
    await mkdir(path.join(repoDir, ".git"), { recursive: true });
    await mkdir(artifactsDir, { recursive: true });

    await writeFile(path.join(taskDir, "spec.md"), "# Task Spec\nDetails", "utf8");
    await writeFile(path.join(taskDir, ".env.task"), "VAEL_TASK_ID=secret\n", "utf8");
    await writeFile(path.join(wsDir, ".hidden-note"), "secret dotfile", "utf8");
    await writeFile(path.join(wsDir, "README.md"), "# Workspace", "utf8");
    await writeFile(path.join(repoDir, "src", "main.ts"), "export const ok = true;\n", "utf8");
    await writeFile(path.join(artifactsDir, "summary.md"), "Artifact summary", "utf8");
    await writeFile(path.join(artifactsDir, "tiny.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await writeFile(path.join(artifactsDir, "blob.bin"), Buffer.from([0x41, 0x00, 0x42, 0x43]));
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("lists directories sorted dirs-first, surfaces spec.md & non-empty artifacts/, hides dotfiles/.git/.env.task, and filters escaping symlinks", async () => {
    const outsideFile = path.join(tmpRoot, "outside.txt");
    await writeFile(outsideFile, "outside-secret", "utf8");
    await symlink(outsideFile, path.join(dataDir, "tasks", taskId, "workspace", "escape-link.txt"));

    const rootList = await listTaskFiles(dataDir, { taskId, relativeDir: "", showHidden: false });
    expect(rootList.currentDir).toBe("");
    expect(rootList.parentDir).toBeNull();
    expect(rootList.entries.map((e) => `${e.kind}:${e.name}`)).toEqual([
      "dir:artifacts",
      "dir:repos",
      "file:README.md",
      "file:spec.md",
    ]);
    const entryByPath = new Map(rootList.entries.map((e) => [e.path, e]));
    const taskDirReal = await realpath(path.join(dataDir, "tasks", taskId));
    expect(entryByPath.get("artifacts")?.absolutePath).toBe(path.join(taskDirReal, "artifacts"));
    expect(entryByPath.get("spec.md")?.absolutePath).toBe(path.join(taskDirReal, "spec.md"));
    expect(entryByPath.get("README.md")?.absolutePath).toBe(
      path.join(taskDirReal, "workspace", "README.md"),
    );

    // Nested repo files include resolved absolute paths (even when mounted via symlink)
    const directRepoDir = path.join(tmpRoot, "direct-repo");
    await mkdir(directRepoDir, { recursive: true });
    await writeFile(path.join(directRepoDir, "hello.ts"), "export const x = 1;\n", "utf8");
    await symlink(
      directRepoDir,
      path.join(dataDir, "tasks", taskId, "workspace", "repos", "linked"),
    );
    const linkedList = await listTaskFiles(dataDir, {
      taskId,
      relativeDir: "repos/linked",
      showHidden: false,
    });
    expect(linkedList.entries[0]?.absolutePath).toBe(
      path.join(await realpath(directRepoDir), "hello.ts"),
    );

    // With showHidden: true, .hidden-note appears, but .git / .env.task / escaping symlink never appear
    const hiddenList = await listTaskFiles(dataDir, { taskId, relativeDir: "", showHidden: true });
    expect(hiddenList.entries.some((e) => e.name === ".hidden-note")).toBe(true);
    expect(hiddenList.entries.some((e) => e.name === "escape-link.txt")).toBe(false);

    // Nested directory computes parentDir and excludes .git
    const repoList = await listTaskFiles(dataDir, {
      taskId,
      relativeDir: "repos/app",
      showHidden: true,
    });
    expect(repoList.parentDir).toBe("repos");
    expect(repoList.entries.map((e) => e.name)).toEqual(["src"]);

    // Non-existent task root returns empty list cleanly
    const emptyRoot = await listTaskFiles(dataDir, {
      taskId: "task_no_workspace_yet",
      relativeDir: "",
      showHidden: false,
    });
    expect(emptyRoot.entries).toEqual([]);
  });

  it("reads text, truncated text, images, binaries, spec.md, artifacts, bare repo paths, and file:// URLs", async () => {
    const text = await readTaskFile(dataDir, { taskId, filePath: "repos/app/src/main.ts" });
    expect(text.kind).toBe("text");
    expect(text.mimeType).toBe("text/typescript");
    expect(text.mountSlug).toBe("app");
    expect(text.repoRelativePath).toBe("src/main.ts");
    expect(text.truncated).toBe(false);
    expect(text.content).toBe("export const ok = true;\n");

    // Truncation via maxBytes
    const truncated = await readTaskFile(dataDir, {
      taskId,
      filePath: "repos/app/src/main.ts",
      maxBytes: 6,
    });
    expect(truncated.truncated).toBe(true);
    expect(truncated.content).toBe("export");

    // Bare repo-relative path resolution
    const bareRepo = await readTaskFile(dataDir, { taskId, filePath: "src/main.ts" });
    expect(bareRepo.displayPath).toBe("repos/app/src/main.ts");

    // file:// URL with #L1-L2 line fragment stripped
    const absMain = path.join(
      dataDir,
      "tasks",
      taskId,
      "workspace",
      "repos",
      "app",
      "src",
      "main.ts",
    );
    const viaUrl = await readTaskFile(dataDir, {
      taskId,
      filePath: `${pathToFileURL(absMain).href}#L1-L2`,
    });
    expect(viaUrl.content).toBe("export const ok = true;\n");

    // spec.md & artifacts
    const spec = await readTaskFile(dataDir, { taskId, filePath: "spec.md" });
    expect(spec.displayPath).toBe("spec.md");
    expect(spec.content).toBe("# Task Spec\nDetails");

    const art = await readTaskFile(dataDir, { taskId, filePath: "artifacts/summary.md" });
    expect(art.displayPath).toBe("artifacts/summary.md");
    expect(art.content).toBe("Artifact summary");

    // Image returned as base64 data URL
    const img = await readTaskFile(dataDir, { taskId, filePath: "artifacts/tiny.png" });
    expect(img.kind).toBe("image");
    expect(img.mimeType).toBe("image/png");
    expect(img.content).toMatch(/^data:image\/png;base64,/);

    // Binary file with NUL byte detected as binary with null content
    const bin = await readTaskFile(dataDir, { taskId, filePath: "artifacts/blob.bin" });
    expect(bin.kind).toBe("binary");
    expect(bin.mimeType).toBe("application/octet-stream");
    expect(bin.content).toBeNull();
  });

  it("allows previewing absolute host files outside dataDir while blocking .env.task, internal dataDir files, traversal, and bad taskIds", async () => {
    const outsideFile = path.join(tmpRoot, "deliverable-preview.html");
    const internalTokenFile = path.join(dataDir, "auth.token");
    await writeFile(outsideFile, "<h1>Prototype</h1>", "utf8");
    await writeFile(internalTokenFile, "secret-hub-token", "utf8");
    await symlink(
      internalTokenFile,
      path.join(dataDir, "tasks", taskId, "workspace", "bad-symlink.txt"),
    );

    // Absolute host files outside Vael's dataDir can be previewed directly (including sandbox: prefix)
    const outsidePreview = await readTaskFile(dataDir, { taskId, filePath: outsideFile });
    expect(outsidePreview.kind).toBe("text");
    expect(outsidePreview.mimeType).toBe("text/html");
    expect(outsidePreview.content).toBe("<h1>Prototype</h1>");

    const sandboxPrefixPreview = await readTaskFile(dataDir, {
      taskId,
      filePath: `sandbox:${outsideFile}`,
    });
    expect(sandboxPrefixPreview.content).toBe("<h1>Prototype</h1>");

    // Missing outside file returns NOT_FOUND
    await expect(
      readTaskFile(dataDir, { taskId, filePath: path.join(tmpRoot, "missing-outside.txt") }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    // .env.task blocked
    await expect(readTaskFile(dataDir, { taskId, filePath: ".env.task" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      readTaskFile(dataDir, {
        taskId,
        filePath: path.join(dataDir, "tasks", taskId, ".env.task"),
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Internal control-plane files inside dataDir blocked (direct, missing, symlinked dataDir alias, or via symlink)
    const dataDirAlias = path.join(tmpRoot, "data-symlink-alias");
    await symlink(dataDir, dataDirAlias);
    await expect(
      readTaskFile(dataDir, { taskId, filePath: internalTokenFile }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      readTaskFile(dataDir, { taskId, filePath: path.join(dataDir, "missing-internal.db") }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    // Simulates macOS `/var/folders/...` vs `/private/var/folders/...` for missing files under dataDir
    await expect(
      readTaskFile(dataDir, {
        taskId,
        filePath: path.join(dataDirAlias, "nested", "missing-internal.db"),
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      readTaskFile(dataDir, { taskId, filePath: "bad-symlink.txt" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Path traversal blocked
    await expect(readTaskFile(dataDir, { taskId, filePath: "../spec.md" })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      listTaskFiles(dataDir, { taskId, relativeDir: "../artifacts", showHidden: false }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Invalid taskId rejected
    await expect(
      listTaskFiles(dataDir, { taskId: "../evil", relativeDir: "", showHidden: false }),
    ).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
  });
});
