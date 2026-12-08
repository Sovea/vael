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
  Check,
  ChevronDown,
  FolderGit2,
  Layers,
  Plus,
  Search,
  Server,
  Settings2,
  Shield,
  Square,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/composer.module.css";
import ui from "../styles/ui.module.css";
import { AgentIcon } from "./AgentIcon.js";
import { PERMISSION_MODE_META, VaelSelect } from "./Primitives.js";
import {
  EffortSignalMeter,
  isModeConfigOption,
  isThinkingConfigOption,
  resolveModelDisplayName,
  ThinkingEffortSlider,
} from "./ThinkingEffortSlider.js";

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

interface ModelListItem {
  value: string;
  label: string;
  description?: string | null;
  showSlug: boolean;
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
  const [pickerOpen, setPickerOpen] = useState(false);
  const [activeRailTab, setActiveRailTab] = useState<string>("");
  const [modelSearch, setModelSearch] = useState("");
  const [highlightedIdx, setHighlightedIdx] = useState(0);
  const [repoPickerOpen, setRepoPickerOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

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

  // Sync rail tab & focus search when popover opens
  useEffect(() => {
    if (!pickerOpen) return;
    setModelSearch("");
    setHighlightedIdx(0);
    if (selectedProfileId && enabledProfiles.length > 0) {
      setActiveRailTab("profiles");
    } else if (activeProvider) {
      setActiveRailTab(activeProvider.id);
    } else if (enabledProviders[0]) {
      setActiveRailTab(enabledProviders[0].id);
    }
    const raf = requestAnimationFrame(() => {
      searchInputRef.current?.focus();
    });
    return () => cancelAnimationFrame(raf);
  }, [pickerOpen, activeProvider, enabledProviders, enabledProfiles.length, selectedProfileId]);

  const railProvider =
    activeRailTab === "profiles"
      ? null
      : (enabledProviders.find((a) => a.id === activeRailTab) ?? activeProvider);

  const nonModelConfigOptions = useMemo(() => {
    if (!activeProvider) return [];
    return activeProvider.configOptions.filter(
      (opt) => opt.category !== "model" && opt.id !== "model" && opt.options.length > 0,
    );
  }, [activeProvider]);

  const thinkingOption = useMemo(
    () => nonModelConfigOptions.find(isThinkingConfigOption) ?? null,
    [nonModelConfigOptions],
  );

  const modeOption = useMemo(
    () =>
      nonModelConfigOptions.find(
        (opt) => opt.id !== thinkingOption?.id && isModeConfigOption(opt),
      ) ?? null,
    [nonModelConfigOptions, thinkingOption],
  );

  const otherConfigOptions = useMemo(
    () =>
      nonModelConfigOptions.filter(
        (opt) => opt.id !== thinkingOption?.id && opt.id !== modeOption?.id,
      ),
    [nonModelConfigOptions, thinkingOption, modeOption],
  );

  const hasInspectorPane =
    activeRailTab !== "profiles" && Boolean(activeProvider) && nonModelConfigOptions.length > 0;

  // Resolve thinking level index & display name for outer capsule
  const activeThinkingValue = thinkingOption
    ? (optionValues[thinkingOption.id] ?? thinkingOption.currentValue)
    : null;
  const activeThinkingIndex = useMemo(() => {
    if (!thinkingOption || !activeThinkingValue) return 0;
    const idx = thinkingOption.options.findIndex((c) => c.value === activeThinkingValue);
    return Math.max(idx, 0);
  }, [thinkingOption, activeThinkingValue]);
  const activeThinkingChoice = thinkingOption?.options[activeThinkingIndex] ?? null;

  // Build normalized model list for the rail-selected provider
  const providerModelItems = useMemo<ModelListItem[]>(() => {
    if (!railProvider) return [];
    const modelOpt = railProvider.configOptions.find(
      (opt) => opt.category === "model" || opt.id === "model",
    );
    const metaBySlug = new Map((modelOpt?.options ?? []).map((choice) => [choice.value, choice]));
    const orderedSlugs: string[] = [];
    const seen = new Set<string>();
    const addSlug = (slug: string | null | undefined) => {
      if (!slug || seen.has(slug)) return;
      seen.add(slug);
      orderedSlugs.push(slug);
    };

    for (const m of railProvider.models) addSlug(m);
    if (orderedSlugs.length === 0) {
      addSlug(railProvider.defaultModel || "default");
    }
    if (railProvider.id === selectedAgentId && selectedModel) {
      addSlug(selectedModel);
    }

    return orderedSlugs.map((slug) => {
      const meta = metaBySlug.get(slug);
      const label = meta?.name?.trim() || (slug === "default" ? "Provider default" : slug);
      return {
        value: slug,
        label,
        description: meta?.description ?? null,
        showSlug: label !== slug && slug !== "default",
      };
    });
  }, [railProvider, selectedAgentId, selectedModel]);

  const trimmedQuery = modelSearch.trim();
  const normalizedQuery = trimmedQuery.toLowerCase();

  const filteredModels = useMemo(() => {
    if (!normalizedQuery) return providerModelItems;
    return providerModelItems.filter(
      (item) =>
        item.label.toLowerCase().includes(normalizedQuery) ||
        item.value.toLowerCase().includes(normalizedQuery) ||
        (item.description?.toLowerCase().includes(normalizedQuery) ?? false),
    );
  }, [providerModelItems, normalizedQuery]);

  const filteredProfiles = useMemo(() => {
    if (!normalizedQuery) return enabledProfiles;
    return enabledProfiles.filter(
      (p) =>
        p.name.toLowerCase().includes(normalizedQuery) ||
        p.model.toLowerCase().includes(normalizedQuery) ||
        p.agentId.toLowerCase().includes(normalizedQuery),
    );
  }, [enabledProfiles, normalizedQuery]);

  const canOfferCustomModel =
    activeRailTab !== "profiles" &&
    Boolean(railProvider) &&
    Boolean(trimmedQuery) &&
    !providerModelItems.some(
      (item) =>
        item.value.toLowerCase() === normalizedQuery ||
        item.label.toLowerCase() === normalizedQuery,
    );

  // Clamp keyboard highlight index when search changes
  const totalVisibleChoices =
    activeRailTab === "profiles"
      ? filteredProfiles.length
      : filteredModels.length + (canOfferCustomModel ? 1 : 0);

  useEffect(() => {
    setHighlightedIdx((prev) =>
      totalVisibleChoices === 0 ? 0 : Math.max(0, Math.min(prev, totalVisibleChoices - 1)),
    );
  }, [totalVisibleChoices]);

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

  function handleSelectProviderModel(agent: AgentCatalogEntry, model: string, closeAfter = false) {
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
    if (closeAfter) {
      setPickerOpen(false);
    }
  }

  function handleRailProviderClick(agent: AgentCatalogEntry) {
    setActiveRailTab(agent.id);
    setModelSearch("");
    setHighlightedIdx(0);
    if (agent.id !== selectedAgentId || selectedProfileId) {
      const nextModel = agent.defaultModel || agent.models[0] || "default";
      handleSelectProviderModel(agent, nextModel, false);
    }
    searchInputRef.current?.focus();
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

  function handlePickerKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    // Ctrl+1..9 quick select for visible models/profiles
    if (e.ctrlKey && !e.metaKey && !e.altKey && e.key >= "1" && e.key <= "9") {
      const slot = Number.parseInt(e.key, 10) - 1;
      if (activeRailTab === "profiles") {
        const target = filteredProfiles[slot];
        if (target) {
          e.preventDefault();
          handleSelectProfile(target);
        }
      } else if (railProvider) {
        const target = filteredModels[slot];
        if (target) {
          e.preventDefault();
          handleSelectProviderModel(railProvider, target.value, true);
        }
      }
      return;
    }

    if (e.key === "ArrowDown" && totalVisibleChoices > 0) {
      e.preventDefault();
      setHighlightedIdx((prev) => (prev + 1) % totalVisibleChoices);
      return;
    }

    if (e.key === "ArrowUp" && totalVisibleChoices > 0) {
      e.preventDefault();
      setHighlightedIdx((prev) => (prev - 1 + totalVisibleChoices) % totalVisibleChoices);
      return;
    }

    if (e.key === "Enter" && document.activeElement === searchInputRef.current) {
      e.preventDefault();
      if (activeRailTab === "profiles") {
        const target = filteredProfiles[highlightedIdx];
        if (target) handleSelectProfile(target);
        return;
      }
      if (!railProvider) return;
      const target = filteredModels[highlightedIdx];
      if (target) {
        handleSelectProviderModel(railProvider, target.value, true);
      } else if (canOfferCustomModel && trimmedQuery) {
        handleSelectProviderModel(railProvider, trimmedQuery, true);
      }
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

  const capsuleModelLabel = activeProfile
    ? activeProfile.name
    : activeProvider
      ? resolveModelDisplayName(activeProvider, selectedModel)
      : isProviderLocked
        ? `${selectedAgentId} (disabled)`
        : "Select model";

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
          {/* Unified Capsule Trigger + Multi-Column Picker Popover */}
          <Popover.Root open={pickerOpen} onOpenChange={setPickerOpen}>
            <Popover.Trigger
              className={styles.agentCapsule}
              disabled={enabledProviders.length === 0}
              aria-label="Configure provider, model, thinking level, and mode"
            >
              <span className={styles.capsuleIdentity}>
                {activeProfile ? (
                  <Layers size={14} className={styles.capsuleProfileGlyph} />
                ) : (
                  <AgentIcon agent={activeProvider} size={15} showDegradedBadge />
                )}
                <span className={styles.capsuleModel}>{capsuleModelLabel}</span>
              </span>

              {thinkingOption && activeThinkingChoice && (
                <>
                  <span className={styles.capsuleDivider} aria-hidden="true" />
                  <span className={styles.capsuleEffort}>
                    <EffortSignalMeter
                      levelIndex={activeThinkingIndex}
                      totalLevels={thinkingOption.options.length}
                      size="sm"
                    />
                    <span className={styles.capsuleEffortLabel}>
                      {activeThinkingChoice.name || activeThinkingChoice.value}
                    </span>
                  </span>
                </>
              )}

              <ChevronDown size={12} className={styles.capsuleChevron} />
            </Popover.Trigger>

            <Popover.Portal>
              <Popover.Positioner side="top" align="start" sideOffset={8}>
                <Popover.Popup
                  className={styles.pickerPopup}
                  data-columns={hasInspectorPane ? "3" : "2"}
                  onKeyDown={handlePickerKeyDown}
                >
                  <div className={styles.pickerBody}>
                    {/* Left Vertical Provider Icon Rail */}
                    <div className={styles.providerRail} role="tablist" aria-label="Providers">
                      {enabledProfiles.length > 0 && (
                        <>
                          <button
                            type="button"
                            role="tab"
                            aria-selected={activeRailTab === "profiles"}
                            className={styles.railBtn}
                            data-active={activeRailTab === "profiles" ? "true" : "false"}
                            title="Agent Profiles"
                            onClick={() => {
                              setActiveRailTab("profiles");
                              setModelSearch("");
                              setHighlightedIdx(0);
                              searchInputRef.current?.focus();
                            }}
                          >
                            <Layers size={16} />
                          </button>
                          <div className={styles.railSeparator} aria-hidden="true" />
                        </>
                      )}

                      <div className={styles.railProviders}>
                        {enabledProviders.map((agent) => {
                          const isTabActive = activeRailTab === agent.id;
                          return (
                            <button
                              key={agent.id}
                              type="button"
                              role="tab"
                              aria-selected={isTabActive}
                              className={styles.railBtn}
                              data-active={isTabActive ? "true" : "false"}
                              title={agent.name}
                              onClick={() => handleRailProviderClick(agent)}
                            >
                              <AgentIcon agent={agent} size={18} showDegradedBadge />
                            </button>
                          );
                        })}
                      </div>

                      <button
                        type="button"
                        className={`${styles.railBtn} ${styles.railSettingsBtn}`}
                        title="Manage providers"
                        onClick={() => {
                          setPickerOpen(false);
                          openSettings("providers");
                        }}
                      >
                        <Settings2 size={15} />
                      </button>
                    </div>

                    {/* Center Column: Searchable Models or Profiles */}
                    <div className={styles.modelColumn}>
                      <div className={styles.pickerSearchRow}>
                        <Search size={13} className={styles.pickerSearchIcon} />
                        <input
                          ref={searchInputRef}
                          type="text"
                          className={styles.pickerSearchInput}
                          placeholder={
                            activeRailTab === "profiles"
                              ? "Search profiles..."
                              : `Search ${railProvider?.name ?? "models"}...`
                          }
                          value={modelSearch}
                          onChange={(e) => {
                            setModelSearch(e.target.value);
                            setHighlightedIdx(0);
                          }}
                        />
                        {modelSearch && (
                          <button
                            type="button"
                            className={styles.pickerSearchClear}
                            aria-label="Clear search"
                            onClick={() => {
                              setModelSearch("");
                              searchInputRef.current?.focus();
                            }}
                          >
                            <X size={12} />
                          </button>
                        )}
                      </div>

                      <div className={styles.modelList} role="listbox">
                        {activeRailTab === "profiles" ? (
                          filteredProfiles.length === 0 ? (
                            <div className={styles.modelEmpty}>No matching profiles</div>
                          ) : (
                            filteredProfiles.map((profile, idx) => {
                              const prov = enabledProviders.find((a) => a.id === profile.agentId);
                              const isSelected = selectedProfileId === profile.id;
                              const isHighlighted = idx === highlightedIdx;
                              return (
                                <button
                                  key={profile.id}
                                  type="button"
                                  role="option"
                                  aria-selected={isSelected}
                                  className={styles.modelRow}
                                  data-selected={isSelected ? "true" : "false"}
                                  data-highlighted={isHighlighted ? "true" : "false"}
                                  onMouseEnter={() => setHighlightedIdx(idx)}
                                  onClick={() => handleSelectProfile(profile)}
                                >
                                  <span className={styles.modelRowMain}>
                                    <AgentIcon agent={prov} size={15} />
                                    <span className={styles.modelRowText}>
                                      <span className={styles.modelRowName}>{profile.name}</span>
                                      <span className={styles.modelRowSub}>
                                        {resolveModelDisplayName(prov, profile.model)}
                                        {profile.readOnly ? " · Read-only" : ""}
                                      </span>
                                    </span>
                                  </span>
                                  <span className={styles.modelRowMeta}>
                                    {isSelected && (
                                      <Check size={13} className={styles.modelCheck} />
                                    )}
                                    {idx < 9 && (
                                      <kbd className={styles.shortcutKey}>^{idx + 1}</kbd>
                                    )}
                                  </span>
                                </button>
                              );
                            })
                          )
                        ) : (
                          <>
                            {filteredModels.length === 0 && !canOfferCustomModel ? (
                              <div className={styles.modelEmpty}>No matching models</div>
                            ) : (
                              filteredModels.map((item, idx) => {
                                const isSelected =
                                  !selectedProfileId &&
                                  railProvider?.id === selectedAgentId &&
                                  selectedModel === item.value;
                                const isHighlighted = idx === highlightedIdx;
                                return (
                                  <button
                                    key={item.value}
                                    type="button"
                                    role="option"
                                    aria-selected={isSelected}
                                    className={styles.modelRow}
                                    data-selected={isSelected ? "true" : "false"}
                                    data-highlighted={isHighlighted ? "true" : "false"}
                                    title={item.description ?? item.value}
                                    onMouseEnter={() => setHighlightedIdx(idx)}
                                    onClick={() => {
                                      if (!railProvider) return;
                                      const shouldClose = isSelected || !hasInspectorPane;
                                      handleSelectProviderModel(
                                        railProvider,
                                        item.value,
                                        shouldClose,
                                      );
                                    }}
                                  >
                                    <span className={styles.modelRowMain}>
                                      <span className={styles.modelRowText}>
                                        <span className={styles.modelRowName}>{item.label}</span>
                                        {item.showSlug && (
                                          <span className={`${styles.modelRowSub} mono`}>
                                            {item.value}
                                          </span>
                                        )}
                                      </span>
                                    </span>
                                    <span className={styles.modelRowMeta}>
                                      {isSelected && (
                                        <Check size={13} className={styles.modelCheck} />
                                      )}
                                      {idx < 9 && (
                                        <kbd className={styles.shortcutKey}>^{idx + 1}</kbd>
                                      )}
                                    </span>
                                  </button>
                                );
                              })
                            )}

                            {canOfferCustomModel && railProvider && (
                              <button
                                type="button"
                                className={`${styles.modelRow} ${styles.customModelRow}`}
                                data-highlighted={
                                  highlightedIdx === filteredModels.length ? "true" : "false"
                                }
                                onMouseEnter={() => setHighlightedIdx(filteredModels.length)}
                                onClick={() => {
                                  handleSelectProviderModel(railProvider, trimmedQuery, true);
                                }}
                              >
                                <span className={styles.modelRowMain}>
                                  <Plus size={13} color="var(--brand-gold)" />
                                  <span className={styles.modelRowName}>
                                    Use custom model <span className="mono">{trimmedQuery}</span>
                                  </span>
                                </span>
                              </button>
                            )}
                          </>
                        )}
                      </div>
                    </div>

                    {/* Right Column: Thinking Level Detent Slider & ACP Session Mode */}
                    {hasInspectorPane && (
                      <div className={styles.inspectorColumn}>
                        {thinkingOption && (
                          <div className={styles.inspectorSection}>
                            <ThinkingEffortSlider
                              option={thinkingOption}
                              value={optionValues[thinkingOption.id] ?? thinkingOption.currentValue}
                              onChange={(val) => handleOptionChange(thinkingOption.id, val)}
                            />
                          </div>
                        )}

                        {modeOption && (
                          <div className={styles.inspectorSection}>
                            <div className={styles.inspectorHeader}>
                              <span className={styles.inspectorTitle}>{modeOption.name}</span>
                              <span className={styles.inspectorTag}>ACP</span>
                            </div>
                            {modeOption.options.length <= 3 ? (
                              <div className={styles.modeSegmented}>
                                {modeOption.options.map((ch) => {
                                  const active =
                                    (optionValues[modeOption.id] ?? modeOption.currentValue) ===
                                    ch.value;
                                  return (
                                    <button
                                      key={ch.value}
                                      type="button"
                                      aria-pressed={active}
                                      className={styles.modeSegmentBtn}
                                      data-active={active ? "true" : "false"}
                                      title={ch.description ?? ch.name}
                                      onClick={() => handleOptionChange(modeOption.id, ch.value)}
                                    >
                                      {ch.name || ch.value}
                                    </button>
                                  );
                                })}
                              </div>
                            ) : (
                              <div className={styles.modeList}>
                                {modeOption.options.map((ch) => {
                                  const active =
                                    (optionValues[modeOption.id] ?? modeOption.currentValue) ===
                                    ch.value;
                                  return (
                                    <button
                                      key={ch.value}
                                      type="button"
                                      className={styles.modeListRow}
                                      data-active={active ? "true" : "false"}
                                      title={ch.description ?? ch.name}
                                      onClick={() => handleOptionChange(modeOption.id, ch.value)}
                                    >
                                      <span>{ch.name || ch.value}</span>
                                      {active && <Check size={12} className={styles.modelCheck} />}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        )}

                        {otherConfigOptions.map((opt) => (
                          <div key={opt.id} className={styles.inspectorSection}>
                            <div className={styles.inspectorHeader}>
                              <span className={styles.inspectorTitle}>{opt.name}</span>
                              {opt.category && (
                                <span className={styles.inspectorTag}>{opt.category}</span>
                              )}
                            </div>
                            {opt.options.length <= 3 ? (
                              <div className={styles.modeSegmented}>
                                {opt.options.map((ch) => {
                                  const active =
                                    (optionValues[opt.id] ?? opt.currentValue) === ch.value;
                                  return (
                                    <button
                                      key={ch.value}
                                      type="button"
                                      aria-pressed={active}
                                      className={styles.modeSegmentBtn}
                                      data-active={active ? "true" : "false"}
                                      title={ch.description ?? ch.name}
                                      onClick={() => handleOptionChange(opt.id, ch.value)}
                                    >
                                      {ch.name || ch.value}
                                    </button>
                                  );
                                })}
                              </div>
                            ) : (
                              <div className={styles.modeList}>
                                {opt.options.map((ch) => {
                                  const active =
                                    (optionValues[opt.id] ?? opt.currentValue) === ch.value;
                                  return (
                                    <button
                                      key={ch.value}
                                      type="button"
                                      className={styles.modeListRow}
                                      data-active={active ? "true" : "false"}
                                      onClick={() => handleOptionChange(opt.id, ch.value)}
                                    >
                                      <span>{ch.name || ch.value}</span>
                                      {active && <Check size={12} className={styles.modelCheck} />}
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Popover Bottom Utility Bar: Vael Tool Approval + Secondary Context */}
                  <div className={styles.pickerFooter}>
                    <div className={styles.approvalGroup}>
                      <span className={styles.approvalLabel}>
                        <Shield size={12} />
                        Approval
                      </span>
                      <div className={styles.approvalPills}>
                        {(["ask", "auto_edits", "full_auto"] as PermissionMode[]).map((m) => {
                          const active = permissionMode === m;
                          return (
                            <button
                              key={m}
                              type="button"
                              aria-pressed={active}
                              className={styles.approvalBtn}
                              data-active={active ? "true" : "false"}
                              title={PERMISSION_MODE_META[m].description}
                              onClick={() => handlePermissionChange(m)}
                            >
                              {PERMISSION_MODE_META[m].shortLabel}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <div className={styles.pickerFooterRight}>
                      {mode === "reply" && (
                        <VaelSelect
                          variant="pill"
                          ariaLabel="Run Role"
                          value={role}
                          onChange={(val) => setRole(val as RunRole)}
                          options={[
                            { value: "lead", label: "Lead", description: "Primary orchestrator" },
                            {
                              value: "worker",
                              label: "Worker",
                              description: "Focused repo implementation",
                            },
                            {
                              value: "reviewer",
                              label: "Reviewer",
                              description: "Independent review pass",
                            },
                            {
                              value: "researcher",
                              label: "Researcher",
                              description: "Read-only exploration",
                            },
                          ]}
                        />
                      )}

                      {mode === "draft" && onlineNodes.length > 1 && (
                        <VaelSelect
                          variant="pill"
                          ariaLabel="Target Execution Node"
                          prefix={<Server size={12} />}
                          value={selectedNodeId}
                          onChange={setSelectedNodeId}
                          options={[
                            {
                              value: "",
                              label: "Auto machine",
                              description: "Route to preferred online node",
                            },
                            ...onlineNodes.map((n) => ({
                              value: n.id,
                              label: n.name,
                              description: `${n.os} · ${n.arch}`,
                            })),
                          ]}
                        />
                      )}
                    </div>
                  </div>
                </Popover.Popup>
              </Popover.Positioner>
            </Popover.Portal>
          </Popover.Root>

          {/* Quiet Task Context Trigger: Pre-mount repos (draft) or CWD scope (reply with repos) */}
          {mode === "draft" && repos.length > 0 && (
            <Popover.Root open={repoPickerOpen} onOpenChange={setRepoPickerOpen}>
              <Popover.Trigger className={styles.contextTrigger}>
                <FolderGit2 size={12} />
                <span>
                  {selectedRepos.length === 0
                    ? "Repo-less"
                    : `${selectedRepos.length} repo${selectedRepos.length > 1 ? "s" : ""}`}
                </span>
                <ChevronDown size={11} style={{ opacity: 0.65 }} />
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Positioner side="top" align="start" sideOffset={8}>
                  <Popover.Popup className={styles.popoverPopup}>
                    <div className={styles.popoverSectionLabel}>
                      Pre-mount repositories (optional)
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

          {mode === "reply" && mountedRepos.length > 0 && (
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
          )}
        </div>

        <div className={styles.composerActions}>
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
