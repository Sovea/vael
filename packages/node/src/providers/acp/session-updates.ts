import { randomUUID } from "node:crypto";
import type { AssistantPhase, NormalizedRunEvent } from "@vael/shared";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface SessionUpdateParams {
  sessionId: string | null;
  update: Record<string, unknown>;
}

/**
 * Reads the envelope of a `session/update` notification, or returns null when it has none.
 * Vael normalizes the update itself (see {@link SessionUpdateNormalizer}) instead of relying on
 * the SDK's ACP v1 schema, which rejects v2 variants, extensions, and known variants missing a
 * field — and rejects them for the whole notification.
 */
export function readSessionUpdateParams(params: unknown): SessionUpdateParams | null {
  if (!isRecord(params) || !isRecord(params.update)) return null;
  return {
    sessionId: typeof params.sessionId === "string" ? params.sessionId : null,
    update: params.update,
  };
}

export function extractUsageFromPayload(raw: unknown): {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
} | null {
  if (!isRecord(raw)) return null;
  const usageObj = isRecord(raw.usage) ? raw.usage : raw;

  const num = (...keys: string[]): number | undefined => {
    for (const k of keys) {
      const v = usageObj[k];
      if (typeof v === "number" && Number.isFinite(v) && v >= 0) {
        return Math.round(v);
      }
    }
    return undefined;
  };

  const inputTokens = num("inputTokens", "input_tokens", "promptTokens", "prompt_tokens", "used");
  const outputTokens = num(
    "outputTokens",
    "output_tokens",
    "completionTokens",
    "completion_tokens",
  );
  const cachedInputTokens = num(
    "cachedInputTokens",
    "cached_input_tokens",
    "cachedReadTokens",
    "cacheReadInputTokens",
    "cache_read_input_tokens",
  );

  if (inputTokens === undefined && outputTokens === undefined && cachedInputTokens === undefined) {
    return null;
  }
  return { inputTokens, outputTokens, cachedInputTokens };
}

function textOfBlock(block: unknown): string {
  return isRecord(block) && block.type === "text" && typeof block.text === "string"
    ? block.text
    : "";
}

function textOfBlocks(blocks: unknown): string {
  return Array.isArray(blocks) ? blocks.map(textOfBlock).join("") : textOfBlock(blocks);
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function messagePhase(meta: unknown): AssistantPhase | undefined {
  if (!isRecord(meta)) return;
  const air = isRecord(meta.jetbrains) ? meta.jetbrains.air : undefined;
  const phase =
    isRecord(meta.codex) && meta.codex.phase !== undefined
      ? meta.codex.phase
      : isRecord(air)
        ? air.phase
        : undefined;
  if (phase === "final_answer" || phase === "commentary") return phase;
}

const CHUNK_CHANNELS: Record<string, "assistant" | "thought"> = {
  agent_message_chunk: "assistant",
  agent_thought_chunk: "thought",
};
const MESSAGE_CHANNELS: Record<string, "assistant" | "thought"> = {
  agent_message: "assistant",
  agent_thought: "thought",
};

/**
 * Translates ACP `session/update` payloads of one session (v1 and v2 shapes) into Vael run
 * events. Stateful per run:
 * - v2 upserts emit an append for an extension and a replacement for a revision;
 * - `tool_use` creates or enriches a call by ID, and `tool_result` settles it once.
 * Updates that do not affect the run transcript (plans, commands, notices, …) yield nothing.
 */
export class SessionUpdateNormalizer {
  private readonly messages = new Map<
    string,
    { text: string; phase?: AssistantPhase; commentary: boolean; mixed: boolean }
  >();
  private tailMessage?: string;
  private anonymousMessage?: string;
  private readonly startedTools = new Map<
    string,
    { name: string; toolKind?: string; hasInput: boolean }
  >();
  private readonly finishedTools = new Set<string>();

  normalize(update: Record<string, unknown>): NormalizedRunEvent[] {
    const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";

    const chunkChannel = CHUNK_CHANNELS[kind];
    const messageChannel = MESSAGE_CHANNELS[kind];
    if (chunkChannel) return this.normalizeText(update, chunkChannel, false);
    if (messageChannel) return this.normalizeText(update, messageChannel, true);

    if (kind === "tool_call" || kind === "tool_call_update") {
      const events = this.normalizeToolCall(update, kind === "tool_call");
      if (events.length) {
        this.tailMessage = undefined;
        this.anonymousMessage = undefined;
      }
      return events;
    }

    if (kind === "usage_update" || kind === "usage") {
      const usage = extractUsageFromPayload(update);
      return usage ? [{ kind: "usage", ...usage }] : [];
    }

    if (kind === "cursor_update") {
      const cursorId = nonEmptyString(update.cursorId);
      if (!cursorId) return [];
      const caps = isRecord(update.capabilities) ? update.capabilities : null;
      const canFork = Boolean(caps && caps.fork !== undefined && caps.fork !== null);
      return [{ kind: "cursor", cursorId, canFork }];
    }

    return [];
  }

  private normalizeText(
    update: Record<string, unknown>,
    channel: "assistant" | "thought",
    snapshot: boolean,
  ): NormalizedRunEvent[] {
    // Anonymous upserts share an identity within one tool segment. Chunks are append-only.
    let messageId = nonEmptyString(update.messageId) ?? undefined;
    if (messageId === undefined && snapshot) {
      this.anonymousMessage ??= randomUUID();
      messageId = this.anonymousMessage;
    }
    const key = messageId === undefined ? undefined : `${channel}:${messageId}`;
    const prev = key === undefined ? undefined : this.messages.get(key);
    const before = prev?.text ?? "";
    let phase = channel === "assistant" ? messagePhase(update._meta) : undefined;
    let text = textOfBlock(update.content);
    let replace = false;
    if (snapshot) {
      // Missing content is a patch. A late visibility label can still revise a message.
      const full = update.content === undefined ? before : textOfBlocks(update.content);
      const rewrite = !full.startsWith(before);
      const retag =
        phase !== undefined &&
        phase !== prev?.phase &&
        (phase === "commentary" || (full === before && !prev?.commentary));
      // A late upsert belongs at its earlier position. Never promote a known
      // commentary prefix when the same message continues in the answer phase.
      const earlier =
        key !== this.tailMessage && full !== before && phase === prev?.phase && !prev?.mixed;
      replace = !!prev && (rewrite || retag || earlier);
      text = replace ? full : full.slice(before.length);
      // A revision without metadata must not make previous commentary public.
      if (replace && !phase && prev?.commentary) phase = "commentary";
    }
    if (!text && !replace) return [];
    if (!replace) this.tailMessage = key;
    if (key !== undefined) {
      this.messages.set(key, {
        text: replace ? text : before + text,
        phase,
        commentary: phase === "commentary" || (!replace && !!prev?.commentary),
        mixed: !replace && !!prev && (prev.mixed || prev.phase !== phase),
      });
    }
    return [
      {
        kind: "delta",
        channel,
        text,
        ...(messageId !== undefined && { messageId }),
        ...(phase && { phase }),
        ...(replace && { replace: true }),
      },
    ];
  }

  private normalizeToolCall(
    update: Record<string, unknown>,
    isCreate: boolean,
  ): NormalizedRunEvent[] {
    const toolCallId = nonEmptyString(update.toolCallId);
    if (!toolCallId) return [];
    const events: NormalizedRunEvent[] = [];
    const status = typeof update.status === "string" ? update.status : null;
    const isFinal = status === "completed" || status === "failed";
    const title = nonEmptyString(update.title);
    const rawName = nonEmptyString(update.name);
    const toolKind = nonEmptyString(update.kind);
    const describesTool =
      isCreate ||
      title !== null ||
      rawName !== null ||
      toolKind !== null ||
      update.rawInput !== undefined;

    const resolvedName = title ?? rawName ?? toolKind ?? "tool";
    const prev = this.startedTools.get(toolCallId);

    if (!prev && (describesTool || isFinal)) {
      this.startedTools.set(toolCallId, {
        name: resolvedName,
        toolKind: toolKind ?? undefined,
        hasInput: update.rawInput !== undefined,
      });
      events.push({
        kind: "tool_use",
        toolCallId,
        name: resolvedName,
        ...(toolKind ? { toolKind } : {}),
        input: update.rawInput,
      });
    } else if (prev && !this.finishedTools.has(toolCallId)) {
      const nextName = title ?? rawName ?? prev.name;
      const nextToolKind = toolKind ?? prev.toolKind;
      const nameImproved = nextName !== prev.name;
      const kindAdded = Boolean(nextToolKind && nextToolKind !== prev.toolKind);
      const inputAdded = update.rawInput !== undefined && !prev.hasInput;
      if (nameImproved || kindAdded || inputAdded) {
        prev.name = nextName;
        prev.toolKind = nextToolKind;
        if (update.rawInput !== undefined) prev.hasInput = true;
        events.push({
          kind: "tool_use",
          toolCallId,
          name: nextName,
          ...(nextToolKind ? { toolKind: nextToolKind } : {}),
          input: update.rawInput,
        });
      }
    }

    if (isFinal && !this.finishedTools.has(toolCallId)) {
      this.finishedTools.add(toolCallId);
      events.push({
        kind: "tool_result",
        toolCallId,
        status: status === "failed" ? "failed" : "completed",
        output: update.rawOutput,
      });
    }
    return events;
  }
}
