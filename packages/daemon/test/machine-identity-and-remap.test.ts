import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LEGACY_LOCAL_NODE_ID, readMachineIdentitySync } from "@vael/node";
import { BRAND } from "@vael/shared";
import { afterEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { openVaelDatabase, remapNodeIdInDatabase } from "../src/db/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initTempGitRepo(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@vael.dev"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Vael Test"], { cwd: dir, stdio: "ignore" });
  await writeFile(path.join(dir, "README.md"), "# Test repo\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir, stdio: "ignore" });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("persistent machine node identity and transactional remap", () => {
  it("assigns a persistent non-legacy nodeId on fresh hubs and keeps it across restarts", async () => {
    const dataDir = await makeTempDir("vael-hub-id-");

    const cp1 = new VaelControlPlane({ dataDir, enableMockAgent: true });
    await cp1.start();
    const firstId = cp1.localNodeId;
    expect(firstId).not.toBe(LEGACY_LOCAL_NODE_ID);
    expect(firstId.startsWith("node_")).toBe(true);
    expect(cp1.getRuntimeHealth().localNodeId).toBe(firstId);
    expect(readMachineIdentitySync(dataDir)?.nodeId).toBe(firstId);
    await cp1.stop();

    const cp2 = new VaelControlPlane({ dataDir, enableMockAgent: true });
    await cp2.start();
    expect(cp2.localNodeId).toBe(firstId);
    expect(cp2.listNodes().map((n) => n.id)).toEqual([firstId]);
    await cp2.stop();
  });

  it("adopts existing legacy node_local database rows seamlessly across upgrades", async () => {
    const dataDir = await makeTempDir("vael-legacy-adopt-");
    const dbPath = path.join(dataDir, `${BRAND.cli}.db`);

    const dbHandle = openVaelDatabase(dbPath);
    dbHandle.sqlite
      .prepare(
        `INSERT INTO nodes (id, name, transport, connection_mode, os, arch, status, created_at, updated_at)
         VALUES (?, ?, 'in_process', 'in_process', 'linux', 'x64', 'online', 1000, 1000)`,
      )
      .run(LEGACY_LOCAL_NODE_ID, "legacy-host");
    dbHandle.close();

    const cp = new VaelControlPlane({ dataDir, enableMockAgent: true });
    await cp.start();
    expect(cp.localNodeId).toBe(LEGACY_LOCAL_NODE_ID);
    expect(cp.listNodes().map((n) => n.id)).toEqual([LEGACY_LOCAL_NODE_ID]);
    await cp.stop();
  });

  it("remaps legacy node_local to a persistent machine ID across all tables and JSON columns atomically", async () => {
    const dataDir = await makeTempDir("vael-remap-");
    const repoDir = await makeTempDir("vael-remap-repo-");
    await initTempGitRepo(repoDir);

    const cp = new VaelControlPlane({
      dataDir,
      localNodeId: LEGACY_LOCAL_NODE_ID,
      enableMockAgent: true,
    });
    await cp.start();

    const repo = await cp.registerLocalOrRemoteRepo({
      localPath: repoDir,
      slug: "sample-repo",
      nodeId: LEGACY_LOCAL_NODE_ID,
    });
    const task = await cp.createTask({
      title: "Migrate hub identity",
      specMd: "Verify foreign keys and checkpoints survive remap",
      preferredNodeId: LEGACY_LOCAL_NODE_ID,
    });
    await cp.mountTaskRepo(task.id, {
      repoRef: repo.slug,
      nodeId: LEGACY_LOCAL_NODE_ID,
      mountMode: "direct",
    });

    for (const id of ["pinned", "automatic"]) {
      cp.integrations.grant({
        id,
        label: id,
        tokenHash: id === "pinned" ? "a".repeat(64) : "b".repeat(64),
        nodeId: id === "pinned" ? LEGACY_LOCAL_NODE_ID : undefined,
        initialRepos: [repo.id],
        permissionMode: "ask",
        readOnly: true,
      });
    }

    // Seed JSON array records referencing legacy node_local
    cp.sqlite
      .prepare(
        `INSERT INTO run_checkpoints (id, task_id, run_id, kind, repos_json, created_at)
         VALUES ('ckpt_1', ?, NULL, 'manual', ?, 1000)`,
      )
      .run(
        task.id,
        JSON.stringify([{ nodeId: LEGACY_LOCAL_NODE_ID, repoId: repo.id, headSha: "abc" }]),
      );
    cp.sqlite
      .prepare(
        `INSERT INTO task_rewinds (id, task_id, target_run_id, prev_sessions_json, created_at)
         VALUES ('rw_1', ?, 'run_1', ?, 1000)`,
      )
      .run(
        task.id,
        JSON.stringify([{ nodeId: LEGACY_LOCAL_NODE_ID, alias: "lead", providerSessionId: "s1" }]),
      );

    // Refuses remapping while the node executor is still online in memory
    expect(() => cp.remapNodeId(LEGACY_LOCAL_NODE_ID, "node_macbook_1234abcd")).toThrow(
      /Cannot remap active online node/,
    );

    await cp.stop();

    // Perform offline remap against SQLite
    const dbPath = path.join(dataDir, `${BRAND.cli}.db`);
    const dbHandle = openVaelDatabase(dbPath);
    const result = remapNodeIdInDatabase(
      dbHandle.sqlite,
      LEGACY_LOCAL_NODE_ID,
      "node_macbook_1234abcd",
    );
    expect(result.fromNodeId).toBe(LEGACY_LOCAL_NODE_ID);
    expect(result.toNodeId).toBe("node_macbook_1234abcd");
    expect(result.updatedTables.nodes).toBe(1);
    expect(result.updatedTables.node_repos).toBe(1);
    expect(result.updatedTables.tasks).toBe(1);
    expect(result.updatedTables.task_repos).toBe(1);
    expect(result.updatedTables.run_checkpoints).toBe(1);
    expect(result.updatedTables.task_rewinds).toBe(1);
    expect(result.updatedTables.integration_clients).toBe(1);

    // Verify JSON columns updated cleanly and FK check passes
    const ckpt = dbHandle.sqlite
      .prepare("SELECT repos_json FROM run_checkpoints WHERE id = 'ckpt_1'")
      .get() as { repos_json: string };
    expect(JSON.parse(ckpt.repos_json)).toEqual([
      { nodeId: "node_macbook_1234abcd", repoId: repo.id, headSha: "abc" },
    ]);
    const rw = dbHandle.sqlite
      .prepare("SELECT prev_sessions_json FROM task_rewinds WHERE id = 'rw_1'")
      .get() as { prev_sessions_json: string };
    expect(JSON.parse(rw.prev_sessions_json)).toEqual([
      { nodeId: "node_macbook_1234abcd", alias: "lead", providerSessionId: "s1" },
    ]);
    expect(dbHandle.sqlite.pragma("foreign_key_check")).toEqual([]);
    dbHandle.close();

    // Reopen control plane: adopts the remapped persistent identity seamlessly
    const cpAfter = new VaelControlPlane({ dataDir, enableMockAgent: true });
    await cpAfter.start();
    expect(cpAfter.localNodeId).toBe("node_macbook_1234abcd");
    const grants = cpAfter.integrations.list();
    expect(grants.find((grant) => grant.id === "pinned")).toMatchObject({
      nodeId: cpAfter.localNodeId,
      initialRepos: [repo.id],
      permissionMode: "ask",
      readOnly: true,
    });
    expect(grants.find((grant) => grant.id === "automatic")?.nodeId).toBeUndefined();
    const taskAfter = cpAfter.getTask(task.id);
    expect(taskAfter?.preferredNodeId).toBe("node_macbook_1234abcd");
    expect(taskAfter?.mounts[0]?.nodeId).toBe("node_macbook_1234abcd");
    await cpAfter.stop();
  });
});
