import {
  ArrowRight,
  ArrowRightLeft,
  ArrowUpCircle,
  Cpu,
  Download,
  ExternalLink,
  KeyRound,
  Laptop,
  LogIn,
  Play,
  Plus,
  RefreshCw,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Square,
  Trash2,
} from "lucide-react";
import { type FormEvent, useMemo, useState } from "react";
import type {
  DesktopRoleSummary,
  HubProbeResult,
  MigrateHubToRemoteResult,
} from "../../../common/types.js";
import { DesktopSelect, DesktopSwitch } from "../../components/DesktopControls.js";
import { HubTransportDrawer } from "../../components/HubTransportDrawer.js";
import {
  getDesktopAdminApi,
  useDesktopHubs,
  useDesktopPrefs,
  useDesktopRuntime,
} from "../../stores/desktop-stores.js";

function AstralVeilMark() {
  return (
    <svg width="18" height="18" viewBox="0 0 32 32" fill="none" aria-hidden="true">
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

const ROLE_LABELS: Readonly<Record<DesktopRoleSummary, string>> = {
  "all-in-one": "Hub + Local Node",
  "panel-node": "Panel + Local Node",
  "panel-server": "Panel + Hub",
  "panel-only": "Panel only",
};

const EDITOR_OPTIONS = [
  { value: "vscode", label: "VS Code" },
  { value: "cursor", label: "Cursor" },
  { value: "zed", label: "Zed" },
  { value: "windsurf", label: "Windsurf" },
] as const;

function formatShortcutDisplay(raw: string | null, platform: string | undefined): string {
  if (!raw) return "Unavailable";
  if (platform === "macos") {
    return raw.replace("CommandOrControl", "⌘").replaceAll("+", " ");
  }
  return raw.replace("CommandOrControl", "Ctrl");
}

export function LauncherApp() {
  const adminApi = getDesktopAdminApi();
  const hubsState = useDesktopHubs();
  const runtimeState = useDesktopRuntime();
  const prefsState = useDesktopPrefs();

  const [hubUrlInput, setHubUrlInput] = useState("");
  const [hubLabelInput, setHubLabelInput] = useState("");
  const [probePreview, setProbePreview] = useState<HubProbeResult | null>(null);
  const [hubOnlyStart, setHubOnlyStart] = useState(false);
  const [formBusy, setFormBusy] = useState(false);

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
    try {
      await adminApi.startLocalHub({ includeLocalNode: !hubOnlyStart });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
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
      // Auth-required / HTML-gateway states render a dedicated amber callout instead of a red error.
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

  const handleAddAndConnect = async (event: FormEvent) => {
    event.preventDefault();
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
        setMigrationNotice(
          `Saved ${(res.bytes / 1024).toFixed(1)} KB bundle to ${res.savedPath}${res.sourceNodeId ? ` (${res.sourceNodeId})` : ""}.`,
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
        `Migrated ${res.tasksImported} task(s), ${res.reposImported} repo(s), and ${res.attachmentsRestored} attachment(s) to ${res.targetHubUrl}.`,
      );
    } catch (err) {
      setMigrationError(err instanceof Error ? err.message : String(err));
    } finally {
      setMigrationBusy(false);
    }
  };

  const effectiveLocalError = localError ?? runtimeState.lastError;
  const effectiveRemoteError = remoteError ?? hubsState.lastError;

  return (
    <div className="launcher-shell">
      <header className="launcher-titlebar" data-platform={adminApi?.platform ?? "unknown"}>
        <div className="launcher-brand">
          <AstralVeilMark />
          <span>{adminApi?.brandName ?? "Vael"}</span>
          <span className="role-pill">{ROLE_LABELS[runtimeState.roleSummary]}</span>
        </div>
      </header>

      <div className="launcher-scroll">
        <main className="launcher-main">
          <header className="launcher-header">
            <h1>Connect to a Hub</h1>
            <p>
              Run a local Hub on this machine, or connect to a remote Hub across your LAN,
              Tailscale, or VPS.
            </p>
          </header>

          {runtimeState.pendingCert && (
            <section className="machine-card" data-alert="cert">
              <div className="card-header">
                <div className="card-title">
                  <ShieldAlert size={15} />
                  <span>
                    {runtimeState.pendingCert.mismatch
                      ? "Certificate fingerprint changed"
                      : "Untrusted self-signed HTTPS certificate"}
                  </span>
                </div>
                <div className="row">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void adminApi?.dismissPendingCertificate()}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void adminApi?.trustPendingCertificate()}
                  >
                    <ShieldCheck size={13} />
                    Trust &amp; connect
                  </button>
                </div>
              </div>
              <div
                className="notice"
                data-tone={runtimeState.pendingCert.mismatch ? "error" : "warn"}
              >
                <div>
                  Origin: <span className="mono">{runtimeState.pendingCert.origin}</span>
                </div>
                <div>
                  Subject: <span className="mono">{runtimeState.pendingCert.subjectName}</span> ·
                  Issuer: <span className="mono">{runtimeState.pendingCert.issuerName}</span>
                </div>
                <div>
                  SHA-256: <span className="mono">{runtimeState.pendingCert.fingerprint}</span>
                </div>
                {runtimeState.pendingCert.previousFingerprint && (
                  <div>
                    Previous:{" "}
                    <span className="mono">{runtimeState.pendingCert.previousFingerprint}</span>
                  </div>
                )}
              </div>
            </section>
          )}

          {/* Focal elevated surface: This Machine (Local Hub + Local Execution Node unified) */}
          <section className="machine-card">
            <div className="machine-section">
              <div className="card-header">
                <div className="card-title">
                  <Laptop size={15} />
                  <span>This machine</span>
                  <span className="status-dot" data-status={runtimeState.localHubStatus} />
                </div>
                <div className="row">
                  <button
                    type="button"
                    className="btn"
                    disabled={!adminApi || localHubBusy}
                    onClick={() => void handleProbeLocal()}
                  >
                    <RefreshCw size={13} />
                    Re-check
                  </button>
                  {localHubRunning ? (
                    <>
                      {runtimeState.localHubSource === "managed" && (
                        <button
                          type="button"
                          className="btn btn-danger"
                          disabled={!adminApi}
                          onClick={() => void handleStopLocalHub()}
                        >
                          <Square size={12} />
                          Stop
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={
                          !adminApi ||
                          !localHub ||
                          runtimeState.localHubIncompatible ||
                          connectingHubId === localHub.id
                        }
                        onClick={() => localHub && void handleConnectHub(localHub.id, "local")}
                      >
                        {connectingHubId === localHub?.id ? "Connecting…" : "Open Hub"}
                        <ArrowRight size={13} />
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={!adminApi || localHubBusy || !runtimeState.sidecarAvailable}
                      onClick={() => void handleStartLocalHub()}
                    >
                      <Play size={13} />
                      {runtimeState.localHubStatus === "starting" ? "Starting…" : "Start local Hub"}
                    </button>
                  )}
                </div>
              </div>

              {localHubRunning ? (
                <div className="muted">
                  {runtimeState.localHubSource === "managed"
                    ? "Managed by desktop"
                    : "Attached to local service"}{" "}
                  at <span className="mono">{runtimeState.localHubUrl}</span>
                  {runtimeState.localHubVersion ? ` · v${runtimeState.localHubVersion}` : ""}
                  {runtimeState.localHubMode ? ` · ${runtimeState.localHubMode}` : ""}
                </div>
              ) : (
                <div className="machine-idle-row">
                  <span className="muted">
                    {runtimeState.localHubStatus === "probing"
                      ? `Checking ${runtimeState.localHubUrl}…`
                      : runtimeState.sidecarAvailable
                        ? `No local service on ${runtimeState.localHubUrl}.`
                        : `No local service found on ${runtimeState.localHubUrl}.`}
                  </span>
                  {runtimeState.sidecarAvailable && (
                    <label className="inline-switch" htmlFor="launcher-hub-only-switch">
                      <span>Hub only</span>
                      <DesktopSwitch
                        id="launcher-hub-only-switch"
                        checked={hubOnlyStart}
                        onChange={setHubOnlyStart}
                        ariaLabel="Start as Hub only without local execution node"
                      />
                    </label>
                  )}
                </div>
              )}

              {runtimeState.localHubIncompatible && runtimeState.localHubIncompatibilityReason && (
                <div className="notice" data-tone="error">
                  {runtimeState.localHubIncompatibilityReason}
                </div>
              )}

              {runtimeState.localHubUpdateAvailable && !runtimeState.localHubIncompatible && (
                <div className="notice row-between" data-tone="warn">
                  <span>
                    Local service <span className="mono">v{runtimeState.localHubVersion}</span> is
                    older than this desktop release (
                    <span className="mono">v{adminApi?.appVersion ?? "0.1.0"}</span>).
                  </span>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => void handleUpgradeLocalService()}
                  >
                    <ArrowUpCircle size={13} />
                    Upgrade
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
            </div>

            <div className="machine-divider" />

            <div className="machine-node-row">
              <div className="machine-node-copy">
                <Cpu size={14} className="muted-icon" />
                {runtimeState.localNodeStatus === "embedded_in_server" ? (
                  <span className="muted">
                    Execution node embedded in local Hub (
                    <span className="mono">{runtimeState.localNodeId ?? "embedded"}</span>).
                  </span>
                ) : runtimeState.localNodeStatus === "managed" ? (
                  <span className="node-online-text">
                    Execution node <span className="mono">{runtimeState.localNodeId}</span>{" "}
                    connected to <span className="mono">{runtimeState.localNodeTargetHubUrl}</span>
                  </span>
                ) : (
                  <span className="muted">
                    Execution node idle — mount onto a remote Hub below to run tasks locally.
                  </span>
                )}
              </div>
              {runtimeState.localNodeStatus === "managed" && (
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={() => void handleDisableLocalNode()}
                >
                  <Square size={12} />
                  Disconnect
                </button>
              )}
            </div>

            {runtimeState.localNodeError && (
              <div className="notice" data-tone="error">
                {runtimeState.localNodeError}
              </div>
            )}

            {localHubRunning && (
              <>
                <div className="machine-divider" />
                <div className="machine-section">
                  <div className="card-header">
                    <div className="card-title">
                      <ArrowRightLeft size={14} />
                      <span>Hub handoff &amp; backup</span>
                    </div>
                    <button
                      type="button"
                      className="btn"
                      disabled={!adminApi || migrationBusy}
                      onClick={() => void handleExportLocalHub()}
                    >
                      <Download size={13} />
                      {migrationBusy ? "Exporting…" : "Export .vael-hub"}
                    </button>
                  </div>
                  {remoteHubs.length > 0 && (
                    <div className="row">
                      <DesktopSelect
                        ariaLabel="Target remote Hub"
                        placement="bottom"
                        value={migrationTargetHubId || remoteHubs[0]?.id || ""}
                        options={migrationTargetOptions}
                        onChange={setMigrationTargetHubId}
                        disabled={migrationBusy}
                        className="v-select-grow"
                      />
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={!adminApi || migrationBusy}
                        onClick={() => void handleMigrateToRemote()}
                      >
                        <ArrowRightLeft size={13} />
                        {migrationBusy ? "Migrating…" : "Migrate Hub"}
                      </button>
                    </div>
                  )}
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
                        ? "Target Hub hot-reloaded in place."
                        : "Restart the target Hub to activate the imported database."}{" "}
                      {migrationResult.promotedExistingNode
                        ? "Its existing paired node was promoted seamlessly. "
                        : ""}
                      {migrationResult.autoReattachedNode ? (
                        "This machine re-attached automatically as a worker node."
                      ) : (
                        <>
                          Re-attach command:{" "}
                          <span className="mono">{migrationResult.reattachCommand}</span>
                        </>
                      )}
                    </div>
                  )}
                </div>
              </>
            )}
          </section>

          {/* Hairline Ledger Section: Remote Hubs */}
          <section className="ledger-section">
            <div className="section-heading">
              <h2>Remote Hubs</h2>
            </div>

            <form className="input-row" onSubmit={(e) => void handleAddAndConnect(e)}>
              <input
                className="input"
                type="text"
                placeholder="https://mac-mini.ts.net or http://192.168.1.20:7420"
                value={hubUrlInput}
                onChange={(e) => {
                  setHubUrlInput(e.target.value);
                  setProbePreview(null);
                  setRemoteError(null);
                }}
              />
              <input
                className="input"
                type="text"
                placeholder="Label (optional)"
                value={hubLabelInput}
                onChange={(e) => setHubLabelInput(e.target.value)}
              />
              <div className="row">
                <button
                  type="button"
                  className="btn"
                  disabled={!adminApi || formBusy || !hubUrlInput.trim()}
                  onClick={() => void handleProbeRemote()}
                >
                  Probe
                </button>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={!adminApi || formBusy || !hubUrlInput.trim()}
                >
                  <Plus size={13} />
                  Connect
                </button>
              </div>
            </form>

            {probePreview?.reachable && (
              <div className="notice" data-tone="ok">
                Reachable ({probePreview.latencyMs ?? 0}ms)
                {probePreview.resolvedUrl !== probePreview.url
                  ? ` · ${probePreview.resolvedUrl}`
                  : ""}
                {probePreview.appVersion ? ` · v${probePreview.appVersion}` : ""}
                {probePreview.mode ? ` · ${probePreview.mode}` : ""}
              </div>
            )}

            {probePreview && !probePreview.reachable && probePreview.authRequired && (
              <div className="notice row-between" data-tone="warn">
                <span>
                  <strong>
                    {probePreview.authHint === "http_basic"
                      ? "HTTP Basic Auth required"
                      : probePreview.status === "not_vael_or_auth"
                        ? "HTML response detected"
                        : "Sign-in required"}
                  </strong>{" "}
                  — {probePreview.error}
                </span>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!adminApi || formBusy}
                  onClick={() => {
                    void (async () => {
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
                    })();
                  }}
                >
                  <LogIn size={12} />
                  Sign in &amp; Open
                </button>
              </div>
            )}

            {effectiveRemoteError && (
              <div className="notice" data-tone="error">
                {effectiveRemoteError}
              </div>
            )}

            {remoteHubs.length > 0 ? (
              <div className="hub-list">
                {remoteHubs.map((hub) => {
                  const effectiveNodeUrl = hub.nodeUrl || hub.url;
                  const isNodeTarget =
                    runtimeState.localNodeStatus === "managed" &&
                    (runtimeState.localNodeTargetHubUrl === hub.url ||
                      runtimeState.localNodeTargetHubUrl === effectiveNodeUrl);
                  const showJoinAuth = nodeJoinHubId === hub.id;
                  const showTransport = transportHubId === hub.id;
                  return (
                    <div className="hub-item-wrap" key={hub.id}>
                      <div className="hub-item">
                        <div className="hub-item-info">
                          <span className="hub-item-name">
                            {hub.label}
                            {hub.hasProxyHeaders && (
                              <span
                                className="token-badge"
                                title={`Proxy headers saved in OS Keychain: ${(hub.proxyHeaderNames ?? []).join(", ")}`}
                              >
                                <Shield size={11} />
                                Proxy Auth
                              </span>
                            )}
                            {hub.hasStoredToken && (
                              <span
                                className="token-badge"
                                title="Bearer token saved in OS Keychain"
                              >
                                <KeyRound size={11} />
                                Keychain
                              </span>
                            )}
                          </span>
                          <span className="hub-item-url">
                            {hub.url}
                            {hub.lastVersion ? ` · v${hub.lastVersion}` : ""}
                            {hub.nodeUrl ? ` · node: ${hub.nodeUrl}` : ""}
                          </span>
                        </div>
                        <div className="row">
                          {runtimeState.sidecarAvailable && !isNodeTarget && (
                            <button
                              type="button"
                              className="btn"
                              disabled={nodeJoinBusy}
                              onClick={() => void handleEnableLocalNode(hub.id)}
                            >
                              <Cpu size={13} />
                              Mount as Node
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn-icon"
                            data-active={showTransport ? "true" : undefined}
                            title="Proxy auth &amp; Node transport settings"
                            aria-label="Proxy auth and Node transport settings"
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
                            title="Open in new window"
                            aria-label="Open in new window"
                            onClick={() => void adminApi?.openNewWindow(hub.id)}
                          >
                            <ExternalLink size={13} />
                          </button>
                          <button
                            type="button"
                            className="btn btn-icon btn-danger"
                            title="Remove Hub"
                            aria-label="Remove Hub"
                            onClick={() => void handleRemoveHub(hub.id)}
                          >
                            <Trash2 size={13} />
                          </button>
                          <button
                            type="button"
                            className="btn btn-primary"
                            disabled={connectingHubId === hub.id}
                            onClick={() => void handleConnectHub(hub.id, "remote")}
                          >
                            {connectingHubId === hub.id ? "Connecting…" : "Open"}
                            <ArrowRight size={13} />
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
                            Enter a one-time pairing code or Hub bearer token to mount this machine
                            on <strong>{hub.label}</strong>:
                          </div>
                          <div className="join-auth-row">
                            <input
                              className="input"
                              type="text"
                              placeholder="Pairing code (e.g. ABCD-EFGH-IJKL)"
                              value={nodePairingCode}
                              onChange={(e) => setNodePairingCode(e.target.value)}
                            />
                            <input
                              className="input"
                              type="password"
                              placeholder="Or Hub bearer token"
                              value={nodeHubToken}
                              onChange={(e) => setNodeHubToken(e.target.value)}
                            />
                            <button
                              type="button"
                              className="btn btn-primary"
                              disabled={
                                nodeJoinBusy || (!nodePairingCode.trim() && !nodeHubToken.trim())
                              }
                              onClick={() => void handleEnableLocalNode(hub.id)}
                            >
                              {nodeJoinBusy ? "Joining…" : "Join"}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="empty-hint">No remote Hubs saved yet.</div>
            )}
          </section>

          {/* Hairline Ledger Section: Preferences */}
          <section className="ledger-section">
            <div className="section-heading">
              <h2>Preferences</h2>
            </div>

            <div className="pref-ledger">
              <div className="pref-row">
                <span className="pref-label">Default external editor</span>
                <DesktopSelect
                  ariaLabel="Default external editor"
                  value={prefsState.preferredEditor}
                  options={EDITOR_OPTIONS}
                  onChange={(next) => {
                    void useDesktopPrefs.actions.updatePrefs({ preferredEditor: next });
                  }}
                />
              </div>

              <div className="pref-row">
                <span className="pref-label">Hide to system tray when closing window</span>
                <DesktopSwitch
                  checked={prefsState.closeToTray}
                  ariaLabel="Hide to system tray when closing window"
                  onChange={(checked) => {
                    void useDesktopPrefs.actions.updatePrefs({ closeToTray: checked });
                  }}
                />
              </div>

              <div className="pref-row">
                <span className="pref-label">Keep local services running on quit</span>
                <DesktopSwitch
                  checked={prefsState.keepLocalServiceOnQuit}
                  ariaLabel="Keep local services running on quit"
                  onChange={(checked) => {
                    void useDesktopPrefs.actions.updatePrefs({ keepLocalServiceOnQuit: checked });
                  }}
                />
              </div>
            </div>

            <div className="launcher-footnote">
              <span>
                Quick toggle{" "}
                <kbd className="kbd">
                  {formatShortcutDisplay(runtimeState.globalShortcut, adminApi?.platform)}
                </kbd>
              </span>
              <span>OS Keychain {runtimeState.keychainAvailable ? "active" : "unavailable"}</span>
            </div>

            {runtimeState.trustedCerts.length > 0 && (
              <div className="hub-list">
                {runtimeState.trustedCerts.map((cert) => (
                  <div className="hub-item" key={cert.origin}>
                    <div className="hub-item-info">
                      <span className="hub-item-name">Trusted certificate · {cert.origin}</span>
                      <span className="hub-item-url">{cert.fingerprint}</span>
                    </div>
                    <button
                      type="button"
                      className="btn btn-danger"
                      onClick={() => void adminApi?.revokeCertificate(cert.origin)}
                    >
                      Revoke
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>
        </main>
      </div>
    </div>
  );
}
