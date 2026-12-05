import { Dialog } from "@base-ui/react/dialog";
import { Switch } from "@base-ui/react/switch";
import type { AgentCatalogEntry } from "@vael/shared";
import { Check, Download, KeyRound, Radar, RefreshCw, Settings2 } from "lucide-react";
import { useState } from "react";
import { getSavedAuthToken, setSavedAuthToken, vaelApi } from "../api/client.js";
import { useVaelStore } from "../store/vael-store.js";
import layout from "../styles/layout.module.css";
import ui from "../styles/ui.module.css";

function AgentConfigDialog({
  agent,
  open,
  onOpenChange,
}: {
  agent: AgentCatalogEntry | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const refreshAgents = useVaelStore((s) => s.refreshAgents);
  const [enabled, setEnabled] = useState(agent?.enabled ?? true);
  const [defaultModel, setDefaultModel] = useState(agent?.defaultModel ?? "");
  const [commandOverride, setCommandOverride] = useState(agent?.commandOverride ?? "");
  const [argsText, setArgsText] = useState(agent?.argsOverride?.join(" ") ?? "");
  const [envKey, setEnvKey] = useState("");
  const [envVal, setEnvVal] = useState("");
  const [saving, setSaving] = useState(false);

  if (!agent) return null;

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (!agent) return;
    setSaving(true);
    try {
      const envVars: Record<string, string> = {};
      if (envKey.trim()) {
        envVars[envKey.trim()] = envVal;
      }
      await vaelApi.configureAgent(agent.id, {
        enabled,
        defaultModel: defaultModel.trim() || null,
        commandOverride: commandOverride.trim() || null,
        argsOverride: argsText.trim() ? argsText.trim().split(/\s+/) : null,
        envVars: Object.keys(envVars).length > 0 ? envVars : undefined,
      });
      await refreshAgents(false);
      setEnvKey("");
      setEnvVal("");
      onOpenChange(false);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Backdrop className={ui.dialogBackdrop} />
        <Dialog.Popup className={ui.dialogPopup}>
          <Dialog.Title className={ui.dialogTitle}>
            Configure {agent.name} ({agent.id})
          </Dialog.Title>
          <Dialog.Description className={ui.dialogDesc}>
            Overrides and API keys are stored strictly on the control plane/host and never written
            into task .env.task files.
          </Dialog.Description>

          <form onSubmit={handleSave} style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            <div className={ui.rowBetween}>
              <span className={ui.fieldLabel}>Enabled for Task Delegation</span>
              <Switch.Root className={ui.switchRoot} checked={enabled} onCheckedChange={setEnabled}>
                <Switch.Thumb className={ui.switchThumb} />
              </Switch.Root>
            </div>

            <label className={ui.field}>
              <span className={ui.fieldLabel}>Default Model</span>
              <input
                className={ui.input}
                value={defaultModel}
                onChange={(e) => setDefaultModel(e.target.value)}
                placeholder="e.g. claude-opus-4-6 / gpt-5.3-codex"
              />
            </label>

            <label className={ui.field}>
              <span className={ui.fieldLabel}>Command Override (optional absolute path)</span>
              <input
                className={ui.input}
                value={commandOverride}
                onChange={(e) => setCommandOverride(e.target.value)}
                placeholder="Leave blank to use ACP Registry distribution"
              />
            </label>

            <label className={ui.field}>
              <span className={ui.fieldLabel}>Args Override (space-separated)</span>
              <input
                className={ui.input}
                value={argsText}
                onChange={(e) => setArgsText(e.target.value)}
                placeholder="--acp"
              />
            </label>

            <div className={ui.card} style={{ padding: 12 }}>
              <div className={ui.row}>
                <KeyRound size={13} />
                <span className={ui.fieldLabel}>
                  Host-Only Env Secret (configured keys:{" "}
                  {agent.envKeys.length > 0 ? agent.envKeys.join(", ") : "none"})
                </span>
              </div>
              <div className={ui.grid2}>
                <input
                  className={ui.input}
                  placeholder="KEY (e.g. ANTHROPIC_API_KEY)"
                  value={envKey}
                  onChange={(e) => setEnvKey(e.target.value)}
                />
                <input
                  className={ui.input}
                  type="password"
                  placeholder="Secret value (empty deletes key)"
                  value={envVal}
                  onChange={(e) => setEnvVal(e.target.value)}
                />
              </div>
            </div>

            <div className={ui.dialogActions}>
              <Dialog.Close className={ui.btn}>Cancel</Dialog.Close>
              <button type="submit" className={`${ui.btn} ${ui.btnPrimary}`} disabled={saving}>
                {saving ? "Saving..." : "Save Config"}
              </button>
            </div>
          </form>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function AgentsView() {
  const settings = useVaelStore((s) => s.settings);
  const agents = useVaelStore((s) => s.agents);
  const probeResults = useVaelStore((s) => s.probeResults);
  const refreshAgents = useVaelStore((s) => s.refreshAgents);
  const probeAgent = useVaelStore((s) => s.probeAgent);
  const installAgent = useVaelStore((s) => s.installAgent);
  const bootstrap = useVaelStore((s) => s.bootstrap);

  const [leadAgent, setLeadAgent] = useState(settings.defaultLeadAgentId);
  const [leadModel, setLeadModel] = useState(settings.defaultLeadModel);
  const [authToken, setAuthToken] = useState(getSavedAuthToken());
  const [savingDefaults, setSavingDefaults] = useState(false);

  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<"all" | "ready" | "binary">("all");
  const [refreshing, setRefreshing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editingAgent, setEditingAgent] = useState<AgentCatalogEntry | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const filtered = agents.filter((a) => {
    if (filter === "ready" && !a.installed) return false;
    if (filter === "binary" && !a.distributionKinds.includes("binary")) return false;
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return (
      a.id.toLowerCase().includes(q) ||
      a.name.toLowerCase().includes(q) ||
      a.description.toLowerCase().includes(q)
    );
  });

  async function saveGlobalDefaults(e: React.FormEvent) {
    e.preventDefault();
    setSavingDefaults(true);
    try {
      setSavedAuthToken(authToken);
      await vaelApi.updateSettings({
        defaultLeadAgentId: leadAgent,
        defaultLeadModel: leadModel,
      });
      await bootstrap();
      setNotice("Global lead defaults & hub auth saved.");
    } finally {
      setSavingDefaults(false);
    }
  }

  async function handleRefreshRegistry() {
    setRefreshing(true);
    try {
      await refreshAgents(true);
      setNotice("Refreshed official ACP Registry catalog.");
    } finally {
      setRefreshing(false);
    }
  }

  async function handleInstall(agentId: string) {
    setBusyId(agentId);
    setNotice(null);
    try {
      await installAgent(agentId);
      setNotice(`Installed verified binary for ${agentId}.`);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleProbe(agentId: string) {
    setBusyId(agentId);
    try {
      await probeAgent(agentId);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className={layout.fullPage}>
      <div className={ui.rowBetween}>
        <div>
          <h2 style={{ margin: 0, fontSize: 18, fontWeight: 650 }}>ACP Agents & Providers</h2>
          <p style={{ margin: "4px 0 0", color: "var(--text-secondary)", fontSize: 12.5 }}>
            Powered by the official ACP Registry ({agents.length} agents). Install binaries, probe
            ACP handshakes, and configure node-level overrides directly from any client.
          </p>
        </div>
        <button
          type="button"
          className={ui.btn}
          disabled={refreshing}
          onClick={() => void handleRefreshRegistry()}
        >
          <RefreshCw size={14} /> {refreshing ? "Refreshing..." : "Refresh Registry"}
        </button>
      </div>

      {notice && (
        <div className={ui.card} style={{ padding: "10px 14px", borderColor: "var(--accent)" }}>
          <span style={{ fontSize: 12.5 }}>{notice}</span>
        </div>
      )}

      {/* Global Defaults & Hub Connection Auth */}
      <form className={ui.card} onSubmit={saveGlobalDefaults}>
        <strong>Global Orchestrator Defaults & Hub Auth</strong>
        <div className={ui.grid2}>
          <label className={ui.field}>
            <span className={ui.fieldLabel}>Default Lead ACP Agent</span>
            <select
              className={ui.select}
              value={leadAgent}
              onChange={(e) => setLeadAgent(e.target.value)}
            >
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} ({a.id})
                </option>
              ))}
            </select>
          </label>
          <label className={ui.field}>
            <span className={ui.fieldLabel}>Default Lead Model</span>
            <input
              className={ui.input}
              value={leadModel}
              onChange={(e) => setLeadModel(e.target.value)}
            />
          </label>
        </div>
        <label className={ui.field}>
          <span className={ui.fieldLabel}>Hub Bearer Token (optional, for remote VPS vaeld)</span>
          <input
            className={ui.input}
            type="password"
            value={authToken}
            onChange={(e) => setAuthToken(e.target.value)}
            placeholder="Leave empty for localhost without token"
          />
        </label>
        <div className={ui.dialogActions}>
          <button type="submit" className={`${ui.btn} ${ui.btnPrimary}`} disabled={savingDefaults}>
            <Check size={14} /> {savingDefaults ? "Saving..." : "Save Defaults"}
          </button>
        </div>
      </form>

      {/* Filter & Search Bar */}
      <div className={ui.rowBetween}>
        <input
          className={ui.input}
          style={{ maxWidth: 340 }}
          placeholder="Search ACP agents (claude-acp, codex-acp, gemini, opencode...)"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <div className={ui.row}>
          {(["all", "ready", "binary"] as const).map((f) => (
            <button
              key={f}
              type="button"
              className={`${ui.btn} ${filter === f ? ui.btnPrimary : ""}`}
              onClick={() => setFilter(f)}
            >
              {f === "all" ? `All (${agents.length})` : f === "ready" ? "Ready" : "Native Binary"}
            </button>
          ))}
        </div>
      </div>

      {/* Agent Cards */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fill, minmax(320px, 1fr))",
          gap: 10,
        }}
      >
        {filtered.map((agent) => {
          const probe = probeResults[agent.id];
          const hasBinary = agent.distributionKinds.includes("binary");
          return (
            <div key={agent.id} className={ui.card} style={{ padding: 14, gap: 10 }}>
              <div className={ui.rowBetween}>
                <div>
                  <div className={ui.row}>
                    <strong>{agent.name}</strong>
                    <span className={ui.monoChip}>v{agent.version}</span>
                  </div>
                  <div
                    className="mono"
                    style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 2 }}
                  >
                    {agent.id} · {agent.distributionKinds.join(", ")}
                  </div>
                </div>
                <span className={ui.badge} data-tone={agent.installed ? "review" : "closed"}>
                  {agent.installed ? "ready" : "not installed"}
                </span>
              </div>

              <div style={{ fontSize: 12, color: "var(--text-secondary)", minHeight: 32 }}>
                {agent.description || "ACP-compatible coding agent."}
              </div>

              {probe && (
                <div className={ui.monoChip} style={{ whiteSpace: "normal", lineHeight: 1.4 }}>
                  probe: <strong>{probe.status}</strong>
                  {probe.protocolVersion ? ` · ACP ${probe.protocolVersion}` : ""}
                  {probe.authMethods.length > 0
                    ? ` · auth: ${probe.authMethods.map((m) => m.name).join(", ")}`
                    : ""}
                  {probe.error ? ` · ${probe.error}` : ""}
                </div>
              )}

              <div className={ui.rowBetween} style={{ marginTop: "auto" }}>
                <div className={ui.row}>
                  {hasBinary && !agent.installPath && (
                    <button
                      type="button"
                      className={ui.btn}
                      disabled={busyId === agent.id}
                      onClick={() => void handleInstall(agent.id)}
                    >
                      <Download size={13} /> {busyId === agent.id ? "Installing..." : "Install"}
                    </button>
                  )}
                  <button
                    type="button"
                    className={ui.btn}
                    disabled={busyId === agent.id}
                    onClick={() => void handleProbe(agent.id)}
                  >
                    <Radar size={13} /> Probe
                  </button>
                </div>
                <button type="button" className={ui.btn} onClick={() => setEditingAgent(agent)}>
                  <Settings2 size={13} /> Configure
                </button>
              </div>
            </div>
          );
        })}
      </div>

      <AgentConfigDialog
        key={editingAgent?.id ?? "none"}
        agent={editingAgent}
        open={editingAgent !== null}
        onOpenChange={(open) => {
          if (!open) setEditingAgent(null);
        }}
      />
    </div>
  );
}
