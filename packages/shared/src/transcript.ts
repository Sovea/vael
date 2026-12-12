import type { RunToolCallRecord, RunTranscript, RunTranscriptBlock } from "./domain.js";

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

  pushToolUse(toolCallId: string, name: string, input?: unknown): void {
    const id = toolCallId || `tool_${this.toolMap.size + 1}`;
    const existing = this.toolMap.get(id);
    if (existing) {
      existing.name = name || existing.name;
      if (input !== undefined) existing.input = input;
      existing.status = "running";
      return;
    }
    const tool: RunToolCallRecord = {
      id,
      name: name || id,
      status: "running",
      input,
    };
    this.toolMap.set(id, tool);
    this.blocks.push({ kind: "tool", tool });
  }

  pushToolResult(toolCallId: string, status: "completed" | "failed", output?: unknown): void {
    if (!toolCallId) return;
    const existing = this.toolMap.get(toolCallId);
    if (existing) {
      existing.status = status;
      existing.output = output;
      return;
    }
    const tool: RunToolCallRecord = {
      id: toolCallId,
      name: toolCallId,
      status,
      output,
    };
    this.toolMap.set(toolCallId, tool);
    this.blocks.push({ kind: "tool", tool });
  }

  applyVaelEvent(ev: { type: string; payload: Record<string, unknown>; seq?: number }): void {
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
      this.pushToolUse(toolCallId, name, ev.payload.input);
    } else if (ev.type === "run.tool_result") {
      const toolCallId = typeof ev.payload.toolCallId === "string" ? ev.payload.toolCallId : "";
      const status = ev.payload.status === "failed" ? "failed" : "completed";
      this.pushToolResult(toolCallId, status, ev.payload.output);
    }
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
  events: ReadonlyArray<{ type: string; payload: Record<string, unknown>; seq?: number }>,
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
