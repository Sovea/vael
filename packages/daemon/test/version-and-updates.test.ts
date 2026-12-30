import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalInProcessNode, VaelNodeServer } from "@vael/node";
import {
  CreateTaskInputSchema,
  type NodeRecord,
  type NodeSelfUpdateResult,
  type SystemUpdateStatus,
} from "@vael/shared";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { runMigrations } from "../src/db/migrations.js";
import { VaelServer } from "../src/server.js";
import { UpdateService } from "../src/services/update-service.js";

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 35));
  }
  throw new Error("Timed out waiting for condition");
}

describe("Version negotiation, capability gating, pre-migration backups, and updates", () => {
  let tmpRoot: string;
  let hubDataDir: string;
  let remoteDataDir: string;
  let server: VaelServer | null = null;
  let nodeServer: VaelNodeServer | null = null;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-ver-"));
    hubDataDir = path.join(tmpRoot, "hub-data");
    remoteDataDir = path.join(tmpRoot, "remote-data");
    await mkdir(hubDataDir, { recursive: true });
    await mkdir(remoteDataDir, { recursive: true });
  });

  afterEach(async () => {
    if (server) {
      await server.stop();
      server = null;
    }
    if (nodeServer) {
      await nodeServer.stop();
      nodeServer = null;
    }
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("creates an automatic pre-migration SQLite backup when upgrading an existing database", async () => {
    const dbPath = path.join(tmpRoot, "upgrade.db");
    const sqlite = new Database(dbPath);
    try {
      // Simulate an already-initialized database at schema version 30
      sqlite.exec(`
        CREATE TABLE _vael_migrations (
          version INTEGER PRIMARY KEY,
          name TEXT NOT NULL,
          applied_at INTEGER NOT NULL
        );
        CREATE TABLE nodes (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          transport TEXT NOT NULL,
          connection_mode TEXT NOT NULL DEFAULT 'in_process',
          endpoint_url TEXT,
          last_error TEXT,
          removed_at INTEGER,
          os TEXT NOT NULL,
          arch TEXT NOT NULL,
          ssh_host TEXT,
          tags_json TEXT NOT NULL DEFAULT '[]',
          agents_json TEXT NOT NULL DEFAULT '[]',
          max_concurrency INTEGER NOT NULL DEFAULT 6,
          status TEXT NOT NULL,
          last_heartbeat_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE task_repos (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          node_id TEXT NOT NULL,
          repo_id TEXT NOT NULL,
          mount_slug TEXT NOT NULL,
          worktree_path TEXT NOT NULL,
          branch_name TEXT NOT NULL,
          base_ref TEXT NOT NULL,
          status TEXT NOT NULL,
          mounted_at INTEGER NOT NULL
        );
        CREATE TABLE tasks (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          status TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE TABLE runs (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          status TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        INSERT INTO tasks VALUES ('legacy-task', 'Legacy', 'active', 1, 1);
        INSERT INTO runs VALUES ('legacy-run', 'legacy-task', 'completed', 1);
        CREATE TABLE provider_sessions (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          node_id TEXT NOT NULL,
          alias TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          model TEXT NOT NULL,
          provider_session_id TEXT NOT NULL,
          synced_until_seq INTEGER NOT NULL DEFAULT 0,
          last_active_at INTEGER NOT NULL
        );
        CREATE TABLE artifacts (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          run_id TEXT,
          node_id TEXT,
          kind TEXT NOT NULL,
          title TEXT NOT NULL,
          status TEXT,
          path_or_url TEXT,
          metadata_json TEXT NOT NULL DEFAULT '{}',
          created_at INTEGER NOT NULL
        );
        CREATE TABLE decisions (
          id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          run_id TEXT NOT NULL,
          title TEXT NOT NULL,
          context_md TEXT NOT NULL,
          options_json TEXT NOT NULL,
          allow_freeform INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL,
          selected_option TEXT,
          answer_text TEXT,
          created_at INTEGER NOT NULL,
          answered_at INTEGER,
          resume_pending INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE push_subscriptions (
          id TEXT PRIMARY KEY,
          endpoint TEXT NOT NULL UNIQUE,
          p256dh TEXT NOT NULL,
          auth TEXT NOT NULL,
          device_label TEXT NOT NULL DEFAULT '',
          user_agent TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          last_sent_at INTEGER
        );
      `);
      for (let v = 1; v <= 30; v += 1) {
        sqlite
          .prepare("INSERT INTO _vael_migrations (version, name, applied_at) VALUES (?, ?, ?)")
          .run(v, `m_${v}`, Date.now());
      }

      const res = runMigrations(sqlite, { dbPath });
      expect(res.appliedCount).toBeGreaterThanOrEqual(1);
      expect(
        sqlite.prepare("SELECT integration_turn_id FROM runs WHERE id='legacy-run'").get(),
      ).toEqual({ integration_turn_id: null });
      expect(
        sqlite.prepare("SELECT bot_origin_json FROM tasks WHERE id='legacy-task'").get(),
      ).toEqual({ bot_origin_json: null });
      expect(runMigrations(sqlite).appliedCount).toBe(0);
      expect(res.backupPath).not.toBeNull();
      const files = await readdir(tmpRoot);
      expect(files.some((f) => f.startsWith("upgrade.db.bak-v30-"))).toBe(true);
    } finally {
      sqlite.close();
    }
  });

  it("negotiates capabilities, gates unsupported RPCs cleanly, and triggers remote node.selfUpdate", async () => {
    let observedUpdateInput: {
      targetVersion: string;
      registryUrl?: string;
      waitForIdle: boolean;
    } | null = null;

    nodeServer = new VaelNodeServer({
      nodeId: "node_remote_v2",
      name: "remote-v2",
      dataDir: remoteDataDir,
      host: "127.0.0.1",
      port: 0,
      enableMockAgent: true,
      appVersion: "0.2.0",
      // Intentionally omit terminal.pty.v1 to test graceful capability gating
      capabilities: ["mcp.ws_tunnel.v1", "node.self_update.v1"],
      updateStrategy: "npm",
      onSelfUpdate: async (input) => {
        observedUpdateInput = input;
        return {
          ok: true,
          status: "scheduled",
          currentVersion: "0.2.0",
          targetVersion: input.targetVersion,
          activeRuns: 0,
          message: `Mock scheduled update to ${input.targetVersion}`,
        };
      },
    });
    const boundNode = await nodeServer.start();
    const pair = nodeServer.issuePairingCode();

    const webDir = path.join(tmpRoot, "web-dist");
    await mkdir(webDir, { recursive: true });
    await writeFile(path.join(webDir, "index.html"), "<html><body>v0.4.0</body></html>", "utf8");

    let hubUpdateSpawned: {
      packageName: string;
      targetVersion: string;
      registryUrl: string;
    } | null = null;
    const updateService = new UpdateService({
      dataDir: hubDataDir,
      webDistDir: webDir,
      disableAutoCheck: true,
      packageMeta: {
        packageName: "@acme/vael",
        currentVersion: "0.3.0",
        publishRegistry: "https://npm.internal.acme.test",
        registryUrl: "https://npm.internal.acme.test",
        isPrivate: false,
        updateStrategy: "npm",
        packageDir: tmpRoot,
      },
      queryLatestFn: async () => "0.4.0",
      spawnHubUpdaterFn: (opts) => {
        hubUpdateSpawned = {
          packageName: opts.packageName,
          targetVersion: opts.targetVersion,
          registryUrl: opts.registryUrl,
        };
      },
    });

    const localNode = new LocalInProcessNode({
      dataDir: hubDataDir,
      registryUrl: "http://127.0.0.1:1/unreachable",
    });
    const cp = new VaelControlPlane({
      dataDir: hubDataDir,
      localNode,
      outboxPollIntervalMs: 60_000,
    });
    server = new VaelServer(cp, {
      host: "127.0.0.1",
      port: 0,
      webDistDir: webDir,
      updateService,
    });
    const boundHub = await server.start();

    // 1. /health exposes version, protocol range, and webBuildHash
    const healthRes = await fetch(`${boundHub.url}/health`);
    const health = (await healthRes.json()) as {
      appVersion: string;
      protocolVersion: number;
      minProtocolVersion: number;
      webBuildHash: string;
      hubCapabilities: string[];
    };
    expect(health.appVersion).toBe("0.3.0");
    expect(health.protocolVersion).toBe(1);
    expect(health.minProtocolVersion).toBe(1);
    expect(health.webBuildHash).toHaveLength(12);
    expect(health.hubCapabilities).toContain("hub.node_update.v1");

    // 2. /api/system/update/check queries mocked private registry from publishConfig.registry
    const checkRes = await fetch(`${boundHub.url}/api/system/update/check`, { method: "POST" });
    expect(checkRes.status).toBe(200);
    const { update } = (await checkRes.json()) as { update: SystemUpdateStatus };
    expect(update.packageName).toBe("@acme/vael");
    expect(update.registryUrl).toBe("https://npm.internal.acme.test");
    expect(update.latestVersion).toBe("0.4.0");
    expect(update.updateAvailable).toBe(true);

    // 3. Connect remote node -> persists appVersion, capabilities, updateStrategy
    const connectRes = await fetch(`${boundHub.url}/api/nodes/connect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: boundNode.advertiseUrl, pairingCode: pair.code }),
    });
    expect(connectRes.status).toBe(201);
    await waitUntil(() => cp.getNode("node_remote_v2").status === "online");

    const remoteNode: NodeRecord = cp.getNode("node_remote_v2");
    expect(remoteNode.appVersion).toBe("0.2.0");
    expect(remoteNode.protocolVersion).toBe(1);
    expect(remoteNode.capabilities).toEqual(["mcp.ws_tunnel.v1", "node.self_update.v1"]);
    expect(remoteNode.updateStrategy).toBe("npm");

    // 4. Capability gating blocks interactive terminal cleanly with CAPABILITY_UNSUPPORTED (501)
    const task = await cp.createTask(
      CreateTaskInputSchema.parse({
        title: "Capability check task",
        preferredNodeId: "node_remote_v2",
        autoStart: false,
      }),
    );
    const termRes = await fetch(`${boundHub.url}/api/tasks/${task.id}/terminals`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwdScope: "." }),
    });
    expect(termRes.status).toBe(501);
    const termErr = (await termRes.json()) as { error: { code: string; message: string } };
    expect(termErr.error.code).toBe("CAPABILITY_UNSUPPORTED");
    expect(termErr.error.message).toContain("terminal.pty.v1");

    // 5. Remote node self-update RPC works over the established WS link
    const updateNodeRes = await fetch(`${boundHub.url}/api/nodes/node_remote_v2/update`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ targetVersion: "0.4.0" }),
    });
    expect(updateNodeRes.status).toBe(200);
    const { result } = (await updateNodeRes.json()) as { result: NodeSelfUpdateResult };
    expect(result.ok).toBe(true);
    expect(result.status).toBe("scheduled");
    expect(observedUpdateInput).toEqual({
      targetVersion: "0.4.0",
      registryUrl: "https://npm.internal.acme.test",
      waitForIdle: true,
    });

    // 6. Hub self-update triggers detached updater with resolved private registry
    const applyHubRes = await fetch(`${boundHub.url}/api/system/update/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(applyHubRes.status).toBe(200);
    expect(hubUpdateSpawned).toEqual({
      packageName: "@acme/vael",
      targetVersion: "0.4.0",
      registryUrl: "https://npm.internal.acme.test",
    });
  });

  it("marks a protocol-incompatible remote machine as 'incompatible' with a clear diagnostic", async () => {
    nodeServer = new VaelNodeServer({
      nodeId: "node_future",
      name: "future-node",
      dataDir: remoteDataDir,
      host: "127.0.0.1",
      port: 0,
      enableMockAgent: true,
      appVersion: "9.0.0",
      protocolVersion: 99,
      minProtocolVersion: 99,
    });
    const boundNode = await nodeServer.start();
    const pair = nodeServer.issuePairingCode();

    const localNode = new LocalInProcessNode({
      dataDir: hubDataDir,
      registryUrl: "http://127.0.0.1:1/unreachable",
    });
    const cp = new VaelControlPlane({
      dataDir: hubDataDir,
      localNode,
      outboxPollIntervalMs: 60_000,
    });
    server = new VaelServer(cp, {
      host: "127.0.0.1",
      port: 0,
      webDistDir: null,
      disableAutoUpdateCheck: true,
    });
    const boundHub = await server.start();

    const connectRes = await fetch(`${boundHub.url}/api/nodes/connect`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: boundNode.advertiseUrl, pairingCode: pair.code }),
    });
    expect(connectRes.status).toBe(201);

    await waitUntil(() => cp.getNode("node_future").status === "incompatible");
    const incompatibleNode = cp.getNode("node_future");
    expect(incompatibleNode.status).toBe("incompatible");
    expect(incompatibleNode.appVersion).toBe("9.0.0");
    expect(incompatibleNode.protocolVersion).toBe(99);
    expect(incompatibleNode.lastError).toMatch(/Update the hub/i);
  });
});
