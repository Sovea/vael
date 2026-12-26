import crypto from "node:crypto";
import type { MainService } from "@sovea/electron-ipc-service/main";
import type { HostNotificationInput, HostWindowChromeState } from "@vael/shared";
import type { DesktopIpcSchema } from "../../common/ipc-schema.js";
import type {
  AddHubInput,
  DesktopHubEntry,
  EnableLocalNodeForHubInput,
  HubProbeResult,
  StartLocalHubInput,
  UpgradeLocalServiceResult,
} from "../../common/types.js";
import { isAllowedExternalNavigationUrl, normalizeHubUrl } from "../../common/utils/window.js";
import { LOCAL_HUB_ID } from "../runtime/hub-persistence.js";
import {
  assessHubVersionCompatibility,
  type ManagedNodeInfo,
  type ManagedServerInfo,
} from "../runtime/sidecar-supervisor.js";
import type { DesktopStores } from "../stores/index.js";

export interface RegisterDesktopIpcDeps {
  readonly ipc: MainService<DesktopIpcSchema>;
  readonly stores: DesktopStores;
  readonly probeHub: (url: string, signal?: AbortSignal) => Promise<HubProbeResult>;
  readonly probeLocal: (signal?: AbortSignal) => Promise<HubProbeResult>;
  readonly getManagedServer?: () => ManagedServerInfo | null;
  readonly getManagedNode?: () => ManagedNodeInfo | null;
  readonly startLocalHub?: (
    input: StartLocalHubInput,
    signal?: AbortSignal,
  ) => Promise<ManagedServerInfo>;
  readonly stopLocalHub?: () => Promise<void>;
  readonly upgradeLocalService?: () => Promise<UpgradeLocalServiceResult>;
  readonly enableLocalNodeForHub?: (
    hub: DesktopHubEntry,
    input: EnableLocalNodeForHubInput,
    signal?: AbortSignal,
  ) => Promise<ManagedNodeInfo>;
  readonly disableLocalNode?: () => Promise<void>;
  readonly connectWindowToHub: (webContentsId: number, hub: DesktopHubEntry) => Promise<void>;
  readonly openLauncherInWindow: (webContentsId: number) => Promise<void>;
  readonly getWindowChromeState: (webContentsId: number) => HostWindowChromeState;
  readonly openExternalUrl: (url: string) => Promise<void>;
  readonly showNotification: (webContentsId: number, input: HostNotificationInput) => Promise<void>;
  readonly setBadgeCount: (count: number) => Promise<void>;
}

export function applyLocalProbeToStores(
  stores: DesktopStores,
  result: HubProbeResult,
  managedServer: ManagedServerInfo | null,
  managedNode: ManagedNodeInfo | null,
): void {
  const now = Date.now();
  const runtimeState = stores.runtimeStore.getState();

  if (result.reachable) {
    const isManaged = Boolean(managedServer && managedServer.url === result.url);
    const assessment = assessHubVersionCompatibility(result, runtimeState.bundledVersion);
    const localNodeStatus =
      result.mode === "embedded" ? "embedded_in_server" : managedNode ? "managed" : "idle";

    stores.runtimeStore.actions.updateLocalProbe({
      localHubStatus: isManaged ? "managed" : "attached",
      localHubSource: isManaged ? "managed" : "external",
      localHubUrl: result.url,
      localHubVersion: result.appVersion,
      localHubUpdateAvailable: !isManaged && assessment.updateAvailable,
      localHubIncompatible: assessment.incompatible,
      localHubIncompatibilityReason: assessment.incompatibilityReason,
      localNodeId: result.localNodeId ?? managedNode?.nodeId ?? null,
      localHubMode: result.mode,
      localNodeStatus,
      localNodeTargetHubUrl:
        localNodeStatus === "embedded_in_server" ? result.url : (managedNode?.hubUrl ?? null),
      localNodeError: null,
      lastCheckedAt: now,
      lastError: null,
    });

    const existingLocal = stores.hubsStore.getState().hubs.find((h) => h.id === LOCAL_HUB_ID);
    if (existingLocal) {
      stores.hubsStore.actions.upsertHub({
        ...existingLocal,
        url: result.url,
        lastVersion: result.appVersion,
        lastLocalNodeId: result.localNodeId,
      });
    }
    return;
  }

  stores.runtimeStore.actions.updateLocalProbe({
    localHubStatus: "unavailable",
    localHubSource: null,
    localHubVersion: null,
    localHubUpdateAvailable: false,
    localHubIncompatible: false,
    localHubIncompatibilityReason: null,
    localNodeId: managedNode?.nodeId ?? null,
    localHubMode: null,
    localNodeStatus: managedNode ? "managed" : "idle",
    localNodeTargetHubUrl: managedNode?.hubUrl ?? null,
    lastCheckedAt: now,
    lastError: result.error,
  });
}

export function registerDesktopIpcHandlers(deps: RegisterDesktopIpcDeps): void {
  const { ipc, stores } = deps;

  const refreshLocalProbe = async (signal?: AbortSignal): Promise<HubProbeResult> => {
    stores.runtimeStore.actions.updateLocalProbe({
      localHubStatus: "probing",
      lastError: null,
    });
    const result = await deps.probeLocal(signal);
    applyLocalProbeToStores(
      stores,
      result,
      deps.getManagedServer?.() ?? null,
      deps.getManagedNode?.() ?? null,
    );
    return result;
  };

  ipc.handle("admin:probeHub", async (ctx, rawUrl) => {
    if (typeof rawUrl !== "string") {
      throw new TypeError("Hub URL must be a string.");
    }
    return deps.probeHub(rawUrl, ctx.signal);
  });

  ipc.handle("admin:probeLocalHub", async (ctx) => {
    return refreshLocalProbe(ctx.signal);
  });

  ipc.handle("admin:startLocalHub", async (ctx, input: StartLocalHubInput) => {
    if (!deps.startLocalHub) {
      throw new Error("Managed local Hub startup is not configured.");
    }
    const includeLocalNode = input?.includeLocalNode !== false;
    stores.runtimeStore.actions.updateLocalProbe({
      localHubStatus: "starting",
      lastError: null,
    });
    try {
      const started = await deps.startLocalHub({ includeLocalNode }, ctx.signal);
      const managedNode = deps.getManagedNode?.() ?? null;
      const localNodeStatus =
        started.mode === "embedded" ? "embedded_in_server" : managedNode ? "managed" : "idle";
      stores.runtimeStore.actions.updateLocalProbe({
        localHubStatus: "managed",
        localHubSource: "managed",
        localHubUrl: started.url,
        localHubVersion: started.appVersion,
        localHubUpdateAvailable: false,
        localHubIncompatible: false,
        localHubIncompatibilityReason: null,
        localNodeId: started.localNodeId ?? managedNode?.nodeId ?? null,
        localHubMode: started.mode,
        localNodeStatus,
        localNodeTargetHubUrl:
          localNodeStatus === "embedded_in_server" ? started.url : (managedNode?.hubUrl ?? null),
        localNodeError: null,
        lastCheckedAt: Date.now(),
        lastError: null,
      });

      const existingLocal = stores.hubsStore.getState().hubs.find((h) => h.id === LOCAL_HUB_ID);
      if (existingLocal) {
        stores.hubsStore.actions.upsertHub({
          ...existingLocal,
          url: started.url,
          lastVersion: started.appVersion,
          lastLocalNodeId: started.localNodeId,
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      stores.runtimeStore.actions.updateLocalProbe({
        localHubStatus: "error",
        lastError: message,
      });
      throw err;
    }
  });

  ipc.handle("admin:stopLocalHub", async () => {
    if (!deps.stopLocalHub) {
      throw new Error("Managed local Hub control is not configured.");
    }
    await deps.stopLocalHub();
    const managedNode = deps.getManagedNode?.() ?? null;
    stores.runtimeStore.actions.updateLocalProbe({
      localHubStatus: "unavailable",
      localHubSource: null,
      localHubVersion: null,
      localHubMode: null,
      localHubUpdateAvailable: false,
      localHubIncompatible: false,
      localHubIncompatibilityReason: null,
      localNodeId: managedNode?.nodeId ?? null,
      localNodeStatus: managedNode ? "managed" : "idle",
      localNodeTargetHubUrl: managedNode?.hubUrl ?? null,
      lastCheckedAt: Date.now(),
      lastError: null,
    });
  });

  ipc.handle("admin:upgradeLocalService", async (ctx) => {
    if (!deps.upgradeLocalService) {
      throw new Error("External service upgrade is not configured.");
    }
    stores.runtimeStore.actions.updateLocalProbe({
      upgradingLocalService: true,
      lastError: null,
    });
    try {
      const outcome = await deps.upgradeLocalService();
      await refreshLocalProbe(ctx.signal);
      if (!outcome.ok) {
        stores.runtimeStore.actions.updateLocalProbe({ lastError: outcome.message });
      }
      return outcome;
    } finally {
      stores.runtimeStore.actions.updateLocalProbe({ upgradingLocalService: false });
    }
  });

  ipc.handle("admin:enableLocalNodeForHub", async (ctx, input: EnableLocalNodeForHubInput) => {
    if (!deps.enableLocalNodeForHub) {
      throw new Error("Managed local Node control is not configured.");
    }
    if (!input || typeof input.hubId !== "string" || !input.hubId.trim()) {
      throw new TypeError("Target hubId must be a non-empty string.");
    }
    const hub = stores.hubsStore.getState().hubs.find((h) => h.id === input.hubId.trim());
    if (!hub) {
      throw new Error(`Hub '${input.hubId}' was not found.`);
    }

    const runtime = stores.runtimeStore.getState();
    if (
      hub.id === LOCAL_HUB_ID &&
      (runtime.localHubStatus === "attached" || runtime.localHubStatus === "managed") &&
      runtime.localHubMode === "embedded"
    ) {
      throw new Error(
        "The local Hub already embeds an execution node on this machine; no duplicate standalone node is needed.",
      );
    }

    stores.runtimeStore.actions.updateLocalProbe({
      localNodeStatus: "starting",
      localNodeError: null,
    });
    try {
      const info = await deps.enableLocalNodeForHub(hub, input, ctx.signal);
      stores.runtimeStore.actions.updateLocalProbe({
        localNodeStatus: "managed",
        localNodeId: info.nodeId,
        localNodeTargetHubUrl: info.hubUrl,
        localNodeError: null,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      stores.runtimeStore.actions.updateLocalProbe({
        localNodeStatus: "error",
        localNodeError: message,
      });
      throw err;
    }
  });

  ipc.handle("admin:disableLocalNode", async () => {
    if (!deps.disableLocalNode) {
      throw new Error("Managed local Node control is not configured.");
    }
    await deps.disableLocalNode();
    const runtime = stores.runtimeStore.getState();
    const hasEmbeddedServer =
      (runtime.localHubStatus === "attached" || runtime.localHubStatus === "managed") &&
      runtime.localHubMode === "embedded";
    stores.runtimeStore.actions.updateLocalProbe({
      localNodeStatus: hasEmbeddedServer ? "embedded_in_server" : "idle",
      localNodeTargetHubUrl: hasEmbeddedServer ? runtime.localHubUrl : null,
      localNodeError: null,
    });
  });

  ipc.handle("admin:addHub", async (ctx, input: AddHubInput) => {
    if (!input || typeof input !== "object" || typeof input.url !== "string") {
      throw new TypeError("Invalid Hub payload.");
    }
    const normalized = normalizeHubUrl(input.url);
    if (!normalized) {
      throw new Error("Enter a valid http:// or https:// Hub URL.");
    }

    const existing = stores.hubsStore.getState().hubs.find((h) => h.url === normalized);
    if (existing) {
      return existing;
    }

    const probe = await deps.probeHub(normalized, ctx.signal);
    const trimmedLabel = typeof input.label === "string" ? input.label.trim() : "";
    const entry: DesktopHubEntry = {
      id: `hub_${crypto.randomBytes(6).toString("hex")}`,
      label: trimmedLabel || new URL(normalized).host,
      url: normalized,
      kind: input.kind === "local" ? "local" : "remote",
      lastConnectedAt: null,
      lastVersion: probe.appVersion,
      lastLocalNodeId: probe.localNodeId,
    };
    stores.hubsStore.actions.upsertHub(entry);
    return entry;
  });

  ipc.handle("admin:removeHub", (_ctx, hubId) => {
    if (typeof hubId !== "string" || !hubId.trim()) {
      throw new TypeError("Hub ID must be a non-empty string.");
    }
    stores.hubsStore.actions.removeHub(hubId.trim());
  });

  ipc.handle("admin:connectHub", async (ctx, hubId) => {
    if (typeof hubId !== "string" || !hubId.trim()) {
      throw new TypeError("Hub ID must be a non-empty string.");
    }
    const hub = stores.hubsStore.getState().hubs.find((h) => h.id === hubId.trim());
    if (!hub) {
      throw new Error(`Hub '${hubId}' was not found.`);
    }

    stores.hubsStore.actions.setProbing(true, null);
    try {
      const probe = await deps.probeHub(hub.url, ctx.signal);
      if (!probe.reachable) {
        const message = probe.error ?? `Unable to reach ${hub.url}`;
        stores.hubsStore.actions.setProbing(false, message);
        throw new Error(message);
      }
      const updated: DesktopHubEntry = {
        ...hub,
        lastConnectedAt: Date.now(),
        lastVersion: probe.appVersion ?? hub.lastVersion,
        lastLocalNodeId: probe.localNodeId ?? hub.lastLocalNodeId,
      };
      stores.hubsStore.actions.upsertHub(updated);
      stores.hubsStore.actions.setActiveHub(updated.id, "hub");
      stores.hubsStore.actions.setProbing(false, null);
      await deps.connectWindowToHub(ctx.source.webContentsId, updated);
    } catch (err) {
      stores.hubsStore.actions.setProbing(false, err instanceof Error ? err.message : String(err));
      throw err;
    }
  });

  ipc.handle("host:getChromeState", (ctx) => {
    return deps.getWindowChromeState(ctx.source.webContentsId);
  });

  ipc.handle("host:openExternalUrl", async (_ctx, url) => {
    if (typeof url !== "string" || !isAllowedExternalNavigationUrl(url)) {
      throw new Error("Blocked non-http(s)/mailto external URL.");
    }
    await deps.openExternalUrl(url);
  });

  ipc.handle("host:notify", async (ctx, input) => {
    if (
      !input ||
      typeof input !== "object" ||
      typeof input.title !== "string" ||
      typeof input.body !== "string"
    ) {
      throw new TypeError("Invalid notification payload.");
    }
    await deps.showNotification(ctx.source.webContentsId, {
      title: input.title.slice(0, 160),
      body: input.body.slice(0, 500),
      ...(typeof input.taskId === "string" && input.taskId ? { taskId: input.taskId } : {}),
      ...(typeof input.tag === "string" && input.tag ? { tag: input.tag } : {}),
    });
  });

  ipc.handle("host:setBadgeCount", async (_ctx, count) => {
    const normalized =
      typeof count === "number" && Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
    await deps.setBadgeCount(normalized);
  });

  ipc.handle("host:openHubSwitcher", async (ctx) => {
    stores.hubsStore.actions.setActiveHub(stores.hubsStore.getState().activeHubId, "launcher");
    await deps.openLauncherInWindow(ctx.source.webContentsId);
  });
}
