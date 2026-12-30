import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { discoverGlobalSkills, LocalInProcessNode } from "@vael/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { VaelServer } from "../src/server.js";

const execFileAsync = promisify(execFile);

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Vael Test",
      GIT_AUTHOR_EMAIL: "test@vael.local",
      GIT_COMMITTER_NAME: "Vael Test",
      GIT_COMMITTER_EMAIL: "test@vael.local",
    },
  });
  return stdout.trim();
}

async function initGitRepo(
  dir: string,
  pkgJson: Record<string, unknown>,
  readme: string,
): Promise<void> {
  await mkdir(dir, { recursive: true });
  await git(["init", "-b", "main"], dir);
  await writeFile(path.join(dir, "package.json"), JSON.stringify(pkgJson, null, 2), "utf8");
  await writeFile(path.join(dir, "README.md"), readme, "utf8");
  await git(["add", "."], dir);
  await git(["commit", "-m", "initial commit"], dir);
}

describe("Vael M8 Multi-Repo Topology & Compounding Memory", () => {
  let tmpRoot: string;
  let dataDir: string;
  let reposRoot: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-m8-"));
    dataDir = path.join(tmpRoot, "vael-data");
    reposRoot = path.join(tmpRoot, "projects");
    await mkdir(reposRoot, { recursive: true });

    await initGitRepo(
      path.join(reposRoot, "orders-api"),
      { name: "@acme/orders-api", description: "Orders HTTP API service" },
      "# Orders API",
    );
    await initGitRepo(
      path.join(reposRoot, "orders-sdk"),
      { name: "@acme/orders-sdk", description: "Typed TypeScript SDK for Orders API" },
      "# Orders SDK",
    );
    await initGitRepo(
      path.join(reposRoot, "orders-web"),
      {
        name: "@acme/orders-web",
        description: "Orders storefront web app",
        dependencies: { "@acme/orders-sdk": "^1.0.0" },
      },
      "# Orders Web",
    );
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it("registers local repos via pure git inspection, and compounds co-change weights across completed tasks", async () => {
    const cp = new VaelControlPlane({
      dataDir,
      localNode: new LocalInProcessNode({
        dataDir,
        registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
      }),
      outboxPollIntervalMs: 60_000,
    });
    const server = new VaelServer(cp, { host: "127.0.0.1", port: 0, webDistDir: null });
    await cp.start();
    const { port } = await server.start();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      // 1) Register local repositories explicitly (no fragile static dependency scraping)
      for (const name of ["orders-api", "orders-sdk", "orders-web"]) {
        const regRes = await fetch(`${baseUrl}/api/repos`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ localPath: path.join(reposRoot, name) }),
        });
        expect(regRes.status).toBe(201);
      }
      expect(cp.listRepos().map((r) => r.slug)).toEqual(["orders-api", "orders-sdk", "orders-web"]);
      expect(cp.listRepoEdges()).toEqual([]);

      // 2) Create Task 1 mounting orders-api + orders-sdk
      const task1 = await cp.createTask({ title: "Add priority field to orders" });
      const m1 = await cp.mountTaskRepoDetailed(task1.id, { repoRef: "orders-api" });
      await cp.mountTaskRepoDetailed(task1.id, { repoRef: "orders-sdk" });

      // Verify unmount + clean re-mount in the same task works without unique constraint collision
      await cp.unmountTaskRepo(task1.id, m1.mount.mountSlug, true);
      const remounted = await cp.mountTaskRepoDetailed(task1.id, { repoRef: "orders-api" });
      expect(remounted.mount.status).toBe("mounted");

      // 3) Complete Task 1 -> automatically records a co-change edge with weight=1
      await cp.closeTask(task1.id, { mode: "completed", deleteBranches: true, force: true });
      const edgesAfterT1 = cp.listRepoEdges();
      const coChange1 = edgesAfterT1.find(
        (e) => e.sourceSlug === "orders-api" && e.targetSlug === "orders-sdk",
      );
      expect(coChange1?.weight).toBe(1);
      expect(coChange1?.lastSeenTaskId).toBe(task1.id);

      // 4) Complete Task 2 on the same pair (mounted in reverse order) -> increments weight=2
      const task2 = await cp.createTask({ title: "Second coordinated orders release" });
      await cp.mountTaskRepoDetailed(task2.id, { repoRef: "orders-sdk" });
      await cp.mountTaskRepoDetailed(task2.id, { repoRef: "orders-api" });
      await cp.closeTask(task2.id, { mode: "completed", deleteBranches: true, force: true });

      const edgesAfterT2 = cp.listRepoEdges();
      expect(edgesAfterT2).toHaveLength(1);
      expect(edgesAfterT2[0]).toMatchObject({
        sourceSlug: "orders-api",
        targetSlug: "orders-sdk",
        weight: 2,
        lastSeenTaskId: task2.id,
      });

      // 5) Verify enriched topology search returned to MCP `vael_search_repos`
      const topology = cp.searchReposWithTopology();
      const sdkEntry = topology.repos.find((r) => r.slug === "orders-sdk");
      expect(sdkEntry?.coChangedWith).toEqual([
        { repoId: expect.any(String), slug: "orders-api", taskCount: 2 },
      ]);
      const webEntry = topology.repos.find((r) => r.slug === "orders-web");
      expect(webEntry?.coChangedWith).toEqual([]);

      // 6) Verify /api/skills endpoint returns valid structure & discoverGlobalSkills scans SKILL.md frontmatter
      const skillsRes = await fetch(`${baseUrl}/api/skills`);
      expect(skillsRes.status).toBe(200);
      const skillsPayload = (await skillsRes.json()) as { skills: unknown[] };
      expect(Array.isArray(skillsPayload.skills)).toBe(true);

      const fakeHome = path.join(tmpRoot, "fake-home");
      await mkdir(path.join(fakeHome, ".agents", "skills", "ship-checklist"), { recursive: true });
      await writeFile(
        path.join(fakeHome, ".agents", "skills", "ship-checklist", "SKILL.md"),
        "---\nname: ship-checklist\ndescription: Verify tests and cross-repo contracts before shipping\n---\n# Ship Checklist\n",
        "utf8",
      );
      const discoveredSkills = await discoverGlobalSkills(fakeHome);
      expect(discoveredSkills).toEqual([
        expect.objectContaining({
          name: "ship-checklist",
          description: "Verify tests and cross-repo contracts before shipping",
          source: "global",
          rootLabel: "~/.agents/skills",
        }),
      ]);
    } finally {
      await server.stop();
      await cp.stopAsync();
    }
  });
});
