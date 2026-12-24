import { Dialog } from "@base-ui/react/dialog";
import { Switch } from "@base-ui/react/switch";
import {
  type AgentAuthMethod,
  type AgentCatalogEntry,
  type AgentSetupProgress,
  type AuthSessionState,
  BRAND,
  type NodeRecord,
  type PermissionMode,
  parseShellArgs,
} from "@vael/shared";
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Download,
  ExternalLink,
  KeyRound,
  LogIn,
  LogOut,
  Network,
  Plus,
  Radar,
  RefreshCw,
  Search,
  Server,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { vaelApi } from "../api/client.js";
import { getMachineBeaconState, resolveDefaultOnlineNodeId } from "../lib/machines.js";
import {
  getAgentsForNode,
  isLocalMachine,
  type ProviderSelection,
  resolveInitialProviderSelection,
  sortProviderNodes,
} from "../lib/providers.js";
import { agentProgressKey, useVaelStore } from "../store/vael-store.js";
import styles from "../styles/providers.module.css";
import ui from "../styles/ui.module.css";
import {
  PERMISSION_MODE_META,
  PermissionModeSegmented,
  SegmentedControl,
  VaelSelect,
} from "./Primitives.js";

function formatBytesMb(bytes: number): string {
  if (bytes < 1024 * 1024) {
    return `${Math.max(0.1, bytes / 1024).toFixed(0)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatRate(bytesPerSec: number): string {
  if (bytesPerSec >= 1024 * 1024) {
    return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
  }
  return `${Math.max(1, Math.round(bytesPerSec / 1024))} KB/s`;
}

function formatDurationCompact(sec: number): string {
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}m ${s}s`;
}

function isProgressInFlight(progress: AgentSetupProgress | null | undefined): boolean {
  if (!progress) return false;
  return (
    progress.stage === "queued" ||
    progress.stage === "downloading" ||
    progress.stage === "verifying" ||
    progress.stage === "extracting" ||
    progress.stage === "probing"
  );
}

function progressShortStatus(progress: AgentSetupProgress): string {
  if (progress.stage === "queued") return "Queued";
  if (progress.stage === "downloading") {
    if (typeof progress.percent === "number") return `Downloading ${progress.percent}%`;
    return "Downloading...";
  }
  if (progress.stage === "verifying") return "Verifying...";
  if (progress.stage === "extracting") return "Extracting...";
  if (progress.stage === "probing") return "Probing ACP...";
  if (progress.stage === "error") return "Install failed";
  if (progress.stage === "cancelled") return "Cancelled";
  return "Done";
}

function nodeProxyLabel(node: NodeRecord | null): string {
  if (!node) return "Direct";
  if (node.proxy.mode === "custom" && node.proxy.url) {
    return `Custom (${node.proxy.url})`;
  }
  if (node.proxy.mode === "direct") {
    return "Direct";
  }
  if (node.detectedSystemProxy) {
    return `System env (${node.detectedSystemProxy})`;
  }
  return "Auto (direct)";
}

function SetupProgressCard({
  progress,
  compact = false,
  onCancel,
  onRetry,
  onDismiss,
  onConfigureProxy,
}: {
  progress: AgentSetupProgress;
  compact?: boolean;
  onCancel?: () => void;
  onRetry?: () => void;
  onDismiss?: () => void;
  onConfigureProxy?: () => void;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const isStalled = Boolean(progress.stalled && isProgressInFlight(progress));

  useEffect(() => {
    if (!isStalled || !progress.stallDeadlineAt) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => setNowMs(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [isStalled, progress.stallDeadlineAt]);

  const hasPercent = typeof progress.percent === "number" && progress.stage === "downloading";
  const tone =
    progress.stage === "error"
      ? "error"
      : progress.stage === "completed"
        ? "completed"
        : progress.stage === "cancelled"
          ? "cancelled"
          : progress.stage === "queued"
            ? "queued"
            : isStalled
              ? "stalled"
              : "active";

  const metricsLabel = (() => {
    if (progress.stage === "queued") return "Queued";
    if (progress.stage === "downloading") {
      if (
        typeof progress.downloadedBytes === "number" &&
        typeof progress.totalBytes === "number" &&
        progress.totalBytes > 0
      ) {
        return `${formatBytesMb(progress.downloadedBytes)} / ${formatBytesMb(progress.totalBytes)}${hasPercent ? ` (${progress.percent}%)` : ""}`;
      }
      if (typeof progress.downloadedBytes === "number" && progress.downloadedBytes > 0) {
        return formatBytesMb(progress.downloadedBytes);
      }
      return "Connecting";
    }
    if (progress.stage === "verifying") return "Verifying";
    if (progress.stage === "extracting") return "Extracting";
    if (progress.stage === "probing") return "Probing ACP";
    if (progress.stage === "completed") return "Done";
    if (progress.stage === "cancelled") return "Cancelled";
    return "Failed";
  })();

  const detailText = (() => {
    if (isStalled && progress.stallDeadlineAt) {
      const remainingSec = Math.max(0, Math.ceil((progress.stallDeadlineAt - nowMs) / 1_000));
      const stalledForSec =
        typeof progress.stalledForMs === "number" ? Math.floor(progress.stalledForMs / 1_000) : 5;
      return `No data received for ${stalledForSec}s — timing out in ${remainingSec}s unless transfer resumes`;
    }
    if (progress.detail) return progress.detail;
    if (
      progress.stage === "downloading" &&
      typeof progress.bytesPerSec === "number" &&
      progress.bytesPerSec > 0
    ) {
      const rate = formatRate(progress.bytesPerSec);
      if (
        typeof progress.totalBytes === "number" &&
        typeof progress.downloadedBytes === "number" &&
        progress.totalBytes > progress.downloadedBytes
      ) {
        const etaSec = Math.max(
          1,
          Math.round((progress.totalBytes - progress.downloadedBytes) / progress.bytesPerSec),
        );
        return `${rate} · ~${formatDurationCompact(etaSec)} left`;
      }
      return rate;
    }
    if (progress.stage === "error") {
      return "Check outbound network or proxy settings on the target machine and retry.";
    }
    return null;
  })();

  const showCancel = Boolean(onCancel && progress.cancellable && isProgressInFlight(progress));
  const showRetry = Boolean(onRetry && (progress.stage === "error" || isStalled));
  const showProxyAction = Boolean(onConfigureProxy && (progress.stage === "error" || isStalled));
  const showDismiss = Boolean(
    onDismiss && (progress.stage === "error" || progress.stage === "cancelled"),
  );

  return (
    <div
      className={
        compact ? `${styles.progressCard} ${styles.progressCardCompact}` : styles.progressCard
      }
      data-tone={tone}
    >
      <div className={styles.progressHeader}>
        <span className={ui.row} style={{ gap: 7, minWidth: 0 }}>
          {progress.stage === "queued" ? (
            <Clock size={13} color="var(--text-muted)" style={{ flexShrink: 0 }} />
          ) : (
            <Download
              size={13}
              color={
                tone === "error"
                  ? "var(--status-failed)"
                  : tone === "completed"
                    ? "var(--status-review)"
                    : "var(--brand-gold)"
              }
              style={{ flexShrink: 0 }}
            />
          )}
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {progress.message}
          </span>
        </span>
        <span className={styles.progressMetrics}>{metricsLabel}</span>
      </div>

      {progress.stage !== "error" && progress.stage !== "cancelled" && (
        <div className={styles.progressTrack}>
          {hasPercent ? (
            <div className={styles.progressFill} style={{ width: `${progress.percent}%` }} />
          ) : progress.stage === "completed" ? (
            <div className={styles.progressFill} style={{ width: "100%" }} />
          ) : progress.stage === "queued" ? (
            <div className={styles.progressQueuedBar} />
          ) : (
            <div className={styles.progressIndeterminate} />
          )}
        </div>
      )}

      {(detailText || showCancel || showRetry || showProxyAction || showDismiss) && (
        <div className={styles.progressFooter}>
          <span
            className={`${styles.progressDetail} ${progress.stage === "probing" && !isStalled ? "mono" : ""}`}
            title={detailText ?? undefined}
          >
            {detailText ?? ""}
          </span>
          {(showProxyAction || showRetry || showCancel || showDismiss) && (
            <div className={styles.progressActions}>
              {showProxyAction && (
                <button
                  type="button"
                  className={`${ui.btn} ${ui.btnGhost}`}
                  style={{ padding: "3px 8px", fontSize: 11.5 }}
                  onClick={onConfigureProxy}
                >
                  <Network size={11} /> Proxy
                </button>
              )}
              {showRetry && (
                <button
                  type="button"
                  className={ui.btn}
                  style={{ padding: "3px 8px", fontSize: 11.5 }}
                  onClick={onRetry}
                >
                  {isStalled ? "Retry now" : "Retry install"}
                </button>
              )}
              {showCancel && (
                <button
                  type="button"
                  className={`${ui.btn} ${ui.btnGhost}`}
                  style={{ padding: "3px 8px", fontSize: 11.5 }}
                  onClick={onCancel}
                >
                  Cancel
                </button>
              )}
              {showDismiss && (
                <button
                  type="button"
                  className={`${ui.btn} ${ui.btnGhost}`}
                  style={{ padding: "3px 8px", fontSize: 11.5 }}
                  onClick={onDismiss}
                >
                  Dismiss
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function isBrowserOnLoopback(): boolean {
  if (typeof window === "undefined") return true;
  const h = window.location.hostname.toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

function ActiveAuthSessionBox({
  session,
  onRespond,
  onRelayCallback,
  onCancel,
  onDismiss,
}: {
  session: AuthSessionState;
  onRespond: (
    action: "accept" | "decline" | "cancel",
    content?: Record<string, unknown>,
  ) => Promise<void>;
  onRelayCallback: (callbackUrl: string) => Promise<{ relayed: boolean; message?: string | null }>;
  onCancel: () => Promise<void>;
  onDismiss: () => void;
}) {
  const nodes = useVaelStore((s) => s.nodes);
  const [formValues, setFormValues] = useState<Record<string, unknown>>({});
  const [submitting, setSubmitting] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copiedSsh, setCopiedSsh] = useState(false);
  const [callbackInput, setCallbackInput] = useState("");
  const [relaying, setRelaying] = useState(false);
  const [relayFeedback, setRelayFeedback] = useState<{
    kind: "ok" | "error";
    text: string;
  } | null>(null);

  const elicitation = session.elicitation ?? null;
  const activeUrl = elicitation?.url ?? session.detectedUrl ?? null;
  const loopback = session.loopbackTarget ?? null;
  const targetNode = nodes.find((n) => n.id === session.nodeId) ?? null;
  const isRemoteSignIn =
    !isBrowserOnLoopback() || (targetNode !== null && targetNode.transport === "ws");
  const isAwaiting = session.status === "starting" || session.status === "awaiting_input";

  const sshHost =
    targetNode?.sshHost ||
    (typeof window !== "undefined" && !isBrowserOnLoopback()
      ? window.location.hostname
      : "<server-host>");
  const sshForwardCmd = loopback
    ? `ssh -N -L ${loopback.port}:127.0.0.1:${loopback.port} ${sshHost}`
    : null;

  async function handleRelaySubmit(e: React.FormEvent) {
    e.preventDefault();
    const trimmed = callbackInput.trim();
    if (!trimmed) return;
    setRelaying(true);
    setRelayFeedback(null);
    try {
      const res = await onRelayCallback(trimmed);
      setCallbackInput("");
      setRelayFeedback({
        kind: res.relayed ? "ok" : "error",
        text: res.relayed
          ? "Callback forwarded to the server node — finishing sign-in..."
          : (res.message ?? "Server rejected the callback URL."),
      });
    } catch (err) {
      setRelayFeedback({
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setRelaying(false);
    }
  }

  async function copySshCommand() {
    if (!sshForwardCmd) return;
    try {
      await navigator.clipboard.writeText(sshForwardCmd);
      setCopiedSsh(true);
      setTimeout(() => setCopiedSsh(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  }

  useEffect(() => {
    if (elicitation?.mode !== "form") return;
    const defaults: Record<string, unknown> = {};
    for (const f of elicitation.fields) {
      if (f.defaultValue !== undefined) defaults[f.name] = f.defaultValue;
      else if (f.type === "boolean") defaults[f.name] = false;
      else defaults[f.name] = "";
    }
    setFormValues(defaults);
  }, [elicitation]);

  async function copyUrl(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // Ignore clipboard failure
    }
  }

  async function handleFormSubmit(e: React.FormEvent) {
    e.preventDefault();
    setSubmitting(true);
    try {
      await onRespond("accept", formValues);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className={styles.elicitationBox}>
      <div className={ui.rowBetween}>
        <div className={ui.row}>
          <LogIn size={14} color="var(--brand-gold)" />
          <strong style={{ fontSize: 13 }}>{session.methodName}</strong>
          <span
            className={ui.badge}
            data-tone={
              session.status === "completed"
                ? "review"
                : session.status === "error"
                  ? "failed"
                  : session.status === "cancelled"
                    ? "closed"
                    : "decision"
            }
          >
            {session.status.replace(/_/g, " ")}
          </span>
        </div>

        {session.status === "starting" || session.status === "awaiting_input" ? (
          <button type="button" className={ui.btn} onClick={() => void onCancel()}>
            Cancel
          </button>
        ) : (
          <button type="button" className={ui.btn} onClick={onDismiss}>
            Dismiss
          </button>
        )}
      </div>

      {session.message && (
        <span style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>{session.message}</span>
      )}

      {/* URL-based Sign-In (ACP elicitation mode="url" OR detected OAuth URL) */}
      {activeUrl && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div className={styles.urlBox}>{activeUrl}</div>
          <div className={ui.row}>
            <a
              href={activeUrl}
              target="_blank"
              rel="noreferrer"
              className={`${ui.btn} ${ui.btnPrimary}`}
              style={{ textDecoration: "none" }}
            >
              <ExternalLink size={13} /> Open Sign-In Page
            </a>
            <button type="button" className={ui.btn} onClick={() => void copyUrl(activeUrl)}>
              <Copy size={13} /> {copied ? "Copied!" : "Copy URL"}
            </button>
            {elicitation?.mode === "url" && (
              <button
                type="button"
                className={`${ui.btn} ${ui.btnSuccess}`}
                disabled={submitting}
                onClick={async () => {
                  setSubmitting(true);
                  try {
                    await onRespond("accept");
                  } finally {
                    setSubmitting(false);
                  }
                }}
              >
                <Check size={13} /> I&apos;ve Completed Sign-In
              </button>
            )}
          </div>

          {/* Loopback OAuth Relay — 2-step paste when signing in remotely */}
          {loopback && isAwaiting && (
            <div className={styles.relaySection}>
              {isRemoteSignIn ? (
                <>
                  <span style={{ fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.5 }}>
                    <strong style={{ color: "var(--text-primary)" }}>
                      Step 2 — Complete remote sign-in:
                    </strong>{" "}
                    After approving in your browser, it will redirect to{" "}
                    <span className="mono">
                      http://{loopback.host}:{loopback.port}
                    </span>{" "}
                    and show an unreachable page. Copy that full URL from your browser&apos;s
                    address bar and paste it here:
                  </span>
                  <form
                    onSubmit={(e) => void handleRelaySubmit(e)}
                    className={ui.row}
                    style={{ flexWrap: "nowrap" }}
                  >
                    <input
                      className={ui.input}
                      style={{ fontFamily: "var(--font-mono)", fontSize: 12 }}
                      placeholder={`http://${loopback.host}:${loopback.port}${loopback.pathname}?code=...`}
                      value={callbackInput}
                      onChange={(e) => setCallbackInput(e.target.value)}
                    />
                    <button
                      type="submit"
                      className={`${ui.btn} ${ui.btnPrimary}`}
                      disabled={!callbackInput.trim() || relaying}
                    >
                      <Check size={13} /> {relaying ? "Relaying..." : "Complete Sign-In"}
                    </button>
                  </form>
                  {sshForwardCmd && (
                    <details className={styles.relayDisclosure}>
                      <summary>Or forward port {loopback.port} over SSH</summary>
                      <div className={styles.sshHintRow}>
                        <code className={styles.sshCode}>{sshForwardCmd}</code>
                        <button
                          type="button"
                          className={ui.btn}
                          onClick={() => void copySshCommand()}
                        >
                          <Copy size={12} /> {copiedSsh ? "Copied" : "Copy"}
                        </button>
                      </div>
                    </details>
                  )}
                </>
              ) : (
                <details className={styles.relayDisclosure}>
                  <summary>Browser didn&apos;t redirect? Paste callback URL manually</summary>
                  <form
                    onSubmit={(e) => void handleRelaySubmit(e)}
                    className={ui.row}
                    style={{ flexWrap: "nowrap", marginTop: 8 }}
                  >
                    <input
                      className={ui.input}
                      style={{ fontFamily: "var(--font-mono)", fontSize: 12 }}
                      placeholder={`http://${loopback.host}:${loopback.port}${loopback.pathname}?code=...`}
                      value={callbackInput}
                      onChange={(e) => setCallbackInput(e.target.value)}
                    />
                    <button
                      type="submit"
                      className={ui.btn}
                      disabled={!callbackInput.trim() || relaying}
                    >
                      <Check size={13} /> {relaying ? "Relaying..." : "Submit"}
                    </button>
                  </form>
                </details>
              )}

              {relayFeedback && (
                <span
                  style={{
                    fontSize: 12,
                    color:
                      relayFeedback.kind === "ok" ? "var(--status-active)" : "var(--status-failed)",
                  }}
                >
                  {relayFeedback.text}
                </span>
              )}
            </div>
          )}
        </div>
      )}

      {/* Form-based Elicitation (ACP elicitation mode="form" dynamic JSON Schema) */}
      {elicitation?.mode === "form" && (
        <form
          onSubmit={handleFormSubmit}
          style={{ display: "flex", flexDirection: "column", gap: 10 }}
        >
          {elicitation.fields.map((field) => {
            const rawVal = formValues[field.name];
            return (
              <div key={field.name} className={ui.field}>
                <span className={ui.fieldLabel}>
                  {field.title}
                  {field.required ? " *" : ""}
                </span>
                {field.type === "enum" && field.options ? (
                  <VaelSelect
                    value={String(rawVal ?? "")}
                    onChange={(v) => setFormValues((prev) => ({ ...prev, [field.name]: v }))}
                    options={field.options.map((o) => ({ value: o, label: o }))}
                  />
                ) : field.type === "boolean" ? (
                  <Switch.Root
                    className={ui.switchRoot}
                    checked={Boolean(rawVal)}
                    onCheckedChange={(checked) =>
                      setFormValues((prev) => ({ ...prev, [field.name]: checked }))
                    }
                  >
                    <Switch.Thumb className={ui.switchThumb} />
                  </Switch.Root>
                ) : (
                  <input
                    className={ui.input}
                    type={field.secret ? "password" : field.type === "number" ? "number" : "text"}
                    required={field.required}
                    value={String(rawVal ?? "")}
                    onChange={(e) =>
                      setFormValues((prev) => ({
                        ...prev,
                        [field.name]:
                          field.type === "number" ? Number(e.target.value) : e.target.value,
                      }))
                    }
                  />
                )}
                {field.description && (
                  <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                    {field.description}
                  </span>
                )}
              </div>
            );
          })}
          <div className={ui.row}>
            <button type="submit" className={`${ui.btn} ${ui.btnPrimary}`} disabled={submitting}>
              <Check size={13} /> {submitting ? "Submitting..." : "Submit Credentials"}
            </button>
          </div>
        </form>
      )}

      {session.error && (
        <div style={{ fontSize: 12, color: "var(--status-failed)" }}>{session.error}</div>
      )}
    </div>
  );
}

function DynamicAuthPanel({
  agent,
  authMethods,
  probeError,
  nodeId,
  busy,
  onRetryProbe,
}: {
  agent: AgentCatalogEntry;
  authMethods: AgentAuthMethod[];
  probeError: string | null;
  nodeId?: string;
  busy: boolean;
  onRetryProbe: () => Promise<void>;
}) {
  const authSession = useVaelStore(
    (s) => s.authSessions[agentProgressKey(nodeId, agent.id)] ?? null,
  );
  const startAgentAuth = useVaelStore((s) => s.startAgentAuth);
  const respondAgentAuth = useVaelStore((s) => s.respondAgentAuth);
  const relayAgentAuthCallback = useVaelStore((s) => s.relayAgentAuthCallback);
  const cancelAgentAuth = useVaelStore((s) => s.cancelAgentAuth);
  const clearAuthSession = useVaelStore((s) => s.clearAuthSession);

  const [selectedEnvMethod, setSelectedEnvMethod] = useState<AgentAuthMethod | null>(null);
  const [envInputs, setEnvInputs] = useState<Record<string, string>>({});
  const [selectedTerminalMethod, setSelectedTerminalMethod] = useState<AgentAuthMethod | null>(
    null,
  );
  const [startingId, setStartingId] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);

  async function handleMethodClick(method: AgentAuthMethod) {
    setLocalError(null);
    setSelectedEnvMethod(null);
    setSelectedTerminalMethod(null);

    if (method.type === "env_var" || (method.vars && method.vars.length > 0)) {
      const init: Record<string, string> = {};
      for (const v of method.vars ?? []) {
        init[v.name] = "";
      }
      setEnvInputs(init);
      setSelectedEnvMethod(method);
      return;
    }

    if (method.type === "terminal") {
      setSelectedTerminalMethod(method);
      return;
    }

    setStartingId(method.id);
    try {
      await startAgentAuth(agent.id, {
        nodeId,
        methodId: method.id,
        methodName: method.name,
      });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setStartingId(null);
    }
  }

  async function handleSaveEnvAuth(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedEnvMethod) return;
    setStartingId(selectedEnvMethod.id);
    setLocalError(null);
    try {
      const cleaned: Record<string, string> = {};
      for (const [k, v] of Object.entries(envInputs)) {
        if (v.trim()) cleaned[k] = v.trim();
      }
      await startAgentAuth(agent.id, {
        nodeId,
        methodId: selectedEnvMethod.id,
        methodName: selectedEnvMethod.name,
        envVars: cleaned,
      });
      setSelectedEnvMethod(null);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setStartingId(null);
    }
  }

  return (
    <div className={styles.authPanel}>
      <div className={ui.rowBetween}>
        <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
          <strong style={{ fontSize: 13.5 }}>Sign in to {agent.name}</strong>
          <span style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>
            {authMethods.length > 0
              ? "Choose how to sign in:"
              : probeError || "Sign in on this machine or add an API key under Advanced."}
          </span>
        </div>
        <button
          type="button"
          className={ui.btn}
          disabled={busy}
          onClick={() => void onRetryProbe()}
        >
          <RefreshCw size={13} /> Verify
        </button>
      </div>

      {/* Live interactive ACP Auth Session (URL / Form elicitation or progress) */}
      {authSession && (
        <ActiveAuthSessionBox
          session={authSession}
          onRespond={async (action, content) => {
            await respondAgentAuth(authSession.sessionId, { action, content });
          }}
          onRelayCallback={async (callbackUrl) => {
            const { result } = await relayAgentAuthCallback(authSession.sessionId, callbackUrl);
            return result;
          }}
          onCancel={async () => {
            await cancelAgentAuth(authSession.sessionId);
          }}
          onDismiss={() => clearAuthSession(agent.id, nodeId)}
        />
      )}

      {/* Dynamic env_var form when the selected ACP method declares required env vars */}
      {selectedEnvMethod && (
        <form onSubmit={handleSaveEnvAuth} className={styles.elicitationBox}>
          <div className={ui.rowBetween}>
            <strong style={{ fontSize: 13 }}>{selectedEnvMethod.name}</strong>
            {selectedEnvMethod.link && (
              <a
                href={selectedEnvMethod.link}
                target="_blank"
                rel="noreferrer"
                className={ui.btn}
                style={{ textDecoration: "none", fontSize: 11.5 }}
              >
                <ExternalLink size={12} /> Get Key
              </a>
            )}
          </div>
          {(selectedEnvMethod.vars ?? []).map((v) => (
            <label key={v.name} className={ui.field}>
              <span className={ui.fieldLabel}>
                {v.label || v.name}
                {!v.optional ? " *" : " (optional)"}
              </span>
              <input
                className={ui.input}
                type={v.secret ? "password" : "text"}
                required={!v.optional}
                placeholder={v.name}
                value={envInputs[v.name] ?? ""}
                onChange={(e) => setEnvInputs((prev) => ({ ...prev, [v.name]: e.target.value }))}
              />
            </label>
          ))}
          <div className={ui.row}>
            <button
              type="submit"
              className={`${ui.btn} ${ui.btnPrimary}`}
              disabled={startingId !== null}
            >
              <KeyRound size={13} /> Save & Verify
            </button>
            <button type="button" className={ui.btn} onClick={() => setSelectedEnvMethod(null)}>
              Cancel
            </button>
          </div>
        </form>
      )}

      {/* Terminal auth method instructions */}
      {selectedTerminalMethod && (
        <div className={styles.elicitationBox}>
          <div className={ui.row}>
            <Terminal size={14} color="var(--brand-gold)" />
            <strong style={{ fontSize: 13 }}>{selectedTerminalMethod.name}</strong>
          </div>
          <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
            Run this interactive login command on the host node, then click Verify:
          </span>
          <div className={styles.urlBox}>
            {[agent.installPath || agent.id, ...(selectedTerminalMethod.args ?? [])].join(" ")}
          </div>
          <div className={ui.row}>
            <button
              type="button"
              className={`${ui.btn} ${ui.btnPrimary}`}
              onClick={() => void onRetryProbe()}
            >
              <RefreshCw size={13} /> Verify Sign-In
            </button>
            <button
              type="button"
              className={ui.btn}
              onClick={() => setSelectedTerminalMethod(null)}
            >
              Close
            </button>
          </div>
        </div>
      )}

      {/* Clickable Auth Method Cards directly driven by ACP adapter's authMethods */}
      {authMethods.length > 0 && (
        <div className={styles.authMethodGrid}>
          {authMethods.map((method) => {
            const isKey =
              method.type === "env_var" ||
              Boolean(method.vars?.length) ||
              /api[_ -]?key/i.test(`${method.id} ${method.name}`);
            const isTerm = method.type === "terminal";
            return (
              <button
                key={method.id}
                type="button"
                className={styles.authMethodCard}
                disabled={
                  busy ||
                  startingId !== null ||
                  authSession?.status === "starting" ||
                  authSession?.status === "awaiting_input"
                }
                onClick={() => void handleMethodClick(method)}
              >
                <div className={styles.authMethodBody}>
                  <span className={ui.row} style={{ gap: 6 }}>
                    {isKey ? (
                      <KeyRound size={13} color="var(--brand-gold)" />
                    ) : isTerm ? (
                      <Terminal size={13} color="var(--brand-gold)" />
                    ) : (
                      <LogIn size={13} color="var(--brand-gold)" />
                    )}
                    <span className={styles.authMethodTitle}>{method.name}</span>
                  </span>
                  {method.description && (
                    <span className={styles.authMethodDesc}>{method.description}</span>
                  )}
                </div>
                <ArrowRight size={14} style={{ flexShrink: 0, marginTop: 2, opacity: 0.7 }} />
              </button>
            );
          })}
        </div>
      )}

      {localError && (
        <div style={{ fontSize: 12, color: "var(--status-failed)" }}>{localError}</div>
      )}
    </div>
  );
}

function RegistryCatalogDialog({
  open,
  onOpenChange,
  onlineNodes,
  targetNodeId,
  onChangeTargetNodeId,
  onSelectConfigured,
  onConfigureProxy,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onlineNodes: NodeRecord[];
  targetNodeId: string;
  onChangeTargetNodeId: (nodeId: string) => void;
  onSelectConfigured: (nodeId: string, agentId: string) => void;
  onConfigureProxy: (nodeId: string) => void;
}) {
  const agentsByNode = useVaelStore((s) => s.agentsByNode);
  const fallbackAgents = useVaelStore((s) => s.agents);
  const loadingAgentsByNode = useVaelStore((s) => s.loadingAgentsByNode);
  const loadAgentsForNode = useVaelStore((s) => s.loadAgentsForNode);
  const refreshAgents = useVaelStore((s) => s.refreshAgents);
  const agentProgress = useVaelStore((s) => s.agentProgress);
  const startAgentSetup = useVaelStore((s) => s.startAgentSetup);
  const cancelAgentSetup = useVaelStore((s) => s.cancelAgentSetup);
  const clearAgentProgress = useVaelStore((s) => s.clearAgentProgress);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "ready" | "binary">("all");
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const defaultOnlineId = resolveDefaultOnlineNodeId(onlineNodes);
  const activeNode = onlineNodes.find((n) => n.id === targetNodeId) ?? onlineNodes[0] ?? null;
  const effectiveNodeId = activeNode?.id;

  useEffect(() => {
    if (!open || !effectiveNodeId) return;
    if (!agentsByNode[effectiveNodeId]) {
      void loadAgentsForNode(effectiveNodeId);
    }
  }, [open, effectiveNodeId, agentsByNode, loadAgentsForNode]);

  const agents = effectiveNodeId
    ? getAgentsForNode(effectiveNodeId, agentsByNode, fallbackAgents, defaultOnlineId)
    : fallbackAgents;
  const isLoadingCatalog = Boolean(
    effectiveNodeId && loadingAgentsByNode[effectiveNodeId] && agents.length === 0,
  );

  const catalogAgents = agents.filter((a) => {
    if (filter === "ready" && !a.installed) return false;
    if (filter === "binary" && !a.distributionKinds.includes("binary")) return false;
    if (!query.trim()) return true;
    const q = query.toLowerCase();
    return (
      a.id.toLowerCase().includes(q) ||
      a.name.toLowerCase().includes(q) ||
      a.description.toLowerCase().includes(q)
    );
  });

  const nodeProgressEntries = Object.values(agentProgress).filter(
    (p) => !effectiveNodeId || !p.nodeId || p.nodeId === effectiveNodeId,
  );
  const activeCount = nodeProgressEntries.filter(
    (p) => isProgressInFlight(p) && p.stage !== "queued",
  ).length;
  const queuedCount = nodeProgressEntries.filter((p) => p.stage === "queued").length;
  const totalInFlight = activeCount + queuedCount;

  async function handleRefresh() {
    if (!effectiveNodeId) return;
    setRefreshing(true);
    setError(null);
    try {
      await refreshAgents(true, effectiveNodeId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRefreshing(false);
    }
  }

  async function handleAdd(agent: AgentCatalogEntry) {
    if (!effectiveNodeId) return;
    if (agent.configured) {
      onSelectConfigured(effectiveNodeId, agent.id);
      onOpenChange(false);
      return;
    }
    setError(null);
    try {
      await startAgentSetup(agent.id, effectiveNodeId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className={ui.dialogBackdrop} />
        <Dialog.Popup
          className={ui.dialogPopup}
          style={{ width: "min(760px, calc(100vw - 28px))" }}
        >
          <div className={ui.rowBetween} style={{ alignItems: "flex-start" }}>
            <div style={{ minWidth: 0 }}>
              <div className={ui.row} style={{ gap: 8 }}>
                <Dialog.Title className={ui.dialogTitle}>
                  Add Providers from ACP Registry
                </Dialog.Title>
                {totalInFlight > 0 && (
                  <span className={ui.badge} data-tone="decision">
                    {activeCount > 0 ? `${activeCount} installing` : ""}
                    {activeCount > 0 && queuedCount > 0 ? " · " : ""}
                    {queuedCount > 0 ? `${queuedCount} queued` : ""}
                  </span>
                )}
              </div>
              <Dialog.Description className={ui.dialogDesc}>
                Select multiple providers to install and discover in parallel. Downloads continue in
                the background if you close this dialog.
              </Dialog.Description>
            </div>
            <div className={ui.row} style={{ flexShrink: 0 }}>
              <button
                type="button"
                className={ui.btn}
                disabled={refreshing || !effectiveNodeId}
                onClick={() => void handleRefresh()}
              >
                <RefreshCw size={13} /> {refreshing ? "Syncing..." : "Sync Registry"}
              </button>
              <button
                type="button"
                className={`${ui.btn} ${ui.btnPrimary}`}
                onClick={() => onOpenChange(false)}
              >
                Done
              </button>
            </div>
          </div>

          {onlineNodes.length > 1 && (
            <div className={styles.dialogTargetSection}>
              <span className={styles.dialogTargetLabel}>Install on</span>
              <div className={styles.dialogTargetList} role="tablist" aria-label="Target machine">
                {onlineNodes.map((n) => {
                  const selected = n.id === effectiveNodeId;
                  const nInFlight = Object.values(agentProgress).filter(
                    (p) => p.nodeId === n.id && isProgressInFlight(p),
                  ).length;
                  return (
                    <button
                      key={n.id}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      className={styles.dialogTargetBtn}
                      data-active={selected ? "true" : "false"}
                      onClick={() => {
                        setError(null);
                        onChangeTargetNodeId(n.id);
                      }}
                    >
                      <span
                        className={styles.machineBeacon}
                        data-state={getMachineBeaconState(n)}
                      />
                      <span className={styles.dialogTargetName} title={n.name}>
                        {n.name}
                      </span>
                      {isLocalMachine(n) && <span className={styles.machineRoleTag}>Local</span>}
                      {nInFlight > 0 && (
                        <span className={styles.dialogTargetBusy}>{nInFlight}</span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {activeNode && (
            <div className={styles.networkStrip}>
              <span className={ui.row} style={{ gap: 6, minWidth: 0 }}>
                <Network size={13} color="var(--brand-gold)" style={{ flexShrink: 0 }} />
                <span className={styles.networkStripText}>
                  Outbound network on <strong>{activeNode.name}</strong>:{" "}
                  <span className="mono">{nodeProxyLabel(activeNode)}</span>
                  {activeNode.proxy.mode === "custom" &&
                  !activeNode.capabilities.includes("node.proxy.v1")
                    ? " · Update machine for download proxy"
                    : ""}
                </span>
              </span>
              <button
                type="button"
                className={`${ui.btn} ${ui.btnGhost}`}
                style={{ padding: "3px 8px", fontSize: 11.5, flexShrink: 0 }}
                onClick={() => {
                  onOpenChange(false);
                  onConfigureProxy(activeNode.id);
                }}
              >
                Configure proxy
              </button>
            </div>
          )}

          <div className={ui.rowBetween}>
            <div style={{ position: "relative", flex: 1, minWidth: 220 }}>
              <Search
                size={13}
                style={{
                  position: "absolute",
                  left: 10,
                  top: "50%",
                  transform: "translateY(-50%)",
                  color: "var(--text-muted)",
                }}
              />
              <input
                className={ui.input}
                style={{ paddingLeft: 30 }}
                placeholder="Search Claude, Codex, Antigravity, Gemini, OpenCode, Cursor..."
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
            <SegmentedControl
              value={filter}
              onChange={setFilter}
              options={[
                { value: "all", label: "All" },
                { value: "ready", label: "Ready" },
                { value: "binary", label: "Binary" },
              ]}
            />
          </div>

          {error && <div style={{ color: "var(--status-failed)", fontSize: 12 }}>{error}</div>}

          <div
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 6,
              maxHeight: "52vh",
              overflowY: "auto",
            }}
          >
            {isLoadingCatalog ? (
              <div
                style={{
                  padding: "28px 16px",
                  textAlign: "center",
                  fontSize: 12.5,
                  color: "var(--text-muted)",
                }}
              >
                Loading ACP catalog for {activeNode?.name ?? "selected machine"}...
              </div>
            ) : (
              catalogAgents.map((agent) => {
                const needsDownload =
                  agent.distributionKinds.includes("binary") && !agent.installed;
                const rowProgress =
                  agentProgress[agentProgressKey(effectiveNodeId, agent.id)] ?? null;
                const isRowInFlight = isProgressInFlight(rowProgress);
                return (
                  <div key={agent.id} className={styles.catalogRowCard}>
                    <div className={styles.catalogRowMain}>
                      <div
                        style={{ display: "flex", flexDirection: "column", gap: 3, minWidth: 0 }}
                      >
                        <div className={ui.row}>
                          <strong style={{ fontSize: 13.5 }}>{agent.name}</strong>
                          <span className={ui.monoChip}>{agent.id}</span>
                          <span className={ui.monoChip}>{agent.distributionKinds.join(" · ")}</span>
                          {agent.configured && !isRowInFlight && (
                            <span className={ui.badge} data-tone="review">
                              Added
                            </span>
                          )}
                        </div>
                        {agent.description && (
                          <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                            {agent.description}
                          </span>
                        )}
                      </div>

                      <button
                        type="button"
                        className={`${ui.btn} ${agent.configured ? "" : ui.btnPrimary}`}
                        style={{ flexShrink: 0 }}
                        disabled={isRowInFlight || !effectiveNodeId}
                        onClick={() => void handleAdd(agent)}
                      >
                        {isRowInFlight ? (
                          rowProgress?.stage === "queued" ? (
                            "Queued"
                          ) : rowProgress?.stage === "probing" ? (
                            "Probing ACP..."
                          ) : (
                            "Installing..."
                          )
                        ) : agent.configured ? (
                          "Open"
                        ) : needsDownload ? (
                          <>
                            <Download size={13} /> Install & Add
                          </>
                        ) : (
                          <>
                            <Plus size={13} /> Add & Discover
                          </>
                        )}
                      </button>
                    </div>

                    {rowProgress && (
                      <SetupProgressCard
                        compact
                        progress={rowProgress}
                        onCancel={() => void cancelAgentSetup(agent.id, effectiveNodeId)}
                        onRetry={() => void startAgentSetup(agent.id, effectiveNodeId)}
                        onDismiss={() => clearAgentProgress(agent.id, effectiveNodeId)}
                        onConfigureProxy={() => {
                          if (!activeNode) return;
                          onOpenChange(false);
                          onConfigureProxy(activeNode.id);
                        }}
                      />
                    )}
                  </div>
                );
              })
            )}
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function ProviderDetailPane({
  agent,
  nodeId,
  node,
  showMachineContext,
  onRemoved,
  onConfigureProxy,
}: {
  agent: AgentCatalogEntry;
  nodeId?: string;
  node: NodeRecord | null;
  showMachineContext: boolean;
  onRemoved: () => void;
  onConfigureProxy: () => void;
}) {
  const probeResults = useVaelStore((s) => s.probeResults);
  const progress = useVaelStore((s) => s.agentProgress[agentProgressKey(nodeId, agent.id)] ?? null);
  const refreshAgents = useVaelStore((s) => s.refreshAgents);
  const startAgentSetup = useVaelStore((s) => s.startAgentSetup);
  const startAgentInstall = useVaelStore((s) => s.startAgentInstall);
  const cancelAgentSetup = useVaelStore((s) => s.cancelAgentSetup);
  const clearAgentProgress = useVaelStore((s) => s.clearAgentProgress);
  const probeAgent = useVaelStore((s) => s.probeAgent);
  const logoutAgent = useVaelStore((s) => s.logoutAgent);
  const unconfigureAgent = useVaelStore((s) => s.unconfigureAgent);
  const progressInFlight = isProgressInFlight(progress);

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  // Advanced override states
  const [newCustomModel, setNewCustomModel] = useState("");
  const [commandOverride, setCommandOverride] = useState(agent.commandOverride ?? "");
  const [argsText, setArgsText] = useState(agent.argsOverride?.join(" ") ?? "");
  const [envKey, setEnvKey] = useState("");
  const [envVal, setEnvVal] = useState("");

  useEffect(() => {
    setCommandOverride(agent.commandOverride ?? "");
    setArgsText(agent.argsOverride?.join(" ") ?? "");
    setEnvKey("");
    setEnvVal("");
    setNewCustomModel("");
    setStatusMessage(null);
  }, [agent.commandOverride, agent.argsOverride]);

  const liveProbe = probeResults[agentProgressKey(nodeId, agent.id)];
  const probeStatus = liveProbe?.status ?? agent.lastProbeStatus ?? null;
  const probeError = liveProbe?.error ?? agent.lastProbeError ?? null;
  const authMethods =
    liveProbe && liveProbe.authMethods.length > 0 ? liveProbe.authMethods : agent.authMethods;
  const supportsLogout = liveProbe?.supportsLogout ?? agent.supportsLogout;
  const needsBinaryInstall = agent.distributionKinds.includes("binary") && !agent.installed;
  const supportsRuntimeUpdate =
    agent.distributionKinds.includes("binary") || agent.distributionKinds.includes("npx");

  const modelConfigOpt = agent.configOptions.find(
    (o) => o.category === "model" || o.id === "model",
  );
  const nonModelOptions = agent.configOptions.filter(
    (o) => o.category !== "model" && o.id !== "model" && o.options.length > 0,
  );

  const modelSelectOptions = (() => {
    const items: Array<{
      value: string;
      label: string;
      description?: string | null;
      badge?: string;
    }> = [];
    const seen = new Set<string>();
    if (modelConfigOpt) {
      for (const ch of modelConfigOpt.options) {
        if (seen.has(ch.value)) continue;
        seen.add(ch.value);
        items.push({
          value: ch.value,
          label: ch.name || ch.value,
          description: ch.description,
          badge: ch.group ?? undefined,
        });
      }
    }
    for (const m of agent.models) {
      if (seen.has(m)) continue;
      seen.add(m);
      items.push({
        value: m,
        label: m,
        badge: agent.customModels.includes(m) ? "custom" : undefined,
      });
    }
    return items;
  })();

  async function patchConfig(patch: Parameters<typeof vaelApi.configureAgent>[1], note?: string) {
    setBusyAction("saving");
    setStatusMessage(null);
    try {
      await vaelApi.configureAgent(agent.id, { nodeId, ...patch });
      await refreshAgents(false, nodeId);
      if (note) setStatusMessage(note);
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDiscoverOrInstall() {
    setStatusMessage(null);
    if (needsBinaryInstall) {
      try {
        await startAgentSetup(agent.id, nodeId);
      } catch (err) {
        setStatusMessage(err instanceof Error ? err.message : String(err));
      }
      return;
    }
    setBusyAction("probe");
    try {
      const res = await probeAgent(agent.id, nodeId);
      if (res.status === "ready") {
        setStatusMessage(
          `Connected (ACP ${res.protocolVersion ?? "?"}) · ${res.models.length} model${res.models.length === 1 ? "" : "s"}, ${res.configOptions.length} option group${res.configOptions.length === 1 ? "" : "s"} discovered.`,
        );
      } else if (res.status !== "auth_required") {
        setStatusMessage(res.error ?? `Status: ${res.status}`);
      }
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleUpdateRuntime() {
    setStatusMessage(null);
    try {
      await startAgentInstall(agent.id, nodeId);
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleLogout() {
    setBusyAction("logout");
    setStatusMessage(null);
    try {
      await logoutAgent(agent.id, nodeId);
      setStatusMessage(`Signed out of ${agent.name}.`);
    } catch (err) {
      setStatusMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }

  async function handleAddCustomModel(e: React.FormEvent) {
    e.preventDefault();
    const slug = newCustomModel.trim();
    if (!slug) return;
    const next = Array.from(new Set([...agent.customModels, slug]));
    await patchConfig({ customModels: next, defaultModel: agent.defaultModel || slug });
    setNewCustomModel("");
  }

  async function handleRemoveCustomModel(slug: string) {
    const next = agent.customModels.filter((m) => m !== slug);
    await patchConfig({ customModels: next });
  }

  async function handleAddSecret(e: React.FormEvent) {
    e.preventDefault();
    if (!envKey.trim()) return;
    await patchConfig({ envVars: { [envKey.trim()]: envVal } }, `Updated secret ${envKey.trim()}.`);
    setEnvKey("");
    setEnvVal("");
  }

  async function handleRemoveSecret(key: string) {
    await patchConfig({ envVars: { [key]: "" } }, `Removed secret ${key}.`);
  }

  async function handleSaveOverrides(e: React.FormEvent) {
    e.preventDefault();
    const parsedArgs = parseShellArgs(argsText);
    await patchConfig(
      {
        commandOverride: commandOverride.trim() || null,
        argsOverride: parsedArgs.length > 0 ? parsedArgs : null,
      },
      "Saved command overrides.",
    );
  }

  async function handleRemoveProvider() {
    setBusyAction("remove");
    try {
      await unconfigureAgent(agent.id, nodeId);
      onRemoved();
    } finally {
      setBusyAction(null);
    }
  }

  return (
    <div className={styles.detailInner}>
      {/* Provider Header */}
      <div className={ui.rowBetween}>
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <div className={ui.row}>
            <span className={styles.statusDot} data-status={probeStatus ?? "unknown"} />
            <h2 style={{ margin: 0, fontSize: 19, fontWeight: 650, letterSpacing: "-0.02em" }}>
              {agent.name}
            </h2>
            {probeStatus && (
              <span
                className={ui.badge}
                data-tone={
                  probeStatus === "ready"
                    ? "review"
                    : probeStatus === "auth_required"
                      ? "decision"
                      : "failed"
                }
              >
                {probeStatus === "ready" ? "Connected" : probeStatus.replace(/_/g, " ")}
              </span>
            )}
          </div>
          {agent.description && (
            <span style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>
              {agent.description}
            </span>
          )}
          {showMachineContext && node && (
            <div className={styles.detailMachineContext}>
              <span className={styles.detailMachineLabel}>
                <Server size={12} />
                <span>
                  on <strong>{node.name}</strong>
                </span>
                <span className={styles.detailMachineArch}>
                  {node.os} · {node.arch}
                </span>
              </span>
              <button type="button" className={styles.detailProxyLink} onClick={onConfigureProxy}>
                <Network size={11} />
                <span>{nodeProxyLabel(node)}</span>
              </button>
            </div>
          )}
        </div>

        <div className={ui.row}>
          <div className={ui.row} style={{ gap: 6, marginRight: 4 }}>
            <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
              {agent.enabled ? "Enabled" : "Disabled"}
            </span>
            <Switch.Root
              className={ui.switchRoot}
              checked={agent.enabled}
              disabled={busyAction !== null}
              onCheckedChange={(checked) => void patchConfig({ enabled: checked })}
            >
              <Switch.Thumb className={ui.switchThumb} />
            </Switch.Root>
          </div>
          {probeStatus === "ready" && supportsLogout && (
            <button
              type="button"
              className={ui.btn}
              disabled={busyAction !== null}
              onClick={() => void handleLogout()}
            >
              <LogOut size={13} /> Sign Out
            </button>
          )}
          <button
            type="button"
            className={ui.btn}
            disabled={busyAction !== null}
            onClick={() => void handleDiscoverOrInstall()}
          >
            <Radar size={13} />
            {busyAction === "probe"
              ? needsBinaryInstall
                ? "Installing..."
                : "Checking..."
              : needsBinaryInstall
                ? "Install & check"
                : "Refresh"}
          </button>
          <button
            type="button"
            className={ui.btn}
            title="Remove provider"
            disabled={busyAction !== null}
            onClick={() => void handleRemoveProvider()}
          >
            <Trash2 size={13} />
          </button>
        </div>
      </div>

      {/* Live Streaming Download / Verification / Extraction / Probe Progress */}
      {progress && (
        <SetupProgressCard
          progress={progress}
          onCancel={() => void cancelAgentSetup(agent.id, nodeId)}
          onRetry={() =>
            void (needsBinaryInstall ? handleDiscoverOrInstall() : handleUpdateRuntime())
          }
          onDismiss={() => clearAgentProgress(agent.id, nodeId)}
          onConfigureProxy={onConfigureProxy}
        />
      )}

      {/* Guided Onboarding / Interactive ACP Authentication / Health Banner */}
      {needsBinaryInstall ? (
        <div className={styles.banner} data-tone="warning">
          <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
            <strong style={{ fontSize: 13 }}>Agent binary is not installed on this node yet</strong>
            <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
              Install the SHA-256 verified binary archive and probe ACP to automatically populate
              available models, auth methods, and session options.
            </span>
          </div>
          <button
            type="button"
            className={`${ui.btn} ${ui.btnPrimary}`}
            disabled={busyAction !== null || progressInFlight}
            onClick={() => void handleDiscoverOrInstall()}
          >
            <Download size={13} />
            {progressInFlight ? "Installing..." : "Install & Discover"}
          </button>
        </div>
      ) : probeStatus === "auth_required" ? (
        <DynamicAuthPanel
          agent={agent}
          authMethods={authMethods}
          probeError={probeError}
          nodeId={nodeId}
          busy={busyAction !== null}
          onRetryProbe={handleDiscoverOrInstall}
        />
      ) : probeStatus === "error" && probeError ? (
        <div className={styles.banner} data-tone="error">
          <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
            <strong style={{ fontSize: 13 }}>Capability probe failed</strong>
            <span style={{ fontSize: 12 }}>{probeError}</span>
          </div>
          <button
            type="button"
            className={ui.btn}
            disabled={busyAction !== null}
            onClick={() => void handleDiscoverOrInstall()}
          >
            Retry
          </button>
        </div>
      ) : probeStatus === null ? (
        <div className={styles.banner}>
          <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
            <strong style={{ fontSize: 13 }}>Discover live capabilities</strong>
            <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
              Handshake with {agent.name} over ACP to fetch selectable models, authentication
              methods, and supported session options.
            </span>
          </div>
          <button
            type="button"
            className={`${ui.btn} ${ui.btnPrimary}`}
            disabled={busyAction !== null}
            onClick={() => void handleDiscoverOrInstall()}
          >
            <Sparkles size={13} />
            {busyAction === "probe" ? "Probing..." : "Discover"}
          </button>
        </div>
      ) : null}

      {statusMessage && (
        <div style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>{statusMessage}</div>
      )}

      {/* Primary Capability-Driven Controls */}
      <div className={styles.sectionCard}>
        <div className={styles.settingRow}>
          <div className={styles.settingHeader}>
            <span className={styles.settingTitle}>Default model</span>
            <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
              {modelSelectOptions.length > 0
                ? `${modelSelectOptions.length} available`
                : "Available after sign-in"}
            </span>
          </div>
          <VaelSelect
            value={agent.defaultModel ?? ""}
            onChange={(val) => void patchConfig({ defaultModel: val || null })}
            placeholder="Provider default"
            disabled={busyAction !== null}
            options={[
              {
                value: "",
                label: "Provider default",
                description: "Use the agent's own active default model",
              },
              ...modelSelectOptions,
            ]}
          />
        </div>

        <div className={styles.settingRow}>
          <div className={styles.settingHeader}>
            <span className={styles.settingTitle}>Tool approval</span>
            <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
              {BRAND.name} · approval
            </span>
          </div>
          <PermissionModeSegmented
            value={agent.permissionMode}
            disabled={busyAction !== null}
            onChange={(mode: PermissionMode) => void patchConfig({ permissionMode: mode })}
          />
          <span className={styles.settingHint}>
            {PERMISSION_MODE_META[agent.permissionMode].description}
          </span>
        </div>

        {nonModelOptions.map((opt) => {
          const currentVal = agent.defaultOptions[opt.id] ?? opt.currentValue;
          return (
            <div key={opt.id} className={styles.settingRow}>
              <div className={styles.settingHeader}>
                <span className={styles.settingTitle}>{opt.name}</span>
                {opt.category && (
                  <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
                    ACP · {opt.category}
                  </span>
                )}
              </div>
              {opt.options.length <= 4 ? (
                <SegmentedControl
                  value={currentVal}
                  disabled={busyAction !== null}
                  onChange={(nextVal) =>
                    void patchConfig({
                      defaultOptions: { ...agent.defaultOptions, [opt.id]: nextVal },
                    })
                  }
                  options={opt.options.map((ch) => ({
                    value: ch.value,
                    label: ch.name || ch.value,
                    title: ch.description ?? undefined,
                  }))}
                />
              ) : (
                <VaelSelect
                  value={currentVal}
                  disabled={busyAction !== null}
                  onChange={(nextVal) =>
                    void patchConfig({
                      defaultOptions: { ...agent.defaultOptions, [opt.id]: nextVal },
                    })
                  }
                  options={opt.options.map((ch) => ({
                    value: ch.value,
                    label: ch.name || ch.value,
                    description: ch.description,
                  }))}
                />
              )}
              {opt.description && <span className={styles.settingHint}>{opt.description}</span>}
            </div>
          );
        })}
      </div>

      {/* Collapsed Advanced Section */}
      <details className={styles.advancedDetails}>
        <summary className={styles.advancedSummary}>
          <span className={ui.row} style={{ gap: 7 }}>
            <SlidersHorizontal size={14} />
            Advanced
          </span>
          <ChevronRight size={14} />
        </summary>

        <div className={styles.advancedBody}>
          <div className={styles.settingRow}>
            <span className={styles.settingTitle}>Custom models</span>
            <span className={styles.settingHint}>
              Add unlisted or gateway model IDs to show in the model picker.
            </span>
            {agent.customModels.length > 0 && (
              <div className={styles.chipRow}>
                {agent.customModels.map((m) => (
                  <span key={m} className={styles.removableChip}>
                    {m}
                    <button
                      type="button"
                      className={styles.chipRemoveBtn}
                      onClick={() => void handleRemoveCustomModel(m)}
                    >
                      <X size={11} />
                    </button>
                  </span>
                ))}
              </div>
            )}
            <form onSubmit={handleAddCustomModel} className={ui.row}>
              <input
                className={ui.input}
                style={{ flex: 1 }}
                value={newCustomModel}
                onChange={(e) => setNewCustomModel(e.target.value)}
                placeholder="Add model slug (e.g. openrouter/anthropic/claude-opus-4)"
              />
              <button
                type="submit"
                className={ui.btn}
                disabled={!newCustomModel.trim() || busyAction !== null}
              >
                <Plus size={13} /> Add
              </button>
            </form>
          </div>

          <div className={styles.settingRow}>
            <span className={ui.row} style={{ gap: 6 }}>
              <KeyRound size={13} />
              <span className={styles.settingTitle}>Environment keys</span>
            </span>
            <span className={styles.settingHint}>
              Passed only to the agent process on this machine; never written to workspace files.
            </span>
            {agent.envKeys.length > 0 && (
              <div className={styles.chipRow}>
                {agent.envKeys.map((k) => (
                  <span key={k} className={styles.removableChip}>
                    {k}
                    <button
                      type="button"
                      className={styles.chipRemoveBtn}
                      title={`Delete ${k}`}
                      onClick={() => void handleRemoveSecret(k)}
                    >
                      <X size={11} />
                    </button>
                  </span>
                ))}
              </div>
            )}
            <form onSubmit={handleAddSecret} className={ui.grid2}>
              <input
                className={ui.input}
                placeholder="KEY (e.g. ANTHROPIC_API_KEY)"
                value={envKey}
                onChange={(e) => setEnvKey(e.target.value)}
              />
              <div className={ui.row} style={{ flexWrap: "nowrap" }}>
                <input
                  className={ui.input}
                  type="password"
                  placeholder="Secret value"
                  value={envVal}
                  onChange={(e) => setEnvVal(e.target.value)}
                />
                <button
                  type="submit"
                  className={ui.btn}
                  disabled={!envKey.trim() || busyAction !== null}
                >
                  Save
                </button>
              </div>
            </form>
          </div>

          <form onSubmit={handleSaveOverrides} className={styles.settingRow}>
            <span className={styles.settingTitle}>Launch Command Override</span>
            <div className={ui.grid2}>
              <input
                className={ui.input}
                value={commandOverride}
                onChange={(e) => setCommandOverride(e.target.value)}
                placeholder="Default from ACP Registry"
              />
              <input
                className={ui.input}
                value={argsText}
                onChange={(e) => setArgsText(e.target.value)}
                placeholder="Args (space-separated)"
              />
            </div>
            <div>
              <button type="submit" className={ui.btn} disabled={busyAction !== null}>
                Save Launch Overrides
              </button>
            </div>
          </form>

          {supportsRuntimeUpdate && (
            <div className={styles.settingRow}>
              <span className={styles.settingTitle}>Runtime package</span>
              <span className={styles.settingHint}>
                {agent.distributionKinds.includes("binary")
                  ? `Download the latest binary from the ACP Registry (registry v${agent.version}) and re-probe capabilities.`
                  : `Clear cached npx packages for ${agent.name} (registry v${agent.version}) so updated CLI dependencies and new models are fetched on next probe.`}
              </span>
              <div>
                <button
                  type="button"
                  className={ui.btn}
                  disabled={busyAction !== null || progressInFlight}
                  onClick={() => void handleUpdateRuntime()}
                >
                  <RefreshCw size={13} />
                  {progressInFlight
                    ? "Updating runtime..."
                    : agent.distributionKinds.includes("binary")
                      ? "Update / Reinstall Binary"
                      : "Refresh npx Package & Re-probe"}
                </button>
              </div>
            </div>
          )}
        </div>
      </details>
    </div>
  );
}

export function ProvidersView() {
  const settings = useVaelStore((s) => s.settings);
  const nodes = useVaelStore((s) => s.nodes);
  const agents = useVaelStore((s) => s.agents);
  const agentsByNode = useVaelStore((s) => s.agentsByNode);
  const loadingAgentsByNode = useVaelStore((s) => s.loadingAgentsByNode);
  const loadAgentsForNode = useVaelStore((s) => s.loadAgentsForNode);
  const agentProgress = useVaelStore((s) => s.agentProgress);
  const selectedProviderNodeId = useVaelStore((s) => s.selectedProviderNodeId);
  const setSelectedProviderNodeId = useVaelStore((s) => s.setSelectedProviderNodeId);
  const startAgentSetup = useVaelStore((s) => s.startAgentSetup);
  const cancelAgentSetup = useVaelStore((s) => s.cancelAgentSetup);
  const clearAgentProgress = useVaelStore((s) => s.clearAgentProgress);
  const openSettings = useVaelStore((s) => s.openSettings);
  const bootstrap = useVaelStore((s) => s.bootstrap);

  const sortedNodes = useMemo(() => sortProviderNodes(nodes), [nodes]);
  const onlineNodes = useMemo(
    () => sortedNodes.filter((n) => n.status === "online"),
    [sortedNodes],
  );
  const defaultOnlineId = useMemo(() => resolveDefaultOnlineNodeId(sortedNodes), [sortedNodes]);
  const isMultiMachine = sortedNodes.length > 1;
  const onlineNodeIdsKey = useMemo(() => onlineNodes.map((n) => n.id).join(","), [onlineNodes]);

  // Preload provider lists for every online machine so counts and rows render immediately.
  useEffect(() => {
    if (!onlineNodeIdsKey) return;
    for (const id of onlineNodeIdsKey.split(",")) {
      void loadAgentsForNode(id);
    }
  }, [onlineNodeIdsKey, loadAgentsForNode]);

  const userNavigatedRef = useRef(false);
  const prevExternalNodeRef = useRef<string | null>(selectedProviderNodeId);

  const [selection, setSelection] = useState<ProviderSelection>(() =>
    resolveInitialProviderSelection({
      sortedNodes,
      agentsByNode,
      fallbackAgents: agents,
      preferredNodeId: selectedProviderNodeId,
    }),
  );
  const [collapsedNodes, setCollapsedNodes] = useState<Record<string, boolean>>({});
  const [railQuery, setRailQuery] = useState("");
  const [mobileShowDetail, setMobileShowDetail] = useState(false);
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [catalogTargetNodeId, setCatalogTargetNodeId] = useState<string>(
    () => selectedProviderNodeId ?? defaultOnlineId ?? "",
  );
  const [leadAgent, setLeadAgent] = useState(settings.defaultLeadAgentId);
  const [leadModel, setLeadModel] = useState(settings.defaultLeadModel);
  const [savingDefaults, setSavingDefaults] = useState(false);
  const [defaultsNotice, setDefaultsNotice] = useState<string | null>(null);

  useEffect(() => {
    setLeadAgent(settings.defaultLeadAgentId);
    setLeadModel(settings.defaultLeadModel);
  }, [settings.defaultLeadAgentId, settings.defaultLeadModel]);

  // Honor explicit external navigation targeting a specific node (e.g. from Machines view).
  useEffect(() => {
    if (selectedProviderNodeId === prevExternalNodeRef.current) return;
    prevExternalNodeRef.current = selectedProviderNodeId;
    if (!selectedProviderNodeId) return;
    const target = sortedNodes.find((n) => n.id === selectedProviderNodeId);
    if (!target) return;
    setCollapsedNodes((prev) => ({ ...prev, [target.id]: false }));
    setSelection((cur) => {
      if (cur.kind === "agent" && cur.nodeId === target.id) return cur;
      const entries = getAgentsForNode(target.id, agentsByNode, agents, defaultOnlineId);
      const firstConfigured = target.status === "online" ? entries.find((a) => a.configured) : null;
      if (firstConfigured) {
        return { kind: "agent", nodeId: target.id, agentId: firstConfigured.id };
      }
      return { kind: "machine", nodeId: target.id };
    });
  }, [selectedProviderNodeId, sortedNodes, agentsByNode, agents, defaultOnlineId]);

  // Reconcile selection when providers hydrate, get removed, or nodes go offline.
  useEffect(() => {
    if (selection.kind === "defaults") return;

    const currentNode = sortedNodes.find((n) => n.id === selection.nodeId) ?? null;
    if (!currentNode) {
      setSelection(
        resolveInitialProviderSelection({
          sortedNodes,
          agentsByNode,
          fallbackAgents: agents,
          preferredNodeId: selectedProviderNodeId,
        }),
      );
      return;
    }

    if (selection.kind === "agent") {
      if (currentNode.status !== "online") {
        setSelection({ kind: "machine", nodeId: currentNode.id });
        return;
      }
      const entries = getAgentsForNode(currentNode.id, agentsByNode, agents, defaultOnlineId);
      if (entries.length > 0 && !entries.some((a) => a.configured && a.id === selection.agentId)) {
        const nextConfigured = entries.find((a) => a.configured);
        setSelection(
          nextConfigured
            ? { kind: "agent", nodeId: currentNode.id, agentId: nextConfigured.id }
            : { kind: "machine", nodeId: currentNode.id },
        );
      }
      return;
    }

    // If we landed on an empty machine before caches hydrated and user hasn't clicked yet,
    // upgrade automatically to a configured provider once data arrives.
    if (!userNavigatedRef.current) {
      const hydrated = resolveInitialProviderSelection({
        sortedNodes,
        agentsByNode,
        fallbackAgents: agents,
        preferredNodeId: selectedProviderNodeId,
      });
      if (hydrated.kind === "agent") {
        setSelection(hydrated);
      }
    }
  }, [selection, sortedNodes, agentsByNode, agents, defaultOnlineId, selectedProviderNodeId]);

  const activeNodeId =
    selection.kind === "agent" || selection.kind === "machine"
      ? selection.nodeId
      : (selectedProviderNodeId ?? defaultOnlineId ?? undefined);
  const activeNode = sortedNodes.find((n) => n.id === activeNodeId) ?? null;
  const activeOnlineNodeId =
    activeNode && activeNode.status === "online" ? activeNode.id : (onlineNodes[0]?.id ?? "");

  const activeNodeAgents = activeNodeId
    ? getAgentsForNode(activeNodeId, agentsByNode, agents, defaultOnlineId)
    : agents;

  const selectedAgent =
    selection.kind === "agent"
      ? (activeNodeAgents.find((a) => a.configured && a.id === selection.agentId) ?? null)
      : null;

  // Aggregate enabled configured providers across all online nodes for Global Defaults.
  const allEnabledConfiguredAgents = useMemo(() => {
    const seen = new Map<string, AgentCatalogEntry>();
    for (const node of onlineNodes) {
      const list = getAgentsForNode(node.id, agentsByNode, agents, defaultOnlineId);
      for (const entry of list) {
        if (entry.configured && entry.enabled && !seen.has(entry.id)) {
          seen.set(entry.id, entry);
        }
      }
    }
    return Array.from(seen.values());
  }, [onlineNodes, agentsByNode, agents, defaultOnlineId]);

  const totalConfiguredAcrossFleet = useMemo(() => {
    let total = 0;
    for (const node of onlineNodes) {
      const list = getAgentsForNode(node.id, agentsByNode, agents, defaultOnlineId);
      total += list.filter((a) => a.configured).length;
    }
    return total;
  }, [onlineNodes, agentsByNode, agents, defaultOnlineId]);

  const nodeProgressEntries = Object.values(agentProgress).filter(
    (p) => !activeNodeId || !p.nodeId || p.nodeId === activeNodeId,
  );
  const backgroundProgressEntries = nodeProgressEntries.filter(
    (p) => !selectedAgent || p.agentId !== selectedAgent.id,
  );

  function selectAgent(nodeId: string, agentId: string) {
    userNavigatedRef.current = true;
    prevExternalNodeRef.current = nodeId;
    setSelection({ kind: "agent", nodeId, agentId });
    setCollapsedNodes((prev) => ({ ...prev, [nodeId]: false }));
    setMobileShowDetail(true);
    if (selectedProviderNodeId !== nodeId) {
      void setSelectedProviderNodeId(nodeId);
    }
  }

  function selectMachine(nodeId: string) {
    userNavigatedRef.current = true;
    prevExternalNodeRef.current = nodeId;
    setSelection({ kind: "machine", nodeId });
    setCollapsedNodes((prev) => ({ ...prev, [nodeId]: false }));
    setMobileShowDetail(true);
    const node = sortedNodes.find((n) => n.id === nodeId);
    if (node?.status === "online" && selectedProviderNodeId !== nodeId) {
      void setSelectedProviderNodeId(nodeId);
    }
  }

  function toggleNodeCollapsed(node: NodeRecord) {
    const currentlyCollapsed = collapsedNodes[node.id] ?? node.status !== "online";
    setCollapsedNodes((prev) => ({ ...prev, [node.id]: !currentlyCollapsed }));
    if (currentlyCollapsed) {
      // Expanding an offline or empty node also previews it on the right when appropriate.
      if (node.status !== "online") {
        selectMachine(node.id);
      }
    }
  }

  function openCatalogForNode(nodeId?: string) {
    const target = nodeId && onlineNodes.some((n) => n.id === nodeId) ? nodeId : activeOnlineNodeId;
    if (!target) return;
    setCatalogTargetNodeId(target);
    setCatalogOpen(true);
  }

  function openMachineSettings(nodeId?: string) {
    const target = nodeId ?? activeNode?.id;
    openSettings("nodes", target ? { machineNodeId: target } : undefined);
  }

  async function saveDefaults(e: React.FormEvent) {
    e.preventDefault();
    setSavingDefaults(true);
    setDefaultsNotice(null);
    try {
      await vaelApi.updateSettings({
        defaultLeadAgentId: leadAgent,
        defaultLeadModel: leadModel.trim() || "default",
      });
      await bootstrap();
      setDefaultsNotice("Saved default preferences.");
    } catch (err) {
      setDefaultsNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingDefaults(false);
    }
  }

  const [undoError, setUndoError] = useState<string | null>(null);
  async function undoAutomaticLead() {
    setSavingDefaults(true);
    setUndoError(null);
    try {
      const { settings } = await vaelApi.undoAutomaticLead();
      useVaelStore.setState({ settings });
      setDefaultsNotice(
        "Cleared the Hub default. Choose a provider before starting new bot tasks.",
      );
    } catch (error) {
      setUndoError(error instanceof Error ? error.message : "Could not undo the default.");
    } finally {
      setSavingDefaults(false);
    }
  }

  const automaticLeadName =
    allEnabledConfiguredAgents.find((agent) => agent.id === settings.defaultLeadAgentId)?.name ??
    settings.defaultLeadAgentId;
  const leadNotice = settings.leadOnboarding?.state === "automatic" && (
    <div className={styles.leadNotice} role="status">
      <Check size={15} aria-hidden="true" />
      <span>
        <strong>{automaticLeadName}</strong> was set as the Hub default.
        {undoError && <span role="alert">{undoError}</span>}
      </span>
      <button
        type="button"
        className={ui.btn}
        disabled={savingDefaults}
        onClick={() => void undoAutomaticLead()}
      >
        Undo
      </button>
    </div>
  );
  const selectedLeadEntry = allEnabledConfiguredAgents.find((a) => a.id === leadAgent);

  const normalizedQuery = railQuery.trim().toLowerCase();
  const visibleNodes = useMemo(() => {
    if (!normalizedQuery) return sortedNodes;
    return sortedNodes.filter((node) => {
      if (
        node.name.toLowerCase().includes(normalizedQuery) ||
        node.os.toLowerCase().includes(normalizedQuery) ||
        node.arch.toLowerCase().includes(normalizedQuery)
      ) {
        return true;
      }
      const list = getAgentsForNode(node.id, agentsByNode, agents, defaultOnlineId);
      return list.some(
        (a) =>
          a.configured &&
          (a.name.toLowerCase().includes(normalizedQuery) ||
            a.id.toLowerCase().includes(normalizedQuery)),
      );
    });
  }, [normalizedQuery, sortedNodes, agentsByNode, agents, defaultOnlineId]);

  const singleNode = !isMultiMachine ? (sortedNodes[0] ?? null) : null;
  const singleNodeAgents = singleNode
    ? getAgentsForNode(singleNode.id, agentsByNode, agents, defaultOnlineId)
    : agents;
  const singleNodeConfigured = singleNodeAgents.filter((a) => a.configured);
  const singleNodeUnconfiguredInFlight = singleNode
    ? Object.values(agentProgress).filter(
        (p) =>
          (!p.nodeId || p.nodeId === singleNode.id) &&
          isProgressInFlight(p) &&
          !singleNodeConfigured.some((a) => a.id === p.agentId),
      )
    : [];

  function renderProviderRow(nodeId: string, agent: AgentCatalogEntry, indented: boolean) {
    const rowProg = agentProgress[agentProgressKey(nodeId, agent.id)] ?? null;
    const rowBusy = isProgressInFlight(rowProg);
    const isSelected =
      selection.kind === "agent" && selection.nodeId === nodeId && selection.agentId === agent.id;
    return (
      <button
        key={`${nodeId}::${agent.id}`}
        type="button"
        className={styles.providerRow}
        data-indented={indented ? "true" : "false"}
        data-selected={isSelected}
        onClick={() => selectAgent(nodeId, agent.id)}
      >
        <div className={styles.providerRowLeft}>
          <span
            className={styles.statusDot}
            data-status={rowBusy ? "busy" : (agent.lastProbeStatus ?? "unknown")}
          />
          <div style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
            <span className={styles.providerName}>{agent.name}</span>
            <span className={styles.providerSub}>
              {rowProg && rowBusy
                ? progressShortStatus(rowProg)
                : agent.enabled
                  ? agent.defaultModel || "Provider default"
                  : "Disabled"}
            </span>
          </div>
        </div>
        {!agent.enabled && !rowBusy && (
          <span className={ui.badge} data-tone="closed">
            Off
          </span>
        )}
      </button>
    );
  }

  return (
    <div className={styles.shell} data-mobile-detail={mobileShowDetail ? "true" : "false"}>
      <aside className={styles.listCol}>
        <div className={styles.listHeader}>
          <div className={ui.rowBetween}>
            <strong style={{ fontSize: 14 }}>Providers</strong>
            <button
              type="button"
              className={`${ui.btn} ${ui.btnPrimary}`}
              style={{ padding: "5px 10px", fontSize: 12 }}
              disabled={onlineNodes.length === 0}
              title={
                onlineNodes.length === 0
                  ? "Connect a machine to add providers"
                  : activeNode && activeNode.status === "online" && isMultiMachine
                    ? `Add provider to ${activeNode.name}`
                    : "Browse ACP Registry"
              }
              onClick={() => openCatalogForNode()}
            >
              <Plus size={13} /> Add
            </button>
          </div>

          {sortedNodes.length >= 6 && (
            <div className={styles.railSearchWrap}>
              <Search size={12} className={styles.railSearchIcon} />
              <input
                className={styles.railSearchInput}
                placeholder="Filter machines or providers..."
                value={railQuery}
                onChange={(e) => setRailQuery(e.target.value)}
              />
              {railQuery && (
                <button
                  type="button"
                  className={styles.railSearchClear}
                  aria-label="Clear filter"
                  onClick={() => setRailQuery("")}
                >
                  <X size={11} />
                </button>
              )}
            </div>
          )}
        </div>

        <div className={styles.listScroll}>
          {!isMultiMachine ? (
            singleNodeConfigured.length === 0 && singleNodeUnconfiguredInFlight.length === 0 ? (
              <div
                style={{
                  padding: "24px 12px",
                  textAlign: "center",
                  fontSize: 12,
                  color: "var(--text-muted)",
                }}
              >
                No providers added yet.
              </div>
            ) : (
              <>
                {singleNodeConfigured.map((agent) =>
                  renderProviderRow(singleNode?.id ?? defaultOnlineId ?? "default", agent, false),
                )}
                {singleNodeUnconfiguredInFlight.map((prog) => {
                  const catalogEntry = singleNodeAgents.find((a) => a.id === prog.agentId);
                  return (
                    <button
                      key={`installing-${prog.agentId}`}
                      type="button"
                      className={styles.providerRow}
                      onClick={() => openCatalogForNode(singleNode?.id)}
                    >
                      <div className={styles.providerRowLeft}>
                        <span
                          className={styles.statusDot}
                          data-status={prog.stage === "queued" ? "queued" : "busy"}
                        />
                        <div style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
                          <span className={styles.providerName}>
                            {catalogEntry?.name ?? prog.agentId}
                          </span>
                          <span className={styles.providerSub}>{progressShortStatus(prog)}</span>
                        </div>
                      </div>
                    </button>
                  );
                })}
              </>
            )
          ) : visibleNodes.length === 0 ? (
            <div
              style={{
                padding: "24px 12px",
                textAlign: "center",
                fontSize: 12,
                color: "var(--text-muted)",
              }}
            >
              No matching machines or providers.
            </div>
          ) : (
            visibleNodes.map((node) => {
              const isOnline = node.status === "online";
              const nodeEntries = getAgentsForNode(node.id, agentsByNode, agents, defaultOnlineId);
              const nodeConfigured = nodeEntries.filter((a) => a.configured);
              const filteredConfigured =
                normalizedQuery &&
                !node.name.toLowerCase().includes(normalizedQuery) &&
                !node.os.toLowerCase().includes(normalizedQuery) &&
                !node.arch.toLowerCase().includes(normalizedQuery)
                  ? nodeConfigured.filter(
                      (a) =>
                        a.name.toLowerCase().includes(normalizedQuery) ||
                        a.id.toLowerCase().includes(normalizedQuery),
                    )
                  : nodeConfigured;
              const nodeInFlight = Object.values(agentProgress).filter(
                (p) =>
                  (p.nodeId === node.id || (!p.nodeId && node.id === defaultOnlineId)) &&
                  isProgressInFlight(p),
              );
              const nodeUnconfiguredInFlight = nodeInFlight.filter(
                (p) => !nodeConfigured.some((a) => a.id === p.agentId),
              );
              const isLoading = Boolean(loadingAgentsByNode[node.id] && !agentsByNode[node.id]);
              const isCollapsed = normalizedQuery ? false : (collapsedNodes[node.id] ?? !isOnline);
              const isActiveMachine =
                (selection.kind === "agent" || selection.kind === "machine") &&
                selection.nodeId === node.id;
              const isMachineRowSelected =
                selection.kind === "machine" && selection.nodeId === node.id;

              return (
                <div
                  key={node.id}
                  className={styles.machineGroup}
                  data-active={isActiveMachine ? "true" : "false"}
                  data-offline={!isOnline ? "true" : "false"}
                >
                  <div className={styles.machineGroupHeader} data-selected={isMachineRowSelected}>
                    <button
                      type="button"
                      className={styles.machineHeaderBtn}
                      aria-expanded={!isCollapsed}
                      onClick={() => toggleNodeCollapsed(node)}
                    >
                      <span className={styles.machineChevron}>
                        {isCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                      </span>
                      <span
                        className={styles.machineBeacon}
                        data-state={getMachineBeaconState(node)}
                      />
                      <span className={styles.machineName} title={node.name}>
                        {node.name}
                      </span>
                      {isLocalMachine(node) && <span className={styles.machineRoleTag}>Local</span>}
                    </button>

                    <div className={styles.machineHeaderMeta}>
                      {nodeInFlight.length > 0 ? (
                        <span
                          className={styles.machineBusyPill}
                          title={`${nodeInFlight.length} provider setup in progress`}
                        >
                          {nodeInFlight.length}
                        </span>
                      ) : !isOnline ? (
                        <span className={styles.machineCount}>
                          {node.status === "draining" ? "Draining" : "Offline"}
                        </span>
                      ) : (
                        <span className={styles.machineCount}>{nodeConfigured.length}</span>
                      )}
                      {isOnline && (
                        <button
                          type="button"
                          className={styles.machineAddBtn}
                          data-prominent={
                            isActiveMachine || nodeConfigured.length === 0 ? "true" : "false"
                          }
                          title={`Add provider to ${node.name}`}
                          aria-label={`Add provider to ${node.name}`}
                          onClick={() => openCatalogForNode(node.id)}
                        >
                          <Plus size={12} />
                        </button>
                      )}
                    </div>
                  </div>

                  {!isCollapsed && (
                    <div className={styles.machineGroupBody}>
                      {!isOnline ? (
                        <button
                          type="button"
                          className={styles.machineEmptyRow}
                          data-selected={isMachineRowSelected}
                          onClick={() => selectMachine(node.id)}
                        >
                          <span>
                            {node.status === "draining"
                              ? "Draining active tasks"
                              : "Machine offline"}
                          </span>
                          <span className={styles.machineEmptyHint}>Status</span>
                        </button>
                      ) : isLoading &&
                        filteredConfigured.length === 0 &&
                        nodeUnconfiguredInFlight.length === 0 ? (
                        <div className={styles.machineLoadingRow}>Loading providers...</div>
                      ) : filteredConfigured.length === 0 &&
                        nodeUnconfiguredInFlight.length === 0 ? (
                        <button
                          type="button"
                          className={styles.machineEmptyRow}
                          data-selected={isMachineRowSelected}
                          onClick={() => selectMachine(node.id)}
                        >
                          <span>No providers yet</span>
                        </button>
                      ) : (
                        <>
                          {filteredConfigured.map((agent) =>
                            renderProviderRow(node.id, agent, true),
                          )}
                          {nodeUnconfiguredInFlight.map((prog) => {
                            const catalogEntry = nodeEntries.find((a) => a.id === prog.agentId);
                            return (
                              <button
                                key={`${node.id}::installing-${prog.agentId}`}
                                type="button"
                                className={styles.providerRow}
                                data-indented="true"
                                onClick={() => openCatalogForNode(node.id)}
                              >
                                <div className={styles.providerRowLeft}>
                                  <span
                                    className={styles.statusDot}
                                    data-status={prog.stage === "queued" ? "queued" : "busy"}
                                  />
                                  <div
                                    style={{
                                      display: "flex",
                                      flexDirection: "column",
                                      minWidth: 0,
                                    }}
                                  >
                                    <span className={styles.providerName}>
                                      {catalogEntry?.name ?? prog.agentId}
                                    </span>
                                    <span className={styles.providerSub}>
                                      {progressShortStatus(prog)}
                                    </span>
                                  </div>
                                </div>
                              </button>
                            );
                          })}
                        </>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        <div className={styles.listFooter}>
          {leadNotice}
          <button
            type="button"
            className={styles.providerRow}
            data-selected={selection.kind === "defaults"}
            onClick={() => {
              userNavigatedRef.current = true;
              setSelection({ kind: "defaults" });
              setMobileShowDetail(true);
            }}
          >
            <div className={styles.providerRowLeft}>
              <SlidersHorizontal size={14} color="var(--text-secondary)" />
              <span className={styles.providerName}>Defaults</span>
            </div>
            {isMultiMachine && <span className={styles.footerScopeTag}>Global</span>}
          </button>
        </div>
      </aside>

      <section className={styles.detailCol}>
        <div className={styles.mobileBackBar}>
          <button
            type="button"
            className={styles.mobileBackBtn}
            onClick={() => setMobileShowDetail(false)}
          >
            <ArrowLeft size={14} />
            <span>All providers</span>
          </button>
          {isMultiMachine && activeNode && selection.kind !== "defaults" && (
            <span className={styles.mobileBackMachine}>{activeNode.name}</span>
          )}
        </div>
        {leadNotice}
        {!catalogOpen && backgroundProgressEntries.length > 0 && (
          <div className={styles.detailInner} style={{ marginBottom: 18, gap: 10 }}>
            {backgroundProgressEntries.map((prog) => (
              <SetupProgressCard
                key={agentProgressKey(prog.nodeId ?? activeNodeId, prog.agentId)}
                progress={prog}
                onCancel={() => void cancelAgentSetup(prog.agentId, prog.nodeId ?? activeNodeId)}
                onRetry={() => void startAgentSetup(prog.agentId, prog.nodeId ?? activeNodeId)}
                onDismiss={() => clearAgentProgress(prog.agentId, prog.nodeId ?? activeNodeId)}
                onConfigureProxy={() => openMachineSettings(prog.nodeId ?? activeNodeId)}
              />
            ))}
          </div>
        )}
        {selection.kind === "agent" && selectedAgent ? (
          <ProviderDetailPane
            key={`${selection.nodeId}::${selection.agentId}`}
            agent={selectedAgent}
            nodeId={selection.nodeId}
            node={activeNode}
            showMachineContext={isMultiMachine}
            onRemoved={() => {
              setSelection({ kind: "machine", nodeId: selection.nodeId });
              setMobileShowDetail(false);
            }}
            onConfigureProxy={() => openMachineSettings(selection.nodeId)}
          />
        ) : selection.kind === "machine" && activeNode ? (
          activeNode.status !== "online" ? (
            <div className={styles.detailInner}>
              <div className={styles.machineStateCard}>
                <div className={ui.row} style={{ gap: 8 }}>
                  <span
                    className={styles.machineBeacon}
                    data-state={getMachineBeaconState(activeNode)}
                  />
                  <strong style={{ fontSize: 17 }}>{activeNode.name}</strong>
                  <span
                    className={ui.badge}
                    data-tone={
                      activeNode.status === "draining"
                        ? "decision"
                        : activeNode.lastError || activeNode.status === "incompatible"
                          ? "failed"
                          : "closed"
                    }
                  >
                    {activeNode.status === "draining"
                      ? "Draining"
                      : activeNode.status === "incompatible"
                        ? "Incompatible"
                        : "Offline"}
                  </span>
                </div>
                <span className="mono" style={{ fontSize: 12, color: "var(--text-muted)" }}>
                  {activeNode.os} · {activeNode.arch}
                </span>
                <span style={{ fontSize: 13, color: "var(--text-secondary)", maxWidth: 480 }}>
                  Providers are installed and authenticated directly on each machine. Reconnect{" "}
                  <strong>{activeNode.name}</strong> to install, probe, or update its coding agents.
                </span>
                {activeNode.lastError && (
                  <span style={{ fontSize: 12, color: "var(--status-failed)", maxWidth: 480 }}>
                    {activeNode.lastError}
                  </span>
                )}
                <div className={ui.row} style={{ marginTop: 4 }}>
                  <button
                    type="button"
                    className={`${ui.btn} ${ui.btnPrimary}`}
                    onClick={() => openMachineSettings(activeNode.id)}
                  >
                    <Server size={13} /> Open Machines
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div className={styles.detailInner}>
              <div className={styles.machineStateCard}>
                <Bot size={28} color="var(--brand-gold)" />
                <strong style={{ fontSize: 16.5 }}>
                  {totalConfiguredAcrossFleet === 0
                    ? "Add your first coding agent provider"
                    : `No providers on ${activeNode.name}`}
                </strong>
                <span style={{ fontSize: 13, color: "var(--text-secondary)", maxWidth: 460 }}>
                  {totalConfiguredAcrossFleet === 0
                    ? `Connect Claude Code, Codex, Google Antigravity, Gemini CLI, OpenCode, or Cursor from the official ACP Registry. ${BRAND.name} discovers each agent's authentication methods, models, and session options automatically.`
                    : `Each machine maintains its own local agent runtimes and credentials. Add providers to ${activeNode.name} to run tasks on it.`}
                </span>
                {isMultiMachine && (
                  <div className={styles.emptyMachineMeta}>
                    <span className={styles.detailMachineLabel}>
                      <Server size={12} />
                      <strong>{activeNode.name}</strong>
                      <span className={styles.detailMachineArch}>
                        {activeNode.os} · {activeNode.arch}
                      </span>
                    </span>
                    <button
                      type="button"
                      className={styles.detailProxyLink}
                      onClick={() => openMachineSettings(activeNode.id)}
                    >
                      <Network size={11} />
                      <span>{nodeProxyLabel(activeNode)}</span>
                    </button>
                  </div>
                )}
                <div className={ui.row} style={{ marginTop: 6 }}>
                  <button
                    type="button"
                    className={`${ui.btn} ${ui.btnPrimary}`}
                    onClick={() => openCatalogForNode(activeNode.id)}
                  >
                    <Plus size={14} />
                    {isMultiMachine ? `Add to ${activeNode.name}` : "Browse ACP Registry"}
                  </button>
                </div>
              </div>
            </div>
          )
        ) : (
          <form className={styles.detailInner} onSubmit={saveDefaults}>
            <div>
              <h2 style={{ margin: 0, fontSize: 18, fontWeight: 650 }}>Defaults</h2>
              <span style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>
                Global fallback lead provider and model for new tasks across all machines. Manage
                Hub bearer authentication in Settings &rsaquo; General.
              </span>
            </div>

            <div className={styles.sectionCard}>
              <div className={styles.settingRow}>
                <span className={styles.settingTitle}>Default Lead Provider</span>
                <VaelSelect
                  value={leadAgent}
                  disabled={allEnabledConfiguredAgents.length === 0}
                  onChange={(nextId) => {
                    setLeadAgent(nextId);
                    const entry = allEnabledConfiguredAgents.find((a) => a.id === nextId);
                    setLeadModel(entry?.defaultModel ?? entry?.models[0] ?? "default");
                  }}
                  options={allEnabledConfiguredAgents.map((a) => ({
                    value: a.id,
                    label: a.name,
                    badge: a.defaultModel ?? undefined,
                  }))}
                />
              </div>

              <div className={styles.settingRow}>
                <span className={styles.settingTitle}>Default Lead Model</span>
                <VaelSelect
                  value={leadModel}
                  disabled={!selectedLeadEntry}
                  onChange={setLeadModel}
                  options={[
                    { value: "default", label: "Provider Default" },
                    ...(selectedLeadEntry?.models ?? [])
                      .filter((m) => m !== "default")
                      .map((m) => ({ value: m, label: m })),
                  ]}
                />
              </div>

              <div className={ui.rowBetween} style={{ paddingTop: 14 }}>
                <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                  {defaultsNotice ?? ""}
                </span>
                <button
                  type="submit"
                  className={`${ui.btn} ${ui.btnPrimary}`}
                  disabled={savingDefaults || allEnabledConfiguredAgents.length === 0}
                >
                  <Check size={14} /> {savingDefaults ? "Saving..." : "Save Defaults"}
                </button>
              </div>
            </div>
          </form>
        )}
      </section>

      <RegistryCatalogDialog
        open={catalogOpen}
        onOpenChange={setCatalogOpen}
        onlineNodes={onlineNodes}
        targetNodeId={catalogTargetNodeId || activeOnlineNodeId}
        onChangeTargetNodeId={(nextId) => setCatalogTargetNodeId(nextId)}
        onSelectConfigured={(nodeId, id) => {
          selectAgent(nodeId, id);
        }}
        onConfigureProxy={(nodeId) => openMachineSettings(nodeId)}
      />
    </div>
  );
}
