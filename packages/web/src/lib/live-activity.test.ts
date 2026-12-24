import type { RunRecord, RunToolCallRecord, RunTranscriptBlock } from "@vael/shared";
import { describe, expect, it } from "vitest";
import {
  deriveRunLiveState,
  describeToolActivity,
  extractThoughtWhisper,
  formatElapsedClock,
  formatStepDuration,
  formatToolFrontierLine,
} from "./live-activity.js";

function makeRun(
  overrides: Partial<RunRecord> = {},
): Pick<
  RunRecord,
  "status" | "startedAt" | "endedAt" | "createdAt" | "waitingForRunIds" | "interruptedReason"
> {
  return {
    status: "running",
    createdAt: 1_000,
    startedAt: 1_000,
    endedAt: null,
    waitingForRunIds: [],
    interruptedReason: null,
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
