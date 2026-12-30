import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { VaelServer } from "../src/server.js";

describe("Settings & local node metadata persistence across restarts and upgrades", () => {
  let tmpRoot: string;
  let dataDir: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-settings-persist-"));
    dataDir = path.join(tmpRoot, "hub-data");
    await mkdir(dataDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("preserves local embedded node custom name, tags, and sshHost across VaelControlPlane restarts", async () => {
    const cp1 = new VaelControlPlane({
      dataDir,
      enableMockAgent: true,
      outboxPollIntervalMs: 60_000,
    });
    const localNodeId = cp1.localNodeId;
    expect(localNodeId).toBeTruthy();

    cp1.updateNode(localNodeId, {
      name: "My Studio Mac",
      tags: ["gpu", "primary"],
      sshHost: "studio.local",
    });

    const beforeRestart = cp1.getNode(localNodeId);
    expect(beforeRestart.name).toBe("My Studio Mac");
    expect(beforeRestart.tags).toEqual(["gpu", "primary"]);
    expect(beforeRestart.sshHost).toBe("studio.local");
    cp1.stop();

    // Boot a fresh control plane against the same dataDir (simulating cli update restart)
    const cp2 = new VaelControlPlane({
      dataDir,
      enableMockAgent: true,
      outboxPollIntervalMs: 60_000,
    });
    try {
      const afterRestart = cp2.getNode(localNodeId);
      expect(afterRestart.name).toBe("My Studio Mac");
      expect(afterRestart.tags).toEqual(["gpu", "primary"]);
      expect(afterRestart.sshHost).toBe("studio.local");
    } finally {
      cp2.stop();
    }
  });

  it("recovers valid settings when a single field is invalid/obsolete and preserves future unknown keys on update", async () => {
    const cp1 = new VaelControlPlane({
      dataDir,
      disableLocalNode: true,
      outboxPollIntervalMs: 60_000,
    });

    // Simulate a DB row from a newer or partially incompatible schema version
    const mixedRow = {
      defaultLeadAgentId: "claude-code",
      defaultMountMode: "worktree",
      delegationPolicy: "removed_legacy_enum", // invalid in this version
      utilityModel: {
        mode: "custom",
        nodeId: "node_a",
        agentId: "codex",
        model: "gpt-5-mini",
      },
      uiPreferences: {
        locale: "zh-CN",
        theme: "dark",
        sendShortcut: "enter",
        futureUiPref: "v2-only",
      },
      futureSettingFromNextRelease: { alpha: true },
    };

    cp1.sqlite
      .prepare(
        "INSERT OR REPLACE INTO vael_settings(key, value_json, updated_at) VALUES('global', ?, ?)",
      )
      .run(JSON.stringify(mixedRow), Date.now());

    // Lenient read must NOT reset valid fields to defaults
    const loaded = cp1.getSettings();
    expect(loaded.defaultLeadAgentId).toBe("claude-code");
    expect(loaded.defaultMountMode).toBe("worktree");
    expect(loaded.delegationPolicy).toBe("auto"); // only the invalid field falls back
    expect(loaded.utilityModel).toEqual({
      mode: "custom",
      nodeId: "node_a",
      agentId: "codex",
      model: "gpt-5-mini",
    });
    expect(loaded.uiPreferences).toEqual({
      locale: "zh-CN",
      theme: "dark",
      sendShortcut: "enter",
    });

    // Partial update deep-merges utilityModel & uiPreferences and retains unknown future keys
    const updated = cp1.updateSettings({
      utilityModel: { mode: "off" },
      uiPreferences: { diffDefaultStyle: "split" },
    });
    expect(updated.defaultMountMode).toBe("worktree");
    expect(updated.utilityModel).toEqual({
      mode: "off",
      nodeId: "node_a",
      agentId: "codex",
      model: "gpt-5-mini",
    });
    expect(updated.uiPreferences).toEqual({
      locale: "zh-CN",
      theme: "dark",
      sendShortcut: "enter",
      diffDefaultStyle: "split",
    });

    const rawAfter = cp1.sqlite
      .prepare("SELECT value_json FROM vael_settings WHERE key = 'global'")
      .get() as { value_json: string };
    const parsedRawAfter = JSON.parse(rawAfter.value_json) as Record<string, unknown>;
    expect(parsedRawAfter.futureSettingFromNextRelease).toEqual({ alpha: true });
    expect((parsedRawAfter.uiPreferences as Record<string, unknown>).futureUiPref).toBe("v2-only");
    cp1.stop();

    // Restart and verify persisted settings survive cleanly
    const cp2 = new VaelControlPlane({
      dataDir,
      disableLocalNode: true,
      outboxPollIntervalMs: 60_000,
    });
    try {
      const reloaded = cp2.getSettings();
      expect(reloaded.defaultMountMode).toBe("worktree");
      expect(reloaded.utilityModel.agentId).toBe("codex");
      expect(reloaded.uiPreferences).toEqual({
        locale: "zh-CN",
        theme: "dark",
        sendShortcut: "enter",
        diffDefaultStyle: "split",
      });
    } finally {
      cp2.stop();
    }
  });

  it("persists sparse uiPreferences and partial utilityModel patches via PUT /api/settings", async () => {
    const cp = new VaelControlPlane({
      dataDir,
      disableLocalNode: true,
      outboxPollIntervalMs: 60_000,
    });
    const server = new VaelServer(cp, { host: "127.0.0.1", port: 0, webDistDir: null });
    const bound = await server.start();

    try {
      const base = `http://127.0.0.1:${bound.port}`;
      const res1 = await fetch(`${base}/api/settings`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          uiPreferences: {
            locale: "zh-CN",
            theme: "light",
            palette: {
              id: "custom",
              custom: { hue: 204, harmony: "cool-split", chroma: "vivid", tint: "rich" },
            },
          },
          utilityModel: {
            mode: "custom",
            nodeId: "node_1",
            agentId: "claude-code",
            model: "claude-haiku-4-5",
          },
        }),
      });
      expect(res1.status).toBe(200);

      // Second sparse update must preserve prior uiPreferences & utilityModel subfields
      const res2 = await fetch(`${base}/api/settings`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          uiPreferences: { sendShortcut: "enter" },
          utilityModel: { mode: "auto" },
        }),
      });
      expect(res2.status).toBe(200);
      const body2 = (await res2.json()) as {
        settings: ReturnType<VaelControlPlane["getSettings"]>;
      };

      expect(body2.settings.uiPreferences).toEqual({
        locale: "zh-CN",
        theme: "light",
        palette: {
          id: "custom",
          custom: { hue: 204, harmony: "cool-split", chroma: "vivid", tint: "rich" },
        },
        sendShortcut: "enter",
      });
      expect(body2.settings.utilityModel).toEqual({
        mode: "auto",
        nodeId: "node_1",
        agentId: "claude-code",
        model: "claude-haiku-4-5",
      });
    } finally {
      await server.stop();
    }
  });
});
