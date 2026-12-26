import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import type { AgentConfigOption, RespondPermissionInput } from "@vael/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { VaelServer } from "../src/server.js";

async function waitUntil(pred: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await pred()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("Timed out waiting for condition");
}

describe("Live Run Permission Mode Updates, Queued Defaults & ACP Option Baseline", () => {
  let tmpRoot: string;
  let dataDir: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-perm-mode-"));
    dataDir = path.join(tmpRoot, "vael-data");
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("hot-updates an active run from ask -> full_auto, auto-approving pending permissions and emitting durable event", async () => {
    const mockAdapter = new MockProviderAdapter();
    const localNode = new LocalInProcessNode({
      dataDir,
      mockAdapter,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
    });
    const cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    await cp.start();
    const server = new VaelServer(cp, { host: "127.0.0.1", port: 0, webDistDir: null });
    const { url } = await server.start();

    try {
      cp.configureAgent("mock", { enabled: true, permissionMode: "ask", defaultModel: "alpha" });

      const decisions: RespondPermissionInput[] = [];
      mockAdapter.setHandler(async (ctx) => {
        const res = await mockAdapter.requestMockPermission(ctx, {
          toolTitle: "Run command: pnpm build",
          toolKind: "execute",
          rawInput: { command: "pnpm build" },
        });
        decisions.push(res);
        await ctx.onEvent({
          kind: "finished",
          stopReason: "end_turn",
          summary: `Finished with decision=${res.decision ?? "none"}`,
        });
      });

      const task = await cp.createTask({
        title: "Live upgrade test",
        prompt: "Build project",
        defaultAgentId: "mock",
        defaultModel: "alpha",
        permissionMode: "ask",
        autoStart: true,
      });
      const runId = task.runs[0]?.id;
      expect(runId).toBeTruthy();

      // Wait until the run is blocked on interactive permission approval.
      await waitUntil(() => cp.listPendingPermissions(task.id).length === 1);
      expect(cp.listPendingPermissions(task.id)[0]?.runId).toBe(runId);

      // Hot-upgrade the active run via HTTP PATCH /api/runs/:runId/permission-mode.
      const res = await fetch(`${url}/api/runs/${runId}/permission-mode`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ permissionMode: "full_auto" }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        run: { id: string; permissionMode: string };
        autoApprovedCount: number;
      };
      expect(body.run.permissionMode).toBe("full_auto");
      expect(body.autoApprovedCount).toBe(1);

      // Pending permission should be cleared and the run should complete cleanly.
      expect(cp.listPendingPermissions(task.id)).toHaveLength(0);
      const settled = await cp.waitForRun(runId as string);
      expect(settled.status).toBe("completed");
      expect(settled.permissionMode).toBe("full_auto");
      expect(decisions).toEqual([{ decision: "allow_always" }]);

      // Durable event must be persisted.
      const events = cp.listEvents({ taskId: task.id, limit: 100 });
      expect(events.some((ev) => ev.type === "run.permission_mode_updated")).toBe(true);
    } finally {
      await server.stop();
      cp.stop();
    }
  });

  it("auto-approves only safe edit permissions when upgrading ask -> auto_edits", async () => {
    const mockAdapter = new MockProviderAdapter();
    const localNode = new LocalInProcessNode({
      dataDir,
      mockAdapter,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
    });
    const cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    await cp.start();

    try {
      cp.configureAgent("mock", { enabled: true, permissionMode: "ask", defaultModel: "alpha" });

      let editDecision: RespondPermissionInput | null = null;
      let execDecision: RespondPermissionInput | null = null;

      mockAdapter.setHandler(async (ctx) => {
        const [eRes, xRes] = await Promise.all([
          mockAdapter.requestMockPermission(ctx, {
            toolTitle: "Edit file: src/app.ts",
            toolKind: "edit",
          }),
          mockAdapter.requestMockPermission(ctx, {
            toolTitle: "Run command: rm -rf tmp",
            toolKind: "execute",
          }),
        ]);
        editDecision = eRes;
        execDecision = xRes;
        await ctx.onEvent({ kind: "finished", stopReason: "end_turn", summary: "Done" });
      });

      const task = await cp.createTask({
        title: "Selective auto_edits upgrade",
        prompt: "Edit and run",
        defaultAgentId: "mock",
        defaultModel: "alpha",
        permissionMode: "ask",
        autoStart: true,
      });
      const runId = task.runs[0]?.id as string;

      await waitUntil(() => cp.listPendingPermissions(task.id).length === 2);

      // Upgrade to auto_edits: edit should auto-approve, execute MUST stay pending.
      const upgraded = await cp.updateRunPermissionMode(runId, { permissionMode: "auto_edits" });
      expect(upgraded.autoApprovedCount).toBe(1);
      expect(upgraded.run.permissionMode).toBe("auto_edits");

      const remaining = cp.listPendingPermissions(task.id);
      expect(remaining).toHaveLength(1);
      expect(remaining[0]?.toolKind).toBe("execute");

      // Approve the remaining shell tool manually.
      await cp.respondRunPermission(runId, remaining[0]?.requestId as string, {
        decision: "allow_once",
      });

      const settled = await cp.waitForRun(runId);
      expect(settled.status).toBe("completed");
      expect(editDecision).toEqual({ decision: "allow_once" });
      expect(execDecision).toEqual({ decision: "allow_once" });
    } finally {
      cp.stop();
    }
  });

  it("refuses to escalate permission mode on a hard read-only run (409 CONFLICT)", async () => {
    const mockAdapter = new MockProviderAdapter();
    const localNode = new LocalInProcessNode({
      dataDir,
      mockAdapter,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
    });
    const cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    await cp.start();
    const server = new VaelServer(cp, { host: "127.0.0.1", port: 0, webDistDir: null });
    const { url } = await server.start();

    try {
      cp.configureAgent("mock", {
        enabled: true,
        permissionMode: "full_auto",
        defaultModel: "alpha",
      });

      let releaseRun!: () => void;
      const runBlocked = new Promise<void>((resolve) => {
        releaseRun = resolve;
      });
      let entered = false;
      mockAdapter.setHandler(async (ctx) => {
        entered = true;
        await runBlocked;
        await ctx.onEvent({ kind: "finished", stopReason: "end_turn", summary: "Scanned" });
      });

      const task = await cp.createTask({
        title: "Read-only guardrail",
        prompt: "Audit",
        defaultAgentId: "mock",
        defaultModel: "alpha",
        readOnly: true,
        autoStart: true,
      });
      const runId = task.runs[0]?.id as string;
      await waitUntil(() => entered);

      const res = await fetch(`${url}/api/runs/${runId}/permission-mode`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ permissionMode: "full_auto" }),
      });
      expect(res.status).toBe(409);

      releaseRun();
      const settled = await cp.waitForRun(runId);
      expect(settled.readOnly).toBe(true);
      expect(settled.permissionMode).toBe("ask");
    } finally {
      await server.stop();
      cp.stop();
    }
  });

  it("inherits provider permissionMode for queued messages and preserves baseline discovered ACP currentValue", async () => {
    const mockAdapter = new MockProviderAdapter();
    const localNode = new LocalInProcessNode({
      dataDir,
      mockAdapter,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
    });
    const cp = new VaelControlPlane({ dataDir, localNode, outboxPollIntervalMs: 60_000 });
    await cp.start();

    try {
      cp.configureAgent("mock", {
        enabled: true,
        permissionMode: "full_auto",
        defaultModel: "alpha",
      });

      let turn = 0;
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let firstRunning = false;

      const baseModeOption: AgentConfigOption = {
        id: "mode",
        name: "Mode",
        category: "mode",
        description: null,
        currentValue: "default",
        options: [
          { value: "default", name: "Default", description: null, group: null },
          { value: "plan", name: "Plan", description: null, group: null },
        ],
      };

      mockAdapter.setHandler(async (ctx) => {
        turn += 1;
        if (turn === 1) {
          // Emit baseline discovered options (mode.currentValue = "default").
          await ctx.onEvent({
            kind: "started",
            providerSessionId: "ps_1",
            configOptions: [baseModeOption],
          });
          firstRunning = true;
          await firstGate;
          await ctx.onEvent({ kind: "finished", stopReason: "end_turn", summary: "Turn 1" });
          return;
        }
        // Second turn reports an ephemeral per-run override (mode.currentValue = "plan").
        await ctx.onEvent({
          kind: "started",
          providerSessionId: "ps_1",
          configOptions: [
            {
              ...baseModeOption,
              currentValue: "plan",
            },
          ],
        });
        await ctx.onEvent({ kind: "finished", stopReason: "end_turn", summary: "Turn 2" });
      });

      const task = await cp.createTask({
        title: "Queue & ACP baseline test",
        prompt: "First turn",
        defaultAgentId: "mock",
        defaultModel: "alpha",
        autoStart: true,
      });
      const run1Id = task.runs[0]?.id as string;
      await waitUntil(() => firstRunning);

      // Enqueue a follow-up message WITHOUT specifying permissionMode: it must inherit agentCfg ("full_auto").
      const enqueued = await cp.enqueueMessage(task.id, {
        prompt: "Second turn in plan mode",
        providerOptions: { mode: "plan" },
      });
      expect(enqueued.queuedMessage?.permissionMode).toBe("full_auto");

      releaseFirst();
      await cp.waitForRun(run1Id);
      await waitUntil(() => cp.getTask(task.id).runs.length === 2);
      const run2Id = cp.getTask(task.id).runs[1]?.id as string;
      const settled2 = await cp.waitForRun(run2Id);
      expect(settled2.permissionMode).toBe("full_auto");

      // Provider's baseline discovered currentValue for `mode` must remain "default", NOT drift to "plan".
      const catalog = await cp.listAgents();
      const mockEntry = catalog.find((a) => a.id === "mock");
      const modeOpt = mockEntry?.configOptions.find((o) => o.id === "mode");
      expect(modeOpt?.currentValue).toBe("default");
    } finally {
      cp.stop();
    }
  });
});
