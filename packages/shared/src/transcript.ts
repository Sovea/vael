import type { RunToolCallRecord, RunTranscript, RunTranscriptBlock } from "./domain.js";

/**
 * One transcript-affecting operation of a live run. The hub streams these to clients
 * (`vael.runStream`) and journals them for crash recovery; both sides fold them with
 * {@link TranscriptAccumulator.applyStreamOp}.
 */
export type RunStreamOp =
  | { kind: "delta"; channel: "assistant" | "thought"; text: string }
  | {
      kind: "tool_use";
      toolCallId: string;
      name: string;
      toolKind?: string;
      input?: unknown;
      ts?: number;
    }
  | {
      kind: "tool_result";
      toolCallId: string;
      status: "completed" | "failed";
      output?: unknown;
      ts?: number;
    };

/** Payload of the `vael.runStream` client notification. */
export interface RunStreamMessage {
  taskId: string;
  runId: string;
  /** Hub-wide monotonic sequence; a client ignores messages at or below its snapshot's value. */
  streamSeq: number;
  ops: RunStreamOp[];
}

/** Current transcript of a run plus the stream position it already includes. */
export interface RunLiveSnapshot {
  runId: string;
  live: boolean;
  streamSeq: number;
  transcript: RunTranscript | null;
}

/** Appends a delta to an op list, merging it into a trailing delta of the same channel. */
export function appendDeltaOp(
  ops: RunStreamOp[],
  channel: "assistant" | "thought",
  text: string,
): void {
  if (!text) return;
  const last = ops[ops.length - 1];
  if (last?.kind === "delta" && last.channel === channel) {
    last.text += text;
  } else {
    ops.push({ kind: "delta", channel, text });
  }
}

const MAX_ASSISTANT_CHARS = 200_000;
const MAX_THOUGHT_CHARS = 100_000;
const MAX_TOOLS = 200;
const MAX_BLOCKS = 400;

/**
 * Incrementally reduces a chronological run event stream into ordered transcript blocks
 * (text, thought, tool) while also maintaining flat summary fields for backwards compatibility.
 *
 * Distinct thought bursts separated by tool calls or assistant output remain separate blocks
 * so adjacent markdown summaries (e.g. `**Step A**` + `**Step B**`) never fuse into `****`.
 */
export class TranscriptAccumulator {
  private readonly blocks: RunTranscriptBlock[] = [];
  private readonly toolMap = new Map<string, RunToolCallRecord>();
  private lastDeltaChunks: string[] = [];

  pushDelta(channel: "assistant" | "thought", text: string): void {
    if (!text) return;
    const last = this.blocks[this.blocks.length - 1];

    if (channel === "assistant") {
      if (last?.kind === "text") {
        last.text += text;
      } else {
        if (this.lastDeltaChunks.length > 0) {
          const prevChunk = this.lastDeltaChunks[this.lastDeltaChunks.length - 1] ?? "";
          if (!prevChunk.endsWith("\n\n") && !text.startsWith("\n")) {
            this.lastDeltaChunks.push(prevChunk.endsWith("\n") ? "\n" : "\n\n");
          }
        }
        this.blocks.push({ kind: "text", text });
      }
      this.lastDeltaChunks.push(text);
      if (this.lastDeltaChunks.length > 50) {
        this.lastDeltaChunks = this.lastDeltaChunks.slice(-50);
      }
      return;
    }

    if (last?.kind === "thought") {
      last.text += text;
    } else {
      this.blocks.push({ kind: "thought", text });
    }
  }

  pushToolUse(
    toolCallId: string,
    name: string,
    input?: unknown,
    meta?: { toolKind?: string; ts?: number },
  ): void {
    const id = toolCallId || `tool_${this.toolMap.size + 1}`;
    const existing = this.toolMap.get(id);
    if (existing) {
      if (name) existing.name = name;
      if (meta?.toolKind) existing.kind = meta.toolKind;
      if (input !== undefined) existing.input = input;
      if (existing.startedAt === undefined && typeof meta?.ts === "number") {
        existing.startedAt = meta.ts;
      }
      if (existing.status !== "completed" && existing.status !== "failed") {
        existing.status = "running";
      }
      return;
    }
    const tool: RunToolCallRecord = {
      id,
      name: name || id,
      status: "running",
      ...(meta?.toolKind ? { kind: meta.toolKind } : {}),
      input,
      ...(typeof meta?.ts === "number" ? { startedAt: meta.ts } : {}),
    };
    this.toolMap.set(id, tool);
    this.blocks.push({ kind: "tool", tool });
  }

  pushToolResult(
    toolCallId: string,
    status: "completed" | "failed",
    output?: unknown,
    meta?: { ts?: number },
  ): void {
    if (!toolCallId) return;
    const existing = this.toolMap.get(toolCallId);
    if (existing) {
      existing.status = status;
      existing.output = output;
      if (typeof meta?.ts === "number") existing.endedAt = meta.ts;
      return;
    }
    const tool: RunToolCallRecord = {
      id: toolCallId,
      name: toolCallId,
      status,
      output,
      ...(typeof meta?.ts === "number" ? { endedAt: meta.ts } : {}),
    };
    this.toolMap.set(toolCallId, tool);
    this.blocks.push({ kind: "tool", tool });
  }

  applyVaelEvent(ev: {
    type: string;
    payload: Record<string, unknown>;
    seq?: number;
    ts?: number;
  }): void {
    if (ev.type === "run.delta") {
      const channel = ev.payload.channel === "thought" ? "thought" : "assistant";
      const text = typeof ev.payload.text === "string" ? ev.payload.text : "";
      this.pushDelta(channel, text);
    } else if (ev.type === "run.tool_use") {
      const rawId = ev.payload.toolCallId;
      const toolCallId =
        typeof rawId === "string" && rawId
          ? rawId
          : ev.seq !== undefined
            ? String(ev.seq)
            : `tool_${this.toolMap.size + 1}`;
      const name = typeof ev.payload.name === "string" ? ev.payload.name : toolCallId;
      const toolKind = typeof ev.payload.toolKind === "string" ? ev.payload.toolKind : undefined;
      this.pushToolUse(toolCallId, name, ev.payload.input, { toolKind, ts: ev.ts });
    } else if (ev.type === "run.tool_result") {
      const toolCallId = typeof ev.payload.toolCallId === "string" ? ev.payload.toolCallId : "";
      const status = ev.payload.status === "failed" ? "failed" : "completed";
      this.pushToolResult(toolCallId, status, ev.payload.output, { ts: ev.ts });
    }
  }

  applyStreamOp(op: RunStreamOp): void {
    if (op.kind === "delta") {
      this.pushDelta(op.channel, op.text);
    } else if (op.kind === "tool_use") {
      this.pushToolUse(op.toolCallId, op.name, op.input, {
        toolKind: op.toolKind,
        ts: op.ts,
      });
    } else {
      this.pushToolResult(op.toolCallId, op.status, op.output, { ts: op.ts });
    }
  }

  /** Rebuilds an accumulator from a transcript snapshot so live ops can be appended to it. */
  static fromTranscript(transcript: RunTranscript | null | undefined): TranscriptAccumulator {
    const acc = new TranscriptAccumulator();
    if (!transcript) return acc;
    for (const block of getTranscriptBlocks(transcript)) {
      if (block.kind === "tool") {
        const tool = { ...block.tool };
        acc.toolMap.set(tool.id, tool);
        acc.blocks.push({ kind: "tool", tool });
      } else {
        acc.blocks.push({ kind: block.kind, text: block.text });
        if (block.kind === "text") acc.lastDeltaChunks.push(block.text);
      }
    }
    for (const tool of transcript.tools ?? []) {
      if (!acc.toolMap.has(tool.id)) acc.toolMap.set(tool.id, { ...tool });
    }
    acc.lastDeltaChunks = acc.lastDeltaChunks.slice(-50);
    return acc;
  }

  getFallbackSummary(): string {
    return this.lastDeltaChunks.join("").trim().slice(0, 1000);
  }

  toTranscript(fallbackSummary?: string): RunTranscript {
    const normalizedBlocks: RunTranscriptBlock[] = [];
    const textSegments: string[] = [];
    const thoughtSegments: string[] = [];

    for (const block of this.blocks) {
      if (block.kind === "text") {
        if (block.text.trim().length === 0) continue;
        textSegments.push(block.text.trim());
        normalizedBlocks.push({ kind: "text", text: block.text });
      } else if (block.kind === "thought") {
        if (block.text.trim().length === 0) continue;
        thoughtSegments.push(block.text.trim());
        normalizedBlocks.push({ kind: "thought", text: block.text });
      } else {
        normalizedBlocks.push({ kind: "tool", tool: { ...block.tool } });
      }
    }

    const assistantText = (textSegments.join("\n\n") || fallbackSummary || "").slice(
      0,
      MAX_ASSISTANT_CHARS,
    );
    const thoughtText = thoughtSegments.join("\n\n").slice(0, MAX_THOUGHT_CHARS);
    const tools = [...this.toolMap.values()].slice(0, MAX_TOOLS).map((t) => ({ ...t }));

    const boundedBlocks: RunTranscriptBlock[] =
      normalizedBlocks.length === 0 && assistantText
        ? [{ kind: "text", text: assistantText }]
        : normalizedBlocks.slice(-MAX_BLOCKS);

    return {
      assistantText,
      thoughtText,
      tools,
      blocks: boundedBlocks,
    };
  }
}

export function buildTranscriptFromEvents(
  events: ReadonlyArray<{
    type: string;
    payload: Record<string, unknown>;
    seq?: number;
    ts?: number;
  }>,
  fallbackSummary?: string,
): RunTranscript {
  const acc = new TranscriptAccumulator();
  for (const ev of events) {
    acc.applyVaelEvent(ev);
  }
  return acc.toTranscript(fallbackSummary);
}

/**
 * Returns chronological blocks for any RunTranscript, synthesizing fallback blocks
 * for legacy persisted transcripts that predated the `blocks` field.
 */
export function getTranscriptBlocks(
  transcript: RunTranscript | null | undefined,
  fallbackSummary?: string,
): RunTranscriptBlock[] {
  if (transcript?.blocks && transcript.blocks.length > 0) {
    return transcript.blocks;
  }

  const fallback: RunTranscriptBlock[] = [];
  const thought = transcript?.thoughtText?.trim() ?? "";
  if (thought) {
    fallback.push({ kind: "thought", text: thought });
  }
  for (const tool of transcript?.tools ?? []) {
    fallback.push({ kind: "tool", tool });
  }
  const text = (transcript?.assistantText || fallbackSummary || "").trim();
  if (text) {
    fallback.push({ kind: "text", text });
  }
  return fallback;
}
