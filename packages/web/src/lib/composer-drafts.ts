import type { AttachmentSource, MountMode, PermissionMode } from "@vael/shared";
import type { ComposerAttachmentItem } from "../components/AttachmentGallery.js";

export const NEW_TASK_DRAFT_KEY = "__new__";

const STORAGE_KEY = "vael.composerDrafts.v1";
const MAX_PERSISTED_DRAFTS = 50;

export interface DraftRepoBaseOverride {
  mountMode?: MountMode;
  baseRef?: string;
  fetchRemote?: boolean;
}

/**
 * Explicit per-task composer configuration overrides chosen by the user before sending.
 * Stored in memory keyed by draftKey (taskId or `__new__`) and cleared on submit so:
 * 1. Background task/agent snapshot refreshes never reset the user's explicit selection.
 * 2. Switching between tasks preserves each task's pending override.
 * 3. Per-task permission/read-only overrides never leak into browser-global localStorage.
 */
export interface ComposerConfigOverride {
  agentId?: string;
  model?: string;
  permissionMode?: PermissionMode;
  readOnly?: boolean;
  providerOptions?: Record<string, string>;
}

export const EMPTY_COMPOSER_CONFIG_OVERRIDE: ComposerConfigOverride = Object.freeze({});

export interface ComposerDraftSnapshot {
  prompt: string;
  attachments: ComposerAttachmentItem[];
  cwdScope: string;
  selectedRepos: string[];
  selectedRepoBases: Record<string, DraftRepoBaseOverride>;
  selectedNodeId: string;
  configOverride: ComposerConfigOverride;
}

export interface ComposerDraftState extends ComposerDraftSnapshot {
  submitting: boolean;
  error: string | null;
  updatedAt: number;
}

interface PersistedDraftRecord {
  prompt: string;
  cwdScope?: string;
  selectedRepos?: string[];
  selectedRepoBases?: Record<string, DraftRepoBaseOverride>;
  selectedNodeId?: string;
  updatedAt: number;
}

export const EMPTY_COMPOSER_DRAFT: ComposerDraftState = Object.freeze({
  prompt: "",
  attachments: [],
  cwdScope: ".",
  selectedRepos: [],
  selectedRepoBases: {},
  selectedNodeId: "",
  configOverride: EMPTY_COMPOSER_CONFIG_OVERRIDE,
  submitting: false,
  error: null,
  updatedAt: 0,
});

const drafts = new Map<string, ComposerDraftState>();
const retryFiles = new Map<string, { file: File; source: AttachmentSource }>();
const listeners = new Set<() => void>();
let hydrated = false;

function hasSerializableContent(entry: ComposerDraftState): boolean {
  return (
    entry.prompt.length > 0 ||
    entry.cwdScope !== "." ||
    entry.selectedRepos.length > 0 ||
    Object.keys(entry.selectedRepoBases).length > 0 ||
    entry.selectedNodeId.length > 0
  );
}

function hasConfigOverride(override: ComposerConfigOverride): boolean {
  return (
    override.agentId !== undefined ||
    override.model !== undefined ||
    override.permissionMode !== undefined ||
    override.readOnly !== undefined ||
    (override.providerOptions !== undefined && Object.keys(override.providerOptions).length > 0)
  );
}

function isCompletelyEmpty(entry: ComposerDraftState): boolean {
  return (
    !hasSerializableContent(entry) &&
    !hasConfigOverride(entry.configOverride) &&
    entry.attachments.length === 0 &&
    !entry.submitting &&
    !entry.error
  );
}

function sanitizeRepoBaseOverrides(raw: unknown): Record<string, DraftRepoBaseOverride> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, DraftRepoBaseOverride> = {};
  for (const [slug, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const rec = value as Record<string, unknown>;
    const next: DraftRepoBaseOverride = {};
    if (rec.mountMode === "direct" || rec.mountMode === "worktree") {
      next.mountMode = rec.mountMode;
    }
    if (typeof rec.baseRef === "string" && rec.baseRef.length > 0) {
      next.baseRef = rec.baseRef;
    }
    if (typeof rec.fetchRemote === "boolean") {
      next.fetchRemote = rec.fetchRemote;
    }
    if (Object.keys(next).length > 0) {
      result[slug] = next;
    }
  }
  return result;
}

function ensureHydrated(): void {
  if (hydrated) return;
  hydrated = true;
  if (typeof window === "undefined") return;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    for (const [key, value] of Object.entries(parsed)) {
      if (!key || !value || typeof value !== "object" || Array.isArray(value)) continue;
      const rec = value as Partial<PersistedDraftRecord>;
      const prompt = typeof rec.prompt === "string" ? rec.prompt : "";
      const cwdScope =
        typeof rec.cwdScope === "string" && rec.cwdScope.length > 0 ? rec.cwdScope : ".";
      const selectedRepos = Array.isArray(rec.selectedRepos)
        ? rec.selectedRepos.filter(
            (item): item is string => typeof item === "string" && item.length > 0,
          )
        : [];
      const selectedRepoBases = sanitizeRepoBaseOverrides(rec.selectedRepoBases);
      const selectedNodeId = typeof rec.selectedNodeId === "string" ? rec.selectedNodeId : "";
      const updatedAt =
        typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0;
      const entry: ComposerDraftState = {
        prompt,
        attachments: [],
        cwdScope,
        selectedRepos,
        selectedRepoBases,
        selectedNodeId,
        configOverride: EMPTY_COMPOSER_CONFIG_OVERRIDE,
        submitting: false,
        error: null,
        updatedAt,
      };
      if (hasSerializableContent(entry)) {
        drafts.set(key, entry);
      }
    }
  } catch {
    // Ignore storage read/parse errors
  }
}

function persistDrafts(): void {
  if (typeof window === "undefined") return;
  try {
    const entries = Array.from(drafts.entries())
      .filter(([, entry]) => hasSerializableContent(entry))
      .sort(([keyA, a], [keyB, b]) => {
        if (keyA === NEW_TASK_DRAFT_KEY) return -1;
        if (keyB === NEW_TASK_DRAFT_KEY) return 1;
        return b.updatedAt - a.updatedAt;
      })
      .slice(0, MAX_PERSISTED_DRAFTS);

    if (entries.length === 0) {
      window.localStorage.removeItem(STORAGE_KEY);
      return;
    }

    const payload: Record<string, PersistedDraftRecord> = {};
    for (const [key, entry] of entries) {
      payload[key] = {
        prompt: entry.prompt,
        ...(entry.cwdScope !== "." ? { cwdScope: entry.cwdScope } : {}),
        ...(entry.selectedRepos.length > 0 ? { selectedRepos: entry.selectedRepos } : {}),
        ...(Object.keys(entry.selectedRepoBases).length > 0
          ? { selectedRepoBases: entry.selectedRepoBases }
          : {}),
        ...(entry.selectedNodeId ? { selectedNodeId: entry.selectedNodeId } : {}),
        updatedAt: entry.updatedAt,
      };
    }
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // Ignore storage quota errors
  }
}

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function subscribeComposerDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getComposerDraft(key: string | null | undefined): ComposerDraftState {
  if (!key) return EMPTY_COMPOSER_DRAFT;
  ensureHydrated();
  return drafts.get(key) ?? EMPTY_COMPOSER_DRAFT;
}

export function updateComposerDraft(
  key: string,
  updater: (prev: ComposerDraftState) => ComposerDraftState,
): ComposerDraftState {
  ensureHydrated();
  const prev = drafts.get(key) ?? EMPTY_COMPOSER_DRAFT;
  const next = updater(prev);
  if (next === prev) return prev;
  if (isCompletelyEmpty(next)) {
    drafts.delete(key);
  } else {
    drafts.set(key, next);
  }
  persistDrafts();
  emit();
  return isCompletelyEmpty(next) ? EMPTY_COMPOSER_DRAFT : next;
}

export function patchComposerDraft(
  key: string,
  patch: Partial<Omit<ComposerDraftState, "updatedAt">>,
): ComposerDraftState {
  return updateComposerDraft(key, (prev) => {
    const next: ComposerDraftState = {
      ...prev,
      ...patch,
      updatedAt: Date.now(),
    };
    if (
      next.prompt === prev.prompt &&
      next.attachments === prev.attachments &&
      next.cwdScope === prev.cwdScope &&
      next.selectedRepos === prev.selectedRepos &&
      next.selectedRepoBases === prev.selectedRepoBases &&
      next.selectedNodeId === prev.selectedNodeId &&
      next.configOverride === prev.configOverride &&
      next.submitting === prev.submitting &&
      next.error === prev.error
    ) {
      return prev;
    }
    return next;
  });
}

export function updateComposerDraftAttachments(
  key: string,
  updater: (prev: ComposerAttachmentItem[]) => ComposerAttachmentItem[],
): void {
  updateComposerDraft(key, (prev) => {
    const nextAttachments = updater(prev.attachments);
    if (nextAttachments === prev.attachments) return prev;
    return {
      ...prev,
      attachments: nextAttachments,
      updatedAt: Date.now(),
    };
  });
}

export function saveComposerRetryFile(localId: string, file: File, source: AttachmentSource): void {
  retryFiles.set(localId, { file, source });
}

export function getComposerRetryFile(
  localId: string,
): { file: File; source: AttachmentSource } | undefined {
  return retryFiles.get(localId);
}

export function deleteComposerRetryFile(localId: string): void {
  retryFiles.delete(localId);
}

export function revokeComposerAttachmentResources(items: readonly ComposerAttachmentItem[]): void {
  for (const item of items) {
    if (
      item.previewUrl &&
      typeof URL !== "undefined" &&
      typeof URL.revokeObjectURL === "function"
    ) {
      URL.revokeObjectURL(item.previewUrl);
    }
    retryFiles.delete(item.localId);
  }
}

export function beginOptimisticComposerSubmit(
  key: string,
  options?: { clearRepos?: boolean },
): ComposerDraftSnapshot {
  ensureHydrated();
  const prev = drafts.get(key) ?? EMPTY_COMPOSER_DRAFT;
  const snapshot: ComposerDraftSnapshot = {
    prompt: prev.prompt,
    attachments: prev.attachments,
    cwdScope: prev.cwdScope,
    selectedRepos: prev.selectedRepos,
    selectedRepoBases: prev.selectedRepoBases,
    selectedNodeId: prev.selectedNodeId,
    configOverride: prev.configOverride,
  };
  updateComposerDraft(key, (curr) => ({
    ...curr,
    prompt: "",
    attachments: [],
    selectedRepos: options?.clearRepos ? [] : curr.selectedRepos,
    selectedRepoBases: options?.clearRepos ? {} : curr.selectedRepoBases,
    configOverride: EMPTY_COMPOSER_CONFIG_OVERRIDE,
    submitting: true,
    error: null,
    updatedAt: Date.now(),
  }));
  return snapshot;
}

export function finalizeComposerSubmitSuccess(key: string, snapshot: ComposerDraftSnapshot): void {
  revokeComposerAttachmentResources(snapshot.attachments);
  patchComposerDraft(key, { submitting: false });
}

export function restoreComposerSubmitFailure(
  key: string,
  snapshot: ComposerDraftSnapshot,
  errorMessage: string,
  options?: { restoreRepos?: boolean },
): { restored: boolean } {
  let restored = false;
  updateComposerDraft(key, (curr) => {
    const canRestoreTextAndAttachments = curr.prompt.length === 0 && curr.attachments.length === 0;
    const canRestoreRepos = Boolean(options?.restoreRepos) && curr.selectedRepos.length === 0;
    const canRestoreConfigOverride = !hasConfigOverride(curr.configOverride);
    restored = canRestoreTextAndAttachments;
    return {
      ...curr,
      prompt: canRestoreTextAndAttachments ? snapshot.prompt : curr.prompt,
      attachments: canRestoreTextAndAttachments ? snapshot.attachments : curr.attachments,
      selectedRepos: canRestoreRepos ? snapshot.selectedRepos : curr.selectedRepos,
      selectedRepoBases: canRestoreRepos ? snapshot.selectedRepoBases : curr.selectedRepoBases,
      configOverride: canRestoreConfigOverride ? snapshot.configOverride : curr.configOverride,
      submitting: false,
      error: errorMessage,
      updatedAt: Date.now(),
    };
  });
  if (!restored) {
    revokeComposerAttachmentResources(snapshot.attachments);
  }
  return { restored };
}

export function deleteComposerDraft(key: string): void {
  ensureHydrated();
  const existing = drafts.get(key);
  if (existing) {
    revokeComposerAttachmentResources(existing.attachments);
    drafts.delete(key);
    persistDrafts();
    emit();
  }
}

export function resetComposerDraftStoreForTest(): void {
  for (const entry of drafts.values()) {
    revokeComposerAttachmentResources(entry.attachments);
  }
  drafts.clear();
  retryFiles.clear();
  listeners.clear();
  hydrated = false;
  if (typeof window !== "undefined") {
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // Ignore
    }
  }
}
