import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LEGACY_LOCAL_NODE_ID } from "@vael/node";
import {
  BRAND,
  buildHubHandoffUri,
  type HubHandoffPushResult,
  type HubHandoffReceiveCodeResponse,
  type HubHandoffStatusResponse,
  parseHubHandoffInput,
} from "@vael/shared";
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

  it("parses and builds vael-handoff:// URIs with alternate candidates", () => {
    const uri = buildHubHandoffUri("http://100.64.0.12:7420", "ABCD-2345-EFGH", [
      "http://192.168.1.50:7420",
      "https://mac-mini.ts.net:7420",
    ]);
    expect(uri).toBe(
      `${BRAND.cli}-handoff://100.64.0.12:7420?alt=192.168.1.50:7420,https://mac-mini.ts.net:7420#ABCD-2345-EFGH`,
    );
    const parsed = parseHubHandoffInput(uri);
    expect(parsed.matchedCombined).toBe(true);
    expect(parsed.url).toBe("http://100.64.0.12:7420");
    expect(parsed.code).toBe("ABCD-2345-EFGH");
    expect(parsed.urls).toEqual([
      "http://100.64.0.12:7420",
      "http://192.168.1.50:7420",
      "https://mac-mini.ts.net:7420",
    ]);

    const httpsUri = buildHubHandoffUri("https://hub.example.com", "2345-6789-ABCD");
    expect(httpsUri).toBe(`${BRAND.cli}-handoffs://hub.example.com#2345-6789-ABCD`);
    const parsedHttps = parseHubHandoffInput(httpsUri);
    expect(parsedHttps.url).toBe("https://hub.example.com");
    expect(parsedHttps.code).toBe("2345-6789-ABCD");
  });

  it("supports seamless server-to-server Hub A -> Hub B push with one-time receive code, hot-reload, existing paired node promotion, and split-brain lock", async () => {
    const dirA = await makeTempDir("vael-live-handoff-a-");
    const dirB = await makeTempDir("vael-live-handoff-b-");
    const tokenB = "vt_target_secret_token_for_hub_b";

    const cpA = new VaelControlPlane({ dataDir: dirA, enableMockAgent: true });
    const cpB = new VaelControlPlane({ dataDir: dirB, enableMockAgent: true });
    const serverA = new VaelServer(cpA, { host: "127.0.0.1", port: 0, webDistDir: null });
    const serverB = new VaelServer(cpB, {
      host: "127.0.0.1",
      port: 0,
      authToken: tokenB,
      webDistDir: null,
    });

    const boundA = await serverA.start();
    const boundB = await serverB.start();

    try {
      const nodeIdA = cpA.localNodeId;
      const nodeIdB = cpB.localNodeId;
      expect(nodeIdA).toBeTruthy();
      expect(nodeIdB).toBeTruthy();
      expect(nodeIdA).not.toBe(nodeIdB);

      // Seed Hub A with a task, an attachment, and simulate Machine B already paired as a direct-link node on Hub A
      const taskA = await cpA.createTask({
        title: "Seamless Web Handoff Task",
        specMd: "Move cleanly from Hub A to Hub B without restarting Hub B",
      });
      const attPath = path.join(dirA, "attachments", taskA.id, "spec.txt");
      await mkdir(path.dirname(attPath), { recursive: true });
      await writeFile(attPath, "handoff-payload", "utf8");

      const now = Date.now();
      cpA.sqlite
        .prepare(
          `INSERT INTO nodes (
             id, name, transport, connection_mode, endpoint_url, os, arch,
             tags_json, agents_json, max_concurrency, status, capabilities_json,
             update_strategy, last_heartbeat_at, created_at, updated_at
           ) VALUES (?, 'Mac-Mini-B', 'ws', 'hub_outbound', 'http://192.168.1.88:7421', 'darwin', 'arm64', '[]', '["mock"]', 4, 'offline', '[]', 'manual', ?, ?, ?)`,
        )
        .run(nodeIdB, now, now, now);
      cpA.sqlite
        .prepare(
          `INSERT INTO node_links (node_id, endpoint_url, outbound_token, paired_at, updated_at)
           VALUES (?, 'http://192.168.1.88:7421', 'stale_outbound_token_to_b', ?, ?)`,
        )
        .run(nodeIdB, now, now);

      // Hub A handoff status lists paired Machine B with suggested Hub URL (:7420)
      const statusBeforeRes = await fetch(`${boundA.url}/api/system/hub-handoff/status`);
      expect(statusBeforeRes.status).toBe(200);
      const statusBefore = (await statusBeforeRes.json()) as HubHandoffStatusResponse;
      expect(statusBefore.migrated).toBeNull();
      const machineBHint = statusBefore.pairedMachines.find((m) => m.nodeId === nodeIdB);
      expect(machineBHint?.suggestedHubUrl).toBe(`http://192.168.1.88:${BRAND.defaultHubPort}`);

      // 1. Hub B generates a one-time handoff receive code (authenticated with Hub B's Bearer token)
      const receiveRes = await fetch(`${boundB.url}/api/system/hub-handoff/receive-code`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokenB}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ttlSeconds: 300 }),
      });
      expect(receiveRes.status).toBe(201);
      const issued = (await receiveRes.json()) as HubHandoffReceiveCodeResponse;
      expect(issued.code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/);
      expect(issued.targetNodeId).toBe(nodeIdB);

      // Build explicit loopback handoff URI targeting boundB directly
      const loopbackHandoffUri = buildHubHandoffUri(boundB.url, issued.code);

      // 2. Hub A pushes directly server-to-server to Hub B using ONLY the one-time receive link (no tokenB!)
      const pushRes = await fetch(`${boundA.url}/api/system/hub-handoff/push`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          targetUrl: loopbackHandoffUri,
          force: true,
        }),
      });
      expect(pushRes.status).toBe(200);
      const pushed = (await pushRes.json()) as HubHandoffPushResult;
      expect(pushed.ok).toBe(true);
      expect(pushed.targetUrl).toBe(boundB.url);
      expect(pushed.reloaded).toBe(true);
      expect(pushed.restartRequired).toBe(false);
      expect(pushed.promotedExistingNode).toBe(true);
      expect(pushed.tasksImported).toBe(1);
      expect(pushed.attachmentsRestored).toBe(1);
      expect(pushed.migrated?.migratedToUrl).toBe(boundB.url);
      expect(pushed.reattachCommand).toContain(
        `${BRAND.cli} down && ${BRAND.cli} node join ${boundB.url}`,
      );
      expect(pushed.reattachCommand).toContain(`--code ${pushed.reattachPairingCode}`);
      expect(pushed.reattachCommand).toContain(`--data-dir ${dirA}`);

      // 3. Hub B hot-reloaded in place (HTTP server never stopped!) and immediately serves Hub A's task & promoted node
      const tasksBRes = await fetch(`${boundB.url}/api/tasks`, {
        headers: { Authorization: `Bearer ${tokenB}` },
      });
      expect(tasksBRes.status).toBe(200);
      const tasksBJson = (await tasksBRes.json()) as {
        tasks: Array<{ id: string; title: string }>;
      };
      expect(tasksBJson.tasks.map((t) => t.id)).toContain(taskA.id);

      const nodesBRes = await fetch(`${boundB.url}/api/nodes`, {
        headers: { Authorization: `Bearer ${tokenB}` },
      });
      const nodesBJson = (await nodesBRes.json()) as {
        nodes: Array<{ id: string; transport: string; status: string; connectionMode: string }>;
      };
      expect(nodesBJson.nodes).toHaveLength(2);
      const promotedB = nodesBJson.nodes.find((n) => n.id === nodeIdB);
      const retiredA = nodesBJson.nodes.find((n) => n.id === nodeIdA);
      expect(promotedB?.transport).toBe("in_process");
      expect(promotedB?.status).toBe("online");
      expect(retiredA?.transport).toBe("ws");
      expect(retiredA?.connectionMode).toBe("node_outbound");

      // Stale node_links pointing to nodeIdB were cleared so Hub B never dials itself
      expect(serverB.controlPlane.getOutboundNodeLink(nodeIdB)).toBeNull();

      // Attachment restored byte-for-byte on Hub B
      expect(await readFile(path.join(dirB, "attachments", taskA.id, "spec.txt"), "utf8")).toBe(
        "handoff-payload",
      );

      // 4. Re-using the consumed one-time receive code is rejected (401)
      const replayRes = await fetch(`${boundB.url}/api/system/hub-bundle/import?force=1`, {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-Vael-Handoff-Code": issued.code,
        },
        body: new Uint8Array([1, 2, 3, 4]),
      });
      expect(replayRes.status).toBe(401);

      // 5. Re-attach pairing code works immediately on the hot-reloaded Hub B
      const pairRes = await fetch(`${boundB.url}/api/nodes/pair-exchange`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pairingCode: pushed.reattachPairingCode,
          nodeId: nodeIdA,
          name: "Old-Hub-A",
        }),
      });
      expect(pairRes.status).toBe(200);
      const pairJson = (await pairRes.json()) as { nodeId: string; nodeToken: string };
      expect(pairJson.nodeId).toBe(nodeIdA);
      expect(pairJson.nodeToken.length).toBeGreaterThan(10);

      // 6. Hub A is locked read-only (default-deny split-brain guard) and reports migrated state on /health
      const healthARes = await fetch(`${boundA.url}/health`);
      const healthA = (await healthARes.json()) as { migrated: { migratedToUrl: string } | null };
      expect(healthA.migrated?.migratedToUrl).toBe(boundB.url);

      // All mutating HTTP verbs (POST, PATCH, PUT, DELETE) are blocked by default
      const blockedTaskRes = await fetch(`${boundA.url}/api/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Should be blocked on retired Hub" }),
      });
      expect(blockedTaskRes.status).toBe(409);

      const blockedPatchRes = await fetch(`${boundA.url}/api/tasks/${taskA.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Blocked rename" }),
      });
      expect(blockedPatchRes.status).toBe(409);

      const blockedSettingsRes = await fetch(`${boundA.url}/api/settings`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ counselEnabled: true }),
      });
      expect(blockedSettingsRes.status).toBe(409);

      const blockedDeleteRes = await fetch(`${boundA.url}/api/tasks/${taskA.id}`, {
        method: "DELETE",
      });
      expect(blockedDeleteRes.status).toBe(409);

      // Explicitly allowlisted read-only POST endpoints remain accessible for inspection
      const readFilesRes = await fetch(`${boundA.url}/api/tasks/${taskA.id}/files/list`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(readFilesRes.status).not.toBe(409);

      const wsTicketRes = await fetch(`${boundA.url}/api/ws-tickets`, { method: "POST" });
      expect(wsTicketRes.status).toBe(201);

      // 7. Unlocking Hub A clears the split-brain lock and restores normal writes
      const unlockRes = await fetch(`${boundA.url}/api/system/hub-handoff/clear`, {
        method: "POST",
      });
      expect(unlockRes.status).toBe(200);

      const allowedTaskRes = await fetch(`${boundA.url}/api/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Allowed after unlock" }),
      });
      expect(allowedTaskRes.status).toBe(201);
    } finally {
      await serverA.stop();
      await serverB.stop();
    }
  });
});
