import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalInProcessNode } from "@vael/node";
import { BRAND } from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  defaultVapidSubject,
  isValidVapidSubject,
  type PushSender,
  VaelControlPlane,
  VaelServer,
} from "../src/index.js";

describe("PWA & Self-Hosted Web Push (VAPID, subscriptions, event fan-out, and SW headers)", () => {
  let tmpRoot: string;
  let dataDir: string;
  let delivered: Array<{
    endpoint: string;
    payload: {
      title: string;
      body: string;
      taskId: string | null;
      url: string;
      badgeCount?: number;
    };
    vapidPublicKey: string;
  }>;
  let failEndpointWithStatus: Map<string, number>;
  let cp: VaelControlPlane;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-push-"));
    dataDir = path.join(tmpRoot, "data");
    await mkdir(dataDir, { recursive: true });
    delivered = [];
    failEndpointWithStatus = new Map();

    const sender: PushSender = async (subscription, payloadJson, vapid) => {
      const failStatus = failEndpointWithStatus.get(subscription.endpoint);
      if (failStatus) {
        const err = new Error(`HTTP ${failStatus}`) as Error & {
          statusCode: number;
          body?: string;
        };
        err.statusCode = failStatus;
        if (failStatus === 403) {
          err.body = JSON.stringify({ reason: "BadJwtToken" });
        }
        throw err;
      }
      delivered.push({
        endpoint: subscription.endpoint,
        payload: JSON.parse(payloadJson),
        vapidPublicKey: vapid.publicKey,
      });
    };

    const localNode = new LocalInProcessNode({
      dataDir,
      registryUrl: "http://127.0.0.1:1/unreachable",
      enableMockAgent: true,
    });
    cp = new VaelControlPlane({
      dataDir,
      localNode,
      outboxPollIntervalMs: 60_000,
      pushSender: sender,
    });
  });

  afterEach(async () => {
    cp.stop();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("generates persistent VAPID keys, manages subscriptions without exposing secrets, prunes 410 endpoints, and dispatches on task events", async () => {
    const initial = cp.getPushStatus();
    expect(initial.vapidPublicKey.length).toBeGreaterThan(20);
    expect(initial.subscriptionCount).toBe(0);
    expect(initial.subscribed).toBe(false);

    // Same VAPID public key is persisted across calls
    expect(cp.getPushStatus().vapidPublicKey).toBe(initial.vapidPublicKey);

    const activeEndpoint = "https://push.example.test/sub/active-iphone";
    const staleEndpoint = "https://push.example.test/sub/expired-android";

    cp.subscribePush(
      {
        endpoint: activeEndpoint,
        keys: { p256dh: "secret-p256dh-1", auth: "secret-auth-1" },
      },
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
    );
    cp.subscribePush(
      {
        endpoint: staleEndpoint,
        keys: { p256dh: "secret-p256dh-2", auth: "secret-auth-2" },
        deviceLabel: "Old Pixel",
      },
      "Mozilla/5.0 (Linux; Android 15)",
    );

    const status = cp.getPushStatus(activeEndpoint);
    expect(status.subscriptionCount).toBe(2);
    expect(status.subscribed).toBe(true);
    expect(status.subscriptions.map((s) => s.deviceLabel)).toContain("iPhone");
    expect(status.subscriptions.map((s) => s.deviceLabel)).toContain("Old Pixel");
    // Security invariant: never leak private VAPID key or subscription secrets
    const serialized = JSON.stringify(status);
    expect(serialized).not.toContain("secret-p256dh-1");
    expect(serialized).not.toContain("secret-auth-1");
    expect(serialized).not.toContain("privateKey");

    // Simulate stale subscription returning 410 Gone on test push
    failEndpointWithStatus.set(staleEndpoint, 410);
    const testRes = await cp.sendTestPush();
    expect(testRes).toEqual({ sent: 1, failed: 0, removed: 1 });
    expect(cp.getPushStatus().subscriptionCount).toBe(1);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.endpoint).toBe(activeEndpoint);
    expect(delivered[0]?.payload.title).toContain("Push notifications active");

    // A decision request dispatches a deep-linked push notification
    await cp.start();
    const task = await cp.createTask({ title: "Mobile PWA", defaultAgentId: "mock" });
    const run = await cp.startRun(task.id, {
      agentId: "mock",
      prompt: "work",
      cwdScope: ".",
      providerOptions: {},
    });
    await cp.waitForRun(run.id);
    delivered = [];
    cp.requestDecision(task.id, run.id, {
      title: "Pick a caching strategy",
      contextMd: "",
      options: [],
      allowFreeform: true,
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.payload.title).toBe(`${BRAND.name} — Decision needed`);
    expect(delivered[0]?.payload.body).toContain("Pick a caching strategy");
    expect(delivered[0]?.payload.taskId).toBe(task.id);
    expect(delivered[0]?.payload.url).toBe(`/?task=${encodeURIComponent(task.id)}`);

    // Unsubscribe removes the remaining endpoint cleanly
    expect(cp.unsubscribePush(activeEndpoint)).toEqual({ removed: true });
    expect(cp.getPushStatus(activeEndpoint).subscriptionCount).toBe(0);
    expect(cp.getPushStatus(activeEndpoint).subscribed).toBe(false);
  });

  it("exposes /api/push/* endpoints and serves manifest.webmanifest & sw.js with PWA headers", async () => {
    const fakeDist = path.join(tmpRoot, "web-dist");
    await mkdir(fakeDist, { recursive: true });
    await writeFile(path.join(fakeDist, "index.html"), "<html></html>", "utf8");
    await writeFile(path.join(fakeDist, "manifest.webmanifest"), '{"name":"Vael"}', "utf8");
    await writeFile(path.join(fakeDist, "sw.js"), "// sw", "utf8");

    const server = new VaelServer(cp, { host: "127.0.0.1", port: 0, webDistDir: fakeDist });
    const { url } = await server.start();

    try {
      const manifestResp = await fetch(`${url}/manifest.webmanifest`);
      expect(manifestResp.status).toBe(200);
      expect(manifestResp.headers.get("content-type")).toContain("application/manifest+json");

      const swResp = await fetch(`${url}/sw.js`);
      expect(swResp.status).toBe(200);
      expect(swResp.headers.get("service-worker-allowed")).toBe("/");
      expect(swResp.headers.get("cache-control")).toContain("no-cache");

      const statusResp = await fetch(`${url}/api/push/status`);
      expect(statusResp.status).toBe(200);
      const statusJson = (await statusResp.json()) as { vapidPublicKey: string };
      expect(statusJson.vapidPublicKey.length).toBeGreaterThan(20);

      const subResp = await fetch(`${url}/api/push/subscribe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          endpoint: "https://push.example.test/sub/http-test",
          keys: { p256dh: "k1", auth: "a1" },
          deviceLabel: "My Phone",
        }),
      });
      expect(subResp.status).toBe(201);

      const testResp = await fetch(`${url}/api/push/test`, { method: "POST" });
      expect(testResp.status).toBe(200);
      const testJson = (await testResp.json()) as { result: { sent: number } };
      expect(testJson.result.sent).toBe(1);
    } finally {
      await server.stop();
    }
  });

  it("uses a push-service-compliant VAPID subject, upgrades legacy localhost subjects in place, and surfaces delivery failure reasons", async () => {
    expect(isValidVapidSubject(defaultVapidSubject())).toBe(true);
    expect(isValidVapidSubject("mailto:vael@localhost")).toBe(false);
    expect(isValidVapidSubject("mailto:vael@box.local")).toBe(false);
    expect(isValidVapidSubject("https://localhost")).toBe(false);
    expect(isValidVapidSubject("https://127.0.0.1")).toBe(false);
    expect(isValidVapidSubject("http://vael.io")).toBe(false);
    expect(isValidVapidSubject("mailto:ops@vael.io")).toBe(true);
    expect(isValidVapidSubject("https://vael.io")).toBe(true);

    const initial = cp.pushService.getOrCreateVapidKeys();
    expect(isValidVapidSubject(initial.subject)).toBe(true);
    expect(initial.subject).not.toContain("localhost");

    // Simulate an existing DB persisted with the legacy `mailto:vael@localhost` subject
    cp.stop();
    const { openVaelDatabase } = await import("../src/db/index.js");
    const dbPath = path.join(dataDir, `${BRAND.cli}.db`);
    const reopened = openVaelDatabase(dbPath);
    reopened.sqlite
      .prepare("UPDATE vael_settings SET value_json = ? WHERE key = 'web_push_vapid'")
      .run(
        JSON.stringify({
          publicKey: initial.publicKey,
          privateKey: initial.privateKey,
          subject: "mailto:vael@localhost",
        }),
      );
    reopened.close();

    const upgradedNode = new LocalInProcessNode({
      dataDir,
      registryUrl: "http://127.0.0.1:1/unreachable",
      enableMockAgent: true,
    });
    const upgradedCp = new VaelControlPlane({
      dataDir,
      localNode: upgradedNode,
      outboxPollIntervalMs: 60_000,
      pushSender: async (subscription) => {
        const failStatus = failEndpointWithStatus.get(subscription.endpoint);
        if (failStatus) {
          const err = new Error(`HTTP ${failStatus}`) as Error & {
            statusCode: number;
            body?: string;
          };
          err.statusCode = failStatus;
          err.body = JSON.stringify({ reason: "BadJwtToken" });
          throw err;
        }
      },
    });
    cp = upgradedCp;

    const healed = upgradedCp.pushService.getOrCreateVapidKeys();
    // Keeps existing keys intact so active browser subscriptions stay valid
    expect(healed.publicKey).toBe(initial.publicKey);
    expect(healed.privateKey).toBe(initial.privateKey);
    expect(isValidVapidSubject(healed.subject)).toBe(true);
    expect(healed.subject).toBe(defaultVapidSubject());

    // Verify upgraded subject was persisted to SQLite
    const verifyHandle = openVaelDatabase(dbPath);
    const savedRow = verifyHandle.sqlite
      .prepare("SELECT value_json FROM vael_settings WHERE key = 'web_push_vapid'")
      .get() as { value_json: string };
    verifyHandle.close();
    expect(JSON.parse(savedRow.value_json).subject).toBe(defaultVapidSubject());

    // Non-404/410 failure reasons (e.g. Apple 403 BadJwtToken) are surfaced cleanly
    const appleEndpoint = "https://web.push.apple.com/sub/test-apple";
    upgradedCp.subscribePush({
      endpoint: appleEndpoint,
      keys: { p256dh: "p256-apple", auth: "auth-apple" },
    });
    failEndpointWithStatus.set(appleEndpoint, 403);
    const failedRes = await upgradedCp.sendTestPush();
    expect(failedRes).toEqual({
      sent: 0,
      failed: 1,
      removed: 0,
      errors: ["HTTP 403 (BadJwtToken)"],
    });

    // Repeated consecutive 403 failures automatically prune the permanently broken subscription
    await upgradedCp.sendTestPush();
    const thirdRes = await upgradedCp.sendTestPush();
    expect(thirdRes).toEqual({
      sent: 0,
      failed: 0,
      removed: 1,
      errors: ["HTTP 403 (BadJwtToken)"],
    });
    expect(upgradedCp.getPushStatus().subscriptionCount).toBe(0);
  });

  it("delivers per-device localized Web Push payloads and updates subscription locale", async () => {
    const enEndpoint = "https://push.example.test/sub/device-en";
    const zhEndpoint = "https://push.example.test/sub/device-zh";

    cp.subscribePush({
      endpoint: enEndpoint,
      keys: { p256dh: "p256-en", auth: "auth-en" },
      locale: "en",
    });
    cp.subscribePush({
      endpoint: zhEndpoint,
      keys: { p256dh: "p256-zh", auth: "auth-zh" },
      locale: "zh-CN",
    });

    const res = await cp.sendTestPush();
    expect(res).toEqual({ sent: 2, failed: 0, removed: 0 });

    const enMsg = delivered.find((d) => d.endpoint === enEndpoint);
    const zhMsg = delivered.find((d) => d.endpoint === zhEndpoint);
    expect(enMsg?.payload.title).toBe(`${BRAND.name} — Push notifications active`);
    expect(zhMsg?.payload.title).toBe(`${BRAND.name} — 推送通知已启用`);

    // Switching the English device to zh-CN updates future push payloads
    delivered = [];
    expect(cp.updatePushLocale(enEndpoint, "zh-CN")).toEqual({ updated: true });
    await cp.sendTestPush();
    const updatedEnMsg = delivered.find((d) => d.endpoint === enEndpoint);
    expect(updatedEnMsg?.payload.title).toBe(`${BRAND.name} — 推送通知已启用`);
  });
});
