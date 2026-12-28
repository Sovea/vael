import { formatDateTime, type RuntimeLocale } from "@vael/i18n";
import { useLocale } from "@vael/i18n/react";
import {
  BRAND,
  defaultHubUrl,
  type HubDrainStatus,
  type HubTlsStatus,
  isNewerVersion,
} from "@vael/shared";
import {
  ArrowRight,
  ArrowUpCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  LockOpen,
  LogOut,
  Power,
  RefreshCw,
  Server,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { getSavedAuthToken, vaelApi } from "../../api/client.js";
import { useVaelStore } from "../../store/vael-store.js";
import generalStyles from "../../styles/general.module.css";
import styles from "../../styles/settings-shell.module.css";
import ui from "../../styles/ui.module.css";
import { AlertDialog, Button } from "../../ui/index.js";
import {
  SettingsPage,
  SettingsRowStack,
  SettingsSection,
  SettingsSheet,
  useSettingHighlight,
} from "./SettingsLayout.js";

function strategyLabel(strategy: "npm" | "pnpm" | "manual"): string {
  if (strategy === "npm") return "npm global";
  if (strategy === "pnpm") return "pnpm global";
  return "Source / manual";
}

function formatCheckedAt(ts: number | null, locale: RuntimeLocale): string {
  if (!ts) return "Not checked yet";
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 45) return "Just now";
  if (diffSec < 3600) {
    const mins = Math.round(diffSec / 60);
    return `${mins} min${mins === 1 ? "" : "s"} ago`;
  }
  if (diffSec < 86400) {
    const hrs = Math.round(diffSec / 3600);
    return `${hrs} hr${hrs === 1 ? "" : "s"} ago`;
  }
  return formatDateTime(ts, locale, "short");
}

function isLoopbackHost(): boolean {
  if (typeof window === "undefined") return true;
  const host = window.location.hostname;
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

export function SystemSecuritySettings() {
  const locale = useLocale();
  const nodes = useVaelStore((s) => s.nodes);
  const openSettings = useVaelStore((s) => s.openSettings);
  const systemUpdate = useVaelStore((s) => s.systemUpdate);
  const serverVersion = useVaelStore((s) => s.serverVersion);
  const refreshSystemUpdate = useVaelStore((s) => s.refreshSystemUpdate);
  const checkSystemUpdate = useVaelStore((s) => s.checkSystemUpdate);
  const hubAuthRequired = useVaelStore((s) => s.hubAuthRequired);
  const verifyAndSaveHubToken = useVaelStore((s) => s.verifyAndSaveHubToken);
  const signOutHub = useVaelStore((s) => s.signOutHub);
  const highlightedId = useSettingHighlight();

  // Server & Updates state
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updatingServer, setUpdatingServer] = useState(false);
  const [drainStatus, setDrainStatus] = useState<HubDrainStatus | null>(null);
  const [drainBusy, setDrainBusy] = useState(false);
  const [confirmRestartOpen, setConfirmRestartOpen] = useState(false);
  const [updateNotice, setUpdateNotice] = useState<{
    kind: "ok" | "error" | "info";
    text: string;
  } | null>(null);

  // Hub Auth state
  const [editingHubToken, setEditingHubToken] = useState(false);
  const [hubTokenDraft, setHubTokenDraft] = useState("");
  const [hubTokenRevealed, setHubTokenRevealed] = useState(false);
  const [savingHubToken, setSavingHubToken] = useState(false);
  const [hubAuthNotice, setHubAuthNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(
    null,
  );

  // Native HTTPS & TLS state
  const [tlsStatus, setTlsStatus] = useState<HubTlsStatus | null>(null);
  const [reloadingTls, setReloadingTls] = useState(false);
  const [tlsNotice, setTlsNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [copiedTlsCmd, setCopiedTlsCmd] = useState(false);
  const [showTlsCli, setShowTlsCli] = useState(() => !isLoopbackHost());

  const loadTlsStatus = useCallback(async () => {
    try {
      const { tls } = await vaelApi.getSystemTls();
      setTlsStatus(tls);
    } catch {
      // Ignore if older hub does not expose /api/system/tls yet
    }
  }, []);

  const loadDrainStatus = useCallback(async () => {
    try {
      const { drain } = await vaelApi.getSystemDrain();
      setDrainStatus(drain);
    } catch {
      // Ignore on older hubs
    }
  }, []);

  useEffect(() => {
    void loadTlsStatus();
    void loadDrainStatus();
    if (!systemUpdate) {
      void refreshSystemUpdate();
    }
  }, [loadTlsStatus, loadDrainStatus, refreshSystemUpdate, systemUpdate]);

  useEffect(() => {
    if (!drainStatus?.draining) return;
    const timer = window.setInterval(() => {
      void loadDrainStatus();
    }, 2_500);
    return () => window.clearInterval(timer);
  }, [drainStatus?.draining, loadDrainStatus]);

  const fleetVersionSummary = useMemo(() => {
    const current = systemUpdate?.currentVersion ?? serverVersion;
    const latest = systemUpdate?.latestVersion ?? null;
    const desired = latest && isNewerVersion(latest, current) ? latest : current;
    let incompatible = 0;
    let outdated = 0;
    for (const node of nodes) {
      const isLocal = node.transport === "in_process" || node.connectionMode === "in_process";
      if (isLocal) continue;
      if (node.status === "incompatible") {
        incompatible += 1;
      } else if (node.appVersion && isNewerVersion(desired, node.appVersion)) {
        outdated += 1;
      }
    }
    return { incompatible, outdated, total: incompatible + outdated };
  }, [nodes, serverVersion, systemUpdate]);

  async function handleCheckUpdates() {
    setCheckingUpdate(true);
    setUpdateNotice(null);
    try {
      const updated = await checkSystemUpdate();
      if (!updated) {
        setUpdateNotice({
          kind: "error",
          text: "Could not reach the configured package registry.",
        });
        return;
      }
      if (updated.error) {
        setUpdateNotice({ kind: "error", text: updated.error });
        return;
      }
      if (updated.updateAvailable && updated.latestVersion) {
        setUpdateNotice({
          kind: "info",
          text: `Version v${updated.latestVersion} is available on ${updated.registryUrl}.`,
        });
      } else if (updated.latestVersion) {
        setUpdateNotice({
          kind: "ok",
          text: `Server is up to date (v${updated.currentVersion}).`,
        });
      } else {
        setUpdateNotice({
          kind: "info",
          text: `Running v${updated.currentVersion} (${strategyLabel(updated.updateStrategy)}). No published release found on ${updated.registryUrl}.`,
        });
      }
    } finally {
      setCheckingUpdate(false);
    }
  }

  async function handleApplyServerUpdate() {
    setUpdatingServer(true);
    setUpdateNotice(null);
    try {
      const { result, drain } = await vaelApi.applyHubUpdate({
        targetVersion: systemUpdate?.latestVersion ?? "latest",
        waitForIdle: true,
      });
      if (drain) {
        setDrainStatus(drain);
      }
      setUpdateNotice({
        kind: result.ok ? "ok" : "error",
        text: result.message,
      });
      if (result.ok) {
        void refreshSystemUpdate();
        void loadDrainStatus();
      }
    } catch (err) {
      setUpdateNotice({
        kind: "error",
        text: err instanceof Error ? err.message : "Failed to start server update.",
      });
    } finally {
      setUpdatingServer(false);
    }
  }

  async function handleScheduleRestart() {
    setDrainBusy(true);
    setUpdateNotice(null);
    try {
      const { drain } = await vaelApi.scheduleHubDrainRestart({ waitForIdle: true });
      setDrainStatus(drain);
      setConfirmRestartOpen(false);
      setUpdateNotice({
        kind: "info",
        text:
          drain.activeRuns > 0
            ? `Restart scheduled — waiting for ${drain.activeRuns} active run${drain.activeRuns === 1 ? "" : "s"} to finish.`
            : "Server is idle and restarting now…",
      });
    } catch (err) {
      setUpdateNotice({
        kind: "error",
        text: err instanceof Error ? err.message : "Could not schedule server restart.",
      });
    } finally {
      setDrainBusy(false);
    }
  }

  async function handleCancelScheduledRestart() {
    setDrainBusy(true);
    try {
      const { drain } = await vaelApi.cancelHubDrainRestart();
      setDrainStatus(drain);
      setUpdateNotice({
        kind: "ok",
        text: "Scheduled restart cancelled. Hub is accepting new runs again.",
      });
    } catch (err) {
      setUpdateNotice({
        kind: "error",
        text: err instanceof Error ? err.message : "Failed to cancel scheduled restart.",
      });
    } finally {
      setDrainBusy(false);
    }
  }

  async function handleReloadTls() {
    setReloadingTls(true);
    setTlsNotice(null);
    try {
      const { tls } = await vaelApi.reloadSystemTls();
      setTlsStatus(tls);
      setTlsNotice({
        kind: "ok",
        text: "Reloaded TLS certificate from disk without dropping active connections.",
      });
    } catch (err) {
      void loadTlsStatus();
      setTlsNotice({
        kind: "error",
        text:
          err instanceof Error
            ? `Certificate reload failed (active certificate unchanged): ${err.message}`
            : "Certificate reload failed; active certificate unchanged.",
      });
    } finally {
      setReloadingTls(false);
    }
  }

  const tlsEnableCommand = `${BRAND.cli} daemon start --host 0.0.0.0 --tls-cert /path/to/fullchain.pem --tls-key /path/to/privkey.pem`;

  async function handleCopyTlsCommand() {
    try {
      await navigator.clipboard.writeText(tlsEnableCommand);
      setCopiedTlsCmd(true);
      window.setTimeout(() => setCopiedTlsCmd(false), 1800);
    } catch {
      // Ignore clipboard permission errors
    }
  }

  async function handleSaveHubToken(e: React.FormEvent) {
    e.preventDefault();
    setSavingHubToken(true);
    setHubAuthNotice(null);
    const res = await verifyAndSaveHubToken(hubTokenDraft);
    if (res.ok) {
      setHubTokenDraft("");
      setEditingHubToken(false);
      setHubAuthNotice({ kind: "ok", text: "Hub token verified and saved in this browser." });
    } else {
      setHubAuthNotice({ kind: "error", text: res.error ?? "Token rejected by hub." });
    }
    setSavingHubToken(false);
  }

  const hubOrigin = typeof window !== "undefined" ? window.location.origin : defaultHubUrl();
  const hasSavedToken = Boolean(getSavedAuthToken());
  const displayVersion = systemUpdate?.currentVersion ?? serverVersion ?? "0.1.0";
  const canSelfUpdateServer = Boolean(
    systemUpdate?.updateAvailable &&
      systemUpdate.latestVersion &&
      systemUpdate.updateStrategy !== "manual",
  );

  // TLS derived state
  const isBrowserHttps = typeof window !== "undefined" && window.location.protocol === "https:";
  const nativeTls = tlsStatus?.enabled === true;
  const certExpired = nativeTls && tlsStatus.expired;
  const certExpiringSoon = nativeTls && !certExpired && tlsStatus.expiringSoon;
  const tlsBadgeTone = certExpired
    ? "failed"
    : certExpiringSoon
      ? "decision"
      : nativeTls || isBrowserHttps
        ? "review"
        : "decision";
  const tlsBadgeLabel = certExpired
    ? "Expired"
    : certExpiringSoon
      ? "Expiring soon"
      : nativeTls
        ? "Native HTTPS"
        : isBrowserHttps
          ? "HTTPS via proxy"
          : "HTTP only";

  const validityPct = (() => {
    if (!nativeTls) return 0;
    if (certExpired) return 100;
    const fromMs = tlsStatus.validFrom ? Date.parse(tlsStatus.validFrom) : Number.NaN;
    const toMs = tlsStatus.validTo ? Date.parse(tlsStatus.validTo) : Number.NaN;
    if (Number.isFinite(fromMs) && Number.isFinite(toMs) && toMs > fromMs) {
      const remaining = Math.max(0, toMs - Date.now());
      return Math.max(4, Math.min(100, Math.round((remaining / (toMs - fromMs)) * 100)));
    }
    if (tlsStatus.daysRemaining !== null) {
      return Math.max(4, Math.min(100, Math.round((tlsStatus.daysRemaining / 90) * 100)));
    }
    return 100;
  })();
  const validityTone = certExpired ? "error" : certExpiringSoon ? "warn" : "ok";
  const validUntilDate = tlsStatus?.validTo ? tlsStatus.validTo.slice(0, 10) : "—";
  const validUntilText = certExpired
    ? `${validUntilDate} (expired)`
    : tlsStatus?.daysRemaining !== null && tlsStatus?.daysRemaining !== undefined
      ? `${validUntilDate} (${tlsStatus.daysRemaining}d left)`
      : validUntilDate;
  const sanSummary =
    tlsStatus && tlsStatus.sans.length > 0
      ? tlsStatus.sans.join(", ")
      : (tlsStatus?.subject ?? "—");

  return (
    <SettingsPage
      title="System & Security"
      subtitle="Control-plane version, software updates, bearer token authentication, and TLS certificates."
      scopeLabel="Control plane"
    >
      <SettingsSection title="Server & Updates">
        <div
          className={generalStyles.serverPanel}
          data-setting-id="system-updates"
          data-highlighted={highlightedId === "system-updates" ? "true" : undefined}
          data-update-available={systemUpdate?.updateAvailable ? "true" : "false"}
        >
          <div className={generalStyles.serverTopRow}>
            <div className={generalStyles.serverIdentity}>
              <div className={generalStyles.versionHeadline}>
                <Server size={15} color="var(--text-muted)" />
                <span className={generalStyles.versionPrimary}>
                  {BRAND.name} Server <span className="mono">v{displayVersion}</span>
                </span>
                <span className={`${generalStyles.protocolTag} mono`}>
                  Protocol v{systemUpdate?.protocolVersion ?? 1}
                </span>
                {systemUpdate && (
                  <span className={ui.badge} data-tone="closed">
                    {strategyLabel(systemUpdate.updateStrategy)}
                  </span>
                )}
                {systemUpdate?.updateAvailable && systemUpdate.latestVersion && (
                  <span className={generalStyles.updateReadyTag}>
                    v{systemUpdate.latestVersion} available
                  </span>
                )}
              </div>
              <span className={generalStyles.rowDesc}>
                {systemUpdate?.updateStrategy === "manual"
                  ? "Running from a local or source checkout. Automatic background checks are paused; you can still check manually."
                  : "Updates resolve from the configured package registry and apply cleanly without interrupting active runs."}
              </span>
            </div>

            <div className={generalStyles.serverActions}>
              {canSelfUpdateServer && systemUpdate && (
                <Button
                  variant="primary"
                  size="sm"
                  disabled={updatingServer || systemUpdate.updating}
                  onClick={() => void handleApplyServerUpdate()}
                >
                  <ArrowUpCircle size={14} />
                  {updatingServer || systemUpdate.updating ? "Updating…" : "Update server"}
                </Button>
              )}
              {drainStatus?.draining ? (
                <Button
                  variant="danger"
                  size="sm"
                  disabled={drainBusy}
                  onClick={() => void handleCancelScheduledRestart()}
                >
                  <X size={13} />
                  Cancel restart
                </Button>
              ) : (
                <Button
                  variant="default"
                  size="sm"
                  disabled={drainBusy || updatingServer}
                  onClick={() => {
                    void loadDrainStatus();
                    setConfirmRestartOpen(true);
                  }}
                  title="Stop accepting new runs and restart cleanly once all active turns finish"
                >
                  <Power size={13} />
                  Restart when idle
                </Button>
              )}
              <Button
                variant="default"
                size="sm"
                disabled={checkingUpdate || updatingServer}
                onClick={() => void handleCheckUpdates()}
              >
                <RefreshCw size={13} />
                {checkingUpdate ? "Checking…" : "Check for updates"}
              </Button>
            </div>
          </div>

          {systemUpdate && (
            <div className={generalStyles.metaGrid}>
              <div className={generalStyles.metaCell}>
                <span className={generalStyles.metaLabel}>Package</span>
                <span
                  className={`${generalStyles.metaValue} mono`}
                  title={systemUpdate.packageName}
                >
                  {systemUpdate.packageName}
                </span>
              </div>
              <div className={generalStyles.metaCell}>
                <span className={generalStyles.metaLabel}>Registry</span>
                <span
                  className={`${generalStyles.metaValue} mono`}
                  title={systemUpdate.registryUrl}
                >
                  {systemUpdate.registryUrl}
                </span>
              </div>
              <div className={generalStyles.metaCell}>
                <span className={generalStyles.metaLabel}>Web build</span>
                <span className={`${generalStyles.metaValue} mono`}>
                  {systemUpdate.webBuildHash}
                </span>
              </div>
              <div className={generalStyles.metaCell}>
                <span className={generalStyles.metaLabel}>Last checked</span>
                <span className={generalStyles.metaValue}>
                  {formatCheckedAt(systemUpdate.checkedAt, locale)}
                </span>
              </div>
            </div>
          )}

          {systemUpdate?.updateAvailable &&
            systemUpdate.latestVersion &&
            systemUpdate.updateStrategy === "manual" && (
              <span className={generalStyles.noticeLine} data-kind="warn">
                Version <span className="mono">v{systemUpdate.latestVersion}</span> is available on{" "}
                <span className="mono">{systemUpdate.registryUrl}</span>. Pull and rebuild this
                source checkout (for example <span className="mono">pnpm upgrade:local</span>) or
                switch to a global npm install for one-click updates.
              </span>
            )}

          {drainStatus?.draining && (
            <span className={generalStyles.noticeLine} data-kind="warn">
              Hub is draining for a scheduled{" "}
              {drainStatus.pendingRestart?.reason === "update" ? "update" : "restart"} (
              {drainStatus.activeRuns} active run{drainStatus.activeRuns === 1 ? "" : "s"}{" "}
              remaining). New turns are paused until idle.
            </span>
          )}

          {updateNotice && (
            <span className={generalStyles.noticeLine} data-kind={updateNotice.kind}>
              {updateNotice.text}
            </span>
          )}

          {!updateNotice && systemUpdate?.error && (
            <span className={generalStyles.noticeLine} data-kind="error">
              Last update check failed: {systemUpdate.error}
            </span>
          )}

          {fleetVersionSummary.total > 0 && (
            <div className={generalStyles.fleetCallout}>
              <span className={generalStyles.fleetCalloutText}>
                {fleetVersionSummary.incompatible > 0 ? (
                  <>
                    <strong>
                      {fleetVersionSummary.incompatible} remote{" "}
                      {fleetVersionSummary.incompatible === 1 ? "machine has" : "machines have"} an
                      incompatible protocol
                    </strong>
                    {fleetVersionSummary.outdated > 0
                      ? ` and ${fleetVersionSummary.outdated} running an older version.`
                      : "."}
                  </>
                ) : (
                  <>
                    {fleetVersionSummary.outdated} remote{" "}
                    {fleetVersionSummary.outdated === 1 ? "machine is" : "machines are"} running an
                    older {BRAND.name} version.
                  </>
                )}
              </span>
              <Button variant="ghost" size="sm" onClick={() => openSettings("nodes")}>
                Review in Machines <ArrowRight size={12} />
              </Button>
            </div>
          )}
        </div>
      </SettingsSection>

      <SettingsSection title="Access & Transport">
        <SettingsSheet>
          <SettingsRowStack
            settingId="system-hub-auth"
            highlightedId={highlightedId}
            icon={<KeyRound size={14} />}
            title="Hub authentication"
            badge={
              <span className={ui.badge} data-tone={hubAuthRequired ? "review" : "closed"}>
                {hubAuthRequired ? "Token protected" : "Local open"}
              </span>
            }
            description={
              <>
                Connected to <span className="mono">{hubOrigin}</span>.{" "}
                {hubAuthRequired
                  ? "This browser holds a verified bearer token stored locally."
                  : "Bound to a local loopback interface with authentication off."}
              </>
            }
            headerAction={
              <>
                <Button
                  variant="default"
                  size="sm"
                  onClick={() => {
                    setEditingHubToken((v) => !v);
                    setHubAuthNotice(null);
                  }}
                >
                  {editingHubToken ? "Cancel" : "Update token"}
                </Button>
                {(hubAuthRequired || hasSavedToken) && (
                  <Button variant="default" size="sm" onClick={() => signOutHub()}>
                    <LogOut size={13} />
                    {hubAuthRequired ? "Sign out" : "Clear token"}
                  </Button>
                )}
              </>
            }
          >
            {editingHubToken && (
              <form onSubmit={handleSaveHubToken} className={styles.inlineFormRow}>
                <div className={styles.tokenInputWrap}>
                  <input
                    className={`${ui.input} mono ${generalStyles.tokenMaskedInput}`}
                    style={{ paddingRight: 34 }}
                    type="text"
                    data-masked={hubTokenRevealed ? "false" : "true"}
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    data-1p-ignore="true"
                    data-lpignore="true"
                    data-bwignore="true"
                    placeholder={`Paste new bearer token (${BRAND.tokenPrefix}...)`}
                    value={hubTokenDraft}
                    onChange={(e) => setHubTokenDraft(e.target.value)}
                  />
                  <button
                    type="button"
                    aria-label={hubTokenRevealed ? "Hide token" : "Show token"}
                    className={styles.tokenRevealBtn}
                    onClick={() => setHubTokenRevealed((v) => !v)}
                  >
                    {hubTokenRevealed ? <EyeOff size={13} /> : <Eye size={13} />}
                  </button>
                </div>
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  disabled={savingHubToken || !hubTokenDraft.trim()}
                >
                  <Check size={13} /> {savingHubToken ? "Verifying…" : "Verify and save"}
                </Button>
              </form>
            )}

            {hubAuthNotice && (
              <span className={generalStyles.noticeLine} data-kind={hubAuthNotice.kind}>
                {hubAuthNotice.text}
              </span>
            )}
          </SettingsRowStack>

          <SettingsRowStack
            settingId="system-tls"
            highlightedId={highlightedId}
            icon={nativeTls || isBrowserHttps ? <Lock size={14} /> : <LockOpen size={14} />}
            title="HTTPS & TLS"
            badge={
              <span className={ui.badge} data-tone={tlsBadgeTone}>
                {tlsBadgeLabel}
              </span>
            }
            description={
              nativeTls
                ? "Serving HTTPS and WSS natively from the hub. Certificate paths are managed via CLI and daemon.json."
                : isBrowserHttps
                  ? `Encrypted by your upstream reverse proxy or tunnel. ${BRAND.daemonBin} listens on plain HTTP locally.`
                  : "Serving plain HTTP. On LAN hosts, PWA install and Web Push require HTTPS via native TLS or a reverse proxy."
            }
            headerAction={
              nativeTls ? (
                <Button
                  variant="default"
                  size="sm"
                  disabled={reloadingTls}
                  onClick={() => void handleReloadTls()}
                >
                  <RefreshCw size={13} />
                  {reloadingTls ? "Reloading…" : "Reload cert"}
                </Button>
              ) : undefined
            }
          >
            {nativeTls && tlsStatus && (
              <div
                className={generalStyles.certStrip}
                data-state={certExpired ? "error" : certExpiringSoon ? "warn" : "ok"}
              >
                <div className={generalStyles.certGrid}>
                  <div className={generalStyles.certCell}>
                    <span className={generalStyles.certLabel}>Domains / SANs</span>
                    <span className={`${generalStyles.certVal} mono`} title={sanSummary}>
                      {sanSummary}
                    </span>
                  </div>
                  <div className={generalStyles.certCell}>
                    <span className={generalStyles.certLabel}>Issuer</span>
                    <span
                      className={generalStyles.certVal}
                      title={tlsStatus.issuer ?? "Unknown issuer"}
                    >
                      {tlsStatus.issuer ?? "Unknown"}
                    </span>
                  </div>
                  <div className={generalStyles.certCell}>
                    <span className={generalStyles.certLabel}>Valid until</span>
                    <span
                      className={`${generalStyles.certVal} mono`}
                      data-tone={validityTone}
                      title={tlsStatus.validTo ?? undefined}
                    >
                      {validUntilText}
                    </span>
                  </div>
                  <div className={generalStyles.certCell}>
                    <span className={generalStyles.certLabel}>Auto-reload</span>
                    <span className={generalStyles.certVal}>
                      {tlsStatus.watching
                        ? `Watching (${formatCheckedAt(tlsStatus.reloadedAt, locale)})`
                        : `Manual (${formatCheckedAt(tlsStatus.reloadedAt, locale)})`}
                    </span>
                  </div>
                </div>
                <div className={generalStyles.certValidityTrack}>
                  <div
                    className={generalStyles.certValidityFill}
                    data-tone={validityTone}
                    style={{ width: `${validityPct}%` }}
                  />
                </div>
              </div>
            )}

            {!nativeTls && !isBrowserHttps && (
              <>
                <button
                  type="button"
                  className={styles.disclosureBtn}
                  aria-expanded={showTlsCli}
                  onClick={() => setShowTlsCli((v) => !v)}
                >
                  {showTlsCli ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  <span>
                    {showTlsCli ? "Hide CLI TLS setup command" : "Configure native TLS via CLI"}
                  </span>
                </button>

                {showTlsCli && (
                  <div className={generalStyles.cliStrip}>
                    <span className={generalStyles.cliHint}>
                      Start the hub with your PEM certificate and private key on the host machine
                      (private keys are never uploaded through the browser):
                    </span>
                    <div className={generalStyles.cmdRow}>
                      <code className={`${generalStyles.cmdCode} mono`}>{tlsEnableCommand}</code>
                      <Button variant="ghost" size="sm" onClick={() => void handleCopyTlsCommand()}>
                        {copiedTlsCmd ? <Check size={12} /> : <Copy size={12} />}
                        {copiedTlsCmd ? "Copied" : "Copy"}
                      </Button>
                    </div>
                  </div>
                )}
              </>
            )}

            {certExpired && !tlsNotice && (
              <span className={generalStyles.noticeLine} data-kind="error">
                The active TLS certificate has expired. Renew the PEM files on the hub host and
                click Reload cert (or send SIGHUP to {BRAND.daemonBin}).
              </span>
            )}

            {certExpiringSoon && !tlsNotice && (
              <span className={generalStyles.noticeLine} data-kind="warn">
                Certificate expires in {tlsStatus?.daysRemaining} day
                {tlsStatus?.daysRemaining === 1 ? "" : "s"}. Renew the PEM files on the hub host;{" "}
                {BRAND.daemonBin} reloads automatically when watched files change.
              </span>
            )}

            {tlsNotice && (
              <span className={generalStyles.noticeLine} data-kind={tlsNotice.kind}>
                {tlsNotice.text}
              </span>
            )}

            {!tlsNotice && tlsStatus?.lastReloadError && (
              <span className={generalStyles.noticeLine} data-kind="error">
                Last automatic reload failed (active certificate unchanged):{" "}
                {tlsStatus.lastReloadError}
              </span>
            )}
          </SettingsRowStack>
        </SettingsSheet>
      </SettingsSection>
      <AlertDialog
        open={confirmRestartOpen}
        onOpenChange={(next) => {
          if (!drainBusy) setConfirmRestartOpen(next);
        }}
        title="Restart server when idle?"
        description={
          (drainStatus?.activeRuns ?? 0) > 0
            ? `${drainStatus?.activeRuns} active run${drainStatus?.activeRuns === 1 ? "" : "s"} in progress. New turns will pause until they finish, then the server will restart cleanly.`
            : "No runs are active right now. The server will restart immediately and briefly disconnect active browser tabs."
        }
        confirmLabel={(drainStatus?.activeRuns ?? 0) > 0 ? "Schedule restart" : "Restart now"}
        busy={drainBusy}
        busyLabel="Scheduling…"
        onConfirm={() => void handleScheduleRestart()}
      />
    </SettingsPage>
  );
}
