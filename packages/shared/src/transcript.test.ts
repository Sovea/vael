import { describe, expect, it } from "vitest";
import {
  buildTranscriptFromEvents,
  compactTranscriptForResponse,
  parseStoredTranscript,
  serializeTranscriptForStorage,
  TranscriptAccumulator,
} from "./transcript.js";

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

  it("serializes transcripts with blocks as single source of truth (no schema version bump or tool duplication) and derives tools on read", () => {
    const bigPayload = "UNIQUE_TOOL_PAYLOAD_".repeat(500);
    const acc = new TranscriptAccumulator();
    acc.pushDelta("assistant", "Checking logs");
    acc.pushToolUse("tc_big", "run_command", { cmd: "cat build.log" }, { ts: 100 });
    acc.pushToolResult("tc_big", "completed", bigPayload, { ts: 200 });
    acc.pushDelta("assistant", "Done.");

    const original = acc.toTranscript();
    const stored = serializeTranscriptForStorage(original);

    // Payload must appear only once in stored JSON (canonical `blocks`, no redundant `tools[]` or version tag).
    const firstIdx = stored.indexOf(bigPayload);
    expect(firstIdx).toBeGreaterThan(-1);
    expect(stored.indexOf(bigPayload, firstIdx + 1)).toBe(-1);
    const storedObj = JSON.parse(stored) as Record<string, unknown>;
    expect(storedObj.v).toBeUndefined();
    expect(storedObj.tools).toBeUndefined();
    expect(Array.isArray(storedObj.blocks)).toBe(true);

    // Round-trip restores full chronological blocks and derived tools array.
    const parsed = parseStoredTranscript(stored);
    expect(parsed).toEqual(original);

    // Older stored rows with redundant `tools` + `blocks` parse cleanly into the same shape.
    expect(parseStoredTranscript(JSON.stringify(original))).toEqual(original);
  });

  it("compacts oversized tool payloads for list responses while marking truncation metadata", () => {
    const hugeOut = "x".repeat(12_000);
    const acc = new TranscriptAccumulator();
    acc.pushToolUse("tc_huge", "read_file", { path: "big.txt" });
    acc.pushToolResult("tc_huge", "completed", hugeOut);

    const full = acc.toTranscript();
    const compact = compactTranscriptForResponse(full, 4_000);
    const tool = compact.tools[0];
    expect(tool?.outputTruncated).toBe(true);
    expect(tool?.outputTotalChars).toBe(12_000);
    expect(String(tool?.output).length).toBe(4_000);
    expect(tool?.inputTruncated).toBeUndefined();
    const blockTool = compact.blocks?.find((b) => b.kind === "tool");
    expect(blockTool?.kind === "tool" ? blockTool.tool.outputTruncated : false).toBe(true);
  });
});
