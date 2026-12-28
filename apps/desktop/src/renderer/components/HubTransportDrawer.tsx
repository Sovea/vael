import { useT } from "@vael/i18n/react";
import { LogIn, LogOut, Plus, Shield, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import type { DesktopHubEntry, HubProbeResult } from "../../common/types.js";
import { DesktopSelect } from "./DesktopControls.js";

type ProxyAuthPreset = "interactive" | "cf_service_token" | "basic" | "custom";

interface CustomHeaderRow {
  readonly id: number;
  readonly name: string;
  readonly value: string;
}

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
  const { t, rich } = useT();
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

  const authPresetOptions = useMemo(
    () =>
      [
        {
          value: "interactive",
          label: t("desktop.transport.preset.interactive.label"),
          meta: t("desktop.transport.preset.interactive.meta"),
        },
        {
          value: "cf_service_token",
          label: t("desktop.transport.preset.cfServiceToken.label"),
          meta: t("desktop.transport.preset.cfServiceToken.meta"),
        },
        {
          value: "basic",
          label: t("desktop.transport.preset.basic.label"),
          meta: t("desktop.transport.preset.basic.meta"),
        },
        {
          value: "custom",
          label: t("desktop.transport.preset.custom.label"),
          meta: t("desktop.transport.preset.custom.meta"),
        },
      ] as const,
    [t],
  );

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
              text: t("desktop.transport.error.cfTokenIncomplete"),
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
              text: t("desktop.transport.error.basicAuthIncomplete"),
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
          text: probe.appVersion
            ? t("desktop.transport.status.savedVerifiedWithVersion", {
                latencyMs: probe.latencyMs ?? 0,
                version: probe.appVersion,
              })
            : t("desktop.transport.status.savedVerified", {
                latencyMs: probe.latencyMs ?? 0,
              }),
        });
      } else if (probe?.authRequired) {
        setStatusNote({
          tone: "warn",
          text: probe.error ?? t("desktop.transport.status.savedAuthRequired"),
        });
      } else if (probe?.error) {
        setStatusNote({
          tone: "error",
          text: t("desktop.transport.status.savedProbeError", { error: probe.error }),
        });
      } else {
        setStatusNote({ tone: "ok", text: t("desktop.transport.status.saved") });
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
      setStatusNote({ tone: "ok", text: t("desktop.transport.status.headersRemoved") });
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
        text: t("desktop.transport.status.sessionCleared"),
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
          {t("desktop.transport.title")}
        </span>
        <span className="mono transport-scope-hint">
          {keychainAvailable
            ? t("desktop.transport.scopeKeychainReady", { url: hub.url })
            : t("desktop.transport.scopeKeychainUnavailable", { url: hub.url })}
        </span>
      </div>

      {storedNames.length > 0 && (
        <div className="notice row-between" data-tone="ok">
          <span>
            {rich(
              "desktop.transport.activeHeaders",
              { headers: storedNames.join(", ") },
              { mono: (children) => <span className="mono">{children}</span> },
            )}
          </span>
          <button
            type="button"
            className="btn btn-danger"
            disabled={busy}
            onClick={() => void handleClearHeaders()}
          >
            {t("desktop.transport.clearHeaders")}
          </button>
        </div>
      )}

      <div className="transport-field">
        <span className="transport-label">{t("desktop.transport.authModeLabel")}</span>
        <DesktopSelect
          ariaLabel={t("desktop.transport.authModeLabel")}
          placement="bottom"
          value={preset}
          options={authPresetOptions}
          onChange={(next) => setPreset(next as ProxyAuthPreset)}
          disabled={busy}
          className="v-select-grow"
        />
      </div>

      {preset === "interactive" && (
        <div className="muted">{t("desktop.transport.interactiveHint")}</div>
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
              placeholder={t("desktop.transport.keychainEncryptedPlaceholder")}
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
              {t("desktop.transport.basic.username")}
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
              {t("desktop.transport.basic.password")}
            </label>
            <input
              id={`basic-pass-${hub.id}`}
              className="input"
              type="password"
              placeholder={t("desktop.transport.keychainEncryptedPlaceholder")}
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
                placeholder={t("desktop.transport.custom.headerNamePlaceholder")}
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
                placeholder={t("desktop.transport.custom.headerValuePlaceholder")}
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
                  aria-label={t("desktop.transport.custom.removeRowAria")}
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
              {t("desktop.transport.custom.addHeader")}
            </button>
          </div>
        </div>
      )}

      <div className="transport-field">
        <label className="transport-label" htmlFor={`node-url-${hub.id}`}>
          {t("desktop.transport.nodeUrl.label")}
        </label>
        <input
          id={`node-url-${hub.id}`}
          className="input mono"
          type="text"
          placeholder={t("desktop.transport.nodeUrl.placeholder", { url: hub.url })}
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
            {t("desktop.transport.actions.signInWindow")}
          </button>
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => void handleClearBrowserSession()}
          >
            <LogOut size={12} />
            {t("desktop.transport.actions.clearSession")}
          </button>
        </div>
        <div className="row">
          <button type="button" className="btn" disabled={busy} onClick={onClose}>
            {t("common.actions.close")}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy}
            onClick={() => void handleSave()}
          >
            {busy
              ? t("desktop.transport.actions.verifying")
              : t("desktop.transport.actions.saveAndTest")}
          </button>
        </div>
      </div>
    </div>
  );
}
