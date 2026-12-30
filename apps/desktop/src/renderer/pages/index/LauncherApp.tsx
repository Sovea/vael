import { isLocalePreference, SUPPORTED_LOCALES } from "@vael/i18n";
import { useT } from "@vael/i18n/react";
import { BRAND } from "@vael/shared";
import {
  ArrowRight,
  ArrowRightLeft,
  ArrowUpCircle,
  ChevronRight,
  Cpu,
  Download,
  ExternalLink,
  Globe,
  KeyRound,
  Laptop,
  LogIn,
  Moon,
  Play,
  RefreshCw,
  Server,
  Settings,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Square,
  Sun,
  Trash2,
} from "lucide-react";
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import type { HubProbeResult, MigrateHubToRemoteResult } from "../../../common/types.js";
import { DesktopSelect, DesktopSwitch } from "../../components/DesktopControls.js";
import { HubTransportDrawer } from "../../components/HubTransportDrawer.js";
import {
  getDesktopAdminApi,
  useDesktopHubs,
  useDesktopPrefs,
  useDesktopRuntime,
} from "../../stores/desktop-stores.js";

type LauncherTheme = "dark" | "light";

function getSystemLauncherTheme(): LauncherTheme {
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "dark";
}

declare const __VAEL_BRAND_MARK_URL__: string | null | undefined;

function BrandMark({ size = 34, label }: { readonly size?: number; readonly label: string }) {
  const customMarkUrl =
    typeof __VAEL_BRAND_MARK_URL__ === "string" && __VAEL_BRAND_MARK_URL__.length > 0
      ? __VAEL_BRAND_MARK_URL__
      : null;

  if (customMarkUrl) {
    return (
      <img
        src={customMarkUrl}
        alt={label}
        width={size}
        height={size}
        style={{
          width: size,
          height: size,
          flexShrink: 0,
          borderRadius: Math.round(size * 0.25),
          objectFit: "cover",
        }}
      />
    );
  }

  return <AstralVeilMark size={size} />;
}

function AstralVeilMark({ size = 34 }: { readonly size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="vael-d-bg" x1="4" y1="0" x2="28" y2="32" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#191B30" />
          <stop offset="100%" stopColor="#0B0C17" />
        </linearGradient>
        <radialGradient id="vael-d-glow" cx="50%" cy="50%" r="48%">
          <stop offset="0%" stopColor="#C89EFF" stopOpacity="0.72" />
          <stop offset="52%" stopColor="#8287F7" stopOpacity="0.32" />
          <stop offset="100%" stopColor="#8287F7" stopOpacity="0" />
        </radialGradient>
        <linearGradient id="vael-d-wl" x1="5" y1="7" x2="15" y2="25" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#ECECFA" />
          <stop offset="100%" stopColor="#9CA0C6" />
        </linearGradient>
        <linearGradient
          id="vael-d-wr"
          x1="27"
          y1="25"
          x2="17"
          y2="7"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#D2D3F0" />
          <stop offset="100%" stopColor="#7B7FA8" />
        </linearGradient>
        <linearGradient
          id="vael-d-rift"
          x1="20"
          y1="7"
          x2="12"
          y2="25"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#8287F7" />
          <stop offset="50%" stopColor="#FFFFFF" />
          <stop offset="100%" stopColor="#C89EFF" />
        </linearGradient>
      </defs>
      <rect width="32" height="32" rx="8" fill="url(#vael-d-bg)" />
      <circle cx="16" cy="16" r="13.5" fill="url(#vael-d-glow)" />
      <path
        d="M5.6 10.6 C5.1 11.4 5.1 12.4 5.5 13.6 L8.4 23.0 C8.9 24.6 10.9 24.9 11.6 23.4 C12.9 19.2 14.9 13.6 16.5 7.9 C16.9 6.5 15.5 5.4 14.2 6.0 L6.7 9.7 C6.2 9.9 5.9 10.2 5.6 10.6 Z"
        fill="url(#vael-d-wl)"
      />
      <path
        d="M26.4 21.4 C26.9 20.6 26.9 19.6 26.5 18.4 L23.6 9.0 C23.1 7.4 21.1 7.1 20.4 8.6 C19.1 12.8 17.1 18.4 15.5 24.1 C15.1 25.5 16.5 26.6 17.8 26.0 L25.3 22.3 C25.8 22.1 26.1 21.8 26.4 21.4 Z"
        fill="url(#vael-d-wr)"
      />
      <path
        d="M19.8 8.2 L12.2 23.8"
        stroke="url(#vael-d-rift)"
        strokeWidth="2.5"
        strokeLinecap="round"
      />
      <circle cx="16" cy="16" r="2.2" fill="#FFFFFF" />
    </svg>
  );
}

const EDITOR_OPTIONS = [
  { value: "vscode", label: "VS Code" },
  { value: "cursor", label: "Cursor" },
  { value: "zed", label: "Zed" },
  { value: "windsurf", label: "Windsurf" },
] as const;

function formatShortcutDisplay(
  raw: string | null,
  platform: string | undefined,
  unavailableLabel: string,
): string {
  if (!raw) return unavailableLabel;
  if (platform === "macos") {
    return raw.replace("CommandOrControl", "⌘").replaceAll("+", " ");
  }
  return raw.replace("CommandOrControl", "Ctrl");
}

export function LauncherApp() {
  const { t, rich } = useT();
  const adminApi = getDesktopAdminApi();
  const hubsState = useDesktopHubs();
  const runtimeState = useDesktopRuntime();
  const prefsState = useDesktopPrefs();

  const [systemTheme, setSystemTheme] = useState<LauncherTheme>(() => getSystemLauncherTheme());
  const theme: LauncherTheme = prefsState.theme === "system" ? systemTheme : prefsState.theme;
  const [prefsOpen, setPrefsOpen] = useState(false);

  const [hubUrlInput, setHubUrlInput] = useState("");
  const [hubLabelInput, setHubLabelInput] = useState("");
  const [probePreview, setProbePreview] = useState<HubProbeResult | null>(null);
  const [hubOnlyStart, setHubOnlyStart] = useState(false);
  const [formBusy, setFormBusy] = useState(false);
  const [localPanelPref, setLocalPanelPref] = useState<boolean | null>(null);
  const [highlightLocalModule, setHighlightLocalModule] = useState(false);
  const urlInputRef = useRef<HTMLInputElement | null>(null);
  const startLocalBtnRef = useRef<HTMLButtonElement | null>(null);
  const highlightTimerRef = useRef<number | null>(null);

  // Scoped errors so local machine failures never bleed into the Remote Hubs form.
  const [localError, setLocalError] = useState<string | null>(null);
  const [remoteError, setRemoteError] = useState<string | null>(null);
  const [migrationError, setMigrationError] = useState<string | null>(null);

  const [upgradeNotice, setUpgradeNotice] = useState<string | null>(null);
  const [connectingHubId, setConnectingHubId] = useState<string | null>(null);

  // Remote Hub -> Mount This Machine as Node inline pairing prompt
  const [nodeJoinHubId, setNodeJoinHubId] = useState<string | null>(null);
  const [nodePairingCode, setNodePairingCode] = useState("");
  const [nodeHubToken, setNodeHubToken] = useState("");
  const [nodeJoinBusy, setNodeJoinBusy] = useState(false);

  // Remote Hub -> Inline Proxy Auth & Node Transport drawer
  const [transportHubId, setTransportHubId] = useState<string | null>(null);

  // Hub Handoff / Migration state
  const [migrationBusy, setMigrationBusy] = useState(false);
  const [migrationTargetHubId, setMigrationTargetHubId] = useState("");
  const [migrationNotice, setMigrationNotice] = useState<string | null>(null);
  const [migrationResult, setMigrationResult] = useState<MigrateHubToRemoteResult | null>(null);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (event: MediaQueryListEvent) => {
      setSystemTheme(event.matches ? "dark" : "light");
    };
    setSystemTheme(mql.matches ? "dark" : "light");
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    document.documentElement.style.colorScheme = theme;
    void adminApi?.setTitleBarTheme({
      theme,
      backgroundColor: theme === "light" ? "#fdfdff" : "#0e0f14",
      symbolColor: theme === "light" ? "#151422" : "#a2a0b8",
      height: 38,
    });
  }, [theme, adminApi]);

  useEffect(() => {
    if (!prefsOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setPrefsOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [prefsOpen]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) {
        window.clearTimeout(highlightTimerRef.current);
      }
    };
  }, []);

  const toggleTheme = () => {
    const next: LauncherTheme = theme === "dark" ? "light" : "dark";
    void useDesktopPrefs.actions.updatePrefs({ theme: next });
  };

  const brandName = adminApi?.brandName ?? BRAND.name;
  const brandCli = adminApi?.brandCli ?? BRAND.cli;
  const defaultHubPort = adminApi?.defaultHubPort ?? BRAND.defaultHubPort;
  const localHub = hubsState.hubs.find((h) => h.kind === "local");
  const remoteHubs = hubsState.hubs.filter((h) => h.kind !== "local");
  const localHubRunning =
    runtimeState.localHubStatus === "attached" || runtimeState.localHubStatus === "managed";
  const localHubBusy =
    runtimeState.localHubStatus === "probing" || runtimeState.localHubStatus === "starting";

  const migrationTargetOptions = useMemo(
    () =>
      remoteHubs.map((hub) => ({
        value: hub.id,
        label: hub.label,
        meta: hub.url,
      })),
    [remoteHubs],
  );

  const handleProbeLocal = async () => {
    if (!adminApi) return;
    setLocalError(null);
    await adminApi.probeLocalHub();
  };

  const handleStartLocalHub = async () => {
    if (!adminApi) return;
    setLocalError(null);
    setLocalPanelPref(true);
    try {
      await adminApi.startLocalHub({ includeLocalNode: !hubOnlyStart });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleFocusLocalStart = () => {
    setLocalPanelPref(true);
    setHighlightLocalModule(true);
    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = window.setTimeout(() => {
      setHighlightLocalModule(false);
      highlightTimerRef.current = null;
    }, 1100);
    window.requestAnimationFrame(() => {
      startLocalBtnRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      startLocalBtnRef.current?.focus();
    });
  };

  const handleStopLocalHub = async () => {
    if (!adminApi) return;
    setLocalError(null);
    try {
      await adminApi.stopLocalHub();
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleUpgradeLocalService = async () => {
    if (!adminApi) return;
    setLocalError(null);
    setUpgradeNotice(null);
    try {
      const result = await adminApi.upgradeLocalService();
      if (result.ok) {
        setUpgradeNotice(result.message);
      } else {
        setLocalError(result.message);
      }
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleConnectHub = async (hubId: string, scope: "local" | "remote") => {
    if (!adminApi) return;
    if (scope === "local") setLocalError(null);
    else setRemoteError(null);
    setConnectingHubId(hubId);
    try {
      await adminApi.connectHub(hubId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (scope === "local") setLocalError(msg);
      else setRemoteError(msg);
    } finally {
      setConnectingHubId(null);
    }
  };

  const handleEnableLocalNode = async (hubId: string) => {
    if (!adminApi) return;
    setNodeJoinBusy(true);
    setRemoteError(null);
    try {
      if (nodeHubToken.trim() && runtimeState.keychainAvailable) {
        await adminApi.setHubToken({ hubId, token: nodeHubToken.trim() });
      }
      await adminApi.enableLocalNodeForHub({
        hubId,
        ...(nodePairingCode.trim() ? { pairingCode: nodePairingCode.trim() } : {}),
        ...(nodeHubToken.trim() ? { hubToken: nodeHubToken.trim() } : {}),
      });
      setNodeJoinHubId(null);
      setNodePairingCode("");
      setNodeHubToken("");
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setRemoteError(message);
      setNodeJoinHubId(hubId);
    } finally {
      setNodeJoinBusy(false);
    }
  };

  const handleDisableLocalNode = async () => {
    if (!adminApi) return;
    setLocalError(null);
    try {
      await adminApi.disableLocalNode();
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleProbeRemote = async () => {
    if (!adminApi || !hubUrlInput.trim()) return;
    setFormBusy(true);
    setRemoteError(null);
    try {
      const result = await adminApi.probeHub(hubUrlInput.trim());
      setProbePreview(result);
      if (!result.reachable && !result.authRequired && result.error) {
        setRemoteError(result.error);
      }
    } catch (err) {
      setRemoteError(err instanceof Error ? err.message : String(err));
    } finally {
      setFormBusy(false);
    }
  };

  const handleAuthenticateHub = async (hubId: string) => {
    if (!adminApi) return;
    setRemoteError(null);
    setConnectingHubId(hubId);
    try {
      const res = await adminApi.authenticateHub(hubId);
      if (res.authenticated) {
        await adminApi.connectHub(hubId);
      }
    } catch (err) {
      setRemoteError(err instanceof Error ? err.message : String(err));
    } finally {
      setConnectingHubId(null);
    }
  };

  const addAndConnectCurrentInput = async () => {
    if (!adminApi || !hubUrlInput.trim()) return;
    setFormBusy(true);
    setRemoteError(null);
    try {
      const added = await adminApi.addHub({
        label: hubLabelInput.trim(),
        url: hubUrlInput.trim(),
        kind: "remote",
      });
      setHubUrlInput("");
      setHubLabelInput("");
      setProbePreview(null);
      await adminApi.connectHub(added.id);
    } catch (err) {
      setRemoteError(err instanceof Error ? err.message : String(err));
    } finally {
      setFormBusy(false);
    }
  };

  const handleAddAndConnect = async (event: FormEvent) => {
    event.preventDefault();
    await addAndConnectCurrentInput();
  };

  const handleRemoveHub = async (hubId: string) => {
    if (!adminApi) return;
    setRemoteError(null);
    try {
      await adminApi.removeHub(hubId);
    } catch (err) {
      setRemoteError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleExportLocalHub = async () => {
    if (!adminApi) return;
    setMigrationBusy(true);
    setMigrationError(null);
    setMigrationNotice(null);
    try {
      const res = await adminApi.exportLocalHubBundle();
      if (!res.canceled && res.savedPath) {
        const sizeKb = (res.bytes / 1024).toFixed(1);
        setMigrationNotice(
          res.sourceNodeId
            ? t("desktop.launcher.migration.exportSavedWithNode", {
                sizeKb,
                path: res.savedPath,
                nodeId: res.sourceNodeId,
              })
            : t("desktop.launcher.migration.exportSaved", {
                sizeKb,
                path: res.savedPath,
              }),
        );
      }
    } catch (err) {
      setMigrationError(err instanceof Error ? err.message : String(err));
    } finally {
      setMigrationBusy(false);
    }
  };

  const handleMigrateToRemote = async () => {
    if (!adminApi) return;
    const targetId = migrationTargetHubId || remoteHubs[0]?.id || "";
    if (!targetId) return;
    setMigrationBusy(true);
    setMigrationError(null);
    setMigrationNotice(null);
    setMigrationResult(null);
    try {
      const res = await adminApi.migrateLocalHubToRemote({
        targetHubId: targetId,
        force: true,
      });
      setMigrationResult(res);
      setMigrationNotice(
        t("desktop.launcher.migration.migratedNotice", {
          tasks: res.tasksImported,
          repos: res.reposImported,
          attachments: res.attachmentsRestored,
          targetUrl: res.targetHubUrl,
        }),
      );
    } catch (err) {
      setMigrationError(err instanceof Error ? err.message : String(err));
    } finally {
      setMigrationBusy(false);
    }
  };

  const effectiveLocalError = localError ?? runtimeState.lastError;
  const effectiveRemoteError = remoteError ?? hubsState.lastError;

  const roleLabel = (() => {
    switch (runtimeState.roleSummary) {
      case "all-in-one":
        return t("desktop.role.allInOne");
      case "panel-node":
        return t("desktop.role.panelNode");
      case "panel-server":
        return t("desktop.role.panelServer");
      case "panel-only":
        return t("desktop.role.panelOnly");
    }
  })();

  const formatHubMode = (mode: "embedded" | "hub-only"): string =>
    mode === "embedded"
      ? t("desktop.launcher.hubMode.embedded")
      : t("desktop.launcher.hubMode.hubOnly");

  const shortcutDisplay = formatShortcutDisplay(
    runtimeState.globalShortcut,
    adminApi?.platform,
    t("desktop.launcher.shortcut.unavailable"),
  );

  return (
    <div className="launcher-shell" data-platform={adminApi?.platform ?? "unknown"}>
      {/* Left Instrument Rail */}
      <aside className="launcher-rail">
        <div className="rail-brand">
          <BrandMark size={34} label={brandName} />
          <div className="brand-copy">
            <div className="brand-name-row">
              <span className="brand-name">{brandName}</span>
              <span className="role-pill">{roleLabel}</span>
            </div>
            <span className="brand-sub">{t("desktop.launcher.brand.subtitle")}</span>
          </div>
        </div>

        {/* This Machine Instrument Module (collapses quietly for remote-first users when idle) */}
        {(() => {
          const localNeedsAttention =
            localHubRunning ||
            localHubBusy ||
            runtimeState.localHubIncompatible ||
            runtimeState.localNodeStatus !== "idle" ||
            Boolean(effectiveLocalError) ||
            Boolean(upgradeNotice) ||
            Boolean(runtimeState.localNodeError);
          const canCollapseLocal = !localNeedsAttention && remoteHubs.length > 0;
          const localPanelExpanded =
            localNeedsAttention || (localPanelPref ?? remoteHubs.length === 0);

          return (
            <section
              className="machine-module"
              data-collapsed={!localPanelExpanded ? "true" : "false"}
              data-highlighted={highlightLocalModule ? "true" : "false"}
            >
              <div className="module-head">
                {canCollapseLocal ? (
                  <button
                    type="button"
                    className="module-head-toggle"
                    aria-expanded={localPanelExpanded}
                    onClick={() => setLocalPanelPref(!localPanelExpanded)}
                  >
                    <span className="module-title">
                      <span className="status-dot" data-status={runtimeState.localHubStatus} />
                      <span>{t("desktop.launcher.local.title")}</span>
                    </span>
                    <span className="module-head-meta">
                      <span className="module-status-hint">
                        {localPanelExpanded
                          ? t("desktop.launcher.local.hide")
                          : t("desktop.launcher.local.statusOff")}
                      </span>
                      <ChevronRight
                        size={13}
                        className="module-chevron"
                        data-open={localPanelExpanded ? "true" : "false"}
                      />
                    </span>
                  </button>
                ) : (
                  <>
                    <span className="module-title">
                      <span className="status-dot" data-status={runtimeState.localHubStatus} />
                      <span>{t("desktop.launcher.local.title")}</span>
                    </span>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={!adminApi || localHubBusy}
                      onClick={() => void handleProbeLocal()}
                    >
                      <RefreshCw size={12} />
                      {t("desktop.launcher.local.recheck")}
                    </button>
                  </>
                )}
              </div>

              {localPanelExpanded && (
                <>
                  {canCollapseLocal && (
                    <div className="module-inline-tools">
                      <span className="muted">
                        {rich(
                          "desktop.launcher.local.optionalAt",
                          { url: runtimeState.localHubUrl },
                          { mono: (children) => <span className="mono">{children}</span> },
                        )}
                      </span>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={!adminApi || localHubBusy}
                        onClick={() => void handleProbeLocal()}
                      >
                        <RefreshCw size={12} />
                        {t("desktop.launcher.local.recheck")}
                      </button>
                    </div>
                  )}

                  {localHubRunning ? (
                    <div className="muted">
                      {rich(
                        runtimeState.localHubSource === "managed"
                          ? "desktop.launcher.local.runningManaged"
                          : "desktop.launcher.local.runningAttached",
                        { url: runtimeState.localHubUrl },
                        { mono: (children) => <span className="mono">{children}</span> },
                      )}
                      {runtimeState.localHubVersion ? ` · v${runtimeState.localHubVersion}` : ""}
                      {runtimeState.localHubMode
                        ? ` · ${formatHubMode(runtimeState.localHubMode)}`
                        : ""}
                    </div>
                  ) : !canCollapseLocal ? (
                    <div className="muted">
                      {runtimeState.localHubStatus === "probing"
                        ? t("desktop.launcher.local.checking", { url: runtimeState.localHubUrl })
                        : t("desktop.launcher.local.notFound", { url: runtimeState.localHubUrl })}
                    </div>
                  ) : null}

                  <div className="machine-actions">
                    {localHubRunning ? (
                      <>
                        <button
                          type="button"
                          className="btn btn-primary btn-full"
                          disabled={
                            !adminApi ||
                            !localHub ||
                            runtimeState.localHubIncompatible ||
                            connectingHubId === localHub.id
                          }
                          onClick={() => localHub && void handleConnectHub(localHub.id, "local")}
                        >
                          {connectingHubId === localHub?.id
                            ? t("common.status.connecting")
                            : t("desktop.launcher.local.openHub")}
                          <ArrowRight size={13} />
                        </button>
                        <div className="row">
                          <button
                            type="button"
                            className="btn btn-sm"
                            style={{ flex: 1 }}
                            disabled={!adminApi || migrationBusy}
                            onClick={() => void handleExportLocalHub()}
                          >
                            <Download size={12} />
                            {migrationBusy
                              ? t("desktop.launcher.local.exporting")
                              : t("desktop.launcher.local.exportBackup")}
                          </button>
                          {runtimeState.localHubSource === "managed" && (
                            <button
                              type="button"
                              className="btn btn-sm btn-danger"
                              disabled={!adminApi}
                              onClick={() => void handleStopLocalHub()}
                            >
                              <Square size={11} />
                              {t("common.actions.stop")}
                            </button>
                          )}
                        </div>
                      </>
                    ) : (
                      <>
                        <button
                          ref={startLocalBtnRef}
                          type="button"
                          className={
                            remoteHubs.length > 0 ? "btn btn-full" : "btn btn-primary btn-full"
                          }
                          disabled={!adminApi || localHubBusy || !runtimeState.sidecarAvailable}
                          onClick={() => void handleStartLocalHub()}
                        >
                          <Play size={12} />
                          {runtimeState.localHubStatus === "starting"
                            ? t("common.status.starting")
                            : t("desktop.launcher.local.startHub")}
                        </button>
                        {runtimeState.sidecarAvailable && (
                          <div className="machine-sub-row">
                            <label className="inline-switch" htmlFor="launcher-hub-only-switch">
                              <span>{t("desktop.launcher.local.hubOnlyLabel")}</span>
                              <DesktopSwitch
                                id="launcher-hub-only-switch"
                                checked={hubOnlyStart}
                                onChange={setHubOnlyStart}
                                ariaLabel={t("desktop.launcher.local.hubOnlyAria")}
                              />
                            </label>
                          </div>
                        )}
                      </>
                    )}
                  </div>

                  {runtimeState.localHubIncompatible &&
                    runtimeState.localHubIncompatibilityReason && (
                      <div className="notice" data-tone="error">
                        {runtimeState.localHubIncompatibilityReason}
                      </div>
                    )}

                  {runtimeState.localHubUpdateAvailable && !runtimeState.localHubIncompatible && (
                    <div className="notice" data-tone="warn">
                      <div style={{ marginBottom: 6 }}>
                        {rich(
                          "desktop.launcher.local.updateAvailable",
                          {
                            currentVersion: runtimeState.localHubVersion ?? "",
                            appVersion: adminApi?.appVersion ?? "0.1.0",
                          },
                          { mono: (children) => <span className="mono">{children}</span> },
                        )}
                      </div>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void handleUpgradeLocalService()}
                      >
                        <ArrowUpCircle size={12} />
                        {t("common.actions.upgrade")}
                      </button>
                    </div>
                  )}

                  {upgradeNotice && (
                    <div className="notice" data-tone="ok">
                      {upgradeNotice}
                    </div>
                  )}

                  {effectiveLocalError && (
                    <div className="notice" data-tone="error">
                      {effectiveLocalError}
                    </div>
                  )}

                  <div className="machine-sub-row">
                    <div className="machine-node-copy">
                      <Cpu size={13} className="muted-icon" />
                      {runtimeState.localNodeStatus === "embedded_in_server" ? (
                        <span>
                          {rich(
                            "desktop.launcher.local.nodeEmbedded",
                            { nodeId: runtimeState.localNodeId ?? "" },
                            { mono: (children) => <span className="mono">{children}</span> },
                          )}
                        </span>
                      ) : runtimeState.localNodeStatus === "managed" ? (
                        <span className="node-online-text">
                          {rich(
                            "desktop.launcher.local.nodeMounted",
                            {
                              nodeId: runtimeState.localNodeId ?? "",
                              targetUrl: runtimeState.localNodeTargetHubUrl ?? "",
                            },
                            { mono: (children) => <span className="mono">{children}</span> },
                          )}
                        </span>
                      ) : (
                        <span>{t("desktop.launcher.local.nodeIdle")}</span>
                      )}
                    </div>
                    {runtimeState.localNodeStatus === "managed" && (
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        onClick={() => void handleDisableLocalNode()}
                      >
                        {t("common.actions.stop")}
                      </button>
                    )}
                  </div>

                  {runtimeState.localNodeError && (
                    <div className="notice" data-tone="error">
                      {runtimeState.localNodeError}
                    </div>
                  )}
                </>
              )}
            </section>
          );
        })()}

        {/* Contextual Hub Handoff block (only when local Hub is live AND remote Hubs exist) */}
        {localHubRunning && remoteHubs.length > 0 && (
          <section className="rail-handoff">
            <span className="rail-handoff-title">
              <ArrowRightLeft size={13} />
              {t("desktop.launcher.migration.title")}
            </span>
            <DesktopSelect
              ariaLabel={t("desktop.launcher.migration.targetHubAria")}
              placement="top"
              value={migrationTargetHubId || remoteHubs[0]?.id || ""}
              options={migrationTargetOptions}
              onChange={setMigrationTargetHubId}
              disabled={migrationBusy}
              className="v-select-grow"
            />
            <button
              type="button"
              className="btn btn-sm"
              disabled={!adminApi || migrationBusy}
              onClick={() => void handleMigrateToRemote()}
            >
              <ArrowRightLeft size={12} />
              {migrationBusy
                ? t("desktop.launcher.migration.migrating")
                : t("desktop.launcher.migration.migrateButton")}
            </button>
            {migrationError && (
              <div className="notice" data-tone="error">
                {migrationError}
              </div>
            )}
            {migrationNotice && (
              <div className="notice" data-tone="ok">
                {migrationNotice}
              </div>
            )}
            {migrationResult && (
              <div className="notice" data-tone={migrationResult.reloaded ? "ok" : "warn"}>
                {migrationResult.reloaded
                  ? t("desktop.launcher.migration.reloaded")
                  : t("desktop.launcher.migration.restartRequired")}{" "}
                {migrationResult.autoReattachedNode ? (
                  t("desktop.launcher.migration.autoReattached")
                ) : (
                  <span className="mono">{migrationResult.reattachCommand}</span>
                )}
              </div>
            )}
          </section>
        )}

        <div className="rail-spacer" />

        {/* Quiet Rail Footer */}
        <footer className="rail-footer">
          <div className="rail-meta">
            <span>
              {t("desktop.launcher.footer.toggle")}
              <kbd className="kbd">{shortcutDisplay}</kbd>
            </span>
            <span>
              {runtimeState.keychainAvailable
                ? t("desktop.launcher.footer.keychainReady")
                : t("desktop.launcher.footer.keychainOff")}
            </span>
          </div>
          <div className="rail-footer-actions">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setPrefsOpen(true)}
            >
              <Settings size={13} />
              {t("desktop.launcher.footer.preferences")}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={toggleTheme}
              title={
                theme === "dark"
                  ? t("desktop.launcher.footer.switchToLightTitle")
                  : t("desktop.launcher.footer.switchToDarkTitle")
              }
            >
              {theme === "dark" ? <Sun size={13} /> : <Moon size={13} />}
              {theme === "dark"
                ? t("settings.appearance.theme.light")
                : t("settings.appearance.theme.dark")}
            </button>
          </div>
        </footer>
      </aside>

      {/* Right Welcome Stage */}
      <main className="launcher-stage">
        <div className="stage-drag-strip" aria-hidden="true" />
        <div className="stage-scroll">
          <div className="stage-inner">
            <header className="stage-hero">
              <h1>{t("desktop.launcher.hero.title")}</h1>
              <p>{t("desktop.launcher.hero.subtitle")}</p>
            </header>

            {runtimeState.pendingCert && (
              <section className="cert-card">
                <div className="row-between">
                  <span className="module-title">
                    <ShieldAlert size={15} />
                    <span>
                      {runtimeState.pendingCert.mismatch
                        ? t("desktop.launcher.cert.fingerprintChanged")
                        : t("desktop.launcher.cert.untrustedSelfSigned")}
                    </span>
                  </span>
                  <div className="row">
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void adminApi?.dismissPendingCertificate()}
                    >
                      {t("common.actions.cancel")}
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => void adminApi?.trustPendingCertificate()}
                    >
                      <ShieldCheck size={13} />
                      {t("desktop.launcher.cert.trustAndConnect")}
                    </button>
                  </div>
                </div>
                <div
                  className="notice"
                  data-tone={runtimeState.pendingCert.mismatch ? "error" : "warn"}
                >
                  <div>
                    {rich(
                      "desktop.launcher.cert.origin",
                      { origin: runtimeState.pendingCert.origin },
                      { mono: (children) => <span className="mono">{children}</span> },
                    )}
                  </div>
                  <div>
                    {rich(
                      "desktop.launcher.cert.subjectIssuer",
                      {
                        subject: runtimeState.pendingCert.subjectName,
                        issuer: runtimeState.pendingCert.issuerName,
                      },
                      { mono: (children) => <span className="mono">{children}</span> },
                    )}
                  </div>
                  <div>
                    {rich(
                      "desktop.launcher.cert.sha256",
                      { fingerprint: runtimeState.pendingCert.fingerprint },
                      { mono: (children) => <span className="mono">{children}</span> },
                    )}
                  </div>
                  {runtimeState.pendingCert.previousFingerprint && (
                    <div>
                      {rich(
                        "desktop.launcher.cert.previous",
                        { fingerprint: runtimeState.pendingCert.previousFingerprint },
                        { mono: (children) => <span className="mono">{children}</span> },
                      )}
                    </div>
                  )}
                </div>
              </section>
            )}

            {/* Unified Command Connect Bar */}
            <div className="connect-bar-wrap">
              <form className="connect-bar" onSubmit={(e) => void handleAddAndConnect(e)}>
                <Globe size={15} className="connect-icon" />
                <input
                  ref={urlInputRef}
                  className="connect-input"
                  type="text"
                  aria-label={t("desktop.launcher.connect.urlAria")}
                  placeholder={t("desktop.launcher.connect.urlPlaceholder", {
                    cli: brandCli,
                    port: defaultHubPort,
                  })}
                  value={hubUrlInput}
                  onChange={(e) => {
                    setHubUrlInput(e.target.value);
                    setProbePreview(null);
                    setRemoteError(null);
                  }}
                />
                <span className="connect-divider" aria-hidden="true" />
                <input
                  className="connect-label-input"
                  type="text"
                  aria-label={t("desktop.launcher.connect.labelAria")}
                  placeholder={t("desktop.launcher.connect.labelPlaceholder")}
                  value={hubLabelInput}
                  onChange={(e) => setHubLabelInput(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  disabled={!adminApi || formBusy || !hubUrlInput.trim()}
                  onClick={() => void handleProbeRemote()}
                >
                  {t("desktop.launcher.connect.probeButton")}
                </button>
                <button
                  type="submit"
                  className="btn btn-primary btn-sm"
                  disabled={!adminApi || formBusy || !hubUrlInput.trim()}
                >
                  {t("desktop.launcher.connect.connectButton")}
                  <ArrowRight size={12} />
                </button>
              </form>

              {probePreview?.reachable && (
                <div className="notice" data-tone="ok">
                  {t("desktop.launcher.connect.probeReachable", {
                    latencyMs: probePreview.latencyMs ?? 0,
                  })}
                  {probePreview.resolvedUrl !== probePreview.url
                    ? ` · ${probePreview.resolvedUrl}`
                    : ""}
                  {probePreview.appVersion ? ` · v${probePreview.appVersion}` : ""}
                  {probePreview.mode ? ` · ${formatHubMode(probePreview.mode)}` : ""}
                </div>
              )}

              {probePreview && !probePreview.reachable && probePreview.authRequired && (
                <div className="notice row-between" data-tone="warn">
                  <span>
                    <strong>
                      {probePreview.authHint === "http_basic"
                        ? t("desktop.launcher.connect.authBasicRequired")
                        : probePreview.status === "not_vael_or_auth"
                          ? t("desktop.launcher.connect.authHtmlDetected")
                          : t("desktop.launcher.connect.authSignInRequired")}
                    </strong>{" "}
                    — {probePreview.error}
                  </span>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={!adminApi || formBusy}
                    onClick={() => void addAndConnectCurrentInput()}
                  >
                    <LogIn size={12} />
                    {t("desktop.launcher.connect.signInAndOpen")}
                  </button>
                </div>
              )}

              {effectiveRemoteError && (
                <div className="notice" data-tone="error">
                  {effectiveRemoteError}
                </div>
              )}
            </div>

            {/* Saved Remote Hubs or Composed 3-Path Quick Start */}
            {remoteHubs.length > 0 ? (
              <section className="section-block">
                <div className="section-bar">
                  <span className="section-label">{t("desktop.launcher.hubs.title")}</span>
                  <span className="mono" style={{ color: "var(--text-muted)" }}>
                    {t("desktop.launcher.hubs.count", { count: remoteHubs.length })}
                  </span>
                </div>

                <div className="hub-ledger">
                  {remoteHubs.map((hub) => {
                    const effectiveNodeUrl = hub.nodeUrl || hub.url;
                    const isNodeTarget =
                      runtimeState.localNodeStatus === "managed" &&
                      (runtimeState.localNodeTargetHubUrl === hub.url ||
                        runtimeState.localNodeTargetHubUrl === effectiveNodeUrl);
                    const showJoinAuth = nodeJoinHubId === hub.id;
                    const showTransport = transportHubId === hub.id;
                    return (
                      <div className="hub-card" key={hub.id}>
                        <div className="hub-card-main">
                          <div className="hub-card-left">
                            <div
                              className="hub-glyph"
                              data-tone={hub.hasProxyHeaders ? "accent" : undefined}
                            >
                              <Globe size={15} />
                            </div>
                            <div className="hub-item-info">
                              <span className="hub-item-name">
                                <span className="hub-item-name-text">{hub.label}</span>
                                {hub.hasProxyHeaders && (
                                  <span
                                    className="token-badge"
                                    title={t("desktop.launcher.hubs.proxyHeadersTitle", {
                                      headers: (hub.proxyHeaderNames ?? []).join(", "),
                                    })}
                                  >
                                    <Shield size={10} />
                                    {t("desktop.launcher.hubs.proxyAuthBadge")}
                                  </span>
                                )}
                                {hub.hasStoredToken && (
                                  <span
                                    className="token-badge"
                                    data-tone="ok"
                                    title={t("desktop.launcher.hubs.keychainTokenTitle")}
                                  >
                                    <KeyRound size={10} />
                                    {t("desktop.launcher.hubs.keychainBadge")}
                                  </span>
                                )}
                              </span>
                              <span className="hub-item-url">
                                {hub.url}
                                {hub.lastVersion ? ` · v${hub.lastVersion}` : ""}
                                {hub.nodeUrl
                                  ? ` · ${t("desktop.launcher.hubs.nodeUrlMeta", { url: hub.nodeUrl })}`
                                  : ""}
                              </span>
                            </div>
                          </div>

                          <div className="row">
                            {runtimeState.sidecarAvailable && !isNodeTarget && (
                              <button
                                type="button"
                                className="btn btn-sm"
                                disabled={nodeJoinBusy}
                                onClick={() => void handleEnableLocalNode(hub.id)}
                              >
                                <Cpu size={12} />
                                {t("desktop.launcher.hubs.mountAsNode")}
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn btn-icon"
                              data-active={showTransport ? "true" : undefined}
                              title={t("desktop.launcher.hubs.transportSettings")}
                              aria-label={t("desktop.launcher.hubs.transportSettings")}
                              onClick={() => {
                                setTransportHubId((cur) => (cur === hub.id ? null : hub.id));
                                setNodeJoinHubId(null);
                              }}
                            >
                              <Shield size={13} />
                            </button>
                            <button
                              type="button"
                              className="btn btn-icon"
                              title={t("desktop.launcher.hubs.openNewWindow")}
                              aria-label={t("desktop.launcher.hubs.openNewWindow")}
                              onClick={() => void adminApi?.openNewWindow(hub.id)}
                            >
                              <ExternalLink size={13} />
                            </button>
                            <button
                              type="button"
                              className="btn btn-icon btn-danger"
                              title={t("desktop.launcher.hubs.removeHub")}
                              aria-label={t("desktop.launcher.hubs.removeHub")}
                              onClick={() => void handleRemoveHub(hub.id)}
                            >
                              <Trash2 size={13} />
                            </button>
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              disabled={connectingHubId === hub.id}
                              onClick={() => void handleConnectHub(hub.id, "remote")}
                            >
                              {connectingHubId === hub.id
                                ? t("common.status.connecting")
                                : t("common.actions.open")}
                              <ArrowRight size={12} />
                            </button>
                          </div>
                        </div>

                        {showTransport && adminApi && (
                          <HubTransportDrawer
                            hub={hub}
                            keychainAvailable={runtimeState.keychainAvailable}
                            onSave={async (patch) => {
                              const updated = await adminApi.updateHubTransport({
                                hubId: hub.id,
                                nodeUrl: patch.nodeUrl,
                                ...(patch.proxyHeaders !== undefined
                                  ? { proxyHeaders: patch.proxyHeaders }
                                  : {}),
                              });
                              return adminApi.probeHub(updated.url, updated.id);
                            }}
                            onAuthenticate={() => handleAuthenticateHub(hub.id)}
                            onClearSession={() => adminApi.clearHubSession(hub.id)}
                            onClose={() => setTransportHubId(null)}
                          />
                        )}

                        {showJoinAuth && (
                          <div className="join-auth-box">
                            <div className="muted">
                              {rich(
                                "desktop.launcher.hubs.joinPrompt",
                                { label: hub.label },
                                { strong: (children) => <strong>{children}</strong> },
                              )}
                            </div>
                            <div className="join-auth-row">
                              <input
                                className="input"
                                type="text"
                                placeholder={t("desktop.launcher.hubs.pairingCodePlaceholder")}
                                value={nodePairingCode}
                                onChange={(e) => setNodePairingCode(e.target.value)}
                              />
                              <input
                                className="input"
                                type="password"
                                placeholder={t("desktop.launcher.hubs.bearerTokenPlaceholder")}
                                value={nodeHubToken}
                                onChange={(e) => setNodeHubToken(e.target.value)}
                              />
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                disabled={
                                  nodeJoinBusy || (!nodePairingCode.trim() && !nodeHubToken.trim())
                                }
                                onClick={() => void handleEnableLocalNode(hub.id)}
                              >
                                {nodeJoinBusy
                                  ? t("desktop.launcher.hubs.joining")
                                  : t("desktop.launcher.hubs.joinButton")}
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
            ) : (
              <section className="section-block">
                <div className="section-bar">
                  <span className="section-label">{t("desktop.launcher.quickStart.title")}</span>
                </div>
                <div className="empty-topologies">
                  <button
                    type="button"
                    className="topo-card"
                    onClick={() => {
                      setHubUrlInput("https://");
                      urlInputRef.current?.focus();
                    }}
                  >
                    <span className="topo-icon">
                      <Shield size={14} />
                    </span>
                    <span className="topo-title">
                      {t("desktop.launcher.quickStart.proxy.title")}
                    </span>
                    <span className="topo-desc">
                      {t("desktop.launcher.quickStart.proxy.description")}
                    </span>
                    <span className="topo-example">{`${brandCli}.example.com`}</span>
                  </button>

                  <button
                    type="button"
                    className="topo-card"
                    onClick={() => {
                      setHubUrlInput("http://192.168.");
                      urlInputRef.current?.focus();
                    }}
                  >
                    <span className="topo-icon">
                      <Server size={14} />
                    </span>
                    <span className="topo-title">{t("desktop.launcher.quickStart.lan.title")}</span>
                    <span className="topo-desc">
                      {t("desktop.launcher.quickStart.lan.description")}
                    </span>
                    <span className="topo-example">{`mac-mini.ts.net · :${defaultHubPort}`}</span>
                  </button>

                  <button
                    type="button"
                    className="topo-card"
                    disabled={!adminApi || localHubBusy || !runtimeState.sidecarAvailable}
                    onClick={handleFocusLocalStart}
                  >
                    <span className="topo-icon">
                      <Laptop size={14} />
                    </span>
                    <span className="topo-title">
                      {t("desktop.launcher.quickStart.local.title")}
                    </span>
                    <span className="topo-desc">
                      {t("desktop.launcher.quickStart.local.description")}
                    </span>
                    <span className="topo-example">{`127.0.0.1:${defaultHubPort}`}</span>
                  </button>
                </div>
              </section>
            )}
          </div>
        </div>
      </main>

      {/* Preferences Modal (keeps the main welcome screen uncluttered) */}
      {prefsOpen && (
        <div className="prefs-backdrop">
          <button
            type="button"
            className="prefs-scrim"
            aria-label={t("desktop.launcher.prefs.closeAria")}
            onClick={() => setPrefsOpen(false)}
          />
          <div
            className="prefs-dialog"
            role="dialog"
            aria-modal="true"
            aria-label={t("desktop.launcher.prefs.dialogAria")}
          >
            <div className="prefs-head">
              <span>{t("desktop.launcher.prefs.title")}</span>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setPrefsOpen(false)}
              >
                {t("common.actions.done")}
              </button>
            </div>
            <div className="prefs-body">
              <div className="pref-row">
                <span className="pref-label">{t("settings.appearance.language.title")}</span>
                <DesktopSelect
                  ariaLabel={t("settings.appearance.language.title")}
                  placement="bottom"
                  value={prefsState.locale}
                  options={[
                    { value: "system", label: t("common.language.system") },
                    ...SUPPORTED_LOCALES.map((entry) => ({
                      value: entry.id,
                      label: entry.nativeName,
                    })),
                  ]}
                  onChange={(next) => {
                    if (isLocalePreference(next)) {
                      void useDesktopPrefs.actions.updatePrefs({ locale: next });
                    }
                  }}
                />
              </div>

              <div className="pref-row">
                <span className="pref-label">{t("settings.appearance.title")}</span>
                <DesktopSelect
                  ariaLabel={t("settings.appearance.title")}
                  placement="bottom"
                  value={prefsState.theme}
                  options={[
                    { value: "system", label: t("settings.appearance.theme.system") },
                    { value: "dark", label: t("settings.appearance.theme.dark") },
                    { value: "light", label: t("settings.appearance.theme.light") },
                  ]}
                  onChange={(next) => {
                    if (next === "system" || next === "light" || next === "dark") {
                      void useDesktopPrefs.actions.updatePrefs({ theme: next });
                    }
                  }}
                />
              </div>

              <div className="pref-row">
                <span className="pref-label">{t("desktop.launcher.prefs.defaultEditor")}</span>
                <DesktopSelect
                  ariaLabel={t("desktop.launcher.prefs.defaultEditor")}
                  placement="bottom"
                  value={prefsState.preferredEditor}
                  options={EDITOR_OPTIONS}
                  onChange={(next) => {
                    void useDesktopPrefs.actions.updatePrefs({ preferredEditor: next });
                  }}
                />
              </div>

              <div className="pref-row">
                <span className="pref-label">{t("desktop.launcher.prefs.reopenLastHub")}</span>
                <DesktopSwitch
                  checked={prefsState.reopenLastHubOnStartup}
                  ariaLabel={t("desktop.launcher.prefs.reopenLastHub")}
                  onChange={(checked) => {
                    void useDesktopPrefs.actions.updatePrefs({ reopenLastHubOnStartup: checked });
                  }}
                />
              </div>

              <div className="pref-row">
                <span className="pref-label">{t("desktop.launcher.prefs.closeToTray")}</span>
                <DesktopSwitch
                  checked={prefsState.closeToTray}
                  ariaLabel={t("desktop.launcher.prefs.closeToTray")}
                  onChange={(checked) => {
                    void useDesktopPrefs.actions.updatePrefs({ closeToTray: checked });
                  }}
                />
              </div>

              <div className="pref-row">
                <span className="pref-label">{t("desktop.launcher.prefs.keepLocalService")}</span>
                <DesktopSwitch
                  checked={prefsState.keepLocalServiceOnQuit}
                  ariaLabel={t("desktop.launcher.prefs.keepLocalService")}
                  onChange={(checked) => {
                    void useDesktopPrefs.actions.updatePrefs({ keepLocalServiceOnQuit: checked });
                  }}
                />
              </div>

              <div className="pref-row">
                <span className="pref-label">
                  {t("desktop.launcher.prefs.quickToggleShortcut")}
                </span>
                <kbd className="kbd">{shortcutDisplay}</kbd>
              </div>

              {runtimeState.trustedCerts.length > 0 && (
                <div className="prefs-certs">
                  <span className="section-label">
                    {t("desktop.launcher.prefs.trustedCertsTitle")}
                  </span>
                  {runtimeState.trustedCerts.map((cert) => (
                    <div className="prefs-cert-item" key={cert.origin}>
                      <div className="hub-item-info">
                        <span className="pref-label">{cert.origin}</span>
                        <span className="hub-item-url">{cert.fingerprint}</span>
                      </div>
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        onClick={() => void adminApi?.revokeCertificate(cert.origin)}
                      >
                        {t("desktop.launcher.prefs.revokeCert")}
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
