import { Popover } from "@base-ui/react/popover";
import type {
  AgentCatalogEntry,
  AgentProfile,
  AttachmentRecord,
  AttachmentSource,
  InitialRepoMountSpec,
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
  FolderPlus,
  GitBranch,
  Layers,
  Lock,
  MessageSquare,
  Paperclip,
  Plus,
  Search,
  Server,
  Settings2,
  Shield,
  Sparkles,
  Square,
  Terminal,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { seedAttachmentBlobUrl, vaelApi } from "../api/client.js";
import { focusIfFinePointer, skipTouchInitialFocus } from "../lib/input-device.js";
import type { PromptReferenceCatalog, PromptReferenceKind } from "../lib/prompt-tokens.js";
import { computeRelatedRepoSuggestions } from "../lib/repo-topology.js";
import { useVaelStore } from "../store/vael-store.js";
import attStyles from "../styles/attachments.module.css";
import styles from "../styles/composer.module.css";
import ui from "../styles/ui.module.css";
import ws from "../styles/workspace-strip.module.css";
import { AddRepoDialog } from "./AddRepoDialog.js";
import { AgentIcon } from "./AgentIcon.js";
import { type ComposerAttachmentItem, ComposerAttachmentStrip } from "./AttachmentGallery.js";
import { BranchPickerPanel, formatShortBaseRef, isNonDefaultBaseRef } from "./BranchPickerPanel.js";
import {
  ComposerEditor,
  type ComposerEditorHandle,
  type ComposerTriggerMatch,
} from "./ComposerEditor.js";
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
  attachmentIds: string[];
  profileId?: string;
  agentId: string;
  model: string;
  permissionMode: PermissionMode;
  readOnly?: boolean;
  providerOptions: Record<string, string>;
  cwdScope: string;
  role: RunRole;
  nodeId?: string;
  initialRepos: InitialRepoMountSpec[];
}

interface TriggerCandidate {
  section: string;
  kind:
    | "stack"
    | "repo"
    | "task"
    | "profile"
    | "vael_cmd"
    | "acp_cmd"
    | "repo_skill"
    | "global_skill";
  key: string;
  token: string;
  title: string;
  subtitle: string;
  badge: string;
  repoSlugs?: string[];
  taskTitle?: string;
  profile?: AgentProfile;
  vaelAction?: "model" | "mount" | "diff" | "new";
}

export function ChatComposer({
  mode,
  initialAgentId,
  initialModel,
  initialPermissionMode,
  mountedRepos = [],
  preferredCwdScope,
  activeRunId = null,
  busy = false,
  prefillPrompt,
  prefillAttachments,
  prefillRepos,
  onPrefillConsumed,
  onPrefillAttachmentsConsumed,
  onPrefillReposConsumed,
  onRequestMountRepo,
  onOpenMountPicker,
  onToggleInspector,
  onSubmit,
  onCancelRun,
}: {
  mode: "draft" | "reply";
  initialAgentId?: string | null;
  initialModel?: string | null;
  initialPermissionMode?: PermissionMode | null;
  mountedRepos?: TaskRepoRecord[];
  preferredCwdScope?: string | null;
  activeRunId?: string | null;
  busy?: boolean;
  prefillPrompt?: string | null;
  prefillAttachments?: AttachmentRecord[] | null;
  prefillRepos?: string[];
  onPrefillConsumed?: () => void;
  onPrefillAttachmentsConsumed?: () => void;
  onPrefillReposConsumed?: () => void;
  onRequestMountRepo?: (repoSlug: string) => Promise<void>;
  onOpenMountPicker?: () => void;
  onToggleInspector?: () => void;
  onSubmit: (payload: ChatComposerSubmitPayload) => Promise<void>;
  onCancelRun?: (runId: string) => Promise<void>;
}) {
  const bootstrapped = useVaelStore((s) => s.bootstrapped);
  const agents = useVaelStore((s) => s.agents);
  const profiles = useVaelStore((s) => s.profiles);
  const repos = useVaelStore((s) => s.repos);
  const repoEdges = useVaelStore((s) => s.repoEdges);
  const repoStacks = useVaelStore((s) => s.repoStacks);
  const tasks = useVaelStore((s) => s.tasks);
  const selectedTaskId = useVaelStore((s) => s.selectedTaskId);
  const globalSkills = useVaelStore((s) => s.globalSkills);
  const nodes = useVaelStore((s) => s.nodes);
  const settings = useVaelStore((s) => s.settings);
  const upsertProfile = useVaelStore((s) => s.upsertProfile);
  const openSettings = useVaelStore((s) => s.openSettings);
  const openNewTaskDraft = useVaelStore((s) => s.openNewTaskDraft);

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
  const [readOnlyMode, setReadOnlyMode] = useState(false);
  const [optionValues, setOptionValues] = useState<Record<string, string>>({});
  const [cwdScope, setCwdScope] = useState<string>(".");
  const [selectedNodeId, setSelectedNodeId] = useState<string>("");
  const [savePresetOpen, setSavePresetOpen] = useState(false);
  const [savePresetName, setSavePresetName] = useState("");
  const [savePresetUseFor, setSavePresetUseFor] = useState("");
  const [savingPreset, setSavingPreset] = useState(false);
  const [selectedRepos, setSelectedRepos] = useState<string[]>([]);
  const [selectedRepoBases, setSelectedRepoBases] = useState<
    Record<string, { baseRef?: string; fetchRemote?: boolean }>
  >({});
  const [openBranchPickerSlug, setOpenBranchPickerSlug] = useState<string | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [activeRailTab, setActiveRailTab] = useState<string>("");
  const [modelSearch, setModelSearch] = useState("");
  const [highlightedIdx, setHighlightedIdx] = useState(0);
  const [repoPickerOpen, setRepoPickerOpen] = useState(false);
  const [addRepoDialogOpen, setAddRepoDialogOpen] = useState(false);
  const [repoSearch, setRepoSearch] = useState("");
  const [triggerState, setTriggerState] = useState<ComposerTriggerMatch | null>(null);
  const [triggerIdx, setTriggerIdx] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attachments, setAttachments] = useState<ComposerAttachmentItem[]>([]);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);

  const editorRef = useRef<ComposerEditorHandle | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const dragDepthRef = useRef(0);
  const attachmentsRef = useRef<ComposerAttachmentItem[]>([]);
  attachmentsRef.current = attachments;
  const attachmentFileMapRef = useRef<Map<string, { file: File; source: AttachmentSource }>>(
    new Map(),
  );

  // Revoke any local object URLs on unmount
  useEffect(() => {
    return () => {
      for (const item of attachmentsRef.current) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
      attachmentFileMapRef.current.clear();
    };
  }, []);

  // Preload existing attachments when editing an earlier turn ("Edit from here")
  useEffect(() => {
    if (!prefillAttachments) return;
    setAttachments((prev) => {
      for (const item of prev) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
      return prefillAttachments.map((rec) => ({
        localId: `prefill:${rec.id}`,
        name: rec.name,
        mimeType: rec.mimeType,
        sizeBytes: rec.sizeBytes,
        kind: rec.kind,
        source: rec.source,
        previewUrl: null,
        rawPastedText: null,
        lineCount: rec.lineCount ?? null,
        previewText: rec.previewText ?? null,
        status: "ready" as const,
        record: rec,
        error: null,
      }));
    });
    onPrefillAttachmentsConsumed?.();
  }, [prefillAttachments, onPrefillAttachmentsConsumed]);

  const uploadItem = useCallback(async (localId: string, file: File, source: AttachmentSource) => {
    try {
      const { attachment } = await vaelApi.uploadAttachment(file, {
        name: file.name || undefined,
        source,
      });
      if (attachment.kind === "image" && attachment.mimeType !== "image/svg+xml") {
        seedAttachmentBlobUrl(attachment.id, file);
      }
      setAttachments((prev) =>
        prev.map((item) =>
          item.localId === localId
            ? {
                ...item,
                name: attachment.name,
                mimeType: attachment.mimeType,
                sizeBytes: attachment.sizeBytes,
                kind: attachment.kind,
                lineCount: attachment.lineCount ?? item.lineCount,
                previewText: attachment.previewText ?? item.previewText,
                status: "ready",
                record: attachment,
                error: null,
              }
            : item,
        ),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : "Upload failed";
      setAttachments((prev) =>
        prev.map((item) =>
          item.localId === localId ? { ...item, status: "error", error: message } : item,
        ),
      );
    }
  }, []);

  const enqueueFiles = useCallback(
    (incoming: File[], source: AttachmentSource) => {
      if (incoming.length === 0) return;
      setError(null);
      const remainingSlots = Math.max(0, 20 - attachmentsRef.current.length);
      if (remainingSlots === 0) {
        setError("You can attach up to 20 files per turn.");
        return;
      }
      const accepted = incoming.slice(0, remainingSlots);
      if (incoming.length > remainingSlots) {
        setError("Attached the first 20 files (maximum per turn).");
      }

      const newItems: ComposerAttachmentItem[] = [];
      const toUpload: Array<{ localId: string; file: File; source: AttachmentSource }> = [];

      for (const file of accepted) {
        const localId = `loc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        const isImage = file.type.startsWith("image/");
        const fallbackName = isImage
          ? `pasted-image.${file.type.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "png"}`
          : "attachment";
        const displayName = file.name && file.name.trim().length > 0 ? file.name : fallbackName;
        const normalizedFile =
          file.name && file.name.trim().length > 0
            ? file
            : new File([file], displayName, { type: file.type || "application/octet-stream" });
        const previewUrl =
          isImage && file.type !== "image/svg+xml" ? URL.createObjectURL(normalizedFile) : null;

        attachmentFileMapRef.current.set(localId, { file: normalizedFile, source });
        newItems.push({
          localId,
          name: displayName,
          mimeType: normalizedFile.type || "application/octet-stream",
          sizeBytes: normalizedFile.size,
          kind: isImage ? "image" : "file",
          source,
          previewUrl,
          rawPastedText: null,
          lineCount: null,
          previewText: null,
          status: "uploading",
          record: null,
          error: null,
        });
        toUpload.push({ localId, file: normalizedFile, source });
      }

      setAttachments((prev) => [...prev, ...newItems]);
      for (const job of toUpload) {
        void uploadItem(job.localId, job.file, job.source);
      }
    },
    [uploadItem],
  );

  const handlePasteFiles = useCallback(
    (files: File[]) => {
      enqueueFiles(files, "paste");
    },
    [enqueueFiles],
  );

  const handlePasteLongText = useCallback(
    (text: string, lineCount: number) => {
      setError(null);
      if (attachmentsRef.current.length >= 20) {
        setError("You can attach up to 20 files per turn.");
        return;
      }
      const existingPastedCount = attachmentsRef.current.filter(
        (a) => a.source === "pasted_text",
      ).length;
      const filename =
        existingPastedCount === 0
          ? "pasted-text.txt"
          : `pasted-text-${existingPastedCount + 1}.txt`;
      const file = new File([text], filename, { type: "text/plain;charset=utf-8" });
      const localId = `loc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const previewText = text
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .slice(0, 2)
        .join("\n")
        .slice(0, 180);

      attachmentFileMapRef.current.set(localId, { file, source: "pasted_text" });
      setAttachments((prev) => [
        ...prev,
        {
          localId,
          name: filename,
          mimeType: "text/plain",
          sizeBytes: file.size,
          kind: "file",
          source: "pasted_text",
          previewUrl: null,
          rawPastedText: text,
          lineCount,
          previewText: previewText || filename,
          status: "uploading",
          record: null,
          error: null,
        },
      ]);
      void uploadItem(localId, file, "pasted_text");
    },
    [uploadItem],
  );

  const handleRemoveAttachment = useCallback((localId: string) => {
    const target = attachmentsRef.current.find((a) => a.localId === localId);
    if (!target) return;
    if (target.previewUrl) URL.revokeObjectURL(target.previewUrl);
    attachmentFileMapRef.current.delete(localId);
    setAttachments((prev) => prev.filter((a) => a.localId !== localId));
    if (target.record && target.record.taskId === null && target.record.runId === null) {
      void vaelApi.discardAttachment(target.record.id).catch(() => {});
    }
  }, []);

  const handleExpandPastedText = useCallback(
    (localId: string) => {
      const target = attachmentsRef.current.find((a) => a.localId === localId);
      if (!target || target.rawPastedText === null) return;
      editorRef.current?.insertText(target.rawPastedText);
      handleRemoveAttachment(localId);
    },
    [handleRemoveAttachment],
  );

  const handleRetryAttachment = useCallback(
    (localId: string) => {
      const saved = attachmentFileMapRef.current.get(localId);
      if (!saved) return;
      setAttachments((prev) =>
        prev.map((item) =>
          item.localId === localId ? { ...item, status: "uploading", error: null } : item,
        ),
      );
      void uploadItem(localId, saved.file, saved.source);
    },
    [uploadItem],
  );

  useEffect(() => {
    if (preferredCwdScope) {
      setCwdScope(preferredCwdScope);
      focusIfFinePointer(editorRef.current);
    }
  }, [preferredCwdScope]);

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
      focusIfFinePointer(editorRef.current);
    }
  }, [mode]);

  useEffect(() => {
    if (prefillPrompt) {
      setPrompt(prefillPrompt);
      editorRef.current?.setText(prefillPrompt);
      onPrefillConsumed?.();
      focusIfFinePointer(editorRef.current);
    }
  }, [prefillPrompt, onPrefillConsumed]);

  useEffect(() => {
    if (prefillRepos && prefillRepos.length > 0) {
      setSelectedRepos((prev) => Array.from(new Set([...prev, ...prefillRepos])));
      onPrefillReposConsumed?.();
      focusIfFinePointer(editorRef.current);
    }
  }, [prefillRepos, onPrefillReposConsumed]);

  const activeProvider = enabledProviders.find((a) => a.id === selectedAgentId) ?? null;
  const activeProfile = enabledProfiles.find((p) => p.id === selectedProfileId) ?? null;
  const isProviderLocked = Boolean(selectedAgentId && !activeProvider);

  const promptCatalog = useMemo<PromptReferenceCatalog>(
    () => ({
      mountedRepos,
      repos,
      repoStacks,
      tasks,
      globalSkills,
      slashCommands: activeProvider?.commands ?? [],
    }),
    [mountedRepos, repos, repoStacks, tasks, globalSkills, activeProvider?.commands],
  );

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
      focusIfFinePointer(searchInputRef.current);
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
    setReadOnlyMode(profile.readOnly);
    setPermissionMode(profile.readOnly ? "ask" : profile.permissionMode);
    const nextOpts: Record<string, string> = {};
    for (const opt of prov.configOptions) {
      if (opt.category === "model" || opt.id === "model") continue;
      nextOpts[opt.id] =
        profile.providerOptions[opt.id] ?? prov.defaultOptions[opt.id] ?? opt.currentValue;
    }
    setOptionValues(nextOpts);
    setSavePresetOpen(false);
    setPickerOpen(false);
  }

  function handleSelectProviderModel(agent: AgentCatalogEntry, model: string, closeAfter = false) {
    setSelectedProfileId(null);
    setSelectedAgentId(agent.id);
    setSelectedModel(model);
    setReadOnlyMode(false);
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
    focusIfFinePointer(searchInputRef.current);
  }

  function handlePermissionChange(nextPerm: PermissionMode) {
    setReadOnlyMode(false);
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

  async function handleSaveCurrentAsPreset() {
    if (!activeProvider || !savePresetName.trim()) return;
    setSavingPreset(true);
    setError(null);
    try {
      const saved = await upsertProfile({
        name: savePresetName.trim(),
        description: savePresetUseFor.trim(),
        role: "worker",
        agentId: activeProvider.id,
        model: selectedModel || "default",
        providerOptions: { ...optionValues },
        permissionMode: readOnlyMode ? "ask" : permissionMode,
        readOnly: readOnlyMode,
        nodeTags: [],
        instructions: "",
        enabled: true,
      });
      setSelectedProfileId(saved.id);
      setSavePresetOpen(false);
      setSavePresetName("");
      setSavePresetUseFor("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingPreset(false);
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

  function addInitialRepos(slugs: string[]) {
    setSelectedRepos((prev) => Array.from(new Set([...prev, ...slugs])));
  }

  const draftRelatedSuggestions = useMemo(
    () =>
      mode === "draft" ? computeRelatedRepoSuggestions(selectedRepos, repos, repoEdges, 2) : [],
    [mode, selectedRepos, repos, repoEdges],
  );

  const triggerCandidates = useMemo<TriggerCandidate[]>(() => {
    if (!triggerState) return [];
    const q = triggerState.query.trim().toLowerCase();

    const buildSkillItems = (): TriggerCandidate[] => {
      const seen = new Set<string>();
      const repoSkillItems: TriggerCandidate[] = [];
      for (const m of mountedRepos) {
        for (const s of m.discoveredSkills) {
          if (seen.has(s.namespacedName)) continue;
          seen.add(s.namespacedName);
          if (
            !q ||
            s.namespacedName.toLowerCase().includes(q) ||
            s.name.toLowerCase().includes(q) ||
            s.description.toLowerCase().includes(q)
          ) {
            repoSkillItems.push({
              section: "Workspace skills",
              kind: "repo_skill",
              key: `rskill:${s.namespacedName}`,
              token: `$${s.namespacedName}`,
              title: s.namespacedName,
              subtitle: s.description || `Skill from repos/${m.mountSlug}`,
              badge: `repo:${m.mountSlug}`,
            });
          }
        }
      }

      const globalSkillItems: TriggerCandidate[] = [];
      for (const gs of globalSkills) {
        if (seen.has(gs.name)) continue;
        seen.add(gs.name);
        if (!q || gs.name.toLowerCase().includes(q) || gs.description.toLowerCase().includes(q)) {
          globalSkillItems.push({
            section: "Global skills",
            kind: "global_skill",
            key: `gskill:${gs.name}`,
            token: `$${gs.name}`,
            title: gs.name,
            subtitle: gs.description || gs.rootLabel || "Global skill",
            badge: "global",
          });
        }
      }
      return [...repoSkillItems, ...globalSkillItems];
    };

    if (triggerState.trigger === "$") {
      return buildSkillItems().slice(0, 12);
    }

    if (triggerState.trigger === "@") {
      const stackItems: TriggerCandidate[] = repoStacks
        .filter((stk) => stk.repoSlugs.length > 0)
        .filter(
          (stk) =>
            !q ||
            stk.slug.toLowerCase().includes(q) ||
            stk.name.toLowerCase().includes(q) ||
            stk.repoSlugs.some((s) => s.toLowerCase().includes(q)),
        )
        .map((stk) => ({
          section: "Repo stacks",
          kind: "stack",
          key: `stack:${stk.id}`,
          token: `@${stk.slug}`,
          title: stk.name !== stk.slug ? `@${stk.slug} · ${stk.name}` : `@${stk.slug}`,
          subtitle: stk.repoSlugs.join(" · "),
          badge: `${stk.repoSlugs.length} repos`,
          repoSlugs: stk.repoSlugs,
        }));

      const repoItems: TriggerCandidate[] = repos
        .filter(
          (r) =>
            !q ||
            r.slug.toLowerCase().includes(q) ||
            r.name.toLowerCase().includes(q) ||
            r.summary.toLowerCase().includes(q),
        )
        .map((r) => ({
          section: "Repositories",
          kind: "repo",
          key: `repo:${r.id}`,
          token: `@${r.slug}`,
          title: `@${r.slug}`,
          subtitle: r.summary || (r.vcsKind === "none" ? "Local folder (no Git)" : r.defaultBranch),
          badge: "repo",
          repoSlugs: [r.slug],
        }));

      const taskItems: TriggerCandidate[] = tasks
        .filter((t) => !(mode === "reply" && selectedTaskId && t.id === selectedTaskId))
        .filter(
          (t) =>
            !q ||
            t.id.toLowerCase().includes(q) ||
            t.title.toLowerCase().includes(q) ||
            t.status.toLowerCase().includes(q),
        )
        .slice(0, 5)
        .map((t) => {
          const shortTitle = t.title.length > 48 ? `${t.title.slice(0, 47).trimEnd()}…` : t.title;
          return {
            section: "Recent tasks",
            kind: "task",
            key: `task:${t.id}`,
            token: `@${t.id}`,
            title: shortTitle,
            subtitle: t.id,
            badge: t.status.replace(/_/g, " "),
            taskTitle: shortTitle,
          };
        });

      const profileItems: TriggerCandidate[] = enabledProfiles
        .filter(
          (p) =>
            !q ||
            p.name.toLowerCase().includes(q) ||
            p.model.toLowerCase().includes(q) ||
            p.description.toLowerCase().includes(q),
        )
        .map((p) => {
          const optVals = Object.values(p.providerOptions).filter(Boolean);
          const spec = [p.model === "default" ? p.agentId : p.model, ...optVals].join(" · ");
          return {
            section: "Execution presets",
            kind: "profile",
            key: `profile:${p.id}`,
            token: `@${p.name}`,
            title: p.name,
            subtitle: p.description || spec,
            badge: p.readOnly ? "read-only" : "preset",
            profile: p,
          };
        });

      return [...stackItems, ...repoItems, ...taskItems, ...profileItems].slice(0, 14);
    }

    // "/" — Vael built-in commands + ACP native provider commands + Skills
    const builtinCommands: Array<{
      name: string;
      subtitle: string;
      action: NonNullable<TriggerCandidate["vaelAction"]>;
      available: boolean;
    }> = [
      {
        name: "model",
        subtitle: "Switch provider, model, thinking level, or mode",
        action: "model",
        available: enabledProviders.length > 0,
      },
      {
        name: "mount",
        subtitle:
          mode === "draft"
            ? "Pick repositories or stacks to pre-mount"
            : "Mount another repository worktree into this task",
        action: "mount",
        available: mode === "draft" ? repos.length > 0 : Boolean(onOpenMountPicker),
      },
      {
        name: "diff",
        subtitle: "Toggle the side tool panel",
        action: "diff",
        available: mode === "reply" && Boolean(onToggleInspector),
      },
      {
        name: "new",
        subtitle: "Start a fresh Task draft",
        action: "new",
        available: mode === "reply",
      },
    ];

    const vaelCmdItems: TriggerCandidate[] = builtinCommands
      .filter((cmd) => cmd.available)
      .filter((cmd) => !q || cmd.name.includes(q) || cmd.subtitle.toLowerCase().includes(q))
      .map((cmd) => ({
        section: "Vael commands",
        kind: "vael_cmd",
        key: `vcmd:${cmd.name}`,
        token: `/${cmd.name}`,
        title: `/${cmd.name}`,
        subtitle: cmd.subtitle,
        badge: "vael",
        vaelAction: cmd.action,
      }));

    const acpCmdItems: TriggerCandidate[] = (activeProvider?.commands ?? [])
      .filter(
        (cmd) =>
          !q ||
          cmd.name.toLowerCase().includes(q) ||
          cmd.description.toLowerCase().includes(q) ||
          (cmd.inputHint?.toLowerCase().includes(q) ?? false),
      )
      .map((cmd) => ({
        section: `${activeProvider?.name ?? "Provider"} commands`,
        kind: "acp_cmd",
        key: `acpcmd:${cmd.name}`,
        token: `/${cmd.name}`,
        title: cmd.inputHint ? `/${cmd.name} ${cmd.inputHint}` : `/${cmd.name}`,
        subtitle: cmd.description || "Native provider slash command",
        badge: "acp",
      }));

    const skillItems = buildSkillItems().slice(0, 6);
    return [...vaelCmdItems, ...acpCmdItems, ...skillItems].slice(0, 14);
  }, [
    triggerState,
    mountedRepos,
    globalSkills,
    repoStacks,
    repos,
    tasks,
    selectedTaskId,
    enabledProfiles,
    enabledProviders.length,
    activeProvider,
    mode,
    onOpenMountPicker,
    onToggleInspector,
  ]);

  const handleTriggerChange = useCallback((match: ComposerTriggerMatch | null) => {
    setTriggerState((prev) => {
      if (!match && !prev) return prev;
      if (
        match &&
        prev &&
        match.trigger === prev.trigger &&
        match.query === prev.query &&
        match.nodeKey === prev.nodeKey &&
        match.startOffset === prev.startOffset &&
        match.endOffset === prev.endOffset
      ) {
        return prev;
      }
      return match;
    });
    if (match) {
      setTriggerIdx(0);
    }
  }, []);

  function applyTriggerCandidate(candidate: TriggerCandidate) {
    if (!triggerState) return;
    const currentMatch = triggerState;
    setTriggerState(null);

    if (candidate.kind === "vael_cmd" && candidate.vaelAction) {
      if (candidate.vaelAction === "model") {
        editorRef.current?.removeTrigger(currentMatch);
        setPickerOpen(true);
        return;
      }
      if (candidate.vaelAction === "mount") {
        editorRef.current?.removeTrigger(currentMatch);
        if (mode === "draft") {
          setRepoPickerOpen(true);
        } else {
          onOpenMountPicker?.();
        }
        return;
      }
      if (candidate.vaelAction === "diff") {
        editorRef.current?.removeTrigger(currentMatch);
        onToggleInspector?.();
        return;
      }
      if (candidate.vaelAction === "new") {
        editorRef.current?.clear();
        setPrompt("");
        openNewTaskDraft();
        return;
      }
    }

    if (candidate.kind === "profile" && candidate.profile) {
      editorRef.current?.removeTrigger(currentMatch);
      handleSelectProfile(candidate.profile);
      requestAnimationFrame(() => editorRef.current?.focus());
      return;
    }

    const refKind: PromptReferenceKind =
      candidate.kind === "repo_skill" || candidate.kind === "global_skill"
        ? "skill"
        : candidate.kind === "stack"
          ? "stack"
          : candidate.kind === "repo"
            ? "repo"
            : candidate.kind === "task"
              ? "task"
              : "command";
    const sigil = (candidate.token[0] ?? "$") as "$" | "@" | "/";
    const name =
      candidate.kind === "task" && candidate.taskTitle
        ? candidate.taskTitle
        : candidate.token.slice(1);

    editorRef.current?.insertReference(currentMatch, {
      kind: refKind,
      raw: candidate.token,
      sigil,
      name,
      tooltip:
        candidate.kind === "task"
          ? `${candidate.title} (${candidate.token.slice(1)})`
          : candidate.subtitle,
    });

    if ((candidate.kind === "stack" || candidate.kind === "repo") && candidate.repoSlugs) {
      if (mode === "draft") {
        addInitialRepos(candidate.repoSlugs);
      } else if (mode === "reply") {
        const mountedSlugs = new Set(mountedRepos.map((m) => m.mountSlug));
        if (candidate.repoSlugs.length === 1 && candidate.repoSlugs[0]) {
          const single = candidate.repoSlugs[0];
          if (mountedSlugs.has(single)) {
            setCwdScope(`repos/${single}`);
          } else if (onRequestMountRepo) {
            void onRequestMountRepo(single);
          }
        } else if (onRequestMountRepo) {
          for (const slug of candidate.repoSlugs) {
            if (!mountedSlugs.has(slug)) {
              void onRequestMountRepo(slug);
            }
          }
        }
      }
    }
  }

  async function submitMessage() {
    const trimmed = prompt.trim();
    const hasUploading = attachments.some((a) => a.status === "uploading");
    const hasFailed = attachments.some((a) => a.status === "error");
    const readyAttachmentIds = attachments
      .filter((a): a is ComposerAttachmentItem & { record: AttachmentRecord } =>
        Boolean(a.status === "ready" && a.record),
      )
      .map((a) => a.record.id);

    if (
      (!trimmed && readyAttachmentIds.length === 0) ||
      hasUploading ||
      hasFailed ||
      !activeProvider ||
      submitting ||
      busy
    ) {
      return;
    }
    setSubmitting(true);
    setError(null);
    setTriggerState(null);
    try {
      await onSubmit({
        prompt: trimmed,
        attachmentIds: readyAttachmentIds,
        profileId: activeProfile?.id,
        agentId: activeProvider.id,
        model: selectedModel || "default",
        permissionMode: readOnlyMode ? "ask" : permissionMode,
        readOnly: readOnlyMode,
        providerOptions: optionValues,
        cwdScope,
        role: "lead",
        nodeId: selectedNodeId || undefined,
        initialRepos: selectedRepos.map((slug) => {
          const override = selectedRepoBases[slug];
          if (!override || (!override.baseRef && override.fetchRemote === undefined)) {
            return slug;
          }
          return {
            repoRef: slug,
            baseRef: override.baseRef,
            fetchRemote: override.fetchRemote,
          };
        }),
      });
      editorRef.current?.clear();
      setPrompt("");
      for (const item of attachments) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
      attachmentFileMapRef.current.clear();
      setAttachments([]);
      if (mode === "draft") {
        setSelectedRepos([]);
        setSelectedRepoBases({});
        setOpenBranchPickerSlug(null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  }

  const latestNavHandlersRef = useRef({
    triggerCandidates,
    triggerIdx,
    applyTriggerCandidate,
    submitMessage,
  });
  latestNavHandlersRef.current = {
    triggerCandidates,
    triggerIdx,
    applyTriggerCandidate,
    submitMessage,
  };

  const handleTriggerNav = useCallback((action: "up" | "down" | "confirm" | "close") => {
    const {
      triggerCandidates: cands,
      triggerIdx: idx,
      applyTriggerCandidate: apply,
    } = latestNavHandlersRef.current;
    if (action === "close") {
      setTriggerState(null);
      return;
    }
    if (cands.length === 0) return;
    if (action === "down") {
      setTriggerIdx((prev) => (prev + 1) % cands.length);
      return;
    }
    if (action === "up") {
      setTriggerIdx((prev) => (prev - 1 + cands.length) % cands.length);
      return;
    }
    if (action === "confirm") {
      const chosen = cands[idx];
      if (chosen) apply(chosen);
    }
  }, []);

  const handleEditorSubmit = useCallback(() => {
    void latestNavHandlersRef.current.submitMessage();
  }, []);

  const handleEditorBlur = useCallback(() => {
    // Delay close slightly so pointer click on a palette row succeeds
    setTimeout(() => setTriggerState(null), 120);
  }, []);

  const normalizedRepoSearch = repoSearch.trim().toLowerCase();
  const filteredRepoStacks = useMemo(
    () =>
      repoStacks.filter(
        (stk) =>
          stk.repoSlugs.length > 0 &&
          (!normalizedRepoSearch ||
            stk.name.toLowerCase().includes(normalizedRepoSearch) ||
            stk.slug.toLowerCase().includes(normalizedRepoSearch) ||
            stk.repoSlugs.some((s) => s.toLowerCase().includes(normalizedRepoSearch))),
      ),
    [repoStacks, normalizedRepoSearch],
  );
  const filteredReposForPicker = useMemo(
    () =>
      repos.filter(
        (r) =>
          !normalizedRepoSearch ||
          r.slug.toLowerCase().includes(normalizedRepoSearch) ||
          r.name.toLowerCase().includes(normalizedRepoSearch) ||
          r.summary.toLowerCase().includes(normalizedRepoSearch),
      ),
    [repos, normalizedRepoSearch],
  );

  const capsuleModelLabel = activeProfile
    ? activeProfile.name
    : activeProvider
      ? resolveModelDisplayName(activeProvider, selectedModel)
      : isProviderLocked
        ? `${selectedAgentId} (disabled)`
        : "Select model";

  const hasUploadingAttachments = attachments.some((a) => a.status === "uploading");
  const hasErroredAttachments = attachments.some((a) => a.status === "error");
  const hasReadyAttachments = attachments.some((a) => a.status === "ready" && a.record !== null);
  const canSend = Boolean(
    (prompt.trim().length > 0 || hasReadyAttachments) &&
      !hasUploadingAttachments &&
      !hasErroredAttachments &&
      activeProvider &&
      !submitting &&
      !busy,
  );

  return (
    <div className={ws.composerAnchor}>
      {triggerState && (
        <div
          className={ws.mentionPopup}
          role="listbox"
          aria-label="Composer commands, skills, and repository mentions"
        >
          <div className={ws.mentionHeader}>
            <span className={ws.mentionModeBadge}>
              <span className={ws.mentionTriggerChar}>{triggerState.trigger}</span>
              <span>
                {triggerState.trigger === "@"
                  ? "Repos, stacks, tasks & presets"
                  : triggerState.trigger === "/"
                    ? "Commands & skills"
                    : "Skills"}
              </span>
            </span>
            <span className="mono" style={{ fontSize: 10 }}>
              ↑↓ · Enter · Esc
            </span>
          </div>

          {triggerCandidates.length === 0 ? (
            <div className={ws.mentionEmpty}>
              <span>
                {triggerState.trigger === "@"
                  ? repos.length === 0 && tasks.length === 0
                    ? "No repositories or tasks yet."
                    : "No matching repos, stacks, tasks, or presets."
                  : triggerState.trigger === "$"
                    ? "No skills found in mounted repos or ~/.agents/skills."
                    : "No matching commands or skills."}
              </span>
              {triggerState.trigger === "@" && repos.length === 0 && (
                <button
                  type="button"
                  className={ui.btn}
                  style={{ padding: "3px 8px", fontSize: 11.5 }}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    setTriggerState(null);
                    openSettings("repos");
                  }}
                >
                  Open Repositories
                </button>
              )}
            </div>
          ) : (
            <div className={ws.mentionList}>
              {triggerCandidates.map((cand, idx) => {
                const prevSection = idx > 0 ? triggerCandidates[idx - 1]?.section : null;
                const showSectionHeader = cand.section !== prevSection;
                return (
                  <div key={cand.key}>
                    {showSectionHeader && <div className={ws.mentionSection}>{cand.section}</div>}
                    <button
                      type="button"
                      role="option"
                      aria-selected={idx === triggerIdx}
                      className={ws.mentionRow}
                      data-highlighted={idx === triggerIdx ? "true" : "false"}
                      onMouseEnter={() => setTriggerIdx(idx)}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        applyTriggerCandidate(cand);
                      }}
                    >
                      <span className={ws.mentionRowMain}>
                        {cand.kind === "stack" ? (
                          <Layers size={14} color="var(--ref-stack-fg)" />
                        ) : cand.kind === "repo" ? (
                          <FolderGit2 size={14} color="var(--ref-repo-fg)" />
                        ) : cand.kind === "task" ? (
                          <MessageSquare size={14} color="var(--ref-stack-fg)" />
                        ) : cand.kind === "profile" ||
                          cand.kind === "repo_skill" ||
                          cand.kind === "global_skill" ? (
                          <Sparkles size={14} color="var(--ref-skill-fg)" />
                        ) : (
                          <Terminal size={13} color="var(--ref-cmd-fg)" />
                        )}
                        <span className={ws.mentionRowText}>
                          <span className={`${ws.mentionRowTitle} mono`}>{cand.title}</span>
                          <span className={ws.mentionRowSub}>{cand.subtitle}</span>
                        </span>
                      </span>
                      <span className={ws.mentionKindTag}>{cand.badge}</span>
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      <section
        className={`${styles.composerSurface} ${attStyles.composerDropHost}`}
        aria-label="Message composer"
        data-dragging={isDraggingFiles ? "true" : "false"}
        onDragEnter={(e) => {
          if (!e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          dragDepthRef.current += 1;
          setIsDraggingFiles(true);
        }}
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
        }}
        onDragLeave={(e) => {
          if (!e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
          if (dragDepthRef.current === 0) {
            setIsDraggingFiles(false);
          }
        }}
        onDrop={(e) => {
          if (!e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          dragDepthRef.current = 0;
          setIsDraggingFiles(false);
          const droppedFiles = Array.from(e.dataTransfer.files ?? []);
          if (droppedFiles.length > 0) {
            enqueueFiles(droppedFiles, "upload");
          }
        }}
      >
        {isDraggingFiles && (
          <div className={attStyles.dropScrim} aria-hidden="true">
            <div className={attStyles.dropScrimInner}>
              <Paperclip size={14} color="var(--brand-gold)" />
              <span>Drop files to attach</span>
            </div>
          </div>
        )}
        {bootstrapped && enabledProviders.length === 0 && (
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
              Previous provider <span className="mono">{selectedAgentId}</span> is currently
              disabled. Pick an enabled provider below to continue.
            </span>
          </div>
        )}

        <ComposerAttachmentStrip
          items={attachments}
          onRemove={handleRemoveAttachment}
          onExpandPastedText={handleExpandPastedText}
          onRetry={handleRetryAttachment}
        />

        <ComposerEditor
          ref={editorRef}
          minRows={mode === "draft" ? 3 : 2}
          catalog={promptCatalog}
          triggerOpen={Boolean(triggerState && triggerCandidates.length > 0)}
          onChange={setPrompt}
          onTriggerChange={handleTriggerChange}
          onTriggerNav={handleTriggerNav}
          onSubmit={handleEditorSubmit}
          onBlur={handleEditorBlur}
          onPasteFiles={handlePasteFiles}
          onPasteLongText={handlePasteLongText}
          placeholder={
            mode === "draft"
              ? "Describe what to ship — paste images/files, @ repos, / commands, $ skills"
              : "Follow up or paste images/files — @ repos, / commands, $ skills"
          }
        />

        {mode === "draft" && selectedRepos.length > 0 && (
          <div className={ws.stagedRibbon}>
            {selectedRepos.map((slug) => {
              const repo = repos.find((r) => r.slug === slug);
              const isDirect = repo?.vcsKind === "none";
              const override = selectedRepoBases[slug];
              const effectiveBaseLabel = override?.baseRef
                ? formatShortBaseRef(override.baseRef, repo?.defaultBranch)
                : settings.defaultBaseStrategy === "local_head"
                  ? "local HEAD"
                  : repo?.defaultBranch || "main";
              const isCustomBase = Boolean(
                override?.baseRef && isNonDefaultBaseRef(override.baseRef, repo?.defaultBranch),
              );
              const effectiveFetch = override?.fetchRemote ?? settings.fetchRemoteOnMount;

              return (
                <span
                  key={slug}
                  className={ws.stagedChip}
                  data-custom-base={isCustomBase ? "true" : "false"}
                >
                  <span className={ws.stagedChipSlug}>
                    <FolderGit2 size={11} color="var(--ref-repo-fg)" />
                    <span className="mono">{slug}</span>
                  </span>

                  {!isDirect && (
                    <Popover.Root
                      open={openBranchPickerSlug === slug}
                      onOpenChange={(open) => setOpenBranchPickerSlug(open ? slug : null)}
                    >
                      <Popover.Trigger
                        className={ws.stagedChipBranchBtn}
                        data-custom-base={isCustomBase ? "true" : "false"}
                        title={
                          override?.baseRef
                            ? `Base branch: ${override.baseRef} — click to change`
                            : `Default base (${effectiveBaseLabel}) — click to pick a branch`
                        }
                      >
                        <GitBranch size={10} style={{ flexShrink: 0 }} />
                        <span className={`${ws.stagedChipBranchLabel} mono`}>
                          {effectiveBaseLabel}
                        </span>
                        <ChevronDown size={10} style={{ opacity: 0.65, flexShrink: 0 }} />
                      </Popover.Trigger>
                      <Popover.Portal>
                        <Popover.Positioner side="top" align="start" sideOffset={8}>
                          <Popover.Popup
                            className={ws.repoPickerPopup}
                            style={{ width: "auto", maxHeight: "none" }}
                            initialFocus={skipTouchInitialFocus}
                          >
                            <BranchPickerPanel
                              repoRef={repo?.id ?? slug}
                              repoLabel={slug}
                              selectedRef={override?.baseRef}
                              nodeId={selectedNodeId || undefined}
                              fetchRemote={effectiveFetch}
                              onFetchRemoteChange={(next) =>
                                setSelectedRepoBases((prev) => ({
                                  ...prev,
                                  [slug]: { ...prev[slug], fetchRemote: next },
                                }))
                              }
                              onResetToDefault={() => {
                                setSelectedRepoBases((prev) => {
                                  const next = { ...prev };
                                  delete next[slug];
                                  return next;
                                });
                                setOpenBranchPickerSlug(null);
                              }}
                              onSelect={(ref, opts) => {
                                setSelectedRepoBases((prev) => ({
                                  ...prev,
                                  [slug]: { baseRef: ref, fetchRemote: opts.fetchRemote },
                                }));
                                setOpenBranchPickerSlug(null);
                              }}
                              onClose={() => setOpenBranchPickerSlug(null)}
                            />
                          </Popover.Popup>
                        </Popover.Positioner>
                      </Popover.Portal>
                    </Popover.Root>
                  )}

                  <button
                    type="button"
                    className={ws.stagedChipRemove}
                    aria-label={`Remove ${slug}`}
                    onClick={() => {
                      toggleInitialRepo(slug);
                      setSelectedRepoBases((prev) => {
                        if (!(slug in prev)) return prev;
                        const next = { ...prev };
                        delete next[slug];
                        return next;
                      });
                    }}
                  >
                    <X size={11} />
                  </button>
                </span>
              );
            })}

            {draftRelatedSuggestions.map((sug) => (
              <button
                key={sug.repo.id}
                type="button"
                className={ws.ghostRepoChip}
                title={
                  sug.note
                    ? `Add ${sug.repo.slug} (${sug.badgeText}) — ${sug.note}`
                    : `Add related repo ${sug.repo.slug} (${sug.badgeText})`
                }
                onClick={() => addInitialRepos([sug.repo.slug])}
              >
                <Plus size={11} />
                <span className="mono">{sug.repo.slug}</span>
                <span className={ws.ghostRepoMeta}>{sug.badgeText}</span>
              </button>
            ))}
          </div>
        )}

        {error && (
          <div style={{ padding: "0 14px 6px", fontSize: 12, color: "var(--status-failed)" }}>
            {error}
          </div>
        )}

        <div className={styles.composerFooter}>
          <div className={styles.composerControls}>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                const picked = Array.from(e.target.files ?? []);
                if (picked.length > 0) {
                  enqueueFiles(picked, "upload");
                }
                e.target.value = "";
              }}
            />
            <button
              type="button"
              className={attStyles.attachTriggerBtn}
              aria-label="Attach images or files"
              title="Attach images or files (or paste / drop)"
              disabled={submitting || busy}
              onClick={() => fileInputRef.current?.click()}
            >
              <Paperclip size={14} />
            </button>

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
                    initialFocus={skipTouchInitialFocus}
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
                              title="Execution Presets"
                              onClick={() => {
                                setActiveRailTab("profiles");
                                setModelSearch("");
                                setHighlightedIdx(0);
                                focusIfFinePointer(searchInputRef.current);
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
                                ? "Search presets..."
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
                                focusIfFinePointer(searchInputRef.current);
                              }}
                            >
                              <X size={12} />
                            </button>
                          )}
                        </div>

                        <div className={styles.modelList} role="listbox">
                          {activeRailTab === "profiles" ? (
                            filteredProfiles.length === 0 ? (
                              <div className={styles.modelEmpty}>No matching presets</div>
                            ) : (
                              filteredProfiles.map((profile, idx) => {
                                const prov = enabledProviders.find((a) => a.id === profile.agentId);
                                const isSelected = selectedProfileId === profile.id;
                                const isHighlighted = idx === highlightedIdx;
                                const optLabels = Object.values(profile.providerOptions).filter(
                                  Boolean,
                                );
                                const specLine = [
                                  resolveModelDisplayName(prov, profile.model),
                                  ...optLabels,
                                  profile.readOnly ? "Read-only" : null,
                                ]
                                  .filter(Boolean)
                                  .join(" · ");
                                return (
                                  <button
                                    key={profile.id}
                                    type="button"
                                    role="option"
                                    aria-selected={isSelected}
                                    className={styles.modelRow}
                                    data-selected={isSelected ? "true" : "false"}
                                    data-highlighted={isHighlighted ? "true" : "false"}
                                    title={profile.description || specLine}
                                    onMouseEnter={() => setHighlightedIdx(idx)}
                                    onClick={() => handleSelectProfile(profile)}
                                  >
                                    <span className={styles.modelRowMain}>
                                      <AgentIcon agent={prov} size={15} />
                                      <span className={styles.modelRowText}>
                                        <span className={styles.modelRowName}>{profile.name}</span>
                                        <span className={styles.modelRowSub}>{specLine}</span>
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
                                value={
                                  optionValues[thinkingOption.id] ?? thinkingOption.currentValue
                                }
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
                                        {active && (
                                          <Check size={12} className={styles.modelCheck} />
                                        )}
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
                                        {active && (
                                          <Check size={12} className={styles.modelCheck} />
                                        )}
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
                          <button
                            type="button"
                            aria-pressed={readOnlyMode}
                            className={styles.approvalBtn}
                            data-active={readOnlyMode ? "true" : "false"}
                            title="Hard read-only mode — blocks file edits and mutating tool calls"
                            onClick={() => {
                              setReadOnlyMode(true);
                              setPermissionMode("ask");
                            }}
                          >
                            <Lock size={10} /> Read-only
                          </button>
                          {(["ask", "auto_edits", "full_auto"] as PermissionMode[]).map((m) => {
                            const active = !readOnlyMode && permissionMode === m;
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
                        {activeProvider && (
                          <button
                            type="button"
                            className={styles.savePresetTrigger}
                            title="Save current model, effort, and permissions as an Orchestrator preset"
                            onClick={() => {
                              setSavePresetOpen((v) => !v);
                              if (!savePresetName) {
                                setSavePresetName(
                                  `${resolveModelDisplayName(activeProvider, selectedModel)}${readOnlyMode ? " (RO)" : ""}`,
                                );
                              }
                            }}
                          >
                            <Plus size={11} /> Save preset
                          </button>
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

                    {savePresetOpen && activeProvider && (
                      <div className={styles.savePresetBar}>
                        <input
                          type="text"
                          className={styles.savePresetInput}
                          placeholder="Preset name (e.g. Fast Scan)"
                          value={savePresetName}
                          onChange={(e) => setSavePresetName(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              void handleSaveCurrentAsPreset();
                            } else if (e.key === "Escape") {
                              e.stopPropagation();
                              setSavePresetOpen(false);
                            }
                          }}
                        />
                        <input
                          type="text"
                          className={styles.savePresetInput}
                          placeholder="Use for (optional routing hint for lead)"
                          value={savePresetUseFor}
                          onChange={(e) => setSavePresetUseFor(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              void handleSaveCurrentAsPreset();
                            } else if (e.key === "Escape") {
                              e.stopPropagation();
                              setSavePresetOpen(false);
                            }
                          }}
                        />
                        <button
                          type="button"
                          className={`${ui.btn} ${ui.btnPrimary}`}
                          style={{ padding: "4px 10px", fontSize: 11.5 }}
                          disabled={savingPreset || !savePresetName.trim()}
                          onClick={() => void handleSaveCurrentAsPreset()}
                        >
                          {savingPreset ? "Saving…" : "Save"}
                        </button>
                      </div>
                    )}
                  </Popover.Popup>
                </Popover.Positioner>
              </Popover.Portal>
            </Popover.Root>

            {/* Quiet Task Context Trigger: Auto repos / Repo Stacks (draft) or CWD scope (reply) */}
            {mode === "draft" && repos.length === 0 && (
              <button
                type="button"
                className={styles.contextTrigger}
                onClick={() => setAddRepoDialogOpen(true)}
              >
                <FolderPlus size={12} />
                <span>Add repo</span>
              </button>
            )}

            {mode === "draft" && repos.length > 0 && (
              <Popover.Root
                open={repoPickerOpen}
                onOpenChange={(open) => {
                  setRepoPickerOpen(open);
                  if (!open) setRepoSearch("");
                }}
              >
                <Popover.Trigger className={styles.contextTrigger}>
                  <FolderGit2 size={12} />
                  <span>
                    {selectedRepos.length === 0
                      ? `Auto · ${repos.length} repo${repos.length > 1 ? "s" : ""}`
                      : `${selectedRepos.length} repo${selectedRepos.length > 1 ? "s" : ""}`}
                  </span>
                  <ChevronDown size={11} style={{ opacity: 0.65 }} />
                </Popover.Trigger>
                <Popover.Portal>
                  <Popover.Positioner side="top" align="start" sideOffset={8}>
                    <Popover.Popup
                      className={ws.repoPickerPopup}
                      initialFocus={skipTouchInitialFocus}
                    >
                      <div className={ws.repoPickerSearch}>
                        <Search size={12} color="var(--text-muted)" />
                        <input
                          type="text"
                          className={ws.repoPickerSearchInput}
                          placeholder="Filter repos or stacks..."
                          value={repoSearch}
                          onChange={(e) => setRepoSearch(e.target.value)}
                        />
                        {repoSearch && (
                          <button
                            type="button"
                            className={styles.pickerSearchClear}
                            aria-label="Clear filter"
                            onClick={() => setRepoSearch("")}
                          >
                            <X size={11} />
                          </button>
                        )}
                      </div>

                      <div className={ws.repoPickerScroll}>
                        {filteredRepoStacks.length > 0 && (
                          <>
                            <div className={ws.repoPickerSection}>
                              <span>Repo stacks</span>
                              <span className="mono">{filteredRepoStacks.length}</span>
                            </div>
                            {filteredRepoStacks.map((stk) => {
                              const allPicked = stk.repoSlugs.every((s) =>
                                selectedRepos.includes(s),
                              );
                              return (
                                <button
                                  key={stk.id}
                                  type="button"
                                  className={ws.repoPickerItem}
                                  data-selected={allPicked ? "true" : "false"}
                                  onClick={() => addInitialRepos(stk.repoSlugs)}
                                >
                                  <span className={ws.repoPickerItemText}>
                                    <span className={ws.repoPickerItemName}>
                                      <Layers
                                        size={11}
                                        color="var(--brand-gold)"
                                        style={{ marginRight: 6, verticalAlign: "middle" }}
                                      />
                                      {stk.name}
                                    </span>
                                    <span className={`${ws.repoPickerItemSub} mono`}>
                                      {stk.repoSlugs.join(" · ")}
                                    </span>
                                  </span>
                                  {allPicked && <Check size={13} color="var(--brand-gold)" />}
                                </button>
                              );
                            })}
                          </>
                        )}

                        {draftRelatedSuggestions.length > 0 && !normalizedRepoSearch && (
                          <>
                            <div className={ws.repoPickerSection}>
                              <span>Related to selection</span>
                            </div>
                            {draftRelatedSuggestions.map((sug) => (
                              <button
                                key={`rel:${sug.repo.id}`}
                                type="button"
                                className={ws.repoPickerItem}
                                onClick={() => addInitialRepos([sug.repo.slug])}
                              >
                                <span className={ws.repoPickerItemText}>
                                  <span className={`${ws.repoPickerItemName} mono`}>
                                    + {sug.repo.slug}
                                  </span>
                                  <span className={ws.repoPickerItemSub}>
                                    {sug.badgeText}
                                    {sug.note ? ` — ${sug.note}` : ""}
                                  </span>
                                </span>
                                <Plus size={12} color="var(--brand-gold)" />
                              </button>
                            ))}
                          </>
                        )}

                        <div className={ws.repoPickerSection}>
                          <span>Repositories</span>
                          <span className="mono">{filteredReposForPicker.length}</span>
                        </div>
                        {filteredReposForPicker.map((r) => {
                          const checked = selectedRepos.includes(r.slug);
                          return (
                            <button
                              key={r.id}
                              type="button"
                              className={ws.repoPickerItem}
                              data-selected={checked ? "true" : "false"}
                              onClick={() => toggleInitialRepo(r.slug)}
                            >
                              <span className={ws.repoPickerItemText}>
                                <span className={`${ws.repoPickerItemName} mono`}>{r.slug}</span>
                                {r.summary && (
                                  <span className={ws.repoPickerItemSub}>{r.summary}</span>
                                )}
                              </span>
                              {checked && <Check size={13} color="var(--brand-gold)" />}
                            </button>
                          );
                        })}

                        {selectedRepos.length > 0 && (
                          <button
                            type="button"
                            className={ws.repoPickerItem}
                            style={{
                              borderTop: "1px solid var(--border-hairline)",
                              marginTop: 4,
                              color: "var(--text-secondary)",
                              fontSize: 11.5,
                            }}
                            onClick={() => setSelectedRepos([])}
                          >
                            Reset to Auto (mount on demand)
                          </button>
                        )}

                        <button
                          type="button"
                          className={ws.repoPickerItem}
                          style={{
                            borderTop: "1px solid var(--border-hairline)",
                            marginTop: selectedRepos.length > 0 ? 0 : 4,
                            color: "var(--text-secondary)",
                            fontSize: 11.5,
                          }}
                          onClick={() => {
                            setRepoPickerOpen(false);
                            setAddRepoDialogOpen(true);
                          }}
                        >
                          <span className={ui.row} style={{ gap: 6 }}>
                            <FolderPlus size={12} />
                            <span>Add repository...</span>
                          </span>
                        </button>
                      </div>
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
                    label: "Workspace root",
                    description: "Cross-repo coordination root with projected skills",
                  },
                  ...mountedRepos.map((m) => ({
                    value: `repos/${m.mountSlug}`,
                    label: `repos/${m.mountSlug}`,
                    description:
                      m.mountKind === "direct"
                        ? "Direct folder cwd (no Git)"
                        : `Native repo cwd on ${m.branchName}`,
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
                aria-label="Stop current run"
                title="Stop current run"
                onClick={() => void onCancelRun(activeRunId)}
              >
                <Square size={12} />
                <span className={styles.sendBtnLabel}>Stop</span>
              </button>
            ) : (
              <button
                type="button"
                className={styles.sendBtn}
                aria-label={mode === "draft" ? "Start task" : "Send message"}
                title={mode === "draft" ? "Start task" : "Send message"}
                disabled={!canSend}
                onClick={() => void submitMessage()}
              >
                <ArrowUp size={15} />
                <span className={styles.sendBtnLabel}>
                  {submitting ? "Sending..." : mode === "draft" ? "Start" : "Send"}
                </span>
              </button>
            )}
          </div>
        </div>
      </section>

      {mode === "draft" && (
        <AddRepoDialog
          open={addRepoDialogOpen}
          onOpenChange={setAddRepoDialogOpen}
          onAdded={(repo) => addInitialRepos([repo.slug])}
        />
      )}
    </div>
  );
}
