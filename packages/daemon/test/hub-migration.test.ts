import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LEGACY_LOCAL_NODE_ID } from "@vael/node";
import { afterEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { exportHubBundle, importHubBundle } from "../src/hub-migration.js";
import { VaelServer } from "../src/server.js";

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
  await writeFile(path.join(dir, "README.md"), "# Sample\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir, stdio: "ignore" });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Hub Handoff migration (exportHubBundle / importHubBundle + HTTP)", () => {
  it("migrates a legacy node_local Hub to a new Mac mini Hub with zero collision, preserved attachments, and working re-attach pairing code", async () => {
    const oldDataDir = await makeTempDir("vael-handoff-old-");
    const newDataDir = await makeTempDir("vael-handoff-new-");
    const repoDir = await makeTempDir("vael-handoff-repo-");
    const bundleDir = await makeTempDir("vael-handoff-bundle-");
    await initTempGitRepo(repoDir);

    // 1. Seed Machine A (legacy node_local Hub) with repo, task, mount, local workspace file, and attachment
    const oldCp = new VaelControlPlane({
      dataDir: oldDataDir,
      localNodeId: LEGACY_LOCAL_NODE_ID,
      enableMockAgent: true,
    });
    await oldCp.start();

    const repo = await oldCp.registerLocalOrRemoteRepo({
      localPath: repoDir,
      slug: "mobile-app",
      nodeId: LEGACY_LOCAL_NODE_ID,
    });
    const task = await oldCp.createTask({
      title: "Migrate Hub to Mac mini",
      specMd: "Ensure tasks, mounts, and attachments survive cleanly",
      preferredNodeId: LEGACY_LOCAL_NODE_ID,
    });
    await oldCp.mountTaskRepo(task.id, {
      repoRef: repo.slug,
      nodeId: LEGACY_LOCAL_NODE_ID,
      mountMode: "direct",
    });

    // Write a local workspace artifact that MUST stay on Machine A untouched (not bundled)
    const workspaceFile = path.join(oldDataDir, "tasks", task.id, "workspace", "local-note.txt");
    await mkdir(path.dirname(workspaceFile), { recursive: true });
    await writeFile(workspaceFile, "keep on macbook", "utf8");

    // Write a Hub attachment that MUST be included in the bundle and restored on Machine B
    const attachmentFile = path.join(oldDataDir, "attachments", task.id, "diagram.png");
    await mkdir(path.dirname(attachmentFile), { recursive: true });
    const attachmentBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x42]);
    await writeFile(attachmentFile, attachmentBytes);

    // 2. Export via live HTTP endpoint on Machine A
    const oldServer = new VaelServer(oldCp, { host: "127.0.0.1", port: 0, webDistDir: null });
    const oldBound = await oldServer.start();
    const httpExportRes = await fetch(`${oldBound.url}/api/system/hub-bundle/export`, {
      method: "POST",
    });
    expect(httpExportRes.status).toBe(200);
    const remappedSourceNodeId = httpExportRes.headers.get("x-vael-source-node-id");
    expect(remappedSourceNodeId).toBeTruthy();
    expect(remappedSourceNodeId).not.toBe(LEGACY_LOCAL_NODE_ID);
    expect(httpExportRes.headers.get("x-vael-remapped-legacy")).toBe("1");
    const bundleBuffer = Buffer.from(await httpExportRes.arrayBuffer());
    await oldServer.stop();

    // Verify Machine A's live DB and local workspace file were NOT mutated
    expect(await readFile(workspaceFile, "utf8")).toBe("keep on macbook");

    // Also test file-based export/import integrity
    const bundlePath = path.join(bundleDir, "macbook.vael-hub");
    await writeFile(bundlePath, bundleBuffer);

    // 3. Import onto Machine B (Mac mini)
    const imported = importHubBundle({
      targetDataDir: newDataDir,
      bundlePath,
    });
    expect(imported.importedSourceNodeId).toBe(remappedSourceNodeId);
    expect(imported.newMachineNodeId).not.toBe(remappedSourceNodeId);
    expect(imported.newMachineNodeId).not.toBe(LEGACY_LOCAL_NODE_ID);
    expect(imported.tasksImported).toBe(1);
    expect(imported.reposImported).toBe(1);
    expect(imported.attachmentsRestored).toBe(1);
    expect(imported.reattachPairingCode.length).toBeGreaterThanOrEqual(8);

    // Attachment restored byte-for-byte; Machine A's local workspace was NOT copied into Machine B
    const restoredAttachment = path.join(newDataDir, "attachments", task.id, "diagram.png");
    expect(await readFile(restoredAttachment)).toEqual(attachmentBytes);
    expect(existsSync(path.join(newDataDir, "tasks", task.id, "workspace", "local-note.txt"))).toBe(
      false,
    );

    // 4. Boot Machine B's new Hub ControlPlane: registers Machine B's own distinct localNodeId,
    //    while preserving Machine A as an offline ws/node_outbound node with all mounts intact!
    const newCp = new VaelControlPlane({ dataDir: newDataDir, enableMockAgent: true });
    await newCp.start();

    expect(newCp.localNodeId).toBe(imported.newMachineNodeId);
    const allNodes = newCp.listNodes();
    expect(allNodes).toHaveLength(2);
    const oldMachineNode = allNodes.find((n) => n.id === remappedSourceNodeId);
    const newMachineNode = allNodes.find((n) => n.id === imported.newMachineNodeId);
    expect(oldMachineNode?.transport).toBe("ws");
    expect(oldMachineNode?.connectionMode).toBe("node_outbound");
    expect(oldMachineNode?.status).toBe("offline");
    expect(newMachineNode?.transport).toBe("in_process");
    expect(newMachineNode?.status).toBe("online");

    const migratedTask = newCp.getTask(task.id);
    expect(migratedTask.preferredNodeId).toBe(remappedSourceNodeId);
    expect(migratedTask.mounts[0]?.nodeId).toBe(remappedSourceNodeId);

    // 5. Machine A exchanges the minted re-attach pairing code using its preserved nodeId
    const exchanged = newCp.exchangeHubPairingCode({
      pairingCode: imported.reattachPairingCode,
      nodeId: remappedSourceNodeId ?? undefined,
      name: "MacBook-Pro",
    });
    expect(exchanged.nodeId).toBe(remappedSourceNodeId);
    expect(exchanged.nodeToken.length).toBeGreaterThan(10);

    await newCp.stop();
  });

  it("refuses to overwrite an existing target DB without force and rejects corrupted bundles", async () => {
    const srcDir = await makeTempDir("vael-handoff-src-");
    const dstDir = await makeTempDir("vael-handoff-dst-");

    const srcCp = new VaelControlPlane({ dataDir: srcDir, enableMockAgent: true });
    await srcCp.start();
    await srcCp.createTask({ title: "Source task", specMd: "spec" });
    const exported = exportHubBundle({ dataDir: srcDir, sqlite: srcCp.sqlite });
    await srcCp.stop();

    // Seed an existing target DB
    const dstCp = new VaelControlPlane({ dataDir: dstDir, enableMockAgent: true });
    await dstCp.start();
    await dstCp.stop();

    // Without force -> CONFLICT
    expect(() =>
      importHubBundle({ targetDataDir: dstDir, bundleBuffer: exported.buffer, force: false }),
    ).toThrow(/already exists/);

    // With force -> backs up previous DB and succeeds
    const forced = importHubBundle({
      targetDataDir: dstDir,
      bundleBuffer: exported.buffer,
      force: true,
    });
    expect(forced.backupDbPath).toBeTruthy();
    expect(forced.backupDbPath && existsSync(forced.backupDbPath)).toBe(true);

    // Corrupted magic header -> rejected
    const badMagic = Buffer.from(exported.buffer);
    badMagic[0] = 0x00;
    expect(() =>
      importHubBundle({ targetDataDir: dstDir, bundleBuffer: badMagic, force: true }),
    ).toThrow(/unrecognized file header/);
  });
});
