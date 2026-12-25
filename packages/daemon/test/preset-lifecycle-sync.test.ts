import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";

describe("Orchestrator preset lifecycle & mid-session sync", () => {
  let tmpRoot: string;
  let dataDir: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-preset-sync-"));
    dataDir = path.join(tmpRoot, "vael-data");
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("injects Use-for on turn 1, stays cache-clean when unchanged, syncs mid-task preset updates once, and always resolves @preset references", async () => {
    const seenPrompts: Array<{
      prompt: string;
      resumed: boolean;
    }> = [];

    const mockAdapter = new MockProviderAdapter();
    mockAdapter.setHandler(async (ctx) => {
      seenPrompts.push({
        prompt: ctx.request.prompt,
        resumed: ctx.request.resumeProviderSessionId !== null,
      });
      const sessionId = ctx.request.resumeProviderSessionId ?? "sess_lead_preset_test";
      await ctx.onEvent({
        kind: "finished",
        stopReason: "end_turn",
        summary: "ok",
        providerSessionId: sessionId,
      });
    });

    const localNode = new LocalInProcessNode({
      dataDir,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
      mockAdapter,
    });
    const cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    await cp.start();

    try {
      cp.upsertProfile({
        id: "fast-scan",
        name: "Fast Scanner",
        description: "Quick read-only repository exploration",
        role: "worker",
        agentId: "mock",
        model: "default",
        providerOptions: {},
        permissionMode: "ask",
        readOnly: true,
        nodeTags: [],
        instructions: "",
        enabled: true,
      });

      // Turn 1: fresh Lead session sees initial preset + its Use-for description
      const task = await cp.createTask({
        title: "Preset sync test",
      });
      const run1 = await cp.startRun(task.id, {
        prompt: "Turn 1 hello",
        agentId: "mock",
        model: "default",
        role: "lead",
        reuseSession: true,
      });
      await cp.waitForRun(run1.id);

      expect(seenPrompts).toHaveLength(1);
      expect(seenPrompts[0]?.resumed).toBe(false);
      expect(seenPrompts[0]?.prompt).toContain(
        "`fast-scan` (Fast Scanner · mock/default, read-only): Quick read-only repository exploration",
      );

      // Turn 2: resumed Lead session with unchanged presets must NOT re-inject guidance or delta
      const run2 = await cp.startRun(task.id, {
        prompt: "Turn 2 follow-up",
        agentId: "mock",
        model: "default",
        role: "lead",
        reuseSession: true,
      });
      await cp.waitForRun(run2.id);

      expect(seenPrompts).toHaveLength(2);
      expect(seenPrompts[1]?.resumed).toBe(true);
      expect(seenPrompts[1]?.prompt).not.toContain("Orchestrator]");
      expect(seenPrompts[1]?.prompt).not.toContain("Orchestrator Presets Updated");

      // Mid-task: user creates a brand new preset in Settings -> Orchestrator
      cp.upsertProfile({
        id: "deep-audit",
        name: "Deep Auditor",
        description: "Thorough security and concurrency review",
        role: "worker",
        agentId: "mock",
        model: "default",
        providerOptions: {},
        permissionMode: "ask",
        readOnly: true,
        nodeTags: [],
        instructions: "",
        enabled: true,
      });

      // Turn 3: resumed Lead session receives a compact preset update delta ONCE
      const run3 = await cp.startRun(task.id, {
        prompt: "Turn 3 after adding preset",
        agentId: "mock",
        model: "default",
        role: "lead",
        reuseSession: true,
      });
      await cp.waitForRun(run3.id);

      expect(seenPrompts).toHaveLength(3);
      expect(seenPrompts[2]?.resumed).toBe(true);
      expect(seenPrompts[2]?.prompt).toContain("Orchestrator Presets Updated]");
      expect(seenPrompts[2]?.prompt).toContain(
        "`deep-audit` (Deep Auditor · mock/default, read-only): Thorough security and concurrency review",
      );

      // Turn 4: resumed Lead session with no further preset changes stays cache-clean again
      const run4 = await cp.startRun(task.id, {
        prompt: "Turn 4 unchanged again",
        agentId: "mock",
        model: "default",
        role: "lead",
        reuseSession: true,
      });
      await cp.waitForRun(run4.id);

      expect(seenPrompts).toHaveLength(4);
      expect(seenPrompts[3]?.resumed).toBe(true);
      expect(seenPrompts[3]?.prompt).not.toContain("Orchestrator Presets Updated");

      // Turn 5: explicit @preset mention works even in manual delegation mode without switching Lead
      cp.updateSettings({ delegationPolicy: "manual" });
      const run5 = await cp.startRun(task.id, {
        prompt: "Please delegate this check to @deep-audit",
        agentId: "mock",
        model: "default",
        role: "lead",
        reuseSession: true,
      });
      await cp.waitForRun(run5.id);

      expect(seenPrompts).toHaveLength(5);
      expect(seenPrompts[4]?.resumed).toBe(true);
      expect(seenPrompts[4]?.prompt).toContain("Referenced Presets]");
      expect(seenPrompts[4]?.prompt).toContain('`profileId: "deep-audit"`');
      expect(seenPrompts[4]?.prompt).toContain("Keep this lead session intact and delegate");
    } finally {
      await cp.stop();
    }
  });

  it("filters unschedulable presets out of Lead guidance/preview and disambiguates parallel fan-out aliases", async () => {
    const seenPrompts: string[] = [];
    const childAliases: string[] = [];
    let releaseChildren: () => void = () => {};
    const childrenGate = new Promise<void>((resolve) => {
      releaseChildren = resolve;
    });

    const mockAdapter = new MockProviderAdapter();
    mockAdapter.setHandler(async (ctx) => {
      if (ctx.request.alias === "lead") {
        seenPrompts.push(ctx.request.prompt);
      } else {
        childAliases.push(ctx.request.alias);
        await childrenGate;
      }
      await ctx.onEvent({
        kind: "finished",
        stopReason: "end_turn",
        summary: `done:${ctx.request.alias}`,
        providerSessionId: `sess_${ctx.request.runId}`,
      });
    });

    const localNode = new LocalInProcessNode({
      dataDir,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
      mockAdapter,
    });
    const cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    await cp.start();

    try {
      cp.upsertProfile({
        id: "ready-preset",
        name: "Ready Preset",
        description: "Runs on local online node",
        role: "worker",
        agentId: "mock",
        model: "gpt-5.4",
        providerOptions: { reasoning_effort: "xhigh" },
        permissionMode: "ask",
        readOnly: true,
        nodeTags: [],
        instructions: "",
        enabled: true,
      });

      cp.upsertProfile({
        id: "gpu-offline",
        name: "GPU Offline Preset",
        description: "Requires an offline GPU machine",
        role: "worker",
        agentId: "mock",
        model: "gpt-5.4",
        providerOptions: {},
        permissionMode: "ask",
        readOnly: true,
        nodeTags: ["gpu-missing"],
        instructions: "",
        enabled: true,
      });

      const preview = await cp.getOrchestratorPreview();
      expect(preview.presets.map((p) => p.id)).toEqual(["ready-preset"]);
      expect(preview.unschedulablePresets).toHaveLength(1);
      expect(preview.unschedulablePresets[0]?.profileId).toBe("gpu-offline");
      expect(preview.unschedulablePresets[0]?.reason).toContain("gpu-missing");
      expect(preview.profilesFingerprint).toMatch(/^[a-f0-9]{16}$/);
      expect(preview.promptPreview).toContain(
        "`ready-preset` (Ready Preset · mock/gpt-5.4, xhigh, read-only): Runs on local online node",
      );
      expect(preview.promptPreview).not.toContain("gpu-offline");

      // Lead session starts and verifies unschedulable preset is absent from its prompt
      const task = await cp.createTask({ title: "Schedulability and parallel fan-out" });
      const leadRun = await cp.startRun(task.id, {
        prompt: "Check presets",
        agentId: "mock",
        model: "default",
        role: "lead",
      });
      await cp.waitForRun(leadRun.id);
      expect(seenPrompts[0]).toContain("ready-preset");
      expect(seenPrompts[0]).not.toContain("gpu-offline");

      // Spawn two parallel child runs using the exact same profileId without explicit alias
      const child1 = await cp.startRun(task.id, {
        parentRunId: leadRun.id,
        profileId: "ready-preset",
        prompt: "Parallel task A",
        reuseSession: false,
      });
      const child2 = await cp.startRun(task.id, {
        parentRunId: leadRun.id,
        profileId: "ready-preset",
        prompt: "Parallel task B",
        reuseSession: false,
      });

      expect(child1.alias).toBe("ready-preset");
      expect(child2.alias).toBe("ready-preset-2");

      releaseChildren();
      await Promise.all([cp.waitForRun(child1.id), cp.waitForRun(child2.id)]);
      expect(childAliases.sort()).toEqual(["ready-preset", "ready-preset-2"]);
    } finally {
      await cp.stop();
    }
  });
});
