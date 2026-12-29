import path from "node:path";
import {
  type NodeExecuteRunRequest,
  type NormalizedRunEvent,
  type PendingElicitationRequest,
  type PendingPermissionRequest,
  type PermissionMode,
  type RespondPermissionInput,
  type RespondRunElicitationInput,
  VaelError,
} from "@vael/shared";

export interface MaterializedRunAttachment {
  id: string;
  kind: "image" | "file";
  source: "upload" | "paste" | "pasted_text";
  name: string;
  mimeType: string;
  sizeBytes: number;
  lineCount: number | null;
  workspaceRelPath: string;
  cwdRelativePath: string;
  absolutePath: string;
}

export interface AgentRunExecutionContext {
  nodeId: string;
  request: NodeExecuteRunRequest;
  resolvedCwd: string;
  materializedAttachments?: MaterializedRunAttachment[];
  /**
   * Optional on-demand loader invoked only when `session/load` or `session/fork` falls back to
   * a fresh provider session and `request.forkFallbackContextMd` was not eagerly embedded.
   */
  resolveFallbackContext?: () => Promise<string | null>;
  onEvent: (event: NormalizedRunEvent) => void | Promise<void>;
  onPermissionRequest?: (request: PendingPermissionRequest) => void | Promise<void>;
  onElicitationRequest?: (request: PendingElicitationRequest) => void | Promise<void>;
}

export interface AgentRuntimeAdapter {
  readonly id: string;
  canHandle(agentId: string): boolean;
  execute(ctx: AgentRunExecutionContext): Promise<void>;
  respondPermission?(
    runId: string,
    requestId: string,
    response: RespondPermissionInput,
  ): Promise<void>;
  respondElicitation?(
    runId: string,
    requestId: string,
    response: RespondRunElicitationInput,
  ): Promise<void>;
  updatePermissionMode?(
    runId: string,
    permissionMode: PermissionMode,
  ): Promise<{ autoApprovedRequestIds: string[] }>;
  cancel(runId: string): Promise<void>;
}

export function resolveSafeCwdScope(workspaceDir: string, cwdScope: string): string {
  const trimmed = cwdScope.trim();
  if (trimmed === "" || trimmed === ".") {
    return workspaceDir;
  }
  const resolvedBase = path.resolve(workspaceDir);
  const resolvedTarget = path.resolve(resolvedBase, trimmed);
  if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(`${resolvedBase}${path.sep}`)) {
    throw new VaelError("VALIDATION_ERROR", `Invalid cwdScope '${cwdScope}' escapes workspace`);
  }
  return resolvedTarget;
}
