import { Dialog } from "@base-ui/react/dialog";
import { Tabs } from "@base-ui/react/tabs";
import { useT } from "@vael/i18n/react";
import {
  assessTransportSecurity,
  BRAND,
  defaultHubUrl,
  formatPairingCodeInput,
  type HubAddressesResponse,
  type HubPairingCodeRecord,
  isLoopbackHttpUrl,
  type NodeRecord,
  type ProbeNodeEndpointResult,
  parsePairingInput,
} from "@vael/shared";
import {
  Camera,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  KeyRound,
  Link2,
  QrCode,
  RefreshCw,
  ShieldAlert,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { vaelApi } from "../api/client.js";
import { copyTextToClipboard } from "../lib/clipboard.js";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/machines.module.css";
import ui from "../styles/ui.module.css";
import { Select, type SelectOption } from "../ui/index.js";
import { QrScannerPanel, supportsLiveCameraQrScan } from "./QrScannerPanel.js";

export type ConnectDialogTab = "direct" | "nat";

const CUSTOM_HUB_VALUE = "__custom__";

function formatEndpointHost(url: string): string {
  return url.replace(/^https?:\/\//i, "");
}

export function ConnectMachineDialog({
  open,
  initialTab = "direct",
  repairNode = null,
  onOpenChange,
  onConnected,
}: {
  open: boolean;
  initialTab?: ConnectDialogTab;
  repairNode?: NodeRecord | null;
  onOpenChange: (open: boolean) => void;
  onConnected: (node: NodeRecord) => void;
}) {
  const { t, rich } = useT();
  const storeNodes = useVaelStore((s) => s.nodes);
  const liveCameraSupported = useMemo(() => supportsLiveCameraQrScan(), []);

  const [tab, setTab] = useState<ConnectDialogTab>(initialTab);

  // Direct link state (Hub -> Node)
  const [smartInput, setSmartInput] = useState("");
  const [candidateUrls, setCandidateUrls] = useState<string[]>([]);
  const [selectedUrl, setSelectedUrl] = useState("");
  const [pairingCode, setPairingCode] = useState("");
  const [showManual, setShowManual] = useState(false);
  const [showScanner, setShowScanner] = useState(false);
  const [probing, setProbing] = useState(false);
  const [probeResults, setProbeResults] = useState<ProbeNodeEndpointResult[] | null>(null);
  const [showOptional, setShowOptional] = useState(false);
  const [alias, setAlias] = useState("");
  const [tagsText, setTagsText] = useState("");
  const [sshHost, setSshHost] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [directError, setDirectError] = useState<string | null>(null);
  const probeSeqRef = useRef(0);

  // Behind NAT state (Node -> Hub via one-time pairing code)
  const [hubAddresses, setHubAddresses] = useState<HubAddressesResponse | null>(null);
  const [selectedHubOption, setSelectedHubOption] = useState<string>("");
  const [customHubUrl, setCustomHubUrl] = useState<string>("");
  const [issuedCode, setIssuedCode] = useState<HubPairingCodeRecord | null>(null);
  const [issuingCode, setIssuingCode] = useState(false);
  const [natError, setNatError] = useState<string | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [joinedNode, setJoinedNode] = useState<NodeRecord | null>(null);
  const baselineNodeIdsRef = useRef<Set<string>>(new Set());
  const issuedAtRef = useRef<number>(0);

  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const browserOrigin = typeof window !== "undefined" ? window.location.origin : defaultHubUrl();

  function formatRemaining(expiresAt: number, now: number): string {
    const diffSec = Math.max(0, Math.floor((expiresAt - now) / 1000));
    if (diffSec === 0) return t("fleet.connectMachine.expired");
    const mins = Math.floor(diffSec / 60);
    const secs = String(diffSec % 60).padStart(2, "0");
    return t("fleet.connectMachine.expiresIn", { mins, secs });
  }

  function transportBadgeLabel(kind: ProbeNodeEndpointResult["transportKind"]): string | null {
    switch (kind) {
      case "https":
        return "HTTPS";
      case "tailscale":
        return "Tailscale";
      case "loopback":
        return t("fleet.connectMachine.transportLoopback");
      case "lan_http":
        return "LAN";
      case "public_http":
        return "HTTP";
      default:
        return null;
    }
  }

  // Build deduplicated Hub address options for Behind NAT
  const hubAddressOptions = useMemo<SelectOption[]>(() => {
    const opts: SelectOption[] = [];
    const seen = new Set<string>();

    if (!isLoopbackHttpUrl(browserOrigin)) {
      const sec = assessTransportSecurity(browserOrigin);
      seen.add(browserOrigin);
      opts.push({
        value: browserOrigin,
        label: browserOrigin,
        description:
          sec?.kind === "https"
            ? t("fleet.connectMachine.browserOriginHttps")
            : t("fleet.connectMachine.browserOrigin"),
        mono: true,
      });
    }

    for (const cand of hubAddresses?.candidates ?? []) {
      if (cand.kind === "loopback" || seen.has(cand.url)) continue;
      seen.add(cand.url);
      opts.push({
        value: cand.url,
        label: cand.url,
        description: cand.label,
        badge: cand.encrypted ? t("fleet.connectMachine.encrypted") : null,
        mono: true,
      });
    }

    opts.push({
      value: CUSTOM_HUB_VALUE,
      label: t("fleet.connectMachine.customHubLabel"),
      description: t("fleet.connectMachine.customHubDesc"),
    });

    return opts;
  }, [browserOrigin, hubAddresses, t]);

  useEffect(() => {
    if (!open) return;
    const nextTab: ConnectDialogTab = repairNode
      ? repairNode.connectionMode === "node_outbound"
        ? "nat"
        : "direct"
      : initialTab;
    setTab(nextTab);
    setDirectError(null);
    setNatError(null);
    setShowScanner(false);
    setJoinedNode(null);
    if (repairNode) {
      setSmartInput("");
      setPairingCode("");
      if (repairNode.connectionMode === "hub_outbound" && repairNode.endpointUrl) {
        setSelectedUrl(repairNode.endpointUrl);
        setCandidateUrls([repairNode.endpointUrl]);
        setShowManual(true);
      }
      setAlias(repairNode.name);
      setTagsText(repairNode.tags.join(", "));
      setSshHost(repairNode.sshHost ?? "");
    }

    let cancelled = false;
    void vaelApi
      .getHubAddresses()
      .then((res) => {
        if (!cancelled) setHubAddresses(res);
      })
      .catch(() => {
        // Non-fatal: fallback cleanly to browserOrigin
      });
    return () => {
      cancelled = true;
    };
  }, [open, initialTab, repairNode]);

  // Keep selectedHubOption synced to the best available reachable option
  useEffect(() => {
    if (!open) return;
    const validValues = new Set(hubAddressOptions.map((o) => o.value));
    if (selectedHubOption && validValues.has(selectedHubOption)) return;
    const firstPreferred = hubAddressOptions[0]?.value ?? CUSTOM_HUB_VALUE;
    setSelectedHubOption(firstPreferred);
  }, [open, hubAddressOptions, selectedHubOption]);

  useEffect(() => {
    if (!open || !issuedCode) return;
    setNowTick(Date.now());
    const id = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [open, issuedCode]);

  // Live join detection while waiting for a Behind NAT machine to connect
  useEffect(() => {
    if (!open || !issuedCode || joinedNode) return;
    const newlyConnected = storeNodes.find((n) => {
      if (n.id === "local") return false;
      if (!baselineNodeIdsRef.current.has(n.id)) return true;
      return n.status === "online" && n.updatedAt >= issuedAtRef.current;
    });
    if (newlyConnected) {
      setJoinedNode(newlyConnected);
      onConnected(newlyConnected);
    }
  }, [open, issuedCode, joinedNode, storeNodes, onConnected]);

  const effectiveUrl = selectedUrl.trim();
  const transportCheck = useMemo(() => {
    if (!effectiveUrl) return null;
    return assessTransportSecurity(effectiveUrl);
  }, [effectiveUrl]);

  const effectiveHubUrl =
    selectedHubOption === CUSTOM_HUB_VALUE
      ? customHubUrl.trim() || browserOrigin
      : selectedHubOption || browserOrigin;

  const natJoinCommand = issuedCode
    ? `${BRAND.cli} node join ${effectiveHubUrl} --code ${issuedCode.code}`
    : null;

  const isIssuedExpired = issuedCode ? issuedCode.expiresAt <= nowTick : false;
  const showLoopbackWarning = Boolean(
    hubAddresses?.loopbackOnly && isLoopbackHttpUrl(browserOrigin),
  );

  async function copyText(key: string, text: string) {
    const copied = await copyTextToClipboard(text);
    if (!copied) return;
    setCopiedKey(key);
    window.setTimeout(() => {
      setCopiedKey((curr) => (curr === key ? null : curr));
    }, 1800);
  }

  const runCandidateProbe = useCallback((urls: string[]) => {
    const unique = [...new Set(urls.map((u) => u.trim()).filter(Boolean))];
    if (unique.length === 0) {
      setProbeResults(null);
      setProbing(false);
      return;
    }
    const seq = ++probeSeqRef.current;
    setProbing(true);
    setProbeResults(null);

    void vaelApi
      .probeNodeEndpoints(unique)
      .then((res) => {
        if (probeSeqRef.current !== seq) return;
        setProbeResults(res.results);
        if (res.recommendedUrl) {
          setSelectedUrl(res.recommendedUrl);
        }
      })
      .catch(() => {
        if (probeSeqRef.current !== seq) return;
        setProbeResults(null);
      })
      .finally(() => {
        if (probeSeqRef.current === seq) {
          setProbing(false);
        }
      });
  }, []);

  function applySmartPairingText(raw: string) {
    setSmartInput(raw);
    setDirectError(null);
    const parsed = parsePairingInput(raw);
    if (parsed.matchedCombined && parsed.url && parsed.code) {
      const urls = parsed.urls.length > 0 ? parsed.urls : [parsed.url];
      setCandidateUrls(urls);
      setSelectedUrl(parsed.url);
      setPairingCode(parsed.code);
      setShowScanner(false);
      runCandidateProbe(urls);
      return;
    }

    if (!raw.trim()) {
      probeSeqRef.current += 1;
      setCandidateUrls([]);
      setSelectedUrl("");
      setPairingCode("");
      setProbeResults(null);
      setProbing(false);
      return;
    }

    if (parsed.code) {
      setPairingCode(parsed.code);
      return;
    }

    // Raw URL typed/pasted without a code
    setCandidateUrls([raw.trim()]);
    setSelectedUrl(raw.trim());
    setProbeResults(null);
    setProbing(false);
  }

  function handleQrDecoded(rawText: string) {
    setShowScanner(false);
    applySmartPairingText(rawText);
    const parsed = parsePairingInput(rawText);
    if (!parsed.matchedCombined) {
      setDirectError(t("fleet.connectMachine.invalidQr", { pairScheme: BRAND.pairScheme }));
    }
  }

  async function handleConnectSubmit(e: React.FormEvent) {
    e.preventDefault();
    setDirectError(null);

    const parsedCombined = parsePairingInput(smartInput);
    const urlToUse = (selectedUrl || parsedCombined.url || smartInput).trim();
    const codeToUse = (pairingCode || parsedCombined.code || "").trim();

    if (!urlToUse) {
      setDirectError(t("fleet.connectMachine.missingUrlError"));
      return;
    }
    if (!codeToUse) {
      setDirectError(t("fleet.connectMachine.missingCodeError"));
      return;
    }

    const alternateUrls = candidateUrls.filter((u) => u !== urlToUse);
    const tags = tagsText
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);

    setConnecting(true);
    try {
      const { node } = await vaelApi.connectNode({
        url: urlToUse,
        ...(alternateUrls.length > 0 ? { alternateUrls } : {}),
        pairingCode: codeToUse,
        ...(alias.trim() ? { name: alias.trim() } : {}),
        ...(tags.length > 0 ? { tags } : {}),
        ...(sshHost.trim() ? { sshHost: sshHost.trim() } : {}),
      });
      probeSeqRef.current += 1;
      setSmartInput("");
      setCandidateUrls([]);
      setSelectedUrl("");
      setPairingCode("");
      setProbeResults(null);
      setProbing(false);
      setAlias("");
      setTagsText("");
      setSshHost("");
      setShowOptional(false);
      setShowManual(false);
      setShowScanner(false);
      onConnected(node);
      onOpenChange(false);
    } catch (err) {
      setDirectError(err instanceof Error ? err.message : t("fleet.connectMachine.connectFailed"));
    } finally {
      setConnecting(false);
    }
  }

  async function handleGenerateNatCode() {
    setIssuingCode(true);
    setNatError(null);
    setJoinedNode(null);
    try {
      baselineNodeIdsRef.current = new Set(storeNodes.map((n) => n.id));
      issuedAtRef.current = Date.now();
      const { pairingCode: created } = await vaelApi.createHubPairingCode(600);
      setIssuedCode(created);
      setNowTick(Date.now());
    } catch (err) {
      setNatError(
        err instanceof Error ? err.message : t("fleet.connectMachine.generateCodeFailed"),
      );
    } finally {
      setIssuingCode(false);
    }
  }

  const reachableCount = useMemo(
    () => (probeResults ? probeResults.filter((r) => r.reachable).length : 0),
    [probeResults],
  );
  const probeState: "probing" | "ready" | "unreachable" = probing
    ? "probing"
    : probeResults && reachableCount === 0
      ? "unreachable"
      : "ready";

  const showProbeLedger = Boolean(
    pairingCode && (probing || probeResults || candidateUrls.length > 0),
  );

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className={ui.dialogBackdrop} />
        <Dialog.Popup className={ui.dialogPopup}>
          <div className={styles.dialogHeader}>
            <div>
              <Dialog.Title className={ui.dialogTitle}>
                {repairNode
                  ? t("fleet.connectMachine.titleRepair", { name: repairNode.name })
                  : t("fleet.connectMachine.titleConnect")}
              </Dialog.Title>
              <Dialog.Description className={ui.dialogDesc}>
                {repairNode
                  ? t("fleet.connectMachine.descRepair", { name: repairNode.name })
                  : t("fleet.connectMachine.descConnect")}
              </Dialog.Description>
            </div>
            <button
              type="button"
              className={`${ui.btn} ${ui.btnGhost}`}
              aria-label={t("fleet.connectMachine.closeDialogAria")}
              style={{ padding: 6 }}
              onClick={() => onOpenChange(false)}
            >
              <X size={15} />
            </button>
          </div>

          <Tabs.Root value={tab} onValueChange={(v) => setTab(v as ConnectDialogTab)}>
            <Tabs.List className={ui.tabsList}>
              <Tabs.Tab value="direct" className={ui.tabTrigger}>
                {t("fleet.connectMachine.tabDirect")}
              </Tabs.Tab>
              <Tabs.Tab value="nat" className={ui.tabTrigger}>
                {t("fleet.connectMachine.tabNat")}
              </Tabs.Tab>
            </Tabs.List>

            <Tabs.Panel value="direct" className={ui.tabPanel}>
              <div className={styles.prepStrip}>
                <span className={styles.prepLabel}>
                  {rich("fleet.connectMachine.prepDirect", undefined, {
                    mono: (children) => <span className="mono">{children}</span>,
                  })}
                </span>
                <div className={styles.commandRow}>
                  <pre className={styles.commandCode}>{BRAND.cli} node serve</pre>
                  <button
                    type="button"
                    className={ui.btn}
                    onClick={() => void copyText("serve", `${BRAND.cli} node serve`)}
                  >
                    {copiedKey === "serve" ? <Check size={13} /> : <Copy size={13} />}
                    {copiedKey === "serve" ? t("common.actions.copied") : t("common.actions.copy")}
                  </button>
                </div>
              </div>

              <form
                onSubmit={(e) => void handleConnectSubmit(e)}
                style={{ display: "flex", flexDirection: "column", gap: 12 }}
              >
                <div className={ui.field}>
                  <label className={ui.fieldLabel} htmlFor="vael-smart-pair">
                    {t("fleet.connectMachine.pairingInputLabel")}
                  </label>
                  <div className={styles.inputActionRow}>
                    <input
                      id="vael-smart-pair"
                      type="text"
                      className={styles.smartPairInput}
                      placeholder={t("fleet.connectMachine.pairingInputPlaceholder", {
                        pairScheme: BRAND.pairScheme,
                      })}
                      value={smartInput}
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(e) => applySmartPairingText(e.target.value)}
                    />
                    <button
                      type="button"
                      className={`${ui.btn} ${styles.qrTriggerBtn}`}
                      onClick={() => setShowScanner((v) => !v)}
                    >
                      {liveCameraSupported ? <QrCode size={14} /> : <Camera size={14} />}
                      {showScanner
                        ? t("common.actions.close")
                        : liveCameraSupported
                          ? t("fleet.connectMachine.scanQr")
                          : t("fleet.connectMachine.qrPhoto")}
                    </button>
                  </div>
                </div>

                {showScanner && (
                  <QrScannerPanel
                    onScanned={handleQrDecoded}
                    onClose={() => setShowScanner(false)}
                  />
                )}

                {showProbeLedger && (
                  <div className={styles.probeLedger} data-state={probeState}>
                    <div className={styles.probeHead}>
                      <span className={styles.probeTitle}>
                        {probing
                          ? t("fleet.connectMachine.probingCandidates", {
                              count: candidateUrls.length,
                            })
                          : probeResults
                            ? reachableCount > 0
                              ? transportCheck?.encrypted
                                ? t("fleet.connectMachine.routeVerifiedEncrypted")
                                : t("fleet.connectMachine.routeVerifiedDirect")
                              : t("fleet.connectMachine.noCandidateResponded")
                            : t("fleet.connectMachine.readyToConnect")}
                      </span>
                      <span className={styles.probeCodeChip}>{pairingCode}</span>
                    </div>

                    <div className={styles.routeList}>
                      {(
                        probeResults ??
                        candidateUrls.map((url) => ({
                          url,
                          reachable: false,
                          latencyMs: null,
                          nodeId: null,
                          appVersion: null,
                          paired: null,
                          transportKind: assessTransportSecurity(url)?.kind ?? null,
                          encrypted: Boolean(assessTransportSecurity(url)?.encrypted),
                          error: null,
                        }))
                      ).map((entry) => {
                        const isSelected = entry.url === selectedUrl;
                        const status = probing
                          ? "probing"
                          : !probeResults
                            ? isSelected
                              ? "selected"
                              : "standby"
                            : !entry.reachable
                              ? "dead"
                              : isSelected
                                ? "selected"
                                : "standby";
                        const transportTag = transportBadgeLabel(entry.transportKind);
                        const badgeText = probing
                          ? t("fleet.connectMachine.probing")
                          : !probeResults
                            ? (transportTag ?? t("fleet.connectMachine.candidate"))
                            : !entry.reachable
                              ? (entry.error ?? t("fleet.connectMachine.unreachable"))
                              : isSelected
                                ? t("fleet.connectMachine.routeSelected", {
                                    ms: entry.latencyMs ?? 0,
                                  })
                                : t("fleet.connectMachine.routeStandby", {
                                    ms: entry.latencyMs ?? 0,
                                  });

                        return (
                          <button
                            key={entry.url}
                            type="button"
                            className={styles.routeRow}
                            data-status={status}
                            disabled={Boolean(probeResults && !entry.reachable)}
                            onClick={() => setSelectedUrl(entry.url)}
                          >
                            <span className={styles.routeDot} />
                            <span className={styles.routeHost}>
                              {formatEndpointHost(entry.url)}
                              {transportTag ? ` (${transportTag})` : ""}
                            </span>
                            <span className={styles.routeBadge} data-tone={status}>
                              {badgeText}
                            </span>
                          </button>
                        );
                      })}
                    </div>

                    {probeResults && reachableCount > 1 && (
                      <span className={styles.fieldHint}>
                        {t("fleet.connectMachine.overrideRouteHint")}
                      </span>
                    )}
                  </div>
                )}

                <button
                  type="button"
                  className={styles.disclosureBtn}
                  onClick={() => setShowManual((v) => !v)}
                >
                  {showManual ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  {t("fleet.connectMachine.enterSeparately")}
                </button>

                {showManual && (
                  <div className={styles.optionalGroup}>
                    <div className={ui.field}>
                      <label className={ui.fieldLabel} htmlFor="vael-machine-url">
                        {t("fleet.connectMachine.machineUrlLabel")}
                      </label>
                      <input
                        id="vael-machine-url"
                        type="text"
                        className={ui.input}
                        placeholder={`http://gpu-box.ts.net:${BRAND.defaultNodePort}`}
                        value={selectedUrl}
                        autoComplete="off"
                        spellCheck={false}
                        onChange={(e) => {
                          const next = e.target.value;
                          setSelectedUrl(next);
                          setCandidateUrls(next.trim() ? [next.trim()] : []);
                          setProbeResults(null);
                        }}
                      />
                    </div>
                    <div className={ui.field}>
                      <label className={ui.fieldLabel} htmlFor="vael-pairing-code">
                        {t("fleet.connectMachine.pairingCodeLabel")}
                      </label>
                      <input
                        id="vael-pairing-code"
                        type="text"
                        className={styles.codeInput}
                        placeholder="XXXX-XXXX-XXXX"
                        value={pairingCode}
                        autoComplete="off"
                        spellCheck={false}
                        onChange={(e) => setPairingCode(formatPairingCodeInput(e.target.value))}
                      />
                    </div>
                  </div>
                )}

                {transportCheck?.shouldWarn && (
                  <div className={styles.securityCallout}>
                    <span className={ui.row} style={{ gap: 6, alignItems: "flex-start" }}>
                      <ShieldAlert
                        size={14}
                        color="var(--brand-gold)"
                        style={{ marginTop: 1, flexShrink: 0 }}
                      />
                      <span>{t("fleet.connectMachine.plainHttpWarning")}</span>
                    </span>
                  </div>
                )}

                <button
                  type="button"
                  className={styles.disclosureBtn}
                  onClick={() => setShowOptional((v) => !v)}
                >
                  {showOptional ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  {t("fleet.connectMachine.optionalFieldsToggle")}
                </button>

                {showOptional && (
                  <div className={styles.optionalGroup}>
                    <div className={styles.editGrid}>
                      <div className={ui.field}>
                        <label className={ui.fieldLabel} htmlFor="vael-machine-alias">
                          {t("fleet.connectMachine.machineNameLabel")}
                        </label>
                        <input
                          id="vael-machine-alias"
                          type="text"
                          className={ui.input}
                          placeholder={t("fleet.connectMachine.machineNamePlaceholder")}
                          value={alias}
                          onChange={(e) => setAlias(e.target.value)}
                        />
                      </div>
                      <div className={ui.field}>
                        <label className={ui.fieldLabel} htmlFor="vael-machine-ssh">
                          {t("fleet.connectMachine.sshHostLabel")}
                        </label>
                        <input
                          id="vael-machine-ssh"
                          type="text"
                          className={ui.input}
                          placeholder="gpu-box.tailnet"
                          value={sshHost}
                          onChange={(e) => setSshHost(e.target.value)}
                        />
                      </div>
                    </div>
                    <div className={ui.field}>
                      <label className={ui.fieldLabel} htmlFor="vael-machine-tags">
                        {t("fleet.connectMachine.capabilityTagsLabel")}
                      </label>
                      <input
                        id="vael-machine-tags"
                        type="text"
                        className={ui.input}
                        placeholder="linux, gpu, cuda"
                        value={tagsText}
                        onChange={(e) => setTagsText(e.target.value)}
                      />
                    </div>
                  </div>
                )}

                {directError && <div className={styles.errorCallout}>{directError}</div>}

                <div className={ui.dialogActions}>
                  <button
                    type="button"
                    className={ui.btn}
                    disabled={connecting}
                    onClick={() => onOpenChange(false)}
                  >
                    {t("common.actions.cancel")}
                  </button>
                  <button
                    type="submit"
                    className={`${ui.btn} ${ui.btnPrimary}`}
                    disabled={connecting || !effectiveUrl || !pairingCode.trim()}
                  >
                    <Link2 size={14} />
                    {connecting
                      ? t("common.status.connecting")
                      : t("fleet.connectMachine.connectAction")}
                  </button>
                </div>
              </form>
            </Tabs.Panel>

            <Tabs.Panel value="nat" className={ui.tabPanel}>
              <p className={ui.dialogDesc}>{t("fleet.connectMachine.natDescription")}</p>

              {showLoopbackWarning && (
                <div className={styles.loopbackCallout}>
                  <strong>{t("fleet.connectMachine.loopbackWarningTitle")}</strong>
                  <span>
                    {rich("fleet.connectMachine.loopbackWarningBody", undefined, {
                      mono: (children) => <span className="mono">{children}</span>,
                    })}
                  </span>
                </div>
              )}

              <div className={ui.field}>
                <span className={ui.fieldLabel}>{t("fleet.connectMachine.hubAddressLabel")}</span>
                <Select
                  value={selectedHubOption}
                  options={hubAddressOptions}
                  onChange={setSelectedHubOption}
                  mono={selectedHubOption !== CUSTOM_HUB_VALUE}
                  ariaLabel={t("fleet.connectMachine.hubAddressLabel")}
                />
              </div>

              {selectedHubOption === CUSTOM_HUB_VALUE && (
                <div className={ui.field}>
                  <label className={ui.fieldLabel} htmlFor="vael-custom-hub-url">
                    {t("fleet.connectMachine.customHubUrlLabel")}
                  </label>
                  <input
                    id="vael-custom-hub-url"
                    type="text"
                    className={ui.input}
                    placeholder={t("fleet.connectMachine.customHubUrlPlaceholder", {
                      port: BRAND.defaultHubPort,
                    })}
                    value={customHubUrl}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => setCustomHubUrl(e.target.value)}
                  />
                </div>
              )}

              {!issuedCode ? (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div>
                    <button
                      type="button"
                      className={`${ui.btn} ${ui.btnPrimary}`}
                      disabled={issuingCode}
                      onClick={() => void handleGenerateNatCode()}
                    >
                      <KeyRound size={14} />
                      {issuingCode
                        ? t("fleet.connectMachine.generating")
                        : t("fleet.connectMachine.generateCode")}
                    </button>
                  </div>
                  <span className={styles.hintText}>{t("fleet.connectMachine.natCodeHint")}</span>
                </div>
              ) : (
                <div className={styles.issuedCodeBox} data-joined={Boolean(joinedNode)}>
                  <div className={styles.issuedHeader}>
                    <span className={styles.issuedCodeValue}>{issuedCode.code}</span>
                    <span className={styles.countdown} data-expired={isIssuedExpired}>
                      {joinedNode
                        ? t("fleet.connectMachine.paired")
                        : formatRemaining(issuedCode.expiresAt, nowTick)}
                    </span>
                  </div>

                  {natJoinCommand && (
                    <div className={styles.commandRow}>
                      <pre className={styles.commandCode}>{natJoinCommand}</pre>
                      <button
                        type="button"
                        className={ui.btn}
                        disabled={isIssuedExpired}
                        onClick={() => void copyText("nat-cmd", natJoinCommand)}
                      >
                        {copiedKey === "nat-cmd" ? <Check size={13} /> : <Copy size={13} />}
                        {copiedKey === "nat-cmd"
                          ? t("common.actions.copied")
                          : t("common.actions.copy")}
                      </button>
                    </div>
                  )}

                  <div className={styles.waitStrip}>
                    {joinedNode ? (
                      <span className={styles.joinedNotice}>
                        <Check size={14} />
                        {t("fleet.connectMachine.connectedTo", { name: joinedNode.name })}
                      </span>
                    ) : (
                      <span>
                        <span className={styles.waitDot} />
                        {t("fleet.connectMachine.waitingForJoin")}
                      </span>
                    )}
                    <button
                      type="button"
                      className={`${ui.btn} ${ui.btnGhost}`}
                      disabled={issuingCode}
                      onClick={() => void handleGenerateNatCode()}
                    >
                      <RefreshCw size={12} />
                      {issuingCode
                        ? t("fleet.connectMachine.generating")
                        : t("fleet.connectMachine.newCode")}
                    </button>
                  </div>
                </div>
              )}

              {natError && <div className={styles.errorCallout}>{natError}</div>}

              <div className={ui.dialogActions}>
                <button type="button" className={ui.btn} onClick={() => onOpenChange(false)}>
                  {t("common.actions.done")}
                </button>
              </div>
            </Tabs.Panel>
          </Tabs.Root>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
