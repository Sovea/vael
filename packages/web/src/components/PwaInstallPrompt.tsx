import { Dialog } from "@base-ui/react/dialog";
import { BRAND } from "@vael/shared";
import { Check, ChevronUp, Download, MonitorDown, Share, Smartphone, X } from "lucide-react";
import { useState, useSyncExternalStore } from "react";
import {
  dismissPwaInstallPrompt,
  dismissPwaWcoHint,
  getPwaInstallSnapshot,
  getServerPwaInstallSnapshot,
  type PwaInstallCapability,
  type PwaInstallSnapshot,
  subscribePwaInstall,
  triggerNativePwaInstall,
} from "../lib/pwa.js";
import generalStyles from "../styles/general.module.css";
import styles from "../styles/pwa-install.module.css";
import ui from "../styles/ui.module.css";

export type PwaGuideTarget = "safari-ios" | "safari-macos";

export function usePwaInstall(): PwaInstallSnapshot {
  return useSyncExternalStore(
    subscribePwaInstall,
    getPwaInstallSnapshot,
    getServerPwaInstallSnapshot,
  );
}

function getPromptCopy(capability: PwaInstallCapability, isMobile: boolean) {
  if (capability === "safari-ios") {
    return {
      title: "Add to Home Screen",
      desc: "Full-screen mode & iOS push notifications.",
      cta: "Show steps",
      mobileCta: "Steps",
    };
  }
  if (capability === "safari-macos") {
    return {
      title: `Add ${BRAND.name} to Dock`,
      desc: "Run in its own macOS window via Safari.",
      cta: "How to add",
      mobileCta: "Steps",
    };
  }
  return {
    title: `Install ${BRAND.name} app`,
    desc: isMobile
      ? "Full-screen mobile app with instant push alerts."
      : "Integrated titlebar, app badges & faster launch.",
    cta: "Install app",
    mobileCta: "Install",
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
  const isIos = target === "safari-ios";

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className={styles.backdrop} />
        <Dialog.Popup className={styles.popup}>
          <div className={styles.popupHeader}>
            <div>
              <div className={styles.popupTag}>
                {isIos ? "iOS Safari · 3 Steps" : "macOS Safari · 2 Steps"}
              </div>
              <Dialog.Title className={styles.popupTitle}>
                {isIos ? `Add ${BRAND.name} to Home Screen` : `Add ${BRAND.name} to your Dock`}
              </Dialog.Title>
            </div>
            <Dialog.Close className={styles.dismissBtn} aria-label="Close install guide">
              <X size={14} />
            </Dialog.Close>
          </div>

          <Dialog.Description className={styles.popupDesc}>
            {isIos
              ? `Safari on iOS installs web apps through the Share menu. Open ${BRAND.name} from your Home Screen to unlock full-screen layout and push notifications.`
              : `Safari on macOS lets you save ${BRAND.name} as a standalone Dock app with its own window and app icon.`}
          </Dialog.Description>

          <div className={styles.stepList}>
            {isIos ? (
              <>
                <div className={styles.stepItem}>
                  <span className={styles.stepNum}>1</span>
                  <span>
                    Tap the{" "}
                    <strong>
                      Share{" "}
                      <span className={styles.inlineIcon} aria-hidden="true">
                        <Share size={13} />
                      </span>
                    </strong>{" "}
                    button in your Safari toolbar.
                  </span>
                </div>
                <div className={styles.stepItem}>
                  <span className={styles.stepNum}>2</span>
                  <span>
                    Scroll down the share sheet and tap <strong>Add to Home Screen</strong>.
                  </span>
                </div>
                <div className={styles.stepItem}>
                  <span className={styles.stepNum}>3</span>
                  <span>
                    Confirm <strong>Add</strong>, then launch {BRAND.name} from your Home Screen.
                  </span>
                </div>
              </>
            ) : (
              <>
                <div className={styles.stepItem}>
                  <span className={styles.stepNum}>1</span>
                  <span>
                    In Safari&apos;s top menu bar, click <strong>File</strong> →{" "}
                    <strong>Add to Dock…</strong>
                  </span>
                </div>
                <div className={styles.stepItem}>
                  <span className={styles.stepNum}>2</span>
                  <span>
                    Confirm the app name and click <strong>Add</strong> to launch {BRAND.name} as a
                    standalone desktop app.
                  </span>
                </div>
              </>
            )}
          </div>

          <div className={styles.popupActions}>
            {showDismissOption && (
              <button
                type="button"
                className={`${ui.btn} ${ui.btnGhost}`}
                onClick={() => {
                  dismissPwaInstallPrompt();
                  onOpenChange(false);
                }}
              >
                Don&apos;t remind me
              </button>
            )}
            <Dialog.Close className={`${ui.btn} ${ui.btnPrimary}`}>Got it</Dialog.Close>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function PwaInstallSidebarCard({
  isNarrowViewport,
  onOpenGuide,
}: {
  isNarrowViewport: boolean;
  onOpenGuide: (target: PwaGuideTarget) => void;
}) {
  const pwa = usePwaInstall();

  if (!pwa.canShowProactivePrompt) return null;

  const copy = getPromptCopy(pwa.capability, isNarrowViewport || pwa.isIos);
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
          title="Not now (hide for 14 days)"
          aria-label="Dismiss install prompt"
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
          <span>{pwa.installing ? "Installing…" : copy.cta}</span>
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
  const pwa = usePwaInstall();

  if (!pwa.canShowProactivePrompt) return null;

  const copy = getPromptCopy(pwa.capability, true);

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
          {pwa.installing ? "Installing…" : copy.mobileCta}
        </button>
        <button
          type="button"
          className={styles.dismissBtn}
          title="Not now (hide for 14 days)"
          aria-label="Dismiss install banner"
          onClick={() => dismissPwaInstallPrompt()}
        >
          <X size={13} />
        </button>
      </div>
    </div>
  );
}

export function PwaInstallGeneralRow() {
  const pwa = usePwaInstall();
  const [guideTarget, setGuideTarget] = useState<PwaGuideTarget | null>(null);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "muted"; text: string } | null>(null);

  async function handleNativeInstall() {
    setFeedback(null);
    const outcome = await triggerNativePwaInstall();
    if (outcome === "accepted") {
      setFeedback({
        kind: "ok",
        text: `${BRAND.name} has been installed. You can now launch it from your Dock, Taskbar, or Home Screen.`,
      });
    } else if (outcome === "dismissed") {
      setFeedback({
        kind: "muted",
        text: "Installation was cancelled. You can install anytime from your browser address bar or menu.",
      });
    }
  }

  return (
    <div className={generalStyles.rowStack}>
      <div className={generalStyles.rowTop}>
        <div className={generalStyles.rowCopy}>
          <div className={ui.row} style={{ gap: 7 }}>
            <MonitorDown size={14} color="var(--text-muted)" />
            <strong className={generalStyles.rowTitle}>Desktop &amp; mobile app (PWA)</strong>
            {pwa.capability === "installed" && (
              <span className={ui.badge} data-tone="review">
                Installed
              </span>
            )}
          </div>
          <span className={generalStyles.rowDesc}>
            Install {BRAND.name} as a standalone app with an integrated desktop titlebar, app
            badges, and direct launch from your Dock, Taskbar, or Home Screen.
          </span>
        </div>

        <div className={ui.row} style={{ gap: 8, flexWrap: "wrap" }}>
          {pwa.capability === "installed" ? (
            <span className={ui.badge} data-tone="review">
              <Check size={12} /> Standalone
            </span>
          ) : pwa.capability === "native" ? (
            <button
              type="button"
              className={`${ui.btn} ${ui.btnPrimary}`}
              disabled={pwa.installing}
              onClick={() => void handleNativeInstall()}
            >
              <Download size={13} />
              {pwa.installing ? "Installing…" : "Install app"}
            </button>
          ) : pwa.capability === "safari-ios" || pwa.capability === "safari-macos" ? (
            <button
              type="button"
              className={ui.btn}
              onClick={() =>
                setGuideTarget(pwa.capability === "safari-ios" ? "safari-ios" : "safari-macos")
              }
            >
              <Share size={13} />
              {pwa.capability === "safari-ios" ? "Show steps" : "How to add"}
            </button>
          ) : pwa.capability === "insecure" ? (
            <button type="button" className={ui.btn} disabled>
              Requires HTTPS
            </button>
          ) : null}
        </div>
      </div>

      {pwa.capability === "installed" && (
        <span className={generalStyles.noticeLine} data-kind="ok">
          {pwa.isWindowControlsOverlay
            ? "Running as an installed standalone app with Window Controls Overlay enabled."
            : pwa.supportsWindowControlsOverlay && !pwa.isIos
              ? "Running as an installed standalone app. Click the ⌃ arrow in the top-right titlebar once to hide the browser titlebar."
              : "Running as an installed standalone app."}
        </span>
      )}

      {pwa.capability === "insecure" && (
        <span className={generalStyles.noticeLine} data-kind="warn">
          Installing {BRAND.name} as a PWA requires HTTPS (such as Tailscale Serve or Cloudflare
          Tunnel) or localhost.
        </span>
      )}

      {pwa.capability === "unsupported" && (
        <span className={generalStyles.noticeLine} data-kind="muted">
          To install as a standalone app, open {BRAND.name} in Chrome, Edge, or Safari — or look for
          the install icon in your browser&apos;s address bar.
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

/**
 * Subtle one-time floating tip shown only in desktop Chromium standalone PWAs
 * where Window Controls Overlay is supported but not yet collapsed via the
 * browser's top-right `⌃` chevron. Automatically disappears once clicked.
 */
export function PwaWcoTitlebarHint() {
  const pwa = usePwaInstall();

  if (!pwa.canShowWcoHint) return null;

  return (
    <div className={styles.wcoHintPill} role="status" aria-live="polite">
      <span className={styles.wcoHintBadge} aria-hidden="true">
        <ChevronUp size={12.5} />
      </span>
      <span className={styles.wcoHintText}>
        Click <strong>⌃</strong> in the titlebar above once to hide it
      </span>
      <button
        type="button"
        className={styles.dismissBtn}
        title="Dismiss tip"
        aria-label="Dismiss titlebar tip"
        onClick={() => dismissPwaWcoHint()}
      >
        <X size={12} />
      </button>
    </div>
  );
}
