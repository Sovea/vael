import { requestJsonWithLoopbackHttps } from "./loopback-https.js";
import type { ManagedStatusResult, RuntimeBackend } from "./types.js";

export interface NodeServerHealthPayload {
  ok: boolean;
  mode?: string;
  nodeId?: string;
  pid?: number | null;
  appVersion?: string | null;
  paired?: boolean;
  connected?: boolean;
}

export interface DaemonHealthPayload {
  ok: boolean;
  mode?: string;
  pid?: number | null;
  appVersion?: string | null;
  onlineNodes?: number;
  activeRuns?: number;
  tls?: { enabled?: boolean };
}

export type ReadinessEvaluation =
  | { status: "ready" }
  | { status: "waiting" }
  | { status: "conflict"; reason: string };

export async function fetchNodeServerHealth(
  port: number,
  options?: { fetchFn?: typeof fetch; timeoutMs?: number },
): Promise<NodeServerHealthPayload | null> {
  const fetchFn = options?.fetchFn ?? fetch;
  try {
    const res = await fetchFn(`http://127.0.0.1:${port}/health`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(options?.timeoutMs ?? 1_500),
    });
    if (!res.ok) return null;
    const raw = (await res.json()) as Partial<NodeServerHealthPayload>;
    if (!raw || typeof raw !== "object") return null;
    return {
      ok: raw.ok === true,
      mode: typeof raw.mode === "string" ? raw.mode : undefined,
      nodeId: typeof raw.nodeId === "string" ? raw.nodeId : undefined,
      pid: typeof raw.pid === "number" && Number.isFinite(raw.pid) ? raw.pid : null,
      appVersion: typeof raw.appVersion === "string" ? raw.appVersion : null,
      paired: typeof raw.paired === "boolean" ? raw.paired : undefined,
      connected: typeof raw.connected === "boolean" ? raw.connected : undefined,
    };
  } catch {
    return null;
  }
}

export async function fetchDaemonHealth(
  baseUrl: string,
  options?: { fetchFn?: typeof fetch; timeoutMs?: number; redirect?: RequestInit["redirect"] },
): Promise<DaemonHealthPayload | null> {
  try {
    const res = await requestJsonWithLoopbackHttps(`${baseUrl.replace(/\/+$/, "")}/health`, {
      headers: { Accept: "application/json" },
      timeoutMs: options?.timeoutMs ?? 2_500,
      fetchFn: options?.fetchFn,
      redirect: options?.redirect,
    });
    if (!res.ok) return null;
    const raw = res.json() as Partial<DaemonHealthPayload>;
    if (!raw || typeof raw !== "object") return null;
    return {
      ok: raw.ok === true,
      mode: typeof raw.mode === "string" ? raw.mode : undefined,
      pid: typeof raw.pid === "number" && Number.isFinite(raw.pid) ? raw.pid : null,
      appVersion: typeof raw.appVersion === "string" ? raw.appVersion : null,
      onlineNodes: typeof raw.onlineNodes === "number" ? raw.onlineNodes : undefined,
      activeRuns: typeof raw.activeRuns === "number" ? raw.activeRuns : undefined,
      tls:
        raw.tls && typeof raw.tls === "object" ? { enabled: raw.tls.enabled === true } : undefined,
    };
  } catch {
    return null;
  }
}

function normalizeVersion(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim().replace(/^v/i, "");
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

/**
 * Validates that a responding node server health payload matches the expected node identity,
 * expected package version, and is not the previous process that should have been replaced.
 */
export function evaluateNodeServerReadiness(
  health: NodeServerHealthPayload | null,
  expected: {
    port?: number;
    expectedNodeId?: string;
    expectedVersion?: string;
    previousPid?: number | null;
  },
): ReadinessEvaluation {
  if (!health?.ok) {
    return { status: "waiting" };
  }
  const portLabel = expected.port ? `Port ${expected.port}` : "The listening port";
  if (health.mode && health.mode !== "node_server") {
    return {
      status: "conflict",
      reason: `${portLabel} is occupied by a non-node service (mode=${health.mode})`,
    };
  }
  if (expected.expectedNodeId && health.nodeId && health.nodeId !== expected.expectedNodeId) {
    return {
      status: "conflict",
      reason: `${portLabel} is occupied by a different node ('${health.nodeId}', expected '${expected.expectedNodeId}')`,
    };
  }
  const expectedVer = normalizeVersion(expected.expectedVersion);
  const actualVer = normalizeVersion(health.appVersion);
  if (expectedVer && actualVer && actualVer !== expectedVer) {
    const pidHint = health.pid ? `, pid=${health.pid}` : "";
    return {
      status: "conflict",
      reason: `${portLabel} is still occupied by an outdated node process (v${actualVer}${pidHint}); expected v${expectedVer}`,
    };
  }
  if (expected.previousPid && health.pid && health.pid === expected.previousPid) {
    return {
      status: "conflict",
      reason: `Previous node process (pid=${expected.previousPid}) is still responding on ${portLabel.toLowerCase()}`,
    };
  }
  return { status: "ready" };
}

/**
 * Validates that a responding daemon health payload matches the expected version and is not
 * the previous process that should have been replaced.
 */
export function evaluateDaemonReadiness(
  health: DaemonHealthPayload | null,
  expected: {
    expectedVersion?: string;
    previousPid?: number | null;
  },
): ReadinessEvaluation {
  if (!health?.ok) {
    return { status: "waiting" };
  }
  const expectedVer = normalizeVersion(expected.expectedVersion);
  const actualVer = normalizeVersion(health.appVersion);
  if (expectedVer && actualVer && actualVer !== expectedVer) {
    const pidHint = health.pid ? `, pid=${health.pid}` : "";
    return {
      status: "conflict",
      reason: `Daemon port is still occupied by an outdated process (v${actualVer}${pidHint}); expected v${expectedVer}`,
    };
  }
  if (expected.previousPid && health.pid && health.pid === expected.previousPid) {
    return {
      status: "conflict",
      reason: `Previous daemon process (pid=${expected.previousPid}) is still responding`,
    };
  }
  return { status: "ready" };
}

/**
 * Verifies post-restart health explicitly so a stale/conflicting process or crashed replacement
 * raises a clear error instead of silently reporting success.
 */
export function assertPostRestartHealth(options: {
  serviceLabel: string;
  ready: boolean;
  evaluation: ReadinessEvaluation;
  newPid: number | null;
  isNewPidAlive: boolean;
  logPath: string;
  expectedVersion?: string;
}): void {
  if (options.ready) return;
  if (options.evaluation.status === "conflict") {
    throw new Error(
      `Failed to verify restarted ${options.serviceLabel}: ${options.evaluation.reason}. Stop the conflicting process and retry, or inspect logs at: ${options.logPath}`,
    );
  }
  if (!options.newPid || !options.isNewPidAlive) {
    const verHint = options.expectedVersion ? ` (v${options.expectedVersion})` : "";
    throw new Error(
      `Failed to start ${options.serviceLabel}${verHint}: the replacement process is not running (possible port conflict or startup crash). Inspect logs at: ${options.logPath}`,
    );
  }
}

export interface LiveListenerClassification {
  effectiveRunning: boolean;
  backend: RuntimeBackend | "orphaned" | "none";
  orphanedListener: boolean;
  ownershipUnverified: boolean;
}

/**
 * Distinguishes a genuinely orphaned HTTP listener from a managed service whose process
 * ownership could not be verified due to restricted OS permissions:
 * - When the managed backend already reports `running: true` (e.g. Task Scheduler confirms
 *   the managed task is Running), always preserve the managed backend name.
 * - When `status.running` is `false` while `/health` responds, check whether the installed
 *   service only failed verification due to restricted permissions (`taskRunning !== false`
 *   and `liveHealth.pid === status.unverifiedPid` with matching `nodeId`). Only classify as
 *   `"orphaned"` when the service is confirmed stopped/uninstalled or the listener PID/identity
 *   does not match the tracked managed process.
 */
export function classifyLiveListenerBackend(options: {
  status: Pick<
    ManagedStatusResult,
    | "running"
    | "backend"
    | "serviceInstalled"
    | "ownershipUnverified"
    | "unverifiedPid"
    | "taskRunning"
  >;
  liveHealth: Pick<NodeServerHealthPayload, "ok" | "pid" | "nodeId"> | null;
  expectedNodeId?: string | null;
}): LiveListenerClassification {
  const { status, liveHealth, expectedNodeId } = options;
  const healthOk = Boolean(liveHealth?.ok);

  if (status.running) {
    return {
      effectiveRunning: true,
      backend: status.backend,
      orphanedListener: false,
      ownershipUnverified: Boolean(status.ownershipUnverified),
    };
  }

  if (healthOk && liveHealth) {
    const matchesTrackedUnverified =
      status.serviceInstalled &&
      status.backend !== "none" &&
      status.taskRunning !== false &&
      status.ownershipUnverified === true &&
      status.unverifiedPid !== null &&
      status.unverifiedPid !== undefined &&
      liveHealth.pid === status.unverifiedPid &&
      (!expectedNodeId || !liveHealth.nodeId || liveHealth.nodeId === expectedNodeId);

    if (matchesTrackedUnverified) {
      return {
        effectiveRunning: true,
        backend: status.backend,
        orphanedListener: false,
        ownershipUnverified: true,
      };
    }

    return {
      effectiveRunning: true,
      backend: "orphaned",
      orphanedListener: true,
      ownershipUnverified: false,
    };
  }

  return {
    effectiveRunning: false,
    backend: status.backend,
    orphanedListener: false,
    ownershipUnverified: Boolean(status.ownershipUnverified),
  };
}
