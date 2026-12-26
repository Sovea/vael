import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execGit, LocalInProcessNode, VaelNodeWsClient } from "@vael/node";
import type { TaskRepoDiff } from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { VaelServer } from "../src/server.js";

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

describe("Vael M3 Cross-Repo & Multi-Device Diff Inspector", () => {
  let tmpRoot: string;
  let hubDataDir: string;
  let localReposRoot: string;
  let remoteDataDir: string;
  let remoteReposRoot: string;
  let cp: VaelControlPlane;
  let server: VaelServer;
  let hubUrl: string;
  let hubWsNodeUrl: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-m3-"));
    hubDataDir = path.join(tmpRoot, "hub-data");
    localReposRoot = path.join(tmpRoot, "local-dev");
    remoteDataDir = path.join(tmpRoot, "remote-data");
    remoteReposRoot = path.join(tmpRoot, "remote-dev");
    await Promise.all([
      mkdir(localReposRoot, { recursive: true }),
      mkdir(remoteReposRoot, { recursive: true }),
    ]);

    const localNode = new LocalInProcessNode({
      dataDir: hubDataDir,
      registryUrl: "http://127.0.0.1:1/unreachable",
    });
    cp = new VaelControlPlane({
      dataDir: hubDataDir,
      localNode,
      outboxPollIntervalMs: 60_000,
    });
    server = new VaelServer(cp, {
      host: "127.0.0.1",
      port: 0,
      webDistDir: null,
    });
    const bound = await server.start();
    hubUrl = bound.url;
    hubWsNodeUrl = `ws://${bound.host}:${bound.port}/ws/node`;
  });

  afterEach(async () => {
    await server.stop();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("aggregates tracked modifications and untracked new files across local and remote WS nodes", async () => {
    const webDir = path.join(localReposRoot, "web-app");
    const sdkDir = path.join(remoteReposRoot, "auth-sdk");

    await initTempGitRepo(webDir, {
      "src/app.ts": "export const version = 1;\n",
    });
    await initTempGitRepo(sdkDir, {
      "src/token.ts": "export const ttl = 60;\n",
    });

    const remoteClient = new VaelNodeWsClient({
      nodeId: "node_remote_diff",
      name: "remote-mac",
      dataDir: remoteDataDir,
      hubWsUrl: hubWsNodeUrl,
      autoReconnect: false,
      registryUrl: "http://127.0.0.1:1/unreachable",
    });
    await remoteClient.connect();

    try {
      await cp.registerLocalOrRemoteRepo({
        localPath: path.join(localReposRoot, "web-app"),
        nodeId: cp.localNodeId,
      });
      await cp.registerLocalOrRemoteRepo({
        localPath: path.join(remoteReposRoot, "auth-sdk"),
        nodeId: "node_remote_diff",
      });

      const task = await cp.createTask({
        title: "Cross-repo auth upgrade",
        specMd: "Update both web-app and auth-sdk",
      });

      const webMount = await cp.mountTaskRepo(task.id, {
        repoRef: "web-app",
        fetchRemote: false,
      });
      const sdkMount = await cp.mountTaskRepo(task.id, {
        repoRef: "auth-sdk",
        fetchRemote: false,
      });

      // Modify tracked file in local web-app worktree
      await writeFile(
        path.join(webMount.worktreePath, "src/app.ts"),
        "export const version = 2;\nexport const refresh = true;\n",
        "utf8",
      );

      // Add a brand-new untracked file + edit tracked file in remote auth-sdk worktree
      await writeFile(
        path.join(sdkMount.worktreePath, "src/token.ts"),
        "export const ttl = 300;\n",
        "utf8",
      );
      await writeFile(
        path.join(sdkMount.worktreePath, "src/refresh.ts"),
        "export function rotateToken() {\n  return 'ok';\n}\n",
        "utf8",
      );

      const res = await fetch(`${hubUrl}/api/tasks/${task.id}/diff`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { diffs: TaskRepoDiff[] };
      expect(body.diffs).toHaveLength(2);

      const webDiff = body.diffs.find((d) => d.mountSlug === "web-app");
      expect(webDiff?.nodeId).toBe(cp.localNodeId);
      expect(webDiff?.totalAdditions).toBe(2);
      expect(webDiff?.totalDeletions).toBe(1);
      expect(webDiff?.files[0]?.patch).toContain("export const refresh = true;");

      const sdkDiff = body.diffs.find((d) => d.mountSlug === "auth-sdk");
      expect(sdkDiff?.nodeId).toBe("node_remote_diff");
      expect(sdkDiff?.files.map((f) => f.path)).toEqual(["src/refresh.ts", "src/token.ts"]);
      const newFile = sdkDiff?.files.find((f) => f.path === "src/refresh.ts");
      expect(newFile?.status).toBe("untracked");
      expect(newFile?.additions).toBe(3);
      expect(newFile?.patch).toContain("+++ b/src/refresh.ts");
      expect(newFile?.patch).toContain("+export function rotateToken()");

      // If remote node disconnects, diff gracefully returns local diff + clean offline warning for remote mount
      await remoteClient.disconnect();
      await new Promise((r) => setTimeout(r, 80));

      const partialDiffs = await cp.getTaskDiff(task.id);
      const remoteOffline = partialDiffs.find((d) => d.mountSlug === "auth-sdk");
      expect(remoteOffline?.error).toContain("offline");
      const localStillWorks = partialDiffs.find((d) => d.mountSlug === "web-app");
      expect(localStillWorks?.error).toBeNull();
      expect(localStillWorks?.files).toHaveLength(1);
    } finally {
      await remoteClient.disconnect();
    }
  });
});
