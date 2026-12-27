import { BRAND, defaultHubUrl } from "@vael/shared";
import { Check, ChevronRight, Copy, Eye, EyeOff, Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { isCoarsePointerDevice } from "../lib/input-device.js";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/auth-gate.module.css";
import ui from "../styles/ui.module.css";
import { ThemeMenuTrigger, VaelBrandMark } from "./ThemeControls.js";

export function HubAuthGate() {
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
      setError(res.error ?? "Token rejected by hub.");
    }
    setSubmitting(false);
  }

  async function copyCommand(which: "cat" | "cli", value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedCmd(which);
      window.setTimeout(() => setCopiedCmd(null), 1800);
    } catch {
      // Ignore clipboard failure
    }
  }

  const tone = verified ? "verified" : isMismatch ? "mismatch" : "required";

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
                {isMismatch ? "Saved token rejected" : "Connect to remote hub"}
              </h1>
              <p className={styles.lead}>
                {isMismatch
                  ? `The token stored in this browser does not match this ${BRAND.name} hub. Paste the current bearer token from the server to reconnect.`
                  : "This hub is bound to a non-loopback address and requires a bearer token. The token stays in this browser only and is never placed in URLs."}
              </p>
            </div>

            <form className={styles.form} onSubmit={handleSubmit}>
              <label htmlFor="vael-hub-token-input" className={styles.fieldLabel}>
                Bearer token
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
                  aria-label={revealed ? "Hide token" : "Show token"}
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
                      <Check size={14} /> Connected
                    </>
                  ) : submitting ? (
                    <>
                      <Loader2 size={14} className={styles.spinIcon} /> Verifying...
                    </>
                  ) : (
                    "Verify and connect"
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
                    Clear saved token
                  </button>
                )}
              </div>
            </form>
          </section>

          <section className={styles.guide}>
            <h2 className={styles.guideTitle}>Where to find the token</h2>
            <p className={styles.guideText}>
              On the machine running <span className={styles.inlineCode}>{BRAND.daemonBin}</span>,
              read the generated token file or run the CLI helper:
            </p>
            <div className={styles.cmdRow}>
              <pre className={styles.cmdCode}>{catCmd}</pre>
              <button
                type="button"
                className={`${ui.btn} ${styles.copyBtn}`}
                onClick={() => void copyCommand("cat", catCmd)}
              >
                {copiedCmd === "cat" ? <Check size={13} /> : <Copy size={13} />}
                {copiedCmd === "cat" ? "Copied" : "Copy"}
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
                {copiedCmd === "cli" ? "Copied" : "Copy"}
              </button>
            </div>
            <p className={styles.guideText}>
              You can also check the <span className={styles.inlineCode}>{BRAND.daemonBin}</span>{" "}
              startup log for{" "}
              <span className={styles.inlineCode}>[{BRAND.daemonBin} security]</span>.
            </p>

            <details className={styles.disclosure}>
              <summary className={styles.disclosureSummary}>
                <ChevronRight size={14} className={styles.disclosureChevron} aria-hidden="true" />
                <span>
                  Started with {BRAND.envPrefix}AUTH_TOKEN, --token, or a custom data directory?
                </span>
              </summary>
              <div className={styles.disclosureBody}>
                <span>
                  When <span className={styles.inlineCode}>{BRAND.envPrefix}AUTH_TOKEN</span> or{" "}
                  <span className={styles.inlineCode}>--token</span> was passed on startup, paste
                  that exact value above.
                </span>
                <span>
                  If you used <span className={styles.inlineCode}>--data-dir &lt;path&gt;</span>,
                  the generated file is stored at{" "}
                  <span className={styles.inlineCode}>&lt;path&gt;/auth.token</span>.
                </span>
                <span>
                  Once signed in, pair remote execution machines directly from{" "}
                  <span className={styles.inlineCode}>Settings → Machines</span> using a one-time
                  pairing code (no hub master token needed).
                </span>
              </div>
            </details>
          </section>
        </div>
      </main>
    </div>
  );
}
