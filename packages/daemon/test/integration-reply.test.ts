import {
  appendDeltaOp,
  compactTranscriptForResponse,
  parseStoredTranscript,
  type RunStreamOp,
  RunTranscriptSchema,
  serializeTranscriptForStorage,
  TranscriptAccumulator,
} from "@vael/shared";
import { describe, expect, it } from "vitest";
import { integrationActivity, integrationReply, ReplyProjector } from "../src/integration-reply.js";

const delta = { kind: "delta", channel: "assistant" } as const;

it("bounds recent activity, hides thinking and unknown tool labels, and drops unfinished calls on completion", () => {
  const transcript = new TranscriptAccumulator();
  for (let i = 0; i < 8; i++) {
    transcript.pushToolUse(
      String(i),
      "private name",
      {},
      { toolKind: i === 7 ? "private kind" : "search" },
    );
    transcript.pushToolResult(String(i), i === 7 ? "failed" : "completed", "private result");
  }
  transcript.pushToolUse("secret", "reasoning", {}, { toolKind: "think" });
  transcript.pushToolUse("pending", "file", {}, { toolKind: "read" });
  const recent = transcript.recentBlocks(128);
  const live = integrationActivity(recent);
  expect(live.activity).toHaveLength(6);
  expect(live.activity?.at(-1)).toEqual({ kind: "read", status: "running" });
  expect(live.activity?.at(-2)).toEqual({ kind: "tool", status: "failed" });
  expect(JSON.stringify(live)).not.toContain("private");
  expect(integrationActivity(recent, true).activity?.at(-1)).toEqual({
    kind: "tool",
    status: "failed",
  });
});

function dispatch() {
  const transcript = new TranscriptAccumulator();
  const projector = new ReplyProjector();
  projector.apply({ kind: "reply_mode", mode: "unphased" });
  return {
    apply(op: RunStreamOp) {
      transcript.applyStreamOp(op);
      projector.apply(op);
    },
    preview: () => projector.snapshot(transcript),
    settle: () => RunTranscriptSchema.parse(projector.finalize(transcript)),
  };
}

describe("Integration reply projection", () => {
  it("does not restore a discarded draft when only commentary follows", () => {
    const run = dispatch();
    run.apply({ ...delta, text: "Draft" });
    run.apply({ ...delta, text: "Private", phase: "commentary" });
    expect(run.preview()).toEqual({ state: "working" });
    expect(integrationReply(run.settle())).toBe("");
    run.apply({ ...delta, text: "Untagged answer" });
    expect(run.preview()).toEqual({ state: "working" });
    expect(integrationReply(run.settle())).toBe("Untagged answer");
  });

  it("does not move late edits across tools even after older blocks have been truncated", () => {
    const run = dispatch();
    for (let i = 0; i < 410; i++) run.apply({ ...delta, messageId: String(i), text: "Earlier" });
    run.apply({ kind: "tool_use", toolCallId: "tool", name: "search" });
    run.apply({ ...delta, messageId: "draft", text: "Searching" });
    run.apply({ kind: "tool_result", toolCallId: "tool", status: "completed" });
    run.apply({ ...delta, messageId: "draft", text: "Revised", replace: true });
    expect(run.preview()).not.toHaveProperty("text");
    expect(integrationReply(run.settle())).toBe("");
    const resumed = TranscriptAccumulator.fromTranscript(run.settle());
    resumed.pushDelta("assistant", "Answer");
    expect(integrationReply(resumed.toTranscript())).toBe("Answer");
  });

  it("preserves the complete answer if the transcript block limit cuts through it", () => {
    const run = dispatch();
    for (let i = 0; i < 410; i++) run.apply({ ...delta, messageId: String(i), text: String(i) });
    const saved = run.settle();
    expect(saved.blocks).toHaveLength(400);
    expect(integrationReply(saved)).toBe(run.preview().text);
    expect(integrationReply(saved)).toMatch(/^0\n\n1\n/);
    const restored = RunTranscriptSchema.parse(
      parseStoredTranscript(serializeTranscriptForStorage(saved)),
    );
    expect(integrationReply(compactTranscriptForResponse(restored))).toBe(run.preview().text);
  });

  it("bounds only the preview and never splits a Unicode code point", () => {
    const run = dispatch();
    const prefix = "x".repeat(63_999);
    const answer = `${prefix}📦 rest`;
    run.apply({ ...delta, text: answer });
    expect(run.preview().text).toBe(prefix);
    expect(integrationReply(run.settle())).toBe(answer);
  });

  it("keeps independent stream and journal batches identical after a rewrite and clear", () => {
    const journal: RunStreamOp[] = [];
    const stream = new TranscriptAccumulator();
    const pending: RunStreamOp[] = [];
    const flush = () => {
      for (const op of pending.splice(0)) stream.applyStreamOp(op);
    };
    for (const op of [
      { ...delta, messageId: "a", text: "A" },
      { ...delta, messageId: "a", text: "B", replace: true },
      { ...delta, messageId: "a", text: "C" },
      { ...delta, messageId: "b", text: "D" },
      { ...delta, messageId: "b", text: "", replace: true },
    ] as const) {
      appendDeltaOp(journal, op);
      appendDeltaOp(pending, op);
      if (op.text === "B") flush();
      if (op.text === "C") {
        flush();
        expect(stream.getFallbackSummary()).toBe("BC");
      }
    }
    flush();
    const replay = new TranscriptAccumulator();
    for (const op of journal) replay.applyStreamOp(op);
    expect(replay.toTranscript()).toEqual(stream.toTranscript());
    expect(stream.toTranscript().assistantText).toBe("BC");
    expect(stream.getFallbackSummary()).toBe("BC");
  });
});
