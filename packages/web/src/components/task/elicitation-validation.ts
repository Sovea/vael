import type { ElicitationContentValue, RunElicitationField } from "@vael/shared";

export type FieldValueState = Record<string, string | boolean | string[]>;

export type FieldValidationError =
  | { kind: "required" }
  | { kind: "number" }
  | { kind: "integer" }
  | { kind: "min"; min: number }
  | { kind: "max"; max: number }
  | { kind: "minLength"; min: number }
  | { kind: "maxLength"; max: number }
  | { kind: "pattern" }
  | { kind: "minItems"; min: number }
  | { kind: "maxItems"; max: number };

export interface FieldValidationResult {
  valid: boolean;
  /** Whether the field has a concrete value supplied (used for check indicators). */
  hasValue: boolean;
  error: FieldValidationError | null;
  value?: ElicitationContentValue;
}

export interface ParsedExternalUrl {
  href: string;
  protocol: "https:" | "http:";
  host: string;
  pathAndQuery: string;
}

export function buildInitialFieldState(fields: readonly RunElicitationField[]): FieldValueState {
  const initial: FieldValueState = {};
  for (const field of fields) {
    if (field.type === "boolean") {
      initial[field.name] = typeof field.defaultValue === "boolean" ? field.defaultValue : false;
    } else if (field.type === "multiselect") {
      initial[field.name] = Array.isArray(field.defaultValue) ? [...field.defaultValue] : [];
    } else if (field.type === "number" || field.type === "integer") {
      initial[field.name] =
        typeof field.defaultValue === "number" ? String(field.defaultValue) : "";
    } else if (field.type === "enum") {
      if (typeof field.defaultValue === "string") {
        initial[field.name] = field.defaultValue;
      } else if (field.required && field.options && field.options.length > 0 && field.options[0]) {
        initial[field.name] = field.options[0].value;
      } else {
        initial[field.name] = "";
      }
    } else {
      initial[field.name] = typeof field.defaultValue === "string" ? field.defaultValue : "";
    }
  }
  return initial;
}

export function parseSafeExternalUrl(raw: string | null | undefined): ParsedExternalUrl | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    const pathAndQuery = `${parsed.pathname === "/" && !parsed.search && !parsed.hash ? "" : parsed.pathname}${parsed.search}${parsed.hash}`;
    return {
      href: raw,
      protocol: parsed.protocol,
      host: parsed.host,
      pathAndQuery,
    };
  } catch {
    return null;
  }
}

function matchesPattern(value: string, pattern: string): boolean {
  try {
    return new RegExp(pattern).test(value);
  } catch {
    // Ignore malformed regex from external ACP agents rather than locking the user out
    return true;
  }
}

export function validateElicitationField(
  field: RunElicitationField,
  raw: string | boolean | string[] | undefined,
): FieldValidationResult {
  if (field.type === "boolean") {
    return { valid: true, hasValue: true, error: null, value: Boolean(raw) };
  }

  if (field.type === "multiselect") {
    const list = Array.isArray(raw) ? raw : [];
    const minItems = field.minItems ?? (field.required ? 1 : 0);
    if (list.length < minItems) {
      return {
        valid: false,
        hasValue: list.length > 0,
        error: { kind: "minItems", min: minItems },
      };
    }
    if (field.maxItems !== null && field.maxItems !== undefined && list.length > field.maxItems) {
      return {
        valid: false,
        hasValue: true,
        error: { kind: "maxItems", max: field.maxItems },
      };
    }
    return {
      valid: true,
      hasValue: list.length > 0,
      error: null,
      ...(list.length > 0 || field.required ? { value: list } : {}),
    };
  }

  if (field.type === "number" || field.type === "integer") {
    const text = typeof raw === "string" ? raw.trim() : "";
    if (!text) {
      if (field.required) {
        return { valid: false, hasValue: false, error: { kind: "required" } };
      }
      return { valid: true, hasValue: false, error: null };
    }
    const num = Number(text);
    if (!Number.isFinite(num)) {
      return { valid: false, hasValue: true, error: { kind: "number" } };
    }
    if (field.type === "integer" && !Number.isInteger(num)) {
      return { valid: false, hasValue: true, error: { kind: "integer" } };
    }
    if (field.minimum !== null && field.minimum !== undefined && num < field.minimum) {
      return { valid: false, hasValue: true, error: { kind: "min", min: field.minimum } };
    }
    if (field.maximum !== null && field.maximum !== undefined && num > field.maximum) {
      return { valid: false, hasValue: true, error: { kind: "max", max: field.maximum } };
    }
    return { valid: true, hasValue: true, error: null, value: num };
  }

  const str = typeof raw === "string" ? raw : "";
  const trimmed = str.trim();
  if (!trimmed) {
    if (field.required) {
      return { valid: false, hasValue: false, error: { kind: "required" } };
    }
    return { valid: true, hasValue: false, error: null };
  }
  if (field.minLength !== null && field.minLength !== undefined && str.length < field.minLength) {
    return { valid: false, hasValue: true, error: { kind: "minLength", min: field.minLength } };
  }
  if (field.maxLength !== null && field.maxLength !== undefined && str.length > field.maxLength) {
    return { valid: false, hasValue: true, error: { kind: "maxLength", max: field.maxLength } };
  }
  if (field.pattern && !matchesPattern(trimmed, field.pattern)) {
    return { valid: false, hasValue: true, error: { kind: "pattern" } };
  }
  return {
    valid: true,
    hasValue: true,
    error: null,
    value: field.type === "enum" ? str : trimmed,
  };
}

export function buildValidatedContent(
  fields: readonly RunElicitationField[],
  values: FieldValueState,
): {
  valid: boolean;
  content: Record<string, ElicitationContentValue>;
  results: Record<string, FieldValidationResult>;
  completedCount: number;
} {
  const content: Record<string, ElicitationContentValue> = {};
  const results: Record<string, FieldValidationResult> = {};
  let valid = true;
  let completedCount = 0;

  for (const field of fields) {
    const res = validateElicitationField(field, values[field.name]);
    results[field.name] = res;
    if (!res.valid) {
      valid = false;
    } else {
      if (res.hasValue || !field.required) {
        completedCount += 1;
      }
      if (res.value !== undefined) {
        content[field.name] = res.value;
      }
    }
  }

  return { valid, content, results, completedCount };
}
