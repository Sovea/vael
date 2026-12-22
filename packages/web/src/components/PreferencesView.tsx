import type { DefaultBaseStrategy, PushStatus } from "@vael/shared";
import {
  Bell,
  BellOff,
  Check,
  Columns2,
  Eye,
  EyeOff,
  FileDiff,
  GitBranch,
  KeyRound,
  LogOut,
  Moon,
  PanelRight,
  RefreshCw,
  RotateCcw,
  Rows2,
  Send,
  Sun,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { getSavedAuthToken, vaelApi } from "../api/client.js";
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
import layout from "../styles/layout.module.css";
import ui from "../styles/ui.module.css";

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

const BASE_STRATEGY_OPTIONS: Array<{
  value: DefaultBaseStrategy;
  label: string;
  description: string;
}> = [
  {
    value: "remote_default",
    label: "Remote default branch",
    description:
      "Start every new task worktree from origin's default branch (e.g. origin/main) for a clean, consistent baseline.",
  },
  {
    value: "local_head",
    label: "Local checked-out branch",
    description:
      "Follow whichever Git branch is currently checked out in the local source repository (committed state only).",
  },
];

export function PreferencesView() {
  const theme = useVaelStore((s) => s.theme);
  const setTheme = useVaelStore((s) => s.setTheme);
  const uiPreferences = useVaelStore((s) => s.uiPreferences);
  const setUiPreferences = useVaelStore((s) => s.setUiPreferences);
  const inspectorTabs = useVaelStore((s) => s.inspectorTabs);
  const resetInspectorTabs = useVaelStore((s) => s.resetInspectorTabs);
  const settings = useVaelStore((s) => s.settings);
  const hubAuthRequired = useVaelStore((s) => s.hubAuthRequired);
  const verifyAndSaveHubToken = useVaelStore((s) => s.verifyAndSaveHubToken);
  const signOutHub = useVaelStore((s) => s.signOutHub);
  const [editingHubToken, setEditingHubToken] = useState(false);
  const [hubTokenDraft, setHubTokenDraft] = useState("");
  const [hubTokenRevealed, setHubTokenRevealed] = useState(false);
  const [savingHubToken, setSavingHubToken] = useState(false);
  const [hubAuthNotice, setHubAuthNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(
    null,
  );
  const [savingResilience, setSavingResilience] = useState(false);
  const [savingGitDefaults, setSavingGitDefaults] = useState(false);
  const [pushEnv, setPushEnv] = useState(() => getPwaEnvironment());
  const [pushStatus, setPushStatus] = useState<PushStatus | null>(null);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushTesting, setPushTesting] = useState(false);
  const [pushNotice, setPushNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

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
  }, [loadPushState]);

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
        setPushNotice({
          kind: "error",
          text:
            result.failed > 0
              ? `Delivery failed for ${result.failed} subscription${result.failed === 1 ? "" : "s"}. Re-enable push on this device and try again.`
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

  const hubOrigin =
    typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:7420";
  const hasSavedToken = Boolean(getSavedAuthToken());

  return (
    <div style={{ height: "100%", overflowY: "auto" }}>
      <div className={layout.fullPage}>
        <div>
          <h2 style={{ margin: 0, fontSize: 18, fontWeight: 650, letterSpacing: "-0.02em" }}>
            Preferences
          </h2>
          <p style={{ margin: "4px 0 0", color: "var(--text-secondary)", fontSize: 13 }}>
            Customize hub authentication, diff inspection defaults, side-panel behavior, and
            interface appearance for this browser.
          </p>
        </div>

        <div
          style={{
            display: "flex",
            flexDirection: "column",
            borderTop: "1px solid var(--border-hairline)",
          }}
        >
          {/* Hub Authentication */}
          <div
            style={{
              padding: "18px 0",
              borderBottom: "1px solid var(--border-hairline)",
              display: "flex",
              flexDirection: "column",
              gap: 10,
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 16,
                flexWrap: "wrap",
              }}
            >
              <div style={{ display: "flex", flexDirection: "column", gap: 3, maxWidth: 540 }}>
                <div className={ui.row} style={{ gap: 7 }}>
                  <KeyRound size={14} color="var(--brand-gold)" />
                  <strong style={{ fontSize: 13.5 }}>Hub authentication</strong>
                  <span className={ui.badge} data-tone={hubAuthRequired ? "review" : "closed"}>
                    {hubAuthRequired ? "Token protected" : "Local open"}
                  </span>
                </div>
                <span style={{ fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.45 }}>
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
                    className={`${ui.input} mono`}
                    style={{ paddingRight: 34 }}
                    type={hubTokenRevealed ? "text" : "password"}
                    placeholder="Paste new bearer token (vael_tok_...)"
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
              <span
                style={{
                  fontSize: 12,
                  color:
                    hubAuthNotice.kind === "ok" ? "var(--status-review)" : "var(--status-failed)",
                }}
              >
                {hubAuthNotice.text}
              </span>
            )}
          </div>
          {/* Diff Default Expansion */}
          <div
            style={{
              padding: "18px 0",
              borderBottom: "1px solid var(--border-hairline)",
              display: "flex",
              flexDirection: "column",
              gap: 10,
            }}
          >
            <div className={ui.row} style={{ gap: 8 }}>
              <FileDiff size={14} color="var(--brand-gold)" />
              <strong style={{ fontSize: 13.5 }}>Diff default file expansion</strong>
            </div>
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))",
                gap: 8,
              }}
            >
              {EXPAND_OPTIONS.map((opt) => {
                const selected = uiPreferences.diffDefaultExpand === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    className={ui.optionBtn}
                    data-selected={selected}
                    onClick={() => setUiPreferences({ diffDefaultExpand: opt.value })}
                  >
                    <span style={{ fontWeight: 600, fontSize: 13 }}>{opt.label}</span>
                    <span
                      style={{ fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.45 }}
                    >
                      {opt.description}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Diff Default Layout */}
          <div
            style={{
              padding: "18px 0",
              borderBottom: "1px solid var(--border-hairline)",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 16,
              flexWrap: "wrap",
            }}
          >
            <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
              <strong style={{ fontSize: 13.5 }}>Default diff layout</strong>
              <span style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>
                Choose unified or side-by-side patches when opening the Diff tool.
              </span>
            </div>
            <div className={ui.row} style={{ gap: 6 }}>
              {STYLE_OPTIONS.map((opt) => {
                const active = uiPreferences.diffDefaultStyle === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    className={active ? `${ui.btn} ${ui.btnPrimary}` : ui.btn}
                    onClick={() => setUiPreferences({ diffDefaultStyle: opt.value })}
                  >
                    {opt.value === "unified" ? <Rows2 size={13} /> : <Columns2 size={13} />}
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Appearance */}
          <div
            style={{
              padding: "18px 0",
              borderBottom: "1px solid var(--border-hairline)",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 16,
              flexWrap: "wrap",
            }}
          >
            <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
              <strong style={{ fontSize: 13.5 }}>Theme</strong>
              <span style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>
                Switch between Forged Obsidian (dark) and Archival Paper (light).
              </span>
            </div>
            <div className={ui.row} style={{ gap: 6 }}>
              <button
                type="button"
                className={theme === "dark" ? `${ui.btn} ${ui.btnPrimary}` : ui.btn}
                onClick={() => setTheme("dark")}
              >
                <Moon size={13} /> Dark
              </button>
              <button
                type="button"
                className={theme === "light" ? `${ui.btn} ${ui.btnPrimary}` : ui.btn}
                onClick={() => setTheme("light")}
              >
                <Sun size={13} /> Light
              </button>
            </div>
          </div>

          {/* Side Panel Tabs */}
          <div
            style={{
              padding: "18px 0",
              borderBottom: "1px solid var(--border-hairline)",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 16,
              flexWrap: "wrap",
            }}
          >
            <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
              <div className={ui.row} style={{ gap: 7 }}>
                <PanelRight size={14} color="var(--text-secondary)" />
                <strong style={{ fontSize: 13.5 }}>Side panel tabs</strong>
              </div>
              <span style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>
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

          {/* Repository & Worktree Baseline Defaults */}
          <div
            style={{
              padding: "18px 0",
              borderBottom: "1px solid var(--border-hairline)",
              display: "flex",
              flexDirection: "column",
              gap: 12,
            }}
          >
            <div className={ui.row} style={{ gap: 8 }}>
              <GitBranch size={14} color="var(--brand-gold)" />
              <strong style={{ fontSize: 13.5 }}>Default base branch for new worktrees</strong>
            </div>
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
                gap: 8,
              }}
            >
              {BASE_STRATEGY_OPTIONS.map((opt) => {
                const selected = settings.defaultBaseStrategy === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    className={ui.optionBtn}
                    data-selected={selected}
                    disabled={savingGitDefaults}
                    onClick={() => void updateBaseStrategy(opt.value)}
                  >
                    <span style={{ fontWeight: 600, fontSize: 13 }}>{opt.label}</span>
                    <span
                      style={{ fontSize: 12, color: "var(--text-secondary)", lineHeight: 1.45 }}
                    >
                      {opt.description}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div
            style={{
              padding: "18px 0",
              borderBottom: "1px solid var(--border-hairline)",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 16,
              flexWrap: "wrap",
            }}
          >
            <div style={{ display: "flex", flexDirection: "column", gap: 3, maxWidth: 540 }}>
              <strong style={{ fontSize: 13.5 }}>Fetch remote refs before mounting</strong>
              <span style={{ fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.45 }}>
                Runs a fast best-effort git fetch before branching a worktree so tasks start from
                up-to-date remote refs. Falls back cleanly to cached refs when offline.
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

          {/* Push Notifications & PWA */}
          <div
            style={{
              padding: "18px 0",
              borderBottom: "1px solid var(--border-hairline)",
              display: "flex",
              flexDirection: "column",
              gap: 10,
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 16,
                flexWrap: "wrap",
              }}
            >
              <div style={{ display: "flex", flexDirection: "column", gap: 3, maxWidth: 540 }}>
                <div className={ui.row} style={{ gap: 7 }}>
                  <Bell size={14} color="var(--brand-gold)" />
                  <strong style={{ fontSize: 13.5 }}>Background push notifications</strong>
                  {pushStatus?.subscribed && (
                    <span className={ui.badge} data-tone="review">
                      Active
                    </span>
                  )}
                </div>
                <span style={{ fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.45 }}>
                  Receive native alerts when an agent needs a decision, requests tool permission,
                  finishes a task, or fails — even while your phone is locked.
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
              <span style={{ fontSize: 12, color: "var(--status-decision)" }}>
                Web Push requires HTTPS. Open Vael via your HTTPS URL (such as Cloudflare Tunnel or
                Tailscale Serve) to enable notifications.
              </span>
            )}

            {pushEnv.isSecureContext && pushEnv.isIos && !pushEnv.isStandalone && (
              <span style={{ fontSize: 12, color: "var(--status-decision)" }}>
                On iOS, tap Share → Add to Home Screen first, then open Vael from your Home Screen
                to enable push notifications.
              </span>
            )}

            {pushNotice && (
              <span
                style={{
                  fontSize: 12,
                  color: pushNotice.kind === "ok" ? "var(--status-review)" : "var(--status-failed)",
                }}
              >
                {pushNotice.text}
              </span>
            )}
          </div>

          {/* Session Resilience */}
          <div
            style={{
              padding: "18px 0",
              borderBottom: "1px solid var(--border-hairline)",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 16,
              flexWrap: "wrap",
            }}
          >
            <div style={{ display: "flex", flexDirection: "column", gap: 3, maxWidth: 540 }}>
              <div className={ui.row} style={{ gap: 7 }}>
                <RefreshCw size={14} color="var(--brand-gold)" />
                <strong style={{ fontSize: 13.5 }}>Auto-resume interrupted runs on restart</strong>
              </div>
              <span style={{ fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.45 }}>
                When an execution node restarts or reboots mid-run, automatically resume the run
                using its saved provider session. Off by default to avoid re-running commands with
                side effects.
              </span>
            </div>
            <button
              type="button"
              className={settings.autoResumeInterruptedRuns ? `${ui.btn} ${ui.btnPrimary}` : ui.btn}
              disabled={savingResilience}
              onClick={() => void toggleAutoResume()}
            >
              {settings.autoResumeInterruptedRuns ? "Enabled" : "Disabled"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
