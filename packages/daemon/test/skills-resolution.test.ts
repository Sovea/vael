import { access, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  discoverGlobalSkills,
  execGit,
  LocalInProcessNode,
  MockProviderAdapter,
  projectWorkspaceContext,
} from "@vael/node";
import { BRAND } from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";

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

describe("Universal $skill Discovery, Projection, and Prompt Resolution", () => {
  let tmpRoot: string;
  let dataDir: string;
  let fakeHome: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-skills-"));
    dataDir = path.join(tmpRoot, "vael-data");
    fakeHome = path.join(tmpRoot, "home");
    await mkdir(dataDir, { recursive: true });
    await mkdir(fakeHome, { recursive: true });
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("discovers global skills across .agents, .claude, .codex, and .gemini roots with realpath deduplication", async () => {
    const agentsDesignDir = path.join(fakeHome, ".agents/skills/frontend-design");
    const agentsAppleDir = path.join(fakeHome, ".agents/skills/apple-design");
    const geminiConfigSkillsDir = path.join(fakeHome, ".gemini/config/skills");
    const geminiOnlyDir = path.join(fakeHome, ".gemini/config/skills/agy-custom");
    const geminiAltDir = path.join(fakeHome, ".gemini/skills/gemini-helper");

    await mkdir(agentsDesignDir, { recursive: true });
    await mkdir(agentsAppleDir, { recursive: true });
    await mkdir(geminiOnlyDir, { recursive: true });
    await mkdir(geminiAltDir, { recursive: true });

    await writeFile(
      path.join(agentsDesignDir, "SKILL.md"),
      "---\ndescription: Distinctive UI design guidance\n---\n# Frontend Design\n",
      "utf8",
    );
    await writeFile(
      path.join(agentsAppleDir, "SKILL.md"),
      "---\ndescription: Apple HIG design guidance\n---\n# Apple Design\n",
      "utf8",
    );
    await writeFile(
      path.join(geminiOnlyDir, "SKILL.md"),
      "---\ndescription: Antigravity-specific workflow\n---\n# AGY Custom\n",
      "utf8",
    );
    await writeFile(
      path.join(geminiAltDir, "SKILL.md"),
      "---\ndescription: Gemini CLI helper\n---\n# Gemini Helper\n",
      "utf8",
    );

    // Symlink ~/.gemini/config/skills/frontend-design -> ~/.agents/skills/frontend-design
    // and an aliased symlink pointing to the same canonical SKILL.md
    await symlink(agentsDesignDir, path.join(geminiConfigSkillsDir, "frontend-design"), "dir");
    await symlink(
      agentsDesignDir,
      path.join(geminiConfigSkillsDir, "frontend-design-alias"),
      "dir",
    );

    const skills = await discoverGlobalSkills(fakeHome);
    const names = skills.map((s) => s.name);

    expect(names).toEqual(["agy-custom", "apple-design", "frontend-design", "gemini-helper"]);
    expect(skills.find((s) => s.name === "agy-custom")?.rootLabel).toBe("~/.gemini/config/skills");
    expect(skills.find((s) => s.name === "gemini-helper")?.rootLabel).toBe("~/.gemini/skills");
  });

  it("projects mounted repo skills into .gemini/skills alongside .agents, .claude, and .codex", async () => {
    const workspaceDir = path.join(tmpRoot, "workspace");
    const repoDir = path.join(workspaceDir, "repos/demo-app");
    await mkdir(path.join(repoDir, ".gemini/skills/release-check"), { recursive: true });
    await writeFile(
      path.join(repoDir, ".gemini/skills/release-check/SKILL.md"),
      "---\ndescription: Verify release checklist\n---\n# Release Check\n",
      "utf8",
    );

    const res = await projectWorkspaceContext({
      taskId: "tsk_test_skills",
      workspaceDir,
      specMd: "Test projection",
      portSlot: { slotId: 1, portBase: 31000, portEnd: 31099 },
    });

    expect(res.repos[0]?.skills.map((s) => s.namespacedName)).toEqual(["demo-app--release-check"]);
    for (const root of [".agents/skills", ".claude/skills", ".codex/skills", ".gemini/skills"]) {
      await expect(
        access(path.join(workspaceDir, root, "demo-app--release-check", "SKILL.md")),
      ).resolves.toBeUndefined();
    }
  });

  it("injects [Vael Referenced Skills] for explicit $skill tokens on fresh & resumed turns without mutating saved prompt", async () => {
    const repoDir = path.join(tmpRoot, "repos/zustron");
    await initTempGitRepo(repoDir, {
      "README.md": "# Zustron\n",
      ".agents/skills/release/SKILL.md":
        "---\ndescription: Publish a release\n---\n# Release Skill\n",
    });

    const mock = new MockProviderAdapter();
    const observedPrompts: string[] = [];
    mock.setHandler(async (ctx) => {
      observedPrompts.push(ctx.request.prompt);
      await ctx.onEvent({ kind: "delta", channel: "assistant", text: "Done." });
      await ctx.onEvent({ kind: "finished", stopReason: "end_turn", summary: "Done." });
    });

    const customGlobalSkillPath = path.join(fakeHome, ".agents/skills/apple-design/SKILL.md");
    const localNode = new LocalInProcessNode({
      dataDir,
      mockAdapter: mock,
      enableMockAgent: true,
      registryUrl: "http://127.0.0.1:1/unreachable",
    });
    // Stub global skills deterministically so tests don't depend on host ~/.agents
    localNode.listSkills = async () => [
      {
        name: "apple-design",
        description: "Apple design skill",
        source: "global",
        rootLabel: "~/.agents/skills",
        skillFilePath: customGlobalSkillPath,
      },
    ];

    const cp = new VaelControlPlane({
      dataDir,
      localNode,
      enableMockAgent: true,
      outboxPollIntervalMs: 60_000,
    });

    try {
      await cp.registerLocalOrRemoteRepo({ localPath: repoDir, nodeId: cp.localNodeId });
      const task = await cp.createTask({ title: "Skill resolution test" });
      await cp.mountTaskRepo(task.id, { repoRef: "zustron", fetchRemote: false });

      // Turn 1 (fresh session, workspace root): references both global & namespaced repo skill + unknown $HOME
      const rawPrompt1 =
        "请用$apple-design优化界面，并参考 $zustron--release。不要误判 $HOME 或 $100。";
      const run1 = await cp.startRun(task.id, {
        prompt: rawPrompt1,
        agentId: "mock",
        model: "mock-v1",
        cwdScope: ".",
        reuseSession: true,
      });
      await cp.waitForRun(run1.id);

      // Saved run.prompt stays clean for UI display
      expect(cp.getRun(run1.id).prompt).toBe(rawPrompt1);
      // Prompt delivered to ACP agent contains exact SKILL.md pointers
      expect(observedPrompts[0]).toContain(`[${BRAND.name} Referenced Skills]`);
      expect(observedPrompts[0]).toContain(`\`$apple-design\`: \`${customGlobalSkillPath}\``);
      expect(observedPrompts[0]).toContain(
        "`$zustron--release`: `repos/zustron/.agents/skills/release/SKILL.md`",
      );
      expect(observedPrompts[0]).not.toContain("$HOME`:");
      expect(observedPrompts[0]).not.toContain("$100`:");

      // Turn 2 (resumed session, repo-scoped cwdScope): bare $release resolves to repo-relative path
      const run2 = await cp.startRun(task.id, {
        prompt: "Now follow $release.",
        agentId: "mock",
        model: "mock-v1",
        cwdScope: "repos/zustron",
        reuseSession: true,
      });
      await cp.waitForRun(run2.id);

      expect(observedPrompts[1]).toContain(`[${BRAND.name} Referenced Skills]`);
      expect(observedPrompts[1]).toContain("`$release`: `.agents/skills/release/SKILL.md`");

      // Turn 3 (no matching skills): no header injected at all
      const run3 = await cp.startRun(task.id, {
        prompt: "Echo $PATH and $UNKNOWN_SKILL.",
        agentId: "mock",
        model: "mock-v1",
        cwdScope: ".",
        reuseSession: true,
      });
      await cp.waitForRun(run3.id);

      expect(observedPrompts[2]).toBe("Echo $PATH and $UNKNOWN_SKILL.");
    } finally {
      cp.stop();
    }
  });
});
