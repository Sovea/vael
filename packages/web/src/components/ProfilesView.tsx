import { Switch } from "@base-ui/react/switch";
import type { AgentProfile, PermissionMode, RunRole } from "@vael/shared";
import { Check, Layers, Plus, Sparkles, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/providers.module.css";
import ui from "../styles/ui.module.css";
import { PermissionModeSegmented, VaelSelect } from "./Primitives.js";

interface ProfileDraft {
  id: string;
  isNew: boolean;
  name: string;
  description: string;
  role: RunRole;
  agentId: string;
  model: string;
  permissionMode: PermissionMode;
  readOnly: boolean;
  nodeTagsText: string;
  instructions: string;
  enabled: boolean;
}

const STARTER_TEMPLATES: Array<{
  id: string;
  name: string;
  role: RunRole;
  readOnly: boolean;
  permissionMode: PermissionMode;
  description: string;
  instructions: string;
}> = [
  {
    id: "sidekick",
    name: "Sidekick Implementer",
    role: "worker",
    readOnly: false,
    permissionMode: "full_auto",
    description:
      "Fast, cost-effective implementation, test runs, lint fixes, and single-repo edits.",
    instructions:
      "Focus strictly on the assigned scope. Run relevant tests before finishing and report a concise summary of changed files and verification results.",
  },
  {
    id: "oracle",
    name: "Oracle Reviewer",
    role: "reviewer",
    readOnly: true,
    permissionMode: "ask",
    description:
      "Read-only deep reasoning specialist for cross-repo diff review, security checks, and tough bug diagnosis.",
    instructions:
      "Audit correctness, edge cases, invariants, and architectural trade-offs. Return concrete, prioritized findings with exact file paths.",
  },
  {
    id: "researcher",
    name: "Codebase Researcher",
    role: "researcher",
    readOnly: true,
    permissionMode: "ask",
    description:
      "Read-only exploration across large codebases to map flows, dependencies, and design constraints.",
    instructions:
      "Trace code paths thoroughly and return a structured brief with file paths and key symbols so the orchestrator can act without reading raw files.",
  },
];

function profileToDraft(p: AgentProfile): ProfileDraft {
  return {
    id: p.id,
    isNew: false,
    name: p.name,
    description: p.description,
    role: p.role,
    agentId: p.agentId,
    model: p.model,
    permissionMode: p.permissionMode,
    readOnly: p.readOnly,
    nodeTagsText: p.nodeTags.join(", "),
    instructions: p.instructions,
    enabled: p.enabled,
  };
}

export function ProfilesView() {
  const profiles = useVaelStore((s) => s.profiles);
  const agents = useVaelStore((s) => s.agents);
  const upsertProfile = useVaelStore((s) => s.upsertProfile);
  const deleteProfile = useVaelStore((s) => s.deleteProfile);
  const openSettings = useVaelStore((s) => s.openSettings);

  const enabledProviders = useMemo(() => agents.filter((a) => a.configured && a.enabled), [agents]);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<ProfileDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (draft?.isNew) return;
    if (selectedId && profiles.some((p) => p.id === selectedId)) {
      const found = profiles.find((p) => p.id === selectedId);
      if (found) setDraft(profileToDraft(found));
      return;
    }
    const first = profiles[0] ?? null;
    if (first) {
      setSelectedId(first.id);
      setDraft(profileToDraft(first));
    } else {
      setSelectedId(null);
      setDraft(null);
    }
  }, [profiles, selectedId, draft?.isNew]);

  const defaultProvider = enabledProviders[0] ?? null;

  function startNewDraft(template?: (typeof STARTER_TEMPLATES)[number]) {
    const agentId = defaultProvider?.id ?? "";
    const model = defaultProvider?.defaultModel || defaultProvider?.models[0] || "default";
    setSelectedId(null);
    setNotice(null);
    setError(null);
    setDraft({
      id: template?.id ?? "",
      isNew: true,
      name: template?.name ?? "",
      description: template?.description ?? "",
      role: template?.role ?? "worker",
      agentId,
      model,
      permissionMode: template?.permissionMode ?? "auto_edits",
      readOnly: template?.readOnly ?? false,
      nodeTagsText: "",
      instructions: template?.instructions ?? "",
      enabled: true,
    });
  }

  const boundProvider = enabledProviders.find((a) => a.id === draft?.agentId) ?? null;
  const modelOptions = useMemo(() => {
    if (!boundProvider) {
      return [{ value: draft?.model || "default", label: draft?.model || "Provider default" }];
    }
    const set = new Set<string>([
      "default",
      ...boundProvider.models,
      ...boundProvider.customModels,
    ]);
    if (boundProvider.defaultModel) set.add(boundProvider.defaultModel);
    if (draft?.model) set.add(draft.model);
    return [...set].map((m) => ({
      value: m,
      label: m === "default" ? "Provider default" : m,
    }));
  }, [boundProvider, draft?.model]);

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (!draft) return;
    if (!draft.name.trim()) {
      setError("Profile name is required.");
      return;
    }
    if (!draft.agentId) {
      setError("Select a configured provider first.");
      return;
    }
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const saved = await upsertProfile({
        id: draft.id.trim() || undefined,
        name: draft.name.trim(),
        description: draft.description.trim(),
        role: draft.role,
        agentId: draft.agentId,
        model: draft.model || "default",
        providerOptions: {},
        permissionMode: draft.readOnly ? "ask" : draft.permissionMode,
        readOnly: draft.readOnly,
        nodeTags: draft.nodeTagsText
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean),
        instructions: draft.instructions.trim(),
        enabled: draft.enabled,
      });
      setSelectedId(saved.id);
      setDraft(profileToDraft(saved));
      setNotice(`Saved profile "${saved.id}".`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete() {
    if (!draft || draft.isNew) {
      setDraft(null);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await deleteProfile(draft.id);
      setSelectedId(null);
      setDraft(null);
      setNotice("Profile deleted.");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className={styles.shell}>
      <aside className={styles.listCol}>
        <div className={styles.listHeader}>
          <strong style={{ fontSize: 13.5 }}>Agent Profiles</strong>
          <button
            type="button"
            className={`${ui.btn} ${ui.btnPrimary}`}
            style={{ padding: "5px 10px", fontSize: 12 }}
            onClick={() => startNewDraft()}
            disabled={enabledProviders.length === 0}
          >
            <Plus size={13} /> New
          </button>
        </div>

        <div className={styles.listScroll}>
          {profiles.length === 0 ? (
            <div style={{ padding: "14px 8px", fontSize: 12.5, color: "var(--text-muted)" }}>
              No profiles yet. Create specialist profiles so orchestrators can route work by
              capability, model, and machine tags.
            </div>
          ) : (
            profiles.map((p) => {
              const active = !draft?.isNew && selectedId === p.id;
              return (
                <button
                  key={p.id}
                  type="button"
                  className={styles.providerRow}
                  data-active={active}
                  onClick={() => {
                    setSelectedId(p.id);
                    setDraft(profileToDraft(p));
                    setNotice(null);
                    setError(null);
                  }}
                >
                  <div className={styles.providerRowTop}>
                    <span className={styles.providerRowName}>
                      <span
                        className={styles.statusDot}
                        data-status={p.enabled ? "ready" : "unknown"}
                      />
                      {p.name}
                    </span>
                    <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                      {p.id}
                    </span>
                  </div>
                  <div className={styles.providerRowSub}>
                    {p.agentId} · {p.model === "default" ? "default" : p.model}
                    {p.readOnly ? " · read-only" : ""}
                  </div>
                </button>
              );
            })
          )}
        </div>

        <div className={styles.listFooter}>
          <span
            style={{
              fontSize: 11.5,
              color: "var(--text-muted)",
              display: "block",
              marginBottom: 8,
            }}
          >
            Quick templates
          </span>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {STARTER_TEMPLATES.map((tpl) => (
              <button
                key={tpl.id}
                type="button"
                className={ui.btn}
                style={{ padding: "4px 8px", fontSize: 11.5 }}
                disabled={enabledProviders.length === 0}
                onClick={() => startNewDraft(tpl)}
              >
                <Sparkles size={11} /> {tpl.id}
              </button>
            ))}
          </div>
        </div>
      </aside>

      <section className={styles.detailCol}>
        {enabledProviders.length === 0 ? (
          <div className={styles.emptyDetail}>
            <Layers size={28} color="var(--text-muted)" />
            <strong style={{ fontSize: 15 }}>Configure a provider first</strong>
            <span style={{ fontSize: 13, color: "var(--text-secondary)", maxWidth: 420 }}>
              Agent Profiles bind a specialist capability (such as Sidekick, Oracle Reviewer, or a
              macOS builder) to an enabled ACP provider.
            </span>
            <button
              type="button"
              className={`${ui.btn} ${ui.btnPrimary}`}
              onClick={() => openSettings("providers")}
            >
              Go to Providers
            </button>
          </div>
        ) : !draft ? (
          <div className={styles.emptyDetail}>
            <Layers size={28} color="var(--text-muted)" />
            <strong style={{ fontSize: 15 }}>Universal Models Orchestrator</strong>
            <span style={{ fontSize: 13, color: "var(--text-secondary)", maxWidth: 460 }}>
              Define reusable capability profiles. Lead agents discover enabled profiles via{" "}
              <span className="mono">vael_list_profiles</span> and delegate subtasks with{" "}
              <span className="mono">vael_spawn_run</span> +{" "}
              <span className="mono">vael_wait_runs</span>.
            </span>
            <div className={ui.row} style={{ marginTop: 4 }}>
              {STARTER_TEMPLATES.map((tpl) => (
                <button
                  key={tpl.id}
                  type="button"
                  className={tpl.id === "sidekick" ? `${ui.btn} ${ui.btnPrimary}` : ui.btn}
                  onClick={() => startNewDraft(tpl)}
                >
                  <Plus size={13} /> Add {tpl.name}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <form className={styles.detailInner} onSubmit={(e) => void handleSave(e)}>
            <div className={styles.detailHeader}>
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <strong style={{ fontSize: 17 }}>
                  {draft.isNew ? "New Agent Profile" : draft.name}
                </strong>
                <span style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>
                  Selectable in the Composer for stage handoff and discoverable by orchestrators via
                  MCP.
                </span>
              </div>
              <div className={ui.row}>
                <div className={ui.row} style={{ gap: 7, fontSize: 12.5 }}>
                  <span>Enabled</span>
                  <Switch.Root
                    className={ui.switchRoot}
                    checked={draft.enabled}
                    onCheckedChange={(checked) => setDraft({ ...draft, enabled: checked })}
                  >
                    <Switch.Thumb className={ui.switchThumb} />
                  </Switch.Root>
                </div>
                {!draft.isNew && (
                  <button
                    type="button"
                    className={`${ui.btn} ${ui.btnDanger}`}
                    disabled={saving}
                    onClick={() => void handleDelete()}
                  >
                    <Trash2 size={13} />
                  </button>
                )}
              </div>
            </div>

            {notice && (
              <div style={{ fontSize: 12.5, color: "var(--status-active)" }}>{notice}</div>
            )}
            {error && <div style={{ fontSize: 12.5, color: "var(--status-failed)" }}>{error}</div>}

            <div className={styles.sectionBlock}>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 200px", gap: 12 }}>
                <div className={ui.field}>
                  <span className={ui.fieldLabel}>Profile name</span>
                  <input
                    className={ui.input}
                    required
                    placeholder="e.g. Sidekick Implementer"
                    value={draft.name}
                    onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  />
                </div>
                <div className={ui.field}>
                  <span className={ui.fieldLabel}>Slug ID</span>
                  <input
                    className={ui.input}
                    style={{ fontFamily: "var(--font-mono)", fontSize: 12.5 }}
                    placeholder="auto-generated"
                    disabled={!draft.isNew}
                    value={draft.id}
                    onChange={(e) => setDraft({ ...draft, id: e.target.value })}
                  />
                </div>
              </div>

              <div className={ui.field}>
                <span className={ui.fieldLabel}>Routing description (shown to orchestrator)</span>
                <input
                  className={ui.input}
                  placeholder="When should the lead agent delegate tasks to this profile?"
                  value={draft.description}
                  onChange={(e) => setDraft({ ...draft, description: e.target.value })}
                />
              </div>
            </div>

            <div className={styles.sectionBlock}>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
                <div className={ui.field}>
                  <span className={ui.fieldLabel}>Provider</span>
                  <VaelSelect
                    value={draft.agentId}
                    onChange={(nextAgentId) => {
                      const nextProv = enabledProviders.find((a) => a.id === nextAgentId);
                      setDraft({
                        ...draft,
                        agentId: nextAgentId,
                        model: nextProv?.defaultModel || nextProv?.models[0] || "default",
                      });
                    }}
                    options={enabledProviders.map((a) => ({
                      value: a.id,
                      label: a.name,
                    }))}
                  />
                </div>

                <div className={ui.field}>
                  <span className={ui.fieldLabel}>Model</span>
                  <VaelSelect
                    value={draft.model}
                    onChange={(m) => setDraft({ ...draft, model: m })}
                    options={modelOptions}
                  />
                </div>
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "220px 1fr", gap: 12 }}>
                <div className={ui.field}>
                  <span className={ui.fieldLabel}>Default role</span>
                  <VaelSelect
                    value={draft.role}
                    onChange={(r) => setDraft({ ...draft, role: r as RunRole })}
                    options={[
                      { value: "worker", label: "Worker / Sidekick" },
                      { value: "reviewer", label: "Reviewer / Oracle" },
                      { value: "researcher", label: "Researcher" },
                      { value: "lead", label: "Lead Orchestrator" },
                    ]}
                  />
                </div>

                <div className={ui.field}>
                  <span className={ui.fieldLabel}>
                    Target machine tags (optional, comma-separated)
                  </span>
                  <input
                    className={ui.input}
                    style={{ fontFamily: "var(--font-mono)", fontSize: 12.5 }}
                    placeholder="e.g. darwin, xcode  (leave blank for any node)"
                    value={draft.nodeTagsText}
                    onChange={(e) => setDraft({ ...draft, nodeTagsText: e.target.value })}
                  />
                </div>
              </div>
            </div>

            <div className={styles.sectionBlock}>
              <div className={ui.rowBetween}>
                <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                  <strong style={{ fontSize: 13 }}>Read-only consultation mode</strong>
                  <span style={{ fontSize: 12, color: "var(--text-secondary)" }}>
                    Ideal for Oracle reviewers and researchers — enforces non-mutating guidance and
                    blocks silent edits.
                  </span>
                </div>
                <Switch.Root
                  className={ui.switchRoot}
                  checked={draft.readOnly}
                  onCheckedChange={(checked) =>
                    setDraft({
                      ...draft,
                      readOnly: checked,
                      permissionMode: checked ? "ask" : draft.permissionMode,
                    })
                  }
                >
                  <Switch.Thumb className={ui.switchThumb} />
                </Switch.Root>
              </div>

              {!draft.readOnly && (
                <div className={ui.field}>
                  <span className={ui.fieldLabel}>Tool approval (Vael)</span>
                  <PermissionModeSegmented
                    value={draft.permissionMode}
                    onChange={(m) => setDraft({ ...draft, permissionMode: m })}
                  />
                </div>
              )}

              <div className={ui.field}>
                <span className={ui.fieldLabel}>Role instructions (optional)</span>
                <textarea
                  className={ui.textarea}
                  rows={3}
                  placeholder="Optional concise instructions prepended when a session starts with this profile..."
                  value={draft.instructions}
                  onChange={(e) => setDraft({ ...draft, instructions: e.target.value })}
                />
              </div>
            </div>

            <div className={ui.row}>
              <button type="submit" className={`${ui.btn} ${ui.btnPrimary}`} disabled={saving}>
                <Check size={13} /> {saving ? "Saving..." : "Save Profile"}
              </button>
            </div>
          </form>
        )}
      </section>
    </div>
  );
}
