import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("registers local repos via pure git inspection, compounds co-change weights across completed tasks, and projects cross-repo contracts into workspaces", async () => {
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

      // 2) Record an explicit cross-repo API contract via REST API
      const createEdgeRes = await fetch(`${baseUrl}/api/repo-edges`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceRepoRef: "orders-sdk",
          targetRepoRef: "orders-api",
          relation: "consumes_api",
          note: "Any new field on GET /orders must be added to sdk/src/types.ts",
        }),
      });
      expect(createEdgeRes.status).toBe(201);

      // 3) Create Task 1 mounting orders-api + orders-sdk, verify cross-repo contract is projected into workspace/.vael-context.md
      const task1 = await cp.createTask({ title: "Add priority field to orders" });
      const m1 = await cp.mountTaskRepoDetailed(task1.id, { repoRef: "orders-api" });
      const m2 = await cp.mountTaskRepoDetailed(task1.id, { repoRef: "orders-sdk" });

      const workspaceDir = path.resolve(m2.mount.worktreePath, "..", "..");
      const projectedMd = await readFile(path.join(workspaceDir, ".vael-context.md"), "utf8");
      expect(projectedMd).toContain("## Cross-Repo Contracts & Topology");
      expect(projectedMd).toContain("`orders-sdk` --consumes_api--> `orders-api`");
      expect(projectedMd).toContain(
        "Any new field on GET /orders must be added to sdk/src/types.ts",
      );

      // Verify unmount + clean re-mount in the same task works without unique constraint collision
      await cp.unmountTaskRepo(task1.id, m1.mount.mountSlug, true);
      const remounted = await cp.mountTaskRepoDetailed(task1.id, { repoRef: "orders-api" });
      expect(remounted.mount.status).toBe("mounted");

      // 4) Save the task's mounted repos as a reusable Repo Stack via REST API
      const createStackRes = await fetch(`${baseUrl}/api/repo-stacks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Orders Fullstack",
          description: "API + SDK bundle",
          repoRefs: ["orders-api", "orders-sdk"],
          sourceTaskId: task1.id,
        }),
      });
      expect(createStackRes.status).toBe(201);
      const { stack } = (await createStackRes.json()) as {
        stack: { id: string; slug: string; repoSlugs: string[] };
      };
      expect(stack.slug).toBe("orders-fullstack");
      expect(stack.repoSlugs).toEqual(["orders-api", "orders-sdk"]);

      // 5) Complete Task 1 -> automatically records co_changes_with weight=1
      await cp.closeTask(task1.id, { mode: "completed", deleteBranches: true, force: true });
      const edgesAfterT1 = cp.listRepoEdges();
      const coChange1 = edgesAfterT1.find(
        (e) =>
          e.relation === "co_changes_with" &&
          e.sourceSlug === "orders-api" &&
          e.targetSlug === "orders-sdk",
      );
      expect(coChange1?.weight).toBe(1);
      expect(coChange1?.lastSeenTaskId).toBe(task1.id);

      // 6) Complete Task 2 on the same pair -> increments co_changes_with weight=2
      const task2 = await cp.createTask({ title: "Second coordinated orders release" });
      await cp.mountTaskRepoDetailed(task2.id, { repoRef: "orders-sdk" });
      await cp.mountTaskRepoDetailed(task2.id, { repoRef: "orders-api" });
      await cp.closeTask(task2.id, { mode: "completed", deleteBranches: true, force: true });

      const coChange2 = cp
        .listRepoEdges()
        .find(
          (e) =>
            e.relation === "co_changes_with" &&
            e.sourceSlug === "orders-api" &&
            e.targetSlug === "orders-sdk",
        );
      expect(coChange2?.weight).toBe(2);
      expect(coChange2?.lastSeenTaskId).toBe(task2.id);

      // Record an explicit agent-discovered dependency edge to verify inbound topology traversal
      cp.upsertRepoEdge({
        sourceRepoRef: "orders-web",
        targetRepoRef: "orders-sdk",
        relation: "depends_on",
        origin: "agent",
        note: "Storefront imports @acme/orders-sdk client",
      });

      // 7) Verify enriched topology search returned to MCP `vael_search_repos`
      const topology = cp.searchReposWithTopology();
      expect(topology.stacks).toHaveLength(1);
      const sdkEntry = topology.repos.find((r) => r.slug === "orders-sdk");
      expect(sdkEntry?.relatedRepos).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            slug: "orders-api",
            relation: "consumes_api",
            direction: "outbound",
          }),
          expect.objectContaining({
            slug: "orders-api",
            relation: "co_changes_with",
            direction: "bidirectional",
            weight: 2,
          }),
          expect.objectContaining({
            slug: "orders-web",
            relation: "depends_on",
            direction: "inbound",
          }),
        ]),
      );

      // 8) Clean up stack & edge via DELETE REST APIs
      const delStackRes = await fetch(`${baseUrl}/api/repo-stacks/${stack.id}`, {
        method: "DELETE",
      });
      expect(delStackRes.status).toBe(200);
      expect(cp.listRepoStacks()).toHaveLength(0);

      // 9) Verify /api/skills endpoint returns valid structure & discoverGlobalSkills scans SKILL.md frontmatter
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
      await cp.stop();
    }
  });
});
