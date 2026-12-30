import { useT } from "@vael/i18n/react";
import {
  type DefaultBaseStrategy,
  MAX_ATTACHMENT_SIZE_MB,
  MAX_FILE_DOWNLOAD_SIZE_MB,
  MIN_ATTACHMENT_SIZE_MB,
  MIN_FILE_DOWNLOAD_SIZE_MB,
  type MountMode,
  type OrchestratorReadyAgent,
  selectUtilityModelCandidate,
  type UtilityModelConfig,
  type UtilityModelMode,
} from "@vael/shared";
import {
  Download,
  FolderOpen,
  GitBranch,
  Paperclip,
  RefreshCw,
  Scale,
  Sparkles,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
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

export function WorkspaceSettings() {
  const { t, rich } = useT();
  const settings = useVaelStore((s) => s.settings);
  const settingsHydrated = useVaelStore((s) => s.settingsHydrated);
  const updateSettings = useVaelStore((s) => s.updateSettings);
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
  const [customDownloadMaxMbDraft, setCustomDownloadMaxMbDraft] = useState(() =>
    String(settings.maxFileDownloadSizeMb),
  );

  const mountModeOptions: Array<{ value: MountMode; label: string; description: string }> = [
    {
      value: "direct",
      label: t("settings.workspace.mountMode.direct.label"),
      description: t("settings.workspace.mountMode.direct.description"),
    },
    {
      value: "worktree",
      label: t("settings.workspace.mountMode.worktree.label"),
      description: t("settings.workspace.mountMode.worktree.description"),
    },
  ];

  const baseStrategyOptions: Array<{
    value: DefaultBaseStrategy;
    label: string;
    description: string;
  }> = [
    {
      value: "local_head",
      label: t("settings.workspace.baseBranch.localHead.label"),
      description: t("settings.workspace.baseBranch.localHead.description"),
    },
    {
      value: "remote_default",
      label: t("settings.workspace.baseBranch.remoteDefault.label"),
      description: t("settings.workspace.baseBranch.remoteDefault.description"),
    },
  ];

  const utilityModeOptions: Array<{ value: UtilityModelMode; label: string; hint: string }> = [
    {
      value: "auto",
      label: t("settings.workspace.utility.auto"),
      hint: t("settings.workspace.utility.autoHint"),
    },
    {
      value: "custom",
      label: t("settings.workspace.utility.custom"),
      hint: t("settings.workspace.utility.customHint"),
    },
    {
      value: "off",
      label: t("settings.workspace.utility.off"),
      hint: t("settings.workspace.utility.offHint"),
    },
  ];

  useEffect(() => {
    setCustomMaxMbDraft(String(settings.maxAttachmentSizeMb));
  }, [settings.maxAttachmentSizeMb]);

  useEffect(() => {
    setCustomDownloadMaxMbDraft(String(settings.maxFileDownloadSizeMb));
  }, [settings.maxFileDownloadSizeMb]);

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
    if (!settingsHydrated || settings.defaultMountMode === defaultMountMode) return;
    setSavingGitDefaults(true);
    try {
      await updateSettings({ defaultMountMode });
    } finally {
      setSavingGitDefaults(false);
    }
  }

  async function updateBaseStrategy(defaultBaseStrategy: DefaultBaseStrategy) {
    if (!settingsHydrated || settings.defaultBaseStrategy === defaultBaseStrategy) return;
    setSavingGitDefaults(true);
    try {
      await updateSettings({ defaultBaseStrategy });
    } finally {
      setSavingGitDefaults(false);
    }
  }

  async function setFetchRemoteOnMount(next: boolean) {
    if (!settingsHydrated) return;
    setSavingGitDefaults(true);
    try {
      await updateSettings({ fetchRemoteOnMount: next });
    } finally {
      setSavingGitDefaults(false);
    }
  }

  async function updateMaxAttachmentSizeMb(nextMb: number) {
    if (!settingsHydrated) return;
    const clamped = Math.max(
      MIN_ATTACHMENT_SIZE_MB,
      Math.min(MAX_ATTACHMENT_SIZE_MB, Math.round(nextMb)),
    );
    setCustomMaxMbDraft(String(clamped));
    if (clamped === settings.maxAttachmentSizeMb) return;
    setSavingAttachments(true);
    try {
      await updateSettings({ maxAttachmentSizeMb: clamped });
    } finally {
      setSavingAttachments(false);
    }
  }

  async function updateMaxAttachmentsPerTurn(nextCount: number) {
    if (!settingsHydrated || nextCount === settings.maxAttachmentsPerTurn) return;
    setSavingAttachments(true);
    try {
      await updateSettings({ maxAttachmentsPerTurn: nextCount });
    } finally {
      setSavingAttachments(false);
    }
  }

  async function updateMaxFileDownloadSizeMb(nextMb: number) {
    if (!settingsHydrated) return;
    const clamped = Math.max(
      MIN_FILE_DOWNLOAD_SIZE_MB,
      Math.min(MAX_FILE_DOWNLOAD_SIZE_MB, Math.round(nextMb)),
    );
    setCustomDownloadMaxMbDraft(String(clamped));
    if (clamped === settings.maxFileDownloadSizeMb) return;
    setSavingAttachments(true);
    try {
      await updateSettings({ maxFileDownloadSizeMb: clamped });
    } finally {
      setSavingAttachments(false);
    }
  }

  async function updateUtilityModel(next: Partial<UtilityModelConfig>) {
    if (!settingsHydrated) return;
    setSavingUtilityModel(true);
    try {
      await updateSettings({ utilityModel: next });
    } finally {
      setSavingUtilityModel(false);
    }
  }

  async function selectUtilityMode(mode: UtilityModelMode) {
    if (!settingsHydrated || settings.utilityModel.mode === mode) return;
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
    await updateUtilityModel({ mode });
  }

  async function setAutoResume(next: boolean) {
    if (!settingsHydrated) return;
    setSavingResilience(true);
    try {
      await updateSettings({ autoResumeInterruptedRuns: next });
    } finally {
      setSavingResilience(false);
    }
  }

  async function setCounselEnabled(next: boolean) {
    if (!settingsHydrated) return;
    setSavingExperimental(true);
    try {
      await updateSettings({ counselEnabled: next });
    } finally {
      setSavingExperimental(false);
    }
  }

  const gitDefaultsDisabled = savingGitDefaults || !settingsHydrated;
  const attachmentsDisabled = savingAttachments || !settingsHydrated;
  const utilityModelDisabled = savingUtilityModel || !settingsHydrated;
  const resilienceDisabled = savingResilience || !settingsHydrated;
  const experimentalDisabled = savingExperimental || !settingsHydrated;

  const activeUtilityMeta =
    utilityModeOptions.find((opt) => opt.value === settings.utilityModel.mode) ??
    utilityModeOptions[0];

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
      title={t("settings.workspace.title")}
      subtitle={t("settings.workspace.subtitle")}
      scopeLabel={t("settings.workspace.scopeHubWide")}
    >
      <SettingsSection title={t("settings.workspace.gitSectionTitle")}>
        <SettingsSheet>
          <SettingsRowStack
            settingId="workspace-mount-mode"
            highlightedId={highlightedId}
            icon={<FolderOpen size={14} />}
            title={t("settings.workspace.mountMode.title")}
          >
            <OptionCardGroup
              className={styles.optionGridWide}
              value={settings.defaultMountMode}
              options={mountModeOptions}
              disabled={gitDefaultsDisabled}
              ariaLabel={t("settings.workspace.mountMode.title")}
              onChange={(mode) => void updateMountMode(mode)}
            />
          </SettingsRowStack>

          <SettingsRowStack
            settingId="workspace-base-branch"
            highlightedId={highlightedId}
            icon={<GitBranch size={14} />}
            title={t("settings.workspace.baseBranch.title")}
          >
            <OptionCardGroup
              className={styles.optionGridWide}
              value={settings.defaultBaseStrategy}
              options={baseStrategyOptions}
              disabled={gitDefaultsDisabled}
              ariaLabel={t("settings.workspace.baseBranch.title")}
              onChange={(strategy) => void updateBaseStrategy(strategy)}
            />
          </SettingsRowStack>

          <SettingsRow
            settingId="workspace-fetch-remote"
            highlightedId={highlightedId}
            title={t("settings.workspace.fetchRemote.title")}
            description={t("settings.workspace.fetchRemote.description")}
            control={
              <Switch
                checked={settings.fetchRemoteOnMount}
                disabled={gitDefaultsDisabled}
                ariaLabel={t("settings.workspace.fetchRemote.title")}
                onCheckedChange={(next) => void setFetchRemoteOnMount(next)}
              />
            }
          />
        </SettingsSheet>
      </SettingsSection>

      <SettingsSection title={t("settings.workspace.attachments.sectionTitle")}>
        <SettingsSheet>
          <SettingsRowStack
            settingId="workspace-attachment-size"
            highlightedId={highlightedId}
            icon={<Paperclip size={14} />}
            title={t("settings.workspace.attachments.sizeTitle")}
            description={t("settings.workspace.attachments.sizeDescription")}
          >
            <div className={styles.customControlsRow}>
              <SegmentedControl<string>
                value={String(settings.maxAttachmentSizeMb)}
                options={ATTACHMENT_SIZE_PRESETS}
                disabled={attachmentsDisabled}
                onChange={(val) => void updateMaxAttachmentSizeMb(Number(val))}
              />
              <div className={styles.customInputGroup}>
                <span className={styles.rowDesc}>
                  {t("settings.workspace.attachments.customLabel")}
                </span>
                <Input
                  type="number"
                  size="sm"
                  mono
                  min={MIN_ATTACHMENT_SIZE_MB}
                  max={MAX_ATTACHMENT_SIZE_MB}
                  disabled={attachmentsDisabled}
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
            title={t("settings.workspace.attachments.countTitle")}
            description={rich("settings.workspace.attachments.countDescription", undefined, {
              code: (children) => <code>{children}</code>,
            })}
            control={
              <SegmentedControl<string>
                value={String(settings.maxAttachmentsPerTurn)}
                options={ATTACHMENT_COUNT_PRESETS}
                disabled={attachmentsDisabled}
                onChange={(val) => void updateMaxAttachmentsPerTurn(Number(val))}
              />
            }
          />

          <SettingsRowStack
            settingId="workspace-file-download-size"
            highlightedId={highlightedId}
            icon={<Download size={14} />}
            title={t("settings.workspace.fileDownload.sizeTitle")}
            description={t("settings.workspace.fileDownload.sizeDescription")}
          >
            <div className={styles.customControlsRow}>
              <SegmentedControl<string>
                value={String(settings.maxFileDownloadSizeMb)}
                options={ATTACHMENT_SIZE_PRESETS}
                disabled={attachmentsDisabled}
                onChange={(val) => void updateMaxFileDownloadSizeMb(Number(val))}
              />
              <div className={styles.customInputGroup}>
                <span className={styles.rowDesc}>
                  {t("settings.workspace.fileDownload.customLabel")}
                </span>
                <Input
                  type="number"
                  size="sm"
                  mono
                  min={MIN_FILE_DOWNLOAD_SIZE_MB}
                  max={MAX_FILE_DOWNLOAD_SIZE_MB}
                  disabled={attachmentsDisabled}
                  style={{ width: 82, textAlign: "right" }}
                  value={customDownloadMaxMbDraft}
                  onChange={(e) => setCustomDownloadMaxMbDraft(e.target.value)}
                  onBlur={() => {
                    const parsed = Number(customDownloadMaxMbDraft);
                    if (Number.isFinite(parsed) && parsed >= MIN_FILE_DOWNLOAD_SIZE_MB) {
                      void updateMaxFileDownloadSizeMb(parsed);
                    } else {
                      setCustomDownloadMaxMbDraft(String(settings.maxFileDownloadSizeMb));
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      const parsed = Number(customDownloadMaxMbDraft);
                      if (Number.isFinite(parsed) && parsed >= MIN_FILE_DOWNLOAD_SIZE_MB) {
                        void updateMaxFileDownloadSizeMb(parsed);
                      }
                    }
                  }}
                />
              </div>
            </div>
          </SettingsRowStack>
        </SettingsSheet>
      </SettingsSection>

      <SettingsSection title={t("settings.workspace.runsSectionTitle")}>
        <SettingsSheet>
          <SettingsRowStack
            settingId="workspace-utility-model"
            highlightedId={highlightedId}
            icon={<Sparkles size={14} />}
            title={t("settings.workspace.utility.title")}
            description={t("settings.workspace.utility.description")}
            headerAction={
              <SegmentedControl<UtilityModelMode>
                value={settings.utilityModel.mode}
                options={utilityModeOptions.map((opt) => ({
                  value: opt.value,
                  label: opt.label,
                }))}
                disabled={utilityModelDisabled}
                onChange={(mode) => void selectUtilityMode(mode)}
              />
            }
          >
            {settings.utilityModel.mode === "auto" && (
              <span className={generalStyles.noticeLine} data-kind="info">
                {resolvedAutoUtility
                  ? t("settings.workspace.utility.autoRouting", {
                      agentId: resolvedAutoUtility.agentId,
                      model: resolvedAutoUtility.model,
                      nodeName:
                        nodes.find((n) => n.id === resolvedAutoUtility.nodeId)?.name ??
                        resolvedAutoUtility.nodeId,
                    })
                  : t("settings.workspace.utility.autoNoProvider")}
              </span>
            )}

            {settings.utilityModel.mode === "off" && (
              <span className={generalStyles.noticeLine}>{activeUtilityMeta?.hint}</span>
            )}

            {settings.utilityModel.mode === "custom" && (
              <div className={styles.inlineSelectGrid}>
                <Select
                  ariaLabel={t("settings.workspace.utility.title")}
                  placeholder={t("settings.workspace.utility.noReadyProviders")}
                  disabled={utilityModelDisabled || readyUtilityAgents.length === 0}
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
                  ariaLabel={t("settings.workspace.utility.selectModel")}
                  placeholder={t("settings.workspace.utility.selectModel")}
                  searchable
                  searchPlaceholder={t("settings.workspace.utility.filterModels")}
                  mono
                  disabled={utilityModelDisabled || !activeCustomAgent}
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
            title={t("settings.workspace.autoResume.title")}
            description={t("settings.workspace.autoResume.description")}
            control={
              <Switch
                checked={settings.autoResumeInterruptedRuns}
                disabled={resilienceDisabled}
                ariaLabel={t("settings.workspace.autoResume.title")}
                onCheckedChange={(next) => void setAutoResume(next)}
              />
            }
          />

          <SettingsRow
            settingId="workspace-counsel"
            highlightedId={highlightedId}
            icon={<Scale size={14} color="var(--brand-gold)" />}
            title={t("settings.workspace.counsel.title")}
            badge={
              <span className={ui.badge} data-tone="decision">
                {t("settings.workspace.counsel.badge")}
              </span>
            }
            description={t("settings.workspace.counsel.description")}
            control={
              <Switch
                checked={settings.counselEnabled}
                disabled={experimentalDisabled}
                ariaLabel={t("settings.workspace.counsel.enableAria")}
                onCheckedChange={(next) => void setCounselEnabled(next)}
              />
            }
          />
        </SettingsSheet>
      </SettingsSection>
    </SettingsPage>
  );
}
