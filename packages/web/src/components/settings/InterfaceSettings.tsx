import { BRAND, type PushStatus } from "@vael/shared";
import {
  Bell,
  BellOff,
  Columns2,
  FileDiff,
  Keyboard,
  PanelRight,
  RotateCcw,
  Rows2,
  Send,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { vaelApi } from "../../api/client.js";
import { isApplePlatformDevice, type SendShortcutMode } from "../../lib/input-device.js";
import {
  getExistingPushSubscription,
  getPwaEnvironment,
  setWebPushSubscribedInSession,
  subscribeBrowserWebPush,
  unsubscribeBrowserWebPush,
} from "../../lib/pwa.js";
import {
  type DiffDefaultExpand,
  type DiffDefaultStyle,
  useVaelStore,
} from "../../store/vael-store.js";
import generalStyles from "../../styles/general.module.css";
import ui from "../../styles/ui.module.css";
import { Button, SegmentedControl } from "../../ui/index.js";
import { PwaInstallGeneralRow } from "../PwaInstallPrompt.js";
import {
  SettingsPage,
  SettingsRow,
  SettingsRowStack,
  SettingsSection,
  SettingsSheet,
  useSettingHighlight,
} from "./SettingsLayout.js";

const EXPAND_OPTIONS: Array<{
  value: DiffDefaultExpand;
  label: string;
  hint: string;
}> = [
  {
    value: "auto",
    label: "Auto",
    hint: "Expands when 5 or fewer files changed; collapses larger diffs automatically.",
  },
  {
    value: "expanded",
    label: "Expanded",
    hint: "Opens every changed file patch inline by default.",
  },
  {
    value: "collapsed",
    label: "Collapsed",
    hint: "Starts with a compact file list and expands patches on demand.",
  },
];

const STYLE_OPTIONS: Array<{
  value: DiffDefaultStyle;
  label: string;
  hint: string;
}> = [
  {
    value: "unified",
    label: "Unified",
    hint: "Single-column inline additions and deletions.",
  },
  {
    value: "split",
    label: "Split",
    hint: "Side-by-side comparison of base and updated lines.",
  },
];

export function InterfaceSettings() {
  const uiPreferences = useVaelStore((s) => s.uiPreferences);
  const setUiPreferences = useVaelStore((s) => s.setUiPreferences);
  const inspectorTabs = useVaelStore((s) => s.inspectorTabs);
  const resetInspectorTabs = useVaelStore((s) => s.resetInspectorTabs);
  const highlightedId = useSettingHighlight();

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

  const isApple = isApplePlatformDevice();
  const sendShortcutNote =
    uiPreferences.sendShortcut === "mod_enter"
      ? isApple
        ? "⌘+Enter sends, Enter adds a new line, ⌘+Shift+Enter steers."
        : "Ctrl+Enter sends, Enter adds a new line, Ctrl+Shift+Enter steers."
      : isApple
        ? "Enter sends, Shift+Enter adds a new line, ⌘+Enter steers."
        : "Enter sends, Shift+Enter adds a new line, Ctrl+Enter steers.";

  const activeExpandOption =
    EXPAND_OPTIONS.find((opt) => opt.value === uiPreferences.diffDefaultExpand) ??
    EXPAND_OPTIONS[0];
  const activeStyleOption =
    STYLE_OPTIONS.find((opt) => opt.value === uiPreferences.diffDefaultStyle) ?? STYLE_OPTIONS[0];

  return (
    <SettingsPage
      title="Interface"
      subtitle="Keyboard behavior, diff viewer defaults, standalone app installation, and push alerts."
      scopeLabel="This browser"
    >
      <SettingsSection title="Composer & Diff">
        <SettingsSheet>
          <SettingsRow
            settingId="interface-send-shortcut"
            highlightedId={highlightedId}
            icon={<Keyboard size={14} />}
            title="Send message shortcut"
            description="Desktop composer key binding. Touch keyboards always insert a new line on Enter."
            dynamicNote={sendShortcutNote}
            control={
              <SegmentedControl<SendShortcutMode>
                value={uiPreferences.sendShortcut}
                options={[
                  { value: "mod_enter", label: isApple ? "⌘ + Enter" : "Ctrl + Enter" },
                  { value: "enter", label: "Enter" },
                ]}
                onChange={(shortcut) => setUiPreferences({ sendShortcut: shortcut })}
              />
            }
          />

          <SettingsRow
            settingId="interface-diff-expand"
            highlightedId={highlightedId}
            icon={<FileDiff size={14} />}
            title="Diff file expansion"
            description={activeExpandOption?.hint}
            control={
              <SegmentedControl<DiffDefaultExpand>
                value={uiPreferences.diffDefaultExpand}
                options={EXPAND_OPTIONS.map((opt) => ({ value: opt.value, label: opt.label }))}
                onChange={(expand) => setUiPreferences({ diffDefaultExpand: expand })}
              />
            }
          />

          <SettingsRow
            settingId="interface-diff-layout"
            highlightedId={highlightedId}
            icon={<Columns2 size={14} />}
            title="Default diff layout"
            description={activeStyleOption?.hint}
            control={
              <SegmentedControl<DiffDefaultStyle>
                value={uiPreferences.diffDefaultStyle}
                options={STYLE_OPTIONS.map((opt) => ({
                  value: opt.value,
                  label: opt.label,
                  icon: opt.value === "unified" ? <Rows2 size={13} /> : <Columns2 size={13} />,
                }))}
                onChange={(style) => setUiPreferences({ diffDefaultStyle: style })}
              />
            }
          />

          <SettingsRow
            settingId="interface-side-panel"
            highlightedId={highlightedId}
            icon={<PanelRight size={14} />}
            title="Side panel tabs"
            description={
              inspectorTabs.length === 0
                ? "No saved tabs. Opening the side panel starts at the tool picker."
                : `${inspectorTabs.length} open tool tab${inspectorTabs.length === 1 ? "" : "s"} remembered across sessions.`
            }
            control={
              <Button
                variant="default"
                size="sm"
                disabled={inspectorTabs.length === 0}
                onClick={resetInspectorTabs}
              >
                <RotateCcw size={13} /> Reset tabs
              </Button>
            }
          />
        </SettingsSheet>
      </SettingsSection>

      <SettingsSection title="This device" hint="App install & notifications">
        <SettingsSheet>
          <PwaInstallGeneralRow
            settingId="interface-pwa"
            highlighted={highlightedId === "interface-pwa"}
          />

          <SettingsRowStack
            settingId="interface-push"
            highlightedId={highlightedId}
            icon={<Bell size={14} />}
            title="Background push notifications"
            badge={
              pushStatus?.subscribed ? (
                <span className={ui.badge} data-tone="review">
                  Active
                </span>
              ) : undefined
            }
            description={
              <>
                Receive native alerts when an agent needs a decision, requests tool permission,
                finishes a task, or fails — even while your phone is locked.
                {pushStatus && pushStatus.subscriptionCount > 0
                  ? ` ${pushStatus.subscriptionCount} device${pushStatus.subscriptionCount === 1 ? "" : "s"} subscribed.`
                  : ""}
              </>
            }
            headerAction={
              pushStatus?.subscribed ? (
                <>
                  <Button
                    variant="default"
                    size="sm"
                    disabled={pushTesting || pushBusy}
                    onClick={() => void handleTestPush()}
                  >
                    <Send size={13} />
                    {pushTesting ? "Sending…" : "Send test"}
                  </Button>
                  <Button
                    variant="default"
                    size="sm"
                    disabled={pushBusy}
                    onClick={() => void handleDisablePush()}
                  >
                    <BellOff size={13} />
                    {pushBusy ? "Updating…" : "Disable"}
                  </Button>
                </>
              ) : (
                <Button
                  variant="primary"
                  size="sm"
                  disabled={pushBusy || !pushEnv.pushSupported}
                  onClick={() => void handleEnablePush()}
                >
                  <Bell size={13} />
                  {pushBusy ? "Enabling…" : "Enable push"}
                </Button>
              )
            }
          >
            {!pushEnv.isSecureContext && (
              <span className={generalStyles.noticeLine} data-kind="warn">
                Web Push requires HTTPS. Enable native TLS on {BRAND.daemonBin} under System &amp;
                Security or open {BRAND.name} through an HTTPS reverse proxy.
              </span>
            )}

            {pushEnv.isSecureContext && pushEnv.isIos && !pushEnv.isStandalone && (
              <span className={generalStyles.noticeLine} data-kind="warn">
                On iOS, tap Share → Add to Home Screen first, then open {BRAND.name} from your Home
                Screen to enable push notifications.
              </span>
            )}

            {pushNotice && (
              <span className={generalStyles.noticeLine} data-kind={pushNotice.kind}>
                {pushNotice.text}
              </span>
            )}
          </SettingsRowStack>
        </SettingsSheet>
      </SettingsSection>
    </SettingsPage>
  );
}
