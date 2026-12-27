import {
  type DefaultBaseStrategy,
  MAX_ATTACHMENT_SIZE_MB,
  MIN_ATTACHMENT_SIZE_MB,
  type MountMode,
  type OrchestratorReadyAgent,
  selectUtilityModelCandidate,
  type UtilityModelConfig,
  type UtilityModelMode,
} from "@vael/shared";
import { FolderOpen, GitBranch, Paperclip, RefreshCw, Scale, Sparkles } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { vaelApi } from "../../api/client.js";
import { useVaelStore } from "../../store/vael-store.js";
import generalStyles from "../../styles/general.module.css";
import styles from "../../styles/settings-shell.module.css";
import ui from "../../styles/ui.module.css";
import { Input, OptionCardGroup, SegmentedControl, Select, Switch } from "../../ui/index.js";
import {
  SettingsPage,
  SettingsRow,
  SettingsRowStack,
  SettingsSection,
  SettingsSheet,
  useSettingHighlight,
} from "./SettingsLayout.js";

const MOUNT_MODE_OPTIONS: Array<{
  value: MountMode;
  label: string;
  description: string;
}> = [
  {
    value: "direct",
    label: "Local directory",
    description:
      "Work directly in your local checkout by default. Switches automatically to an isolated worktree if another active task is using it or a custom base branch is chosen.",
  },
  {
    value: "worktree",
    label: "Isolated worktree",
    description:
      "Always create a dedicated Git worktree and task branch for every task, keeping your local checkout untouched.",
  },
];

const BASE_STRATEGY_OPTIONS: Array<{
  value: DefaultBaseStrategy;
  label: string;
  description: string;
}> = [
  {
    value: "local_head",
    label: "Current checked-out branch",
    description:
      "Follow whichever Git branch is currently checked out locally (committed state). Falls back to the default branch for remote-only repos.",
  },
  {
    value: "remote_default",
    label: "Remote default branch",
    description:
      "Always start new task worktrees from origin's default branch (for example origin/main) for a consistent main-line baseline.",
  },
];

const ATTACHMENT_SIZE_PRESETS = [
  { value: "25", label: "25 MB" },
  { value: "100", label: "100 MB" },
  { value: "250", label: "250 MB" },
  { value: "500", label: "500 MB" },
  { value: "1024", label: "1 GB" },
];

const ATTACHMENT_COUNT_PRESETS = [
  { value: "20", label: "20" },
  { value: "50", label: "50" },
  { value: "100", label: "100" },
  { value: "200", label: "200" },
];

const UTILITY_MODE_OPTIONS: Array<{
  value: UtilityModelMode;
  label: string;
  hint: string;
}> = [
  {
    value: "auto",
    label: "Auto",
    hint: "Automatically picks the fastest ready model across online machines with minimal reasoning.",
  },
  {
    value: "custom",
    label: "Custom",
    hint: "Pins a specific ready provider and model for lightweight background summaries.",
  },
  {
    value: "off",
    label: "Off",
    hint: "Disables background utility inference and keeps prompt-derived heuristic titles.",
  },
];

export function WorkspaceSettings() {
  const settings = useVaelStore((s) => s.settings);
  const nodes = useVaelStore((s) => s.nodes);
  const agents = useVaelStore((s) => s.agents);
  const agentsByNode = useVaelStore((s) => s.agentsByNode);
  const highlightedId = useSettingHighlight();

  const [savingGitDefaults, setSavingGitDefaults] = useState(false);
  const [savingAttachments, setSavingAttachments] = useState(false);
  const [savingUtilityModel, setSavingUtilityModel] = useState(false);
  const [savingResilience, setSavingResilience] = useState(false);
  const [savingExperimental, setSavingExperimental] = useState(false);
  const [customMaxMbDraft, setCustomMaxMbDraft] = useState(() =>
    String(settings.maxAttachmentSizeMb),
  );

  useEffect(() => {
    setCustomMaxMbDraft(String(settings.maxAttachmentSizeMb));
  }, [settings.maxAttachmentSizeMb]);

  const readyUtilityAgents = useMemo<OrchestratorReadyAgent[]>(() => {
    const out: OrchestratorReadyAgent[] = [];
    const onlineNodes = nodes.filter((n) => n.status === "online");
    const nodeList = onlineNodes.length > 0 ? onlineNodes : nodes;
    for (const node of nodeList) {
      const catalog = agentsByNode[node.id] ?? (node.transport === "in_process" ? agents : []);
      for (const a of catalog) {
        if (!a.configured || !a.enabled) continue;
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
  }, [nodes, agentsByNode, agents]);

  const resolvedAutoUtility = useMemo(
    () =>
      selectUtilityModelCandidate(readyUtilityAgents, { ...settings.utilityModel, mode: "auto" }),
    [readyUtilityAgents, settings.utilityModel],
  );

  async function updateMountMode(defaultMountMode: MountMode) {
    if (settings.defaultMountMode === defaultMountMode) return;
    setSavingGitDefaults(true);
    try {
      const res = await vaelApi.updateSettings({ defaultMountMode });
      useVaelStore.setState({ settings: res.settings });
    } finally {
      setSavingGitDefaults(false);
    }
  }

  async function updateBaseStrategy(defaultBaseStrategy: DefaultBaseStrategy) {
    if (settings.defaultBaseStrategy === defaultBaseStrategy) return;
    setSavingGitDefaults(true);
    try {
      const res = await vaelApi.updateSettings({ defaultBaseStrategy });
      useVaelStore.setState({ settings: res.settings });
    } finally {
      setSavingGitDefaults(false);
    }
  }

  async function setFetchRemoteOnMount(next: boolean) {
    setSavingGitDefaults(true);
    try {
      const res = await vaelApi.updateSettings({ fetchRemoteOnMount: next });
      useVaelStore.setState({ settings: res.settings });
    } finally {
      setSavingGitDefaults(false);
    }
  }

  async function updateMaxAttachmentSizeMb(nextMb: number) {
    const clamped = Math.max(
      MIN_ATTACHMENT_SIZE_MB,
      Math.min(MAX_ATTACHMENT_SIZE_MB, Math.round(nextMb)),
    );
    setCustomMaxMbDraft(String(clamped));
    if (clamped === settings.maxAttachmentSizeMb) return;
    setSavingAttachments(true);
    try {
      const res = await vaelApi.updateSettings({ maxAttachmentSizeMb: clamped });
      useVaelStore.setState({ settings: res.settings });
    } finally {
      setSavingAttachments(false);
    }
  }

  async function updateMaxAttachmentsPerTurn(nextCount: number) {
    if (nextCount === settings.maxAttachmentsPerTurn) return;
    setSavingAttachments(true);
    try {
      const res = await vaelApi.updateSettings({ maxAttachmentsPerTurn: nextCount });
      useVaelStore.setState({ settings: res.settings });
    } finally {
      setSavingAttachments(false);
    }
  }

  async function updateUtilityModel(next: UtilityModelConfig) {
    setSavingUtilityModel(true);
    try {
      const res = await vaelApi.updateSettings({ utilityModel: next });
      useVaelStore.setState({ settings: res.settings });
    } finally {
      setSavingUtilityModel(false);
    }
  }

  async function selectUtilityMode(mode: UtilityModelMode) {
    if (settings.utilityModel.mode === mode) return;
    if (mode === "custom") {
      const fallback = resolvedAutoUtility ?? {
        nodeId: readyUtilityAgents[0]?.nodeId ?? null,
        agentId: readyUtilityAgents[0]?.agentId ?? null,
        model: readyUtilityAgents[0]?.defaultModel ?? "default",
      };
      await updateUtilityModel({
        mode: "custom",
        nodeId: settings.utilityModel.nodeId ?? fallback.nodeId,
        agentId: settings.utilityModel.agentId ?? fallback.agentId,
        model: settings.utilityModel.model ?? fallback.model,
      });
      return;
    }
    await updateUtilityModel({ ...settings.utilityModel, mode });
  }

  async function setAutoResume(next: boolean) {
    setSavingResilience(true);
    try {
      const res = await vaelApi.updateSettings({ autoResumeInterruptedRuns: next });
      useVaelStore.setState({ settings: res.settings });
    } finally {
      setSavingResilience(false);
    }
  }

  async function setCounselEnabled(next: boolean) {
    setSavingExperimental(true);
    try {
      const res = await vaelApi.updateSettings({ counselEnabled: next });
      useVaelStore.setState({ settings: res.settings });
    } finally {
      setSavingExperimental(false);
    }
  }

  const activeUtilityMeta =
    UTILITY_MODE_OPTIONS.find((opt) => opt.value === settings.utilityModel.mode) ??
    UTILITY_MODE_OPTIONS[0];

  const activeCustomAgent = readyUtilityAgents.find(
    (a) =>
      a.agentId === settings.utilityModel.agentId &&
      (!settings.utilityModel.nodeId || a.nodeId === settings.utilityModel.nodeId),
  );
  const customModelChoices = Array.from(
    new Set([
      ...(activeCustomAgent?.models ?? []),
      ...(activeCustomAgent?.defaultModel ? [activeCustomAgent.defaultModel] : []),
      ...(settings.utilityModel.model ? [settings.utilityModel.model] : []),
      "default",
    ]),
  );

  return (
    <SettingsPage
      title="Workspace"
      subtitle="Shared defaults for Git worktrees, file attachments, background task naming, and run recovery."
      scopeLabel="Hub-wide"
    >
      <SettingsSection title="Git & Worktrees">
        <SettingsSheet>
          <SettingsRowStack
            settingId="workspace-mount-mode"
            highlightedId={highlightedId}
            icon={<FolderOpen size={14} />}
            title="Default repository mount mode"
          >
            <OptionCardGroup
              className={styles.optionGridWide}
              value={settings.defaultMountMode}
              options={MOUNT_MODE_OPTIONS}
              disabled={savingGitDefaults}
              ariaLabel="Default repository mount mode"
              onChange={(mode) => void updateMountMode(mode)}
            />
          </SettingsRowStack>

          <SettingsRowStack
            settingId="workspace-base-branch"
            highlightedId={highlightedId}
            icon={<GitBranch size={14} />}
            title="Default base branch for new worktrees"
          >
            <OptionCardGroup
              className={styles.optionGridWide}
              value={settings.defaultBaseStrategy}
              options={BASE_STRATEGY_OPTIONS}
              disabled={savingGitDefaults}
              ariaLabel="Default base branch for new worktrees"
              onChange={(strategy) => void updateBaseStrategy(strategy)}
            />
          </SettingsRowStack>

          <SettingsRow
            settingId="workspace-fetch-remote"
            highlightedId={highlightedId}
            title="Fetch remote refs before mounting"
            description="Runs a fast best-effort git fetch before branching a worktree so tasks start from up-to-date remote refs. Falls back cleanly when offline."
            control={
              <Switch
                checked={settings.fetchRemoteOnMount}
                disabled={savingGitDefaults}
                ariaLabel="Fetch remote refs before mounting"
                onCheckedChange={(next) => void setFetchRemoteOnMount(next)}
              />
            }
          />
        </SettingsSheet>
      </SettingsSection>

      <SettingsSection title="Attachments">
        <SettingsSheet>
          <SettingsRowStack
            settingId="workspace-attachment-size"
            highlightedId={highlightedId}
            icon={<Paperclip size={14} />}
            title="Maximum attachment size"
            description="Per-file size ceiling enforced both before browser upload and during streaming ingest on the daemon."
          >
            <div className={styles.customControlsRow}>
              <SegmentedControl<string>
                value={String(settings.maxAttachmentSizeMb)}
                options={ATTACHMENT_SIZE_PRESETS}
                disabled={savingAttachments}
                onChange={(val) => void updateMaxAttachmentSizeMb(Number(val))}
              />
              <div className={styles.customInputGroup}>
                <span className={styles.rowDesc}>Custom (1–2048 MB)</span>
                <Input
                  type="number"
                  size="sm"
                  mono
                  min={MIN_ATTACHMENT_SIZE_MB}
                  max={MAX_ATTACHMENT_SIZE_MB}
                  disabled={savingAttachments}
                  style={{ width: 82, textAlign: "right" }}
                  value={customMaxMbDraft}
                  onChange={(e) => setCustomMaxMbDraft(e.target.value)}
                  onBlur={() => {
                    const parsed = Number(customMaxMbDraft);
                    if (Number.isFinite(parsed) && parsed >= MIN_ATTACHMENT_SIZE_MB) {
                      void updateMaxAttachmentSizeMb(parsed);
                    } else {
                      setCustomMaxMbDraft(String(settings.maxAttachmentSizeMb));
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      const parsed = Number(customMaxMbDraft);
                      if (Number.isFinite(parsed) && parsed >= MIN_ATTACHMENT_SIZE_MB) {
                        void updateMaxAttachmentSizeMb(parsed);
                      }
                    }
                  }}
                />
              </div>
            </div>
          </SettingsRowStack>

          <SettingsRow
            settingId="workspace-attachment-count"
            highlightedId={highlightedId}
            title="Attachments per turn"
            description={
              <>
                Maximum files attached in one message. Turns over 12 files write{" "}
                <code>.vael/attachments/_manifest.json</code> for compact agent context.
              </>
            }
            control={
              <SegmentedControl<string>
                value={String(settings.maxAttachmentsPerTurn)}
                options={ATTACHMENT_COUNT_PRESETS}
                disabled={savingAttachments}
                onChange={(val) => void updateMaxAttachmentsPerTurn(Number(val))}
              />
            }
          />
        </SettingsSheet>
      </SettingsSection>

      <SettingsSection title="Runs & Intelligence">
        <SettingsSheet>
          <SettingsRowStack
            settingId="workspace-utility-model"
            highlightedId={highlightedId}
            icon={<Sparkles size={14} />}
            title="Utility model & dynamic titles"
            description="Stateless background inference for task naming and topic refinements, running with tools disabled."
            headerAction={
              <SegmentedControl<UtilityModelMode>
                value={settings.utilityModel.mode}
                options={UTILITY_MODE_OPTIONS.map((opt) => ({
                  value: opt.value,
                  label: opt.label,
                }))}
                disabled={savingUtilityModel}
                onChange={(mode) => void selectUtilityMode(mode)}
              />
            }
          >
            {settings.utilityModel.mode === "auto" && (
              <span className={generalStyles.noticeLine} data-kind="info">
                {resolvedAutoUtility
                  ? `Routing automatically to ${resolvedAutoUtility.agentId} (${resolvedAutoUtility.model}) on ${nodes.find((n) => n.id === resolvedAutoUtility.nodeId)?.name ?? resolvedAutoUtility.nodeId}.`
                  : "No ready provider detected yet. Titles fall back to prompt heuristics until a provider is ready."}
              </span>
            )}

            {settings.utilityModel.mode === "off" && (
              <span className={generalStyles.noticeLine}>{activeUtilityMeta?.hint}</span>
            )}

            {settings.utilityModel.mode === "custom" && (
              <div className={styles.inlineSelectGrid}>
                <Select
                  ariaLabel="Utility provider"
                  placeholder="No ready providers"
                  disabled={savingUtilityModel || readyUtilityAgents.length === 0}
                  value={
                    settings.utilityModel.agentId
                      ? `${settings.utilityModel.nodeId ?? ""}\0${settings.utilityModel.agentId}`
                      : ""
                  }
                  options={readyUtilityAgents.map((a) => ({
                    value: `${a.nodeId}\0${a.agentId}`,
                    label: a.name,
                    badge: a.nodeName,
                  }))}
                  onChange={(nextVal) => {
                    const [nodeId, agentId] = nextVal.split("\0");
                    if (!agentId) return;
                    const match = readyUtilityAgents.find(
                      (a) => a.agentId === agentId && (!nodeId || a.nodeId === nodeId),
                    );
                    void updateUtilityModel({
                      mode: "custom",
                      nodeId: match?.nodeId ?? nodeId ?? null,
                      agentId,
                      model: match?.defaultModel ?? match?.models[0] ?? "default",
                    });
                  }}
                />

                <Select
                  ariaLabel="Utility model"
                  placeholder="Select model"
                  searchable
                  searchPlaceholder="Filter models…"
                  mono
                  disabled={savingUtilityModel || !activeCustomAgent}
                  value={
                    settings.utilityModel.model ?? activeCustomAgent?.defaultModel ?? "default"
                  }
                  options={customModelChoices.map((m) => ({
                    value: m,
                    label: m,
                    badge: m === activeCustomAgent?.defaultModel ? "default" : undefined,
                    mono: true,
                  }))}
                  onChange={(nextModel) =>
                    void updateUtilityModel({
                      ...settings.utilityModel,
                      mode: "custom",
                      model: nextModel,
                    })
                  }
                />
              </div>
            )}
          </SettingsRowStack>

          <SettingsRow
            settingId="workspace-auto-resume"
            highlightedId={highlightedId}
            icon={<RefreshCw size={14} />}
            title="Auto-resume interrupted runs on restart"
            description="Resume runs automatically using their saved provider session after an execution node restarts. Off by default to avoid re-running commands with side effects."
            control={
              <Switch
                checked={settings.autoResumeInterruptedRuns}
                disabled={savingResilience}
                ariaLabel="Auto-resume interrupted runs on restart"
                onCheckedChange={(next) => void setAutoResume(next)}
              />
            }
          />

          <SettingsRow
            settingId="workspace-counsel"
            highlightedId={highlightedId}
            icon={<Scale size={14} color="var(--brand-gold)" />}
            title="Counsel"
            badge={
              <span className={ui.badge} data-tone="decision">
                Experimental
              </span>
            }
            description="Ask models from other families to answer a question independently before handing their replies to the Lead. Requires multiple configured model families."
            control={
              <Switch
                checked={settings.counselEnabled}
                disabled={savingExperimental}
                ariaLabel="Enable experimental Counsel"
                onCheckedChange={(next) => void setCounselEnabled(next)}
              />
            }
          />
        </SettingsSheet>
      </SettingsSection>
    </SettingsPage>
  );
}
