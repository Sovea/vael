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
        "`fast-scan` (Fast Scanner, read-only): Quick read-only repository exploration",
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
        "`deep-audit` (Deep Auditor, read-only): Thorough security and concurrency review",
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
});
