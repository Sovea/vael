import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DesktopConfigStore, LOCAL_HUB_ID } from "../src/main/runtime/hub-persistence.js";
import { probeHubHealth, probeLocalHub } from "../src/main/runtime/hub-probe.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("hub-probe and DesktopConfigStore", () => {
  it("parses valid Vael /health metadata including localNodeId and mode", async () => {
    const fakeFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          ok: true,
          appVersion: "0.4.1",
          protocolVersion: 3,
          localNodeId: "node_studio_9988aabb",
          mode: "embedded",
          tls: { enabled: true },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );

    const res = await probeHubHealth("https://mac-mini.ts.net:7420/some/path", {
      fetchFn: fakeFetch,
    });
    expect(res.reachable).toBe(true);
    expect(res.url).toBe("https://mac-mini.ts.net:7420");
    expect(res.appVersion).toBe("0.4.1");
    expect(res.localNodeId).toBe("node_studio_9988aabb");
    expect(res.mode).toBe("embedded");
    expect(res.tlsEnabled).toBe(true);
  });

  it("falls back from HTTP to HTTPS when probing local Hub", async () => {
    const calls: string[] = [];
    const fakeFetch: typeof fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.startsWith("http://")) {
        throw new Error("ECONNREFUSED");
      }
      return new Response(
        JSON.stringify({
          ok: true,
          appVersion: "0.5.0",
          protocolVersion: 3,
          localNodeId: "node_local_tls_1",
          mode: "hub-only",
          tls: { enabled: true },
        }),
        { status: 200 },
      );
    };

    const res = await probeLocalHub({ fetchFn: fakeFetch });
    expect(calls).toHaveLength(2);
    expect(res.reachable).toBe(true);
    expect(res.url.startsWith("https://127.0.0.1:")).toBe(true);
    expect(res.mode).toBe("hub-only");
    expect(res.localNodeId).toBe("node_local_tls_1");
  });

  it("persists and reloads hubs & prefs atomically and recovers from corrupted files", async () => {
    const dir = await makeTempDir("vael-desktop-cfg-");
    const store = new DesktopConfigStore(dir);

    const initial = store.load();
    expect(initial.hubs.some((h) => h.id === LOCAL_HUB_ID)).toBe(true);
    expect(initial.prefs.closeToTray).toBe(true);

    store.save({
      hubs: [
        ...initial.hubs,
        {
          id: "hub_macmini",
          label: "Mac mini",
          url: "https://mac-mini.ts.net",
          kind: "remote",
          lastConnectedAt: 1234,
          lastVersion: "0.4.0",
          lastLocalNodeId: "node_macmini_1",
        },
      ],
      lastActiveHubId: "hub_macmini",
      prefs: {
        closeToTray: false,
        keepLocalServiceOnQuit: true,
        preferredEditor: "cursor",
      },
    });

    const reloaded = store.load();
    expect(reloaded.hubs).toHaveLength(2);
    expect(reloaded.lastActiveHubId).toBe("hub_macmini");
    expect(reloaded.prefs.closeToTray).toBe(false);
    expect(reloaded.prefs.preferredEditor).toBe("cursor");

    await writeFile(path.join(dir, "vael-desktop.json"), "{corrupt", "utf8");
    const recovered = store.load();
    expect(recovered.hubs).toHaveLength(1);
    expect(recovered.hubs[0]?.id).toBe(LOCAL_HUB_ID);
  });
});
