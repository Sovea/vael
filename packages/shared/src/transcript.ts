import type {
  AssistantPhase,
  RunToolCallRecord,
  RunTranscript,
  RunTranscriptBlock,
} from "./domain.js";
import type { NormalizedRunEvent } from "./protocol.js";

type TextDelta = Extract<NormalizedRunEvent, { kind: "delta" }>;

/**
 * One transcript-affecting operation of a live run. The hub streams these to clients
 * (`vael.runStream`) and journals them for crash recovery; both sides fold them with
 * {@link TranscriptAccumulator.applyStreamOp}.
 */
export type RunStreamOp =
  | TextDelta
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
  /**
   * When true, `ops` carries only the stream operations emitted after the client's
   * `sinceStreamSeq` cursor and `transcript` is omitted (`null`).
   */
  incremental?: boolean;
  ops?: RunStreamOp[];
}

/** Keep revision, identity and visibility boundaries intact when coalescing. */
export function appendDeltaOp(ops: RunStreamOp[], op: TextDelta): void {
  if (!op.text && !op.replace) return;
  const last = ops.at(-1);
  if (
    !op.replace &&
    last?.kind === "delta" &&
    last.channel === op.channel &&
    last.phase === op.phase &&
    last.messageId === op.messageId
  ) {
    last.text += op.text;
  } else {
    // Each queue coalesces independently and may have a different flush interval.
    ops.push({ ...op });
  }
}

const MAX_ASSISTANT_CHARS = 200_000;
const MAX_THOUGHT_CHARS = 100_000;
const MAX_TOOLS = 200;
const MAX_BLOCKS = 400;
/** Hard defensive ceiling per tool input/output persisted in SQLite to prevent runaway stdout OOMs. */
const MAX_STORED_TOOL_PAYLOAD_CHARS = 512_000;
/** Default inline preview cap for tool inputs/outputs in multi-run task detail responses. */
export const DEFAULT_COMPACT_TOOL_PAYLOAD_CHARS = 4_000;

function capToolPayloadValue(
  value: unknown,
  maxChars: number,
): { value: unknown; truncated: boolean; totalChars?: number } {
  if (value === undefined || value === null) {
    return { value, truncated: false };
  }
  if (typeof value === "string") {
    if (value.length <= maxChars) {
      return { value, truncated: false };
    }
    return {
      value: value.slice(0, maxChars),
      truncated: true,
      totalChars: value.length,
    };
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return { value, truncated: false };
  }
  if (serialized.length <= maxChars) {
    return { value, truncated: false };
  }
  return {
    value: serialized.slice(0, maxChars),
    truncated: true,
    totalChars: serialized.length,
  };
}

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
  private lastToolBoundary = 0;

  /** The current segment excludes text emitted while a tool was completing. */
  currentSegment(): readonly RunTranscriptBlock[] {
    return this.blocks.slice(this.lastToolBoundary);
  }

  /** A bounded window for progress projections without materializing the transcript. */
  recentBlocks(limit: number): readonly RunTranscriptBlock[] {
    return this.blocks.slice(-limit);
  }

  pushDelta(
    channel: "assistant" | "thought",
    text: string,
    phase?: AssistantPhase,
    messageId?: string,
  ): void {
    if (!text) return;
    const last = this.blocks.length > this.lastToolBoundary ? this.blocks.at(-1) : undefined;

    if (channel === "assistant") {
      if (last?.kind === "text" && last.phase === phase && last.messageId === messageId) {
        last.text += text;
      } else {
        if (this.lastDeltaChunks.length > 0) {
          const prevChunk = this.lastDeltaChunks[this.lastDeltaChunks.length - 1] ?? "";
          if (!prevChunk.endsWith("\n\n") && !text.startsWith("\n")) {
            this.lastDeltaChunks.push(prevChunk.endsWith("\n") ? "\n" : "\n\n");
          }
        }
        this.blocks.push({
          kind: "text",
          text,
          ...(phase && { phase }),
          ...(messageId !== undefined && { messageId }),
        });
      }
      this.lastDeltaChunks.push(text);
      if (this.lastDeltaChunks.length > 50) {
        this.lastDeltaChunks = this.lastDeltaChunks.slice(-50);
      }
      return;
    }

    if (last?.kind === "thought" && last.messageId === messageId) {
      last.text += text;
    } else {
      this.blocks.push({ kind: "thought", text, ...(messageId !== undefined && { messageId }) });
    }
  }

  /** Edit at the original position so an old message cannot jump across a tool boundary. */
  private replaceMessage(op: TextDelta): void {
    if (op.messageId === undefined) return;
    const kind = op.channel === "assistant" ? "text" : "thought";
    let found = false;
    for (const block of this.blocks) {
      if (block.kind !== kind || block.messageId !== op.messageId) continue;
      // One message may have been split into multiple phases or interrupted by a thought.
      block.text = found ? "" : op.text;
      if (block.kind === "text") block.phase = op.phase;
      found = true;
    }
    if (!found) {
      this.pushDelta(op.channel, op.text, op.phase, op.messageId);
    } else if (kind === "text") {
      this.lastDeltaChunks = this.blocks
        .flatMap((block) => (block.kind === "text" && block.text ? [block.text] : []))
        .slice(-50)
        .map((text, index) => (index === 0 ? text : `\n\n${text}`));
    }
  }

  pushToolUse(
    toolCallId: string,
    name: string,
    input?: unknown,
    meta?: { toolKind?: string; ts?: number },
  ): void {
    const normalizedInput = capToolPayloadValue(input, MAX_STORED_TOOL_PAYLOAD_CHARS);
    const id = toolCallId || `tool_${this.toolMap.size + 1}`;
    const existing = this.toolMap.get(id);
    if (existing) {
      if (name) existing.name = name;
      if (meta?.toolKind) existing.kind = meta.toolKind;
      if (input !== undefined) {
        existing.input = normalizedInput.value;
        if (normalizedInput.truncated) {
          existing.inputTruncated = true;
          existing.inputTotalChars = normalizedInput.totalChars;
        }
      }
      if (existing.startedAt === undefined && typeof meta?.ts === "number") {
        existing.startedAt = meta.ts;
      }
      if (existing.status !== "completed" && existing.status !== "failed") {
        existing.status = "running";
      }
      this.lastToolBoundary = this.blocks.length;
      return;
    }
    const tool: RunToolCallRecord = {
      id,
      name: name || id,
      status: "running",
      ...(meta?.toolKind ? { kind: meta.toolKind } : {}),
      input: normalizedInput.value,
      ...(normalizedInput.truncated
        ? { inputTruncated: true, inputTotalChars: normalizedInput.totalChars }
        : {}),
      ...(typeof meta?.ts === "number" ? { startedAt: meta.ts } : {}),
    };
    this.toolMap.set(id, tool);
    this.blocks.push({ kind: "tool", tool });
    this.lastToolBoundary = this.blocks.length;
  }

  pushToolResult(
    toolCallId: string,
    status: "completed" | "failed",
    output?: unknown,
    meta?: { ts?: number },
  ): void {
    if (!toolCallId) return;
    const normalizedOutput = capToolPayloadValue(output, MAX_STORED_TOOL_PAYLOAD_CHARS);
    const existing = this.toolMap.get(toolCallId);
    if (existing) {
      existing.status = status;
      existing.output = normalizedOutput.value;
      if (normalizedOutput.truncated) {
        existing.outputTruncated = true;
        existing.outputTotalChars = normalizedOutput.totalChars;
      }
      this.lastToolBoundary = this.blocks.length;
      if (typeof meta?.ts === "number") existing.endedAt = meta.ts;
      return;
    }
    const tool: RunToolCallRecord = {
      id: toolCallId,
      name: toolCallId,
      status,
      output: normalizedOutput.value,
      ...(normalizedOutput.truncated
        ? { outputTruncated: true, outputTotalChars: normalizedOutput.totalChars }
        : {}),
      ...(typeof meta?.ts === "number" ? { endedAt: meta.ts } : {}),
    };
    this.toolMap.set(toolCallId, tool);
    this.blocks.push({ kind: "tool", tool });
    this.lastToolBoundary = this.blocks.length;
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
      if (op.replace) this.replaceMessage(op);
      else this.pushDelta(op.channel, op.text, op.phase, op.messageId);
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
        acc.blocks.push({ ...block });
        if (block.kind === "text") acc.lastDeltaChunks.push(block.text);
      }
    }
    for (const tool of transcript.tools ?? []) {
      if (!acc.toolMap.has(tool.id)) acc.toolMap.set(tool.id, { ...tool });
    }
    acc.lastToolBoundary = toolBoundary(acc.blocks, transcript);
    acc.lastDeltaChunks = acc.lastDeltaChunks.slice(-50);
    return acc;
  }

  /**
   * Finalizes any tool calls left in `running` state when a run reaches a terminal state
   * (for example background/daemon commands or providers that omit a terminal tool_call_update).
   */
  settleRunningTools(terminalStatus: "completed" | "failed", endedAt: number): void {
    for (const tool of this.toolMap.values()) {
      if (tool.status === "running") {
        tool.status = terminalStatus;
        if (tool.endedAt === undefined) {
          tool.endedAt = endedAt;
        }
      }
    }
  }

  getFallbackSummary(): string {
    return this.lastDeltaChunks.join("").trim().slice(0, 1000);
  }

  toTranscript(fallbackSummary?: string): RunTranscript {
    const normalizedBlocks: RunTranscriptBlock[] = [];
    const textSegments: string[] = [];
    const thoughtSegments: string[] = [];
    let boundary = 0;

    for (const [index, block] of this.blocks.entries()) {
      if (block.kind === "text") {
        if (block.text.trim().length === 0) continue;
        textSegments.push(block.text.trim());
        normalizedBlocks.push({ ...block });
      } else if (block.kind === "thought") {
        if (block.text.trim().length === 0) continue;
        thoughtSegments.push(block.text.trim());
        normalizedBlocks.push({ ...block });
      } else {
        normalizedBlocks.push({ kind: "tool", tool: { ...block.tool } });
      }
      if (index < this.lastToolBoundary) boundary = normalizedBlocks.length;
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
    const start = boundary - Math.max(0, normalizedBlocks.length - MAX_BLOCKS);

    return {
      assistantText,
      thoughtText,
      tools,
      blocks: boundedBlocks,
      ...(start > 0 && boundedBlocks[start - 1]?.kind !== "tool" && { lastToolBoundary: start }),
    };
  }
}

/** Older transcripts only identify tools by where their calls started. */
export function toolBoundary(
  blocks: readonly RunTranscriptBlock[],
  transcript: RunTranscript | null,
) {
  return transcript?.lastToolBoundary ?? blocks.findLastIndex((block) => block.kind === "tool") + 1;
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

/**
 * Returns the canonical list of tool calls in a transcript, falling back to tool blocks if
 * `transcript.tools` is empty.
 */
export function getTranscriptTools(
  transcript: RunTranscript | null | undefined,
): RunToolCallRecord[] {
  if (!transcript) return [];
  if (Array.isArray(transcript.tools) && transcript.tools.length > 0) {
    return transcript.tools;
  }
  const fromBlocks: RunToolCallRecord[] = [];
  for (const block of transcript.blocks ?? []) {
    if (block.kind === "tool") {
      fromBlocks.push(block.tool);
    }
  }
  return fromBlocks;
}

/**
 * Serializes a `RunTranscript` for SQLite storage using the single canonical `RunTranscript`
 * schema with `blocks` as the source of truth, omitting the redundant flat `tools` array
 * (which is derived directly from `blocks` on read).
 */
export function serializeTranscriptForStorage(transcript: RunTranscript): string {
  const blocks = getTranscriptBlocks(transcript);
  return JSON.stringify({
    assistantText: transcript.assistantText ?? "",
    thoughtText: transcript.thoughtText ?? "",
    ...(blocks.length > 0 ? { blocks } : {}),
    lastToolBoundary: transcript.lastToolBoundary,
    integrationReply: transcript.integrationReply,
  });
}

/**
 * Parses persisted `RunTranscript` JSON and populates `tools` in memory by referencing the
 * tool objects inside `blocks` (zero object duplication, single canonical schema).
 */
export function parseStoredTranscript(raw: string | null | undefined): RunTranscript | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const rec = parsed as Partial<RunTranscript>;

  const assistantText = typeof rec.assistantText === "string" ? rec.assistantText : "";
  const thoughtText = typeof rec.thoughtText === "string" ? rec.thoughtText : "";
  const blocks = getTranscriptBlocks(rec as RunTranscript);

  // Derive `tools` directly from `blocks` (preserving object references in memory);
  // fall back to any explicit `tools` entries only if `blocks` had none.
  const toolsFromBlocks: RunToolCallRecord[] = [];
  for (const block of blocks) {
    if (block.kind === "tool") {
      toolsFromBlocks.push(block.tool);
    }
  }
  const tools =
    toolsFromBlocks.length > 0
      ? toolsFromBlocks
      : Array.isArray(rec.tools)
        ? rec.tools.filter(
            (t): t is RunToolCallRecord =>
              Boolean(t) && typeof t === "object" && typeof t.id === "string",
          )
        : [];

  return {
    assistantText,
    thoughtText,
    tools,
    ...(blocks.length > 0 ? { blocks } : rec.blocks ? { blocks: [] } : {}),
    // Tool completion can update a block in place, and a reply can exceed the block window.
    ...(typeof rec.lastToolBoundary === "number" &&
      Number.isSafeInteger(rec.lastToolBoundary) &&
      rec.lastToolBoundary >= 0 && { lastToolBoundary: rec.lastToolBoundary }),
    ...(typeof rec.integrationReply === "string" && { integrationReply: rec.integrationReply }),
  };
}

function compactToolRecord(tool: RunToolCallRecord, maxToolChars: number): RunToolCallRecord {
  const inputCapped = capToolPayloadValue(tool.input, maxToolChars);
  const outputCapped = capToolPayloadValue(tool.output, maxToolChars);
  if (!inputCapped.truncated && !outputCapped.truncated) {
    return tool;
  }
  return {
    ...tool,
    input: inputCapped.value,
    output: outputCapped.value,
    ...(inputCapped.truncated
      ? {
          inputTruncated: true,
          inputTotalChars: tool.inputTotalChars ?? inputCapped.totalChars,
        }
      : {}),
    ...(outputCapped.truncated
      ? {
          outputTruncated: true,
          outputTotalChars: tool.outputTotalChars ?? outputCapped.totalChars,
        }
      : {}),
  };
}

/**
 * Maximum inline characters retained per tool `input`/`output` in the hot `run_transcripts`
 * projection. Overflowing payloads are stored gzip-compressed in the cold `run_tool_blobs` table
 * and hydrated on demand via `/api/runs/:runId/tools/:toolId` or full-transcript reads.
 */
export const HOT_TRANSCRIPT_TOOL_PREVIEW_CHARS = 1_024;

export interface ColdToolPayloadEntry {
  input?: unknown;
  output?: unknown;
}

export type ColdToolPayloadsMap = Record<string, ColdToolPayloadEntry>;

/**
 * Splits a canonical `RunTranscript` into:
 * - `hotJson`: compact canonical `blocks`-only JSON where any tool `input`/`output` exceeding
 *   `previewChars` is truncated to a preview and annotated with `*Truncated` / `*TotalChars`.
 * - `coldPayloads`: map of `toolId -> { input?, output? }` containing ONLY the overflowing full
 *   values (or `null` when every tool fits cleanly inside the hot threshold).
 */
export function splitTranscriptForColdStorage(
  transcript: RunTranscript,
  previewChars = HOT_TRANSCRIPT_TOOL_PREVIEW_CHARS,
): { hotJson: string; coldPayloads: ColdToolPayloadsMap | null } {
  const blocks = getTranscriptBlocks(transcript);
  const cold: ColdToolPayloadsMap = {};
  let hasCold = false;

  const hotBlocks: RunTranscriptBlock[] = blocks.map((block) => {
    if (block.kind !== "tool") return block;
    const tool = block.tool;
    const inputCapped = capToolPayloadValue(tool.input, previewChars);
    const outputCapped = capToolPayloadValue(tool.output, previewChars);
    if (!inputCapped.truncated && !outputCapped.truncated) {
      return block;
    }
    const coldEntry: ColdToolPayloadEntry = {};
    if (inputCapped.truncated) {
      coldEntry.input = tool.input;
      hasCold = true;
    }
    if (outputCapped.truncated) {
      coldEntry.output = tool.output;
      hasCold = true;
    }
    cold[tool.id] = coldEntry;
    return {
      kind: "tool",
      tool: {
        ...tool,
        input: inputCapped.value,
        output: outputCapped.value,
        ...(inputCapped.truncated
          ? {
              inputTruncated: true,
              inputTotalChars: tool.inputTotalChars ?? inputCapped.totalChars,
            }
          : {}),
        ...(outputCapped.truncated
          ? {
              outputTruncated: true,
              outputTotalChars: tool.outputTotalChars ?? outputCapped.totalChars,
            }
          : {}),
      },
    };
  });

  const hotJson = serializeTranscriptForStorage({ ...transcript, blocks: hotBlocks });

  return {
    hotJson,
    coldPayloads: hasCold ? cold : null,
  };
}

/**
 * Overlays a single cold tool payload entry onto a hot compacted `RunToolCallRecord`, clearing
 * truncation flags for hydrated fields.
 */
export function hydrateToolCallWithColdPayload(
  tool: RunToolCallRecord,
  entry: ColdToolPayloadEntry | undefined,
): RunToolCallRecord {
  if (!entry) return tool;
  const next: RunToolCallRecord = { ...tool };
  if ("input" in entry) {
    next.input = entry.input;
    delete next.inputTruncated;
    delete next.inputTotalChars;
  }
  if ("output" in entry) {
    next.output = entry.output;
    delete next.outputTruncated;
    delete next.outputTotalChars;
  }
  return next;
}

/**
 * Hydrates a hot `RunTranscript` with its cold overflowing tool payloads so callers requesting
 * full untruncated transcripts (e.g. `getRun`, `waitForRun`, full history reads) see exact data.
 */
export function hydrateTranscriptWithColdPayloads(
  transcript: RunTranscript,
  coldPayloads: ColdToolPayloadsMap | null | undefined,
): RunTranscript {
  if (!coldPayloads || Object.keys(coldPayloads).length === 0) {
    return transcript;
  }
  const hydratedById = new Map<string, RunToolCallRecord>();
  const hydratedBlocks = transcript.blocks?.map((block): RunTranscriptBlock => {
    if (block.kind !== "tool") return block;
    const hydrated = hydrateToolCallWithColdPayload(block.tool, coldPayloads[block.tool.id]);
    hydratedById.set(hydrated.id, hydrated);
    return { kind: "tool", tool: hydrated };
  });
  const hydratedTools = (transcript.tools ?? []).map(
    (t) => hydratedById.get(t.id) ?? hydrateToolCallWithColdPayload(t, coldPayloads[t.id]),
  );
  return {
    ...transcript,
    tools: hydratedTools,
    ...(hydratedBlocks ? { blocks: hydratedBlocks } : {}),
  };
}

/**
 * Returns a wire-lightweight projection of a `RunTranscript` for task detail/list responses by
 * truncating oversized tool inputs/outputs to `maxToolChars` while marking `inputTruncated` /
 * `outputTruncated` so clients can lazy-load full payloads on demand.
 */
export function compactTranscriptForResponse(
  transcript: RunTranscript,
  maxToolChars = DEFAULT_COMPACT_TOOL_PAYLOAD_CHARS,
): RunTranscript {
  const compactedById = new Map<string, RunToolCallRecord>();
  const compactedTools = (transcript.tools ?? []).map((t) => {
    const compacted = compactToolRecord(t, maxToolChars);
    compactedById.set(t.id, compacted);
    return compacted;
  });

  const compactedBlocks = transcript.blocks?.map((block): RunTranscriptBlock => {
    if (block.kind !== "tool") return block;
    const cached = compactedById.get(block.tool.id);
    if (cached) return { kind: "tool", tool: cached };
    const compacted = compactToolRecord(block.tool, maxToolChars);
    compactedById.set(block.tool.id, compacted);
    return { kind: "tool", tool: compacted };
  });

  return {
    ...transcript,
    tools: compactedTools,
    ...(compactedBlocks ? { blocks: compactedBlocks } : {}),
  };
}
