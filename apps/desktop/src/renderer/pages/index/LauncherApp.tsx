import {
  ArrowRight,
  ArrowRightLeft,
  ArrowUpCircle,
  Cpu,
  Download,
  ExternalLink,
  Globe,
  KeyRound,
  Laptop,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Square,
  Trash2,
} from "lucide-react";
import { type FormEvent, useState } from "react";
import type {
  DesktopRoleSummary,
  HubProbeResult,
  MigrateHubToRemoteResult,
} from "../../../common/types.js";
import {
  getDesktopAdminApi,
  useDesktopHubs,
  useDesktopPrefs,
  useDesktopRuntime,
} from "../../stores/desktop-stores.js";

function AstralVeilMark() {
  return (
    <svg width="16" height="16" viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <rect width="64" height="64" rx="16" fill="#171824" />
      <path d="M16 18L30 48L24 48L10 18Z" fill="#E8E9FF" />
      <path d="M48 18L34 48L40 48L54 18Z" fill="#8287F7" />
    </svg>
  );
}

const ROLE_LABELS: Readonly<Record<DesktopRoleSummary, string>> = {
  "all-in-one": "All-in-One · Hub + Local Node",
  "panel-node": "Panel + Local Node",
  "panel-server": "Panel + Hub Only",
  "panel-only": "Panel Only",
};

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
  const [formError, setFormError] = useState<string | null>(null);
  const [upgradeNotice, setUpgradeNotice] = useState<string | null>(null);
  const [connectingHubId, setConnectingHubId] = useState<string | null>(null);

  // Remote Hub -> Mount This Machine as Node inline pairing prompt
  const [nodeJoinHubId, setNodeJoinHubId] = useState<string | null>(null);
  const [nodePairingCode, setNodePairingCode] = useState("");
  const [nodeHubToken, setNodeHubToken] = useState("");
  const [nodeJoinBusy, setNodeJoinBusy] = useState(false);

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

  const handleProbeLocal = async () => {
    if (!adminApi) return;
    setFormError(null);
    await adminApi.probeLocalHub();
  };

  const handleStartLocalHub = async () => {
    if (!adminApi) return;
    setFormError(null);
    try {
      await adminApi.startLocalHub({ includeLocalNode: !hubOnlyStart });
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleStopLocalHub = async () => {
    if (!adminApi) return;
    setFormError(null);
    try {
      await adminApi.stopLocalHub();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleUpgradeLocalService = async () => {
    if (!adminApi) return;
    setFormError(null);
    setUpgradeNotice(null);
    try {
      const result = await adminApi.upgradeLocalService();
      if (result.ok) {
        setUpgradeNotice(result.message);
      } else {
        setFormError(result.message);
      }
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleConnectHub = async (hubId: string) => {
    if (!adminApi) return;
    setFormError(null);
    setConnectingHubId(hubId);
    try {
      await adminApi.connectHub(hubId);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setConnectingHubId(null);
    }
  };

  const handleEnableLocalNode = async (hubId: string) => {
    if (!adminApi) return;
    setNodeJoinBusy(true);
    setFormError(null);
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
      setFormError(message);
      setNodeJoinHubId(hubId);
    } finally {
      setNodeJoinBusy(false);
    }
  };

  const handleDisableLocalNode = async () => {
    if (!adminApi) return;
    setFormError(null);
    try {
      await adminApi.disableLocalNode();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleProbeRemote = async () => {
    if (!adminApi || !hubUrlInput.trim()) return;
    setFormBusy(true);
    setFormError(null);
    try {
      const result = await adminApi.probeHub(hubUrlInput.trim());
      setProbePreview(result);
      if (!result.reachable && result.error) {
        setFormError(result.error);
      }
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setFormBusy(false);
    }
  };

  const handleAddAndConnect = async (event: FormEvent) => {
    event.preventDefault();
    if (!adminApi || !hubUrlInput.trim()) return;
    setFormBusy(true);
    setFormError(null);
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
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setFormBusy(false);
    }
  };

  const handleRemoveHub = async (hubId: string) => {
    if (!adminApi) return;
    setFormError(null);
    try {
      await adminApi.removeHub(hubId);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleExportLocalHub = async () => {
    if (!adminApi) return;
    setMigrationBusy(true);
    setFormError(null);
    setMigrationNotice(null);
    try {
      const res = await adminApi.exportLocalHubBundle();
      if (!res.canceled && res.savedPath) {
        setMigrationNotice(
          `Saved ${(res.bytes / 1024).toFixed(1)} KB bundle to ${res.savedPath}${res.sourceNodeId ? ` (preserved nodeId: ${res.sourceNodeId})` : ""}.`,
        );
      }
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setMigrationBusy(false);
    }
  };

  const handleMigrateToRemote = async () => {
    if (!adminApi) return;
    const targetId = migrationTargetHubId || remoteHubs[0]?.id || "";
    if (!targetId) return;
    setMigrationBusy(true);
    setFormError(null);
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
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setMigrationBusy(false);
    }
  };

  return (
    <div className="launcher-shell">
      <header className="launcher-titlebar" data-platform={adminApi?.platform ?? "unknown"}>
        <div className="launcher-brand">
          <AstralVeilMark />
          <span>{adminApi?.brandName ?? "Vael"} Desktop</span>
          <span className="role-pill">{ROLE_LABELS[runtimeState.roleSummary]}</span>
        </div>
        <span className="launcher-meta">
          v{adminApi?.appVersion ?? "0.1.0"} · {adminApi?.platform ?? "browser"}
        </span>
      </header>

      <main className="launcher-main">
        <div className="launcher-header">
          <h1>Connect to a Hub</h1>
          <p>
            Start or attach to a local Vael Hub on this machine, or connect to a remote Hub across
            your LAN, Tailscale, or VPS — with optional local execution node registration.
          </p>
        </div>

        {runtimeState.pendingCert && (
          <section className="panel" data-alert="cert">
            <div className="panel-header">
              <div className="panel-title">
                <ShieldAlert size={15} />
                <span>
                  {runtimeState.pendingCert.mismatch
                    ? "Certificate Fingerprint Changed — Verify Before Trusting"
                    : "Untrusted Self-Signed HTTPS Certificate"}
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
                  Trust Fingerprint &amp; Connect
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
                  Previous pinned:{" "}
                  <span className="mono">{runtimeState.pendingCert.previousFingerprint}</span>
                </div>
              )}
            </div>
          </section>
        )}

        <section className="panel">
          <div className="panel-header">
            <div className="panel-title">
              <Laptop size={15} />
              <span>This Machine (Local Hub)</span>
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
                {runtimeState.localHubStatus === "probing" ? "Checking…" : "Re-check"}
              </button>

              {runtimeState.localHubStatus === "managed" && (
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

              {localHubRunning && localHub ? (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={
                    !adminApi ||
                    runtimeState.localHubIncompatible ||
                    connectingHubId === localHub.id
                  }
                  onClick={() => void handleConnectHub(localHub.id)}
                >
                  Open Local Hub
                  <ArrowRight size={13} />
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!adminApi || !runtimeState.sidecarAvailable || localHubBusy}
                  onClick={() => void handleStartLocalHub()}
                >
                  <Play size={12} />
                  {runtimeState.localHubStatus === "starting" ? "Starting…" : "Start Local Hub"}
                </button>
              )}
            </div>
          </div>

          {localHubRunning ? (
            <div className="notice" data-tone="ok">
              {runtimeState.localHubSource === "managed" ? "Managed sidecar" : "Attached"} at{" "}
              <span className="mono">{runtimeState.localHubUrl}</span>
              {runtimeState.localHubVersion ? ` · v${runtimeState.localHubVersion}` : ""}
              {runtimeState.localHubMode ? ` · ${runtimeState.localHubMode}` : ""}
              {runtimeState.localNodeId ? ` · ${runtimeState.localNodeId}` : ""}
            </div>
          ) : (
            <div className="stack-tight">
              <div className="muted">
                No running local daemon on <span className="mono">{runtimeState.localHubUrl}</span>.
                {runtimeState.sidecarAvailable
                  ? " Click Start Local Hub to launch the bundled Node sidecar."
                  : " Start one with `vael up` or stage the sidecar bundle (`pnpm stage:sidecar`)."}
              </div>
              {runtimeState.sidecarAvailable && (
                <label className="inline-check">
                  <input
                    type="checkbox"
                    checked={hubOnlyStart}
                    onChange={(e) => setHubOnlyStart(e.target.checked)}
                  />
                  <span>Start as Hub-only without local execution node (`--no-local-node`)</span>
                </label>
              )}
            </div>
          )}

          {(runtimeState.localHubUpdateAvailable || runtimeState.localHubIncompatible) && (
            <div
              className="notice row-between"
              data-tone={runtimeState.localHubIncompatible ? "error" : "warn"}
            >
              <span>
                {runtimeState.localHubIncompatible
                  ? runtimeState.localHubIncompatibilityReason
                  : `Local service v${runtimeState.localHubVersion ?? "?"} is older than v${runtimeState.bundledVersion ?? "latest"}.`}
              </span>
              <button
                type="button"
                className="btn"
                disabled={!adminApi || runtimeState.upgradingLocalService}
                onClick={() => void handleUpgradeLocalService()}
              >
                <ArrowUpCircle size={13} />
                {runtimeState.upgradingLocalService ? "Updating…" : "Update Service"}
              </button>
            </div>
          )}

          {upgradeNotice && (
            <div className="notice" data-tone="ok">
              {upgradeNotice}
            </div>
          )}
        </section>

        {localHubRunning && (
          <section className="panel">
            <div className="panel-header">
              <div className="panel-title">
                <ArrowRightLeft size={15} />
                <span>Hub Handoff &amp; Backup</span>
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
            <div className="muted">
              Move this machine&apos;s Hub ledger and attachments to an always-on Mac mini or VPS
              without copying local Git repositories or task workspaces.
            </div>
            {remoteHubs.length > 0 && (
              <div className="row">
                <select
                  className="input input-compact"
                  value={migrationTargetHubId || remoteHubs[0]?.id || ""}
                  onChange={(e) => setMigrationTargetHubId(e.target.value)}
                >
                  {remoteHubs.map((hub) => (
                    <option key={hub.id} value={hub.id}>
                      {hub.label} ({hub.url})
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!adminApi || migrationBusy}
                  onClick={() => void handleMigrateToRemote()}
                >
                  <ArrowRightLeft size={13} />
                  {migrationBusy ? "Migrating…" : "Migrate Hub to Target"}
                </button>
              </div>
            )}
            {migrationNotice && (
              <div className="notice" data-tone="ok">
                {migrationNotice}
              </div>
            )}
            {migrationResult && (
              <div className="notice" data-tone={migrationResult.reloaded ? "ok" : "warn"}>
                <div>
                  {migrationResult.reloaded
                    ? "Target Hub hot-reloaded in place — ready immediately."
                    : "Restart the target Hub so it loads the imported database."}{" "}
                  {migrationResult.promotedExistingNode
                    ? "The target machine's existing paired node was promoted seamlessly. "
                    : ""}
                  {migrationResult.autoReattachedNode ? (
                    "This machine has been automatically re-attached as a worker node."
                  ) : (
                    <>
                      Re-attach this machine as a worker node:{" "}
                      <span className="mono">{migrationResult.reattachCommand}</span>
                    </>
                  )}
                </div>
              </div>
            )}
          </section>
        )}

        <section className="panel">
          <div className="panel-header">
            <div className="panel-title">
              <Cpu size={15} />
              <span>Local Execution Node</span>
            </div>
            {runtimeState.localNodeStatus === "managed" && (
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => void handleDisableLocalNode()}
              >
                <Square size={12} />
                Disconnect Node
              </button>
            )}
          </div>

          {runtimeState.localNodeStatus === "embedded_in_server" ? (
            <div className="muted">
              Local execution is already embedded in the active local Hub (
              <span className="mono">{runtimeState.localNodeId ?? "embedded"}</span>). A duplicate
              standalone node is not needed.
            </div>
          ) : runtimeState.localNodeStatus === "managed" ? (
            <div className="notice" data-tone="ok">
              Standalone node <span className="mono">{runtimeState.localNodeId}</span> connected to{" "}
              <span className="mono">{runtimeState.localNodeTargetHubUrl}</span>
            </div>
          ) : (
            <div className="muted">
              Idle. When using a remote Hub (or a Hub-only local server), click{" "}
              <strong>Mount as Node</strong> on any Hub below to execute tasks on this machine.
            </div>
          )}

          {runtimeState.localNodeError && (
            <div className="notice" data-tone="error">
              {runtimeState.localNodeError}
            </div>
          )}
        </section>

        <section className="panel">
          <div className="panel-header">
            <div className="panel-title">
              <Globe size={15} />
              <span>Remote Hubs</span>
            </div>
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
              {probePreview.appVersion ? ` · v${probePreview.appVersion}` : ""}
              {probePreview.mode ? ` · ${probePreview.mode}` : ""}
            </div>
          )}

          {(formError || hubsState.lastError || runtimeState.lastError) && (
            <div className="notice" data-tone="error">
              {formError ?? hubsState.lastError ?? runtimeState.lastError}
            </div>
          )}

          {remoteHubs.length > 0 ? (
            <div className="hub-list">
              {remoteHubs.map((hub) => {
                const isNodeTarget =
                  runtimeState.localNodeStatus === "managed" &&
                  runtimeState.localNodeTargetHubUrl === hub.url;
                const showJoinAuth = nodeJoinHubId === hub.id;
                return (
                  <div className="hub-item-wrap" key={hub.id}>
                    <div className="hub-item">
                      <div className="hub-item-info">
                        <span className="hub-item-name">
                          {hub.label}
                          {hub.hasStoredToken && (
                            <span className="token-badge" title="Bearer token saved in OS Keychain">
                              <KeyRound size={11} />
                              Keychain
                            </span>
                          )}
                        </span>
                        <span className="hub-item-url">
                          {hub.url}
                          {hub.lastVersion ? ` · v${hub.lastVersion}` : ""}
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
                          className="btn"
                          title="Open in new window"
                          onClick={() => void adminApi?.openNewWindow(hub.id)}
                        >
                          <ExternalLink size={13} />
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger"
                          onClick={() => void handleRemoveHub(hub.id)}
                        >
                          <Trash2 size={13} />
                        </button>
                        <button
                          type="button"
                          className="btn btn-primary"
                          disabled={connectingHubId === hub.id}
                          onClick={() => void handleConnectHub(hub.id)}
                        >
                          {connectingHubId === hub.id ? "Connecting…" : "Open"}
                          <ArrowRight size={13} />
                        </button>
                      </div>
                    </div>

                    {showJoinAuth && (
                      <div className="join-auth-box">
                        <div className="muted">
                          Provide a one-time pairing code (or Hub bearer token) to register this
                          machine as a node on <strong>{hub.label}</strong>:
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
                            {nodeJoinBusy ? "Joining…" : "Join as Node"}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="muted">No remote Hubs saved yet.</div>
          )}
        </section>

        <section className="panel">
          <div className="panel-title">Desktop Behavior &amp; Native Tools</div>
          <label className="pref-toggle">
            <span>Default external code editor</span>
            <select
              className="input input-compact"
              value={prefsState.preferredEditor}
              onChange={(e) => {
                void useDesktopPrefs.actions.updatePrefs({ preferredEditor: e.target.value });
              }}
            >
              <option value="vscode">VS Code</option>
              <option value="cursor">Cursor</option>
              <option value="zed">Zed</option>
              <option value="windsurf">Windsurf</option>
            </select>
          </label>
          <label className="pref-toggle">
            <span>Close window hides to system tray instead of quitting</span>
            <input
              type="checkbox"
              checked={prefsState.closeToTray}
              onChange={(e) => {
                void useDesktopPrefs.actions.updatePrefs({ closeToTray: e.target.checked });
              }}
            />
          </label>
          <label className="pref-toggle">
            <span>Keep background local services running when quitting desktop app</span>
            <input
              type="checkbox"
              checked={prefsState.keepLocalServiceOnQuit}
              onChange={(e) => {
                void useDesktopPrefs.actions.updatePrefs({
                  keepLocalServiceOnQuit: e.target.checked,
                });
              }}
            />
          </label>
          <div className="muted">
            Global toggle shortcut:{" "}
            <span className="mono">{runtimeState.globalShortcut ?? "Unavailable"}</span> · OS
            Keychain: {runtimeState.keychainAvailable ? "Active" : "Unavailable"}
          </div>
          {runtimeState.trustedCerts.length > 0 && (
            <div className="hub-list">
              {runtimeState.trustedCerts.map((cert) => (
                <div className="hub-item" key={cert.origin}>
                  <div className="hub-item-info">
                    <span className="hub-item-name">Trusted cert: {cert.origin}</span>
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
  );
}
