import crypto from "node:crypto";
import type {
  AgentAuthMethod,
  AgentConfigOption,
  AgentSlashCommand,
  DiscoveredSkill,
  NodeExecutor,
  RunStreamOp,
  TaskRepoRecord,
  TaskStatus,
  TranscriptAccumulator,
  VaelEvent,
} from "@vael/shared";
import type { Logger } from "pino";
import type { PushSender } from "../push.js";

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
}

export function createRunIngestionContext(
  base: Pick<
    RunIngestionContext,
    "runId" | "taskId" | "dispatchId" | "nodeId" | "alias" | "agentId" | "model"
  >,
  transcript: TranscriptAccumulator,
  lastSeenNodeSeq: number,
): RunIngestionContext {
  return {
    ...base,
    transcript,
    lastSeenNodeSeq,
    journalPending: [],
    journalPendingChars: 0,
    journalPendingSeq: null,
    journalTimer: null,
    streamPending: [],
    streamTimer: null,
  };
}

export function hashRunToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export interface StartRunInternalOptions {
  forkFromSessionId?: string | null;
  forkCursorId?: string | null;
  forkFallbackContextMd?: string | null;
  initialDeltaContextMd?: string | null;
}

export interface MountTaskRepoDetailedResult {
  mount: TaskRepoRecord;
  discoveredInstructions: string[];
  discoveredSkills: DiscoveredSkill[];
}

export const ACTIVE_TASK_STATUSES: TaskStatus[] = [
  "active",
  "needs_decision",
  "ready_for_review",
  "idle",
  "failed",
];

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

export function deriveTaskTitleFromPrompt(prompt: string): string {
  const firstLine = prompt
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, "").trim())
    .find((line) => line.length > 0);
  if (!firstLine) return "";
  return firstLine.length > 72 ? `${firstLine.slice(0, 69).trimEnd()}...` : firstLine;
}
