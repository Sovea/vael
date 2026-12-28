import {
  isNewerVersion,
  type NodeProxyMode,
  type NodeProxyTestResult,
  type NodeRecord,
} from "@vael/shared";
import {
  ArrowUpCircle,
  Check,
  Cpu,
  Globe,
  KeyRound,
  Network,
  PauseCircle,
  Pencil,
  Plus,
  RefreshCw,
  Terminal,
  Trash2,
  Unplug,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { vaelApi } from "../api/client.js";
import { getNodeLocalRepoCount } from "../lib/machines.js";
import { useVaelStore } from "../store/vael-store.js";
import layout from "../styles/layout.module.css";
import styles from "../styles/machines.module.css";
import ui from "../styles/ui.module.css";
import { Switch } from "../ui/index.js";
import { type ConnectDialogTab, ConnectMachineDialog } from "./ConnectMachineDialog.js";
import { SegmentedControl } from "./Primitives.js";

function topologyLabel(node: NodeRecord): string {
  if (node.connectionMode === "in_process" || node.transport === "in_process") {
    return "Local host";
  }
  if (node.connectionMode === "hub_outbound") {
    return "Direct link";
  }
  return "NAT tunnel";
}

function statusState(node: NodeRecord): "online" | "draining" | "offline" | "error" {
  if (node.status === "online") return "online";
  if (node.status === "draining") return "draining";
  if (node.status === "incompatible" || node.lastError) return "error";
  return "offline";
}

function statusTone(node: NodeRecord): "review" | "decision" | "failed" | "closed" {
  if (node.status === "online") return "review";
  if (node.status === "draining") return "decision";
  if (node.status === "incompatible" || node.lastError) return "failed";
  return "closed";
}

function statusLabel(node: NodeRecord): string {
  if (node.status === "online") return "Online";
  if (node.status === "draining") return "Draining";
  if (node.status === "incompatible") return "Incompatible";
  if (node.lastError) return "Connection issue";
  return "Offline";
}

function proxyDetailSummary(node: NodeRecord): string | null {
  if (node.proxy.mode === "custom" && node.proxy.url) {
    return `Proxy: ${node.proxy.url}`;
  }
  if (node.proxy.mode === "direct") {
    return "Proxy: Direct";
  }
  if (node.detectedSystemProxy) {
    return `System proxy: ${node.detectedSystemProxy}`;
  }
  return null;
}

export function NodesView() {
  const nodes = useVaelStore((s) => s.nodes);
  const repos = useVaelStore((s) => s.repos);
  const refreshNodes = useVaelStore((s) => s.refreshNodes);
  const systemUpdate = useVaelStore((s) => s.systemUpdate);
  const serverVersion = useVaelStore((s) => s.serverVersion);
  const refreshSystemUpdate = useVaelStore((s) => s.refreshSystemUpdate);
  const pendingMachineEditNodeId = useVaelStore((s) => s.pendingMachineEditNodeId);
  const consumePendingMachineEditNodeId = useVaelStore((s) => s.consumePendingMachineEditNodeId);

  const [connectOpen, setConnectOpen] = useState(false);
  const [connectTab, setConnectTab] = useState<ConnectDialogTab>("direct");
  const [repairNode, setRepairNode] = useState<NodeRecord | null>(null);
  const [busyAction, setBusyAction] = useState<{
    nodeId: string;
    action: "update" | "reconnect" | "drain" | "remove";
  } | null>(null);
  const [actionError, setActionError] = useState<{ nodeId: string; message: string } | null>(null);
  const [actionNotice, setActionNotice] = useState<{ nodeId: string; message: string } | null>(
    null,
  );

  useEffect(() => {
    if (!systemUpdate) {
      void refreshSystemUpdate();
    }
  }, [refreshSystemUpdate, systemUpdate]);

  // Inline editing state
  const [editingNodeId, setEditingNodeId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [editTags, setEditTags] = useState("");
  const [editSshHost, setEditSshHost] = useState("");
  const [editEndpoint, setEditEndpoint] = useState("");
  const [editProxyMode, setEditProxyMode] = useState<NodeProxyMode>("system");
  const [editProxyUrl, setEditProxyUrl] = useState("");
  const [editNoProxy, setEditNoProxy] = useState("");
  const [editApplyProxyToAgents, setEditApplyProxyToAgents] = useState(true);
  const [testingProxy, setTestingProxy] = useState(false);
  const [proxyTestResult, setProxyTestResult] = useState<NodeProxyTestResult | null>(null);
  const [proxyTestError, setProxyTestError] = useState<string | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);

  // Inline unpair confirmation state
  const [confirmRemoveId, setConfirmRemoveId] = useState<string | null>(null);

  const onlineCount = useMemo(() => nodes.filter((n) => n.status === "online").length, [nodes]);
  const remoteCount = useMemo(
    () =>
      nodes.filter((n) => n.transport !== "in_process" && n.connectionMode !== "in_process").length,
    [nodes],
  );

  function openConnect(tab: ConnectDialogTab) {
    setRepairNode(null);
    setConnectTab(tab);
    setConnectOpen(true);
  }

  function openRepair(node: NodeRecord) {
    setRepairNode(node);
    setConnectTab(node.connectionMode === "node_outbound" ? "nat" : "direct");
    setConnectOpen(true);
  }

  const startEditing = useCallback((node: NodeRecord) => {
    setConfirmRemoveId(null);
    setActionError(null);
    setEditingNodeId(node.id);
    setEditName(node.name);
    setEditTags(node.tags.join(", "));
    setEditSshHost(node.sshHost ?? "");
    setEditEndpoint(node.endpointUrl ?? "");
    setEditProxyMode(node.proxy.mode);
    setEditProxyUrl(node.proxy.url ?? "");
    setEditNoProxy(node.proxy.noProxy ?? "");
    setEditApplyProxyToAgents(node.proxy.applyToAgents);
    setProxyTestResult(null);
    setProxyTestError(null);
  }, []);

  useEffect(() => {
    if (!pendingMachineEditNodeId) return;
    const match = nodes.find((n) => n.id === pendingMachineEditNodeId);
    consumePendingMachineEditNodeId();
    if (match) {
      startEditing(match);
    }
  }, [pendingMachineEditNodeId, nodes, consumePendingMachineEditNodeId, startEditing]);

  function buildDraftProxyPatch() {
    return {
      mode: editProxyMode,
      url: editProxyMode === "custom" ? editProxyUrl.trim() || null : editProxyUrl.trim() || null,
      noProxy: editNoProxy.trim() || null,
      applyToAgents: editApplyProxyToAgents,
    };
  }

  async function handleTestProxy(node: NodeRecord) {
    setTestingProxy(true);
    setProxyTestResult(null);
    setProxyTestError(null);
    try {
      const { result } = await vaelApi.testNodeProxy(node.id, {
        proxy: buildDraftProxyPatch(),
      });
      setProxyTestResult(result);
    } catch (err) {
      setProxyTestError(err instanceof Error ? err.message : "Failed to test proxy connection.");
    } finally {
      setTestingProxy(false);
    }
  }

  async function handleSaveEdit(node: NodeRecord) {
    setSavingEdit(true);
    setActionError(null);
    try {
      const tags = editTags
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);
      await vaelApi.updateNode(node.id, {
        name: editName.trim() || node.name,
        tags,
        sshHost: editSshHost.trim() || null,
        proxy: buildDraftProxyPatch(),
        ...(node.connectionMode === "hub_outbound" && editEndpoint.trim()
          ? { endpointUrl: editEndpoint.trim() }
          : {}),
      });
      setEditingNodeId(null);
      await refreshNodes();
    } catch (err) {
      setActionError({
        nodeId: node.id,
        message: err instanceof Error ? err.message : "Failed to save machine settings.",
      });
    } finally {
      setSavingEdit(false);
    }
  }

  async function handleReconnect(nodeId: string) {
    setBusyAction({ nodeId, action: "reconnect" });
    setActionError(null);
    try {
      await vaelApi.reconnectNode(nodeId);
      await refreshNodes();
    } catch (err) {
      setActionError({
        nodeId,
        message: err instanceof Error ? err.message : "Failed to reconnect machine.",
      });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDrain(nodeId: string) {
    setBusyAction({ nodeId, action: "drain" });
    setActionError(null);
    try {
      await vaelApi.drainNode(nodeId, false);
      await refreshNodes();
    } catch (err) {
      setActionError({
        nodeId,
        message: err instanceof Error ? err.message : "Failed to drain machine.",
      });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRemove(nodeId: string) {
    setBusyAction({ nodeId, action: "remove" });
    setActionError(null);
    setActionNotice(null);
    try {
      await vaelApi.removeNode(nodeId);
      setConfirmRemoveId(null);
      if (editingNodeId === nodeId) setEditingNodeId(null);
      await refreshNodes();
    } catch (err) {
      setActionError({
        nodeId,
        message: err instanceof Error ? err.message : "Failed to remove machine.",
      });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleUpdateNode(node: NodeRecord, targetVersion: string) {
    setBusyAction({ nodeId: node.id, action: "update" });
    setActionError(null);
    setActionNotice(null);
    try {
      const { result } = await vaelApi.triggerNodeUpdate(node.id, {
        targetVersion,
        registryUrl: systemUpdate?.registryUrl,
        waitForIdle: true,
      });
      if (result.ok) {
        setActionNotice({ nodeId: node.id, message: result.message });
      } else {
        setActionError({ nodeId: node.id, message: result.message });
      }
      await refreshNodes();
    } catch (err) {
      setActionError({
        nodeId: node.id,
        message: err instanceof Error ? err.message : "Failed to update machine.",
      });
    } finally {
      setBusyAction(null);
    }
  }

  const summaryText =
    nodes.length === 0
      ? "No execution machines are registered yet."
      : `${onlineCount} of ${nodes.length} ${nodes.length === 1 ? "machine" : "machines"} online. Tasks run locally or dispatch to any linked host.`;

  return (
    <div className={styles.pageScroll}>
      <div className={layout.fullPage}>
        <div className={styles.header}>
          <div className={styles.headerCopy}>
            <h2 className={styles.title}>Machines</h2>
            <p className={styles.subtitle}>{summaryText}</p>
          </div>
          <button
            type="button"
            className={`${ui.btn} ${ui.btnPrimary}`}
            onClick={() => openConnect("direct")}
          >
            <Plus size={14} />
            Connect machine
          </button>
        </div>

        <div className={styles.ledger}>
          {nodes.map((node) => {
            const isLocal = node.transport === "in_process" || node.connectionMode === "in_process";
            const isDirect = node.connectionMode === "hub_outbound";
            const isBusy = busyAction?.nodeId === node.id;
            const busyKind = isBusy ? busyAction.action : null;
            const isEditing = editingNodeId === node.id;
            const isConfirmingRemove = confirmRemoveId === node.id;
            const rowError = actionError?.nodeId === node.id ? actionError.message : null;
            const rowNotice = actionNotice?.nodeId === node.id ? actionNotice.message : null;
            const currentHubVersion = systemUpdate?.currentVersion ?? serverVersion ?? null;
            const latestRegistryVersion = systemUpdate?.latestVersion ?? null;
            const desiredVersion =
              latestRegistryVersion && isNewerVersion(latestRegistryVersion, currentHubVersion)
                ? latestRegistryVersion
                : currentHubVersion;
            const nodeUpdateAvailable = Boolean(
              !isLocal && node.appVersion && isNewerVersion(desiredVersion, node.appVersion),
            );
            const canRemoteSelfUpdate = Boolean(
              nodeUpdateAvailable &&
                node.status === "online" &&
                node.updateStrategy !== "manual" &&
                node.capabilities.includes("node.self_update.v1"),
            );
            const supportsNodeProxy = node.capabilities.includes("node.proxy.v1");

            return (
              <div key={node.id} className={styles.machineBlock}>
                <div className={styles.machineRow}>
                  <div className={styles.machineIdentity}>
                    <span
                      className={styles.statusBeacon}
                      data-state={statusState(node)}
                      aria-hidden="true"
                    />
                    <div className={styles.identityBody}>
                      <div className={styles.nameLine}>
                        <span className={styles.machineName}>{node.name}</span>
                        <span className={ui.badge} data-tone={statusTone(node)}>
                          {statusLabel(node)}
                        </span>
                        <span className={styles.topologyTag}>{topologyLabel(node)}</span>
                        {node.appVersion && (
                          <span className={`${styles.versionTag} mono`}>v{node.appVersion}</span>
                        )}
                        {nodeUpdateAvailable && desiredVersion && (
                          <span className={styles.versionDelta}>v{desiredVersion} available</span>
                        )}
                      </div>

                      <div className={styles.detailLine}>
                        <span className={styles.detailItem}>
                          <Cpu size={12} />
                          <span>
                            {node.os}/{node.arch}
                          </span>
                        </span>

                        {node.endpointUrl && (
                          <span className={styles.detailItem}>
                            <Globe size={12} />
                            <span className={styles.addressText}>{node.endpointUrl}</span>
                          </span>
                        )}

                        {node.sshHost && (
                          <span className={styles.detailItem}>
                            <Terminal size={12} />
                            <span className={styles.addressText}>{node.sshHost}</span>
                          </span>
                        )}

                        {proxyDetailSummary(node) && (
                          <span className={styles.detailItem}>
                            <Network size={12} />
                            <span className={styles.addressText}>{proxyDetailSummary(node)}</span>
                          </span>
                        )}
                      </div>

                      {node.tags.length > 0 && (
                        <div className={styles.tagsLine}>
                          {node.tags.map((tag) => (
                            <span key={tag} className={styles.capTag}>
                              {tag}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>

                  <div className={styles.actionRail}>
                    {canRemoteSelfUpdate && desiredVersion && (
                      <button
                        type="button"
                        className={ui.btn}
                        disabled={isBusy}
                        onClick={() => void handleUpdateNode(node, desiredVersion)}
                      >
                        <ArrowUpCircle size={13} />
                        {busyKind === "update" ? "Updating..." : "Update"}
                      </button>
                    )}

                    {isDirect && node.status !== "online" && (
                      <button
                        type="button"
                        className={ui.btn}
                        disabled={isBusy}
                        onClick={() => void handleReconnect(node.id)}
                      >
                        <RefreshCw size={12} />
                        {busyKind === "reconnect" ? "Reconnecting..." : "Reconnect"}
                      </button>
                    )}

                    {!isLocal && node.status === "online" && (
                      <button
                        type="button"
                        className={`${ui.btn} ${ui.btnGhost}`}
                        disabled={isBusy}
                        onClick={() => void handleDrain(node.id)}
                      >
                        <PauseCircle size={13} />
                        {busyKind === "drain" ? "Draining..." : "Drain"}
                      </button>
                    )}

                    <button
                      type="button"
                      className={`${ui.btn} ${ui.btnGhost}`}
                      disabled={isBusy}
                      onClick={() => (isEditing ? setEditingNodeId(null) : startEditing(node))}
                    >
                      <Pencil size={12} />
                      Edit
                    </button>

                    {!isLocal && (
                      <button
                        type="button"
                        className={`${ui.btn} ${ui.btnGhost}`}
                        disabled={isBusy}
                        onClick={() => {
                          setEditingNodeId(null);
                          setConfirmRemoveId((curr) => (curr === node.id ? null : node.id));
                        }}
                      >
                        <Unplug size={12} />
                        Unpair
                      </button>
                    )}
                  </div>
                </div>

                {node.lastError && node.status !== "online" && (
                  <div className={styles.diagnostic}>
                    <span className={styles.diagnosticText}>{node.lastError}</span>
                    <div className={ui.row} style={{ gap: 6 }}>
                      {!isLocal && (
                        <button
                          type="button"
                          className={ui.btn}
                          disabled={isBusy}
                          onClick={() => openRepair(node)}
                        >
                          <KeyRound size={12} />
                          Re-pair
                        </button>
                      )}
                      {isDirect && (
                        <button
                          type="button"
                          className={ui.btn}
                          disabled={isBusy}
                          onClick={() => void handleReconnect(node.id)}
                        >
                          <RefreshCw size={12} />
                          Retry now
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {rowNotice && (
                  <div className={styles.inlineConfirm}>
                    <span className={styles.inlineConfirmCopy}>{rowNotice}</span>
                  </div>
                )}

                {rowError && <div className={styles.diagnostic}>{rowError}</div>}

                {isEditing && (
                  <div className={styles.inlinePanel}>
                    <div className={styles.editGrid}>
                      <div className={ui.field}>
                        <label className={ui.fieldLabel} htmlFor={`edit-name-${node.id}`}>
                          Machine name
                        </label>
                        <input
                          id={`edit-name-${node.id}`}
                          type="text"
                          className={ui.input}
                          value={editName}
                          onChange={(e) => setEditName(e.target.value)}
                        />
                      </div>

                      <div className={ui.field}>
                        <label className={ui.fieldLabel} htmlFor={`edit-ssh-${node.id}`}>
                          SSH host
                        </label>
                        <input
                          id={`edit-ssh-${node.id}`}
                          type="text"
                          className={ui.input}
                          placeholder="box.tailnet"
                          value={editSshHost}
                          onChange={(e) => setEditSshHost(e.target.value)}
                        />
                      </div>

                      <div className={ui.field}>
                        <label className={ui.fieldLabel} htmlFor={`edit-tags-${node.id}`}>
                          Capability tags
                        </label>
                        <input
                          id={`edit-tags-${node.id}`}
                          type="text"
                          className={ui.input}
                          placeholder="linux, gpu, cuda"
                          value={editTags}
                          onChange={(e) => setEditTags(e.target.value)}
                        />
                      </div>

                      {isDirect && (
                        <div className={ui.field}>
                          <label className={ui.fieldLabel} htmlFor={`edit-endpoint-${node.id}`}>
                            Endpoint URL
                          </label>
                          <input
                            id={`edit-endpoint-${node.id}`}
                            type="text"
                            className={ui.input}
                            value={editEndpoint}
                            onChange={(e) => setEditEndpoint(e.target.value)}
                          />
                        </div>
                      )}
                    </div>

                    <div className={styles.proxySection}>
                      <div className={styles.proxyHeader}>
                        <div className={ui.row} style={{ gap: 6 }}>
                          <Network size={13} color="var(--accent-interactive)" />
                          <strong style={{ fontSize: 13 }}>Outbound proxy</strong>
                        </div>
                        <SegmentedControl
                          value={editProxyMode}
                          onChange={(nextMode) => {
                            setEditProxyMode(nextMode);
                            setProxyTestResult(null);
                            setProxyTestError(null);
                          }}
                          options={[
                            { value: "system", label: "Auto (env)" },
                            { value: "direct", label: "Direct" },
                            { value: "custom", label: "Custom" },
                          ]}
                        />
                      </div>

                      {editProxyMode === "system" && (
                        <span className={styles.fieldHint}>
                          {node.detectedSystemProxy ? (
                            <>
                              Detected on <strong>{node.name}</strong>:{" "}
                              <span className="mono">{node.detectedSystemProxy}</span> (from{" "}
                              <span className="mono">HTTPS_PROXY</span> /{" "}
                              <span className="mono">HTTP_PROXY</span> /{" "}
                              <span className="mono">ALL_PROXY</span>).
                            </>
                          ) : (
                            <>
                              No proxy environment variables detected on{" "}
                              <strong>{node.name}</strong> — downloads and agents connect directly.
                            </>
                          )}
                        </span>
                      )}

                      {editProxyMode === "direct" && (
                        <span className={styles.fieldHint}>
                          Always connect directly from <strong>{node.name}</strong>, ignoring any
                          host proxy environment variables.
                        </span>
                      )}

                      {editProxyMode === "custom" && (
                        <div className={styles.editGrid}>
                          <div className={ui.field}>
                            <label className={ui.fieldLabel} htmlFor={`edit-proxy-url-${node.id}`}>
                              Proxy URL (reachable from {node.name})
                            </label>
                            <input
                              id={`edit-proxy-url-${node.id}`}
                              type="text"
                              className={`${ui.input} mono`}
                              placeholder="http://127.0.0.1:7890 or socks5://127.0.0.1:1080"
                              value={editProxyUrl}
                              onChange={(e) => {
                                setEditProxyUrl(e.target.value);
                                setProxyTestResult(null);
                                setProxyTestError(null);
                              }}
                            />
                            <span className={styles.fieldHint}>
                              Supports <span className="mono">http://</span>,{" "}
                              <span className="mono">https://</span>,{" "}
                              <span className="mono">socks5://</span>, and{" "}
                              <span className="mono">socks5h://</span>.
                              {node.proxy.hasCredentials
                                ? " Stored credentials are preserved unless you replace this URL."
                                : ""}
                            </span>
                          </div>

                          <div className={ui.field}>
                            <label className={ui.fieldLabel} htmlFor={`edit-no-proxy-${node.id}`}>
                              Bypass list (NO_PROXY)
                            </label>
                            <input
                              id={`edit-no-proxy-${node.id}`}
                              type="text"
                              className={`${ui.input} mono`}
                              placeholder="*.corp.internal,10.0.0.0/8"
                              value={editNoProxy}
                              onChange={(e) => {
                                setEditNoProxy(e.target.value);
                                setProxyTestResult(null);
                                setProxyTestError(null);
                              }}
                            />
                            <span className={styles.fieldHint}>
                              <span className="mono">127.0.0.1, localhost, ::1</span> are always
                              bypassed automatically.
                            </span>
                          </div>
                        </div>
                      )}

                      {editProxyMode !== "system" && (
                        <div className={styles.proxyToggleRow}>
                          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                            <span style={{ fontSize: 12.5, fontWeight: 540 }}>
                              Apply to ACP agent processes
                            </span>
                            <span className={styles.fieldHint}>
                              Also apply this setting to <span className="mono">npx</span> /{" "}
                              <span className="mono">uvx</span> packages, authentication, and agent
                              runs on this machine. Per-provider environment keys override this.
                            </span>
                          </div>
                          <Switch
                            ariaLabel="Apply proxy settings to ACP agent processes"
                            checked={editApplyProxyToAgents}
                            onCheckedChange={setEditApplyProxyToAgents}
                          />
                        </div>
                      )}

                      {!supportsNodeProxy && (
                        <div className={styles.securityCallout}>
                          <strong>{node.name}</strong> is running an older runtime without{" "}
                          <span className="mono">node.proxy.v1</span>. Update this machine to enable
                          per-machine download proxy routing and live connectivity testing (ACP
                          agent processes still receive proxy environment overrides).
                        </div>
                      )}

                      <div className={styles.proxyTestRow}>
                        <button
                          type="button"
                          className={ui.btn}
                          disabled={
                            testingProxy ||
                            node.status !== "online" ||
                            !supportsNodeProxy ||
                            (editProxyMode === "custom" && !editProxyUrl.trim())
                          }
                          onClick={() => void handleTestProxy(node)}
                        >
                          <RefreshCw size={12} />
                          {testingProxy ? `Testing on ${node.name}...` : `Test on ${node.name}`}
                        </button>
                        {node.status !== "online" ? (
                          <span className={styles.fieldHint}>
                            Machine must be online to run a live connectivity test.
                          </span>
                        ) : !supportsNodeProxy ? (
                          <span className={styles.fieldHint}>
                            Requires machine update (<span className="mono">node.proxy.v1</span>).
                          </span>
                        ) : null}
                      </div>

                      {proxyTestResult && (
                        <div
                          className={styles.proxyTestNotice}
                          data-tone={proxyTestResult.ok ? "ok" : "error"}
                        >
                          {proxyTestResult.ok ? (
                            <>
                              <Check size={13} style={{ flexShrink: 0 }} />
                              <span>
                                Reachable from <strong>{node.name}</strong> · HTTP{" "}
                                {proxyTestResult.statusCode} · {proxyTestResult.latencyMs}ms{" "}
                                {proxyTestResult.effectiveProxy ? (
                                  <>
                                    via{" "}
                                    <span className="mono">{proxyTestResult.effectiveProxy}</span>
                                  </>
                                ) : (
                                  "(direct)"
                                )}
                              </span>
                            </>
                          ) : (
                            <span>
                              Test failed on <strong>{node.name}</strong> (
                              {proxyTestResult.latencyMs}
                              ms
                              {proxyTestResult.effectiveProxy
                                ? ` via ${proxyTestResult.effectiveProxy}`
                                : ", direct"}
                              ): {proxyTestResult.error ?? "Connection error"}
                            </span>
                          )}
                        </div>
                      )}

                      {proxyTestError && (
                        <div className={styles.proxyTestNotice} data-tone="error">
                          <span>{proxyTestError}</span>
                        </div>
                      )}
                    </div>

                    <div className={styles.editActions}>
                      <button
                        type="button"
                        className={ui.btn}
                        disabled={savingEdit}
                        onClick={() => setEditingNodeId(null)}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        className={`${ui.btn} ${ui.btnPrimary}`}
                        disabled={
                          savingEdit ||
                          !editName.trim() ||
                          (editProxyMode === "custom" && !editProxyUrl.trim())
                        }
                        onClick={() => void handleSaveEdit(node)}
                      >
                        {savingEdit ? "Saving..." : "Save changes"}
                      </button>
                    </div>
                  </div>
                )}

                {isConfirmingRemove &&
                  (() => {
                    const localRepoCount = getNodeLocalRepoCount(node.id, repos);
                    return (
                      <div className={styles.inlineConfirm}>
                        <span className={styles.inlineConfirmCopy}>
                          Unpairing <strong>{node.name}</strong> revokes its credentials
                          {localRepoCount > 0
                            ? ` and clears ${localRepoCount} local repo ${localRepoCount === 1 ? "binding" : "bindings"} on this machine`
                            : ""}
                          . Task history stays intact.
                        </span>
                        <div className={ui.row}>
                          <button
                            type="button"
                            className={ui.btn}
                            disabled={isBusy}
                            onClick={() => {
                              setConfirmRemoveId(null);
                              openRepair(node);
                            }}
                          >
                            <KeyRound size={12} />
                            Re-pair instead
                          </button>
                          <button
                            type="button"
                            className={`${ui.btn} ${ui.btnDanger}`}
                            disabled={isBusy}
                            onClick={() => void handleRemove(node.id)}
                          >
                            <Trash2 size={12} />
                            {busyKind === "remove" ? "Unpairing..." : "Confirm unpair"}
                          </button>
                          <button
                            type="button"
                            className={`${ui.btn} ${ui.btnGhost}`}
                            disabled={isBusy}
                            onClick={() => setConfirmRemoveId(null)}
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    );
                  })()}
              </div>
            );
          })}
        </div>

        {remoteCount === 0 && (
          <div className={styles.inviteStrip}>
            <div className={`${styles.invitePath} ${styles.invitePathPrimary}`}>
              <div>
                <h3 className={styles.inviteTitle}>Connect a reachable machine</h3>
                <p className={styles.inviteDesc}>
                  Start <span className="mono">vael node serve</span> on a VPS, GPU host, or
                  Tailscale machine, then enter its URL and one-time pairing code here. No hub ports
                  need to be exposed.
                </p>
              </div>
              <div>
                <button
                  type="button"
                  className={`${ui.btn} ${ui.btnPrimary}`}
                  onClick={() => openConnect("direct")}
                >
                  Connect with pairing code
                </button>
              </div>
            </div>

            <div className={styles.invitePath}>
              <div>
                <h3 className={styles.inviteTitle}>Link a machine behind NAT</h3>
                <p className={styles.inviteDesc}>
                  Generate a single-use hub pairing code for laptops or office machines that cannot
                  accept incoming connections. Never shares this hub&apos;s master token.
                </p>
              </div>
              <div>
                <button type="button" className={ui.btn} onClick={() => openConnect("nat")}>
                  Generate NAT join command
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      <ConnectMachineDialog
        open={connectOpen}
        initialTab={connectTab}
        repairNode={repairNode}
        onOpenChange={(nextOpen) => {
          setConnectOpen(nextOpen);
          if (!nextOpen) setRepairNode(null);
        }}
        onConnected={() => {
          setRepairNode(null);
          void refreshNodes();
        }}
      />
    </div>
  );
}
