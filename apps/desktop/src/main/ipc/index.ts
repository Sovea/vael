import crypto from "node:crypto";
import type { MainService } from "@sovea/electron-ipc-service/main";
import { isLocalePreference, type RuntimeLocale, resolveLocale } from "@vael/i18n";
import { createSyncTranslator } from "@vael/i18n/sync";
import {
  BRAND,
  type HostNotificationInput,
  type HostOpenInEditorInput,
  type HostTitleBarThemeInput,
  type HostWindowChromeState,
  sanitizeCustomHttpHeaders,
} from "@vael/shared";
import type { DesktopIpcSchema } from "../../common/ipc-schema.js";
import type {
  AddHubInput,
  AuthenticateHubResult,
  DesktopHubEntry,
  EnableLocalNodeForHubInput,
  ExportHubBundleUiResult,
  HubProbeResult,
  MigrateHubToRemoteInput,
  MigrateHubToRemoteResult,
  SetHubTokenInput,
  StartLocalHubInput,
  UpdateHubTransportInput,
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
  readonly getSystemLocale?: () => string;
  readonly probeHub: (
    url: string,
    signal?: AbortSignal,
    hubId?: string,
    locale?: RuntimeLocale,
  ) => Promise<HubProbeResult>;
  readonly probeLocal: (signal?: AbortSignal, locale?: RuntimeLocale) => Promise<HubProbeResult>;
  readonly authenticateHub?: (
    hub: DesktopHubEntry,
    webContentsId: number,
  ) => Promise<AuthenticateHubResult>;
  readonly clearHubSession?: (hubId: string) => Promise<void>;
  readonly disposeHubSession?: (hubId: string) => Promise<void>;
  readonly setHubProxyHeaders?: (hubId: string, headers: Record<string, string>) => void;
  readonly deleteHubProxyHeaders?: (hubId: string) => void;
  readonly syncHubSessionHeaders?: (hubId: string, hubUrl: string) => void;
  readonly getHubIdForWindow?: (webContentsId: number) => string | null;
  readonly getManagedServer?: () => ManagedServerInfo | null;
  readonly getManagedNode?: () => ManagedNodeInfo | null;
  readonly startLocalHub?: (
    input: StartLocalHubInput,
    signal?: AbortSignal,
    locale?: RuntimeLocale,
  ) => Promise<ManagedServerInfo>;
  readonly stopLocalHub?: () => Promise<void>;
  readonly upgradeLocalService?: (locale?: RuntimeLocale) => Promise<UpgradeLocalServiceResult>;
  readonly enableLocalNodeForHub?: (
    hub: DesktopHubEntry,
    input: EnableLocalNodeForHubInput,
    signal?: AbortSignal,
    locale?: RuntimeLocale,
  ) => Promise<ManagedNodeInfo>;
  readonly disableLocalNode?: () => Promise<void>;
  readonly openNewWindow?: (hubId?: string) => Promise<void>;
  readonly setHubToken?: (hubId: string, token: string) => void;
  readonly deleteHubToken?: (hubId: string) => void;
  readonly trustPendingCertificate?: () => Promise<void>;
  readonly dismissPendingCertificate?: () => void;
  readonly revokeCertificate?: (origin: string) => void;
  readonly exportLocalHubBundle?: (
    webContentsId: number,
    signal?: AbortSignal,
  ) => Promise<ExportHubBundleUiResult>;
  readonly migrateLocalHubToRemote?: (
    targetHub: DesktopHubEntry,
    input: MigrateHubToRemoteInput,
    signal?: AbortSignal,
  ) => Promise<MigrateHubToRemoteResult>;
  readonly pickLocalDirectory?: (
    webContentsId: number,
    options?: { readonly title?: string },
  ) => Promise<string | null>;
  readonly revealInFileManager?: (absolutePath: string) => Promise<void>;
  readonly openInEditor?: (input: HostOpenInEditorInput) => Promise<void>;
  readonly openInTerminal?: (absolutePath: string) => Promise<void>;
  readonly connectWindowToHub: (webContentsId: number, hub: DesktopHubEntry) => Promise<void>;
  readonly openLauncherInWindow: (webContentsId: number) => Promise<void>;
  readonly getWindowChromeState: (webContentsId: number) => HostWindowChromeState;
  readonly setWindowTitleBarTheme?: (webContentsId: number, input: HostTitleBarThemeInput) => void;
  readonly openExternalUrl: (url: string) => Promise<void>;
  readonly showNotification: (webContentsId: number, input: HostNotificationInput) => Promise<void>;
  readonly setBadgeCount: (count: number) => Promise<void>;
}

export function resolveDesktopLocale(
  stores: DesktopStores,
  getSystemLocale?: () => string,
): RuntimeLocale {
  const raw = stores.prefsStore.getState().locale;
  const systemLocale = getSystemLocale?.();
  return resolveLocale(
    isLocalePreference(raw) ? raw : "system",
    systemLocale ? [systemLocale] : [],
  );
}

export function applyLocalProbeToStores(
  stores: DesktopStores,
  result: HubProbeResult,
  managedServer: ManagedServerInfo | null,
  managedNode: ManagedNodeInfo | null,
  locale?: RuntimeLocale,
): void {
  const now = Date.now();
  const runtimeState = stores.runtimeStore.getState();

  if (result.reachable) {
    const isManaged = Boolean(managedServer && managedServer.url === result.url);
    const assessment = assessHubVersionCompatibility(
      result,
      runtimeState.bundledVersion,
      locale ?? resolveDesktopLocale(stores),
    );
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
    // A missing local daemon on startup is a normal idle state, not an error banner.
    lastError: null,
  });
}

export function registerDesktopIpcHandlers(deps: RegisterDesktopIpcDeps): void {
  const { ipc, stores } = deps;

  const getLocale = (): RuntimeLocale => resolveDesktopLocale(stores, deps.getSystemLocale);
  const getTranslator = () => createSyncTranslator(getLocale(), BRAND);

  const refreshLocalProbe = async (signal?: AbortSignal): Promise<HubProbeResult> => {
    stores.runtimeStore.actions.updateLocalProbe({
      localHubStatus: "probing",
      lastError: null,
    });
    const locale = getLocale();
    const result = await deps.probeLocal(signal, locale);
    applyLocalProbeToStores(
      stores,
      result,
      deps.getManagedServer?.() ?? null,
      deps.getManagedNode?.() ?? null,
      locale,
    );
    return result;
  };

  ipc.handle("admin:probeHub", async (ctx, rawUrl, hubId) => {
    if (typeof rawUrl !== "string") {
      throw new TypeError("Hub URL must be a string.");
    }
    const cleanHubId = typeof hubId === "string" && hubId.trim() ? hubId.trim() : undefined;
    return deps.probeHub(rawUrl, ctx.signal, cleanHubId, getLocale());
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
      const started = await deps.startLocalHub({ includeLocalNode }, ctx.signal, getLocale());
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
      const outcome = await deps.upgradeLocalService(getLocale());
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
      throw new Error(getTranslator().t("desktop.ipc.hubNotFound", { hubId: input.hubId }));
    }

    const runtime = stores.runtimeStore.getState();
    if (
      hub.id === LOCAL_HUB_ID &&
      (runtime.localHubStatus === "attached" || runtime.localHubStatus === "managed") &&
      runtime.localHubMode === "embedded"
    ) {
      throw new Error(getTranslator().t("desktop.ipc.localHubAlreadyEmbedded"));
    }

    stores.runtimeStore.actions.updateLocalProbe({
      localNodeStatus: "starting",
      localNodeError: null,
    });
    try {
      const info = await deps.enableLocalNodeForHub(hub, input, ctx.signal, getLocale());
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
      throw new Error(getTranslator().t("desktop.ipc.invalidHubUrl"));
    }

    const existing = stores.hubsStore.getState().hubs.find((h) => h.url === normalized);
    if (existing) {
      return existing;
    }

    const probe = await deps.probeHub(normalized, ctx.signal, undefined, getLocale());
    // Adopt same-host HTTPS redirect upgrades automatically so OriginAuthorizer stays aligned.
    const canonicalUrl = probe.resolvedUrl || normalized;
    const existingCanonical = stores.hubsStore.getState().hubs.find((h) => h.url === canonicalUrl);
    if (existingCanonical) {
      return existingCanonical;
    }

    const trimmedLabel = typeof input.label === "string" ? input.label.trim() : "";
    const entry: DesktopHubEntry = {
      id: `hub_${crypto.randomBytes(6).toString("hex")}`,
      label: trimmedLabel || new URL(canonicalUrl).host,
      url: canonicalUrl,
      kind: input.kind === "local" ? "local" : "remote",
      lastConnectedAt: null,
      lastVersion: probe.appVersion,
      lastLocalNodeId: probe.localNodeId,
    };
    stores.hubsStore.actions.upsertHub(entry);
    deps.syncHubSessionHeaders?.(entry.id, entry.url);
    return entry;
  });

  ipc.handle("admin:removeHub", async (_ctx, hubId) => {
    if (typeof hubId !== "string" || !hubId.trim()) {
      throw new TypeError("Hub ID must be a non-empty string.");
    }
    const trimmed = hubId.trim();
    deps.deleteHubToken?.(trimmed);
    deps.deleteHubProxyHeaders?.(trimmed);
    await deps.disposeHubSession?.(trimmed);
    stores.hubsStore.actions.removeHub(trimmed);
  });

  ipc.handle("admin:authenticateHub", async (ctx, hubId) => {
    if (typeof hubId !== "string" || !hubId.trim()) {
      throw new TypeError("Hub ID must be a non-empty string.");
    }
    if (!deps.authenticateHub) {
      throw new Error(getTranslator().t("desktop.ipc.interactiveAuthUnavailable"));
    }
    const hub = stores.hubsStore.getState().hubs.find((h) => h.id === hubId.trim());
    if (!hub) {
      throw new Error(getTranslator().t("desktop.ipc.hubNotFound", { hubId }));
    }
    const result = await deps.authenticateHub(hub, ctx.source.webContentsId);
    if (result.authenticated && result.probe) {
      const canonicalUrl = result.probe.resolvedUrl || hub.url;
      const updated: DesktopHubEntry = {
        ...hub,
        url: canonicalUrl,
        lastVersion: result.probe.appVersion ?? hub.lastVersion,
        lastLocalNodeId: result.probe.localNodeId ?? hub.lastLocalNodeId,
      };
      stores.hubsStore.actions.upsertHub(updated);
      deps.syncHubSessionHeaders?.(updated.id, updated.url);
    }
    return result;
  });

  ipc.handle("admin:clearHubSession", async (_ctx, hubId) => {
    if (typeof hubId !== "string" || !hubId.trim()) {
      throw new TypeError("Hub ID must be a non-empty string.");
    }
    await deps.clearHubSession?.(hubId.trim());
  });

  ipc.handle("admin:updateHubTransport", (_ctx, input: UpdateHubTransportInput) => {
    if (!input || typeof input !== "object" || typeof input.hubId !== "string") {
      throw new TypeError("Invalid Hub transport payload.");
    }
    const hubId = input.hubId.trim();
    const hub = stores.hubsStore.getState().hubs.find((h) => h.id === hubId);
    if (!hub) {
      throw new Error(getTranslator().t("desktop.ipc.hubNotFound", { hubId }));
    }

    let nextNodeUrl = hub.nodeUrl ?? null;
    if (input.nodeUrl !== undefined) {
      if (input.nodeUrl === null || !input.nodeUrl.trim()) {
        nextNodeUrl = null;
      } else {
        const normalizedNodeUrl = normalizeHubUrl(input.nodeUrl);
        if (!normalizedNodeUrl) {
          throw new Error(getTranslator().t("desktop.ipc.invalidNodeUrl"));
        }
        nextNodeUrl = normalizedNodeUrl;
      }
    }

    let hasProxyHeaders = Boolean(hub.hasProxyHeaders);
    let proxyHeaderNames = hub.proxyHeaderNames ? [...hub.proxyHeaderNames] : [];

    if (input.proxyHeaders !== undefined) {
      if (input.proxyHeaders === null) {
        deps.deleteHubProxyHeaders?.(hubId);
        hasProxyHeaders = false;
        proxyHeaderNames = [];
      } else {
        const clean = sanitizeCustomHttpHeaders(input.proxyHeaders);
        if (Object.keys(clean).length === 0) {
          deps.deleteHubProxyHeaders?.(hubId);
          hasProxyHeaders = false;
          proxyHeaderNames = [];
        } else {
          if (!deps.setHubProxyHeaders) {
            throw new Error(getTranslator().t("desktop.ipc.keychainNotConfigured"));
          }
          deps.setHubProxyHeaders(hubId, clean);
          hasProxyHeaders = true;
          proxyHeaderNames = Object.keys(clean);
        }
      }
      deps.syncHubSessionHeaders?.(hubId, hub.url);
    }

    const updated: DesktopHubEntry = {
      ...hub,
      nodeUrl: nextNodeUrl,
      hasProxyHeaders,
      proxyHeaderNames,
    };
    stores.hubsStore.actions.upsertHub(updated);
    return updated;
  });

  ipc.handle("admin:connectHub", async (ctx, hubId) => {
    if (typeof hubId !== "string" || !hubId.trim()) {
      throw new TypeError("Hub ID must be a non-empty string.");
    }
    let hub = stores.hubsStore.getState().hubs.find((h) => h.id === hubId.trim());
    if (!hub) {
      throw new Error(getTranslator().t("desktop.ipc.hubNotFound", { hubId }));
    }

    stores.hubsStore.actions.setProbing(true, null);
    try {
      let probe = await deps.probeHub(hub.url, ctx.signal, hub.id, getLocale());

      // Persist automatic same-host http:// -> https:// upgrades before connecting.
      if (probe.resolvedUrl && probe.resolvedUrl !== hub.url) {
        hub = { ...hub, url: probe.resolvedUrl };
        stores.hubsStore.actions.upsertHub(hub);
        deps.syncHubSessionHeaders?.(hub.id, hub.url);
      }

      if (!probe.reachable) {
        // When a reverse proxy / SSO gateway intercepts `/health`, launch the isolated
        // unprivileged AuthWindow so the user can sign in once and immediately enter the Hub.
        if (
          (probe.authRequired ||
            probe.status === "auth_required" ||
            probe.status === "not_vael_or_auth") &&
          deps.authenticateHub
        ) {
          stores.hubsStore.actions.setProbing(false, null);
          const authOutcome = await deps.authenticateHub(hub, ctx.source.webContentsId);
          if (!authOutcome.authenticated) {
            return;
          }
          if (authOutcome.probe) {
            probe = authOutcome.probe;
            if (probe.resolvedUrl && probe.resolvedUrl !== hub.url) {
              hub = { ...hub, url: probe.resolvedUrl };
              stores.hubsStore.actions.upsertHub(hub);
              deps.syncHubSessionHeaders?.(hub.id, hub.url);
            }
          }
        } else if (probe.status === "tls_untrusted") {
          // Allow Electron's `certificate-error` TOFU workflow to inspect & prompt for the cert.
          stores.hubsStore.actions.setProbing(false, null);
          await deps.connectWindowToHub(ctx.source.webContentsId, hub);
          return;
        } else {
          const message =
            probe.error ?? getTranslator().t("desktop.ipc.unableToReachHub", { url: hub.url });
          stores.hubsStore.actions.setProbing(false, message);
          throw new Error(message);
        }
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

  ipc.handle("admin:openNewWindow", async (_ctx, hubId) => {
    if (!deps.openNewWindow) {
      throw new Error("Multi-window support is not configured.");
    }
    await deps.openNewWindow(typeof hubId === "string" && hubId.trim() ? hubId.trim() : undefined);
  });

  ipc.handle("admin:setHubToken", (_ctx, input: SetHubTokenInput) => {
    if (!deps.setHubToken) {
      throw new Error(getTranslator().t("desktop.ipc.keychainNotConfigured"));
    }
    if (
      !input ||
      typeof input !== "object" ||
      typeof input.hubId !== "string" ||
      typeof input.token !== "string"
    ) {
      throw new TypeError("Invalid Hub token payload.");
    }
    deps.setHubToken(input.hubId.trim(), input.token.trim());
    const hub = stores.hubsStore.getState().hubs.find((h) => h.id === input.hubId.trim());
    if (hub) {
      stores.hubsStore.actions.upsertHub({ ...hub, hasStoredToken: true });
    }
  });

  ipc.handle("admin:deleteHubToken", (_ctx, hubId) => {
    if (!deps.deleteHubToken) {
      throw new Error(getTranslator().t("desktop.ipc.keychainNotConfigured"));
    }
    if (typeof hubId !== "string" || !hubId.trim()) {
      throw new TypeError("Hub ID must be a non-empty string.");
    }
    deps.deleteHubToken(hubId.trim());
    const hub = stores.hubsStore.getState().hubs.find((h) => h.id === hubId.trim());
    if (hub) {
      stores.hubsStore.actions.upsertHub({ ...hub, hasStoredToken: false });
    }
  });

  ipc.handle("admin:trustPendingCertificate", async () => {
    if (!deps.trustPendingCertificate) {
      throw new Error("Certificate trust management is not configured.");
    }
    await deps.trustPendingCertificate();
  });

  ipc.handle("admin:dismissPendingCertificate", () => {
    deps.dismissPendingCertificate?.();
  });

  ipc.handle("admin:revokeCertificate", (_ctx, origin) => {
    if (!deps.revokeCertificate) {
      throw new Error("Certificate trust management is not configured.");
    }
    if (typeof origin !== "string" || !origin.trim()) {
      throw new TypeError("Origin must be a non-empty string.");
    }
    deps.revokeCertificate(origin.trim());
  });

  ipc.handle("admin:exportLocalHubBundle", async (ctx) => {
    if (!deps.exportLocalHubBundle) {
      throw new Error("Hub export is not configured.");
    }
    return deps.exportLocalHubBundle(ctx.source.webContentsId, ctx.signal);
  });

  ipc.handle("admin:migrateLocalHubToRemote", async (ctx, input: MigrateHubToRemoteInput) => {
    if (!deps.migrateLocalHubToRemote) {
      throw new Error("Hub migration is not configured.");
    }
    if (!input || typeof input !== "object" || typeof input.targetHubId !== "string") {
      throw new TypeError("Target Hub ID is required.");
    }
    const targetHub = stores.hubsStore
      .getState()
      .hubs.find((h) => h.id === input.targetHubId.trim() && h.kind === "remote");
    if (!targetHub) {
      throw new Error(getTranslator().t("desktop.ipc.targetRemoteHubNotFound"));
    }
    return deps.migrateLocalHubToRemote(targetHub, input, ctx.signal);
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

  ipc.handle("host:pickLocalDirectory", async (ctx, options) => {
    if (!deps.pickLocalDirectory) return null;
    const title =
      options && typeof options === "object" && typeof options.title === "string"
        ? options.title.slice(0, 120)
        : undefined;
    return deps.pickLocalDirectory(ctx.source.webContentsId, title ? { title } : undefined);
  });

  ipc.handle("host:revealInFileManager", async (_ctx, absolutePath) => {
    if (!deps.revealInFileManager) {
      throw new Error("Reveal in file manager is unavailable.");
    }
    if (typeof absolutePath !== "string" || !absolutePath.trim()) {
      throw new TypeError("Path must be a non-empty string.");
    }
    await deps.revealInFileManager(absolutePath);
  });

  ipc.handle("host:openInEditor", async (_ctx, input: HostOpenInEditorInput) => {
    if (!deps.openInEditor) {
      throw new Error("Opening external editors is unavailable.");
    }
    if (
      !input ||
      typeof input !== "object" ||
      typeof input.path !== "string" ||
      !input.path.trim()
    ) {
      throw new TypeError("Editor target path must be a non-empty string.");
    }
    const preferred = stores.prefsStore.getState().preferredEditor;
    await deps.openInEditor({
      path: input.path,
      editorId: typeof input.editorId === "string" && input.editorId ? input.editorId : preferred,
      ...(typeof input.line === "number" && Number.isInteger(input.line) && input.line > 0
        ? { line: input.line }
        : {}),
    });
  });

  ipc.handle("host:openInTerminal", async (_ctx, absolutePath) => {
    if (!deps.openInTerminal) {
      throw new Error("Opening external terminal is unavailable.");
    }
    if (typeof absolutePath !== "string" || !absolutePath.trim()) {
      throw new TypeError("Terminal path must be a non-empty string.");
    }
    await deps.openInTerminal(absolutePath);
  });

  ipc.handle("host:reauthenticate", async (ctx) => {
    if (!deps.authenticateHub) {
      return false;
    }
    const hubId =
      deps.getHubIdForWindow?.(ctx.source.webContentsId) ?? stores.hubsStore.getState().activeHubId;
    if (!hubId) return false;
    const hub = stores.hubsStore.getState().hubs.find((h) => h.id === hubId);
    if (!hub) return false;
    const result = await deps.authenticateHub(hub, ctx.source.webContentsId);
    return result.authenticated;
  });

  ipc.handle("host:setTitleBarTheme", (ctx, input: HostTitleBarThemeInput) => {
    if (!input || typeof input !== "object") return;
    const theme = input.theme === "light" ? "light" : "dark";
    deps.setWindowTitleBarTheme?.(ctx.source.webContentsId, {
      theme,
      ...(typeof input.backgroundColor === "string"
        ? { backgroundColor: input.backgroundColor }
        : {}),
      ...(typeof input.symbolColor === "string" ? { symbolColor: input.symbolColor } : {}),
      ...(typeof input.height === "number" ? { height: input.height } : {}),
    });
  });

  ipc.handle("host:getLocale", () => {
    return stores.prefsStore.getState().locale;
  });

  ipc.handle("host:setLocale", (_ctx, preference: string) => {
    if (!isLocalePreference(preference)) return;
    if (stores.prefsStore.getState().locale === preference) return;
    stores.prefsStore.actions.updatePrefs({ locale: preference });
  });
}
