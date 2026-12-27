import {
  BRAND,
  type DefaultBaseStrategy,
  defaultHubUrl,
  type HubTlsStatus,
  isNewerVersion,
  MAX_ATTACHMENT_SIZE_MB,
  MIN_ATTACHMENT_SIZE_MB,
  type MountMode,
  type OrchestratorReadyAgent,
  type PushStatus,
  selectUtilityModelCandidate,
  type UtilityModelConfig,
  type UtilityModelMode,
} from "@vael/shared";
import {
  ArrowRight,
  ArrowUpCircle,
  Bell,
  BellOff,
  Check,
  Columns2,
  Copy,
  Eye,
  EyeOff,
  FileDiff,
  FolderOpen,
  GitBranch,
  Keyboard,
  KeyRound,
  Lock,
  LockOpen,
  LogOut,
  PanelRight,
  Paperclip,
  RefreshCw,
  RotateCcw,
  Rows2,
  Scale,
  Send,
  Server,
  Sparkles,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { getSavedAuthToken, vaelApi } from "../api/client.js";
import { isApplePlatformDevice, type SendShortcutMode } from "../lib/input-device.js";
import { CURATED_PALETTE_PRESETS } from "../lib/palette.js";
import {
  getExistingPushSubscription,
  getPwaEnvironment,
  setWebPushSubscribedInSession,
  subscribeBrowserWebPush,
  unsubscribeBrowserWebPush,
} from "../lib/pwa.js";
import {
  type DiffDefaultExpand,
  type DiffDefaultStyle,
  useVaelStore,
} from "../store/vael-store.js";
import styles from "../styles/general.module.css";
import layout from "../styles/layout.module.css";
import ui from "../styles/ui.module.css";
import { Input, OptionCardGroup, SegmentedControl, Select } from "../ui/index.js";
import { HubMigrationSection } from "./HubMigrationSection.js";
import { PwaInstallGeneralRow } from "./PwaInstallPrompt.js";
import { PalettePicker, ThemeSpecimenPicker } from "./ThemeControls.js";

const UTILITY_MODEL_MODE_OPTIONS: Array<{
  value: UtilityModelMode;
  label: string;
  description: string;
}> = [
  {
    value: "auto",
    label: "Auto",
    description:
      "Automatically pick the fastest ready model across online machines with minimal reasoning.",
  },
  {
    value: "custom",
    label: "Custom",
    description: "Pin a specific ready provider and model for lightweight background summaries.",
  },
  {
    value: "off",
    label: "Off",
    description: "Disable background utility inference and keep prompt-derived heuristic titles.",
  },
];

const EXPAND_OPTIONS: Array<{
  value: DiffDefaultExpand;
  label: string;
  description: string;
}> = [
  {
    value: "auto",
    label: "Auto",
    description: "Expand when 5 or fewer files changed; collapse larger diffs automatically.",
  },
  {
    value: "expanded",
    label: "Always expanded",
    description: "Open every file patch inline by default.",
  },
  {
    value: "collapsed",
    label: "Always collapsed",
    description: "Start with a compact changed-files list and expand files on demand.",
  },
];

const STYLE_OPTIONS: Array<{
  value: DiffDefaultStyle;
  label: string;
  description: string;
}> = [
  {
    value: "unified",
    label: "Unified",
    description: "Single-column inline additions and deletions.",
  },
  {
    value: "split",
    label: "Split",
    description: "Side-by-side comparison of base and updated lines.",
  },
];

const MOUNT_MODE_OPTIONS: Array<{
  value: MountMode;
  label: string;
  description: string;
}> = [
  {
    value: "direct",
    label: "Local directory",
    description:
      "Work directly in your local checkout by default. Automatically switches to an isolated worktree if another active task is using it or when a custom base branch is selected.",
  },
  {
    value: "worktree",
    label: "Isolated worktree",
    description:
      "Always create a dedicated Git worktree and task branch for every task, keeping your local checkout untouched.",
  },
];

const ATTACHMENT_SIZE_PRESETS = [
  { value: "25", label: "25 MB" },
  { value: "100", label: "100 MB" },
  { value: "250", label: "250 MB" },
  { value: "500", label: "500 MB" },
  { value: "1024", label: "1 GB" },
];

const ATTACHMENT_COUNT_PRESETS = [
  { value: "20", label: "20" },
  { value: "50", label: "50" },
  { value: "100", label: "100" },
  { value: "200", label: "200" },
];

const BASE_STRATEGY_OPTIONS: Array<{
  value: DefaultBaseStrategy;
  label: string;
  description: string;
}> = [
  {
    value: "local_head",
    label: "Current checked-out branch",
    description:
      "Follow whichever Git branch is currently checked out in the local repository (committed state). Falls back to the default branch for remote-only repos.",
  },
  {
    value: "remote_default",
    label: "Remote default branch",
    description:
      "Always start new task worktrees from origin's default branch (e.g. origin/main) for a consistent main-line baseline.",
  },
];

function strategyLabel(strategy: "npm" | "pnpm" | "manual"): string {
  if (strategy === "npm") return "npm global";
  if (strategy === "pnpm") return "pnpm global";
  return "Source / manual";
}

function formatCheckedAt(ts: number | null): string {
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
  return new Date(ts).toLocaleString();
}

export function GeneralView() {
  const theme = useVaelStore((s) => s.theme);
  const themePreference = useVaelStore((s) => s.themePreference);
  const systemTheme = useVaelStore((s) => s.systemTheme);
  const setThemePreference = useVaelStore((s) => s.setThemePreference);
  const palettePreference = useVaelStore((s) => s.palettePreference);
  const setPalettePreference = useVaelStore((s) => s.setPalettePreference);
  const uiPreferences = useVaelStore((s) => s.uiPreferences);
  const setUiPreferences = useVaelStore((s) => s.setUiPreferences);
  const inspectorTabs = useVaelStore((s) => s.inspectorTabs);
  const resetInspectorTabs = useVaelStore((s) => s.resetInspectorTabs);
  const settings = useVaelStore((s) => s.settings);
  const nodes = useVaelStore((s) => s.nodes);
  const agents = useVaelStore((s) => s.agents);
  const agentsByNode = useVaelStore((s) => s.agentsByNode);
  const openSettings = useVaelStore((s) => s.openSettings);
  const systemUpdate = useVaelStore((s) => s.systemUpdate);
  const serverVersion = useVaelStore((s) => s.serverVersion);
  const refreshSystemUpdate = useVaelStore((s) => s.refreshSystemUpdate);
  const checkSystemUpdate = useVaelStore((s) => s.checkSystemUpdate);
  const hubAuthRequired = useVaelStore((s) => s.hubAuthRequired);
  const verifyAndSaveHubToken = useVaelStore((s) => s.verifyAndSaveHubToken);
  const signOutHub = useVaelStore((s) => s.signOutHub);

  // Server & Updates state
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updatingServer, setUpdatingServer] = useState(false);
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

  // Server settings state
  const [savingResilience, setSavingResilience] = useState(false);
  const [savingUtilityModel, setSavingUtilityModel] = useState(false);
  const [savingGitDefaults, setSavingGitDefaults] = useState(false);
  const [savingExperimental, setSavingExperimental] = useState(false);

  // Web Push state
  const [pushEnv, setPushEnv] = useState(() => getPwaEnvironment());
  const [pushStatus, setPushStatus] = useState<PushStatus | null>(null);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushTesting, setPushTesting] = useState(false);
  const [pushNotice, setPushNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  // Native HTTPS & TLS state
  const [tlsStatus, setTlsStatus] = useState<HubTlsStatus | null>(null);
  const [reloadingTls, setReloadingTls] = useState(false);
  const [tlsNotice, setTlsNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [copiedTlsCmd, setCopiedTlsCmd] = useState(false);

  const loadTlsStatus = useCallback(async () => {
    try {
      const { tls } = await vaelApi.getSystemTls();
      setTlsStatus(tls);
    } catch {
      // Ignore if older hub does not expose /api/system/tls yet
    }
  }, []);

  const loadPushState = useCallback(async () => {
    setPushEnv(getPwaEnvironment());
    try {
      const existing = await getExistingPushSubscription();
      const status = await vaelApi.getPushStatus(existing?.endpoint);
      setPushStatus(status);
      setWebPushSubscribedInSession(status.subscribed);
    } catch {
      // Ignore if push status cannot be fetched yet
    }
  }, []);

  useEffect(() => {
    void loadPushState();
    void loadTlsStatus();
    if (!systemUpdate) {
      void refreshSystemUpdate();
    }
  }, [loadPushState, loadTlsStatus, refreshSystemUpdate, systemUpdate]);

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
      const { result } = await vaelApi.applyHubUpdate({
        targetVersion: systemUpdate?.latestVersion ?? "latest",
      });
      setUpdateNotice({
        kind: result.ok ? "ok" : "error",
        text: result.message,
      });
      if (result.ok) {
        void refreshSystemUpdate();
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

  async function handleEnablePush() {
    setPushBusy(true);
    setPushNotice(null);
    try {
      const status = pushStatus ?? (await vaelApi.getPushStatus());
      const sub = await subscribeBrowserWebPush(status.vapidPublicKey);
      const saved = await vaelApi.subscribePush(sub);
      setPushStatus(saved.status);
      setPushEnv(getPwaEnvironment());
      setPushNotice({
        kind: "ok",
        text: "Push notifications enabled on this device.",
      });
    } catch (err) {
      setPushEnv(getPwaEnvironment());
      setPushNotice({
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setPushBusy(false);
    }
  }

  async function handleDisablePush() {
    setPushBusy(true);
    setPushNotice(null);
    try {
      const endpoint = await unsubscribeBrowserWebPush();
      if (endpoint) {
        const res = await vaelApi.unsubscribePush(endpoint);
        setPushStatus(res.status);
      } else {
        await loadPushState();
      }
      setPushNotice({
        kind: "ok",
        text: "Push notifications disabled for this device.",
      });
    } catch (err) {
      setPushNotice({
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setPushBusy(false);
    }
  }

  async function handleTestPush() {
    setPushTesting(true);
    setPushNotice(null);
    try {
      const { result } = await vaelApi.sendTestPush();
      if (result.sent > 0) {
        setPushNotice({
          kind: "ok",
          text: `Delivered test notification to ${result.sent} device${result.sent === 1 ? "" : "s"}.`,
        });
      } else {
        const detail =
          result.errors && result.errors.length > 0 ? ` (${result.errors.join("; ")})` : "";
        setPushNotice({
          kind: "error",
          text:
            result.failed > 0
              ? `Delivery failed for ${result.failed} subscription${result.failed === 1 ? "" : "s"}${detail}. Check daemon logs or re-enable push on this device.`
              : "No active push subscriptions found. Enable push notifications first.",
        });
      }
      await loadPushState();
    } catch (err) {
      setPushNotice({
        kind: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setPushTesting(false);
    }
  }

  const readyUtilityAgents = useMemo<OrchestratorReadyAgent[]>(() => {
    const out: OrchestratorReadyAgent[] = [];
    const onlineNodes = nodes.filter((n) => n.status === "online");
    const nodeList = onlineNodes.length > 0 ? onlineNodes : nodes;
    for (const node of nodeList) {
      const catalog = agentsByNode[node.id] ?? (node.transport === "in_process" ? agents : []);
      for (const a of catalog) {
        if (!a.configured || !a.enabled) continue;
        out.push({
          nodeId: node.id,
          nodeName: node.name,
          nodeTags: node.tags,
          agentId: a.id,
          name: a.name,
          defaultModel: a.defaultModel ?? null,
          models: [...new Set([...a.models, ...a.customModels])],
          permissionMode: a.permissionMode,
          status: a.lastProbeStatus ?? null,
          configOptions: a.configOptions.filter(
            (opt) => opt.category !== "model" && opt.id.toLowerCase() !== "model",
          ),
        });
      }
    }
    return out;
  }, [nodes, agentsByNode, agents]);

  const resolvedAutoUtility = useMemo(
    () =>
      selectUtilityModelCandidate(readyUtilityAgents, { ...settings.utilityModel, mode: "auto" }),
    [readyUtilityAgents, settings.utilityModel],
  );

  async function updateUtilityModel(next: UtilityModelConfig) {
    setSavingUtilityModel(true);
    try {
      const res = await vaelApi.updateSettings({ utilityModel: next });
      useVaelStore.setState({ settings: res.settings });
    } finally {
      setSavingUtilityModel(false);
    }
  }

  async function selectUtilityMode(mode: UtilityModelMode) {
    if (settings.utilityModel.mode === mode) return;
    if (mode === "custom") {
      const fallback = resolvedAutoUtility ?? {
        nodeId: readyUtilityAgents[0]?.nodeId ?? null,
        agentId: readyUtilityAgents[0]?.agentId ?? null,
        model: readyUtilityAgents[0]?.defaultModel ?? "default",
      };
      await updateUtilityModel({
        mode: "custom",
        nodeId: settings.utilityModel.nodeId ?? fallback.nodeId,
        agentId: settings.utilityModel.agentId ?? fallback.agentId,
        model: settings.utilityModel.model ?? fallback.model,
      });
      return;
    }
    await updateUtilityModel({ ...settings.utilityModel, mode });
  }

  async function toggleAutoResume() {
    setSavingResilience(true);
    try {
      const next = !settings.autoResumeInterruptedRuns;
      const res = await vaelApi.updateSettings({ autoResumeInterruptedRuns: next });
      useVaelStore.setState({ settings: res.settings });
    } finally {
      setSavingResilience(false);
    }
  }

  async function updateMountMode(defaultMountMode: MountMode) {
    if (settings.defaultMountMode === defaultMountMode) return;
    setSavingGitDefaults(true);
    try {
      const res = await vaelApi.updateSettings({ defaultMountMode });
      useVaelStore.setState({ settings: res.settings });
    } finally {
      setSavingGitDefaults(false);
    }
  }

  async function updateBaseStrategy(defaultBaseStrategy: DefaultBaseStrategy) {
    if (settings.defaultBaseStrategy === defaultBaseStrategy) return;
    setSavingGitDefaults(true);
    try {
      const res = await vaelApi.updateSettings({ defaultBaseStrategy });
      useVaelStore.setState({ settings: res.settings });
    } finally {
      setSavingGitDefaults(false);
    }
  }

  async function toggleFetchRemoteOnMount() {
    setSavingGitDefaults(true);
    try {
      const next = !settings.fetchRemoteOnMount;
      const res = await vaelApi.updateSettings({ fetchRemoteOnMount: next });
      useVaelStore.setState({ settings: res.settings });
    } finally {
      setSavingGitDefaults(false);
    }
  }

  const [savingAttachments, setSavingAttachments] = useState(false);
  const [customMaxMbDraft, setCustomMaxMbDraft] = useState(() =>
    String(settings.maxAttachmentSizeMb),
  );

  useEffect(() => {
    setCustomMaxMbDraft(String(settings.maxAttachmentSizeMb));
  }, [settings.maxAttachmentSizeMb]);

  async function updateMaxAttachmentSizeMb(nextMb: number) {
    const clamped = Math.max(
      MIN_ATTACHMENT_SIZE_MB,
      Math.min(MAX_ATTACHMENT_SIZE_MB, Math.round(nextMb)),
    );
    setCustomMaxMbDraft(String(clamped));
    if (clamped === settings.maxAttachmentSizeMb) return;
    setSavingAttachments(true);
    try {
      const res = await vaelApi.updateSettings({ maxAttachmentSizeMb: clamped });
      useVaelStore.setState({ settings: res.settings });
    } finally {
      setSavingAttachments(false);
    }
  }

  async function updateMaxAttachmentsPerTurn(nextCount: number) {
    if (nextCount === settings.maxAttachmentsPerTurn) return;
    setSavingAttachments(true);
    try {
      const res = await vaelApi.updateSettings({ maxAttachmentsPerTurn: nextCount });
      useVaelStore.setState({ settings: res.settings });
    } finally {
      setSavingAttachments(false);
    }
  }

  async function toggleCounselEnabled() {
    setSavingExperimental(true);
    try {
      const next = !settings.counselEnabled;
      const res = await vaelApi.updateSettings({ counselEnabled: next });
      useVaelStore.setState({ settings: res.settings });
    } finally {
      setSavingExperimental(false);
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

  return (
    <div className={styles.pageScroll}>
      <div className={layout.fullPage}>
        <div className={styles.header}>
          <h2 className={styles.title}>General</h2>
          <p className={styles.subtitle}>
            Server version and updates, hub security, worktree defaults, and browser preferences.
          </p>
        </div>

        <div className={styles.sections}>
          {/* 1. Server & Updates */}
          <section className={styles.section}>
            <div className={styles.sectionHeader}>
              <h3 className={styles.sectionTitle}>Server &amp; Updates</h3>
              <span className={styles.sectionScope}>Hub control plane</span>
            </div>

            <div
              className={styles.serverPanel}
              data-update-available={systemUpdate?.updateAvailable ? "true" : "false"}
            >
              <div className={styles.serverTopRow}>
                <div className={styles.serverIdentity}>
                  <div className={styles.versionHeadline}>
                    <Server size={15} color="var(--text-muted)" />
                    <span className={styles.versionPrimary}>
                      {BRAND.name} Server <span className="mono">v{displayVersion}</span>
                    </span>
                    <span className={`${styles.protocolTag} mono`}>
                      Protocol v{systemUpdate?.protocolVersion ?? 1}
                    </span>
                    {systemUpdate && (
                      <span className={ui.badge} data-tone="closed">
                        {strategyLabel(systemUpdate.updateStrategy)}
                      </span>
                    )}
                    {systemUpdate?.updateAvailable && systemUpdate.latestVersion && (
                      <span className={styles.updateReadyTag}>
                        v{systemUpdate.latestVersion} available
                      </span>
                    )}
                  </div>
                  <span className={styles.rowDesc}>
                    {systemUpdate?.updateStrategy === "manual"
                      ? "Running from a local or source checkout. Automatic background registry checks are paused; you can still check manually."
                      : "Updates are resolved from the configured package registry and applied cleanly without interrupting active runs."}
                  </span>
                </div>

                <div className={styles.serverActions}>
                  {canSelfUpdateServer && systemUpdate && (
                    <button
                      type="button"
                      className={`${ui.btn} ${ui.btnPrimary}`}
                      disabled={updatingServer || systemUpdate.updating}
                      onClick={() => void handleApplyServerUpdate()}
                    >
                      <ArrowUpCircle size={14} />
                      {updatingServer || systemUpdate.updating ? "Updating..." : "Update server"}
                    </button>
                  )}
                  <button
                    type="button"
                    className={ui.btn}
                    disabled={checkingUpdate || updatingServer}
                    onClick={() => void handleCheckUpdates()}
                  >
                    <RefreshCw size={13} />
                    {checkingUpdate ? "Checking..." : "Check for updates"}
                  </button>
                </div>
              </div>

              {systemUpdate && (
                <div className={styles.metaGrid}>
                  <div className={styles.metaCell}>
                    <span className={styles.metaLabel}>Package</span>
                    <span className={`${styles.metaValue} mono`} title={systemUpdate.packageName}>
                      {systemUpdate.packageName}
                    </span>
                  </div>
                  <div className={styles.metaCell}>
                    <span className={styles.metaLabel}>Registry</span>
                    <span className={`${styles.metaValue} mono`} title={systemUpdate.registryUrl}>
                      {systemUpdate.registryUrl}
                    </span>
                  </div>
                  <div className={styles.metaCell}>
                    <span className={styles.metaLabel}>Web build</span>
                    <span className={`${styles.metaValue} mono`}>{systemUpdate.webBuildHash}</span>
                  </div>
                  <div className={styles.metaCell}>
                    <span className={styles.metaLabel}>Last checked</span>
                    <span className={styles.metaValue}>
                      {formatCheckedAt(systemUpdate.checkedAt)}
                    </span>
                  </div>
                </div>
              )}

              {systemUpdate?.updateAvailable &&
                systemUpdate.latestVersion &&
                systemUpdate.updateStrategy === "manual" && (
                  <span className={styles.noticeLine} data-kind="warn">
                    Version <span className="mono">v{systemUpdate.latestVersion}</span> is available
                    on <span className="mono">{systemUpdate.registryUrl}</span>. Pull and rebuild
                    this source checkout (for example{" "}
                    <span className="mono">pnpm upgrade:local</span>) or switch to a global npm
                    install for one-click updates.
                  </span>
                )}

              {updateNotice && (
                <span className={styles.noticeLine} data-kind={updateNotice.kind}>
                  {updateNotice.text}
                </span>
              )}

              {!updateNotice && systemUpdate?.error && (
                <span className={styles.noticeLine} data-kind="error">
                  Last update check failed: {systemUpdate.error}
                </span>
              )}

              {fleetVersionSummary.total > 0 && (
                <div className={styles.fleetCallout}>
                  <span className={styles.fleetCalloutText}>
                    {fleetVersionSummary.incompatible > 0 ? (
                      <>
                        <strong>
                          {fleetVersionSummary.incompatible} remote{" "}
                          {fleetVersionSummary.incompatible === 1 ? "machine has" : "machines have"}{" "}
                          an incompatible protocol
                        </strong>
                        {fleetVersionSummary.outdated > 0
                          ? ` and ${fleetVersionSummary.outdated} running an older version.`
                          : "."}
                      </>
                    ) : (
                      <>
                        {fleetVersionSummary.outdated} remote{" "}
                        {fleetVersionSummary.outdated === 1 ? "machine is" : "machines are"} running
                        an older {BRAND.name} version.
                      </>
                    )}
                  </span>
                  <button
                    type="button"
                    className={`${ui.btn} ${ui.btnGhost}`}
                    style={{ padding: "4px 8px", fontSize: 12 }}
                    onClick={() => openSettings("nodes")}
                  >
                    Review in Machines <ArrowRight size={12} />
                  </button>
                </div>
              )}
            </div>
          </section>

          {/* 2. Hub & Reliability */}
          <section className={styles.section}>
            <div className={styles.sectionHeader}>
              <h3 className={styles.sectionTitle}>Hub &amp; Reliability</h3>
              <span className={styles.sectionScope}>Control plane &amp; alerts</span>
            </div>

            <div className={styles.ledger}>
              {/* Hub Authentication */}
              <div className={styles.rowStack}>
                <div className={styles.rowTop}>
                  <div className={styles.rowCopy}>
                    <div className={ui.row} style={{ gap: 7 }}>
                      <KeyRound size={14} color="var(--text-muted)" />
                      <strong className={styles.rowTitle}>Hub authentication</strong>
                      <span className={ui.badge} data-tone={hubAuthRequired ? "review" : "closed"}>
                        {hubAuthRequired ? "Token protected" : "Local open"}
                      </span>
                    </div>
                    <span className={styles.rowDesc}>
                      Connected to <span className="mono">{hubOrigin}</span>.{" "}
                      {hubAuthRequired
                        ? "This browser holds a verified bearer token stored locally."
                        : "This hub is bound to a local loopback interface with authentication off."}
                    </span>
                  </div>

                  <div className={ui.row} style={{ gap: 8 }}>
                    <button
                      type="button"
                      className={ui.btn}
                      onClick={() => {
                        setEditingHubToken((v) => !v);
                        setHubAuthNotice(null);
                      }}
                    >
                      {editingHubToken ? "Cancel" : "Update token"}
                    </button>
                    {(hubAuthRequired || hasSavedToken) && (
                      <button type="button" className={ui.btn} onClick={() => signOutHub()}>
                        <LogOut size={13} />
                        {hubAuthRequired ? "Sign out" : "Clear token"}
                      </button>
                    )}
                  </div>
                </div>

                {editingHubToken && (
                  <form
                    onSubmit={handleSaveHubToken}
                    style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}
                  >
                    <div style={{ position: "relative", flex: 1, minWidth: 220 }}>
                      <input
                        className={`${ui.input} mono ${styles.tokenMaskedInput}`}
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
                        onClick={() => setHubTokenRevealed((v) => !v)}
                        style={{
                          position: "absolute",
                          right: 6,
                          top: "50%",
                          transform: "translateY(-50%)",
                          border: 0,
                          background: "transparent",
                          color: "var(--text-muted)",
                          display: "inline-flex",
                          alignItems: "center",
                          justifyContent: "center",
                          padding: 4,
                        }}
                      >
                        {hubTokenRevealed ? <EyeOff size={13} /> : <Eye size={13} />}
                      </button>
                    </div>
                    <button
                      type="submit"
                      className={`${ui.btn} ${ui.btnPrimary}`}
                      disabled={savingHubToken || !hubTokenDraft.trim()}
                    >
                      <Check size={13} /> {savingHubToken ? "Verifying..." : "Verify and save"}
                    </button>
                  </form>
                )}

                {hubAuthNotice && (
                  <span className={styles.noticeLine} data-kind={hubAuthNotice.kind}>
                    {hubAuthNotice.text}
                  </span>
                )}
              </div>

              {/* HTTPS & TLS */}
              {(() => {
                const isBrowserHttps =
                  typeof window !== "undefined" && window.location.protocol === "https:";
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
                    return Math.max(
                      4,
                      Math.min(100, Math.round((remaining / (toMs - fromMs)) * 100)),
                    );
                  }
                  if (tlsStatus.daysRemaining !== null) {
                    return Math.max(
                      4,
                      Math.min(100, Math.round((tlsStatus.daysRemaining / 90) * 100)),
                    );
                  }
                  return 100;
                })();
                const validityTone = certExpired ? "error" : certExpiringSoon ? "warn" : "ok";
                const validUntilDate = tlsStatus?.validTo ? tlsStatus.validTo.slice(0, 10) : "—";
                const validUntilText = certExpired
                  ? `${validUntilDate} · expired`
                  : tlsStatus?.daysRemaining !== null && tlsStatus?.daysRemaining !== undefined
                    ? `${validUntilDate} · ${tlsStatus.daysRemaining}d left`
                    : validUntilDate;
                const sanSummary =
                  tlsStatus && tlsStatus.sans.length > 0
                    ? tlsStatus.sans.join(", ")
                    : (tlsStatus?.subject ?? "—");

                return (
                  <div className={styles.rowStack}>
                    <div className={styles.rowTop}>
                      <div className={styles.rowCopy}>
                        <div className={ui.row} style={{ gap: 7 }}>
                          {nativeTls || isBrowserHttps ? (
                            <Lock size={14} color="var(--text-muted)" />
                          ) : (
                            <LockOpen size={14} color="var(--text-muted)" />
                          )}
                          <strong className={styles.rowTitle}>HTTPS &amp; TLS</strong>
                          <span className={ui.badge} data-tone={tlsBadgeTone}>
                            {tlsBadgeLabel}
                          </span>
                        </div>
                        <span className={styles.rowDesc}>
                          {nativeTls
                            ? "Serving HTTPS and WSS natively from the hub. Certificate paths are managed via CLI and daemon.json."
                            : isBrowserHttps
                              ? `Encrypted by your upstream reverse proxy or tunnel. ${BRAND.daemonBin} is listening on plain HTTP locally.`
                              : `Serving plain HTTP. On LAN hosts, PWA install and Web Push notifications require HTTPS via native TLS or a reverse proxy.`}
                        </span>
                      </div>

                      {nativeTls && (
                        <div className={ui.row} style={{ gap: 8 }}>
                          <button
                            type="button"
                            className={ui.btn}
                            disabled={reloadingTls}
                            onClick={() => void handleReloadTls()}
                          >
                            <RefreshCw size={13} />
                            {reloadingTls ? "Reloading..." : "Reload cert"}
                          </button>
                        </div>
                      )}
                    </div>

                    {nativeTls && tlsStatus && (
                      <div
                        className={styles.certStrip}
                        data-state={certExpired ? "error" : certExpiringSoon ? "warn" : "ok"}
                      >
                        <div className={styles.certGrid}>
                          <div className={styles.certCell}>
                            <span className={styles.certLabel}>Domains / SANs</span>
                            <span className={`${styles.certVal} mono`} title={sanSummary}>
                              {sanSummary}
                            </span>
                          </div>
                          <div className={styles.certCell}>
                            <span className={styles.certLabel}>Issuer</span>
                            <span
                              className={styles.certVal}
                              title={tlsStatus.issuer ?? "Unknown issuer"}
                            >
                              {tlsStatus.issuer ?? "Unknown"}
                            </span>
                          </div>
                          <div className={styles.certCell}>
                            <span className={styles.certLabel}>Valid until</span>
                            <span
                              className={`${styles.certVal} mono`}
                              data-tone={validityTone}
                              title={tlsStatus.validTo ?? undefined}
                            >
                              {validUntilText}
                            </span>
                          </div>
                          <div className={styles.certCell}>
                            <span className={styles.certLabel}>Auto-reload</span>
                            <span className={styles.certVal}>
                              {tlsStatus.watching
                                ? `Watching · ${formatCheckedAt(tlsStatus.reloadedAt)}`
                                : `Manual · ${formatCheckedAt(tlsStatus.reloadedAt)}`}
                            </span>
                          </div>
                        </div>
                        <div className={styles.certValidityTrack}>
                          <div
                            className={styles.certValidityFill}
                            data-tone={validityTone}
                            style={{ width: `${validityPct}%` }}
                          />
                        </div>
                      </div>
                    )}

                    {!nativeTls && !isBrowserHttps && (
                      <div className={styles.cliStrip}>
                        <span className={styles.cliHint}>
                          Start the hub with your PEM certificate and private key on the host
                          machine (private keys are never uploaded through the browser):
                        </span>
                        <div className={styles.cmdRow}>
                          <code className={`${styles.cmdCode} mono`}>{tlsEnableCommand}</code>
                          <button
                            type="button"
                            className={`${ui.btn} ${ui.btnGhost}`}
                            style={{ padding: "4px 8px", fontSize: 12, flexShrink: 0 }}
                            onClick={() => void handleCopyTlsCommand()}
                          >
                            {copiedTlsCmd ? <Check size={12} /> : <Copy size={12} />}
                            {copiedTlsCmd ? "Copied" : "Copy"}
                          </button>
                        </div>
                      </div>
                    )}

                    {certExpired && !tlsNotice && (
                      <span className={styles.noticeLine} data-kind="error">
                        The active TLS certificate has expired. Renew the PEM files on the hub host
                        and click Reload cert (or send SIGHUP to {BRAND.daemonBin}).
                      </span>
                    )}

                    {certExpiringSoon && !tlsNotice && (
                      <span className={styles.noticeLine} data-kind="warn">
                        Certificate expires in {tlsStatus?.daysRemaining} day
                        {tlsStatus?.daysRemaining === 1 ? "" : "s"}. Renew the PEM files on the hub
                        host; {BRAND.daemonBin} reloads automatically when watched files change.
                      </span>
                    )}

                    {tlsNotice && (
                      <span className={styles.noticeLine} data-kind={tlsNotice.kind}>
                        {tlsNotice.text}
                      </span>
                    )}

                    {!tlsNotice && tlsStatus?.lastReloadError && (
                      <span className={styles.noticeLine} data-kind="error">
                        Last automatic reload failed (active certificate unchanged):{" "}
                        {tlsStatus.lastReloadError}
                      </span>
                    )}
                  </div>
                );
              })()}

              {/* Desktop & Mobile App (PWA Install) */}
              <PwaInstallGeneralRow />

              {/* Hub Migration & Snapshot Backup */}
              <HubMigrationSection />

              {/* Push Notifications & PWA */}
              <div className={styles.rowStack}>
                <div className={styles.rowTop}>
                  <div className={styles.rowCopy}>
                    <div className={ui.row} style={{ gap: 7 }}>
                      <Bell size={14} color="var(--text-muted)" />
                      <strong className={styles.rowTitle}>Background push notifications</strong>
                      {pushStatus?.subscribed && (
                        <span className={ui.badge} data-tone="review">
                          Active
                        </span>
                      )}
                    </div>
                    <span className={styles.rowDesc}>
                      Receive native alerts when an agent needs a decision, requests tool
                      permission, finishes a task, or fails — even while your phone is locked.
                      {pushStatus && pushStatus.subscriptionCount > 0
                        ? ` ${pushStatus.subscriptionCount} device${pushStatus.subscriptionCount === 1 ? "" : "s"} connected.`
                        : ""}
                    </span>
                  </div>

                  <div className={ui.row} style={{ gap: 8, flexWrap: "wrap" }}>
                    {pushStatus?.subscribed ? (
                      <>
                        <button
                          type="button"
                          className={ui.btn}
                          disabled={pushTesting || pushBusy}
                          onClick={() => void handleTestPush()}
                        >
                          <Send size={13} />
                          {pushTesting ? "Sending…" : "Send test"}
                        </button>
                        <button
                          type="button"
                          className={ui.btn}
                          disabled={pushBusy}
                          onClick={() => void handleDisablePush()}
                        >
                          <BellOff size={13} />
                          {pushBusy ? "Updating…" : "Disable"}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className={`${ui.btn} ${ui.btnPrimary}`}
                        disabled={pushBusy || !pushEnv.pushSupported}
                        onClick={() => void handleEnablePush()}
                      >
                        <Bell size={13} />
                        {pushBusy ? "Enabling…" : "Enable push"}
                      </button>
                    )}
                  </div>
                </div>

                {!pushEnv.isSecureContext && (
                  <span className={styles.noticeLine} data-kind="warn">
                    Web Push requires HTTPS. Enable native TLS on {BRAND.daemonBin} (see HTTPS &amp;
                    TLS above) or open {BRAND.name} via an HTTPS reverse proxy to enable
                    notifications.
                  </span>
                )}

                {pushEnv.isSecureContext && pushEnv.isIos && !pushEnv.isStandalone && (
                  <span className={styles.noticeLine} data-kind="warn">
                    On iOS, tap Share → Add to Home Screen first, then open {BRAND.name} from your
                    Home Screen to enable push notifications.
                  </span>
                )}

                {pushNotice && (
                  <span className={styles.noticeLine} data-kind={pushNotice.kind}>
                    {pushNotice.text}
                  </span>
                )}
              </div>

              {/* Session Resilience */}
              <div className={styles.row}>
                <div className={styles.rowCopy}>
                  <div className={ui.row} style={{ gap: 7 }}>
                    <RefreshCw size={14} color="var(--text-muted)" />
                    <strong className={styles.rowTitle}>
                      Auto-resume interrupted runs on restart
                    </strong>
                  </div>
                  <span className={styles.rowDesc}>
                    When an execution node restarts or reboots mid-run, automatically resume the run
                    using its saved provider session. Off by default to avoid re-running commands
                    with side effects.
                  </span>
                </div>
                <button
                  type="button"
                  className={
                    settings.autoResumeInterruptedRuns ? `${ui.btn} ${ui.btnPrimary}` : ui.btn
                  }
                  disabled={savingResilience}
                  onClick={() => void toggleAutoResume()}
                >
                  {settings.autoResumeInterruptedRuns ? "Enabled" : "Disabled"}
                </button>
              </div>

              {/* Utility Model (Dynamic Task Titles & Background Summaries) */}
              <div className={styles.rowStack}>
                <div className={styles.rowCopy}>
                  <div className={ui.row} style={{ gap: 7 }}>
                    <Sparkles size={14} color="var(--text-muted)" />
                    <strong className={styles.rowTitle}>Utility model &amp; dynamic titles</strong>
                  </div>
                  <span className={styles.rowDesc}>
                    Lightweight stateless ACP inference used for automatic task naming and subtle
                    topic refinements. Runs in an empty directory with tools disabled and minimal
                    reasoning, never polluting task timelines or workspaces.
                  </span>
                </div>

                <OptionCardGroup
                  value={settings.utilityModel.mode}
                  options={UTILITY_MODEL_MODE_OPTIONS}
                  disabled={savingUtilityModel}
                  ariaLabel="Utility model mode"
                  onChange={(mode) => void selectUtilityMode(mode)}
                />

                {settings.utilityModel.mode === "auto" && (
                  <span className={styles.noticeLine} data-kind="info">
                    {resolvedAutoUtility
                      ? `Currently routing to ${resolvedAutoUtility.agentId} (${resolvedAutoUtility.model}) on ${nodes.find((n) => n.id === resolvedAutoUtility.nodeId)?.name ?? resolvedAutoUtility.nodeId}.`
                      : "No ready provider detected yet. Titles fall back to prompt heuristics until a provider is ready."}
                  </span>
                )}

                {settings.utilityModel.mode === "custom" && (
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))",
                      gap: 8,
                    }}
                  >
                    <Select
                      ariaLabel="Utility provider"
                      placeholder="No ready providers"
                      disabled={savingUtilityModel || readyUtilityAgents.length === 0}
                      value={
                        settings.utilityModel.agentId
                          ? `${settings.utilityModel.nodeId ?? ""}\0${settings.utilityModel.agentId}`
                          : ""
                      }
                      options={readyUtilityAgents.map((a) => ({
                        value: `${a.nodeId}\0${a.agentId}`,
                        label: a.name,
                        badge: a.nodeName,
                      }))}
                      onChange={(nextVal) => {
                        const [nodeId, agentId] = nextVal.split("\0");
                        if (!agentId) return;
                        const match = readyUtilityAgents.find(
                          (a) => a.agentId === agentId && (!nodeId || a.nodeId === nodeId),
                        );
                        void updateUtilityModel({
                          mode: "custom",
                          nodeId: match?.nodeId ?? nodeId ?? null,
                          agentId,
                          model: match?.defaultModel ?? match?.models[0] ?? "default",
                        });
                      }}
                    />

                    {(() => {
                      const activeAgent = readyUtilityAgents.find(
                        (a) =>
                          a.agentId === settings.utilityModel.agentId &&
                          (!settings.utilityModel.nodeId ||
                            a.nodeId === settings.utilityModel.nodeId),
                      );
                      const modelChoices = Array.from(
                        new Set([
                          ...(activeAgent?.models ?? []),
                          ...(activeAgent?.defaultModel ? [activeAgent.defaultModel] : []),
                          ...(settings.utilityModel.model ? [settings.utilityModel.model] : []),
                          "default",
                        ]),
                      );
                      return (
                        <Select
                          ariaLabel="Utility model"
                          placeholder="Select model"
                          searchable
                          searchPlaceholder="Filter models…"
                          mono
                          disabled={savingUtilityModel || !activeAgent}
                          value={
                            settings.utilityModel.model ?? activeAgent?.defaultModel ?? "default"
                          }
                          options={modelChoices.map((m) => ({
                            value: m,
                            label: m,
                            badge: m === activeAgent?.defaultModel ? "default" : undefined,
                            mono: true,
                          }))}
                          onChange={(nextModel) =>
                            void updateUtilityModel({
                              ...settings.utilityModel,
                              mode: "custom",
                              model: nextModel,
                            })
                          }
                        />
                      );
                    })()}
                  </div>
                )}
              </div>
            </div>
          </section>

          {/* 3. Git & Worktrees */}
          <section className={styles.section}>
            <div className={styles.sectionHeader}>
              <h3 className={styles.sectionTitle}>Git &amp; Worktrees</h3>
              <span className={styles.sectionScope}>Workspace defaults</span>
            </div>

            <div className={styles.ledger}>
              <div className={styles.rowStack}>
                <div className={ui.row} style={{ gap: 8 }}>
                  <FolderOpen size={14} color="var(--text-muted)" />
                  <strong className={styles.rowTitle}>Default repository mount mode</strong>
                </div>
                <OptionCardGroup
                  className={styles.optionGridWide}
                  value={settings.defaultMountMode}
                  options={MOUNT_MODE_OPTIONS}
                  disabled={savingGitDefaults}
                  ariaLabel="Default repository mount mode"
                  onChange={(mode) => void updateMountMode(mode)}
                />
              </div>

              <div className={styles.rowStack}>
                <div className={ui.row} style={{ gap: 8 }}>
                  <GitBranch size={14} color="var(--text-muted)" />
                  <strong className={styles.rowTitle}>Default base branch for new worktrees</strong>
                </div>
                <OptionCardGroup
                  className={styles.optionGridWide}
                  value={settings.defaultBaseStrategy}
                  options={BASE_STRATEGY_OPTIONS}
                  disabled={savingGitDefaults}
                  ariaLabel="Default base branch for new worktrees"
                  onChange={(strategy) => void updateBaseStrategy(strategy)}
                />
              </div>

              <div className={styles.row}>
                <div className={styles.rowCopy}>
                  <strong className={styles.rowTitle}>Fetch remote refs before mounting</strong>
                  <span className={styles.rowDesc}>
                    Runs a fast best-effort git fetch before branching a worktree so tasks start
                    from up-to-date remote refs. Falls back cleanly to cached refs when offline.
                  </span>
                </div>
                <button
                  type="button"
                  className={settings.fetchRemoteOnMount ? `${ui.btn} ${ui.btnPrimary}` : ui.btn}
                  disabled={savingGitDefaults}
                  onClick={() => void toggleFetchRemoteOnMount()}
                >
                  {settings.fetchRemoteOnMount ? "Enabled" : "Disabled"}
                </button>
              </div>
            </div>
          </section>

          {/* 3.5 Attachments & Uploads */}
          <section className={styles.section}>
            <div className={styles.sectionHeader}>
              <h3 className={styles.sectionTitle}>Attachments &amp; Uploads</h3>
              <span className={styles.sectionScope}>Server-wide</span>
            </div>

            <div className={styles.ledger}>
              <div className={styles.rowStack}>
                <div className={ui.row} style={{ gap: 8 }}>
                  <Paperclip size={14} color="var(--text-muted)" />
                  <strong className={styles.rowTitle}>Maximum attachment size</strong>
                </div>
                <span className={styles.rowDesc}>
                  Per-file size ceiling enforced both before browser upload and during streaming
                  ingest on the daemon. Streaming I/O writes directly to disk without buffering in
                  RAM.
                </span>
                <div className={ui.row} style={{ gap: 10, flexWrap: "wrap", alignItems: "center" }}>
                  <SegmentedControl<string>
                    value={String(settings.maxAttachmentSizeMb)}
                    options={ATTACHMENT_SIZE_PRESETS}
                    disabled={savingAttachments}
                    onChange={(val) => void updateMaxAttachmentSizeMb(Number(val))}
                  />
                  <div className={ui.row} style={{ gap: 6, alignItems: "center" }}>
                    <span className={styles.rowDesc}>Custom (1–2048 MB)</span>
                    <Input
                      type="number"
                      size="sm"
                      mono
                      min={MIN_ATTACHMENT_SIZE_MB}
                      max={MAX_ATTACHMENT_SIZE_MB}
                      disabled={savingAttachments}
                      wrapperClassName={styles.inlineNumberInput}
                      style={{ width: 84, textAlign: "right" }}
                      value={customMaxMbDraft}
                      onChange={(e) => setCustomMaxMbDraft(e.target.value)}
                      onBlur={() => {
                        const parsed = Number(customMaxMbDraft);
                        if (Number.isFinite(parsed) && parsed >= MIN_ATTACHMENT_SIZE_MB) {
                          void updateMaxAttachmentSizeMb(parsed);
                        } else {
                          setCustomMaxMbDraft(String(settings.maxAttachmentSizeMb));
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          const parsed = Number(customMaxMbDraft);
                          if (Number.isFinite(parsed) && parsed >= MIN_ATTACHMENT_SIZE_MB) {
                            void updateMaxAttachmentSizeMb(parsed);
                          }
                        }
                      }}
                    />
                  </div>
                </div>
              </div>

              <div className={styles.row}>
                <div className={styles.rowCopy}>
                  <strong className={styles.rowTitle}>Attachments per turn</strong>
                  <span className={styles.rowDesc}>
                    Maximum number of files attached in one message. Turns with more than 12 files
                    automatically write <code>.vael/attachments/_manifest.json</code> for compact
                    agent context.
                  </span>
                </div>
                <SegmentedControl<string>
                  value={String(settings.maxAttachmentsPerTurn)}
                  options={ATTACHMENT_COUNT_PRESETS}
                  disabled={savingAttachments}
                  onChange={(val) => void updateMaxAttachmentsPerTurn(Number(val))}
                />
              </div>
            </div>
          </section>

          {/* 4. Interface */}
          <section className={styles.section}>
            <div className={styles.sectionHeader}>
              <h3 className={styles.sectionTitle}>Interface</h3>
              <span className={styles.sectionScope}>This browser</span>
            </div>

            <div className={styles.ledger}>
              {/* Appearance */}
              <div className={styles.rowStack}>
                <div className={styles.rowCopy}>
                  <strong className={styles.rowTitle}>Appearance</strong>
                  <span className={styles.rowDesc}>
                    Choose dark, light, or follow your OS in this browser.
                  </span>
                </div>
                <ThemeSpecimenPicker
                  preference={themePreference}
                  systemTheme={systemTheme}
                  palettePreference={palettePreference}
                  onChange={setThemePreference}
                />
              </div>

              {/* Color Palette (L2 Parametric Customizer) */}
              <div className={styles.rowStack}>
                <div className={styles.row} style={{ padding: 0, borderTop: 0 }}>
                  <div className={styles.rowCopy}>
                    <strong className={styles.rowTitle}>Color palette</strong>
                    <span className={styles.rowDesc}>
                      Pick a calibrated preset or tune your own primary hue with automatic WCAG AA
                      contrast guardrails.
                    </span>
                  </div>
                  {palettePreference.id !== "custom" && (
                    <button
                      type="button"
                      className={ui.btn}
                      onClick={() => {
                        if (palettePreference.id === "custom") return;
                        const seed = CURATED_PALETTE_PRESETS[palettePreference.id].seed;
                        setPalettePreference({ id: "custom", custom: { ...seed } });
                      }}
                    >
                      Customize…
                    </button>
                  )}
                </div>
                <PalettePicker
                  preference={palettePreference}
                  resolvedTheme={theme}
                  onChange={setPalettePreference}
                />
              </div>

              {/* Send Message Shortcut */}
              <div className={styles.rowStack}>
                <div className={styles.rowCopy}>
                  <div className={ui.row} style={{ gap: 7 }}>
                    <Keyboard size={14} color="var(--text-muted)" />
                    <strong className={styles.rowTitle}>Send message shortcut</strong>
                  </div>
                  <span className={styles.rowDesc}>
                    Choose how the Enter key behaves in the desktop composer. Touch keyboards always
                    insert a new line on Enter.
                  </span>
                </div>
                <OptionCardGroup<SendShortcutMode>
                  value={uiPreferences.sendShortcut}
                  ariaLabel="Send message shortcut"
                  options={[
                    {
                      value: "mod_enter",
                      label: isApplePlatformDevice() ? "⌘ + Enter" : "Ctrl + Enter",
                      description: isApplePlatformDevice()
                        ? "Press ⌘+Enter to send, Enter for a new line, and ⌘+Shift+Enter to steer."
                        : "Press Ctrl+Enter to send, Enter for a new line, and Ctrl+Shift+Enter to steer.",
                    },
                    {
                      value: "enter",
                      label: "Enter",
                      description: isApplePlatformDevice()
                        ? "Press Enter to send, Shift+Enter for a new line, and ⌘+Enter to steer."
                        : "Press Enter to send, Shift+Enter for a new line, and Ctrl+Enter to steer.",
                    },
                  ]}
                  onChange={(shortcut) => setUiPreferences({ sendShortcut: shortcut })}
                />
              </div>

              {/* Diff Default Expansion */}
              <div className={styles.rowStack}>
                <div className={ui.row} style={{ gap: 8 }}>
                  <FileDiff size={14} color="var(--text-muted)" />
                  <strong className={styles.rowTitle}>Diff default file expansion</strong>
                </div>
                <OptionCardGroup
                  value={uiPreferences.diffDefaultExpand}
                  options={EXPAND_OPTIONS}
                  ariaLabel="Diff default file expansion"
                  onChange={(expand) => setUiPreferences({ diffDefaultExpand: expand })}
                />
              </div>

              {/* Diff Default Layout */}
              <div className={styles.row}>
                <div className={styles.rowCopy}>
                  <strong className={styles.rowTitle}>Default diff layout</strong>
                  <span className={styles.rowDesc}>
                    Choose unified or side-by-side patches when opening the Diff tool.
                  </span>
                </div>
                <SegmentedControl
                  value={uiPreferences.diffDefaultStyle}
                  options={STYLE_OPTIONS.map((opt) => ({
                    value: opt.value,
                    label: opt.label,
                    icon: opt.value === "unified" ? <Rows2 size={13} /> : <Columns2 size={13} />,
                  }))}
                  onChange={(style) => setUiPreferences({ diffDefaultStyle: style })}
                />
              </div>

              {/* Side Panel Tabs */}
              <div className={styles.row}>
                <div className={styles.rowCopy}>
                  <div className={ui.row} style={{ gap: 7 }}>
                    <PanelRight size={14} color="var(--text-secondary)" />
                    <strong className={styles.rowTitle}>Side panel tabs</strong>
                  </div>
                  <span className={styles.rowDesc}>
                    {inspectorTabs.length === 0
                      ? "No saved tabs — opening the side panel starts at the tool picker."
                      : `${inspectorTabs.length} open tool tab${inspectorTabs.length > 1 ? "s" : ""} remembered across sessions.`}
                  </span>
                </div>
                <button
                  type="button"
                  className={ui.btn}
                  disabled={inspectorTabs.length === 0}
                  onClick={resetInspectorTabs}
                >
                  <RotateCcw size={13} /> Reset tabs
                </button>
              </div>
            </div>
          </section>

          {/* 5. Experimental */}
          <section className={styles.section}>
            <div className={styles.sectionHeader}>
              <h3 className={styles.sectionTitle}>Experimental</h3>
              <span className={styles.sectionScope}>Server-wide</span>
            </div>

            <div className={styles.ledger}>
              <div className={styles.row}>
                <div className={styles.rowCopy}>
                  <div className={ui.row} style={{ gap: 7 }}>
                    <Scale size={14} color="var(--brand-gold)" />
                    <strong className={styles.rowTitle}>Counsel</strong>
                    <span className={ui.badge} data-tone="decision">
                      Experimental
                    </span>
                  </div>
                  <span className={styles.rowDesc}>
                    Ask models from other families to answer a question independently before handing
                    their replies to the Lead. Requires multiple configured model families; off by
                    default.
                  </span>
                </div>
                <button
                  type="button"
                  className={settings.counselEnabled ? `${ui.btn} ${ui.btnPrimary}` : ui.btn}
                  disabled={savingExperimental}
                  onClick={() => void toggleCounselEnabled()}
                >
                  {settings.counselEnabled ? "Enabled" : "Disabled"}
                </button>
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
