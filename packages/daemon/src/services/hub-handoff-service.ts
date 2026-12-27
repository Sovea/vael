import { discoverHostAddresses, OneTimeCodeGate, selectAlternateCandidateUrls } from "@vael/node";
import {
  assessTransportSecurity,
  BRAND,
  buildHubHandoffUri,
  buildNodeReattachCommand,
  type HubBundleImportResponse,
  type HubHandoffPairedMachineHint,
  type HubHandoffPushInput,
  type HubHandoffPushResult,
  type HubHandoffReceiveCodeResponse,
  type HubHandoffStatusResponse,
  type HubMigrationState,
  isLoopbackHttpUrl,
  normalizeNodeHttpUrl,
  parseHubHandoffInput,
  type TransportSecurityKind,
  VaelError,
} from "@vael/shared";
import type { VaelControlPlane } from "../control-plane.js";
import {
  clearHubMigrationState,
  exportHubBundle,
  readHubMigrationState,
  writeHubMigrationState,
} from "../hub-migration.js";

const MAX_HANDOFF_CODE_ATTEMPTS = 5;
const HANDOFF_PROBE_TIMEOUT_MS = 4_000;
const HANDOFF_PUSH_TIMEOUT_MS = 120_000;

const MIGRATED_ALLOWED_POST_PATHS = new Set([
  "/api/ws-tickets",
  "/api/system/update/check",
  "/api/nodes/probe",
  "/api/fs/browse",
]);

const MIGRATED_ALLOWED_JSON_RPC_METHODS = new Set([
  "hello",
  "subscribe",
  "ping",
  "inbox.get",
  "nodes.list",
  "agents.list",
  "fs.browse",
  "repos.list",
  "tasks.list",
  "tasks.getDiff",
  "tasks.listFiles",
  "tasks.readFile",
]);

function transportPreferenceRank(kind: TransportSecurityKind | null): number {
  switch (kind) {
    case "https":
      return 0;
    case "tailscale":
      return 1;
    case "loopback":
      return 2;
    case "lan_http":
      return 3;
    case "public_http":
      return 4;
    default:
      return 5;
  }
}

function suggestHubUrlFromNodeEndpoint(endpointUrl: string | null | undefined): string | null {
  if (!endpointUrl) return null;
  try {
    const parsed = new URL(normalizeNodeHttpUrl(endpointUrl));
    const protocol = parsed.protocol === "https:" ? "https:" : "http:";
    const host = parsed.hostname.includes(":") ? `[${parsed.hostname}]` : parsed.hostname;
    return `${protocol}//${host}:${BRAND.defaultHubPort}`;
  } catch {
    return null;
  }
}

export interface HubHandoffServiceDeps {
  getControlPlane: () => VaelControlPlane;
  getListenInfo: () => {
    host: string;
    port: number;
    tlsEnabled: boolean;
    boundUrl: string | null;
  };
  onMigratedOut: (state: HubMigrationState) => void;
  onClearedMigration: () => void;
  fetchFn?: typeof fetch;
}

interface ProbedHubCandidate {
  url: string;
  latencyMs: number;
  transportRank: number;
  health: { ok?: boolean; localNodeId?: string | null };
}

/**
 * Encapsulates Hub-to-Hub migration orchestration:
 * - Single-use handoff receive code issuance & verification (`OneTimeCodeGate`)
 * - Parallel encrypted-first target Hub endpoint probing
 * - Server-to-server atomic export + push handoff
 * - Persistent retired/migrated split-brain guard (default-deny writes + explicit allowlist)
 */
export class HubHandoffService {
  private readonly receiveCodeGate = new OneTimeCodeGate<null>({
    maxAttempts: MAX_HANDOFF_CODE_ATTEMPTS,
    minTtlMs: 60_000,
    maxTtlMs: 3_600_000,
  });
  private migratedState: HubMigrationState | null;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly deps: HubHandoffServiceDeps) {
    this.migratedState = readHubMigrationState(deps.getControlPlane().dataDir);
    this.fetchFn = deps.fetchFn ?? globalThis.fetch;
  }

  getMigratedState(): HubMigrationState | null {
    return this.migratedState;
  }

  /** Called after an in-place import/hot-reload makes this host an active Hub again. */
  resetAfterImport(): void {
    this.migratedState = null;
  }

  /**
   * Default-deny write guard while this Hub is retired/migrated.
   * All GET/HEAD/OPTIONS requests are allowed; non-GET API calls are rejected with `409 CONFLICT`
   * unless explicitly listed as read-only or migration-control endpoints.
   */
  isHttpRequestAllowedWhileMigrated(method: string, reqPath: string): boolean {
    if (!this.migratedState) return true;
    const upper = method.toUpperCase();
    if (upper === "GET" || upper === "HEAD" || upper === "OPTIONS") return true;
    if (upper !== "POST") return false;
    if (MIGRATED_ALLOWED_POST_PATHS.has(reqPath)) return true;
    if (
      reqPath.startsWith("/api/system/hub-handoff/") ||
      reqPath.startsWith("/api/system/hub-bundle/")
    ) {
      return true;
    }
    if (/^\/api\/tasks\/[^/]+\/files\/(list|read)$/.test(reqPath)) {
      return true;
    }
    return false;
  }

  assertJsonRpcAllowed(method: string): void {
    if (!this.migratedState) return;
    if (MIGRATED_ALLOWED_JSON_RPC_METHODS.has(method)) return;
    throw new VaelError(
      "CONFLICT",
      `This Hub was migrated to ${this.migratedState.migratedToUrl}. Open the new Hub or unlock this Hub in Settings → General to resume writing here.`,
      { migrated: this.migratedState },
    );
  }

  getStatus(): HubHandoffStatusResponse {
    const cp = this.deps.getControlPlane();
    const health = cp.getRuntimeHealth();
    const allNodes = cp.listNodes();
    const pairedMachines: HubHandoffPairedMachineHint[] = allNodes
      .filter((n) => n.transport !== "in_process" && n.id !== health.localNodeId)
      .map((n) => ({
        nodeId: n.id,
        name: n.name,
        status: n.status,
        connectionMode: n.connectionMode,
        endpointUrl: n.endpointUrl,
        suggestedHubUrl: suggestHubUrlFromNodeEndpoint(n.endpointUrl),
      }));
    return {
      migrated: this.migratedState,
      localNodeId: health.localNodeId,
      mode: health.mode,
      activeRuns: health.activeRuns,
      pairedMachines,
    };
  }

  async issueReceiveCode(options?: {
    ttlSeconds?: number;
    hostHeader?: string;
  }): Promise<HubHandoffReceiveCodeResponse> {
    const { code, expiresAt } = this.receiveCodeGate.issue({
      ttlMs: options?.ttlSeconds ? options.ttlSeconds * 1000 : undefined,
      meta: null,
    });

    const listen = this.deps.getListenInfo();
    const protocol = listen.tlsEnabled ? "https" : "http";
    const discovered = await discoverHostAddresses({
      boundHost: listen.host,
      port: listen.port,
      protocol,
    });

    const hostHeaderUrl = (() => {
      const rawHost = options?.hostHeader?.trim();
      if (!rawHost) return null;
      try {
        return normalizeNodeHttpUrl(`${protocol}://${rawHost}`);
      } catch {
        return null;
      }
    })();

    // Prefer a reachable non-loopback address over a local browser Host header so copying a
    // receive link from the target machine's own browser works cleanly from another host.
    const discoveredPrimary = discovered.candidates[0]?.url ?? null;
    const primaryUrl =
      hostHeaderUrl && !isLoopbackHttpUrl(hostHeaderUrl)
        ? hostHeaderUrl
        : (discoveredPrimary ?? hostHeaderUrl ?? `${protocol}://127.0.0.1:${listen.port}`);

    const alternateUrls = selectAlternateCandidateUrls(discovered.candidates, primaryUrl, 3);
    const handoffUri = buildHubHandoffUri(primaryUrl, code, alternateUrls);

    return {
      code,
      handoffUri,
      url: primaryUrl,
      alternateUrls,
      expiresAt,
      targetNodeId: this.deps.getControlPlane().localNodeId,
    };
  }

  consumeReceiveCode(rawCode: string): void {
    const result = this.receiveCodeGate.verify(rawCode, { consume: true });
    if (result.ok) return;
    if (result.reason === "inactive") {
      throw new VaelError(
        "UNAUTHORIZED",
        "No active Hub handoff receive code on this Hub. Generate a fresh receive code on the target Hub first.",
      );
    }
    if (result.reason === "expired") {
      throw new VaelError(
        "UNAUTHORIZED",
        "Hub handoff receive code has expired. Generate a new code on the target Hub.",
      );
    }
    if (result.reason === "locked_out") {
      throw new VaelError(
        "UNAUTHORIZED",
        "Too many invalid Hub handoff attempts; receive code has been invalidated. Generate a new code on the target Hub.",
      );
    }
    throw new VaelError("UNAUTHORIZED", "Invalid Hub handoff receive code.");
  }

  /**
   * Probes all candidate target Hub URLs in parallel and picks the highest-ranked reachable Hub
   * (preferring encrypted transports: HTTPS > Tailscale > Loopback > LAN HTTP, then lowest latency).
   */
  private async probeTargetHubCandidates(
    candidates: readonly string[],
  ): Promise<{ winner: ProbedHubCandidate; errors: string[] }> {
    const errors: string[] = [];
    const results = await Promise.all(
      candidates.map(async (candidate): Promise<ProbedHubCandidate | null> => {
        const startedAt = Date.now();
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), HANDOFF_PROBE_TIMEOUT_MS);
        try {
          const res = await this.fetchFn(`${candidate}/health`, {
            method: "GET",
            signal: controller.signal,
          });
          if (!res.ok) {
            errors.push(`${candidate} (HTTP ${res.status})`);
            return null;
          }
          const json = (await res.json().catch(() => null)) as {
            ok?: boolean;
            localNodeId?: string | null;
          } | null;
          if (!json?.ok) {
            errors.push(`${candidate} (not a ${BRAND.name} Hub)`);
            return null;
          }
          const security = assessTransportSecurity(candidate);
          return {
            url: candidate,
            latencyMs: Date.now() - startedAt,
            transportRank: transportPreferenceRank(security?.kind ?? null),
            health: json,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`${candidate} (${msg})`);
          return null;
        } finally {
          clearTimeout(timer);
        }
      }),
    );

    const reachable = results
      .filter((r): r is ProbedHubCandidate => r !== null)
      .sort((a, b) => a.transportRank - b.transportRank || a.latencyMs - b.latencyMs);

    const winner = reachable[0];
    if (!winner) {
      throw new VaelError(
        "NODE_OFFLINE",
        `Could not reach target Hub: ${errors.join("; ") || "connection failed"}.`,
      );
    }
    return { winner, errors };
  }

  async pushToTarget(input: HubHandoffPushInput): Promise<HubHandoffPushResult> {
    const cp = this.deps.getControlPlane();
    const listen = this.deps.getListenInfo();

    // Allow pasting a combined `vael-handoff://host:port?alt=...#CODE` URI directly in `targetUrl`
    const parsedTarget = parseHubHandoffInput(input.targetUrl);
    const candidateRawUrls: string[] =
      parsedTarget.urls.length > 0 ? [...parsedTarget.urls] : [input.targetUrl];
    if (input.alternateUrls?.length) {
      candidateRawUrls.push(...input.alternateUrls);
    }

    const candidates: string[] = [];
    const seen = new Set<string>();
    for (const raw of candidateRawUrls) {
      try {
        const normalized = normalizeNodeHttpUrl(raw);
        if (!seen.has(normalized)) {
          seen.add(normalized);
          candidates.push(normalized);
        }
      } catch {
        // Ignore malformed secondary candidate; checked below
      }
    }
    if (candidates.length === 0) {
      throw new VaelError("VALIDATION_ERROR", `Invalid target Hub URL: '${input.targetUrl}'.`);
    }

    const effectiveHandoffCode = input.handoffCode?.trim() || parsedTarget.code || undefined;
    const effectiveAuthToken = input.targetAuthToken?.trim() || undefined;

    // 1. Probe target Hub candidates in parallel (encrypted-first, lowest-latency tie-breaker)
    const { winner } = await this.probeTargetHubCandidates(candidates);
    const reachableUrl = winner.url;
    const targetHealth = winner.health;

    // Refuse self-push (same persistent machine nodeId or same bound URL)
    const selfLocalId = cp.localNodeId;
    if (
      (selfLocalId && targetHealth.localNodeId && targetHealth.localNodeId === selfLocalId) ||
      (listen.boundUrl && normalizeNodeHttpUrl(listen.boundUrl) === reachableUrl)
    ) {
      throw new VaelError(
        "VALIDATION_ERROR",
        "Target Hub resolves to this same Hub instance. Enter the URL of the new Hub host instead.",
      );
    }

    // 2. Export a clean atomic snapshot of this Hub (without mutating live DB)
    const exported = exportHubBundle({
      dataDir: cp.dataDir,
      sqlite: cp.sqlite,
      allowActiveRuns: input.allowActiveRuns === true,
    });

    // 3. Push bundle directly server-to-server to the target Hub
    const headers: Record<string, string> = {
      "Content-Type": "application/octet-stream",
      Accept: "application/json",
    };
    if (effectiveHandoffCode) {
      headers["X-Vael-Handoff-Code"] = effectiveHandoffCode;
    }
    if (effectiveAuthToken) {
      headers.Authorization = `Bearer ${effectiveAuthToken}`;
    }

    const pushController = new AbortController();
    const pushTimer = setTimeout(() => pushController.abort(), HANDOFF_PUSH_TIMEOUT_MS);
    let importPayload: HubBundleImportResponse & { error?: { code?: string; message?: string } };
    let importStatus: number;
    try {
      const importUrl = `${reachableUrl}/api/system/hub-bundle/import?force=${input.force === false ? "0" : "1"}`;
      const res = await this.fetchFn(importUrl, {
        method: "POST",
        headers,
        body: new Uint8Array(exported.buffer),
        signal: pushController.signal,
      });
      importStatus = res.status;
      importPayload = (await res.json().catch(() => ({}))) as HubBundleImportResponse & {
        error?: { code?: string; message?: string };
      };
    } catch (err) {
      throw new VaelError(
        "NODE_OFFLINE",
        `Failed to upload Hub bundle to ${reachableUrl}: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      clearTimeout(pushTimer);
    }

    if (importStatus < 200 || importStatus >= 300) {
      const remoteMsg =
        importPayload.error?.message ?? `Target Hub rejected import (HTTP ${importStatus}).`;
      const code =
        importStatus === 401
          ? "UNAUTHORIZED"
          : importStatus === 409
            ? "CONFLICT"
            : importStatus === 400
              ? "VALIDATION_ERROR"
              : "INTERNAL_ERROR";
      throw new VaelError(code, remoteMsg);
    }

    const targetNodeId = importPayload.newMachineNodeId ?? targetHealth.localNodeId ?? null;
    const reattachCommand = buildNodeReattachCommand({
      hubUrl: reachableUrl,
      pairingCode: importPayload.reattachPairingCode,
      nodeId: importPayload.importedSourceNodeId,
      dataDir: cp.dataDir,
    });

    let migrated: HubMigrationState | null = null;
    if (input.markMigrated !== false) {
      migrated = {
        migratedToUrl: reachableUrl,
        targetNodeId,
        migratedAt: Date.now(),
        reattachPairingCode: importPayload.reattachPairingCode,
        reattachCodeExpiresAt: importPayload.reattachCodeExpiresAt,
      };
      writeHubMigrationState(cp.dataDir, migrated);
      this.migratedState = migrated;
      this.deps.onMigratedOut(migrated);
    }

    return {
      ok: true,
      targetUrl: reachableUrl,
      targetNodeId,
      importedSourceNodeId: importPayload.importedSourceNodeId ?? null,
      promotedExistingNode: Boolean(importPayload.promotedExistingNode),
      reattachPairingCode: importPayload.reattachPairingCode,
      reattachCodeExpiresAt: importPayload.reattachCodeExpiresAt,
      reattachCommand,
      tasksImported: importPayload.tasksImported,
      nodesImported: importPayload.nodesImported,
      reposImported: importPayload.reposImported,
      attachmentsRestored: importPayload.attachmentsRestored,
      reloaded: Boolean(importPayload.reloaded),
      restartRequired: Boolean(importPayload.restartRequired),
      migrated,
    };
  }

  clearMigratedState(): boolean {
    const hadState = this.migratedState !== null;
    const removed = clearHubMigrationState(this.deps.getControlPlane().dataDir);
    this.migratedState = null;
    this.deps.onClearedMigration();
    return hadState || removed;
  }
}
