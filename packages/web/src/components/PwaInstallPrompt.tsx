import { useT } from "@vael/i18n/react";
import { Check, Download, MonitorDown, Share, Smartphone, X } from "lucide-react";
import { useState, useSyncExternalStore } from "react";
import {
  dismissPwaInstallPrompt,
  getPwaInstallSnapshot,
  getServerPwaInstallSnapshot,
  type PwaInstallCapability,
  type PwaInstallSnapshot,
  subscribePwaInstall,
  triggerNativePwaInstall,
} from "../lib/pwa.js";
import generalStyles from "../styles/general.module.css";
import styles from "../styles/pwa-install.module.css";
import settingsStyles from "../styles/settings-shell.module.css";
import ui from "../styles/ui.module.css";
import { Button, Dialog } from "../ui/index.js";

export type PwaGuideTarget = "safari-ios" | "safari-macos";

export function usePwaInstall(): PwaInstallSnapshot {
  return useSyncExternalStore(
    subscribePwaInstall,
    getPwaInstallSnapshot,
    getServerPwaInstallSnapshot,
  );
}

function getPromptCopy(
  capability: PwaInstallCapability,
  isMobile: boolean,
  t: ReturnType<typeof useT>["t"],
) {
  if (capability === "safari-ios") {
    return {
      title: t("settings.pwa.prompt.iosTitle"),
      desc: t("settings.pwa.prompt.iosDesc"),
      cta: t("settings.pwa.prompt.showSteps"),
      mobileCta: t("settings.pwa.prompt.stepsShort"),
    };
  }
  if (capability === "safari-macos") {
    return {
      title: t("settings.pwa.prompt.macosTitle"),
      desc: t("settings.pwa.prompt.macosDesc"),
      cta: t("settings.pwa.prompt.howToAdd"),
      mobileCta: t("settings.pwa.prompt.stepsShort"),
    };
  }
  return {
    title: t("settings.pwa.prompt.installTitle"),
    desc: isMobile
      ? t("settings.pwa.prompt.installDescMobile")
      : t("settings.pwa.prompt.installDescDesktop"),
    cta: t("settings.pwa.prompt.installCta"),
    mobileCta: t("common.actions.install"),
  };
}

export function PwaInstallGuideDialog({
  open,
  target,
  onOpenChange,
  showDismissOption = true,
}: {
  open: boolean;
  target: PwaGuideTarget;
  onOpenChange: (open: boolean) => void;
  showDismissOption?: boolean;
}) {
  const { t, rich } = useT();
  const isIos = target === "safari-ios";

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      maxWidth={420}
      closeLabel={t("settings.pwa.guide.closeAria")}
      eyebrow={isIos ? t("settings.pwa.guide.iosEyebrow") : t("settings.pwa.guide.macosEyebrow")}
      title={isIos ? t("settings.pwa.guide.iosTitle") : t("settings.pwa.guide.macosTitle")}
      description={isIos ? t("settings.pwa.guide.iosDesc") : t("settings.pwa.guide.macosDesc")}
      footer={
        <>
          {showDismissOption && (
            <Button
              variant="ghost"
              onClick={() => {
                dismissPwaInstallPrompt();
                onOpenChange(false);
              }}
            >
              {t("settings.pwa.guide.dontRemind")}
            </Button>
          )}
          <Button variant="primary" onClick={() => onOpenChange(false)}>
            {t("settings.pwa.guide.gotIt")}
          </Button>
        </>
      }
    >
      <div className={styles.stepList}>
        {isIos ? (
          <>
            <div className={styles.stepItem}>
              <span className={styles.stepNum}>1</span>
              <span>
                {rich("settings.pwa.guide.iosStep1", undefined, {
                  strong: (children) => <strong>{children}</strong>,
                  icon: () => (
                    <span className={styles.inlineIcon} aria-hidden="true">
                      <Share size={13} />
                    </span>
                  ),
                })}
              </span>
            </div>
            <div className={styles.stepItem}>
              <span className={styles.stepNum}>2</span>
              <span>
                {rich("settings.pwa.guide.iosStep2", undefined, {
                  strong: (children) => <strong>{children}</strong>,
                })}
              </span>
            </div>
            <div className={styles.stepItem}>
              <span className={styles.stepNum}>3</span>
              <span>
                {rich("settings.pwa.guide.iosStep3", undefined, {
                  strong: (children) => <strong>{children}</strong>,
                })}
              </span>
            </div>
          </>
        ) : (
          <>
            <div className={styles.stepItem}>
              <span className={styles.stepNum}>1</span>
              <span>
                {rich("settings.pwa.guide.macosStep1", undefined, {
                  strong: (children) => <strong>{children}</strong>,
                })}
              </span>
            </div>
            <div className={styles.stepItem}>
              <span className={styles.stepNum}>2</span>
              <span>
                {rich("settings.pwa.guide.macosStep2", undefined, {
                  strong: (children) => <strong>{children}</strong>,
                })}
              </span>
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}

export function PwaInstallSidebarCard({
  isNarrowViewport,
  onOpenGuide,
}: {
  isNarrowViewport: boolean;
  onOpenGuide: (target: PwaGuideTarget) => void;
}) {
  const { t } = useT();
  const pwa = usePwaInstall();

  if (!pwa.canShowProactivePrompt) return null;

  const copy = getPromptCopy(pwa.capability, isNarrowViewport || pwa.isIos, t);
  const Icon = pwa.isIos || isNarrowViewport ? Smartphone : MonitorDown;

  function handleAction() {
    if (pwa.capability === "native") {
      void triggerNativePwaInstall();
    } else if (pwa.capability === "safari-ios" || pwa.capability === "safari-macos") {
      onOpenGuide(pwa.capability);
    }
  }

  return (
    <div className={styles.sidebarCard}>
      <div className={styles.cardHead}>
        <div className={styles.cardIdentity}>
          <span className={styles.cardIcon} aria-hidden="true">
            <Icon size={14} />
          </span>
          <div className={styles.cardCopy}>
            <span className={styles.cardTitle}>{copy.title}</span>
            <span className={styles.cardDesc}>{copy.desc}</span>
          </div>
        </div>
        <button
          type="button"
          className={styles.dismissBtn}
          title={t("settings.pwa.dismissTitle")}
          aria-label={t("settings.pwa.dismissPromptAria")}
          onClick={() => dismissPwaInstallPrompt()}
        >
          <X size={12.5} />
        </button>
      </div>
      <div className={styles.cardActions}>
        <button
          type="button"
          className={styles.cardCtaBtn}
          disabled={pwa.installing}
          onClick={handleAction}
        >
          {pwa.capability === "native" && <Download size={12.5} />}
          <span>{pwa.installing ? t("settings.pwa.installing") : copy.cta}</span>
        </button>
      </div>
    </div>
  );
}

export function PwaInstallMobileBanner({
  onOpenGuide,
}: {
  onOpenGuide: (target: PwaGuideTarget) => void;
}) {
  const { t } = useT();
  const pwa = usePwaInstall();

  if (!pwa.canShowProactivePrompt) return null;

  const copy = getPromptCopy(pwa.capability, true, t);

  function handleAction() {
    if (pwa.capability === "native") {
      void triggerNativePwaInstall();
    } else if (pwa.capability === "safari-ios" || pwa.capability === "safari-macos") {
      onOpenGuide(pwa.capability);
    }
  }

  return (
    <div className={styles.mobileBanner}>
      <div className={styles.mobileBannerLeft}>
        <Download size={14} className={styles.mobileBannerIcon} aria-hidden="true" />
        <div className={styles.mobileBannerCopy}>
          <span className={styles.mobileBannerTitle}>{copy.title}</span>
          <span className={styles.mobileBannerSub}>{copy.desc}</span>
        </div>
      </div>
      <div className={styles.mobileBannerActions}>
        <button
          type="button"
          className={styles.mobileBannerBtn}
          disabled={pwa.installing}
          onClick={handleAction}
        >
          {pwa.installing ? t("settings.pwa.installing") : copy.mobileCta}
        </button>
        <button
          type="button"
          className={styles.dismissBtn}
          title={t("settings.pwa.dismissTitle")}
          aria-label={t("settings.pwa.dismissBannerAria")}
          onClick={() => dismissPwaInstallPrompt()}
        >
          <X size={13} />
        </button>
      </div>
    </div>
  );
}

export function PwaInstallGeneralRow({
  settingId,
  highlighted = false,
}: {
  settingId?: string;
  highlighted?: boolean;
} = {}) {
  const { t } = useT();
  const pwa = usePwaInstall();
  const [guideTarget, setGuideTarget] = useState<PwaGuideTarget | null>(null);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "muted"; text: string } | null>(null);

  async function handleNativeInstall() {
    setFeedback(null);
    const outcome = await triggerNativePwaInstall();
    if (outcome === "accepted") {
      setFeedback({
        kind: "ok",
        text: t("settings.pwa.feedback.installed"),
      });
    } else if (outcome === "dismissed") {
      setFeedback({
        kind: "muted",
        text: t("settings.pwa.feedback.cancelled"),
      });
    }
  }

  return (
    <div
      className={settingsStyles.sheetRowStack}
      data-setting-id={settingId}
      data-highlighted={highlighted ? "true" : undefined}
    >
      <div className={settingsStyles.rowTop}>
        <div className={settingsStyles.rowCopy}>
          <div className={settingsStyles.rowTitleLine}>
            <span className={settingsStyles.rowIcon} aria-hidden="true">
              <MonitorDown size={14} />
            </span>
            <strong className={settingsStyles.rowTitle}>{t("settings.pwa.rowTitle")}</strong>
            {pwa.capability === "installed" && (
              <span className={ui.badge} data-tone="review">
                {t("settings.pwa.installedBadge")}
              </span>
            )}
          </div>
          <span className={settingsStyles.rowDesc}>{t("settings.pwa.rowDescription")}</span>
        </div>

        <div className={settingsStyles.rowControl}>
          {pwa.capability === "installed" ? (
            <span className={ui.badge} data-tone="review">
              <Check size={12} /> {t("settings.pwa.standaloneBadge")}
            </span>
          ) : pwa.capability === "native" ? (
            <Button
              variant="primary"
              size="sm"
              disabled={pwa.installing}
              onClick={() => void handleNativeInstall()}
            >
              <Download size={13} />
              {pwa.installing ? t("settings.pwa.installing") : t("settings.pwa.prompt.installCta")}
            </Button>
          ) : pwa.capability === "safari-ios" || pwa.capability === "safari-macos" ? (
            <Button
              variant="default"
              size="sm"
              onClick={() =>
                setGuideTarget(pwa.capability === "safari-ios" ? "safari-ios" : "safari-macos")
              }
            >
              <Share size={13} />
              {pwa.capability === "safari-ios"
                ? t("settings.pwa.prompt.showSteps")
                : t("settings.pwa.prompt.howToAdd")}
            </Button>
          ) : pwa.capability === "insecure" ? (
            <Button variant="default" size="sm" disabled>
              {t("settings.pwa.requiresHttps")}
            </Button>
          ) : null}
        </div>
      </div>

      {pwa.capability === "installed" && (
        <span className={generalStyles.noticeLine} data-kind="ok">
          {pwa.isStandalone
            ? t("settings.pwa.notice.runningStandalone")
            : t("settings.pwa.notice.installed")}
        </span>
      )}

      {pwa.capability === "insecure" && (
        <span className={generalStyles.noticeLine} data-kind="warn">
          {t("settings.pwa.notice.insecure")}
        </span>
      )}

      {pwa.capability === "unsupported" && (
        <span className={generalStyles.noticeLine} data-kind="muted">
          {t("settings.pwa.notice.unsupported")}
        </span>
      )}

      {feedback && (
        <span className={generalStyles.noticeLine} data-kind={feedback.kind}>
          {feedback.text}
        </span>
      )}

      {guideTarget && (
        <PwaInstallGuideDialog
          open={guideTarget !== null}
          target={guideTarget}
          showDismissOption={false}
          onOpenChange={(open) => {
            if (!open) setGuideTarget(null);
          }}
        />
      )}
    </div>
  );
}
