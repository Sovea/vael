import { useT } from "@vael/i18n/react";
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
import { copyTextToClipboard } from "../../lib/clipboard.js";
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

function strategyLabel(
  strategy: "npm" | "pnpm" | "manual",
  t: ReturnType<typeof useT>["t"],
): string {
  if (strategy === "npm") return t("settings.system.updates.strategy.npm");
  if (strategy === "pnpm") return t("settings.system.updates.strategy.pnpm");
  return t("settings.system.updates.strategy.manual");
}

function formatCheckedAt(
  ts: number | null,
  t: ReturnType<typeof useT>["t"],
  format: ReturnType<typeof useT>["format"],
): string {
  if (!ts) return t("settings.system.updates.notCheckedYet");
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 45) return t("settings.system.updates.justNow");
  if (diffSec < 3600) {
    return t("settings.system.updates.minsAgo", { count: Math.round(diffSec / 60) });
  }
  if (diffSec < 86400) {
    return t("settings.system.updates.hrsAgo", { count: Math.round(diffSec / 3600) });
  }
  return format.dateTime(ts, "short");
}

function isLoopbackHost(): boolean {
  if (typeof window === "undefined") return true;
  const host = window.location.hostname;
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

export function SystemSecuritySettings() {
  const { t, rich, format } = useT();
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
          text: t("settings.system.updates.registryUnreachable"),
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
          text: t("settings.system.updates.versionAvailableNotice", {
            version: updated.latestVersion,
            registryUrl: updated.registryUrl,
          }),
        });
      } else if (updated.latestVersion) {
        setUpdateNotice({
          kind: "ok",
          text: t("settings.system.updates.upToDateNotice", { version: updated.currentVersion }),
        });
      } else {
        setUpdateNotice({
          kind: "info",
          text: t("settings.system.updates.noReleaseNotice", {
            version: updated.currentVersion,
            strategy: strategyLabel(updated.updateStrategy, t),
            registryUrl: updated.registryUrl,
          }),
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
        text: err instanceof Error ? err.message : t("settings.system.updates.applyError"),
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
            ? t("settings.system.updates.restartScheduledWaiting", { count: drain.activeRuns })
            : t("settings.system.updates.restartingNow"),
      });
    } catch (err) {
      setUpdateNotice({
        kind: "error",
        text:
          err instanceof Error ? err.message : t("settings.system.updates.scheduleRestartError"),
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
        text: t("settings.system.updates.restartCancelled"),
      });
    } catch (err) {
      setUpdateNotice({
        kind: "error",
        text: err instanceof Error ? err.message : t("settings.system.updates.cancelRestartError"),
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
        text: t("settings.system.tls.reloadedNotice"),
      });
    } catch (err) {
      void loadTlsStatus();
      setTlsNotice({
        kind: "error",
        text:
          err instanceof Error
            ? t("settings.system.tls.reloadFailedDetail", { error: err.message })
            : t("settings.system.tls.reloadFailed"),
      });
    } finally {
      setReloadingTls(false);
    }
  }

  const tlsEnableCommand = `${BRAND.cli} daemon start --host 0.0.0.0 --tls-cert /path/to/fullchain.pem --tls-key /path/to/privkey.pem`;

  async function handleCopyTlsCommand() {
    const copied = await copyTextToClipboard(tlsEnableCommand);
    if (!copied) return;
    setCopiedTlsCmd(true);
    window.setTimeout(() => setCopiedTlsCmd(false), 1800);
  }

  async function handleSaveHubToken(e: React.FormEvent) {
    e.preventDefault();
    setSavingHubToken(true);
    setHubAuthNotice(null);
    const res = await verifyAndSaveHubToken(hubTokenDraft);
    if (res.ok) {
      setHubTokenDraft("");
      setEditingHubToken(false);
      setHubAuthNotice({ kind: "ok", text: t("settings.system.auth.savedNotice") });
    } else {
      setHubAuthNotice({
        kind: "error",
        text: res.error ?? t("settings.system.auth.rejectedError"),
      });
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
    ? t("settings.system.tls.badge.expired")
    : certExpiringSoon
      ? t("settings.system.tls.badge.expiringSoon")
      : nativeTls
        ? t("settings.system.tls.badge.nativeHttps")
        : isBrowserHttps
          ? t("settings.system.tls.badge.proxyHttps")
          : t("settings.system.tls.badge.httpOnly");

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
    ? t("settings.system.tls.validUntilExpired", { date: validUntilDate })
    : tlsStatus?.daysRemaining !== null && tlsStatus?.daysRemaining !== undefined
      ? t("settings.system.tls.validUntilDaysLeft", {
          date: validUntilDate,
          days: tlsStatus.daysRemaining,
        })
      : validUntilDate;
  const sanSummary =
    tlsStatus && tlsStatus.sans.length > 0
      ? tlsStatus.sans.join(", ")
      : (tlsStatus?.subject ?? "—");

  return (
    <SettingsPage
      title={t("settings.system.title")}
      subtitle={t("settings.system.subtitle")}
      scopeLabel={t("settings.scope.controlPlane")}
    >
      <SettingsSection title={t("settings.system.updates.sectionTitle")}>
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
                  {rich(
                    "settings.system.updates.serverHeadline",
                    { version: displayVersion },
                    { mono: (children) => <span className="mono">{children}</span> },
                  )}
                </span>
                <span className={`${generalStyles.protocolTag} mono`}>
                  {t("settings.system.updates.protocolTag", {
                    version: systemUpdate?.protocolVersion ?? 1,
                  })}
                </span>
                {systemUpdate && (
                  <span className={ui.badge} data-tone="closed">
                    {strategyLabel(systemUpdate.updateStrategy, t)}
                  </span>
                )}
                {systemUpdate?.updateAvailable && systemUpdate.latestVersion && (
                  <span className={generalStyles.updateReadyTag}>
                    {t("settings.system.updates.availableTag", {
                      version: systemUpdate.latestVersion,
                    })}
                  </span>
                )}
              </div>
              <span className={generalStyles.rowDesc}>
                {systemUpdate?.updateStrategy === "manual"
                  ? t("settings.system.updates.descManual")
                  : t("settings.system.updates.descRegistry")}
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
                  {updatingServer || systemUpdate.updating
                    ? t("common.status.updating")
                    : t("settings.system.updates.updateButton")}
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
                  {t("settings.system.updates.cancelRestartButton")}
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
                  title={t("settings.system.updates.restartWhenIdleTitle")}
                >
                  <Power size={13} />
                  {t("settings.system.updates.restartWhenIdleButton")}
                </Button>
              )}
              <Button
                variant="default"
                size="sm"
                disabled={checkingUpdate || updatingServer}
                onClick={() => void handleCheckUpdates()}
              >
                <RefreshCw size={13} />
                {checkingUpdate
                  ? t("settings.system.updates.checkingButton")
                  : t("settings.system.updates.checkButton")}
              </Button>
            </div>
          </div>

          {systemUpdate && (
            <div className={generalStyles.metaGrid}>
              <div className={generalStyles.metaCell}>
                <span className={generalStyles.metaLabel}>
                  {t("settings.system.updates.meta.package")}
                </span>
                <span
                  className={`${generalStyles.metaValue} mono`}
                  title={systemUpdate.packageName}
                >
                  {systemUpdate.packageName}
                </span>
              </div>
              <div className={generalStyles.metaCell}>
                <span className={generalStyles.metaLabel}>
                  {t("settings.system.updates.meta.registry")}
                </span>
                <span
                  className={`${generalStyles.metaValue} mono`}
                  title={systemUpdate.registryUrl}
                >
                  {systemUpdate.registryUrl}
                </span>
              </div>
              <div className={generalStyles.metaCell}>
                <span className={generalStyles.metaLabel}>
                  {t("settings.system.updates.meta.webBuild")}
                </span>
                <span className={`${generalStyles.metaValue} mono`}>
                  {systemUpdate.webBuildHash}
                </span>
              </div>
              <div className={generalStyles.metaCell}>
                <span className={generalStyles.metaLabel}>
                  {t("settings.system.updates.meta.lastChecked")}
                </span>
                <span className={generalStyles.metaValue}>
                  {formatCheckedAt(systemUpdate.checkedAt, t, format)}
                </span>
              </div>
            </div>
          )}

          {systemUpdate?.updateAvailable &&
            systemUpdate.latestVersion &&
            systemUpdate.updateStrategy === "manual" && (
              <span className={generalStyles.noticeLine} data-kind="warn">
                {rich(
                  "settings.system.updates.manualUpgradeNotice",
                  {
                    version: systemUpdate.latestVersion,
                    registryUrl: systemUpdate.registryUrl,
                  },
                  { mono: (children) => <span className="mono">{children}</span> },
                )}
              </span>
            )}

          {drainStatus?.draining && (
            <span className={generalStyles.noticeLine} data-kind="warn">
              {t("settings.system.updates.drainingNotice", {
                reason: drainStatus.pendingRestart?.reason === "update" ? "update" : "restart",
                count: drainStatus.activeRuns,
              })}
            </span>
          )}

          {updateNotice && (
            <span className={generalStyles.noticeLine} data-kind={updateNotice.kind}>
              {updateNotice.text}
            </span>
          )}

          {!updateNotice && systemUpdate?.error && (
            <span className={generalStyles.noticeLine} data-kind="error">
              {t("settings.system.updates.lastCheckFailed", { error: systemUpdate.error })}
            </span>
          )}

          {fleetVersionSummary.total > 0 && (
            <div className={generalStyles.fleetCallout}>
              <span className={generalStyles.fleetCalloutText}>
                {fleetVersionSummary.incompatible > 0
                  ? fleetVersionSummary.outdated > 0
                    ? rich(
                        "settings.system.updates.fleetIncompatibleAndOutdated",
                        {
                          incompatible: fleetVersionSummary.incompatible,
                          outdated: fleetVersionSummary.outdated,
                        },
                        { strong: (children) => <strong>{children}</strong> },
                      )
                    : rich(
                        "settings.system.updates.fleetIncompatibleOnly",
                        { incompatible: fleetVersionSummary.incompatible },
                        { strong: (children) => <strong>{children}</strong> },
                      )
                  : t("settings.system.updates.fleetOutdatedOnly", {
                      outdated: fleetVersionSummary.outdated,
                    })}
              </span>
              <Button variant="ghost" size="sm" onClick={() => openSettings("nodes")}>
                {t("settings.system.updates.reviewInMachines")} <ArrowRight size={12} />
              </Button>
            </div>
          )}
        </div>
      </SettingsSection>

      <SettingsSection title={t("settings.system.transportSectionTitle")}>
        <SettingsSheet>
          <SettingsRowStack
            settingId="system-hub-auth"
            highlightedId={highlightedId}
            icon={<KeyRound size={14} />}
            title={t("settings.system.auth.title")}
            badge={
              <span className={ui.badge} data-tone={hubAuthRequired ? "review" : "closed"}>
                {hubAuthRequired
                  ? t("settings.system.auth.badgeProtected")
                  : t("settings.system.auth.badgeLocalOpen")}
              </span>
            }
            description={
              hubAuthRequired
                ? rich(
                    "settings.system.auth.descProtected",
                    { origin: hubOrigin },
                    { mono: (children) => <span className="mono">{children}</span> },
                  )
                : rich(
                    "settings.system.auth.descLocalOpen",
                    { origin: hubOrigin },
                    { mono: (children) => <span className="mono">{children}</span> },
                  )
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
                  {editingHubToken
                    ? t("common.actions.cancel")
                    : t("settings.system.auth.updateTokenButton")}
                </Button>
                {(hubAuthRequired || hasSavedToken) && (
                  <Button variant="default" size="sm" onClick={() => signOutHub()}>
                    <LogOut size={13} />
                    {hubAuthRequired
                      ? t("settings.system.auth.signOutButton")
                      : t("settings.system.auth.clearTokenButton")}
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
                    placeholder={t("settings.system.auth.tokenPlaceholder", {
                      tokenPrefix: BRAND.tokenPrefix,
                    })}
                    value={hubTokenDraft}
                    onChange={(e) => setHubTokenDraft(e.target.value)}
                  />
                  <button
                    type="button"
                    aria-label={
                      hubTokenRevealed
                        ? t("settings.system.auth.hideTokenAria")
                        : t("settings.system.auth.showTokenAria")
                    }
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
                  <Check size={13} />{" "}
                  {savingHubToken
                    ? t("settings.system.auth.verifyingButton")
                    : t("settings.system.auth.verifyAndSaveButton")}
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
            title={t("settings.system.tls.title")}
            badge={
              <span className={ui.badge} data-tone={tlsBadgeTone}>
                {tlsBadgeLabel}
              </span>
            }
            description={
              nativeTls
                ? t("settings.system.tls.descNative")
                : isBrowserHttps
                  ? t("settings.system.tls.descProxy")
                  : t("settings.system.tls.descHttp")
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
                  {reloadingTls
                    ? t("settings.system.tls.reloadingButton")
                    : t("settings.system.tls.reloadButton")}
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
                    <span className={generalStyles.certLabel}>
                      {t("settings.system.tls.labelDomains")}
                    </span>
                    <span className={`${generalStyles.certVal} mono`} title={sanSummary}>
                      {sanSummary}
                    </span>
                  </div>
                  <div className={generalStyles.certCell}>
                    <span className={generalStyles.certLabel}>
                      {t("settings.system.tls.labelIssuer")}
                    </span>
                    <span
                      className={generalStyles.certVal}
                      title={tlsStatus.issuer ?? t("settings.system.tls.unknownIssuer")}
                    >
                      {tlsStatus.issuer ?? t("common.status.unknown")}
                    </span>
                  </div>
                  <div className={generalStyles.certCell}>
                    <span className={generalStyles.certLabel}>
                      {t("settings.system.tls.labelValidUntil")}
                    </span>
                    <span
                      className={`${generalStyles.certVal} mono`}
                      data-tone={validityTone}
                      title={tlsStatus.validTo ?? undefined}
                    >
                      {validUntilText}
                    </span>
                  </div>
                  <div className={generalStyles.certCell}>
                    <span className={generalStyles.certLabel}>
                      {t("settings.system.tls.labelAutoReload")}
                    </span>
                    <span className={generalStyles.certVal}>
                      {tlsStatus.watching
                        ? t("settings.system.tls.watchingAt", {
                            time: formatCheckedAt(tlsStatus.reloadedAt, t, format),
                          })
                        : t("settings.system.tls.manualAt", {
                            time: formatCheckedAt(tlsStatus.reloadedAt, t, format),
                          })}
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
                    {showTlsCli
                      ? t("settings.system.tls.hideCliCommand")
                      : t("settings.system.tls.showCliCommand")}
                  </span>
                </button>

                {showTlsCli && (
                  <div className={generalStyles.cliStrip}>
                    <span className={generalStyles.cliHint}>
                      {t("settings.system.tls.cliHint")}
                    </span>
                    <div className={generalStyles.cmdRow}>
                      <code className={`${generalStyles.cmdCode} mono`}>{tlsEnableCommand}</code>
                      <Button variant="ghost" size="sm" onClick={() => void handleCopyTlsCommand()}>
                        {copiedTlsCmd ? <Check size={12} /> : <Copy size={12} />}
                        {copiedTlsCmd ? t("common.actions.copied") : t("common.actions.copy")}
                      </Button>
                    </div>
                  </div>
                )}
              </>
            )}

            {certExpired && !tlsNotice && (
              <span className={generalStyles.noticeLine} data-kind="error">
                {t("settings.system.tls.expiredNotice")}
              </span>
            )}

            {certExpiringSoon && !tlsNotice && (
              <span className={generalStyles.noticeLine} data-kind="warn">
                {t("settings.system.tls.expiringSoonNotice", {
                  days: tlsStatus?.daysRemaining ?? 0,
                })}
              </span>
            )}

            {tlsNotice && (
              <span className={generalStyles.noticeLine} data-kind={tlsNotice.kind}>
                {tlsNotice.text}
              </span>
            )}

            {!tlsNotice && tlsStatus?.lastReloadError && (
              <span className={generalStyles.noticeLine} data-kind="error">
                {t("settings.system.tls.lastAutoReloadError", {
                  error: tlsStatus.lastReloadError,
                })}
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
        title={t("settings.system.updates.confirmRestart.title")}
        description={
          (drainStatus?.activeRuns ?? 0) > 0
            ? t("settings.system.updates.confirmRestart.descActive", {
                count: drainStatus?.activeRuns ?? 0,
              })
            : t("settings.system.updates.confirmRestart.descIdle")
        }
        confirmLabel={
          (drainStatus?.activeRuns ?? 0) > 0
            ? t("settings.system.updates.confirmRestart.scheduleButton")
            : t("settings.system.updates.confirmRestart.restartNowButton")
        }
        busy={drainBusy}
        busyLabel={t("settings.system.updates.confirmRestart.scheduling")}
        onConfirm={() => void handleScheduleRestart()}
      />
    </SettingsPage>
  );
}
