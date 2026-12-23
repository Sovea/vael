import { Switch } from "@base-ui/react/switch";
import {
  type AgentProfile,
  type DelegationPolicy,
  mcpToolName,
  modelFamilyLabel,
  modelFamilyOf,
  type OrchestratorPreview,
  type PermissionMode,
} from "@vael/shared";
import { Check, ChevronDown, ChevronRight, Eye, Layers, Lock, Plus, Trash2 } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import { vaelApi } from "../api/client.js";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/providers.module.css";
import ui from "../styles/ui.module.css";
import { OrchestrationStatsPanel } from "./OrchestrationStatsPanel.js";
import { VaelSelect } from "./Primitives.js";

type PresetPermissionChoice = "read_only" | PermissionMode;

interface PresetDraft {
  id: string;
  isNew: boolean;
  name: string;
  useFor: string;
  agentId: string;
  model: string;
  providerOptions: Record<string, string>;
  permissionChoice: PresetPermissionChoice;
  nodeTagsText: string;
  enabled: boolean;
}

const POLICY_OPTIONS: Array<{ value: DelegationPolicy; label: string; hint: string }> = [
  {
    value: "auto",
    label: "Auto",
    hint: "Lead may delegate to any ready model or preset when its own session is not enough.",
  },
  {
    value: "same_model",
    label: "Same model",
    hint: "Allows context isolation & multi-repo parallelism on the lead's current model only.",
  },
  {
    value: "manual",
    label: "Manual",
    hint: "No autonomous delegation guidance injected; delegates only when explicitly asked.",
  },
];

const PERMISSION_CHOICES: Array<{
  value: PresetPermissionChoice;
  label: string;
  hint: string;
}> = [
  {
    value: "read_only",
    label: "Read-only",
    hint: "Hard-blocks file edits and mutating tool calls. Best for exploration, analysis, and review.",
  },
  {
    value: "ask",
    label: "Ask",
    hint: "Requires interactive approval before edits or shell commands run.",
  },
  {
    value: "auto_edits",
    label: "Auto edits",
    hint: "Auto-approves file reads and edits; asks before privileged shell commands.",
  },
  {
    value: "full_auto",
    label: "Full auto",
    hint: "Auto-approves all tool calls inside the task workspace.",
  },
];

function profileToDraft(p: AgentProfile): PresetDraft {
  return {
    id: p.id,
    isNew: false,
    name: p.name,
    useFor: p.description,
    agentId: p.agentId,
    model: p.model,
    providerOptions: { ...p.providerOptions },
    permissionChoice: p.readOnly ? "read_only" : p.permissionMode,
    nodeTagsText: p.nodeTags.join(", "),
    enabled: p.enabled,
  };
}

function formatPresetSpec(
  p: AgentProfile,
  providerNameById: Map<string, string>,
  showNodeTags: boolean,
): string {
  const provName = providerNameById.get(p.agentId) ?? p.agentId;
  const modelLabel = p.model === "default" ? "default" : p.model;
  const optValues = Object.values(p.providerOptions).filter(Boolean);
  const parts = [
    `${provName} · ${modelLabel}`,
    ...optValues,
    p.readOnly ? "Read-only" : p.permissionMode === "auto_edits" ? "Auto edits" : p.permissionMode,
    showNodeTags && p.nodeTags.length > 0 ? p.nodeTags.join(",") : null,
  ].filter(Boolean);
  return parts.join(" · ");
}

export function ProfilesView() {
  const profiles = useVaelStore((s) => s.profiles);
  const agents = useVaelStore((s) => s.agents);
  const nodes = useVaelStore((s) => s.nodes);
  const settings = useVaelStore((s) => s.settings);
  const updateSettings = useVaelStore((s) => s.updateSettings);
  const upsertProfile = useVaelStore((s) => s.upsertProfile);
  const deleteProfile = useVaelStore((s) => s.deleteProfile);
  const openSettings = useVaelStore((s) => s.openSettings);

  const enabledProviders = useMemo(() => agents.filter((a) => a.configured && a.enabled), [agents]);
  const providerNameById = useMemo(() => new Map(agents.map((a) => [a.id, a.name])), [agents]);
  const autoReviewEnabled = settings?.autoReview ?? true;
  const autoReviewLabelId = useId();
  const autoReviewHintId = useId();
  // Model families a reviewer could come from; with only one, reviews cannot be cross-family.
  const readyModelFamilies = useMemo(() => {
    const families = new Set<string>();
    for (const a of enabledProviders) {
      if (a.lastProbeStatus && a.lastProbeStatus !== "ready") continue;
      families.add(modelFamilyOf(a.id, a.defaultModel?.trim() || "default"));
      for (const m of [...a.models, ...a.customModels]) families.add(modelFamilyOf(a.id, m));
    }
    return [...families];
  }, [enabledProviders]);
  const onlineNodes = useMemo(() => nodes.filter((n) => n.status === "online"), [nodes]);
  const availableNodeTags = useMemo(() => {
    const tags = new Set<string>();
    for (const n of nodes) {
      for (const t of n.tags) {
        if (t.trim()) tags.add(t.trim());
      }
    }
    return [...tags];
  }, [nodes]);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<PresetDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [policyBusy, setPolicyBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [preview, setPreview] = useState<OrchestratorPreview | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);

  const delegationPolicy: DelegationPolicy = settings?.delegationPolicy ?? "auto";
  const activePolicyMeta =
    POLICY_OPTIONS.find((o) => o.value === delegationPolicy) ?? POLICY_OPTIONS[0];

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

  const previewKey = useMemo(
    () =>
      `${delegationPolicy}:${agents.length}:${profiles
        .map((p) => `${p.id}:${p.updatedAt}:${p.enabled ? 1 : 0}`)
        .join(",")}`,
    [delegationPolicy, agents.length, profiles],
  );

  useEffect(() => {
    if (!previewOpen || !previewKey) return;
    let active = true;
    setLoadingPreview(true);
    void vaelApi
      .getOrchestratorPreview()
      .then((res) => {
        if (active) setPreview(res.preview);
      })
      .catch(() => {
        if (active) setPreview(null);
      })
      .finally(() => {
        if (active) setLoadingPreview(false);
      });
    return () => {
      active = false;
    };
  }, [previewOpen, previewKey]);

  const defaultProvider = enabledProviders[0] ?? null;

  function startNewDraft() {
    const agentId = defaultProvider?.id ?? "";
    const model = defaultProvider?.defaultModel || defaultProvider?.models[0] || "default";
    setSelectedId(null);
    setNotice(null);
    setError(null);
    setDraft({
      id: "",
      isNew: true,
      name: "",
      useFor: "",
      agentId,
      model,
      providerOptions: {},
      permissionChoice: "read_only",
      nodeTagsText: "",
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

  const nonModelConfigOptions = useMemo(() => {
    if (!boundProvider) return [];
    return boundProvider.configOptions.filter(
      (opt) =>
        opt.category !== "model" && opt.id.toLowerCase() !== "model" && opt.options.length > 0,
    );
  }, [boundProvider]);

  const activeTagsSet = useMemo(() => {
    if (!draft) return new Set<string>();
    return new Set(
      draft.nodeTagsText
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean),
    );
  }, [draft]);

  function toggleNodeTag(tag: string) {
    if (!draft) return;
    const next = new Set(activeTagsSet);
    if (next.has(tag)) next.delete(tag);
    else next.add(tag);
    setDraft({ ...draft, nodeTagsText: [...next].join(", ") });
  }

  async function handlePolicyChange(nextPolicy: DelegationPolicy) {
    if (nextPolicy === delegationPolicy) return;
    setPolicyBusy(true);
    setError(null);
    try {
      await updateSettings({ delegationPolicy: nextPolicy });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPolicyBusy(false);
    }
  }

  async function handleAutoReviewChange(enabled: boolean) {
    setPolicyBusy(true);
    setError(null);
    try {
      await updateSettings({ autoReview: enabled });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPolicyBusy(false);
    }
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    if (!draft) return;
    if (!draft.name.trim()) {
      setError("Preset name is required.");
      return;
    }
    if (!draft.agentId) {
      setError("Select an enabled provider first.");
      return;
    }
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const cleanedOptions: Record<string, string> = {};
      for (const [k, v] of Object.entries(draft.providerOptions)) {
        if (v && v !== "__inherit__") {
          cleanedOptions[k] = v;
        }
      }
      const isReadOnly = draft.permissionChoice === "read_only";
      const permissionMode: PermissionMode =
        draft.permissionChoice === "read_only" ? "ask" : draft.permissionChoice;

      const saved = await upsertProfile({
        id: draft.id.trim() || undefined,
        name: draft.name.trim(),
        description: draft.useFor.trim(),
        role: "worker",
        agentId: draft.agentId,
        model: draft.model || "default",
        providerOptions: cleanedOptions,
        permissionMode,
        readOnly: isReadOnly,
        nodeTags: draft.nodeTagsText
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean),
        instructions: "",
        enabled: draft.enabled,
      });
      setSelectedId(saved.id);
      setDraft(profileToDraft(saved));
      setNotice(`Saved preset "${saved.name}".`);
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
      setNotice("Preset deleted.");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  const activePermissionMeta =
    PERMISSION_CHOICES.find((c) => c.value === draft?.permissionChoice) ?? PERMISSION_CHOICES[0];

  return (
    <div className={styles.orchRoot}>
      {/* Global Delegation Policy Strip */}
      <div className={styles.orchPolicyBar}>
        <div className={styles.orchPolicyControls}>
          <span className={styles.orchPolicyLabel}>Delegation</span>
          <div className={styles.orchSegmented}>
            {POLICY_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                aria-pressed={delegationPolicy === opt.value}
                className={styles.orchSegBtn}
                data-active={delegationPolicy === opt.value ? "true" : "false"}
                disabled={policyBusy}
                onClick={() => void handlePolicyChange(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>
          {activePolicyMeta && (
            <span className={styles.orchPolicyHint}>{activePolicyMeta.hint}</span>
          )}
        </div>
        <div className={styles.orchPolicyControls}>
          <span id={autoReviewLabelId} className={styles.orchPolicyLabel}>
            Auto review
          </span>
          <Switch.Root
            className={ui.switchRoot}
            checked={autoReviewEnabled}
            disabled={policyBusy}
            aria-labelledby={autoReviewLabelId}
            aria-describedby={autoReviewHintId}
            onCheckedChange={(checked) => void handleAutoReviewChange(checked)}
          >
            <Switch.Thumb className={ui.switchThumb} />
          </Switch.Root>
          {autoReviewEnabled && readyModelFamilies.length === 1 ? (
            <span
              id={autoReviewHintId}
              className={styles.orchPolicyHint}
              style={{ color: "var(--status-decision)" }}
            >
              Only {modelFamilyLabel(readyModelFamilies[0] ?? "")} models are ready, so reviews
              can't be cross-family.
            </span>
          ) : (
            <span id={autoReviewHintId} className={styles.orchPolicyHint}>
              {autoReviewEnabled
                ? "New commits get a read-only second opinion from another model family."
                : "Request a review from the diff panel when you want one."}
            </span>
          )}
        </div>
        <div className={styles.orchPolicyMeta}>
          <span className="mono">
            {enabledProviders.length} provider{enabledProviders.length === 1 ? "" : "s"} ready
          </span>
          <span>·</span>
          <span className="mono">
            {onlineNodes.length} node{onlineNodes.length === 1 ? "" : "s"} online
          </span>
        </div>
      </div>

      {/* Presets Master / Detail */}
      <div className={styles.orchBody}>
        <aside className={styles.listCol}>
          <div className={styles.orchListHeader}>
            <strong style={{ fontSize: 13 }}>Execution Presets</strong>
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
              <div
                style={{
                  padding: "12px 8px",
                  fontSize: 12,
                  color: "var(--text-muted)",
                  lineHeight: 1.55,
                }}
              >
                No presets yet. Lead agents already discover all ready providers automatically — add
                presets to pin specific model + reasoning effort + read-only combinations.
              </div>
            ) : (
              profiles.map((p) => {
                const active = !draft?.isNew && selectedId === p.id;
                return (
                  <button
                    key={p.id}
                    type="button"
                    className={styles.presetRow}
                    data-active={active ? "true" : "false"}
                    onClick={() => {
                      setSelectedId(p.id);
                      setDraft(profileToDraft(p));
                      setNotice(null);
                      setError(null);
                    }}
                  >
                    <div className={styles.presetRowTop}>
                      <span className={styles.presetRowName}>
                        <span
                          className={styles.statusDot}
                          data-status={p.enabled ? "ready" : "unknown"}
                        />
                        {p.name}
                      </span>
                    </div>
                    <div className={styles.presetRowSpec}>
                      {formatPresetSpec(p, providerNameById, onlineNodes.length > 1)}
                    </div>
                    {p.description.trim().length > 0 && (
                      <div className={styles.presetRowUseFor}>{p.description}</div>
                    )}
                  </button>
                );
              })
            )}
          </div>
        </aside>

        <section className={styles.detailCol}>
          {enabledProviders.length === 0 ? (
            <div className={styles.emptyDetail}>
              <Layers size={26} color="var(--text-muted)" />
              <strong style={{ fontSize: 15 }}>Configure a provider first</strong>
              <span style={{ fontSize: 13, color: "var(--text-secondary)", maxWidth: 420 }}>
                Enable at least one ACP provider so the orchestrator can discover ready models and
                route execution presets.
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
              <Layers size={26} color="var(--text-muted)" />
              <strong style={{ fontSize: 15 }}>Execution Presets</strong>
              <span style={{ fontSize: 13, color: "var(--text-secondary)", maxWidth: 460 }}>
                Zero configuration is required — lead agents already see your enabled providers and
                inherit their current model by default. Create presets for reusable model, reasoning
                effort, and read-only combinations.
              </span>
              <div className={ui.row} style={{ marginTop: 4 }}>
                <button
                  type="button"
                  className={`${ui.btn} ${ui.btnPrimary}`}
                  onClick={() => startNewDraft()}
                >
                  <Plus size={13} /> New preset
                </button>
              </div>
            </div>
          ) : (
            <form className={styles.detailInner} onSubmit={(e) => void handleSave(e)}>
              <div className={styles.detailHeader}>
                <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                  <strong style={{ fontSize: 17 }}>
                    {draft.isNew ? "New Execution Preset" : draft.name}
                  </strong>
                  <span style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>
                    Reusable model, reasoning tier, and permission configuration for lead routing
                    and quick composer switching.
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
                      title="Delete preset"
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
              {error && (
                <div style={{ fontSize: 12.5, color: "var(--status-failed)" }}>{error}</div>
              )}

              <div className={styles.sectionBlock}>
                <div className={ui.field}>
                  <span className={ui.fieldLabel}>Preset name</span>
                  <input
                    className={ui.input}
                    required
                    placeholder="e.g. Fast Scan, Second Opinion, Deep Codex"
                    value={draft.name}
                    onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                  />
                </div>

                <div className={ui.field}>
                  <span className={ui.fieldLabel}>
                    Use for (routing hint the lead agent reads through{" "}
                    {mcpToolName("list_profiles")} — never injected as a persona)
                  </span>
                  <input
                    className={ui.input}
                    placeholder="e.g. Parallel read-only codebase search, independent code review, UI polish"
                    value={draft.useFor}
                    onChange={(e) => setDraft({ ...draft, useFor: e.target.value })}
                  />
                </div>
              </div>

              <div className={styles.sectionBlock}>
                <strong style={{ fontSize: 13 }}>Runtime</strong>
                <div className={styles.orchRuntimeGrid}>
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
                          providerOptions: {},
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

                  {nonModelConfigOptions.map((opt) => {
                    const currentVal = draft.providerOptions[opt.id] ?? "__inherit__";
                    return (
                      <div key={opt.id} className={ui.field}>
                        <span className={ui.fieldLabel}>{opt.name}</span>
                        <VaelSelect
                          value={currentVal}
                          onChange={(val) => {
                            const nextOpts = { ...draft.providerOptions };
                            if (val === "__inherit__") {
                              delete nextOpts[opt.id];
                            } else {
                              nextOpts[opt.id] = val;
                            }
                            setDraft({ ...draft, providerOptions: nextOpts });
                          }}
                          options={[
                            { value: "__inherit__", label: "Provider default" },
                            ...opt.options.map((o) => ({ value: o.value, label: o.name })),
                          ]}
                        />
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className={styles.sectionBlock}>
                <strong style={{ fontSize: 13 }}>Permissions</strong>
                <div className={styles.orchPermBar}>
                  {PERMISSION_CHOICES.map((choice) => (
                    <button
                      key={choice.value}
                      type="button"
                      aria-pressed={draft.permissionChoice === choice.value}
                      className={styles.orchPermBtn}
                      data-active={draft.permissionChoice === choice.value ? "true" : "false"}
                      data-tone={choice.value === "read_only" ? "readonly" : undefined}
                      onClick={() => setDraft({ ...draft, permissionChoice: choice.value })}
                    >
                      {choice.value === "read_only" && <Lock size={11} />}
                      <span>{choice.label}</span>
                    </button>
                  ))}
                </div>
                {activePermissionMeta && (
                  <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                    {activePermissionMeta.hint}
                  </span>
                )}
              </div>

              <details
                className={styles.advancedDetails}
                open={onlineNodes.length > 1 || draft.nodeTagsText.trim().length > 0}
              >
                <summary className={styles.advancedSummary}>
                  <span>Node routing &amp; ID</span>
                  <span className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                    {draft.nodeTagsText.trim() || "any node"}
                    {draft.id ? ` · ${draft.id}` : ""}
                  </span>
                </summary>
                <div className={styles.advancedBody}>
                  {availableNodeTags.length > 0 && (
                    <div className={ui.field}>
                      <span className={ui.fieldLabel}>Available machine tags</span>
                      <div className={styles.orchTagChips}>
                        {availableNodeTags.map((tag) => (
                          <button
                            key={tag}
                            type="button"
                            className={styles.orchTagChip}
                            data-active={activeTagsSet.has(tag) ? "true" : "false"}
                            onClick={() => toggleNodeTag(tag)}
                          >
                            {tag}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                  <div style={{ display: "grid", gridTemplateColumns: "1fr 190px", gap: 12 }}>
                    <div className={ui.field}>
                      <span className={ui.fieldLabel}>Target machine tags (optional)</span>
                      <input
                        className={ui.input}
                        style={{ fontFamily: "var(--font-mono)", fontSize: 12.5 }}
                        placeholder="Leave blank for any online node"
                        value={draft.nodeTagsText}
                        onChange={(e) => setDraft({ ...draft, nodeTagsText: e.target.value })}
                      />
                    </div>
                    <div className={ui.field}>
                      <span className={ui.fieldLabel}>Preset ID</span>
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
                </div>
              </details>

              <div className={ui.row}>
                <button type="submit" className={`${ui.btn} ${ui.btnPrimary}`} disabled={saving}>
                  <Check size={13} /> {saving ? "Saving..." : "Save preset"}
                </button>
              </div>
            </form>
          )}
        </section>
      </div>

      <OrchestrationStatsPanel />

      {/* Live Lead Routing Matrix Preview */}
      <div className={styles.orchPreviewBar}>
        <button
          type="button"
          className={styles.orchPreviewToggle}
          onClick={() => setPreviewOpen((v) => !v)}
        >
          {previewOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <Eye size={13} style={{ opacity: 0.75 }} />
          <span>Preview what the lead agent sees</span>
          <span className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
            ({profiles.filter((p) => p.enabled).length} preset
            {profiles.filter((p) => p.enabled).length === 1 ? "" : "s"} · {enabledProviders.length}{" "}
            ready provider{enabledProviders.length === 1 ? "" : "s"})
          </span>
        </button>

        {previewOpen && (
          <pre className={styles.orchPreviewCode}>
            {loadingPreview
              ? "Loading live orchestrator routing context..."
              : preview?.promptPreview
                ? preview.promptPreview
                : "Manual mode active — no autonomous delegation block is injected into lead sessions."}
          </pre>
        )}
      </div>
    </div>
  );
}
