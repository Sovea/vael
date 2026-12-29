import { writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createService, type MainService } from "@sovea/electron-ipc-service/main";
import { createRuntime } from "@sovea/mirel/main";
import { isLocalePreference, resolveLocale } from "@vael/i18n";
import { createSyncTranslator } from "@vael/i18n/sync";
import { BRAND } from "@vael/shared";
import {
  app,
  dialog,
  globalShortcut,
  Menu,
  type MenuItemConstructorOptions,
  Notification,
  nativeTheme,
  powerMonitor,
  safeStorage,
  shell,
} from "electron";
import { DESKTOP_IPC_NAMESPACE, DESKTOP_MIREL_NAMESPACE } from "../common/constants/window.js";
import type { DesktopIpcSchema } from "../common/ipc-schema.js";
import { extractOrigin } from "../common/utils/window.js";
import { applyLocalProbeToStores, registerDesktopIpcHandlers } from "./ipc/index.js";
import { handleAppSchema } from "./modules/protocol/privilege/app.js";
import { registerSchemesAsPrivileged } from "./modules/protocol/privilege/index.js";
import {
  extractDeepLinkFromArgv,
  type ParsedDesktopDeepLink,
  parseDesktopDeepLink,
} from "./native/deep-links.js";
import {
  launchExternalEditor,
  launchExternalTerminal,
  validateExistingAbsolutePath,
} from "./native/external-apps.js";
import { getRendererDevUrl } from "./runtime/dev-server.js";
import { downloadHubBundle, pushHubHandoffViaLocalHub } from "./runtime/hub-migration-client.js";
import {
  DesktopConfigStore,
  LOCAL_HUB_ID,
  resolveStartupHubTarget,
} from "./runtime/hub-persistence.js";
import { probeHubHealth, probeLocalHub } from "./runtime/hub-probe.js";
import { HubSessionManager } from "./runtime/hub-session-manager.js";
import { locateSidecarRuntime } from "./runtime/sidecar-locator.js";
import { SidecarSupervisor } from "./runtime/sidecar-supervisor.js";
import { CertTrustStore } from "./security/cert-trust-store.js";
import { HubKeychainStore } from "./security/keychain-store.js";
import { OriginAuthorizer } from "./security/origin-authorizer.js";
import { createDesktopStores } from "./stores/index.js";
import { DesktopTrayManager } from "./tray/index.js";
import { openHubAuthWindow } from "./windows/auth-window.js";
import { DesktopWindowManager } from "./windows/window-manager.js";

const DEFAULT_GLOBAL_SHORTCUT = "CommandOrControl+Shift+V";

registerSchemesAsPrivileged();

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
}

let isQuitting = false;
let pendingDeepLink: ParsedDesktopDeepLink | null = extractDeepLinkFromArgv(process.argv);
let handleDeepLinkFn: ((link: ParsedDesktopDeepLink) => void) | null = null;

app.setName(BRAND.name);

// Register OS protocol handlers for `<cli>://`, `<pairScheme>://`, and `<pairScheme>s://`
for (const scheme of [BRAND.cli, BRAND.pairScheme, `${BRAND.pairScheme}s`]) {
  try {
    app.setAsDefaultProtocolClient(scheme);
  } catch {
    // Non-fatal in unpackaged dev builds
  }
}

app.on("open-url", (event, url) => {
  event.preventDefault();
  const parsed = parseDesktopDeepLink(url);
  if (!parsed) return;
  if (handleDeepLinkFn) {
    handleDeepLinkFn(parsed);
  } else {
    pendingDeepLink = parsed;
  }
});

app.on("before-quit", () => {
  isQuitting = true;
});

function getDesktopTranslator(localePreference: string) {
  const resolved = resolveLocale(
    isLocalePreference(localePreference) ? localePreference : "system",
    [app.getLocale()],
  );
  return createSyncTranslator(resolved, BRAND);
}

function installApplicationMenu(handlers: {
  localePreference: string;
  onNewWindow: () => void;
  onOpenLauncher: () => void;
}): void {
  const { t } = getDesktopTranslator(handlers.localePreference);
  const isMac = process.platform === "darwin";
  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: BRAND.name,
            submenu: [
              { role: "about" as const },
              { type: "separator" as const },
              { role: "services" as const },
              { type: "separator" as const },
              { role: "hide" as const },
              { role: "hideOthers" as const },
              { role: "unhide" as const },
              { type: "separator" as const },
              { role: "quit" as const },
            ],
          },
        ]
      : []),
    {
      label: t("desktop.menu.file"),
      submenu: [
        {
          label: t("desktop.menu.file.newWindow"),
          accelerator: "CommandOrControl+N",
          click: () => handlers.onNewWindow(),
        },
        {
          label: t("desktop.menu.file.switchHub"),
          accelerator: "CommandOrControl+Shift+H",
          click: () => handlers.onOpenLauncher(),
        },
        { type: "separator" },
        isMac ? { role: "close" } : { role: "quit" },
      ],
    },
    {
      label: t("desktop.menu.edit"),
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: t("desktop.menu.view"),
      submenu: [
        { role: "reload" },
        { role: "forceReload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    {
      label: t("desktop.menu.window"),
      submenu: [
        { role: "minimize" },
        { role: "zoom" },
        ...(isMac ? [{ type: "separator" as const }, { role: "front" as const }] : []),
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(async () => {
  handleAppSchema();

  const userDataDir = app.getPath("userData");
  const configStore = new DesktopConfigStore(userDataDir);
  const persisted = configStore.load();
  nativeTheme.themeSource = persisted.prefs.theme;
  const keychainStore = new HubKeychainStore(userDataDir, safeStorage);
  let storesRef: ReturnType<typeof createDesktopStores> | null = null;
  const getDesktopLocale = () => {
    const raw = storesRef?.prefsStore.getState().locale ?? persisted.prefs.locale;
    return resolveLocale(isLocalePreference(raw) ? raw : "system", [app.getLocale()]);
  };
  const certTrustStore = new CertTrustStore(userDataDir, { getLocale: getDesktopLocale });

  const initialHubs = persisted.hubs.map((hub) => {
    const proxyHeaderNames = keychainStore.getHubProxyHeaderNames(hub.id);
    return {
      ...hub,
      hasStoredToken: keychainStore.hasHubToken(hub.id),
      hasProxyHeaders: proxyHeaderNames.length > 0,
      proxyHeaderNames,
    };
  });

  const sessionManager = new HubSessionManager({
    getHubProxyHeaders: (hubId) => keychainStore.getHubProxyHeaders(hubId),
  });
  for (const hub of initialHubs) {
    sessionManager.syncHubHeaders(hub.id, hub.url);
  }

  const probeHubViaSession = (url: string, signal?: AbortSignal, hubId?: string) => {
    const matchedHub =
      (hubId
        ? storesRef?.hubsStore.getState().hubs.find((h) => h.id === hubId)
        : storesRef?.hubsStore
            .getState()
            .hubs.find((h) => extractOrigin(h.url) === extractOrigin(url))) ?? undefined;
    const effectiveHubId = hubId ?? matchedHub?.id;
    const fetchFn = sessionManager.createFetchForHub(effectiveHubId, matchedHub?.url ?? url);
    const headers = effectiveHubId
      ? (keychainStore.getHubProxyHeaders(effectiveHubId) ?? undefined)
      : undefined;
    return probeHubHealth(url, { signal, fetchFn, headers, locale: getDesktopLocale() });
  };

  const probeLocalViaSession = (signal?: AbortSignal) =>
    probeLocalHub({
      signal,
      fetchFn: sessionManager.createFetchForHub(LOCAL_HUB_ID),
      locale: getDesktopLocale(),
    });

  const sidecarPaths = locateSidecarRuntime({
    resourcesPath: process.resourcesPath,
    appRoot: app.getAppPath(),
  });
  const sidecarSupervisor = new SidecarSupervisor({
    sidecar: sidecarPaths,
    probeLocalFn: probeLocalViaSession,
    probeHubFn: (url, signal) => probeHubViaSession(url, signal),
    getLocale: getDesktopLocale,
  });

  const getTrustedHubOrigins = (): ReadonlySet<string> => {
    const origins = new Set<string>();
    const hubs = storesRef ? storesRef.hubsStore.getState().hubs : initialHubs;
    for (const hub of hubs) {
      const origin = extractOrigin(hub.url);
      if (origin) origins.add(origin);
    }
    return origins;
  };

  const authorizer = new OriginAuthorizer({
    devLauncherUrl: getRendererDevUrl(),
    getTrustedHubOrigins,
  });

  const mirelRuntime = createRuntime({
    namespace: DESKTOP_MIREL_NAMESPACE,
    authorize: (ctx) => authorizer.authorizeMirel(ctx),
  });

  const stores = createDesktopStores({
    runtime: mirelRuntime,
    initialHubs,
    initialActiveHubId: persisted.lastActiveHubId,
    initialPrefs: persisted.prefs,
    sidecarKind: sidecarPaths.kind,
    bundledVersion: sidecarPaths.bundledVersion,
    keychainAvailable: keychainStore.isAvailable(),
    initialTrustedCerts: certTrustStore.listTrusted(),
    globalShortcut: null,
    onPersist: (snapshot) => {
      configStore.save(snapshot);
    },
    onThemeChange: (nextTheme) => {
      nativeTheme.themeSource = nextTheme;
    },
    onLocaleChange: (nextLocale) => {
      rebuildAppMenu?.(nextLocale);
      try {
        ipcRef?.broadcast("localeChanged", nextLocale);
      } catch {
        // Ignore broadcast errors before windows are ready
      }
    },
  });
  storesRef = stores;
  let rebuildAppMenu: ((localePreference: string) => void) | null = null;

  let ipcRef: MainService<DesktopIpcSchema> | null = null;
  const preloadPath = path.resolve(import.meta.dirname, "../preload/index.cjs");

  const activeAuthRequests = new Map<
    string,
    Promise<{ authenticated: boolean; probe?: import("../common/types.js").HubProbeResult }>
  >();

  const authenticateHubInteractive = (
    hub: import("../common/types.js").DesktopHubEntry,
    parentWebContentsId?: number,
  ) => {
    const existing = activeAuthRequests.get(hub.id);
    if (existing) return existing;

    sessionManager.syncHubHeaders(hub.id, hub.url);
    const parent =
      parentWebContentsId !== undefined
        ? windowManager.getWindowByWebContentsId(parentWebContentsId)
        : (windowManager.getPrimaryWindow()?.window ?? null);

    const promise = openHubAuthWindow({
      hub,
      partition: sessionManager.getPartitionForHub(hub.id),
      parent,
      probeHub: (url, id) => probeHubViaSession(url, undefined, id ?? hub.id),
    }).finally(() => {
      activeAuthRequests.delete(hub.id);
    });

    activeAuthRequests.set(hub.id, promise);
    return promise;
  };

  const windowManager = new DesktopWindowManager({
    preloadPath,
    authorizer,
    mirelRuntime,
    stores,
    getIpc: () => {
      if (!ipcRef) throw new Error("Desktop IPC service not initialized.");
      return ipcRef;
    },
    isQuitting: () => isQuitting,
    onPrepareHubSession: (hub) => {
      sessionManager.syncHubHeaders(hub.id, hub.url);
    },
    onHubAuthRedirect: (webContentsId, hubId) => {
      const hub = stores.hubsStore.getState().hubs.find((h) => h.id === hubId);
      if (!hub) return;
      void authenticateHubInteractive(hub, webContentsId).then((res) => {
        if (res.authenticated) {
          void windowManager.connectWindowToHub(webContentsId, hub);
        }
      });
    },
  });

  const ipc = createService<DesktopIpcSchema>({
    namespace: DESKTOP_IPC_NAMESPACE,
    authorize: (ctx) => authorizer.authorizeIpc(ctx),
    resolveTarget: {
      workspace: (key) => windowManager.resolveWebContentsIdByKey(key),
    },
    resolveScope: {
      all: () => windowManager.getAllWebContentsIds(),
      hub: (hubId) => windowManager.resolveWebContentsIdsForHubScope(hubId),
    },
  });
  ipcRef = ipc;

  // LAN self-signed HTTPS TOFU certificate verification (strictly scoped to registered Hubs)
  app.on("certificate-error", (event, webContents, url, _error, certificate, callback) => {
    const evaluation = certTrustStore.evaluate(
      url,
      {
        fingerprint: certificate.fingerprint,
        subjectName: certificate.subjectName,
        issuerName: certificate.issuerName,
        validExpiry: certificate.validExpiry,
      },
      getTrustedHubOrigins(),
    );

    if (evaluation.decision === "allow") {
      event.preventDefault();
      callback(true);
      return;
    }

    if (evaluation.decision === "prompt") {
      stores.runtimeStore.actions.updateLocalProbe({
        pendingCert: evaluation.prompt,
      });
      void windowManager.openLauncherInWindow(webContents.id);
    }

    callback(false);
  });

  // mTLS client certificate selection for registered Hubs (e.g. Cloudflare mTLS, Nginx client_auth)
  app.on("select-client-certificate", (event, _webContents, url, list, callback) => {
    const origin = extractOrigin(url);
    if (!origin || !getTrustedHubOrigins().has(origin) || list.length === 0) {
      return;
    }
    event.preventDefault();
    callback(list[0]);
  });

  // HTTP Basic Auth / 407 Proxy Auth: automatically supply Keychain Basic credentials if configured
  // for a registered Hub so Nginx/Caddy `auth_basic` works seamlessly.
  app.on("login", (event, _webContents, details, authInfo, callback) => {
    if (authInfo.isProxy) return;
    const origin = extractOrigin(details.url);
    if (!origin) return;
    const matchedHub = stores.hubsStore
      .getState()
      .hubs.find((h) => extractOrigin(h.url) === origin);
    if (!matchedHub) return;
    const headers = keychainStore.getHubProxyHeaders(matchedHub.id);
    if (!headers) return;
    const authHeader = Object.entries(headers).find(
      ([k]) => k.toLowerCase() === "authorization",
    )?.[1];
    if (!authHeader || !/^Basic\s+/i.test(authHeader)) return;
    try {
      const decoded = Buffer.from(authHeader.replace(/^Basic\s+/i, "").trim(), "base64").toString(
        "utf8",
      );
      const colonIdx = decoded.indexOf(":");
      if (colonIdx > 0) {
        event.preventDefault();
        callback(decoded.slice(0, colonIdx), decoded.slice(colonIdx + 1));
      }
    } catch {
      // Fall through to default Electron login handling
    }
  });

  const runLocalProbe = async () => {
    stores.runtimeStore.actions.updateLocalProbe({
      localHubStatus: "probing",
      lastError: null,
    });
    const probe = await probeLocalViaSession();
    applyLocalProbeToStores(
      stores,
      probe,
      sidecarSupervisor.getManagedServer(),
      sidecarSupervisor.getManagedNode(),
    );
    return probe;
  };

  const openNewWindowForHub = async (hubId?: string) => {
    const targetId = hubId ?? stores.hubsStore.getState().activeHubId;
    const hub = targetId
      ? (stores.hubsStore.getState().hubs.find((h) => h.id === targetId) ?? null)
      : null;
    windowManager.createWindow(hub ? { hub } : null);
  };

  registerDesktopIpcHandlers({
    ipc,
    stores,
    getSystemLocale: () => app.getLocale(),
    probeHub: (url, signal, hubId) => probeHubViaSession(url, signal, hubId),
    probeLocal: (signal) => probeLocalViaSession(signal),
    authenticateHub: (hub, webContentsId) => authenticateHubInteractive(hub, webContentsId),
    clearHubSession: (hubId) => sessionManager.clearHubSession(hubId),
    disposeHubSession: (hubId) => sessionManager.disposeHub(hubId),
    setHubProxyHeaders: (hubId, headers) => keychainStore.setHubProxyHeaders(hubId, headers),
    deleteHubProxyHeaders: (hubId) => keychainStore.deleteHubProxyHeaders(hubId),
    syncHubSessionHeaders: (hubId, hubUrl) => sessionManager.syncHubHeaders(hubId, hubUrl),
    getHubIdForWindow: (webContentsId) => windowManager.getHubIdByWebContentsId(webContentsId),
    getManagedServer: () => sidecarSupervisor.getManagedServer(),
    getManagedNode: () => sidecarSupervisor.getManagedNode(),
    startLocalHub: (input, signal) =>
      sidecarSupervisor.startManagedServer({
        includeLocalNode: input.includeLocalNode,
        keepAliveOnQuit: stores.prefsStore.getState().keepLocalServiceOnQuit,
        signal,
      }),
    stopLocalHub: () => sidecarSupervisor.stopManagedServer(),
    upgradeLocalService: () => sidecarSupervisor.upgradeExternalLocalService(),
    enableLocalNodeForHub: (hub, input, signal) => {
      const targetNodeUrl = hub.nodeUrl?.trim() || hub.url;
      const proxyHeaders = hub.nodeUrl?.trim()
        ? undefined
        : (keychainStore.getHubProxyHeaders(hub.id) ?? undefined);
      return sidecarSupervisor.startManagedNodeForHub({
        hubUrl: targetNodeUrl,
        pairingCode: input.pairingCode,
        hubToken: input.hubToken ?? keychainStore.getHubToken(hub.id) ?? undefined,
        proxyHeaders,
        fetchFn: sessionManager.createFetchForHub(hub.id, targetNodeUrl),
        keepAliveOnQuit: stores.prefsStore.getState().keepLocalServiceOnQuit,
        signal,
      });
    },
    disableLocalNode: () => sidecarSupervisor.stopManagedNode(),
    openNewWindow: openNewWindowForHub,
    setHubToken: (hubId, token) => keychainStore.setHubToken(hubId, token),
    deleteHubToken: (hubId) => keychainStore.deleteHubToken(hubId),
    trustPendingCertificate: async () => {
      const pending = stores.runtimeStore.getState().pendingCert;
      if (!pending) return;
      certTrustStore.trustCertificate({
        origin: pending.origin,
        fingerprint: pending.fingerprint,
        subjectName: pending.subjectName,
        issuerName: pending.issuerName,
        validExpiry: pending.validExpiry,
      });
      stores.runtimeStore.actions.updateLocalProbe({
        pendingCert: null,
        trustedCerts: certTrustStore.listTrusted(),
      });
      const matchedHub = stores.hubsStore
        .getState()
        .hubs.find((h) => extractOrigin(h.url) === pending.origin);
      const primary = windowManager.getPrimaryWindow();
      if (matchedHub && primary) {
        await windowManager.connectWindowToHub(primary.window.webContents.id, matchedHub);
      }
    },
    dismissPendingCertificate: () => {
      stores.runtimeStore.actions.updateLocalProbe({ pendingCert: null });
    },
    revokeCertificate: (origin) => {
      certTrustStore.revokeCertificate(origin);
      stores.runtimeStore.actions.updateLocalProbe({
        trustedCerts: certTrustStore.listTrusted(),
      });
    },
    exportLocalHubBundle: async (webContentsId, signal) => {
      const localHubUrl = stores.runtimeStore.getState().localHubUrl;
      const exported = await downloadHubBundle(localHubUrl, {
        token: keychainStore.getHubToken(LOCAL_HUB_ID) ?? undefined,
        fetchFn: sessionManager.createFetchForHub(LOCAL_HUB_ID, localHubUrl),
        signal,
      });
      const parent = windowManager.getWindowByWebContentsId(webContentsId);
      const { t: tSave } = getDesktopTranslator(stores.prefsStore.getState().locale);
      const saveOptions = {
        title: tSave("desktop.dialog.exportBundle.title"),
        defaultPath: `${BRAND.cli}-hub-${new Date().toISOString().slice(0, 10)}.${BRAND.cli}-hub`,
        filters: [
          {
            name: tSave("desktop.dialog.exportBundle.filterName"),
            extensions: BRAND.cli === "vael" ? ["vael-hub"] : [`${BRAND.cli}-hub`, "vael-hub"],
          },
        ],
      };
      const picked = parent
        ? await dialog.showSaveDialog(parent, saveOptions)
        : await dialog.showSaveDialog(saveOptions);
      if (picked.canceled || !picked.filePath) {
        return {
          canceled: true,
          savedPath: null,
          bytes: exported.buffer.length,
          sourceNodeId: exported.sourceNodeId,
          remappedFromLegacy: exported.remappedFromLegacy,
        };
      }
      writeFileSync(picked.filePath, exported.buffer, { mode: 0o600 });
      return {
        canceled: false,
        savedPath: picked.filePath,
        bytes: exported.buffer.length,
        sourceNodeId: exported.sourceNodeId,
        remappedFromLegacy: exported.remappedFromLegacy,
      };
    },
    migrateLocalHubToRemote: async (targetHub, input, signal) => {
      const localHubUrl = stores.runtimeStore.getState().localHubUrl;
      const pushed = await pushHubHandoffViaLocalHub(localHubUrl, {
        targetUrl: targetHub.nodeUrl?.trim() || targetHub.url,
        localToken: keychainStore.getHubToken(LOCAL_HUB_ID) ?? undefined,
        targetAuthToken: keychainStore.getHubToken(targetHub.id) ?? undefined,
        handoffCode: input.handoffCode,
        force: input.force ?? true,
        fetchFn: sessionManager.createFetchForHub(LOCAL_HUB_ID, localHubUrl),
        signal,
      });

      // Stop managed local server if desktop owns it so the machine cleanly transitions to the new Hub.
      const ownedLocalServer = Boolean(sidecarSupervisor.getManagedServer());
      if (ownedLocalServer) {
        await sidecarSupervisor.stopManagedServer();
        stores.runtimeStore.actions.updateLocalProbe({
          localHubStatus: "unavailable",
          localHubSource: null,
          localHubMode: null,
          localNodeStatus: "idle",
        });
      }

      // If desktop owned the local server and the target Hub hot-reloaded cleanly, automatically
      // transition this machine into Panel + Node mode pointed at the new Hub using the minted code!
      let autoReattachedNode = false;
      if (ownedLocalServer && pushed.reloaded && input.autoReattachNode !== false) {
        try {
          const targetNodeUrl = targetHub.nodeUrl?.trim() || pushed.targetUrl;
          const proxyHeaders = targetHub.nodeUrl?.trim()
            ? undefined
            : (keychainStore.getHubProxyHeaders(targetHub.id) ?? undefined);
          const nodeInfo = await sidecarSupervisor.startManagedNodeForHub({
            hubUrl: targetNodeUrl,
            pairingCode: pushed.reattachPairingCode,
            proxyHeaders,
            fetchFn: sessionManager.createFetchForHub(targetHub.id, targetNodeUrl),
            dataDir: path.join(os.homedir(), BRAND.dataDirName),
            keepAliveOnQuit: stores.prefsStore.getState().keepLocalServiceOnQuit,
            signal,
          });
          stores.runtimeStore.actions.updateLocalProbe({
            localNodeStatus: "managed",
            localNodeId: nodeInfo.nodeId,
            localNodeTargetHubUrl: pushed.targetUrl,
          });
          autoReattachedNode = true;
        } catch {
          // Non-fatal: the migration itself succeeded and `reattachCommand` is returned for manual fallback.
          autoReattachedNode = false;
        }
      }

      return {
        targetHubUrl: pushed.targetUrl,
        importedSourceNodeId: pushed.importedSourceNodeId,
        newMachineNodeId: pushed.newMachineNodeId,
        promotedExistingNode: pushed.promotedExistingNode,
        reattachPairingCode: pushed.reattachPairingCode,
        reattachCommand: pushed.reattachCommand,
        tasksImported: pushed.tasksImported,
        reposImported: pushed.reposImported,
        nodesImported: pushed.nodesImported,
        attachmentsRestored: pushed.attachmentsRestored,
        reloaded: pushed.reloaded,
        restartRequired: pushed.restartRequired,
        autoReattachedNode,
      };
    },
    pickLocalDirectory: async (webContentsId, options) => {
      const parent = windowManager.getWindowByWebContentsId(webContentsId);
      const { t: tDir } = getDesktopTranslator(stores.prefsStore.getState().locale);
      const dialogOptions = {
        title: options?.title ?? `${tDir("desktop.dialog.pickDirectory.title")} — ${BRAND.name}`,
        properties: ["openDirectory" as const],
      };
      const result = parent
        ? await dialog.showOpenDialog(parent, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions);
      if (result.canceled) return null;
      return result.filePaths[0] ?? null;
    },
    revealInFileManager: async (absolutePath) => {
      const resolved = validateExistingAbsolutePath(absolutePath);
      shell.showItemInFolder(resolved);
    },
    openInEditor: (input) => launchExternalEditor(input),
    openInTerminal: (absolutePath) => launchExternalTerminal(absolutePath),
    connectWindowToHub: (webContentsId, hub) =>
      windowManager.connectWindowToHub(webContentsId, hub),
    openLauncherInWindow: (webContentsId) => windowManager.openLauncherInWindow(webContentsId),
    getWindowChromeState: (webContentsId) => windowManager.getChromeState(webContentsId),
    setWindowTitleBarTheme: (webContentsId, input) => {
      windowManager.setTitleBarTheme(webContentsId, input);
      // Keep the Desktop Launcher & future BrowserWindows aligned with the Hub workspace's active theme.
      if (
        windowManager.getHubIdByWebContentsId(webContentsId) !== null &&
        (input.theme === "dark" || input.theme === "light") &&
        stores.prefsStore.getState().theme !== input.theme
      ) {
        stores.prefsStore.actions.updatePrefs({ theme: input.theme });
      }
    },
    openExternalUrl: (url) => shell.openExternal(url),
    showNotification: async (webContentsId, input) => {
      if (!Notification.isSupported()) return;
      const notification = new Notification({
        title: input.title,
        body: input.body,
      });
      notification.on("click", () => {
        windowManager.focusWindowAndTask(webContentsId, input.taskId);
      });
      notification.show();
    },
    setBadgeCount: async (count) => {
      if (process.platform === "darwin" && app.dock) {
        app.dock.setBadge(count > 0 ? String(count) : "");
      } else if (process.platform === "win32") {
        app.setBadgeCount(count);
      }
    },
  });

  rebuildAppMenu = (localePreference: string) => {
    installApplicationMenu({
      localePreference,
      onNewWindow: () => {
        void openNewWindowForHub();
      },
      onOpenLauncher: () => {
        stores.hubsStore.actions.setActiveHub(stores.hubsStore.getState().activeHubId, "launcher");
        void windowManager.openLauncherInWindow();
      },
    });
  };
  rebuildAppMenu(stores.prefsStore.getState().locale);

  try {
    const ok = globalShortcut.register(DEFAULT_GLOBAL_SHORTCUT, () => {
      windowManager.togglePrimaryWindowFocus();
    });
    if (ok) {
      stores.runtimeStore.actions.updateLocalProbe({
        globalShortcut: DEFAULT_GLOBAL_SHORTCUT,
      });
    }
  } catch {
    // Non-fatal if OS rejects global shortcut registration
  }

  handleDeepLinkFn = (link: ParsedDesktopDeepLink) => {
    if (link.kind === "open-task") {
      windowManager.focusWindowAndTask(undefined, link.taskId);
      return;
    }
    if (link.kind === "open-hub") {
      const matched = stores.hubsStore.getState().hubs.find((h) => h.url === link.url);
      const primary = windowManager.getPrimaryWindow();
      if (matched && primary) {
        void windowManager.connectWindowToHub(primary.window.webContents.id, matched);
      } else {
        void windowManager.openLauncherInWindow();
      }
      return;
    }
    // `pair-machine`: focus active Hub window or Launcher so user can review/confirm pairing
    windowManager.focusOrCreatePrimaryWindow();
  };

  const tray = new DesktopTrayManager({
    stores,
    onShowWindow: () => windowManager.focusOrCreatePrimaryWindow(),
    onNewWindow: () => {
      void openNewWindowForHub();
    },
    onOpenLauncher: () => {
      stores.hubsStore.actions.setActiveHub(stores.hubsStore.getState().activeHubId, "launcher");
      void windowManager.openLauncherInWindow();
    },
    onProbeLocal: () => {
      void runLocalProbe();
    },
    onQuit: () => {
      isQuitting = true;
      app.quit();
    },
  });
  tray.start();

  app.on("second-instance", (_event, argv) => {
    windowManager.focusOrCreatePrimaryWindow();
    const link = extractDeepLinkFromArgv(argv);
    if (link) handleDeepLinkFn?.(link);
  });

  app.on("activate", () => {
    windowManager.focusOrCreatePrimaryWindow();
  });

  app.on("window-all-closed", () => {
    if (windowManager.isSwapping()) return;
    if (process.platform !== "darwin" && !stores.prefsStore.getState().closeToTray) {
      app.quit();
    }
  });

  const onPowerResume = () => {
    ipc.broadcast("lifecycleChanged", { type: "resume" });
  };
  const onPowerSuspend = () => {
    ipc.broadcast("lifecycleChanged", { type: "suspend" });
  };
  powerMonitor.on("resume", onPowerResume);
  powerMonitor.on("suspend", onPowerSuspend);

  app.once("will-quit", () => {
    powerMonitor.off("resume", onPowerResume);
    powerMonitor.off("suspend", onPowerSuspend);
    globalShortcut.unregisterAll();
    tray.dispose();
    ipc.dispose();
    mirelRuntime.dispose();
    void sidecarSupervisor.shutdownOnAppQuit(stores.prefsStore.getState().keepLocalServiceOnQuit);
  });

  // Startup routing: honor `--launcher` and `reopenLastHubOnStartup`. When reopening is enabled,
  // probe the local daemon in parallel with any last-used remote Hub (2.5s timeout) so daily users
  // land directly in their last workspace, falling back cleanly to the Launcher when unreachable.
  const forceLauncher = process.argv.includes("--launcher");
  const prefsSnapshot = stores.prefsStore.getState();
  const hubsSnapshot = stores.hubsStore.getState();
  const localProbePromise = runLocalProbe();

  const lastHubCandidate =
    !forceLauncher && prefsSnapshot.reopenLastHubOnStartup && hubsSnapshot.activeHubId
      ? (hubsSnapshot.hubs.find((h) => h.id === hubsSnapshot.activeHubId) ?? null)
      : null;
  const remoteProbePromise =
    lastHubCandidate && lastHubCandidate.kind !== "local"
      ? probeHubViaSession(
          lastHubCandidate.url,
          AbortSignal.timeout(2_500),
          lastHubCandidate.id,
        ).catch(() => null)
      : Promise.resolve(null);

  const [localProbe, remoteProbe] = await Promise.all([localProbePromise, remoteProbePromise]);
  const runtimeSnapshot = stores.runtimeStore.getState();
  const startupHub = await resolveStartupHubTarget({
    forceLauncher,
    reopenLastHubOnStartup: prefsSnapshot.reopenLastHubOnStartup,
    lastActiveHubId: hubsSnapshot.activeHubId,
    hubs: stores.hubsStore.getState().hubs,
    localProbeReachable: localProbe.reachable,
    localHubIncompatible: runtimeSnapshot.localHubIncompatible,
    probeRemoteHub: async () =>
      remoteProbe ?? {
        reachable: false,
        status: "unreachable",
        authRequired: false,
        authHint: null,
        url: lastHubCandidate?.url ?? "",
        resolvedUrl: lastHubCandidate?.url ?? "",
        redirectTarget: null,
        httpStatus: null,
        latencyMs: null,
        appVersion: null,
        protocolVersion: null,
        localNodeId: null,
        mode: null,
        tlsEnabled: false,
        error: "Remote Hub probe failed.",
      },
  });

  if (startupHub) {
    stores.hubsStore.actions.setActiveHub(startupHub.id, "hub");
    windowManager.createWindow({ hub: startupHub });
  } else {
    stores.hubsStore.actions.setActiveHub(stores.hubsStore.getState().activeHubId, "launcher");
    windowManager.createWindow(null);
  }

  if (pendingDeepLink) {
    const initialLink = pendingDeepLink;
    pendingDeepLink = null;
    setTimeout(() => handleDeepLinkFn?.(initialLink), 600);
  }
});
