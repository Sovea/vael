import { useT } from "@vael/i18n/react";
import {
  BRAND,
  buildNodeReattachCommand,
  type HubBundleImportResponse,
  type HubHandoffPushResult,
  type HubHandoffReceiveCodeResponse,
  type HubHandoffStatusResponse,
  parseHubHandoffInput,
} from "@vael/shared";
import {
  ArrowRightLeft,
  Camera,
  Check,
  Copy,
  Download,
  ExternalLink,
  KeyRound,
  LockOpen,
  QrCode,
  Radio,
  Server,
  Upload,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { vaelApi } from "../api/client.js";
import { copyTextToClipboard } from "../lib/clipboard.js";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/general.module.css";
import settingsStyles from "../styles/settings-shell.module.css";
import ui from "../styles/ui.module.css";
import { AlertDialog, Button, Input, SegmentedControl, toast } from "../ui/index.js";
import { QrScannerPanel, supportsLiveCameraQrScan } from "./QrScannerPanel.js";

type HandoffMode = "push" | "receive";

export function HubMigrationSection({
  highlightedId = null,
}: {
  highlightedId?: string | null;
} = {}) {
  const { t, rich, format } = useT();
  const hubMigrated = useVaelStore((s) => s.hubMigrated);
  const setHubMigrated = useVaelStore((s) => s.setHubMigrated);
  const bootstrap = useVaelStore((s) => s.bootstrap);

  const [mode, setMode] = useState<HandoffMode>("push");
  const [status, setStatus] = useState<HubHandoffStatusResponse | null>(null);

  // Push (source Hub A -> target Hub B) state
  const [targetInput, setTargetInput] = useState("");
  const [showQrScanner, setShowQrScanner] = useState(false);
  const [showAdvancedAuth, setShowAdvancedAuth] = useState(false);
  const [targetAuthToken, setTargetAuthToken] = useState("");
  const [confirmPushOpen, setConfirmPushOpen] = useState(false);
  const [pushing, setPushing] = useState(false);
  const [pushResult, setPushResult] = useState<HubHandoffPushResult | null>(null);
  const [pushError, setPushError] = useState<string | null>(null);

  // Receive (target Hub B) state
  const [issuingCode, setIssuingCode] = useState(false);
  const [receiveCode, setReceiveCode] = useState<HubHandoffReceiveCodeResponse | null>(null);
  const [receiveError, setReceiveError] = useState<string | null>(null);

  // Unlock retired Hub A state
  const [confirmUnlockOpen, setConfirmUnlockOpen] = useState(false);
  const [unlocking, setUnlocking] = useState(false);

  // Manual backup/restore (.vael-hub) state
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [exporting, setExporting] = useState(false);
  const [pendingImportFile, setPendingImportFile] = useState<File | null>(null);
  const [importing, setImporting] = useState(false);
  const [importResult, setImportResult] = useState<HubBundleImportResponse | null>(null);
  const [backupNotice, setBackupNotice] = useState<{
    kind: "ok" | "error" | "warn";
    text: string;
  } | null>(null);

  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const loadStatus = useCallback(async () => {
    try {
      const next = await vaelApi.getHubHandoffStatus();
      setStatus(next);
      setHubMigrated(next.migrated);
    } catch {
      // Non-fatal: older Hub servers may not expose handoff status yet
    }
  }, [setHubMigrated]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const parsedTarget = useMemo(() => parseHubHandoffInput(targetInput), [targetInput]);
  const effectiveTargetUrl = parsedTarget.url ?? (targetInput.trim() || null);
  const effectiveCode = parsedTarget.code ?? null;

  const copyText = useCallback(
    async (key: string, value: string, label: string) => {
      const copied = await copyTextToClipboard(value);
      if (copied) {
        setCopiedKey(key);
        toast.success(t("settings.handoff.copiedToast", { label }));
        setTimeout(() => {
          setCopiedKey((prev) => (prev === key ? null : prev));
        }, 2000);
      } else {
        toast.error(t("settings.handoff.copyError"));
      }
    },
    [t],
  );

  const handleGenerateReceiveCode = useCallback(async () => {
    setIssuingCode(true);
    setReceiveError(null);
    try {
      const issued = await vaelApi.issueHubHandoffReceiveCode();
      setReceiveCode(issued);
    } catch (err) {
      setReceiveError(
        err instanceof Error ? err.message : t("settings.handoff.receiveGenerateError"),
      );
    } finally {
      setIssuingCode(false);
    }
  }, [t]);

  const handleConfirmPush = useCallback(async () => {
    if (!effectiveTargetUrl) return;
    setPushing(true);
    setPushError(null);
    try {
      const res = await vaelApi.pushHubHandoff({
        targetUrl: targetInput.trim(),
        alternateUrls: parsedTarget.urls.slice(1),
        handoffCode: effectiveCode ?? undefined,
        targetAuthToken: targetAuthToken.trim() || undefined,
        force: true,
        allowActiveRuns: false,
        markMigrated: true,
      });
      setPushResult(res);
      setHubMigrated(res.migrated);
      setConfirmPushOpen(false);
      toast.success(t("settings.handoff.pushSuccessToast", { url: res.targetUrl }));
      void loadStatus();
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("settings.handoff.pushError");
      setPushError(msg);
      setConfirmPushOpen(false);
    } finally {
      setPushing(false);
    }
  }, [
    effectiveCode,
    effectiveTargetUrl,
    loadStatus,
    parsedTarget.urls,
    setHubMigrated,
    t,
    targetAuthToken,
    targetInput,
  ]);

  const handleConfirmUnlock = useCallback(async () => {
    setUnlocking(true);
    try {
      const res = await vaelApi.clearHubMigrationState();
      setHubMigrated(res.migrated);
      setPushResult(null);
      setConfirmUnlockOpen(false);
      toast.success(t("settings.handoff.unlockSuccessToast"));
      void loadStatus();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("settings.handoff.unlockError"));
    } finally {
      setUnlocking(false);
    }
  }, [loadStatus, setHubMigrated, t]);

  const handleExportBundle = useCallback(async () => {
    setExporting(true);
    setBackupNotice(null);
    try {
      const { blob, filename, sourceNodeId, remappedFromLegacy } = await vaelApi.exportHubBundle();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      setBackupNotice({
        kind: "ok",
        text: sourceNodeId
          ? remappedFromLegacy
            ? t("settings.snapshot.exportedWithNodeLegacy", { filename, nodeId: sourceNodeId })
            : t("settings.snapshot.exportedWithNode", { filename, nodeId: sourceNodeId })
          : t("settings.snapshot.exportedSimple", { filename }),
      });
    } catch (err) {
      setBackupNotice({
        kind: "error",
        text: err instanceof Error ? err.message : t("settings.snapshot.exportError"),
      });
    } finally {
      setExporting(false);
    }
  }, [t]);

  const handleConfirmImportFile = useCallback(async () => {
    if (!pendingImportFile) return;
    setImporting(true);
    setBackupNotice(null);
    try {
      const res = await vaelApi.importHubBundle(pendingImportFile, { force: true });
      setImportResult(res);
      setPendingImportFile(null);
      setHubMigrated(null);
      setBackupNotice({
        kind: "ok",
        text: res.reloaded
          ? t("settings.snapshot.importedReloaded", {
              tasks: res.tasksImported,
              repos: res.reposImported,
              nodes: res.nodesImported,
            })
          : t("settings.snapshot.importedRestartRequired", {
              tasks: res.tasksImported,
              repos: res.reposImported,
              nodes: res.nodesImported,
            }),
      });
      toast.success(t("settings.snapshot.importSuccessToast"));
      void bootstrap();
      void loadStatus();
    } catch (err) {
      setBackupNotice({
        kind: "error",
        text: err instanceof Error ? err.message : t("settings.snapshot.importError"),
      });
      setPendingImportFile(null);
    } finally {
      setImporting(false);
    }
  }, [bootstrap, loadStatus, pendingImportFile, setHubMigrated, t]);

  const activeMigrated = hubMigrated;
  const activeReattachCommand =
    pushResult?.reattachCommand ??
    (activeMigrated?.reattachPairingCode
      ? buildNodeReattachCommand({
          hubUrl: activeMigrated.migratedToUrl,
          pairingCode: activeMigrated.reattachPairingCode,
          nodeId: status?.localNodeId,
        })
      : null);

  const importReattachCommand = importResult
    ? buildNodeReattachCommand({
        hubUrl: window.location.origin,
        pairingCode: importResult.reattachPairingCode,
        nodeId: importResult.importedSourceNodeId,
      })
    : null;

  const suggestedTargets = useMemo(
    () => (status?.pairedMachines ?? []).filter((m) => m.suggestedHubUrl),
    [status],
  );

  return (
    <>
      {/* Seamless Hub Handoff */}
      <div
        className={settingsStyles.sheetRowStack}
        data-setting-id="backup-handoff"
        data-highlighted={highlightedId === "backup-handoff" ? "true" : undefined}
      >
        <div className={settingsStyles.rowTop}>
          <div className={settingsStyles.rowCopy}>
            <div className={settingsStyles.rowTitleLine}>
              <span className={settingsStyles.rowIcon} aria-hidden="true">
                <ArrowRightLeft size={14} />
              </span>
              <strong className={settingsStyles.rowTitle}>{t("settings.handoff.title")}</strong>
              {activeMigrated && (
                <span className={ui.badge} data-tone="decision">
                  {t("settings.handoff.migratedBadge")}
                </span>
              )}
            </div>
            <span className={settingsStyles.rowDesc}>{t("settings.handoff.description")}</span>
          </div>

          <SegmentedControl<HandoffMode>
            value={mode}
            options={[
              { value: "push", label: t("settings.handoff.modePush") },
              { value: "receive", label: t("settings.handoff.modeReceive") },
            ]}
            onChange={(next) => {
              setMode(next);
              setPushError(null);
              setReceiveError(null);
            }}
          />
        </div>

        {mode === "push" ? (
          activeMigrated ? (
            <div className={styles.cliStrip} data-state="migrated">
              <div className={styles.rowTop}>
                <div className={styles.rowCopy}>
                  <strong className={styles.rowTitle} style={{ fontSize: 13 }}>
                    {rich(
                      "settings.handoff.movedTo",
                      { url: activeMigrated.migratedToUrl },
                      { mono: (children) => <span className="mono">{children}</span> },
                    )}
                  </strong>
                  <span className={styles.cliHint}>
                    {pushResult?.promotedExistingNode
                      ? t("settings.handoff.retiredPromotedHint")
                      : t("settings.handoff.retiredHint")}
                  </span>
                </div>
                <div className={ui.row} style={{ gap: 8 }}>
                  <a
                    href={activeMigrated.migratedToUrl}
                    className={`${ui.btn} ${ui.btnPrimary}`}
                    style={{ textDecoration: "none" }}
                  >
                    <ExternalLink size={13} /> {t("settings.handoff.openNewHub")}
                  </a>
                  <Button variant="default" size="sm" onClick={() => setConfirmUnlockOpen(true)}>
                    <LockOpen size={12} /> {t("settings.handoff.unlockButton")}
                  </Button>
                </div>
              </div>

              {pushResult && (
                <div className={styles.metaGrid}>
                  <div className={styles.metaCell}>
                    <span className={styles.metaLabel}>
                      {t("settings.handoff.meta.transferred")}
                    </span>
                    <span className={styles.metaValue}>
                      {t("settings.handoff.meta.transferredValue", {
                        tasks: pushResult.tasksImported,
                        repos: pushResult.reposImported,
                        nodes: pushResult.nodesImported,
                      })}
                    </span>
                  </div>
                  <div className={styles.metaCell}>
                    <span className={styles.metaLabel}>
                      {t("settings.handoff.meta.attachments")}
                    </span>
                    <span className={styles.metaValue}>{pushResult.attachmentsRestored}</span>
                  </div>
                  <div className={styles.metaCell}>
                    <span className={styles.metaLabel}>
                      {t("settings.handoff.meta.activation")}
                    </span>
                    <span className={styles.metaValue}>
                      {pushResult.reloaded
                        ? t("settings.handoff.meta.activationHotReloaded")
                        : t("settings.handoff.meta.activationRestart")}
                    </span>
                  </div>
                </div>
              )}

              {activeReattachCommand && (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <span className={styles.cliHint}>{t("settings.handoff.reattachHint")}</span>
                  <div className={styles.cmdRow}>
                    <code className={`${styles.cmdCode} mono`}>{activeReattachCommand}</code>
                    <button
                      type="button"
                      className={`${ui.btn} ${ui.btnGhost}`}
                      style={{ padding: "4px 8px", fontSize: 12, flexShrink: 0 }}
                      onClick={() =>
                        void copyText(
                          "reattach",
                          activeReattachCommand,
                          t("settings.handoff.copyLabel.reattachCommand"),
                        )
                      }
                    >
                      {copiedKey === "reattach" ? <Check size={12} /> : <Copy size={12} />}
                      {copiedKey === "reattach"
                        ? t("common.actions.copied")
                        : t("common.actions.copy")}
                    </button>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className={styles.cliStrip}>
              <span className={styles.cliHint}>
                {rich("settings.handoff.pushInstructions", undefined, {
                  strong: (children) => <strong>{children}</strong>,
                  code: (children) => <code className="mono">{children}</code>,
                })}
              </span>

              {suggestedTargets.length > 0 && (
                <div className={styles.handoffChips}>
                  <span className={styles.metaLabel} style={{ alignSelf: "center" }}>
                    {t("settings.handoff.pairedMachines")}
                  </span>
                  {suggestedTargets.map((m) => (
                    <button
                      key={m.nodeId}
                      type="button"
                      className={styles.handoffChip}
                      onClick={() => {
                        if (m.suggestedHubUrl) {
                          setTargetInput((prev) => {
                            const parsed = parseHubHandoffInput(prev);
                            return parsed.code
                              ? `${m.suggestedHubUrl}#${parsed.code}`
                              : (m.suggestedHubUrl ?? prev);
                          });
                          setPushError(null);
                        }
                      }}
                    >
                      <Server size={11} />
                      <span>{m.name}</span>
                      <span className="mono" style={{ opacity: 0.7 }}>
                        {m.suggestedHubUrl}
                      </span>
                    </button>
                  ))}
                </div>
              )}

              <div className={styles.handoffInputRow}>
                <div style={{ flex: 1, minWidth: 240 }}>
                  <Input
                    className="mono"
                    value={targetInput}
                    placeholder={t("settings.handoff.targetPlaceholder", {
                      port: BRAND.defaultHubPort,
                    })}
                    onChange={(e) => {
                      setTargetInput(e.target.value);
                      setPushError(null);
                    }}
                  />
                </div>
                <Button
                  variant="default"
                  onClick={() => setShowQrScanner((v) => !v)}
                  title={
                    supportsLiveCameraQrScan()
                      ? t("settings.handoff.qrScanTitle")
                      : t("settings.handoff.qrPhotoTitle")
                  }
                >
                  {supportsLiveCameraQrScan() ? <QrCode size={13} /> : <Camera size={13} />}
                  {showQrScanner
                    ? t("settings.handoff.closeQr")
                    : supportsLiveCameraQrScan()
                      ? t("settings.handoff.scanQr")
                      : t("settings.handoff.qrPhoto")}
                </Button>
                <Button
                  variant="primary"
                  disabled={!effectiveTargetUrl || pushing || (status?.activeRuns ?? 0) > 0}
                  onClick={() => setConfirmPushOpen(true)}
                >
                  <ArrowRightLeft size={13} />
                  {pushing
                    ? t("settings.handoff.transferring")
                    : t("settings.handoff.transferButton")}
                </Button>
              </div>

              {showQrScanner && (
                <QrScannerPanel
                  hint={t("settings.handoff.qrScannerHint")}
                  onClose={() => setShowQrScanner(false)}
                  onScanned={(rawText) => {
                    setTargetInput(rawText.trim());
                    setShowQrScanner(false);
                    setPushError(null);
                    toast.success(t("settings.handoff.qrScannedToast"));
                  }}
                />
              )}

              {(parsedTarget.matchedCombined || effectiveCode) && (
                <div className={styles.handoffParsedLine}>
                  <Radio size={12} color="var(--status-review)" />
                  <span>
                    {rich(
                      "settings.handoff.parsedTarget",
                      { url: effectiveTargetUrl ?? "" },
                      { code: (children) => <code className="mono">{children}</code> },
                    )}
                    {parsedTarget.urls.length > 1
                      ? t("settings.handoff.parsedFallbacks", {
                          count: parsedTarget.urls.length - 1,
                        })
                      : ""}
                    {effectiveCode
                      ? rich(
                          "settings.handoff.parsedCode",
                          { code: effectiveCode },
                          { code: (children) => <code className="mono">{children}</code> },
                        )
                      : null}
                  </span>
                </div>
              )}

              {!effectiveCode && (
                <div>
                  <button
                    type="button"
                    className={`${ui.btn} ${ui.btnGhost}`}
                    style={{ padding: "3px 6px", fontSize: 11.5 }}
                    onClick={() => setShowAdvancedAuth((v) => !v)}
                  >
                    <KeyRound size={11} />
                    {showAdvancedAuth
                      ? t("settings.handoff.hideTargetToken")
                      : t("settings.handoff.useTargetToken")}
                  </button>
                  {showAdvancedAuth && (
                    <div style={{ marginTop: 8 }}>
                      <Input
                        className={`mono ${styles.tokenMaskedInput}`}
                        data-masked="true"
                        value={targetAuthToken}
                        placeholder={t("settings.handoff.targetTokenPlaceholder", {
                          tokenPrefix: BRAND.tokenPrefix,
                        })}
                        onChange={(e) => setTargetAuthToken(e.target.value)}
                      />
                    </div>
                  )}
                </div>
              )}

              {(status?.activeRuns ?? 0) > 0 && (
                <span className={styles.noticeLine} data-kind="warn">
                  {t("settings.handoff.activeRunsWarning", { count: status?.activeRuns ?? 0 })}
                </span>
              )}

              {pushError && (
                <span className={styles.noticeLine} data-kind="error">
                  {pushError}
                </span>
              )}
            </div>
          )
        ) : (
          <div className={styles.cliStrip}>
            <span className={styles.cliHint}>{t("settings.handoff.receiveHint")}</span>

            <div className={ui.row} style={{ gap: 8, flexWrap: "wrap" }}>
              <Button
                variant="primary"
                disabled={issuingCode}
                onClick={() => void handleGenerateReceiveCode()}
              >
                <Radio size={13} />
                {issuingCode
                  ? t("settings.handoff.generatingLink")
                  : receiveCode
                    ? t("settings.handoff.regenerateLink")
                    : t("settings.handoff.generateLink")}
              </Button>
              {receiveCode && (
                <span className={styles.metaLabel}>
                  {t("settings.handoff.receiveExpires", {
                    time: format.dateTime(receiveCode.expiresAt, "time"),
                  })}
                </span>
              )}
            </div>

            {receiveCode && (
              <div className={styles.cmdRow}>
                <code className={`${styles.cmdCode} mono`}>{receiveCode.handoffUri}</code>
                <button
                  type="button"
                  className={`${ui.btn} ${ui.btnGhost}`}
                  style={{ padding: "4px 8px", fontSize: 12, flexShrink: 0 }}
                  onClick={() =>
                    void copyText(
                      "receiveUri",
                      receiveCode.handoffUri,
                      t("settings.handoff.copyLabel.receiveLink"),
                    )
                  }
                >
                  {copiedKey === "receiveUri" ? <Check size={12} /> : <Copy size={12} />}
                  {copiedKey === "receiveUri"
                    ? t("common.actions.copied")
                    : t("common.actions.copy")}
                </button>
              </div>
            )}

            {receiveError && (
              <span className={styles.noticeLine} data-kind="error">
                {receiveError}
              </span>
            )}
          </div>
        )}
      </div>

      {/* Manual Snapshot Backup & Restore */}
      <div
        className={settingsStyles.sheetRowStack}
        data-setting-id="backup-snapshot"
        data-highlighted={highlightedId === "backup-snapshot" ? "true" : undefined}
      >
        <div className={settingsStyles.rowTop}>
          <div className={settingsStyles.rowCopy}>
            <strong className={settingsStyles.rowTitle}>{t("settings.snapshot.title")}</strong>
            <span className={settingsStyles.rowDesc}>{t("settings.snapshot.description")}</span>
          </div>

          <div className={ui.row} style={{ gap: 8 }}>
            <Button
              variant="default"
              disabled={exporting}
              onClick={() => void handleExportBundle()}
            >
              <Download size={13} />
              {exporting ? t("settings.snapshot.exporting") : t("settings.snapshot.exportButton")}
            </Button>
            <Button
              variant="default"
              disabled={importing}
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload size={13} />
              {importing ? t("settings.snapshot.importing") : t("settings.snapshot.importButton")}
            </Button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".vael-hub,application/octet-stream"
              style={{ display: "none" }}
              onChange={(e) => {
                const file = e.target.files?.[0] ?? null;
                e.target.value = "";
                if (file) {
                  setPendingImportFile(file);
                }
              }}
            />
          </div>
        </div>

        {backupNotice && (
          <span className={styles.noticeLine} data-kind={backupNotice.kind}>
            {backupNotice.text}
          </span>
        )}

        {importResult && importReattachCommand && (
          <div className={styles.cliStrip}>
            <span className={styles.cliHint}>
              {importResult.promotedExistingNode
                ? t("settings.snapshot.reattachPromotedHint")
                : t("settings.snapshot.reattachHint")}
            </span>
            <div className={styles.cmdRow}>
              <code className={`${styles.cmdCode} mono`}>{importReattachCommand}</code>
              <button
                type="button"
                className={`${ui.btn} ${ui.btnGhost}`}
                style={{ padding: "4px 8px", fontSize: 12, flexShrink: 0 }}
                onClick={() =>
                  void copyText(
                    "importReattach",
                    importReattachCommand,
                    t("settings.handoff.copyLabel.reattachCommand"),
                  )
                }
              >
                {copiedKey === "importReattach" ? <Check size={12} /> : <Copy size={12} />}
                {copiedKey === "importReattach"
                  ? t("common.actions.copied")
                  : t("common.actions.copy")}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Confirmations */}
      <AlertDialog
        open={confirmPushOpen}
        onOpenChange={setConfirmPushOpen}
        title={t("settings.handoff.confirmPush.title")}
        description={rich(
          "settings.handoff.confirmPush.description",
          { url: effectiveTargetUrl ?? "" },
          { strong: (children) => <strong className="mono">{children}</strong> },
        )}
        confirmLabel={t("settings.handoff.transferButton")}
        busy={pushing}
        busyLabel={t("settings.handoff.transferring")}
        onConfirm={() => void handleConfirmPush()}
      />

      <AlertDialog
        open={pendingImportFile !== null}
        onOpenChange={(open) => {
          if (!open) setPendingImportFile(null);
        }}
        title={t("settings.snapshot.confirmImport.title")}
        description={
          pendingImportFile
            ? rich(
                "settings.snapshot.confirmImport.description",
                { filename: pendingImportFile.name },
                {
                  strong: (children) => <strong className="mono">{children}</strong>,
                  code: (children) => <code className="mono">{children}</code>,
                },
              )
            : null
        }
        tone="danger"
        confirmLabel={t("settings.snapshot.confirmImport.confirm")}
        busy={importing}
        busyLabel={t("settings.snapshot.importing")}
        onConfirm={() => void handleConfirmImportFile()}
      />

      <AlertDialog
        open={confirmUnlockOpen}
        onOpenChange={setConfirmUnlockOpen}
        title={t("settings.handoff.confirmUnlock.title")}
        description={t("settings.handoff.confirmUnlock.description")}
        tone="danger"
        confirmLabel={t("settings.handoff.confirmUnlock.confirm")}
        busy={unlocking}
        busyLabel={t("settings.handoff.confirmUnlock.busy")}
        onConfirm={() => void handleConfirmUnlock()}
      />
    </>
  );
}
