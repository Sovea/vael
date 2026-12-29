import { type InitialRepoMountSpec, isVaelError, type PromptReferenceInput } from "@vael/shared";

/**
 * Delivery policy for run lifecycle commands carried by the transactional outbox.
 *
 * `start_run` is enqueued in the same transaction that admits a run, so a daemon crash between
 * admission and the node RPC can no longer strand the run: the command is re-delivered after
 * restart. `cancel_run` is enqueued with the cancellation, so a stop request reaches a node that is
 * briefly offline once it reconnects.
 */

/** A run whose start could not be delivered within this window is failed. */
export const RUN_DISPATCH_DEADLINE_MS = 120_000;
const DISPATCH_RETRY_BASE_MS = 500;
const DISPATCH_RETRY_MAX_MS = 10_000;

export interface StartRunCommandPayload {
  runId: string;
  dispatchId: string;
  /** Budgeted handoff / delta-sync context computed at admission time. */
  deltaContextMd: string | null;
  forkFromSessionId: string | null;
  forkCursorId: string | null;
  forkFallbackContextMd: string | null;
  /** Repos to mount onto the task workspace before dispatching the run (async task launch). */
  initialRepos?: InitialRepoMountSpec[];
  /** True when the caller already ensured the task workspace on `nodeId` right before dispatch. */
  workspaceReady?: boolean;
  /** Structured inline references explicitly selected in a rich composer (empty array suppresses plain-text @guessing). */
  references?: PromptReferenceInput[];
}

export interface CancelRunCommandPayload {
  runId: string;
}

const TRANSIENT_MESSAGE_PATTERN =
  /timed out|not connected|disconnected|connection closed|socket hang up|ECONNRESET|ECONNREFUSED|EPIPE/i;

/**
 * True for failures that say nothing about the command itself (node offline, RPC timeout, dropped
 * socket): those are retried. Anything else (validation, git, workspace errors) is deterministic and
 * fails the run immediately instead of being retried until the deadline.
 */
export function isTransientDeliveryError(err: unknown): boolean {
  if (isVaelError(err) && err.code === "NODE_OFFLINE") return true;
  const message = err instanceof Error ? err.message : String(err);
  return TRANSIENT_MESSAGE_PATTERN.test(message);
}

/** Backoff before re-delivering a run command (attempts counts deliveries already tried). */
export function runCommandRetryDelayMs(attempts: number): number {
  return Math.min(DISPATCH_RETRY_MAX_MS, DISPATCH_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1));
}

export function isDispatchOverdue(createdAt: number, now: number): boolean {
  return now - createdAt >= RUN_DISPATCH_DEADLINE_MS;
}
