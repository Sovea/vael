import { Dialog } from "@base-ui/react/dialog";
import { Tabs } from "@base-ui/react/tabs";
import {
  assessTransportSecurity,
  BRAND,
  defaultHubUrl,
  formatPairingCodeInput,
  type HubPairingCodeRecord,
  type NodeRecord,
  parsePairingInput,
} from "@vael/shared";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  KeyRound,
  Link2,
  RefreshCw,
  ShieldAlert,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { vaelApi } from "../api/client.js";
import styles from "../styles/machines.module.css";
import ui from "../styles/ui.module.css";

export type ConnectDialogTab = "direct" | "nat";

function formatRemaining(expiresAt: number, now: number): string {
  const diffSec = Math.max(0, Math.floor((expiresAt - now) / 1000));
  if (diffSec === 0) return "Expired";
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  return `Expires in ${mins}m ${String(secs).padStart(2, "0")}s`;
}

export function ConnectMachineDialog({
  open,
  initialTab = "direct",
  onOpenChange,
  onConnected,
}: {
  open: boolean;
  initialTab?: ConnectDialogTab;
  onOpenChange: (open: boolean) => void;
  onConnected: (node: NodeRecord) => void;
}) {
  const [tab, setTab] = useState<ConnectDialogTab>(initialTab);

  // Direct link state (Hub -> Node)
  const [machineUrl, setMachineUrl] = useState("");
  const [pairingCode, setPairingCode] = useState("");
  const [smartPasteHit, setSmartPasteHit] = useState(false);
  const [showOptional, setShowOptional] = useState(false);
  const [alias, setAlias] = useState("");
  const [tagsText, setTagsText] = useState("");
  const [sshHost, setSshHost] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [directError, setDirectError] = useState<string | null>(null);

  // Behind NAT state (Node -> Hub via one-time pairing code)
  const [issuedCode, setIssuedCode] = useState<HubPairingCodeRecord | null>(null);
  const [issuingCode, setIssuingCode] = useState(false);
  const [natError, setNatError] = useState<string | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());

  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setTab(initialTab);
    setDirectError(null);
    setNatError(null);
    setSmartPasteHit(false);
  }, [open, initialTab]);

  useEffect(() => {
    if (!open || !issuedCode) return;
    setNowTick(Date.now());
    const id = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [open, issuedCode]);

  const transportCheck = useMemo(() => {
    if (!machineUrl.trim()) return null;
    return assessTransportSecurity(machineUrl);
  }, [machineUrl]);

  const hubOrigin = typeof window !== "undefined" ? window.location.origin : defaultHubUrl();

  const natJoinCommand = issuedCode
    ? `${BRAND.cli} node join ${hubOrigin} --code ${issuedCode.code}`
    : null;

  const isIssuedExpired = issuedCode ? issuedCode.expiresAt <= nowTick : false;

  async function copyText(key: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((curr) => (curr === key ? null : curr));
      }, 1800);
    } catch {
      // Ignore clipboard failure
    }
  }

  function applySmartInput(raw: string, sourceField: "url" | "code"): boolean {
    const parsed = parsePairingInput(raw);
    if (parsed.matchedCombined && parsed.url && parsed.code) {
      setMachineUrl(parsed.url);
      setPairingCode(parsed.code);
      setSmartPasteHit(true);
      setDirectError(null);
      return true;
    }
    if (sourceField === "url") {
      setMachineUrl(raw);
    } else {
      setPairingCode(formatPairingCodeInput(raw));
    }
    setSmartPasteHit(false);
    return false;
  }

  async function handleConnectSubmit(e: React.FormEvent) {
    e.preventDefault();
    setDirectError(null);

    const parsedCombined = parsePairingInput(machineUrl);
    const effectiveUrl = (parsedCombined.url ?? machineUrl).trim();
    const effectiveCode = (pairingCode || parsedCombined.code || "").trim();

    if (!effectiveUrl) {
      setDirectError(`Enter the machine URL printed by ${BRAND.cli} node serve.`);
      return;
    }
    if (!effectiveCode) {
      setDirectError("Enter the 12-character pairing code from the remote machine.");
      return;
    }

    const tags = tagsText
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);

    setConnecting(true);
    try {
      const { node } = await vaelApi.connectNode({
        url: effectiveUrl,
        pairingCode: effectiveCode,
        ...(alias.trim() ? { name: alias.trim() } : {}),
        ...(tags.length > 0 ? { tags } : {}),
        ...(sshHost.trim() ? { sshHost: sshHost.trim() } : {}),
      });
      setMachineUrl("");
      setPairingCode("");
      setAlias("");
      setTagsText("");
      setSshHost("");
      setShowOptional(false);
      setSmartPasteHit(false);
      onConnected(node);
      onOpenChange(false);
    } catch (err) {
      setDirectError(err instanceof Error ? err.message : "Failed to connect machine.");
    } finally {
      setConnecting(false);
    }
  }

  async function handleGenerateNatCode() {
    setIssuingCode(true);
    setNatError(null);
    try {
      const { pairingCode: created } = await vaelApi.createHubPairingCode(600);
      setIssuedCode(created);
      setNowTick(Date.now());
    } catch (err) {
      setNatError(err instanceof Error ? err.message : "Failed to generate pairing code.");
    } finally {
      setIssuingCode(false);
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className={ui.dialogBackdrop} />
        <Dialog.Popup className={ui.dialogPopup}>
          <div className={styles.dialogHeader}>
            <div>
              <Dialog.Title className={ui.dialogTitle}>Connect machine</Dialog.Title>
              <Dialog.Description className={ui.dialogDesc}>
                Pair a remote execution host with this hub using a one-time pairing code.
              </Dialog.Description>
            </div>
            <button
              type="button"
              className={`${ui.btn} ${ui.btnGhost}`}
              aria-label="Close dialog"
              style={{ padding: 6 }}
              onClick={() => onOpenChange(false)}
            >
              <X size={15} />
            </button>
          </div>

          <Tabs.Root value={tab} onValueChange={(v) => setTab(v as ConnectDialogTab)}>
            <Tabs.List className={ui.tabsList}>
              <Tabs.Tab value="direct" className={ui.tabTrigger}>
                Direct link
              </Tabs.Tab>
              <Tabs.Tab value="nat" className={ui.tabTrigger}>
                Behind NAT
              </Tabs.Tab>
            </Tabs.List>

            <Tabs.Panel value="direct" className={ui.tabPanel}>
              <div className={styles.prepStrip}>
                <span className={styles.prepLabel}>
                  On the remote machine, start the node service to print its URL and one-time code.
                  If it is already running, run <span className="mono">{BRAND.cli} node pair</span>.
                </span>
                <div className={styles.commandRow}>
                  <pre className={styles.commandCode}>{BRAND.cli} node serve</pre>
                  <button
                    type="button"
                    className={ui.btn}
                    onClick={() => void copyText("serve", `${BRAND.cli} node serve`)}
                  >
                    {copiedKey === "serve" ? <Check size={13} /> : <Copy size={13} />}
                    {copiedKey === "serve" ? "Copied" : "Copy"}
                  </button>
                </div>
              </div>

              <form
                onSubmit={(e) => void handleConnectSubmit(e)}
                style={{ display: "flex", flexDirection: "column", gap: 12 }}
              >
                <div className={ui.field}>
                  <label className={ui.fieldLabel} htmlFor="vael-machine-url">
                    Machine URL or pairing string
                  </label>
                  <input
                    id="vael-machine-url"
                    type="text"
                    className={ui.input}
                    placeholder={`http://gpu-box.ts.net:${BRAND.defaultNodePort} or ${BRAND.pairScheme}://...`}
                    value={machineUrl}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => applySmartInput(e.target.value, "url")}
                  />
                  <span className={styles.fieldHint}>
                    Paste the full <span className="mono">{BRAND.pairScheme}://</span> string into
                    either field to fill both automatically.
                  </span>
                </div>

                <div className={ui.field}>
                  <label className={ui.fieldLabel} htmlFor="vael-pairing-code">
                    Pairing code
                  </label>
                  <input
                    id="vael-pairing-code"
                    type="text"
                    className={styles.codeInput}
                    placeholder="XXXX-XXXX-XXXX"
                    value={pairingCode}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => applySmartInput(e.target.value, "code")}
                  />
                  {smartPasteHit && (
                    <span className={styles.smartPasteNotice}>
                      <Check size={13} /> Filled URL and pairing code from pasted string
                    </span>
                  )}
                </div>

                {transportCheck?.shouldWarn && (
                  <div className={styles.securityCallout}>
                    <span className={ui.row} style={{ gap: 6, alignItems: "flex-start" }}>
                      <ShieldAlert
                        size={14}
                        color="var(--brand-gold)"
                        style={{ marginTop: 1, flexShrink: 0 }}
                      />
                      <span>
                        Plain HTTP over a network exposes the pairing exchange in transit. Prefer a
                        Tailscale address, HTTPS reverse proxy, or SSH tunnel when crossing
                        untrusted networks.
                      </span>
                    </span>
                  </div>
                )}

                <button
                  type="button"
                  className={styles.disclosureBtn}
                  onClick={() => setShowOptional((v) => !v)}
                >
                  {showOptional ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  Alias, capability tags, and SSH host (optional)
                </button>

                {showOptional && (
                  <div className={styles.optionalGroup}>
                    <div className={styles.editGrid}>
                      <div className={ui.field}>
                        <label className={ui.fieldLabel} htmlFor="vael-machine-alias">
                          Machine name
                        </label>
                        <input
                          id="vael-machine-alias"
                          type="text"
                          className={ui.input}
                          placeholder="Leave blank to use remote hostname"
                          value={alias}
                          onChange={(e) => setAlias(e.target.value)}
                        />
                      </div>
                      <div className={ui.field}>
                        <label className={ui.fieldLabel} htmlFor="vael-machine-ssh">
                          SSH host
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
                        Capability tags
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
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className={`${ui.btn} ${ui.btnPrimary}`}
                    disabled={connecting || !machineUrl.trim() || !pairingCode.trim()}
                  >
                    <Link2 size={14} />
                    {connecting ? "Connecting..." : "Connect machine"}
                  </button>
                </div>
              </form>
            </Tabs.Panel>

            <Tabs.Panel value="nat" className={ui.tabPanel}>
              <p className={ui.dialogDesc}>
                Use this when the remote machine sits behind a firewall or home NAT and cannot
                accept incoming connections. The one-time code exchanges for a scoped machine
                credential without exposing this hub&apos;s master token.
              </p>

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
                      {issuingCode ? "Generating..." : "Generate pairing code"}
                    </button>
                  </div>
                  <span className={styles.hintText}>
                    Single-use and valid for 10 minutes. Run the generated command on the remote
                    machine to open an outbound WebSocket to this hub.
                  </span>
                </div>
              ) : (
                <div className={styles.issuedCodeBox}>
                  <div className={styles.issuedHeader}>
                    <span className={styles.issuedCodeValue}>{issuedCode.code}</span>
                    <span className={styles.countdown} data-expired={isIssuedExpired}>
                      {formatRemaining(issuedCode.expiresAt, nowTick)}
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
                        {copiedKey === "nat-cmd" ? "Copied" : "Copy"}
                      </button>
                    </div>
                  )}

                  <div className={ui.rowBetween}>
                    <span className={styles.hintText}>
                      Saves a per-machine credential in{" "}
                      <span className="mono">~/{BRAND.nodeDataDirName}</span> and starts
                      persistently in the background.
                    </span>
                    <button
                      type="button"
                      className={`${ui.btn} ${ui.btnGhost}`}
                      disabled={issuingCode}
                      onClick={() => void handleGenerateNatCode()}
                    >
                      <RefreshCw size={12} />
                      {issuingCode ? "Generating..." : "New code"}
                    </button>
                  </div>
                </div>
              )}

              {natError && <div className={styles.errorCallout}>{natError}</div>}

              <div className={ui.dialogActions}>
                <button type="button" className={ui.btn} onClick={() => onOpenChange(false)}>
                  Done
                </button>
              </div>
            </Tabs.Panel>
          </Tabs.Root>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
