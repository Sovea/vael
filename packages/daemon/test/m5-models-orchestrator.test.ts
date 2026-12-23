import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalInProcessNode, MockProviderAdapter, VaelNodeWsClient } from "@vael/node";
import { BRAND } from "@vael/shared";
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
    // Children may only settle once the lead has suspended via wait-runs; otherwise a loaded
    // machine can finish them first and the lead would never observe `waiting`.
    let releaseChildren: () => void = () => {};
    const leadSuspended = new Promise<void>((resolve) => {
      releaseChildren = resolve;
    });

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
        releaseChildren();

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
        await leadSuspended;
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
        await leadSuspended;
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
        await ctx.onEvent({
          kind: "finished",
          stopReason: "end_turn",
          summary: "Synthesized delegated outputs: sidekick tested, oracle audit passed.",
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

      // Wait for full autonomous loop: Lead1 -> (Sidekick + Oracle) -> reactive Lead2 settles
      const isSettled = (status: string) => ["completed", "failed", "cancelled"].includes(status);
      await waitUntil(() => {
        const t = cp.getTask(task.id);
        return t.runs.length === 4 && t.runs.every((r) => isSettled(r.status));
      });

      const finalTask = cp.getTask(task.id);
      expect(finalTask.status).toBe("active");
      expect(finalTask.runs.length).toBe(4); // Lead1, Sidekick, Oracle, Lead2
      expect(finalTask.runs.every((r) => r.status === "completed")).toBe(true);

      const lead1 = observedRuns.find((r) => r.alias === "lead" && !r.resumeProviderSessionId);
      const sidekickRun = observedRuns.find((r) => r.alias === "sidekick");
      const oracleRun = observedRuns.find((r) => r.alias === "oracle");
      const lead2 = observedRuns.find(
        (r) => r.alias === "lead" && Boolean(r.resumeProviderSessionId),
      );

      // Lead1 received the policy-driven orchestrator routing block with presets (without persona bloat)
      expect(lead1?.prompt).toContain(`[${BRAND.name} Orchestrator]`);
      expect(lead1?.prompt).toContain("`sidekick`");
      expect(lead1?.prompt).toContain("`oracle`");

      // Sidekick resolved its preset model and permissions without persona instructions injection
      expect(sidekickRun?.model).toBe("gpt-5.3-codex");
      expect(sidekickRun?.permissionMode).toBe("full_auto");
      expect(sidekickRun?.prompt).not.toContain("Keep edits tightly scoped");

      // Oracle resolved hard read-only constraint + forced permissionMode="ask"
      expect(oracleRun?.model).toBe("claude-opus-4-6");
      expect(oracleRun?.permissionMode).toBe("ask");
      expect(oracleRun?.prompt).toContain(`[${BRAND.name} Read-Only Mode]`);

      // Lead2 automatically resumed its exact original ACP session with Delta Sync + both child summaries!
      expect(lead2?.resumeProviderSessionId).toBe("sess_lead");
      expect(lead2?.prompt).toContain("Implemented feature and all 14 unit tests pass");
      expect(lead2?.prompt).toContain("zero race conditions found");
      expect(lead2?.prompt).toContain("Synthesize sidekick patch and oracle audit");
      expect(lead2?.deltaContextMd).toContain("sidekick");
      expect(lead2?.deltaContextMd).toContain("oracle");

      // Every run records who chose its model, and the routing statistics aggregate them
      const routingByAlias = finalTask.runs.map((r) => [r.alias, r.triggerKind, r.routingSource]);
      expect(routingByAlias).toEqual(
        expect.arrayContaining([
          ["lead", "user", "user_selected"],
          ["sidekick", "delegation", "lead_preset"],
          ["oracle", "delegation", "lead_preset"],
          ["lead", "child_wakeup", "resume"],
        ]),
      );
      expect(finalTask.runs.find((r) => r.alias === "oracle")?.routingReason).toBe(
        'Lead chose preset "Oracle Reviewer"',
      );
      const stats = cp.getOrchestratorStats(30);
      expect(stats.totalRuns).toBe(4);
      expect(stats.bySource).toEqual([
        { source: "user_selected", runs: 1 },
        { source: "lead_preset", runs: 2 },
        { source: "resume", runs: 1 },
      ]);
      expect(stats.leads).toEqual([
        { agentId: "mock", model: "claude-opus-4-6", runs: 2, delegatingRuns: 1, childRuns: 2 },
      ]);
      const statsRes = await fetch(`${listening.url}/api/orchestrator/stats?days=7`);
      expect(statsRes.status).toBe(200);
      expect(((await statsRes.json()) as { stats: { windowDays: number } }).stats.windowDays).toBe(
        7,
      );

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

  it("never wakes a second concurrent Lead on a decoupled WS node when a child settles before the parent turn exits", async () => {
    const wsDataDir = path.join(tmpRoot, "ws-node-data");
    let leadTurn = 0;
    let lead2ResumeSessionId: string | null = null;
    let lead2Prompt = "";
    let releaseLead1!: () => void;
    const lead1Gate = new Promise<void>((resolve) => {
      releaseLead1 = resolve;
    });
    let lead1CalledWait!: () => void;
    const lead1WaitedPromise = new Promise<void>((resolve) => {
      lead1CalledWait = resolve;
    });
    let childRunId = "";

    const wsMock = new MockProviderAdapter();
    wsMock.setHandler(async (ctx) => {
      const hubUrl = ctx.request.env.VAEL_HUB_URL;
      const token = ctx.request.env.VAEL_RUN_TOKEN;
      const headers = {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      };

      if (ctx.request.alias === "lead" && leadTurn === 0) {
        leadTurn += 1;
        await ctx.onEvent({
          kind: "started",
          providerSessionId: "sess_lead_ws",
          acpProtocolVersion: "1",
        });

        const spawnRes = await fetch(`${hubUrl}/api/mcp/spawn-run`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            alias: "ipc-review",
            role: "reviewer",
            agentId: "mock",
            model: "default",
            cwdScope: ".",
            prompt: "Review IPC cancellation edge cases",
          }),
        });
        expect(spawnRes.status).toBe(201);
        const spawnJson = (await spawnRes.json()) as { run: { id: string } };
        childRunId = spawnJson.run.id;

        const waitRes = await fetch(`${hubUrl}/api/mcp/wait-runs`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            runIds: [childRunId],
            note: "Merge review findings after local edits",
          }),
        });
        expect(waitRes.status).toBe(200);
        const waitJson = (await waitRes.json()) as { status: string };
        expect(waitJson.status).toBe("waiting");
        lead1CalledWait();

        // Simulate an agent that keeps doing local work AFTER calling vael_wait_runs
        await lead1Gate;
        await ctx.onEvent({
          kind: "delta",
          channel: "assistant",
          text: "Finished local edits before yielding.",
        });
        await ctx.onEvent({
          kind: "finished",
          stopReason: "end_turn",
          summary: "Finished local edits before yielding.",
          providerSessionId: "sess_lead_ws",
        });
        return;
      }

      if (ctx.request.alias === "ipc-review") {
        // Ensure child finishes AFTER Lead1 registers vael_wait_runs, while Lead1 is still running
        await lead1WaitedPromise;
        await ctx.onEvent({
          kind: "finished",
          stopReason: "end_turn",
          summary: "IPC review found 2 cancellation edge cases.",
          providerSessionId: "sess_ipc_review",
        });
        return;
      }

      if (ctx.request.alias === "lead" && leadTurn === 1) {
        leadTurn += 1;
        lead2ResumeSessionId = ctx.request.resumeProviderSessionId;
        lead2Prompt = ctx.request.prompt;
        await ctx.onEvent({
          kind: "finished",
          stopReason: "end_turn",
          summary: "Synthesized IPC review on resumed Lead session.",
          providerSessionId: "sess_lead_ws",
        });
      }
    });

    const cp = new VaelControlPlane({
      dataDir,
      disableLocalNode: true,
      enableMockAgent: true,
      outboxPollIntervalMs: 60_000,
    });
    await cp.start();
    const server = new VaelServer(cp, { host: "127.0.0.1", port: 0, webDistDir: null });
    const listening = await server.start();

    const wsClient = new VaelNodeWsClient({
      hubWsUrl: listening.wsUrl.replace("/ws/client", "/ws/node"),
      nodeId: "node_local",
      name: "detached-local",
      dataDir: wsDataDir,
      autoReconnect: false,
      enableMockAgent: true,
      mockAdapter: wsMock,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
    });

    try {
      await wsClient.connect();
      await waitUntil(() =>
        cp.listNodes().some((n) => n.id === "node_local" && n.status === "online"),
      );

      const task = await cp.createTask({
        title: "Decoupled WS wait-runs concurrency test",
        preferredNodeId: "node_local",
        defaultAgentId: "mock",
        defaultModel: "default",
        autoStart: true,
      });
      const lead1Id = task.runs[0]?.id ?? "";

      await lead1WaitedPromise;
      // Wait for child to settle completely while Lead1 is STILL running
      await waitUntil(() => Boolean(childRunId) && cp.getRun(childRunId).status === "completed");
      await new Promise((r) => setTimeout(r, 120));

      // Lead1 MUST still be running and NO second Lead run may be active concurrently!
      expect(cp.getRun(lead1Id).status).toBe("running");
      expect(cp.listRuns(task.id).filter((r) => r.alias === "lead")).toHaveLength(1);

      // Single-active invariant: starting another Lead concurrently must be rejected
      await expect(
        cp.startRun(task.id, {
          nodeId: "node_local",
          alias: "lead",
          role: "lead",
          agentId: "mock",
          model: "default",
          cwdScope: ".",
          prompt: "Concurrent conflicting lead turn",
          providerOptions: {},
          reuseSession: true,
        }),
      ).rejects.toThrow(/still 'running'/);

      // Now let Lead1 finish its turn cleanly -> Lead2 should wake automatically & resume sess_lead_ws!
      releaseLead1();
      await waitUntil(() => {
        const leads = cp.listRuns(task.id).filter((r) => r.alias === "lead");
        return leads.length === 2 && leads.every((r) => r.status === "completed");
      });

      expect(lead2ResumeSessionId).toBe("sess_lead_ws");
      expect(lead2Prompt).toContain("IPC review found 2 cancellation edge cases.");
      expect(cp.getRun(lead1Id).status).toBe("completed");

      // Terminal-state monotonicity: post-terminal delta events must be ignored even with matching dispatchId
      const lead2Run = cp.listRuns(task.id).find((r) => r.alias === "lead" && r.id !== lead1Id);
      // Terminal runs drop their dispatch fence; replay the dispatch id the run was started with.
      expect(lead2Run?.currentDispatchId).toBeNull();
      const lead2DispatchId = cp
        .listEvents({ runId: lead2Run?.id ?? "", limit: 50 })
        .find((e) => e.type === "run.started")?.payload.dispatchId;
      expect(typeof lead2DispatchId).toBe("string");
      const eventsBefore = cp.listEvents({ taskId: task.id, limit: 500 }).length;
      await cp.handleNodeRunEvent("node_local", lead2Run?.id ?? "", String(lead2DispatchId), {
        kind: "delta",
        channel: "assistant",
        text: "Zombie delta after completion",
      });
      expect(cp.listEvents({ taskId: task.id, limit: 500 }).length).toBe(eventsBefore);
    } finally {
      await wsClient.disconnect();
      await server.stop();
      cp.stop();
    }
  });

  it("enforces delegationPolicy (auto / same_model / manual), propagates readOnly & providerOptions, and serves orchestrator preview", async () => {
    const capturedRequests: Array<{
      alias: string;
      model: string;
      readOnly: boolean;
      providerOptions: Record<string, string>;
      prompt: string;
    }> = [];

    const mockAdapter = new MockProviderAdapter();
    mockAdapter.setHandler(async (ctx) => {
      capturedRequests.push({
        alias: ctx.request.alias,
        model: ctx.request.model,
        readOnly: Boolean(ctx.request.readOnly),
        providerOptions: { ...ctx.request.providerOptions },
        prompt: ctx.request.prompt,
      });
      await ctx.onEvent({
        kind: "finished",
        stopReason: "end_turn",
        summary: `done:${ctx.request.alias}`,
        providerSessionId: `sess_${ctx.request.alias}`,
      });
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
      // 1. Auto mode preview works even with 0 presets
      const previewAutoRes = await fetch(`${listening.url}/api/orchestrator/preview`);
      expect(previewAutoRes.status).toBe(200);
      const previewAuto = (await previewAutoRes.json()) as {
        preview: { delegationPolicy: string; promptPreview: string; presets: unknown[] };
      };
      expect(previewAuto.preview.delegationPolicy).toBe("auto");
      expect(previewAuto.preview.presets).toHaveLength(0);
      const autoGuidance = previewAuto.preview.promptPreview;
      expect(autoGuidance).toContain(`[${BRAND.name} Orchestrator]`);
      expect(autoGuidance).toContain("A second opinion from another model family");
      expect(autoGuidance).toContain(`${BRAND.name} has them reviewed by a different model family`);
      expect(autoGuidance).not.toContain("Routing rules");
      expect(autoGuidance).not.toContain("Ready Providers");
      expect(autoGuidance.split("\n").length).toBeLessThanOrEqual(10);

      // 2. Preset with providerOptions (reasoning effort) + readOnly propagates cleanly
      cp.upsertProfile({
        id: "fast-scan",
        name: "Fast Scan",
        description: "Parallel read-only exploration",
        role: "worker",
        agentId: "mock",
        model: "gpt-6.3-astra",
        providerOptions: { reasoning_effort: "low" },
        permissionMode: "auto_edits",
        readOnly: true,
        nodeTags: [],
        instructions: "",
        enabled: true,
      });

      const task = await cp.createTask({ title: "Policy enforcement test" });
      const leadRun = await cp.startRun(task.id, {
        agentId: "mock",
        model: "gpt-6.3-astra",
        cwdScope: ".",
        prompt: "Lead work",
        providerOptions: {},
        reuseSession: true,
      });
      await cp.waitForRun(leadRun.id);

      // 3. Switch to same_model policy -> same-model child with readOnly & low effort succeeds,
      //    while cross-model child is rejected with CONFLICT!
      cp.updateSettings({ delegationPolicy: "same_model" });

      const sameModelChild = await cp.startRun(task.id, {
        parentRunId: leadRun.id,
        profileId: "fast-scan",
        alias: "scan-1",
        cwdScope: ".",
        prompt: "Scan codebase",
        providerOptions: {},
        reuseSession: false,
      });
      await cp.waitForRun(sameModelChild.id);
      expect(cp.getRun(sameModelChild.id).readOnly).toBe(true);
      const scanReq = capturedRequests.find((r) => r.alias === "scan-1");
      expect(scanReq?.readOnly).toBe(true);
      expect(scanReq?.providerOptions.reasoning_effort).toBe("low");
      expect(scanReq?.prompt).toContain(`[${BRAND.name} Read-Only Mode]`);

      await expect(
        cp.startRun(task.id, {
          parentRunId: leadRun.id,
          alias: "cross-model-attempt",
          agentId: "mock",
          model: "claude-opus-4-6",
          cwdScope: ".",
          prompt: "Try cross model under same_model policy",
          providerOptions: {},
          reuseSession: false,
        }),
      ).rejects.toThrow(/same_model/);

      const previewSameRes = await fetch(`${listening.url}/api/orchestrator/preview`);
      const sameGuidance = ((await previewSameRes.json()) as { preview: { promptPreview: string } })
        .preview.promptPreview;
      expect(sameGuidance).toContain("Delegated runs must use your current model.");
      expect(sameGuidance).not.toContain("second opinion");

      // 4. Switch to manual policy -> preview prompt is empty and new Lead receives zero orchestrator block
      cp.updateSettings({ delegationPolicy: "manual" });
      const previewManualRes = await fetch(`${listening.url}/api/orchestrator/preview`);
      const previewManual = (await previewManualRes.json()) as {
        preview: { delegationPolicy: string; promptPreview: string };
      };
      expect(previewManual.preview.delegationPolicy).toBe("manual");
      expect(previewManual.preview.promptPreview).toBe("");

      const manualTask = await cp.createTask({ title: "Manual policy test" });
      const manualLead = await cp.startRun(manualTask.id, {
        agentId: "mock",
        model: "gpt-6.3-astra",
        cwdScope: ".",
        prompt: "Just do this directly",
        providerOptions: {},
        reuseSession: true,
      });
      await cp.waitForRun(manualLead.id);
      const manualReq = capturedRequests.at(-1);
      expect(manualReq?.prompt).not.toContain(`[${BRAND.name} Orchestrator`);
    } finally {
      await server.stop();
      cp.stop();
    }
  });
});
