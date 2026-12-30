import { useT } from "@vael/i18n/react";
import { BRAND, defaultHubUrl } from "@vael/shared";
import { Check, ChevronRight, Copy, Eye, EyeOff, Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { copyTextToClipboard } from "../lib/clipboard.js";
import { isCoarsePointerDevice } from "../lib/input-device.js";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/auth-gate.module.css";
import ui from "../styles/ui.module.css";
import { ThemeMenuTrigger, VaelBrandMark } from "./ThemeControls.js";

export function HubAuthGate() {
  const { t, rich } = useT();
  const hubAuthStatus = useVaelStore((s) => s.hubAuthStatus);
  const theme = useVaelStore((s) => s.theme);
  const themePreference = useVaelStore((s) => s.themePreference);
  const systemTheme = useVaelStore((s) => s.systemTheme);
  const palettePreference = useVaelStore((s) => s.palettePreference);
  const setThemePreference = useVaelStore((s) => s.setThemePreference);
  const setPalettePreference = useVaelStore((s) => s.setPalettePreference);
  const verifyAndSaveHubToken = useVaelStore((s) => s.verifyAndSaveHubToken);
  const clearSavedHubToken = useVaelStore((s) => s.clearSavedHubToken);

  const [token, setToken] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [verified, setVerified] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedCmd, setCopiedCmd] = useState<"cat" | "cli" | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const isMismatch = hubAuthStatus === "mismatch";
  const origin = typeof window !== "undefined" ? window.location.origin : defaultHubUrl();
  const catCmd = `cat ~/${BRAND.dataDirName}/auth.token`;
  const cliCmd = `${BRAND.cli} daemon token`;

  useEffect(() => {
    if (!isCoarsePointerDevice()) {
      inputRef.current?.focus();
    }
  }, []);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    const res = await verifyAndSaveHubToken(token);
    if (res.ok) {
      setVerified(true);
    } else {
      setError(res.error ?? t("fleet.authGate.tokenRejected"));
    }
    setSubmitting(false);
  }

  async function copyCommand(which: "cat" | "cli", value: string) {
    const copied = await copyTextToClipboard(value);
    if (!copied) return;
    setCopiedCmd(which);
    window.setTimeout(() => setCopiedCmd(null), 1800);
  }

  const tone = verified ? "verified" : isMismatch ? "mismatch" : "required";
  const inlineCodeTags = {
    code: (children: React.ReactNode) => <span className={styles.inlineCode}>{children}</span>,
  };

  return (
    <div className={styles.page}>
      <header className={styles.topBar} data-titlebar-drag="true">
        <div className={styles.brand}>
          <VaelBrandMark size={22} className={styles.brandMark} />
          <span>{BRAND.name}</span>
        </div>
        <ThemeMenuTrigger
          preference={themePreference}
          systemTheme={systemTheme}
          onChange={setThemePreference}
          palettePreference={palettePreference}
          resolvedTheme={theme}
          onPaletteChange={setPalettePreference}
          triggerClassName={styles.themeBtn}
          side="bottom"
          align="end"
          showLabel
          iconSize={13}
        />
      </header>

      <main className={styles.stage}>
        <div className={styles.column}>
          <section className={styles.panel} data-tone={tone}>
            <div className={styles.header}>
              <div className={styles.originRow}>
                <span className={styles.statusDot} aria-hidden="true" />
                <span>{origin}</span>
              </div>
              <h1 className={styles.title}>
                {isMismatch ? t("fleet.authGate.titleMismatch") : t("fleet.authGate.titleRequired")}
              </h1>
              <p className={styles.lead}>
                {isMismatch ? t("fleet.authGate.leadMismatch") : t("fleet.authGate.leadRequired")}
              </p>
            </div>

            <form className={styles.form} onSubmit={handleSubmit}>
              <label htmlFor="vael-hub-token-input" className={styles.fieldLabel}>
                {t("fleet.authGate.bearerTokenLabel")}
              </label>
              <div className={styles.inputWrap}>
                <input
                  ref={inputRef}
                  id="vael-hub-token-input"
                  className={styles.tokenInput}
                  type="text"
                  data-masked={revealed ? "false" : "true"}
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  data-1p-ignore="true"
                  data-lpignore="true"
                  data-bwignore="true"
                  placeholder={`${BRAND.tokenPrefix}...`}
                  value={token}
                  onChange={(e) => {
                    setToken(e.target.value);
                    if (error) setError(null);
                  }}
                />
                <button
                  type="button"
                  className={styles.revealBtn}
                  aria-label={
                    revealed ? t("fleet.authGate.hideToken") : t("fleet.authGate.showToken")
                  }
                  onClick={() => setRevealed((v) => !v)}
                >
                  {revealed ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              </div>

              {error && (
                <p className={styles.errorText} role="alert">
                  {error}
                </p>
              )}

              <div className={styles.actions}>
                <button
                  type="submit"
                  className={`${ui.btn} ${ui.btnPrimary} ${styles.submitBtn}`}
                  data-loading={submitting ? "true" : undefined}
                  disabled={submitting || !token.trim()}
                >
                  {verified ? (
                    <>
                      <Check size={14} /> {t("fleet.authGate.connected")}
                    </>
                  ) : submitting ? (
                    <>
                      <Loader2 size={14} className={styles.spinIcon} />{" "}
                      {t("fleet.authGate.verifying")}
                    </>
                  ) : (
                    t("fleet.authGate.verifyAndConnect")
                  )}
                </button>

                {isMismatch && (
                  <button
                    type="button"
                    className={`${ui.btn} ${ui.btnGhost}`}
                    onClick={() => {
                      clearSavedHubToken();
                      setError(null);
                    }}
                  >
                    {t("fleet.authGate.clearSavedToken")}
                  </button>
                )}
              </div>
            </form>
          </section>

          <section className={styles.guide}>
            <h2 className={styles.guideTitle}>{t("fleet.authGate.guideTitle")}</h2>
            <p className={styles.guideText}>
              {rich("fleet.authGate.guideText", undefined, inlineCodeTags)}
            </p>
            <div className={styles.cmdRow}>
              <pre className={styles.cmdCode}>{catCmd}</pre>
              <button
                type="button"
                className={`${ui.btn} ${styles.copyBtn}`}
                onClick={() => void copyCommand("cat", catCmd)}
              >
                {copiedCmd === "cat" ? <Check size={13} /> : <Copy size={13} />}
                {copiedCmd === "cat" ? t("common.actions.copied") : t("common.actions.copy")}
              </button>
            </div>
            <div className={styles.cmdRow}>
              <pre className={styles.cmdCode}>{cliCmd}</pre>
              <button
                type="button"
                className={`${ui.btn} ${styles.copyBtn}`}
                onClick={() => void copyCommand("cli", cliCmd)}
              >
                {copiedCmd === "cli" ? <Check size={13} /> : <Copy size={13} />}
                {copiedCmd === "cli" ? t("common.actions.copied") : t("common.actions.copy")}
              </button>
            </div>
            <p className={styles.guideText}>
              {rich("fleet.authGate.guideLogHint", undefined, inlineCodeTags)}
            </p>

            <details className={styles.disclosure}>
              <summary className={styles.disclosureSummary}>
                <ChevronRight size={14} className={styles.disclosureChevron} aria-hidden="true" />
                <span>{t("fleet.authGate.disclosureSummary", { envPrefix: BRAND.envPrefix })}</span>
              </summary>
              <div className={styles.disclosureBody}>
                <span>
                  {rich(
                    "fleet.authGate.disclosureAuthToken",
                    { envPrefix: BRAND.envPrefix },
                    inlineCodeTags,
                  )}
                </span>
                <span>{rich("fleet.authGate.disclosureDataDir", undefined, inlineCodeTags)}</span>
                <span>{rich("fleet.authGate.disclosurePairing", undefined, inlineCodeTags)}</span>
              </div>
            </details>
          </section>
        </div>
      </main>
    </div>
  );
}
