import { BRAND } from "@vael/shared";
import { BrowserWindow } from "electron";
import type { AuthenticateHubResult, DesktopHubEntry, HubProbeResult } from "../../common/types.js";
import {
  extractOrigin,
  isAllowedExternalNavigationUrl,
  sanitizeAuthUserAgent,
} from "../../common/utils/window.js";

export interface OpenHubAuthWindowOptions {
  readonly hub: DesktopHubEntry;
  readonly partition: string;
  readonly parent?: BrowserWindow | null;
  readonly probeHub: (url: string, hubId?: string) => Promise<HubProbeResult>;
}

export { sanitizeAuthUserAgent };

function isSameHostOrigin(baseUrl: string, candidateUrl: string): boolean {
  try {
    const base = new URL(baseUrl);
    const cand = new URL(candidateUrl);
    if (cand.protocol !== "http:" && cand.protocol !== "https:") return false;
    return base.hostname.toLowerCase() === cand.hostname.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * Opens an isolated, completely unprivileged authentication modal window (`preload: undefined`,
 * zero IPC, zero Mirel access) sharing the Hub's persistent session partition (`persist:vael-hub-<id>`).
 *
 * Vendor-agnostic completion invariant:
 * - Allows arbitrary SSO/OAuth/WAF/Turnstile redirects and OAuth child popups within the same
 *   unprivileged partition so cookies (`CF_Authorization`, Authelia, Authentik, `cf_clearance`, etc.)
 *   land directly in the Hub's session.
 * - Whenever navigation finishes on the Hub's host, probes `/health` through the exact same session.
 * - As soon as `/health` returns a valid Vael JSON response (`probe.reachable === true`), closes the
 *   auth window automatically and resolves `{ authenticated: true, probe }`.
 */
export function openHubAuthWindow(
  options: OpenHubAuthWindowOptions,
): Promise<AuthenticateHubResult> {
  const { hub, partition, parent, probeHub } = options;

  return new Promise<AuthenticateHubResult>((resolve) => {
    let settled = false;
    let verifying = false;
    const childPopups = new Set<BrowserWindow>();

    const finish = (result: AuthenticateHubResult) => {
      if (settled) return;
      settled = true;
      for (const popup of childPopups) {
        if (!popup.isDestroyed()) {
          popup.close();
        }
      }
      childPopups.clear();
      if (!authWin.isDestroyed()) {
        authWin.close();
      }
      resolve(result);
    };

    const authWin = new BrowserWindow({
      title: `Sign in — ${hub.label} (${BRAND.name})`,
      width: 540,
      height: 700,
      minWidth: 420,
      minHeight: 520,
      parent: parent && !parent.isDestroyed() ? parent : undefined,
      modal: Boolean(parent && !parent.isDestroyed() && process.platform === "darwin"),
      show: false,
      autoHideMenuBar: true,
      backgroundColor: "#0e0f14",
      webPreferences: {
        // Strictly unprivileged: NO preload script, NO Node integration, NO IPC bridge.
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        partition,
      },
    });

    const cleanUa = sanitizeAuthUserAgent(authWin.webContents.getUserAgent());
    authWin.webContents.setUserAgent(cleanUa);

    // Allow IdP OAuth popups (e.g. GitHub / Google / Microsoft sign-in popups) inside the same
    // isolated, unprivileged partition so `window.opener` callbacks complete cleanly.
    authWin.webContents.setWindowOpenHandler(({ url }) => {
      if (!isAllowedExternalNavigationUrl(url) || url.startsWith("mailto:")) {
        return { action: "deny" };
      }
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          width: 520,
          height: 660,
          autoHideMenuBar: true,
          backgroundColor: "#0e0f14",
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            partition,
          },
        },
      };
    });

    authWin.webContents.on("did-create-window", (childWin) => {
      childPopups.add(childWin);
      childWin.webContents.setUserAgent(cleanUa);
      childWin.once("closed", () => {
        childPopups.delete(childWin);
      });
    });

    const verifyInvariant = async (currentUrl: string) => {
      if (settled || verifying) return;
      if (!isSameHostOrigin(hub.url, currentUrl)) return;

      // Skip Cloudflare Access intermediate callback path before cookie redirect finishes.
      try {
        const parsed = new URL(currentUrl);
        if (parsed.pathname.startsWith("/cdn-cgi/access/")) return;
      } catch {
        return;
      }

      verifying = true;
      try {
        const targetOrigin = extractOrigin(currentUrl) ?? hub.url;
        const probe = await probeHub(targetOrigin, hub.id);
        if (probe.reachable) {
          finish({ authenticated: true, probe });
        }
      } catch {
        // Keep window open until auth finishes or user cancels
      } finally {
        verifying = false;
      }
    };

    authWin.webContents.on("did-finish-load", () => {
      void verifyInvariant(authWin.webContents.getURL());
    });

    authWin.webContents.on("did-navigate", (_event, url) => {
      void verifyInvariant(url);
    });

    authWin.once("ready-to-show", () => {
      if (!authWin.isDestroyed()) {
        authWin.show();
        authWin.focus();
      }
    });

    authWin.once("closed", () => {
      finish({ authenticated: false });
    });

    void authWin.loadURL(hub.url).catch(() => {
      // Errors during aborted redirects (e.g. ERR_ABORTED from 302) are normal during SSO flows.
    });
  });
}
