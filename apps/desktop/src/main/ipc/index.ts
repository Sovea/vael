import crypto from "node:crypto";
import type { MainService } from "@sovea/electron-ipc-service/main";
import type { HostNotificationInput, HostWindowChromeState } from "@vael/shared";
import type { DesktopIpcSchema } from "../../common/ipc-schema.js";
import type { AddHubInput, DesktopHubEntry, HubProbeResult } from "../../common/types.js";
import { isAllowedExternalNavigationUrl, normalizeHubUrl } from "../../common/utils/window.js";
import { LOCAL_HUB_ID } from "../runtime/hub-persistence.js";
import type { DesktopStores } from "../stores/index.js";

export interface RegisterDesktopIpcDeps {
  readonly ipc: MainService<DesktopIpcSchema>;
  readonly stores: DesktopStores;
  readonly probeHub: (url: string, signal?: AbortSignal) => Promise<HubProbeResult>;
  readonly probeLocal: (signal?: AbortSignal) => Promise<HubProbeResult>;
  readonly connectWindowToHub: (webContentsId: number, hub: DesktopHubEntry) => Promise<void>;
  readonly openLauncherInWindow: (webContentsId: number) => Promise<void>;
  readonly getWindowChromeState: (webContentsId: number) => HostWindowChromeState;
  readonly openExternalUrl: (url: string) => Promise<void>;
  readonly showNotification: (webContentsId: number, input: HostNotificationInput) => Promise<void>;
  readonly setBadgeCount: (count: number) => Promise<void>;
}

export function registerDesktopIpcHandlers(deps: RegisterDesktopIpcDeps): void {
  const { ipc, stores } = deps;

  ipc.handle("admin:probeHub", async (ctx, rawUrl) => {
    if (typeof rawUrl !== "string") {
      throw new TypeError("Hub URL must be a string.");
    }
    return deps.probeHub(rawUrl, ctx.signal);
  });

  ipc.handle("admin:probeLocalHub", async (ctx) => {
    stores.runtimeStore.actions.updateLocalProbe({
      localHubStatus: "probing",
      lastError: null,
    });
    const result = await deps.probeLocal(ctx.signal);
    const now = Date.now();
    if (result.reachable) {
      stores.runtimeStore.actions.updateLocalProbe({
        localHubStatus: "attached",
        localHubUrl: result.url,
        localHubVersion: result.appVersion,
        localNodeId: result.localNodeId,
        localHubMode: result.mode,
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
    } else {
      stores.runtimeStore.actions.updateLocalProbe({
        localHubStatus: "unavailable",
        localHubVersion: null,
        localNodeId: null,
        localHubMode: null,
        lastCheckedAt: now,
        lastError: result.error,
      });
    }
    return result;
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
