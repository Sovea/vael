import { useT } from "@vael/i18n/react";
import type { PushStatus } from "@vael/shared";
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

export function InterfaceSettings() {
  const { t, locale } = useT();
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

  const expandOptions: Array<{ value: DiffDefaultExpand; label: string; hint: string }> = [
    {
      value: "auto",
      label: t("settings.interface.diffExpand.auto.label"),
      hint: t("settings.interface.diffExpand.auto.hint"),
    },
    {
      value: "expanded",
      label: t("settings.interface.diffExpand.expanded.label"),
      hint: t("settings.interface.diffExpand.expanded.hint"),
    },
    {
      value: "collapsed",
      label: t("settings.interface.diffExpand.collapsed.label"),
      hint: t("settings.interface.diffExpand.collapsed.hint"),
    },
  ];

  const styleOptions: Array<{ value: DiffDefaultStyle; label: string; hint: string }> = [
    {
      value: "unified",
      label: t("settings.interface.diffLayout.unified.label"),
      hint: t("settings.interface.diffLayout.unified.hint"),
    },
    {
      value: "split",
      label: t("settings.interface.diffLayout.split.label"),
      hint: t("settings.interface.diffLayout.split.hint"),
    },
  ];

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
      const sub = await subscribeBrowserWebPush(status.vapidPublicKey, t);
      const saved = await vaelApi.subscribePush({ ...sub, locale });
      setPushStatus(saved.status);
      setPushEnv(getPwaEnvironment());
      setPushNotice({
        kind: "ok",
        text: t("settings.interface.push.enabledNotice"),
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
        text: t("settings.interface.push.disabledNotice"),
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
          text: t("settings.interface.push.delivered", { count: result.sent }),
        });
      } else {
        const detail =
          result.errors && result.errors.length > 0 ? ` (${result.errors.join("; ")})` : "";
        setPushNotice({
          kind: "error",
          text:
            result.failed > 0
              ? t("settings.interface.push.deliveryFailed", { count: result.failed, detail })
              : t("settings.interface.push.noSubscriptions"),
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
        ? t("settings.interface.sendShortcut.noteModEnterApple")
        : t("settings.interface.sendShortcut.noteModEnterOther")
      : isApple
        ? t("settings.interface.sendShortcut.noteEnterApple")
        : t("settings.interface.sendShortcut.noteEnterOther");

  const activeExpandOption =
    expandOptions.find((opt) => opt.value === uiPreferences.diffDefaultExpand) ?? expandOptions[0];
  const activeStyleOption =
    styleOptions.find((opt) => opt.value === uiPreferences.diffDefaultStyle) ?? styleOptions[0];

  return (
    <SettingsPage
      title={t("settings.interface.title")}
      subtitle={t("settings.interface.subtitle")}
      scopeLabel={t("settings.scope.hubAndDevice")}
    >
      <SettingsSection title={t("settings.interface.composerSectionTitle")}>
        <SettingsSheet>
          <SettingsRow
            settingId="interface-send-shortcut"
            highlightedId={highlightedId}
            icon={<Keyboard size={14} />}
            title={t("settings.interface.sendShortcut.title")}
            description={t("settings.interface.sendShortcut.description")}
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
            title={t("settings.interface.diffExpand.title")}
            description={activeExpandOption?.hint}
            control={
              <SegmentedControl<DiffDefaultExpand>
                value={uiPreferences.diffDefaultExpand}
                options={expandOptions.map((opt) => ({ value: opt.value, label: opt.label }))}
                onChange={(expand) => setUiPreferences({ diffDefaultExpand: expand })}
              />
            }
          />

          <SettingsRow
            settingId="interface-diff-layout"
            highlightedId={highlightedId}
            icon={<Columns2 size={14} />}
            title={t("settings.interface.diffLayout.title")}
            description={activeStyleOption?.hint}
            control={
              <SegmentedControl<DiffDefaultStyle>
                value={uiPreferences.diffDefaultStyle}
                options={styleOptions.map((opt) => ({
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
            title={t("settings.interface.sidePanel.title")}
            description={
              inspectorTabs.length === 0
                ? t("settings.interface.sidePanel.descriptionEmpty")
                : t("settings.interface.sidePanel.descriptionSaved", {
                    count: inspectorTabs.length,
                  })
            }
            control={
              <Button
                variant="default"
                size="sm"
                disabled={inspectorTabs.length === 0}
                onClick={resetInspectorTabs}
              >
                <RotateCcw size={13} /> {t("settings.interface.sidePanel.resetButton")}
              </Button>
            }
          />
        </SettingsSheet>
      </SettingsSection>

      <SettingsSection
        title={t("settings.interface.deviceSectionTitle")}
        hint={t("settings.interface.deviceSectionHint")}
      >
        <SettingsSheet>
          <PwaInstallGeneralRow
            settingId="interface-pwa"
            highlighted={highlightedId === "interface-pwa"}
          />

          <SettingsRowStack
            settingId="interface-push"
            highlightedId={highlightedId}
            icon={<Bell size={14} />}
            title={t("settings.interface.push.title")}
            badge={
              pushStatus?.subscribed ? (
                <span className={ui.badge} data-tone="review">
                  {t("settings.interface.push.activeBadge")}
                </span>
              ) : undefined
            }
            description={
              <>
                {t("settings.interface.push.description")}
                {pushStatus && pushStatus.subscriptionCount > 0
                  ? ` ${t("settings.interface.push.subscribedCount", { count: pushStatus.subscriptionCount })}`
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
                    {pushTesting
                      ? t("settings.interface.push.sendingButton")
                      : t("settings.interface.push.sendTestButton")}
                  </Button>
                  <Button
                    variant="default"
                    size="sm"
                    disabled={pushBusy}
                    onClick={() => void handleDisablePush()}
                  >
                    <BellOff size={13} />
                    {pushBusy ? t("common.status.updating") : t("common.actions.disable")}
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
                  {pushBusy
                    ? t("settings.interface.push.enablingButton")
                    : t("settings.interface.push.enableButton")}
                </Button>
              )
            }
          >
            {!pushEnv.isSecureContext && (
              <span className={generalStyles.noticeLine} data-kind="warn">
                {t("settings.interface.push.httpsWarning")}
              </span>
            )}

            {pushEnv.isSecureContext && pushEnv.isIos && !pushEnv.isStandalone && (
              <span className={generalStyles.noticeLine} data-kind="warn">
                {t("settings.interface.push.iosWarning")}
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
