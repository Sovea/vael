import type {
  AgentCatalogEntry,
  AgentConfigInput,
  AgentInstallResult,
  AgentProbeResult,
  AgentProbeStatus,
  AgentProfile,
  AgentSetupProgress,
  AuthSessionState,
  DelegationPolicy,
  GlobalSettings,
  GlobalSettingsPatch,
  GlobalSkillRecord,
  OrchestratorPreview,
  OrchestratorReadyAgent,
  OrchestratorUnschedulablePreset,
  PermissionMode,
  RelayAuthCallbackInput,
  RelayAuthCallbackResult,
  RespondAuthElicitationInput,
  RunRole,
  StartAgentAuthInput,
  UpsertAgentProfileInput,
} from "@vael/shared";
import {
  createPrefixedId,
  evaluatePresetSchedulability,
  GlobalSettingsSchema,
  mergeGlobalSettingsForStorage,
  parseGlobalSettingsLenient,
  sanitizeStoredAcpOptions,
  slugify,
  VaelError,
} from "@vael/shared";
import { and, asc, eq } from "drizzle-orm";
import { agentProfiles, nodeAgentConfigs, vaelSettings } from "../db/index.js";
import { ControlPlaneService } from "./base.js";
import {
  parseAuthMethods,
  parseConfigOptions,
  parseJsonArray,
  parseJsonRecord,
  parseSlashCommands,
  parseStringRecord,
} from "./support.js";

const MAX_CONCURRENT_AGENT_SETUPS_PER_NODE = 3;

interface NodeSetupQueueState {
  active: number;
  waiters: Array<{
    agentId: string;
    signal: AbortSignal;
    resolve: () => void;
    reject: (err: Error) => void;
  }>;
}

export class AgentCatalogService extends ControlPlaneService {
  private readonly authSessions = new Map<string, AuthSessionState>();
  private readonly activeSetupControllers = new Map<string, AbortController>();
  private readonly latestSetupProgress = new Map<string, AgentSetupProgress>();
  private readonly nodeSetupQueues = new Map<string, NodeSetupQueueState>();

  private setupOpKey(nodeId: string, agentId: string): string {
    return `${nodeId}::${agentId}`;
  }

  private getSetupQueue(nodeId: string): NodeSetupQueueState {
    let queue = this.nodeSetupQueues.get(nodeId);
    if (!queue) {
      queue = { active: 0, waiters: [] };
      this.nodeSetupQueues.set(nodeId, queue);
    }
    return queue;
  }

  private async acquireSetupSlot(
    nodeId: string,
    agentId: string,
    signal?: AbortSignal,
  ): Promise<() => void> {
    if (signal?.aborted) {
      throw new VaelError("INTERNAL_ERROR", `Setup cancelled for '${agentId}'`, {
        reason: "cancelled",
        agentId,
      });
    }
    const queue = this.getSetupQueue(nodeId);
    const makeRelease = () => {
      let released = false;
      return () => {
        if (released) return;
        released = true;
        queue.active = Math.max(0, queue.active - 1);
        while (queue.waiters.length > 0 && queue.active < MAX_CONCURRENT_AGENT_SETUPS_PER_NODE) {
          const next = queue.waiters.shift();
          if (!next) break;
          if (next.signal.aborted) {
            next.reject(
              new VaelError("INTERNAL_ERROR", `Setup cancelled for '${next.agentId}'`, {
                reason: "cancelled",
                agentId: next.agentId,
              }),
            );
            continue;
          }
          queue.active += 1;
          next.resolve();
        }
        if (queue.active === 0 && queue.waiters.length === 0) {
          this.nodeSetupQueues.delete(nodeId);
        }
      };
    };

    if (queue.active < MAX_CONCURRENT_AGENT_SETUPS_PER_NODE) {
      queue.active += 1;
      return makeRelease();
    }

    this.emitSetupProgress(nodeId, {
      agentId,
      stage: "queued",
      message: `Queued ${agentId}`,
      detail: "Waiting for an available installation slot...",
      cancellable: true,
    });

    await new Promise<void>((resolve, reject) => {
      const entry = {
        agentId,
        signal: signal ?? new AbortController().signal,
        resolve: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
        reject: (err: Error) => {
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
      };
      const onAbort = () => {
        const idx = queue.waiters.indexOf(entry);
        if (idx >= 0) {
          queue.waiters.splice(idx, 1);
          reject(
            new VaelError("INTERNAL_ERROR", `Setup cancelled for '${agentId}'`, {
              reason: "cancelled",
              agentId,
            }),
          );
        }
      };
      if (signal) {
        if (signal.aborted) {
          reject(
            new VaelError("INTERNAL_ERROR", `Setup cancelled for '${agentId}'`, {
              reason: "cancelled",
              agentId,
            }),
          );
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      queue.waiters.push(entry);
    });

    return makeRelease();
  }

  private buildAgentHostEnv(
    nodeId: string,
    cfg: ReturnType<AgentCatalogService["getAgentConfigRow"]>,
  ): Record<string, string> {
    const hostEnv: Record<string, string> = {
      ...this.services.nodes.getNodeProxyChildEnv(nodeId),
    };
    if (cfg) {
      for (const [k, v] of Object.entries(parseJsonRecord(cfg.envJson))) {
        if (typeof v === "string") hostEnv[k] = v;
      }
    }
    return hostEnv;
  }

  private emitSetupProgress(nodeId: string, progress: AgentSetupProgress): void {
    const payload: AgentSetupProgress = { ...progress, nodeId };
    if (
      payload.stage === "completed" ||
      payload.stage === "error" ||
      payload.stage === "cancelled"
    ) {
      this.latestSetupProgress.delete(this.setupOpKey(nodeId, payload.agentId));
    } else {
      this.latestSetupProgress.set(this.setupOpKey(nodeId, payload.agentId), payload);
    }
    this.ctx.emitTransient("vael.agentProgress", payload);
  }

  listActiveSetupProgress(nodeId?: string): AgentSetupProgress[] {
    const all = Array.from(this.latestSetupProgress.values());
    if (!nodeId) return all;
    return all.filter((p) => p.nodeId === nodeId);
  }

  async cancelAgentSetup(agentId: string, nodeId?: string): Promise<{ cancelled: boolean }> {
    const resolvedNodeId = this.services.nodes.resolveTargetNodeId(nodeId);
    const key = this.setupOpKey(resolvedNodeId, agentId);
    const controller = this.activeSetupControllers.get(key);
    let cancelled = false;
    if (controller) {
      controller.abort();
      cancelled = true;
    }
    try {
      const executor = this.services.nodes.getOnlineExecutor(resolvedNodeId);
      if (executor.cancelAgentSetup) {
        await executor.cancelAgentSetup(agentId);
        cancelled = true;
      }
    } catch {
      // Ignore if node went offline during cancellation
    }
    if (cancelled) {
      this.emitSetupProgress(resolvedNodeId, {
        agentId,
        stage: "cancelled",
        message: "Installation cancelled",
        cancellable: false,
      });
    }
    return { cancelled };
  }

  private isCancelledError(err: unknown): boolean {
    if (err instanceof VaelError && err.details && err.details.reason === "cancelled") {
      return true;
    }
    return false;
  }

  // --- Global & Per-Node Agent Settings ---

  private readRawGlobalSettingsRow(): {
    row: typeof vaelSettings.$inferSelect | undefined;
    rawParsed: unknown;
    jsonCorrupt: boolean;
  } {
    const row = this.ctx.db.select().from(vaelSettings).where(eq(vaelSettings.key, "global")).get();
    if (!row) {
      return { row: undefined, rawParsed: undefined, jsonCorrupt: false };
    }
    try {
      return { row, rawParsed: JSON.parse(row.valueJson) as unknown, jsonCorrupt: false };
    } catch {
      return { row, rawParsed: undefined, jsonCorrupt: true };
    }
  }

  defaultLeadAgentId(settings = this.getSettings()): string {
    return settings.defaultLeadAgentId.trim() || (this.ctx.enableMockAgent ? "mock" : "");
  }

  getSettings(): GlobalSettings {
    const { row, rawParsed, jsonCorrupt } = this.readRawGlobalSettingsRow();
    if (!row) {
      return GlobalSettingsSchema.parse({});
    }
    if (jsonCorrupt) {
      this.ctx.logger.warn("Corrupt JSON in vael_settings(key='global'); falling back to defaults");
      return GlobalSettingsSchema.parse({});
    }
    const { settings, invalidFields } = parseGlobalSettingsLenient(rawParsed);
    if (invalidFields.length > 0) {
      this.ctx.logger.warn(
        { invalidFields },
        "Recovered invalid field(s) in vael_settings(key='global') while preserving valid settings",
      );
    }
    return settings;
  }

  updateSettings(patch: GlobalSettingsPatch): GlobalSettings {
    return this.ctx.uow.run(() => this.saveSettingsInTx(patch));
  }

  private saveSettingsInTx(
    patch: GlobalSettingsPatch & Pick<GlobalSettings, "leadOnboarding">,
  ): GlobalSettings {
    const now = Date.now();
    const { row: existing, rawParsed, jsonCorrupt } = this.readRawGlobalSettingsRow();
    if (jsonCorrupt) {
      this.ctx.logger.warn(
        "Corrupt JSON in vael_settings(key='global') during update; rebuilding from patch + defaults",
      );
    }
    const {
      settings: merged,
      storagePayload,
      invalidFields,
    } = mergeGlobalSettingsForStorage(rawParsed, patch);
    if (invalidFields.length > 0) {
      this.ctx.logger.warn(
        { invalidFields },
        "Recovered invalid field(s) in vael_settings(key='global') during update",
      );
    }
    // Only the Hub can mark a selection automatic. An explicit lead change ends onboarding.
    if (
      "leadOnboarding" in patch ||
      patch.defaultLeadAgentId !== undefined ||
      patch.defaultLeadModel !== undefined
    ) {
      merged.leadOnboarding = patch.leadOnboarding;
      storagePayload.leadOnboarding = patch.leadOnboarding;
    }
    const serialized = JSON.stringify(storagePayload);
    if (existing) {
      this.ctx.db
        .update(vaelSettings)
        .set({ valueJson: serialized, updatedAt: now })
        .where(eq(vaelSettings.key, "global"))
        .run();
    } else {
      this.ctx.db
        .insert(vaelSettings)
        .values({ key: "global", valueJson: serialized, updatedAt: now })
        .run();
    }
    this.ctx.insertEventInTx({
      type: "settings.updated",
      payload: merged,
      now,
    });
    return merged;
  }

  assertAutomaticLeadAvailable(nodeId: string | undefined, settings = this.getSettings()) {
    const selection = settings.leadOnboarding;
    if (selection?.state !== "automatic") return;
    const target = this.services.nodes.resolveTargetNodeId(nodeId);
    const provider = this.getAgentConfigRow(target, settings.defaultLeadAgentId);
    if (selection.nodeId !== target || !provider?.enabled || provider.lastProbeStatus !== "ready")
      throw new VaelError(
        "VALIDATION_ERROR",
        "The default provider is unavailable on this machine.",
        {
          reason: "lead_unavailable",
        },
      );
  }

  undoAutomaticLead(): GlobalSettings {
    return this.ctx.uow.run(() => {
      const current = this.getSettings();
      if (current.leadOnboarding?.state !== "automatic")
        throw new VaelError("CONFLICT", "The Hub default has already changed.");
      return this.saveSettingsInTx({
        defaultLeadAgentId: "",
        defaultLeadModel: "default",
        leadOnboarding: undefined,
      });
    });
  }

  private selectFirstLeadInTx(cfg: typeof nodeAgentConfigs.$inferSelect, probe: AgentProbeResult) {
    if (!cfg.enabled || probe.status !== "ready" || probe.agentId !== cfg.agentId) return;
    const current = this.getSettings();
    if (current.leadOnboarding?.state !== "pending" || current.defaultLeadAgentId) return;
    const nodes = this.services.nodes.listNodes();
    const providers = this.ctx.db
      .select()
      .from(nodeAgentConfigs)
      .where(eq(nodeAgentConfigs.enabled, 1))
      .limit(2)
      .all();
    // Parallel installs and multiple machines require an explicit choice. A later
    // reprobe must not pick whichever provider happened to finish last.
    if (nodes.length !== 1 || providers.length > 1 || this.activeSetupControllers.size > 1) {
      this.saveSettingsInTx({ leadOnboarding: undefined });
      return;
    }
    const first = providers[0];
    if (
      nodes[0]?.id !== cfg.nodeId ||
      nodes[0].status !== "online" ||
      !this.ctx.executors.has(cfg.nodeId) ||
      !first ||
      first.nodeId !== cfg.nodeId ||
      first.agentId !== cfg.agentId ||
      first.updatedAt !== cfg.updatedAt ||
      first.envJson !== cfg.envJson ||
      first.commandOverride !== cfg.commandOverride ||
      first.argsOverrideJson !== cfg.argsOverrideJson ||
      first.defaultModel !== cfg.defaultModel
    )
      return;

    const model = probe.configOptions.find((o) => o.category === "model" || o.id === "model");
    this.saveSettingsInTx({
      defaultLeadAgentId: cfg.agentId,
      defaultLeadModel:
        cfg.defaultModel?.trim() || model?.currentValue || probe.models[0] || "default",
      leadOnboarding: { state: "automatic", nodeId: cfg.nodeId },
    });
  }

  getAgentConfigRow(nodeId: string, agentId: string) {
    return this.ctx.db
      .select()
      .from(nodeAgentConfigs)
      .where(and(eq(nodeAgentConfigs.nodeId, nodeId), eq(nodeAgentConfigs.agentId, agentId)))
      .get();
  }

  async listAgents(options?: {
    nodeId?: string;
    refreshRegistry?: boolean;
  }): Promise<AgentCatalogEntry[]> {
    const nodeId = this.services.nodes.resolveTargetNodeId(options?.nodeId);
    const executor = this.services.nodes.getOnlineExecutor(nodeId);
    const proxy = this.services.nodes.getNodeProxyConfig(nodeId);
    const baseCatalog = await executor.listAgents({
      refreshRegistry: options?.refreshRegistry,
      proxy,
    });
    const configs = this.ctx.db
      .select()
      .from(nodeAgentConfigs)
      .where(eq(nodeAgentConfigs.nodeId, nodeId))
      .all();
    const configMap = new Map(configs.map((c) => [c.agentId, c]));

    return baseCatalog.map((entry) => {
      const cfg = configMap.get(entry.id);
      if (!cfg) {
        return {
          ...entry,
          configured: false,
          enabled: false,
        };
      }
      const envObj = parseJsonRecord(cfg.envJson);
      const argsOverride = cfg.argsOverrideJson ? parseJsonArray(cfg.argsOverrideJson) : null;
      const customModels = parseJsonArray(cfg.customModelsJson);
      const discoveredModels = parseJsonArray(cfg.discoveredModelsJson);
      const rawDefaultOptions = parseStringRecord(cfg.defaultOptionsJson);
      const configOptions = parseConfigOptions(cfg.discoveredOptionsJson);
      const defaultOptions = sanitizeStoredAcpOptions(rawDefaultOptions, configOptions).options;
      const commands = parseSlashCommands(cfg.commandsJson);
      const mergedModels: string[] = [];
      for (const m of [...discoveredModels, ...customModels, ...entry.models]) {
        if (m && !mergedModels.includes(m)) mergedModels.push(m);
      }
      if (cfg.defaultModel && !mergedModels.includes(cfg.defaultModel)) {
        mergedModels.unshift(cfg.defaultModel);
      }
      return {
        ...entry,
        configured: true,
        enabled: cfg.enabled === 1,
        permissionMode: (cfg.permissionMode as PermissionMode) || "auto_edits",
        defaultModel: cfg.defaultModel ?? entry.defaultModel,
        models: mergedModels,
        customModels,
        configOptions,
        commands,
        defaultOptions,
        authMethods: parseAuthMethods(cfg.authMethodsJson),
        supportsLogout: cfg.supportsLogout === 1,
        lastProbeStatus: (cfg.lastProbeStatus as AgentProbeStatus | null) ?? null,
        lastProbeError: cfg.lastProbeError ?? null,
        lastProbedAt: cfg.lastProbedAt ?? null,
        commandOverride: cfg.commandOverride,
        argsOverride,
        envKeys: Object.keys(envObj),
        installed: entry.installed || Boolean(cfg.commandOverride),
      };
    });
  }

  configureAgent(agentId: string, input: AgentConfigInput): { nodeId: string; agentId: string } {
    const nodeId = this.services.nodes.resolveTargetNodeId(input.nodeId);
    const now = Date.now();

    this.ctx.uow.run(() => {
      const existing = this.getAgentConfigRow(nodeId, agentId);
      const existingEnv = existing ? parseJsonRecord(existing.envJson) : {};
      const nextEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(existingEnv)) {
        if (typeof v === "string") nextEnv[k] = v;
      }
      if (input.envVars) {
        for (const [k, v] of Object.entries(input.envVars)) {
          if (v === "") {
            delete nextEnv[k];
          } else {
            nextEnv[k] = v;
          }
        }
      }

      const enabled =
        input.enabled !== undefined ? (input.enabled ? 1 : 0) : (existing?.enabled ?? 1);
      const permissionMode =
        input.permissionMode !== undefined
          ? input.permissionMode
          : (existing?.permissionMode ?? "auto_edits");
      const defaultModel =
        input.defaultModel !== undefined ? input.defaultModel : (existing?.defaultModel ?? null);
      const customModelsJson =
        input.customModels !== undefined
          ? JSON.stringify(
              Array.from(new Set(input.customModels.map((m) => m.trim()).filter(Boolean))),
            )
          : (existing?.customModelsJson ?? "[]");
      const defaultOptionsJson =
        input.defaultOptions !== undefined
          ? JSON.stringify(input.defaultOptions)
          : (existing?.defaultOptionsJson ?? "{}");
      const commandOverride =
        input.commandOverride !== undefined
          ? input.commandOverride
          : (existing?.commandOverride ?? null);
      const argsOverrideJson =
        input.argsOverride !== undefined
          ? input.argsOverride
            ? JSON.stringify(input.argsOverride)
            : null
          : (existing?.argsOverrideJson ?? null);

      if (existing) {
        this.ctx.db
          .update(nodeAgentConfigs)
          .set({
            enabled,
            permissionMode,
            defaultModel,
            customModelsJson,
            defaultOptionsJson,
            commandOverride,
            argsOverrideJson,
            envJson: JSON.stringify(nextEnv),
            updatedAt: now,
          })
          .where(and(eq(nodeAgentConfigs.nodeId, nodeId), eq(nodeAgentConfigs.agentId, agentId)))
          .run();
      } else {
        this.ctx.db
          .insert(nodeAgentConfigs)
          .values({
            nodeId,
            agentId,
            enabled,
            permissionMode,
            defaultModel,
            customModelsJson,
            defaultOptionsJson,
            discoveredModelsJson: "[]",
            discoveredOptionsJson: "[]",
            commandsJson: "[]",
            authMethodsJson: "[]",
            supportsLogout: 0,
            lastProbeStatus: null,
            lastProbeError: null,
            lastProbedAt: null,
            commandOverride,
            argsOverrideJson,
            envJson: JSON.stringify(nextEnv),
            updatedAt: now,
          })
          .run();
      }

      this.ctx.insertEventInTx({
        nodeId,
        type: "agent.configured",
        payload: {
          nodeId,
          agentId,
          enabled: enabled === 1,
          defaultModel,
          envKeys: Object.keys(nextEnv),
        },
        now,
      });
    });

    return { nodeId, agentId };
  }

  unconfigureAgent(agentId: string, nodeId?: string): { nodeId: string; agentId: string } {
    const resolvedNodeId = this.services.nodes.resolveTargetNodeId(nodeId);
    const now = Date.now();

    this.ctx.uow.run(() => {
      this.ctx.db
        .delete(nodeAgentConfigs)
        .where(
          and(eq(nodeAgentConfigs.nodeId, resolvedNodeId), eq(nodeAgentConfigs.agentId, agentId)),
        )
        .run();

      this.ctx.insertEventInTx({
        nodeId: resolvedNodeId,
        type: "agent.unconfigured",
        payload: { nodeId: resolvedNodeId, agentId },
        now,
      });
    });

    return { nodeId: resolvedNodeId, agentId };
  }

  async installAgent(
    agentId: string,
    nodeId?: string,
    options?: { signal?: AbortSignal; managedBySetup?: boolean },
  ): Promise<AgentInstallResult> {
    const resolvedNodeId = this.services.nodes.resolveTargetNodeId(nodeId);
    const executor = this.services.nodes.getOnlineExecutor(resolvedNodeId);
    const key = this.setupOpKey(resolvedNodeId, agentId);
    const ownController = options?.managedBySetup ? null : new AbortController();
    if (ownController) {
      this.activeSetupControllers.get(key)?.abort();
      this.activeSetupControllers.set(key, ownController);
    }
    const signal = options?.signal ?? ownController?.signal;

    const emitProgress = (progress: AgentSetupProgress) => {
      this.emitSetupProgress(resolvedNodeId, progress);
    };
    const proxy = this.services.nodes.getNodeProxyConfig(resolvedNodeId);
    let releaseSlot: (() => void) | null = null;
    let result: AgentInstallResult;
    try {
      if (!options?.managedBySetup) {
        releaseSlot = await this.acquireSetupSlot(resolvedNodeId, agentId, signal);
      }
      result = await executor.installAgent(agentId, emitProgress, { signal, proxy });
    } catch (err) {
      if (this.isCancelledError(err) || signal?.aborted) {
        emitProgress({
          agentId,
          stage: "cancelled",
          message: "Installation cancelled",
          cancellable: false,
        });
      } else {
        emitProgress({
          agentId,
          stage: "error",
          message: err instanceof Error ? err.message : String(err),
          cancellable: false,
        });
      }
      throw err;
    } finally {
      releaseSlot?.();
      if (ownController && this.activeSetupControllers.get(key) === ownController) {
        this.activeSetupControllers.delete(key);
      }
    }
    const now = Date.now();
    this.ctx.uow.run(() => {
      this.ctx.insertEventInTx({
        nodeId: resolvedNodeId,
        type: "agent.installed",
        payload: {
          nodeId: resolvedNodeId,
          agentId,
          version: result.version,
          binaryPath: result.binaryPath,
          sha256Verified: result.sha256Verified,
        },
        now,
      });
    });
    if (!options?.managedBySetup) {
      emitProgress({
        agentId,
        stage: "completed",
        message: `Installed ${agentId} v${result.version}`,
        percent: 100,
        cancellable: false,
      });
    }
    return result;
  }

  async probeAgent(
    agentId: string,
    nodeId?: string,
    options?: { signal?: AbortSignal; managedBySetup?: boolean },
  ): Promise<AgentProbeResult> {
    const resolvedNodeId = this.services.nodes.resolveTargetNodeId(nodeId);
    const executor = this.services.nodes.getOnlineExecutor(resolvedNodeId);
    const key = this.setupOpKey(resolvedNodeId, agentId);
    const ownController = options?.managedBySetup ? null : new AbortController();
    if (ownController) {
      this.activeSetupControllers.get(key)?.abort();
      this.activeSetupControllers.set(key, ownController);
    }
    const signal = options?.signal ?? ownController?.signal;

    const cfg = this.getAgentConfigRow(resolvedNodeId, agentId);
    const hostEnv = this.buildAgentHostEnv(resolvedNodeId, cfg);
    const emitProgress = (progress: AgentSetupProgress) => {
      this.emitSetupProgress(resolvedNodeId, progress);
    };
    emitProgress({
      agentId,
      stage: "probing",
      message: `Connecting to ${agentId} via ACP and discovering capabilities`,
      cancellable: true,
    });
    let result: AgentProbeResult;
    try {
      result = await executor.probeAgent(
        agentId,
        {
          commandOverride: cfg?.commandOverride ?? null,
          argsOverride: cfg?.argsOverrideJson ? parseJsonArray(cfg.argsOverrideJson) : null,
          hostEnv,
        },
        emitProgress,
        { signal },
      );
    } catch (err) {
      if (this.isCancelledError(err) || signal?.aborted) {
        emitProgress({
          agentId,
          stage: "cancelled",
          message: "Probe cancelled",
          cancellable: false,
        });
      } else {
        emitProgress({
          agentId,
          stage: "error",
          message: err instanceof Error ? err.message : String(err),
          cancellable: false,
        });
      }
      throw err;
    } finally {
      if (ownController && this.activeSetupControllers.get(key) === ownController) {
        this.activeSetupControllers.delete(key);
      }
    }

    if (cfg) {
      const now = Date.now();
      const nextConfigOptions =
        result.configOptions && result.configOptions.length > 0
          ? result.configOptions
          : parseConfigOptions(cfg.discoveredOptionsJson);
      const cleanedDefaults = sanitizeStoredAcpOptions(
        parseStringRecord(cfg.defaultOptionsJson),
        nextConfigOptions,
      );
      this.ctx.uow.run(() => {
        if (!signal?.aborted) this.selectFirstLeadInTx(cfg, result);
        this.ctx.db
          .update(nodeAgentConfigs)
          .set({
            discoveredModelsJson:
              result.models.length > 0 ? JSON.stringify(result.models) : cfg.discoveredModelsJson,
            discoveredOptionsJson:
              result.configOptions && result.configOptions.length > 0
                ? JSON.stringify(result.configOptions)
                : cfg.discoveredOptionsJson,
            ...(cleanedDefaults.changed
              ? { defaultOptionsJson: JSON.stringify(cleanedDefaults.options) }
              : {}),
            commandsJson:
              result.commands && result.commands.length > 0
                ? JSON.stringify(result.commands)
                : cfg.commandsJson,
            authMethodsJson: JSON.stringify(result.authMethods ?? []),
            supportsLogout: result.supportsLogout ? 1 : 0,
            lastProbeStatus: result.status,
            lastProbeError: result.error,
            lastProbedAt: now,
            updatedAt: now,
          })
          .where(
            and(eq(nodeAgentConfigs.nodeId, resolvedNodeId), eq(nodeAgentConfigs.agentId, agentId)),
          )
          .run();

        this.ctx.insertEventInTx({
          nodeId: resolvedNodeId,
          type: "agent.probed",
          payload: {
            nodeId: resolvedNodeId,
            agentId,
            status: result.status,
            modelsCount: result.models.length,
          },
          now,
        });
      });
    }

    emitProgress({
      agentId,
      stage: result.status === "error" ? "error" : "completed",
      message:
        result.status === "ready"
          ? `Connected (${result.models.length} models discovered)`
          : result.status === "auth_required"
            ? "Authentication required"
            : (result.error ?? result.status),
      percent: 100,
      cancellable: false,
    });

    return result;
  }

  /**
   * One-step guided provider onboarding:
   * 1) Auto-install binary archive if the agent ships one and isn't installed yet
   * 2) Mark configured & enabled in node_agent_configs
   * 3) Live ACP probe to discover real models, configOptions & authMethods
   */
  async setupAgent(
    agentId: string,
    nodeId?: string,
  ): Promise<{
    installed: AgentInstallResult | null;
    probe: AgentProbeResult;
    agent: AgentCatalogEntry | null;
  }> {
    const resolvedNodeId = this.services.nodes.resolveTargetNodeId(nodeId);
    const key = this.setupOpKey(resolvedNodeId, agentId);
    const controller = new AbortController();
    this.activeSetupControllers.get(key)?.abort();
    this.activeSetupControllers.set(key, controller);

    let releaseSlot: (() => void) | null = null;
    try {
      releaseSlot = await this.acquireSetupSlot(resolvedNodeId, agentId, controller.signal);

      const catalog = await this.listAgents({ nodeId: resolvedNodeId });
      const entry = catalog.find((a) => a.id === agentId);

      let installedResult: AgentInstallResult | null = null;
      const supportsManagedInstall =
        Boolean(entry?.distributionKinds.includes("binary")) ||
        Boolean(entry?.distributionKinds.includes("npx"));
      if (supportsManagedInstall && !entry?.installed) {
        installedResult = await this.installAgent(agentId, resolvedNodeId, {
          signal: controller.signal,
          managedBySetup: true,
        });
      }

      if (controller.signal.aborted) {
        throw new VaelError("INTERNAL_ERROR", `Setup cancelled for '${agentId}'`, {
          reason: "cancelled",
          agentId,
        });
      }

      this.configureAgent(agentId, {
        nodeId: resolvedNodeId,
        enabled: true,
      });

      const probe = await this.probeAgent(agentId, resolvedNodeId, {
        signal: controller.signal,
        managedBySetup: true,
      });

      // Auto-select first discovered model as defaultModel if none configured yet
      const cfg = this.getAgentConfigRow(resolvedNodeId, agentId);
      if (cfg && !cfg.defaultModel && probe.models.length > 0) {
        const modelOpt = probe.configOptions.find(
          (o) => o.category === "model" || o.id === "model",
        );
        const picked = modelOpt?.currentValue || probe.models[0] || null;
        if (picked) {
          this.configureAgent(agentId, { nodeId: resolvedNodeId, defaultModel: picked });
        }
      }

      const refreshed = await this.listAgents({ nodeId: resolvedNodeId });
      return {
        installed: installedResult,
        probe,
        agent: refreshed.find((a) => a.id === agentId) ?? null,
      };
    } catch (err) {
      // Ensure queued or early failures still clear latestSetupProgress with a terminal event.
      if (this.latestSetupProgress.has(key)) {
        if (this.isCancelledError(err) || controller.signal.aborted) {
          this.emitSetupProgress(resolvedNodeId, {
            agentId,
            stage: "cancelled",
            message: "Installation cancelled",
            cancellable: false,
          });
        } else {
          this.emitSetupProgress(resolvedNodeId, {
            agentId,
            stage: "error",
            message: err instanceof Error ? err.message : String(err),
            cancellable: false,
          });
        }
      }
      throw err;
    } finally {
      releaseSlot?.();
      if (this.activeSetupControllers.get(key) === controller) {
        this.activeSetupControllers.delete(key);
      }
    }
  }

  async startAgentAuth(agentId: string, input: StartAgentAuthInput): Promise<AuthSessionState> {
    const resolvedNodeId = this.services.nodes.resolveTargetNodeId(input.nodeId);
    const executor = this.services.nodes.getOnlineExecutor(resolvedNodeId);

    // If caller supplied envVars (e.g. for an env_var auth method), store host-only & re-probe immediately
    if (input.envVars && Object.keys(input.envVars).length > 0) {
      this.configureAgent(agentId, {
        nodeId: resolvedNodeId,
        enabled: true,
        envVars: input.envVars,
      });
      const probe = await this.probeAgent(agentId, resolvedNodeId);
      const sessionId = createPrefixedId("auth");
      const doneState: AuthSessionState = {
        sessionId,
        agentId,
        nodeId: resolvedNodeId,
        methodId: input.methodId,
        methodName: input.methodName ?? input.methodId,
        status: probe.status === "ready" ? "completed" : "error",
        message:
          probe.status === "ready"
            ? "Credentials saved and verified."
            : (probe.error ?? "Credentials saved, but probe still requires authentication."),
        elicitation: null,
        detectedUrl: null,
        error: probe.status === "ready" ? null : probe.error,
      };
      this.authSessions.set(sessionId, doneState);
      this.ctx.emitTransient("vael.agentAuth", doneState);
      return doneState;
    }

    if (!executor.startAgentAuth) {
      throw new VaelError(
        "VALIDATION_ERROR",
        `Node '${resolvedNodeId}' does not support interactive ACP authentication yet`,
      );
    }

    const cfg = this.getAgentConfigRow(resolvedNodeId, agentId);
    const hostEnv = this.buildAgentHostEnv(resolvedNodeId, cfg);

    const sessionId = createPrefixedId("auth");
    const methodName = input.methodName ?? input.methodId;
    const initialState: AuthSessionState = {
      sessionId,
      agentId,
      nodeId: resolvedNodeId,
      methodId: input.methodId,
      methodName,
      status: "starting",
      message: `Launching ${methodName}...`,
      elicitation: null,
      detectedUrl: null,
      error: null,
    };
    this.authSessions.set(sessionId, initialState);
    this.ctx.emitTransient("vael.agentAuth", initialState);

    void executor
      .startAgentAuth(
        {
          sessionId,
          agentId,
          methodId: input.methodId,
          methodName,
          commandOverride: cfg?.commandOverride ?? null,
          argsOverride: cfg?.argsOverrideJson ? parseJsonArray(cfg.argsOverrideJson) : null,
          hostEnv,
        },
        (nextState) => {
          this.authSessions.set(sessionId, nextState);
          this.ctx.emitTransient("vael.agentAuth", nextState);
        },
      )
      .then(async (finalState) => {
        if (finalState.status === "completed") {
          const probe = await this.probeAgent(agentId, resolvedNodeId);
          if (probe.status !== "ready") {
            const followUp: AuthSessionState = {
              ...finalState,
              status: probe.status === "auth_required" ? "awaiting_input" : "error",
              message:
                probe.error ??
                "Authentication step finished, but the agent still requires credentials.",
              error: probe.status === "auth_required" ? null : probe.error,
            };
            this.authSessions.set(sessionId, followUp);
            this.ctx.emitTransient("vael.agentAuth", followUp);
            return;
          }
        }
        this.authSessions.set(sessionId, finalState);
        this.ctx.emitTransient("vael.agentAuth", finalState);
      })
      .catch((err) => {
        const errState: AuthSessionState = {
          ...(this.authSessions.get(sessionId) ?? initialState),
          status: "error",
          elicitation: null,
          error: err instanceof Error ? err.message : String(err),
        };
        this.authSessions.set(sessionId, errState);
        this.ctx.emitTransient("vael.agentAuth", errState);
      });

    return initialState;
  }

  getAuthSession(sessionId: string): AuthSessionState {
    const state = this.authSessions.get(sessionId);
    if (!state) {
      throw new VaelError("NOT_FOUND", `Auth session '${sessionId}' not found`);
    }
    return state;
  }

  async respondAgentAuth(
    sessionId: string,
    input: RespondAuthElicitationInput,
  ): Promise<AuthSessionState> {
    const state = this.getAuthSession(sessionId);
    const executor = this.services.nodes.getOnlineExecutor(state.nodeId);
    if (!executor.respondAgentAuth) {
      throw new VaelError("VALIDATION_ERROR", `Node '${state.nodeId}' cannot respond to auth`);
    }
    await executor.respondAgentAuth(sessionId, input);
    return this.authSessions.get(sessionId) ?? state;
  }

  async relayAgentAuthCallback(
    sessionId: string,
    input: RelayAuthCallbackInput,
  ): Promise<{ result: RelayAuthCallbackResult; session: AuthSessionState }> {
    const state = this.getAuthSession(sessionId);
    const executor = this.services.nodes.getOnlineExecutor(state.nodeId);
    if (!executor.relayAgentAuthCallback) {
      throw new VaelError(
        "VALIDATION_ERROR",
        `Node '${state.nodeId}' does not support OAuth loopback callback relay`,
      );
    }
    const result = await executor.relayAgentAuthCallback(sessionId, input.callbackUrl);
    return {
      result,
      session: this.authSessions.get(sessionId) ?? state,
    };
  }

  async cancelAgentAuth(sessionId: string): Promise<AuthSessionState> {
    const state = this.getAuthSession(sessionId);
    const executor = this.services.nodes.getOnlineExecutor(state.nodeId);
    if (executor.cancelAgentAuth) {
      await executor.cancelAgentAuth(sessionId);
    }
    const cancelled: AuthSessionState = {
      ...state,
      status: "cancelled",
      elicitation: null,
    };
    this.authSessions.set(sessionId, cancelled);
    this.ctx.emitTransient("vael.agentAuth", cancelled);
    return cancelled;
  }

  async logoutAgent(agentId: string, nodeId?: string): Promise<AgentProbeResult> {
    const resolvedNodeId = this.services.nodes.resolveTargetNodeId(nodeId);
    const executor = this.services.nodes.getOnlineExecutor(resolvedNodeId);
    const cfg = this.getAgentConfigRow(resolvedNodeId, agentId);
    const hostEnv = this.buildAgentHostEnv(resolvedNodeId, cfg);
    if (executor.logoutAgent) {
      await executor.logoutAgent(agentId, {
        commandOverride: cfg?.commandOverride ?? null,
        argsOverride: cfg?.argsOverrideJson ? parseJsonArray(cfg.argsOverrideJson) : null,
        hostEnv,
      });
    }
    return this.probeAgent(agentId, resolvedNodeId);
  }

  async listGlobalSkills(nodeId?: string): Promise<GlobalSkillRecord[]> {
    try {
      const targetNodeId = this.services.nodes.resolveTargetNodeId(nodeId);
      const executor = this.services.nodes.getOnlineExecutor(targetNodeId);
      if (!executor.listSkills) return [];
      return await executor.listSkills();
    } catch {
      return [];
    }
  }

  // --- Agent Profiles & Universal Models Orchestrator ---

  private mapProfileRow(row: typeof agentProfiles.$inferSelect): AgentProfile {
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      role: (row.role as RunRole) || "worker",
      agentId: row.agentId,
      model: row.model,
      providerOptions: parseStringRecord(row.providerOptionsJson),
      permissionMode: (row.permissionMode as PermissionMode) || "auto_edits",
      readOnly: row.readOnly === 1,
      nodeTags: parseJsonArray(row.nodeTagsJson),
      instructions: row.instructions,
      enabled: row.enabled === 1,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  listProfiles(options?: { enabledOnly?: boolean }): AgentProfile[] {
    const rows = this.ctx.db
      .select()
      .from(agentProfiles)
      .orderBy(asc(agentProfiles.name))
      .all()
      .map((r) => this.mapProfileRow(r));
    return options?.enabledOnly ? rows.filter((p) => p.enabled) : rows;
  }

  getProfile(profileId: string): AgentProfile {
    const row = this.ctx.db
      .select()
      .from(agentProfiles)
      .where(eq(agentProfiles.id, profileId))
      .get();
    if (!row) {
      throw new VaelError("NOT_FOUND", `Agent profile '${profileId}' not found`);
    }
    return this.mapProfileRow(row);
  }

  upsertProfile(input: UpsertAgentProfileInput): AgentProfile {
    const id = slugify(input.id?.trim() || input.name);
    const now = Date.now();
    const existing = this.ctx.db.select().from(agentProfiles).where(eq(agentProfiles.id, id)).get();

    this.ctx.uow.run(() => {
      if (existing) {
        this.ctx.db
          .update(agentProfiles)
          .set({
            name: input.name.trim(),
            description: input.description.trim(),
            role: input.role,
            agentId: input.agentId,
            model: input.model,
            providerOptionsJson: JSON.stringify(input.providerOptions ?? {}),
            permissionMode: input.permissionMode,
            readOnly: input.readOnly ? 1 : 0,
            nodeTagsJson: JSON.stringify(
              (input.nodeTags ?? []).map((t) => t.trim()).filter(Boolean),
            ),
            instructions: input.instructions.trim(),
            enabled: input.enabled ? 1 : 0,
            updatedAt: now,
          })
          .where(eq(agentProfiles.id, id))
          .run();
      } else {
        this.ctx.db
          .insert(agentProfiles)
          .values({
            id,
            name: input.name.trim(),
            description: input.description.trim(),
            role: input.role,
            agentId: input.agentId,
            model: input.model,
            providerOptionsJson: JSON.stringify(input.providerOptions ?? {}),
            permissionMode: input.permissionMode,
            readOnly: input.readOnly ? 1 : 0,
            nodeTagsJson: JSON.stringify(
              (input.nodeTags ?? []).map((t) => t.trim()).filter(Boolean),
            ),
            instructions: input.instructions.trim(),
            enabled: input.enabled ? 1 : 0,
            createdAt: now,
            updatedAt: now,
          })
          .run();
      }

      this.ctx.insertEventInTx({
        type: "profile.upserted",
        payload: { id, name: input.name.trim(), role: input.role, agentId: input.agentId },
        now,
      });
    });

    return this.getProfile(id);
  }

  deleteProfile(profileId: string): { deleted: boolean; id: string } {
    const existing = this.ctx.db
      .select()
      .from(agentProfiles)
      .where(eq(agentProfiles.id, profileId))
      .get();
    if (!existing) {
      throw new VaelError("NOT_FOUND", `Agent profile '${profileId}' not found`);
    }
    const now = Date.now();
    this.ctx.uow.run(() => {
      this.ctx.db.delete(agentProfiles).where(eq(agentProfiles.id, profileId)).run();
      this.ctx.insertEventInTx({
        type: "profile.deleted",
        payload: { id: profileId },
        now,
      });
    });
    return { deleted: true, id: profileId };
  }

  resolveNodeForProfile(
    preferredNodeId: string | undefined,
    nodeTags: string[],
    agentId?: string,
  ): string {
    if (preferredNodeId) {
      return this.services.nodes.resolveTargetNodeId(preferredNodeId);
    }
    const required = nodeTags.map((t) => t.toLowerCase());
    const matchingIds: string[] = [];
    for (const [id, executor] of this.ctx.executors.entries()) {
      const have = new Set(executor.descriptor.tags.map((t) => t.toLowerCase()));
      if (required.every((tag) => have.has(tag))) {
        matchingIds.push(id);
      }
    }
    if (nodeTags.length > 0 && matchingIds.length === 0) {
      throw new VaelError(
        "NODE_OFFLINE",
        `No online execution node matches required profile tags: ${nodeTags.join(", ")}`,
      );
    }
    if (agentId && matchingIds.length > 1) {
      for (const id of matchingIds) {
        const cfg = this.getAgentConfigRow(id, agentId);
        if (cfg && cfg.enabled === 1) {
          return id;
        }
      }
    }
    if (matchingIds[0]) {
      return matchingIds[0];
    }
    return this.services.nodes.resolveTargetNodeId(undefined);
  }

  async listOrchestrationCapabilities(): Promise<{
    delegationPolicy: DelegationPolicy;
    onlineNodeCount: number;
    profiles: AgentProfile[];
    unschedulableProfiles: OrchestratorUnschedulablePreset[];
    readyAgents: OrchestratorReadyAgent[];
  }> {
    const settings = this.getSettings();
    const enabledProfiles = this.listProfiles({ enabledOnly: true });
    const readyAgents: OrchestratorReadyAgent[] = [];
    const onlineNodes: Array<{ id: string; name: string; tags: string[]; agents: string[] }> = [];
    const providerNameById = new Map<string, string>();

    for (const [nodeId, executor] of this.ctx.executors.entries()) {
      onlineNodes.push({
        id: nodeId,
        name: executor.descriptor.name,
        tags: executor.descriptor.tags,
        agents: executor.descriptor.agents,
      });
      try {
        const catalog = await this.listAgents({ nodeId });
        for (const a of catalog) {
          providerNameById.set(a.id, a.name);
          if (!a.configured || !a.enabled) continue;
          const nonModelOptions = a.configOptions.filter(
            (opt) => opt.category !== "model" && opt.id.toLowerCase() !== "model",
          );
          readyAgents.push({
            nodeId,
            nodeName: executor.descriptor.name,
            nodeTags: executor.descriptor.tags,
            agentId: a.id,
            name: a.name,
            defaultModel: a.defaultModel ?? null,
            models: [...new Set([...a.models, ...a.customModels])],
            permissionMode: a.permissionMode,
            status: a.lastProbeStatus ?? null,
            configOptions: nonModelOptions,
          });
        }
      } catch {
        // Skip unreachable node during capability aggregation
      }
    }

    const profiles: AgentProfile[] = [];
    const unschedulableProfiles: OrchestratorUnschedulablePreset[] = [];
    for (const profile of enabledProfiles) {
      const check = evaluatePresetSchedulability(profile, readyAgents, {
        onlineNodes,
        allowMockAgent: this.ctx.enableMockAgent,
        providerName: providerNameById.get(profile.agentId),
      });
      if (check.schedulable) {
        profiles.push(profile);
      } else {
        unschedulableProfiles.push({
          profileId: profile.id,
          name: profile.name,
          reason: check.reason ?? "No matching online node",
        });
      }
    }

    return {
      delegationPolicy: settings.delegationPolicy,
      onlineNodeCount: this.ctx.executors.size,
      profiles,
      unschedulableProfiles,
      readyAgents,
    };
  }

  async getOrchestratorPreview(): Promise<OrchestratorPreview> {
    const caps = await this.listOrchestrationCapabilities();
    const promptPreview = this.services.prompts.buildOrchestratorGuidanceFromCaps(caps);
    const profilesFingerprint = this.services.prompts.computeProfilesFingerprint(caps);
    return {
      delegationPolicy: caps.delegationPolicy,
      onlineNodeCount: caps.onlineNodeCount,
      readyAgents: caps.readyAgents,
      presets: caps.profiles,
      unschedulablePresets: caps.unschedulableProfiles,
      profilesFingerprint,
      promptPreview,
    };
  }
}
