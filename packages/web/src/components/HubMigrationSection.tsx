import { formatDateTime, type RuntimeLocale } from "@vael/i18n";
import { useLocale } from "@vael/i18n/react";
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
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/general.module.css";
import settingsStyles from "../styles/settings-shell.module.css";
import ui from "../styles/ui.module.css";
import { AlertDialog, Button, Input, SegmentedControl, toast } from "../ui/index.js";
import { QrScannerPanel, supportsLiveCameraQrScan } from "./QrScannerPanel.js";

type HandoffMode = "push" | "receive";

function formatExpiry(ts: number, locale: RuntimeLocale): string {
  try {
    return formatDateTime(ts, locale, "time");
  } catch {
    return "";
  }
}

export function HubMigrationSection({
  highlightedId = null,
}: {
  highlightedId?: string | null;
} = {}) {
  const locale = useLocale();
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

  const copyText = useCallback(async (key: string, value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      toast.success(`${label} copied`);
      setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 2000);
    } catch {
      toast.error("Could not copy to clipboard");
    }
  }, []);

  const handleGenerateReceiveCode = useCallback(async () => {
    setIssuingCode(true);
    setReceiveError(null);
    try {
      const issued = await vaelApi.issueHubHandoffReceiveCode();
      setReceiveCode(issued);
    } catch (err) {
      setReceiveError(err instanceof Error ? err.message : "Failed to generate receive link.");
    } finally {
      setIssuingCode(false);
    }
  }, []);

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
      toast.success(`Hub transferred to ${res.targetUrl}`);
      void loadStatus();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Hub transfer failed.";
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
      toast.success("Migration lock cleared — this Hub can accept writes again.");
      void loadStatus();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to unlock Hub.");
    } finally {
      setUnlocking(false);
    }
  }, [loadStatus, setHubMigrated]);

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
          ? `Exported ${filename}. Preserved machine node ID ${sourceNodeId}${remappedFromLegacy ? " (remapped from legacy node_local)" : ""}.`
          : `Exported ${filename}.`,
      });
    } catch (err) {
      setBackupNotice({
        kind: "error",
        text: err instanceof Error ? err.message : "Failed to export Hub snapshot.",
      });
    } finally {
      setExporting(false);
    }
  }, []);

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
          ? `Imported ${res.tasksImported} tasks, ${res.reposImported} repos, and ${res.nodesImported} nodes. Hub hot-reloaded in place.`
          : `Imported ${res.tasksImported} tasks, ${res.reposImported} repos, and ${res.nodesImported} nodes. Restart ${BRAND.daemonBin} to activate.`,
      });
      toast.success("Hub snapshot imported and activated");
      void bootstrap();
      void loadStatus();
    } catch (err) {
      setBackupNotice({
        kind: "error",
        text: err instanceof Error ? err.message : "Failed to import Hub snapshot.",
      });
      setPendingImportFile(null);
    } finally {
      setImporting(false);
    }
  }, [bootstrap, loadStatus, pendingImportFile, setHubMigrated]);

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
              <strong className={settingsStyles.rowTitle}>Hub migration &amp; handoff</strong>
              {activeMigrated && (
                <span className={ui.badge} data-tone="decision">
                  Migrated
                </span>
              )}
            </div>
            <span className={settingsStyles.rowDesc}>
              Move this Hub&apos;s tasks, history, repos, and attachments directly to another{" "}
              {BRAND.name} Hub (for example a Mac mini or VPS). If the target machine is already
              paired as a node, its identity and repositories promote seamlessly.
            </span>
          </div>

          <SegmentedControl<HandoffMode>
            value={mode}
            options={[
              { value: "push", label: "Transfer out" },
              { value: "receive", label: "Receive here" },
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
                    Hub moved to <span className="mono">{activeMigrated.migratedToUrl}</span>
                  </strong>
                  <span className={styles.cliHint}>
                    This retired Hub is locked read-only to prevent split-brain writes.
                    {pushResult?.promotedExistingNode
                      ? " The target machine's paired node record was promoted to its local Hub node."
                      : ""}
                  </span>
                </div>
                <div className={ui.row} style={{ gap: 8 }}>
                  <a
                    href={activeMigrated.migratedToUrl}
                    className={`${ui.btn} ${ui.btnPrimary}`}
                    style={{ textDecoration: "none" }}
                  >
                    <ExternalLink size={13} /> Open new Hub
                  </a>
                  <Button variant="default" size="sm" onClick={() => setConfirmUnlockOpen(true)}>
                    <LockOpen size={12} /> Unlock this Hub
                  </Button>
                </div>
              </div>

              {pushResult && (
                <div className={styles.metaGrid}>
                  <div className={styles.metaCell}>
                    <span className={styles.metaLabel}>Transferred</span>
                    <span className={styles.metaValue}>
                      {pushResult.tasksImported} tasks · {pushResult.reposImported} repos ·{" "}
                      {pushResult.nodesImported} machines
                    </span>
                  </div>
                  <div className={styles.metaCell}>
                    <span className={styles.metaLabel}>Attachments</span>
                    <span className={styles.metaValue}>{pushResult.attachmentsRestored}</span>
                  </div>
                  <div className={styles.metaCell}>
                    <span className={styles.metaLabel}>Target activation</span>
                    <span className={styles.metaValue}>
                      {pushResult.reloaded ? "Hot-reloaded — live now" : "Restart target Hub"}
                    </span>
                  </div>
                </div>
              )}

              {activeReattachCommand && (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <span className={styles.cliHint}>
                    Keep this machine&apos;s local repos and workspaces online by re-attaching it to
                    the new Hub as a worker node:
                  </span>
                  <div className={styles.cmdRow}>
                    <code className={`${styles.cmdCode} mono`}>{activeReattachCommand}</code>
                    <button
                      type="button"
                      className={`${ui.btn} ${ui.btnGhost}`}
                      style={{ padding: "4px 8px", fontSize: 12, flexShrink: 0 }}
                      onClick={() =>
                        void copyText("reattach", activeReattachCommand, "Re-attach command")
                      }
                    >
                      {copiedKey === "reattach" ? <Check size={12} /> : <Copy size={12} />}
                      {copiedKey === "reattach" ? "Copied" : "Copy"}
                    </button>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className={styles.cliStrip}>
              <span className={styles.cliHint}>
                On the target Hub, open <strong>Settings → Backup &amp; Migration</strong> and click{" "}
                <strong>Receive here</strong> (or run{" "}
                <code className="mono">{BRAND.cli} hub receive</code>), then paste its receive link
                below. This Hub will push the snapshot directly server-to-server.
              </span>

              {suggestedTargets.length > 0 && (
                <div className={styles.handoffChips}>
                  <span className={styles.metaLabel} style={{ alignSelf: "center" }}>
                    Paired machines:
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
                    placeholder={`Paste ${BRAND.cli}-handoff://host:${BRAND.defaultHubPort}#XXXX-XXXX-XXXX or target Hub URL`}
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
                      ? "Scan QR code printed by vael hub receive"
                      : "Capture or upload a QR photo from vael hub receive"
                  }
                >
                  {supportsLiveCameraQrScan() ? <QrCode size={13} /> : <Camera size={13} />}
                  {showQrScanner ? "Close QR" : supportsLiveCameraQrScan() ? "Scan QR" : "QR photo"}
                </Button>
                <Button
                  variant="primary"
                  disabled={!effectiveTargetUrl || pushing || (status?.activeRuns ?? 0) > 0}
                  onClick={() => setConfirmPushOpen(true)}
                >
                  <ArrowRightLeft size={13} />
                  {pushing ? "Transferring…" : "Transfer Hub"}
                </Button>
              </div>

              {showQrScanner && (
                <QrScannerPanel
                  hint={`Point at the QR code printed by ${BRAND.cli} hub receive`}
                  onClose={() => setShowQrScanner(false)}
                  onScanned={(rawText) => {
                    setTargetInput(rawText.trim());
                    setShowQrScanner(false);
                    setPushError(null);
                    toast.success("Handoff receive link scanned");
                  }}
                />
              )}

              {(parsedTarget.matchedCombined || effectiveCode) && (
                <div className={styles.handoffParsedLine}>
                  <Radio size={12} color="var(--status-review)" />
                  <span>
                    Target <code className="mono">{effectiveTargetUrl}</code>
                    {parsedTarget.urls.length > 1
                      ? ` (+${parsedTarget.urls.length - 1} fallback)`
                      : ""}
                    {effectiveCode ? (
                      <>
                        {" "}
                        · One-time receive code <code className="mono">{effectiveCode}</code>
                      </>
                    ) : null}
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
                      ? "Hide target bearer token"
                      : "Use target Hub bearer token instead of receive code"}
                  </button>
                  {showAdvancedAuth && (
                    <div style={{ marginTop: 8 }}>
                      <Input
                        className={`mono ${styles.tokenMaskedInput}`}
                        data-masked="true"
                        value={targetAuthToken}
                        placeholder={`Optional target Hub bearer token (${BRAND.tokenPrefix}...)`}
                        onChange={(e) => setTargetAuthToken(e.target.value)}
                      />
                    </div>
                  )}
                </div>
              )}

              {(status?.activeRuns ?? 0) > 0 && (
                <span className={styles.noticeLine} data-kind="warn">
                  {status?.activeRuns} active run{status?.activeRuns === 1 ? " is" : "s are"}{" "}
                  currently executing. Wait for active runs to finish before transferring this Hub.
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
            <span className={styles.cliHint}>
              Generate a short-lived, single-use receive link on this Hub. Paste it into the source
              Hub to push its state here — this Hub will back up its current database, import the
              snapshot, and hot-reload automatically.
            </span>

            <div className={ui.row} style={{ gap: 8, flexWrap: "wrap" }}>
              <Button
                variant="primary"
                disabled={issuingCode}
                onClick={() => void handleGenerateReceiveCode()}
              >
                <Radio size={13} />
                {issuingCode
                  ? "Generating…"
                  : receiveCode
                    ? "Regenerate receive link"
                    : "Generate receive link"}
              </Button>
              {receiveCode && (
                <span className={styles.metaLabel}>
                  Single-use · expires at {formatExpiry(receiveCode.expiresAt, locale)}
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
                    void copyText("receiveUri", receiveCode.handoffUri, "Handoff receive link")
                  }
                >
                  {copiedKey === "receiveUri" ? <Check size={12} /> : <Copy size={12} />}
                  {copiedKey === "receiveUri" ? "Copied" : "Copy"}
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
            <strong className={settingsStyles.rowTitle}>Manual Hub snapshot (.vael-hub)</strong>
            <span className={settingsStyles.rowDesc}>
              Download a self-contained backup of the SQLite ledger and attachments, or restore one
              onto this Hub directly in the browser.
            </span>
          </div>

          <div className={ui.row} style={{ gap: 8 }}>
            <Button
              variant="default"
              disabled={exporting}
              onClick={() => void handleExportBundle()}
            >
              <Download size={13} />
              {exporting ? "Exporting…" : "Export .vael-hub"}
            </Button>
            <Button
              variant="default"
              disabled={importing}
              onClick={() => fileInputRef.current?.click()}
            >
              <Upload size={13} />
              {importing ? "Importing…" : "Import .vael-hub"}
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
                ? "This machine's existing paired node was promoted to the local Hub node. "
                : ""}
              Re-attach the old Hub machine as a worker node with this one-time pairing command:
            </span>
            <div className={styles.cmdRow}>
              <code className={`${styles.cmdCode} mono`}>{importReattachCommand}</code>
              <button
                type="button"
                className={`${ui.btn} ${ui.btnGhost}`}
                style={{ padding: "4px 8px", fontSize: 12, flexShrink: 0 }}
                onClick={() =>
                  void copyText("importReattach", importReattachCommand, "Re-attach command")
                }
              >
                {copiedKey === "importReattach" ? <Check size={12} /> : <Copy size={12} />}
                {copiedKey === "importReattach" ? "Copied" : "Copy"}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Confirmations */}
      <AlertDialog
        open={confirmPushOpen}
        onOpenChange={setConfirmPushOpen}
        title="Transfer Hub to target machine?"
        description={
          <>
            This Hub will export its ledger and attachments and push them directly to{" "}
            <strong className="mono">{effectiveTargetUrl}</strong>. The target Hub will back up its
            current database, hot-reload in place, and this Hub will switch to read-only to prevent
            split-brain writes.
          </>
        }
        confirmLabel="Transfer Hub"
        busy={pushing}
        busyLabel="Transferring…"
        onConfirm={() => void handleConfirmPush()}
      />

      <AlertDialog
        open={pendingImportFile !== null}
        onOpenChange={(open) => {
          if (!open) setPendingImportFile(null);
        }}
        title="Import Hub snapshot onto this machine?"
        description={
          pendingImportFile ? (
            <>
              Replace this Hub&apos;s database with{" "}
              <strong className="mono">{pendingImportFile.name}</strong>? The existing database is
              automatically backed up under <code className="mono">backups/</code> before this Hub
              hot-reloads in place.
            </>
          ) : null
        }
        tone="danger"
        confirmLabel="Back up & import"
        busy={importing}
        busyLabel="Importing…"
        onConfirm={() => void handleConfirmImportFile()}
      />

      <AlertDialog
        open={confirmUnlockOpen}
        onOpenChange={setConfirmUnlockOpen}
        title="Unlock this retired Hub?"
        description="Clearing the migration lock allows new tasks and runs to be created on this Hub again. Only unlock if you intend to use this machine as an independent Hub."
        tone="danger"
        confirmLabel="Unlock Hub"
        busy={unlocking}
        busyLabel="Unlocking…"
        onConfirm={() => void handleConfirmUnlock()}
      />
    </>
  );
}
