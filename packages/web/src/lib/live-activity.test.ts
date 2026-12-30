import type { RunRecord, RunToolCallRecord, RunTranscriptBlock } from "@vael/shared";
import { describe, expect, it } from "vitest";
import {
  compactCommand,
  computeLedgerWindow,
  deriveRunLiveState,
  describeToolActivity,
  extractThoughtWhisper,
  formatElapsedClock,
  formatStepDuration,
  formatToolFrontierLine,
  isUserStoppedRun,
  segmentTurnBlocks,
  shouldAutoExpandSettledReceipt,
} from "./live-activity.js";

function makeRun(
  overrides: Partial<RunRecord> = {},
): Pick<
  RunRecord,
  | "status"
  | "startedAt"
  | "endedAt"
  | "createdAt"
  | "waitingForRunIds"
  | "interruptedReason"
  | "errorMessage"
> {
  return {
    status: "running",
    createdAt: 1_000,
    startedAt: 1_000,
    endedAt: null,
    waitingForRunIds: [],
    interruptedReason: null,
    errorMessage: null,
    ...overrides,
  };
}

describe("describeToolActivity", () => {
  it("uses ACP tool kind as primary semantic classifier even for unknown tool names", () => {
    const tool: RunToolCallRecord = {
      id: "t1",
      name: "custom_ast_probe_v2",
      kind: "search",
      status: "running",
      input: { pattern: "LiveWorkSpine" },
    };
    const desc = describeToolActivity(tool);
    expect(desc.category).toBe("search");
    expect(desc.activeVerb).toBe("Searching");
    expect(desc.doneVerb).toBe("Searched");
    expect(desc.target).toBe('"LiveWorkSpine"');
  });

  it("avoids double verbs when ACP emits pre-formatted titles", () => {
    const tool: RunToolCallRecord = {
      id: "t2",
      name: "Read packages/web/src/components/TaskDetailView.tsx",
      status: "completed",
      input: { path: "packages/web/src/components/TaskDetailView.tsx" },
    };
    const desc = describeToolActivity(tool);
    expect(desc.category).toBe("read");
    expect(desc.doneVerb).toBe("Read");
    expect(desc.target).toBe("TaskDetailView.tsx");
    expect(desc.filePath).toBe("packages/web/src/components/TaskDetailView.tsx");
  });

  it("extracts compact shell commands and strips leading cd prefixes", () => {
    const tool: RunToolCallRecord = {
      id: "t3",
      name: "run_command",
      status: "running",
      input: { CommandLine: "cd repos/vael && pnpm test --filter @vael/web\necho done" },
    };
    expect(formatToolFrontierLine(tool)).toBe("Running pnpm test --filter @vael/web");
  });

  it("classifies MCP and namespaced tools cleanly", () => {
    const tool: RunToolCallRecord = {
      id: "t4",
      name: "mcp__vael__vael_spawn_run",
      status: "running",
      input: { profileId: "review-research" },
    };
    const desc = describeToolActivity(tool);
    expect(desc.category).toBe("delegate");
    expect(desc.activeVerb).toBe("Delegating");
    expect(desc.target).toBe("review-research");
  });

  it("detects mutating edit operations from input shape when tool name is generic", () => {
    const tool: RunToolCallRecord = {
      id: "t5",
      name: "apply_change",
      status: "completed",
      input: { file_path: "src/tokens.css", new_string: "--frontier-live: #58b88a;" },
    };
    const desc = describeToolActivity(tool);
    expect(desc.category).toBe("edit");
    expect(desc.isMutating).toBe(true);
    expect(desc.target).toBe("tokens.css");
  });
});

describe("extractThoughtWhisper", () => {
  it("extracts the latest bold heading as focus and strips markdown for tail", () => {
    const raw =
      "**Auditing spine layout**\nChecking `TaskDetailView.tsx` and **Mapping tool verbs** now.";
    const whisper = extractThoughtWhisper(raw);
    expect(whisper.focus).toBe("Mapping tool verbs");
    expect(whisper.tail).toContain("TaskDetailView.tsx");
    expect(whisper.tail).not.toContain("**");
  });
});

describe("deriveRunLiveState", () => {
  it("distinguishes waking, thinking, tools, blocked, streaming, and settled phases", () => {
    expect(
      deriveRunLiveState({
        run: makeRun({ status: "starting" }),
        blocks: [],
        hasDeltaContext: true,
      }),
    ).toMatchObject({
      phase: "waking",
      wakingLabel: "Syncing context",
      tone: "live",
    });

    const thinkingBlocks: RunTranscriptBlock[] = [
      { kind: "thought", text: "**Planning layout**\nChecking vertical rhythm." },
    ];
    expect(deriveRunLiveState({ run: makeRun(), blocks: thinkingBlocks })).toMatchObject({
      phase: "thinking",
      thoughtFocus: "Planning layout",
      frontierLabel: "Thinking — Planning layout",
    });

    const toolBlocks: RunTranscriptBlock[] = [
      {
        kind: "tool",
        tool: {
          id: "t1",
          name: "edit_file",
          status: "completed",
          input: { path: "src/a.ts" },
        },
      },
      {
        kind: "tool",
        tool: {
          id: "t2",
          name: "run_command",
          status: "running",
          input: { command: "pnpm test" },
        },
      },
    ];
    expect(deriveRunLiveState({ run: makeRun(), blocks: toolBlocks })).toMatchObject({
      phase: "tools",
      frontierLabel: "Running pnpm test",
      editedFileCount: 1,
    });

    expect(
      deriveRunLiveState({
        run: makeRun(),
        blocks: toolBlocks,
        hasPendingPermission: true,
      }),
    ).toMatchObject({
      phase: "blocked",
      tone: "blocked",
      blockedReason: "permission",
      frontierLabel: "Approval needed",
    });

    expect(
      deriveRunLiveState({
        run: makeRun(),
        blocks: toolBlocks,
        hasPendingElicitation: true,
      }),
    ).toMatchObject({
      phase: "blocked",
      tone: "blocked",
      blockedReason: "elicitation",
      frontierLabel: "Waiting for your input",
    });

    const settledBlocks: RunTranscriptBlock[] = [
      {
        kind: "tool",
        tool: { id: "t1", name: "read_file", status: "completed", input: { path: "src/a.ts" } },
      },
      {
        kind: "tool",
        tool: { id: "t2", name: "edit_file", status: "completed", input: { path: "src/a.ts" } },
      },
      { kind: "text", text: "Done." },
    ];
    expect(
      deriveRunLiveState({
        run: makeRun({ status: "completed", startedAt: 1_000, endedAt: 24_000 }),
        blocks: settledBlocks,
      }),
    ).toMatchObject({
      phase: "settled",
      tone: "settled",
      isRedirected: false,
      receiptLabel: "Worked 23s — 2 steps, 1 file edited",
    });

    expect(
      deriveRunLiveState({
        run: makeRun({
          status: "cancelled",
          interruptedReason: "steered",
          startedAt: 1_000,
          endedAt: 15_000,
        }),
        blocks: settledBlocks,
      }),
    ).toMatchObject({
      phase: "settled",
      isRedirected: true,
      receiptLabel: "Redirected after 14s — 2 steps, 1 file edited",
    });

    expect(
      deriveRunLiveState({
        run: makeRun({
          status: "cancelled",
          interruptedReason: "steered",
          startedAt: null,
          endedAt: null,
        }),
        blocks: [],
      }),
    ).toMatchObject({
      phase: "settled",
      isRedirected: true,
      receiptLabel: "Redirected",
    });
  });

  it("stays in thinking phase between tool batches instead of regressing to waking session", () => {
    const postToolGapBlocks: RunTranscriptBlock[] = [
      { kind: "thought", text: "**Earlier thought**\nOld stale reasoning from step 1." },
      {
        kind: "tool",
        tool: { id: "t1", name: "read_file", status: "completed", input: { path: "src/pwa.ts" } },
      },
      {
        kind: "tool",
        tool: {
          id: "t2",
          name: "read_file",
          status: "completed",
          input: { path: "src/ComposerEditor.tsx" },
        },
      },
    ];
    expect(
      deriveRunLiveState({
        run: makeRun({ status: "running" }),
        blocks: postToolGapBlocks,
      }),
    ).toMatchObject({
      phase: "thinking",
      tone: "live",
      frontierLabel: "Thinking",
      latestThought: null,
      thoughtFocus: null,
    });
  });
});

describe("time formatters", () => {
  it("formats elapsed clocks and step durations predictably", () => {
    expect(formatElapsedClock(0)).toBe("0:00");
    expect(formatElapsedClock(14_900)).toBe("0:14");
    expect(formatElapsedClock(75_000)).toBe("1:15");
    expect(formatStepDuration(420)).toBe("0.4s");
    expect(formatStepDuration(14_200)).toBe("14s");
    expect(formatStepDuration(75_000)).toBe("1m 15s");
  });
});

describe("compactCommand", () => {
  it("unwraps shell wrappers and leading cd/set prefixes across ACP providers", () => {
    expect(compactCommand("/bin/bash -lc \"sed -n '1,82p' src/App.tsx\"")).toBe(
      "sed -n '1,82p' src/App.tsx",
    );
    expect(compactCommand("/bin/bash -lc 'mktemp -d /tmp/vael-feedback-XXXXXX'")).toBe(
      "mktemp -d /tmp/vael-feedback-XXXXXX",
    );
    expect(compactCommand('/usr/bin/env zsh -lc "set -e && cd repos/vael && pnpm test"')).toBe(
      "pnpm test",
    );
    expect(compactCommand('/bin/bash -lc "ls -la /tmp/truncated-without-closing')).toBe(
      "ls -la /tmp/truncated-without-closing",
    );
  });
});

describe("segmentTurnBlocks", () => {
  it("separates alternating work groups and assistant prose milestones with stable keys", () => {
    const blocks: RunTranscriptBlock[] = [
      {
        kind: "tool",
        tool: { id: "t1", name: "read_file", status: "completed", input: { path: "src/a.ts" } },
      },
      {
        kind: "tool",
        tool: { id: "t2", name: "edit_file", status: "completed", input: { path: "src/a.ts" } },
      },
      { kind: "text", text: "First progress milestone." },
      {
        kind: "tool",
        tool: { id: "t3", name: "run_command", status: "completed", input: { cmd: "pnpm test" } },
      },
      { kind: "text", text: "Streaming second update..." },
    ];

    const segmented = segmentTurnBlocks(blocks, 0);
    expect(segmented.segments.map((s) => `${s.kind}:${s.key}`)).toEqual([
      "work_group:wg-0",
      "prose:prose-0",
      "work_group:wg-1",
      "prose:prose-1",
    ]);
    expect(segmented.segments[0]).toMatchObject({
      kind: "work_group",
      stepCount: 2,
      editedFileCount: 1,
      summaryLabel: "2 steps · 1 file edited",
    });
    expect(segmented.segments[1]).toMatchObject({
      kind: "prose",
      text: "First progress milestone.",
      isTrailing: false,
    });
    expect(segmented.segments[3]).toMatchObject({
      kind: "prose",
      text: "Streaming second update...",
      isTrailing: true,
    });
    expect(segmented.finalText).toBe("Streaming second update...");
    expect(segmented.allProcessEntries).toHaveLength(4);
  });

  it("keeps intermediate prose anchored when a subsequent tool batch starts", () => {
    const blocks: RunTranscriptBlock[] = [
      {
        kind: "tool",
        tool: { id: "t1", name: "read_file", status: "completed", input: { path: "src/a.ts" } },
      },
      { kind: "text", text: "Intermediate update." },
      {
        kind: "tool",
        tool: { id: "t2", name: "run_command", status: "running", input: { cmd: "pnpm build" } },
      },
    ];

    const segmented = segmentTurnBlocks(blocks, 1);
    expect(segmented.finalText).toBeNull();
    expect(segmented.segments.map((s) => `${s.kind}:${s.key}`)).toEqual([
      "work_group:wg-0",
      "prose:prose-0",
      "work_group:wg-1",
    ]);
    expect(segmented.segments[1]).toMatchObject({
      kind: "prose",
      isTrailing: false,
    });
    expect(segmented.segments[2]).toMatchObject({
      kind: "work_group",
      stepCount: 0,
      settledTools: [],
    });
  });

  it("summarizes thought-only groups cleanly", () => {
    const blocks: RunTranscriptBlock[] = [
      { kind: "thought", text: "Analyzing architecture tradeoffs." },
      { kind: "text", text: "Here is the summary." },
    ];
    const segmented = segmentTurnBlocks(blocks, 0);
    expect(segmented.segments[0]).toMatchObject({
      kind: "work_group",
      thoughtCount: 1,
      stepCount: 0,
      summaryLabel: "Reasoning note",
    });
  });
});

describe("computeLedgerWindow & shouldAutoExpandSettledReceipt", () => {
  it("slices the tail of large ledgers progressively", () => {
    const items = Array.from({ length: 55 }, (_, i) => i + 1);
    const firstPage = computeLedgerWindow(items, 20, 20);
    expect(firstPage.visible).toHaveLength(20);
    expect(firstPage.visible[0]).toBe(36);
    expect(firstPage.visible[19]).toBe(55);
    expect(firstPage.hiddenCount).toBe(35);
    expect(firstPage.nextPageCount).toBe(20);

    const secondPage = computeLedgerWindow(items, 40, 20);
    expect(secondPage.hiddenCount).toBe(15);
    expect(secondPage.nextPageCount).toBe(15);

    const full = computeLedgerWindow(items, 60, 20);
    expect(full.hiddenCount).toBe(0);
    expect(full.visible).toHaveLength(55);
  });

  it("keeps large abnormal settled turns collapsed while preserving manual expand intent", () => {
    expect(
      shouldAutoExpandSettledReceipt({
        finalText: "Done",
        processEntryCount: 12,
        mountEventCount: 0,
      }),
    ).toBe(false);
    expect(
      shouldAutoExpandSettledReceipt({
        finalText: "Done",
        processEntryCount: 12,
        mountEventCount: 0,
        inheritedExpandIntent: true,
      }),
    ).toBe(true);
    expect(
      shouldAutoExpandSettledReceipt({
        finalText: null,
        processEntryCount: 2,
        mountEventCount: 0,
      }),
    ).toBe(true);
    expect(
      shouldAutoExpandSettledReceipt({
        finalText: null,
        processEntryCount: 45,
        mountEventCount: 0,
      }),
    ).toBe(false);
    expect(
      shouldAutoExpandSettledReceipt({
        finalText: null,
        processEntryCount: 2,
        mountEventCount: 0,
        isStopped: true,
      }),
    ).toBe(false);
  });

  it("classifies plain user-stopped runs separately from errors, restarts, and steers", () => {
    expect(isUserStoppedRun(makeRun({ status: "cancelled" }))).toBe(true);
    expect(isUserStoppedRun(makeRun({ status: "cancelled", interruptedReason: "steered" }))).toBe(
      false,
    );
    expect(
      isUserStoppedRun(makeRun({ status: "cancelled", interruptedReason: "node_restarted" })),
    ).toBe(false);
    expect(
      isUserStoppedRun(makeRun({ status: "cancelled", errorMessage: "Process crashed" })),
    ).toBe(false);
    expect(isUserStoppedRun(makeRun({ status: "failed" }))).toBe(false);

    const instantStopped = deriveRunLiveState({
      run: makeRun({ status: "cancelled", startedAt: 1_000, endedAt: 3_500 }),
      blocks: [],
    });
    expect(instantStopped.isStopped).toBe(true);
    expect(instantStopped.receiptLabel).toBe("Stopped");

    const midWorkStopped = deriveRunLiveState({
      run: makeRun({ status: "cancelled", startedAt: 1_000, endedAt: 12_000 }),
      blocks: [
        {
          kind: "tool",
          tool: { id: "t1", name: "read_file", status: "completed", input: { path: "a.ts" } },
        },
        {
          kind: "tool",
          tool: { id: "t2", name: "read_file", status: "completed", input: { path: "b.ts" } },
        },
      ],
    });
    expect(midWorkStopped.isStopped).toBe(true);
    expect(midWorkStopped.receiptLabel).toBe("Stopped after 11s — 2 steps");
  });

  it("exposes trailing final reply on completed runs even if a background tool stayed running", () => {
    const blocksWithLingeringDaemonTool: RunTranscriptBlock[] = [
      {
        kind: "tool",
        tool: {
          id: "t_daemon",
          name: "run_command",
          status: "running",
          startedAt: 1_000,
          input: { command: "vael-node --daemon" },
        },
      },
      { kind: "text", text: "Deployed and ready to test." },
    ];
    const live = deriveRunLiveState({
      run: makeRun({ status: "completed", startedAt: 1_000, endedAt: 5_000 }),
      blocks: blocksWithLingeringDaemonTool,
    });
    expect(live.phase).toBe("settled");
    expect(live.activeTools).toHaveLength(0);

    const timeline = segmentTurnBlocks(blocksWithLingeringDaemonTool, live.activeTools.length);
    expect(timeline.finalText).toBe("Deployed and ready to test.");
    expect(timeline.allProcessEntries.some((e) => e.kind === "prose")).toBe(false);
  });
});
