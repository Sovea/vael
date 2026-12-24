import type { AgentConfigOption } from "./domain.js";

export interface DroppedAcpOption {
  configId: string;
  value: string;
  reason: "unsupported_value" | "unknown_option";
  allowedValues: string[];
}

export interface ReconcileAcpOptionsInput {
  /** Known configOptions advertised by the target agent (live session or cached probe). */
  availableOptions: readonly AgentConfigOption[];
  /**
   * Candidate option maps ordered from HIGHEST precedence to LOWEST precedence
   * (e.g. [explicitInput, lastRun, sticky, profile, agentDefaults]).
   */
  sources: ReadonlyArray<Record<string, string> | null | undefined>;
  /**
   * When true, fill any option without a valid candidate using the option's `currentValue`
   * (or first choice). When false, omit options that had no valid candidate in `sources`.
   */
  includeCurrentDefaults?: boolean;
  /**
   * When true, record deprecated restrictive-mode values (such as `plan` or `read-only`)
   * from the highest-precedence explicit source (`sources[0]`) in `rejectedRestrictive`
   * so callers can fail safely instead of silently escalating permissions.
   */
  enforceRestrictiveExplicit?: boolean;
}

export interface ReconciledAcpOptionsResult {
  options: Record<string, string>;
  dropped: DroppedAcpOption[];
  rejectedRestrictive: DroppedAcpOption[];
}

const RESTRICTIVE_MODE_RE = /^(?:plan|read[-_]?only|ask|safe|review)(?:[-_]|$)/i;

export function isModelConfigOption(opt: Pick<AgentConfigOption, "id" | "category">): boolean {
  return opt.category === "model" || opt.id === "model";
}

export function isValidAcpOptionValue(opt: AgentConfigOption, value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (opt.options.length === 0) return true;
  return opt.options.some((choice) => choice.value === trimmed);
}

export function isRestrictiveAcpOptionValue(
  configId: string,
  value: string,
  category?: string | null,
): boolean {
  const key = (category ?? configId).toLowerCase();
  if (key !== "mode" && key !== "collaboration_mode") {
    return false;
  }
  return RESTRICTIVE_MODE_RE.test(value.trim());
}

/**
 * Reconciles ACP provider config options against an agent's known `configOptions` schema.
 *
 * - When the target agent has no discovered non-model schema yet, merges `sources` by precedence
 *   without stripping keys so unprobed or minimal providers continue to work seamlessly.
 * - When the agent advertises a non-model schema, walks `sources` from highest to lowest
 *   precedence per option, selecting the first value valid in `opt.options` and dropping stale,
 *   deprecated, or cross-agent keys.
 */
export function reconcileAcpConfigOptions(
  input: ReconcileAcpOptionsInput,
): ReconciledAcpOptionsResult {
  const {
    availableOptions,
    sources,
    includeCurrentDefaults = false,
    enforceRestrictiveExplicit = false,
  } = input;

  const nonModelOptions = availableOptions.filter((opt) => !isModelConfigOption(opt));

  if (nonModelOptions.length === 0) {
    const merged: Record<string, string> = {};
    for (let i = sources.length - 1; i >= 0; i -= 1) {
      const src = sources[i];
      if (!src) continue;
      for (const [k, rawVal] of Object.entries(src)) {
        if (k === "model") continue;
        const val = typeof rawVal === "string" ? rawVal.trim() : "";
        if (val) merged[k] = val;
      }
    }
    return { options: merged, dropped: [], rejectedRestrictive: [] };
  }

  const options: Record<string, string> = {};
  const dropped: DroppedAcpOption[] = [];
  const rejectedRestrictive: DroppedAcpOption[] = [];
  const knownIds = new Set<string>(nonModelOptions.map((o) => o.id));
  const seenDropped = new Set<string>();

  for (const opt of nonModelOptions) {
    const allowedValues = opt.options.map((c) => c.value);
    let chosen: string | null = null;

    for (let idx = 0; idx < sources.length; idx += 1) {
      const src = sources[idx];
      const rawVal = src?.[opt.id];
      const val = typeof rawVal === "string" ? rawVal.trim() : "";
      if (!val) continue;

      if (isValidAcpOptionValue(opt, val)) {
        chosen = val;
        break;
      }

      const dropKey = `${opt.id}\u0000${val}`;
      const record: DroppedAcpOption = {
        configId: opt.id,
        value: val,
        reason: "unsupported_value",
        allowedValues,
      };
      if (!seenDropped.has(dropKey)) {
        seenDropped.add(dropKey);
        dropped.push(record);
      }
      if (
        enforceRestrictiveExplicit &&
        idx === 0 &&
        isRestrictiveAcpOptionValue(opt.id, val, opt.category)
      ) {
        rejectedRestrictive.push(record);
      }
    }

    if (chosen) {
      options[opt.id] = chosen;
    } else if (includeCurrentDefaults) {
      if (opt.currentValue && isValidAcpOptionValue(opt, opt.currentValue)) {
        options[opt.id] = opt.currentValue;
      } else if (opt.options[0]?.value) {
        options[opt.id] = opt.options[0].value;
      }
    }
  }

  // Strip unknown/cross-agent option keys that are absent from the target agent's advertised schema.
  for (const src of sources) {
    if (!src) continue;
    for (const [k, rawVal] of Object.entries(src)) {
      if (k === "model" || knownIds.has(k)) continue;
      const val = typeof rawVal === "string" ? rawVal.trim() : "";
      if (!val) continue;
      const dropKey = `${k}\u0000${val}`;
      if (!seenDropped.has(dropKey)) {
        seenDropped.add(dropKey);
        dropped.push({
          configId: k,
          value: val,
          reason: "unknown_option",
          allowedValues: [],
        });
      }
    }
  }

  return { options, dropped, rejectedRestrictive };
}

/**
 * Removes deprecated or cross-agent entries from a persisted option map without injecting
 * new default keys that were not explicitly stored.
 */
export function sanitizeStoredAcpOptions(
  stored: Record<string, string> | null | undefined,
  availableOptions: readonly AgentConfigOption[],
): {
  options: Record<string, string>;
  changed: boolean;
  dropped: DroppedAcpOption[];
} {
  const input = stored ?? {};
  const result = reconcileAcpConfigOptions({
    availableOptions,
    sources: [input],
    includeCurrentDefaults: false,
  });
  const inputKeys = Object.keys(input).filter((k) => k !== "model" && Boolean(input[k]?.trim()));
  const outputKeys = Object.keys(result.options);
  const changed =
    result.dropped.length > 0 ||
    inputKeys.length !== outputKeys.length ||
    outputKeys.some((k) => input[k]?.trim() !== result.options[k]);
  return { options: result.options, changed, dropped: result.dropped };
}

export function formatAcpOptionError(
  kind: "rejected" | "unconfirmed",
  configId: string,
  value: string,
  allowedValues: readonly string[] = [],
  detail?: string,
): string {
  const verb = kind === "rejected" ? "rejected" : "did not confirm";
  const allowedSuffix = allowedValues.length > 0 ? ` (allowed: ${allowedValues.join(", ")})` : "";
  const trimmedDetail = detail?.trim();
  const detailSuffix = trimmedDetail ? ` — ${trimmedDetail}` : "";
  return `The agent ${verb} the requested ACP option '${configId}' = '${value}'${allowedSuffix}.${detailSuffix}`;
}
