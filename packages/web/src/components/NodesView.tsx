import { useT } from "@vael/i18n/react";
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
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { vaelApi } from "../api/client.js";
import { getNodeLocalRepoCount } from "../lib/machines.js";
import { useVaelStore } from "../store/vael-store.js";
import layout from "../styles/layout.module.css";
import styles from "../styles/machines.module.css";
import ui from "../styles/ui.module.css";
import { Switch } from "../ui/index.js";
import { type ConnectDialogTab, ConnectMachineDialog } from "./ConnectMachineDialog.js";
import { SegmentedControl } from "./Primitives.js";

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

export function NodesView() {
  const { t, rich } = useT();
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

  const richTags = {
    strong: (children: ReactNode) => <strong>{children}</strong>,
    mono: (children: ReactNode) => <span className="mono">{children}</span>,
  };

  function topologyLabel(node: NodeRecord): string {
    if (node.connectionMode === "in_process" || node.transport === "in_process") {
      return t("fleet.nodes.topologyLocal");
    }
    if (node.connectionMode === "hub_outbound") {
      return t("fleet.nodes.topologyDirect");
    }
    return t("fleet.nodes.topologyNat");
  }

  function statusLabel(node: NodeRecord): string {
    if (node.status === "online") return t("common.status.online");
    if (node.status === "draining") return t("fleet.nodes.statusDraining");
    if (node.status === "incompatible") return t("fleet.nodes.statusIncompatible");
    if (node.lastError) return t("fleet.nodes.statusConnectionIssue");
    return t("common.status.offline");
  }

  function proxyDetailSummary(node: NodeRecord): string | null {
    if (node.proxy.mode === "custom" && node.proxy.url) {
      return t("fleet.nodes.proxySummaryCustom", { url: node.proxy.url });
    }
    if (node.proxy.mode === "direct") {
      return t("fleet.nodes.proxySummaryDirect");
    }
    if (node.detectedSystemProxy) {
      return t("fleet.nodes.proxySummarySystem", { url: node.detectedSystemProxy });
    }
    return null;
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
      setProxyTestError(err instanceof Error ? err.message : t("fleet.nodes.errorTestProxy"));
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
        message: err instanceof Error ? err.message : t("fleet.nodes.errorSave"),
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
        message: err instanceof Error ? err.message : t("fleet.nodes.errorReconnect"),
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
        message: err instanceof Error ? err.message : t("fleet.nodes.errorDrain"),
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
        message: err instanceof Error ? err.message : t("fleet.nodes.errorRemove"),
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
        message: err instanceof Error ? err.message : t("fleet.nodes.errorUpdate"),
      });
    } finally {
      setBusyAction(null);
    }
  }

  const summaryText =
    nodes.length === 0
      ? t("fleet.nodes.emptySummary")
      : t("fleet.nodes.summary", { online: onlineCount, total: nodes.length });

  return (
    <div className={styles.pageScroll}>
      <div className={layout.fullPage}>
        <div className={styles.header}>
          <div className={styles.headerCopy}>
            <h2 className={styles.title}>{t("fleet.nodes.title")}</h2>
            <p className={styles.subtitle}>{summaryText}</p>
          </div>
          <button
            type="button"
            className={`${ui.btn} ${ui.btnPrimary}`}
            onClick={() => openConnect("direct")}
          >
            <Plus size={14} />
            {t("fleet.nodes.connectMachine")}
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
                          <span className={styles.versionDelta}>
                            {t("fleet.nodes.versionAvailable", { version: desiredVersion })}
                          </span>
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
                        {busyKind === "update"
                          ? t("common.status.updating")
                          : t("common.actions.update")}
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
                        {busyKind === "reconnect"
                          ? t("common.status.reconnecting")
                          : t("fleet.nodes.reconnect")}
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
                        {busyKind === "drain" ? t("fleet.nodes.draining") : t("fleet.nodes.drain")}
                      </button>
                    )}

                    <button
                      type="button"
                      className={`${ui.btn} ${ui.btnGhost}`}
                      disabled={isBusy}
                      onClick={() => (isEditing ? setEditingNodeId(null) : startEditing(node))}
                    >
                      <Pencil size={12} />
                      {t("common.actions.edit")}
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
                        {t("fleet.nodes.unpair")}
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
                          {t("fleet.nodes.repair")}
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
                          {t("fleet.nodes.retryNow")}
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
                          {t("fleet.nodes.fieldName")}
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
                          {t("fleet.nodes.fieldSshHost")}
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
                          {t("fleet.nodes.fieldTags")}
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
                            {t("fleet.nodes.fieldEndpointUrl")}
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
                          <strong style={{ fontSize: 13 }}>{t("fleet.nodes.proxyTitle")}</strong>
                        </div>
                        <SegmentedControl
                          value={editProxyMode}
                          onChange={(nextMode) => {
                            setEditProxyMode(nextMode);
                            setProxyTestResult(null);
                            setProxyTestError(null);
                          }}
                          options={[
                            { value: "system", label: t("fleet.nodes.proxyModeAuto") },
                            { value: "direct", label: t("fleet.nodes.proxyModeDirect") },
                            { value: "custom", label: t("fleet.nodes.proxyModeCustom") },
                          ]}
                        />
                      </div>

                      {editProxyMode === "system" && (
                        <span className={styles.fieldHint}>
                          {node.detectedSystemProxy
                            ? rich(
                                "fleet.nodes.proxyDetectedHint",
                                { name: node.name, url: node.detectedSystemProxy },
                                richTags,
                              )
                            : rich(
                                "fleet.nodes.proxyNoneDetectedHint",
                                { name: node.name },
                                richTags,
                              )}
                        </span>
                      )}

                      {editProxyMode === "direct" && (
                        <span className={styles.fieldHint}>
                          {rich("fleet.nodes.proxyDirectHint", { name: node.name }, richTags)}
                        </span>
                      )}

                      {editProxyMode === "custom" && (
                        <div className={styles.editGrid}>
                          <div className={ui.field}>
                            <label className={ui.fieldLabel} htmlFor={`edit-proxy-url-${node.id}`}>
                              {t("fleet.nodes.proxyUrlLabel", { name: node.name })}
                            </label>
                            <input
                              id={`edit-proxy-url-${node.id}`}
                              type="text"
                              className={`${ui.input} mono`}
                              placeholder={t("fleet.nodes.proxyUrlPlaceholder")}
                              value={editProxyUrl}
                              onChange={(e) => {
                                setEditProxyUrl(e.target.value);
                                setProxyTestResult(null);
                                setProxyTestError(null);
                              }}
                            />
                            <span className={styles.fieldHint}>
                              {rich(
                                node.proxy.hasCredentials
                                  ? "fleet.nodes.proxyUrlHintWithCreds"
                                  : "fleet.nodes.proxyUrlHint",
                                undefined,
                                richTags,
                              )}
                            </span>
                          </div>

                          <div className={ui.field}>
                            <label className={ui.fieldLabel} htmlFor={`edit-no-proxy-${node.id}`}>
                              {t("fleet.nodes.noProxyLabel")}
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
                              {rich("fleet.nodes.noProxyHint", undefined, richTags)}
                            </span>
                          </div>
                        </div>
                      )}

                      {editProxyMode !== "system" && (
                        <div className={styles.proxyToggleRow}>
                          <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                            <span style={{ fontSize: 12.5, fontWeight: 540 }}>
                              {t("fleet.nodes.proxyApplyAgentsLabel")}
                            </span>
                            <span className={styles.fieldHint}>
                              {rich("fleet.nodes.proxyApplyAgentsHint", undefined, richTags)}
                            </span>
                          </div>
                          <Switch
                            ariaLabel={t("fleet.nodes.proxyApplyAgentsAria")}
                            checked={editApplyProxyToAgents}
                            onCheckedChange={setEditApplyProxyToAgents}
                          />
                        </div>
                      )}

                      {!supportsNodeProxy && (
                        <div className={styles.securityCallout}>
                          {rich(
                            "fleet.nodes.proxyUnsupportedCallout",
                            { name: node.name },
                            richTags,
                          )}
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
                          {testingProxy
                            ? t("fleet.nodes.testingOn", { name: node.name })
                            : t("fleet.nodes.testOn", { name: node.name })}
                        </button>
                        {node.status !== "online" ? (
                          <span className={styles.fieldHint}>
                            {t("fleet.nodes.proxyTestMustBeOnline")}
                          </span>
                        ) : !supportsNodeProxy ? (
                          <span className={styles.fieldHint}>
                            {rich("fleet.nodes.proxyTestRequiresUpdate", undefined, richTags)}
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
                                {proxyTestResult.effectiveProxy
                                  ? rich(
                                      "fleet.nodes.proxyTestOkVia",
                                      {
                                        name: node.name,
                                        statusCode: proxyTestResult.statusCode ?? "",
                                        latencyMs: proxyTestResult.latencyMs,
                                        proxy: proxyTestResult.effectiveProxy,
                                      },
                                      richTags,
                                    )
                                  : rich(
                                      "fleet.nodes.proxyTestOkDirect",
                                      {
                                        name: node.name,
                                        statusCode: proxyTestResult.statusCode ?? "",
                                        latencyMs: proxyTestResult.latencyMs,
                                      },
                                      richTags,
                                    )}
                              </span>
                            </>
                          ) : (
                            <span>
                              {proxyTestResult.effectiveProxy
                                ? rich(
                                    "fleet.nodes.proxyTestFailedVia",
                                    {
                                      name: node.name,
                                      latencyMs: proxyTestResult.latencyMs,
                                      proxy: proxyTestResult.effectiveProxy,
                                      error:
                                        proxyTestResult.error ??
                                        t("fleet.nodes.connectionErrorFallback"),
                                    },
                                    richTags,
                                  )
                                : rich(
                                    "fleet.nodes.proxyTestFailedDirect",
                                    {
                                      name: node.name,
                                      latencyMs: proxyTestResult.latencyMs,
                                      error:
                                        proxyTestResult.error ??
                                        t("fleet.nodes.connectionErrorFallback"),
                                    },
                                    richTags,
                                  )}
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
                        {t("common.actions.cancel")}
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
                        {savingEdit ? t("common.status.saving") : t("fleet.nodes.saveChanges")}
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
                          {localRepoCount > 0
                            ? rich(
                                "fleet.nodes.unpairConfirmWithRepos",
                                { name: node.name, count: localRepoCount },
                                richTags,
                              )
                            : rich("fleet.nodes.unpairConfirm", { name: node.name }, richTags)}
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
                            {t("fleet.nodes.repairInstead")}
                          </button>
                          <button
                            type="button"
                            className={`${ui.btn} ${ui.btnDanger}`}
                            disabled={isBusy}
                            onClick={() => void handleRemove(node.id)}
                          >
                            <Trash2 size={12} />
                            {busyKind === "remove"
                              ? t("fleet.nodes.unpairing")
                              : t("fleet.nodes.confirmUnpair")}
                          </button>
                          <button
                            type="button"
                            className={`${ui.btn} ${ui.btnGhost}`}
                            disabled={isBusy}
                            onClick={() => setConfirmRemoveId(null)}
                          >
                            {t("common.actions.cancel")}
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
                <h3 className={styles.inviteTitle}>{t("fleet.nodes.inviteDirectTitle")}</h3>
                <p className={styles.inviteDesc}>
                  {rich("fleet.nodes.inviteDirectDesc", undefined, richTags)}
                </p>
              </div>
              <div>
                <button
                  type="button"
                  className={`${ui.btn} ${ui.btnPrimary}`}
                  onClick={() => openConnect("direct")}
                >
                  {t("fleet.nodes.inviteDirectAction")}
                </button>
              </div>
            </div>

            <div className={styles.invitePath}>
              <div>
                <h3 className={styles.inviteTitle}>{t("fleet.nodes.inviteNatTitle")}</h3>
                <p className={styles.inviteDesc}>{t("fleet.nodes.inviteNatDesc")}</p>
              </div>
              <div>
                <button type="button" className={ui.btn} onClick={() => openConnect("nat")}>
                  {t("fleet.nodes.inviteNatAction")}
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
