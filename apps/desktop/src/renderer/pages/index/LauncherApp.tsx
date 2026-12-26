import { ArrowRight, Globe, Laptop, Plus, RefreshCw, Trash2 } from "lucide-react";
import { type FormEvent, useState } from "react";
import type { HubProbeResult } from "../../../common/types.js";
import {
  getDesktopAdminApi,
  useDesktopHubs,
  useDesktopPrefs,
  useDesktopRuntime,
} from "../../stores/desktop-stores.js";

function AstralVeilMark() {
  return (
    <svg width="16" height="16" viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <rect width="64" height="64" rx="16" fill="#171824" />
      <path d="M16 18L30 48L24 48L10 18Z" fill="#E8E9FF" />
      <path d="M48 18L34 48L40 48L54 18Z" fill="#8287F7" />
    </svg>
  );
}

export function LauncherApp() {
  const adminApi = getDesktopAdminApi();
  const hubsState = useDesktopHubs();
  const runtimeState = useDesktopRuntime();
  const prefsState = useDesktopPrefs();

  const [hubUrlInput, setHubUrlInput] = useState("");
  const [hubLabelInput, setHubLabelInput] = useState("");
  const [probePreview, setProbePreview] = useState<HubProbeResult | null>(null);
  const [formBusy, setFormBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [connectingHubId, setConnectingHubId] = useState<string | null>(null);

  const localHub = hubsState.hubs.find((h) => h.kind === "local");
  const remoteHubs = hubsState.hubs.filter((h) => h.kind !== "local");

  const handleProbeLocal = async () => {
    if (!adminApi) return;
    setFormError(null);
    await adminApi.probeLocalHub();
  };

  const handleConnectHub = async (hubId: string) => {
    if (!adminApi) return;
    setFormError(null);
    setConnectingHubId(hubId);
    try {
      await adminApi.connectHub(hubId);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setConnectingHubId(null);
    }
  };

  const handleProbeRemote = async () => {
    if (!adminApi || !hubUrlInput.trim()) return;
    setFormBusy(true);
    setFormError(null);
    try {
      const result = await adminApi.probeHub(hubUrlInput.trim());
      setProbePreview(result);
      if (!result.reachable && result.error) {
        setFormError(result.error);
      }
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setFormBusy(false);
    }
  };

  const handleAddAndConnect = async (event: FormEvent) => {
    event.preventDefault();
    if (!adminApi || !hubUrlInput.trim()) return;
    setFormBusy(true);
    setFormError(null);
    try {
      const added = await adminApi.addHub({
        label: hubLabelInput.trim(),
        url: hubUrlInput.trim(),
        kind: "remote",
      });
      setHubUrlInput("");
      setHubLabelInput("");
      setProbePreview(null);
      await adminApi.connectHub(added.id);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setFormBusy(false);
    }
  };

  const handleRemoveHub = async (hubId: string) => {
    if (!adminApi) return;
    setFormError(null);
    try {
      await adminApi.removeHub(hubId);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="launcher-shell">
      <header className="launcher-titlebar" data-platform={adminApi?.platform ?? "unknown"}>
        <div className="launcher-brand">
          <AstralVeilMark />
          <span>{adminApi?.brandName ?? "Vael"} Desktop</span>
        </div>
        <span className="launcher-meta">
          v{adminApi?.appVersion ?? "0.1.0"} · {adminApi?.platform ?? "browser"}
        </span>
      </header>

      <main className="launcher-main">
        <div className="launcher-header">
          <h1>Connect to a Hub</h1>
          <p>
            Attach to a local Vael daemon on this machine or connect to a remote Hub across your
            LAN, Tailscale, or VPS.
          </p>
        </div>

        <section className="panel">
          <div className="panel-header">
            <div className="panel-title">
              <Laptop size={15} />
              <span>This Machine (Local Hub)</span>
              <span className="status-dot" data-status={runtimeState.localHubStatus} />
            </div>
            <div className="row">
              <button
                type="button"
                className="btn"
                disabled={!adminApi || runtimeState.localHubStatus === "probing"}
                onClick={() => void handleProbeLocal()}
              >
                <RefreshCw size={13} />
                {runtimeState.localHubStatus === "probing" ? "Checking…" : "Re-check"}
              </button>
              {localHub && (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={
                    !adminApi ||
                    runtimeState.localHubStatus !== "attached" ||
                    connectingHubId === localHub.id
                  }
                  onClick={() => void handleConnectHub(localHub.id)}
                >
                  Open Local Hub
                  <ArrowRight size={13} />
                </button>
              )}
            </div>
          </div>

          {runtimeState.localHubStatus === "attached" ? (
            <div className="notice" data-tone="ok">
              Attached to <span className="mono">{runtimeState.localHubUrl}</span>
              {runtimeState.localHubVersion ? ` · v${runtimeState.localHubVersion}` : ""}
              {runtimeState.localHubMode ? ` · ${runtimeState.localHubMode}` : ""}
              {runtimeState.localNodeId ? ` · ${runtimeState.localNodeId}` : ""}
            </div>
          ) : (
            <div className="muted">
              No local daemon detected on <span className="mono">{runtimeState.localHubUrl}</span>.
              Start one with <span className="mono">vael up</span> and click Re-check (built-in
              one-click sidecar startup arrives in Phase 2).
            </div>
          )}
        </section>

        <section className="panel">
          <div className="panel-header">
            <div className="panel-title">
              <Globe size={15} />
              <span>Remote Hubs</span>
            </div>
          </div>

          <form className="input-row" onSubmit={(e) => void handleAddAndConnect(e)}>
            <input
              className="input"
              type="text"
              placeholder="https://mac-mini.ts.net or http://192.168.1.20:7420"
              value={hubUrlInput}
              onChange={(e) => {
                setHubUrlInput(e.target.value);
                setProbePreview(null);
              }}
            />
            <input
              className="input"
              type="text"
              placeholder="Label (optional)"
              value={hubLabelInput}
              onChange={(e) => setHubLabelInput(e.target.value)}
            />
            <div className="row">
              <button
                type="button"
                className="btn"
                disabled={!adminApi || formBusy || !hubUrlInput.trim()}
                onClick={() => void handleProbeRemote()}
              >
                Probe
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={!adminApi || formBusy || !hubUrlInput.trim()}
              >
                <Plus size={13} />
                Connect
              </button>
            </div>
          </form>

          {probePreview?.reachable && (
            <div className="notice" data-tone="ok">
              Reachable ({probePreview.latencyMs ?? 0}ms)
              {probePreview.appVersion ? ` · v${probePreview.appVersion}` : ""}
              {probePreview.mode ? ` · ${probePreview.mode}` : ""}
            </div>
          )}

          {(formError || hubsState.lastError) && (
            <div className="notice" data-tone="error">
              {formError ?? hubsState.lastError}
            </div>
          )}

          {remoteHubs.length > 0 ? (
            <div className="hub-list">
              {remoteHubs.map((hub) => (
                <div className="hub-item" key={hub.id}>
                  <div className="hub-item-info">
                    <span className="hub-item-name">{hub.label}</span>
                    <span className="hub-item-url">
                      {hub.url}
                      {hub.lastVersion ? ` · v${hub.lastVersion}` : ""}
                    </span>
                  </div>
                  <div className="row">
                    <button
                      type="button"
                      className="btn btn-danger"
                      onClick={() => void handleRemoveHub(hub.id)}
                    >
                      <Trash2 size={13} />
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={connectingHubId === hub.id}
                      onClick={() => void handleConnectHub(hub.id)}
                    >
                      {connectingHubId === hub.id ? "Connecting…" : "Open"}
                      <ArrowRight size={13} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="muted">No remote Hubs saved yet.</div>
          )}
        </section>

        <section className="panel">
          <div className="panel-title">Desktop Behavior</div>
          <label className="pref-toggle">
            <span>Close window hides to system tray instead of quitting</span>
            <input
              type="checkbox"
              checked={prefsState.closeToTray}
              onChange={(e) => {
                void useDesktopPrefs.actions.updatePrefs({ closeToTray: e.target.checked });
              }}
            />
          </label>
          <label className="pref-toggle">
            <span>Keep background local services running when quitting desktop app</span>
            <input
              type="checkbox"
              checked={prefsState.keepLocalServiceOnQuit}
              onChange={(e) => {
                void useDesktopPrefs.actions.updatePrefs({
                  keepLocalServiceOnQuit: e.target.checked,
                });
              }}
            />
          </label>
        </section>
      </main>
    </div>
  );
}
