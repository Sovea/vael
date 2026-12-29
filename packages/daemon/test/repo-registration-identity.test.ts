import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execGit, LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";

async function initTempGitRepo(dir: string, remoteUrl?: string) {
  await mkdir(dir, { recursive: true });
  await execGit(["init", "-b", "main"], dir);
  await execGit(["config", "user.email", "test@vael.dev"], dir);
  await execGit(["config", "user.name", "Vael Test"], dir);
  await writeFile(path.join(dir, "README.md"), `# ${path.basename(dir)}\n`, "utf8");
  await execGit(["add", "."], dir);
  await execGit(["commit", "-m", "initial commit"], dir);
  if (remoteUrl) {
    await execGit(["remote", "add", "origin", remoteUrl], dir);
  }
}

describe("Repository registration identity & collision-free slug allocation", () => {
  let tmpRoot: string;
  let dataDir: string;
  let cp: VaelControlPlane;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-repo-id-"));
    dataDir = path.join(tmpRoot, "vael-data");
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
    cp.stop();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("keeps repositories with identical folder names in different parents as distinct entries", () => {
    const a = cp.registerRepo({ localPath: "/work/client-a/web" });
    const b = cp.registerRepo({ localPath: "/work/client-b/web" });

    expect(a.id).not.toBe(b.id);
    expect(a.slug).toBe("web");
    expect(b.slug).toBe("client-b-web");
    expect(a.locations[0]?.localPath).toBe("/work/client-a/web");
    expect(b.locations[0]?.localPath).toBe("/work/client-b/web");
    expect(cp.listRepos()).toHaveLength(2);
  });

  it("keeps repositories with similar names in the same parent as distinct entries", () => {
    const first = cp.registerRepo({ localPath: "/dev/My App" });
    const second = cp.registerRepo({ localPath: "/dev/my@app" });
    const third = cp.registerRepo({ localPath: "/dev/my+app" });

    expect(new Set([first.id, second.id, third.id]).size).toBe(3);
    expect(first.slug).toBe("my-app");
    expect(first.name).toBe("My App");
    expect(second.slug).toBe("my-app-2");
    expect(second.name).toBe("my@app");
    expect(third.slug).toBe("my-app-3");
    expect(third.name).toBe("my+app");
  });

  it("keeps non-ASCII (e.g. Chinese) folder names distinct and falls back to remote basename when available", async () => {
    const dirA = path.join(tmpRoot, "dev", "前端项目");
    const dirB = path.join(tmpRoot, "dev", "后端项目");
    const dirC = path.join(tmpRoot, "dev", "管理后台");
    await initTempGitRepo(dirA);
    await initTempGitRepo(dirB);
    await initTempGitRepo(dirC, "git@github.com:acme/admin-portal.git");

    const repoA = await cp.registerLocalOrRemoteRepo({ localPath: dirA });
    const repoB = await cp.registerLocalOrRemoteRepo({ localPath: dirB });
    const repoC = await cp.registerLocalOrRemoteRepo({ localPath: dirC });

    expect(new Set([repoA.id, repoB.id, repoC.id]).size).toBe(3);
    expect(repoA.name).toBe("前端项目");
    expect(repoA.slug).toBe("repo");
    expect(repoB.name).toBe("后端项目");
    expect(repoB.slug).toBe("repo-2");
    expect(repoC.name).toBe("管理后台");
    expect(repoC.slug).toBe("admin-portal");
  });

  it("does not overwrite an existing local checkout on the same node when registering a second clone of the same remote", () => {
    const mainClone = cp.registerRepo({
      localPath: "/dev/vael-main",
      remoteUrl: "git@github.com:Sovea/Vael.git",
    });
    const expClone = cp.registerRepo({
      localPath: "/dev/vael-exp",
      remoteUrl: "git@github.com:Sovea/Vael.git",
    });

    expect(mainClone.id).not.toBe(expClone.id);
    expect(mainClone.slug).toBe("vael-main");
    expect(expClone.slug).toBe("vael-exp");
    expect(cp.getRepo(mainClone.id).locations[0]?.localPath).toBe("/dev/vael-main");
    expect(cp.getRepo(expClone.id).locations[0]?.localPath).toBe("/dev/vael-exp");
  });

  it("still links the same remoteUrl across different machines onto one logical repository", () => {
    const remoteNode = new LocalInProcessNode({
      nodeId: "node_macbook",
      name: "MacBook",
      dataDir: path.join(tmpRoot, "mac-data"),
      registryUrl: "http://127.0.0.1:1/unreachable",
    });
    cp.registerNodeExecutor(remoteNode);

    const linuxRepo = cp.registerRepo({
      nodeId: cp.localNodeId,
      localPath: "/home/ubuntu/dev/Vael",
      remoteUrl: "git@github.com:Sovea/Vael.git",
    });
    const macRepo = cp.registerRepo({
      nodeId: "node_macbook",
      localPath: "/Users/dev/Vael",
      remoteUrl: "git@github.com:Sovea/Vael.git",
    });

    expect(macRepo.id).toBe(linuxRepo.id);
    expect(macRepo.locations).toHaveLength(2);
    expect(macRepo.locations.map((l) => l.nodeId).sort()).toEqual(
      [cp.localNodeId, "node_macbook"].sort(),
    );
  });

  it("idempotently updates metadata when re-registering the exact same local path", () => {
    const first = cp.registerRepo({
      localPath: "/dev/web-app/",
      summary: "Initial summary",
    });
    const second = cp.registerRepo({
      localPath: "/dev/web-app",
      envCopyPatterns: [".env.local"],
    });

    expect(second.id).toBe(first.id);
    expect(second.slug).toBe(first.slug);
    expect(second.summary).toBe("Initial summary");
    expect(second.envCopyPatterns).toEqual([".env.local"]);
    expect(cp.listRepos()).toHaveLength(1);
  });

  it("disambiguates remote-only repositories sharing a basename using the remote owner", () => {
    const orgA = cp.registerRepo({ remoteUrl: "https://github.com/org-a/api.git" });
    const orgB = cp.registerRepo({ remoteUrl: "https://github.com/org-b/api.git" });

    expect(orgA.id).not.toBe(orgB.id);
    expect(orgA.slug).toBe("api");
    expect(orgB.slug).toBe("org-b-api");
  });

  it("explicitly binds a local checkout on another node to an existing repoId without duplicating", () => {
    const remoteNode = new LocalInProcessNode({
      nodeId: "node_macbook",
      name: "MacBook",
      dataDir: path.join(tmpRoot, "mac-link-data"),
      registryUrl: "http://127.0.0.1:1/unreachable",
    });
    cp.registerNodeExecutor(remoteNode);

    const existing = cp.registerRepo({
      nodeId: cp.localNodeId,
      localPath: "/home/ubuntu/dev/vael",
      remoteUrl: "git@github.com:Sovea/Vael.git",
      summary: "Primary repo",
    });

    // Even if the local checkout on MacBook has a fork remote or no remoteUrl, passing repoId binds to `existing`.
    const linked = cp.registerRepo({
      repoId: existing.id,
      nodeId: "node_macbook",
      localPath: "/Users/dev/vael-fork",
      remoteUrl: "https://github.com/fork/vael.git",
    });

    expect(linked.id).toBe(existing.id);
    expect(linked.slug).toBe(existing.slug);
    expect(linked.summary).toBe("Primary repo");
    expect(linked.remoteUrl).toBe(existing.remoteUrl);
    expect(linked.locations).toHaveLength(2);
    expect(linked.locations.find((l) => l.nodeId === "node_macbook")?.localPath).toBe(
      "/Users/dev/vael-fork",
    );

    // Rejects binding a local path that is already linked to a different repo on the same node.
    const other = cp.registerRepo({
      nodeId: "node_macbook",
      localPath: "/Users/dev/other-app",
    });
    expect(() =>
      cp.registerRepo({
        repoId: existing.id,
        nodeId: "node_macbook",
        localPath: "/Users/dev/other-app",
      }),
    ).toThrow(/already linked to repository/);
    expect(cp.getRepo(other.id).locations[0]?.localPath).toBe("/Users/dev/other-app");

    // Unlink a single device's directory without removing the logical repo or peer device binding
    const afterUnlink = cp.removeRepoLocation(existing.id, "node_macbook");
    expect(afterUnlink.locations).toHaveLength(1);
    expect(afterUnlink.locations[0]?.nodeId).toBe(cp.localNodeId);

    // Reject unlinking the only local location of a repo without a remoteUrl
    expect(() => cp.removeRepoLocation(other.id, "node_macbook")).toThrow(/no remote URL/i);
  });
});
