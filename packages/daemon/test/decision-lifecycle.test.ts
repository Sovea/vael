import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalInProcessNode, MockProviderAdapter } from "@vael/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VaelControlPlane } from "../src/control-plane.js";
import { buildFullProviderHandoff, formatActiveDecisionsBlock } from "../src/handoff.js";
import { buildReviewPrompt } from "../src/review-policy.js";

describe("Decision lifecycle: supersede, restore, and protected handoff/review injection", () => {
  let tmpRoot: string;
  let dataDir: string;

  beforeEach(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "vael-decision-lifecycle-"));
    dataDir = path.join(tmpRoot, "vael-data");
  });

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it("supports supersede and restore on answered decisions and injects active vs superseded blocks into handoff and review prompts", async () => {
    const mock = new MockProviderAdapter();
    mock.setHandler(async (ctx) => {
      await ctx.onEvent({
        kind: "finished",
        stopReason: "end_turn",
        summary: `Completed: ${ctx.request.prompt.slice(0, 40)}`,
      });
    });

    const localNode = new LocalInProcessNode({
      dataDir,
      mockAdapter: mock,
      registryUrl: "http://127.0.0.1:1/unreachable-registry.json",
      enableMockAgent: true,
    });
    const cp = new VaelControlPlane({
      dataDir,
      localNode,
      outboxPollIntervalMs: 60_000,
      enableMockAgent: true,
    });
    await cp.start();

    try {
      const task = await cp.createTask({ title: "IPC boundary refactor", defaultAgentId: "mock" });
      const run = await cp.startRun(task.id, { prompt: "Inspect IPC handlers" });
      await cp.waitForRun(run.id);

      const { decision: d1 } = cp.requestDecision(task.id, run.id, {
        title: "Keep legacy IPC envelope fields",
        contextMd: "Older renderers read top-level `error`.",
        options: [
          {
            id: "compat",
            label: "Keep backward compatibility",
            description: "Preserve top-level { ok, data, error }.",
          },
          { id: "break", label: "Replace with fault object" },
        ],
        allowFreeform: true,
      });

      // Cannot supersede a pending decision
      expect(() => cp.supersedeDecision(d1.id, { reason: "too early" })).toThrow(/answered/i);

      const { decision: answered, resumedRun } = await cp.respondDecision(d1.id, {
        selectedOption: "compat",
      });
      if (resumedRun) await cp.waitForRun(resumedRun.id);
      expect(answered.status).toBe("answered");

      // Active decision appears in protected handoff and manual review prompt
      const handoffActive = buildFullProviderHandoff({
        taskId: task.id,
        taskTitle: task.title,
        allRuns: [
          {
            id: run.id,
            parentRunId: null,
            retriedFromRunId: null,
            supersededByRewindId: null,
            alias: "lead",
            agentId: "mock",
            model: "mock-v1",
            status: "completed",
            prompt: "Inspect IPC handlers",
            summary: "Done",
            errorMessage: null,
            transcriptJson: null,
            createdAt: run.createdAt,
            endedAt: Date.now(),
          },
        ],
        mounts: [],
        decisions: cp.listDecisions(task.id),
        artifacts: [],
      });
      expect(handoffActive?.markdown).toContain("Active decisions (binding");
      expect(handoffActive?.markdown).toContain("Keep legacy IPC envelope fields");
      expect(handoffActive?.markdown).toContain("Keep backward compatibility");

      const reviewPromptActive = buildReviewPrompt({
        taskTitle: task.title,
        latestRequest: "Refactor IPC",
        mountSlug: "shared-ipc",
        implementers: ["mock/mock-v1"],
        baseRef: "main",
        headSha: "9e2b0d1",
        diff: {
          mountId: "mnt_1",
          mountSlug: "shared-ipc",
          nodeId: cp.localNodeId,
          branchName: "vael/test/shared-ipc",
          baseRef: "main",
          worktreePath: "/tmp/shared-ipc",
          totalAdditions: 5,
          totalDeletions: 1,
          files: [
            {
              path: "src/envelope.ts",
              status: "modified",
              additions: 5,
              deletions: 1,
              isBinary: false,
              truncated: false,
              patch: "- error?: string;\n+ fault?: { code: string };\n",
            },
          ],
          commits: [{ sha: "9e2b0d1", subject: "refactor envelope" }],
          error: null,
        },
        decisions: cp.listDecisions(task.id),
      });
      expect(reviewPromptActive).toContain("## Active Decisions (Binding)");
      expect(reviewPromptActive).toContain("Keep legacy IPC envelope fields");

      // Supersede with reason
      const superseded = cp.supersedeDecision(d1.id, {
        reason: "Desktop v2 ships renderer and main together",
      });
      expect(superseded.status).toBe("superseded");
      expect(superseded.supersededReason).toBe("Desktop v2 ships renderer and main together");
      expect(superseded.supersededAt).toBeTypeOf("number");

      const blockAfterSupersede = formatActiveDecisionsBlock(cp.listDecisions(task.id));
      expect(blockAfterSupersede).toContain("Superseded decisions (historical only");
      expect(blockAfterSupersede).toContain("Desktop v2 ships renderer and main together");
      expect(blockAfterSupersede).not.toContain("Active decisions (binding");

      // Restore back to active
      const restored = cp.restoreDecision(d1.id);
      expect(restored.status).toBe("answered");
      expect(restored.supersededReason).toBeNull();
      expect(restored.supersededAt).toBeNull();
    } finally {
      await cp.stop();
    }
  });
});
