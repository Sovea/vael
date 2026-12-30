import crypto from "node:crypto";
import type {
  AgentAuthMethod,
  AgentConfigOption,
  AgentSlashCommand,
  DiscoveredSkill,
  InitialRepoMountSpec,
  NodeExecutor,
  PermissionMode,
  RunRole,
  RunStreamMessage,
  RunStreamOp,
  RunTriggerKind,
  StartRunInput,
  TaskRepoRecord,
  TaskStatus,
  TranscriptAccumulator,
  VaelEvent,
} from "@vael/shared";
import type { Logger } from "pino";
import type { runs } from "../db/index.js";
import { ReplyProjector } from "../integration-reply.js";
import type { PushSender } from "../push.js";
import type { RunRouting } from "../routing.js";

export type EventListener = (event: VaelEvent) => void;

export type TransientListener = (msg: { method: string; params: unknown }) => void;

export interface RunTokenClaims {
  taskId: string;
  runId: string;
  dispatchId: string;
  nodeId: string;
}

export interface ControlPlaneOptions {
  dataDir: string;
  dbPath?: string;
  localNode?: NodeExecutor;
  localNodeId?: string;
  disableLocalNode?: boolean;
  reattachGraceMs?: number;
  outboxPollIntervalMs?: number;
  hubUrl?: string;
  mcpBinPath?: string;
  logger?: Logger;
  enableMockAgent?: boolean;
  pushSender?: PushSender;
  handoffMaxChars?: number;
}

export interface RunIngestionContext {
  runId: string;
  taskId: string;
  dispatchId: string;
  nodeId: string;
  alias: string;
  agentId: string;
  model: string;
  transcript: TranscriptAccumulator;
  reply?: ReplyProjector;
  /** Highest node event seq folded into `transcript` (durable or still buffered). */
  lastSeenNodeSeq: number;
  /** Ops not yet written to `run_journal`, and the highest node seq they cover. */
  journalPending: RunStreamOp[];
  journalPendingChars: number;
  journalPendingSeq: number | null;
  journalTimer: NodeJS.Timeout | null;
  /** Ops not yet broadcast on `vael.runStream`. */
  streamPending: RunStreamOp[];
  streamTimer: NodeJS.Timeout | null;
  /** Bounded ring buffer of recently broadcast stream messages for incremental client resume. */
  streamHistory: RunStreamMessage[];
  streamHistoryChars: number;
  /** Earliest streamSeq covered continuously by `streamHistory` (clients behind this get a full snapshot). */
  streamHistoryBaseSeq: number;
}

export function createRunIngestionContext(
  base: Pick<
    RunIngestionContext,
    "runId" | "taskId" | "dispatchId" | "nodeId" | "alias" | "agentId" | "model"
  >,
  transcript: TranscriptAccumulator,
  lastSeenNodeSeq: number,
  integrationLead: boolean,
  initialStreamSeq = 0,
): RunIngestionContext {
  return {
    ...base,
    transcript,
    ...(integrationLead && { reply: new ReplyProjector() }),
    lastSeenNodeSeq,
    journalPending: [],
    journalPendingChars: 0,
    journalPendingSeq: null,
    journalTimer: null,
    streamPending: [],
    streamTimer: null,
    streamHistory: [],
    streamHistoryChars: 0,
    streamHistoryBaseSeq: initialStreamSeq,
  };
}

export function hashRunToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export interface StartRunInternalOptions {
  /** Set only by scoped admission, delegation and durable continuations. */
  integrationTurnId?: string | null;
  beforeRunInsertInTx?: () => void;
  forkFromSessionId?: string | null;
  forkCursorId?: string | null;
  forkFallbackContextMd?: string | null;
  initialDeltaContextMd?: string | null;
  /** Routing recorded for the run; derived from the start request when omitted. */
  routing?: RunRouting;
  /** Sends no task history: the prompt is self-contained (e.g. an independent review). */
  suppressHandoff?: boolean;
  /** Preceding active run redirected by an explicit mid-turn Steer. */
  steeredFromRunId?: string | null;
  /** Runs inside the admission transaction right after the run row is inserted. */
  afterRunInsertInTx?: (runId: string, now: number) => void;
  /** Repos to mount asynchronously during outbox delivery before starting the agent. */
  initialRepos?: InitialRepoMountSpec[];
  /** True when the caller already ensured the task workspace on the target node. */
  workspaceReady?: boolean;
  /** Skip updating tasks.status during admission (e.g. brand-new active task in same tx). */
  skipTaskTransition?: boolean;
}

/** Start request that continues a run's lane: same agent, session, scope, and permissions. */
export function continuationInput(
  source: typeof runs.$inferSelect,
  triggerKind: RunTriggerKind,
  prompt: string,
): StartRunInput {
  return {
    parentRunId: source.parentRunId ?? undefined,
    profileId: source.profileId ?? undefined,
    nodeId: source.nodeId,
    alias: source.alias,
    role: source.role as RunRole,
    triggerKind,
    agentId: source.agentId,
    model: source.model,
    cwdScope: source.cwdScope,
    prompt,
    permissionMode: (source.permissionMode as PermissionMode) || "auto_edits",
    readOnly: source.readOnly === 1,
    providerOptions: parseStringRecord(source.providerOptionsJson),
    reuseSession: true,
  };
}

/** Agent and model as shown in prompts and routing reasons. */
export function describeAgentModel(agentId: string, model: string): string {
  return model === "default" ? agentId : `${agentId} · ${model}`;
}

export interface MountTaskRepoDetailedResult {
  mount: TaskRepoRecord;
  discoveredInstructions: string[];
  discoveredSkills: DiscoveredSkill[];
  mountModeFallbackReason?: string;
}

export const ACTIVE_TASK_STATUSES: TaskStatus[] = ["active", "needs_decision", "failed"];

export function normalizeRemoteUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  return url
    .trim()
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "");
}

export function parseJsonArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function parseJsonRecord(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function parseStringRecord(raw: string): Record<string, string> {
  const rec = parseJsonRecord(raw);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

export function parseConfigOptions(raw: string): AgentConfigOption[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as AgentConfigOption[]) : [];
  } catch {
    return [];
  }
}

export function parseSlashCommands(raw: string): AgentSlashCommand[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as AgentSlashCommand[]) : [];
  } catch {
    return [];
  }
}

export function parseAuthMethods(raw: string): AgentAuthMethod[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as AgentAuthMethod[]) : [];
  } catch {
    return [];
  }
}

export { deriveTaskTitleFromPrompt } from "@vael/shared";

/** Upper bound for a persisted `run.tool_use` / `run.tool_result` event payload. */
export const MAX_TOOL_EVENT_PAYLOAD_CHARS = 4_096;
const TOOL_EVENT_FIELD_PREVIEW_CHARS = 1_800;

function previewToolValue(value: unknown): unknown {
  if (value === undefined) return undefined;
  const text = typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
  if (text.length <= TOOL_EVENT_FIELD_PREVIEW_CHARS) return value;
  return `${text.slice(0, TOOL_EVENT_FIELD_PREVIEW_CHARS)}…`;
}

/**
 * Caps a tool event payload for the `events` log. The full input/output stays in the run's
 * transcript; an oversized payload keeps a text preview of each field and `truncated: true`.
 */
export function capToolEventPayload<T extends { input?: unknown; output?: unknown }>(
  ev: T,
): T & { truncated?: true } {
  if (JSON.stringify(ev).length <= MAX_TOOL_EVENT_PAYLOAD_CHARS) return ev;
  const capped: T & { truncated?: true } = { ...ev, truncated: true };
  if ("input" in ev) capped.input = previewToolValue(ev.input);
  if ("output" in ev) capped.output = previewToolValue(ev.output);
  return capped;
}
