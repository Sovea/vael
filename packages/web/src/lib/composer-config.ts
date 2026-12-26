import {
  type AgentCatalogEntry,
  type PermissionMode,
  reconcileAcpConfigOptions,
  sanitizeStoredAcpOptions,
} from "@vael/shared";
import type { ComposerConfigOverride } from "./composer-drafts.js";

export const STICKY_PROVIDER_KEY = "vael_composer_selection";

/**
 * Browser-local convenience memory for the last picked provider, model, and non-permission ACP
 * options. Permission mode is intentionally EXCLUDED so Settings -> Providers remains the sole
 * global default source of truth and one-off restricted tasks can never poison future tasks.
 */
export interface StickySelection {
  agentId: string;
  model: string;
  options: Record<string, string>;
}

export function loadStickySelection(
  storage: Pick<Storage, "getItem" | "setItem"> | null = typeof localStorage !== "undefined"
    ? localStorage
    : null,
): StickySelection | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(STICKY_PROVIDER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || typeof parsed.agentId !== "string") return null;
    const options: Record<string, string> = {};
    if (parsed.options && typeof parsed.options === "object" && !Array.isArray(parsed.options)) {
      for (const [k, v] of Object.entries(parsed.options as Record<string, unknown>)) {
        if (typeof v === "string" && v.trim()) {
          options[k] = v;
        }
      }
    }
    const clean: StickySelection = {
      agentId: parsed.agentId,
      model: typeof parsed.model === "string" ? parsed.model : "default",
      options,
    };
    // Self-heal legacy persisted selections that stored `permissionMode` globally.
    if ("permissionMode" in parsed) {
      try {
        storage.setItem(STICKY_PROVIDER_KEY, JSON.stringify(clean));
      } catch {
        // Ignore storage errors
      }
    }
    return clean;
  } catch {
    return null;
  }
}

export function saveStickySelection(
  sel: StickySelection,
  storage: Pick<Storage, "setItem"> | null = typeof localStorage !== "undefined"
    ? localStorage
    : null,
): void {
  if (!storage) return;
  try {
    const clean: StickySelection = {
      agentId: sel.agentId,
      model: sel.model,
      options: sel.options,
    };
    storage.setItem(STICKY_PROVIDER_KEY, JSON.stringify(clean));
  } catch {
    // Ignore storage errors
  }
}

export interface ResolveComposerConfigInput {
  enabledProviders: readonly AgentCatalogEntry[];
  defaultLeadAgentId: string;
  sticky: StickySelection | null;
  initialAgentId?: string | null;
  initialModel?: string | null;
  initialPermissionMode?: PermissionMode | null;
  initialReadOnly?: boolean;
  initialProviderOptions?: Record<string, string> | null;
  override: ComposerConfigOverride;
}

export interface ResolvedComposerConfig {
  selectedAgentId: string;
  activeProvider: AgentCatalogEntry | null;
  selectedModel: string;
  permissionMode: PermissionMode;
  readOnlyMode: boolean;
  optionValues: Record<string, string>;
  /** True when `sticky.options` contained stale keys that should be pruned in localStorage. */
  cleanedStickyOptions: Record<string, string> | null;
}

/**
 * Pure declarative resolver for ChatComposer execution config:
 *   explicit per-task override > task continuation baseline > sticky model/options > provider default
 *
 * Because this runs deterministically without mutating local `useState` from a `useEffect`,
 * background WebSocket snapshots, `run.completed` transitions, and agent catalog refreshes can
 * never overwrite an explicit user selection.
 */
export function resolveComposerConfig(input: ResolveComposerConfigInput): ResolvedComposerConfig {
  const {
    enabledProviders,
    defaultLeadAgentId,
    sticky,
    initialAgentId,
    initialModel,
    initialPermissionMode,
    initialReadOnly = false,
    initialProviderOptions = null,
    override,
  } = input;

  const explicitAgentId = override.agentId?.trim() || "";
  const preferredIds = [
    explicitAgentId,
    initialAgentId ?? "",
    sticky?.agentId ?? "",
    defaultLeadAgentId,
    enabledProviders[0]?.id ?? "",
  ].filter(Boolean);

  const matched =
    preferredIds
      .map((id) => enabledProviders.find((a) => a.id === id))
      .find((a): a is AgentCatalogEntry => Boolean(a)) ?? null;

  const readOnlyMode =
    override.readOnly !== undefined ? override.readOnly : Boolean(initialReadOnly);

  if (matched) {
    const switchedAwayFromInitial = Boolean(explicitAgentId && explicitAgentId !== initialAgentId);

    const selectedModel =
      override.model ||
      (!switchedAwayFromInitial && initialAgentId === matched.id && initialModel) ||
      (sticky?.agentId === matched.id && sticky.model) ||
      matched.defaultModel ||
      matched.models[0] ||
      "default";

    // A prior read-only run stores `permissionMode = "ask"` in SQLite as a hard guardrail.
    // Do NOT treat that guardrail artifact as the user's preferred non-read-only approval mode,
    // so turning Read-only off cleanly restores the provider's configured default.
    const taskBaselinePermission: PermissionMode | undefined =
      !switchedAwayFromInitial && initialPermissionMode && !initialReadOnly
        ? initialPermissionMode
        : undefined;

    const permissionMode: PermissionMode =
      override.permissionMode ?? taskBaselinePermission ?? matched.permissionMode ?? "auto_edits";

    const reconciled = reconcileAcpConfigOptions({
      availableOptions: matched.configOptions,
      sources: [
        override.providerOptions ?? null,
        !switchedAwayFromInitial && initialAgentId === matched.id ? initialProviderOptions : null,
        sticky?.agentId === matched.id ? sticky.options : null,
        matched.defaultOptions,
      ],
      includeCurrentDefaults: true,
    });

    let cleanedStickyOptions: Record<string, string> | null = null;
    if (sticky?.agentId === matched.id) {
      const cleanedSticky = sanitizeStoredAcpOptions(sticky.options, matched.configOptions);
      if (cleanedSticky.changed) {
        cleanedStickyOptions = cleanedSticky.options;
      }
    }

    return {
      selectedAgentId: matched.id,
      activeProvider: matched,
      selectedModel,
      permissionMode,
      readOnlyMode,
      optionValues: reconciled.options,
      cleanedStickyOptions,
    };
  }

  if (initialAgentId) {
    return {
      selectedAgentId: initialAgentId,
      activeProvider: null,
      selectedModel: override.model ?? initialModel ?? "default",
      permissionMode:
        override.permissionMode ??
        (initialPermissionMode && !initialReadOnly ? initialPermissionMode : "auto_edits"),
      readOnlyMode,
      optionValues: {},
      cleanedStickyOptions: null,
    };
  }

  return {
    selectedAgentId: "",
    activeProvider: null,
    selectedModel: "default",
    permissionMode: override.permissionMode ?? "auto_edits",
    readOnlyMode,
    optionValues: {},
    cleanedStickyOptions: null,
  };
}
