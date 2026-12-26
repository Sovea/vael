import {
  createPrefixedId,
  type NodeCompleteTextRequest,
  type NodeCompleteTextResult,
  type PermissionMode,
  type RespondPermissionInput,
  VaelError,
} from "@vael/shared";
import { formatAttachedFilesPromptBlock, resolveInlineAttachmentTokens } from "../attachments.js";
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
  readonly permissionModeUpdates: Array<{ runId: string; permissionMode: PermissionMode }> = [];
  private handler: MockRunHandler | null = null;
  private completeTextHandler: MockCompleteTextHandler | null = null;
  private readonly cancelled = new Set<string>();
  private readonly activeRuns = new Map<
    string,
    {
      readOnly: boolean;
      permissionMode: PermissionMode;
      pendingPermissions: Map<
        string,
        { toolKind: string; resolve: (resp: RespondPermissionInput) => void }
      >;
    }
  >();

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
    const resolvedPrompt = resolveInlineAttachmentTokens(ctx.request.prompt, materialized);
    const effectivePrompt = attachmentsBlock
      ? resolvedPrompt.trim().length > 0
        ? `${attachmentsBlock}\n\n${resolvedPrompt}`
        : `${attachmentsBlock}\n\nInspect the attached files above.`
      : resolvedPrompt;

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

    const runState = {
      readOnly: Boolean(ctx.request.readOnly),
      permissionMode: ctx.request.permissionMode ?? ("auto_edits" as PermissionMode),
      pendingPermissions: new Map<
        string,
        { toolKind: string; resolve: (resp: RespondPermissionInput) => void }
      >(),
    };
    this.activeRuns.set(ctx.request.runId, runState);

    try {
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
    } finally {
      for (const entry of runState.pendingPermissions.values()) {
        entry.resolve({ decision: "reject" });
      }
      runState.pendingPermissions.clear();
      this.activeRuns.delete(ctx.request.runId);
    }
  }

  /** Helper for zero-token tests to block a mock run on a permission request. */
  async requestMockPermission(
    ctx: AgentRunExecutionContext,
    input: { toolTitle: string; toolKind?: string; rawInput?: unknown },
  ): Promise<RespondPermissionInput> {
    const active = this.activeRuns.get(ctx.request.runId);
    const toolKind = (input.toolKind ?? "").toLowerCase();
    if (!active) {
      return { decision: "reject" };
    }
    if (active.readOnly) {
      return { decision: "reject" };
    }
    if (active.permissionMode === "full_auto") {
      return { decision: "allow_always" };
    }
    if (
      active.permissionMode === "auto_edits" &&
      ["read", "search", "edit", "write", "think", "fetch"].includes(toolKind)
    ) {
      return { decision: "allow_once" };
    }
    const requestId = createPrefixedId("perm");
    return await new Promise<RespondPermissionInput>((resolve) => {
      active.pendingPermissions.set(requestId, { toolKind, resolve });
      void Promise.resolve(
        ctx.onPermissionRequest?.({
          requestId,
          taskId: ctx.request.taskId,
          runId: ctx.request.runId,
          nodeId: ctx.nodeId,
          toolTitle: input.toolTitle,
          toolKind: toolKind || null,
          rawInput: input.rawInput,
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "allow_always", name: "Allow always", kind: "allow_always" },
            { optionId: "reject_once", name: "Reject", kind: "reject_once" },
          ],
          createdAt: Date.now(),
        }),
      ).catch(() => {
        if (active.pendingPermissions.delete(requestId)) {
          resolve({ decision: "reject" });
        }
      });
    });
  }

  async respondPermission(
    runId: string,
    requestId: string,
    response: RespondPermissionInput,
  ): Promise<void> {
    const active = this.activeRuns.get(runId);
    const entry = active?.pendingPermissions.get(requestId);
    if (!active || !entry) {
      throw new VaelError(
        "NOT_FOUND",
        `No pending permission request '${requestId}' for run '${runId}'`,
      );
    }
    active.pendingPermissions.delete(requestId);
    entry.resolve(response);
  }

  async updatePermissionMode(
    runId: string,
    permissionMode: PermissionMode,
  ): Promise<{ autoApprovedRequestIds: string[] }> {
    const active = this.activeRuns.get(runId);
    if (!active) {
      return { autoApprovedRequestIds: [] };
    }
    if (active.readOnly) {
      throw new VaelError("CONFLICT", "Cannot change permission mode on a read-only run");
    }
    active.permissionMode = permissionMode;
    this.permissionModeUpdates.push({ runId, permissionMode });
    const autoApprovedRequestIds: string[] = [];
    for (const [requestId, entry] of [...active.pendingPermissions.entries()]) {
      if (permissionMode === "full_auto") {
        active.pendingPermissions.delete(requestId);
        entry.resolve({ decision: "allow_always" });
        autoApprovedRequestIds.push(requestId);
      } else if (
        permissionMode === "auto_edits" &&
        ["read", "search", "edit", "write", "think", "fetch"].includes(entry.toolKind)
      ) {
        active.pendingPermissions.delete(requestId);
        entry.resolve({ decision: "allow_once" });
        autoApprovedRequestIds.push(requestId);
      }
    }
    return { autoApprovedRequestIds };
  }

  async cancel(runId: string): Promise<void> {
    this.cancelled.add(runId);
    const active = this.activeRuns.get(runId);
    if (active) {
      for (const entry of active.pendingPermissions.values()) {
        entry.resolve({ decision: "reject" });
      }
      active.pendingPermissions.clear();
    }
  }
}
