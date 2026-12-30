import crypto from "node:crypto";
import os from "node:os";
import { constantTimeHexEquals, sha256Hex } from "@vael/node";
import type {
  ConnectNodeInput,
  ExchangeHubPairingCodeInput,
  ExchangeHubPairingCodeResult,
  HubPairingCodeRecord,
  NodeCapability,
  NodeConnectionMode,
  NodeDescriptor,
  NodeDrainRequest,
  NodeDrainResult,
  NodeExecutor,
  NodeManagedRunSummary,
  NodeProxyConfig,
  NodeProxyTestInput,
  NodeProxyTestResult,
  NodeRecord,
  NodeSelfUpdateRequest,
  NodeSelfUpdateResult,
  ProbeNodeEndpointResult,
  ProbeNodeEndpointsResponse,
  UpdateNodeInput,
  UpdateStrategy,
} from "@vael/shared";
import {
  assessTransportSecurity,
  BRAND,
  buildNodeProxyChildEnv,
  createPrefixedId,
  DEFAULT_MAX_PORT_SLOTS,
  generatePairingCode,
  mergeNodeProxyConfig,
  normalizeNodeHttpUrl,
  normalizePairingCode,
  parseStoredNodeProxyConfig,
  sanitizeProxyUrl,
  slugify,
  toPublicNodeProxyConfig,
  VaelError,
} from "@vael/shared";
import { and, asc, eq, inArray, isNull, lt } from "drizzle-orm";
import {
  artifacts,
  hubPairingCodes,
  nodeLinks,
  nodeRepos,
  nodes,
  outboxCommands,
  providerSessions,
  runs,
  taskRepos,
  tasks,
  vaelSettings,
} from "../db/index.js";
import { LIVE_RUN_STATUSES } from "../run-lifecycle.js";
import { ControlPlaneService } from "./base.js";
import { parseJsonArray } from "./support.js";

const HUB_INSTANCE_ID_KEY = "hub_instance_id";
const PAIR_EXCHANGE_TIMEOUT_MS = 15_000;
const ENDPOINT_PROBE_TIMEOUT_MS = 2_500;

function transportPreferenceRank(kind: ProbeNodeEndpointResult["transportKind"]): number {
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

export interface OutboundNodeLink {
  nodeId: string;
  endpointUrl: string;
  outboundToken: string;
}

export interface ConnectRemoteNodeResult {
  node: NodeRecord;
  endpointUrl: string;
  outboundToken: string;
}

export interface UnpairNodeResult {
  nodeId: string;
  connectionMode: NodeConnectionMode;
  endpointUrl: string | null;
  outboundToken: string | null;
  hardDeleted: boolean;
}

export class NodeRegistry extends ControlPlaneService {
  private readonly reattachGraceTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /** Cancels pending reattach grace timers and disposes all registered node executors (hub shutdown). */
  async dispose(): Promise<void> {
    for (const timer of this.reattachGraceTimers.values()) {
      clearTimeout(timer);
    }
    this.reattachGraceTimers.clear();
    const disposals: Promise<unknown>[] = [];
    for (const executor of this.ctx.executors.values()) {
      if (executor.dispose) {
        disposals.push(Promise.resolve(executor.dispose()));
      }
    }
    if (disposals.length > 0) {
      await Promise.allSettled(disposals);
    }
  }

  getOrCreateHubId(): string {
    const existing = this.ctx.db
      .select()
      .from(vaelSettings)
      .where(eq(vaelSettings.key, HUB_INSTANCE_ID_KEY))
      .get();
    if (existing?.valueJson) {
      try {
        const parsed = JSON.parse(existing.valueJson) as unknown;
        if (typeof parsed === "string" && parsed.trim()) {
          return parsed.trim();
        }
      } catch {
        // Fall through to regenerate
      }
    }
    const generated = `hub_${crypto.randomBytes(12).toString("hex")}`;
    const now = Date.now();
    this.ctx.db
      .insert(vaelSettings)
      .values({
        key: HUB_INSTANCE_ID_KEY,
        valueJson: JSON.stringify(generated),
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: vaelSettings.key,
        set: { valueJson: JSON.stringify(generated), updatedAt: now },
      })
      .run();
    return generated;
  }

  scheduleNodeReattachGrace(nodeId: string, reason: string): void {
    if (this.reattachGraceTimers.has(nodeId)) return;
    const timer = setTimeout(() => {
      this.reattachGraceTimers.delete(nodeId);
      // If node reconnected before grace expired, reattach already handled it
      if (this.ctx.executors.has(nodeId)) return;

      const undelivered = this.services.outbox.runIdsWithUndeliveredStart();
      const orphaned = this.ctx.db
        .select()
        .from(runs)
        .where(and(eq(runs.nodeId, nodeId), inArray(runs.status, [...LIVE_RUN_STATUSES])))
        .all()
        .filter((r) => !undelivered.has(r.id));
      for (const r of orphaned) {
        this.services.runRecovery.markRunInterrupted(
          r.id,
          reason,
          reason === "node_disconnected"
            ? "Execution node disconnected before completing — click Resume to continue."
            : "Execution node did not reconnect after restart — click Resume to continue.",
        );
      }
    }, this.ctx.reattachGraceMs);
    timer.unref();
    this.reattachGraceTimers.set(nodeId, timer);
  }

  private clearNodeReattachGrace(nodeId: string): void {
    const existing = this.reattachGraceTimers.get(nodeId);
    if (existing) {
      clearTimeout(existing);
      this.reattachGraceTimers.delete(nodeId);
    }
  }

  // --- Node & Agent Catalog Management ---

  registerNodeExecutor(
    executor: NodeExecutor,
    options?: {
      draining?: boolean;
      activeRuns?: NodeManagedRunSummary[];
      connectionMode?: NodeConnectionMode;
      endpointUrl?: string | null;
      preserveHubMetadata?: boolean;
    },
  ): NodeRecord {
    const desc = executor.descriptor;
    const now = Date.now();
    const nextStatus = options?.draining ? "draining" : "online";
    this.ctx.executors.set(desc.id, executor);
    this.clearNodeReattachGrace(desc.id);

    this.ctx.uow.run(() => {
      const existing = this.ctx.db.select().from(nodes).where(eq(nodes.id, desc.id)).get();
      const resolvedMode: NodeConnectionMode =
        desc.transport === "in_process"
          ? "in_process"
          : (options?.connectionMode ??
            (existing?.connectionMode as NodeConnectionMode | undefined) ??
            "node_outbound");
      const resolvedEndpointUrl =
        options?.endpointUrl !== undefined ? options.endpointUrl : (existing?.endpointUrl ?? null);
      const detectedSystemProxy =
        desc.detectedSystemProxy !== undefined
          ? sanitizeProxyUrl(desc.detectedSystemProxy).displayUrl
          : (existing?.detectedSystemProxy ?? null);

      if (existing) {
        const keepHubMeta = Boolean(options?.preserveHubMetadata && existing.removedAt === null);
        this.ctx.db
          .update(nodes)
          .set({
            name: keepHubMeta ? existing.name : this.resolveUniqueNodeName(desc.name, desc.id),
            transport: desc.transport,
            connectionMode: resolvedMode,
            endpointUrl: resolvedEndpointUrl,
            lastError: null,
            removedAt: null,
            os: desc.os,
            arch: desc.arch,
            sshHost: keepHubMeta ? existing.sshHost : desc.sshHost,
            tagsJson: keepHubMeta ? existing.tagsJson : JSON.stringify(desc.tags),
            agentsJson: JSON.stringify(desc.agents),
            maxConcurrency: desc.maxConcurrency,
            status: nextStatus,
            appVersion: desc.appVersion ?? existing.appVersion ?? null,
            protocolVersion: desc.protocolVersion ?? existing.protocolVersion ?? null,
            capabilitiesJson: JSON.stringify(desc.capabilities ?? []),
            updateStrategy: desc.updateStrategy ?? existing.updateStrategy ?? "manual",
            detectedSystemProxy,
            lastHeartbeatAt: now,
            updatedAt: now,
          })
          .where(eq(nodes.id, desc.id))
          .run();
      } else {
        const uniqueName = this.resolveUniqueNodeName(desc.name, desc.id);
        this.ctx.db
          .insert(nodes)
          .values({
            id: desc.id,
            name: uniqueName,
            transport: desc.transport,
            connectionMode: resolvedMode,
            endpointUrl: resolvedEndpointUrl,
            lastError: null,
            removedAt: null,
            os: desc.os,
            arch: desc.arch,
            sshHost: desc.sshHost,
            tagsJson: JSON.stringify(desc.tags),
            agentsJson: JSON.stringify(desc.agents),
            maxConcurrency: desc.maxConcurrency,
            status: nextStatus,
            appVersion: desc.appVersion ?? null,
            protocolVersion: desc.protocolVersion ?? null,
            capabilitiesJson: JSON.stringify(desc.capabilities ?? []),
            updateStrategy: desc.updateStrategy ?? "manual",
            proxyConfigJson: "{}",
            detectedSystemProxy,
            lastHeartbeatAt: now,
            createdAt: now,
            updatedAt: now,
          })
          .run();
      }

      const insertSlot = this.ctx.sqlite.prepare(
        `INSERT OR IGNORE INTO port_slots (node_id, slot_id, task_id, leased_at) VALUES (?, ?, NULL, NULL)`,
      );
      for (let slot = 1; slot <= DEFAULT_MAX_PORT_SLOTS; slot += 1) {
        insertSlot.run(desc.id, slot);
      }

      this.ctx.insertEventInTx({
        nodeId: desc.id,
        type: nextStatus === "draining" ? "node.draining" : "node.online",
        payload: {
          nodeId: desc.id,
          name: desc.name,
          transport: desc.transport,
          appVersion: desc.appVersion ?? null,
          protocolVersion: desc.protocolVersion ?? null,
        },
        now,
      });
    });

    return this.getNode(desc.id);
  }

  markNodeIncompatible(
    desc: NodeDescriptor,
    reason: string,
    options?: {
      connectionMode?: NodeConnectionMode;
      endpointUrl?: string | null;
    },
  ): NodeRecord {
    const now = Date.now();
    this.ctx.executors.delete(desc.id);
    this.clearNodeReattachGrace(desc.id);

    this.ctx.uow.run(() => {
      const existing = this.ctx.db.select().from(nodes).where(eq(nodes.id, desc.id)).get();
      const resolvedMode: NodeConnectionMode =
        options?.connectionMode ??
        (existing?.connectionMode as NodeConnectionMode | undefined) ??
        "node_outbound";
      const resolvedEndpointUrl =
        options?.endpointUrl !== undefined ? options.endpointUrl : (existing?.endpointUrl ?? null);

      if (existing) {
        this.ctx.db
          .update(nodes)
          .set({
            status: "incompatible",
            lastError: reason,
            removedAt: null,
            appVersion: desc.appVersion ?? existing.appVersion ?? null,
            protocolVersion: desc.protocolVersion ?? existing.protocolVersion ?? null,
            capabilitiesJson: JSON.stringify(desc.capabilities ?? []),
            updateStrategy: desc.updateStrategy ?? existing.updateStrategy ?? "manual",
            updatedAt: now,
          })
          .where(eq(nodes.id, desc.id))
          .run();
      } else {
        const uniqueName = this.resolveUniqueNodeName(desc.name, desc.id);
        this.ctx.db
          .insert(nodes)
          .values({
            id: desc.id,
            name: uniqueName,
            transport: desc.transport,
            connectionMode: resolvedMode,
            endpointUrl: resolvedEndpointUrl,
            lastError: reason,
            removedAt: null,
            os: desc.os,
            arch: desc.arch,
            sshHost: desc.sshHost,
            tagsJson: JSON.stringify(desc.tags),
            agentsJson: JSON.stringify(desc.agents),
            maxConcurrency: desc.maxConcurrency,
            status: "incompatible",
            appVersion: desc.appVersion ?? null,
            protocolVersion: desc.protocolVersion ?? null,
            capabilitiesJson: JSON.stringify(desc.capabilities ?? []),
            updateStrategy: desc.updateStrategy ?? "manual",
            lastHeartbeatAt: null,
            createdAt: now,
            updatedAt: now,
          })
          .run();
      }

      this.ctx.insertEventInTx({
        nodeId: desc.id,
        type: "node.incompatible",
        payload: {
          nodeId: desc.id,
          reason,
          appVersion: desc.appVersion ?? null,
          protocolVersion: desc.protocolVersion ?? null,
        },
        now,
      });
    });

    return this.getNode(desc.id);
  }

  hasNodeCapability(nodeId: string, capability: NodeCapability | string): boolean {
    const node = this.ctx.db
      .select()
      .from(nodes)
      .where(and(eq(nodes.id, nodeId), isNull(nodes.removedAt)))
      .get();
    if (!node) return false;
    return parseJsonArray(node.capabilitiesJson).includes(capability);
  }

  assertNodeCapability(
    nodeId: string,
    capability: NodeCapability | string,
    featureLabel: string,
  ): void {
    const node = this.getNode(nodeId);
    if (!node.capabilities.includes(capability)) {
      throw new VaelError(
        "CAPABILITY_UNSUPPORTED",
        `${node.name} does not support ${featureLabel} (missing capability '${capability}'). Update this machine to enable it.`,
        { nodeId, capability },
      );
    }
  }

  async updateRemoteNode(
    nodeId: string,
    input: NodeSelfUpdateRequest,
  ): Promise<NodeSelfUpdateResult> {
    const node = this.getNode(nodeId);
    const executor = this.getOnlineExecutor(nodeId);
    if (node.transport === "in_process" || node.connectionMode === "in_process") {
      return {
        ok: false,
        status: "unsupported",
        currentVersion: node.appVersion ?? "0.1.0",
        targetVersion: input.targetVersion,
        activeRuns: 0,
        message: "Local host updates together with the hub.",
      };
    }
    this.assertNodeCapability(nodeId, "node.self_update.v1", "remote self-update");
    if (!executor.selfUpdate) {
      throw new VaelError(
        "CAPABILITY_UNSUPPORTED",
        `${node.name} does not support remote self-update.`,
        { nodeId, capability: "node.self_update.v1" },
      );
    }
    const effectiveInput: NodeSelfUpdateRequest = {
      ...input,
      ...(input.proxy
        ? { proxy: input.proxy }
        : node.capabilities.includes("node.proxy.v1")
          ? { proxy: this.getNodeProxyConfig(nodeId) }
          : {}),
    };
    const result = await executor.selfUpdate(effectiveInput);
    if (result.status === "draining") {
      this.setNodeDraining(nodeId);
    }
    return result;
  }

  /**
   * Server-initiated pairing (T3-style): dials `<url>/pair/exchange` on a listening `vael-node`,
   * exchanges the one-time pairing code for a per-node token, and persists the link atomically.
   */
  /**
   * Probes one or more candidate `vael-node` URLs in parallel via `GET /health`
   * and selects the best reachable route (preferring encrypted transports, then lowest latency).
   */
  async probeNodeEndpoints(
    rawUrls: readonly string[],
    options?: { timeoutMs?: number },
  ): Promise<ProbeNodeEndpointsResponse> {
    const normalizedUrls: string[] = [];
    const seen = new Set<string>();
    for (const raw of rawUrls) {
      try {
        const normalized = normalizeNodeHttpUrl(raw);
        if (!seen.has(normalized)) {
          seen.add(normalized);
          normalizedUrls.push(normalized);
        }
      } catch {
        // Skip invalid URL entries; validated if list ends up empty
      }
    }
    if (normalizedUrls.length === 0) {
      throw new VaelError("VALIDATION_ERROR", "At least one valid machine URL is required");
    }

    const timeoutMs = Math.max(
      300,
      Math.min(10_000, options?.timeoutMs ?? ENDPOINT_PROBE_TIMEOUT_MS),
    );

    const results = await Promise.all(
      normalizedUrls.map(async (url): Promise<ProbeNodeEndpointResult> => {
        const security = assessTransportSecurity(url);
        const startedAt = Date.now();
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        timer.unref();
        try {
          const res = await fetch(`${url}/health`, {
            method: "GET",
            headers: { Accept: "application/json" },
            signal: controller.signal,
          });
          const latencyMs = Math.max(0, Date.now() - startedAt);
          if (!res.ok) {
            return {
              url,
              reachable: false,
              latencyMs: null,
              nodeId: null,
              appVersion: null,
              paired: null,
              transportKind: security?.kind ?? null,
              encrypted: Boolean(security?.encrypted),
              error: `HTTP ${res.status}`,
            };
          }
          const payload = (await res.json().catch(() => null)) as {
            ok?: boolean;
            mode?: string;
            nodeId?: string;
            appVersion?: string | null;
            paired?: boolean;
          } | null;
          if (payload?.ok !== true || payload.mode !== "node_server" || !payload.nodeId) {
            return {
              url,
              reachable: false,
              latencyMs: null,
              nodeId: null,
              appVersion: null,
              paired: null,
              transportKind: security?.kind ?? null,
              encrypted: Boolean(security?.encrypted),
              error: "Not a pairable node server",
            };
          }
          return {
            url,
            reachable: true,
            latencyMs,
            nodeId: payload.nodeId,
            appVersion: typeof payload.appVersion === "string" ? payload.appVersion : null,
            paired: typeof payload.paired === "boolean" ? payload.paired : null,
            transportKind: security?.kind ?? null,
            encrypted: Boolean(security?.encrypted),
            error: null,
          };
        } catch (err) {
          const msg =
            err instanceof Error && err.name === "AbortError"
              ? "Timed out"
              : err instanceof Error
                ? err.message
                : String(err);
          return {
            url,
            reachable: false,
            latencyMs: null,
            nodeId: null,
            appVersion: null,
            paired: null,
            transportKind: security?.kind ?? null,
            encrypted: Boolean(security?.encrypted),
            error: msg,
          };
        } finally {
          clearTimeout(timer);
        }
      }),
    );

    const reachable = results.filter((r) => r.reachable);
    reachable.sort((a, b) => {
      const rankDiff =
        transportPreferenceRank(a.transportKind) - transportPreferenceRank(b.transportKind);
      if (rankDiff !== 0) return rankDiff;
      return (a.latencyMs ?? Number.MAX_SAFE_INTEGER) - (b.latencyMs ?? Number.MAX_SAFE_INTEGER);
    });

    return {
      recommendedUrl: reachable[0]?.url ?? null,
      results,
    };
  }

  async connectRemoteNode(input: ConnectNodeInput): Promise<ConnectRemoteNodeResult> {
    let primaryUrl: string;
    try {
      primaryUrl = normalizeNodeHttpUrl(input.url);
    } catch (err) {
      throw new VaelError(
        "VALIDATION_ERROR",
        err instanceof Error ? err.message : "Invalid machine URL",
      );
    }

    const normalizedCode = normalizePairingCode(input.pairingCode);
    if (!normalizedCode) {
      throw new VaelError(
        "VALIDATION_ERROR",
        "Pairing code must be 12 characters (for example ABCD-EFGH-JKLM).",
      );
    }

    const candidateUrls: string[] = [primaryUrl];
    const seenCandidates = new Set<string>([primaryUrl]);
    for (const alt of input.alternateUrls ?? []) {
      try {
        const normAlt = normalizeNodeHttpUrl(alt);
        if (!seenCandidates.has(normAlt)) {
          seenCandidates.add(normAlt);
          candidateUrls.push(normAlt);
        }
      } catch {
        // Ignore malformed alternate candidate
      }
    }

    let endpointUrl = primaryUrl;
    if (candidateUrls.length > 1) {
      const probed = await this.probeNodeEndpoints(candidateUrls);
      if (probed.recommendedUrl) {
        endpointUrl = probed.recommendedUrl;
      } else {
        const tried = candidateUrls.join(", ");
        throw new VaelError(
          "NODE_OFFLINE",
          `Could not reach machine across ${candidateUrls.length} candidate addresses (${tried}). Verify 'vael node serve' is running and reachable from this hub.`,
          { endpointUrl: primaryUrl, candidateUrls },
        );
      }
    }

    const hubId = this.getOrCreateHubId();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PAIR_EXCHANGE_TIMEOUT_MS);
    timer.unref();

    let res: Response;
    try {
      res = await fetch(`${endpointUrl}/pair/exchange`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          pairingCode: normalizedCode,
          hubId,
          hubLabel: os.hostname(),
        }),
        signal: controller.signal,
      });
    } catch (err) {
      const detail =
        err instanceof Error && err.name === "AbortError"
          ? `timed out after ${PAIR_EXCHANGE_TIMEOUT_MS / 1000}s`
          : err instanceof Error
            ? err.message
            : String(err);
      throw new VaelError(
        "NODE_OFFLINE",
        `Could not reach machine at ${endpointUrl} (${detail}). Verify 'vael node serve' is running and reachable from this hub.`,
        { endpointUrl },
      );
    } finally {
      clearTimeout(timer);
    }

    const payload = (await res.json().catch(() => ({}))) as {
      nodeId?: string;
      descriptor?: NodeDescriptor;
      nodeToken?: string;
      error?: { code?: string; message?: string };
    };

    if (!res.ok) {
      const msg = payload.error?.message ?? `Machine rejected pairing (HTTP ${res.status})`;
      if (res.status === 401) {
        throw new VaelError("UNAUTHORIZED", msg, { endpointUrl, status: res.status });
      }
      if (res.status === 409) {
        throw new VaelError("CONFLICT", msg, { endpointUrl, status: res.status });
      }
      throw new VaelError("VALIDATION_ERROR", msg, { endpointUrl, status: res.status });
    }

    if (!payload.nodeId || !payload.descriptor || !payload.nodeToken) {
      throw new VaelError(
        "INTERNAL_ERROR",
        `Machine at ${endpointUrl} returned an incomplete pairing response`,
      );
    }

    const desc = payload.descriptor;
    const nodeId = payload.nodeId;
    const outboundToken = payload.nodeToken;
    const desiredName = input.name?.trim() || desc.name || nodeId;
    const desiredTags =
      input.tags && input.tags.length > 0 ? input.tags : desc.tags.length > 0 ? desc.tags : [];
    const desiredSshHost = input.sshHost !== undefined ? input.sshHost : desc.sshHost;
    const now = Date.now();

    this.ctx.uow.run(() => {
      const existing = this.ctx.db.select().from(nodes).where(eq(nodes.id, nodeId)).get();
      const uniqueName = input.name?.trim()
        ? this.assertOrUseExplicitNodeName(desiredName, nodeId)
        : this.resolveUniqueNodeName(desiredName, nodeId);

      if (existing) {
        this.ctx.db
          .update(nodes)
          .set({
            name: uniqueName,
            transport: "ws",
            connectionMode: "hub_outbound",
            endpointUrl,
            lastError: null,
            removedAt: null,
            os: desc.os,
            arch: desc.arch,
            sshHost: desiredSshHost ?? null,
            tagsJson: JSON.stringify(desiredTags),
            agentsJson: JSON.stringify(desc.agents),
            maxConcurrency: desc.maxConcurrency,
            status: "offline",
            appVersion: desc.appVersion ?? existing.appVersion ?? null,
            protocolVersion: desc.protocolVersion ?? existing.protocolVersion ?? null,
            capabilitiesJson: JSON.stringify(desc.capabilities ?? []),
            updateStrategy: desc.updateStrategy ?? existing.updateStrategy ?? "manual",
            updatedAt: now,
          })
          .where(eq(nodes.id, nodeId))
          .run();
      } else {
        this.ctx.db
          .insert(nodes)
          .values({
            id: nodeId,
            name: uniqueName,
            transport: "ws",
            connectionMode: "hub_outbound",
            endpointUrl,
            lastError: null,
            removedAt: null,
            os: desc.os,
            arch: desc.arch,
            sshHost: desiredSshHost ?? null,
            tagsJson: JSON.stringify(desiredTags),
            agentsJson: JSON.stringify(desc.agents),
            maxConcurrency: desc.maxConcurrency,
            status: "offline",
            appVersion: desc.appVersion ?? null,
            protocolVersion: desc.protocolVersion ?? null,
            capabilitiesJson: JSON.stringify(desc.capabilities ?? []),
            updateStrategy: desc.updateStrategy ?? "manual",
            lastHeartbeatAt: null,
            createdAt: now,
            updatedAt: now,
          })
          .run();
      }

      this.ctx.db
        .insert(nodeLinks)
        .values({
          nodeId,
          endpointUrl,
          outboundToken,
          inboundTokenHash: null,
          pairedAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: nodeLinks.nodeId,
          set: {
            endpointUrl,
            outboundToken,
            inboundTokenHash: null,
            pairedAt: now,
            updatedAt: now,
          },
        })
        .run();

      const insertSlot = this.ctx.sqlite.prepare(
        `INSERT OR IGNORE INTO port_slots (node_id, slot_id, task_id, leased_at) VALUES (?, ?, NULL, NULL)`,
      );
      for (let slot = 1; slot <= DEFAULT_MAX_PORT_SLOTS; slot += 1) {
        insertSlot.run(nodeId, slot);
      }

      this.ctx.insertEventInTx({
        nodeId,
        type: "node.paired",
        payload: { nodeId, name: uniqueName, connectionMode: "hub_outbound", endpointUrl },
        now,
      });
    });

    return {
      node: this.getNode(nodeId),
      endpointUrl,
      outboundToken,
    };
  }

  updateNode(
    nodeId: string,
    input: UpdateNodeInput,
  ): { node: NodeRecord; endpointChanged: boolean } {
    const now = Date.now();
    let endpointChanged = false;

    this.ctx.uow.run(() => {
      const existing = this.ctx.db
        .select()
        .from(nodes)
        .where(and(eq(nodes.id, nodeId), isNull(nodes.removedAt)))
        .get();
      if (!existing) {
        throw new VaelError("NOT_FOUND", `Node '${nodeId}' not found`);
      }

      let nextEndpoint = existing.endpointUrl;
      if (input.endpointUrl !== undefined) {
        if (existing.connectionMode !== "hub_outbound") {
          throw new VaelError(
            "VALIDATION_ERROR",
            "Only direct-link (hub_outbound) machines have a configurable endpoint URL",
          );
        }
        try {
          nextEndpoint = normalizeNodeHttpUrl(input.endpointUrl);
        } catch (err) {
          throw new VaelError(
            "VALIDATION_ERROR",
            err instanceof Error ? err.message : "Invalid endpoint URL",
          );
        }
        endpointChanged = nextEndpoint !== existing.endpointUrl;
      }

      const nextName =
        input.name !== undefined
          ? this.assertOrUseExplicitNodeName(input.name.trim(), nodeId)
          : existing.name;
      const nextTagsJson =
        input.tags !== undefined ? JSON.stringify(input.tags) : existing.tagsJson;
      const nextSshHost = input.sshHost !== undefined ? input.sshHost : existing.sshHost;
      let nextProxyConfigJson = existing.proxyConfigJson;
      if (input.proxy !== undefined) {
        try {
          const existingProxy = parseStoredNodeProxyConfig(existing.proxyConfigJson);
          const mergedProxy = mergeNodeProxyConfig(existingProxy, input.proxy);
          nextProxyConfigJson = JSON.stringify(mergedProxy);
        } catch (err) {
          throw new VaelError(
            "VALIDATION_ERROR",
            err instanceof Error ? err.message : "Invalid proxy configuration",
          );
        }
      }

      this.ctx.db
        .update(nodes)
        .set({
          name: nextName,
          tagsJson: nextTagsJson,
          sshHost: nextSshHost,
          endpointUrl: nextEndpoint,
          proxyConfigJson: nextProxyConfigJson,
          ...(endpointChanged ? { lastError: null } : {}),
          updatedAt: now,
        })
        .where(eq(nodes.id, nodeId))
        .run();

      if (endpointChanged && nextEndpoint) {
        this.ctx.db
          .update(nodeLinks)
          .set({ endpointUrl: nextEndpoint, updatedAt: now })
          .where(eq(nodeLinks.nodeId, nodeId))
          .run();
      }

      this.ctx.insertEventInTx({
        nodeId,
        type: "node.updated",
        payload: { nodeId, name: nextName },
        now,
      });
    });

    return { node: this.getNode(nodeId), endpointChanged };
  }

  /**
   * Unpairs and removes a remote machine from the hub. Credentials are always revoked immediately;
   * if historical runs still reference the node, the row is soft-removed so task history remains intact.
   */
  unpairNode(nodeId: string): UnpairNodeResult {
    const now = Date.now();
    let result: UnpairNodeResult | null = null;

    this.ctx.uow.run((tx) => {
      const existing = this.ctx.db
        .select()
        .from(nodes)
        .where(and(eq(nodes.id, nodeId), isNull(nodes.removedAt)))
        .get();
      if (!existing) {
        throw new VaelError("NOT_FOUND", `Node '${nodeId}' not found`);
      }
      if (existing.transport === "in_process" || existing.connectionMode === "in_process") {
        throw new VaelError("VALIDATION_ERROR", "The built-in local host cannot be removed");
      }

      const activeRuns = this.ctx.db
        .select({ id: runs.id })
        .from(runs)
        .where(and(eq(runs.nodeId, nodeId), inArray(runs.status, [...LIVE_RUN_STATUSES])))
        .all();
      if (activeRuns.length > 0) {
        throw new VaelError(
          "CONFLICT",
          `Machine '${existing.name}' still has ${activeRuns.length} active run(s). Drain or finish them before unpairing.`,
          { nodeId, activeRuns: activeRuns.length },
        );
      }

      const link = this.ctx.db.select().from(nodeLinks).where(eq(nodeLinks.nodeId, nodeId)).get();

      // Clear preferred node references on tasks and delete credentials/outbox/repo mappings
      this.ctx.db
        .update(tasks)
        .set({ preferredNodeId: null })
        .where(eq(tasks.preferredNodeId, nodeId))
        .run();
      this.ctx.db.delete(nodeLinks).where(eq(nodeLinks.nodeId, nodeId)).run();
      this.ctx.db.delete(nodeRepos).where(eq(nodeRepos.nodeId, nodeId)).run();
      this.ctx.db.delete(outboxCommands).where(eq(outboxCommands.nodeId, nodeId)).run();

      const hasHistory = Boolean(
        this.ctx.db.select({ id: runs.id }).from(runs).where(eq(runs.nodeId, nodeId)).get() ||
          this.ctx.db
            .select({ id: taskRepos.id })
            .from(taskRepos)
            .where(eq(taskRepos.nodeId, nodeId))
            .get() ||
          this.ctx.db
            .select({ id: providerSessions.id })
            .from(providerSessions)
            .where(eq(providerSessions.nodeId, nodeId))
            .get() ||
          this.ctx.db
            .select({ id: artifacts.id })
            .from(artifacts)
            .where(eq(artifacts.nodeId, nodeId))
            .get(),
      );

      if (hasHistory) {
        // Soft-remove so FK provenance stays valid while freeing the original unique name
        const retiredName = `${existing.name} (removed ${now.toString(36)})`;
        this.ctx.db
          .update(nodes)
          .set({
            name: retiredName,
            status: "offline",
            endpointUrl: null,
            lastError: null,
            removedAt: now,
            updatedAt: now,
          })
          .where(eq(nodes.id, nodeId))
          .run();
      } else {
        this.ctx.db.delete(nodes).where(eq(nodes.id, nodeId)).run();
      }

      this.ctx.insertEventInTx({
        nodeId: hasHistory ? nodeId : null,
        type: "node.removed",
        payload: { nodeId, name: existing.name },
        now,
      });

      tx.afterCommit(() => {
        this.clearNodeReattachGrace(nodeId);
        this.ctx.executors.delete(nodeId);
      });

      result = {
        nodeId,
        connectionMode: existing.connectionMode as NodeConnectionMode,
        endpointUrl: link?.endpointUrl ?? existing.endpointUrl ?? null,
        outboundToken: link?.outboundToken ?? null,
        hardDeleted: !hasHistory,
      };
    });

    if (!result) {
      throw new VaelError("INTERNAL_ERROR", "Failed to unpair node");
    }
    return result;
  }

  /**
   * Issues a short-lived, single-use Hub pairing code for NAT-traversing `vael node join --code`.
   */
  issueHubPairingCode(ttlSeconds = 600): HubPairingCodeRecord {
    const now = Date.now();
    const clampedTtl = Math.max(60, Math.min(3600, Math.floor(ttlSeconds)));
    const expiresAt = now + clampedTtl * 1000;
    const id = createPrefixedId("pair");
    const code = generatePairingCode();
    const codeHash = sha256Hex(code);

    this.ctx.uow.run(() => {
      // Prune expired codes to keep table tidy
      this.ctx.db.delete(hubPairingCodes).where(lt(hubPairingCodes.expiresAt, now)).run();
      this.ctx.db
        .insert(hubPairingCodes)
        .values({
          id,
          codeHash,
          expiresAt,
          usedAt: null,
          createdAt: now,
        })
        .run();
    });

    return { id, code, expiresAt, createdAt: now };
  }

  /**
   * Consumes a single-use Hub pairing code and issues a scoped per-node bearer token for `/ws/node`.
   */
  exchangeHubPairingCode(input: ExchangeHubPairingCodeInput): ExchangeHubPairingCodeResult {
    const normalizedCode = normalizePairingCode(input.pairingCode);
    if (!normalizedCode) {
      throw new VaelError("UNAUTHORIZED", "Invalid pairing code format");
    }

    const codeHash = sha256Hex(normalizedCode);
    const now = Date.now();
    const nodeToken = `vnt_${crypto.randomBytes(32).toString("hex")}`;
    const inboundTokenHash = sha256Hex(nodeToken);
    const desiredName = input.name?.trim() || "remote-node";
    const resolvedNodeId = input.nodeId?.trim() || `node_${slugify(desiredName)}`;

    this.ctx.uow.run(() => {
      const codeRow = this.ctx.db
        .select()
        .from(hubPairingCodes)
        .where(eq(hubPairingCodes.codeHash, codeHash))
        .get();

      if (!codeRow || codeRow.usedAt !== null || codeRow.expiresAt <= now) {
        throw new VaelError(
          "UNAUTHORIZED",
          `Pairing code is invalid or expired. Generate a new code from ${BRAND.name} Hub Machines settings.`,
          undefined,
          { key: "errors.pairing.expired" },
        );
      }

      const markUsed = this.ctx.db
        .update(hubPairingCodes)
        .set({ usedAt: now })
        .where(and(eq(hubPairingCodes.id, codeRow.id), isNull(hubPairingCodes.usedAt)))
        .run();
      if (markUsed.changes !== 1) {
        throw new VaelError("UNAUTHORIZED", "Pairing code has already been used");
      }

      const existing = this.ctx.db.select().from(nodes).where(eq(nodes.id, resolvedNodeId)).get();
      if (!existing) {
        const uniqueName = this.resolveUniqueNodeName(desiredName, resolvedNodeId);
        this.ctx.db
          .insert(nodes)
          .values({
            id: resolvedNodeId,
            name: uniqueName,
            transport: "ws",
            connectionMode: "node_outbound",
            endpointUrl: null,
            lastError: null,
            removedAt: null,
            os: "unknown",
            arch: "unknown",
            sshHost: null,
            tagsJson: "[]",
            agentsJson: "[]",
            maxConcurrency: 6,
            status: "offline",
            lastHeartbeatAt: null,
            createdAt: now,
            updatedAt: now,
          })
          .run();
      } else {
        this.ctx.db
          .update(nodes)
          .set({
            connectionMode: "node_outbound",
            removedAt: null,
            lastError: null,
            updatedAt: now,
          })
          .where(eq(nodes.id, resolvedNodeId))
          .run();
      }

      this.ctx.db
        .insert(nodeLinks)
        .values({
          nodeId: resolvedNodeId,
          endpointUrl: null,
          outboundToken: null,
          inboundTokenHash,
          pairedAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: nodeLinks.nodeId,
          set: {
            endpointUrl: null,
            outboundToken: null,
            inboundTokenHash,
            pairedAt: now,
            updatedAt: now,
          },
        })
        .run();

      const insertSlot = this.ctx.sqlite.prepare(
        `INSERT OR IGNORE INTO port_slots (node_id, slot_id, task_id, leased_at) VALUES (?, ?, NULL, NULL)`,
      );
      for (let slot = 1; slot <= DEFAULT_MAX_PORT_SLOTS; slot += 1) {
        insertSlot.run(resolvedNodeId, slot);
      }

      this.ctx.insertEventInTx({
        nodeId: resolvedNodeId,
        type: "node.paired",
        payload: { nodeId: resolvedNodeId, connectionMode: "node_outbound" },
        now,
      });
    });

    return {
      nodeId: resolvedNodeId,
      nodeToken,
      hubWsPath: "/ws/node",
    };
  }

  /**
   * Verifies a per-node inbound bearer token on `/ws/node`. Returns the bound `nodeId` or `null`.
   */
  authenticateInboundNodeToken(token: string | null | undefined): string | null {
    const trimmed = token?.trim();
    if (!trimmed) return null;
    const candidateHash = sha256Hex(trimmed);
    const link = this.ctx.db
      .select({
        nodeId: nodeLinks.nodeId,
        inboundTokenHash: nodeLinks.inboundTokenHash,
        removedAt: nodes.removedAt,
      })
      .from(nodeLinks)
      .innerJoin(nodes, eq(nodeLinks.nodeId, nodes.id))
      .where(and(eq(nodeLinks.inboundTokenHash, candidateHash), isNull(nodes.removedAt)))
      .get();
    if (!link?.inboundTokenHash) return null;
    if (!constantTimeHexEquals(candidateHash, link.inboundTokenHash)) return null;
    return link.nodeId;
  }

  listOutboundNodeLinks(): OutboundNodeLink[] {
    const rows = this.ctx.db
      .select({
        nodeId: nodeLinks.nodeId,
        endpointUrl: nodeLinks.endpointUrl,
        outboundToken: nodeLinks.outboundToken,
      })
      .from(nodeLinks)
      .innerJoin(nodes, eq(nodeLinks.nodeId, nodes.id))
      .where(and(eq(nodes.connectionMode, "hub_outbound"), isNull(nodes.removedAt)))
      .all();

    return rows
      .filter((r): r is { nodeId: string; endpointUrl: string; outboundToken: string } =>
        Boolean(r.endpointUrl && r.outboundToken),
      )
      .map((r) => ({
        nodeId: r.nodeId,
        endpointUrl: r.endpointUrl,
        outboundToken: r.outboundToken,
      }));
  }

  getOutboundNodeLink(nodeId: string): OutboundNodeLink | null {
    const row = this.ctx.db
      .select({
        nodeId: nodeLinks.nodeId,
        endpointUrl: nodeLinks.endpointUrl,
        outboundToken: nodeLinks.outboundToken,
      })
      .from(nodeLinks)
      .innerJoin(nodes, eq(nodeLinks.nodeId, nodes.id))
      .where(
        and(
          eq(nodeLinks.nodeId, nodeId),
          eq(nodes.connectionMode, "hub_outbound"),
          isNull(nodes.removedAt),
        ),
      )
      .get();
    if (!row?.endpointUrl || !row.outboundToken) return null;
    return {
      nodeId: row.nodeId,
      endpointUrl: row.endpointUrl,
      outboundToken: row.outboundToken,
    };
  }

  setNodeLastError(nodeId: string, errorMessage: string | null): void {
    const now = Date.now();
    this.ctx.uow.run(() => {
      const existing = this.ctx.db
        .select({ id: nodes.id, lastError: nodes.lastError })
        .from(nodes)
        .where(and(eq(nodes.id, nodeId), isNull(nodes.removedAt)))
        .get();
      if (!existing || existing.lastError === errorMessage) return;
      this.ctx.db
        .update(nodes)
        .set({ lastError: errorMessage, updatedAt: now })
        .where(eq(nodes.id, nodeId))
        .run();
      this.ctx.insertEventInTx({
        nodeId,
        type: "node.updated",
        payload: { nodeId, lastError: errorMessage },
        now,
      });
    });
  }

  setNodeDraining(nodeId: string): NodeRecord {
    const now = Date.now();
    this.ctx.uow.run(() => {
      const existing = this.ctx.db.select().from(nodes).where(eq(nodes.id, nodeId)).get();
      if (!existing) {
        throw new VaelError("NOT_FOUND", `Node '${nodeId}' not found`);
      }
      this.ctx.db
        .update(nodes)
        .set({ status: "draining", updatedAt: now })
        .where(eq(nodes.id, nodeId))
        .run();
      this.ctx.insertEventInTx({
        nodeId,
        type: "node.draining",
        payload: { nodeId },
        now,
      });
    });
    return this.getNode(nodeId);
  }

  setNodeOnline(nodeId: string): NodeRecord {
    const now = Date.now();
    this.ctx.uow.run(() => {
      const existing = this.ctx.db.select().from(nodes).where(eq(nodes.id, nodeId)).get();
      if (!existing) {
        throw new VaelError("NOT_FOUND", `Node '${nodeId}' not found`);
      }
      if (existing.status === "online") {
        return;
      }
      this.ctx.db
        .update(nodes)
        .set({ status: "online", updatedAt: now })
        .where(eq(nodes.id, nodeId))
        .run();
      this.ctx.insertEventInTx({
        nodeId,
        type: "node.online",
        payload: { nodeId },
        now,
      });
    });
    return this.getNode(nodeId);
  }

  async drainNode(nodeId: string, input?: NodeDrainRequest): Promise<NodeDrainResult> {
    const executor = this.ctx.executors.get(nodeId);
    if (!executor) {
      throw new VaelError("NODE_OFFLINE", `Node '${nodeId}' is offline`, { nodeId });
    }
    this.setNodeDraining(nodeId);
    if (executor.drain) {
      return await executor.drain(input);
    }
    const activeRunsRow = this.ctx.sqlite
      .prepare(
        "SELECT COUNT(*) as cnt FROM runs WHERE node_id = ? AND status IN ('queued', 'starting', 'running')",
      )
      .get(nodeId) as { cnt: number } | undefined;
    return {
      draining: true,
      activeRuns: activeRunsRow?.cnt ?? 0,
      exiting: false,
    };
  }

  touchNodeHeartbeat(nodeId: string): void {
    const now = Date.now();
    this.ctx.db
      .update(nodes)
      .set({ lastHeartbeatAt: now, updatedAt: now })
      .where(eq(nodes.id, nodeId))
      .run();
  }

  isCurrentExecutor(nodeId: string, executor: NodeExecutor): boolean {
    return this.ctx.executors.get(nodeId) === executor;
  }

  setNodeOffline(nodeId: string): NodeRecord {
    const now = Date.now();
    this.ctx.uow.run((tx) => {
      const existing = this.ctx.db.select().from(nodes).where(eq(nodes.id, nodeId)).get();
      if (!existing) {
        throw new VaelError("NOT_FOUND", `Node '${nodeId}' not found`);
      }
      this.ctx.db
        .update(nodes)
        .set({ status: "offline", updatedAt: now })
        .where(eq(nodes.id, nodeId))
        .run();
      this.ctx.insertEventInTx({
        nodeId,
        type: "node.offline",
        payload: { nodeId },
        now,
      });
      tx.afterCommit(() => this.ctx.executors.delete(nodeId));
    });

    // Give disconnected WS nodes a grace window to reconnect and reattach active runs
    const activeOnNode = this.ctx.db
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.nodeId, nodeId), inArray(runs.status, [...LIVE_RUN_STATUSES])))
      .all();
    if (activeOnNode.length > 0) {
      this.scheduleNodeReattachGrace(nodeId, "node_disconnected");
    }

    return this.getNode(nodeId);
  }

  getNode(nodeId: string): NodeRecord {
    const row = this.ctx.db
      .select()
      .from(nodes)
      .where(and(eq(nodes.id, nodeId), isNull(nodes.removedAt)))
      .get();
    if (!row) {
      throw new VaelError("NOT_FOUND", `Node '${nodeId}' not found`);
    }
    return this.mapNodeRow(row);
  }

  listNodes(): NodeRecord[] {
    return this.ctx.db
      .select()
      .from(nodes)
      .where(isNull(nodes.removedAt))
      .orderBy(asc(nodes.createdAt))
      .all()
      .map((r) => this.mapNodeRow(r));
  }

  getOnlineExecutor(nodeId: string): NodeExecutor {
    const executor = this.ctx.executors.get(nodeId);
    const node = this.ctx.db
      .select()
      .from(nodes)
      .where(and(eq(nodes.id, nodeId), isNull(nodes.removedAt)))
      .get();
    if (!executor || !node || node.status !== "online") {
      throw new VaelError("NODE_OFFLINE", `Node '${nodeId}' is offline or unavailable`, {
        nodeId,
      });
    }
    return executor;
  }

  resolveTargetNodeId(preferredNodeId?: string | null): string {
    if (preferredNodeId) {
      this.getOnlineExecutor(preferredNodeId);
      return preferredNodeId;
    }
    if (this.ctx.executors.has(this.ctx.localNodeId)) {
      const local = this.ctx.db
        .select()
        .from(nodes)
        .where(and(eq(nodes.id, this.ctx.localNodeId), isNull(nodes.removedAt)))
        .get();
      if (local && local.status === "online") return this.ctx.localNodeId;
    }
    const online = this.ctx.db
      .select()
      .from(nodes)
      .where(and(eq(nodes.status, "online"), isNull(nodes.removedAt)))
      .get();
    if (!online || !this.ctx.executors.has(online.id)) {
      throw new VaelError("NODE_OFFLINE", "No online execution node available");
    }
    return online.id;
  }

  private resolveUniqueNodeName(baseName: string, excludeNodeId: string): string {
    const trimmed = baseName.trim() || excludeNodeId;
    const conflict = this.ctx.db
      .select({ id: nodes.id })
      .from(nodes)
      .where(eq(nodes.name, trimmed))
      .get();
    if (!conflict || conflict.id === excludeNodeId) return trimmed;
    for (let suffix = 2; suffix <= 99; suffix += 1) {
      const candidate = `${trimmed}-${suffix}`;
      const taken = this.ctx.db
        .select({ id: nodes.id })
        .from(nodes)
        .where(eq(nodes.name, candidate))
        .get();
      if (!taken || taken.id === excludeNodeId) return candidate;
    }
    return `${trimmed}-${excludeNodeId.slice(-4)}`;
  }

  private assertOrUseExplicitNodeName(name: string, excludeNodeId: string): string {
    const conflict = this.ctx.db
      .select({ id: nodes.id })
      .from(nodes)
      .where(eq(nodes.name, name))
      .get();
    if (conflict && conflict.id !== excludeNodeId) {
      throw new VaelError("CONFLICT", `A machine named '${name}' already exists`, { name });
    }
    return name;
  }

  getNodeProxyConfig(nodeId: string): NodeProxyConfig {
    const row = this.ctx.db
      .select({ proxyConfigJson: nodes.proxyConfigJson })
      .from(nodes)
      .where(and(eq(nodes.id, nodeId), isNull(nodes.removedAt)))
      .get();
    return parseStoredNodeProxyConfig(row?.proxyConfigJson);
  }

  getNodeProxyChildEnv(nodeId: string): Record<string, string> {
    return buildNodeProxyChildEnv(this.getNodeProxyConfig(nodeId));
  }

  async testNodeProxy(nodeId: string, input?: NodeProxyTestInput): Promise<NodeProxyTestResult> {
    const executor = this.getOnlineExecutor(nodeId);
    this.assertNodeCapability(nodeId, "node.proxy.v1", "outbound proxy testing");
    if (!executor.testProxy) {
      throw new VaelError(
        "CAPABILITY_UNSUPPORTED",
        `Machine '${nodeId}' does not support outbound proxy testing (missing capability 'node.proxy.v1'). Update this machine to enable it.`,
        { nodeId, capability: "node.proxy.v1" },
      );
    }
    const storedProxy = this.getNodeProxyConfig(nodeId);
    let effectiveProxy = storedProxy;
    if (input?.proxy) {
      try {
        effectiveProxy = mergeNodeProxyConfig(storedProxy, input.proxy);
      } catch (err) {
        throw new VaelError(
          "VALIDATION_ERROR",
          err instanceof Error ? err.message : "Invalid proxy configuration",
        );
      }
    }
    return await executor.testProxy({
      proxy: effectiveProxy,
      targetUrl: input?.targetUrl,
    });
  }

  private mapNodeRow(row: typeof nodes.$inferSelect): NodeRecord {
    return {
      id: row.id,
      name: row.name,
      transport: row.transport as NodeRecord["transport"],
      connectionMode: (row.connectionMode as NodeConnectionMode) || "in_process",
      endpointUrl: row.endpointUrl ?? null,
      lastError: row.lastError ?? null,
      os: row.os,
      arch: row.arch,
      sshHost: row.sshHost,
      tags: parseJsonArray(row.tagsJson),
      agents: parseJsonArray(row.agentsJson),
      maxConcurrency: row.maxConcurrency,
      status: row.status as NodeRecord["status"],
      appVersion: row.appVersion ?? null,
      protocolVersion: row.protocolVersion ?? null,
      capabilities: parseJsonArray(row.capabilitiesJson),
      updateStrategy: (row.updateStrategy as UpdateStrategy) || "manual",
      proxy: toPublicNodeProxyConfig(parseStoredNodeProxyConfig(row.proxyConfigJson)),
      detectedSystemProxy: row.detectedSystemProxy ?? null,
      lastHeartbeatAt: row.lastHeartbeatAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
}
