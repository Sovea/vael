import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalInProcessNode, MockProviderAdapter, VaelNodeWsClient } from "@vael/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { VaelServer } from "../src/server.js";

async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error("Timed out waiting for condition");
}

describe("Vael M5 Universal Models Orchestrator (Profiles, Wait/Wakeup & Tag Routing)", () => {
  let tmpRoot: string;
  let dataDir: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-m5-"));
    dataDir = path.join(tmpRoot, "vael-data");
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("orchestrates parallel profile delegation with read-only oracle and reactive Delta Sync wakeup", async () => {
    const observedRuns: Array<{
      runId: string;
      alias: string;
      model: string;
      permissionMode: string;
      prompt: string;
      resumeProviderSessionId: string | null;
      deltaContextMd: string | null;
    }> = [];

    let leadTurn = 0;

    const mockAdapter = new MockProviderAdapter();
    mockAdapter.setHandler(async (ctx) => {
      observedRuns.push({
        runId: ctx.request.runId,
        alias: ctx.request.alias,
        model: ctx.request.model,
        permissionMode: ctx.request.permissionMode,
        prompt: ctx.request.prompt,
        resumeProviderSessionId: ctx.request.resumeProviderSessionId,
        deltaContextMd: ctx.request.deltaContextMd,
      });

      const hubUrl = ctx.request.env.VAEL_HUB_URL;
      const runToken = ctx.request.env.VAEL_RUN_TOKEN;
      if (!hubUrl || !runToken) {
        throw new Error("Missing VAEL_HUB_URL or VAEL_RUN_TOKEN");
      }

      const headers = {
        "content-type": "application/json",
        authorization: `Bearer ${runToken}`,
      };

      const sessionId = ctx.request.resumeProviderSessionId ?? `sess_${ctx.request.alias}`;

      // Lead turn 1: discover profiles, spawn Sidekick + Oracle in parallel, suspend via wait-runs
      if (ctx.request.alias === "lead" && leadTurn === 0) {
        leadTurn += 1;
        const capsRes = await fetch(`${hubUrl}/api/mcp/profiles`, { headers });
        expect(capsRes.status).toBe(200);
        const caps = (await capsRes.json()) as {
          profiles: Array<{ id: string; readOnly: boolean }>;
        };
        expect(caps.profiles.map((p) => p.id).sort()).toEqual(["oracle", "sidekick"]);

        const spawnSidekick = await fetch(`${hubUrl}/api/mcp/spawn-run`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            profileId: "sidekick",
            prompt: "Implement the feature and run unit tests",
          }),
        });
        expect(spawnSidekick.status).toBe(201);
        const sidekickData = (await spawnSidekick.json()) as { run: { id: string } };

        const spawnOracle = await fetch(`${hubUrl}/api/mcp/spawn-run`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            profileId: "oracle",
            prompt: "Audit concurrency edge cases without editing files",
          }),
        });
        expect(spawnOracle.status).toBe(201);
        const oracleData = (await spawnOracle.json()) as { run: { id: string } };

        const waitRes = await fetch(`${hubUrl}/api/mcp/wait-runs`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            runIds: [sidekickData.run.id, oracleData.run.id],
            note: "Synthesize sidekick patch and oracle audit into final review brief",
          }),
        });
        expect(waitRes.status).toBe(200);
        const waitBody = (await waitRes.json()) as { status: string };
        expect(waitBody.status).toBe("waiting");

        await ctx.onEvent({
          kind: "usage",
          inputTokens: 400,
          outputTokens: 120,
        });
        await ctx.onEvent({
          kind: "finished",
          stopReason: "end_turn",
          summary: "Delegated to sidekick and oracle; suspending until both settle.",
          providerSessionId: sessionId,
        });
        return;
      }

      // Delegated Sidekick finishes after a short staggered delay
      if (ctx.request.alias === "sidekick") {
        await new Promise((r) => setTimeout(r, 80));
        await ctx.onEvent({ kind: "usage", inputTokens: 800, outputTokens: 300 });
        await ctx.onEvent({
          kind: "finished",
          stopReason: "end_turn",
          summary: "Implemented feature and all 14 unit tests pass.",
          providerSessionId: sessionId,
        });
        return;
      }

      // Delegated Read-Only Oracle finishes slightly later
      if (ctx.request.alias === "oracle") {
        await new Promise((r) => setTimeout(r, 140));
        await ctx.onEvent({ kind: "usage", inputTokens: 600, outputTokens: 200 });
        await ctx.onEvent({
          kind: "finished",
          stopReason: "end_turn",
          summary: "Read-only audit complete: zero race conditions found.",
          providerSessionId: sessionId,
        });
        return;
      }

      // Lead turn 2 (reactive auto-wakeup after both children settled!)
      if (ctx.request.alias === "lead" && leadTurn === 1) {
        leadTurn += 1;
        await fetch(`${hubUrl}/api/mcp/mark-ready`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            reviewSummaryMd: "Sidekick implemented and tested; Oracle audit passed.",
          }),
        });
        await ctx.onEvent({
          kind: "finished",
          stopReason: "end_turn",
          summary: "Synthesized delegated outputs and marked ready for review.",
          providerSessionId: sessionId,
        });
      }
    });

    const localNode = new LocalInProcessNode({
      dataDir,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
      mockAdapter,
    });
    const cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    await cp.start();
    const server = new VaelServer(cp, { host: "127.0.0.1", port: 0, webDistDir: null });
    const listening = await server.start();

    try {
      // Create two custom profiles via REST API
      const p1 = await fetch(`${listening.url}/api/profiles`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "sidekick",
          name: "Sidekick Implementer",
          description: "Fast implementation and test execution",
          role: "worker",
          agentId: "mock",
          model: "gpt-5.3-codex",
          permissionMode: "full_auto",
          readOnly: false,
          instructions: "Keep edits tightly scoped and run tests.",
        }),
      });
      expect(p1.status).toBe(201);

      const p2 = await fetch(`${listening.url}/api/profiles`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: "oracle",
          name: "Oracle Reviewer",
          description: "Read-only architecture and concurrency reviewer",
          role: "reviewer",
          agentId: "mock",
          model: "claude-opus-4-6",
          permissionMode: "full_auto", // Should be forced to 'ask' because readOnly=true!
          readOnly: true,
          instructions: "Report prioritized findings only.",
        }),
      });
      expect(p2.status).toBe(201);

      const listRes = await fetch(`${listening.url}/api/profiles`);
      const listJson = (await listRes.json()) as { profiles: Array<{ id: string }> };
      expect(listJson.profiles.map((p) => p.id).sort()).toEqual(["oracle", "sidekick"]);

      // Create task and auto-start Lead
      const task = await cp.createTask({
        prompt: "Ship resilient token refresh with independent review",
        defaultAgentId: "mock",
        defaultModel: "claude-opus-4-6",
        autoStart: true,
      });

      // Wait for full autonomous loop: Lead1 -> (Sidekick + Oracle) -> reactive Lead2 -> ready_for_review
      await waitUntil(() => cp.getTask(task.id).status === "ready_for_review");

      const finalTask = cp.getTask(task.id);
      expect(finalTask.status).toBe("ready_for_review");
      expect(finalTask.reviewSummaryMd).toContain("Oracle audit passed");
      expect(finalTask.runs.length).toBe(4); // Lead1, Sidekick, Oracle, Lead2

      const lead1 = observedRuns.find((r) => r.alias === "lead" && !r.resumeProviderSessionId);
      const sidekickRun = observedRuns.find((r) => r.alias === "sidekick");
      const oracleRun = observedRuns.find((r) => r.alias === "oracle");
      const lead2 = observedRuns.find(
        (r) => r.alias === "lead" && Boolean(r.resumeProviderSessionId),
      );

      // Lead1 received the live profile roster
      expect(lead1?.prompt).toContain("[Vael Models Orchestrator");
      expect(lead1?.prompt).toContain("`sidekick`");
      expect(lead1?.prompt).toContain("`oracle`");

      // Sidekick resolved its profile model, permissions, and instructions
      expect(sidekickRun?.model).toBe("gpt-5.3-codex");
      expect(sidekickRun?.permissionMode).toBe("full_auto");
      expect(sidekickRun?.prompt).toContain("Keep edits tightly scoped");

      // Oracle resolved readOnly constraint + forced permissionMode="ask"
      expect(oracleRun?.model).toBe("claude-opus-4-6");
      expect(oracleRun?.permissionMode).toBe("ask");
      expect(oracleRun?.prompt).toContain("READ-ONLY");

      // Lead2 automatically resumed its exact original ACP session with Delta Sync + both child summaries!
      expect(lead2?.resumeProviderSessionId).toBe("sess_lead");
      expect(lead2?.prompt).toContain("Implemented feature and all 14 unit tests pass");
      expect(lead2?.prompt).toContain("zero race conditions found");
      expect(lead2?.prompt).toContain("Synthesize sidekick patch and oracle audit");
      expect(lead2?.deltaContextMd).toContain("sidekick");
      expect(lead2?.deltaContextMd).toContain("oracle");

      // Delete profile via API
      const delRes = await fetch(`${listening.url}/api/profiles/sidekick`, { method: "DELETE" });
      expect(delRes.status).toBe(200);
      expect(cp.listProfiles().map((p) => p.id)).toEqual(["oracle"]);
    } finally {
      await server.stop();
      cp.stop();
    }
  });

  it("routes profiles with nodeTags automatically to matching remote WS nodes", async () => {
    const remoteDataDir = path.join(tmpRoot, "remote-node-data");
    let executedOnRemote = false;

    const remoteMock = new MockProviderAdapter();
    remoteMock.setHandler(async (ctx) => {
      executedOnRemote = true;
      await ctx.onEvent({
        kind: "finished",
        stopReason: "end_turn",
        summary: "xcodebuild succeeded on remote macOS node",
        providerSessionId: "sess_remote_ios",
      });
    });

    const localNode = new LocalInProcessNode({
      dataDir,
      tags: ["linux", "vps"],
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
    });
    const cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    await cp.start();
    const server = new VaelServer(cp, { host: "127.0.0.1", port: 0, webDistDir: null });
    const listening = await server.start();

    const remoteClient = new VaelNodeWsClient({
      hubWsUrl: listening.wsUrl.replace("/ws/client", "/ws/node"),
      nodeId: "node_macbook",
      name: "macbook-pro",
      dataDir: remoteDataDir,
      tags: ["darwin", "xcode"],
      autoReconnect: false,
      mockAdapter: remoteMock,
    });

    try {
      cp.upsertProfile({
        id: "ios-builder",
        name: "iOS Builder",
        description: "Runs Xcode builds on macOS nodes",
        role: "worker",
        agentId: "mock",
        model: "default",
        providerOptions: {},
        permissionMode: "full_auto",
        readOnly: false,
        nodeTags: ["darwin", "xcode"],
        instructions: "",
        enabled: true,
      });

      const task = await cp.createTask({ title: "Cross-device build test" });

      // Before remote node connects, tag-routed profile fails clearly with NODE_OFFLINE
      await expect(
        cp.startRun(task.id, {
          profileId: "ios-builder",
          cwdScope: ".",
          prompt: "Run xcodebuild",
          providerOptions: {},
          reuseSession: true,
        }),
      ).rejects.toThrow(/matches required profile tags/);

      // Connect macOS remote node
      await remoteClient.connect();
      await waitUntil(() =>
        cp.listNodes().some((n) => n.id === "node_macbook" && n.status === "online"),
      );

      // Now profile automatically routes to node_macbook without specifying nodeId!
      const run = await cp.startRun(task.id, {
        profileId: "ios-builder",
        cwdScope: ".",
        prompt: "Run xcodebuild",
        providerOptions: {},
        reuseSession: true,
      });
      await cp.waitForRun(run.id);

      const settled = cp.getRun(run.id);
      expect(settled.nodeId).toBe("node_macbook");
      expect(settled.profileId).toBe("ios-builder");
      expect(settled.status).toBe("completed");
      expect(executedOnRemote).toBe(true);
    } finally {
      await remoteClient.disconnect();
      await server.stop();
      cp.stop();
    }
  });
});
