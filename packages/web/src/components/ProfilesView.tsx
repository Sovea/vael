import { useT } from "@vael/i18n/react";
import {
  type AgentConfigOption,
  type AgentProfile,
  type DelegationPolicy,
  evaluatePresetSchedulability,
  isValidAcpOptionValue,
  modelFamilyLabel,
  modelFamilyOf,
  type OrchestratorPreview,
  type OrchestratorReadyAgent,
  type PermissionMode,
} from "@vael/shared";
import { Eye, Lock, Plus, SlidersHorizontal, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { vaelApi } from "../api/client.js";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/orchestrator.module.css";
import {
  AlertDialog,
  Button,
  Dialog,
  Input,
  OptionCardGroup,
  type OptionCardItem,
  SegmentedControl,
  Select,
  Switch,
  toast,
} from "../ui/index.js";
import { AgentIcon } from "./AgentIcon.js";
import { OrchestrationStatsPanel } from "./OrchestrationStatsPanel.js";

type PresetPermissionChoice = "read_only" | PermissionMode;

interface PresetDraft {
  id: string;
  isNew: boolean;
  name: string;
  routeWhen: string;
  agentId: string;
  model: string;
  providerOptions: Record<string, string>;
  permissionChoice: PresetPermissionChoice;
  nodeTagsText: string;
  enabled: boolean;
}

interface FleetProviderAggregate {
  agentId: string;
  name: string;
  defaultModel: string | null;
  models: string[];
  configOptions: AgentConfigOption[];
  nodeNames: string[];
}

function profileToDraft(p: AgentProfile): PresetDraft {
  return {
    id: p.id,
    isNew: false,
    name: p.name,
    routeWhen: p.description,
    agentId: p.agentId,
    model: p.model,
    providerOptions: { ...p.providerOptions },
    permissionChoice: p.readOnly ? "read_only" : p.permissionMode,
    nodeTagsText: p.nodeTags.join(", "),
    enabled: p.enabled,
  };
}

export function ProfilesView() {
  const { t } = useT();
  const profiles = useVaelStore((s) => s.profiles);
  const agents = useVaelStore((s) => s.agents);
  const agentsByNode = useVaelStore((s) => s.agentsByNode);
  const nodes = useVaelStore((s) => s.nodes);
  const settings = useVaelStore((s) => s.settings);
  const updateSettings = useVaelStore((s) => s.updateSettings);
  const upsertProfile = useVaelStore((s) => s.upsertProfile);
  const deleteProfile = useVaelStore((s) => s.deleteProfile);
  const openSettings = useVaelStore((s) => s.openSettings);

  const [preview, setPreview] = useState<OrchestratorPreview | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(true);
  const [policyBusy, setPolicyBusy] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);

  const [draft, setDraft] = useState<PresetDraft | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<AgentProfile | null>(null);
  const [deleting, setDeleting] = useState(false);

  const delegationPolicy: DelegationPolicy = settings?.delegationPolicy ?? "auto";

  const policyOptions = useMemo<Array<OptionCardItem<DelegationPolicy>>>(
    () => [
      {
        value: "auto",
        label: t("fleet.orchestrator.policyAutoLabel"),
        description: t("fleet.orchestrator.policyAutoDesc"),
      },
      {
        value: "same_model",
        label: t("fleet.orchestrator.policySameModelLabel"),
        description: t("fleet.orchestrator.policySameModelDesc"),
      },
      {
        value: "manual",
        label: t("fleet.orchestrator.policyManualLabel"),
        description: t("fleet.orchestrator.policyManualDesc"),
      },
    ],
    [t],
  );

  const permissionChoices = useMemo<
    Array<{ value: PresetPermissionChoice; label: string; hint: string }>
  >(
    () => [
      {
        value: "read_only",
        label: t("fleet.orchestrator.permReadOnlyLabel"),
        hint: t("fleet.orchestrator.permReadOnlyHint"),
      },
      {
        value: "ask",
        label: t("fleet.orchestrator.permAskLabel"),
        hint: t("fleet.orchestrator.permAskHint"),
      },
      {
        value: "auto_edits",
        label: t("fleet.orchestrator.permAutoEditsLabel"),
        hint: t("fleet.orchestrator.permAutoEditsHint"),
      },
      {
        value: "full_auto",
        label: t("fleet.orchestrator.permFullAutoLabel"),
        hint: t("fleet.orchestrator.permFullAutoHint"),
      },
    ],
    [t],
  );

  function formatPermissionBadge(p: AgentProfile): string {
    if (p.readOnly) return t("fleet.orchestrator.permReadOnlyLabel");
    if (p.permissionMode === "auto_edits") return t("fleet.orchestrator.permAutoEditsLabel");
    if (p.permissionMode === "full_auto") return t("fleet.orchestrator.permFullAutoLabel");
    return t("fleet.orchestrator.permAskLabel");
  }

  // Sort nodes: online first, then by name
  const sortedNodes = useMemo(
    () =>
      [...nodes].sort((a, b) => {
        if (a.status !== b.status) return a.status === "online" ? -1 : 1;
        return a.name.localeCompare(b.name);
      }),
    [nodes],
  );

  const onlineNodes = useMemo(
    () => sortedNodes.filter((n) => n.status === "online"),
    [sortedNodes],
  );

  // Trigger live orchestrator preview whenever policy, fleet, or presets change
  const previewRefreshKey = useMemo(() => {
    const nodeSig = nodes.map((n) => `${n.id}:${n.status}:${n.tags.join(",")}`).join("|");
    const profileSig = profiles.map((p) => `${p.id}:${p.updatedAt}:${p.enabled ? 1 : 0}`).join(",");
    return `${delegationPolicy}::${nodeSig}::${agents.length}::${profileSig}`;
  }, [delegationPolicy, nodes, agents.length, profiles]);

  useEffect(() => {
    if (!previewRefreshKey) return;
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
  }, [previewRefreshKey]);

  // Authoritative ready agents from preview, falling back to cached store catalogs while loading
  const readyAgents = useMemo<OrchestratorReadyAgent[]>(() => {
    if (preview) return preview.readyAgents;
    const out: OrchestratorReadyAgent[] = [];
    const seen = new Set<string>();
    for (const node of onlineNodes) {
      const catalog = agentsByNode[node.id] ?? (onlineNodes.length === 1 ? agents : []);
      for (const a of catalog) {
        if (!a.configured || !a.enabled) continue;
        const key = `${node.id}:${a.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          nodeId: node.id,
          nodeName: node.name,
          nodeTags: node.tags,
          agentId: a.id,
          name: a.name,
          defaultModel: a.defaultModel ?? null,
          models: [...new Set([...a.models, ...a.customModels])],
          permissionMode: a.permissionMode,
          status: a.lastProbeStatus ?? null,
          configOptions: a.configOptions.filter(
            (opt) => opt.category !== "model" && opt.id.toLowerCase() !== "model",
          ),
        });
      }
    }
    return out;
  }, [preview, onlineNodes, agentsByNode, agents]);

  const readyAgentsByNode = useMemo(() => {
    const map = new Map<string, OrchestratorReadyAgent[]>();
    for (const a of readyAgents) {
      const list = map.get(a.nodeId) ?? [];
      list.push(a);
      map.set(a.nodeId, list);
    }
    return map;
  }, [readyAgents]);

  // Catalog lookup for icons & names
  const catalogByAgentId = useMemo(() => {
    const map = new Map<string, (typeof agents)[number]>();
    for (const list of Object.values(agentsByNode)) {
      for (const a of list) {
        if (!map.has(a.id) || a.icon) map.set(a.id, a);
      }
    }
    for (const a of agents) {
      if (!map.has(a.id) || a.icon) map.set(a.id, a);
    }
    return map;
  }, [agents, agentsByNode]);

  // Aggregated ready providers across all online machines (for the Pin / Configure Preset dialog)
  const fleetProviders = useMemo<FleetProviderAggregate[]>(() => {
    const map = new Map<string, FleetProviderAggregate>();
    for (const ra of readyAgents) {
      const existing = map.get(ra.agentId);
      if (!existing) {
        map.set(ra.agentId, {
          agentId: ra.agentId,
          name: ra.name,
          defaultModel: ra.defaultModel,
          models: [...ra.models],
          configOptions: [...ra.configOptions],
          nodeNames: [ra.nodeName],
        });
      } else {
        for (const m of ra.models) {
          if (!existing.models.includes(m)) existing.models.push(m);
        }
        if (!existing.defaultModel && ra.defaultModel) {
          existing.defaultModel = ra.defaultModel;
        }
        for (const opt of ra.configOptions) {
          if (!existing.configOptions.some((o) => o.id === opt.id)) {
            existing.configOptions.push(opt);
          }
        }
        if (!existing.nodeNames.includes(ra.nodeName)) {
          existing.nodeNames.push(ra.nodeName);
        }
      }
    }
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [readyAgents]);

  const readyFamilies = useMemo(() => {
    const set = new Set<string>();
    for (const a of readyAgents) {
      set.add(modelFamilyOf(a.agentId, a.defaultModel ?? a.models[0] ?? "default"));
    }
    return set;
  }, [readyAgents]);

  const availableNodeTags = useMemo(() => {
    const tags = new Set<string>();
    for (const n of nodes) {
      for (const t of n.tags) {
        if (t.trim()) tags.add(t.trim());
      }
    }
    return [...tags].sort((a, b) => a.localeCompare(b));
  }, [nodes]);

  const schedulabilityById = useMemo(() => {
    const onlineSummaries = onlineNodes.map((n) => ({
      id: n.id,
      name: n.name,
      tags: n.tags,
      agents: n.agents,
    }));
    const unschedMap = new Map(
      (preview?.unschedulablePresets ?? []).map((u) => [u.profileId, u.reason]),
    );
    const map = new Map<string, { schedulable: boolean; reason: string | null }>();
    for (const p of profiles) {
      if (!p.enabled) {
        map.set(p.id, { schedulable: false, reason: t("common.status.disabled") });
        continue;
      }
      if (preview) {
        const reason = unschedMap.get(p.id) ?? null;
        map.set(p.id, { schedulable: reason === null, reason });
      } else {
        const providerName = catalogByAgentId.get(p.agentId)?.name;
        const evalRes = evaluatePresetSchedulability(p, readyAgents, {
          onlineNodes: onlineSummaries,
          providerName,
        });
        map.set(p.id, { schedulable: evalRes.schedulable, reason: evalRes.reason });
      }
    }
    return map;
  }, [profiles, onlineNodes, preview, readyAgents, catalogByAgentId, t]);

  const schedulablePresetCount = useMemo(
    () => profiles.filter((p) => p.enabled && schedulabilityById.get(p.id)?.schedulable).length,
    [profiles, schedulabilityById],
  );

  const unschedulableEnabledCount = useMemo(
    () => profiles.filter((p) => p.enabled && !schedulabilityById.get(p.id)?.schedulable).length,
    [profiles, schedulabilityById],
  );

  // Dialog helpers
  function openNewPreset(prefill?: { agentId?: string; nodeTag?: string }) {
    const targetProv =
      (prefill?.agentId
        ? fleetProviders.find((p) => p.agentId === prefill.agentId)
        : fleetProviders[0]) ?? fleetProviders[0];
    setFormError(null);
    setDraft({
      id: "",
      isNew: true,
      name: "",
      routeWhen: "",
      agentId: targetProv?.agentId ?? "",
      model: targetProv?.defaultModel || targetProv?.models[0] || "default",
      providerOptions: {},
      permissionChoice: "read_only",
      nodeTagsText: prefill?.nodeTag ?? "",
      enabled: true,
    });
  }

  function openEditPreset(profile: AgentProfile) {
    setFormError(null);
    setDraft(profileToDraft(profile));
  }

  const boundProvider = useMemo(
    () => fleetProviders.find((p) => p.agentId === draft?.agentId) ?? null,
    [fleetProviders, draft?.agentId],
  );

  const providerSelectOptions = useMemo(() => {
    const opts = fleetProviders.map((p) => ({
      value: p.agentId,
      label: p.name,
      badge:
        p.nodeNames.length === 1
          ? p.nodeNames[0]
          : t("fleet.orchestrator.machinesCount", { count: p.nodeNames.length }),
    }));
    if (draft?.agentId && !opts.some((o) => o.value === draft.agentId)) {
      opts.unshift({
        value: draft.agentId,
        label: catalogByAgentId.get(draft.agentId)?.name ?? draft.agentId,
        badge: t("common.status.offline"),
      });
    }
    return opts;
  }, [fleetProviders, draft?.agentId, catalogByAgentId, t]);

  const modelSelectOptions = useMemo(() => {
    const set = new Set<string>(["default", ...(boundProvider?.models ?? [])]);
    if (boundProvider?.defaultModel) set.add(boundProvider.defaultModel);
    if (draft?.model) set.add(draft.model);
    return [...set].map((m) => ({
      value: m,
      label: m === "default" ? t("fleet.orchestrator.providerDefault") : m,
      badge:
        m !== "default" && m === boundProvider?.defaultModel
          ? t("fleet.orchestrator.defaultBadge")
          : undefined,
      mono: m !== "default",
    }));
  }, [boundProvider, draft?.model, t]);

  const activeTagsSet = useMemo(() => {
    if (!draft) return new Set<string>();
    return new Set(
      draft.nodeTagsText
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean),
    );
  }, [draft]);

  function toggleDraftNodeTag(tag: string) {
    if (!draft) return;
    const next = new Set(activeTagsSet);
    if (next.has(tag)) next.delete(tag);
    else next.add(tag);
    setDraft({ ...draft, nodeTagsText: [...next].join(", ") });
  }

  async function handlePolicyChange(nextPolicy: DelegationPolicy) {
    if (nextPolicy === delegationPolicy) return;
    setPolicyBusy(true);
    try {
      await updateSettings({ delegationPolicy: nextPolicy });
      toast.info(
        t("fleet.orchestrator.toastPolicySet", {
          policy:
            nextPolicy === "auto"
              ? t("fleet.orchestrator.policyAutoLabel")
              : nextPolicy === "same_model"
                ? t("fleet.orchestrator.policySameModelLabel")
                : t("fleet.orchestrator.policyManualLabel"),
        }),
      );
    } catch (err) {
      toast.error(
        t("fleet.orchestrator.toastPolicyError"),
        err instanceof Error ? err.message : undefined,
      );
    } finally {
      setPolicyBusy(false);
    }
  }

  async function handleTogglePresetEnabled(profile: AgentProfile, nextEnabled: boolean) {
    setTogglingId(profile.id);
    try {
      await upsertProfile({
        id: profile.id,
        name: profile.name,
        description: profile.description,
        role: "worker",
        agentId: profile.agentId,
        model: profile.model,
        providerOptions: profile.providerOptions,
        permissionMode: profile.permissionMode,
        readOnly: profile.readOnly,
        nodeTags: profile.nodeTags,
        instructions: "",
        enabled: nextEnabled,
      });
      toast.info(
        nextEnabled
          ? t("fleet.orchestrator.toastPresetEnabled", { name: profile.name })
          : t("fleet.orchestrator.toastPresetDisabled", { name: profile.name }),
      );
    } catch (err) {
      toast.error(
        t("fleet.orchestrator.toastPresetUpdateError"),
        err instanceof Error ? err.message : undefined,
      );
    } finally {
      setTogglingId(null);
    }
  }

  async function handleSaveDraft(e: React.FormEvent) {
    e.preventDefault();
    if (!draft) return;
    if (!draft.agentId) {
      setFormError(t("fleet.orchestrator.errorSelectProvider"));
      return;
    }
    const provName =
      boundProvider?.name ?? catalogByAgentId.get(draft.agentId)?.name ?? draft.agentId;
    const resolvedName =
      draft.name.trim() ||
      (draft.permissionChoice === "read_only"
        ? t("fleet.orchestrator.defaultPresetNameReadOnly", { provider: provName })
        : t("fleet.orchestrator.defaultPresetName", { provider: provName }));

    setSaving(true);
    setFormError(null);
    try {
      const cleanedOptions: Record<string, string> = {};
      for (const [k, v] of Object.entries(draft.providerOptions)) {
        if (v && v !== "__inherit__") cleanedOptions[k] = v;
      }
      const isReadOnly = draft.permissionChoice === "read_only";
      const permissionMode: PermissionMode =
        draft.permissionChoice === "read_only" ? "ask" : draft.permissionChoice;

      const saved = await upsertProfile({
        id: draft.id.trim() || undefined,
        name: resolvedName,
        description: draft.routeWhen.trim(),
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
      setDraft(null);
      toast.success(
        draft.isNew
          ? t("fleet.orchestrator.toastPresetPinned", { id: saved.id })
          : t("fleet.orchestrator.toastPresetSaved", { id: saved.id }),
        t("fleet.orchestrator.toastPresetSyncNote"),
      );
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  async function handleConfirmDelete() {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await deleteProfile(deleteTarget.id);
      if (draft?.id === deleteTarget.id) setDraft(null);
      toast.info(t("fleet.orchestrator.toastPresetDeleted", { id: deleteTarget.id }));
      setDeleteTarget(null);
    } catch (err) {
      toast.error(
        t("fleet.orchestrator.toastPresetDeleteError"),
        err instanceof Error ? err.message : undefined,
      );
    } finally {
      setDeleting(false);
    }
  }

  const activePermissionMeta =
    permissionChoices.find((c) => c.value === draft?.permissionChoice) ?? permissionChoices[0];

  const promptStatusLabel =
    delegationPolicy === "manual"
      ? t("fleet.orchestrator.promptStatusManual")
      : delegationPolicy === "same_model"
        ? t("fleet.orchestrator.promptStatusSameModel")
        : t("fleet.orchestrator.promptStatusAuto");

  return (
    <div className={styles.pageScroll}>
      <div className={styles.pageInner}>
        <header className={styles.pageHeader}>
          <div className={styles.pageHeaderCopy}>
            <h1 className={styles.pageTitle}>{t("fleet.orchestrator.title")}</h1>
            <p className={styles.pageSubtitle}>{t("fleet.orchestrator.subtitle")}</p>
          </div>
          <div className={styles.readinessPill}>
            <span
              className={styles.statusDot}
              data-tone={
                onlineNodes.length > 0 && fleetProviders.length > 0
                  ? onlineNodes.length === nodes.length
                    ? "online"
                    : "warn"
                  : "offline"
              }
            />
            <span>
              {t("fleet.orchestrator.readinessPill", {
                providers: fleetProviders.length,
                machines: onlineNodes.length,
              })}
            </span>
          </div>
        </header>

        {/* Layer 1: Delegation Policy */}
        <section className={styles.section}>
          <div className={styles.sectionHeader}>
            <div className={styles.sectionTitleGroup}>
              <h2 className={styles.sectionTitle}>{t("fleet.orchestrator.policyTitle")}</h2>
              <span className={styles.sectionCaption}>{t("fleet.orchestrator.policyCaption")}</span>
            </div>
          </div>

          <div className={styles.ledger}>
            <div className={styles.policyBody}>
              <OptionCardGroup
                className={styles.policyGrid}
                value={delegationPolicy}
                options={policyOptions}
                disabled={policyBusy}
                ariaLabel={t("fleet.orchestrator.policyTitle")}
                onChange={(next) => void handlePolicyChange(next)}
              />
            </div>

            <div className={styles.policyFooter}>
              <div className={styles.policyMetrics}>
                <span className={styles.metricItem}>
                  <span
                    className={styles.statusDot}
                    data-tone={readyFamilies.size > 0 ? "online" : "offline"}
                  />
                  <span className={styles.metricValue}>{readyFamilies.size}</span>
                  <span>
                    {t("fleet.orchestrator.metricModelFamilies", { count: readyFamilies.size })}
                  </span>
                </span>
                <span className={styles.metricItem}>
                  <span
                    className={styles.statusDot}
                    data-tone={
                      unschedulableEnabledCount > 0
                        ? "warn"
                        : schedulablePresetCount > 0
                          ? "online"
                          : "offline"
                    }
                  />
                  <span className={styles.metricValue}>
                    {schedulablePresetCount}/{profiles.length}
                  </span>
                  <span>{t("fleet.orchestrator.metricPresetsSchedulable")}</span>
                </span>
                <span className={styles.metricItem}>
                  <span>{t("fleet.orchestrator.metricCrossFamilyLabel")}</span>
                  <span className={styles.metricValue}>
                    {delegationPolicy === "auto"
                      ? t("common.status.enabled")
                      : delegationPolicy === "same_model"
                        ? t("fleet.orchestrator.crossFamilySameModel")
                        : t("fleet.orchestrator.crossFamilyExplicitOnly")}
                  </span>
                </span>
              </div>

              {preview?.profilesFingerprint && (
                <span className={styles.fingerprintBadge}>
                  sync fp: {preview.profilesFingerprint.slice(0, 8)}
                </span>
              )}
            </div>
          </div>
        </section>

        {/* Layer 2: Live Fleet (Zero-Config Dispatchable Resources) */}
        <section className={styles.section}>
          <div className={styles.sectionHeader}>
            <div className={styles.sectionTitleGroup}>
              <h2 className={styles.sectionTitle}>{t("fleet.orchestrator.liveFleetTitle")}</h2>
              <span className={styles.sectionCaption}>
                {t("fleet.orchestrator.liveFleetCaption")}
              </span>
            </div>
            <Button variant="ghost" size="sm" onClick={() => openSettings("providers")}>
              {t("fleet.orchestrator.manageProviders")}
            </Button>
          </div>

          <div className={styles.ledger}>
            {sortedNodes.length === 0 ? (
              <div className={styles.fleetEmpty}>
                <div className={styles.emptyCopy}>
                  <strong className={styles.emptyTitle}>
                    {t("fleet.orchestrator.emptyNoNodesTitle")}
                  </strong>
                  <span className={styles.emptyDesc}>
                    {t("fleet.orchestrator.emptyNoNodesDesc")}
                  </span>
                </div>
                <Button variant="primary" size="sm" onClick={() => openSettings("nodes")}>
                  {t("fleet.orchestrator.openMachines")}
                </Button>
              </div>
            ) : fleetProviders.length === 0 && onlineNodes.length > 0 ? (
              <div className={styles.fleetEmpty}>
                <div className={styles.emptyCopy}>
                  <strong className={styles.emptyTitle}>
                    {t("fleet.orchestrator.emptyNoProvidersTitle")}
                  </strong>
                  <span className={styles.emptyDesc}>
                    {t("fleet.orchestrator.emptyNoProvidersDesc")}
                  </span>
                </div>
                <Button variant="primary" size="sm" onClick={() => openSettings("providers")}>
                  {t("fleet.orchestrator.openProviders")}
                </Button>
              </div>
            ) : (
              sortedNodes.map((node) => {
                const isOnline = node.status === "online";
                const nodeProviders = readyAgentsByNode.get(node.id) ?? [];
                return (
                  <div
                    key={node.id}
                    className={styles.fleetNodeBlock}
                    data-online={isOnline ? "true" : "false"}
                  >
                    <div className={styles.fleetNodeHeader}>
                      <div className={styles.fleetNodeLeft}>
                        <span
                          className={styles.statusDot}
                          data-tone={isOnline ? "online" : "offline"}
                        />
                        <span className={styles.fleetNodeName}>{node.name}</span>
                        <span className={`${styles.tag} ${styles.tagMono}`}>
                          {node.os}/{node.arch}
                        </span>
                        {node.tags.map((tag) => (
                          <span key={tag} className={`${styles.tag} ${styles.tagMono}`}>
                            {tag}
                          </span>
                        ))}
                      </div>
                      <span
                        className={styles.fleetNodeState}
                        data-online={isOnline ? "true" : "false"}
                      >
                        {isOnline
                          ? t("common.status.online")
                          : t("fleet.orchestrator.nodeOfflineFiltered")}
                      </span>
                    </div>

                    {isOnline &&
                      (nodeProviders.length === 0 ? (
                        <div className={styles.fleetEmpty}>
                          <span className={styles.emptyDesc}>
                            {t("fleet.orchestrator.nodeNoProviders")}
                          </span>
                        </div>
                      ) : (
                        <div>
                          {nodeProviders.map((ra) => {
                            const modelLabel = ra.defaultModel || ra.models[0] || "default";
                            const family = modelFamilyLabel(modelFamilyOf(ra.agentId, modelLabel));
                            const catalogEntry = catalogByAgentId.get(ra.agentId);
                            const dispatchTone =
                              delegationPolicy === "manual" ? undefined : "online";
                            const dispatchText =
                              delegationPolicy === "manual"
                                ? t("fleet.orchestrator.manualOnly")
                                : t("fleet.orchestrator.dispatchable");

                            return (
                              <div
                                key={`${node.id}:${ra.agentId}`}
                                className={styles.fleetProviderRow}
                                data-dimmed={delegationPolicy === "manual" ? "true" : "false"}
                              >
                                <div className={styles.providerIdentity}>
                                  <AgentIcon
                                    agent={
                                      catalogEntry ?? {
                                        id: ra.agentId,
                                        name: ra.name,
                                        icon: null,
                                        lastProbeStatus: ra.status,
                                      }
                                    }
                                    size={18}
                                  />
                                  <span className={styles.providerName}>{ra.name}</span>
                                </div>
                                <span className={styles.providerModel}>{modelLabel}</span>
                                <div className={styles.providerFlags}>
                                  <span className={styles.tag}>{family}</span>
                                  <span className={styles.tag} data-tone={dispatchTone}>
                                    {dispatchText}
                                  </span>
                                </div>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  onClick={() =>
                                    openNewPreset({
                                      agentId: ra.agentId,
                                      nodeTag: node.tags[0],
                                    })
                                  }
                                >
                                  {t("fleet.orchestrator.pinPreset")}
                                </Button>
                              </div>
                            );
                          })}
                        </div>
                      ))}
                  </div>
                );
              })
            )}
          </div>
        </section>

        {/* Layer 3: Execution Presets (Optional Runtime Pins) */}
        <section className={styles.section}>
          <div className={styles.sectionHeader}>
            <div className={styles.sectionTitleGroup}>
              <h2 className={styles.sectionTitle}>{t("fleet.orchestrator.presetsTitle")}</h2>
              <span className={styles.sectionCaption}>
                {t("fleet.orchestrator.presetsCaption")}
              </span>
            </div>
            <Button
              variant="primary"
              size="sm"
              disabled={fleetProviders.length === 0}
              onClick={() => openNewPreset()}
            >
              <Plus size={13} /> {t("fleet.orchestrator.pinPreset")}
            </Button>
          </div>

          <div className={styles.ledger}>
            {profiles.length === 0 ? (
              <div className={styles.fleetEmpty}>
                <div className={styles.emptyCopy}>
                  <strong className={styles.emptyTitle}>
                    {t("fleet.orchestrator.emptyPresetsTitle")}
                  </strong>
                  <span className={styles.emptyDesc}>
                    {fleetProviders.length > 0
                      ? t("fleet.orchestrator.emptyPresetsDescWithCount", {
                          count: fleetProviders.length,
                        })
                      : t("fleet.orchestrator.emptyPresetsDescGeneric")}
                  </span>
                </div>
                {fleetProviders.length > 0 && (
                  <Button size="sm" onClick={() => openNewPreset()}>
                    <Plus size={13} /> {t("fleet.orchestrator.pinFirstPreset")}
                  </Button>
                )}
              </div>
            ) : (
              profiles.map((p) => {
                const sched = schedulabilityById.get(p.id) ?? {
                  schedulable: p.enabled,
                  reason: null,
                };
                const providerName = catalogByAgentId.get(p.agentId)?.name ?? p.agentId;
                const optValues = Object.entries(p.providerOptions)
                  .sort(([a], [b]) => a.localeCompare(b))
                  .map(([, v]) => v.trim())
                  .filter(Boolean);

                return (
                  <div
                    key={p.id}
                    className={styles.presetRow}
                    data-enabled={p.enabled ? "true" : "false"}
                  >
                    <div className={styles.presetMain}>
                      <div className={styles.presetTopLine}>
                        <span
                          className={styles.statusDot}
                          data-tone={!p.enabled ? "offline" : sched.schedulable ? "online" : "warn"}
                        />
                        <span className={styles.presetName}>{p.name}</span>
                        <span className={styles.tag} data-tone="alias">
                          @{p.id}
                        </span>
                        {!p.enabled ? (
                          <span className={styles.tag}>{t("common.status.disabled")}</span>
                        ) : sched.schedulable ? (
                          <span className={styles.tag} data-tone="online">
                            {t("fleet.orchestrator.statusSchedulable")}
                          </span>
                        ) : (
                          <span className={styles.tag} data-tone="warn">
                            {t("fleet.orchestrator.statusUnschedulable")}
                          </span>
                        )}
                      </div>

                      <div className={styles.presetSpecLine}>
                        <span className={`${styles.tag} ${styles.tagMono}`}>
                          {providerName} / {p.model || "default"}
                        </span>
                        {optValues.map((val) => (
                          <span key={val} className={`${styles.tag} ${styles.tagMono}`}>
                            {val}
                          </span>
                        ))}
                        <span
                          className={styles.tag}
                          data-tone={p.readOnly ? "readonly" : undefined}
                        >
                          {p.readOnly && <Lock size={10} />}
                          {formatPermissionBadge(p)}
                        </span>
                        {p.nodeTags.map((tag) => (
                          <span key={tag} className={`${styles.tag} ${styles.tagMono}`}>
                            tag:{tag}
                          </span>
                        ))}
                      </div>

                      {p.enabled && !sched.schedulable && sched.reason ? (
                        <div className={styles.presetWarningLine}>
                          {t("fleet.orchestrator.unschedulableWarning", { reason: sched.reason })}
                        </div>
                      ) : (
                        p.description.trim().length > 0 && (
                          <div className={styles.presetHintLine}>{p.description}</div>
                        )
                      )}
                    </div>

                    <div className={styles.presetActions}>
                      <Button size="sm" onClick={() => openEditPreset(p)}>
                        <SlidersHorizontal size={12} /> {t("fleet.orchestrator.configure")}
                      </Button>
                      <Switch
                        ariaLabel={t("fleet.orchestrator.enablePresetAria", { name: p.name })}
                        checked={p.enabled}
                        disabled={togglingId === p.id}
                        onCheckedChange={(checked) => void handleTogglePresetEnabled(p, checked)}
                      />
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </section>

        {/* Layer 4: Observability & Live Lead Context */}
        <section className={styles.section}>
          <div className={styles.sectionHeader}>
            <div className={styles.sectionTitleGroup}>
              <h2 className={styles.sectionTitle}>{t("fleet.orchestrator.obsTitle")}</h2>
              <span className={styles.sectionCaption}>{t("fleet.orchestrator.obsCaption")}</span>
            </div>
          </div>

          <div className={styles.obsGrid}>
            <div className={styles.panelBox}>
              <div className={styles.panelHead}>
                <span className={styles.panelTitle}>
                  <Eye size={14} color="var(--text-muted)" />
                  {t("fleet.orchestrator.leadContextTitle")}
                </span>
                <span className={`${styles.tag} ${styles.tagMono}`}>{promptStatusLabel}</span>
              </div>

              <pre className={styles.promptCode}>
                {loadingPreview && !preview
                  ? t("fleet.orchestrator.loadingGuidance")
                  : preview?.promptPreview
                    ? preview.promptPreview
                    : t("fleet.orchestrator.manualGuidancePlaceholder")}
              </pre>

              <div className={styles.panelFoot}>
                {unschedulableEnabledCount > 0 ? (
                  <span className={styles.panelFootWarn}>
                    {t("fleet.orchestrator.unschedulableFilteredFoot", {
                      count: unschedulableEnabledCount,
                    })}
                  </span>
                ) : (
                  <span>
                    {t("fleet.orchestrator.syncedPresetsFoot", { count: schedulablePresetCount })}
                  </span>
                )}
                {preview?.profilesFingerprint && (
                  <span className={styles.fingerprintBadge}>
                    fp:{preview.profilesFingerprint.slice(0, 8)}
                  </span>
                )}
              </div>
            </div>

            <OrchestrationStatsPanel refreshKey={previewRefreshKey} />
          </div>
        </section>
      </div>

      {/* Configure / Pin Preset Dialog — Runtime Spec First, Label & Routing Condition Last */}
      <Dialog
        open={draft !== null}
        onOpenChange={(open) => {
          if (!open && !saving) setDraft(null);
        }}
        title={
          draft?.isNew
            ? t("fleet.orchestrator.dialogPinTitle")
            : t("fleet.orchestrator.dialogConfigureTitle", {
                name: draft?.name || t("fleet.orchestrator.presetFallbackName"),
              })
        }
        description={t("fleet.orchestrator.dialogDesc")}
        maxWidth={540}
        footer={
          draft && (
            <div className={styles.dialogFooterBar}>
              {!draft.isNew && (
                <Button
                  type="button"
                  variant="danger"
                  size="sm"
                  disabled={saving}
                  onClick={() => {
                    const found = profiles.find((p) => p.id === draft.id);
                    if (found) setDeleteTarget(found);
                  }}
                >
                  <Trash2 size={13} /> {t("common.actions.delete")}
                </Button>
              )}
              <div className={styles.dialogFooterRight}>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={saving}
                  onClick={() => setDraft(null)}
                >
                  {t("common.actions.cancel")}
                </Button>
                <Button
                  type="submit"
                  form="vael-preset-form"
                  variant="primary"
                  size="sm"
                  loading={saving}
                >
                  {draft.isNew
                    ? t("fleet.orchestrator.pinPreset")
                    : t("fleet.orchestrator.saveChanges")}
                </Button>
              </div>
            </div>
          )
        }
      >
        {draft && (
          <form
            id="vael-preset-form"
            className={styles.dialogForm}
            onSubmit={(e) => void handleSaveDraft(e)}
          >
            {formError && (
              <div className={styles.formError} role="alert">
                {formError}
              </div>
            )}

            {/* 1. Runtime target FIRST */}
            <div className={styles.formGroup}>
              <span className={styles.formGroupTitle}>
                {t("fleet.orchestrator.formRuntimeTarget")}
              </span>
              <div className={styles.formGrid}>
                <div className={styles.field}>
                  <span className={styles.fieldLabel}>{t("fleet.orchestrator.formProvider")}</span>
                  <Select
                    ariaLabel={t("fleet.orchestrator.formProvider")}
                    value={draft.agentId}
                    options={providerSelectOptions}
                    onChange={(nextAgentId) => {
                      const nextProv = fleetProviders.find((p) => p.agentId === nextAgentId);
                      setDraft({
                        ...draft,
                        agentId: nextAgentId,
                        model: nextProv?.defaultModel || nextProv?.models[0] || "default",
                        providerOptions: {},
                      });
                    }}
                  />
                </div>

                <div className={styles.field}>
                  <span className={styles.fieldLabel}>{t("fleet.orchestrator.formModel")}</span>
                  <Select
                    ariaLabel={t("fleet.orchestrator.formModel")}
                    searchable
                    searchPlaceholder={t("fleet.orchestrator.filterModelsPlaceholder")}
                    mono={draft.model !== "default"}
                    value={draft.model}
                    options={modelSelectOptions}
                    onChange={(nextModel) => setDraft({ ...draft, model: nextModel })}
                  />
                </div>

                {(boundProvider?.configOptions ?? []).map((opt) => {
                  const storedVal = draft.providerOptions[opt.id];
                  const currentVal = storedVal ?? "__inherit__";
                  const isDeprecated = Boolean(storedVal && !isValidAcpOptionValue(opt, storedVal));
                  return (
                    <div key={opt.id} className={styles.field}>
                      <span className={styles.fieldLabel}>{opt.name}</span>
                      <Select
                        ariaLabel={opt.name}
                        value={currentVal}
                        options={[
                          { value: "__inherit__", label: t("fleet.orchestrator.providerDefault") },
                          ...(isDeprecated && storedVal
                            ? [
                                {
                                  value: storedVal,
                                  label: t("fleet.orchestrator.optionDeprecated", {
                                    value: storedVal,
                                  }),
                                },
                              ]
                            : []),
                          ...opt.options.map((o) => ({ value: o.value, label: o.name })),
                        ]}
                        onChange={(val) => {
                          const nextOpts = { ...draft.providerOptions };
                          if (val === "__inherit__") delete nextOpts[opt.id];
                          else nextOpts[opt.id] = val;
                          setDraft({ ...draft, providerOptions: nextOpts });
                        }}
                      />
                    </div>
                  );
                })}

                <div className={styles.field}>
                  <span className={styles.fieldLabel}>{t("fleet.orchestrator.formAliasId")}</span>
                  <Input
                    mono
                    size="sm"
                    disabled={!draft.isNew}
                    placeholder={t("fleet.orchestrator.formAliasIdPlaceholder")}
                    value={draft.id}
                    onChange={(e) => setDraft({ ...draft, id: e.target.value })}
                  />
                </div>
              </div>
            </div>

            {/* 2. Permission boundary */}
            <div className={`${styles.formGroup} ${styles.formGroupDivider}`}>
              <span className={styles.formGroupTitle}>
                {t("fleet.orchestrator.formPermissionBoundary")}
              </span>
              <SegmentedControl
                className={styles.permControl}
                value={draft.permissionChoice}
                options={permissionChoices.map((c) => ({
                  value: c.value,
                  label: c.label,
                  icon: c.value === "read_only" ? <Lock size={11} /> : undefined,
                }))}
                onChange={(choice) => setDraft({ ...draft, permissionChoice: choice })}
              />
              {activePermissionMeta && (
                <span className={styles.fieldHint}>{activePermissionMeta.hint}</span>
              )}
            </div>

            {/* 3. Machine placement */}
            <div className={`${styles.formGroup} ${styles.formGroupDivider}`}>
              <span className={styles.formGroupTitle}>
                {t("fleet.orchestrator.formMachinePlacement")}
              </span>
              {availableNodeTags.length > 0 && (
                <div className={styles.tagChips}>
                  {availableNodeTags.map((tag) => (
                    <button
                      key={tag}
                      type="button"
                      className={styles.tagChipBtn}
                      data-active={activeTagsSet.has(tag) ? "true" : "false"}
                      onClick={() => toggleDraftNodeTag(tag)}
                    >
                      {tag}
                    </button>
                  ))}
                </div>
              )}
              <Input
                mono
                size="sm"
                placeholder={t("fleet.orchestrator.formMachineTagsPlaceholder")}
                value={draft.nodeTagsText}
                onChange={(e) => setDraft({ ...draft, nodeTagsText: e.target.value })}
              />
            </div>

            {/* 4. Label & routing condition (at bottom, zero persona framing) */}
            <div className={`${styles.formGroup} ${styles.formGroupDivider}`}>
              <span className={styles.formGroupTitle}>
                {t("fleet.orchestrator.formLabelAndRouting")}
              </span>
              <div className={styles.field}>
                <span className={styles.fieldLabel}>
                  {t("fleet.orchestrator.formDisplayLabel")}
                </span>
                <Input
                  required
                  placeholder={t("fleet.orchestrator.formDisplayLabelPlaceholder")}
                  value={draft.name}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                />
              </div>
              <div className={styles.field}>
                <span className={styles.fieldLabel}>{t("fleet.orchestrator.formRouteWhen")}</span>
                <Input
                  placeholder={t("fleet.orchestrator.formRouteWhenPlaceholder")}
                  value={draft.routeWhen}
                  onChange={(e) => setDraft({ ...draft, routeWhen: e.target.value })}
                />
              </div>
            </div>
          </form>
        )}
      </Dialog>

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeleteTarget(null);
        }}
        tone="danger"
        title={
          deleteTarget
            ? t("fleet.orchestrator.deleteTitleNamed", { id: deleteTarget.id })
            : t("fleet.orchestrator.deleteTitle")
        }
        description={t("fleet.orchestrator.deleteDesc")}
        confirmLabel={t("fleet.orchestrator.deleteConfirm")}
        busy={deleting}
        busyLabel={t("fleet.orchestrator.deleting")}
        onConfirm={() => void handleConfirmDelete()}
      />
    </div>
  );
}
