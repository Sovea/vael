import {
  createPrefixedId,
  type NodeCompleteTextRequest,
  type NodeCompleteTextResult,
} from "@vael/shared";
import { formatAttachedFilesPromptBlock } from "../attachments.js";
import type {
  AgentRunExecutionContext,
  AgentRuntimeAdapter,
  MaterializedRunAttachment,
} from "./types.js";

export type MockRunHandler = (ctx: AgentRunExecutionContext) => Promise<void>;
export type MockCompleteTextHandler = (
  input: NodeCompleteTextRequest,
) => Promise<string | NodeCompleteTextResult>;

export interface MockCompleteTextTrace {
  agentId: string;
  model: string;
  prompt: string;
  providerOptions: Record<string, string>;
}

export interface MockSessionTrace {
  providerSessionId: string;
  agentId: string;
  model: string;
  alias: string;
  cwd: string;
  prompt: string;
  effectivePrompt: string;
  attachments: MaterializedRunAttachment[];
  providerOptions: Record<string, string>;
  deltaContextMd: string | null;
  resumed: boolean;
}

/**
 * Deterministic zero-token runtime adapter for testing multi-repo, multi-model,
 * suspend/resume decision flows, and dual-layer delta sync without calling live LLMs.
 */
export class MockProviderAdapter implements AgentRuntimeAdapter {
  readonly id = "mock";
  readonly traces: MockSessionTrace[] = [];
  readonly completeTextTraces: MockCompleteTextTrace[] = [];
  private handler: MockRunHandler | null = null;
  private completeTextHandler: MockCompleteTextHandler | null = null;
  private readonly cancelled = new Set<string>();

  setHandler(handler: MockRunHandler | null): void {
    this.handler = handler;
  }

  setCompleteTextHandler(handler: MockCompleteTextHandler | null): void {
    this.completeTextHandler = handler;
  }

  async completeText(input: NodeCompleteTextRequest): Promise<NodeCompleteTextResult> {
    const model = input.model?.trim() || "default";
    this.completeTextTraces.push({
      agentId: input.agentId,
      model,
      prompt: input.prompt,
      providerOptions: { ...(input.providerOptions ?? {}) },
    });
    if (!this.completeTextHandler) {
      return { text: "", agentId: input.agentId, model };
    }
    const raw = await this.completeTextHandler(input);
    if (typeof raw === "string") {
      return { text: raw, agentId: input.agentId, model };
    }
    return raw;
  }

  canHandle(agentId: string): boolean {
    return agentId === "mock" || agentId.startsWith("mock:");
  }

  async execute(ctx: AgentRunExecutionContext): Promise<void> {
    const providerSessionId = ctx.request.resumeProviderSessionId ?? createPrefixedId("ps");
    const resumed = ctx.request.resumeProviderSessionId !== null;

    const materialized = ctx.materializedAttachments ?? [];
    const attachmentsBlock = formatAttachedFilesPromptBlock(materialized);
    const effectivePrompt = attachmentsBlock
      ? ctx.request.prompt.trim().length > 0
        ? `${attachmentsBlock}\n\n${ctx.request.prompt}`
        : `${attachmentsBlock}\n\nInspect the attached files above.`
      : ctx.request.prompt;

    this.traces.push({
      providerSessionId,
      agentId: ctx.request.agentId,
      model: ctx.request.model,
      alias: ctx.request.alias,
      cwd: ctx.resolvedCwd,
      prompt: ctx.request.prompt,
      effectivePrompt,
      attachments: materialized,
      providerOptions: ctx.request.providerOptions ?? {},
      deltaContextMd: ctx.request.deltaContextMd,
      resumed,
    });

    await ctx.onEvent({
      kind: "started",
      ...(ctx.request.botReplyPhases && { replyMode: "unphased" as const }),
      providerSessionId,
      acpProtocolVersion: "mock-v2",
    });

    if (this.cancelled.has(ctx.request.runId)) {
      await ctx.onEvent({
        kind: "finished",
        stopReason: "cancelled",
        providerSessionId,
      });
      return;
    }

    if (this.handler) {
      await this.handler(ctx);
      return;
    }

    // Default echo behavior if no custom handler is attached
    const optEntries = Object.entries(ctx.request.providerOptions ?? {});
    const optSuffix =
      optEntries.length > 0
        ? ` | options: ${optEntries.map(([k, v]) => `${k}=${v}`).join(", ")}`
        : "";
    const summary = `[mock:${ctx.request.model}] Executed in ${ctx.resolvedCwd} (resumed=${resumed}${optSuffix})`;
    await ctx.onEvent({
      kind: "delta",
      channel: "assistant",
      text: summary,
    });
    await ctx.onEvent({
      kind: "finished",
      stopReason: "end_turn",
      summary,
      providerSessionId,
    });
  }

  async cancel(runId: string): Promise<void> {
    this.cancelled.add(runId);
  }
}
