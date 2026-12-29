import {
  DEFAULT_UTILITY_MODEL_CONFIG,
  type GlobalSettings,
  type GlobalSettingsPatch,
  GlobalSettingsSchema,
  type SyncedUiPreferences,
  SyncedUiPreferencesSchema,
  type UtilityModelConfig,
  UtilityModelConfigSchema,
} from "./domain.js";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export interface LenientGlobalSettingsParseResult {
  settings: GlobalSettings;
  invalidFields: string[];
  unknownFields: Record<string, unknown>;
  unknownUiPreferencesFields: Record<string, unknown>;
}

function parseUtilityModelLenient(raw: unknown, invalidFields: string[]): UtilityModelConfig {
  if (raw === undefined) {
    return { ...DEFAULT_UTILITY_MODEL_CONFIG };
  }
  if (!isPlainRecord(raw)) {
    invalidFields.push("utilityModel");
    return { ...DEFAULT_UTILITY_MODEL_CONFIG };
  }
  const shape = UtilityModelConfigSchema.shape;
  const parsed: Record<string, unknown> = {};
  for (const key of Object.keys(shape) as Array<keyof typeof shape>) {
    const fieldValue = raw[key];
    if (fieldValue === undefined) {
      parsed[key] = DEFAULT_UTILITY_MODEL_CONFIG[key];
      continue;
    }
    const res = shape[key].safeParse(fieldValue);
    if (res.success) {
      parsed[key] = res.data;
    } else {
      invalidFields.push(`utilityModel.${key}`);
      parsed[key] = DEFAULT_UTILITY_MODEL_CONFIG[key];
    }
  }
  return UtilityModelConfigSchema.parse(parsed);
}

function parseUiPreferencesLenient(
  raw: unknown,
  invalidFields: string[],
): { uiPreferences: SyncedUiPreferences; unknownUiPreferencesFields: Record<string, unknown> } {
  if (raw === undefined) {
    return { uiPreferences: {}, unknownUiPreferencesFields: {} };
  }
  if (!isPlainRecord(raw)) {
    invalidFields.push("uiPreferences");
    return { uiPreferences: {}, unknownUiPreferencesFields: {} };
  }
  const shape = SyncedUiPreferencesSchema.shape;
  const knownKeys = new Set<string>(Object.keys(shape));
  const uiPreferences: Record<string, unknown> = {};
  const unknownUiPreferencesFields: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(raw)) {
    if (!knownKeys.has(key)) {
      unknownUiPreferencesFields[key] = value;
      continue;
    }
    if (value === undefined) continue;
    const fieldSchema = shape[key as keyof typeof shape];
    const res = fieldSchema.safeParse(value);
    if (res.success) {
      if (res.data !== undefined) {
        uiPreferences[key] = res.data;
      }
    } else {
      invalidFields.push(`uiPreferences.${key}`);
    }
  }

  return {
    uiPreferences: uiPreferences as SyncedUiPreferences,
    unknownUiPreferencesFields,
  };
}

/**
 * Parses a persisted `vael_settings(key='global')` JSON value leniently:
 * - Validates every top-level and nested field independently so a single corrupt or
 *   cross-version drifted field falls back ONLY that field to its default without ever
 *   wiping all remaining settings.
 * - Preserves unknown forward-compatible keys written by newer releases so temporary
 *   downgrades never strip future settings.
 */
export function parseGlobalSettingsLenient(raw: unknown): LenientGlobalSettingsParseResult {
  const defaults = GlobalSettingsSchema.parse({});
  if (raw === undefined || raw === null) {
    return {
      settings: defaults,
      invalidFields: [],
      unknownFields: {},
      unknownUiPreferencesFields: {},
    };
  }
  if (!isPlainRecord(raw)) {
    return {
      settings: defaults,
      invalidFields: ["<root>"],
      unknownFields: {},
      unknownUiPreferencesFields: {},
    };
  }

  const shape = GlobalSettingsSchema.shape;
  const knownKeys = new Set<string>(Object.keys(shape));
  const invalidFields: string[] = [];
  const unknownFields: Record<string, unknown> = {};
  const out: Record<string, unknown> = { ...defaults };

  for (const [key, value] of Object.entries(raw)) {
    if (!knownKeys.has(key)) {
      unknownFields[key] = value;
    }
  }

  let unknownUiPreferencesFields: Record<string, unknown> = {};
  for (const key of Object.keys(shape) as Array<keyof typeof shape>) {
    if (key === "utilityModel") {
      out.utilityModel = parseUtilityModelLenient(raw.utilityModel, invalidFields);
      continue;
    }
    if (key === "uiPreferences") {
      const uiRes = parseUiPreferencesLenient(raw.uiPreferences, invalidFields);
      out.uiPreferences = uiRes.uiPreferences;
      unknownUiPreferencesFields = uiRes.unknownUiPreferencesFields;
      continue;
    }
    const value = raw[key];
    if (value === undefined) {
      out[key] = defaults[key];
      continue;
    }
    const res = shape[key].safeParse(value);
    if (res.success) {
      out[key] = res.data;
    } else {
      invalidFields.push(key);
      out[key] = defaults[key];
    }
  }

  return {
    settings: out as GlobalSettings,
    invalidFields,
    unknownFields,
    unknownUiPreferencesFields,
  };
}

/**
 * Merges a partial settings patch into the persisted JSON payload:
 * - Deep-merges nested objects (`utilityModel`, `uiPreferences`) so updating one subfield
 *   never clobbers sibling subfields.
 * - Preserves unknown forward-compatible keys stored by newer versions.
 */
export function mergeGlobalSettingsForStorage(
  existingRaw: unknown,
  patch: GlobalSettingsPatch,
): {
  settings: GlobalSettings;
  storagePayload: Record<string, unknown>;
  invalidFields: string[];
} {
  const parsed = parseGlobalSettingsLenient(existingRaw);
  const { utilityModel: patchUtility, uiPreferences: patchUi, ...restPatch } = patch;

  const definedRest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(restPatch)) {
    if (v !== undefined) {
      definedRest[k] = v;
    }
  }

  const mergedUtility: UtilityModelConfig = patchUtility
    ? UtilityModelConfigSchema.parse({
        ...parsed.settings.utilityModel,
        ...Object.fromEntries(Object.entries(patchUtility).filter(([, v]) => v !== undefined)),
      })
    : parsed.settings.utilityModel;

  const mergedUi: SyncedUiPreferences = patchUi
    ? SyncedUiPreferencesSchema.parse({
        ...parsed.settings.uiPreferences,
        ...Object.fromEntries(Object.entries(patchUi).filter(([, v]) => v !== undefined)),
      })
    : parsed.settings.uiPreferences;

  const merged = GlobalSettingsSchema.parse({
    ...parsed.settings,
    ...definedRest,
    utilityModel: mergedUtility,
    uiPreferences: mergedUi,
  });

  const storageUiPreferences: Record<string, unknown> = {
    ...parsed.unknownUiPreferencesFields,
    ...merged.uiPreferences,
  };

  const storagePayload: Record<string, unknown> = {
    ...parsed.unknownFields,
    ...merged,
    uiPreferences: storageUiPreferences,
  };

  return {
    settings: merged,
    storagePayload,
    invalidFields: parsed.invalidFields,
  };
}
