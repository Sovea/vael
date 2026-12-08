import path from "node:path";
import {
  type NodeExecuteRunRequest,
  type NormalizedRunEvent,
  type PendingPermissionRequest,
  type RespondPermissionInput,
  VaelError,
} from "@vael/shared";

export interface AgentRunExecutionContext {
  nodeId: string;
  request: NodeExecuteRunRequest;
  resolvedCwd: string;
  onEvent: (event: NormalizedRunEvent) => void | Promise<void>;
  onPermissionRequest?: (request: PendingPermissionRequest) => void | Promise<void>;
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
