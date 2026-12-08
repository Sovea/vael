import { Popover } from "@base-ui/react/popover";
import type {
  AgentCatalogEntry,
  AgentProfile,
  PermissionMode,
  RunRole,
  TaskRepoRecord,
} from "@vael/shared";
import {
  AlertCircle,
  ArrowUp,
  Bot,
  Check,
  ChevronDown,
  FolderGit2,
  Layers,
  Server,
  Shield,
  Square,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/composer.module.css";
import ui from "../styles/ui.module.css";
import { PERMISSION_MODE_META, VaelSelect } from "./Primitives.js";

const STICKY_PROVIDER_KEY = "vael_composer_selection";

interface StickySelection {
  agentId: string;
  model: string;
  permissionMode?: PermissionMode;
  options: Record<string, string>;
}

function loadStickySelection(): StickySelection | null {
  try {
    const raw = localStorage.getItem(STICKY_PROVIDER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StickySelection>;
    if (typeof parsed.agentId !== "string") return null;
    return {
      agentId: parsed.agentId,
      model: typeof parsed.model === "string" ? parsed.model : "default",
      permissionMode: parsed.permissionMode,
      options: parsed.options && typeof parsed.options === "object" ? parsed.options : {},
    };
  } catch {
    return null;
  }
}

function saveStickySelection(sel: StickySelection): void {
  try {
    localStorage.setItem(STICKY_PROVIDER_KEY, JSON.stringify(sel));
  } catch {
    // Ignore storage errors
  }
}

export interface ChatComposerSubmitPayload {
  prompt: string;
  profileId?: string;
  agentId: string;
  model: string;
  permissionMode: PermissionMode;
  providerOptions: Record<string, string>;
  cwdScope: string;
  role: RunRole;
  nodeId?: string;
  initialRepos: string[];
}

export function ChatComposer({
  mode,
  initialAgentId,
  initialModel,
  initialPermissionMode,
  mountedRepos = [],
  activeRunId = null,
  busy = false,
  prefillPrompt,
  onPrefillConsumed,
  onSubmit,
  onCancelRun,
}: {
  mode: "draft" | "reply";
  initialAgentId?: string | null;
  initialModel?: string | null;
  initialPermissionMode?: PermissionMode | null;
  mountedRepos?: TaskRepoRecord[];
  activeRunId?: string | null;
  busy?: boolean;
  prefillPrompt?: string | null;
  onPrefillConsumed?: () => void;
  onSubmit: (payload: ChatComposerSubmitPayload) => Promise<void>;
  onCancelRun?: (runId: string) => Promise<void>;
}) {
  const agents = useVaelStore((s) => s.agents);
  const profiles = useVaelStore((s) => s.profiles);
  const repos = useVaelStore((s) => s.repos);
  const nodes = useVaelStore((s) => s.nodes);
  const settings = useVaelStore((s) => s.settings);
  const openSettings = useVaelStore((s) => s.openSettings);

  // Strictly show ONLY configured & enabled providers and enabled profiles in the composer
  const enabledProviders = useMemo(() => agents.filter((a) => a.configured && a.enabled), [agents]);
  const enabledProfiles = useMemo(
    () =>
      profiles.filter((p) => p.enabled && enabledProviders.some((prov) => prov.id === p.agentId)),
    [profiles, enabledProviders],
  );
  const onlineNodes = useMemo(() => nodes.filter((n) => n.status === "online"), [nodes]);

  const [prompt, setPrompt] = useState("");
  const [selectedProfileId, setSelectedProfileId] = useState<string | null>(null);
  const [selectedAgentId, setSelectedAgentId] = useState<string>("");
  const [selectedModel, setSelectedModel] = useState<string>("default");
  const [permissionMode, setPermissionMode] = useState<PermissionMode>("auto_edits");
  const [optionValues, setOptionValues] = useState<Record<string, string>>({});
  const [cwdScope, setCwdScope] = useState<string>(".");
  const [role, setRole] = useState<RunRole>("lead");
  const [selectedNodeId, setSelectedNodeId] = useState<string>("");
  const [selectedRepos, setSelectedRepos] = useState<string[]>([]);
  const [customModelDraft, setCustomModelDraft] = useState("");
  const [pickerOpen, setPickerOpen] = useState(false);
  const [repoPickerOpen, setRepoPickerOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    const sticky = loadStickySelection();
    const preferredIds = [
      initialAgentId ?? "",
      sticky?.agentId ?? "",
      settings.defaultLeadAgentId,
      enabledProviders[0]?.id ?? "",
    ].filter(Boolean);

    const matched =
      preferredIds
        .map((id) => enabledProviders.find((a) => a.id === id))
        .find((a): a is AgentCatalogEntry => Boolean(a)) ?? null;

    if (matched) {
      setSelectedAgentId(matched.id);
      const nextModel =
        (initialAgentId === matched.id && initialModel) ||
        (sticky?.agentId === matched.id && sticky.model) ||
        matched.defaultModel ||
        matched.models[0] ||
        "default";
      setSelectedModel(nextModel);

      const nextPerm: PermissionMode =
        initialPermissionMode ??
        (sticky?.agentId === matched.id ? sticky.permissionMode : undefined) ??
        matched.permissionMode ??
        "auto_edits";
      setPermissionMode(nextPerm);

      const nextOpts: Record<string, string> = {};
      for (const opt of matched.configOptions) {
        if (opt.category === "model" || opt.id === "model") continue;
        nextOpts[opt.id] =
          (sticky?.agentId === matched.id && sticky.options[opt.id]) ||
          matched.defaultOptions[opt.id] ||
          opt.currentValue;
      }
      setOptionValues(nextOpts);
    } else if (initialAgentId) {
      setSelectedAgentId(initialAgentId);
      setSelectedModel(initialModel ?? "default");
      setPermissionMode(initialPermissionMode ?? "auto_edits");
      setOptionValues({});
    } else {
      setSelectedAgentId("");
      setSelectedModel("default");
      setOptionValues({});
    }
  }, [
    initialAgentId,
    initialModel,
    initialPermissionMode,
    enabledProviders,
    settings.defaultLeadAgentId,
  ]);

  useEffect(() => {
    if (mode === "draft") {
      textareaRef.current?.focus();
    }
  }, [mode]);

  useEffect(() => {
    if (prefillPrompt) {
      setPrompt(prefillPrompt);
      onPrefillConsumed?.();
      textareaRef.current?.focus();
    }
  }, [prefillPrompt, onPrefillConsumed]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: prompt triggers height measurement
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [prompt]);

  const activeProvider = enabledProviders.find((a) => a.id === selectedAgentId) ?? null;
  const activeProfile = enabledProfiles.find((p) => p.id === selectedProfileId) ?? null;
  const isProviderLocked = Boolean(selectedAgentId && !activeProvider);

  const nonModelConfigOptions = useMemo(() => {
    if (!activeProvider) return [];
    return activeProvider.configOptions.filter(
      (opt) => opt.category !== "model" && opt.id !== "model" && opt.options.length > 0,
    );
  }, [activeProvider]);

  function handleSelectProfile(profile: AgentProfile) {
    const prov = enabledProviders.find((a) => a.id === profile.agentId);
    if (!prov) return;
    setSelectedProfileId(profile.id);
    setSelectedAgentId(prov.id);
    setSelectedModel(profile.model || prov.defaultModel || "default");
    setPermissionMode(profile.readOnly ? "ask" : profile.permissionMode);
    setRole(profile.role);
    const nextOpts: Record<string, string> = {};
    for (const opt of prov.configOptions) {
      if (opt.category === "model" || opt.id === "model") continue;
      nextOpts[opt.id] =
        profile.providerOptions[opt.id] ?? prov.defaultOptions[opt.id] ?? opt.currentValue;
    }
    setOptionValues(nextOpts);
    setPickerOpen(false);
  }

  function handleSelectProviderModel(agent: AgentCatalogEntry, model: string) {
    setSelectedProfileId(null);
    setSelectedAgentId(agent.id);
    setSelectedModel(model);
    const nextPerm = agent.id === selectedAgentId ? permissionMode : agent.permissionMode;
    setPermissionMode(nextPerm);
    const nextOpts: Record<string, string> = {};
    for (const opt of agent.configOptions) {
      if (opt.category === "model" || opt.id === "model") continue;
      nextOpts[opt.id] =
        agent.id === selectedAgentId && optionValues[opt.id]
          ? (optionValues[opt.id] ?? opt.currentValue)
          : (agent.defaultOptions[opt.id] ?? opt.currentValue);
    }
    setOptionValues(nextOpts);
    saveStickySelection({
      agentId: agent.id,
      model,
      permissionMode: nextPerm,
      options: nextOpts,
    });
    setPickerOpen(false);
  }

  function handlePermissionChange(nextPerm: PermissionMode) {
    setPermissionMode(nextPerm);
    if (activeProvider) {
      saveStickySelection({
        agentId: activeProvider.id,
        model: selectedModel,
        permissionMode: nextPerm,
        options: optionValues,
      });
    }
  }

  function handleOptionChange(configId: string, value: string) {
    const next = { ...optionValues, [configId]: value };
    setOptionValues(next);
    if (activeProvider) {
      saveStickySelection({
        agentId: activeProvider.id,
        model: selectedModel,
        permissionMode,
        options: next,
      });
    }
  }

  function toggleInitialRepo(slug: string) {
    setSelectedRepos((prev) =>
      prev.includes(slug) ? prev.filter((r) => r !== slug) : [...prev, slug],
    );
  }

  async function submitMessage() {
    const trimmed = prompt.trim();
    if (!trimmed || !activeProvider || submitting || busy) return;
    setSubmitting(true);
    setError(null);
    try {
      await onSubmit({
        prompt: trimmed,
        profileId: activeProfile?.id,
        agentId: activeProvider.id,
        model: selectedModel || "default",
        permissionMode,
        providerOptions: optionValues,
        cwdScope,
        role,
        nodeId: selectedNodeId || undefined,
        initialRepos: selectedRepos,
      });
      setPrompt("");
      if (mode === "draft") {
        setSelectedRepos([]);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void submitMessage();
    }
  }

  const canSend = Boolean(prompt.trim() && activeProvider && !submitting && !busy);

  return (
    <div className={styles.composerSurface}>
      {enabledProviders.length === 0 && (
        <div className={styles.composerBanner}>
          <span className={ui.row} style={{ gap: 6 }}>
            <AlertCircle size={14} />
            No coding agent provider is configured yet.
          </span>
          <button
            type="button"
            className={`${ui.btn} ${ui.btnPrimary}`}
            style={{ padding: "4px 10px", fontSize: 12 }}
            onClick={() => openSettings("providers")}
          >
            Configure provider
          </button>
        </div>
      )}

      {isProviderLocked && enabledProviders.length > 0 && (
        <div className={styles.composerBanner}>
          <span>
            Previous provider <span className="mono">{selectedAgentId}</span> is currently disabled.
            Pick an enabled provider below to continue.
          </span>
        </div>
      )}

      <textarea
        ref={textareaRef}
        className={styles.composerTextarea}
        rows={mode === "draft" ? 3 : 2}
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
        onKeyDown={handleKeyDown}
        placeholder={
          mode === "draft"
            ? "Describe what you want to build, investigate, or coordinate..."
            : "Follow up, steer, or switch models..."
        }
      />

      {error && (
        <div style={{ padding: "0 14px 6px", fontSize: 12, color: "var(--status-failed)" }}>
          {error}
        </div>
      )}

      <div className={styles.composerFooter}>
        <div className={styles.composerControls}>
          {/* Composite Provider + Model Picker */}
          <Popover.Root open={pickerOpen} onOpenChange={setPickerOpen}>
            <Popover.Trigger
              className={styles.pillTrigger}
              disabled={enabledProviders.length === 0}
            >
              <span
                className={styles.statusDot}
                data-status={activeProvider?.lastProbeStatus ?? "unknown"}
              />
              {activeProfile ? <Layers size={13} color="var(--brand-gold)" /> : <Bot size={13} />}
              <span
                style={{
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {activeProfile
                  ? `${activeProfile.name}${selectedModel && selectedModel !== "default" ? ` · ${selectedModel}` : ""}`
                  : activeProvider
                    ? `${activeProvider.name}${selectedModel && selectedModel !== "default" ? ` · ${selectedModel}` : ""}`
                    : isProviderLocked
                      ? `${selectedAgentId} (disabled)`
                      : "Select Provider"}
              </span>
              <ChevronDown size={12} style={{ opacity: 0.7, flexShrink: 0 }} />
            </Popover.Trigger>

            <Popover.Portal>
              <Popover.Positioner sideOffset={6} align="start">
                <Popover.Popup className={styles.popoverPopup}>
                  {enabledProfiles.length > 0 && (
                    <div
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        paddingBottom: 6,
                        marginBottom: 6,
                        borderBottom: "1px solid var(--border-hairline)",
                      }}
                    >
                      <div className={styles.popoverSectionLabel}>
                        <span className={ui.row} style={{ gap: 6 }}>
                          <Layers size={11} color="var(--brand-gold)" />
                          Agent Profiles
                        </span>
                      </div>
                      {enabledProfiles.map((p) => {
                        const isSelected = selectedProfileId === p.id;
                        return (
                          <button
                            key={`profile:${p.id}`}
                            type="button"
                            className={styles.popoverItem}
                            data-selected={isSelected}
                            onClick={() => handleSelectProfile(p)}
                          >
                            <span
                              style={{
                                display: "flex",
                                flexDirection: "column",
                                textAlign: "left",
                              }}
                            >
                              <span style={{ fontSize: 12.5, fontWeight: 540 }}>{p.name}</span>
                              <span
                                className="mono"
                                style={{ fontSize: 10.5, color: "var(--text-muted)" }}
                              >
                                {p.agentId}/{p.model}
                                {p.readOnly ? " · read-only" : ""}
                              </span>
                            </span>
                            {isSelected && <Check size={13} color="var(--brand-gold)" />}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {enabledProviders.map((agent) => {
                    const models =
                      agent.models.length > 0 ? agent.models : [agent.defaultModel || "default"];
                    return (
                      <div key={agent.id} style={{ display: "flex", flexDirection: "column" }}>
                        <div className={styles.popoverSectionLabel}>
                          <span className={ui.row} style={{ gap: 6 }}>
                            <span
                              className={styles.statusDot}
                              data-status={agent.lastProbeStatus ?? "unknown"}
                            />
                            {agent.name}
                          </span>
                        </div>
                        {models.map((m) => {
                          const isSelected =
                            !selectedProfileId &&
                            selectedAgentId === agent.id &&
                            selectedModel === m;
                          return (
                            <button
                              key={`${agent.id}:${m}`}
                              type="button"
                              className={styles.popoverItem}
                              data-selected={isSelected}
                              onClick={() => handleSelectProviderModel(agent, m)}
                            >
                              <span className="mono" style={{ fontSize: 12 }}>
                                {m === "default" ? "Provider Default" : m}
                              </span>
                              {isSelected && <Check size={13} color="var(--brand-gold)" />}
                            </button>
                          );
                        })}
                      </div>
                    );
                  })}

                  {activeProvider && (
                    <div
                      style={{
                        borderTop: "1px solid var(--border-subtle)",
                        paddingTop: 8,
                        display: "flex",
                        gap: 6,
                      }}
                    >
                      <input
                        className={ui.input}
                        style={{ padding: "4px 8px", fontSize: 12 }}
                        placeholder="Custom model slug..."
                        value={customModelDraft}
                        onChange={(e) => setCustomModelDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && customModelDraft.trim()) {
                            e.preventDefault();
                            handleSelectProviderModel(activeProvider, customModelDraft.trim());
                            setCustomModelDraft("");
                          }
                        }}
                      />
                      <button
                        type="button"
                        className={ui.btn}
                        style={{ padding: "4px 8px", fontSize: 11.5 }}
                        disabled={!customModelDraft.trim()}
                        onClick={() => {
                          if (!customModelDraft.trim()) return;
                          handleSelectProviderModel(activeProvider, customModelDraft.trim());
                          setCustomModelDraft("");
                        }}
                      >
                        Use
                      </button>
                    </div>
                  )}

                  <button
                    type="button"
                    className={styles.popoverItem}
                    style={{
                      borderTop: "1px solid var(--border-subtle)",
                      marginTop: 2,
                      color: "var(--text-secondary)",
                      fontSize: 11.5,
                    }}
                    onClick={() => {
                      setPickerOpen(false);
                      openSettings("providers");
                    }}
                  >
                    Manage providers
                  </button>
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>

          {/* Vael Tool Approval Policy Pill (Base UI Select) */}
          {activeProvider && (
            <VaelSelect
              variant="pill"
              ariaLabel="Tool Approval Policy"
              prefix={<Shield size={12} />}
              value={permissionMode}
              onChange={(val) => handlePermissionChange(val as PermissionMode)}
              options={(["ask", "auto_edits", "full_auto"] as PermissionMode[]).map((m) => ({
                value: m,
                label: PERMISSION_MODE_META[m].shortLabel,
                description: PERMISSION_MODE_META[m].description,
              }))}
            />
          )}

          {/* Dynamic ACP Provider Session Options (Base UI Select) */}
          {nonModelConfigOptions.map((opt) => (
            <VaelSelect
              key={opt.id}
              variant="pill"
              ariaLabel={opt.name}
              value={optionValues[opt.id] ?? opt.currentValue}
              onChange={(val) => handleOptionChange(opt.id, val)}
              options={opt.options.map((ch) => ({
                value: ch.value,
                label: `${opt.name}: ${ch.name || ch.value}`,
                description: ch.description,
              }))}
            />
          ))}

          {/* Draft Mode: Optional initial repos & target node */}
          {mode === "draft" && repos.length > 0 && (
            <Popover.Root open={repoPickerOpen} onOpenChange={setRepoPickerOpen}>
              <Popover.Trigger className={styles.pillTrigger}>
                <FolderGit2 size={12} />
                <span>
                  {selectedRepos.length === 0
                    ? "Repo-less"
                    : `${selectedRepos.length} repo${selectedRepos.length > 1 ? "s" : ""}`}
                </span>
                <ChevronDown size={11} style={{ opacity: 0.7 }} />
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Positioner sideOffset={6} align="start">
                  <Popover.Popup className={styles.popoverPopup}>
                    <div className={styles.popoverSectionLabel}>
                      Pre-mount Repositories (optional)
                    </div>
                    {repos.map((r) => {
                      const checked = selectedRepos.includes(r.slug);
                      return (
                        <button
                          key={r.id}
                          type="button"
                          className={styles.popoverItem}
                          data-selected={checked}
                          onClick={() => toggleInitialRepo(r.slug)}
                        >
                          <span className="mono" style={{ fontSize: 12 }}>
                            {r.slug}
                          </span>
                          {checked && <Check size={13} color="var(--brand-gold)" />}
                        </button>
                      );
                    })}
                    {selectedRepos.length > 0 && (
                      <button
                        type="button"
                        className={styles.popoverItem}
                        style={{ color: "var(--text-secondary)", fontSize: 11.5 }}
                        onClick={() => setSelectedRepos([])}
                      >
                        Reset to Repo-less
                      </button>
                    )}
                  </Popover.Popup>
                </Popover.Positioner>
              </Popover.Portal>
            </Popover.Root>
          )}

          {mode === "draft" && onlineNodes.length > 1 && (
            <VaelSelect
              variant="pill"
              ariaLabel="Target Execution Node"
              prefix={<Server size={12} />}
              value={selectedNodeId}
              onChange={setSelectedNodeId}
              options={[
                { value: "", label: "Node: Auto", description: "Route to preferred online node" },
                ...onlineNodes.map((n) => ({
                  value: n.id,
                  label: `Node: ${n.name}`,
                  description: `${n.os} · ${n.arch}`,
                })),
              ]}
            />
          )}

          {/* Reply Mode: Workspace Scope & Role pills */}
          {mode === "reply" && (
            <>
              <VaelSelect
                variant="pill"
                ariaLabel="Working Directory Scope"
                prefix={<FolderGit2 size={12} />}
                value={cwdScope}
                onChange={setCwdScope}
                options={[
                  {
                    value: ".",
                    label: "Workspace (.)",
                    description: "Cross-repo coordination root with projected skills",
                  },
                  ...mountedRepos.map((m) => ({
                    value: `repos/${m.mountSlug}`,
                    label: `repos/${m.mountSlug}`,
                    description: `Native repo cwd on ${m.branchName}`,
                  })),
                ]}
              />
              <VaelSelect
                variant="pill"
                ariaLabel="Run Role"
                value={role}
                onChange={(val) => setRole(val as RunRole)}
                options={[
                  { value: "lead", label: "Lead", description: "Primary orchestrator brain" },
                  { value: "worker", label: "Worker", description: "Focused repo implementation" },
                  { value: "reviewer", label: "Reviewer", description: "Independent review pass" },
                  {
                    value: "researcher",
                    label: "Researcher",
                    description: "Read-only exploration",
                  },
                ]}
              />
            </>
          )}
        </div>

        <div className={ui.row}>
          {activeRunId && onCancelRun ? (
            <button
              type="button"
              className={styles.stopBtn}
              onClick={() => void onCancelRun(activeRunId)}
            >
              <Square size={12} /> Stop
            </button>
          ) : (
            <button
              type="button"
              className={styles.sendBtn}
              disabled={!canSend}
              onClick={() => void submitMessage()}
            >
              <ArrowUp size={14} />
              {submitting ? "Sending..." : mode === "draft" ? "Start" : "Send"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
