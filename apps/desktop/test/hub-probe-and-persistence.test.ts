import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  hubPartitionName,
  normalizeHubUrl,
  sanitizeAuthUserAgent,
} from "../src/common/utils/window.js";
import {
  DesktopConfigStore,
  LOCAL_HUB_ID,
  resolveStartupHubTarget,
} from "../src/main/runtime/hub-persistence.js";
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
    expect(initial.prefs.keepLocalServiceOnQuit).toBe(false);
    expect(initial.prefs.reopenLastHubOnStartup).toBe(true);
    expect(initial.prefs.theme).toBe("system");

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
        reopenLastHubOnStartup: false,
        theme: "light",
        locale: "zh-CN",
        preferredEditor: "cursor",
      },
    });

    const reloaded = store.load();
    expect(reloaded.hubs).toHaveLength(2);
    expect(reloaded.lastActiveHubId).toBe("hub_macmini");
    expect(reloaded.prefs.closeToTray).toBe(false);
    expect(reloaded.prefs.keepLocalServiceOnQuit).toBe(true);
    expect(reloaded.prefs.reopenLastHubOnStartup).toBe(false);
    expect(reloaded.prefs.theme).toBe("light");
    expect(reloaded.prefs.locale).toBe("zh-CN");
    expect(reloaded.prefs.preferredEditor).toBe("cursor");

    await writeFile(path.join(dir, "vael-desktop.json"), "{corrupt", "utf8");
    const recovered = store.load();
    expect(recovered.hubs).toHaveLength(1);
    expect(recovered.hubs[0]?.id).toBe(LOCAL_HUB_ID);
  });

  it("defaults bare public domains to HTTPS while keeping localhost/IP/ports on HTTP", () => {
    expect(normalizeHubUrl("vael-cael.sovea.top")).toBe("https://vael-cael.sovea.top");
    expect(normalizeHubUrl("mac-mini.ts.net")).toBe("https://mac-mini.ts.net");
    expect(normalizeHubUrl("localhost:7420")).toBe("http://localhost:7420");
    expect(normalizeHubUrl("127.0.0.1:7420")).toBe("http://127.0.0.1:7420");
    expect(normalizeHubUrl("192.168.1.20")).toBe("http://192.168.1.20");
    expect(normalizeHubUrl("mac-mini.local")).toBe("http://mac-mini.local");
    expect(normalizeHubUrl("example.com:7420")).toBe("http://example.com:7420");
    expect(normalizeHubUrl("http://vael-cael.sovea.top")).toBe("http://vael-cael.sovea.top");
    expect(hubPartitionName("hub_abc-123")).toBe("persist:vael-hub-hub_abc-123");
    expect(
      sanitizeAuthUserAgent(
        "Mozilla/5.0 Chrome/134.0.0.0 Electron/43.0.0 Vael/0.1.0 Safari/537.36",
      ),
    ).toBe("Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36");
  });

  it("classifies Cloudflare Access / SSO HTML redirects, HTTP Basic 401, WAF 403, and TLS errors without JSON parse crashes", async () => {
    // 1. Cross-origin SSO redirect returning 200 text/html (Cloudflare Access / Authelia / Authentik)
    const cfFetch: typeof fetch = async () => {
      const res = new Response("<!DOCTYPE html><html><title>Sign in</title></html>", {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
      Object.defineProperty(res, "url", {
        value: "https://team.cloudflareaccess.com/cdn-cgi/access/login/vael-cael.sovea.top",
      });
      return res;
    };
    const cfProbe = await probeHubHealth("https://vael-cael.sovea.top", { fetchFn: cfFetch });
    expect(cfProbe.reachable).toBe(false);
    expect(cfProbe.status).toBe("auth_required");
    expect(cfProbe.authRequired).toBe(true);
    expect(cfProbe.authHint).toBe("sso_redirect");
    expect(cfProbe.error).not.toMatch(/Unexpected token/i);

    // 2. HTTP Basic Auth (401 WWW-Authenticate: Basic)
    const basicFetch: typeof fetch = async () =>
      new Response("Unauthorized", {
        status: 401,
        headers: { "WWW-Authenticate": 'Basic realm="Vael"' },
      });
    const basicProbe = await probeHubHealth("https://vael.example.com", { fetchFn: basicFetch });
    expect(basicProbe.status).toBe("auth_required");
    expect(basicProbe.authHint).toBe("http_basic");
    expect(basicProbe.httpStatus).toBe(401);

    // 3. Cloudflare Managed Challenge / WAF 403
    const wafFetch: typeof fetch = async () =>
      new Response("<!DOCTYPE html><html>Just a moment...</html>", {
        status: 403,
        headers: { "Content-Type": "text/html", "cf-mitigated": "challenge" },
      });
    const wafProbe = await probeHubHealth("https://vael.example.com", { fetchFn: wafFetch });
    expect(wafProbe.status).toBe("auth_required");
    expect(wafProbe.authHint).toBe("waf_or_forbidden");

    // 4. Same-host http -> https upgrade recorded in resolvedUrl
    const upgradeFetch: typeof fetch = async (_input, init) => {
      const hdrs = init?.headers as Record<string, string> | undefined;
      expect(hdrs?.["CF-Access-Client-Id"]).toBe("id.access");
      const res = new Response(
        JSON.stringify({ ok: true, appVersion: "0.6.0", mode: "hub-only" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
      Object.defineProperty(res, "url", { value: "https://vael-cael.sovea.top/health" });
      return res;
    };
    const upgraded = await probeHubHealth("http://vael-cael.sovea.top", {
      fetchFn: upgradeFetch,
      headers: { "CF-Access-Client-Id": "id.access" },
    });
    expect(upgraded.reachable).toBe(true);
    expect(upgraded.status).toBe("ready");
    expect(upgraded.resolvedUrl).toBe("https://vael-cael.sovea.top");
    expect(upgraded.tlsEnabled).toBe(true);

    // 5. Untrusted self-signed certificate
    const tlsFetch: typeof fetch = async () => {
      throw new Error("net::ERR_CERT_AUTHORITY_INVALID");
    };
    const tlsProbe = await probeHubHealth("https://192.168.1.50:7420", { fetchFn: tlsFetch });
    expect(tlsProbe.status).toBe("tls_untrusted");
    expect(tlsProbe.authRequired).toBe(false);
  });

  it("reopens the last active remote Hub on startup when reachable and falls back cleanly otherwise", async () => {
    const localHub = {
      id: LOCAL_HUB_ID,
      label: "This Machine",
      url: "http://127.0.0.1:7420",
      kind: "local" as const,
      lastConnectedAt: null,
      lastVersion: null,
      lastLocalNodeId: null,
    };
    const remoteHub = {
      id: "hub_remote_1",
      label: "vael-cael.sovea.top",
      url: "https://vael-cael.sovea.top",
      kind: "remote" as const,
      lastConnectedAt: 1000,
      lastVersion: "0.1.0",
      lastLocalNodeId: null,
    };
    const hubs = [localHub, remoteHub];
    const readyProbe = {
      reachable: true,
      status: "ready" as const,
      authRequired: false,
      authHint: null,
      url: remoteHub.url,
      resolvedUrl: remoteHub.url,
      redirectTarget: null,
      httpStatus: 200,
      latencyMs: 32,
      appVersion: "0.1.0",
      protocolVersion: 1,
      localNodeId: null,
      mode: "hub-only" as const,
      tlsEnabled: true,
      error: null,
    };

    // Reachable last remote Hub opens directly without going through Launcher
    const directRemote = await resolveStartupHubTarget({
      forceLauncher: false,
      reopenLastHubOnStartup: true,
      lastActiveHubId: remoteHub.id,
      hubs,
      localProbeReachable: false,
      localHubIncompatible: false,
      probeRemoteHub: async () => readyProbe,
    });
    expect(directRemote?.id).toBe(remoteHub.id);

    // Unreachable or auth-gated remote Hub falls back to Launcher
    const offlineFallback = await resolveStartupHubTarget({
      forceLauncher: false,
      reopenLastHubOnStartup: true,
      lastActiveHubId: remoteHub.id,
      hubs,
      localProbeReachable: false,
      localHubIncompatible: false,
      probeRemoteHub: async () => ({ ...readyProbe, reachable: false, status: "unreachable" }),
    });
    expect(offlineFallback).toBeNull();

    // Respects reopenLastHubOnStartup=false and --launcher flag
    const prefDisabled = await resolveStartupHubTarget({
      forceLauncher: false,
      reopenLastHubOnStartup: false,
      lastActiveHubId: remoteHub.id,
      hubs,
      localProbeReachable: true,
      localHubIncompatible: false,
      probeRemoteHub: async () => readyProbe,
    });
    expect(prefDisabled).toBeNull();

    const flagForced = await resolveStartupHubTarget({
      forceLauncher: true,
      reopenLastHubOnStartup: true,
      lastActiveHubId: remoteHub.id,
      hubs,
      localProbeReachable: true,
      localHubIncompatible: false,
      probeRemoteHub: async () => readyProbe,
    });
    expect(flagForced).toBeNull();

    // Preserves local Attach-first when last Hub was local or unset
    const localAttach = await resolveStartupHubTarget({
      forceLauncher: false,
      reopenLastHubOnStartup: true,
      lastActiveHubId: null,
      hubs,
      localProbeReachable: true,
      localHubIncompatible: false,
    });
    expect(localAttach?.id).toBe(LOCAL_HUB_ID);
  });

  it("strips custom branded product tokens from auth User-Agent and avoids hardcoded brand copy in Desktop UI", async () => {
    const ua =
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Forge/0.4.2 Chrome/136.0.0.0 Electron/43.10.1 Safari/537.36";
    const cleaned = sanitizeAuthUserAgent(ua, "Forge");
    expect(cleaned).not.toContain("Electron/");
    expect(cleaned).not.toContain("Forge/");
    expect(cleaned).toContain("Chrome/136.0.0.0");

    const desktopRoot = path.resolve(import.meta.dirname, "..");
    const launcherSrc = await readFile(
      path.join(desktopRoot, "src/renderer/pages/index/LauncherApp.tsx"),
      "utf8",
    );
    const probeSrc = await readFile(
      path.join(desktopRoot, "src/main/runtime/hub-probe.ts"),
      "utf8",
    );
    const viteSrc = await readFile(path.join(desktopRoot, "vite.config.mts"), "utf8");

    expect(launcherSrc).not.toContain("vael.example.com");
    expect(probeSrc).not.toContain("Vael /health");
    expect(probeSrc).not.toContain("not a Vael Hub");
    expect(probeSrc).toContain("BRAND.name");
    expect(viteSrc).toContain("__VAEL_BRAND__");
    expect(viteSrc).toContain("__VAEL_BRAND_MARK_URL__");
  });
});
