import { LogIn, LogOut, Plus, Shield, Trash2 } from "lucide-react";
import { useState } from "react";
import type { DesktopHubEntry, HubProbeResult } from "../../common/types.js";
import { DesktopSelect } from "./DesktopControls.js";

type ProxyAuthPreset = "interactive" | "cf_service_token" | "basic" | "custom";

interface CustomHeaderRow {
  readonly id: number;
  readonly name: string;
  readonly value: string;
}

const AUTH_PRESET_OPTIONS = [
  {
    value: "interactive",
    label: "Interactive sign-in (Browser / SSO)",
    meta: "Cloudflare Access, Authelia, Authentik, OAuth2-Proxy, WAF",
  },
  {
    value: "cf_service_token",
    label: "Cloudflare Access Service Token",
    meta: "CF-Access-Client-Id + CF-Access-Client-Secret",
  },
  {
    value: "basic",
    label: "HTTP Basic Auth",
    meta: "Nginx auth_basic, Caddy basic_auth, Traefik BasicAuth",
  },
  {
    value: "custom",
    label: "Custom HTTP Headers",
    meta: "Arbitrary gateway headers scoped to this Hub origin",
  },
] as const;

function detectInitialPreset(hub: DesktopHubEntry): ProxyAuthPreset {
  const names = (hub.proxyHeaderNames ?? []).map((n) => n.toLowerCase());
  if (names.length === 0) return "interactive";
  if (names.includes("cf-access-client-id") || names.includes("cf-access-client-secret")) {
    return "cf_service_token";
  }
  if (names.length === 1 && names[0] === "authorization") {
    return "basic";
  }
  return "custom";
}

function encodeBase64Utf8(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

export interface HubTransportDrawerProps {
  readonly hub: DesktopHubEntry;
  readonly keychainAvailable: boolean;
  readonly onSave: (input: {
    readonly nodeUrl: string | null;
    readonly proxyHeaders?: Record<string, string> | null;
  }) => Promise<HubProbeResult | null>;
  readonly onAuthenticate: () => Promise<void>;
  readonly onClearSession: () => Promise<void>;
  readonly onClose: () => void;
}

export function HubTransportDrawer({
  hub,
  keychainAvailable,
  onSave,
  onAuthenticate,
  onClearSession,
  onClose,
}: HubTransportDrawerProps) {
  const [preset, setPreset] = useState<ProxyAuthPreset>(() => detectInitialPreset(hub));
  const [cfClientId, setCfClientId] = useState("");
  const [cfClientSecret, setCfClientSecret] = useState("");
  const [basicUser, setBasicUser] = useState("");
  const [basicPass, setBasicPass] = useState("");
  const [customRows, setCustomRows] = useState<CustomHeaderRow[]>([{ id: 1, name: "", value: "" }]);
  const [nextRowId, setNextRowId] = useState(2);
  const [nodeUrlInput, setNodeUrlInput] = useState(hub.nodeUrl ?? "");
  const [busy, setBusy] = useState(false);
  const [statusNote, setStatusNote] = useState<{
    readonly tone: "ok" | "warn" | "error";
    readonly text: string;
  } | null>(null);

  const handleSave = async () => {
    setBusy(true);
    setStatusNote(null);
    try {
      let proxyHeaders: Record<string, string> | null | undefined;
      if (preset === "interactive") {
        // Only clear headers if explicitly switching back from stored headers or user clears below
        proxyHeaders = undefined;
      } else if (preset === "cf_service_token") {
        const id = cfClientId.trim();
        const secret = cfClientSecret.trim();
        if (id || secret) {
          if (!id || !secret) {
            setStatusNote({
              tone: "error",
              text: "Enter both CF-Access-Client-Id and CF-Access-Client-Secret.",
            });
            return;
          }
          proxyHeaders = {
            "CF-Access-Client-Id": id,
            "CF-Access-Client-Secret": secret,
          };
        }
      } else if (preset === "basic") {
        const user = basicUser.trim();
        if (user || basicPass) {
          if (!user || !basicPass) {
            setStatusNote({
              tone: "error",
              text: "Enter both username and password for HTTP Basic Auth.",
            });
            return;
          }
          proxyHeaders = {
            Authorization: `Basic ${encodeBase64Utf8(`${user}:${basicPass}`)}`,
          };
        }
      } else {
        const collected: Record<string, string> = {};
        for (const row of customRows) {
          const k = row.name.trim();
          const v = row.value.trim();
          if (k && v) {
            collected[k] = v;
          }
        }
        if (Object.keys(collected).length > 0) {
          proxyHeaders = collected;
        }
      }

      const probe = await onSave({
        nodeUrl: nodeUrlInput.trim() || null,
        proxyHeaders,
      });

      setCfClientId("");
      setCfClientSecret("");
      setBasicUser("");
      setBasicPass("");

      if (probe?.reachable) {
        setStatusNote({
          tone: "ok",
          text: `Saved and verified (${probe.latencyMs ?? 0}ms${probe.appVersion ? ` · v${probe.appVersion}` : ""}).`,
        });
      } else if (probe?.authRequired) {
        setStatusNote({
          tone: "warn",
          text: probe.error ?? "Saved, but Hub still requires authentication.",
        });
      } else if (probe?.error) {
        setStatusNote({ tone: "error", text: `Saved, but probe reported: ${probe.error}` });
      } else {
        setStatusNote({ tone: "ok", text: "Transport settings saved." });
      }
    } catch (err) {
      setStatusNote({
        tone: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  };

  const handleClearHeaders = async () => {
    setBusy(true);
    setStatusNote(null);
    try {
      await onSave({ nodeUrl: nodeUrlInput.trim() || null, proxyHeaders: null });
      setPreset("interactive");
      setStatusNote({ tone: "ok", text: "Removed stored proxy headers from OS Keychain." });
    } catch (err) {
      setStatusNote({
        tone: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  };

  const handleClearBrowserSession = async () => {
    setBusy(true);
    setStatusNote(null);
    try {
      await onClearSession();
      setStatusNote({
        tone: "ok",
        text: "Cleared isolated browser cookies and storage for this Hub.",
      });
    } catch (err) {
      setStatusNote({
        tone: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  };

  const storedNames = hub.proxyHeaderNames ?? [];

  return (
    <div className="transport-drawer">
      <div className="row-between">
        <span className="transport-drawer-title">
          <Shield size={13} />
          Proxy Auth &amp; Node Transport
        </span>
        <span className="mono transport-scope-hint">
          Scoped to {hub.url}/* · {keychainAvailable ? "OS Keychain" : "Keychain unavailable"}
        </span>
      </div>

      {storedNames.length > 0 && (
        <div className="notice row-between" data-tone="ok">
          <span>
            Active Keychain headers: <span className="mono">{storedNames.join(", ")}</span>
          </span>
          <button
            type="button"
            className="btn btn-danger"
            disabled={busy}
            onClick={() => void handleClearHeaders()}
          >
            Clear headers
          </button>
        </div>
      )}

      <div className="transport-field">
        <span className="transport-label">Gateway authentication mode</span>
        <DesktopSelect
          ariaLabel="Gateway authentication mode"
          placement="bottom"
          value={preset}
          options={AUTH_PRESET_OPTIONS}
          onChange={(next) => setPreset(next as ProxyAuthPreset)}
          disabled={busy}
          className="v-select-grow"
        />
      </div>

      {preset === "interactive" && (
        <div className="muted">
          Panel opens an isolated sign-in window (zero preload, zero IPC) sharing this Hub&apos;s
          dedicated session. Works with Cloudflare Access, Authelia, Authentik, OAuth2-Proxy, and
          WAF challenges.
        </div>
      )}

      {preset === "cf_service_token" && (
        <div className="transport-grid">
          <div className="transport-field">
            <label className="transport-label" htmlFor={`cf-id-${hub.id}`}>
              CF-Access-Client-Id
            </label>
            <input
              id={`cf-id-${hub.id}`}
              className="input mono"
              type="text"
              placeholder="xxxxxxxx.access"
              value={cfClientId}
              onChange={(e) => setCfClientId(e.target.value)}
            />
          </div>
          <div className="transport-field">
            <label className="transport-label" htmlFor={`cf-secret-${hub.id}`}>
              CF-Access-Client-Secret
            </label>
            <input
              id={`cf-secret-${hub.id}`}
              className="input mono"
              type="password"
              placeholder="Encrypted in OS Keychain"
              value={cfClientSecret}
              onChange={(e) => setCfClientSecret(e.target.value)}
            />
          </div>
        </div>
      )}

      {preset === "basic" && (
        <div className="transport-grid">
          <div className="transport-field">
            <label className="transport-label" htmlFor={`basic-user-${hub.id}`}>
              Username
            </label>
            <input
              id={`basic-user-${hub.id}`}
              className="input"
              type="text"
              placeholder="admin"
              value={basicUser}
              onChange={(e) => setBasicUser(e.target.value)}
            />
          </div>
          <div className="transport-field">
            <label className="transport-label" htmlFor={`basic-pass-${hub.id}`}>
              Password
            </label>
            <input
              id={`basic-pass-${hub.id}`}
              className="input"
              type="password"
              placeholder="Encrypted in OS Keychain"
              value={basicPass}
              onChange={(e) => setBasicPass(e.target.value)}
            />
          </div>
        </div>
      )}

      {preset === "custom" && (
        <div className="transport-custom-list">
          {customRows.map((row) => (
            <div className="transport-custom-row" key={row.id}>
              <input
                className="input mono"
                type="text"
                placeholder="Header name (e.g. X-Proxy-Secret)"
                value={row.name}
                onChange={(e) =>
                  setCustomRows((prev) =>
                    prev.map((r) => (r.id === row.id ? { ...r, name: e.target.value } : r)),
                  )
                }
              />
              <input
                className="input mono"
                type="password"
                placeholder="Header value"
                value={row.value}
                onChange={(e) =>
                  setCustomRows((prev) =>
                    prev.map((r) => (r.id === row.id ? { ...r, value: e.target.value } : r)),
                  )
                }
              />
              {customRows.length > 1 && (
                <button
                  type="button"
                  className="btn btn-icon btn-danger"
                  aria-label="Remove header row"
                  onClick={() => setCustomRows((prev) => prev.filter((r) => r.id !== row.id))}
                >
                  <Trash2 size={13} />
                </button>
              )}
            </div>
          ))}
          <div>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setCustomRows((prev) => [...prev, { id: nextRowId, name: "", value: "" }]);
                setNextRowId((n) => n + 1);
              }}
            >
              <Plus size={12} />
              Add header
            </button>
          </div>
        </div>
      )}

      <div className="transport-field">
        <label className="transport-label" htmlFor={`node-url-${hub.id}`}>
          Optional direct Node endpoint URL (for Mount as Node, e.g. Tailscale / LAN)
        </label>
        <input
          id={`node-url-${hub.id}`}
          className="input mono"
          type="text"
          placeholder={`Defaults to ${hub.url} — or e.g. http://100.x.y.z:7420`}
          value={nodeUrlInput}
          onChange={(e) => setNodeUrlInput(e.target.value)}
        />
      </div>

      {statusNote && (
        <div className="notice" data-tone={statusNote.tone}>
          {statusNote.text}
        </div>
      )}

      <div className="row-between">
        <div className="row">
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => void onAuthenticate()}
          >
            <LogIn size={12} />
            Sign-in window
          </button>
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => void handleClearBrowserSession()}
          >
            <LogOut size={12} />
            Clear session
          </button>
        </div>
        <div className="row">
          <button type="button" className="btn" disabled={busy} onClick={onClose}>
            Close
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            onClick={() => void handleSave()}
          >
            {busy ? "Verifying…" : "Save & Test"}
          </button>
        </div>
      </div>
    </div>
  );
}
