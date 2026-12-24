import { describe, expect, it } from "vitest";
import { buildTranscriptFromEvents, TranscriptAccumulator } from "./transcript.js";

describe("TranscriptAccumulator tool metadata and timestamps", () => {
  it("preserves tool kind, progressive input updates, and start/end timestamps", () => {
    const acc = new TranscriptAccumulator();
    acc.applyStreamOp({
      kind: "tool_use",
      toolCallId: "tc_1",
      name: "tool",
      toolKind: "read",
      ts: 1_000,
    });
    // Progressive enrichment update should merge in place without duplicating the block.
    acc.applyStreamOp({
      kind: "tool_use",
      toolCallId: "tc_1",
      name: "Read TaskDetailView.tsx",
      input: { path: "packages/web/src/components/TaskDetailView.tsx" },
      ts: 1_250,
    });
    acc.applyStreamOp({
      kind: "tool_result",
      toolCallId: "tc_1",
      status: "completed",
      output: "ok",
      ts: 1_900,
    });

    const transcript = acc.toTranscript();
    expect(transcript.tools).toHaveLength(1);
    expect(transcript.blocks).toHaveLength(1);
    expect(transcript.tools[0]).toMatchObject({
      id: "tc_1",
      name: "Read TaskDetailView.tsx",
      kind: "read",
      status: "completed",
      startedAt: 1_000,
      endedAt: 1_900,
    });
  });

  it("rebuilds timestamps and toolKind from persisted events", () => {
    const transcript = buildTranscriptFromEvents([
      {
        type: "run.tool_use",
        seq: 1,
        ts: 2_000,
        payload: {
          toolCallId: "tc_2",
          name: "run_command",
          toolKind: "execute",
          input: { command: "pnpm test" },
        },
      },
      {
        type: "run.tool_result",
        seq: 2,
        ts: 3_500,
        payload: {
          toolCallId: "tc_2",
          status: "completed",
          output: "18 passed",
        },
      },
    ]);

    expect(transcript.tools[0]).toMatchObject({
      id: "tc_2",
      kind: "execute",
      startedAt: 2_000,
      endedAt: 3_500,
    });
  });
});
