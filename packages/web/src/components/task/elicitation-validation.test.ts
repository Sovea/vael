import type { RunElicitationField } from "@vael/shared";
import { describe, expect, it } from "vitest";
import {
  buildInitialFieldState,
  buildValidatedContent,
  parseSafeExternalUrl,
  validateElicitationField,
} from "./elicitation-validation.js";

function makeField(overrides: Partial<RunElicitationField>): RunElicitationField {
  return {
    name: "field",
    title: "Field",
    type: "string",
    required: false,
    secret: false,
    ...overrides,
  };
}

describe("elicitation-validation", () => {
  it("parses safe http/https URLs and rejects unsafe schemes", () => {
    expect(parseSafeExternalUrl("https://github.com/login/oauth/authorize?client_id=abc")).toEqual({
      href: "https://github.com/login/oauth/authorize?client_id=abc",
      protocol: "https:",
      host: "github.com",
      pathAndQuery: "/login/oauth/authorize?client_id=abc",
    });

    expect(parseSafeExternalUrl("http://localhost:8080/")).toEqual({
      href: "http://localhost:8080/",
      protocol: "http:",
      host: "localhost:8080",
      pathAndQuery: "",
    });

    expect(parseSafeExternalUrl("javascript:alert(1)")).toBeNull();
    expect(parseSafeExternalUrl("file:///etc/passwd")).toBeNull();
    expect(parseSafeExternalUrl("not a url")).toBeNull();
    expect(parseSafeExternalUrl(null)).toBeNull();
  });

  it("validates string pattern constraints and tolerates malformed regexes", () => {
    const slugField = makeField({
      name: "branch",
      required: true,
      pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$",
    });

    expect(validateElicitationField(slugField, "release-2026-q4")).toEqual({
      valid: true,
      hasValue: true,
      error: null,
      value: "release-2026-q4",
    });

    expect(validateElicitationField(slugField, "Release_BAD")).toEqual({
      valid: false,
      hasValue: true,
      error: { kind: "pattern" },
    });

    const brokenPattern = makeField({
      name: "broken",
      required: true,
      pattern: "[unclosed",
    });
    expect(validateElicitationField(brokenPattern, "anything").valid).toBe(true);
  });

  it("validates numeric bounds, integer constraints, and multiselect limits", () => {
    const fields: RunElicitationField[] = [
      makeField({
        name: "strategy",
        type: "enum",
        required: true,
        options: [
          { value: "incremental", label: "Incremental" },
          { value: "full", label: "Full" },
        ],
      }),
      makeField({
        name: "checks",
        type: "multiselect",
        required: true,
        minItems: 1,
        maxItems: 2,
        options: [
          { value: "ts", label: "TS" },
          { value: "lint", label: "Lint" },
          { value: "test", label: "Test" },
        ],
      }),
      makeField({
        name: "ttl",
        type: "integer",
        required: true,
        minimum: 5,
        maximum: 60,
        defaultValue: 30,
      }),
      makeField({
        name: "autoRetry",
        type: "boolean",
        defaultValue: true,
      }),
    ];

    const initial = buildInitialFieldState(fields);
    expect(initial).toEqual({
      strategy: "incremental",
      checks: [],
      ttl: "30",
      autoRetry: true,
    });

    const incomplete = buildValidatedContent(fields, initial);
    expect(incomplete.valid).toBe(false);
    expect(incomplete.completedCount).toBe(3);

    const fractional = buildValidatedContent(fields, {
      ...initial,
      checks: ["ts"],
      ttl: "12.5",
    });
    expect(fractional.valid).toBe(false);
    expect(fractional.results.ttl?.error).toEqual({ kind: "integer" });

    const tooMany = buildValidatedContent(fields, {
      ...initial,
      checks: ["ts", "lint", "test"],
    });
    expect(tooMany.valid).toBe(false);
    expect(tooMany.results.checks?.error).toEqual({ kind: "maxItems", max: 2 });

    const complete = buildValidatedContent(fields, {
      ...initial,
      checks: ["ts", "test"],
      ttl: "45",
    });
    expect(complete.valid).toBe(true);
    expect(complete.completedCount).toBe(4);
    expect(complete.content).toEqual({
      strategy: "incremental",
      checks: ["ts", "test"],
      ttl: 45,
      autoRetry: true,
    });
  });
});
